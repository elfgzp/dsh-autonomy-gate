/**
 * G0–G6 判定 —— 纯函数，不做任何 I/O。
 *
 * 设计取向
 * --------
 * 「不许用语义判据」。每道门禁只认两种东西：一条命令的退出码，或一个能被 `test -s`
 * 判定的文件状态。但插件不能随便跑命令（见 lib/index.js 顶部说明），所以这里把判定
 * 简化为「读文件 + 数行」，所有输入都是字符串，所有输出都是结构化结果。
 *
 * 三态而不是两态
 * --------------
 * 每道门禁返回 `pass` / `fail` / `skip` 之一。`skip` 是给「这条门禁对这次任务不适用」
 * 或「判定依据不存在」准备的 —— 比如纯文档任务不该被 G3（Go 单测）卡住。
 * 判不了就 skip 并写明原因，**不要瞎判**：误判比不判更伤。
 *
 * 与规格的对应关系
 * ----------------
 * 每个判定函数都在注释里给出它对应的 agent-autonomy.md §3.2 原文命令，
 * 方便对照。凡是有简化的地方，注释里写明简化了什么、为什么。
 *
 * @module dsh-autonomy-gate/gates
 */

/** 门禁状态常量。 */
export const PASS = 'pass'
export const FAIL = 'fail'
export const SKIP = 'skip'

/** 门禁编号，顺序即执行顺序。 */
export const GATE_IDS = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6']

/**
 * 构造一条门禁判定结果。
 * @param {string} id - 门禁编号，如 `G0`。
 * @param {string} status - `pass` / `fail` / `skip`。
 * @param {object} detail - 结构化细节。
 * @returns {{id: string, status: string, summary: string, detail: object}}
 */
function result(id, status, detail) {
  return { id, status, summary: detail?.summary ?? '', detail }
}

/**
 * 统计一个字符串里匹配某个正则的行数。
 * @param {string} text - 待搜索文本。
 * @param {RegExp} re - 行级正则（调用方保证不带 `g` 之外的怪异标志）。
 * @returns {number}
 */
function countLines(text, re) {
  if (typeof text !== 'string' || text === '') return 0
  let n = 0
  for (const line of text.split('\n')) if (re.test(line)) n += 1
  return n
}

/**
 * 按行切分并去掉空行。
 * @param {string} text
 * @returns {string[]}
 */
function nonEmptyLines(text) {
  if (typeof text !== 'string') return []
  return text.split('\n').map((line) => line.trim()).filter((line) => line !== '')
}

// ---------------------------------------------------------------------------
// G0 目标清单闭合
// ---------------------------------------------------------------------------

/**
 * G0：目标清单必须全部勾成 `- [x]`。
 *
 * 规格原文：`grep -c '^- \[ \]' TASK.md` 输出为 0。
 * 这里的实现按行匹配 `- [ ]` 与 `- []` 两种写法（后者是手抖产物，同样算未完成）。
 *
 * 为什么不做「TASK.md 不存在也算通过」：那等于没有目标清单就没有约束，
 * 而规格 §2.2 把 TASK.md 定为开工前必须落的文件。所以清单不存在 → `skip`，
 * 由调用方决定是否把 skip 当拦（默认不当拦，见 index.js 的 `skipAsPass`）。
 *
 * @param {{task?: string|null}} input
 * @returns {object} 门禁结果。
 */
export function gateG0(input) {
  const text = input?.task
  if (typeof text !== 'string') {
    return result('G0', SKIP, {
      summary: '没有 TASK.md，无法判定目标清单是否闭合',
      reason: 'TASK.md missing',
      next: ['先按规格 §2.2 生成目标清单：TASK.md 每条写成 `- [ ] <目标> | 判定: <命令> | 证据: <路径>`'],
    })
  }
  const openLines = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (/^- \[[ ]?\]\s/.test(trimmed) || /^- \[[ ]?\]$/.test(trimmed)) openLines.push(trimmed)
  }
  if (openLines.length === 0) {
    return result('G0', PASS, { summary: '目标清单已闭合（0 条未勾选）', openCount: 0 })
  }
  return result('G0', FAIL, {
    summary: `还有 ${openLines.length} 条目标未勾选`,
    openCount: openLines.length,
    items: openLines.slice(0, 20),
    next: [
      `在 TASK.md 里把已完成条目改成 \`- [x]\`：`,
      `  grep -n '^- \\[ \\]' TASK.md`,
      `剩下的条目如果做不完，按规格 §6.1 记进 BLOCKED.md 的「已排除」段再交回`,
    ],
  })
}

// ---------------------------------------------------------------------------
// G1 交付物存在且非空
// ---------------------------------------------------------------------------

/**
 * G1：`deliverables.txt` 里列出的每个路径都必须存在且非空。
 *
 * 规格原文：`while read -r p; do test -s "$p" || exit 1; done < deliverables.txt`。
 *
 * 这里**不跑 shell**，而是由调用方把 `[{path, exists, size}]` 探好传进来。
 * 好处是这条判定可以在没有文件系统的环境里单测；坏处是「探文件」的行为
 * 必须由调用方保证正确 —— 见 index.js 的 `probeDeliverables`。
 *
 * @param {{deliverables?: Array<{path: string, exists: boolean, size: number}>|null}} input
 * @returns {object}
 */
export function gateG1(input) {
  const list = input?.deliverables
  if (!Array.isArray(list) || list.length === 0) {
    return result('G1', SKIP, {
      summary: '没有 deliverables.txt（或清单为空），无法判定交付物',
      reason: 'deliverables list missing or empty',
      next: ['把本任务的产出路径逐行写进 deliverables.txt，再交回'],
    })
  }
  const bad = []
  for (const item of list) {
    if (!item || typeof item.path !== 'string') continue
    if (!item.exists) bad.push({ path: item.path, why: 'missing' })
    else if (!(item.size > 0)) bad.push({ path: item.path, why: 'empty', size: item.size })
  }
  if (bad.length === 0) {
    return result('G1', PASS, { summary: `${list.length} 个交付物都存在且非空`, checked: list.length })
  }
  return result('G1', FAIL, {
    summary: `${bad.length}/${list.length} 个交付物缺失或为空`,
    missing: bad.filter((item) => item.why === 'missing').map((item) => item.path),
    empty: bad.filter((item) => item.why === 'empty').map((item) => item.path),
    next: [
      '空文件比没有文件更坏：它看起来像交付了',
      ...bad.slice(0, 10).map((item) => `  ${item.why === 'empty' ? '补内容' : '生成'}: ${item.path}`),
    ],
  })
}

// ---------------------------------------------------------------------------
// G2 验收命令跑过且退出码 0
// ---------------------------------------------------------------------------

/**
 * G2：`checks.log` 里 `EXIT 0` 的行数，必须等于 `CHECKS.md` 的条目数，
 * 且没有任何非零退出码。
 *
 * 规格原文：`grep -c '^EXIT 0$' checks.log` == CHECKS.md 条目数，
 * 且 `grep -c 'EXIT [1-9]' checks.log` 为 0。
 *
 * 「条目数」的取法：`CHECKS.md` 里以 `- G` 或 `- ` 开头的非注释行。
 * 规格给的样例正是 `- G1 ...` / `- G2 ...` 这种形状。
 *
 * @param {{checks?: string|null, checksLog?: string|null}} input
 * @returns {object}
 */
export function gateG2(input) {
  const checksText = input?.checks
  if (typeof checksText !== 'string') {
    return result('G2', SKIP, {
      summary: '没有 CHECKS.md，无法判定验收命令是否跑过',
      reason: 'CHECKS.md missing',
      next: ['按规格 §2.2 生成 CHECKS.md：每条一行 `- G<n> <说明> <命令> 期望退出码 <n>`'],
    })
  }
  const declared = nonEmptyLines(checksText).filter(
    (line) => !line.startsWith('#') && /^[-*]\s/.test(line),
  )
  if (declared.length === 0) {
    return result('G2', SKIP, {
      summary: 'CHECKS.md 里没有可识别的条目（需以 `- ` 开头）',
      reason: 'no check entries',
      next: ['CHECKS.md 每条写成 `- G1 文件存在且非空  test -s <path>  期望退出码 0`'],
    })
  }
  const log = typeof input?.checksLog === 'string' ? input.checksLog : ''
  const exitZero = countLines(log, /^EXIT 0$/)
  const exitFail = nonEmptyLines(log).filter((line) => /^EXIT [1-9]\d*$/.test(line)).length
  const detail = {
    declared: declared.length,
    exitZero,
    exitFail,
    summary: '',
    next: [],
  }
  if (exitZero === declared.length && exitFail === 0) {
    detail.summary = `验收已跑齐：${exitZero} 条 EXIT 0 / 声明 ${declared.length} 条，无失败`
    return result('G2', PASS, detail)
  }
  const missing = Math.max(0, declared.length - exitZero)
  detail.summary =
    exitFail > 0
      ? `${declared.length} 条验收里有 ${exitFail} 条退出码非 0`
      : `${declared.length} 条验收只跑了 ${exitZero} 条，还差 ${missing} 条`
  detail.next = [
    '没跑过的验收 = 没验收。把缺的补跑，结果以 `EXIT 0` 单独一行追加进 checks.log：',
    `  <命令>; echo "EXIT $?" >> .autonomy/checks.log`,
    exitFail > 0 ? '有非零退出码的先修到 0，或按规格 §6.1 记进 BLOCKED.md 的「已排除」段' : null,
  ].filter(Boolean)
  return result('G2', FAIL, detail)
}

// ---------------------------------------------------------------------------
// G3 Go 改动必在 devcloud 跑过
// ---------------------------------------------------------------------------

/**
 * G3：动过 `.go` 文件的任务，单测必须是在 devcloud 上跑的。
 *
 * 规格原文三条同时成立：
 *   ① `grep -c "devcloud" test.log` ≥ 1
 *   ② `grep -Ec "^(ok|PASS|FAIL)" test.log` ≥ 1
 *   ③ 退出码 0 的记录存在
 *
 * 「不适用」：非 Go 仓 / 未动 `.go` / 纯文档改动。这里用 `goChanged` 布尔表示
 * 调用方已经探明「本任务是否动过 .go 文件」；没有 test.log 而 goChanged 为真
 * → **fail**（动了 Go 却没有任何测试日志，这是要拦的）；没动 Go → skip。
 *
 * @param {{goChanged?: boolean, testLog?: string|null}} input
 * @returns {object}
 */
export function gateG3(input) {
  if (input?.goChanged !== true) {
    return result('G3', SKIP, {
      summary: '本任务未动 .go 文件，G3 不适用',
      reason: 'no go changes',
    })
  }
  const log = input?.testLog
  if (typeof log !== 'string' || log.trim() === '') {
    return result('G3', FAIL, {
      summary: '动了 Go 代码，但没有任何单测日志',
      devcloudHits: 0,
      okLines: 0,
      next: [
        '本地 make test 绿 ≠ CI 绿，必须在 devcloud 跑：',
        `  ssh devcloud 'cd <worktree> && make test' 2>&1 | tee .autonomy/test.log; echo "EXIT $?" >> .autonomy/checks.log`,
      ],
    })
  }
  const devcloudHits = (log.match(/devcloud/gi) ?? []).length
  const okLines = countLines(log, /^(ok|PASS|FAIL)\b/)
  const hasExitZero = countLines(log, /^EXIT 0$/) > 0
  const detail = { devcloudHits, okLines, hasExitZero, summary: '', next: [] }
  if (devcloudHits >= 1 && okLines >= 1 && hasExitZero) {
    detail.summary = `单测在 devcloud 跑过（${okLines} 条用例结果行，有 EXIT 0）`
    return result('G3', PASS, detail)
  }
  const lacking = []
  if (devcloudHits === 0) lacking.push('日志里没有 devcloud 字样')
  if (okLines === 0) lacking.push('日志里没有 ok/PASS/FAIL 用例结果行')
  if (!hasExitZero) lacking.push('日志里没有 EXIT 0')
  detail.summary = `单测证据不全：${lacking.join('；')}`
  detail.next = [
    '在 devcloud 上重跑并把完整输出落到 .autonomy/test.log：',
    `  ssh devcloud 'cd <worktree> && make test' 2>&1 | tee .autonomy/test.log; echo "EXIT $?" | tee -a .autonomy/test.log`,
    '注意：这一条只说「跑到过」，覆盖是否够看 G4',
  ]
  return result('G3', FAIL, detail)
}

// ---------------------------------------------------------------------------
// G4 行为变更必端测逐行有结果
// ---------------------------------------------------------------------------

/**
 * G4：改了用户可见行为的任务，端测矩阵必须逐行有 PASS/FAIL/SKIP，且零「未跑」。
 *
 * 规格原文：
 *   `grep -c '^| .* | \(PASS\|FAIL\|SKIP\) |' e2e-matrix.md` 等于矩阵行数，
 *   且 `grep -c '未跑\|TBD\|待定' e2e-matrix.md` 为 0。
 *
 * 矩阵行数怎么数：表头 `| ... |` 之后的、以 `|` 开头且不是分隔行（`|---|`）的行。
 * 这样「表头 + 分隔行」不会被算进分母，也不会被算成「没有结果」。
 *
 * @param {{behaviourChanged?: boolean, e2eMatrix?: string|null}} input
 * @returns {object}
 */
export function gateG4(input) {
  if (input?.behaviourChanged !== true) {
    return result('G4', SKIP, {
      summary: '本任务未改变用户可见行为，G4 不适用',
      reason: 'no behaviour change',
    })
  }
  const text = input?.e2eMatrix
  if (typeof text !== 'string' || text.trim() === '') {
    return result('G4', FAIL, {
      summary: '改了行为，但没有端测矩阵文件',
      matrixRows: 0,
      resolved: 0,
      pending: 0,
      next: [
        '行为变更必须逐行给出结论，写成 e2e-matrix.md：',
        '  | 场景 | 结论 | 证据 |',
        '  | 登录失败提示 | PASS | logs/e2e-1.txt |',
      ],
    })
  }
  // 先定位分隔行（`|---|---|`），分隔行之前的都是表头，之后才是数据行。
  // 只靠「单元格是 场景/结论」判断表头是靠不住的 —— 表头列名是用户自定的。
  const allLines = text.split('\n').map((line) => line.trim())
  const sepIndex = allLines.findIndex((line) => /^\|[\s:|-]+\|$/.test(line))
  const rows = []
  for (let index = 0; index < allLines.length; index += 1) {
    const line = allLines[index]
    if (!line.startsWith('|')) continue
    if (/^\|[\s:|-]+\|$/.test(line)) continue // 分隔行本身
    if (sepIndex >= 0 && index < sepIndex) continue // 分隔行之前 → 表头
    if (sepIndex < 0) {
      // 没有分隔行时退化成「看起来像数据行」的启发式：必须含结论词或待定词。
      if (!/\|\s*(PASS|FAIL|SKIP)\s*\||未跑|TBD|待定/i.test(line)) continue
    }
    rows.push(line)
  }
  const resolved = rows.filter((line) => /\|\s*(PASS|FAIL|SKIP)\s*\|/i.test(line)).length
  const pending = rows.filter((line) => /未跑|TBD|待定/i.test(line)).length
  const detail = { matrixRows: rows.length, resolved, pending, summary: '', next: [] }
  if (rows.length === 0) {
    return result('G4', SKIP, {
      summary: '端测矩阵里没有可识别的数据行',
      reason: 'matrix has no rows',
      next: ['矩阵每行写成 `| <场景> | PASS/FAIL/SKIP | <证据路径> |`'],
    })
  }
  if (resolved === rows.length && pending === 0) {
    detail.summary = `端测逐行有结论：${resolved}/${rows.length} 行已判，无待定项`
    return result('G4', PASS, detail)
  }
  const missing = rows.length - resolved
  detail.summary =
    pending > 0
      ? `${rows.length} 个场景里有 ${pending} 个写着「未跑/TBD/待定」`
      : `${rows.length} 个场景只判了 ${resolved} 个，还差 ${missing} 个没结论`
  detail.next = [
    '把每个场景都跑一遍并写下 PASS/FAIL/SKIP：',
    `  grep -n '未跑\\|TBD\\|待定' e2e-matrix.md`,
    'FAIL 行要么修到 PASS，要么在 BLOCKED.md 里写明为什么这条不修',
  ]
  return result('G4', FAIL, detail)
}

// ---------------------------------------------------------------------------
// G5 交付回执齐全
// ---------------------------------------------------------------------------

/**
 * G5：`RECEIPT.md` 的五格都必须有内容，且不含占位符。
 *
 * 规格原文：`grep -Ec "TODO\|待补\|^\+ *N/A" RECEIPT.md` 为 0，且五格非空。
 * 五格是：MR 链接 / 部署地址 / 审批链接 / 验证证据路径 / 回滚方式。
 *
 * 实现上的两个决定：
 *   1. 占位符检测放宽到行内任意位置（规格只查行首 `N/A`），因为 `TODO` 写在末尾
 *      同样是没写完。`N/A` 仍然只查「整格就是 N/A」的情形 —— 规格允许 `本任务无 MR`
 *      这种明确结论，而 `N/A` 不是结论。
 *   2. 五格是否齐全用「所有 `键: 值` 行的值都非空」判定，不硬编码五个中文键名：
 *      用户可能改键名，硬编码会让插件对自定义回执模板失效。空值行照样拦。
 *
 * @param {{receipt?: string|null, requiredSlots?: string[]}} input
 * @returns {object}
 */
export function gateG5(input) {
  const text = input?.receipt
  if (typeof text !== 'string' || text.trim() === '') {
    return result('G5', SKIP, {
      summary: '没有 RECEIPT.md，无法判定交付回执',
      reason: 'RECEIPT.md missing',
      next: ['按规格 §3.2 建 RECEIPT.md，五格：MR 链接 / 部署地址 / 审批链接 / 验证证据 / 回滚方式'],
    })
  }
  const lines = nonEmptyLines(text)
  const FIELD_RE = /^[-*]?\s*([^:：]{1,40})[:：]\s*(.*)$/
  const hollow = []
  const placeholders = []
  let fieldCount = 0
  for (const line of lines) {
    if (/TODO|待补|待填|XXX/i.test(line)) placeholders.push({ line, why: 'placeholder' })
    const match = FIELD_RE.exec(line)
    if (!match) continue
    fieldCount += 1
    const value = match[2].trim()
    if (value === '') hollow.push({ field: match[1].trim(), line })
    else if (/^N\/?A$/i.test(value)) placeholders.push({ field: match[1].trim(), line, why: 'N/A' })
  }
  const detail = { fieldCount, hollow: hollow.length, placeholders: placeholders.length, summary: '', next: [] }
  if (fieldCount === 0) {
    return result('G5', SKIP, {
      summary: 'RECEIPT.md 里没有可识别的 `键: 值` 行',
      reason: 'no receipt fields',
      next: ['回执每格写成 `MR 链接: <url>` / `部署地址: 未部署` 这种形状'],
    })
  }
  if (hollow.length === 0 && placeholders.length === 0) {
    detail.summary = `交付回执 ${fieldCount} 格都有内容，无占位符`
    return result('G5', PASS, detail)
  }
  const parts = []
  if (hollow.length > 0) parts.push(`${hollow.length} 格留空`)
  if (placeholders.length > 0) parts.push(`${placeholders.length} 处占位符`)
  detail.summary = `回执不齐：${parts.join('、')}`
  detail.hollowFields = hollow.map((item) => item.field)
  detail.next = [
    '没有链接就写明确结论，不要留空也不要写 N/A：',
    '  MR 链接: 无（仅本地提交，未推送）',
    '  部署地址: 未部署',
    '  审批链接: 无审批环节',
    '  验证证据: .autonomy/checks.log',
    '  回滚方式: git revert <sha>',
  ]
  return result('G5', FAIL, detail)
}

// ---------------------------------------------------------------------------
// G6 声称与证据一致（元门禁）
// ---------------------------------------------------------------------------

/**
 * G6：报告里的完成声明不能超出证据边界。
 *
 * 规格原文给的是一条 grep：
 *   `! grep -E "已完成|做好了|弄好了|应该没问题|基本完成" REPORT_DRAFT.md`
 *
 * 这是一道**启发式**门禁，误报会很难受（比如「已完成项见下」其实是合法的）。
 * 所以这里做了两件事：
 *   1. 只拦「无证据支撑」的声明：同一行里如果带了证据指针（文件路径 / EXIT 0 /
 *      反引号命令 / 数字+来源），就放行 —— 这正是规格想要的「每个『已修复』都要
 *      能指到一条 EXIT 0」。
 *   2. 报告不存在 → skip，而不是 fail：不是每个任务都有 REPORT_DRAFT.md。
 *
 * 明确不做的事：规格里的 ②③（每个数字都要能溯源到 checks.log）需要语义分析，
 * 这里**没有实现**，只做 ① 的可机检部分 + 证据指针白名单。README 的诚实清单里写了。
 *
 * @param {{report?: string|null}} input
 * @returns {object}
 */
export function gateG6(input) {
  const text = input?.report
  if (typeof text !== 'string' || text.trim() === '') {
    return result('G6', SKIP, {
      summary: '没有 REPORT_DRAFT.md，G6 无对象可判',
      reason: 'report missing',
    })
  }
  const CLAIM_RE =
    /已完成|做好了|做完了|弄好了|应该没问题|基本完成|全部完成|全部通过|都跑过了|单测通过|测试通过/
  // 证据指针：文件路径、EXIT 0、markdown 链接、或者显式的“证据/来源/见”标记。
  //
  // 注意这里**故意不认裸反引号**：`单测 \`通过\`` 里的反引号包的是被声称的词，
  // 不是证据。之前把 `` `...` `` 当证据指针，导致「单测 `通过`」这种典型裸声明被放行。
  const EVIDENCE_RE =
    /(\.autonomy\/|\.log\b|\.md\b|\.json\b|\.txt\b|EXIT 0|exited? 0|\]\([^)]+\)|https?:\/\/|证据[:：]|来源[:：]|见\s*\S+)/
  const bare = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    if (!CLAIM_RE.test(line)) continue
    if (EVIDENCE_RE.test(line)) continue
    bare.push(line)
  }
  if (bare.length === 0) {
    return result('G6', PASS, { summary: '报告里的完成声明都带了证据指针（或没有声明）', bareClaims: 0 })
  }
  return result('G6', FAIL, {
    summary: `${bare.length} 处完成声明没有证据支撑`,
    bareClaims: bare.length,
    items: bare.slice(0, 10),
    next: [
      '把每句完成声明改成能指到证据的形状，或者删掉它：',
      '  ❌ 单测通过',
      '  ✅ 单测通过（只跑了 ./pkg/a/... 与 ./pkg/b/...，见 .autonomy/test.log 的 EXIT 0）',
      '判据是「声称与证据一致」，不是「措辞要多谦虚」',
    ],
  })
}

// ---------------------------------------------------------------------------
// 适用性推断
// ---------------------------------------------------------------------------

/**
 * 从 TASK.md / CHECKS.md 的文本里推断这次任务动没动 Go、改没改行为。
 *
 * 为什么要推断而不是让用户配：让用户在设置页为每个任务手填「这次动没动 .go」
 * 是不现实的，而推断错了最坏结果是门禁 skip（放行），代价可接受。
 *
 * 推断规则（宁可漏判成 skip，不可误判成 fail）：
 *   - 出现 `.go` + 提交/改动类动词 → goChanged
 *   - 出现 e2e / 端测 / 接口 / 权限 / 页面 等行为词 → behaviourChanged
 *
 * @param {string} corpus - 通常是 TASK.md 与 CHECKS.md 拼起来。
 * @returns {{goChanged: boolean, behaviourChanged: boolean, why: string[]}}
 */
export function inferApplicability(corpus) {
  const text = typeof corpus === 'string' ? corpus : ''
  const why = []
  const goChanged = /\.go\b/.test(text) && /改动|修改|新增|修复|重构|变更|change|add|fix|refactor/i.test(text)
  if (goChanged) why.push('语料里出现 .go 与改动类动词 → G3 适用')
  const behaviourChanged = /e2e|端测|端到端|接口|页面|权限|发布|行为|UI\b/i.test(text)
  if (behaviourChanged) why.push('语料里出现行为类词 → G4 适用')
  return { goChanged, behaviourChanged, why }
}

// ---------------------------------------------------------------------------
// §6.2 空转判据
// ---------------------------------------------------------------------------

/**
 * §6.2 空转：把本轮与上一轮的门禁快照做 diff，完全一样 = 空转一次。
 *
 * 快照的形状固定为 `{G0: 'fail', G1: 'skip', ...}`，序列化成排序后的
 * `G0=fail\nG1=skip\n...` 字符串再比较 —— 这样 `diff` 的语义在 JS 里就是
 * 一个字符串相等判断，且落盘的文件人眼也能读、人也能 diff。
 *
 * @param {object} gateResults - `{G0: status, ...}` 或门禁结果数组。
 * @returns {string} 快照文本。
 */
export function serializeSnapshot(gateResults) {
  const statuses =
    Array.isArray(gateResults) && gateResults.length > 0 && gateResults[0]?.id
      ? Object.fromEntries(gateResults.map((item) => [item.id, item.status]))
      : gateResults ?? {}
  return GATE_IDS.map((id) => `${id}=${statuses[id] ?? 'skip'}`).join('\n') + '\n'
}

/**
 * 这一轮"有没有活可干"—— 空转判据的**语义前提**。
 *
 * 为什么需要它（真实误拦案例）
 * ---------------------------
 * 最初的空转判据只比快照是否相同。于是在**纯对话回合**里必然误判：
 * 用户问一句、AI 答一句，没有 `TASK.md`、没有交付物、没有验收变更，
 * 七道门禁全 skip，两轮快照逐字节相同 → 被判"你没有推进" → 拦住。
 * 但对话回合本来就不该有门禁状态变化，这个"没变化"不携带任何失败信息。
 *
 * 所以判据改成：**空转 = 「你有任务但两轮没推进」，不是「这轮什么都没变」。**
 *
 * 四条前提命中任意一条，才算"有活可干"：
 *   1. `TASK.md` 有未勾选条目（有明确目标没做完）
 *   2. `CHECKS.md` 有未跑齐/未通过的验收项
 *   3. `deliverables.txt` 里有文件缺失或为空
 *   4. 本轮已经拦过一次（说明确实在推进某个任务，不是闲聊）
 *
 * 四条都不成立 → 当前没有任何已知待办 → 空转判据必须 skip，不许拦。
 *
 * @param {object} inputs - 与 `runAllGates` 相同的输入（task / checks / checksLog / deliverables）。
 * @param {{blockedRound?: number}} [options] - `blockedRound`：本轮已被拦截的次数。
 * @returns {{pending: boolean, reason: string}} `pending` 为真才允许判空转。
 */
export function hasPendingWork(inputs, options = {}) {
  // 1) 目标清单有未勾选条目
  if (typeof inputs?.task === 'string' && /^- \[[ ]?\]/m.test(inputs.task)) {
    return { pending: true, reason: 'TASK.md 仍有未勾选的目标' }
  }

  // 2) 验收清单有没跑齐的项（与 G2 同一套口径：声明的条目数 vs EXIT 0 的行数）
  if (typeof inputs?.checks === 'string') {
    const declared = inputs.checks
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#') && /^[-*]\s/.test(line)).length
    if (declared > 0) {
      const log = typeof inputs?.checksLog === 'string' ? inputs.checksLog : ''
      const exitZero = log
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /^EXIT 0$/.test(line)).length
      const exitFail = log
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /^EXIT [1-9]\d*$/.test(line)).length
      if (exitZero < declared || exitFail > 0) {
        return { pending: true, reason: 'CHECKS.md 还有未跑齐或未通过的验收项' }
      }
    }
  }

  // 3) 交付物有缺失或为空
  if (
    Array.isArray(inputs?.deliverables) &&
    inputs.deliverables.some((item) => !item?.exists || !(item?.size > 0))
  ) {
    return { pending: true, reason: 'deliverables.txt 里有文件缺失或为空' }
  }

  // 4) 本轮已经拦过一次 —— 说明确实在一个任务里推进，不是闲聊
  const blockedRound = Number(options?.blockedRound ?? options?.blockedThisTurn ?? 0)
  if (Number.isFinite(blockedRound) && blockedRound > 0) {
    return { pending: true, reason: '本轮已经拦过一次，说明确实在推进某个任务' }
  }

  return {
    pending: false,
    reason: '当前没有任何已知待办（无未勾选目标、无未完成验收、无缺失交付物、本轮未拦过）',
  }
}

/**
 * 比较两轮快照，判定是否空转（§6.2）。
 *
 * **前提条件（必填）**：只有"确实有活可干"时，"快照没变"才等于"空转"。
 * 没有这个前提，纯对话回合会被误判 —— 见 `hasPendingWork` 的注释。
 *
 * `context.pendingWork` 不是 `true` 时**一律不判空转**。这是刻意的失败方向：
 * 项目硬要求是「宁可漏拦，不可把用户卡死」，所以拿不准时选择放行。
 * 同理，调用方忘了传 context 也不会误拦（但会被 `verify-idle.mjs` 的断言抓住）。
 *
 * @param {string|null} previous - 上一轮快照文本（NULL 表示这是第一轮）。
 * @param {string} current - 本轮快照文本。
 * @param {{pending: boolean, reason?: string}} context - 必填的语义前提，直接传 `hasPendingWork()` 的返回值。
 * @returns {{idle: boolean, reason: string}}
 */
export function detectIdle(previous, current, context) {
  // 前提不成立 → 不判空转。这一步必须在比较快照之前。
  if (context?.pending !== true) {
    return {
      idle: false,
      reason: `没有已知待办，不适用空转判据（${context?.reason ?? '未提供待办信息'}）`,
    }
  }
  if (typeof previous !== 'string' || previous.trim() === '') {
    return { idle: false, reason: 'first round: no previous snapshot' }
  }
  const normalize = (text) =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .sort()
      .join('\n')
  if (normalize(previous) === normalize(current)) {
    return { idle: true, reason: '本轮的七道门禁状态与上一轮完全相同，这一停没有任何信息量' }
  }
  return { idle: false, reason: 'snapshot changed' }
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

/**
 * 跑完七道门禁并汇总。
 *
 * @param {object} inputs - 见 index.js 里 buildGateInputs 的产出。
 * @param {{skipAsPass?: boolean}} [options] - `skipAsPass` 为真时 skip 不算拦（默认）。
 * @returns {{results: object[], failed: object[], skipped: object[], blocked: boolean, snapshot: string}}
 */
export function runAllGates(inputs, options = {}) {
  const skipAsPass = options.skipAsPass !== false
  const results = [
    gateG0(inputs),
    gateG1(inputs),
    gateG2(inputs),
    gateG3(inputs),
    gateG4(inputs),
    gateG5(inputs),
    gateG6(inputs),
  ]
  const failed = results.filter((item) => item.status === FAIL)
  const skipped = results.filter((item) => item.status === SKIP)
  const blocked = failed.length > 0 || (!skipAsPass && skipped.length > 0)
  return { results, failed, skipped, blocked, snapshot: serializeSnapshot(results) }
}
