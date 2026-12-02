# dsh-autonomy-gate —— 把「AI 不许半路停下」从提示词变成机制

> 用户 2648 条历史消息里有 **195 条是「继续」**，最长连敲 8 次。
> 原因不是模型不懂事，而是**回合结束时没有任何东西检查它到底做完了没有**。
> 上游规格 `.team/dsh-distill/workflows/agent-autonomy.md` 定义了七道完成判据（G0–G6），
> 但文档不会自己执行。这个插件把七道判据挂到回合关闭的那一刻。

---

## 它到底怎么拦的（先看这段，否则会误以为它是提示词工程）

拦截点在事件 **`agent/turn-stopping`**。DSH 官方 API catalog 对这个事件的描述原文是：

> The turn is about to close: the model owes no response (no live tool calls, no fresh steering).
> **Awaited before the boundary commits** — a listener that objects steers (`agent.steer(...)`)
> and the machine re-reads its inbox: fresh steering runs another step, none closes the turn.
> **Data decides, so listener order cannot change the outcome.**

翻成人话：

- 这个事件**不是**「返回 false 就能取消」的那种接口。你没法从 listener 里 return 一个值把回合摁住。
- 它的拦截语义是**往 inbox 里塞东西**。塞进去之后，回合循环的下一次检查
  （`if (turnEnds && this.inbox.nextStep.length === 0) break`）不成立 → 不 break → 再跑一步。
- 所以**唯一有效的拦截手段是 `agent.steer(...)`**（它落到 `inbox['next-step']`）。

三个由此推出的硬事实：

| 写法 | 落到哪个队列 | 能不能拦住本回合 |
|---|---|---|
| `agent.steer(msg)` | `inbox['next-step']` | ✅ **能**，回合循环不 break |
| `agent.inject(msg)` | `inbox['next-step']`，但 `wakeup: false` | ⚠️ 理论上也能，但语义不表达「我要求你再走一步」，本插件不用 |
| `agent.followup(msg)` | `inbox['next-turn']` | ❌ **不能**，那是下一回合的队列，本回合照样关闭 |

> 这就是为什么不能做成「注入一段系统提示说请自主推进」—— 提示词不会让 inbox 里多出一条消息，
> 回合该关还是关。**机制和喊话的区别就在这一个队列上。**

---

## 默认关闭（刻意的）

`Config.enabled` 默认 **`false`**。装完不打扰任何人。

理由是这类强拦截插件一旦默认开，所有人第一天就被卡住，然后它会被卸载 —— 那就等于没做。
默认关还有一个好处：你可以先观察它判定得准不准，再决定要不要真的让它拦人。

**怎么开**：**设置 → 插件 → 自主性门禁 → 总开关**（设置页会自动出现，见下）。
也可以改 profile 的 `cordis.patch.yml` 把 `config.enabled` 设成 `true`。

改完**不需要重启 DSH**，下一个回合就生效 —— 配置字段都带 `.volatile()`，
listener 常驻注册、每次调用现读配置，关闭态由 listener 第一行早返保证零成本。

> 配置字段**必须**带 `.volatile()`，两个理由缺一不可：
> 1. **不带，设置页整条消失** —— DSH 的设置表单只投影带 `.volatile()` 的字段；
>    一个都没有时 `volatileForm()` 返回 `undefined`，`describe()` 会**丢弃整条记录**，
>    用户在设置里根本看不到这个插件。
> 2. **带了，字段值是引用对象**（要用 `.get()` 读）—— 所以读取时一律过 `plain()`。
>
> 声明 `.volatile()` + 读取用 `plain()`，两者必须配套。只做一半就是「踩坑」第 1 条。

---

## 安装

装进 DSH profile 之前，**先读下面这个坑**，否则大概率装不上，而且报错信息不会告诉你原因。

### 这个坑必须知道：pnpm 10 vs pnpm 11

> ```
> DSH 内置 pnpm 是 11.x，但 profile 的 node_modules 可能由 pnpm 10 安装。
> 用 plugin_manager 安装会报 ERR_PNPM_UNEXPECTED_STORE。
> 解法：用本机全局 pnpm 10 执行 pnpm add link:<repo>，再手动在
> package.json 的 dsh.profile.bundles 加包名。**不要**在 profile 里手写 insert 行
> —— 本包自带 patch，已经 insert 过了（见「踩坑」第 4 条）。
> ```

**这条不是推测，是实测出来的：**

```bash
# ❌ 走 DSH 内置 pnpm 11（plugin_manager install_bundle）—— 始终失败
ERR_PNPM_UNEXPECTED_STORE

# ✅ 走本机全局 pnpm 10 —— 直接成功
cd ~/.dsh/profiles/desktop
pnpm add "link:$HOME/Github/dsh-autonomy-gate"
# + dsh-autonomy-gate link:<repo 的绝对路径>
# Done in 4.5s using pnpm v10.32.1      EXIT 0
```

原因：profile 的 `node_modules/.modules.yaml` 记录了当初安装时用的 packageManager
和 storeDir（例如 `pnpm@10.32.1` + `~/Library/pnpm/store/v10`）。pnpm 11 会强制使用
`store/v11`，与记录不一致时直接以 `ERR_PNPM_UNEXPECTED_STORE` 拒绝执行 ——
它既不会自动迁移，也不会降级，只是在开头就退出。

**所以：`pnpm add` 成功 ≠ 插件可用。** 它只是把包 link 进了 `node_modules`，
还需要两步手动注册，少一步插件就不会加载、设置页里也不会出现条目。

**红线：只许 `pnpm add`，不要 `pnpm install`。** 对一个已经装了二十几个插件的
profile 做全量重装，会把整棵依赖树推翻重来；装挂了很难回滚。

### 步骤

```bash
# 0) 先确认本机全局 pnpm 是 10.x，且与目标 profile 记录一致
pnpm -v                                                      # 期望 10.x
grep -m1 packageManager ~/.dsh/profiles/<profile>/node_modules/.modules.yaml

# 1) 用 pnpm 10 把本仓库 link 进 profile
#    （不要用 DSH 内置 pnpm，不要 pnpm install）
cd ~/.dsh/profiles/<profile>
pnpm add link:$HOME/Github/dsh-autonomy-gate
```

```yaml
# 2) 手动注册：~/.dsh/profiles/<profile>/package.json
#    把包名加进 dsh.profile.bundles 数组，例如：
dsh:
  profile:
    bundles:
      # …已有的 27 个…
      - dsh-autonomy-gate        # ← 加这一行
```

```yaml
# 3) 手动注册：~/.dsh/profiles/<profile>/cordis.patch.yml
#    本仓库自带 cordis.patch.yml（package.json 的 dsh.bundle.patch 指向它），
#    所以「把 autonomy-gate 插进树里」这一步**已经由包自己完成了**。
#    你在这里**只写覆盖行**改配置，**绝对不要**再写一条 insert:（原因见「踩坑」第 4 条）。
- id: autonomy-gate
  name: dsh-autonomy-gate
  config:
    enabled: true             # 默认是 false；想装完就开就写 true
    maxBlocks: 3              # 覆盖行的 config 是「整体替换」，不是深合并 —— 要写全
```

```bash
# 4) 重启 DSH（改 enabled 之后必须重启才生效）
```

> **装完先确认没有重复条目**：`dsh --profile <profile> --dump-config | grep -c "id: autonomy-gate"`
> 必须是 **1**。是 `2` 就说明你既留了包的 insert、又手写了一条 insert —— 此时插件不会报错，
> 但**设置页里它整行都不出现**（`configEditor.entries()` 会过滤掉非唯一的 id）。

装完之后配置字段**必须**标 `.volatile()`（否则设置页整条消失），
读取时必须过 `plain()`（否则门禁静默失效）—— 这两件事在代码里已经做好了，
改动 `Config` 时别把任何一半拆掉，见「踩坑」第 1 条与 `scripts/verify-config.mjs`。

**改 profile 之前先备份 `package.json` 和 `cordis.patch.yml`** —— 这两个文件是
profile 的装配清单，改错了会导致其他插件一起起不来。

本仓库不碰任何人的 profile：它只包含插件本体，以及 `cordis.patch.yml`
这一份待合并的片段。第 1–3 步的改动全部发生在 profile 里，不在这个仓库里。

---

## 踩坑

这一节是**真机跑出来的**，不是推演。五条都出过事，代价是「插件看起来装好了，其实一次都没跑」。

### 1. `.volatile()`：它是引用对象，不是 bug —— 但混着用会静默失效

这一条是本项目反复踩了三轮的地方，值得写透。

**两个独立的坑，方向相反：**

| | 症状 | 根因 |
|---|---|---|
| **坑 A** | 插件能跑，但**设置页整条消失** | 字段不带 `.volatile()` → `volatileForm()` 返回 `undefined` → `describe()` 丢弃整条记录 |
| **坑 B** | 设置页在，但门禁**静默永不生效** | 字段带 `.volatile()` 但读取时直接比较 → 引用对象 `=== true` 恒假 |

**必须同时做对这两件事，少一件就中一个坑。**

#### 坑 A：不带 `.volatile()` → 设置页整条消失

`dsh-settings` 的 `volatileForm()` 只认带 `meta.volatile` 的节点：

```js
function volatileForm(schema) {
  if (schema.meta.volatile) return plainSchema(schema);
  if (schema.type === "object") { /* 递归收子字段 */ 
    return Object.keys(dict).length === 0 ? undefined : z.object(dict);
  }
  // 既没 volatile 也不是 object → undefined
}
```

而 `describe()` 里：

```js
if (form === undefined) return []   // ← 整条记录被丢弃
```

后果比"表单为空"严重得多：**用户在设置页根本看不到这个插件**，
`settings/describe` 的命名空间列表里也没有它，写入还会抛 `has no volatile fields`。

#### 坑 B：带了 `.volatile()` 但读取时不 `.get()` → 静默失效

`.volatile()` 的语义是「把这个字段暴露成一个**稳定的配置引用**」（为了支持热更新），
所以值是引用对象而不是原始值：

```js
z.object({ enabled: z.boolean().default(false).volatile() })({ enabled: true })
// => { enabled: { get: [Function], [Symbol(cosmokit.volatile.write)]: [Function] } }
```

诊断时最容易看错的一点：**`JSON.stringify` 出来是 `{}`**，因为引用对象只有 `get`
（函数，不参与序列化）和一个 symbol 键（不参与序列化）。看起来像"解析成了空对象"，
其实**值一直在 `get()` 里**：

```js
const v = parsed.enabled
JSON.stringify(v)                  // '{}'          ← 误导
Object.keys(v)                     // ['get']
Object.getOwnPropertySymbols(v)    // [ Symbol(cosmokit.volatile.write) ]   ← 真相在这
typeof v.get                       // 'function'
v.get()                            // true          ← 值在这
```

官方判据在 `@deepseek-ai/cosmokit`：

```js
function isVolatile(value) {
  return typeof value === "object" && value !== null && write in value;
}
```

于是 `config?.enabled === true` 恒 `false` → 门禁永不运行，**零报错**。

> 📌 这一条的教训不是"没验证"，而是**"验了但按错误假设解释现象"**。
> 看到 `JSON.stringify` 出 `{}` 时，正确动作是查 `typeof v.get` 和
> `Object.getOwnPropertySymbols`，而不是直接判定"解析成空对象"。

#### 正确解法：声明 `.volatile()` + 读取一律过 `plain()`

```js
// 声明：每个字段都要
enabled: z.boolean().default(false).description('...').volatile(),

// 读取：每个字段都要过 plain()
function plain(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'object' && typeof value.get === 'function') {
    const got = value.get()
    return got === undefined ? fallback : got
  }
  return value
}

const enabled = plain(config?.enabled, false) === true
```

`plain()` 同时兼容**引用对象**和**普通值**两种形态 —— 这点很重要：
经过 loader 解析的是引用对象，而单元测试/早绑定路径拿到的是普通值。
**混着用而不兼容，才是这份 bug 的真正来源。**

六个字段（`enabled` / `maxBlocks` / `idleDetection` / `skipAsPass` / `stateDir` /
`feedbackLanguage`）**全部**过 `plain()`，见 `resolveConfig()`。少写一个就是一处静默失效。

#### 怎么防它再犯

`scripts/verify-config.mjs` 用 40 条断言钉住这个契约：

- `volatileForm(Config) !== undefined` + 逐个字段断言 `meta.volatile === true` ← 卡坑 A
- `resolveConfig()` 对三种形态（真 volatile 引用 / 普通值 / 手搓引用）都解出正确值 ← 卡坑 B

### 2. `--dump-config` 全绿 ≠ 插件能跑

**症状**：`--dump-config` exit=0、能看到 `- id: autonomy-gate`、stderr 干净，
于是认为装好了 —— 但插件根本没生效。

**根因**：`--dump-config` 只证明「组合没报错、条目在树里」。它**不**证明：
`apply` 真的被调用了、`apply` 收到的 config 是对的、listener 里读配置的方式是对的。
第 1 条那个 bug 全程绿灯，因为配置**确实**传进来了 —— 只是被解析成了引用对象。

**解法**：真跑一个回合，让插件在 `apply` 里打印 `plain()` 解出来的**值**：

```js
export function apply(ctx, config) {
  ctx.logger.info(`[<name>] enabled=${JSON.stringify(plain(config?.enabled, false))}`)
  // ...
}
```

然后起一个隔离实例发一句话，在日志里确认这行出现、且值正确。
**只有这一步能证明插件在工作。**

> ⚠️ **别用 `typeof config.enabled === 'object'` 当判据。** 带 `.volatile()` 的字段
> **本来就该是**引用对象（见第 1 条），`typeof` 出 `object` 是**正常形态、不是错误**。
> 这次就因为拿它当"出错了"的证据，把结论搞反过一轮。要看的是 `plain()` 解出来的值。

**怎么验证**：日志里 `enabled=true`（而不是 `false`/`undefined`）；
再构造一次**该被拦**的场景，确认真的被拦。两者都过才算跑通。

### 3. profile 里该写 `insert:` 还是覆盖行 —— 看插件**有没有自带 patch**

**这条最容易搞反，因为答案取决于插件形态。判据只有一句：**

> **插件包自带 `cordis.patch.yml` → profile 只写覆盖行 `- id:`，绝不再写 `insert:`。**
> **插件包不带 patch → profile 才需要 `insert:`。**

本插件属于**前者**（`package.json` 的 `dsh.bundle.patch` 指向自带的 `cordis.patch.yml`，
那条 `insert:` 在装包时就已经执行了）。所以 profile 里只写覆盖行。

`insert:` 是**追加**一个新条目；覆盖行是**修改**一个已存在条目。两者语义不同：
对一个尚不存在的 id 写覆盖行，会得到 `patch: entry "x" not found` 的 warn；
而重复 insert 会插出两条同 id 条目 —— 那是第 4 条要讲的高危坑。

**怎么验证**：`--dump-config | grep -c "id: autonomy-gate"` 必须是 **1**；
启动日志里没有 `entry not found` / `did not activate`。

### 4. 插件自带 patch 时又手写 `insert:` → 整条记录被静默丢弃（**最坑**）

**症状**（两种，且都不像"插错了"）：
- 设置页里这个插件**整行都不出现**；
- 若从设置页保存，报 `Configuration for "autonomy-gate" is overridden by a home patch or command-line overlay`；
- `--dump-config` **仍然 exit=0、不报任何错**，但该 id 出现**两次**。

**根因**：包自带的 patch 已经 `insert:` 过 `autonomy-gate`。profile 再写一条 `insert:` →
树里出现两条同 id 条目 → `configEditor.entries()` 里的去重把它俩一起排除：

```js
const counts = new Map()
for (const entry of candidates) counts.set(entry.options.id, (counts.get(entry.options.id) ?? 0) + 1)
return candidates.filter((entry) => counts.get(entry.options.id) === 1)   // ← 只留唯一的
```

计数为 2 → **两条都被过滤掉** → 设置页不渲染。这是 filter，不是"取第一条"。

**杀伤力**：症状与「插件本身没修好」**一模一样**。实测中有一次据此判定"修复无效"，
差点回滚一个正确的修复。**设置页不出现时，先查 patch 有没有重复 insert，再怀疑代码。**

**解法**：

```yaml
# ❌ 错：包已经 insert 过，这是第二条 → 整条被丢弃
- insert:
    - id: autonomy-gate
      name: dsh-autonomy-gate
      config:
        enabled: true

# ✅ 对：覆盖行
- id: autonomy-gate
  name: dsh-autonomy-gate
  config:
    enabled: true
```

**注意：覆盖行的 `config` 是整体替换，不是深合并。** 实测：bundle 里写 `maxBlocks: 5`，
覆盖行只写 `enabled: true`，结果 `maxBlocks` 直接消失、回落成 schema 默认值 `3`。
所以覆盖行**要把 config 写全**。本插件恰好 bundle 默认值与 schema 默认值一致，
只写 `enabled` 也不会出事 —— 但那是巧合，不是契约。

**怎么验证**：

```bash
dsh --profile <profile> --dump-config | grep -c "id: autonomy-gate"    # 必须 1
```

### 5. （附带）SSH heredoc 会吃掉 JS 转义

**症状**：本地能跑的 JS，用 `ssh host <<'EOF' ... EOF` 写过去之后语法非法，
报错位置还很奇怪。

**根因**：heredoc 传输过程中 `\n`、`\t`、反引号等会被 shell 层处理掉，
带转义的 JS（尤其是正则、模板字符串）会被破坏。

**解法**：用 `scp` 传文件，或 `printf "%s\n" "行1" "行2" ...` 逐行写。

**怎么验证**：写完在远端 `node --check <file>`；不过 `node --check` 只查语法，
**import 解析要真 import 一次才暴露**。

---

## 已知问题

先看这张表，逐条的细节和取舍理由在后面[诚实清单](#诚实清单没做的打了折的可能出问题的)里。

| # | 问题 | 具体到什么程度 |
|---|---|---|
| 1 | **G5 只校验非空，不校验固定键名** | 实现上只要求「所有 `键: 值` 行的值都非空」。**回执只写三格、三格都非空，也能过 G5。** 规格要求的五格（MR 链接 / 部署地址 / 审批链接 / 验证证据 / 回滚方式）没有被硬编码校验 —— 代价是松，换来的收益是自定义回执模板不会被误杀。 |
| 2 | **G6 只做了最简单的证据指针检查，判不了语义层** | 只判断「含完成词的行里有没有证据指针」（`.autonomy/`、`.log`、`EXIT 0`、markdown 链接、`证据:`/`来源:`/`见 X`）。规格里 G6 的 ②「每个『已修复』要能指到一条 `EXIT 0`」和 ③「每个数字要能在 `checks.log` 里找到来源」**需要语义分析，没有实现**。G6 因此是七道门禁里最弱的一道。 |
| 3 | ~~`agent.steer()` 能否拦住尚未验证~~ **已实测证实** | 在 devcloud 的独立 `DSH_HOME` 里跑真实回合（真 LLM、真 `dshturn` 循环）实锤：同一个 `turn` 上 `turn-stopping` 被触发 3 次（`G0=fail` → `BLOCKED` → `IDLE=1` → `BLOCKED` → `G0=pass`），回合确实没关；AI 还真去改了 `TASK.md`。后续又在**真实 web profile（27 个插件共存）**上复验通过，与 `dsh-agent-team-playbook`、`dsh-prompt-history` 无冲突。`scripts/verify-blocking.mjs` 仍保留为快速的离屏回归（真 Context、真 `ctx.serial`、假 agent）。 |

此外还有 `feedbackLanguage` 只存不用、`deliverables.txt` 不支持通配符、不跑任何 shell 命令等
若干打折之处，都写在下面的诚实清单里，没有藏着。

---

## 本地验证（装进 profile 之前先跑一遍）

```bash
cd ~/Github/dsh-autonomy-gate

# 1) 依赖（schemastery + dsh-llm）
pnpm install

# 2) 语法与结构检查
node --check lib/gates.js
node --check lib/index.js
python3 -m json.tool package.json > /dev/null && echo "package.json OK"
python3 -c "import yaml; yaml.safe_load(open('cordis.patch.yml')); print('cordis.patch.yml OK')"

# 3) 七道门禁的判定单测（造假场景，验判定对不对）
node scripts/verify-gates.mjs

# 4) 配置契约回归（防「设置页消失」和「静默失效」两个坑复发）
node scripts/verify-config.mjs

# 5) 端到端拦截验证（起真 Context，验回合到底拦不拦得住）
node scripts/verify-blocking.mjs

# 或者一条命令跑全部（152 条断言）
npm test
```

装进 profile 是 Lead 的动作（本仓库不含也不会改 profile）：**把包加进 bundles 即可**，
`autonomy-gate` 这一条由包自带的 `cordis.patch.yml` 自动 insert。
要改默认值就在 profile 里写**覆盖行**（`- id: autonomy-gate`），**不要**手写 `insert:`
—— 重复 insert 会让整条记录被静默丢弃，见「踩坑」第 4 条。

---

## 门禁判定表

全部实现集中在 `lib/gates.js`，是**纯函数**：输入是字符串/数组，输出是 `{id, status, summary, detail}`。
不做任何 I/O，所以可以脱离 DSH 单测（`scripts/verify-gates.mjs` 就是这么干的）。

`status` 是三态：`pass` / `fail` / `skip`。**`skip` 不是 `fail`** —— 它表示「这条门禁对这次任务
不适用」或「判定依据不存在」。判不了就 skip 并写明原因，**误判比不判更伤**。

| 门 | 规格原文判定 | 本插件的确定性实现 | 什么时候 skip |
|---|---|---|---|
| **G0** 目标清单闭合 | `grep -c '^- \[ \]' TASK.md` == 0 | 逐行匹配 `- [ ]` / `- []`，计数必须为 0；带回未勾选条目原文 | 没有 `TASK.md` |
| **G1** 交付物存在且非空 | `test -s` 循环 | 读 `deliverables.txt` 每行 → `statSync` 探 `exists && size > 0`；缺失与空文件**分开报** | 没有 `deliverables.txt` 或清单为空 |
| **G2** 验收跑过且退出码 0 | `grep -c '^EXIT 0$'` == CHECKS 条目数，且无 `EXIT [1-9]` | 数 `CHECKS.md` 里 `- ` 开头的条目；数 `checks.log` 里 `^EXIT 0$`；同时统计非零退出码 | 没有 `CHECKS.md`，或里面没有 `- ` 条目 |
| **G3** Go 改动必在 devcloud 跑过 | 三条同时成立：≥1 个 `devcloud`、≥1 行 `^(ok\|PASS\|FAIL)`、有退出码 0 记录 | 对 `test.log` 做三重 grep，逐条报告「差哪一条」 | 没动 `.go` 文件（由语料推断） |
| **G4** 行为变更端测逐行有结果 | `grep -c '^\| .* \| (PASS\|FAIL\|SKIP) \|'` == 矩阵行数，且零「未跑」 | 定位表格分隔行 `|---|`，之前算表头、之后算数据行；数已判行与 `未跑/TBD/待定` 行 | 没改用户可见行为（由语料推断） |
| **G5** 回执五格齐全无占位符 | `grep -E "TODO\|待补\|^\+ *N/A"` 为 0 | 逐行解析 `键: 值`；值为空 → 记空格；值为 `N/A` 或行内有 `TODO/待补` → 记占位符 | 没有 `RECEIPT.md`，或里面没有 `键: 值` 行 |
| **G6** 声称与证据一致（元门禁） | `! grep -E "已完成\|做好了\|弄好了\|应该没问题\|基本完成"` | 命中完成词的行，若**同时**没有证据指针（`.autonomy/`、`.log`、`EXIT 0`、markdown 链接、`证据:`/`来源:`/`见 X`）→ 判裸声明 | 没有 `REPORT_DRAFT.md` |

### 适用性怎么定的

G3 / G4 需要知道「这次任务动没动 Go」「改没改行为」。让用户在每个任务上手填不现实，
所以用 `TASK.md` + `CHECKS.md` 的全文做**语料推断**（`inferApplicability`）：

- 出现 `.go` **且** 出现改动类动词（改动/修改/新增/修复/重构/change/add/fix/refactor）→ G3 适用
- 出现 `e2e` / `端测` / `端到端` / `接口` / `页面` / `权限` / `发布` / `行为` / `UI` → G4 适用

推断错的代价是**多一次 skip（放行）**，不会误拦。这是刻意选的方向。

### §6.2 空转判据

```js
// 每轮交回前跑，跟上一轮比
snapshot = 'G0=fail\nG1=skip\n...\nG6=pass\n'   // 固定七行，排序后比较
diff(previous, current) === ''  →  记为一次空转 → 不许交回
```

含义：上一轮你说要干的事，这一轮七道门禁的状态跟上一轮**一模一样**，说明你根本没推进。
这一停没有任何信息量 —— 它只会换来用户再敲一次「继续」。

命中后反馈里会明确要求**换策略维度**（规格 §6.1：换证据源 / 换粒度 / 换环境 / 换实现路径 / 降要求），
并往 `BLOCKED.md` 追加一条「已排除」。

#### ⚠️ 适用前提：**空转 = 「你有任务但两轮没推进」，不是「这轮什么都没变」**

这条判据**不是无条件生效的**。它只在「确实有活可干」时才允许判定空转，
由 `hasPendingWork()` 把关，命中以下任意一条才算有活：

| # | 前提 | 判据 |
|---|---|---|
| 1 | `TASK.md` 有未勾选条目 | `^- \[[ ]?\]` |
| 2 | `CHECKS.md` 有未跑齐/未通过的验收项 | 声明条目数 > `EXIT 0` 行数，或存在 `EXIT [1-9]` |
| 3 | `deliverables.txt` 有文件缺失或为空 | `!exists \|\| size <= 0` |
| 4 | **本轮已经拦过一次** | `blockedThisTurn > 0`，说明确实在推进某个任务 |

四条都不成立 → **当前没有任何已知待办 → 空转判据 skip，不拦**。

**为什么必须有这个前提**（真实误拦事故）：用户在工作区里没有 `TASK.md`、没有交付物、
没有任何验收清单，只是在**纯对话**（问「继续」，AI 回答进度）。这种回合七道门禁全 skip，
两轮快照逐字节相同，旧逻辑据此判定「你没有推进」并拦住 —— 但对话回合本来就不该有状态变化，
这个"没变"不携带任何失败信息。

修复后同样场景的 `checks.log` 会明确记账，而不是静默放行：

```
turn=1 IDLE_SKIP 当前没有任何已知待办（无未勾选目标、无未完成验收、无缺失交付物、本轮未拦过）
turn=1 G0=skip G1=skip G2=skip G3=skip G4=skip G5=skip G6=skip
```

失败方向是刻意选的：拿不准时**放行**（宁可漏判一次空转，也不要把纯对话的用户卡住）。
`detectIdle()` 的第三个参数 `context` 是必填的，调用方忘了传也不会误拦 ——
但这会被 `verify-gates.mjs` 的断言抓住。

---

## 失败降级策略（硬要求）

**门禁是辅助设施，它自己挂了绝不该拖累用户。** 四层兜底，任何一层都不允许把用户卡死：

| 层 | 挂法 | 行为 |
|---|---|---|
| 1 | 单个门禁判定抛异常 | `runAllGates` 外层 `safeRun` 捕获 → **记录并放行** |
| 2 | 读状态文件失败 / 文件过大 / 不是文件 | `readTextSafe` 返回 `null` → 该门禁走 `skip` 分支 |
| 3 | 落盘失败（磁盘满、无权限） | `appendCheckLog` / `writeSnapshot` / `writeBlocked` 只 `warn`，**不影响判定**，更不拦 |
| 4 | `agent.steer()` 自己抛异常（agent 已 dispose） | listener 最外层 `try/catch` 吞掉并记 `error`，**不往外冒**（否则会污染同事件的其他 listener） |

另外还有一条**防死循环**上限：

```
Config.maxBlocks（默认 3）—— 同一回合最多拦 3 次
```

到顶就放行，并在 `BLOCKED.md` 里写清楚「为什么放行 + 仍未通过哪几道 + 已排除什么」。
**没有这个上限，一个有 bug 的门禁就能把会话锁进死循环 —— 那比停下更糟。**

> 这四层 + 上限，都是为了兑现一句话：**宁可漏拦，不可把用户卡在一个交不回的回合里。**

---

## 拦截时给 AI 什么反馈

不是「门禁未通过」这种废话，而是结构化、可执行的：

```
## Autonomy Gate：这一轮还不能交回

2 道完成判据未通过。这不是建议，是回合边界的硬门禁……

### G0 未通过：还有 2 条目标未勾选
在 TASK.md 里把已完成条目改成 `- [x]`：
  grep -n '^- \[ \]' TASK.md
剩下的条目如果做不完，按规格 §6.1 记进 BLOCKED.md 的「已排除」段再交回
具体条目：
  - [ ] 建插件骨架 | 判定: test -s package.json
  - [ ] 写 README | 判定: test -s README.md

### G2 未通过：3 条验收只跑了 2 条，还差 1 条
没跑过的验收 = 没验收。把缺的补跑，结果以 `EXIT 0` 单独一行追加进 checks.log：
  <命令>; echo "EXIT $?" >> .autonomy/checks.log

### §6.2 空转判据命中
本轮的七道门禁状态与上一轮完全相同，这一停没有任何信息量
必须换一个策略维度（规格 §6.1）……
```

三要素齐全：**哪一道没过** + **差什么（带数字）** + **下一步具体命令（可复制执行）**。

消息头会写明 `[autonomy-gate] 以下是自动门禁……不是用户发言`，避免模型把它当成人类的新指令。

---

## 状态落盘

**两类文件，两种作用域 —— 这是本插件最容易改错的地方。**

| 类别 | 包含 | 落在哪 | 为什么 |
|---|---|---|---|
| **任务交付物** | `TASK.md` `CHECKS.md` `deliverables.txt` `test.log` `e2e-matrix.md` `RECEIPT.md` `REPORT_DRAFT.md` | `<cwd>/.autonomy/` | 任务声明了什么，同一个工作目录下的所有会话看的是**同一份** |
| **运行时状态** | `checks.log` `snapshot-*.json` `snapshot.current/prev` `BLOCKED.md` | `<cwd>/.autonomy/sessions/<sessionId>/` | 这个会话跑到哪了，**每个会话各自一份** |

> **一句话：任务声明了什么按 cwd；这个会话跑到哪了按会话。**

```
<会话 cwd>/.autonomy/
├── TASK.md              # 交付物（共同）
├── CHECKS.md            # 交付物（共同）
├── deliverables.txt     # 交付物（共同）
├── test.log             # 交付物（共同，G3 读）
├── e2e-matrix.md        # 交付物（共同，G4 读）
├── RECEIPT.md           # 交付物（共同，G5 读）
├── REPORT_DRAFT.md      # 交付物（共同，G6 读）
└── sessions/
    └── <sessionId>/         # 每个会话一个目录
        ├── checks.log       # 本会话每轮判定
        ├── snapshot-<turn>.json
        ├── snapshot.current
        ├── snapshot.prev
        └── BLOCKED.md
```

### 为什么必须按会话隔离（真实事故）

早先版本把运行时状态也放在 `<cwd>/.autonomy/` 根上，于是**同一个工作目录下的所有会话
共用一个 `checks.log`**。实测某 cwd 下有 **142 个会话**共用同一个文件，日志里 turn 号在
`13` 和 `3` 之间反复回落：

```
turn=12, turn=3, turn=3, turn=13, turn=13, ..., turn=3, turn=3, turn=13, ...
```

`turn` 是**每个会话独立**的单调计数器，单会话内不可能出现 `13 → 3`。
这只能是两个以上会话在互相覆盖。

**危害不只是日志脏**：`snapshot.current` 被别的会话改掉之后，「连续两轮相同」这个
空转判据的**前提本身就不成立**了 —— 判据会在完全无关的时机误触发。

**判据（一行）**：某个状态目录下出现两个以上 turn 号即中招

```bash
grep -o "turn=[0-9]*" <cwd>/.autonomy/sessions/<id>/checks.log | sort -u | wc -l   # 应恒为 1
```

### 拿不到 sessionId 怎么办

退回 `<cwd>/.autonomy/`（旧行为）并记一条 `warn`，**不用时间戳/PID 编造一个**。
编造的值会把状态写到下次找不回来的地方，制造比原 bug 更难查的问题。

`sessionId` 取自 `agent.session.header.id`。DSH 的 `SessionHeader` 里 `id` 是 **required**、
`cwd` 是 **optional** —— 所以拿 cwd 当状态键不但会撞车，subagent 场景还可能直接取不到。

### 向后兼容

首次升级到按会话隔离的版本时，**不读**旧的 `<cwd>/.autonomy/checks.log`：
那个文件可能是别的会话写的，读它就是把 bug 带回来。代价是丢一次历史快照比较，
退化为「首轮无快照，不判空转」（`detectIdle(previous=null)` 的自然行为），安全。

`checks.log` 里的一行长这样，人眼能读、也能直接 `diff`：

```
2026-12-02T02:55:36.280Z turn=1 G0=fail G1=skip G2=skip G3=skip G4=skip G5=skip G6=skip
2026-12-02T02:55:36.280Z turn=1 BLOCKED round=1 failed=G0
2026-12-02T02:55:36.285Z turn=2 G0=fail ... G6=skip IDLE=1
```

---

## 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关。**默认关闭。** |
| `maxBlocks` | `3` | 同一回合最多拦几次。到顶放行并写 `BLOCKED.md`。 |
| `idleDetection` | `true` | 启用 §6.2 空转判据。 |
| `skipAsPass` | `true` | `skip` 是否放行。默认放行 —— 纯文档任务不该被 G3 卡住。 |
| `stateDir` | `.autonomy` | 状态目录名，相对会话工作目录。 |
| `feedbackLanguage` | `zh` | 反馈语言（zh / en）。**见下方诚实清单**。 |

**两种改法，都不用重启：**

1. **设置页**（推荐）：设置 → 插件 → 自主性门禁。表单由
   `ctx.settings.configure({ auto: true })` 把 `Config` schema 自动投影出来，不需要写 React。
   每个字段的 `.description()` 就是表单里的说明文字。
2. **改 profile**：编辑 `cordis.patch.yml` 里 `autonomy-gate` 那条的 `config:`，然后重载 profile。

字段都带 `.volatile()`（设置页需要它才会渲染），所以运行时拿到的是**引用对象**，
读取一律过 `plain()`（见「踩坑」第 1 条）。改完**下一个回合就生效**，无需重启。

---

## 诚实清单：没做的、打了折的、可能出问题的

写在这里，是因为「看起来完成实际上啥也没做完」是这份规格要治的头号问题 ——
那这个插件自己就不该犯。

### 没实现的

1. **G6 的 ②③ 两条没做。** 规格里 G6 有三条：① 完成声明不能超出证据边界（**已实现**）；
   ② 每个「已修复」要能指到一条 `EXIT 0`；③ 每个数字要能在 `checks.log` 里找到来源。
   ②③ 需要语义分析（判断哪句话是"修复"、哪个数字对应哪条日志），**做不到确定性判定，
   所以没有实现**，只做了 ① 的可机检部分 + 证据指针白名单。G6 因此是七道门禁里最弱的一道。
2. **`feedbackLanguage` 只存不用。** 配置项存在、能在 schema 里看到，但反馈文本目前**硬编码中文**，
   没有真正按 en 渲染。留着这个字段是因为删掉它会让 schema 变更；但它现在是个**摆设**，
   不要以为切 en 会变英文。
3. **G5 没硬编码五个中文键名。** 规格给了固定的五格（MR 链接 / 部署地址 / 审批链接 / 验证证据 / 回滚方式），
   实现上只校验「所有 `键: 值` 行的值都非空」。原因是用户可能改键名，硬编码会让插件对
   自定义回执模板失效。**代价是：回执只写三格、三格都非空，也能过 G5。** 这是已知的松。
4. **`deliverables.txt` 里的路径不支持通配符。** 只能逐行写具体路径。
5. **不跑任何 shell 命令。** 规格原文里 G0–G5 大多写成 `grep` / `test -s` / `while read`。
   本实现一个 shell 都不跑，全部用 Node 读文件数行。**这是刻意的**：在 turn-stopping 里执行
   用户命令，超时、权限、副作用全不受控，而门禁本身不值得拥有那个权力。
   代价是：如果用户把判定逻辑写在 shell 脚本里（比如自定义的 `make verify`），本插件读不到它的结果，
   只能靠用户把输出落进 `checks.log`。

### 可能出问题的

1. **`agent.steer()` 在 turn-stopping 阶段是安全的，但这是我从源码推出来的，不是我测出来的。**
   依据：`turn()` 里 event 是 `await this.dispatch.serial(...)`，`steer` → `send(input,'next-step',true)`
   → `inbox.splice` + `wakeDriver()`；`wakeDriver` 在 `phase.kind === 'running'` 时只置
   `wakeRequested = true` 就返回，**不会重入起第二个 driver**。所以安全。
   **但我没有在真实 DSH 进程里跑过这一条** —— 见下一条。
2. **端到端验证用的是手写假 agent，不是真 Agent 实例。**
   `scripts/verify-blocking.mjs` 起的是**真 Cordis Context**、用**真 `ctx.serial`** 派发事件，
   但 agent 是假的（只有 `session.header.cwd` 和 `steer`，`steer` 里照着真实现往
   `inbox['next-step']` push）。所以它验证了「插件在收到事件后会不会塞东西」，
   **没有**验证「真实 DSH 进程里塞了之后回合是不是真的不关」。后者需要装进 profile 实跑，
   属于 Lead 的动作。
3. **语料推断可能误判。** G3/G4 的适用性靠 `TASK.md`/`CHECKS.md` 里的关键词猜。
   最坏情况：一个改了 Go 但 `TASK.md` 里没写 `.go` 的任务，G3 会被 skip 掉（漏拦）。
   反过来（误拦）概率更低，因为改了 Go 的任务很难不在清单里提代码。
4. **`maxBlocks` 是按回合计数的，而"回合"的边界由 `turn` 参数判定。**
   如果真实 DSH 在某个流程里对同一个 turn 反复派发 turn-stopping（比如一次拦截后
   又跑了一步、再派发一次），计数会正确累计到上限然后放行 —— 这是预期行为。
   但如果 `turn` 号不变而用户主动取消又重开，计数会误重置。**未验证这种边界。**
5. **`snapshot.current` 是"提交点"。** `writeSnapshot` 先写 `snapshot-<turn>.json` 和
   `snapshot.prev`，最后才覆盖 `snapshot.current`。如果最后一步失败，下一轮会拿旧的
   `snapshot.current` 跟自己比，**最多多判一次空转**（即多拦一次），不会静默丢状态。
   这个取舍是刻意的，但意味着磁盘异常时可能多拦一次。

---

## 相关资产

- 上游规格：`.team/dsh-distill/workflows/agent-autonomy.md`（§3.2 七道门禁、§6.2 空转、§6.1 换策略）
- 同批次规格：`.team/dsh-distill/workflows/plugin-distillation.md`、`incident-triage.md`
- 结构参照：同类 DSH 插件（`cordis.patch.yml` 清单 + `lib/` 纯函数 + `scripts/` 验证脚本的布局）

## 许可

MIT
