import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { lintAntigravity } from './antigravity-lint.mjs'
import {
  ALLOWED_PLUGIN_TOP_LEVEL_KEYS,
  estimateTokens,
  formatMigrationReport,
  migrateToAntigravity,
  normalizeHooksObject,
  normalizePluginObject,
} from './antigravity-migrate.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./antigravity-migrate.mjs', import.meta.url))

function createTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
  return full
}

function buildLongManualSection(heading, paragraphCount, seedLabel) {
  const lines = [`## ${heading}`, '']
  lines.push(`- Start by verifying prerequisites for ${seedLabel}.`)
  lines.push(`- Follow the runbook step by step and capture evidence before closing.`)
  lines.push('')
  for (let i = 1; i <= paragraphCount; i += 1) {
    lines.push(
      `Step ${i}: Execute diagnostic procedure ${seedLabel}-${i}, inspect structured telemetry payloads, compare baseline latency percentiles against historical thresholds, validate rollback readiness, and archive concise findings for future incidents.`,
    )
    lines.push('')
  }
  return lines.join('\n')
}

test('dry-run computes >80% always-on savings for 30KB CLAUDE.md + .cursorrules + inverted hooks.json without mutating disk', () => {
  const dir = createTempDir('agy-migrate-dry-')
  try {
    const bloatedClaude = [
      '# Project Rules',
      '',
      '## Core Redlines',
      '',
      '- Never push directly to the default branch.',
      '- Never commit credentials or local configuration files.',
      '- Keep production changes reversible and tested.',
      '',
      '## Build and Test Commands',
      '',
      '- Build: `npm run build`',
      '- Test: `npm test`',
      '- Lint: `npm run lint`',
      '',
      buildLongManualSection('Deployment Playbook', 42, 'deploy'),
      buildLongManualSection('Database Troubleshooting', 42, 'db-troubleshoot'),
      buildLongManualSection('API Reference', 42, 'api-ref'),
    ].join('\n')
    assert.ok(Buffer.byteLength(bloatedClaude, 'utf8') > 30 * 1024, 'fixture CLAUDE.md must exceed 30 KB')

    const legacyCursorrules = [
      'Always use strict TypeScript settings.',
      'Prefer small focused functions over monoliths.',
      'Keep public interfaces documented with clear examples.',
    ].join('\n')

    const invertedHooks = {
      'ci-guard': {
        PreToolUse: [
          {
            command: 'node -e "process.exit(0)"',
          },
        ],
        Stop: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command: 'node -e "process.exit(0)"',
                timeout: 10,
              },
            ],
          },
        ],
      },
    }

    writeFile(dir, 'CLAUDE.md', bloatedClaude)
    writeFile(dir, '.cursorrules', legacyCursorrules)
    writeFile(dir, '.agent/workflows/release-checklist.md', '# Release Checklist\n\n1. Run smoke checks.\n2. Tag release.\n')
    writeFile(dir, '.agents/hooks.json', JSON.stringify(invertedHooks, null, 2))

    const report = migrateToAntigravity(dir)
    assert.equal(report.ok, true)
    assert.equal(report.dryRun, true)
    assert.equal(report.apply, false)
    assert.equal(report.rules.bloatedFiles.length, 1)
    assert.equal(report.rules.bloatedFiles[0].exceedsHardCap, true)
    assert.ok(report.metrics.after.bytes < 4096, `expected slim AGENTS.md < 4 KB, got ${report.metrics.after.bytes}`)
    assert.ok(report.metrics.savingsPercent > 80, `expected >80% byte savings, got ${report.metrics.savingsPercent}%`)
    assert.ok(report.metrics.tokenSavingsPercent > 80, `expected >80% token savings, got ${report.metrics.tokenSavingsPercent}%`)
    assert.ok(report.metrics.savedTokens > 0)
    assert.ok(report.rules.skillsCreated.length >= 3)
    assert.equal(report.workflows.migrated.length, 1)
    assert.equal(report.hooks.normalized.length, 1)

    // Dry-run must NOT create or modify any file on disk.
    assert.equal(existsSync(path.join(dir, 'AGENTS.md')), false)
    assert.equal(existsSync(path.join(dir, '.agents', 'skills')), false)
    const diskHooks = JSON.parse(readFileSync(path.join(dir, '.agents', 'hooks.json'), 'utf8'))
    assert.deepEqual(diskHooks, invertedHooks)

    const formatted = formatMigrationReport(report)
    assert.match(formatted, /dry-run/)
    assert.match(formatted, /saved:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply performs lossless migration producing <4KB AGENTS.md and .agents/ passing antigravity-lint with 0 errors', () => {
  const dir = createTempDir('agy-migrate-apply-')
  try {
    const bloatedClaude = [
      '# Repo Instructions',
      '',
      '## Core Redlines',
      '',
      '- Never bypass automated security gates.',
      '- Do not rewrite shared git history.',
      '- Keep changes scoped to the active task.',
      '',
      '## Build Commands',
      '',
      '- Test: `node --test`',
      '- Lint: `node scripts/lint.mjs`',
      '',
      buildLongManualSection('排障剧本', 45, 'incident'),
      buildLongManualSection('发布流程', 45, 'release'),
      buildLongManualSection('API Reference', 45, 'api'),
    ].join('\n')
    assert.ok(Buffer.byteLength(bloatedClaude, 'utf8') > 30 * 1024)

    const legacyCursorrules = [
      '## Coding Conventions',
      '',
      '- Use zero-dependency Node ESM modules.',
      '- Return structured error messages on failure.',
    ].join('\n')

    const invertedHooks = {
      'repo-hooks': {
        PreToolUse: [
          {
            command: 'node ./scripts/guard.mjs',
          },
        ],
        Stop: [
          {
            matcher: '*',
            hooks: [
              {
                command: 'node ./scripts/stop.mjs',
                timeout: 15,
              },
            ],
          },
        ],
      },
    }

    const dirtyPlugin = {
      name: 'demo-plugin',
      displayName: 'Demo Plugin',
      description: 'Plugin with disallowed legacy top-level keys.',
      version: '1.0.0',
      keywords: ['legacy', 'extra'],
      license: 'MIT',
      main: './index.js',
      suggestedPrompts: ['One', 'Two', 'Three', 'Four'],
    }

    writeFile(dir, 'CLAUDE.md', bloatedClaude)
    writeFile(dir, '.cursorrules', legacyCursorrules)
    writeFile(
      dir,
      '.agent/workflows/deploy-preview.md',
      '# Deploy Preview\n\nDeploy a preview environment and verify health endpoints before sharing.\n',
    )
    writeFile(dir, '.agents/scripts/guard.mjs', 'console.log(JSON.stringify({ decision: "allow" }))\n')
    writeFile(dir, '.agents/scripts/stop.mjs', 'console.log(JSON.stringify({ decision: "stop" }))\n')
    writeFile(dir, '.agents/hooks.json', JSON.stringify(invertedHooks, null, 2))
    writeFile(dir, '.agents/plugins/demo-plugin/plugin.json', JSON.stringify(dirtyPlugin, null, 2))
    writeFile(
      dir,
      '.agents/plugins/demo-plugin/hooks/hooks.json',
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ command: 'node -e "process.exit(0)"' }],
        },
      }),
    )

    const report = migrateToAntigravity(dir, { apply: true })
    assert.equal(report.ok, true)
    assert.equal(report.apply, true)

    // Originals remain intact (lossless migration).
    assert.equal(readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), bloatedClaude)
    assert.equal(readFileSync(path.join(dir, '.cursorrules'), 'utf8'), legacyCursorrules)
    assert.equal(existsSync(path.join(dir, '.agent', 'workflows', 'deploy-preview.md')), true)

    // Overwritten/staged files have backups under .agents/backups/*.bak.
    assert.equal(existsSync(path.join(dir, '.agents', 'backups', '.agents__hooks.json.bak')), true)
    assert.equal(existsSync(path.join(dir, '.agents', 'backups', '.agents__plugins__demo-plugin__plugin.json.bak')), true)
    assert.equal(existsSync(path.join(dir, '.agents', 'backups', '.agents__plugins__demo-plugin__hooks__hooks.json.bak')), true)

    // Slim AGENTS.md is under 4 KB and saves >80% always-on budget.
    const slimAgents = readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')
    assert.ok(Buffer.byteLength(slimAgents, 'utf8') < 4096)
    assert.ok(report.metrics.savingsPercent > 80)
    assert.ok(report.metrics.tokenSavingsPercent > 80)
    assert.match(slimAgents, /Core Redlines/)
    assert.match(slimAgents, /Build Commands/)

    // Every offloaded rule skill has SKILL.md + references/*.md.
    for (const skill of report.rules.skillsCreated) {
      assert.equal(existsSync(path.join(dir, skill.skillFile)), true)
      assert.equal(existsSync(path.join(dir, skill.referenceFile)), true)
    }

    // Legacy workflow upgraded to standard skill with YAML frontmatter.
    assert.equal(report.workflows.migrated.length, 1)
    const wfSkill = readFileSync(path.join(dir, report.workflows.migrated[0].skillFile), 'utf8')
    assert.match(wfSkill, /^---\nname: "deploy-preview"\ndescription: "/)

    // Normalized hooks.json has grouped PreToolUse and flat Stop.
    const fixedHooks = JSON.parse(readFileSync(path.join(dir, '.agents', 'hooks.json'), 'utf8'))
    assert.equal(Array.isArray(fixedHooks['repo-hooks'].PreToolUse[0].hooks), true)
    assert.equal(fixedHooks['repo-hooks'].PreToolUse[0].matcher, '*')
    assert.equal(fixedHooks['repo-hooks'].Stop[0].matcher, undefined)
    assert.equal(fixedHooks['repo-hooks'].Stop[0].hooks, undefined)
    assert.equal(fixedHooks['repo-hooks'].Stop[0].command, 'node ./scripts/stop.mjs')

    // Normalized plugin.json only keeps allowlisted top-level keys and <= 3 suggestedPrompts.
    const fixedPlugin = JSON.parse(readFileSync(path.join(dir, '.agents', 'plugins', 'demo-plugin', 'plugin.json'), 'utf8'))
    for (const key of Object.keys(fixedPlugin)) {
      assert.equal(ALLOWED_PLUGIN_TOP_LEVEL_KEYS.includes(key), true, `disallowed key remained: ${key}`)
    }
    assert.equal(fixedPlugin.suggestedPrompts.length, 3)

    // Native plugin hooks staged from hooks/hooks.json -> hooks.json (fixes PL002) and UserPromptSubmit -> PreInvocation.
    const pluginHooksPath = path.join(dir, '.agents', 'plugins', 'demo-plugin', 'hooks.json')
    assert.equal(existsSync(pluginHooksPath), true)
    const pluginHooks = JSON.parse(readFileSync(pluginHooksPath, 'utf8'))
    assert.ok(Array.isArray(pluginHooks['demo-plugin'].PreInvocation))

    // Both .agents/ and full repository root must pass antigravity-lint.mjs with 0 errors.
    const dotAgentsLint = lintAntigravity(path.join(dir, '.agents'))
    assert.equal(dotAgentsLint.counts.error, 0, JSON.stringify(dotAgentsLint.findings, null, 2))
    assert.equal(dotAgentsLint.ok, true)

    const rootLint = lintAntigravity(dir)
    assert.equal(rootLint.counts.error, 0, JSON.stringify(rootLint.findings, null, 2))
    assert.equal(rootLint.ok, true)

    // Re-running migration is idempotent and keeps 0 lint errors with no duplicate skills.
    const secondRun = migrateToAntigravity(dir, { apply: true })
    assert.equal(secondRun.rules.skillsCreated.length, report.rules.skillsCreated.length)
    assert.equal(lintAntigravity(path.join(dir, '.agents')).counts.error, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bloated root AGENTS.md (>24KB) and .windsurfrules (>10KB) are split safely without breaking code fences', () => {
  const dir = createTempDir('agy-migrate-agents-')
  try {
    const bloatedAgents = [
      '# AGENTS',
      '',
      '## Core Safety Rules',
      '',
      '- Always run verification before claiming done.',
      '',
      '```bash',
      '## Not a markdown heading inside code fence',
      'echo "hello"',
      '```',
      '',
      buildLongManualSection('Operations Manual', 120, 'ops'),
    ].join('\n')
    assert.ok(Buffer.byteLength(bloatedAgents, 'utf8') > 24000)

    const bloatedWindsurf = [
      '# Windsurf Rules',
      '',
      buildLongManualSection('Debugging Handbook', 55, 'windsurf-dbg'),
    ].join('\n')
    assert.ok(Buffer.byteLength(bloatedWindsurf, 'utf8') > 10 * 1024)

    writeFile(dir, 'AGENTS.md', bloatedAgents)
    writeFile(dir, '.windsurfrules', bloatedWindsurf)

    const report = migrateToAntigravity(dir, { apply: true })
    assert.equal(report.rules.bloatedFiles.length, 2)
    assert.equal(existsSync(path.join(dir, '.agents', 'backups', 'AGENTS.md.bak')), true)
    assert.equal(readFileSync(path.join(dir, '.agents', 'backups', 'AGENTS.md.bak'), 'utf8'), bloatedAgents)

    const slim = readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')
    assert.ok(Buffer.byteLength(slim, 'utf8') < 4096)
    const skillDirs = readdirSync(path.join(dir, '.agents', 'skills'))
    assert.equal(skillDirs.includes('not-a-markdown-heading-inside-code-fence'), false)
    assert.equal(lintAntigravity(dir, { strict: true }).ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizers handle legacy hooks/hooks.json path rebasing, invalid regex matchers, and CLI flags', () => {
  const hooksRes = normalizeHooksObject({
    hooks: {
      pre_tool_use: [
        { matcher: '[invalid-regex', command: 'node -e "process.exit(0)"', timeout: '12' },
      ],
      stop: {
        matcher: '*',
        hooks: [{ command: 'node -e "process.exit(0)"' }],
      },
      UnknownEvent: [{ command: 'echo skip' }],
    },
  })
  assert.equal(hooksRes.normalized['migrated-hooks'].PreToolUse[0].matcher, '*')
  assert.equal(hooksRes.normalized['migrated-hooks'].PreToolUse[0].hooks[0].timeout, 12)
  assert.equal(hooksRes.normalized['migrated-hooks'].Stop[0].command, 'node -e "process.exit(0)"')
  assert.equal(hooksRes.normalized['migrated-hooks'].UnknownEvent, undefined)
  assert.ok(hooksRes.warnings.some((w) => w.includes('UnknownEvent')))

  const pluginRes = normalizePluginObject({
    name: 'p1',
    keywords: ['drop-me'],
    engines: { node: '>=20' },
    version: '2.0.0',
  })
  assert.deepEqual(pluginRes.removedKeys, ['keywords', 'engines'])
  assert.deepEqual(pluginRes.normalized, { name: 'p1', version: '2.0.0' })

  assert.ok(estimateTokens('abcd') === 1)
  assert.ok(estimateTokens('中文') === 2)

  // Verify CLI --dry-run / --apply / path rebasing for hooks/hooks.json -> .agents/hooks.json
  const dir = createTempDir('agy-migrate-cli-')
  try {
    writeFile(dir, 'hooks/check.mjs', 'console.log(JSON.stringify({ decision: "allow" }))\n')
    writeFile(
      dir,
      'hooks/hooks.json',
      JSON.stringify({
        PreToolUse: [{ command: 'node ./check.mjs' }],
      }),
    )

    const dryCli = spawnSync(process.execPath, [SCRIPT_PATH, dir, '--json'], { encoding: 'utf8' })
    assert.equal(dryCli.status, 0, dryCli.stderr)
    const dryJson = JSON.parse(dryCli.stdout)
    assert.equal(dryJson.dryRun, true)
    assert.equal(existsSync(path.join(dir, '.agents', 'hooks.json')), false)

    const applyCli = spawnSync(process.execPath, [SCRIPT_PATH, dir, '--apply', '--json'], { encoding: 'utf8' })
    assert.equal(applyCli.status, 0, applyCli.stderr)
    const staged = JSON.parse(readFileSync(path.join(dir, '.agents', 'hooks.json'), 'utf8'))
    assert.equal(staged['migrated-hooks'].PreToolUse[0].hooks[0].command, 'node ../hooks/check.mjs')
    assert.equal(lintAntigravity(path.join(dir, '.agents'), { strict: true }).ok, true)

    const helpCli = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' })
    assert.equal(helpCli.status, 0)
    assert.match(helpCli.stdout, /--dry-run/)
    assert.match(helpCli.stdout, /--apply/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('红队回归：符号链接防逃逸、重复标题不丢失、二次运行保原稿、hook 去重与 plugin 校验', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-mig-rt-'))
  const outside = mkdtempSync(path.join(tmpdir(), 'agy-mig-out-'))
  try {
    // 1. Symlink escape rejected before touching external file
    writeFileSync(path.join(outside, 'target.md'), 'KEEP', 'utf8')
    writeFileSync(path.join(dir, 'CLAUDE.md'), '# Rules\n\n' + 'rule line.\n'.repeat(1200), 'utf8')
    symlinkSync(path.join(outside, 'target.md'), path.join(dir, 'AGENTS.md'))
    assert.throws(() => migrateToAntigravity(dir, { apply: true }), /symlink/i)
    assert.equal(readFileSync(path.join(outside, 'target.md'), 'utf8'), 'KEEP')
    rmSync(path.join(dir, 'AGENTS.md'))

    // 2. Duplicate ## Setup across CLAUDE.md and .cursorrules both survive budget_trim
    const setupAlpha = 'ALPHA_UNIQUE_SETUP_TOKEN ' + 'alpha '.repeat(120)
    const setupBeta = 'BETA_UNIQUE_SETUP_TOKEN ' + 'beta '.repeat(140)
    const coreFiller = [1, 2, 3, 4, 5].map((i) => `## Core Rule ${i}\n\n${'filler'.repeat(130)}_${i}`).join('\n\n')
    writeFileSync(path.join(dir, 'CLAUDE.md'), `## Setup\n\n${setupAlpha}\n\n${coreFiller}\n`, 'utf8')
    writeFileSync(path.join(dir, '.cursorrules'), `## Setup\n\n${setupBeta}\n`, 'utf8')
    const dupMig = migrateToAntigravity(dir, { apply: true })
    assert.equal(dupMig.ok, true)
    const allMigratedText =
      readFileSync(path.join(dir, 'AGENTS.md'), 'utf8') +
      '\n' +
      dupMig.rules.skillsCreated
        .map((s) => readFileSync(path.join(dir, s.referenceFile), 'utf8'))
        .join('\n')
    assert.match(allMigratedText, /ALPHA_UNIQUE_SETUP_TOKEN/)
    assert.match(allMigratedText, /BETA_UNIQUE_SETUP_TOKEN/)

    // 3. Re-running preserves original AGENTS.md via .agents/backups/AGENTS.md.bak
    const d2 = mkdtempSync(path.join(tmpdir(), 'agy-mig-rerun-'))
    try {
      writeFileSync(path.join(d2, 'CLAUDE.md'), '# Manual\n\n' + 'x'.repeat(15000), 'utf8')
      writeFileSync(path.join(d2, 'AGENTS.md'), '# Existing AGENTS\n\nKeep original sentinel RULE_99.\n', 'utf8')
      migrateToAntigravity(d2, { apply: true })
      const run2 = migrateToAntigravity(d2, { apply: true })
      const agents2 = readFileSync(path.join(d2, 'AGENTS.md'), 'utf8')
      const skills2 = run2.rules.skillsCreated
        .map((s) => readFileSync(path.join(d2, s.referenceFile), 'utf8'))
        .join('\n')
      assert.match(`${agents2}\n${skills2}`, /RULE_99/)
    } finally {
      rmSync(d2, { recursive: true, force: true })
    }

    // 4. normalizePluginObject flags invalid name & logo traversal; normalizeHooksObject slugifies keys
    const normPlug = normalizePluginObject({ name: '../evil', logo: '../../etc/passwd', extra: true })
    assert.ok(normPlug.warnings.some((w) => /Invalid plugin name/.test(w)))
    assert.ok(normPlug.warnings.some((w) => /Invalid plugin logo/.test(w)))
    assert.deepEqual(normPlug.removedKeys, ['extra'])

    const normHooks = normalizeHooksObject(
      { '../evil': { PreInvocation: [{ command: 'echo hi' }] } },
      { sourceDir: dir, destDir: dir, defaultHookName: 'fallback' },
    )
    assert.equal(Object.hasOwn(normHooks.normalized, '../evil'), false)
    assert.ok(Object.keys(normHooks.normalized).every((k) => /^[a-z0-9-]+$/.test(k)))

    // 5. Repeated runs do not grow colliding hook keys monotonically
    const d3 = mkdtempSync(path.join(tmpdir(), 'agy-mig-hook-'))
    try {
      mkdirSync(path.join(d3, '.agents'), { recursive: true })
      mkdirSync(path.join(d3, 'hooks'), { recursive: true })
      writeFileSync(path.join(d3, '.agents', 'hooks.json'), JSON.stringify({ 'migrated-hooks': { PreInvocation: [{ type: 'command', command: 'echo a' }] } }))
      writeFileSync(path.join(d3, 'hooks', 'hooks.json'), JSON.stringify({ 'migrated-hooks': { PreInvocation: [{ type: 'command', command: 'echo b' }] } }))
      migrateToAntigravity(d3, { apply: true })
      const c1 = Object.keys(JSON.parse(readFileSync(path.join(d3, '.agents', 'hooks.json'), 'utf8'))).length
      migrateToAntigravity(d3, { apply: true })
      const c2 = Object.keys(JSON.parse(readFileSync(path.join(d3, '.agents', 'hooks.json'), 'utf8'))).length
      assert.equal(c1, 2)
      assert.equal(c2, 2)
    } finally {
      rmSync(d3, { recursive: true, force: true })
    }

    // 6. --json error emits structured JSON to stdout (non-root only)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const ro = mkdtempSync(path.join(tmpdir(), 'agy-mig-ro-'))
      try {
        writeFileSync(path.join(ro, 'CLAUDE.md'), '# Big\n\n' + 'z'.repeat(12000), 'utf8')
        chmodSync(ro, 0o555)
        const res = spawnSync(process.execPath, [SCRIPT_PATH, ro, '--apply', '--json'], { encoding: 'utf8' })
        assert.equal(res.status, 1)
        const parsed = JSON.parse(res.stdout)
        assert.equal(parsed.ok, false)
        assert.equal(parsed.exitCode, 1)
      } finally {
        chmodSync(ro, 0o755)
        rmSync(ro, { recursive: true, force: true })
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
