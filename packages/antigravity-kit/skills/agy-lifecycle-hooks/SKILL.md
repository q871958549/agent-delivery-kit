---
name: agy-lifecycle-hooks
description: >-
  Designs, writes, debugs, and audits Antigravity `hooks.json` lifecycle hooks
  across all six events using strict camelCase protojson contracts. Use when
  implementing command slimming via `PreToolUse.overwrite`, output redaction via
  `PostToolUse.overwriteResult`, `PreInvocation` debouncing, `Stop` verification
  gates, or zero-token `metadata.user_markdown` status notices.
---

# Antigravity Lifecycle Hooks (`hooks.json`)

Configure external command hooks in `.agents/hooks.json` or a plugin's `hooks.json`. Each top-level key is a named hook (`"enabled": false` disables it); multiple hooks merge and run sequentially.

## 1. Six Lifecycle Events

| Event | Fires When | Structure | Key Output Fields |
| :--- | :--- | :--- | :--- |
| `SessionStart` | Once per new session | Flat array | `injectSteps` |
| `PreToolUse` | Before a tool runs | Grouped (`matcher` regex + `hooks`) | `decision`, `reason`, `permissionOverrides`, `overwrite` |
| `PostToolUse` | After a tool finishes | Grouped (`matcher` regex + `hooks`) | `overwriteResult` |
| `PreInvocation` | Before **every** model call | Flat array | `injectSteps`, `terminationBehavior` |
| `PostInvocation` | After tool calls finish | Flat array | `injectSteps`, `terminationBehavior` (`"force_continue"`) |
| `Stop` | Loop attempts to stop | Flat array | `decision` (`"continue"`), `reason` |

Tool matchers match lowercased step names (`run_command`, `read_file`, `run_command|view_file`, `browser_.*`, `*`).

## 2. Runtime Contract & Environment

- Only `type: "command"` is supported; hooks execute **synchronously** and block the agent loop.
- Process `cwd` is the directory containing `hooks.json` (not the agent's `cwd` from stdin).
- Plugin hooks receive `PLUGIN_ROOT` and `PLUGIN_DATA` env vars (not substituted inside `command`; reference bundled scripts via relative paths like `./hooks/check.cjs`).
- Default `timeout` is `30` s; keep hot-path hooks at `5–10` s.

## 3. Strict camelCase Protojson Contract

Common stdin fields: `conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`, `cwd`.

- **`PreToolUse`**: `decision` (`"allow"|"deny"|"ask"|"force_ask"`), `reason`, `permissionOverrides`, `overwrite` (**shallow, top-level merge** into tool args—ideal for transparent command slimming).
- **`PostToolUse`**: `overwriteResult` (replaces output wholesale or blanks with `""` for redaction; stdin lacks original tool output, and the last matching hook wins).
- **`SessionStart` / `PreInvocation` / `PostInvocation`**: `injectSteps` entries:
  - `{"systemMessage": {"systemMessage": "...", "metadata": {"user_markdown": "..."}}}` — nested object required. Set `systemMessage: ""` with `metadata.user_markdown` to show a zero-token canary notice strictly to the user.
  - `{"userMessage": "..."}` (string); `{"errorMessage": {"userMessage": "..."}}` (requires `"terminationBehavior": "terminate"` to halt); avoid deprecated `ephemeralMessage`.
  - `PostInvocation` also allows `"terminationBehavior": "force_continue"`.
- **`Stop`**: Return `{"decision": "continue", "reason": "..."}` to enforce a deterministic disk-verification gate. **Always check `continuationActive` and `terminationReason`** (`NO_TOOL_CALL`, `MAX_INVOCATIONS`, `USER_CANCELED`, etc.) to prevent infinite loops.

## 4. Three High-Frequency Pitfalls

1. **`PreInvocation` runs before EVERY model call**: `invocationNum` is `0`-based (`0` at turn start, then `1`, `2`... after each tool round). Gate turn-level prompts on `invocationNum === 0`, and debounce threshold alerts in `artifactDirectoryPath/scratch/`.
2. **Unknown top-level keys silently drop output**: Keys such as `additionalContext` fail strict protojson decoding and fail-open with no injection.
3. **Fail-open vs fail-closed**: User and workspace hooks fail-open on non-zero exit, timeout, or invalid JSON. To block a tool call, **exit `0`** and print `{"decision": "deny", "reason": "..."}`. Organization-required `PreToolUse`, sandbox refusals, and MCP/SDK policy hooks remain fail-closed.

## 5. Offline Verification

Feed camelCase mock stdin, assert exit code `0`, valid JSON, and exact allowed keys (pair with `node --test`):

```bash
echo '{"hookEventName":"PreInvocation","conversationId":"c1","invocationNum":0,"initialNumSteps":1,"artifactDirectoryPath":"/tmp/art"}' | node ./hooks/your-hook.cjs
```

Full JSON templates, `overwrite` / `overwriteResult` recipes, `Stop` gate code, and `node --test` harness live in [hooks_cookbook.md](./references/hooks_cookbook.md).
