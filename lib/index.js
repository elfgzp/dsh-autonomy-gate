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
function buildGateInputs(cwd, dirName) {
  const dir = stateDirOf(cwd, dirName)
  const read = (name) => readTextSafe(path.join(dir, name))

  const task = read('TASK.md')
  const checks = read('CHECKS.md')
  const deliverablesText = read('deliverables.txt')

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
    checksLog: read('checks.log'),
    testLog: read('test.log'),
    e2eMatrix: read('e2e-matrix.md'),
    receipt: read('RECEIPT.md'),
    report: read('REPORT_DRAFT.md'),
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
 * **不要给这些字段加 `.volatile()`**（实机验证过的坑，见 README「踩坑」）。
 * 在这版 `@deepseek-ai/schemastery` 里，`.volatile()` 会把字段值解析成空对象 `{}`
 * 而不是实际值 —— 结果是 `enabled` 永远是 `{}`，`config?.enabled === true` 恒假，
 * 门禁静默永不生效，而且没有任何报错。
 *
 * 热更新不需要 `.volatile()`：listener 是常驻注册的、每次调用都现读闭包里的
 * `config`（见 `apply` 里的 `resolve`），所以设置页一勾"启用"，下一个回合就生效。
 *
 * 用 schemastery 定义的好处是设置页几乎免费 —— `ctx.settings.configure({ auto: true })`
 * 会把这份 schema 投影成表单。字段的 `.description()` 就是表单说明。
 */
export const Config = z.object({
  enabled: z
    .boolean()
    .default(false)
    .description('总开关。默认关闭；打开后回合关闭前会跑 G0–G6 七道门禁。'),
  maxBlocks: z
    .number()
    .default(DEFAULT_MAX_BLOCKS)
    .description('同一回合最多拦几次。到顶就放行并写 BLOCKED.md —— 宁可漏拦，不可把会话卡死。'),
  idleDetection: z
    .boolean()
    .default(true)
    .description('启用 §6.2 空转判据：连续两轮门禁快照完全相同就拦住，不许交回。'),
  skipAsPass: z
    .boolean()
    .default(true)
    .description('门禁判定为「不适用」（skip）时是否放行。默认放行，纯文档任务不该被 G3 卡住。'),
  stateDir: z
    .string()
    .default(STATE_DIR)
    .description(
      '状态目录名，相对会话工作目录。默认 .autonomy；改成别的名字可以让门禁与用户自己的目录错开。',
    ),
  feedbackLanguage: z
    .string()
    .default('zh')
    .description('回传反馈的语言（zh / en）。只影响拦截时给模型看的那段话。'),
})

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
   * @returns {{enabled: boolean, maxBlocks: number, idleDetection: boolean, skipAsPass: boolean, feedbackLanguage: string}}
   */
  const resolve = () => ({
    enabled: config?.enabled === true,
    maxBlocks:
      Number.isFinite(config?.maxBlocks) ? Math.max(1, config.maxBlocks) : DEFAULT_MAX_BLOCKS,
    idleDetection: config?.idleDetection !== false,
    skipAsPass: config?.skipAsPass !== false,
    stateDir: typeof config?.stateDir === 'string' && config.stateDir.trim() !== ''
      ? config.stateDir.trim()
      : STATE_DIR,
    feedbackLanguage: config?.feedbackLanguage ?? 'zh',
  })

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

      // 1) 装配输入 + 跑门禁，全程 safeRun 兜底。
      const run = safeRun('run-gates', () => {
        const inputs = buildGateInputs(cwd, options.stateDir)
        return { inputs, outcome: runAllGates(inputs, { skipAsPass: options.skipAsPass }) }
      })
      if (!run.ok) {
        // 门禁自己挂了 → 记录并放行。这是硬要求，不是可选项。
        log.warn(`autonomy-gate: 门禁执行失败，已放行：${run.error}`)
        return
      }
      const { outcome } = run.value
      const dir = stateDirOf(cwd, options.stateDir)
      const stamp = new Date().toISOString()

      // 2) 空转判据（§6.2）：跟上一轮比。必须在写本轮快照之前读。
      const previous = readTextSafe(path.join(dir, 'snapshot.current'))
      const idle = options.idleDetection
        ? detectIdle(previous, outcome.snapshot)
        : { idle: false, reason: 'disabled' }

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
export { FAIL, PASS, SKIP, serializeSnapshot, detectIdle }
