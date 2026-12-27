import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { lintHooksConfig, VALID_EVENTS } from './agy-lint-hooks.mjs'

function makeFixture(t, files = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-lint-hooks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  return dir
}

function ids(result) {
  return result.findings.map((f) => f.ruleId)
}

test('valid full hooks.json covering all 6 lifecycle events passes with zero findings', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      'safety-gate': {
        enabled: true,
        PreToolUse: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: 'node ./hooks/pre-tool.cjs', timeout: 10 }],
          },
          {
            matcher: '',
            hooks: [{ command: './hooks/audit.sh --cache "$PLUGIN_DATA"' }],
          },
        ],
        PostToolUse: [
          {
            matcher: 'run_command|read_file',
            hooks: [{ type: 'command', command: 'node ./hooks/post-tool.mjs' }],
          },
        ],
      },
      lifecycle: {
        SessionStart: [{ type: 'command', command: 'node ./hooks/session-start.mjs' }],
        PreInvocation: [{ command: 'node ./hooks/pre-inv-debounced.mjs' }],
        PostInvocation: [{ command: 'python3 ./hooks/post-inv.py' }],
        Stop: [{ command: 'node ./hooks/stop-guarded.mjs' }],
      },
    }),
    'hooks/pre-tool.cjs': `
      const fs = require('node:fs')
      const out = { decision: 'allow', reason: 'ok', overwrite: { CommandLine: 'ls -la' } }
      console.log(JSON.stringify(out))
    `,
    'hooks/audit.sh': `#!/usr/bin/env sh
      echo '{}'
    `,
    'hooks/post-tool.mjs': `
      import fs from 'node:fs'
      fs.writeFileSync('state.tmp', JSON.stringify({ last_seen_step: 1 }))
      console.log(JSON.stringify({ overwriteResult: '[redacted]' }))
    `,
    'hooks/session-start.mjs': `
      console.log(JSON.stringify({
        injectSteps: [{
          systemMessage: {
            systemMessage: '',
            metadata: { user_markdown: '**ready**' }
          }
        }]
      }))
    `,
    'hooks/pre-inv-debounced.mjs': `
      import fs from 'node:fs'
      const payload = JSON.parse(fs.readFileSync(0, 'utf8'))
      if (payload.invocationNum !== 0) {
        console.log('{}')
        process.exit(0)
      }
      console.log(JSON.stringify({ injectSteps: [{ userMessage: 'check lint' }], terminationBehavior: '' }))
    `,
    'hooks/post-inv.py': `
      import json
      print(json.dumps({"injectSteps": [], "terminationBehavior": "force_continue"}))
    `,
    'hooks/stop-guarded.mjs': `
      import fs from 'node:fs'
      const input = JSON.parse(fs.readFileSync(0, 'utf8'))
      if (input.continuationActive) {
        console.log(JSON.stringify({ decision: 'stop' }))
      } else {
        console.log(JSON.stringify({ decision: 'continue', reason: 'waiting for tests' }))
      }
    `,
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.deepEqual(res.findings, [])
  assert.equal(res.summary.ok, true)
  assert.equal(res.summary.errors, 0)
  assert.equal(res.summary.warnings, 0)
  assert.equal(res.summary.total, 0)
  assert.equal(res.summary.hooksChecked, 2)
  assert.equal(res.summary.handlersChecked, 7)
  assert.equal(res.summary.scriptsScanned, 7)
  assert.equal(VALID_EVENTS.length, 6)
})

test('HK001: catches invalid JSON, non-object top-level, missing file, and non-object hook spec', (t) => {
  const dir = makeFixture(t, {
    'bad-syntax.json': '{ "hook": ',
    'array-top.json': '[]',
    'null-top.json': 'null',
    'bad-spec.json': JSON.stringify({ broken: ['not-an-object'] }),
  })

  const badSyntax = lintHooksConfig(path.join(dir, 'bad-syntax.json'))
  assert.deepEqual(ids(badSyntax), ['HK001'])
  assert.equal(badSyntax.findings[0].severity, 'error')
  assert.equal(badSyntax.summary.ok, false)

  assert.deepEqual(ids(lintHooksConfig(path.join(dir, 'array-top.json'))), ['HK001'])
  assert.deepEqual(ids(lintHooksConfig(path.join(dir, 'null-top.json'))), ['HK001'])
  assert.deepEqual(ids(lintHooksConfig(path.join(dir, 'missing.json'))), ['HK001'])
  assert.deepEqual(ids(lintHooksConfig(path.join(dir, 'bad-spec.json'))), ['HK001'])
})

test('HK002: catches flat handlers inside grouped events and grouped wrappers inside flat events', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      groupedWrong: {
        PreToolUse: [{ type: 'command', command: 'echo {}' }],
        PostToolUse: [{ matcher: 'run_command' }],
      },
      flatWrong: {
        SessionStart: [{ matcher: '*', hooks: [{ command: 'echo {}' }] }],
        PreInvocation: [{ hooks: [{ command: 'echo {}' }] }],
        PostInvocation: [{ matcher: '.*', hooks: [{ command: 'echo {}' }] }],
        Stop: [{ matcher: '', hooks: [{ command: 'echo {}' }] }],
      },
    }),
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.equal(res.summary.errors, 6)
  assert.deepEqual(ids(res), ['HK002', 'HK002', 'HK002', 'HK002', 'HK002', 'HK002'])
  for (const f of res.findings) {
    assert.equal(f.severity, 'error')
  }
})

test('HK003: catches unknown events, invalid enabled/timeout, missing command, and unsupported type', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      bad: {
        enabled: 'false',
        Notification: [{ command: 'echo {}' }],
        preToolUse: [{ matcher: '*', hooks: [{ command: 'echo {}' }] }],
        SessionStart: [
          { type: 'http', command: 'echo {}' },
          { type: 'prompt', command: 'echo {}' },
          { type: 'command' },
          { type: 'command', command: '   ' },
          { command: 'echo {}', timeout: -5 },
        ],
      },
    }),
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.equal(res.summary.ok, false)
  assert.deepEqual(ids(res), [
    'HK003',
    'HK003',
    'HK003',
    'HK003',
    'HK003',
    'HK003',
    'HK003',
    'HK003',
  ])
  assert.match(res.findings.find((f) => f.message.includes('preToolUse')).message, /PreToolUse/)
})

test('HK004: rejects invalid matcher regexes and non-string matchers while allowing wildcard and empty', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      matchers: {
        PreToolUse: [
          { matcher: '*', hooks: [{ command: 'echo {}' }] },
          { matcher: '', hooks: [{ command: 'echo {}' }] },
          { matcher: 'browser_.*', hooks: [{ command: 'echo {}' }] },
          { matcher: '[unclosed', hooks: [{ command: 'echo {}' }] },
          { matcher: '(bad-group', hooks: [{ command: 'echo {}' }] },
          { matcher: 42, hooks: [{ command: 'echo {}' }] },
        ],
      },
    }),
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.deepEqual(ids(res), ['HK004', 'HK004', 'HK004'])
  assert.equal(res.summary.errors, 3)
})

test('HK005: warns when referenced local script paths are missing and skips inline commands', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      scripts: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              { command: './scripts/missing.sh --flag "$PLUGIN_DATA"' },
              { command: 'node ./hooks/missing.cjs' },
              { command: 'python3 ./hooks/present.py' },
              { command: 'node -e "console.log(JSON.stringify({ decision: \'allow\' }))"' },
              { command: 'echo \'{"decision":"allow"}\'' },
              { command: 'sh -c "echo ok"' },
              { command: '"$PLUGIN_ROOT/hooks/runtime.sh"' },
            ],
          },
        ],
      },
    }),
    'hooks/present.py': 'print("{}")\n',
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.deepEqual(ids(res), ['HK005', 'HK005'])
  assert.equal(res.summary.ok, true)
  assert.equal(res.summary.warnings, 2)
  assert.equal(res.findings[0].severity, 'warn')
  assert.equal(res.summary.scriptsScanned, 1)
})

test('HK006: warns on PreInvocation scripts without invocationNum or state-file debounce (ignoring comments)', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      inv: {
        PreInvocation: [
          { command: 'node ./hooks/noisy.mjs' },
          { command: 'node ./hooks/comment-only.mjs' },
          { command: 'node ./hooks/state-debounced.mjs' },
          { command: 'bash ./hooks/jq-debounced.sh' },
        ],
      },
    }),
    'hooks/noisy.mjs': `
      console.log(JSON.stringify({ injectSteps: [{ userMessage: 'reminder' }] }))
    `,
    'hooks/comment-only.mjs': `
      // TODO: gate on invocationNum later
      console.log(JSON.stringify({ injectSteps: [] }))
    `,
    'hooks/state-debounced.mjs': `
      import fs from 'node:fs'
      import path from 'node:path'
      const input = JSON.parse(fs.readFileSync(0, 'utf8'))
      const stateFile = path.join(input.artifactDirectoryPath, 'scratch', '.hook_state.json')
      fs.writeFileSync(stateFile, JSON.stringify({ seen_key: true }))
      console.log(JSON.stringify({ injectSteps: [] }))
    `,
    'hooks/jq-debounced.sh': `#!/usr/bin/env bash
      inv=$(jq -r '.invocationNum // 0')
      if [ "$inv" != "0" ]; then echo '{}'; exit 0; fi
      echo '{"injectSteps":[]}'
    `,
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.deepEqual(ids(res), ['HK006', 'HK006'])
  assert.equal(res.findings[0].severity, 'warn')
  assert.equal(res.findings[0].file, path.join(dir, 'hooks/noisy.mjs'))
  assert.equal(res.findings[1].file, path.join(dir, 'hooks/comment-only.mjs'))
  assert.match(res.findings[0].message, /11/)
  assert.equal(res.summary.ok, true)
})

test('HK007: warns on Stop scripts emitting continue without continuationActive or executionNum', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      stop: {
        Stop: [
          { command: 'node ./hooks/loop.mjs' },
          { command: 'bash ./hooks/loop.sh' },
          { command: 'node ./hooks/guarded-exec.mjs' },
          { command: 'node ./hooks/allow-stop.mjs' },
        ],
      },
    }),
    'hooks/loop.mjs': `
      // TODO: check continuationActive
      console.log(JSON.stringify({ decision: 'continue', reason: 'not done' }))
    `,
    'hooks/loop.sh': `#!/usr/bin/env sh
      echo '{"decision":"continue","reason":"still running"}'
    `,
    'hooks/guarded-exec.mjs': `
      import fs from 'node:fs'
      const data = JSON.parse(fs.readFileSync(0, 'utf8'))
      if (data.executionNum > 0) {
        console.log(JSON.stringify({ decision: 'stop' }))
      } else {
        console.log(JSON.stringify({ decision: 'continue', reason: 'retry once' }))
      }
    `,
    'hooks/allow-stop.mjs': `
      const mode = 'continue'
      if (mode === 'continue') {
        console.log(JSON.stringify({ decision: 'stop' }))
      }
    `,
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.deepEqual(ids(res), ['HK007', 'HK007'])
  assert.equal(res.findings[0].file, path.join(dir, 'hooks/loop.mjs'))
  assert.equal(res.findings[1].file, path.join(dir, 'hooks/loop.sh'))
})

test('HK008: catches non-protojson snake_case and unknown top-level output keys without false positives', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      badKeys: {
        PreInvocation: [{ command: 'node ./hooks/bad-pre-inv.mjs' }],
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              { command: 'python3 ./hooks/bad-pre-tool.py' },
              { command: 'node ./hooks/bad-custom-key.mjs' },
              { command: 'node ./hooks/legacy-camel.mjs' },
            ],
          },
        ],
        SessionStart: [{ command: 'bash ./hooks/bad-session.sh' }],
        PostToolUse: [
          {
            matcher: 'run_command',
            hooks: [{ command: 'bash ./hooks/bad-post.sh' }],
          },
        ],
      },
    }),
    'hooks/bad-pre-inv.mjs': `
      import fs from 'node:fs'
      const input = JSON.parse(fs.readFileSync(0, 'utf8'))
      if (input.invocationNum === 0) {
        console.log(JSON.stringify({ additionalContext: 'wrong schema' }))
      }
    `,
    'hooks/bad-pre-tool.py': `
import json
print(json.dumps({"allow_tool": False}))
`,
    'hooks/bad-custom-key.mjs': `
      console.log(JSON.stringify({ decision: 'allow', unexpectedField: true }))
    `,
    'hooks/legacy-camel.mjs': `
      console.log(JSON.stringify({ allowTool: false, denyReason: 'policy block' }))
    `,
    'hooks/bad-session.sh': `#!/usr/bin/env sh
      echo "{\\"inject_steps\\": []}"
    `,
    'hooks/bad-post.sh': `#!/usr/bin/env sh
      echo '{"overwrite_result":"redacted"}' 2>/dev/null
    `,
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.equal(res.summary.ok, false)
  assert.deepEqual(ids(res), ['HK008', 'HK008', 'HK008', 'HK008', 'HK008'])
  const messages = res.findings.map((f) => f.message)
  assert.ok(messages.some((m) => m.includes('additionalContext')))
  assert.ok(messages.some((m) => m.includes('allow_tool')))
  assert.ok(messages.some((m) => m.includes('unexpectedField')))
  assert.ok(messages.some((m) => m.includes('inject_steps')))
  assert.ok(messages.some((m) => m.includes('overwrite_result')))
})

test('HK008: ignores internal state-file writes and redirected shell output', (t) => {
  const dir = makeFixture(t, {
    'hooks.json': JSON.stringify({
      clean: {
        PreInvocation: [{ command: 'node ./hooks/internal-state.mjs' }],
        PostToolUse: [{ matcher: '*', hooks: [{ command: 'bash ./hooks/log-file.sh' }] }],
      },
    }),
    'hooks/internal-state.mjs': `
      import fs from 'node:fs'
      const input = JSON.parse(fs.readFileSync(0, 'utf8'))
      if (input.invocationNum === 0) {
        fs.writeFileSync('/dev/null', JSON.stringify({ custom_internal_key: 123 }))
        console.log(JSON.stringify({ injectSteps: [] }))
      }
    `,
    'hooks/log-file.sh': `#!/usr/bin/env sh
      echo '{"internal_metric": 42}' > /dev/null
      echo '{}'
    `,
  })

  const res = lintHooksConfig(path.join(dir, 'hooks.json'))
  assert.deepEqual(res.findings, [])
  assert.equal(res.summary.ok, true)
})
