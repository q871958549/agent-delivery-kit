#!/usr/bin/env node

// 零第三方依赖统一入口 CLI（agent-delivery v0.6.1）：
//   agent-delivery doctor [--repo <path>] [--json]
//   agent-delivery init   [--target <dir>] [--profile <mcp|github|gitea|forgejo|blue-green|all>] [--force] [--json]
//   agent-delivery risk   --base <ref> [--repo <path>] [--head HEAD] [--json]

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const CLI_VERSION = '0.6.1'
export const VALID_PROFILES = Object.freeze(['mcp', 'github', 'gitea', 'forgejo', 'blue-green', 'all'])

function resolveExistingModule(candidates) {
  for (const rel of candidates) {
    const abs = path.resolve(__dirname, rel)
    if (existsSync(abs)) {
      return pathToFileURL(abs).href
    }
  }
  throw new Error(`无法定位依赖模块，已尝试: ${candidates.join(', ')}`)
}

const [efMod, infraMod, budgetMod, hygieneMod] = await Promise.all([
  import(
    resolveExistingModule([
      './classify-ef-migrations.mjs',
      '../packages/gitea-refinery-kit/src/ci/classify-ef-migrations.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      './classify-infra-surface.mjs',
      '../packages/gitea-refinery-kit/src/ci/classify-infra-surface.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      '../check-agent-context-budget.mjs',
      '../packages/agent-worktree-governor/scripts/check-agent-context-budget.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      '../check-repo-hygiene-ratchet.mjs',
      '../packages/agent-worktree-governor/scripts/check-repo-hygiene-ratchet.mjs',
    ])
  ),
])

function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

export function parseSemverTuple(raw) {
  const m = String(raw || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)]
}

export function compareSemver(a, b) {
  if (!a || !b) return -1
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) > (b[i] || 0)) return 1
    if ((a[i] || 0) < (b[i] || 0)) return -1
  }
  return 0
}

function probeCommandVersion(bin, args, { env } = {}) {
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(env ? { env } : {}),
  })
  if (res.error || res.status !== 0) {
    return null
  }
  const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
  const firstLine = text.split(/\r?\n/).find(Boolean) || ''
  return { raw: firstLine, tuple: parseSemverTuple(text) }
}

function findBashBinary() {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      'C:\\Git\\bin\\bash.exe',
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate
      }
    }
    return null
  }
  return 'bash'
}

function hasGitRoot(dir) {
  return existsSync(path.join(dir, '.git'))
}

function resolveCommitSha(repoRoot, ref) {
  const trimmed = String(ref ?? '').trim()
  if (!trimmed) {
    throw new Error('Git ref 不能为空')
  }
  return execFileSync('git', ['rev-parse', '--verify', `${trimmed}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export function runDoctor({ repoRoot = process.cwd() } = {}) {
  const absRepo = path.resolve(String(repoRoot || process.cwd()))
  if (!existsSync(absRepo)) {
    throw new Error(`repo 路径不存在: ${absRepo}`)
  }

  const nodeTuple = parseSemverTuple(process.versions.node)
  const nodeOk = compareSemver(nodeTuple, [20, 0, 0]) >= 0

  const gitInfo = probeCommandVersion('git', ['--version'])
  const gitOk = Boolean(gitInfo && compareSemver(gitInfo.tuple, [2, 38, 0]) >= 0)

  const pyInfo =
    probeCommandVersion('python3', ['--version']) ||
    probeCommandVersion('python', ['--version'])
  const pyOk = Boolean(pyInfo && compareSemver(pyInfo.tuple, [3, 11, 0]) >= 0)

  const pwshInfo = probeCommandVersion('pwsh', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    '$PSVersionTable.PSVersion.ToString()',
  ])

  const bashBin = findBashBinary()
  const bashInfo = bashBin ? probeCommandVersion(bashBin, ['--version']) : null

  let repoChecks
  if (!hasGitRoot(absRepo)) {
    repoChecks = {
      skipped: true,
      reason: 'not-a-git-repo',
      repoRoot: absRepo,
    }
  } else {
    const budgetBaselinePath = path.join(absRepo, 'scripts/agent-context-budget-baseline.json')
    const budgetBaseline = existsSync(budgetBaselinePath)
      ? JSON.parse(readFileSync(budgetBaselinePath, 'utf8'))
      : {
          schemaVersion: 1,
          caps: budgetMod.DEFAULT_CAPS,
          rulePool: budgetMod.DEFAULT_RULE_POOL_CAPS,
          totalBudget: budgetMod.DEFAULT_TOTAL_BUDGET_CAPS,
          grandfathered: {},
        }
    const records = budgetMod.measureAutoLoadedFiles(absRepo)
    const budgetResult = budgetMod.evaluateBudget(records, budgetBaseline)
    const headroom = JSON.parse(budgetMod.renderRulesHeadroom(budgetResult, { json: true }))

    const hygieneBaselinePath = path.join(absRepo, 'scripts/repo-hygiene-baseline.json')
    const hygieneBaseline = existsSync(hygieneBaselinePath)
      ? JSON.parse(readFileSync(hygieneBaselinePath, 'utf8'))
      : {
          schemaVersion: 1,
          docsRootLegacyAdhoc: [],
          legacyRestrictedBinaries: [],
          scriptsTopLevelLegacyNonStandard: [],
        }
    const snapshot = hygieneMod.collectRepoHygieneSnapshot(absRepo)
    const hygieneResult = hygieneMod.evaluateRepoHygiene(snapshot, hygieneBaseline)

    repoChecks = {
      skipped: false,
      repoRoot: absRepo,
      contextBudget: {
        ok: Boolean(budgetResult.ok),
        fileCount: budgetResult.fileCount,
        totalBytes: budgetResult.totalBytes,
        errors: budgetResult.errors,
        warnings: budgetResult.warnings,
        headroom,
      },
      repoHygiene: {
        ok: Boolean(hygieneResult.ok),
        errors: hygieneResult.errors,
        snapshot,
      },
    }
  }

  const tools = {
    node: {
      required: '>=20.0.0',
      found: process.version,
      ok: nodeOk,
    },
    git: {
      required: '>=2.38.0',
      found: gitInfo?.raw || null,
      ok: gitOk,
    },
    python: {
      required: '>=3.11.0 (optional for autopilot/GC)',
      found: pyInfo?.raw || null,
      ok: pyOk,
      optional: true,
    },
    pwsh: {
      required: 'optional (for Windows worktree lifecycle scripts)',
      found: pwshInfo?.raw || null,
      ok: Boolean(pwshInfo),
      optional: true,
    },
    bash: {
      required: 'optional (for shell syntax checks & cutover scripts)',
      found: bashInfo?.raw || null,
      ok: Boolean(bashInfo),
      optional: true,
    },
  }

  const repoOk = repoChecks.skipped
    ? true
    : Boolean(repoChecks.contextBudget.ok && repoChecks.repoHygiene.ok)

  return {
    schemaVersion: 1,
    cliVersion: CLI_VERSION,
    platform: process.platform,
    ok: Boolean(nodeOk && gitOk && repoOk),
    runtimeOk: Boolean(nodeOk && gitOk),
    repoOk,
    tools,
    repoChecks,
  }
}

function buildWorkflowRiskGateTemplate(forgeLabel) {
  return normalizeLf(`name: Agent Delivery Risk Gate (${forgeLabel})

on:
  pull_request:
    branches: [main, master]

jobs:
  delivery-risk-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: Classify EF Migrations & Infra Surface
        run: |
          npx --yes agent-delivery-kit risk \\
            --repo . \\
            --base "origin/\${{ github.base_ref }}" \\
            --head HEAD \\
            --json
`)
}

function buildInitTemplates({ mcpCommand = 'npx', mcpArgs = ['-y', 'agent-delivery-kit', 'agent-delivery-mcp'] } = {}) {
  return {
    mcp: [
      [
        '.mcp.json',
        JSON.stringify(
          {
            mcpServers: {
              'agent-delivery': {
                command: mcpCommand,
                args: mcpArgs,
              },
            },
          },
          null,
          2,
        ) + '\n',
      ],
    ],
    github: [['.github/workflows/agent-delivery-risk-gate.yml', buildWorkflowRiskGateTemplate('GitHub')]],
    gitea: [['.gitea/workflows/agent-delivery-risk-gate.yml', buildWorkflowRiskGateTemplate('Gitea')]],
    forgejo: [['.forgejo/workflows/agent-delivery-risk-gate.yml', buildWorkflowRiskGateTemplate('Forgejo')]],
    'blue-green': [
      [
        'ops/blue-green/.env.example',
        normalizeLf(`# Blue-green deployment cutover defaults (copy to .env and customize for your host)
ACTIVE_SLOT_FILE=/srv/app/active-slot.caddy
APP_BLUE_UPSTREAM=app-blue:8080
APP_GREEN_UPSTREAM=app-green:8080
HEALTH_PROBE_PATH=/health/live
DRY_RUN=false
`),
      ],
      [
        'ops/prometheus/delivery-alerts.yml',
        normalizeLf(`groups:
  - name: delivery-north-star
    rules:
      - alert: DeliveryExporterStale
        expr: (time() - delivery_exporter_last_success_timestamp_seconds) > 86400
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "Delivery observability exporter stale for >24h"
      - alert: DeliveryZeroDowntimeStreakBroken
        expr: delivery_blue_green_consecutive_zero_downtime_runs < 1
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "Zero-downtime blue-green deployment streak reset"
`),
      ],
    ],
  }
}

export function runInit({ targetDir = process.cwd(), profile = 'all', force = false } = {}) {
  const rawProfile = String(profile || 'all').trim().toLowerCase()
  const requestedProfiles = rawProfile
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  if (requestedProfiles.length === 0) {
    throw new Error(`profile 不能为空，可选值: ${VALID_PROFILES.join(', ')}`)
  }
  for (const p of requestedProfiles) {
    if (!VALID_PROFILES.includes(p)) {
      throw new Error(`未知 init profile: ${p}（可选值: ${VALID_PROFILES.join(', ')}）`)
    }
  }

  const expandedProfiles = requestedProfiles.includes('all')
    ? ['mcp', 'github', 'gitea', 'forgejo', 'blue-green']
    : [...new Set(requestedProfiles)]

  const absTarget = path.resolve(String(targetDir || process.cwd()))
  mkdirSync(absTarget, { recursive: true })

  const templatesByProfile = buildInitTemplates()
  const written = []
  const skipped = []
  const overwritten = []
  const files = []

  for (const p of expandedProfiles) {
    for (const [relPath, content] of templatesByProfile[p]) {
      const destPath = path.join(absTarget, relPath)
      const alreadyExists = existsSync(destPath)
      if (alreadyExists && !force) {
        skipped.push(relPath)
        files.push({ path: relPath, status: 'skipped', profile: p })
        continue
      }
      mkdirSync(path.dirname(destPath), { recursive: true })
      writeFileSync(destPath, normalizeLf(content), 'utf8')
      if (alreadyExists) {
        overwritten.push(relPath)
        files.push({ path: relPath, status: 'overwritten', profile: p })
      } else {
        written.push(relPath)
        files.push({ path: relPath, status: 'written', profile: p })
      }
    }
  }

  return {
    schemaVersion: 1,
    cliVersion: CLI_VERSION,
    ok: true,
    targetDir: absTarget,
    profiles: expandedProfiles,
    force: Boolean(force),
    written,
    overwritten,
    skipped,
    files,
  }
}

export function runRisk({ repoRoot = process.cwd(), baseRef, headRef = 'HEAD' } = {}) {
  const absRepo = path.resolve(String(repoRoot || process.cwd()))
  if (!existsSync(absRepo)) {
    throw new Error(`repoRoot 不存在: ${absRepo}`)
  }
  if (!baseRef || !String(baseRef).trim()) {
    throw new Error('risk 命令必须指定 --base <ref>')
  }

  const baseSha = resolveCommitSha(absRepo, baseRef)
  const headSha = resolveCommitSha(absRepo, headRef || 'HEAD')
  const migrations = efMod.classifyGitRangeMigrations({ repoRoot: absRepo, baseSha, headSha })
  const infra = infraMod.classifyGitRangeInfra({ repoRoot: absRepo, baseSha, headSha })
  const autoDeployEligible = Boolean(migrations?.autoDeployEligible && infra?.autoDeployEligible)

  const blockingReasons = []
  if (Array.isArray(migrations?.reasons) && !migrations?.autoDeployEligible) {
    blockingReasons.push(...migrations.reasons)
  } else if (!migrations?.autoDeployEligible) {
    blockingReasons.push(`Migration level ${migrations?.level || 'unknown'} requires manual gate`)
  }
  if (Array.isArray(infra?.reasons) && !infra?.autoDeployEligible) {
    blockingReasons.push(...infra.reasons)
  } else if (!infra?.autoDeployEligible) {
    blockingReasons.push(`Infra surface level ${infra?.level || 'unknown'} requires manual gate`)
  }

  return {
    schemaVersion: 1,
    cliVersion: CLI_VERSION,
    repoRoot: absRepo,
    baseSha,
    headSha,
    migrationLevel: migrations.level,
    infraLevel: infra.level,
    autoDeployEligible,
    requiresManualApproval: !autoDeployEligible,
    recommendedAction: autoDeployEligible ? 'auto-merge-and-deploy' : 'hold-for-pre-ack-or-manual-deploy',
    blockingReasons: [...new Set(blockingReasons)],
    migrations,
    infra,
  }
}

function renderHelp() {
  return `agent-delivery v${CLI_VERSION} — Zero-dependency AI delivery & merge-queue governance CLI

Usage:
  agent-delivery doctor [--repo <path>] [--json]
  agent-delivery clients [--client both|antigravity|codex] [--profile personal|enterprise] [--skills] [--probe] [--apply]
  agent-delivery init   [--target <dir>] [--profile <mcp|github|gitea|forgejo|blue-green|all>] [--force] [--json]
  agent-delivery risk   --base <ref> [--repo <path>] [--head <ref>] [--json]

Exit codes:
  0  Success (or risk autoDeployEligible=true)
  1  Invalid usage, missing prerequisite, or check failure
  2  risk detected manual approval / pre-ack required (autoDeployEligible=false)
`
}

function requireNextArg(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`参数 ${flag} 缺少值`)
  }
  return argv[index + 1]
}

export function runCli(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    console.log(renderHelp())
    return 0
  }
  if (argv[0] === '-v' || argv[0] === '--version') {
    console.log(CLI_VERSION)
    return 0
  }

  const subcommand = argv[0]
  if (subcommand === 'clients') {
    const setup = path.resolve(__dirname, '../scripts/sync-clients.py')
    const python = process.platform === 'win32' ? 'python' : 'python3'
    const result = spawnSync(python, [setup, ...argv.slice(1)], { stdio: 'inherit' })
    if (result.error) throw result.error
    return result.status ?? 1
  }
  if (!['doctor', 'init', 'risk'].includes(subcommand)) {
    throw new Error(`未知子命令: ${subcommand}（可用: doctor, init, risk, clients）`)
  }

  let repoRoot = process.cwd()
  let targetDir = process.cwd()
  let profile = 'all'
  let force = false
  let baseRef = ''
  let headRef = 'HEAD'
  let jsonMode = false

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      jsonMode = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--repo') {
      repoRoot = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg === '--target') {
      targetDir = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg === '--profile') {
      profile = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg === '--base') {
      baseRef = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg === '--head') {
      headRef = requireNextArg(argv, i, arg)
      i += 1
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }

  if (subcommand === 'doctor') {
    const res = runDoctor({ repoRoot })
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(
        `agent-delivery doctor v${CLI_VERSION}: runtime=${res.runtimeOk ? 'ok' : 'fail'}, repo=${res.repoChecks.skipped ? 'skipped' : res.repoOk ? 'ok' : 'fail'}`,
      )
    }
    return res.ok ? 0 : 1
  }

  if (subcommand === 'init') {
    const res = runInit({ targetDir, profile, force })
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(
        `agent-delivery init (${res.profiles.join(',')}): written=${res.written.length}, overwritten=${res.overwritten.length}, skipped=${res.skipped.length}`,
      )
    }
    return 0
  }

  const res = runRisk({ repoRoot, baseRef, headRef })
  if (jsonMode) {
    console.log(JSON.stringify(res, null, 2))
  } else {
    console.log(
      `agent-delivery risk: migration=${res.migrationLevel}, infra=${res.infraLevel}, action=${res.recommendedAction}`,
    )
  }
  return res.autoDeployEligible ? 0 : 2
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
    (existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)))

if (isDirectCli) {
  try {
    process.exitCode = runCli()
  } catch (err) {
    console.error(`✗ ${err.message}`)
    process.exitCode = 1
  }
}
