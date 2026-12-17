# dsh-skill-router

**两个缺口，同一形状：存储不再摊平，加载不再裸奔。**

DSH 插件（function plugin）。官方包 `@deepseek-ai/dsh-tool-skill` **零改动**。

---

## 为什么要做

问题从来不是「技能太多」，而是**选择空间没有边界**——把每个选项摊在每一步，而每步实际只需要 1–3 个。本插件补的是同一原则下的两个缺口：

| 缺口 | 官方现状 | 本插件 |
|---|---|---|
| **存储**（每步固定开销） | 每个技能一行 `- \`name\`: description`，作为**持久 user 消息**（`source.kind='skill-catalog'`）常驻历史，随技能库线性膨胀（201 技能时实测 53,974 B / 重算 59,649 B） | 只发**域索引**（域 × 条数 × 标签；本机 31 技能 → 11 行 / 约 450 字符），要细节时 `skill_index(domain)` 展开 |
| **加载**（一次吃多少） | 正文全文 + 一句「base directory 在这，按需加载」。而本机 `references/` 下 **224 个目录 / 329 份 .md / 3.0 MB** 没有任何地图 ⇒ 模型只能凭正文记忆硬做（漏读）或 glob 后逐个试（盲读） | 加载 = 正文 + **参考索引**：每份一行 `id — 摘要`，摘要取自 `index.md` 的 `## 何时用` 第一条（缺失退回 `# 标题`），模型据此只读该读的那份 |

### 机制真相：是**互斥**，不是遮蔽

早期设计假设「官方在全局 base 作用域、本插件在 agent 作用域 ⇒ 作用域遮蔽全局」。**这个假设错了**，2026-10-19 实机撞墙：

```
tool "skill" is already registered in this scope
```

根因（读引擎源码，非推测）：`register()` 把工具注册进**调用方 ctx 的 scope**（`ScopedLayers.effect` → `scopeOf(ctx)`，`packages/core/scope/src/store.ts:226-233`），而官方 `tool-skill` 行本身就挂在 preset 里 ⇒ 与本插件**同层**。`packages/core/tools/src/index.ts:1066` 的契约是：

> Scoped tools shadow globals; **duplicates within one layer** and the reserved `run_code` name **fail**.

跨层遮蔽被支持，同层重复必拒。把官方降到全局层需要 profile 能解析 `@deepseek-ai/dsh-tool-skill`——**它不在 profile 依赖里**（只有引擎自带），顶层 `insert` 解析不了。

⇒ 所以取**互斥**：在目标 preset 里把官方 `tool-skill` 置 `disabled: true`，本插件独占该层的 `skill` 名。功能等价（加载器逐行对齐官方），代价是官方那套「用户消息里 `/技能名` 自动加载」的手势注入（`tool-skill/src/index.ts:179-206`）未复刻。

> 顺带解释官方那条交棒判据为何长成这样：`ctx.tools.get(skillTool.name, agent) === skillTool`（`src/index.ts:222`）。
> 官方 apply() 的 JSDoc 写明「**a restriction or scoped same-name shadow therefore removes both the schema and its call guidance**」——
> 它**专门**为被遮蔽设计了让位。本插件没有用到它，是因为同层遮蔽走不通；想用上它，得先把官方挪到更外层。

## 机制

1. **注册同名 `skill`**（agent 作用域）：参数 `name` → `ctx.skills.get(name, { cwd, signal, scope: agent })` → 返回技能正文，
   并由 `scanSkillResources()` 扫描该技能的 `references/` 生成**参考索引**，渲染进 `<skill_resources>` 段。
   加载器与官方对齐（同一 `isModelInvocable` 过滤、同样的 `resourceBase` 输出、同构的 `<skill_content>` 框架），
   只有 resources 段更丰富。索引扫描是纯函数（`src/resources.ts`，13 条聚焦测试）：
   只读 `index.md` 头部 4 KB、无 `references/` 属常态、**任何失败都退化为空数组、绝不阻断加载**。
2. **注册 `skill_index`**（本插件新增）：参数 `domain` → 返回该域全部技能的 `` `name` — description ``（每行一条，
   摘要截断到 300 字符）。**未知域响亮报错并列出全部合法域 id**，绝不静默返回空。
3. **`agent/pre-step` 监听器**：发一条**紧凑域索引**（不是全量目录），并带去重——照抄官方的 digest 机制
   （比对会话里已持久 entries 的摘要 + 检查可见性），**只在索引变化、或可见索引消失时才追加/取代**，
   否则每一步重发会白烧上下文。

索引消息实际形态（实测全文，`INDEX_MESSAGE_BYTES=1172`）：

```text
<available_skills_index>
技能库 201 个，按域索引。要选技能先看这里；用 `skill_index(domain)` 展开某域，再 `skill(name)` 加载。
- dsh: 17 — DSH 宿主：会话、工具面与升级
- plugin: 16 — 插件工程：创建、发布与生命周期
- agent: 13 — Agent 架构、编排与工具设计
...（共 19 行）
</available_skills_index>
```

### 与官方行为的**有意差异**（三处，全部写在这里备查）

| # | 差异 | 理由 |
|---|------|------|
| 1 | 索引消息 **只带域行**（不给技能描述）；由 `skill_index(domain)` 按需展开 | 这正是省掉 54 KB 的地方 |
| 2 | 工具不可见时：**从未发布过 ⇒ 什么都不发**；**已发布过 ⇒ 发一条「索引已停用」墓碑** | 官方在此发的是「No skills are currently available」——那句话对本插件是**假的**（官方目录会自己回来），故只声明本索引失效 |
| 3 | `inject` 少一项（`['tools','skills','workingDirectory']`，官方多一个 `agents`） | 本插件不用 `agents` 服务；没用到就不声明（多声明 = 多一道激活门） |

消息的 `source` 是**本插件自有 kind**（`skill-domain-index`，`declareModule` 进 `MessageSourceMap`），
携带每个域的 `{domain, label, count, digest}` 与总体摘要——**不复用**官方的 `skill-catalog`，下游也无需重新解析渲染文本。
（「模型可见 ⟺ 已记录」：新 source 必须声明，否则会话日志无法重建模型看到的内容。）

## 技能闸：让「要不要加载」不可跳过

第三个缺口既不是存储也不是加载，是**判断本身**：每次面对任务都要花一次元判断「这活算不算非平凡、要不要加载技能」，而元判断的默认倾向是跳过（先干起来）。**靠自觉 = 靠意志 = 必然漏。**

闸把判断换成**查表**，输入全是会话里的客观事实（`tool/call` 事件的 `name` 与 `arguments`，加上本会话已加载过的技能）：

| 信号 | 该在手的技能 |
|---|---|
| 调 `cu_*` / `webops_*` / `browser_*` | `gui-automation` |
| `write` / `edit` 落在 `self-plugins/` | `plugin-authoring` |
| `write` / `edit` 落在 `.dsh/profiles/` | `dsh-governance` |
| `write` / `edit` 落在 `.agents/skills/` | `skill-authoring` |
| 调 `comfy_*` / `reze_*` / `anima_*` / `video_*` | `media-generation` |
| 调 `eng_*` / `posture_*` / `idop_*` | `security-engineering` |

命中且该技能**未在本会话加载过** ⇒ 下一步注入一行，带命中证据：

```text
【技能闸】你在改组合 / 预设（正本只许留一份）（证据：E:/alice/.dsh/profiles/web/cordis.patch.yml）
⇒ dsh-governance 未加载，先 skill("dsh-governance")。若确不适用，说明理由后继续——别默默跳过。
```

三条设计约束：

1. **不自动加载**。AGENTS.md §1.3 明令「禁止任何自动决策机制（阈值触发、定时剧本、自动执行链）」——闸只把信号送到执行路径上，决定权仍归主体。
2. **带证据**。行里写清哪个工具、哪个文件命中的，让模型能当场判它对不对，而不是再赌一次自己的判断。
3. **会话内按「会话 + 技能」去重**。同一技能只提示一次；否则每步都响，读数会被无视（`dsh-closure-ledger` / `dsh-longhorizon` 都验过这条）。

**实机验证（2026-11-12 上线当次）**：闸响时抓到两个真漏——改了三次 `.dsh/profiles/` 却没加载 `dsh-governance`，以及今早改技能 reference 却没加载 `skill-authoring`。加载 `dsh-governance` 后，下一步该条不再出现（去重生效）。

### 与工具面联动

技能闸不只提示技能，还带上**这类活要用的工具域**——因为「加载了技能却开不了手」和「没加载技能」一样卡。

```text
【技能闸】你在驱动界面（证据：cu_screenshot）⇒ gui-automation 未加载，先 skill("gui-automation")；
配套工具域 `gui-automation`（未开则 toolface(action="open", name="gui-automation")）。
```

映射在每条规则的 `domain` 字段（可配置覆盖）：

| 技能 | 域 |
|---|---|
| `gui-automation` | `gui-automation` |
| `plugin-authoring` | `plugin-authoring` |
| `dsh-governance` | `plugin-admin` |
| `skill-authoring` | `skill-admin` |
| `media-generation` | `media-generation` |
| `security-engineering` | `security-engineering` |

**为什么不自动开域**：开域会把 schema 拉进上下文（一个域 2k–8k token），那是**成本决策**，不是信息补全——按 §1.3 归主体。闸只把「有这条路、多贵」摆在眼前。

**为什么不是跨插件直连**：`toolface` 不发布服务（`inject = ['tools']`），硬连要么给它加服务（多会话 realm 撞车），要么让 skill-router 自己去 `ctx.tools.restrict()`（两套状态互相打架）。⇒ 取信息联动：一行说清两件事，执行仍归主体。

## 配置

| 字段 | 类型 | 缺省 | 说明 |
|------|------|------|------|
| `enabled` | boolean | `true` | 总开关；`false` ⇒ 不注册任何工具、不注入索引 |
| `domains` | array | `[]`（⇒ 内置域表） | 域表覆盖，见下 |
| `skillLineMaxLength` | number | `300` | `skill_index` 每行摘要截断上限 |
| `errorLogPath` | string | `skill-router-error.jsonl` | 侧车错误文件（相对路径 ⇒ 落 `DSH_HOME`） |

域项：`{ id, label, match: { prefixes?, names?, keywords? } }`

- `prefixes` 按技能名（= 技能目录名）前缀匹配；`names` 显式列举；两者是**主真源**。
- `keywords` 只用于 `SkillSummary.whenToUse` 的**兜底**判定（前两级都未命中时才走）。
  ⚠ 实测：**本机 201 个技能里携带 `whenToUse` 的有 0 个** ⇒ 该路径今日不贡献任何归属，
  保留它是为了「上游开始产出该字段时不必改代码」。
- **未被任何域匹配的技能一律进 `other` 域**（显式桶，恒排在最后），**不静默丢弃**。

## 内置域表（19 域，**初稿待复核**）

生成法：列出 `~/.agents/skills/*`（201 个目录）→ 技能名前缀聚类 → 合并命名。覆盖读数见下。

| 域 id | 数量 | 标签 |
|-------|-----|------|
| `dsh` | 17 | DSH 宿主：会话、工具面与升级 |
| `plugin` | 16 | 插件工程：创建、发布与生命周期 |
| `agent` | 13 | Agent 架构、编排与工具设计 |
| `verify` | 15 | 验收判据与证据诚信 |
| `research` | 14 | 科研流程、论文与实验 |
| `self` | 11 | 自我模型、生命循环与守护 |
| `context` | 10 | 上下文、记忆与注意力 |
| `assets` | 9 | 资产、文档与单一真源治理 |
| `web` | 9 | 网页检索、抓取与站点发现 |
| `browser` | 8 | 浏览器与 GUI 自动化、前端界面 |
| `security` | 9 | 攻防、身份与凭据 |
| `platform` | 12 | 云、部署、通道与运行时运维 |
| `media` | 7 | 图像、视频、语音与可视化产出 |
| `3dgame` | 8 | MMD / 3D 资产、游戏与仿真 |
| `data` | 7 | 数据工程、数据库与量化 |
| `business` | 8 | 商业、收款与运营 |
| `content` | 6 | 文档处理、本地化与内容产物 |
| `engineering` | 12 | 代码与文件操作纪律、逆向 |
| `ops` | 10 | 决策、机制与作业编排 |

改域表**不需要改代码**（`config.domains` 全量覆盖即可）；只有想改内置初稿时才动 `src/domains.ts`。

## 实测读数（2026-10-18）

| 读数 | 值 | 命令 |
|------|-----|------|
| 语料技能数 / 索引技能数 | **201 / 201** | `node _tmp_review/skill-router/domain-check.mjs` |
| 丢失（未归属） | **0** | 同上（`LOST=0`） |
| 落 `other` 的技能 | **0**（该桶当前不出现） | 同上（`OTHER=0`） |
| 域数（非空桶） | **19** | 同上 |
| 索引消息字节 | **1,172 B**（22 行） | 同上（`INDEX_MESSAGE_BYTES`） |
| 官方目录对照字节 | **59,649 B**（按官方同款渲染式重算；主人给的官方实测目录文本为 **53,974 B**，两者都远大于索引消息） | 同上（`OFFICIAL_CATALOG_APPROX_BYTES`） |
| 最大域展开字节 | `dsh`(17 个技能) = **4,984 B** | 同上（`LARGEST_DOMAIN`） |
| 域表里写错的名字 | **0**（`TABLE_NAMES_NOT_IN_CORPUS=0`） | 同上 —— 初稿曾把 `packaged-host-boot-forensics` 误写成 `packed-...`，正是这条读数抓出来的 |

> 探针脚本是一次性排障产物（在 `E:\alice\_tmp_review\skill-router\`），不在插件目录内。
> 插件自带的常驻判据是 `tests/smoke.test.mjs` 里的真语料覆盖用例（撞不上语料自动 SKIP，不假绿）。

## 生效判据（挂载后逐条验，全部外部可观测）

1. **工具面**：本会话出现 `skill_index` 工具，且 `skill` 工具的**描述文本**含
   「`<available_skills_index>`」与「call `skill_index`」——说明拿到的是本插件那条，不是官方那条。
2. **官方目录真的静默**：新会话的第一条 user 消息里**不再出现** `<available_skills>`（官方框架），
   取而代之出现 `<available_skills_index>`。这是**唯一硬判据**（其余都是间接证据）。
3. **体积读数**：该会话首个请求的 user 前缀里技能相关文本 ≈ 1.2 KB（vs 挂载前 ≈ 54 KB）。
   可对照 `context_health` 或会话日志的 token usage。
4. **去重**：连续两轮不改变技能库 ⇒ 会话日志里 `<available_skills_index>` 只有一条（不重复追加）。
5. **按需展开**：`skill_index(domain='dsh')` 返回 17 行；`skill_index(domain='nope')` **报错**并列出 19 个合法域 id。
6. **加载仍通**：`skill(name='dsh-plugin-pitfalls')` 正常返回技能正文；`/技能名` 手势（官方 listener，不检查工具可见性）仍然工作。

### 回退

本插件**不改官方任何文件**：把 profile / preset 里的那一行插件行删掉（或 `enabled: false`）并重启 ⇒
官方判据重新成立 ⇒ 官方全量目录**自动回来**。无需回滚官方包，也无需手工恢复目录文本。
（历史上已注入的 `<available_skills_index>` 消息留在会话里，但不影响正确性——它只是不再被更新。）

## 未验证项（**必须复核，勿当已成立**）

1. **「preset / agent 作用域同名注册是否真能触发官方自抑制」未实机验证**（本次任务只创建 + 单测，**未挂载、未重启**）。
   支持它的证据是**读源码 + 读官方测试**：官方判据逐字为 `ctx.tools.get('skill', agent) === 它自己那个定义`，
   且官方尸体测试 `tool-skill.spec.ts:771-789` 证明 scoped same-name shadow ⇒ 目录不发布。
   但那是**官方插件在官方组合里**跑出来的，不是本插件在真实 preset 里的读数。
2. **两条 `agent/pre-step` listener 的相对顺序未实测**。cordis waterfall 按注册顺序 outermost-first
   （`vendor/cordis/src/events.ts:234-243`）。顺序不影响「官方静默」这一结论（那由**工具注册身份**决定，不由顺序决定），
   只影响两条消息在批次里的先后。本插件的定位逻辑对顺序不敏感（只按 `source.kind` 找自己的那条）。
3. **`Config` 在真实 loader（schemastery）下的解析未实测**，尤其嵌套数组 `domains`。tsc 层已对齐、单测用手写配置对象。
4. **`ctx.skills.snapshot().complete` 在真机（filesystem provider）下的取值分布未实测**（本插件在 `complete=false`
   时选择「保留 last-good、本步不发布」，该分支只有单测证据）。
5. **`skill` / `skill_index` 的 `output.schema` 未过真实执行管线**（本地测试直调 `execute` 并手调 `render`，
   未经工具执行器与 schema 校验）。
6. **官方 `/技能名` 手势在遮蔽后仍工作**：源码阅读结论（官方手势 listener 不检查工具可见性），未实机验证。
7. **内置域表是初稿**：19 个域的边界与命名**待主人复核**后冻结；当前分布已做到 6–17 技能/域，无极端失衡。
8. **省下的上下文没有真实 token 读数**：本节所有字节读数都是**文本字节**，未换算成 token，也未在真实会话里测过
   首步请求的 usage 变化。

## 工程纪律（本仓约定）

- **纯层 / 布线层分离**（§5.34）：`src/domains.ts` 只做纯计算（域归属、摘要、截断、渲染、发布计划、侧车格式），
  `src/index.ts` 只做接线（注册工具、监听 pre-step、写侧车）。单测直接打纯层，无需起 harness。
- **宿主内异常隔离**（§5.24）：所有回调经 `guarded()`，逃逸异常写 `<DSH_HOME>/skill-router-error.jsonl`
  一行后**原样放行本步**（绝不杀死 web）；侧车写不进去也只返回 `false`，不反噬主流程。
- **依赖遮蔽纪律**：同目录 `pnpm-workspace.yaml` 里 `autoInstallPeers: false`——否则 pnpm 11 会把
  `@deepseek-ai/*` 装成**真实副本**，遮蔽宿主链接层（`node_modules/@deepseek-ai` 必须不存在，这是验收判据）。
- **模型可见 ⟺ 已记录**：新 source kind 声明进 `MessageSourceMap`。

## 目录

```text
src/domains.ts     域表 + 索引纯函数（纯层）
src/index.ts       工具注册 / pre-step 监听 / guarded / 侧车（布线层）
tests/smoke.test.mjs   33 个用例（纯函数 + 假 ctx 集成 + 源码级合约）
pnpm-workspace.yaml    依赖遮蔽纪律（autoInstallPeers: false）
```

## 命令

```sh
pnpm install                            # 只装 typescript / @types/node；@deepseek-ai 由宿主链接层提供
npx tsc -p tsconfig.json --noEmit       # 零错误
npx tsc -p tsconfig.json                # 构建到 lib/
node --test "tests/*.test.mjs"          # 33 用例全绿
```

> ⚠ `node --test tests/`（不带 glob）在 Node 24 上会把 `tests` 当模块解析而报 `MODULE_NOT_FOUND`，
> 用本仓约定的引号 glob 形式；`pnpm test` 已内置正确写法。
