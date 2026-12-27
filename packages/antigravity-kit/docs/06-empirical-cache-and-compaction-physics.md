# Antigravity 轨迹缓存物理学与压缩法医手册：KV 命中率、TTL 悬崖、O(N²) 降维与失忆重读根治

> **适用范围**：AI 工程平台团队、多代理工作流维护者及重度 Antigravity 用户。本文所有统计规律与示例路径均已 **100% 脱敏**（使用 `<repoRoot>`、`/home/runner/`、`/workspace/` 与合成队列统计），配套零依赖流式取证引擎 `scripts/antigravity-trajectory.mjs` 直接落地。

前五卷分别建立了上下文预算、生命周期钩子、动态工作流、控制平面与无头 CI 回归护栏。但上线运行数周后，团队往往会遇到更隐蔽的成本黑洞：**为什么规则文件已经瘦身到 20K Tokens 以下，配额依然燃烧得飞快？为什么长会话越往后越“健忘”，甚至刚压缩完就狂读同一批文件？**

答案藏在**轨迹缓存物理学（Trajectory Cache Physics）**里。本文结合脱敏实证规律、数学公式与 `scripts/antigravity-trajectory.mjs` 的四维法医归因模型，拆解真正吃掉配额的四大物理机制与工程处方。

```mermaid
flowchart TD
    subgraph LOG["会话轨迹输入层 (JSONL 流式读取)"]
        T["transcript.jsonl / 通用轨迹日志"]
    end
    subgraph ENGINE["antigravity-trajectory.mjs (O(1) 恒定低内存 < 30MB)"]
        RL["node:readline 逐行流式解析 + 损坏行容错"]
        M["加权 KV 缓存命中率 & 模型分账"]
        D1["① modelSwitchBusts (切模型重建)"]
        D2["② idleTtlBusts (5 分钟 TTL 悬崖)"]
        D3["③ postCompactionDuplicateReads (压缩失忆重读)"]
        D4["④ largeToolOutputs20Kb (大输出 3 步压缩关联)"]
        SP["自愈重试螺旋 + Top 5 Token 尖峰步"]
        T --> RL --> M
        RL --> D1
        RL --> D2
        RL --> D3
        RL --> D4
        RL --> SP
    end
    subgraph FIX["可执行治理处方 (对齐第一至五卷)"]
        H["hooks.json (grouped camelCase)"]
        IG[".antigravityignore (噪声目录隔离)"]
        WF["run_workflow (O(N^2) -> O(N) 并行降维)"]
        OP["会话纪律 (固定主模型 + 连续批处理)"]
    end
    D1 --> OP
    D2 --> OP
    D3 --> H
    D4 --> H
    D4 --> IG
    SP --> WF
```

---

## 1. 前缀 KV 缓存与加权命中率数学

### 1.1 为什么“单步平均命中率”会撒谎（辛普森悖论）

现代大模型服务普遍采用**前缀 KV 缓存（Prefix KV Cache）**：只要本次请求从第 0 个 Token 开始与缓存快照逐 Token 完全一致，已计算的注意力键值对即可复用，输入单价通常可降至未命中单价的 10% 左右（折扣系数 $\alpha \approx 0.1$）。

在 Antigravity `transcript.jsonl`（与 Anthropic 兼容计费语义）中，`input_tokens` 与 `cache_read_tokens` 为**累加式（additive）**，单步 $t$ 的真实提示总量与加权命中率定义如下：

$$
P_t = I_t^{\text{uncached}} + I_t^{\text{cache\_read}} + I_t^{\text{cache\_write}}
$$

$$
H_{\text{weighted}} = \frac{\sum_{t=1}^{N} I_t^{\text{cache\_read}}}{\sum_{t=1}^{N} P_t} \times 100\%, \qquad H_{\text{naive}} = \frac{1}{N} \sum_{t=1}^{N} \frac{I_t^{\text{cache\_read}}}{P_t} \times 100\%
$$

> **反直觉案例**：若第 0 步冷启动 $P_0 = 2{,}000$（命中 0%），第 1 步热前缀 $P_1 = 100{,}000$（命中 95%）：
> - 朴素均值 $H_{\text{naive}} = (0\% + 95\%) / 2 = \mathbf{47.5\%}$（严重误判）；
> - 加权命中率 $H_{\text{weighted}} = 95{,}000 / 102{,}000 = \mathbf{93.14\%}$（真实账单占比）。

### 1.2 有效账单成本模型

设未命中输入单价为 1，缓存读取折扣为 $\alpha$（典型 $0.1$），缓存重建/写入系数为 $\beta$（典型 $1.0\text{–}1.25$），则整条轨迹的归一化输入成本为：

$$
C_{\text{eff}} = \sum_{t=1}^{N} \left( \beta \cdot I_t^{\text{uncached}} + \alpha \cdot I_t^{\text{cache\_read}} \right) = P_{\text{total}} \cdot \Big[ \beta (1 - h) + \alpha h \Big]
$$

当 $\alpha = 0.1, \beta = 1.0$ 时，**加权命中率 $h$ 从 90% 跌到 40%，输入成本不是多 50%，而是从 $0.19 P$ 暴涨到 $0.64 P$（整整 3.37 倍）！** `antigravity-trajectory.mjs` 同时支持 Antigravity/Anthropic 的 `additive` 语义与 OpenAI 风格的 `inclusive`（`prompt_tokens` 已包含 `cached_tokens`）自动识别，避免混算失真。

---

## 2. 为什么单步 ≥ 20KB 输出会让 3 步内压缩概率翻 2.4 倍

### 2.1 UTF-8 字节与 Token 密度：先踩碎“字符数”幻觉

大量钩子与分析器误用 JavaScript 的 `str.length` 衡量输出大小，但 **中文、日文与符号的 UTF-8 字节数是字符数的 3 倍**。一段仅 `7,000` 字符的中文编译报错或 JSON 堆栈，真实 UTF-8 体积已达 `21,000 Bytes`（超过 `20 KiB = 20,480 Bytes`）。因此法医引擎强制使用 `Buffer.byteLength(payload, 'utf8')` 做精确计量。

| 输出体积分档 (UTF-8 Bytes) | 估算新增 Token 量 (ASCII / 中文) | 脱敏队列 3 步内触发压缩相对倍率 | 主导风险机制 |
| :--- | :--- | :--- | :--- |
| `< 4 KB` | ~0.8K / ~1.8K | `1.0x`（基线） | 稳态前缀增量 |
| `4 KB – 20 KB` | ~1K–5K / ~2K–9K | `1.3x` | 局部噪声堆积 |
| **`20 KB – 64 KB`** | **~5K–16K / ~9K–28K** | **`2.4x`（陡峭拐点）** | **余量击穿 + 连锁重试放大** |
| `> 64 KB` | `> 16K` / `> 28K` | `3.5x+` | 瞬时挤爆窗口、迫发硬截断 |

> 注：以上倍率基于脱敏历史合成样本分布建模，用于解释风险拐点；实际轨迹请以 `antigravity-trajectory.mjs` 计算的当前会话实测 `compactionLiftMultiplier` 为准。

### 2.2 压缩概率跳变的数学根因：双重放大效应

设上下文压缩触发阈值为 $B_{\text{comp}}$，当前前缀已占 $C_t$，剩余安全余量为 $H_t = B_{\text{comp}} - C_t$。一次体积为 $\Delta_t \ge 20\text{ KB}$ 的工具输出并非只消耗一次空间，而是产生**三重连锁放大**：

1. **余量瞬时塌缩**：若单步跳增占典型余量的 $30\%\text{–}60\%$，仅需一次跨阈值即可立即迫发压缩；
2. **后续 3 步常驻重发**：大输出滞留在对话前缀中，使 $t+1, t+2, t+3$ 的推理上下文基线永久上移；
3. **排障追读诱导**：20KB 以上的报错日志/全量 `diff`/构建清单往往迫使模型继续调用 `read_file` 或重跑测试，产生二阶膨胀 $\Delta_{t+1} + \Delta_{t+2}$。

因此 3 步观察窗口（$k = 3$）内的总增量满足：

$$
P\big(C_t + \Delta_t + \Delta_{t+1} + \Delta_{t+2} \ge B_{\text{comp}} \mid \Delta_t \ge 20\text{ KB}\big) \approx 2.4 \times P\big(\text{compaction}_{t..t+3} \mid \Delta_t < 20\text{ KB}\big)
$$

```mermaid
xychart-beta
    title "脱敏样本：单步工具输出体积与 3 步内压缩相对概率倍率"
    x-axis ["<4KB", "4-12KB", "12-20KB", "20-40KB", "40-64KB", ">64KB"]
    y-axis "相对压缩倍率 (基线=1.0x)" 0 --> 4
    bar [1.0, 1.2, 1.4, 2.4, 2.9, 3.6]
    line [1.0, 1.2, 1.4, 2.4, 2.9, 3.6]
```

**工程推论**：与其等上下文逼近红线再被动压缩，不如在 `PreToolUse` / `PostToolUse` 处把单步输出硬压到 **≤ 16KB（理想 ≤ 4KB 摘要）**，从源头切断 2.4x 的压缩放大器。

---

## 3. 为什么 5 分钟空闲与中途切模型是头号隐形配额杀手

许多团队把配额焦虑全部归咎于“规则太长”或“输出太啰嗦”，却忽略了**两个几乎不留痕迹的缓存归零动作**：

### 3.1 Ephemeral KV Cache 的 5 分钟 TTL 悬崖

云端推理集群的临时前缀 KV 缓存通常遵循 **5 分钟（$T_{\text{TTL}} = 300\text{ s}$）空闲淘汰策略**。它不是平滑衰减，而是**阶跃悬崖**：

$$
P_{\text{hit}}(\Delta t) = P_0 \cdot \mathbb{I}(\Delta t < 300\text{ s})
$$

- 间隔 `4m59s`：整段 `120K` 前缀以 `~0.1x` 折扣秒回；
- 间隔 `5m00s`（泡杯咖啡、切去回消息）：整段 `120K` 前缀瞬间蒸发，下一回合必须以 **`1.0x` 全价重新预填充**！

> **算一笔直白账**：在一条 `120K` Tokens 前缀的长会话里，仅发生 **6 次** 超过 5 分钟的停顿或切模型，就会额外烧掉 $6 \times 120{,}000 = 720{,}000$ 未命中输入 Tokens（等同于热前缀稳态下 **60 个回合** 的输入成本）。

### 3.2 中途切换模型：Tokenizer 与权重空间的双重击穿

KV 缓存矩阵是**严格绑定特定模型权重与分词器（Tokenizer）**的。只要在主会话里把下拉框从 `Model A` 切到 `Model B`，哪怕 1 秒内完成、系统提示词一个字没改，既有 KV 快照也 **100% 物理作废**：

```mermaid
sequenceDiagram
    participant U as 用户/调度器
    participant A as Model A (主模型)
    participant KV as 共享前缀 KV 缓存
    participant B as Model B (轻量/备用模型)

    U->>A: Turn 1-8 (120K 前缀, 连续交互 < 5m)
    A->>KV: ✅ 命中 92% (稳态低成本)
    Note over U,KV: ⚠️ 场景一：空闲 5m01s
    U->>A: Turn 9 (TTL 到期)
    A->>KV: ❌ 0% 命中 (120K 全价重建!)
    Note over U,B: ⚠️ 场景二：主会话中途切模型
    U->>B: Turn 10 (改选 Model B)
    B->>KV: ❌ 物理隔离, 0% 命中 (再次 120K 全价重建!)
```

> **重要排障细节**：`antigravity-trajectory.mjs` 计算空闲间隔时，只比较**连续可缓存 LLM 回合（如 `PLANNER_RESPONSE`）之间的时间戳差**，而不是简单比对相邻行。即使中间插入了一条 `USER_INPUT`，只要它距上次模型推理已过去 `>= 300s`，引擎仍能精准抓出 TTL 击穿。

**黄金纪律**：
1. **单会话锁死一个主模型**，切勿为了“省一点小活”在主线程里反复来回切模型；
2. 异构模型分工（如轻量筛查、并行审计）一律下放至**隔离的子代理或 `run_workflow`**，保留主线程热前缀纹丝不动；
3. 预计离开键盘超过 5 分钟前，先让代理把进展落盘或收束当前批次，避免回来带着 150K 冷前缀硬撞悬崖。

---

## 4. 为什么 `run_workflow` 能把 $O(N^2)$ 轨迹重发降维成 $O(N)$

### 4.1 闭式求和证明：单线程滚雪球 vs 并行切片隔离

假设一个调研/排查任务需要审查 $N$ 个模块（或连续跑 $N$ 轮工具调用），基础系统前缀为 $P_0$，每轮工具交互平均增加 $k$ Tokens 的上下文，汇总报告每项仅占 $s$ Tokens（通常 $s \ll k$，例如 $k = 4{,}000, s = 200$）。

**路径 A：单线程巨石对话（每轮必须重发全部历史轨迹）**

$$
\text{TotalInput}_{\text{mono}} = \sum_{i=1}^{N} (P_0 + i \cdot k) = N P_0 + k \cdot \frac{N(N+1)}{2} = \mathbf{O(N^2)}
$$

**路径 B：`run_workflow` 扇出隔离（每个工作切片只看 $P_0 + k$，主线程只收 $s$）**

$$
\text{TotalInput}_{\text{wf}} = \sum_{i=1}^{N} (P_0 + k) + \left(P_0 + N \cdot s\right) = (N+1) P_0 + N(k + s) = \mathbf{O(N)}
$$

以 $P_0 = 15{,}000, k = 4{,}000, s = 200$ 代入对比（**还未计入单线程超限后触发压缩重读的二阶罚款**）：

| 迭代步数 $N$ | 单线程总输入 $\text{TotalInput}_{\text{mono}}$ | `run_workflow` 总输入 $\text{TotalInput}_{\text{wf}}$ | 体积压缩比 | 主线程是否触顶压缩 |
| :---: | :---: | :---: | :---: | :---: |
| `10` | `370K` | `207K` | `1.8x` | 否 |
| `20` | `1,140K` | `399K` | `2.9x` | 临界 |
| `40` | `3,880K` | `783K` | **`5.0x`** | 多次硬压缩 |
| `80` | `14,160K` | `1,551K` | **`9.1x`** | 灾难性失忆循环 |

即便单线程拥有 90% 的理想 KV 缓存命中，二次项 $k N^2 / 2$ 仍会在 $N \ge 25$ 后迅速推高绝对成本并不断撞上压缩边界，间接诱发 TTL 与失忆重读双重灾难。

### 4.2 可直接落地的 Python `run_workflow` 降维模板

配合第三卷的 `await trajectory(...)` 与 `await parallel(...)` 原语，可在零重跑历史命令的前提下完成 $O(N)$ 隔离排障：

```python
from workflow import agent, parallel, phase, trajectory

async def main():
    with phase("slice-failures"):
        # 零重跑提取最近工具步骤尾部切片，避免把完整大日志塞回主上下文
        recent = await trajectory(tools=["run_command"], last=15)
        slices = [
            {"id": f"s{i}", "excerpt": str(step)[-4000:]}
            for i, step in enumerate(recent)
        ]

    with phase("isolated-triage"):
        # 每个子代理只承担 O(1) 局部切片，返回紧凑 JSON 结论
        findings = await parallel(
            agent(
                f"Only return JSON {{id, root_cause, target_file}} for slice {s['id']}:\n{s['excerpt']}",
                model="flash",
            )
            for s in slices
        )

    return {"findings": findings, "complexity": "O(N) isolated fan-out"}
```

---

## 5. 用“压缩前文件足迹摘要”根治 99% 的压缩后失忆重读

### 5.1 失忆重读死亡循环（Compaction Amnesia Loop）

上下文压缩器擅长保留宏观意图，却经常丢失**精确路径、行号区间与已核实的否定结论**。于是典型现场会出现以下恶性循环：

1. 压缩前已逐个读完 `src/a.mjs`、`src/b.mjs`、`src/c.mjs`；
2. 某步大输出触发 `CHECKPOINT` 截断，模型记忆只剩“刚才改了核心模块”；
3. 压缩后第一步，模型恐慌性重新 `read_file` 这 3 个文件（**产生 `postCompactionDuplicateReads`**）；
4. 这批重复大读取再次推爆余量，很快触发下一次压缩……

### 5.2 文件足迹摘要规范（≤ 600 Tokens）

根治思路极其朴素：在压缩发生前（或通过低开销 `PreInvocation` 钩子增量维护本地状态文件），为当前会话维护一份**≤ 600 Tokens 的确定性文件足迹表**，压缩后优先注入它而非重读原文：

```markdown
## File Footprint Digest (epoch=2, <= 600 tokens)
- [MOD] src/router.mjs:L42-L98 — switched idle gap check to cacheable LLM turns
- [RO]  src/schema.mjs:L1-L65 — additive token accounting confirmed
- [RO]  tests/cache.test.mjs:L1-L210 — 3-step lookahead assertions verified
- [DEAD-END] Do NOT re-read dist/ or coverage/ (excluded via .antigravityignore)
```

> **为什么能压掉约 99% 的无效重读？** 因为 99% 的压缩后 `read_file` 并非“需要重新理解某行细节”，而是模型不确定“我到底看没看过、改动落在哪一段、哪个假设已被证伪”。把文件状态从“散文记忆”升级为“结构化足迹哈希表”，既保留 100% 确定性锚点，又仅占 ~150–600 Tokens。

### 5.3 对齐第二卷的 `hooks.json` 蓝图（严格 `camelCase` 分组结构）

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "run_command",
        "hooks": [
          { "type": "command", "command": "node scripts/slim-command-hook.mjs", "timeout": 5 }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "run_command|read_file",
        "hooks": [
          { "type": "command", "command": "node scripts/truncate-result-hook.mjs --max-bytes 16384", "timeout": 5 }
        ]
      }
    ],
    "PreInvocation": [
      {
        "hooks": [
          { "type": "command", "command": "node scripts/inject-file-footprint-hook.mjs --max-tokens 600", "timeout": 5 }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "node scripts/stop-retry-guard-hook.mjs --max-continuations 2", "timeout": 10 }
        ]
      }
    ]
  }
}
```

配套 `.antigravityignore` 基线（阻止代理误扫构建产物与日志）：

```gitignore
node_modules/
dist/
build/
coverage/
*.log
*-lock.*
**/*.jsonl
```

---

## 6. 自愈重试螺旋检测与法医引擎实战速查

### 6.1 为什么“相邻行报错检查”抓不到真正的死循环

真实的智能体死循环几乎从不表现为 `ERROR -> ERROR -> ERROR` 紧邻三行，而是：

`PLANNER_RESPONSE(改一行)` → `GENERIC(exit 1)` → `PLANNER_RESPONSE(再猜一次)` → `GENERIC(exit 1)` → `PLANNER_RESPONSE(又猜一次)` → `GENERIC(exit 1)`

`scripts/antigravity-trajectory.mjs` 采用**跨规划步持续状态机**：只要未出现工具成功回执或新 `USER_INPUT`，连续失败即累积在同一条 `activeSpiral` 上并计入期间 `PLANNER_RESPONSE` 消耗的 Tokens；一旦达到阈值（默认 `>= 3` 次），立即输出 `{ startStep, endStep, count, toolName, signature, estimatedTokensBurned }`。

### 6.2 零依赖流式取证：百 MB 级 JSONL 恒定低内存 `< 30MB`

引擎内部严格禁用全量读盘（零 `readFileSync`、零历史行数组缓冲），全部指标通过以下 `O(1)` 结构单遍流式完成：

- **行级解码**：`createReadStream(..., { highWaterMark: 64KB })` + `readline.createInterface({ crlfDelay: Infinity })`，支持跳过 BOM、空行与截断/非对象损坏行；
- **滑动观察窗**：仅保留待到期的 `pendingLargeWatchers`（上限 64 条）与 `pendingBaselineWatchers`（上限 128 条）跟踪 `lookaheadSteps=3` 压缩关联；
- **文件足迹哈希**：用 `sha256` 前 16 hex 字符 + `epoch` 编号追踪压缩前后重读，压缩边界切换时**零集合拷贝**；
- **有界采样与 Top-K**：各维归因仅保留前 `maxSamples`（默认 25）条脱敏样本与 `Top 5` 尖峰步，计数与 Tokens 总量保持精确无界累计。

### 6.3 CLI 命令与退出码速查

```bash
# 1. 生成可读法医报告（默认自动脱敏个人主目录路径）
node scripts/antigravity-trajectory.mjs /workspace/logs/transcript.jsonl

# 2. 导出机器可读 JSON（含四维归因、重试螺旋、Top 5 尖峰与 hooks/ignore/workflow 处方）
node scripts/antigravity-trajectory.mjs /workspace/logs/transcript.jsonl --json

# 3. CI 严格门禁模式（发现切模型/TTL悬崖/失忆重读/大输出压缩关联/死循环/低命中率时退出码 2）
node scripts/antigravity-trajectory.mjs /workspace/logs/transcript.jsonl --strict --json

# 4. 自定义阈值：4 分钟 TTL、16KB 大输出、5 步压缩窗口、Top 10 尖峰、2 次即报警
node scripts/antigravity-trajectory.mjs /workspace/logs/transcript.jsonl \
  --idle-ttl-minutes 4 --large-bytes 16384 --lookahead 5 --top 10 --retry-threshold 2
```

| 退出码 | 含义 | CI / 团队处置动作 |
| :---: | :--- | :--- |
| `0` | 轨迹健康（或未开启 `--strict`） | 正常归档基线命中率趋势 |
| `1` | 参数错误、文件缺失或 IO 异常 | 修正命令路径或权限 |
| `2` | `--strict` 检测到严重缓存击穿或重试螺旋 | 按报告 `prescriptions` 补齐钩子、忽略规则或切入 `run_workflow` |

### 6.4 诊断症状 → 根治处方速查矩阵

| 报告异常字段 | 物理病灶 | 一键处方 |
| :--- | :--- | :--- |
| `modelSwitchBusts.count > 0` | 中途切模型导致 KV 空间失效 | 锁死会话主模型；子任务改走隔离代理/`run_workflow` |
| `idleTtlBusts.count > 0` | 超过 5 分钟空闲触发 TTL 悬崖 | 连续批处理提问；长歇前落盘交接摘要 |
| `postCompactionDuplicateReads.count > 0` | 压缩丢路径导致失忆重读 | 上线 `PreInvocation` ≤600 Token 文件足迹摘要钩子 |
| `largeToolOutputs20Kb.followedByCompactionInWindow > 0` | ≥20KB 大输出引爆 3 步压缩 | 开启 `PreToolUse` 命令降噪、`PostToolUse` 截断与 `.antigravityignore` |
| `retrySpirals.count > 0` | 盲猜修复陷入自愈重试螺旋 | 启用 `Stop` 钩子（带 `continuationActive` 防死循环），切回 `run_workflow` |
| `weightedCacheHitPct < 60%` | 前缀剧烈抖动、$O(N^2)$ 重发 | 排查 Top 5 尖峰步 `likelyCause`，将大循环拆为并行切片 |

### 6.5 上线前 5 项自检清单

- [ ] 主会话已固定唯一默认模型，避免手动频繁切换下拉框。
- [ ] 已运行 `node scripts/antigravity-trajectory.mjs <log> --json` 获取基线加权命中率与四维归因。
- [ ] 单步工具输出超过 20KB（按 UTF-8 字节计）的常见命令已挂上 `PreToolUse` 降噪或 `PostToolUse` 截断。
- [ ] 压缩后高频重复读取的仓库目录已纳入 `.antigravityignore` 或由文件足迹摘要接管。
- [ ] 超过 15 步的并行排查/批处理任务已迁移至 `run_workflow`，把 $O(N^2)$ 轨迹重发压回 $O(N)$。
