# Antigravity 上下文经济学与 20K 预算实战

> 上下文窗口是稀缺的 **L1 缓存**，不是项目 Wiki。每一行常驻规则都在为所有后续轮次持续计费，并挤压真正用于推理、读码与验证的注意力预算。

本文系统拆解 Antigravity 的硬截断与静默降级机制、渐进式披露三级漏斗、散装技能索引前缀税、“禁用插件”分仓术、`.agents/skills.json` 零拷贝团队复用，以及五层模型算力路由，并给出可直接落地的 `agent-delivery` 自动化门禁闭环。

| 核心水位 / 指标 | 精确阈值 | 触发行为 | 对应门禁 / 策略 |
| :--- | :--- | :--- | :--- |
| 单规则文件硬顶 | `24,000 Bytes`（十进制） | 展开 include 后按行边界硬截断 | `RB001`（`error`） |
| 常驻规则池 `defaultRulesBudget` | `20,000 Tokens` | 超额规则静默降级为文件路径指针 | `RB002`（`warn`） |
| 规则池预警 / 高危水位 | `15,000` / `18,000 Tokens` | 75% `warn`；90% `demote_risk` | `RB002` 提前瘦身 |
| L1 常驻铁律建议体积 | `≤ 80 行`（单文件 `≤ 12 KB`） | 全量常驻注入，保留最高信噪比 | 规则池稳控 `< 15,000` |
| L2 `SKILL.md` 体检阈值 | `≤ 200 行` / `18 KiB` | 超标建议下沉至 `references/` | `SK002`（`warn`） |

---

## 1. 两条硬红线：24,000 Bytes 截断与 20,000 Tokens 静默降级

Antigravity 对规则文件施加两道**互不报错、静默生效**的资源边界。工程上最危险的故障不是报错退出，而是团队以为某条安全红线已生效，实际上它早已被截断或降级为一行路径提示。

### 1.1 单文件硬截断：`24,000 Bytes`（而非 `24 KiB`）

- **精确口径**：十进制 `24,000` UTF-8 字节（不是 `24,576`），且在展开 `@[label](path)` 引用**之后**计算。
- **截断方式**：超出部分在行边界（line boundary）直接截断，尾部红线与示例会静默消失。
- **中文放大效应**：UTF-8 编码下，1 个汉字占 `3 Bytes`；纯中文规则文件约 `8,000` 字就会撞上 `24,000 Bytes` 硬顶，而英文约可容纳 `24,000` 字符。
- **保守估算口径**：`agent-delivery` 内置引擎（`heuristic_cjk_aware_v1`）按 ASCII 约 `4 chars/token`、非 ASCII（含 CJK）`1.0 token/char` 估算，宁可保守预警，也不因低估中文 token 而漏报降级风险。

### 1.2 聚合规则池：`20,000 Tokens`（`defaultRulesBudget`）

- **共享范围**：由 `GEMINI.md`、`AGENTS.md`、`trigger: always_on` 规则及全局规则共同消耗，与 Skills、Workflows、Subagents 和 MCP 工具的定制预算池**彼此独立**。
- **静默指针降级（Silent Pointer Demotion）**：一旦常驻规则总量超过 `defaultRulesBudget`，超额规则不会报错，而是从**全文内联（full inline text）**静默降级为**文件路径指针（file-path pointer）**，依赖模型按需自行决定是否补读。
- **豁免与去重**：内置插件（builtin plugins）随附的规则豁免此预算，始终全文内联；同一规则文件即使经多条父级路径被发现，也会按解析后路径（resolved path）去重，单轮只注入一次。

```mermaid
flowchart TD
    A["发现规则文件 (GEMINI.md / AGENTS.md / .agents/rules/*.md)"] --> B["展开 @[label](path) 内联引用"]
    B --> C{"UTF-8 字节数 > 24,000?"}
    C -- "是" --> D["按行边界硬截断 (RB001 error)"]
    C -- "否" --> E["按解析路径去重 (单轮仅注入一次)"]
    D --> E
    E --> F{"是否属于内置插件规则?"}
    F -- "是" --> G["豁免 20K 预算并全文内联"]
    F -- "否" --> H["汇总至 defaultRulesBudget (20,000 Tokens)"]
    H --> I{"总量水位判定"}
    I -- "< 15,000 (75%)" --> J["安全区: 全文内联"]
    I -- "15,000 - 17,999" --> K["预警 warn (RB002): 停止净增"]
    I -- "18,000 - 20,000" --> L["高危 demote_risk (RB002): 先删后写"]
    I -- "> 20,000" --> M["静默降级: 超额规则退化为文件路径指针"]
```

### 1.3 写前预算闸门（Pre-Write Rule Gate）

在向 `AGENTS.md`、`GEMINI.md` 或常驻规则追加内容前，先按规则池占用率执行分级决策：

| 规则池占用率 | 状态 | 写入策略 |
| :--- | :--- | :--- |
| `< 80%` | 健康 | 允许精炼追加，优先用单句约束或表格 |
| `80% – 95%` | 紧绷 | **零净增长**：写一条前先合并、删减或压缩旧条 |
| `≥ 95%` | 高危 | 禁止直接追加；长细节外迁 `references/`，能机检的改写为单测 / Lint |

> [!WARNING]
> **能机检不写自然语言**：凡是能固化为单元测试、静态守卫、ESLint/Ruff 或 CI 门禁的约定，都不要常驻塞进 `AGENTS.md`。自然语言既烧预算又存在遵循漂移，确定性脚本零 token 且 100% 拦截。

---

## 2. 渐进式披露三级漏斗与噪音隔离

控制上下文膨胀的核心架构是**渐进式披露（Progressive Disclosure）**：把“每轮必看”压缩到极小内核，把“按任务触发”与“深度细节”逐层外推；底层再配合 `.antigravityignore` 隔绝高噪音目录。

### 2.1 四层分工全景（L0 底座 + L1–L3 漏斗）

| 层级 | 载体与路径 | 默认注入内容 | 触发方式 | 目标预算 | 关联门禁 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L0 噪音隔离** | `.antigravityignore` | 无（屏蔽检索索引） | 始终生效 | 剔除构建产物 / 缓存 / 权重 / 日志 | `antigravity-ignore --check` |
| **L1 常驻铁律** | `GEMINI.md`、`AGENTS.md`、`always_on` | **全文内联** | 每轮无条件 | `≤ 80 行` / `≤ 12 KB`；池 `< 15K` | `RB001` / `RB002` |
| **按需规则（支路）** | `.agents/rules/*.md`（`trigger: model_decision`） | 仅元数据，按需激活 | 语义匹配触发 | 单文件 `≤ 24,000 B` | `RB001` |
| **L2 技能主手册** | `skills/<name>/SKILL.md` | **仅 `name` + `description`** | 任务匹配或显式激活 | `≤ 200 行` / `18 KiB` | `SK001` / `SK002` |
| **L3 深度参考与脚本** | `references/*.md`、`scripts/*` | 无（不进入默认索引） | 技能激活后二次点读 / 执行 | 按需单读，不限总卷体积 | 脚本自带单测 |

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户请求
    participant R as "L1 常驻铁律 (<=80 行)"
    participant I as "L2 索引 (name + description)"
    participant S as "L2 SKILL.md 正文"
    participant F as "L3 references/ 与 scripts/"

    Note over R,I: 默认轮次仅注入 L1 全文与 L2 极简索引
    U->>R: 进入会话
    R-->>U: 提供安全红线、路由与输出契约
    U->>I: 匹配任务语义
    I->>S: 命中 description 后懒加载 SKILL.md
    S-->>U: 返回精简主流程与校验步骤
    S->>F: 仅在分支需要时点读参考或运行脚本
    F-->>S: 返回局部手册或脚本摘要，不污染主线
```

### 2.2 正反配置对照：巨石 `AGENTS.md` vs 三级漏斗

**反例：把架构手册、故障表和全部命令塞进常驻 `AGENTS.md`（逼近 `24,000 B` 并挤爆 `20K` 规则池）**
```markdown
# AGENTS.md (反例: 620 行 / 21,500 Bytes)
- 全部编码规范（200 行）+ 数据库回滚 Runbook 与历史 SQL（180 行）
- 前端组件库 API 参数速查表（140 行）+ CI 故障 FAQ 与日志正则（100 行）
```
**正例：L1 仅留 `≤ 80 行` 铁律，长流程拆入 `SKILL.md` 与 `references/`**
```markdown
# AGENTS.md (正例: <= 80 行 / 约 2.8 KB)
## 核心红线
- 仅修改任务范围内的文件；禁止强推、提交凭据或临时日志。
- 先查仓库既有单测与 Lint，能机检不追加散文规则。
## 按需入口
- 数据库迁移与回滚：激活 `db-migration` 技能（详见 `references/rollback.md`）。
- CI 失败排障：激活 `ci-triage` 技能，优先运行 `scripts/collect_logs.sh`。
```

配合精简的 `skills/db-migration/SKILL.md`（注意第三人称清晰 `description`，让路由精准命中）：

```markdown
---
name: db-migration
description: >-
  Guides schema migrations, dry-run validation, and rollback verification.
  Use when modifying database migrations, indexes, or seed scripts.
---

# Database Migration Runbook

1. Run `scripts/check_migration.sh` to validate ordering and reversibility.
2. Read [rollback.md](./references/rollback.md) only when generating a down-migration.
3. Verify schema drift via the repository's integration test command.
```

---

## 3. 散装技能索引前缀税与“禁用插件”分仓术

### 3.1 什么是“散装技能索引前缀税（Skill Index Prefix Tax）”？

虽然 `SKILL.md` 正文是懒加载的，但**所有被发现的技能**都必须在每轮向定制索引注入 `name` 与 `description`。当开发者把几十个跨领域散装技能全部丢进全局 `~/.gemini/config/skills/` 时，会同时引发两类隐性成本：

1. **常驻前缀税（Prefix Tax）**：技能索引虽不占 `defaultRulesBudget`，但仍持续消耗独立的定制预算池；技能越多，每轮固定开支呈线性增长，且会挤压工作流、子代理与 MCP 的可用空间。
2. **路由稀释（Routing Dilution）**：大量语义相近的 `description`（例如 5 个都写“reviews code and checks tests”）会让模型触发错误技能，或在该激活时不激活，导致额外试错轮次。

> [!TIP]
> 撰写 `description` 时坚持 **“做什么 + 何时用 + 何时不用”** 三要素，控制在 1–3 句以内，并用反例边界切断与相邻技能的语义重叠。

### 3.2 “禁用插件”分仓术（Domain-Partitioned Disabled Plugins）

相比全局堆放散装技能，更工程化的方案是按业务域打包为**原生插件（Plugin）**——把相关的 `skills/`、`rules/AGENTS.md`、`hooks.json` 和 `mcp_config.json` 收敛为一个可整包开关的单元，并对低频专域包**默认置为禁用**。

- **零开销待命**：`plugin.json` 声明 `"disabled": true` 时，插件仍出现在插件列表中便于随时开启，但其下所有技能、规则、Hook 与 MCP **均不会加载**，前缀税直接归零。
- **用户偏好持久化**：开关状态记录在 `config.json` 的 `plugins` 映射中，键名为插件**目录名**（非 `name`）；`config.json` 始终覆盖 `plugin.json`，重装或升级插件不会丢失本机开关。
- **原生插件 Hook 陷阱**：原生插件（含 `plugin.json`、`.antigravity-plugin/plugin.json` 或 `.gemini-plugin/plugin.json`，或经 `plugins.json` 加载）**必须**把 `hooks.json` 放在插件根目录 `<plugin_dir>/hooks.json`，不要放在 `hooks/hooks.json`（`PL002` 会拦截该静默失效陷阱）。

**反例：40 个低频领域技能平铺在全局 `skills/` 目录**
```text
~/.gemini/config/skills/
├── legacy-erp-deploy/SKILL.md     # 仅季度发版用，却每轮交索引税
├── mobile-ios-signing/SKILL.md    # 写后端服务时毫无用处
└── ... (另外 38 个跨领域散装技能)
```
**正例：按领域分仓为插件，低频专域默认 `"disabled": true`，按需在 `config.json` 开启**
```text
~/.gemini/config/plugins/
├── core-engineering/              # 高频通用内核：默认启用（plugin.json / hooks.json / rules/AGENTS.md / skills/）
└── mobile-release-pack/           # 低频专域包：默认禁用，零索引税（plugin.json / skills/mobile-ios-signing/SKILL.md）
```
```json
// plugins/mobile-release-pack/plugin.json (仅使用官方白名单字段)
{ "name": "mobile-release-pack", "description": "Mobile signing and store release automation skills.", "disabled": true }
```
```json
// config.json (按插件目录名覆写，优先级高于 plugin.json)
{ "plugins": { "mobile-release-pack": { "enabled": false }, "core-engineering": { "enabled": true } } }
```

也可直接通过 CLI 的 `plugin enable` / `plugin disable` 子命令切换该条目；`plugin.json` 仅保留官方白名单顶层键（`name`、`description`、`logo`、`suggestedPrompts`、`displayName`、`version`、`author`、`homepage`、`repository`、`disabled`），未知字段会被静默丢弃（`PL001`）。

---

## 4. `.agents/skills.json` `inherits` 零拷贝团队复用

不要把同一套技能目录复制粘贴到 20 个业务仓库。利用版本控制（VCS）提交 `.agents/skills.json`（插件同理支持 `.agents/plugins.json`），即可实现零拷贝引用与按需裁剪。

### 4.1 加载优先级（高 → 低）

1. **Workspace Project**：从当前工作目录（CWD）逐级向上回溯至仓库根目录。
2. **Declared Configurations**：工作区 `.agents/skills.json` 或 `.agents/plugins.json` 显式声明。
3. **Global Discovery**：本机 `~/.gemini/config/`。
4. **Built-in Customizations**：应用内置、按名称挂载的默认定制。
5. **Global Declared Configurations**：全局 JSON 配置声明。

### 4.2 路径解析与字面量过滤语义

- **三种路径形式**：`/` 开头为绝对路径；`~/` 开头相对用户主目录；其余相对路径先按声明该文件的 `.agents/` 所在目录解析，不存在时回退至仓库根目录。
- **单层扫描与继承合并**：`entries` 中每个目录仅扫描**一层深度（one level deep）**；`inherits` 按数组声明顺序依次合并。
- **严格字面量匹配（无通配符 / 无正则）**：`include_only` 与 `exclude` **不支持** `*`、`?` 或正则语法（`JS001` 会报错）。
  - 无 `/` 时：精确匹配目录名。
  - 含 `/` 时：对 `exclude` 及 `inherits[].include_only` 执行**原始后缀匹配（raw suffix match）**——例如 `"team/lint"` 会误匹配 `.../my-team/lint`，应加前导 `/`（`"/team/lint"`）锚定路径段边界。
  - 针对目录 `entries[].include_only`：应填相对于 `path` 的项名或子路径且**禁止前导 `/` 或 `..`**（否则被静默忽略）。

**反例：误用通配符、正则与越界路径（触发 `JS001` 静默失效）**

```json
{
  "inherits": [
    { "path": "~/team-config/skills.json", "include_only": ["review-*"], "exclude": ["(old|legacy)"] }
  ],
  "entries": [
    { "path": "tools/agent-skills", "include_only": ["/security-audit", "../shared"] }
  ]
}
```

**正例：零拷贝 `inherits` 继承 + 精确字面量裁剪 + 段边界锚定**

```json
{
  "inherits": [
    {
      "path": "~/team-config/skills.json",
      "include_only": ["/platform/pr-review", "api-contract-check"],
      "exclude": ["legacy-deploy"]
    }
  ],
  "entries": [
    {
      "path": "tools/agent-skills",
      "exclude": ["experimental-draft"]
    }
  ]
}
```

> [!NOTE]
> 在团队 Monorepo 中，把共享技能提交到 `tools/agent-skills/` 并在根 `.agents/skills.json` 指向它，成员克隆仓库后无需额外安装即可自动生效，且不同业务线可通过 `include_only` 各自仅挂载 3–5 个相关技能，从源头消减前缀税。

---

## 5. 五层模型算力路由与静默自控

省 Token 不只是压缩静态规则，更要把动态执行期的重读盘、批量扫描与命令冗余压到最低算力层。`antigravity-kit` 将工作负载拆解为分层路由：

```mermaid
flowchart LR
    T["传入工程任务"] --> T0["Tier 0: 确定性本地脚本 / Lint / 限行读盘"]
    T0 -- "需跨文件语义预筛" --> T1["Tier 1: 可选外部只读卸载引擎 (本机覆写)"]
    T1 -- "无外部引擎或需并行工具" --> T2["Tier 2: 轻量级子代理 (flash / flash_lite)"]
    T2 -- "需架构 / 根因 / 终审决策" --> T3["Tier 3: 主模型 (规划与最终收口)"]
```

| 算力层级 | 适用负载 | 典型工具 / 方式 | 成本与质量目标 |
| :--- | :--- | :--- | :--- |
| **Tier 0** | 精确计数、静态检查、构建日志瘦身、局部读码 | `agy-lint`、`slim-run.cjs`、限定行号 `read_file` | 零 LLM Token，确定性结果 |
| **Tier 1** | 大范围只读检索、海量日志初筛（可选） | 本机 `~/.config/antigravity-kit/local.env.json` 配置的外部无头引擎 | 零主池消耗，隔离私有仓 |
| **Tier 2** | 独立多文件并行审查、冲突初判、CI 诊断 | `invoke_subagent(..., Model="flash"\|"flash_lite")`、`run_workflow` `parallel()` | 显式轻量档，避免 `inherit` 与 `WF008` |
| **Tier 3** | 架构设计、多步规划、跨文件根因综合、最终审查 | 主模型（仅在极复杂推理确需升级时显式标记 `[allow-pro]`） | 把旗舰额度花在刀刃上 |

### 5.1 运行时护栏与“静默自控”原则

`packages/antigravity-kit/hooks/` 通过一组失败安全（fail-open）钩子托底上述路由：

- `habit-coach.cjs`：高水位与深步数阈值提示，引导自动收窄输出与分层卸载。
- `pre-subagent-model-guard.cjs` / `pre-read-flood-guard.cjs`：分别拦截未降级的 `inherit` 与未标记 `pro` 调用，并对高频无界 `read_file` 与 `> 40 KB` 整读施加软刹车。
- `pre-command-bloat-guard.cjs` + `slim-run.cjs`：将冗长构建/测试输出归档并提取精简摘要，保留原始退出码。
- `mcp-circuit-breaker.cjs` / `guard-secrets.cjs`：单会话内 MCP 超时或断连后执行 30 分钟熔断降级，并拦截敏感密钥与生产配置被误提交。

**静默自控铁律**：当会话上下文或步数逼近水位时，Agent 在底层静默切换为限行读盘、摘要输出与轻量模型卸载，把压缩交由平台自动完成——**绝不向用户输出“请手动执行 `/compact`”或劝说重开会话**。

---

## 6. 工程化门禁闭环与 CLI 速查

把本文原则固化为可复现的零依赖 CLI 检查，放进本地 pre-commit 或 CI：

### 6.1 三大核心 CLI 命令（含精确参数与退出码）

```bash
# 1. 全栈定制静态体检（Hooks / Plugins / MCP / JSON 清单 / Sidecars / Skills / Workflows / 20K 规则预算）
agent-delivery agy-lint . --strict --json

# 2. run_workflow Python 脚本 AST 反模式检查（WF001–WF008，需 python3；缺失时回退词法扫描）
agent-delivery workflow-lint ./workflows/ --strict --json

# 3. 技术栈感知的 .antigravityignore 生成与漂移校验
agent-delivery antigravity-ignore --target . --stacks auto --dry-run
agent-delivery antigravity-ignore --target . --stacks node,python,ai --apply --git-exclude
agent-delivery antigravity-ignore --target . --check --audit --json
```

| 子命令 | 关键参数说明 | 退出码 |
| :--- | :--- | :--- |
| `agy-lint [targetDir]` | `--strict` 将所有 `warn` 视为失败；`--json` 输出含 `0–100` 评分（`100 - 15 × error - 5 × warn`）的结构化报告 | `0` 通过；`1` 失败或参数错误 |
| `workflow-lint <path...>` | 支持一个或多个文件/目录；`--strict` 拦下 `WF006`–`WF008` 告警 | `0` 通过；`1` 失败或不可读 |
| `antigravity-ignore` | `--stacks <auto\|rust,dotnet,node,python,go,ai>`；`--git-exclude` 写入 `.git/info/exclude` 避免污染仓库；`--apply` 不可与 `--dry-run`/`--check`/`--stdout` 同用 | `0` 对齐/成功；`1` 错误；`2` `--check` 发现缺失或漂移 |

> [!TIP]
> 底层规则预算引擎位于 `packages/agent-worktree-governor/scripts/check-agent-context-budget.mjs`（支持 `--report` 打印超标瘦身靶单）。若在未安装 CLI 的环境中临时体检，可用单行 Node 命令速查字节数：
> ```bash
> node -e 'const fs=require("node:fs");for(const p of process.argv.slice(1)){if(!fs.existsSync(p))continue;const b=fs.readFileSync(p);console.log(`${b.length>24000?"OVER_24KB":b.length>16384?"WARN_16KB":"OK"}\t${b.length}B\t${p}`)}' AGENTS.md GEMINI.md .agents/rules/*.md
> ```

### 6.2 `agy-lint` 规则编号速查表

| 类别 | 规则码 | 核心检查点（防止静默失效或预算失控） |
| :--- | :--- | :--- |
| **目标路径** | `AG001` | `AG001`（`error`）：目标目录不存在或不是有效目录 |
| **规则预算** | `RB001` / `RB002` | `RB001`（`error`）：单规则展开后 `> 24,000 B`、非法清单，或开启 `strictAntigravityTokens` 时 `defaultRulesBudget` `> 100%`；`RB002`（`warn`）：`defaultRulesBudget` 达 `75%` / `90%` / `> 100%` 水位，以及清单告警（`unknown_key` / `manifest_out_of_repo` / `manifest_symlink_cycle` / `missing_relative_entry` / `missing_relative_inherit`） |
| **技能规范** | `SK001` / `SK002` | `SK001`（`error`）：缺 YAML frontmatter（`name` / `description`）；`SK002`（`warn`）：占位描述或超出 `200 行 / 18 KiB` |
| **插件与 MCP** | `PL001`–`PL004`、`MC001` | 未知顶层键丢弃、原生插件 `hooks.json` 错放、Logo/提示词超限、同名冲突、遗留 SSE 端点 |
| **JSON 清单** | `JS001` | 拦截 `skills.json` / `plugins.json` 过滤条件中的 `*`、`?`、正则元字符、`..` 或非法前导 `/` |
| **Hooks** | `HK001`–`HK008` | 语法结构、`matcher` 正则、脚本路径、`PreInvocation` 防抖（`0-based` `invocationNum`）、`Stop` 防死循环、camelCase protojson 输出键 |
| **Sidecars** | `SC001`–`SC003` | `snake_case` 与 `restart_policy`、`CRON_TZ` 位置参数契约、最小化 `access_grants` 权限 |
| **Workflows** | `WF001`–`WF008` | 顶层 `await` 语法、禁本地/相对导入、必填 `schema`、句柄误用、合法 `workspace`、未 await 调用、禁 `ask_question`、`parallel()` 必传轻量档 |

### 6.3 上线前 5 项自检清单

- [ ] **L1 瘦身到位**：`AGENTS.md` / `GEMINI.md` 均 `≤ 80 行`、展开 include 后 `< 24,000 Bytes`，规则池低于 `15,000 Tokens`。
- [ ] **三级漏斗清晰**：操作手册位于 `SKILL.md`（`≤ 200 行 / 18 KiB`），长表与特例下沉 `references/`，校验动作沉淀为 `scripts/` 或单测。
- [ ] **前缀税归零**：低频领域按插件分仓并默认 `"disabled": true`，跨仓复用走 `.agents/skills.json` `inherits` 字面量白名单。
- [ ] **噪音隔离对齐**：`agent-delivery antigravity-ignore --check` 返回 `0`，构建目录、缓存、日志与大权重文件已被屏蔽。
- [ ] **CI 门禁全绿**：`agent-delivery agy-lint . --strict` 与 `agent-delivery workflow-lint` 均通过，无未降级的 `parallel()` 或静默失效隐患。
