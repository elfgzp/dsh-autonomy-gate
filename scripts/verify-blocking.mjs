/**
 * 端到端验证：门禁到底拦不拦得住回合？
 *
 * 这个脚本不 mock 事件 —— 它起一个真的 Cordis Context，把插件的 `apply` 跑起来，
 * 然后**按 dshturn 循环的真实逻辑**手动派发 `agent/turn-stopping`：
 *
 *     if (turnEnds && inbox.nextStep.length === 0) {
 *       await dispatch.serial('agent/turn-stopping', { turn, signal })
 *     }
 *     if (turnEnds && inbox.nextStep.length === 0) break   // ← 拦住的唯一方式
 *
 * 所以这里断言的不是「listener 被调用了」，而是**「派发之后 inbox.next_step
 * 里到底有没有东西」** —— 那个才是回合会不会关闭的判据。
 *
 * 跑法：`node scripts/verify-blocking.mjs`
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Context } from '@deepseek-ai/cordis'

import { apply, Config } from '../lib/index.js'

let passed = 0
let failed = 0
const failures = []

/**
 * @param {string} label
 * @param {boolean} condition
 * @param {string} [detail]
 */
function check(label, condition, detail) {
  if (condition) passed += 1
  else {
    failed += 1
    failures.push(`${label}${detail ? `：${detail}` : ''}`)
  }
}

/**
 * 造一个假 agent：只需要 `session.header.cwd` 和 `steer()`。
 *
 * `steer()` 在这里**照着真实现的行为**把消息塞进 `inbox['next-step']`：
 * 真 agent 的 `steer(input)` 是 `this.send(input, 'next-step', true)`，最终落到
 * `inbox.splice('next-step', ...)`。所以我们记录的 `inbox` 就是回合循环里
 * `this.inbox.nextStep.length === 0` 的那个东西。
 *
 * 这样测试断言的就是**真正的判据**，而不是"listener 有没有被调用"：
 *   turnStaysOpen(agent) === true  ⇔  turn 循环不会 break  ⇔  回合没关
 *
 * @param {string} cwd
 */
function fakeAgent(cwd) {
  const steered = []
  const inbox = { 'next-step': [], 'next-turn': [] }
  return {
    steered,
    inbox,
    session: { header: { cwd } },
    steer(message) {
      steered.push(message)
      inbox['next-step'].push(message) // 真实现：send(message, 'next-step', true)
    },
  }
}

/**
 * 回合关不关 —— 就是 dshturn 循环里那一行判断的等价物。
 * @param {object} agent
 * @returns {boolean} true 表示回合会被拦住（不会 break），false 表示会正常关闭。
 */
function turnBlocked(agent) {
  return agent.inbox['next-step'].length > 0
}

/**
 * 按 dshturn 循环的真实顺序派发 turn-stopping，然后判断回合关不关。
 *
 * 用 `ctx.serial(...)` 而不是 `ctx.emit(...)`：真实现里这个事件是 **serial 模式**
 * （`this.dispatch.serial("agent/turn-stopping", ...)`），意思是它会 await 每个
 * listener 跑完，再继续判断回合边界。用 emit 派发会得到错误的时序。
 *
 * 注意：这里**不加可选链**。之前写成 `ctx.dispatch?.(...)`，而 Context 上根本没有
 * `dispatch` 方法 —— 可选链把"方法不存在"这件事静默吞掉了，测试变成什么都没干
 * 却显示通过。测试代码里的可选链是最危险的一种"看起来通过"。
 *
 * @param {Context} ctx
 * @param {object} agent
 * @param {number} turn
 */
async function dispatchTurnStopping(ctx, agent, turn) {
  if (typeof ctx.serial !== 'function') {
    throw new Error('测试环境异常：Context 上没有 serial()，无法派发 serial 模式事件')
  }
  await ctx.serial('agent/turn-stopping', {
    agent,
    turn,
    signal: new AbortController().signal,
  })
}

/**
 * 造一个临时的会话工作目录，并按需要写入 `.autonomy/` 下的文件。
 * @param {Record<string, string|null>} files
 * @returns {string}
 */
function makeWorkspace(files) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-gate-e2e-'))
  const dir = path.join(cwd, '.autonomy')
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    if (content === null) continue
    fs.writeFileSync(path.join(dir, name), content, 'utf8')
  }
  return cwd
}

/**
 * 起一个装了插件的 Context。
 *
 * `apply` 直接调用（不依赖 cordis 的 ready 时序），因为插件本体只做两件事：
 * 注册一个 listener、注册一次 settings 策略。两件都是同步的。
 *
 * @param {object} config
 * @param {{cwd: string}} opts
 */
async function startContext(config, opts) {
  const ctx = new Context()
  // 插件 inject 了 'agents'。真运行时由 cordis 注入，这里手动 provide。
  if (typeof ctx.provide === 'function') {
    ctx.provide('agents', { list: () => [], withInitiator: (_x, fn) => fn() })
  }
  apply(ctx, config)
  return ctx
}

/**
 * 让最近一轮的 checks.log 内容可读。
 * @param {string} cwd
 */
function readLogs(cwd) {
  try {
    return fs.readFileSync(path.join(cwd, '.autonomy', 'checks.log'), 'utf8')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// 场景 1：默认关闭 —— 装完不打扰任何人
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({ 'TASK.md': '- [ ] 还有一堆没做完\n' })
  const agent = fakeAgent(cwd)
  const ctx = await startContext({ enabled: false }, { cwd })
  await dispatchTurnStopping(ctx, agent, 1)

  check('默认关闭时不拦截', agent.steered.length === 0, `steer 被调了 ${agent.steered.length} 次`)
  check('默认关闭时回合会正常关闭（inbox.next-step 为空）', turnBlocked(agent) === false)
  check('默认关闭时不写任何状态文件', readLogs(cwd) === '', `checks.log 有内容：${readLogs(cwd)}`)
  check(
    '默认关闭时不创建 checks.log',
    !fs.existsSync(path.join(cwd, '.autonomy', 'checks.log')),
  )
}

// ---------------------------------------------------------------------------
// 场景 2：打开后，门禁不过 → 真的拦住
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({
    'TASK.md': '- [ ] 建插件骨架\n- [ ] 写 README\n',
    'CHECKS.md': '- G1 a\n- G2 b\n',
    'checks.log': 'EXIT 0',
  })
  const agent = fakeAgent(cwd)
  const ctx = await startContext({ enabled: true }, { cwd })
  await dispatchTurnStopping(ctx, agent, 1)

  check('门禁不过时确实 steer 了', agent.steered.length === 1)
  check(
    '★ 回合被真正拦住（inbox.next-step 非空 → turn 循环不 break）',
    turnBlocked(agent) === true,
  )

  const feedback = agent.steered[0]?.content?.[0]?.text ?? ''
  check('反馈里点名了 G0', feedback.includes('G0'), `反馈片段：${feedback.slice(0, 120)}`)
  check('反馈里点名了 G2', feedback.includes('G2'))
  check('反馈里带了具体数字（2 条未勾选）', /2 条目标未勾选/.test(feedback))
  check('反馈里给了可复制的下一步命令', feedback.includes('grep -n'))
  check('反馈里声明了自己不是用户发言', feedback.includes('[autonomy-gate]'))

  check('拦截时检查了七道门禁', /G0=\w+ G1=\w+ G2=\w+ G3=\w+ G4=\w+ G5=\w+ G6=\w+/.test(readLogs(cwd)), readLogs(cwd))
  check('拦截写进了 checks.log', readLogs(cwd).includes('BLOCKED'))
  check(
    '快照落盘了',
    fs.existsSync(path.join(cwd, '.autonomy', 'snapshot-1.json')),
  )
  check(
    'snapshot.current 落盘了',
    fs.existsSync(path.join(cwd, '.autonomy', 'snapshot.current')),
  )
}

// ---------------------------------------------------------------------------
// 场景 3：全绿 → 不拦
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({
    'TASK.md': '- [x] 建插件骨架\n- [x] 写 README\n',
    'CHECKS.md': '- G1 a\n',
    'checks.log': 'EXIT 0\n',
    // deliverables.txt 里的路径相对会话 cwd 解析，所以必须先真的造出这些文件
    'deliverables.txt': 'artifact.js\n',
    'RECEIPT.md': 'MR 链接: 无（仅本地提交）\n部署地址: 未部署\n',
  })
  fs.writeFileSync(path.join(cwd, 'artifact.js'), 'export const ok = true\n', 'utf8')
  const agent = fakeAgent(cwd)
  const ctx = await startContext({ enabled: true }, { cwd })
  await dispatchTurnStopping(ctx, agent, 1)
  check('全绿时不拦', agent.steered.length === 0, `仍然 steer 了：${agent.steered[0]?.content?.[0]?.text?.slice(0, 300)}`)
  check('全绿时回合正常关闭', turnBlocked(agent) === false)
}

// 补一条：交付物是空文件时必须拦 —— 「空文件比没有文件更坏」
{
  const cwd = makeWorkspace({
    'TASK.md': '- [x] 做完了\n',
    'CHECKS.md': '- G1 a\n',
    'checks.log': 'EXIT 0\n',
    'deliverables.txt': 'empty.js\n',
  })
  fs.writeFileSync(path.join(cwd, 'empty.js'), '', 'utf8')
  const agent = fakeAgent(cwd)
  const ctx = await startContext({ enabled: true }, { cwd })
  await dispatchTurnStopping(ctx, agent, 1)
  check('交付物是空文件时拦', agent.steered.length === 1)
  check('空文件 → 回合被拦住', turnBlocked(agent) === true)
  const text = agent.steered[0]?.content?.[0]?.text ?? ''
  check('反馈里点名了 G1 且说清是空文件', text.includes('G1') && text.includes('空'), text.slice(0, 300))
}

// ---------------------------------------------------------------------------
// 场景 4：§6.2 空转 —— 两轮快照一样就拦住
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({
    // 故意让 G0 永远不过：这样两轮快照一定相同，模拟"说了要推进但没动"
    'TASK.md': '- [ ] 一件永远不做的事\n',
  })
  const agent = fakeAgent(cwd)
  const ctx = await startContext({ enabled: true }, { cwd })

  await dispatchTurnStopping(ctx, agent, 1)
  const afterFirst = agent.steered.length
  await dispatchTurnStopping(ctx, agent, 2)
  const afterSecond = agent.steered.length

  check('第一轮就被拦（G0 未闭合）', afterFirst === 1)
  check('第二轮仍然被拦', afterSecond === 2)

  const second = agent.steered[1]?.content?.[0]?.text ?? ''
  check('第二轮反馈里出现空转判据', second.includes('§6.2 空转判据命中'), second.slice(0, 300))
  check('第二轮写了 BLOCKED.md（空转）', fs.readFileSync(path.join(cwd, '.autonomy', 'BLOCKED.md'), 'utf8').includes('空转'))
}

// ---------------------------------------------------------------------------
// 场景 5：拦截上限 —— 到顶必须放行，绝不锁死
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({ 'TASK.md': '- [ ] 永远不过的门禁\n' })
  const agent = fakeAgent(cwd)
  const ctx = await startContext({ enabled: true, maxBlocks: 2 }, { cwd })

  for (let turn = 1; turn <= 6; turn += 1) {
    await dispatchTurnStopping(ctx, agent, turn)
  }
  // 每回合上限 2 次；6 回合最多拦 12 次。但每回合只派发一次，所以每回合拦 1 次。
  check('每回合最多拦 maxBlocks 次', agent.steered.length === 6, `实际拦了 ${agent.steered.length} 次`)

  // 关键：同一个 turn 反复派发，必须在上限处放行。
  const cwd2 = makeWorkspace({ 'TASK.md': '- [ ] 永远不过的门禁\n' })
  const agent2 = fakeAgent(cwd2)
  const ctx2 = await startContext({ enabled: true, maxBlocks: 2 }, { cwd: cwd2 })
  for (let i = 0; i < 6; i += 1) await dispatchTurnStopping(ctx2, agent2, 1)
  check(
    `同一回合拦到 maxBlocks=2 次就放行（实际拦了 ${agent2.steered.length} 次）`,
    agent2.steered.length === 2,
  )
  check('放行原因写进了 BLOCKED.md', fs.readFileSync(path.join(cwd2, '.autonomy', 'BLOCKED.md'), 'utf8').includes('达到拦截上限'))
}

// ---------------------------------------------------------------------------
// 场景 6：门禁自己挂了 → 必须放行（这条是硬要求）
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({ 'TASK.md': '- [ ] x\n' })
  const agent = fakeAgent(cwd)
  // 让 session.header.cwd 抛异常 —— 模拟门禁执行环境出问题
  Object.defineProperty(agent.session, 'header', {
    get() {
      throw new Error('模拟：读会话头失败')
    },
  })
  const ctx = await startContext({ enabled: true }, { cwd })
  await dispatchTurnStopping(ctx, agent, 1)
  check('门禁自己挂了 → 放行，不拦', agent.steered.length === 0)
  check('门禁自己挂了 → 回合正常关闭（绝不卡死用户）', turnBlocked(agent) === false)

  // 另一种挂法：apply 之后 config 变成 null
  const cwd2 = makeWorkspace({ 'TASK.md': '- [ ] y\n' })
  const agent2 = fakeAgent(cwd2)
  const ctx2 = await startContext({ enabled: true }, { cwd: cwd2 })
  // 让 steer 抛异常（模拟 agent 已经被 dispose）
  agent2.steer = () => {
    throw new Error('模拟：agent 已释放')
  }
  let threw = false
  try {
    await dispatchTurnStopping(ctx2, agent2, 1)
  } catch {
    threw = true
  }
  check('steer 抛异常时 listener 不往外冒（否则会污染别人）', threw === false)
}

// ---------------------------------------------------------------------------
// 场景 7：热更新 —— 设置页打开开关，下一个回合就生效
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({ 'TASK.md': '- [ ] 没做完\n' })
  const agent = fakeAgent(cwd)
  const config = { enabled: false }
  const ctx = await startContext(config, { cwd })

  await dispatchTurnStopping(ctx, agent, 1)
  check('热更新前：关闭 → 不拦', agent.steered.length === 0)

  config.enabled = true
  await dispatchTurnStopping(ctx, agent, 2)
  check('热更新后：打开 → 立刻拦（不需要重启）', agent.steered.length === 1)
}

// ---------------------------------------------------------------------------
// 场景 8：skipAsPass=false 时，skip 也算拦
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({}) // 什么文件都没有 → 七道门禁全 skip
  const agent = fakeAgent(cwd)
  const ctx = await startContext({ enabled: true, skipAsPass: false }, { cwd })
  await dispatchTurnStopping(ctx, agent, 1)
  check('skipAsPass=false 时，全 skip 也拦', agent.steered.length === 1)
  check('skipAsPass=false → 回合被拦住', turnBlocked(agent) === true)

  const cwd2 = makeWorkspace({})
  const agent2 = fakeAgent(cwd2)
  const ctx2 = await startContext({ enabled: true, skipAsPass: true }, { cwd: cwd2 })
  await dispatchTurnStopping(ctx2, agent2, 1)
  check('skipAsPass=true 时，全 skip 放行（纯文档任务不该被卡）', agent2.steered.length === 0)
  check('skipAsPass=true → 回合正常关闭', turnBlocked(agent2) === false)
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

const total = passed + failed
if (failed > 0) {
  process.stderr.write(`\n✗ ${failed}/${total} 个断言失败：\n`)
  for (const line of failures) process.stderr.write(`  - ${line}\n`)
  process.exitCode = 1
} else {
  process.stdout.write(`✓ ${passed}/${total} 个断言全部通过\n`)
  process.stdout.write(
    [
      '',
      '验证的是什么：',
      '  · 派发 agent/turn-stopping 之后，agent.steer 到底有没有被调用',
      '    （= 真实现里 inbox["next-step"] 有没有被塞东西 = 回合会不会关闭）',
      '  · 默认关闭 / 打开后真拦 / 全绿放行 / 空转 / 拦截上限 / 自身故障降级 / 热更新 / skipAsPass',
      '',
      '没有验证的（诚实清单）：',
      '  · 没有在真实的 DSH 进程里跑（那需要装进 profile，属于 Lead 的动作）',
      '  · 用的是手写的假 agent，不是真 Agent 实例',
      '',
    ].join('\n'),
  )
}
