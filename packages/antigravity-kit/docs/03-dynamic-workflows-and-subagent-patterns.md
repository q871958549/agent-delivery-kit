# 动态工作流与多代理编排实战：`run_workflow` vs `/swarm` vs `invoke_subagent`

> 面向工程团队的 Antigravity 并行编排指南。涵盖三大原生机制选型边界、`run_workflow` Python 编排原语、JSON Schema `finish` 强契约、有状态持久 `reviewer` 句柄跨轮核销、`await trajectory(...)` 零重跑报错提取、`workspace="branch" | "share"` 隔离工作树生命周期，以及 `WF001`–`WF008` 静态反模式与 `agent-delivery` 门禁。

---

## 1. 全景选型：`run_workflow` vs `/swarm` vs `invoke_subagent`

在 Antigravity 中实现多代理协作共有三种原生路径，但它们的控制面、契约强度与成本结构截然不同。先看结论：**约 90% 的确定性并行工程任务应首选 Python `run_workflow`**；只有极轻量单点委派用 `invoke_subagent`，拓扑无法事先固化的开放式协作才用 `/swarm`。

| 维度 | `invoke_subagent` | `run_workflow`（代码即编排） | `/swarm`（共享消息板） |
| :--- | :--- | :--- | :--- |
| **编排模型** | 父代理手动发起单次委派 | 独立 `python3`（3.8+）脚本驱动确定性控制流 | 用户显式触发的常驻多成员公共消息板 |
| **运行时代理形态** | 子代理（Subagent） | 主代理（隐藏于会话列表，可从工作流卡片跳转） | 具名花名册成员（`waiting`/`working`/`stopped`/`killed`） |
| **结果契约** | 自由文本回传，依赖人工或主脑解析 | 必填 JSON `schema`，强制经 `finish` 校验后解析 | 公共消息板协作汇报与人工/协调者收敛 |
| **上下文隔离** | 独立上下文，不共享脚本状态 | 彼此不可见；仅靠 Prompt 注入与有状态句柄保活 | Brief 全局公开，支持 `fork` 继承某成员历史 |
| **工作区隔离** | `inherit` / `branch` / `share` | `inherit` / `branch` / `share`（结束即自动销毁） | `inherit` / `share` / `branch`（`kill` 时删除隔离区） |
| **失败与取消语义** | 单点独立返回或报错 | `parallel()` 快速失败并原子取消兄弟节点 | 成员可停滞/唤醒，需协调者或监控角色介入 |
| **静态可测性** | 无（属对话期动态调用） | 高（可经 AST 与 `WF001`–`WF008` 静态门禁检查） | 低（属开放式运行时交互） |
| **典型适用场景** | 单次代码调研、单文件排查、单一浏览器任务 | 并发审查、冲突分诊、CI 归因、试修核销、批量审计 | 需求不明朗的跨角色讨论、探索性长周期联合攻关 |

```mermaid
flowchart TD
    Start["并行或委派任务入口"] --> Q1{"能否拆为单一独立子任务?"}
    Q1 -->|"是"| Sub["invoke_subagent (显式指定 flash 或 flash_lite)"]
    Q1 -->|"否"| Q2{"拓扑与验收能否写成确定性逻辑?"}
    Q2 -->|"是 (约 90% 工程场景)"| WF["run_workflow (Python 代码即编排)"]
    Q2 -->|"否 (开放式多角色协商)"| SW["/swarm (仅在用户显式调用时启用)"]
    WF --> R1["只读并发扫描 (workspace='inherit')"]
    WF --> R2["并发试修或复现 (workspace='branch' 或 'share')"]
    WF --> R3["跨轮闭环核销 (有状态 reviewer 句柄)"]
```

### 为何 90% 并行工程首选 Python `run_workflow`

1. **零中继幻觉（Deterministic Control Flow）**：循环、去重、条件分支、批次上限切片（如 `unique_findings[:4]`）全由确定性 Python 代码执行，不把控制权交回自然语言推理。
2. **结构化输出门禁（Strict Contract）**：每次 `agent()` 运行都必须传入 `schema` 并通过 `finish` 校验，彻底消除下游靠正则解析 Markdown 的脆弱链条。
3. **原子级成本止损（Fail-Fast Cancellation）**：`parallel()` 中任一代理失败或漏调 `finish`，同批兄弟节点立即取消；配合显式 `model="flash"` / `"flash_lite"`，避免把顶配模型额度放大到 N 倍扇出上。
4. **跨会话零重跑与静态可验证**：既可通过 `await trajectory(...)` 零成本切片提取历史报错，也能在运行前用 `agent-delivery workflow-lint --strict` 提前拦下语法与反模式缺陷。

---

## 2. `run_workflow` 执行模型与核心原语

`run_workflow` 启动独立 `python3`（3.8+）进程执行脚本，编译时开启 `ast.PyCF_ALLOW_TOP_LEVEL_AWAIT`，支持顶层 `await` 与 `async def` 辅助函数。

- **输入与全局常量**：传入 `Script`（内联）或 `ScriptPath`（绝对路径，二者择一）；`Args` 注入为字典 `args`；内置只读上下文 `WORKSPACES`（主工作区在首位）、`CONVERSATION_ID`、`STEP_INDEX`。
- **执行目录与隔离**：工作目录为 `Cwd`（未指定则取 `WORKSPACES[0]`）；**不支持导入本地相对模块**（已安装库工作流除外），脚本须保持自包含且强制使用 LF（`\n`）换行。
- **后台与快速返回**：默认后台运行并在结束时通知主会话；轻量 `call_tool` 扇出可设置 `WaitMsBeforeAsync`（最高 `10000` ms）同步取回结果。`log()` 内容出现在 `Logs:`，`print()`、标准错误与尾部表达式出现在 `Output:`。

| 原语签名 | 核心语义与易错边界 |
| :--- | :--- |
| `phase(name)` | 切换 UI 阶段分组，后续日志与代理卡片归入该阶段 |
| `log(*args)` | 向工作流输出与 UI 流式追加一行进度摘要 |
| `agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None)` | 惰性定义代理（此时尚未启动）；`await agent(...)` 单次运行，或绑定句柄 `a = agent(...)` 后反复 `await a(prompt, schema)` |
| `parallel(items, fn)` | 并发扇出并按输入顺序返回结果；**快速失败**：一项异常会取消其余兄弟任务 |
| `pipeline(items, fn)` | 逐项串行执行并按输入顺序返回，适合有顺序依赖或需规避并发争用的步骤 |
| `trajectory(last=None, types=None, tools=None, min_index=None, max_index=None)` | 读取当前 `run_workflow` **启动前**的历史步骤，按 `index` 升序返回 |
| `call_tool(name, **args)` | 直接调用宿主允许的工具，返回字符串；失败或被钩子拒绝时抛出 `ToolError`（检查 `.denied` 区分策略拒绝与真实故障） |

> **关键不变量**：`agent()` 对象只有被 `await`、被调用，或交给 `parallel()` / `pipeline()` 后才会真正运行；对同一个单次 `agent()` 对象重复 `await` 只会执行一次并复用缓存结果。工作流内**不可向用户发起审批提问**，需要未授权审批的工具调用会被直接拒绝。

---

## 3. JSON Schema `finish` 强契约

工作流中所有代理**互相不可见，也看不到脚本源码与 `args`**，唯一能把结构化数据交回 Python 的通道是 `finish` 工具。每次运行都必须提供 `schema`（`dict` 或 JSON 字符串）；若代理未调用 `finish` 直接结束，整个工作流立即判定失败。自由文本场景也应显式声明 `{"type": "string"}`。

### 反例 vs 正例：自由文本解析 vs 强契约结构

```python
# 反例：缺少 schema（触发 WF003），或只要求“用 Markdown 回复”导致下游正则解析易崩
raw = await agent("Review the diff and list bugs in markdown bullets.")
bugs = [line.strip("- ") for line in raw.splitlines() if "P0" in line]

# 正例：显式 JSON Schema 约束字段/枚举/必填项，并在 Python 侧完成去重与扇出封顶
FINDINGS_SCHEMA = {
    "type": "array",
    "items": {
        "type": "object",
        "properties": {
            "id": {"type": "string"},
            "severity": {"type": "string", "enum": ["P0", "P1", "P2"]},
            "file": {"type": "string"},
            "issue": {"type": "string"},
        },
        "required": ["id", "severity", "file", "issue"],
    },
}

findings = await agent(
    f"Audit `git diff origin/main...HEAD`. Return actionable findings only.",
    schema=FINDINGS_SCHEMA,
    role="Diff Auditor",
    type_name="research",
    model="flash",
)
# Python 侧防御性去重与并发上限控制
seen = set()
targets = []
for f in findings:
    key = (f["file"], f["issue"].strip().lower())
    if f["severity"] in ("P0", "P1") and key not in seen:
        seen.add(key)
        targets.append(f)
targets = targets[:4]
```

**实践准则**：所有涉及分支判断、集合过滤、跨阶段传递的返回值一律使用 `object` / `array` + `enum` + `required`；仅当最终给人类阅读的摘要才使用 `{"type": "string"}`。

---

## 4. 有状态持久 `reviewer` 句柄跨轮核销

传统无状态扇出最常见的问题是“复核时丢了初审上下文”：新开一个复审代理重读全仓，既浪费额度又容易放水或误报新问题。`run_workflow` 支持将 `agent(...)` 绑定为持久句柄，通过反复调用 `await reviewer(prompt, schema)` 让同一代理跨轮保留完整记忆。

```mermaid
sequenceDiagram
    participant Py as "run_workflow (Python)"
    participant Rev as "reviewer (持久句柄)"
    participant Fix as "parallel Fixers (workspace='branch')"

    Py->>Rev: "Turn 1: 只读审计 diff 并编号 P0/P1"
    Rev-->>Py: "finish(findings JSON)"
    Note over Py: "去重并截断为 targets[:4]"
    Py->>Fix: "并发下发单点修复 + 局部测试"
    Fix-->>Py: "finish(patch_diff + tests_passed)"
    Note over Fix: "临时 branch 工作树随退出销毁"
    Py->>Rev: "Turn 2: 对照原编号核销补丁 diff"
    Rev-->>Py: "finish(approved_ids / rejected)"
    Py->>Rev: "del reviewer 提前释放资源"
```

### 持久句柄四条铁律

1. **二选一不可混用（防 `WF004`）**：句柄要么单次 `await a`，要么多轮 `await a(prompt, schema)`，严禁对同一变量同时混用。
2. **句柄属性与错误恢复**：`a.conversation_id` 在运行前、进行中、取消或超时时为 `None`，完成后保留会话 ID；某轮调用抛错不会销毁句柄，可修复提示后继续使用，同一句柄的多次调用严格按发起顺序串行执行。
3. **显式回收（Early Release）**：核销完成后执行 `del reviewer`（确保无闭包或 `lambda` 仍持有引用），所有代理也会在工作流结束时统一终止。
4. **站立指令与默认契约**：构造 `agent("standing instructions", role=...)` 的 `prompt` 会引导首轮会话；后续 `a(prompt, schema)` 未传 `schema` 时回退到构造时指定的默认 `schema`。

```python
import json

phase("Closed-Loop Review")
reviewer = agent(
    "You are a stateful code reviewer. Track finding IDs across turns. Never edit files.",
    role="Lead Reviewer",
    type_name="research",
    model="flash",
)
issues = await reviewer(
    "List up to 4 P0/P1 defects in `git diff origin/main...HEAD` (id, file, issue).",
    schema=FINDINGS_SCHEMA,
)
patches = await parallel(
    issues[:4],
    lambda item: agent(
        f"Fix {item['id']} in `{item['file']}`: {item['issue']}. "
        "Run targeted tests only and return unified `git diff` in `finish`.",
        schema={"type": "object", "properties": {"id": {"type": "string"}, "diff": {"type": "string"}}, "required": ["id", "diff"]},
        role=f"Fixer {item['id']}",
        workspace="branch",
        model="flash",
    ),
)
verdict = await reviewer(
    f"Verify these patches against your original findings:\n{json.dumps(patches, ensure_ascii=False)}",
    schema={"type": "object", "properties": {"approved": {"type": "array", "items": {"type": "string"}}, "rejected": {"type": "array", "items": {"type": "string"}}}, "required": ["approved", "rejected"]},
)
del reviewer
```

---

## 5. `await trajectory(...)` 零重跑报错切片提取

面对动辄数分钟的构建或测试失败，把命令重跑一遍纯属浪费。`await trajectory(...)` 可直接读取**本次 `run_workflow` 启动前**的对话轨迹，精准抽取报错尾部切片再喂给轻量分类代理。

- **过滤参数**：`last`（保留最后 N 条匹配步骤）、`types`（步骤类型列表）、`tools`（工具名列表）、`min_index` / `max_index`（闭区间步号边界）。
- **`Step` 结构（支持 dict 与属性访问）**：`index`、`type`（如 `"USER_INPUT"`、`"PLANNER_RESPONSE"`、`"SYSTEM_MESSAGE"`、`"GENERIC"`）、`status`（`"DONE"`、`"ERROR"`、`"CLEARED"`）；消息步骤带 `text`，工具步骤带 `tool`、`args` 与 `output`（单条上限 `200,000` 字符）。
- **边界与淘汰策略**：**不包含**工作流后台运行期间新增的步骤；被内存逐出的旧输出表现为 `status == "CLEARED"` 且 `output == None`，此时应回退读取会话目录下的 `transcript.jsonl` / `transcript_full.jsonl`。

```python
# 反例：盲目重跑耗时命令，且把整段 100KB 日志原样塞进子代理 Prompt
# out = await call_tool("run_command", CommandLine="npm test")
# triage = await agent(f"Analyze:\n{out}", {"type": "string"}, model="flash_lite")

# 正例：零重跑切片提取失败尾部，并显式兼容 CLEARED 状态
steps = await trajectory(tools=["run_command"], last=15)
failed = []
for s in steps:
    if s.status == "ERROR" and s.output:
        failed.append({"step": s.index, "cmd": str((s.args or {}).get("CommandLine", ""))[:160], "tail": s.output[-1500:]})
    elif s.status == "CLEARED":
        log(f"Step {s.index} output evicted (CLEARED); inspect transcript.jsonl if needed.")

if failed:
    triages = await parallel(
        failed[:5],
        lambda item: agent(
            f"Classify failed step {item['step']} (`{item['cmd']}`):\n{item['tail']}",
            schema={"type": "object", "properties": {"kind": {"type": "string", "enum": ["syntax", "test", "env", "timeout", "other"]}, "root_cause": {"type": "string"}}, "required": ["kind", "root_cause"]},
            role=f"Triage {item['step']}",
            type_name="research",
            model="flash_lite",
        ),
    )
    log(f"Triaged {len(triages)} failed command(s).")
```

---

## 6. `workspace="branch" | "share"` 临时隔离工作树生命周期

并发修改代码时，共享工作区必然引发文件竞态、脏缓存覆盖与测试串扰。通过 `workspace` 参数按任务风险级别选择隔离粒度：

| `workspace` 取值 | 隔离与存储机制 | 竞态风险 | 销毁时机 | 产物存活方式 |
| :--- | :--- | :--- | :--- | :--- |
| `"inherit"` | 直接复用主工作区 | 高（仅适合只读扫描） | 不销毁 | 原地生效（禁止多写者） |
| `"branch"` | 新建完全隔离的克隆工作树 | 无（适合并发试修/复现） | 退出即删 | 推送分支或经 `finish` 回传 `git diff` |
| `"share"` | 新建共享底层仓存储的隔离工作树 | 低（节省大仓磁盘与克隆耗时） | 退出即删 | 推送分支或经 `finish` 回传 `git diff` |

```mermaid
stateDiagram-v2
    [*] --> Created: "启动 agent(workspace='branch' 或 'share')"
    Created --> IsolatedWork: "独立改码 / 局部单测 / 故障复现"
    IsolatedWork --> Exported: "finish 回传 unified diff 或 push ref"
    IsolatedWork --> Aborted: "异常中断或 parallel 取消"
    Exported --> Deleted: "await 结束 / del 句柄 / 工作流终止"
    Aborted --> Deleted: "自动回收临时工作树"
    Deleted --> [*]
```

- **铁律**：`"branch"` 与 `"share"` 均为**临时（ephemeral）**工作树，一旦 `await agent(...)` 返回、`del` 句柄或工作流终止，未导出的磁盘改动立刻随目录彻底删除。**凡需留存的试修方案，必须在 Prompt 中要求代理返回完整 unified `git diff` 或显式推送远端引用。**
- **索引降噪协同**：若团队在本地自建 `.worktrees/` 目录做持久化并行开发，务必运行 `agent-delivery antigravity-ignore` 将 `.worktrees/`、构建产物与日志挡在索引与检索上下文之外（详见第 8 节）。

---

## 7. `WF001`–`WF008` 八大静态反模式速查与避坑

`scripts/workflow-lint.mjs` 优先使用 `python3` 的 `ast.PyCF_ALLOW_TOP_LEVEL_AWAIT` 执行**双遍编译**（第一遍 `PyCF_ONLY_AST` 解析语法树，第二遍无执行语义编译以捕获同步 `def`/`lambda` 内的 `await` 或顶层 `return`）；无可用 Python 时自动回退至词法扫描引擎（`lexical-fallback`）。

| 规则 ID | 严重度 | 触发条件 | 精准避坑与修复方案 |
| :--- | :--- | :--- | :--- |
| `WF001` | `error` | 启用顶层 `await` 后仍触发 `SyntaxError`/`ValueError` | 将误写在普通 `def`/`lambda` 里的 `await` 改为 `async def`，移除顶层 `return` |
| `WF002` | `error` | 出现相对导入（如 `from .helper import run`） | 移除相对/本地模块导入，保持单脚本自包含（复用逻辑放已安装库工作流） |
| `WF003` | `error` | `agent()`（或无默认 schema 的持久句柄调用）缺失 `schema` 或传 `None` | 显式传入 JSON Schema；动态 `*args`/`**kwargs` 解包调用已做豁免 |
| `WF004` | `error` | 同一持久代理变量既被 `await a` 又被 `await a(...)` 调用 | 二选一：单次任务直接 `await agent(...)`，多轮任务统一走 `await a(...)` |
| `WF005` | `error` | `workspace` 字面量不在 `{"inherit", "branch", "share"}` | 仅使用 `"inherit"`、`"branch"`、`"share"` 三个合法取值 |
| `WF006` | `warn` | 创建了 `agent()` 或 `call_tool()` Promise 但从未消费 | 用 `await`、`parallel()` 或 `pipeline()` 消费；注意 `log`/`print`/`len` 及读取 `a.conversation_id` 均**不算**消费 |
| `WF007` | `warn` | 调用 `ask_question()`、`call_tool("ask_question")` 或非否定语境引用 | 工作流无交互通道，改为在 `finish` 返回候选方案供主会话决策（`trajectory(tools=["ask_question"])` 与 `"never call ask_question"` 否定提示已豁免） |
| `WF008` | `warn` | `parallel()` 扇出回调函数内的 `agent()` 省略 `model` 或使用非轻量档位 | 并发扇出显式标注 `model="flash"` 或 `model="flash_lite"`，防止默认继承主模型放大配额消耗 |

### 高频致命陷阱正反对照

```python
# 反例集合：同时触发 WF002、WF003、WF004、WF005、WF006、WF007、WF008
from .utils import summarize                                          # WF002
dead = agent("Never executed", {"type": "string"})                    # WF006
log(dead)                                                             # log() 不消费 Promise
rev = agent("Review", {"type": "string"}, workspace="sandbox")        # WF005
await rev                                                             # WF004 (与下行混用)
await rev("Recheck")                                                  # WF004
await call_tool("ask_question", questions=[])                         # WF007
res = await parallel(items, lambda x: agent(f"Scan {x}"))             # WF003 + WF008

# 正例：零 error、零 warn，可通过 workflow-lint --strict
rev = agent("Review strictly.", role="Reviewer", type_name="research", model="flash")
findings = await rev("List P0 bugs.", {"type": "array", "items": {"type": "string"}})
fixes = await parallel(
    findings[:4],
    lambda bug: agent(
        f"Trial-fix: {bug}. Return diff via finish.",
        schema={"type": "string"},
        role="Trial Fixer",
        workspace="branch",
        model="flash",
    ),
)
ok = await rev(f"Verify patches:\n{fixes}", {"type": "boolean"})
del rev
log(f"findings={len(findings)} ok={ok}")
```

---

## 8. 静态守卫与工程化门禁（`agent-delivery` CLI）

所有工作流上线或合入前，建议接入以下三条零第三方依赖 CLI 门禁（位于本仓库 `bin/agent-delivery.mjs`）：

```bash
# 1. 工作流脚本专项静态检查（--strict 将 WF006~WF008 警告提升为 exit 1）
agent-delivery workflow-lint --strict packages/antigravity-kit/workflows/
agent-delivery workflow-lint --json ./path/to/my_workflow.py

# 2. Antigravity 全栈定制体检（统一汇总 HK/PL/MC/JS/SC/SK/WF/RB，满分 100，error 扣 15，warn 扣 5）
agent-delivery agy-lint . --strict
agent-delivery agy-lint . --json

# 3. 隔离高噪目录与工作树缓存（自动探测 rust/dotnet/node/python/go，可选 ai；--check 漂移返回 exit 2）
agent-delivery antigravity-ignore --target . --dry-run
agent-delivery antigravity-ignore --target . --stacks auto --git-exclude
agent-delivery antigravity-ignore --target . --check --audit --json
```

> **提示**：`antigravity-ignore` 的 `--apply` 不可与 `--dry-run` / `--check` / `--stdout` 混用；在 linked git worktree 中启用 `--git-exclude` 时，`.git/info/exclude` 为所有关联工作树共享，CLI 会自动给出提示。`workflow-lint` 报告中的 `engine` 字段标明本次扫描使用的是 `python-ast`、`lexical-fallback`、`mixed` 或 `none`。

### 随仓内置可复用模板与蓝图

| 路径（相对 `packages/antigravity-kit/`） | 编排模式 | 默认模型档位 |
| :--- | :--- | :--- |
| `workflows/pre-pr-tri-review.py` | 洁净工作树门卫 + 三视角并发只读审查 | `flash` |
| `workflows/pr-conflict-triage.py` | 只读 `git merge-tree --write-tree` 探测 + 冲突分支并发分诊 | `flash` |
| `workflows/ci-failure-diagnose.py` | 并发只读归因（`pr_defect` / `base_branch_poisoned` / `transient_infra`） | `flash` |
| `skills/agy-workflow-orchestration/scripts/competing_hypotheses_debug.py` | 轨迹挖掘 + 主裁决者 + 并发证伪探针 | `flash` |
| `skills/agy-workflow-orchestration/scripts/safe_layered_refactor.py` | DAG 分层计划 + `branch` 工作树重构 + 契约核验 | `flash` |
| `skills/agy-workflow-orchestration/scripts/pr_multi_angle_gate.py` | 五视角并发 PR 门禁 + 有状态主审收敛 | `flash` |
| `skills/agy-workflow-orchestration/scripts/flaky_test_isolator.py` | 三维度 `branch` 探针 + 可选串行补丁核验 | `flash` |
| `skills/agy-workflow-orchestration/scripts/doc_code_drift_hunter.py` | 文档契约提取 + 并发代码核对 + 行级补丁 | `flash` |
