---
name: agy-context-hygiene
description: >-
  Audits and shrinks bloated `GEMINI.md`, `AGENTS.md`, and workspace rule files
  while structuring progressive disclosure, `.agents/skills.json` team sharing,
  `.antigravityignore` noise isolation, and tiered model routing. Use when rules
  are silently truncated or demoted to pointers, context usage balloons, or
  setting up shared repo customization layouts.
---

# Antigravity Context Hygiene & Progressive Disclosure

Keep always-on instructions crisp so critical guardrails never get silently truncated or demoted to file-path pointers.

## 1. Hard Watermarks & Silent Demotion

- **Per-file cap — `24,000` Bytes**: Measured in UTF-8 after expanding `@[label](path)` includes; overflow is truncated on line boundaries.
- **Aggregate rules pool — `20,000` Tokens (`defaultRulesBudget`)**: Shared by `GEMINI.md`, `AGENTS.md`, `always_on` rules, and global rules (separate from Skills, Workflows, Subagents, and MCP budgets).
- **Silent degradation**: When total rules exceed `20,000` tokens, over-budget rules silently demote from inline text to file-path pointers. Builtin plugin rules are exempt and remain inlined.

## 2. Four-Layer Progressive Disclosure

| Layer | Location / Mechanism | Default Injection | Target Budget |
| :--- | :--- | :--- | :--- |
| Always-on | `GEMINI.md` / `AGENTS.md` | Full inline text | ≤ 12 KB/file; pool < 15,000 tokens |
| On-demand rules | `.agents/rules/*.md` (`trigger: model_decision`) | Model-selected on demand | ≤ `24,000` B/file |
| Skills | `skills/<name>/SKILL.md` + `references/` + `scripts/` | Only `name` + `description` | `SKILL.md` concise; bulk in `references/` |
| Noise isolation | `.antigravityignore` | Excludes from search/index | Strip `node_modules/`, `dist/`, binaries, logs |

## 3. Zero-Copy Sharing (`.agents/skills.json`) & Tiered Routing

Share team skills via VCS without copying folders into every repo using `.agents/skills.json` (also supported in `~/.gemini/config/skills.json`). Relative paths resolve against the directory containing the declaring `.agents/` dot-dir (falling back to the repo root when nothing exists there); `~/` and `/` are also supported. `include_only` and `exclude` use literal string matching (not regex/wildcards).

```json
{
  "inherits": [
    { "path": "~/shared/skills.json", "include_only": ["team-review"], "exclude": ["legacy-skill"] }
  ],
  "entries": [
    { "path": "tools/agents/skills" }
  ]
}
```

Pair context hygiene with `.antigravityignore` (exclude build outputs, caches, large weights/artifacts) and tiered model routing:
- **Tier 0**: Deterministic local scripts, linters, and bounded `read_file` ranges.
- **Tier 1/2**: Optional external read-only offload engine or `invoke_subagent(..., Model="flash"|"flash_lite")` for broad scans.
- **Tier 3**: Reserve the primary model for architecture, planning, root-cause synthesis, and final review.

## 4. Deduplication, Silent Self-Control & Write Gate

- Rules deduplicate by resolved path—avoid duplicating identical policies across multiple entry files.
- Under context pressure, silently tighten tool output (`slim-run` / line-ranged `read_file`) and delegate heavy reads to lighter tiers. **Never prompt users to manually run `/compact` or open a new session.**
- Pre-write rule gate: **< 80%** budget → append concisely; **80–95%** → zero net growth (merge/prune first); **≥ 95%** → move detail to `references/` or convert prose into unit tests/lints.

## 5. Reproducible Audit Commands

Prefer `agent-delivery` checks where available (`antigravity-ignore --check`, `doctor`, and `check_agent_context_budget` with `includeAntigravity: true` when supported), plus this zero-dependency local check:

```bash
node -e '
const fs = require("node:fs");
for (const p of process.argv.slice(1)) {
  if (!fs.existsSync(p)) continue;
  const buf = fs.readFileSync(p);
  const lines = buf.toString("utf8").split("\n").length;
  const flag = buf.length > 24000 ? "OVER_24KB" : buf.length > 16384 ? "WARN_16KB" : "OK";
  console.log(`${flag}\t${buf.length}B\t${lines}L\t${p}`);
}
' AGENTS.md GEMINI.md .agents/rules/*.md
```

Verify `.antigravityignore` covers `dist/`, `build/`, `node_modules/`, `__pycache__/`, `*.log`, and large binary assets.
