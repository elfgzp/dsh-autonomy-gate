/**
 * 配置契约的回归测试。
 *
 * 这个文件存在的唯一理由：本插件在"配置怎么被读取"这件事上**踩过两次坑**，
 * 两次都是静默失效（没有任何报错，功能却完全不对）。所以用断言把契约钉死。
 *
 * 两个被钉死的场景
 * ----------------
 * **坑 1：字段没有 `.volatile()` → 设置页整条消失（B3）**
 *   `dsh-settings` 的 `volatileForm()` 只认带 `meta.volatile` 的节点；
 *   一个都没有时返回 `undefined`，`describe()` 里 `if (form === undefined) return []`
 *   会把整条记录丢弃 —— 用户在设置页里根本看不到这个插件。
 *
 * **坑 2：有 `.volatile()` 但读取时不 `plain()` → 门禁静默永不生效**
 *   带 volatile 的字段值是引用对象 `{ get(), [Symbol(write)] }`，
 *   直接 `config.enabled === true` 恒假。功能看着开着，实际恒关。
 *
 * 这两条断言分别卡住这两个坑。任何一个被改坏，这里立刻红。
 *
 * 跑法：`node scripts/verify-config.mjs`
 */

import z from '@deepseek-ai/schemastery'

import { Config, plain, resolveConfig } from '../lib/index.js'

let passed = 0
const failures = []

/**
 * 记录一条断言。
 * @param {string} label
 * @param {boolean} condition
 * @param {string} [detail]
 */
function check(label, condition, detail) {
  if (condition) passed += 1
  else failures.push(`${label}${detail ? `：${detail}` : ''}`)
}

/**
 * 详情比较（JSON 序列化，数组/对象也能比）。
 * @param {string} label
 * @param {unknown} got
 * @param {unknown} want
 */
function eq(label, got, want) {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  check(label, a === b, `期望 ${b}，实际 ${a}`)
}

// ---------------------------------------------------------------------------
// 坑 1：设置页必须存在 —— 每个字段都得带 meta.volatile
// ---------------------------------------------------------------------------

/**
 * 复刻 `dsh-settings` 的 `volatileForm()` 判定（与源码同构，只保留判定骨架）：
 * 节点自己带 volatile → 保留；是 object → 递归；否则返回 undefined。
 * 顶层 dict 全空 → undefined → describe() 丢弃整条记录。
 *
 * 注意：`toJSON()` 是**压平 + 引用表**形式，`dict` 的值是 ref id 数字，
 * 不是节点对象，必须经 `refs` 解引用 —— 真实实现走的是解引用后的那棵树。
 *
 * @param {object|number|undefined} nodeOrRef - 节点或 ref id。
 * @param {Record<string, object>} refs - toJSON() 的引用表。
 * @returns {object|undefined}
 */
function volatileForm(nodeOrRef, refs) {
  if (nodeOrRef === undefined) return undefined
  const node = typeof nodeOrRef === 'number' ? refs[nodeOrRef] : nodeOrRef
  if (node === undefined) return undefined
  if (node.meta?.volatile) return node
  if (node.type === 'object') {
    const dict = Object.fromEntries(
      Object.entries(node.dict ?? {}).flatMap(([key, child]) => {
        const field = volatileForm(child, refs)
        return field === undefined ? [] : [[key, field]]
      }),
    )
    return Object.keys(dict).length === 0 ? undefined : { type: 'object', dict }
  }
  return undefined
}

const schemaJson = Config.toJSON()
const rootNode = schemaJson.refs[schemaJson.uid]
const form = volatileForm(schemaJson.uid, schemaJson.refs)

check(
  '★ B3 回归：volatileForm(Config) 不为 undefined（否则设置页整条消失）',
  form !== undefined,
)

const EXPECTED_FIELDS = [
  'enabled',
  'maxBlocks',
  'idleDetection',
  'skipAsPass',
  'stateDir',
  'feedbackLanguage',
]

// 逐个字段确认带 volatile —— 少一个，设置页就少一项。
for (const field of EXPECTED_FIELDS) {
  const ref = rootNode.dict?.[field]
  const meta = ref === undefined ? undefined : schemaJson.refs[ref]?.meta
  check(
    `字段 ${field} 带 meta.volatile（设置页才渲染它）`,
    meta?.volatile === true,
    `实际 meta.volatile = ${JSON.stringify(meta?.volatile)}`,
  )
  check(
    `字段 ${field} 有 description（设置页才有说明）`,
    typeof meta?.description === 'string' && meta.description.length > 0,
  )
}

eq('volatileForm 覆盖全部 6 个字段', Object.keys(form?.dict ?? {}).sort(), [...EXPECTED_FIELDS].sort())

// ---------------------------------------------------------------------------
// plain()：解引用函数本身
// ---------------------------------------------------------------------------

/** 造一个与 `@deepseek-ai/cosmokit` 同构的 volatile 引用对象。 */
function makeVolatile(value) {
  let current = value
  const write = Symbol('cosmokit.volatile.write')
  return Object.freeze({
    get: () => current,
    [write]: (next) => {
      current = next
    },
  })
}

check('plain(undefined, def) → def', plain(undefined, 'DEF') === 'DEF')
check('plain(null, def) → def', plain(null, 'DEF') === 'DEF')
check('plain(true, def) → true（普通值原样返回）', plain(true, false) === true)
check('plain(false, def) → false（不能被 fallback 吃掉）', plain(false, true) === false)
check('plain(0, def) → 0（0 不能被当成空）', plain(0, 99) === 0)
check('plain("", def) → ""（空串原样返回）', plain('', 'DEF') === '')
check('plain(volatile(true)) → true', plain(makeVolatile(true), false) === true)
check('plain(volatile(false)) → false', plain(makeVolatile(false), true) === false)
check('plain(volatile(undefined), def) → def', plain(makeVolatile(undefined), 'DEF') === 'DEF')
check('plain(volatile(5)) → 5', plain(makeVolatile(5), 1) === 5)

// 引用对象的 get() 抛异常时不能把门禁带崩
check(
  'plain(get() 抛异常) → 回落 fallback，不抛',
  (() => {
    try {
      const evil = { get: () => { throw new Error('boom') } }
      return plain(evil, 'DEF') === 'DEF'
    } catch {
      return false
    }
  })(),
)

// ---------------------------------------------------------------------------
// ★ 坑 2：resolveConfig 对三种输入形态都要给出正确结果
// ---------------------------------------------------------------------------

const EXPECTED_ON = {
  enabled: true,
  maxBlocks: 5,
  idleDetection: false,
  skipAsPass: false,
  stateDir: '.mygate',
  feedbackLanguage: 'en',
}

// 形态 1：真实 schemastery 解析出的 volatile 引用（运行时实际拿到的形态）
{
  const parsed = Config({
    enabled: true,
    maxBlocks: 5,
    idleDetection: false,
    skipAsPass: false,
    stateDir: '  .mygate  ',
    feedbackLanguage: 'en',
  })
  check(
    '前置：Config() 解析出的字段确实是引用对象（不是原始值）',
    typeof parsed.enabled === 'object' && typeof parsed.enabled?.get === 'function',
    `实际 typeof parsed.enabled = ${typeof parsed.enabled}`,
  )
  eq('★ 静默失效回归：volatile 引用形态解出正确值', resolveConfig(parsed), EXPECTED_ON)
}

// 形态 2：普通对象（单元测试/早绑定路径）
eq('普通值形态解出正确值', resolveConfig({ ...EXPECTED_ON }), EXPECTED_ON)

// 形态 3：手搓的 volatile 引用（不依赖 schemastery，验证 plain 的通用性）
eq(
  '手搓 volatile 引用也解出正确值',
  resolveConfig({
    enabled: makeVolatile(true),
    maxBlocks: makeVolatile(5),
    idleDetection: makeVolatile(false),
    skipAsPass: makeVolatile(false),
    stateDir: makeVolatile('.mygate'),
    feedbackLanguage: makeVolatile('en'),
  }),
  EXPECTED_ON,
)

// ---------------------------------------------------------------------------
// 默认值：默认关 + 合理的兜底
// ---------------------------------------------------------------------------

const DEFAULTS = {
  enabled: false,
  maxBlocks: 3,
  idleDetection: true,
  skipAsPass: true,
  stateDir: '.autonomy',
  feedbackLanguage: 'zh',
}

eq('空配置 → 全部默认（enabled 默认 false）', resolveConfig(Config({})), DEFAULTS)
eq('undefined 配置 → 全部默认', resolveConfig(undefined), DEFAULTS)
eq('空对象配置 → 全部默认', resolveConfig({}), DEFAULTS)

// ---------------------------------------------------------------------------
// 兜底与边界
// ---------------------------------------------------------------------------

check(
  'maxBlocks 非法值（NaN）→ 回落默认 3',
  resolveConfig({ maxBlocks: makeVolatile(Number.NaN) }).maxBlocks === 3,
)
check(
  'maxBlocks 字符串 → 回落默认 3',
  resolveConfig({ maxBlocks: 'abc' }).maxBlocks === 3,
)
check(
  'maxBlocks 0 → 抬到 1（不允许 0 次拦截）',
  resolveConfig({ maxBlocks: 0 }).maxBlocks === 1,
)
check(
  'maxBlocks 负数 → 抬到 1',
  resolveConfig({ maxBlocks: -5 }).maxBlocks === 1,
)
check(
  'stateDir 空白串 → 回落 .autonomy',
  resolveConfig({ stateDir: '   ' }).stateDir === '.autonomy',
)
check(
  'stateDir 非字符串 → 回落 .autonomy',
  resolveConfig({ stateDir: 123 }).stateDir === '.autonomy',
)
check(
  'feedbackLanguage 非字符串 → 回落 zh',
  resolveConfig({ feedbackLanguage: 42 }).feedbackLanguage === 'zh',
)
check(
  'enabled 非布尔真值（"true" 字符串）不算打开',
  resolveConfig({ enabled: 'true' }).enabled === false,
)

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
      '这个文件钉住的契约：',
      '  · B3：6 个字段都带 meta.volatile → volatileForm 不为 undefined → 设置页不会消失',
      '  · 静默失效：volatile 引用 / 普通值 / 手搓引用 三种形态都解出正确值',
      '  · 默认值：enabled 默认 false（装完不打扰人）',
      '  · 兜底：非法 maxBlocks/stateDir/feedbackLanguage 都不会把门禁带崩',
      '',
    ].join('\n'),
  )
}
