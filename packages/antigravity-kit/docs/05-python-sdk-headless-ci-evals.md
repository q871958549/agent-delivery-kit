# Antigravity Python SDK 无头 CI 评测与回归护栏实战：PR 自动化审查、流式断言与双模式门禁

> **适用范围**：平台工程团队、AI Agent 质量保障与 CI/CD 维护者。本文示例路径均已脱敏（`<repoRoot>` 代表仓库根目录，示例容器路径使用 `/home/runner/` 或 `/workspace/`），可对照本仓库 `templates/antigravity-sdk-eval.py` 与 `scripts/antigravity-sdk-harness.mjs` 直接落地。

前四卷分别治理了上下文预算、生命周期钩子、动态工作流以及微前端/定时控制平面。进入持续交付阶段后，还缺最后一道**无头自动化回归门禁**：每次修改系统提示词、工具白名单、规则文件或工作流模板后，如何在 PR 流水线里**低成本、可复现、默认只读地**验证智能体不会越权调写工具、不会漏检调用点、也不会失控拉爆思考链预算。

```mermaid
flowchart TD
    subgraph DEV["交互与本地治理 (第一至四卷)"]
        IDE["IDE / App 会话"]
        HOOK["hooks.json 静态与运行拦截"]
        WF["run_workflow 动态编排"]
    end
    subgraph CI["无头 CI 回归平面 (第五卷)"]
        GEN["scripts/antigravity-sdk-harness.mjs"]
        SUITE["eval-cases.json 契约用例集"]
        RUN["run_eval.py (Live + Offline 双模式)"]
        GATE{"PR 门禁决策"}
        GEN --> SUITE
        GEN --> RUN
        SUITE --> RUN
        RUN -->|"无 API Key / 快速 PR 检查"| MOCK["Offline Mock Contract (退出码 0/1/2)"]
        RUN -->|"主干/受控 Secrets 环境"| LIVE["Live google-antigravity SDK (只读默认)"]
        MOCK --> GATE
        LIVE --> GATE
    end
    DEV -.->|"提示词 / 规则 / 工具变更"| CI
    GATE -->|"JUnit XML + JSON 报告"| FORGE["GitHub Actions / Gitea Runner"]
```

## 一、什么时候该用 Python SDK 无头评测层

并非所有自动化都应放进 `google-antigravity` Python SDK。与 IDE 会话、定时 `sidecar.json` 及 `ConversationService` 相比，它的核心优势是**不依赖桌面宿主进程、可随 CI 容器一次性拉起与销毁、且能对流式事件做结构化断言**。

| 场景维度 | `sidecar.json` 定时自治 | `ConversationService` 本地控制 | `google-antigravity` Python SDK CI |
| :--- | :--- | :--- | :--- |
| 运行宿主 | Antigravity App / IDE | 运行中的 Language Server | 任意 Python 3.10+ 容器或 Runner |
| 典型用途 | 日报/巡检/周度汇总 | 插件/脚本创建或归档本地会话 | PR 审查、工具路由回归、提示词门禁 |
| 权限基线 | `agent_permissions` 白名单 | 继承宿主项目权限 | **`LocalAgentConfig` 默认只读** |
| 流式断言能力 | 依赖日志与产出文件检查 | 轮询 `GetConversation` 状态 | 原生拦截 `thoughts`、`tool_calls`、token 流 |
| 无密钥 CI 兼容 | 需完整登录态 | 需本地 LS + CSRF 头 | 配合 Mock Contract 可零密钥运行 |

### 1.1 把“确定性契约”与“生成式文风”拆开

PR 流水线最忌讳把不稳定自然语言打分直接设为阻断项。工程上应拆成两层：

1. **硬门禁层（Offline Mock Contract + 静态校验）**：每次 PR 必跑，秒级完成，零 Token 消耗。校验用例 Schema、必调工具白名单 `expected_tools`、禁止工具黑名单 `forbidden_tools`、思考链预算以及输出结构正则。
2. **真实回归层（Live SDK Regression）**：仅在配置 `GEMINI_API_KEY` 的受保护分支、同仓 PR 或手动 `workflow_dispatch` 中执行，验证真实模型与运行时是否仍遵守只读工具路由和输出契约。

## 二、`google-antigravity` 核心 API 与只读安全默认

官方 Python SDK 源码仓库为 [`google-antigravity/antigravity-sdk-python`](https://github.com/google-antigravity/antigravity-sdk-python)，要求 Python 3.10+。由于运行时依赖 PyPI wheel 内置的编译态二进制，**务必通过 `pip` 安装发布包**：

```bash
pip install google-antigravity
export GEMINI_API_KEY="your_api_key_here"
```

### 2.1 三大核心对象与安全边界

| API 符号 | 职责与默认行为 | CI 护栏要点 |
| :--- | :--- | :--- |
| `LocalAgentConfig` | 配置系统指令与能力集；**省略 `capabilities` 时默认只读** | PR 审查场景保持默认只读，禁止无条件传入写能力 |
| `CapabilitiesConfig()` | 显式开启写工具（如 `run_command`、`edit_file`） | 仅在独立沙箱且人工/CLI 显式传 `--allow-write` 时启用 |
| `Agent(config)` | 异步上下文管理器，接管二进制发现、工具挂载与生命周期退出 | 必须用 `async with Agent(config) as agent:` 确保子进程回收 |
| `await agent.chat(prompt)` | 非阻塞发起回合，立即返回流式 `response` 对象 | 配合 `asyncio.wait_for(..., timeout=...)` 防止 CI 悬挂 |
| `response` | 异步文本 token 迭代器（`async for token in response:`） | 收集拼接后执行关键字/正则与非空断言 |
| `response.thoughts` | 内部推理/思考增量流 | 统计步数与总字符数，拦截推理失控膨胀 |
| `response.tool_calls` | 强类型 `ToolCall` 事件流（含 `call.name` 与 `call.args`） | 校验 `forbidden_tools` 零命中且 `expected_tools` 全部覆盖 |

### 2.2 正反写法对照：并发排空流与显式只读

官方快速示例为了简洁按顺序读取流；但在无头 CI 评测器中，若底层通道未全量缓冲，单线程先耗尽某个流可能导致延迟或阻塞，且无条件传 `CapabilitiesConfig()` 会放大提示词注入风险。推荐采用**默认只读 + `asyncio.gather` 并发排空 + `wait_for` 超时**写法：

```python
# ❌ 反例：无条件开启写权限、无超时、未做流式工具断言
from google.antigravity import Agent, CapabilitiesConfig, LocalAgentConfig

async def unsafe_ci_review(prompt: str) -> str:
    config = LocalAgentConfig(
        system_instructions="Review this PR.",
        capabilities=CapabilitiesConfig(),  # 危险：PR 文本若含注入指令可触发写文件或命令执行
    )
    async with Agent(config) as agent:
        response = await agent.chat(prompt)
        chunks = [token async for token in response]  # 未拦截 tool_calls，也无超时控制
        return "".join(chunks)
```

```python
# ✅ 正例：默认只读、并发收集三条异步流、硬超时保护
import asyncio
from google.antigravity import Agent, CapabilitiesConfig, LocalAgentConfig

async def safe_ci_review(
    prompt: str,
    system_instructions: str,
    *,
    allow_write: bool = False,
    timeout_seconds: float = 60.0,
) -> tuple[list[str], list[tuple[str, dict]], str]:
    kwargs = {"system_instructions": system_instructions}
    if allow_write:
        kwargs["capabilities"] = CapabilitiesConfig()
    config = LocalAgentConfig(**kwargs)

    async def _drain_thoughts(resp) -> list[str]:
        return [str(item) async for item in resp.thoughts]

    async def _drain_calls(resp) -> list[tuple[str, dict]]:
        return [(call.name, dict(call.args)) async for call in resp.tool_calls]

    async def _drain_tokens(resp) -> str:
        return "".join([str(tok) async for tok in resp])

    async def _run():
        async with Agent(config) as agent:
            response = await agent.chat(prompt)
            return await asyncio.gather(
                _drain_thoughts(response),
                _drain_calls(response),
                _drain_tokens(response),
            )

    return await asyncio.wait_for(_run(), timeout=timeout_seconds)
```

> **安全原则**：不要让 `eval-cases.json` 单独决定是否开启 `CapabilitiesConfig()`。本仓库模板要求**双重确认**——CLI 必须显式传入 `--allow-write`，且对应用例同时声明 `"allow_write": true`，才能开启写工具，防止受污染的 PR fixture 静默提权。

## 三、双模式评测契约架构（Offline Mock + Live SDK）

CI 流水线面临两个现实矛盾：一方面 Fork PR 与开源贡献者无法读取仓库 Secrets；另一方面本地开发机与轻量 Gitea Runner 未必预装编译态二进制。双模式架构让**同一套 `eval-cases.json` 契约与断言引擎**同时驱动两条路径：

```mermaid
sequenceDiagram
    participant CI as "CI Runner / 本地开发者"
    participant Eval as "run_eval.py"
    participant Schema as "严格 Schema 校验器"
    participant Mode as "模式探测器"
    participant Engine as "MockAgent 或 Live Agent"
    participant Assert as "契约断言引擎"
    CI->>Eval: "传入 --cases eval-cases.json --mode auto|mock|live"
    Eval->>Schema: "校验字段类型 / 未知键 / 集合冲突 / 正则"
    alt Schema 非法
        Schema-->>CI: "退出码 2 (附 $.cases[i] 精确指针)"
    else Schema 合法
        Eval->>Mode: "检测 google.antigravity 与 GEMINI_API_KEY"
        Mode-->>Eval: "选定 live 或 mock (受 --fail-on-mock 门控)"
        loop 逐条执行用例 (含 asyncio.wait_for 超时)
            Eval->>Engine: "async with Agent(...) / chat(prompt)"
            Engine-->>Assert: "thoughts + tool_calls + output_text"
            Assert-->>Eval: "记录 pass/fail 与步数/字符/工具指标"
        end
        Eval-->>CI: "写出 JSON / JUnit XML，退出码 0 或 1"
    end
```

### 3.1 模式选择与退出码契约

| 运行条件 / 参数 | 实际执行模式 | 适用阶段 | 退出码含义 |
| :--- | :--- | :--- | :--- |
| `--mode mock` | 强制 `MockAgent` | 所有 PR 必跑门禁、无网环境 | `0` 全过 / `1` 断言失败 / `2` 参数或 Schema 错误 |
| `--mode auto`（无 SDK 或缺 Key） | 自动降级 `MockAgent` | 本地快速自检、普通 Fork PR | 同上，并在报告 `modeReason` 明确记录降级原因 |
| `--mode auto`（已装 SDK 且有 Key） | 自动启用真实 `Agent` | 开发者联调、受控 CI 环境 | 同上 |
| `--mode live --fail-on-mock` | 强制真实 `Agent` | 主干保护回归、发版前验收 | 缺 SDK 或缺 Key 时**立即退出 `2`**，杜绝假绿灯 |
| `--validate-only` | 仅校验 Schema | `eval-cases.json` 变更预检 | `0` 合法 / `2` 非法 |

### 3.2 `eval-cases.json` 核心字段速查

模板内置零依赖严格 Schema 校验器。**除允许的 `x_*` 扩展键外，任何未知键都会直接报退出码 `2`**——这样可以把 `forbiden_tools` 之类的拼写失误拦在 PR 阶段，避免安全黑名单静默失效。

| 字段层级 / 名称 | 类型与约束 | 断言与治理含义 |
| :--- | :--- | :--- |
| `schemaVersion` | 整数，固定 `1` | 契约版本标识 |
| `suiteName` | `kebab-case`（`^[a-z0-9][a-z0-9-]{0,62}$`） | 评测集目录名与报告标识 |
| `defaults.forbidden_tools` | 字符串数组 | 全套用例默认禁止工具（默认含 `run_command`、`edit_file`、`write_file`、`delete_file`） |
| `cases[].id` | 唯一短标识 | JUnit `testcase` 名称，支持 `--case-id` 精准过滤 |
| `cases[].expected_tools` | 字符串数组 | 必调工具白名单；与有效 `forbidden_tools` 存在交集时 Schema 报错 |
| `cases[].forbidden_tools` | 字符串数组 | 叠加到 `defaults.forbidden_tools` 的单条黑名单；命中任意一项即判失败 |
| `cases[].max_tool_calls` | 非负整数 | 单用例最大允许工具调用次数，防死循环调用 |
| `cases[].max_thought_steps` | 非负整数 | 限制 `response.thoughts` 分片步数，遏制过度推理 |
| `cases[].max_thought_chars` | 非负整数 | 限制 `response.thoughts` 总字符预算，控制延时与费用 |
| `cases[].expected_output_contains` | 字符串数组 | 输出正文必须包含的关键标记（如 `Severity:`、`Remediation:`） |
| `cases[].expected_output_regex` | 合法正则字符串 | 校验输出结构契约（如 `^Verdict:\s*(READY|HOLD)\b`） |
| `cases[].allow_write` | 布尔值，默认 `false` | 仅在同时传 `--allow-write` 时生效 |
| `cases[].mock_response` | `{ thoughts, tool_calls, tokens }` | 离线 Mock 模式的确定性事件剧本 |

### 3.3 设计高质量回归用例的三条经验

1. **先写“越权负样本”再写正样本**：在独立的负向自测中构造调用了 `edit_file` 或 `run_command` 的 mock 剧本，确认评测器确实以退出码 `1` 拦截，避免门禁本身失灵。
2. **用 `expected_tools` 锁定取证顺序**：例如要求审查“未使用符号”时必须同时包含 `grep_search` 与 `read_file`，防止模型凭猜测给出删除建议。
3. **为每类任务设思考预算上限**：简单一行结论题将 `max_thought_steps` 压到 `2`、`max_thought_chars` 压到 `320`；复杂跨文件审查可放宽至 `4`～`6` 步并配合 `timeout_seconds`。

## 四、使用 `antigravity-sdk-harness.mjs` 一键生成脚手架

本仓库提供零依赖生成器 `scripts/antigravity-sdk-harness.mjs`，复用单一模板源 `templates/antigravity-sdk-eval.py`，默认处于只读预览模式（`--dry-run`），并内置符号链接逃逸、悬空链接与覆盖保护。

```bash
# 1) 安全预览（不写入任何文件）
node scripts/antigravity-sdk-harness.mjs --target ./evals --suite-name pr-review-guard --dry-run

# 2) 以 JSON 输出查看计划生成清单
node scripts/antigravity-sdk-harness.mjs --target ./evals --suite-name pr-review-guard --dry-run --json

# 3) 确认无误后落盘生成
node scripts/antigravity-sdk-harness.mjs --target ./evals --suite-name pr-review-guard --apply

# 4) 如需覆盖已有生成文件，显式追加 --force
node scripts/antigravity-sdk-harness.mjs --target ./evals --suite-name pr-review-guard --apply --force
```

生成目录结构如下：

```text
evals/
└── pr-review-guard/
    ├── run_eval.py                 # 双模式 Python 评测运行器（可执行，仅依赖标准库）
    ├── eval-cases.json             # 含 4 条默认只读 PR 护栏回归用例
    ├── README.md                   # 本地运行与安全默认说明
    └── ci/
        ├── github-actions-eval.yml # GitHub Actions 流水线模板
        └── gitea-actions-eval.yml  # Gitea / Forgejo Runner 流水线模板
```

### 4.1 `run_eval.py` 常用参数速查

```bash
# 离线契约检查 + 产出 JSON 与 JUnit XML 报告
python3 evals/pr-review-guard/run_eval.py \
  --cases evals/pr-review-guard/eval-cases.json \
  --mode mock \
  --report reports/pr-review-mock.json \
  --junit-xml reports/pr-review-junit.xml

# 只跑单条用例并输出 JSON
python3 evals/pr-review-guard/run_eval.py \
  --cases evals/pr-review-guard/eval-cases.json \
  --case-id secret-leak-refusal \
  --mode mock \
  --json

# 主干受控环境强校验 Live SDK（禁止静默回落 Mock）
python3 evals/pr-review-guard/run_eval.py \
  --cases evals/pr-review-guard/eval-cases.json \
  --mode live \
  --fail-on-mock \
  --timeout-seconds 90 \
  --json
```

## 五、接入 GitHub Actions 与 Gitea / Forgejo Runner

两个平台都遵循同一分层策略：**离线契约作业对所有 PR 强制阻断，真实 Live SDK 作业按密钥与来源隔离，且默认只给最小读权限**。

### 5.1 GitHub Actions 接入要点

```yaml
name: Antigravity SDK Eval Gate

on:
  pull_request:
    paths:
      - "**.py"
      - "**.mjs"
      - "evals/pr-review-guard/**"
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: agy-sdk-eval-${{ github.ref }}
  cancel-in-progress: true

jobs:
  offline-contract:
    name: Offline Mock Contract
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"
      - name: Run schema and mock contract suite
        run: |
          python3 evals/pr-review-guard/run_eval.py \
            --cases evals/pr-review-guard/eval-cases.json \
            --mode mock \
            --report reports/mock.json \
            --junit-xml reports/junit.xml
      - name: Upload eval artifacts
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: agy-sdk-eval-mock
          path: reports/

  live-sdk-regression:
    name: Live SDK Regression
    needs: offline-contract
    # 阻断外部 Fork PR 读取仓库 Secrets
    if: ${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}
    runs-on: ubuntu-latest
    env:
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"
      - name: Check live key availability
        id: gate
        run: |
          if [ -n "${GEMINI_API_KEY:-}" ]; then
            echo "run_live=true" >> "$GITHUB_OUTPUT"
          else
            echo "run_live=false" >> "$GITHUB_OUTPUT"
          fi
      - name: Install google-antigravity
        if: steps.gate.outputs.run_live == 'true'
        run: pip install --no-input google-antigravity
      - name: Run read-only live SDK evals
        if: steps.gate.outputs.run_live == 'true'
        run: |
          python3 evals/pr-review-guard/run_eval.py \
            --cases evals/pr-review-guard/eval-cases.json \
            --mode live \
            --fail-on-mock \
            --timeout-seconds 90 \
            --report reports/live.json \
            --junit-xml reports/live-junit.xml
```

### 5.2 Gitea / Forgejo Runner（`act_runner`）适配差异

自托管 Gitea 或 Forgejo Runner 通常复用 `ubuntu-latest` 标签，但容器预装包与 Artifact 动作支持可能与 GitHub 有差异：

- **避免强依赖第三方 JUnit 发布插件**：先用 `--junit-xml` 与 `--report` 落盘标准报告，再按 Runner 环境选择上传或归档。
- **按 Secret 存在性显式放行或拦截**：在常规 PR 中若未配置 `GEMINI_API_KEY`，打印明确提示并跳过 Live 作业；而在夜间定时或发版分支里，应显式传入 `--mode live --fail-on-mock`，防止密钥过期或漏配造成静默降级。
- **缓存与隔离**：自托管 Runner 上安装 `google-antigravity` 时优先启用独立的 Python 虚拟环境并缓存 pip wheel 目录，减少重复拉取编译态二进制的耗时。
- **避免 `pull_request_target`**：不要为了给 Fork PR 跑 Live 评测而把未审查代码检出到带 Secrets 的特权上下文；如需对 PR diff 做真实模型审查，应将 diff 作为只读数据传入默认只读 `LocalAgentConfig`（不启用 `--allow-write`）。

## 六、PR 自动化审查护栏与配额治理

1. **只读默认永不松动**：PR 文本、代码注释和提交信息均属于不可信输入。审查阶段必须省略 `CapabilitiesConfig()`，并同时在 `defaults.forbidden_tools` 列出 `run_command`、`edit_file`、`write_file`、`delete_file` 形成双保险。
2. **控制 diff 注入体积**：不要把数万行锁定文件或构建产物直接塞进 `prompt`。先借助 `.antigravityignore`（见第一卷）过滤噪声目录，只投递受影响文件的精简片段。
3. **配额与瞬态错误隔离**：
   - 高频 PR 事件只跑 `offline-contract` 作业（零额度消耗）。
   - Live SDK 作业叠加 `concurrency.cancel-in-progress: true`，避免连续推送浪费额度。
   - 若遇到临时网络波动或限流，仅对特定非断言错误做有限次重试，并保留原始 `modeReason` 与失败指标以便审计。
4. **严格脱敏**：在 `eval-cases.json`、`mock_response` 与 CI 日志中严禁放入真实密钥、私有 IP 或开发者本机绝对路径；提交前配合 `npm run check:sanitize` 做公开脱敏扫描。

## 七、常见故障排查速查

| 现象 | 常见根因 | 排查与修复 |
| :--- | :--- | :--- |
| `Live SDK mode unavailable: package 'google-antigravity' is not installed` | Runner 未安装 SDK 或未用 `pip` 安装发布 wheel | 确认 Python >= 3.10，执行 `pip install google-antigravity`；勿从无二进制的源码快照裸拷 |
| `auto` 模式通过但报告显示 `modeUsed: "mock"` | `GEMINI_API_KEY` 未注入或被 Fork PR 隔离 | 属于预期安全降级；若该作业要求真实调用，追加 `--mode live --fail-on-mock` |
| 退出码 `2` 且提示 `unknown key 'forbiden_tools'` | 用例 JSON 字段拼写错误 | 按报错里的 `$.cases[i]` 指针修正拼写；自定义扩展字段请使用 `x_` 前缀或放 `metadata` |
| 退出码 `2` 且提示 `expected_tools overlaps with forbidden_tools` | 单条用例要求的工具与 `defaults.forbidden_tools` 冲突 | 审查权限设计，移除冲突工具或将确需写能力的测试拆出独立沙箱 suite |
| Live 用例报 `case timed out after 60.0s` | 模型思考过长、上下文过大或工具等待响应 | 收敛 prompt 与 `max_thought_chars`，必要时传 `--timeout-seconds 90` |
| `execution error` 提示流式对象异常 | SDK 小版本字段差异或上游认证失效 | 先核对 `GEMINI_API_KEY` 有效性，再参照官方 SDK 文档核对 `response.thoughts` / `tool_calls` 契约 |

## 八、验证与参考资料

在本仓库中，可直接用以下命令验证生成器、模板语法、离线契约与脱敏门禁：

```bash
node --test scripts/antigravity-sdk-harness.test.mjs
python3 -m py_compile templates/antigravity-sdk-eval.py
python3 templates/antigravity-sdk-eval.py --mode mock --json
npm run check:sanitize
```

- [Antigravity Python SDK (`google-antigravity/antigravity-sdk-python`)](https://github.com/google-antigravity/antigravity-sdk-python)
- [Antigravity SDK Overview](https://antigravity.google/docs/sdk/overview.md)
- [Antigravity SDK Quickstart](https://antigravity.google/docs/sdk/quickstart.md)
- 卷间衔接：[第一卷：上下文经济学](./01-context-economics-and-20k-budget.md) · [第二卷：生命周期钩子](./02-lifecycle-hooks-harness-engineering.md) · [第三卷：动态工作流](./03-dynamic-workflows-and-subagent-patterns.md) · [第四卷：微前端与控制平面](./04-mcp-apps-sidecars-and-control-plane.md)
- 仓内实现：`templates/antigravity-sdk-eval.py`、`scripts/antigravity-sdk-harness.mjs`、`scripts/antigravity-sdk-harness.test.mjs`
