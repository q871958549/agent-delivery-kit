# Antigravity Lifecycle Hooks Cookbook

Companion reference for [agy-lifecycle-hooks](../SKILL.md). Every example enforces strict camelCase protojson schemas, LF line endings, and zero external dependencies.

## 1. Complete `hooks.json` Layout

```json
{
  "command-slimmer": {
    "PreToolUse": [
      {
        "matcher": "run_command",
        "hooks": [
          { "type": "command", "command": "node ./hooks/slim-wrap.cjs", "timeout": 5 }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "run_command",
        "hooks": [
          { "type": "command", "command": "node ./hooks/redact-output.cjs", "timeout": 5 }
        ]
      }
    ]
  },
  "turn-canary": {
    "SessionStart": [
      { "type": "command", "command": "node ./hooks/session-banner.cjs", "timeout": 5 }
    ],
    "PreInvocation": [
      { "type": "command", "command": "node ./hooks/debounce-coach.cjs", "timeout": 5 }
    ],
    "PostInvocation": [
      { "type": "command", "command": "node ./hooks/post-check.cjs", "timeout": 5 }
    ],
    "Stop": [
      { "type": "command", "command": "node ./hooks/stop-verify-gate.cjs", "timeout": 10 }
    ]
  }
}
```

> Note: `command` executes with `cwd` equal to the directory containing `hooks.json`. Read `payload.cwd` when targeting the agent's workspace.

## 2. `PreToolUse.overwrite` — Transparent Command Slimming

`overwrite` performs a **shallow, top-level merge** into `toolCall.args`. Nested objects are replaced wholesale rather than deep-merged. Always exit `0` when blocking (`"decision": "deny"`).

Input (`stdin`):

```json
{
  "toolCall": {
    "id": "toolu_01",
    "name": "run_command",
    "args": { "CommandLine": "npm test", "WaitMsBeforeAsync": 5000 }
  },
  "stepIdx": 12,
  "conversationId": "conv-demo",
  "workspacePaths": ["/home/developer/repo"],
  "transcriptPath": "/home/developer/.gemini/antigravity/transcript.jsonl",
  "artifactDirectoryPath": "/home/developer/.gemini/antigravity/artifacts",
  "modelName": "auto",
  "lastUserInput": "Run the test suite",
  "hookEventName": "PreToolUse",
  "cwd": "/home/developer/repo"
}
```

Output (`stdout`):

```json
{
  "decision": "allow",
  "overwrite": {
    "CommandLine": "node ./hooks/slim-run.cjs -- npm test"
  }
}
```

Minimal handler pattern (preserves `WaitMsBeforeAsync` untouched via top-level merge):

```javascript
'use strict';
const fs = require('node:fs');

const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
const cmd = String(input.toolCall?.args?.CommandLine || '');
if (cmd === 'npm test') {
  process.stdout.write(JSON.stringify({
    decision: 'allow',
    overwrite: { CommandLine: `node ./hooks/slim-run.cjs -- ${cmd}` },
  }));
} else {
  process.stdout.write('{}');
}
```

## 3. `PostToolUse.overwriteResult` — Security Redaction

`PostToolUse` does **not** receive the raw tool output in `stdin`; `overwriteResult` replaces the result wholesale (or blanks it with `""`). If multiple hooks match, the last one setting `overwriteResult` wins.

```json
{
  "overwriteResult": "[redacted by policy: command touched sensitive credential path]"
}
```

## 4. `PreInvocation` — `0-based` `invocationNum` Debouncing & Zero-Token Canary

Because `PreInvocation` fires before **every** model call (`invocationNum`: `0`, `1`, `2`...), gate turn-level notices on `invocationNum === 0`, and persist threshold buckets under `artifactDirectoryPath/scratch/`. Set `systemMessage: ""` with `metadata.user_markdown` to display an inline UI canary that consumes **zero model tokens**.

```javascript
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
const invNum = Number(input.invocationNum ?? -1);
const steps = Number(input.initialNumSteps ?? 0);
const convId = String(input.conversationId || 'unknown');
const artDir = String(input.artifactDirectoryPath || '');

// Turn-level canary strictly at turn start (0-based), zero tokens sent to model.
if (invNum === 0) {
  process.stdout.write(JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: { user_markdown: '_Hook active: concise mode enabled._' },
        },
      },
    ],
    terminationBehavior: '',
  }));
  process.exit(0);
}

// Threshold alert debounced per conversationId + bucket under scratch/.
const bucket = steps >= 40 ? 'depth-40' : '';
if (bucket && artDir) {
  const statePath = path.join(artDir, 'scratch', '.hook_state.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}
  if (state[convId] === bucket) {
    process.stdout.write('{}');
    process.exit(0);
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  state[convId] = bucket;
  fs.writeFileSync(statePath, JSON.stringify(state) + '\n', 'utf8');
  process.stdout.write(JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: 'High step count: batch independent calls and delegate heavy reads.',
        },
      },
    ],
    terminationBehavior: '',
  }));
  process.exit(0);
}

process.stdout.write('{}');
```

To halt a turn immediately from `PreInvocation` or `PostInvocation`, pair `errorMessage` with `"terminationBehavior": "terminate"`:

```json
{
  "injectSteps": [
    { "errorMessage": { "userMessage": "Blocked by workspace policy." } }
  ],
  "terminationBehavior": "terminate"
}
```

## 5. `Stop` — Deterministic Disk-Verification Gate

Check both `terminationReason` and `continuationActive` so the hook only nudges once on normal completion (`NO_TOOL_CALL`) and never traps the agent in a loop. Always emit the required `decision` field (`"continue"` blocks stop; any other value such as `"stop"` allows stop).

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
if (fs.existsSync(marker)) {
  process.stdout.write(JSON.stringify({
    decision: 'continue',
    reason: 'Verification marker still exists on disk. Run checks and remove it before finishing.',
  }));
} else {
  process.stdout.write(JSON.stringify({ decision: 'stop' }));
}
```

Valid `terminationReason` values (prefix `EXECUTOR_TERMINATION_REASON_` stripped): `NO_TOOL_CALL`, `MAX_INVOCATIONS`, `MAX_FORCED_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED`, `ERROR`, `USER_CANCELED`, `TERMINAL_STEP_TYPE`, `TERMINAL_CUSTOM_HOOK`, `INJECTED_RESPONSE`.

## 6. Offline `node --test` Verification Harness

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const ALLOWED_PRE_INV_KEYS = new Set(['injectSteps', 'terminationBehavior']);

test('PreInvocation returns strict camelCase schema and exits 0', () => {
  const payload = {
    hookEventName: 'PreInvocation',
    conversationId: 'test-conv',
    invocationNum: 0,
    initialNumSteps: 1,
    artifactDirectoryPath: '/tmp/agy-hook-test',
  };
  const res = spawnSync(process.execPath, ['./hooks/debounce-coach.cjs'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  for (const key of Object.keys(out)) {
    assert.ok(ALLOWED_PRE_INV_KEYS.has(key), `unexpected top-level key: ${key}`);
  }
});
```
