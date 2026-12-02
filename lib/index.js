/**
 * Autonomy Gate —— 把「AI 不许半路停下」从提示词变成机制。
 *
 * 这个插件治什么
 * --------------
 * 用户 2648 条历史消息里有 195 条是「继续」，最长连敲 8 次。原因不是模型不懂事，
 * 而是**回合结束时没有任何东西检查它到底做完了没有** —— 模型说「我做完了」，回合就关了。
 * 上游规格 `.team/dsh-distill/workflows/agent-autonomy.md` 定义了七道完成判据
 * （G0–G6），但文档不会自己执行。这个插件把七道判据挂到回合关闭的那一刻。
 *
 * 为什么挂在 `agent/turn-stopping`，以及它到底能不能拦
 * ---------------------------------------------------
 * 这是本插件唯一真正重要的技术决定，所以写清楚（依据是 DSH 自己的 API catalog 原文）：
 *
 *   'agent/turn-stopping'(this: Scoped<Agent>,
 *     payload: { agent: Agent; turn: number; signal: AbortSignal }): Promise<void> | void
 *
 *   「Awaited before the boundary commits — a listener that objects steers
 *     (`agent.steer(...)`) and the machine re-reads its inbox: fresh steering runs
 *     another step, none closes the turn. **Data decides, so listener order cannot
 *     change the outcome.**」
 *
 * 也就是说：**这个事件不是"返回 false 来取消"的那种**。它的拦截语义是「listener 往
 * inbox 里塞东西」—— 塞了 `next-step`，回合循环的下一次检查
 * （`if (turnEnds && this.inbox.nextStep.length === 0) break`）就不成立，于是不 break，
 * 继续跑一步。这是插件里唯一能真正阻止回合关闭的机制，别的写法都是自欺。
 *
 * 三个必须知道的推论：
 *   1. 必须用 `agent.steer(...)`（→ `next-step`）而不是 `followup()`（→ `next-turn`）。
 *      `followup` 进的是下一回合的队列，本回合照样关闭，等于没拦。
 *   2. `inject(...)` 虽然也进 `next-step`，但它 `wakeup: false`；在 turn-stopping
 *      这个位置回合已经被唤醒着，用 `steer` 语义更准（它表达了「我要求你再走一步」）。
 *   3. **不能无限拦**。每次拦都会让模型多跑一步、多烧一次 token。所以有
 *      `maxBlocks` 上限（默认 3），到顶就放行并在 `BLOCKED.md` 里写清楚为什么放行。
 *      没有这个上限，一个有 bug 的门禁就能把会话卡进死循环 —— 那比停下更糟。
 *
 * 为什么插件不跑 shell
 * -------------------
 * 门禁的判定全部是「读文件 + 数行」（见 lib/gates.js），插件只负责把文件读成字符串、
 * 把字符串喂给判定函数、把结果落盘、把结构化反馈塞进 inbox。**不跑 shell**：
 * 在 turn-stopping 里跑任意命令 = 在回合边界上执行用户代码，超时、权限、副作用
 * 全都不受控，而这条门禁本身是"辅助设施"，不值得拥有那个权力。
 *
 * 降级策略（硬要求）
 * -----------------
 * 门禁自己跑挂了（读不到文件、解析炸了、状态写不进盘）→ **记录并放行**。
 * 绝不能让门禁的 bug 把用户卡死在一个交不回的回合里。见 `safeRun`。
 *
 * @module dsh-autonomy-gate
 */

import fs from 'node:fs'
import path from 'node:path'

import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

import {
  FAIL,
  PASS,
  SKIP,
  detectIdle,
  hasPendingWork,
  inferApplicability,
  runAllGates,
  serializeSnapshot,
} from './gates.js'

/** 状态目录名，落在会话工作目录下。 */
const STATE_DIR = '.autonomy'

/** 每轮最多拦几次。超过就放行 —— 宁可漏拦，不可把会话卡死。 */
const DEFAULT_MAX_BLOCKS = 3

/** 读单个状态文件的大小上限：门禁文件都是小文件，超过这个数说明路径配错了。 */
const MAX_STATE_FILE_BYTES = 512 * 1024

// ---------------------------------------------------------------------------
// 安全 IO
// ---------------------------------------------------------------------------

/**
 * 同步读一个文本文件；不存在或读不了都返回 `null`，**从不抛异常**。
 *
 * 为什么全同步：`agent/turn-stopping` 是 async 的，async 当然也能用；但门禁的
 * 输入只有几个小文件，同步读反而让「读完之后立刻算、算完立刻写」这条链路
 * 没有交错机会，判定结果不会自相矛盾。
 *
 * @param {string} file - 绝对路径。
 * @returns {string|null}
 */
function readTextSafe(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return null
    if (stat.size > MAX_STATE_FILE_BYTES) return null
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * 探一个路径是否存在且非空（对应规格里的 `test -s`）。
 * @param {string} file
 * @returns {{path: string, exists: boolean, size: number}}
 */
function probeFile(file) {
  try {
    const stat = fs.statSync(file)
    const isFile = stat.isFile()
    return { path: file, exists: isFile, size: isFile ? stat.size : 0 }
  } catch {
    return { path: file, exists: false, size: 0 }
  }
}

/**
 * 「跑一道门禁，任何异常都退化成 skip」的包装。
 *
 * 这是整个插件里最重要的一段代码。门禁是辅助设施，它挂了不该拖累用户：
 * 命令不存在、超时、权限不足、解析失败 —— 一律记下来然后**放行**。
 *
 * @template T
 * @param {string} label - 出错时写进日志的标签。
 * @param {() => T} fn - 可能抛异常的判定。
 * @returns {{ok: true, value: T} | {ok: false, error: string}}
 */
function safeRun(label, fn) {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `${label}: ${message}` }
  }
}

/**
 * 从配置值里取出"真正的值"，兼容 volatile 引用对象与普通值两种形态。
 *
 * 为什么需要它
 * ------------
 * 配置字段带 `.volatile()` 时，schemastery 不会给你一个原始值，而是给一个**引用对象**：
 *
 *     { get: () => current, [Symbol(cosmokit.volatile.write)]: (v) => ... }
 *
 * 它 `JSON.stringify` 出来是 `{}`（因为 `get` 是函数不参与序列化、`write` 是 symbol 键），
 * 看起来像"空对象"，其实值一直在 `get()` 里。官方判据是 `@deepseek-ai/cosmokit` 的
 * `isVolatile(v) === (write in v)`。
 *
 * 如果不经过这个函数直接判断（`config.enabled === true`），引用对象恒不等 `true`，
 * 于是配置"看起来开着、实际恒为默认值" —— 这类失效**完全静默、没有报错**，
 * 是本项目踩过两次的坑。
 *
 * 两种形态都要支持：经过 loader 解析的是引用对象；某些调用路径（单元测试、
 * 早绑定）拿到的是普通值。**混着用而不兼容，才是真正的坑。**
 *
 * @template T
 * @param {unknown} value - 配置里读出来的字段值，可能是 volatile 引用或普通值。
 * @param {T} fallback - 取不到时用的默认值。
 * @returns {T} 解引用后的真实值。
 */
function plain(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'object') {
    // 官方协议：`write` 是一个 symbol 键。用 try 包住，避免某些 getter 抛异常把门禁带崩。
    try {
      if (typeof value.get === 'function') {
        const resolved = value.get()
        return resolved === undefined ? fallback : resolved
      }
    } catch {
      return fallback
    }
  }
  return value
}

/**
 * 取一个安全的 logger。插件上下文里通常有 `ctx.logger`，单元测试/异常路径下没有。
 * @param {object} ctx
 * @returns {{info: Function, warn: Function, error: Function}}
 */
function loggerOf(ctx) {
  const logger = ctx?.logger
  if (logger) return logger
  return { info() {}, warn() {}, error() {} }
}

// ---------------------------------------------------------------------------
// 状态落盘
// ---------------------------------------------------------------------------

/**
 * 会话的状态目录（默认 `.autonomy/`）。**必须落盘，不许只放内存** —— 会话重启就没了，
 * 而规格 §6.3 明确要求跨会话续跑靠这些文件，不是靠对话记忆。
 *
 * @param {string} cwd
 * @param {string} [dirName] - 配置里的 `stateDir`，默认 `.autonomy`。
 * @returns {string}
 */
function stateDirOf(cwd, dirName) {
  const name = typeof dirName === 'string' && dirName.trim() !== '' ? dirName.trim() : STATE_DIR
  return path.join(cwd, name)
}

/**
 * 从 agent 里取会话 id。
 *
 * 为什么用 `header.id` 而不是 `header.cwd` 当键
 * ---------------------------------------------
 * DSH 的 `SessionHeader` 里 `id` 是 **required**、`cwd` 是 **optional**
 * （见 `@deepseek-ai/dsh-session/src/types.ts`）。用 cwd 当状态键有两个问题：
 *   1. 同一工作目录下的多个会话会**共用同一个状态目录**，互相覆盖 snapshot；
 *   2. subagent 这类场景可能根本取不到 cwd。
 *
 * 取不到 id 时返回 `null`，由调用方决定怎么办 —— **绝不用时间戳/PID 之类猜一个**，
 * 那种猜测值会制造更难查的 bug。
 *
 * @param {object} agent
 * @returns {string|null}
 */
function sessionIdOf(agent) {
  const id = agent?.session?.header?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/**
 * 净化会话 id，只保留 `[A-Za-z0-9_-]`，防止它带路径分隔符把状态写到别处。
 *
 * @param {string} sessionId
 * @returns {string}
 */
function sanitizeSessionId(sessionId) {
  const cleaned = String(sessionId).replace(/[^A-Za-z0-9_-]/g, '')
  // 全被过滤掉时退回一个稳定常量，不返回空串（空串会让 path.join 少一层）。
  return cleaned === '' ? 'unknown-session' : cleaned
}

/**
 * **运行时状态**目录：`<cwd>/<stateDir>/sessions/<sessionId>/`。
 *
 * 这是层 3 的修复核心。原先 `checks.log` / `snapshot.*` / `BLOCKED.md` 直接落在
 * `<cwd>/.autonomy/`，同一个 cwd 下的所有会话共用一个文件 —— 实测 142 个会话共用，
 * `checks.log` 里 turn 号在 13 和 3 之间反复回落，证明至少两个会话在互相覆盖。
 * 快照被别的会话改掉之后，「连续两轮相同」这个判断**本身就不可信**。
 *
 * **分野（改这里时务必守住）**：
 *   - 运行时状态（checks.log / snapshot.* / BLOCKED.md）→ 按**会话**
 *   - 任务交付物（TASK.md / CHECKS.md / deliverables.txt / test.log / …）→ 按 **cwd**
 *
 * 一句话：**任务声明了什么按 cwd；这个会话跑到哪了按会话。**
 * 把交付物也搬进会话目录，会让每个新会话都得重建任务清单，反而更糟。
 *
 * `sessionId` 为 null 时**退回旧的 cwd 级目录**而不是新建随机目录：
 * 宁可退化成有 bug 的行为，也不要让状态写到一个下一刻就找不回来的地方。
 * 调用方应当把这件事记进日志（见 handler 里的 warn）。
 *
 * @param {string} cwd
 * @param {string|undefined} dirName - 配置里的 `stateDir`。
 * @param {string|null} sessionId
 * @returns {string}
 */
function sessionStateDirOf(cwd, dirName, sessionId) {
  const base = stateDirOf(cwd, dirName)
  if (sessionId === null) return base
  return path.join(base, 'sessions', sanitizeSessionId(sessionId))
}

/**
 * 追加一行到 `checks.log`；失败只记日志，不抛。
 * @param {string} dir
 * @param {string} line
 * @param {object} log
 */
function appendCheckLog(dir, line, log) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'checks.log'), `${line}\n`, 'utf8')
  } catch (error) {
    log.warn(`autonomy-gate: 写 checks.log 失败（已忽略）：${error?.message ?? error}`)
  }
}

/**
 * 写本轮快照，并把上一轮轮换成 `snapshot.prev`。
 *
 * 顺序：先落 `snapshot-<turn>.json` 与 `snapshot.prev`，最后才覆盖 `snapshot.current`。
 * 最后一步是"提交"——如果前面任何一步失败，`snapshot.current` 还是旧值，
 * 下一轮会拿它跟自己比，最多多判一次空转，不会静默丢状态。
 *
 * @param {string} dir
 * @param {number} turn
 * @param {string} snapshot - 本轮快照文本。
 * @param {string|null} previous - 上一轮快照文本（没有则 null）。
 * @param {object} log
 */
function writeSnapshot(dir, turn, snapshot, previous, log) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, `snapshot-${turn}.json`),
      JSON.stringify({ turn, at: new Date().toISOString(), snapshot }, null, 2),
      'utf8',
    )
    if (typeof previous === 'string' && previous !== '') {
      fs.writeFileSync(path.join(dir, 'snapshot.prev'), previous, 'utf8')
    }
    fs.writeFileSync(path.join(dir, 'snapshot.current'), snapshot, 'utf8')
  } catch (error) {
    log.warn(`autonomy-gate: 写快照失败（已忽略）：${error?.message ?? error}`)
  }
}

/**
 * 触发空转或达到拦截上限时写 `BLOCKED.md`。追加而不是覆盖，因为规格要求
 * 「已排除」段可以累积多行。
 *
 * @param {string} dir
 * @param {string} body
 * @param {object} log
 */
function writeBlocked(dir, body, log) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'BLOCKED.md')
    const header = fs.existsSync(file) ? '' : '# BLOCKED\n\n'
    fs.appendFileSync(file, `${header}${body}\n\n`, 'utf8')
  } catch (error) {
    log.warn(`autonomy-gate: 写 BLOCKED.md 失败（已忽略）：${error?.message ?? error}`)
  }
}

// ---------------------------------------------------------------------------
// 输入装配
// ---------------------------------------------------------------------------

/**
 * 把状态目录里的文件读成门禁要的形状。
 *
 * `deliverables.txt` 的每一行是一个相对会话 cwd 的路径，这里逐个 `test -s`。
 * 推断适用性用 TASK.md + CHECKS.md 的全文做语料 —— 这是启发式，判不准就 skip。
 *
 * @param {string} cwd
 * @param {string} [dirName] - 配置里的 `stateDir`。
 * @returns {object} `runAllGates` 的入参。
 */
function buildGateInputs(cwd, dirName, sessionId) {
  // ⚠️ 这里是分野最容易踩错的地方：同一个函数里要读两类文件，路径规则不同。
  //
  //   deliverableDir —— 任务交付物，**按 cwd**（多个会话看的是同一份任务声明）
  //   stateDir       —— 运行时状态，**按会话**（每个会话各自的推进进度）
  //
  // 曾经两者都用 cwd，导致 checks.log 被同 cwd 下的所有会话互相覆盖。
  // 改这个函数时：新增的「交付物」用 deliverableDir，「状态」用 stateDir。
  const deliverableDir = stateDirOf(cwd, dirName)
  const stateDir = sessionStateDirOf(cwd, dirName, sessionId)
  const readDeliverable = (name) => readTextSafe(path.join(deliverableDir, name))
  const readState = (name) => readTextSafe(path.join(stateDir, name))

  const task = readDeliverable('TASK.md')
  const checks = readDeliverable('CHECKS.md')
  const deliverablesText = readDeliverable('deliverables.txt')

  const deliverables =
    typeof deliverablesText === 'string'
      ? deliverablesText
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '' && !line.startsWith('#'))
          .map((line) => probeFile(path.isAbsolute(line) ? line : path.join(cwd, line)))
      : null

  const applicability = inferApplicability(`${task ?? ''}\n${checks ?? ''}`)

  return {
    task,
    deliverables,
    checks,
    // ── 运行时状态：本会话自己的 ──
    //
    // checksLog 是 G2 的输入，但它同时是「这个会话跑过哪些验收」的运行时记录。
    // 按会话读：别的会话跑的验收，不算这个会话跑过。
    checksLog: readState('checks.log'),

    // ── 交付物（含 G3–G6 的证据文件）：按 cwd ──
    testLog: readDeliverable('test.log'),
    e2eMatrix: readDeliverable('e2e-matrix.md'),
    receipt: readDeliverable('RECEIPT.md'),
    report: readDeliverable('REPORT_DRAFT.md'),
    goChanged: applicability.goChanged,
    behaviourChanged: applicability.behaviourChanged,
    applicability,
  }
}

// ---------------------------------------------------------------------------
// 反馈渲染
// ---------------------------------------------------------------------------

/**
 * 把门禁结果渲染成给模型看的一段话。
 *
 * 这不是「请自主推进」那种口号，而是**可执行反馈**：哪一道没过、差什么（带数字）、
 * 下一步打什么命令。模型拿到这段就可以直接动手，不需要再猜。
 *
 * @param {object[]} failed - 未通过的门禁结果。
 * @param {{idle: boolean, idleReason: string, blockedRound: number, maxBlocks: number}} info
 * @returns {string}
 */
function renderFeedback(failed, info) {
  const lines = []
  lines.push('## Autonomy Gate：这一轮还不能交回')
  lines.push('')
  lines.push(
    `${failed.length} 道完成判据未通过。这不是建议，是回合边界的硬门禁：按规格 ` +
      `agent-autonomy.md §3.1，「任何一条为假，既不许说完成，也不许问人」。`,
  )
  lines.push('')
  for (const gate of failed) {
    lines.push(`### ${gate.id} 未通过：${gate.summary}`)
    for (const item of gate.detail?.next ?? []) lines.push(item)
    const sample = gate.detail?.items
    if (Array.isArray(sample) && sample.length > 0) {
      lines.push('具体条目：')
      for (const line of sample) lines.push(`  ${line}`)
    }
    lines.push('')
  }
  if (info.idle) {
    lines.push('### §6.2 空转判据命中')
    lines.push('')
    lines.push(info.idleReason)
    lines.push('上一轮你说要干的事，这一轮七道门禁的快照跟上一轮一模一样 —— 说明没有推进。')
    lines.push('必须换一个策略维度（规格 §6.1：换证据源 / 换粒度 / 换环境 / 换实现路径 / 降要求），')
    lines.push('不许在同一个维度再试一遍。')
    lines.push('')
  }
  lines.push(
    `（本会话本轮已被此门禁拦了第 ${info.blockedRound} 次；达到 ${info.maxBlocks} 次后自动放行` +
      `并把原因写进 .autonomy/BLOCKED.md。）`,
  )
  return lines.join('\n')
}

/**
 * 把渲染好的反馈做成一条 user 消息。
 *
 * `kind` 用 `'user'` 而不是自造类型：`MessageSourceMap` 是封闭联合，乱造会渲染失败。
 * 用 `user` 的代价是它看起来像用户说话 —— 所以正文开头第一行就写明这是自动门禁，
 * 避免模型把它当成人类的新指令去复述。
 *
 * @param {string} text
 * @returns {object}
 */
function feedbackMessage(text) {
  return createUserMessage({
    content: [
      {
        type: 'text',
        text: `[autonomy-gate] 以下是自动门禁对你上一轮交回时的判定，不是用户发言。\n\n${text}`,
      },
    ],
    source: { kind: 'user' },
  })
}

// ---------------------------------------------------------------------------
// 门禁状态
// ---------------------------------------------------------------------------

/**
 * 每个 agent 的运行时状态。
 *
 * 注意这里存的**只有**「本轮拦了几次」这种跨调用游标；所有判定依据和判定结果
 * 都落盘。会话重启后从盘上重建，不会因为内存丢了就静默行为不同。
 */
class GateState {
  /** @param {object} agent */
  constructor(agent) {
    this.agent = agent
    this.turn = 0
    this.blockedThisTurn = 0
    this.totalBlocked = 0
  }

  /** 新回合开始：重置本回合的计数，但保留总计。 */
  rollTurn(turn) {
    if (turn === this.turn) return
    this.turn = turn
    this.blockedThisTurn = 0
  }
}

// ---------------------------------------------------------------------------
// 插件本体
// ---------------------------------------------------------------------------

/** 插件名。 */
export const name = 'autonomy-gate'

/** 依赖的服务：只需要能往 agent 里说话，不需要 tools / systemPrompt。 */
export const inject = ['agents']

/**
 * 插件配置。
 *
 * **`enabled` 默认 `false`，这一条是刻意的**：这是强拦截插件，默认开会让所有人
 * 第一天就被卡住，然后被卸载。装完不打扰任何人，用户自己去设置页打开。
 *
 * **每个字段都必须加 `.volatile()`**，这不是可选项，有两个互相独立的理由：
 *
 * 1. **不加，设置页整条消失。** `dsh-settings` 的 `volatileForm()` 只认带
 *    `meta.volatile` 的节点；一个都没有时返回 `undefined`，而 `describe()` 里
 *    `if (form === undefined) return []` 会**把整条记录丢弃** —— 用户在设置页
 *    根本看不到这个插件（不是"表单为空"，是整行不渲染）。
 *
 * 2. **加了，字段值变成引用对象。** 这是 `.volatile()` 的固有语义：它给的是
 *    `{ get(), [Symbol(cosmokit.volatile.write)] }` 而不是原始值。直接写
 *    `config.enabled === true` 会恒假，门禁"看起来开着、实际恒关"，且**完全静默**。
 *
 * 正确的用法是：字段声明 `.volatile()`，读取时一律过 `plain()`（见文件上方）。
 * 两者必须配套 —— 只做一半就是本项目踩过两次的坑。
 *
 * 字段的 `.description()` 会变成设置页表单的说明文字。
 */
export const Config = z.object({
  enabled: z
    .boolean()
    .default(false)
    .description('总开关。默认关闭；打开后回合关闭前会跑 G0–G6 七道门禁。')
    .volatile(),
  maxBlocks: z
    .number()
    .default(DEFAULT_MAX_BLOCKS)
    .description('同一回合最多拦几次。到顶就放行并写 BLOCKED.md —— 宁可漏拦，不可把会话卡死。')
    .volatile(),
  idleDetection: z
    .boolean()
    .default(true)
    .description('启用 §6.2 空转判据：连续两轮门禁快照完全相同就拦住，不许交回。')
    .volatile(),
  skipAsPass: z
    .boolean()
    .default(true)
    .description('门禁判定为「不适用」（skip）时是否放行。默认放行，纯文档任务不该被 G3 卡住。')
    .volatile(),
  stateDir: z
    .string()
    .default(STATE_DIR)
    .description(
      '状态目录名，相对会话工作目录。默认 .autonomy；改成别的名字可以让门禁与用户自己的目录错开。',
    )
    .volatile(),
  feedbackLanguage: z
    .string()
    .default('zh')
    .description('回传反馈的语言（zh / en）。只影响拦截时给模型看的那段话。')
    .volatile(),
})

/**
 * 把一份插件配置解析成运行时要用的普通值。
 *
 * **每个字段都必须过 `plain()`**：字段带 `.volatile()`，`apply` 拿到的是引用对象
 * 而不是原始值，直接比较/取值会恒走默认分支（见 `plain` 的注释）。
 *
 * 六个字段逐个列出、逐个解引用，不做任何"看起来等价"的简写 —— 少写一个就是
 * 一处静默失效，而静默失效正是这个插件最不该犯的错。
 *
 * 之所以做成模块级函数而不是 `apply` 里的闭包：闭包没法被单元测试直接调用，
 * 而"配置到底解析成什么"恰恰是踩过两次坑的地方，必须能被断言钉住。
 *
 * @param {object|undefined} config - 插件配置（可能是 volatile 引用，也可能是普通值）。
 * @returns {{enabled: boolean, maxBlocks: number, idleDetection: boolean, skipAsPass: boolean, stateDir: string, feedbackLanguage: string}}
 */
export function resolveConfig(config) {
  // 1/6 总开关：必须严格等于 true，才算打开。
  const enabled = plain(config?.enabled, false) === true

  // 2/6 拦截上限：非有限数字（NaN/字符串/引用对象解不出值）一律回落默认。
  const rawMaxBlocks = plain(config?.maxBlocks, DEFAULT_MAX_BLOCKS)
  const maxBlocks = Number.isFinite(rawMaxBlocks) ? Math.max(1, rawMaxBlocks) : DEFAULT_MAX_BLOCKS

  // 3/6 空转判据：只有显式 false 才关，其余（含解不出值）按开处理。
  const idleDetection = plain(config?.idleDetection, true) !== false

  // 4/6 skip 是否放行：同上，默认放行。
  const skipAsPass = plain(config?.skipAsPass, true) !== false

  // 5/6 状态目录名：非空字符串才认，否则回落 .autonomy。
  const rawStateDir = plain(config?.stateDir, STATE_DIR)
  const stateDir =
    typeof rawStateDir === 'string' && rawStateDir.trim() !== '' ? rawStateDir.trim() : STATE_DIR

  // 6/6 反馈语言：非空字符串才认，否则 zh。
  const rawLanguage = plain(config?.feedbackLanguage, 'zh')
  const feedbackLanguage =
    typeof rawLanguage === 'string' && rawLanguage.trim() !== '' ? rawLanguage.trim() : 'zh'

  return { enabled, maxBlocks, idleDetection, skipAsPass, stateDir, feedbackLanguage }
}

/**
 * 应用插件。
 *
 * 挂载点只有一个：`agent/turn-stopping`。它的语义是「回合即将关闭，模型不欠响应、
 * 没有活跃 tool call」—— 这正是 G0–G6 唯一正确的检查时刻。挂早了会在工具还在跑
 * 的时候误判，挂晚了回合已经关了、拦不住。
 *
 * **listener 是常驻注册的**，即使 `enabled` 为 false。代价是每个回合一次立即返回的
 * 函数调用（可忽略），换来的是"在设置页打开开关、下个回合就生效"—— 如果要重启
 * 才生效，用户会以为插件坏了。关闭态的零成本由 listener 第一行的早返保证。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config
 */
export function apply(ctx, config) {
  const log = loggerOf(ctx)

  /**
   * 现读配置。不能让 `apply` 时读一次就缓存住 —— 设置页改完要能立刻生效。
   *
   * 实体在模块级的 `resolveConfig`（那样才能单测），这里只是拿住本次激活的 config。
   */
  const resolve = () => resolveConfig(config)

  /** @type {WeakMap<object, GateState>} */
  const states = new WeakMap()

  /**
   * 取（或建）一个 agent 的门禁状态。
   * @param {object} agent
   * @returns {GateState}
   */
  const stateOf = (agent) => {
    let state = states.get(agent)
    if (state === undefined) {
      state = new GateState(agent)
      states.set(agent, state)
    }
    return state
  }

  /**
   * 会话的工作目录。门禁文件都相对它解析。
   * @param {object} agent
   * @returns {string|null}
   */
  const cwdOf = (agent) => {
    const cwd = agent?.session?.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') return cwd
    return null
  }

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    // 关闭态：立即返回。这是默认路径，必须便宜。
    if (!resolve().enabled) return

    // 整段逻辑裹在 try/catch 里：门禁的任何 bug 都不许让回合交不回去。
    try {
      const options = resolve()
      const state = stateOf(agent)
      state.rollTurn(turn)

      const cwd = cwdOf(agent)
      if (cwd === null) {
        log.warn('autonomy-gate: 拿不到会话工作目录，本轮跳过门禁')
        return
      }

      // 0) 会话 id：运行时状态按它隔离（层 3 修复）。
      //
      //    拿不到就退回 cwd 级目录（旧行为），并记一条 warn —— **不猜**。
      //    用时间戳/PID 猜一个"看起来唯一"的值，会把状态写到下次找不回来的地方，
      //    制造比原 bug 更难查的问题。
      const sessionId = sessionIdOf(agent)
      if (sessionId === null) {
        log.warn(
          'autonomy-gate: 取不到 session.header.id，运行时状态退回 cwd 级目录；' +
            '多个会话可能互相覆盖 checks.log/snapshot',
        )
      }

      // 1) 装配输入 + 跑门禁，全程 safeRun 兜底。
      const run = safeRun('run-gates', () => {
        const inputs = buildGateInputs(cwd, options.stateDir, sessionId)
        return { inputs, outcome: runAllGates(inputs, { skipAsPass: options.skipAsPass }) }
      })
      if (!run.ok) {
        // 门禁自己挂了 → 记录并放行。这是硬要求，不是可选项。
        log.warn(`autonomy-gate: 门禁执行失败，已放行：${run.error}`)
        return
      }
      const { outcome } = run.value
      // 运行时状态（checks.log / snapshot.* / BLOCKED.md）一律写到**会话级**目录。
      // 交付物仍按 cwd 读，见 buildGateInputs 里的分野注释。
      const dir = sessionStateDirOf(cwd, options.stateDir, sessionId)
      const stamp = new Date().toISOString()

      // 2) 空转判据（§6.2）：跟上一轮比。必须在写本轮快照之前读。
      //
      //    前提：只有"确实有活可干"时，"快照没变"才说明空转。纯对话回合
      //    （没有 TASK.md、没有交付物、没有验收变更）本来就不该有状态变化，
      //    那种"没变"不携带失败信息 —— 见 gates.js 的 hasPendingWork 注释。
      const previous = readTextSafe(path.join(dir, 'snapshot.current'))
      let idle = { idle: false, reason: 'disabled' }
      if (options.idleDetection) {
        const pending = safeRun('has-pending-work', () =>
          hasPendingWork(run.value.inputs, { blockedRound: state.blockedThisTurn }),
        )
        idle = pending.ok
          ? detectIdle(previous, outcome.snapshot, pending.value)
          : { idle: false, reason: `待办探测失败，放行：${pending.error}` }
        if (pending.ok && !pending.value.pending) {
          // 记账：这一轮没判空转是因为"没活可干"，不是因为有推进。
          // 写进 checks.log 便于事后区分「真的在动」和「本来就没任务」。
          appendCheckLog(dir, `${stamp} turn=${turn} IDLE_SKIP ${pending.value.reason}`, log)
        }
      }

      // 3) 落盘：checks.log 每轮追加一行，快照每轮一份。落盘失败只 warn，不影响判定。
      const summaryLine = outcome.results.map((item) => `${item.id}=${item.status}`).join(' ')
      appendCheckLog(
        dir,
        `${stamp} turn=${turn} ${summaryLine}${idle.idle ? ' IDLE=1' : ''}`,
        log,
      )
      writeSnapshot(dir, turn, outcome.snapshot, previous, log)

      // 4) 该不该拦。
      if (!outcome.blocked && !idle.idle) return

      // 5) 拦太多次就放行 —— 防止一个有 bug 的门禁把会话锁死。
      if (state.blockedThisTurn >= options.maxBlocks) {
        const reason = `本轮已拦截 ${state.blockedThisTurn} 次，达到上限 ${options.maxBlocks}，放行`
        log.warn(`autonomy-gate: ${reason}`)
        appendCheckLog(dir, `${stamp} turn=${turn} RELEASED ${reason}`, log)
        writeBlocked(
          dir,
          [
            `## turn ${turn} 门禁放行（达到拦截上限）`,
            '',
            `- 原因：${reason}`,
            `- 仍未通过：${outcome.failed.map((item) => item.id).join(', ') || '无'}`,
            `- 已排除：门禁在 ${options.maxBlocks} 次拦截内无法被满足，继续拦下去只会空转`,
            `- 建议：人工确认任务是否真的没做完；如果怀疑是门禁误判，把判定行贴进 issue`,
          ].join('\n'),
          log,
        )
        return
      }

      // 6) 拦。用 steer（→ next-step）而不是 followup（→ next-turn）：
      //    只有 next-step 能让回合循环不 break。这是唯一真正生效的拦截方式。
      const blockedRound = state.blockedThisTurn + 1
      const feedback = renderFeedback(outcome.failed, {
        idle: idle.idle,
        idleReason: idle.reason,
        blockedRound,
        maxBlocks: options.maxBlocks,
      })
      agent.steer(feedbackMessage(feedback))
      state.blockedThisTurn = blockedRound
      state.totalBlocked += 1

      appendCheckLog(
        dir,
        `${stamp} turn=${turn} BLOCKED round=${blockedRound} ` +
          `failed=${outcome.failed.map((item) => item.id).join(',') || '-'}` +
          `${idle.idle ? ' idle=1' : ''}`,
        log,
      )
      if (idle.idle) {
        writeBlocked(
          dir,
          [
            `## turn ${turn} 空转（§6.2）`,
            '',
            '- 判定：连续两轮门禁快照完全相同',
            '- 已排除：上一轮声称要推进的事项，本轮没有任何门禁状态变化',
            '- 下一步：换策略维度（§6.1）。同一维度再试一次不算推进。',
          ].join('\n'),
          log,
        )
      }
      log.info(
        `autonomy-gate: turn ${turn} 拦截（第 ${blockedRound} 次），未通过 ` +
          `${outcome.failed.map((item) => item.id).join(',') || '无'}${idle.idle ? ' + 空转' : ''}`,
      )
    } catch (error) {
      // 最后一层兜底：走到这里说明上面某处有 bug。记录，放行，绝不卡住回合。
      log.error(
        `autonomy-gate: turn-stopping 处理异常，已放行：${
          error instanceof Error ? (error.stack ?? error.message) : String(error)
        }`,
      )
    }
  })

  // 设置页：把 Config 投影成表单。disposer 挂到插件 effect 上，
  // 否则插件卸载后策略还留着，会挡住同实例的重新注册。
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: true }))
  })

  log.info('autonomy-gate: 已装载 listener（当前 enabled 状态由配置实时决定）')
}

/** 供单元测试直接使用的纯函数（不在插件运行路径上）。 */
export { FAIL, PASS, SKIP, serializeSnapshot, detectIdle, hasPendingWork, plain }
