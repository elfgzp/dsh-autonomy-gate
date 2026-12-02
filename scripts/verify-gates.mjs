/**
 * G0–G6 判定函数的单元验证。
 *
 * 这不是"跑一下看有没有报错"的烟雾测试 —— 每个用例都构造一个**具体的假场景**
 * （清单未闭合 / checks.log 缺 EXIT 0 / 交付物是空文件 / 报告写了没证据的完成声明 …），
 * 然后断言判定结果的三态和关键数字。判错了比不判更伤，所以这里对"判错"的
 * 每一个方向都有反向用例。
 *
 * 跑法：`node scripts/verify-gates.mjs`
 */

import {
  FAIL,
  PASS,
  SKIP,
  detectIdle,
  hasPendingWork,
  gateG0,
  gateG1,
  gateG2,
  gateG3,
  gateG4,
  gateG5,
  gateG6,
  inferApplicability,
  runAllGates,
  serializeSnapshot,
} from '../lib/gates.js'

let passed = 0
let failed = 0
const failures = []

/**
 * 断言一条判定。
 * @param {string} label
 * @param {() => object} fn
 * @param {string} expectStatus
 * @param {(detail: object) => void} [extra]
 */
function expect(label, fn, expectStatus, extra) {
  try {
    const got = fn()
    if (got.status !== expectStatus) {
      failed += 1
      failures.push(`${label}: 期望 ${expectStatus}，实际 ${got.status}（${got.summary}）`)
      return
    }
    if (extra) extra(got.detail ?? {})
    passed += 1
  } catch (error) {
    failed += 1
    failures.push(`${label}: 抛异常 ${error?.message ?? error}`)
  }
}

/**
 * 断言一个细节值。用 JSON 序列化比较，这样数组/对象也能比 ——
 * 别拿 `===` 比数组，那永远为假，会把通过的用例判成失败。
 * @param {string} label
 * @param {unknown} got
 * @param {unknown} want
 */
function eq(label, got, want) {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  if (a === b) passed += 1
  else {
    failed += 1
    failures.push(`${label}: 期望 ${b}，实际 ${a}`)
  }
}

// ---------------------------------------------------------------------------
// G0
// ---------------------------------------------------------------------------

expect('G0 TASK.md 不存在 → skip（不是 fail，也不是 pass）', () => gateG0({ task: null }), SKIP)

expect(
  'G0 全部勾选 → pass',
  () =>
    gateG0({
      task: ['- [x] 建插件骨架 | 判定: test -s package.json | 证据: package.json'].join('\n'),
    }),
  PASS,
  (d) => eq('G0 闭合时 openCount', d.openCount, 0),
)

expect(
  'G0 还有 2 条未勾选 → fail',
  () =>
    gateG0({
      task: [
        '- [x] 做完了第一条',
        '- [ ] 建插件骨架 | 判定: test -s package.json',
        '- [ ] 写 README | 判定: test -s README.md',
      ].join('\n'),
    }),
  FAIL,
  (d) => {
    eq('G0 未勾选条数', d.openCount, 2)
    eq('G0 带回具体条目', Array.isArray(d.items) && d.items.length, 2)
  },
)

expect(
  'G0 `- []` 手抖写法也算未勾选 → fail',
  () => gateG0({ task: '- [] 忘了打空格\n- [x] 别的都好了' }),
  FAIL,
  (d) => eq('G0 手抖写法计数', d.openCount, 1),
)

// ---------------------------------------------------------------------------
// G1
// ---------------------------------------------------------------------------

expect('G1 没有 deliverables.txt → skip', () => gateG1({ deliverables: null }), SKIP)

expect(
  'G1 全部存在且非空 → pass',
  () =>
    gateG1({
      deliverables: [
        { path: 'a.js', exists: true, size: 120 },
        { path: 'b.md', exists: true, size: 4 },
      ],
    }),
  PASS,
  (d) => eq('G1 检查数', d.checked, 2),
)

expect(
  'G1 有一个文件缺失 + 一个空文件 → fail，且两类分开报',
  () =>
    gateG1({
      deliverables: [
        { path: 'a.js', exists: true, size: 120 },
        { path: 'missing.js', exists: false, size: 0 },
        { path: 'empty.md', exists: true, size: 0 },
      ],
    }),
  FAIL,
  (d) => {
    eq('G1 缺失项', d.missing, ['missing.js'])
    eq('G1 空文件项', d.empty, ['empty.md'])
  },
)

// ---------------------------------------------------------------------------
// G2
// ---------------------------------------------------------------------------

expect('G2 没有 CHECKS.md → skip', () => gateG2({ checks: null }), SKIP)

expect(
  'G2 2 条声明、2 条 EXIT 0、无失败 → pass',
  () =>
    gateG2({
      checks: '- G1 文件存在 test -s a.js 期望退出码 0\n- G2 单测 make test 期望退出码 0',
      checksLog: ['EXIT 0', 'EXIT 0'].join('\n'),
    }),
  PASS,
  (d) => {
    eq('G2 声明条数', d.declared, 2)
    eq('G2 EXIT 0 条数', d.exitZero, 2)
  },
)

expect(
  'G2 3 条声明只跑了 2 条 → fail（这是「没跑过的验收=没验收」）',
  () =>
    gateG2({
      checks: '- G1 a\n- G2 b\n- G3 c',
      checksLog: ['EXIT 0', 'EXIT 0'].join('\n'),
    }),
  FAIL,
  (d) => {
    eq('G2 声明 3 条', d.declared, 3)
    eq('G2 只跑到 2 条', d.exitZero, 2)
    eq('G2 无失败', d.exitFail, 0)
  },
)

expect(
  'G2 checks.log 缺 EXIT 行（跑了但没记）→ fail',
  () => gateG2({ checks: '- G1 a\n- G2 b', checksLog: 'all tests passed\nok  pkg/a' }),
  FAIL,
  (d) => eq('G2 未记录退出码', d.exitZero, 0),
)

expect(
  'G2 有非零退出码 → fail，且优先报失败而不是"没跑够"',
  () => gateG2({ checks: '- G1 a', checksLog: ['EXIT 0', 'EXIT 1'].join('\n') }),
  FAIL,
  (d) => {
    eq('G2 失败条数', d.exitFail, 1)
    if (!String(d.summary).includes('非 0')) failures.push('G2 有失败时应优先报失败，实际: ' + d.summary)
    else passed += 1
  },
)

// ---------------------------------------------------------------------------
// G3
// ---------------------------------------------------------------------------

expect('G3 没动 .go → skip（不适用）', () => gateG3({ goChanged: false }), SKIP)

expect(
  'G3 动了 .go 但没有任何 test.log → fail（不是 skip，这是要拦的）',
  () => gateG3({ goChanged: true, testLog: null }),
  FAIL,
)

expect(
  'G3 三条证据齐全 → pass',
  () =>
    gateG3({
      goChanged: true,
      testLog: [
        'ssh devcloud 上执行 make test',
        'ok   github.com/x/a  0.12s',
        'EXIT 0',
      ].join('\n'),
    }),
  PASS,
  (d) => {
    eq('G3 devcloud 命中', d.devcloudHits, 1)
    eq('G3 用例行', d.okLines, 1)
    eq('G3 有 EXIT 0', d.hasExitZero, true)
  },
)

expect(
  'G3 本地跑过但没 devcloud → fail（本地绿 ≠ CI 绿）',
  () =>
    gateG3({
      goChanged: true,
      testLog: ['ok   github.com/x/a  0.12s', 'EXIT 0'].join('\n'),
    }),
  FAIL,
  (d) => eq('G3 devcloud 未命中', d.devcloudHits, 0),
)

// ---------------------------------------------------------------------------
// G4
// ---------------------------------------------------------------------------

expect('G4 未改行为 → skip', () => gateG4({ behaviourChanged: false }), SKIP)

const E2E_OK = [
  '| 场景 | 结论 | 证据 |',
  '|---|---|---|',
  '| 登录失败提示 | PASS | logs/e2e-1.txt |',
  '| 空间配额超限 | PASS | logs/e2e-2.txt |',
].join('\n')

expect(
  'G4 矩阵逐行有结论 → pass（表头与分隔行不算数据行）',
  () => gateG4({ behaviourChanged: true, e2eMatrix: E2E_OK }),
  PASS,
  (d) => {
    eq('G4 数据行', d.matrixRows, 2)
    eq('G4 已判行', d.resolved, 2)
  },
)

expect(
  'G4 有一行写着「未跑」→ fail',
  () =>
    gateG4({
      behaviourChanged: true,
      e2eMatrix: [
        '| 场景 | 结论 | 证据 |',
        '|---|---|---|',
        '| 登录失败提示 | PASS | logs/e2e-1.txt |',
        '| 空间配额超限 | 未跑 | - |',
      ].join('\n'),
    }),
  FAIL,
  (d) => {
    eq('G4 待定行数', d.pending, 1)
    eq('G4 已判', d.resolved, 1)
  },
)

expect(
  'G4 改了行为但没有矩阵文件 → fail',
  () => gateG4({ behaviourChanged: true, e2eMatrix: null }),
  FAIL,
)

// ---------------------------------------------------------------------------
// G5
// ---------------------------------------------------------------------------

expect('G5 没有 RECEIPT.md → skip', () => gateG5({ receipt: null }), SKIP)

const RECEIPT_OK = [
  'MR 链接: 无（仅本地提交，未推送）',
  '部署地址: 未部署',
  '审批链接: 无审批环节',
  '验证证据: .autonomy/checks.log',
  '回滚方式: git revert abc1234',
].join('\n')

expect(
  'G5 五格都有内容且无占位符 → pass',
  () => gateG5({ receipt: RECEIPT_OK }),
  PASS,
  (d) => eq('G5 字段数', d.fieldCount, 5),
)

expect(
  'G5 有空格子 → fail',
  () =>
    gateG5({
      receipt: ['MR 链接:', '部署地址: 未部署', '回滚方式: git revert abc1234'].join('\n'),
    }),
  FAIL,
  (d) => eq('G5 空格数', d.hollow, 1),
)

expect(
  'G5 写着 TODO → fail',
  () =>
    gateG5({
      receipt: ['MR 链接: TODO', '部署地址: 未部署', '回滚方式: git revert abc'].join('\n'),
    }),
  FAIL,
  (d) => eq('G5 占位符数', d.placeholders, 1),
)

expect(
  'G5 整格写 N/A → fail（N/A 不是结论）',
  () => gateG5({ receipt: ['MR 链接: N/A', '部署地址: 未部署'].join('\n') }),
  FAIL,
)

// ---------------------------------------------------------------------------
// G6
// ---------------------------------------------------------------------------

expect('G6 没有报告草稿 → skip', () => gateG6({ report: null }), SKIP)

expect(
  'G6 完成声明带证据指针 → pass',
  () =>
    gateG6({
      report: '单测通过（只跑了 ./pkg/a，见 .autonomy/test.log 的 EXIT 0）',
    }),
  PASS,
)

expect(
  'G6 「单测通过」没证据 → fail（就是这句「看起来完成实际上啥也没做完」）',
  () => gateG6({ report: '单测通过' }),
  FAIL,
  (d) => eq('G6 裸声明条数', d.bareClaims, 1),
)

expect(
  'G6 「基本完成」没证据 → fail',
  () => gateG6({ report: '功能基本完成，还差一点收尾' }),
  FAIL,
)

expect(
  'G6 普通陈述无完成词 → pass',
  () => gateG6({ report: '重构了 gates.js，把判定拆成纯函数' }),
  PASS,
)

// ---------------------------------------------------------------------------
// 适用性推断
// ---------------------------------------------------------------------------

const inferGo = inferApplicability('修改了 pkg/server/handler.go 里的超时逻辑')
eq('推断：动了 .go → goChanged', inferGo.goChanged, true)

const inferDoc = inferApplicability('把 README 里的门禁判定表补全')
eq('推断：纯文档 → goChanged 为假', inferDoc.goChanged, false)

const inferBehave = inferApplicability('这次改了登录接口的报错文案')
eq('推断：接口 → behaviourChanged', inferBehave.behaviourChanged, true)

// ---------------------------------------------------------------------------
// §6.2 空转判据
// ---------------------------------------------------------------------------

const snapA = serializeSnapshot({ G0: 'fail', G1: 'pass', G2: 'fail', G3: 'skip', G4: 'skip', G5: 'pass', G6: 'pass' })
eq('快照固定 7 行', snapA.trim().split('\n').length, 7)

eq('快照首行是 G0', snapA.split('\n')[0], 'G0=fail')

// 空转判据现在需要语义前提：只有"确实有活可干"，"快照没变"才算空转。
const WORK = { pending: true, reason: 'TASK.md 仍有未勾选的目标' }

const idleSame = detectIdle(snapA, snapA, WORK)
eq('有活可干 + 两轮快照相同 → 判空转', idleSame.idle, true)

const snapB = serializeSnapshot({ G0: 'fail', G1: 'pass', G2: 'pass', G3: 'skip', G4: 'skip', G5: 'pass', G6: 'pass' })
eq('有活可干 + 快照有变化 → 不算空转', detectIdle(snapA, snapB, WORK).idle, false)

eq('有活可干 + 第一轮没有上一轮 → 不算空转', detectIdle(null, snapA, WORK).idle, false)
eq('有活可干 + 上一轮是空串 → 不算空转', detectIdle('', snapA, WORK).idle, false)

// ---------------------------------------------------------------------------
// ★ 空转误拦回归（真实事故：纯对话回合被判空转）
//
// 现场 checks.log：
//   turn=4 G0=skip G1=skip ... G6=skip IDLE=1
//   turn=4 BLOCKED round=1 failed=- idle=1
// 用户当时只是在聊天：没有 TASK.md、没有交付物、没有验收变更，
// 两轮快照逐字节相同 → 被判"没有推进" → 拦住。
// ---------------------------------------------------------------------------

const ALL_SKIP = serializeSnapshot({
  G0: 'skip', G1: 'skip', G2: 'skip', G3: 'skip', G4: 'skip', G5: 'skip', G6: 'skip',
})

// ---- 反向断言：没有任何待办时，不许判空转 ----
const noWork = hasPendingWork({ task: null, checks: null, deliverables: null, checksLog: null }, { blockedRound: 0 })
eq('反向：无 TASK/CHECKS/deliverables → hasPendingWork 为 false', noWork.pending, false)
eq(
  '★ 反向：全 skip + 无任何待办 + 两轮快照相同 → 不许判空转（卡住误拦）',
  detectIdle(ALL_SKIP, ALL_SKIP, noWork).idle,
  false,
)
eq(
  '反向：连 context 都不传 → 也不许判空转（拿不准时放行）',
  detectIdle(ALL_SKIP, ALL_SKIP).idle,
  false,
)
eq(
  '反向：context 里 pending 为 false → 不许判空转',
  detectIdle(ALL_SKIP, ALL_SKIP, { pending: false }).idle,
  false,
)

// ---- 正向断言：有活没干完 + 两轮快照相同 → 仍然要判空转（别把功能修没了） ----
const taskWork = hasPendingWork({ task: '- [ ] 写 README\n- [x] 已经做完' }, { blockedRound: 0 })
eq('正向：TASK.md 有未勾选 → hasPendingWork 为 true', taskWork.pending, true)
eq(
  '★ 正向：有未勾选目标 + 两轮快照相同 → 仍要判空转',
  detectIdle(ALL_SKIP, ALL_SKIP, taskWork).idle,
  true,
)

const checksWork = hasPendingWork({ checks: '- G1 文件存在\n- G2 单测', checksLog: 'EXIT 0' }, { blockedRound: 0 })
eq('正向：CHECKS.md 有 2 条只跑了 1 条 → hasPendingWork 为 true', checksWork.pending, true)
eq(
  '正向：验收没跑齐 + 快照相同 → 仍要判空转',
  detectIdle(ALL_SKIP, ALL_SKIP, checksWork).idle,
  true,
)

const deliverWork = hasPendingWork(
  { deliverables: [{ path: 'a.js', exists: false, size: 0 }] },
  { blockedRound: 0 },
)
eq('正向：交付物缺失 → hasPendingWork 为 true', deliverWork.pending, true)

const blockedWork = hasPendingWork({}, { blockedRound: 1 })
eq('正向：本轮已拦过一次 → hasPendingWork 为 true', blockedWork.pending, true)
eq(
  '正向：已拦过一次 + 快照相同 → 仍要判空转',
  detectIdle(ALL_SKIP, ALL_SKIP, blockedWork).idle,
  true,
)

// ---- 边界：不满足前提的几种写法都不能误判 ----
eq(
  '边界：CHECKS.md 跑齐了（EXIT 0 数 == 声明数）→ 不算有活',
  hasPendingWork({ checks: '- G1 a', checksLog: 'EXIT 0' }, { blockedRound: 0 }).pending,
  false,
)
eq(
  '边界：交付物都存在且非空 → 不算有活',
  hasPendingWork(
    { deliverables: [{ path: 'a.js', exists: true, size: 10 }] },
    { blockedRound: 0 },
  ).pending,
  false,
)
eq(
  '边界：TASK.md 全部勾完 → 不算有活',
  hasPendingWork({ task: '- [x] 做完了\n- [x] 也做完了' }, { blockedRound: 0 }).pending,
  false,
)

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

const emptyInputs = { task: null, deliverables: null, checks: null }
const emptyOutcome = runAllGates(emptyInputs, { skipAsPass: true })
eq('全空输入：七道门禁都返回了', emptyOutcome.results.length, 7)
eq('全空输入：默认 skip 不算拦', emptyOutcome.blocked, false)

const strictOutcome = runAllGates(emptyInputs, { skipAsPass: false })
eq('全空输入 + skipAsPass=false：skip 也算拦', strictOutcome.blocked, true)

const badOutcome = runAllGates(
  {
    task: '- [ ] 没做完的条目',
    deliverables: [{ path: 'x.js', exists: false, size: 0 }],
    checks: '- G1 a\n- G2 b',
    checksLog: 'EXIT 0',
    receipt: 'MR 链接: ',
    report: '全部做完了',
    goChanged: false,
    behaviourChanged: false,
  },
  { skipAsPass: true },
)
eq('G0 挂了', badOutcome.results.find((r) => r.id === 'G0').status, 'fail')
eq('G1 挂了', badOutcome.results.find((r) => r.id === 'G1').status, 'fail')
eq('G2 挂了', badOutcome.results.find((r) => r.id === 'G2').status, 'fail')
eq('G3 不适用 → skip', badOutcome.results.find((r) => r.id === 'G3').status, 'skip')
eq('G5 挂了', badOutcome.results.find((r) => r.id === 'G5').status, 'fail')
eq('G6 挂了', badOutcome.results.find((r) => r.id === 'G6').status, 'fail')
eq('有 fail 就拦', badOutcome.blocked, true)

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
}

process.stdout.write(
  [
    '',
    '覆盖的面：',
    '  G0 未闭合 / 已闭合 / 清单缺失 / 手抖写法',
    '  G1 非空 / 缺失 / 空文件',
    '  G2 跑齐 / 少跑 / 没记退出码 / 有失败退出码',
    '  G3 不适用 / 无日志 / 本地跑过但没上 devcloud / 三条齐全',
    '  G4 不适用 / 逐行有结论 / 有「未跑」/ 无矩阵',
    '  G5 齐全 / 空格子 / TODO / N/A',
    '  G6 有证据指针 / 裸声明 / 普通陈述',
    '  §6.2 快照相同 / 快照变化 / 首轮',
    '  汇总：skipAsPass 两种取值的影响',
    '',
  ].join('\n'),
)
