import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderManagedBlock } from './antigravity-ignore.mjs'
import {
  DIMENSION_MAX_SCORES,
  DOCTOR_SCHEMA_VERSION,
  checkMcpReadiness,
  computeGrade,
  diagnoseAntigravity,
  formatAntigravityDoctorMarkdown,
} from './antigravity-doctor.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./antigravity-doctor.mjs', import.meta.url))
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..')

function createTempDir(prefix = 'agy-doctor-') {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function writeFile(root, rel, content, mode) {
  const full = path.join(root, rel)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
  if (mode !== undefined && process.platform !== 'win32') {
    chmodSync(full, mode)
  }
  return full
}

function runCli(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function createHealthyWorkspace(root) {
  writeFile(root, 'package.json', JSON.stringify({ name: 'healthy-ws', version: '1.0.0' }))
  writeFile(root, 'node_modules/pkg/index.js', 'module.exports = 1\n')
  writeFile(root, 'dist/bundle.js', 'console.log(1)\n')
  writeFile(root, '.antigravityignore', `${renderManagedBlock(['baseline', 'node'])}\n`)
  writeFile(root, 'GEMINI.md', '# Workspace Rules\n\nKeep modules small and focused.\n')
  writeFile(
    root,
    '.agents/rules/testing.md',
    '---\ntrigger: model_decision\ndescription: Testing conventions\n---\nRun node --test before committing.\n',
  )
  writeFile(
    root,
    '.agents/skills.json',
    JSON.stringify({ entries: [{ path: 'skills', include_only: ['demo-skill'] }] }, null, 2),
  )
  writeFile(
    root,
    'skills/demo-skill/SKILL.md',
    '---\nname: demo-skill\ndescription: Demonstrates healthy Antigravity skill structure.\n---\n# Demo Skill\n\nConcise guidance.\n',
  )
  writeFile(
    root,
    'plugins/demo/plugin.json',
    JSON.stringify(
      {
        name: 'demo-plugin',
        displayName: 'Demo Plugin',
        description: 'Clean plugin fixture.',
        version: '1.0.0',
      },
      null,
      2,
    ),
  )
  writeFile(
    root,
    'plugins/demo/hooks.json',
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
        },
      },
      null,
      2,
    ),
  )
  writeFile(root, 'plugins/demo/hooks/check.mjs', 'console.log(JSON.stringify({ decision: "allow" }))\n')
  writeFile(root, 'plugins/demo/bin/mcp-server', '#!/usr/bin/env sh\nexit 0\n', 0o755)
  writeFile(root, 'plugins/demo/server.mjs', 'console.log("ok")\n')
  writeFile(
    root,
    'plugins/demo/mcp_config.json',
    JSON.stringify(
      {
        mcpServers: {
          localBin: { command: '${PLUGIN_ROOT}/bin/mcp-server' },
          localNode: { command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'] },
          remoteHttp: { url: 'https://mcp.example.test/mcp' },
        },
      },
      null,
      2,
    ),
  )
  writeFile(
    root,
    '.agents/workflows/review.py',
    [
      'schema = {"type": "object", "properties": {"summary": {"type": "string"}}}',
      'result = await agent("Review the patch", schema=schema, model="flash")',
      'log(result)',
      '',
    ].join('\n'),
  )
}

test('computeGrade maps exact threshold boundaries to S/A/B/C/D', () => {
  assert.equal(computeGrade(100), 'S')
  assert.equal(computeGrade(95), 'S')
  assert.equal(computeGrade(94), 'A')
  assert.equal(computeGrade(85), 'A')
  assert.equal(computeGrade(84), 'B')
  assert.equal(computeGrade(70), 'B')
  assert.equal(computeGrade(69), 'C')
  assert.equal(computeGrade(55), 'C')
  assert.equal(computeGrade(54), 'D')
  assert.equal(computeGrade(0), 'D')
})

test('dimension max scores sum to exactly 100', () => {
  const total = Object.values(DIMENSION_MAX_SCORES).reduce((sum, n) => sum + n, 0)
  assert.equal(total, 100)
  assert.deepEqual(DIMENSION_MAX_SCORES, {
    rulesBudget: 25,
    indexNoiseIsolation: 20,
    customizationContracts: 25,
    workflowSafety: 15,
    mcpReadiness: 15,
  })
})

test('healthy workspace scores 100/100 Grade S with zero recommended actions', () => {
  const dir = createTempDir('agy-doctor-healthy-')
  try {
    createHealthyWorkspace(dir)
    const report = diagnoseAntigravity(dir)
    assert.equal(report.schemaVersion, DOCTOR_SCHEMA_VERSION)
    assert.equal(report.score, 100)
    assert.equal(report.grade, 'S')
    assert.equal(report.ok, true)
    assert.equal(report.exitCode, 0)
    assert.equal(report.counts.error, 0)
    assert.equal(report.counts.warn, 0)
    assert.equal(report.recommendedActions.length, 0)
    assert.equal(report.dimensions.rulesBudget.score, 25)
    assert.equal(report.dimensions.indexNoiseIsolation.score, 20)
    assert.equal(report.dimensions.customizationContracts.score, 25)
    assert.equal(report.dimensions.workflowSafety.score, 15)
    assert.equal(report.dimensions.mcpReadiness.score, 15)
    assert.equal(report.dimensions.mcpReadiness.details.networkRequests, 0)
    assert.equal(report.dimensions.workflowSafety.details.filesScanned, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing target directory returns structured Grade D failure report', () => {
  const missing = path.join(tmpdir(), `agy-doctor-nonexistent-${Date.now()}-${Math.random()}`)
  const report = diagnoseAntigravity(missing)
  assert.equal(report.missing, true)
  assert.equal(report.ok, false)
  assert.equal(report.exitCode, 1)
  assert.equal(report.score, 0)
  assert.equal(report.grade, 'D')
  assert.equal(report.findings[0].ruleId, 'AG001')
})

test('dimension 1 detects 24KB truncation (direct and @include) and 20K token demotion risk', () => {
  const dir = createTempDir('agy-doctor-rules-')
  try {
    writeFile(dir, '.antigravityignore', `${renderManagedBlock(['baseline'])}\n`)
    writeFile(dir, 'docs/large.md', `${'x'.repeat(24500)}\n`)
    writeFile(dir, 'GEMINI.md', '# Root\n@[large](docs/large.md)\n')

    const truncReport = diagnoseAntigravity(dir)
    const rulesDim = truncReport.dimensions.rulesBudget
    assert.equal(rulesDim.details.truncatedFileCount, 1)
    assert.ok(rulesDim.score <= 15)
    assert.ok(rulesDim.findings.some((f) => f.ruleId === 'RB001' && f.severity === 'error'))
    assert.ok(
      truncReport.recommendedActions.some((a) => a.command === 'agent-delivery agy-migrate --dry-run'),
    )
    assert.equal(truncReport.ok, false)

    // Now replace with three non-truncated files (< 24,000 B each) whose combined CJK-aware tokens exceed 20,000.
    rmSync(path.join(dir, 'docs/large.md'))
    writeFile(dir, 'GEMINI.md', `${'规'.repeat(7000)}\n`)
    writeFile(dir, 'AGENTS.md', `${'则'.repeat(7000)}\n`)
    writeFile(dir, 'sub/AGENTS.md', `${'条'.repeat(7000)}\n`)

    const overBudget = diagnoseAntigravity(dir)
    const obDim = overBudget.dimensions.rulesBudget
    assert.equal(obDim.details.truncatedFileCount, 0)
    assert.equal(obDim.details.poolStatus, 'over_budget')
    assert.equal(obDim.details.demotionLikely, true)
    assert.ok(obDim.score <= 15)
    assert.equal(overBudget.ok, true)

    const strictOverBudget = diagnoseAntigravity(dir, { strictAntigravityTokens: true })
    assert.equal(strictOverBudget.ok, false)
    assert.ok(
      strictOverBudget.dimensions.rulesBudget.findings.some(
        (f) => f.ruleId === 'RB002' && f.severity === 'error',
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dimension 1 detects invalid .agents/skills.json manifest and still produces remediation action', () => {
  const dir = createTempDir('agy-doctor-manifest-')
  try {
    writeFile(dir, '.antigravityignore', `${renderManagedBlock(['baseline'])}\n`)
    writeFile(dir, '.agents/skills.json', '{"entries": "not-an-array"}\n')
    const report = diagnoseAntigravity(dir)
    assert.ok(report.dimensions.rulesBudget.score < 25)
    assert.ok(report.dimensions.rulesBudget.findings.some((f) => f.ruleId === 'RB003'))
    assert.ok(report.recommendedActions.some((a) => a.dimension === 'rulesBudget'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dimension 2 audits depth-3 substack noise dirs and ranks ignore fix highest ROI', () => {
  const dir = createTempDir('agy-doctor-ignore-')
  try {
    writeFile(dir, 'apps/web/package.json', '{}')
    writeFile(dir, 'apps/web/node_modules/a/index.js', '1')
    writeFile(dir, 'crates/core/Cargo.toml', '[package]\nname="core"\n')
    writeFile(dir, 'crates/core/target/debug/out', '1')

    const missingReport = diagnoseAntigravity(dir)
    const ignoreDim = missingReport.dimensions.indexNoiseIsolation
    assert.equal(ignoreDim.details.status, 'missing')
    assert.equal(ignoreDim.score, 0)
    assert.ok(ignoreDim.details.missingHighNoiseDirs.includes('apps/web/node_modules/'))
    assert.ok(ignoreDim.details.missingHighNoiseDirs.includes('crates/core/target/'))
    assert.equal(missingReport.recommendedActions[0].command, 'agent-delivery antigravity-ignore --apply --exclude-local')
    assert.equal(missingReport.recommendedActions[0].estimatedPointsGain, 20)

    // Drifted ignore covering only node but missing rust.
    writeFile(dir, '.antigravityignore', `${renderManagedBlock(['baseline', 'node'])}\n`)
    const driftedReport = diagnoseAntigravity(dir)
    const dDim = driftedReport.dimensions.indexNoiseIsolation
    assert.equal(dDim.details.status, 'drifted')
    assert.ok(dDim.score > 0 && dDim.score < 20)
    assert.deepEqual(dDim.details.missingStacks, ['rust'])

    // Aligned ignore covering both node and rust.
    writeFile(dir, '.antigravityignore', `${renderManagedBlock(['baseline', 'rust', 'node'])}\n`)
    const alignedReport = diagnoseAntigravity(dir)
    assert.equal(alignedReport.dimensions.indexNoiseIsolation.score, 20)
    assert.equal(alignedReport.dimensions.indexNoiseIsolation.details.missingHighNoiseDirs.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dimension 2 handles custom .antigravityignore and malformed managed markers gracefully', () => {
  const dir = createTempDir('agy-doctor-ignore-edge-')
  try {
    writeFile(dir, 'package.json', '{}')
    writeFile(dir, 'node_modules/x/index.js', '1')
    writeFile(dir, '.antigravityignore', '**/node_modules/\n')

    const customReport = diagnoseAntigravity(dir)
    assert.equal(customReport.dimensions.indexNoiseIsolation.details.status, 'custom')
    assert.equal(customReport.dimensions.indexNoiseIsolation.details.coverageRatio, 1)
    assert.ok(customReport.dimensions.indexNoiseIsolation.score >= 18)

    writeFile(dir, '.antigravityignore', '# BEGIN AGENT-DELIVERY-ANTIGRAVITY-IGNORE\nnode_modules/\n')
    const driftedMarker = diagnoseAntigravity(dir)
    assert.equal(driftedMarker.dimensions.indexNoiseIsolation.details.status, 'drifted')
    assert.ok(driftedMarker.dimensions.indexNoiseIsolation.score < 20)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dimension 3 catches hooks/plugin/sidecar/skills/json contract traps without double-counting MCP or workflows', () => {
  const dir = createTempDir('agy-doctor-contracts-')
  try {
    writeFile(dir, '.antigravityignore', `${renderManagedBlock(['baseline'])}\n`)
    writeFile(
      dir,
      'plugins/bad/plugin.json',
      JSON.stringify({ name: 'bad-plugin', unknownKey: true }),
    )
    writeFile(
      dir,
      'plugins/bad/hooks/hooks.json',
      JSON.stringify({
        g: {
          PreToolUse: [{ type: 'command', command: 'echo hi' }],
        },
      }),
    )
    writeFile(
      dir,
      'plugins/bad/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          legacy: { url: 'https://mcp.example.test/sse' },
        },
      }),
    )
    writeFile(
      dir,
      'skills/broken/SKILL.md',
      '# Missing frontmatter\n',
    )
    writeFile(
      dir,
      '.agents/skills.json',
      JSON.stringify({ entries: [{ path: '../skills', include_only: ['demo-*'] }] }),
    )
    writeFile(
      dir,
      '.agents/workflows/bad.py',
      'from .local_helper import run\n',
    )

    const report = diagnoseAntigravity(dir)
    const cRules = new Set(report.dimensions.customizationContracts.findings.map((f) => f.ruleId))
    assert.ok(cRules.has('PL001'))
    assert.ok(cRules.has('PL002'))
    assert.ok(cRules.has('HK002'))
    assert.ok(cRules.has('SK001'))
    assert.ok(cRules.has('JS001'))
    // Strictly disjoint from MC*, WF*, RB*.
    assert.equal(cRules.has('MC001'), false)
    assert.equal(cRules.has('WF002'), false)
    assert.equal(cRules.has('RB001'), false)
    assert.equal(report.dimensions.mcpReadiness.findings.some((f) => f.ruleId === 'MC001'), true)
    assert.equal(report.dimensions.workflowSafety.findings.some((f) => f.ruleId === 'WF002'), true)
    assert.ok(
      report.recommendedActions.some((a) => a.command === 'agent-delivery agy-migrate --dry-run'),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dimension 4 auto-scans .agents/ and skills/ python workflow scripts', () => {
  const dir = createTempDir('agy-doctor-wf-')
  try {
    writeFile(dir, '.antigravityignore', `${renderManagedBlock(['baseline'])}\n`)
    writeFile(dir, '.agents/inline_flow.py', 'res = await agent("No schema provided")\n')
    writeFile(dir, 'skills/demo/flow.py', 'ask_question("Need input")\n')
    writeFile(dir, 'scripts/unrelated.py', 'from .local import ignored\n')

    const report = diagnoseAntigravity(dir)
    const wfDim = report.dimensions.workflowSafety
    assert.equal(wfDim.details.filesScanned, 2)
    assert.ok(wfDim.score < 15)
    const ruleIds = new Set(wfDim.findings.map((f) => f.ruleId))
    assert.ok(ruleIds.has('WF003'))
    assert.ok(ruleIds.has('WF007'))
    assert.ok(wfDim.details.scannedFiles.includes('.agents/inline_flow.py'))
    assert.ok(wfDim.details.scannedFiles.includes('skills/demo/flow.py'))
    assert.equal(wfDim.details.scannedFiles.includes('scripts/unrelated.py'), false)
    assert.ok(report.recommendedActions.some((a) => a.command.startsWith('agent-delivery workflow-lint ')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dimension 5 checks ${PLUGIN_ROOT}, PATH binaries, permissions, args, /sse, and stays < 50ms with zero network I/O', () => {
  const dir = createTempDir('agy-doctor-mcp-')
  const fakeBinDir = createTempDir('agy-doctor-bin-')
  try {
    writeFile(fakeBinDir, 'custom-mcp', '#!/usr/bin/env sh\nexit 0\n', 0o755)
    writeFile(dir, 'bin/root-only', '#!/usr/bin/env sh\nexit 0\n', 0o755)
    writeFile(dir, 'plugins/p1/bin/exec-ok', '#!/usr/bin/env sh\nexit 0\n', 0o755)
    writeFile(dir, 'plugins/p1/bin/not-exec', '#!/usr/bin/env sh\nexit 0\n', 0o644)
    writeFile(
      dir,
      'plugins/p1/.antigravity-plugin/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          pluginExecOk: { command: '${PLUGIN_ROOT}/bin/exec-ok' },
          pluginRootNoFallback: { command: '${PLUGIN_ROOT}/bin/root-only' },
          pluginNotExec: { command: '${PLUGIN_ROOT}/bin/not-exec' },
          pathOk: { command: 'custom-mcp' },
          pathMissing: { command: 'definitely-missing-mcp-bin-xyz' },
          argMissing: { command: 'custom-mcp', args: ['${PLUGIN_ROOT}/missing.mjs'] },
          envPlaceholder: { command: '${DYNAMIC_MCP_BIN}/srv', url: 'https://${DYNAMIC_HOST}/mcp' },
          httpOk: { url: 'https://nonexistent.invalid/mcp' },
          sseUrl: { url: 'https://nonexistent.invalid/api/sse?token=abc' },
          sseServerUrl: { serverUrl: 'https://nonexistent.invalid/sse/' },
          badScheme: { url: 'ws://nonexistent.invalid/mcp' },
          emptyTransport: {},
        },
      }),
    )

    const result = checkMcpReadiness(dir, { pathEnv: fakeBinDir })
    assert.equal(result.details.networkRequests, 0)
    assert.ok(result.details.durationMs < 50, `Expected < 50ms, got ${result.details.durationMs}ms`)
    assert.equal(result.score, 0)

    const byServer = new Map(result.details.servers.map((s) => [s.name, s]))
    assert.equal(byServer.get('pluginExecOk').status, 'ok')
    assert.equal(byServer.get('pathOk').status, 'ok')
    assert.equal(byServer.get('httpOk').status, 'ok')
    assert.equal(byServer.get('envPlaceholder').status, 'ok')
    assert.equal(byServer.get('pluginRootNoFallback').status, 'error')
    assert.equal(byServer.get('pathMissing').status, 'error')
    assert.equal(byServer.get('sseUrl').status, 'error')
    assert.equal(byServer.get('sseServerUrl').status, 'error')
    assert.equal(byServer.get('emptyTransport').status, 'error')
    assert.equal(byServer.get('badScheme').status, 'warn')
    assert.equal(byServer.get('argMissing').status, 'warn')
    if (process.platform !== 'win32') {
      assert.equal(byServer.get('pluginNotExec').status, 'warn')
      assert.ok(result.findings.some((f) => f.ruleId === 'MC003'))
    }
    assert.ok(result.findings.some((f) => f.ruleId === 'MC004'))
    assert.ok(result.findings.filter((f) => f.ruleId === 'MC001' && /SSE/i.test(f.message)).length === 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(fakeBinDir, { recursive: true, force: true })
  }
})

test('dimension 5 flags invalid JSON in mcp_config.json', () => {
  const dir = createTempDir('agy-doctor-mcp-json-')
  try {
    writeFile(dir, 'mcp_config.json', '{ invalid json')
    const result = checkMcpReadiness(dir)
    assert.equal(result.status, 'fail')
    assert.equal(result.score, 10)
    assert.equal(result.findings[0].ruleId, 'MC001')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('empty workspace gets Grade A with ignore and scaffold suggestions, and legacy CLAUDE.md triggers agy-migrate', () => {
  const emptyDir = createTempDir('agy-doctor-empty-')
  const legacyDir = createTempDir('agy-doctor-legacy-')
  try {
    const emptyReport = diagnoseAntigravity(emptyDir)
    assert.equal(emptyReport.score, 92)
    assert.equal(emptyReport.grade, 'A')
    assert.ok(emptyReport.recommendedActions.some((a) => a.command === 'agent-delivery antigravity-ignore --apply --exclude-local'))
    assert.ok(emptyReport.recommendedActions.some((a) => a.command === 'agent-delivery agy-scaffold --dry-run'))

    writeFile(legacyDir, 'CLAUDE.md', '# Legacy instructions\n')
    const legacyReport = diagnoseAntigravity(legacyDir)
    assert.ok(legacyReport.recommendedActions.some((a) => a.command === 'agent-delivery agy-migrate --dry-run'))

    // Verify ROI descending order.
    for (let i = 1; i < legacyReport.recommendedActions.length; i += 1) {
      assert.ok(legacyReport.recommendedActions[i - 1].roi >= legacyReport.recommendedActions[i].roi)
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true })
    rmSync(legacyDir, { recursive: true, force: true })
  }
})

test('Markdown report and CLI flags (--json, --markdown, --strict, --help) work end-to-end', () => {
  const dir = createTempDir('agy-doctor-cli-')
  try {
    createHealthyWorkspace(dir)
    // Add one warning (missing .antigravityignore) to verify --strict exits 1 while default exits 0.
    rmSync(path.join(dir, '.antigravityignore'))

    const jsonRes = runCli([dir, '--json'])
    assert.equal(jsonRes.status, 1) // exposed node_modules/ & dist/ => error
    const parsed = JSON.parse(jsonRes.stdout)
    assert.equal(parsed.schemaVersion, DOCTOR_SCHEMA_VERSION)
    assert.equal(parsed.dimensionList.length, 5)
    assert.ok(parsed.recommendedActions.length >= 1)

    const md = formatAntigravityDoctorMarkdown(parsed)
    assert.match(md, /^# Antigravity Health Report — /m)
    assert.match(md, /## Dimension Breakdown/)
    assert.match(md, /## Recommended Actions \(ROI-Sorted\)/)
    assert.match(md, /agent-delivery antigravity-ignore --apply --exclude-local/)
    assert.equal(md.includes(dir), false)

    // Remove noise dirs so missing .antigravityignore is a warning (not error).
    rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true })
    rmSync(path.join(dir, 'dist'), { recursive: true, force: true })
    const defaultMd = runCli([dir, '--markdown'])
    assert.equal(defaultMd.status, 0)
    assert.match(defaultMd.stdout, /# Antigravity Health Report/)

    const strictRes = runCli([dir, '--strict'])
    assert.equal(strictRes.status, 1)

    const helpRes = runCli(['--help'])
    assert.equal(helpRes.status, 0)
    assert.match(helpRes.stdout, /Usage: node scripts\/antigravity-doctor\.mjs/)

    const badArgRes = runCli(['--does-not-exist'])
    assert.equal(badArgRes.status, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('diagnoseAntigravity runs cleanly against repository root itself', () => {
  const report = diagnoseAntigravity(REPO_ROOT)
  assert.equal(report.schemaVersion, DOCTOR_SCHEMA_VERSION)
  assert.equal(report.dimensionList.length, 5)
  assert.ok(report.score >= 0 && report.score <= 100)
  assert.ok(['S', 'A', 'B', 'C', 'D'].includes(report.grade))
  assert.ok(report.dimensions.mcpReadiness.details.durationMs < 50)
})

test('red-team regressions: traversal, empty --target=, Chinese RB001 path, quoted workflow-lint cmd, ..foo.md, trigger advice', () => {
  const dir = createTempDir('agy-doctor-redteam-')
  const outside = createTempDir('agy-doctor-outside-')
  try {
    writeFile(dir, '.antigravityignore', `${renderManagedBlock(['baseline'])}\n`)
    writeFile(outside, 'escape.sh', '#!/usr/bin/env sh\nexit 0\n', 0o755)
    writeFile(outside, 'escape.mjs', 'console.log(1)\n')
    writeFile(
      dir,
      'plugins/t/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          cmdEscape: { command: '${PLUGIN_ROOT}/../../../../etc/hosts' },
          argEscape: { command: 'node', args: ['${PLUGIN_ROOT}/../../../../etc/hosts'] },
          relEscape: { command: '../../../../../../etc/hosts' },
        },
      }),
    )
    symlinkSync(path.join(outside, 'escape.sh'), path.join(dir, 'plugins/t/link-escape.sh'))
    const linkCfgDir = path.join(dir, 'plugins/sym')
    writeFile(
      linkCfgDir,
      'mcp_config.json',
      JSON.stringify({
        mcpServers: {
          symCmd: { command: '${PLUGIN_ROOT}/../../t/link-escape.sh' },
        },
      }),
    )

    const mcpRes = checkMcpReadiness(dir)
    const byName = new Map(mcpRes.details.servers.map((s) => [s.name, s]))
    assert.equal(byName.get('cmdEscape').status, 'error')
    assert.equal(byName.get('argEscape').status, 'error')
    assert.equal(byName.get('relEscape').status, 'error')
    assert.equal(byName.get('symCmd').status, 'error')
    assert.ok(mcpRes.findings.filter((f) => /escapes allowed root/i.test(f.message)).length >= 4)

    // Empty --target= must fail instead of falling back to cwd.
    const emptyTargetCli = runCli(['--target='])
    assert.equal(emptyTargetCli.status, 1)
    assert.match(emptyTargetCli.stderr, /must not be empty/i)
    const emptyDirect = diagnoseAntigravity('')
    assert.equal(emptyDirect.ok, false)
    assert.equal(emptyDirect.missing, true)
    assert.equal(emptyDirect.findings[0].ruleId, 'AG001')

    // Chinese RB001 truncation message extracts file path, and RB002 omits undocumented glob/manual triggers.
    writeFile(dir, 'GEMINI.md', `${'x'.repeat(24500)}\n`)
    writeFile(dir, 'AGENTS.md', `${'规'.repeat(12000)}\n`)
    const rbReport = diagnoseAntigravity(dir)
    const rb001Files = rbReport.dimensions.rulesBudget.findings
      .filter((f) => f.ruleId === 'RB001')
      .map((f) => f.file)
    assert.ok(rb001Files.includes('GEMINI.md'))
    assert.ok(rb001Files.includes('AGENTS.md'))
    const rb002 = rbReport.dimensions.rulesBudget.findings.find((f) => f.ruleId === 'RB002')
    assert.ok(rb002)
    assert.doesNotMatch(rb002.suggestion, /glob|manual/)
    assert.match(rb002.suggestion, /trigger: model_decision/)

    // Workflow dir names with spaces/semicolons must be quoted in recommended workflow-lint command.
    const wfBadDir = '.agents/wf dir;echo'
    writeFile(dir, `${wfBadDir}/..foo.py`, 'res = await agent("No schema")\n')
    const wfReport = diagnoseAntigravity(dir)
    const wfAction = wfReport.recommendedActions.find((a) => a.id === 'run-workflow-lint')
    assert.ok(wfAction)
    assert.ok(wfAction.command.includes(`'${wfBadDir}'`), `Expected quoted dir in: ${wfAction.command}`)
    assert.ok(wfReport.dimensions.workflowSafety.details.scannedFiles.some((f) => f.endsWith('/..foo.py')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
