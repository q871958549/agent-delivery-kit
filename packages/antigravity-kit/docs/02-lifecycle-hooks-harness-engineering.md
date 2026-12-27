# Antigravity 生命周期钩子工程实战（Harness Engineering）

> **核心定位**：提示词负责“软引导”，生命周期钩子（`hooks.json`）负责**确定性运行时护栏（Harness）**。本文拆解 Antigravity 六大事件契约、静默失效陷阱、生产级防抖/降噪/脱敏/验盘模式及仓库静态门禁闭环，所有示例均为零外部依赖、100% 脱敏通用模板。

## 1. 六大生命周期事件与执行时序

Antigravity 在 `.agents/hooks.json`（工作区级）或 `<plugin_dir>/hooks.json`（原生插件级）声明命令钩子。每个顶层键为具名钩子，支持 `"enabled": false` 一键停用；多份配置按顺序合并并串行执行。

```mermaid
sequenceDiagram
    participant U as User / Host
    participant H as Hooks Runtime
    participant M as Model Loop
    participant T as Tool Executor
    participant D as Disk / State

    U->>H: SessionStart (Flat)
    H-->>M: injectSteps (会话初始化上下文)
    loop 单轮推理 (invocationNum = 0, 1, 2...)
        H->>M: PreInvocation (Flat, 每次模型调用前)
        H-->>M: injectSteps / terminationBehavior
        M->>H: 请求调用工具
        H->>T: PreToolUse (Grouped, matcher 正则匹配)
        Note over H,T: decision / reason / overwrite / permissionOverrides
        T-->>H: 工具执行结束
        H->>M: PostToolUse (Grouped, overwriteResult 替换/脱敏)
        H->>D: 可选原子落盘熔断或遥测状态
        H->>M: PostInvocation (Flat, 支持 force_continue)
    end
    M->>H: Stop (Flat, NO_TOOL_CALL 等终止原因)
    alt continuationActive=false 且磁盘验盘未通过
        H-->>M: decision="continue" + reason
    else 验盘通过或已续跑
        H-->>U: 结束本轮回复
    end
```

### 运行时契约与隔离边界

```mermaid
flowchart LR
    A["hooks.json 所在目录"] -->|"进程 cwd"| B["node ./hooks/guard.cjs"]
    C["stdin JSON (camelCase)"] -->|"payload.cwd / workspacePaths"| B
    D["PLUGIN_ROOT / PLUGIN_DATA"] -->|"环境变量 (不在 command 展开)"| B
    B -->|"stdout 单一 JSON"| E["严格 protojson 反序列化"]
    E -->|"合法键且 exit 0"| F["生效 (deny / overwrite / injectSteps)"]
    E -->|"非零退出 / 超时 / 未知顶层键"| G["Fail-Open 静默放行"]
```

- **仅支持 `type: "command"`**：同步阻塞执行，直接位于 Agent 主循环关键路径上；热路径 `timeout` 建议 `5`～`10` 秒（默认 `30` 秒）。
- **`cwd` 双重语义**：进程工作目录是 `hooks.json` **所在目录**，不是仓库根目录；目标路径必须从 `stdin` 的 `payload.cwd` 或 `workspacePaths[0]` 读取。
- **插件路径引用**：宿主向插件钩子注入 `PLUGIN_ROOT` 和 `PLUGIN_DATA`，但**不会**在 `command` 字符串内做变量替换，脚本引用应使用相对路径（如 `node ./hooks/check.cjs`）。
- **工具匹配器（`matcher`）**：正则匹配小写步骤名（如 `run_command`、`read_file`、`run_command|view_file`、`browser_.*`），`""` 与 `"*"` 为全量通配。

### 六大事件速查表

| 事件名 | 触发时机 | 结构 | 关键专有输入字段 | 允许的顶层输出键 | 典型 Harness 用途 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `SessionStart` | 新会话启动 1 次 | **Flat** | 通用字段 | `injectSteps` | 环境锚点、规则摘要 |
| `PreToolUse` | 工具执行前 | **Grouped** | `toolCall`, `stepIdx` | `decision`, `reason`, `permissionOverrides`, `overwrite`（兼容 `allowTool`, `denyReason`） | 凭据拦截、命令瘦身、参数校验 |
| `PostToolUse` | 工具执行后 | **Grouped** | `toolCall`, `stepIdx`（无保证原始输出） | `overwriteResult` | 整段脱敏、MCP 熔断落盘 |
| `PreInvocation` | **每次**模型调用前 | **Flat** | `invocationNum`, `initialNumSteps` | `injectSteps`, `terminationBehavior` | 压缩锚点、防膨胀护栏、金丝雀 |
| `PostInvocation` | 本轮工具结束后 | **Flat** | `invocationNum`, `initialNumSteps` | `injectSteps`, `terminationBehavior` | 后置核验、`force_continue` 或 `terminate` |
| `Stop` | 循环尝试停止时 | **Flat** | `continuationActive`, `terminationReason`, `executionNum` | `decision`, `reason` | 确定性磁盘验盘门禁 |

> 通用 `stdin` 字段：`conversationId`、`workspacePaths`、`transcriptPath`、`artifactDirectoryPath`、`modelName`、`lastUserInput`、`hookEventName`、`cwd`。

## 2. 结构红线：Grouped vs Flat 正反对照

混用 **Grouped**（带 `matcher` + `hooks`）与 **Flat**（平铺处理器对象）会触发宿主反序列化**静默失败**（静态规则 `HK002`）。此外，原生插件的钩子文件必须位于 `<plugin_dir>/hooks.json`，切勿误放进 `hooks/hooks.json`（规则 `PL002`）。

```json
// ✅ 正确：PreToolUse/PostToolUse 用 Grouped，其余四事件用 Flat
{
  "command-harness": {
    "enabled": true,
    "PreToolUse": [
      { "matcher": "run_command", "hooks": [{ "type": "command", "command": "node ./hooks/slim-wrap.cjs", "timeout": 5 }] }
    ],
    "PostToolUse": [
      { "matcher": "run_command", "hooks": [{ "type": "command", "command": "node ./hooks/redact-output.cjs", "timeout": 5 }] }
    ]
  },
  "loop-harness": {
    "SessionStart": [{ "type": "command", "command": "node ./hooks/session-banner.cjs", "timeout": 5 }],
    "PreInvocation": [{ "type": "command", "command": "node ./hooks/debounce-coach.cjs", "timeout": 5 }],
    "PostInvocation": [{ "type": "command", "command": "node ./hooks/post-check.cjs", "timeout": 5 }],
    "Stop": [{ "type": "command", "command": "node ./hooks/stop-verify-gate.cjs", "timeout": 10 }]
  }
}
```

```json
// ❌ 错误：Grouped/Flat 混配 + 非法事件名/类型/超时
{
  "broken-harness": {
    "PreToolUse": [{ "type": "command", "command": "node ./hooks/slim-wrap.cjs" }],
    "Stop": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node ./hooks/stop-verify-gate.cjs" }] }],
    "pre_invocation": [{ "type": "http", "command": "https://example.invalid/hook", "timeout": "5" }]
  }
}
```

| 错误项 | 规则 | 实际后果 | 修复方式 |
| :--- | :--- | :--- | :--- |
| `PreToolUse` 直接放 handler | `HK002` | 静默反序列化失败，永不触发 | 包裹在 `{ "matcher": "run_command", "hooks": [...] }` 内 |
| `Stop` 套用 `matcher`/`hooks` | `HK002` | 验盘门禁静默失效 | 改为平铺 handler 数组 |
| `pre_invocation` / `type: "http"` / `"5"` | `HK003` | 事件名大小写或字段类型非法 | 精准 PascalCase 事件名、`"command"`、正整数秒 |

## 3. protojson `camelCase` 严格反序列化与 Fail-Open 边界

宿主以严格 `protojson` 解码输出：**任何未知顶层键或 `snake_case` 键都会整份丢弃并静默放行（Fail-Open）**，即使 `exit 0` 且 JSON 合法（规则 `HK008` 专查此类失误）。

| 常见误写键 | 合法 protojson 替代写法 | 适用事件 |
| :--- | :--- | :--- |
| `additionalContext` / `additional_context` | `injectSteps: [{ systemMessage: { systemMessage: "..." } }]` | `SessionStart`, `PreInvocation`, `PostInvocation` |
| `hookSpecificOutput` / `hook_specific_output` | 去掉外层包裹，使用事件顶层 `camelCase` 字段 | 全部事件 |
| `updatedInput` / `updated_input` | `overwrite: { ... }` | `PreToolUse` |
| `allow_tool` / `deny_reason` | `decision: "allow" \| "deny" \| "ask" \| "force_ask"` + `reason` | `PreToolUse` |
| `permission_overrides` | `permissionOverrides` | `PreToolUse` |
| `suppressOutput` / `suppress_output` / `overwrite_result` | `overwriteResult: ""` 或替换文本 | `PostToolUse` |
| `inject_steps` / `termination_behavior` | `injectSteps` / `terminationBehavior` | `PreInvocation`, `PostInvocation` |
| `stopReason` / `stop_reason` | `reason` | `Stop` |
| `system_message` / `ephemeral_message` | `injectSteps[].systemMessage.systemMessage`（弃用 `ephemeralMessage`） | 注入类事件 |
| `user_message` / `error_message` | `injectSteps[].userMessage` / `injectSteps[].errorMessage.userMessage` | 注入类事件 |

- **Fail-Open 拦截纪律**：用户/工作区级钩子在非零退出、超时、非法 JSON 时自动放行；因此 `PreToolUse` 拒绝调用**必须 exit `0`** 并打印 `{"decision":"deny","reason":"..."}`。
- **Fail-Closed 例外**：组织强制下发的 `PreToolUse` 策略钩子、沙箱拒权及 MCP/SDK 策略钩子仍保持 Fail-Closed。
- **回合控制**：`PreInvocation`/`PostInvocation` 输出 `errorMessage` 时须同时返回 `"terminationBehavior": "terminate"` 才会中断；`PostInvocation` 另允许 `"force_continue"`。

## 4. `PreInvocation` 防抖：`0-based` `invocationNum` 陷阱

`PreInvocation` 在**每次模型调用前**触发。包含 10 轮工具调用的回合会触发 **11 次**，`invocationNum` 从 **`0`** 开始递增（`0` 为首跳，`1`～`10` 为工具回灌后请求）。写成 `=== 1` 会漏掉纯问答回合与首跳；不做防抖则会击穿前缀缓存。官方 `PreInvocation` 输入字段仅含公共字段（`conversationId`、`workspacePaths`、`transcriptPath`、`artifactDirectoryPath`、`modelName`、`lastUserInput`、`hookEventName`、`cwd`）与 `invocationNum`、`initialNumSteps`；仓内 `habit-coach.cjs` 额外防御性检查 `isSubagent`、`parentConversationId`（仅见于 `ConversationService`）、`agentRole` 以兜底未知宿主扩展或自动化会话（非官方 Hook 契约字段）。

```javascript
// ❌ 错误：误当成 1-based、无去重、使用了非法顶层键 additionalContext
if (input.invocationNum === 1) {
  process.stdout.write(JSON.stringify({ additionalContext: 'Stay concise.' }));
}

// ✅ 正确：防御性跳过子代理/自动化 + 0-based 首跳门控 + scratch 原子状态桶去重
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
// 非官方契约字段：仅作防御性兼容（parentConversationId 仅见于 ConversationService）
if (input.isSubagent || input.parentConversationId || input.agentRole) {
  process.stdout.write('{}');
  process.exit(0);
}
const invNum = Number(input.invocationNum ?? -1);
const steps = Number(input.initialNumSteps ?? 0);
const convId = String(input.conversationId || 'unknown');
const artDir = String(input.artifactDirectoryPath || '');

// 回合级逻辑锁死 invNum === 0（生产可配 sawZeroInv 兜底异常首跳）
const bucket = steps >= 400 ? 'depth-400' : steps >= 40 ? 'depth-40' : '';
if (invNum > 0 && bucket && artDir) {
  const statePath = path.join(artDir, 'scratch', '.hook_state.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}
  if (state[convId] !== bucket) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    state[convId] = bucket;
    const tmp = `${statePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state) + '\n', 'utf8');
    fs.renameSync(tmp, statePath);
    process.stdout.write(JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage: `步深已达 ${steps}，请批处理调用或卸载重度读盘。` } }],
      terminationBehavior: '',
    }));
    process.exit(0);
  }
}
process.stdout.write('{}');
```

> 生产参考：`packages/antigravity-kit/hooks/habit-coach.cjs` 还追踪 `transcriptPath` 尾部的 `CHECKPOINT` 步号，仅在新压缩事件出现时注入 1 次实时 `git` 锚点，并通过 `tmp + rename` 原子写盘。

## 5. `PreToolUse.overwrite` 透明降噪与 `PostToolUse.overwriteResult` 事后脱敏

### 5.1 `PreToolUse.overwrite`（顶层浅合并）

`overwrite` 对 `toolCall.args` 执行**顶层浅合并**：未覆盖的同级字段（如 `WaitMsBeforeAsync`）原样保留，嵌套对象则会被整体替换。

```json
// stdin (节选)：{"hookEventName":"PreToolUse","toolCall":{"id":"toolu_01","name":"run_command","args":{"CommandLine":"git diff","WaitMsBeforeAsync":5000}},"cwd":"/home/developer/repo"}
// stdout：仅覆写 CommandLine，保留 WaitMsBeforeAsync=5000
{
  "decision": "allow",
  "overwrite": {
    "CommandLine": "node ./hooks/slim-run.cjs --max-lines 80 --max-bytes 6144 -- git diff"
  }
}
```

仓库 `pre-command-bloat-guard.cjs` + `slim-run.cjs` 的三道工程护栏：

1. **先劝导、按需透明包装**：高上下文水位下遇到未限行转储命令（`cat`/`Get-Content`/`git diff`/`git log`）先给 10 分钟冷却的一次性劝导（exit `0` + `decision: "deny"`）；仅当显式开启 `commandSlimming.enabled: true` 才自动改写。
2. **拒绝元字符改写**：命令含 `&&`、`||`、`;`、`|`、`>`、`<`、`&`、换行、反引号或 `$(` 时跳过包装，防止破坏管道或注入风险。
3. **归档保真 + 退出码透传**：超 `80` 行 / `6144` 字节时落盘原文至 `slim-logs/`（7 天清理），去 ANSI 并折叠刷屏行，输出 Head / Signals / Tail 摘要且原样透传退出码。

### 5.2 `PostToolUse.overwriteResult`（整段替换脱敏）

严格契约下，`PostToolUse` 的 `stdin` **不保证包含原始工具输出**；`overwriteResult` 会整段替换返回值（设为 `""` 即清空），多个钩子同时返回时以**最后一个生效为准**。

```json
{ "overwriteResult": "[redacted by policy: command touched sensitive credential path]" }
```

- **脱敏依据**：基于策略与 `toolCall.args`（如触及敏感凭据路径）确定性遮蔽，不依赖解析原始输出文本。
- **纵深协作**：`packages/antigravity-kit/hooks/mcp-circuit-breaker.cjs` 通过 `--phase pre` / `--phase post` 协同——`post` 仅在事件携带超时/断连信号时原子落盘 30 分钟会话熔断标记并始终返回 `{}`，`pre` 快速拒接并指引降级至内置工具。

## 6. 零模型 Token 状态条金丝雀：`metadata.user_markdown`

在 `SessionStart`/`PreInvocation`/`PostInvocation` 中，`systemMessage` 必须是**嵌套对象**。把内层 `systemMessage` 置为 `""`、仅填 `metadata.user_markdown`，即可在 UI 显示内联状态条而不消耗任何模型 Token。

```json
// ✅ 正确：嵌套对象，内层置空，0 模型 Token
{ "injectSteps": [{ "systemMessage": { "systemMessage": "", "metadata": { "user_markdown": "_Harness active._" } } }], "terminationBehavior": "" }

// ❌ 错误：直接传字符串或把 user_markdown 放顶层（静默丢弃）
{ "injectSteps": [{ "systemMessage": "Harness active", "user_markdown": "ok" }] }
```

> **⚠️ 宿主兼容性警示**：部分宿主版本的 protobuf scrubber 遇到 `systemMessage.metadata` 可能触发 panic。`habit-coach.cjs` 的生产防线是**默认关闭**用户微提示；显式开启（`AGY_HOOK_ENABLE_USER_MARKDOWN=1`）时，在目标宿主确认安全前会将其并入纯文本 `systemMessage.systemMessage`（以极少量 System Token 换取零崩溃）。

## 7. `Stop` 钩子确定性验盘门禁：`continuationActive` 防死循环

用磁盘标记文件（如 `.agents/VERIFY_REQUIRED`）替代“请跑测试”的软提示。**必须同时校验 `continuationActive` 与 `terminationReason === 'NO_TOOL_CALL'`**（或配合 `executionNum`，规则 `HK007`），否则校验失败会触发无限续跑；输出须显式携带官方必填字段 `decision`（`"continue"` 阻塞结束，其余值如 `"stop"` 允许结束）。

```javascript
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
if (input.continuationActive || input.terminationReason !== 'NO_TOOL_CALL') {
  process.stdout.write(JSON.stringify({ decision: 'stop' }));
  process.exit(0);
}
const marker = path.join(String(input.cwd || '.'), '.agents', 'VERIFY_REQUIRED');
process.stdout.write(JSON.stringify(fs.existsSync(marker)
  ? { decision: 'continue', reason: '存在 .agents/VERIFY_REQUIRED，请完成校验并移除后再结束。' }
  : { decision: 'stop' }));
```

全部 9 个 `terminationReason` 取值（已剥离 `EXECUTOR_TERMINATION_REASON_` 前缀）：`NO_TOOL_CALL`、`MAX_INVOCATIONS`、`MAX_FORCED_INVOCATIONS`、`MAX_TOKEN_BUDGET_EXCEEDED`、`ERROR`、`USER_CANCELED`、`TERMINAL_STEP_TYPE`、`TERMINAL_CUSTOM_HOOK`、`INJECTED_RESPONSE`。仅 `NO_TOOL_CALL` 允许触发一次续跑。

## 8. 离线测试与 CLI 静态门禁闭环

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const ALLOWED = new Set(['injectSteps', 'terminationBehavior']);
test('PreInvocation 输出符合 camelCase 契约且 exit 0', () => {
  const res = spawnSync(process.execPath, ['./hooks/debounce-coach.cjs'], {
    input: JSON.stringify({
      hookEventName: 'PreInvocation', conversationId: 'test-conv',
      invocationNum: 0, initialNumSteps: 1, artifactDirectoryPath: '/tmp/agy-hook-test',
    }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0);
  for (const key of Object.keys(JSON.parse(res.stdout))) {
    assert.ok(ALLOWED.has(key), `unexpected top-level key: ${key}`);
  }
});
```

### `HK001`–`HK008` 规则与仓库 CLI 速查

| 规则 ID | 级别 | 拦截问题 |
| :--- | :--- | :--- |
| `HK001` | `error` | `hooks.json` 语法非法或顶层非对象 |
| `HK002` | `error` | Grouped 与 Flat 结构错配（静默反序列化失败） |
| `HK003` | `error` | 未知事件/字段、非布尔 `enabled`、非 `"command"`、空命令或非法 `timeout` |
| `HK004` | `error` | `matcher` 正则语法非法或非字符串 |
| `HK005` | `warn` | 引用的本地脚本不存在或非普通文件 |
| `HK006` | `warn` | `PreInvocation` 缺少 `invocationNum` 或状态文件防抖 |
| `HK007` | `warn` | `Stop` 输出 `"continue"` 但缺少 `continuationActive` 或 `executionNum` |
| `HK008` | `error` | 脚本疑似输出未知或非 `camelCase` 顶层键 |

```bash
# 全栈体检：HK001-HK008 + PL001-PL004/MC001/JS001 + SC001-SC003/SK001-SK002 + WF001-WF008 + RB001-RB002
agent-delivery agy-lint [targetDir] [--strict] [--json]

# 配套 run_workflow Python 脚本 AST 检查（WF001-WF008）
agent-delivery workflow-lint <path...> [--strict] [--json]

# 索引噪声隔离（配合钩子抑制上下文膨胀；--check 发现漂移返回退出码 2）
agent-delivery antigravity-ignore [--target <dir>|--repo <dir>] [--stacks <auto|rust,dotnet,node,python,go,ai>] [--git-exclude|--exclude-local] [--apply] [--audit] [--dry-run] [--check] [--stdout] [--force] [--json]
```

> `agy-lint` 满分 `100`（`error` −15 / `warn` −5 / `info` 0），失败返回退出码 `1`；接入 CI 时推荐启用 `--strict` 与 `antigravity-ignore --check`，让静默失效的钩子在合入主干前即被拦截。
