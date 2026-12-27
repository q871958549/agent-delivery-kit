import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { computeScore, formatAntigravityLintReport, lintAntigravity } from './antigravity-lint.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./antigravity-lint.mjs', import.meta.url))

function createTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
  return full
}

test('clean Antigravity customization root scores 100 with zero findings', () => {
  const dir = createTempDir('agy-lint-clean-')
  try {
    writeFile(
      dir,
      'plugin.json',
      JSON.stringify(
        {
          name: 'demo-plugin',
          displayName: 'Demo Plugin',
          description: 'Clean Antigravity plugin fixture.',
          version: '1.0.0',
        },
        null,
        2,
      ),
    )
    writeFile(
      dir,
      'hooks.json',
      JSON.stringify(
        {
          'demo-guard': {
            enabled: true,
            PreToolUse: [
              {
                matcher: 'run_command',
                hooks: [{ type: 'command', command: 'node ./hooks/check.mjs', timeout: 10 }],
              },
            ],
            PreInvocation: [{ type: 'command', command: 'node ./hooks/pre.mjs' }],
          },
        },
        null,
        2,
      ),
    )
    writeFile(dir, 'hooks/check.mjs', 'console.log(JSON.stringify({ decision: "allow" }))\n')
    writeFile(
      dir,
      'hooks/pre.mjs',
      'const input = {}; if (input.invocationNum !== 0) process.exit(0);\nconsole.log(JSON.stringify({ injectSteps: [] }))\n',
    )
    writeFile(
      dir,
      'mcp_config.json',
      JSON.stringify({
        mcpServers: {
          demo: { command: 'node', args: ['./server.mjs'] },
        },
      }),
    )
    writeFile(
      dir,
      'skills/demo-skill/SKILL.md',
      '---\nname: demo-skill\ndescription: Helps test clean skill linting.\n---\n# Demo\n\nConcise guidance.\n',
    )
    writeFile(
      dir,
      'workflows/clean_flow.py',
      'res = await parallel(["a"], lambda x: agent(x, {"type": "string"}, model="flash"))\nlog(res)\n',
    )
    writeFile(dir, 'GEMINI.md', '# Clean Rules\n\nKeep responses concise.\n')

    const report = lintAntigravity(dir, { strict: true })
    assert.equal(report.ok, true)
    assert.equal(report.exitCode, 0)
    assert.equal(report.score, 100)
    assert.deepEqual(report.counts, { error: 0, warn: 0, info: 0, total: 0 })
    assert.equal(report.byCategory.hooks.files, 1)
    assert.equal(report.byCategory.pluginsAndMcp.plugins, 1)
    assert.equal(report.byCategory.pluginsAndMcp.mcpConfigs, 1)
    assert.equal(report.byCategory.sidecarsAndSkills.skills, 1)
    assert.equal(report.byCategory.workflows.files, 1)
    assert.equal(report.byCategory.rulesBudget.alwaysOnFileCount, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('aggregates errors and warnings across all 5 sub-engines with remediation suggestions', () => {
  const dir = createTempDir('agy-lint-all-issues-')
  try {
    // HK002: flat handler inside grouped PreToolUse + HK006: PreInvocation missing debounce
    writeFile(
      dir,
      'hooks.json',
      JSON.stringify({
        'bad-hook': {
          PreToolUse: [{ command: 'node ./hooks/missing.mjs' }],
          PreInvocation: [{ command: 'node ./hooks/noisy.mjs' }],
        },
      }),
    )
    writeFile(dir, 'hooks/noisy.mjs', 'console.log(JSON.stringify({ injectSteps: [] }))\n')

    // PL001: disallowed top-level field "keywords"
    writeFile(
      dir,
      'plugin.json',
      JSON.stringify({ name: 'bad-plugin', description: 'Bad manifest', keywords: ['nope'] }),
    )

    // MC001: legacy HTTP+SSE endpoint
    writeFile(
      dir,
      'mcp_config.json',
      JSON.stringify({ mcpServers: { legacy: { url: 'https://example.invalid/sse' } } }),
    )

    // SC001 + SC002: camelCase key + missing CRON_TZ / "--" separator
    writeFile(
      dir,
      'sidecars/sched/sidecar.json',
      JSON.stringify({
        builtin: 'schedule',
        restartPolicy: 'always',
        args: ['0 9 * * *', 'agentapi', 'new-conversation', 'hello'],
      }),
    )

    // SK001: missing frontmatter
    writeFile(dir, 'skills/broken/SKILL.md', '# Missing frontmatter\n')

    // WF002: relative import inside workflow
    writeFile(dir, 'workflows/bad_flow.py', 'from .local_helper import run\n')

    // RB001: GEMINI.md exceeds 24,000 byte hard cap
    writeFile(dir, 'GEMINI.md', 'a'.repeat(24100))

    // Unrelated Python package file should NOT trigger false-positive WF002
    writeFile(dir, 'backend/app.py', 'from .models import User\n')

    const report = lintAntigravity(dir)
    const ruleIds = new Set(report.findings.map((f) => f.ruleId))
    assert.ok(ruleIds.has('HK002'))
    assert.ok(ruleIds.has('HK006'))
    assert.ok(ruleIds.has('PL001'))
    assert.ok(ruleIds.has('MC001'))
    assert.ok(ruleIds.has('SC001'))
    assert.ok(ruleIds.has('SC002'))
    assert.ok(ruleIds.has('SK001'))
    assert.ok(ruleIds.has('WF002'))
    assert.ok(ruleIds.has('RB001'))
    assert.equal(report.byCategory.workflows.files, 1)
    assert.equal(report.ok, false)
    assert.equal(report.exitCode, 1)
    assert.ok(report.score < 100)
    assert.equal(report.score, computeScore(report.counts))
    assert.ok(report.findings.every((f) => typeof f.suggestion === 'string' && f.suggestion.length > 0))
    // Sorted with errors before warnings
    const firstWarnIdx = report.findings.findIndex((f) => f.severity === 'warn')
    const lastErrIdx = report.findings.findLastIndex((f) => f.severity === 'error')
    if (firstWarnIdx >= 0 && lastErrIdx >= 0) {
      assert.ok(lastErrIdx < firstWarnIdx)
    }

    const text = formatAntigravityLintReport(report)
    assert.match(text, /agy-lint: FAIL/)
    assert.match(text, /fix: /)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('strict mode turns warning-only findings into failure', () => {
  const dir = createTempDir('agy-lint-strict-')
  try {
    writeFile(
      dir,
      'skills/placeholder/SKILL.md',
      '---\nname: placeholder\ndescription: Replace with description\n---\n# Body\n',
    )
    const normal = lintAntigravity(dir, { strict: false })
    assert.equal(normal.counts.error, 0)
    assert.equal(normal.counts.warn, 1)
    assert.equal(normal.ok, true)
    assert.equal(normal.exitCode, 0)
    assert.equal(normal.score, 95)

    const strict = lintAntigravity(dir, { strict: true })
    assert.equal(strict.ok, false)
    assert.equal(strict.exitCode, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing target directory returns AG001 error cleanly without throwing', () => {
  const missing = path.join(tmpdir(), `agy-lint-does-not-exist-${Date.now()}`)
  const report = lintAntigravity(missing)
  assert.equal(report.missing, true)
  assert.equal(report.ok, false)
  assert.equal(report.exitCode, 1)
  assert.equal(report.score, 0)
  assert.equal(report.findings[0].ruleId, 'AG001')
})

test('direct CLI supports --json and --strict flags', () => {
  const dir = createTempDir('agy-lint-cli-')
  try {
    writeFile(dir, 'skills/demo/SKILL.md', '---\nname: demo\ndescription: TODO: fill in\n---\n# Demo\n')
    const procOk = spawnSync(process.execPath, [SCRIPT_PATH, dir, '--json'], { encoding: 'utf8' })
    assert.equal(procOk.status, 0, procOk.stderr)
    const parsed = JSON.parse(procOk.stdout)
    assert.equal(parsed.counts.warn, 1)
    assert.equal(parsed.ok, true)

    const procStrict = spawnSync(process.execPath, [SCRIPT_PATH, dir, '--strict', '--json'], { encoding: 'utf8' })
    assert.equal(procStrict.status, 1)
    assert.equal(JSON.parse(procStrict.stdout).ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('supports targeting a standalone .agents directory without crashing', () => {
  const dir = createTempDir('agy-lint-dotagents-')
  try {
    writeFile(
      dir,
      '.agents/rules/style.md',
      '---\ntrigger: always_on\n---\n# Style\nKeep answers concise.\n',
    )
    writeFile(dir, '.agents/skills.json', JSON.stringify({ entries: [{ path: './skills' }] }))
    writeFile(
      dir,
      'skills/demo/SKILL.md',
      '---\nname: demo\ndescription: Demo skill referenced by .agents/skills.json.\n---\n# Demo\n',
    )
    const report = lintAntigravity(path.join(dir, '.agents'))
    assert.equal(report.ok, true)
    assert.equal(report.score, 100)
    assert.equal(report.byCategory.rulesBudget.alwaysOnFileCount, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('红队回归：BOM+JSONC 统一解析、重复 RB001 抑制、符号链接防逃逸与仓内跟随、maxDepth=6 与 entry.path="."', () => {
  const dir = createTempDir('agy-lint-rt-')
  const outside = createTempDir('agy-lint-out-')
  try {
    // 1. BOM + CRLF + JSONC comment passes across hooks.json, mcp_config.json, skills.json, sidecar.json
    writeFile(
      dir,
      '.agents/hooks.json',
      '\uFEFF{\r\n  /* comment */\r\n  "myHook": { "PreToolUse": [{ "matcher": "read_file", "hooks": [{ "type": "command", "command": "echo ok" }] }] }\r\n}\r\n',
    )
    writeFile(
      dir,
      'mcp_config.json',
      '\uFEFF{\r\n  /* comment */\r\n  "mcpServers": { "s": { "command": "node" } }\r\n}\r\n',
    )
    writeFile(
      dir,
      '.agents/sidecar.json',
      '\uFEFF{\r\n  /* comment */\r\n  "restart_policy": "always"\r\n}\r\n',
    )
    writeFile(
      dir,
      '.agents/skills.json',
      '\uFEFF{\r\n  /* comment */\r\n  "entries": [{ "path": "." }]\r\n}\r\n',
    )
    const cleanJsonc = lintAntigravity(dir)
    assert.equal(cleanJsonc.counts.error, 0, JSON.stringify(cleanJsonc.findings))
    assert.equal(cleanJsonc.findings.some((f) => f.message.includes('manifest_out_of_repo')), false)

    // 2. Invalid JSON in .agents/skills.json suppresses duplicate RB001
    writeFile(dir, '.agents/skills.json', '{ broken json')
    const dupRes = lintAntigravity(dir)
    assert.equal(dupRes.findings.filter((f) => f.ruleId === 'JS001' && f.file === '.agents/skills.json').length, 1)
    assert.equal(dupRes.findings.filter((f) => f.ruleId === 'RB001' && f.file === '.agents/skills.json' && /JSON 解析失败/.test(f.message)).length, 0)

    // 3. Symlinked regular file inside repo is scanned; escaping symlink outside repo is blocked
    writeFile(dir, 'real-hooks.json', '{"bad":{"PreToolUse":[{"matcher":"[unclosed","hooks":[{"type":"command","command":"echo"}]}]}}')
    mkdirSync(path.join(dir, 'sub'), { recursive: true })
    symlinkSync(path.join(dir, 'real-hooks.json'), path.join(dir, 'sub', 'hooks.json'))
    writeFile(outside, 'hooks.json', '{"esc":{"PreToolUse":[{"matcher":"[unclosed","hooks":[{"type":"command","command":"echo"}]}]}}')
    symlinkSync(outside, path.join(dir, 'escape-dir'))
    const symRes = lintAntigravity(dir)
    assert.ok(symRes.findings.some((f) => f.ruleId === 'HK004' && f.file === 'sub/hooks.json'))
    assert.equal(symRes.findings.some((f) => f.file.includes('escape-dir')), false)

    // 4. Depth-12 SKILL.md respects maxDepth=6
    const deepDir = path.join(dir, 'd0/d1/d2/d3/d4/d5/d6/d7/d8')
    mkdirSync(deepDir, { recursive: true })
    writeFileSync(path.join(deepDir, 'SKILL.md'), 'broken without frontmatter\n', 'utf8')
    const depthRes = lintAntigravity(dir, { maxDepth: 6 })
    assert.equal(depthRes.findings.some((f) => f.file.includes('d8/SKILL.md')), false)

    // 5. EACCES on .agents/rules does not crash --json (non-root only)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const rulesDir = path.join(dir, '.agents', 'rules')
      mkdirSync(rulesDir, { recursive: true })
      chmodSync(rulesDir, 0o000)
      try {
        const res = spawnSync(process.execPath, [SCRIPT_PATH, '--json', path.join(dir, '.agents')], { encoding: 'utf8' })
        assert.ok(res.stdout.trim().startsWith('{'), res.stderr)
        const parsed = JSON.parse(res.stdout)
        assert.ok(parsed.findings.some((f) => f.ruleId === 'RB001'))
      } finally {
        chmodSync(rulesDir, 0o755)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
