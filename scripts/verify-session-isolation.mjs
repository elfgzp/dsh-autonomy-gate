/**
 * 层 3 回归测试：运行时状态按会话隔离。
 *
 * 这个文件钉住三件事，缺一不可：
 *
 * 1. **会话隔离**（修 bug 本身）：两个会话共用同一 cwd 时，
 *    各自的 `checks.log` 里**不能出现对方的 turn 号**。
 *
 * 2. **交付物仍按 cwd**（防改过头）：`TASK.md` / `CHECKS.md` 必须还能从
 *    `<cwd>/.autonomy/` 读到。如果把它们也搬进会话目录，G0/G2 会永远 skip ——
 *    门禁看起来在跑，其实什么都没判。
 *
 * 3. **拿不到 sessionId 时不崩、不猜**：退回 cwd 级目录并继续工作，
 *    而不是写到一个编造的路径里。
 *
 * 真实事故背景：同一 cwd 下有 142 个会话共用 `<cwd>/.autonomy/`，
 * `checks.log` 里 turn 号在 13 和 3 之间反复回落（单会话 turn 只增不减），
 * 说明至少两个会话在互相覆盖快照 —— 于是「连续两轮相同」这个判断本身就不可信。
 *
 * 跑法：`node scripts/verify-session-isolation.mjs`
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Context } from '@deepseek-ai/cordis'

import { apply } from '../lib/index.js'

let passed = 0
const failures = []

/**
 * @param {string} label
 * @param {boolean} condition
 * @param {string} [detail]
 */
function check(label, condition, detail) {
  if (condition) passed += 1
  else failures.push(`${label}${detail ? `：${detail}` : ''}`)
}

/**
 * 造一个带会话标识的假 agent。
 *
 * 比 verify-blocking.mjs 里的版本多一个 `session.header.id` —— 这正是层 3
 * 修复所依赖的字段（DSH 的 `SessionHeader.id` 是 required，`cwd` 反而是 optional）。
 *
 * `steer` 照真实现往 `inbox['next-step']` 塞，所以也能观察到拦截行为。
 *
 * @param {string} cwd
 * @param {string|null} sessionId - 传 null 模拟「拿不到 id」。
 */
function fakeAgent(cwd, sessionId) {
  const steered = []
  const inbox = { 'next-step': [], 'next-turn': [] }
  const header = { cwd }
  if (sessionId !== null) header.id = sessionId
  return {
    steered,
    inbox,
    session: { header },
    steer(message) {
      steered.push(message)
      inbox['next-step'].push(message)
    },
  }
}

/**
 * 起一个装了插件的 Context。
 * @param {object} config
 */
async function startContext(config) {
  const ctx = new Context()
  if (typeof ctx.provide === 'function') {
    ctx.provide('agents', { list: () => [], withInitiator: (_x, fn) => fn() })
  }
  apply(ctx, config)
  return ctx
}

/**
 * 按 serial 模式派发 turn-stopping（与真实现一致）。
 * @param {Context} ctx
 * @param {object} agent
 * @param {number} turn
 */
async function dispatch(ctx, agent, turn) {
  if (typeof ctx.serial !== 'function') {
    throw new Error('测试环境异常：Context 上没有 serial()')
  }
  await ctx.serial('agent/turn-stopping', { agent, turn, signal: new AbortController().signal })
}

/**
 * 造工作区；`files` 里的路径相对 cwd。
 * @param {Record<string, string>} files
 * @returns {string}
 */
function makeWorkspace(files) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-l3-'))
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(cwd, name)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  return cwd
}

/**
 * 安全读文件。
 * @param {string} file
 * @returns {string}
 */
function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// 场景 1：★ 两个会话共用同一 cwd —— 状态必须隔离（修 bug 本身）
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({})
  // 故意留未勾选目标，让门禁有话可说（这样才会写 checks.log / BLOCKED）
  fs.mkdirSync(path.join(cwd, '.autonomy'), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.autonomy', 'TASK.md'), '- [ ] 没做完的事\n', 'utf8')

  const ctx = await startContext({ enabled: true, maxBlocks: 1 })

  const agentA = fakeAgent(cwd, 'session-aaa')
  const agentB = fakeAgent(cwd, 'session-bbb')

  // 交替派发，模拟两个会话在真实环境里穿插执行
  await dispatch(ctx, agentA, 3)
  await dispatch(ctx, agentB, 13)
  await dispatch(ctx, agentA, 4)
  await dispatch(ctx, agentB, 14)

  const logA = readIfExists(path.join(cwd, '.autonomy', 'sessions', 'session-aaa', 'checks.log'))
  const logB = readIfExists(path.join(cwd, '.autonomy', 'sessions', 'session-bbb', 'checks.log'))

  check('会话 A 有自己的 checks.log', logA !== '', '文件为空或不存在')
  check('会话 B 有自己的 checks.log', logB !== '', '文件为空或不存在')

  // ★ 核心断言：隔离
  check(
    '★ 会话 A 的 checks.log 只有 A 的 turn（4），不含 B 的（13/14）',
    logA.includes('turn=4') && !logA.includes('turn=13') && !logA.includes('turn=14'),
    `A 的日志：\n${logA}`,
  )
  check(
    '★ 会话 B 的 checks.log 只有 B 的 turn（13/14），不含 A 的（3/4）',
    (logB.includes('turn=13') || logB.includes('turn=14')) &&
      !logB.includes('turn=3 ') &&
      !logB.includes('turn=4 '),
    `B 的日志：\n${logB}`,
  )

  // 反向：确认不是"两个文件都没写"
  check('两个会话的日志内容不同（没写进同一个文件）', logA !== logB)

  // 快照也必须各自一份
  const snapA = path.join(cwd, '.autonomy', 'sessions', 'session-aaa', 'snapshot.current')
  const snapB = path.join(cwd, '.autonomy', 'sessions', 'session-bbb', 'snapshot.current')
  check('会话 A 有自己的 snapshot.current', fs.existsSync(snapA))
  check('会话 B 有自己的 snapshot.current', fs.existsSync(snapB))
}

// ---------------------------------------------------------------------------
// 场景 2：★ 交付物仍按 cwd（防改过头 —— 这条最容易翻车）
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({
    '.autonomy/TASK.md': '- [x] 已完成的目标\n',
    '.autonomy/CHECKS.md': '- G1 文件存在 test -s a.js 期望退出码 0\n',
  })
  // checks.log 放在**会话级**目录，模拟"这个会话跑过验收"
  const sessionDir = path.join(cwd, '.autonomy', 'sessions', 'session-ccc')
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(path.join(sessionDir, 'checks.log'), 'EXIT 0\n', 'utf8')

  const ctx = await startContext({ enabled: true })
  const agent = fakeAgent(cwd, 'session-ccc')
  await dispatch(ctx, agent, 1)

  const log = readIfExists(path.join(sessionDir, 'checks.log'))

  // TASK.md 全部勾完 → G0 应判 pass（证明确实从 cwd 读到了 TASK.md）
  check(
    '★ 交付物仍按 cwd 读：TASK.md 全勾完 → G0=pass',
    /G0=pass/.test(log),
    `日志：${log}`,
  )
  // CHECKS.md 从 cwd 读到（1 条声明）+ checks.log 有 1 条 EXIT 0 → G2 应 pass
  check(
    '★ 交付物仍按 cwd 读：CHECKS.md 能读到且验收跑齐 → G2=pass',
    /G2=pass/.test(log),
    `日志：${log}`,
  )
  // 反向：G0/G2 不能因为路径改错而变成 skip（skip 意味着"没读到文件"）
  check('G0 没有退化成 skip（说明确实读到了 TASK.md）', !/G0=skip/.test(log))
  check('G2 没有退化成 skip（说明确实读到了 CHECKS.md）', !/G2=skip/.test(log))
}

// ---------------------------------------------------------------------------
// 场景 3：拿不到 sessionId —— 退回 cwd 级目录，不崩、不猜
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({})
  fs.mkdirSync(path.join(cwd, '.autonomy'), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.autonomy', 'TASK.md'), '- [ ] 还没做完\n', 'utf8')

  const ctx = await startContext({ enabled: true, maxBlocks: 1 })
  const agent = fakeAgent(cwd, null) // 无 header.id

  let threw = false
  try {
    await dispatch(ctx, agent, 1)
  } catch {
    threw = true
  }

  check('拿不到 sessionId 时不抛异常', threw === false)
  check(
    '拿不到 sessionId 时退回 cwd 级目录（旧行为），不写到编造路径',
    fs.existsSync(path.join(cwd, '.autonomy', 'checks.log')),
  )
  // 不猜：不应凭空造出 sessions/ 下面任何目录
  const sessionsRoot = path.join(cwd, '.autonomy', 'sessions')
  const fabricated = fs.existsSync(sessionsRoot) ? fs.readdirSync(sessionsRoot) : []
  check('拿不到 sessionId 时不编造会话目录', fabricated.length === 0, `实际：${fabricated.join(',')}`)
}

// ---------------------------------------------------------------------------
// 场景 4：净化 —— sessionId 带路径分隔符也不能逃出状态目录
// ---------------------------------------------------------------------------

{
  const cwd = makeWorkspace({})
  fs.mkdirSync(path.join(cwd, '.autonomy'), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.autonomy', 'TASK.md'), '- [ ] 没做完\n', 'utf8')

  const ctx = await startContext({ enabled: true, maxBlocks: 1 })
  // 恶意/异常的 id：包含 / 和 ..
  const agent = fakeAgent(cwd, '../../escaped')
  await dispatch(ctx, agent, 1)

  const escapedPath = path.join(cwd, '..', 'escaped')
  check('sessionId 中的路径分隔符被净化，没有逃出状态目录', !fs.existsSync(escapedPath))

  const sessionsRoot = path.join(cwd, '.autonomy', 'sessions')
  const dirs = fs.existsSync(sessionsRoot) ? fs.readdirSync(sessionsRoot) : []
  check(
    '净化后仍落在 sessions/ 下（只是字符被过滤）',
    dirs.length === 1 && !dirs[0].includes('/') && !dirs[0].includes('..'),
    `实际：${dirs.join(',')}`,
  )
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

const total = passed + failures.length
if (failures.length > 0) {
  process.stderr.write(`\n✗ ${failures.length}/${total} 个断言失败：\n`)
  for (const line of failures) process.stderr.write(`  - ${line}\n`)
  process.exitCode = 1
} else {
  process.stdout.write(`✓ ${passed}/${total} 个断言全部通过\n`)
  process.stdout.write(
    [
      '',
      '钉住的契约：',
      '  · 会话隔离：两个会话共用 cwd → 各自 checks.log 不含对方 turn 号',
      '  · 交付物仍按 cwd：TASK.md / CHECKS.md 还能读到（G0/G2 不退化成 skip）',
      '  · 拿不到 sessionId：退回 cwd 级目录、不崩、不编造目录',
      '  · 净化：sessionId 带 ../ 也不能逃出状态目录',
      '',
    ].join('\n'),
  )
}
