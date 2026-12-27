# Antigravity 微前端与无头控制平面实战：SEP-1865 MCP Apps、ConversationService、Sidecars 与 Python SDK

> **适用范围**：Antigravity App / IDE 插件开发者、本地自动化与无头编排工程师。本文路径均已脱敏（`<configDir>` 通常为 `~/.gemini/config`，`<appDataDir>` 为系统应用数据目录），可对照本仓库 `mcp/agent-delivery-mcp.mjs` 与 `agent-delivery` CLI 落地。

智能体工程迈向“交互面板 + 后台自治 + 脚本编排”时，关键挑战是**隔离边界、上下文开销、权限最小化与可观测交付**。Antigravity 通过四层解耦平面承载这些能力：

```mermaid
flowchart TD
    subgraph UI["微前端平面 (SEP-1865 MCP Apps)"]
        HOST["宿主界面 (Inline / Aux Pane / Global)"]
        IFRAME["隔离 iframe (ui://, default-src 'none')"]
        HOST <-->|"JSON-RPC over postMessage"| IFRAME
    end
    subgraph CP["本地控制平面 (Connect HTTP+JSON)"]
        LS["Language Server (ANTIGRAVITY_LS_ADDRESS)"]
        CS["ConversationService (Create/List/Get/Update/Delete)"]
        MCPREF["RefreshMcpServers (插件服务热重启)"]
        LS --> CS
        LS --> MCPREF
    end
    subgraph AUTO["定时自治平面 (Sidecars)"]
        SCHED["builtin: schedule (CRON_TZ + Jitter)"]
        LOGS["events/ 与 logs/sidecar.log"]
        SCHED -->|"agentapi new-conversation / send-message"| LS
        SCHED --> LOGS
    end
    subgraph SDK["编程编排平面 (Python SDK)"]
        PY["google-antigravity (Agent / LocalAgentConfig)"]
        STREAM["response (tokens / thoughts / tool_calls)"]
        PY --> STREAM
    end
    IFRAME -->|"tools/call (visibility: app)"| MCPSRV["插件 MCP Server (mcp_config.json)"]
    HOST -.->|"toggle-aux-pane / updateModelContext"| LS
```

## 一、SEP-1865 MCP Apps 微前端协议

**MCP App** 是自带 UI 的 MCP 工具：工具 `_meta` 指向同 server 的 `ui://` 单文件 HTML 资源，宿主在独立源（fresh/unique origin）隔离 iframe 中渲染，经 `postMessage` JSON-RPC 通信。仓内参考实现为 `open_delivery_cockpit`（`mcp/agent-delivery-mcp.mjs`）与 `mcp/assets/delivery-cockpit.html`。

### 1.1 元数据与宿主强制约束

| 维度 / 字段 | 归属位置 | 宿主行为与硬限制 |
| :--- | :--- | :--- |
| `ui://...` 资源 URI | Tool `_meta.ui.resourceUri` | 必须以 `ui://` 开头，否则 UI 元数据被丢弃（兼容旧键 `_meta["ui/resourceUri"]`） |
| `text/html;profile=mcp-app` | Resource `mimeType` | 单文件自包含 HTML，上限 **10 MiB**；每次打开重拉，**不写入**会话轨迹 |
| `entrypoints` | Tool `_meta["com.google.antigravity/ui"]` | 支持 `aux_pane`（侧栏 `+` 菜单/标签）与 `global`（左侧栏全屏页）；缺 `resourceUri` 时丢弃；入口以 **`{}`** 调工具，参数须全部可选 |
| `hideFloatingComposer: true` | `aux_pane` entrypoint | 侧栏最大化且激活该标签时隐藏底部悬浮输入框；仅对 `aux_pane` 生效 |
| `scrollable: false` | Resource `_meta["com.google.antigravity/ui"]` | 仅 inline 生效（侧栏/global 忽略）：帧高起始 **150 px**，默认上限 **800 px** 超高内滚动；设 `false` 时上限升至 **10000 px**（`containerDimensions.maxHeight` 报 `10000`），未超限前保持 `scrolling="no"` |
| `visibility: ["app"]` | Tool `_meta.ui.visibility` | 仅应用可调、**对模型不可见（零模型开销）**；空/缺省为 `["model","app"]`；不含 `"app"` 则前端无法调用 |
| `prefersBorder` | Resource `_meta.ui.prefersBorder` | 控制宿主是否为 iframe 绘制边框 |
| `CallToolResult` 上限 | 轨迹存储 | **1 MiB**；超限后应用仅收到 `ontoolinput`，大数据须改由 `visibility: ["app"]` 工具拉取 |
| 隔离与 CSP | Resource `_meta.ui.csp` | 默认 `default-src 'none'`（放行内联脚本/样式与 `data:`/`blob:`）；扩展仅收 `http(s)`/`ws(s)` 裸 origin（支持 `*.`/端口），路径与引号会被静默丢弃 |
| 生命周期与存储 | 运行时 | **不发送** `ui/resource-teardown`，帧销毁即 abort 在途 `tools/call`；`localStorage`/`IndexedDB`/cookie 不可靠，状态须经 app-only 工具落盘服务端 |

> **选型区分**：`ui://` 是 SEP-1865 MCP App 协议；聊天气泡一键切换侧栏 UI 扩展插件（`has_web_ui: true` 且含 `SIDECAR_UI_ENTRYPOINT_AUX_PANE`）的胶囊链接使用 `sidecar://<sidecar-id>/<view-path>`，两者勿混。

### 1.2 侧栏联动、零预载胶囊与无污染后台派生

不同表面暴露的 `app.getHostCapabilities()` 不同——`global` 视图无所属会话，**不提供** `message` 与 `updateModelContext`，须按能力门控隐藏按钮。

```mermaid
sequenceDiagram
    participant App as "MCP App iframe (@modelcontextprotocol/ext-apps)"
    participant Host as "Antigravity 宿主"
    participant Srv as "同一 MCP Server"
    participant Bg as "同项目新后台会话"
    App->>Host: "app.connect() -> ui/initialize + initialized"
    Host-->>App: "hostCapabilities / hostContext (theme, styles.variables)"
    Host->>App: "ontoolinput -> ontoolresult (structuredContent)"
    App->>Srv: "app.callServerTool() (<=24 并发, visibility: app)"
    Srv-->>App: "最新快照 JSON (绕过 1 MiB 轨迹上限)"
    App->>Host: "ui/update-model-context (text + resource_link)"
    Host-->>Host: "挂载为零预载胶囊，仅在用户发消息时附着"
    App->>Host: "com.google.antigravity/toggle-aux-pane (fileView/browserView)"
    Host-->>App: "成功或 isError: true (其他宿主返回 -32601)"
    App->>Host: "app.sendMessage(_meta target: new)"
    Host->>Bg: "派生后台会话并返回 conversationId"
```

| 机制 / 方法 | 能力键 | 工程要点与避坑 |
| :--- | :--- | :--- |
| `app.callServerTool()` | `serverTools` | 仅调**所属** MCP Server 工具；单应用在途上限 **24** 个调用；视图关闭立即 abort |
| `app.updateModelContext()` + `resource_link` | `updateModelContext` | 覆盖式更新待发上下文（`content: []` 清空），**仅响应用户点击**。`resource_link` 作为指针胶囊实现**零预载**（模型按需读取）；`title` 或 text 块 `_meta["com.google.antigravity/ui"].label` 仅向用户展示友好名 |
| `com.google.antigravity/toggle-aux-pane` | *未在 `hostCapabilities` 声明* | SDK 会丢弃未知能力键，须经 `app.request()` 调用并捕获 `-32601`。支持 `fileView`（`file:///...`）与 `browserView`（`https://...`）；返回 `isError: true` 时回落 `app.openLink()` |
| `app.sendMessage()` | `message` | 仅纯文本。附加 `_meta: {"com.google.antigravity/message": {"target": "new"}}` 时在**同项目新建后台会话**不污染当前主对话，响应同 `_meta` 键返回 `conversationId` |

### 1.3 正反配置对照（服务端 + 前端）

```python
# ❌ 反例：常见失效配置
BAD_TOOL_META = {
    "ui": {"resourceUri": "http://localhost:3000/panel.html", "visibility": ["model"]},  # 非 ui:// 且缺 "app"
    "com.google.antigravity/ui": {"entrypoints": [{"type": "sidebar", "hideFloatingComposer": True}]},  # 非法入口
}
BAD_RES_META = {"ui": {"csp": {"connectDomains": ["https://api.example.com/v1", "'self'"]}}}  # 含路径与引号被丢弃

# ✅ 正例：符合 SEP-1865 与 Antigravity 扩展契约（参考 open_delivery_cockpit）
APP_URI = "ui://agent-delivery/cockpit.html"
COCKPIT_TOOL_META = {
    "ui": {"resourceUri": APP_URI},
    "com.google.antigravity/ui": {
        "entrypoints": [
            {"type": "aux_pane", "title": "Delivery Governance", "hideFloatingComposer": True},
            {"type": "global", "title": "Delivery Governance"},
        ]
    },
}
REFRESH_TOOL_META = {"ui": {"visibility": ["app"]}}  # 零模型开销工具
GOOD_RES_META = {
    "ui": {"prefersBorder": False, "csp": {"connectDomains": ["https://api.example.com"]}},  # 仅裸 origin
    "com.google.antigravity/ui": {"scrollable": False},
}
```

前端桥接须使用 `@modelcontextprotocol/ext-apps`（React 用 `useApp` / `useHostStyles`），切勿手写 `postMessage` 协议；**先注册事件再 `connect()`** 防首帧丢失：

```ts
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

const app = new App({ name: 'Delivery Cockpit', version: '1.0.0' }, {});
app.ontoolinput = ({ arguments: args }) => renderLoading(args);
app.ontoolresult = (res) => renderSnapshot(res.structuredContent);
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};
await app.connect();
const ctx = app.getHostContext();
if (ctx?.theme) applyDocumentTheme(ctx.theme);
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

// 零预载上下文胶囊（仅响应用户操作）
await app.updateModelContext({
  content: [
    { type: 'text', text: '[Snapshot] status=ok', _meta: { 'com.google.antigravity/ui': { label: 'Audit Snapshot' } } },
    { type: 'resource_link', uri: 'ui://agent-delivery/guide.md', name: 'Guide', title: 'Governance Guide', mimeType: 'text/markdown' },
  ],
});
// 侧栏联动打开文件（捕获 -32601 兼容非 Antigravity 宿主）
try {
  const r = await app.request(
    { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri: 'file:///workspace/README.md' } },
    z.object({ isError: z.boolean().optional() }).passthrough(),
  );
  if (r.isError) fallbackNotice('当前视图不支持侧栏打开');
} catch (err: any) {
  if (err?.code === -32601) fallbackNotice('宿主未实现 toggle-aux-pane');
}
// 后台无污染派生新会话
const spawned = await app.sendMessage({
  role: 'user',
  content: [{ type: 'text', text: 'Audit the latest diff and summarize blockers.' }],
  _meta: { 'com.google.antigravity/message': { target: 'new' } },
});
const newId = spawned?._meta?.['com.google.antigravity/message']?.conversationId;
```

插件置于 `<configDir>/plugins/<name>/`（命名空间 `<plugin>_<server>`）。重编后可用本地 RPC 单点重启 server（**注意 CSRF 头为 `x-codeium-csrf-token`**）：

```bash
curl -sf -H "Content-Type: application/json" -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
  -d '{"serverName": "myplugin_tasks"}' \
  "http://${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}/exa.language_server_pb.LanguageServerService/RefreshMcpServers"
```

## 二、`ConversationService` Connect HTTP+JSON 本地控制平面

Language Server 通过 Connect HTTP+JSON 暴露 `product.v1.ConversationService` 供脚本、插件与自动化管理本地会话。**边界提醒**：活跃回合内派生/通信子代理请用内置 `invoke_subagent` / `send_message`，勿调此 API。

请求固定为 `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>`，须带三必选请求头（终端注入 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_CONVERSATION_ID` 与所属项目时的 `ANTIGRAVITY_PROJECT_ID`）：

| 请求头 / 变量 | 取值 | 易错提示 |
| :--- | :--- | :--- |
| `Content-Type` | `application/json` | 缺失会导致 Connect 拒绝解析 |
| `Connect-Protocol-Version` | `1` | Connect 协议必填版本头 |
| `x-antigravity-csrf-token` | `$ANTIGRAVITY_CSRF_TOKEN` | **勿与** `RefreshMcpServers` 的 `x-codeium-csrf-token` 混用 |
| `projectId`（请求体） | `$ANTIGRAVITY_PROJECT_ID` | 服务端**不推断**调用方项目，须显式传入 |

| 方法 | 核心请求字段 | 响应与注意事项 |
| :--- | :--- | :--- |
| `CreateConversation` | `projectId`、`environmentId`（需 `projectId`）、`title`、`tags`、`model`（`"flash_lite"`/`"flash"`/`"pro"` 或模型 ID，默认 `"flash"`）、`prompt`（`[{"text":"..."}]`） | 返回 `{"conversation": <Conversation>}`；省略 `prompt` 为空闲会话 |
| `ListConversations` | `pageSize`（默认 `20`，最大 `100`）、`pageToken`、`projectId`、`parentConversationId`（`""` 仅顶层）、`tags`、`includeArchived` | 默认省略归档与子会话；翻页时其余过滤条件须一致 |
| `GetConversation` | `conversationId`（必填） | 返回 `metadata`、`annotations` 与 `state`（`summary`、`runState` 为 `"RUN_STATE_IDLE"` / `"RUN_STATE_RUNNING"` / `"RUN_STATE_CANCELLING"`、`updateTime`） |
| `UpdateConversation` | `conversationId`（必填）、`annotations`（必填，部分更新：`title`/`archived`/`pinned`/`starred`/`tags`/`conversationGroupId`） | 未传字段保留；`conversationGroupId: ""` 清空分组；`tags` 非空时覆盖 |
| `DeleteConversation` | `conversationId`（必填） | **不可逆永久删除**；仅隐藏请改用 `"archived": true` |

```bash
curl -sS -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/CreateConversation" \
  -H "Content-Type: application/json" -H "Connect-Protocol-Version: 1" \
  -H "x-antigravity-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
  -d '{"projectId": "'"${ANTIGRAVITY_PROJECT_ID}"'", "title": "Nightly test triage", "model": "flash", "tags": ["automation"], "prompt": [{"text": "Run the test suite and summarize failures."}]}'
```

> 若终端沙箱拦截本地回环请求（`refused` / `"Port ... not allowed for HTTP"` / HTTP 403），仅针对该条命令在沙箱外重试并由用户授权。

## 三、定时自治 `sidecar.json` 与交付验真

定时自动化落位于 `<configDir>/sidecars/<sidecar-id>/sidecar.json`（`kebab-case`，严禁放临时工作区），使用 `"builtin": "schedule"`。

### 3.1 正反配置对照（`CRON_TZ`、`--reuse-conversation` 与最小权限白名单）

```json
// ❌ 反例：触发 SC001 / SC002 / SC003 全量拦截
{
  "builtin": "schedule",
  "displayName": "Daily PR Check",
  "restart_policy": "SIDECAR_RESTART_POLICY_ALWAYS",
  "args": ["--cron", "0 9 * * *", "agentapi", "new-conversation", "--reuse-conversation", "Check open PRs"],
  "agent_permissions": { "access_grants": ["command(*)", "mcp(*)", "read_file(/)"] }
}
```

```json
// ✅ 正例：通过 agent-delivery agy-lint --strict 的最小权限配置
{
  "builtin": "schedule",
  "args": [
    "CRON_TZ=UTC 0 9 * * 1-5",
    "--reuse-conversation",
    "agentapi",
    "new-conversation",
    "--model=flash",
    "--",
    "Check open pull requests and summarize failing CI checks. Compare against the previous run when available, and write the digest to /home/developer/reports/daily-pr.md."
  ],
  "restart_policy": "always",
  "display_name": "Daily PR Status Check",
  "description": "Weekdays at 09:00 UTC, checks open PRs and updates the daily digest in a reused conversation.",
  "agent_permissions": {
    "workspace_uris": ["file:///home/developer/workspace/app"],
    "access_grants": ["command(gh pr list)", "command(gh pr view)", "write_file(/home/developer/reports)"]
  }
}
```

- **命名与枚举（`SC001`）**：全文件 `snake_case`；`restart_policy` 仅小写字面量（`schedule` 必须 `"always"`，`"on-failure"`/`"never"` 仅用于一次性 `command` sidecar）。
- **位置参数（`SC002`）**：`args[0]` 必为 `"CRON_TZ=<IANA_Zone> <5-field cron>"`（禁 `PST` 缩写与 `+08:00` 偏移）；`--reuse-conversation` **须紧跟 `args[0]`**（内部替换为 `agentapi send-message --as-user`）；可选 `--model=<name>` 置于 `new-conversation` 与 `--` 之间；`--` 后紧跟非空自包含提示词。自定义脚本须用绝对路径（工作目录为 sidecar 自身目录）。
- **最小权限白名单（`SC003`）**：仅用 `command(<前缀>)`、`read_file(<绝对路径>)`、`write_file(<绝对路径>)`、`mcp(<server>/<tool>)`、`read_url(<domain>)`、`execute_url(<domain>)`；禁通配符。**禁止 Agent 自行改 `user_config.json` 或调 RPC 启用 sidecar**，由用户在 **Automations** 仪表盘开启。
- **Linux 沙箱隔离**：sidecar 自身脚本需声明 `sandbox.read_only_paths` / `sandbox.read_write_paths` / `sandbox.allowed_http_hosts`（禁 `~` 及 `<appDataDir>`/`<configDir>` **及其上层**，即 in or above）；`agentapi` 派生的会话读取 `agent_permissions`。

### 3.2 退出码 `0` ≠ 已交付：漏跑排查顺序

`agentapi new-conversation`（及替换后的 `send-message --as-user`）在**入队成功**时即退出 `0`，`Command completed successfully` 不证明产出落盘：

| 现象 | 根因定位 | 排查入口 |
| :--- | :--- | :--- |
| 日志显示 `Command completed successfully` 但无产出 | wrapper/gate 静默 `exit 0` 未调 `agentapi`，或工具被自动拒绝 | 1) 验**产出新鲜度**（日报 ≤30h、周报 ≤8d）；2) 查 `<appDataDir>/sidecar_data/<sidecar-id>/events/`（**Runs**）与 transcript |
| `Command failed: ...` | 缺 `+x`、`#!` 为 CRLF、沙箱拒绝或脱离注入环境直跑 `agentapi` | 查 `logs/sidecar.log`；**Run Now** 写 `<timestamp>_manual.log`（沙箱拒绝行位于退出行**下方**） |
| 预期时刻无 `Triggering command` | 未启用、cron 错误、jitter 偏移或休眠折叠/停机跳过 | 搜索 `Failed to parse schedule`、`Calculated jitter:`、`Next execution scheduled in` |
| `Previous command execution still running, skipping overlap` | 上轮进程挂死 | 终止挂死进程，缩短任务或拉长周期 |

## 四、Python SDK（`google-antigravity`）流式拦截

嵌入 CI 或 Python 管线时，使用 [`google-antigravity`](https://github.com/google-antigravity/antigravity-sdk-python)（Python 3.10+，PyPI wheel 内含编译态运行时二进制）：

```bash
pip install google-antigravity
export GEMINI_API_KEY="your_api_key_here"
```

`LocalAgentConfig` **默认只读**，传 `capabilities=CapabilitiesConfig()` 才开启写工具；`await agent.chat(...)` 返回异步对象，三条流分别拦截思考、工具调用与文本增量：

```python
import asyncio, sys
from google.antigravity import Agent, CapabilitiesConfig, LocalAgentConfig
from google.antigravity.utils.interactive import run_interactive_loop

async def stream_with_interception(prompt: str) -> None:
    config = LocalAgentConfig(
        system_instructions="You are an expert assistant for codebase governance.",
        capabilities=CapabilitiesConfig(),  # 省略则保持安全只读模式
    )
    async with Agent(config) as agent:
        response = await agent.chat(prompt)
        async for thought in response.thoughts:           # 1) 内部推理增量
            sys.stderr.write(f"[Thinking] {thought}\n")
        async for call in response.tool_calls:            # 2) 强类型 ToolCall (name / args)
            sys.stderr.write(f"[Tool] {call.name} args={call.args}\n")
        async for token in response:                      # 3) 最终正文 token 流
            sys.stdout.write(token)
            sys.stdout.flush()
        print()

async def interactive_demo() -> None:
    async with Agent(LocalAgentConfig(capabilities=CapabilitiesConfig())) as agent:
        await run_interactive_loop(agent)

if __name__ == "__main__":
    asyncio.run(stream_with_interception("Inspect config files and summarize risks."))
```

## 五、本仓库 CLI 静态治理门禁速查

使用零依赖 `agent-delivery` CLI（入口 `bin/agent-delivery.mjs`）固化 MCP App、sidecar、hook 与 `run_workflow` 静态校验：

| 命令与参数 | 覆盖规则与能力 | 退出码 |
| :--- | :--- | :--- |
| `agent-delivery agy-lint [targetDir] [--strict] [--json]` | 全栈审计：`SC001-SC003`（sidecar）、`PL001-PL004`（plugin）、`MC001`（`mcp_config.json`）、`JS001`（`skills.json`/`plugins.json`）、`SK001-SK002`（`SKILL.md`）、`HK001-HK008`（`hooks.json`）、`WF001-WF008`（workflow）、`RB001-RB002`（24 KB / 20K tokens 规则池）、`AG001`（路径校验） | `0` 通过；`1` 失败 |
| `agent-delivery workflow-lint <path...> [--strict] [--json]` | AST 优先（`PyCF_ALLOW_TOP_LEVEL_AWAIT`）检查语法、禁相对导入、必填 schema、句柄混用、`workspace` 字面量、未 `await`、禁 `ask_question` 与 `parallel()` 轻模型档位（`WF001-WF008`） | `0` 通过；`1` 失败 |
| `agent-delivery antigravity-ignore [--target <dir>\|--repo <dir>] [--stacks <auto\|rust,dotnet,node,python,go,ai>] [--git-exclude\|--exclude-local] [--apply] [--audit] [--dry-run] [--check] [--stdout] [--force] [--json]` | 受控区块 `.antigravityignore` 生成与审计，支持技术栈自动探测及 `.git/info/exclude` 零污染登记 | `0` 正常；`1` 报错；`2` 缺失/漂移 |

```bash
agent-delivery agy-lint . --strict
agent-delivery workflow-lint packages/antigravity-kit/workflows --strict
agent-delivery antigravity-ignore --repo . --check --audit
npm run test:mcp && npm run check:sanitize
```

## 参考资料

- [MCP Apps 规范 (SEP-1865 / modelcontextprotocol/ext-apps)](https://github.com/modelcontextprotocol/ext-apps)
- [Antigravity Python SDK (google-antigravity/antigravity-sdk-python)](https://github.com/google-antigravity/antigravity-sdk-python)
- [Antigravity 官方文档索引 (`llms.txt`)](https://antigravity.google/llms.txt)
- 仓内对照：`mcp/agent-delivery-mcp.mjs`、`mcp/assets/delivery-cockpit.html`、`bin/agent-delivery.mjs`
