#!/usr/bin/env node

// 零第三方依赖统一入口 CLI（agent-delivery v1.5.3）：
//   agent-delivery doctor [--repo <path>] [--json]
//   agent-delivery init   [--target <dir>] [--profile <mcp|github|gitea|forgejo|blue-green|all>] [--force] [--json]
//   agent-delivery risk   --base <ref> [--repo <path>] [--head HEAD] [--json]
//   agent-delivery workflow-lint <path...> [--strict] [--json]
//   agent-delivery agy-lint [targetDir] [--strict] [--json]
//   agent-delivery agy-doctor [targetDir] [--strict] [--max-depth <n>] [--markdown|--json]
//   agent-delivery agy-scaffold [targetDir] [--stacks <list>] [--profile <minimal|standard|full>] [--team-skills-path <path>] [--exclude-local] [--dry-run|--apply] [--force] [--json]
//   agent-delivery agy-migrate [targetDir] [--dry-run|--apply] [--json]
//   agent-delivery agy-mcp-app [targetDir] [--name <kebab>] [--title <text>] [--runtime <node|python>] [--dry-run|--apply] [--force] [--json]
//   agent-delivery agy-sdk-harness [targetDir] [--suite-name <slug>] [--dry-run|--apply] [--force] [--json]
//   agent-delivery agy-trajectory <transcript.jsonl> [--strict] [--json]
//   agent-delivery agy-sandbox <run|search|slice|stats|prune> [options] [-- <cmd> [args...]]

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as agyDoctorMod from '../scripts/antigravity-doctor.mjs'
import * as agyIgnoreMod from '../scripts/antigravity-ignore.mjs'
import * as agyLintMod from '../scripts/antigravity-lint.mjs'
import * as agyMcpAppMod from '../scripts/antigravity-mcp-app.mjs'
import * as agyMigrateMod from '../scripts/antigravity-migrate.mjs'
import * as agySandboxMod from '../scripts/antigravity-sandbox.mjs'
import * as agyScaffoldMod from '../scripts/antigravity-scaffold.mjs'
import * as agySdkHarnessMod from '../scripts/antigravity-sdk-harness.mjs'
import * as agyTrajectoryMod from '../scripts/antigravity-trajectory.mjs'
import * as workflowLintMod from '../scripts/workflow-lint.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const CLI_VERSION = '1.5.3'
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
      antigravityIgnore: agyIgnoreMod.inspectAntigravityIgnore(absRepo),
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
  agent-delivery init   [--target <dir>] [--profile <mcp|github|gitea|forgejo|blue-green|all>] [--force] [--antigravity-ignore] [--stacks <...>] [--git-exclude] [--json]
  agent-delivery antigravity-ignore [--target <dir>|--repo <dir>] [--stacks <auto|rust,dotnet,node,python,go,ai>] [--git-exclude|--exclude-local] [--apply] [--audit] [--dry-run] [--check] [--stdout] [--force] [--json]
  agent-delivery risk   --base <ref> [--repo <path>] [--head <ref>] [--json]
  agent-delivery workflow-lint <path...> [--strict] [--json]
  agent-delivery agy-lint [targetDir] [--strict] [--json]
  agent-delivery agy-doctor [targetDir] [--target <dir>|--repo <dir>] [--strict] [--max-depth <n>] [--markdown|--json]
  agent-delivery agy-scaffold [targetDir] [--target <dir>|--repo <dir>] [--stacks <auto|rust,dotnet,node,python,go,ai>] [--profile <minimal|standard|full>] [--team-skills-path <path>] [--exclude-local|--git-exclude] [--dry-run|--apply] [--force] [--json]
  agent-delivery agy-migrate [targetDir] [--target <dir>|--repo <dir>] [--dry-run|--apply] [--json]
  agent-delivery agy-mcp-app [targetDir] [--target <dir>|--repo <dir>] [--name <kebab>] [--title <text>] [--runtime <node|python>] [--entrypoints <aux_pane,global>] [--dry-run|--apply] [--force] [--json]
  agent-delivery agy-sdk-harness [targetDir] [--target <dir>|--repo <dir>] [--suite-name <slug>] [--dry-run|--apply] [--force] [--json]
  agent-delivery agy-trajectory <transcript.jsonl> [--strict] [--idle-ttl-minutes <n>] [--large-bytes <n>] [--lookahead <n>] [--top <n>] [--retry-threshold <n>] [--max-samples <n>] [--json]
  agent-delivery agy-sandbox <run|search|slice|stats|prune> [--dir <dir>] [--backend <auto|sqlite|jsonl>] [--threshold <bytes>] [--chunk-lines <n>] [--limit <n>] [--max-age-ms <n>] [--max-runs <n>] [--max-total-bytes <n>] [--dry-run] [--json] [-- <cmd> [args...]]

Exit codes:
  0  Success (or risk autoDeployEligible=true)
  1  Invalid usage, missing prerequisite, check failure, workflow-lint or agy-lint failure
  2  risk detected manual approval required, or antigravity-ignore --check found missing/drifted file
`
}

function requireNextArg(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`参数 ${flag} 缺少值`)
  }
  return argv[index + 1]
}

function parseAntigravityIgnoreArgs(argv) {
  let targetDir = process.cwd()
  let stacks = 'auto'
  let gitExclude = false
  let dryRun = false
  let apply = false
  let check = false
  let stdout = false
  let force = false
  let audit = false
  let jsonMode = false

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      jsonMode = true
    } else if (arg === '--target' || arg === '--repo') {
      targetDir = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg === '--stacks') {
      stacks = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg === '--git-exclude' || arg === '--exclude-local') {
      gitExclude = true
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--apply') {
      apply = true
    } else if (arg === '--check') {
      check = true
    } else if (arg === '--stdout') {
      stdout = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--audit') {
      audit = true
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }

  if (apply && (dryRun || check || stdout)) {
    throw new Error('--apply 不能与 --dry-run / --check / --stdout 同时使用')
  }

  return { targetDir, stacks, gitExclude, dryRun, check, stdout, force, audit, jsonMode }
}

function parseWorkflowLintArgs(argv) {
  let strict = false
  let jsonMode = false
  const paths = []

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--strict') {
      strict = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg === '--') {
      paths.push(...argv.slice(i + 1))
      break
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`)
    } else {
      paths.push(arg)
    }
  }

  if (paths.length === 0) {
    throw new Error('workflow-lint 至少需要一个文件或目录路径')
  }

  return { strict, jsonMode, paths }
}

function parseAgyLintArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let strict = false
  let jsonMode = false

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--strict') {
      strict = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`)
    } else if (!targetSet) {
      targetDir = arg
      targetSet = true
    } else {
      throw new Error(`agy-lint 仅接受一个可选 targetDir 参数，多余参数: ${arg}`)
    }
  }

  return { targetDir, strict, jsonMode }
}

function parseAgyScaffoldArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let stacks = 'auto'
  let profile = 'standard'
  let teamSkillsPath = null
  let excludeLocal = false
  let dryRunFlag = false
  let applyFlag = false
  let force = false
  let jsonMode = false

  const assignTarget = (val) => {
    if (targetSet) {
      throw new Error(`agy-scaffold 仅接受一个可选 targetDir 参数，多余参数: ${val}`)
    }
    targetDir = val
    targetSet = true
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--target' || arg === '--repo') {
      assignTarget(requireNextArg(argv, i, arg))
      i += 1
    } else if (arg.startsWith('--target=')) {
      assignTarget(arg.slice('--target='.length))
    } else if (arg.startsWith('--repo=')) {
      assignTarget(arg.slice('--repo='.length))
    } else if (arg === '--stacks') {
      stacks = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg.startsWith('--stacks=')) {
      stacks = arg.slice('--stacks='.length)
    } else if (arg === '--profile') {
      profile = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length)
    } else if (arg === '--team-skills-path') {
      teamSkillsPath = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg.startsWith('--team-skills-path=')) {
      teamSkillsPath = arg.slice('--team-skills-path='.length)
    } else if (arg === '--exclude-local' || arg === '--git-exclude') {
      excludeLocal = true
    } else if (arg === '--dry-run') {
      dryRunFlag = true
    } else if (arg === '--apply') {
      applyFlag = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`)
    } else {
      assignTarget(arg)
    }
  }

  if (dryRunFlag && applyFlag) {
    throw new Error('--apply 不能与 --dry-run 同时使用')
  }

  return {
    targetDir,
    stacks,
    profile,
    teamSkillsPath,
    excludeLocal,
    dryRun: dryRunFlag ? true : !applyFlag,
    apply: applyFlag && !dryRunFlag,
    force,
    jsonMode,
  }
}

function parseAgyMigrateArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let dryRunFlag = false
  let applyFlag = false
  let jsonMode = false

  const assignTarget = (val) => {
    if (targetSet) {
      throw new Error(`agy-migrate 仅接受一个可选 targetDir 参数，多余参数: ${val}`)
    }
    targetDir = val
    targetSet = true
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--target' || arg === '--repo') {
      assignTarget(requireNextArg(argv, i, arg))
      i += 1
    } else if (arg.startsWith('--target=')) {
      assignTarget(arg.slice('--target='.length))
    } else if (arg.startsWith('--repo=')) {
      assignTarget(arg.slice('--repo='.length))
    } else if (arg === '--dry-run') {
      dryRunFlag = true
    } else if (arg === '--apply') {
      applyFlag = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`)
    } else {
      assignTarget(arg)
    }
  }

  if (dryRunFlag && applyFlag) {
    throw new Error('--apply 不能与 --dry-run 同时使用')
  }

  return {
    targetDir,
    dryRun: dryRunFlag ? true : !applyFlag,
    apply: applyFlag && !dryRunFlag,
    jsonMode,
  }
}

function parseAgyMcpAppArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let name
  let title
  let runtime = 'node'
  let entrypoints
  let dryRunFlag = false
  let applyFlag = false
  let force = false
  let jsonMode = false

  const assignTarget = (val) => {
    if (targetSet) {
      throw new Error(`agy-mcp-app 仅接受一个可选 targetDir 参数，多余参数: ${val}`)
    }
    targetDir = val
    targetSet = true
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--target' || arg === '--repo') {
      assignTarget(requireNextArg(argv, i, arg))
      i += 1
    } else if (arg.startsWith('--target=')) {
      assignTarget(arg.slice('--target='.length))
    } else if (arg.startsWith('--repo=')) {
      assignTarget(arg.slice('--repo='.length))
    } else if (arg === '--name') {
      name = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg.startsWith('--name=')) {
      name = arg.slice('--name='.length)
    } else if (arg === '--title') {
      title = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg.startsWith('--title=')) {
      title = arg.slice('--title='.length)
    } else if (arg === '--runtime') {
      runtime = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg.startsWith('--runtime=')) {
      runtime = arg.slice('--runtime='.length)
    } else if (arg === '--entrypoints') {
      entrypoints = requireNextArg(argv, i, arg)
      i += 1
    } else if (arg.startsWith('--entrypoints=')) {
      entrypoints = arg.slice('--entrypoints='.length)
    } else if (arg === '--dry-run') {
      dryRunFlag = true
    } else if (arg === '--apply') {
      applyFlag = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`)
    } else {
      assignTarget(arg)
    }
  }

  if (dryRunFlag && applyFlag) {
    throw new Error('--apply 不能与 --dry-run 同时使用')
  }

  return {
    targetDir,
    name,
    title,
    runtime,
    entrypoints,
    dryRun: dryRunFlag ? true : !applyFlag,
    apply: applyFlag && !dryRunFlag,
    force,
    jsonMode,
  }
}

function parseAgyDoctorArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let strict = false
  let jsonMode = false
  let maxDepth = 6

  const assignTarget = (val) => {
    if (String(val ?? '').trim() === '') {
      throw new Error('agy-doctor target 目录不能为空')
    }
    if (targetSet) {
      throw new Error(`agy-doctor 仅接受一个可选 targetDir 参数，多余参数: ${val}`)
    }
    targetDir = val
    targetSet = true
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--target' || arg === '--repo') {
      assignTarget(requireNextArg(argv, i, arg))
      i += 1
    } else if (arg.startsWith('--target=')) {
      assignTarget(arg.slice('--target='.length))
    } else if (arg.startsWith('--repo=')) {
      assignTarget(arg.slice('--repo='.length))
    } else if (arg === '--strict') {
      strict = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg === '--markdown' || arg === '--md') {
      jsonMode = false
    } else if (arg === '--max-depth') {
      const raw = Number(requireNextArg(argv, i, arg))
      if (!Number.isInteger(raw) || raw < 0) {
        throw new Error(`非法 --max-depth 值: ${raw}`)
      }
      maxDepth = raw
      i += 1
    } else if (arg.startsWith('--max-depth=')) {
      const raw = Number(arg.slice('--max-depth='.length))
      if (!Number.isInteger(raw) || raw < 0) {
        throw new Error(`非法 --max-depth 值: ${raw}`)
      }
      maxDepth = raw
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`)
    } else {
      assignTarget(arg)
    }
  }

  return { targetDir, strict, jsonMode, maxDepth }
}

function parseAgySdkHarnessArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let suiteName = agySdkHarnessMod.DEFAULT_SUITE_NAME
  let dryRunFlag = false
  let applyFlag = false
  let force = false
  let jsonMode = false

  const assignTarget = (val) => {
    if (String(val ?? '').trim() === '') {
      throw new Error('agy-sdk-harness target 目录不能为空')
    }
    if (targetSet) {
      throw new Error(`agy-sdk-harness 仅接受一个可选 targetDir 参数，多余参数: ${val}`)
    }
    targetDir = val
    targetSet = true
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--target' || arg === '--repo') {
      assignTarget(requireNextArg(argv, i, arg))
      i += 1
    } else if (arg.startsWith('--target=')) {
      assignTarget(arg.slice('--target='.length))
    } else if (arg.startsWith('--repo=')) {
      assignTarget(arg.slice('--repo='.length))
    } else if (arg === '--suite-name') {
      const val = requireNextArg(argv, i, arg)
      if (val.trim() === '') throw new Error('参数 --suite-name 不能为空')
      suiteName = val
      i += 1
    } else if (arg.startsWith('--suite-name=')) {
      const val = arg.slice('--suite-name='.length)
      if (val.trim() === '') throw new Error('参数 --suite-name 不能为空')
      suiteName = val
    } else if (arg === '--dry-run') {
      dryRunFlag = true
    } else if (arg === '--apply') {
      applyFlag = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`)
    } else {
      assignTarget(arg)
    }
  }

  if (dryRunFlag && applyFlag) {
    throw new Error('--apply 不能与 --dry-run 同时使用')
  }

  return {
    targetDir,
    suiteName,
    dryRun: dryRunFlag ? true : !applyFlag,
    apply: applyFlag && !dryRunFlag,
    force,
    jsonMode,
  }
}

export async function runCli(argv = process.argv.slice(2)) {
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
  if (subcommand === 'antigravity-ignore') {
    const opts = parseAntigravityIgnoreArgs(argv)
    const res = agyIgnoreMod.runAntigravityIgnore({
      targetDir: opts.targetDir,
      stacks: opts.stacks,
      dryRun: opts.dryRun,
      check: opts.check,
      gitExclude: opts.gitExclude,
      stdout: opts.stdout,
      force: opts.force,
      audit: opts.audit,
    })
    if (opts.stdout) {
      console.log(res.block)
    } else if (opts.jsonMode) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      const excludeText = res.gitExclude ? `, git-exclude=${res.gitExclude.status}` : ''
      const missingText =
        res.audit && res.audit.missingHighNoiseDirs.length > 0
          ? `, missing-dirs=${res.audit.missingHighNoiseDirs.length}`
          : ''
      console.log(
        `agent-delivery antigravity-ignore: status=${res.status}, stacks=${res.stacks.join(',')}, changed=${res.changed}${excludeText}${missingText}`,
      )
    }
    return res.exitCode
  }
  if (subcommand === 'workflow-lint') {
    const opts = parseWorkflowLintArgs(argv)
    const report = workflowLintMod.lintWorkflowPaths(opts.paths, { strict: opts.strict })
    if (opts.jsonMode) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      for (const m of report.missing) {
        console.error(`${m.path}: [error] 无法读取路径 (${m.reason})`)
      }
      for (const f of report.findings) {
        console.log(`${f.filePath}:${f.line}:${f.column} [${f.severity}] ${f.ruleId} ${f.message}`)
      }
      console.log(
        `workflow-lint: ${report.ok ? 'PASS' : 'FAIL'} (engine=${report.engine}, files=${report.counts.files}, errors=${report.counts.error}, warnings=${report.counts.warn}, info=${report.counts.info}, strict=${report.strict})`,
      )
    }
    return report.exitCode
  }
  if (subcommand === 'agy-lint') {
    const opts = parseAgyLintArgs(argv)
    const report = agyLintMod.lintAntigravity(opts.targetDir, { strict: opts.strict })
    if (opts.jsonMode) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(agyLintMod.formatAntigravityLintReport(report))
    }
    return report.exitCode
  }
  if (subcommand === 'agy-doctor') {
    const opts = parseAgyDoctorArgs(argv)
    const report = agyDoctorMod.diagnoseAntigravity(opts.targetDir, {
      strict: opts.strict,
      maxDepth: opts.maxDepth,
    })
    if (opts.jsonMode) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(agyDoctorMod.formatAntigravityDoctorMarkdown(report))
    }
    return report.exitCode
  }
  if (subcommand === 'agy-scaffold') {
    const opts = parseAgyScaffoldArgs(argv)
    const report = agyScaffoldMod.scaffoldAntigravityWorkspace(opts.targetDir, {
      stacks: opts.stacks,
      profile: opts.profile,
      teamSkillsPath: opts.teamSkillsPath,
      excludeLocal: opts.excludeLocal,
      dryRun: opts.dryRun,
      apply: opts.apply,
      force: opts.force,
    })
    if (opts.jsonMode) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(agyScaffoldMod.formatScaffoldReport(report))
    }
    return report.exitCode
  }
  if (subcommand === 'agy-migrate') {
    const opts = parseAgyMigrateArgs(argv)
    const report = agyMigrateMod.migrateToAntigravity(opts.targetDir, {
      apply: opts.apply,
      dryRun: opts.dryRun,
    })
    if (opts.jsonMode) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(agyMigrateMod.formatMigrationReport(report))
    }
    return report.exitCode
  }
  if (subcommand === 'agy-mcp-app') {
    const opts = parseAgyMcpAppArgs(argv)
    const report = agyMcpAppMod.scaffoldMcpAppPlugin(opts.targetDir, {
      name: opts.name,
      title: opts.title,
      runtime: opts.runtime,
      entrypoints: opts.entrypoints,
      dryRun: opts.dryRun,
      apply: opts.apply,
      force: opts.force,
    })
    if (opts.jsonMode) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(agyMcpAppMod.formatMcpAppReport(report))
    }
    return report.exitCode
  }
  if (subcommand === 'agy-sdk-harness') {
    const opts = parseAgySdkHarnessArgs(argv)
    const report = agySdkHarnessMod.generateAntigravitySdkHarness(opts.targetDir, {
      suiteName: opts.suiteName,
      dryRun: opts.dryRun,
      apply: opts.apply,
      force: opts.force,
    })
    if (opts.jsonMode) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(agySdkHarnessMod.formatHarnessReport(report))
    }
    return report.exitCode
  }
  if (subcommand === 'agy-trajectory') {
    const opts = agyTrajectoryMod.parseCliArgs(argv.slice(1))
    if (opts.help) {
      console.log(renderHelp())
      return 0
    }
    if (!opts.filePath) {
      throw new Error('agy-trajectory 需要指定 <transcript.jsonl> 文件路径')
    }
    const report = await agyTrajectoryMod.analyzeTrajectoryFile(opts.filePath, opts)
    if (opts.jsonMode) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      process.stdout.write(agyTrajectoryMod.formatTrajectoryReport(report))
    }
    return report.exitCode
  }
  if (subcommand === 'agy-sandbox') {
    const subArgs = argv.slice(1)
    if (subArgs.length === 0 || subArgs.includes('--help') || subArgs.includes('-h')) {
      console.log(renderHelp())
      return 0
    }
    const action = subArgs[0]
    const opts = { json: false }
    const positionals = []
    let cmdArgs = null
    for (let i = 1; i < subArgs.length; i += 1) {
      const arg = subArgs[i]
      if (arg === '--') {
        cmdArgs = subArgs.slice(i + 1)
        break
      }
      if (arg === '--json') {
        opts.json = true
      } else if (arg === '--dry-run') {
        opts.dryRun = true
      } else if ((arg === '--dir' || arg === '--sandbox-dir') && subArgs[i + 1] !== undefined) {
        opts.sandboxDir = subArgs[++i]
      } else if (arg === '--backend' && subArgs[i + 1] !== undefined) {
        opts.backend = subArgs[++i]
      } else if (arg === '--threshold' && subArgs[i + 1] !== undefined) {
        opts.thresholdBytes = Number(subArgs[++i])
      } else if (arg === '--chunk-lines' && subArgs[i + 1] !== undefined) {
        opts.chunkLines = Number(subArgs[++i])
      } else if (arg === '--limit' && subArgs[i + 1] !== undefined) {
        opts.limit = Number(subArgs[++i])
      } else if (arg === '--max-age-ms' && subArgs[i + 1] !== undefined) {
        opts.maxAgeMs = Number(subArgs[++i])
      } else if (arg === '--max-runs' && subArgs[i + 1] !== undefined) {
        opts.maxRuns = Number(subArgs[++i])
      } else if (arg === '--max-total-bytes' && subArgs[i + 1] !== undefined) {
        opts.maxTotalBytes = Number(subArgs[++i])
      } else if (arg.startsWith('--')) {
        throw new Error(`agy-sandbox 未知或缺少参数值的选项: ${arg}`)
      } else {
        positionals.push(arg)
      }
    }
    let result
    if (action === 'run') {
      const target = cmdArgs && cmdArgs.length > 0 ? cmdArgs : positionals
      result = agySandboxMod.runSandboxedCommand(target, opts)
      if (!opts.json) {
        if (result.sandboxed) {
          process.stdout.write(`${result.summary}\n`)
        } else {
          if (result.stdout) process.stdout.write(result.stdout)
          if (result.stderr) process.stderr.write(result.stderr)
        }
        return result.exitCode === null ? 1 : result.exitCode
      }
    } else if (action === 'search') {
      result = agySandboxMod.searchSandbox(positionals[0], positionals.slice(1).join(' '), opts)
    } else if (action === 'slice') {
      result = agySandboxMod.sliceSandbox(positionals[0], Number(positionals[1]), Number(positionals[2]), opts)
    } else if (action === 'stats') {
      result = agySandboxMod.statsSandbox(opts)
    } else if (action === 'prune') {
      result = agySandboxMod.pruneSandbox(opts)
    } else {
      throw new Error(`agy-sandbox 未知操作: ${action}（可用: run, search, slice, stats, prune）`)
    }
    console.log(JSON.stringify(result, null, 2))
    return 0
  }
  if (!['doctor', 'init', 'risk'].includes(subcommand)) {
    throw new Error(`未知子命令: ${subcommand}（可用: doctor, init, risk, clients, antigravity-ignore, workflow-lint, agy-lint, agy-doctor, agy-scaffold, agy-migrate, agy-mcp-app, agy-sdk-harness, agy-trajectory, agy-sandbox）`)
  }

  let repoRoot = process.cwd()
  let targetDir = process.cwd()
  let profile = 'all'
  let force = false
  let baseRef = ''
  let headRef = 'HEAD'
  let jsonMode = false
  let withAntigravityIgnore = false
  let stacks = 'auto'
  let gitExclude = false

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
    } else if (subcommand === 'init' && arg === '--antigravity-ignore') {
      withAntigravityIgnore = true
    } else if (subcommand === 'init' && arg === '--stacks') {
      stacks = requireNextArg(argv, i, arg)
      i += 1
    } else if (subcommand === 'init' && (arg === '--git-exclude' || arg === '--exclude-local')) {
      gitExclude = true
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }

  if (subcommand === 'doctor') {
    const res = runDoctor({ repoRoot })
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      const ignoreSuffix = res.repoChecks.skipped
        ? ''
        : `, antigravity-ignore=${res.repoChecks.antigravityIgnore.status}`
      console.log(
        `agent-delivery doctor v${CLI_VERSION}: runtime=${res.runtimeOk ? 'ok' : 'fail'}, repo=${res.repoChecks.skipped ? 'skipped' : res.repoOk ? 'ok' : 'fail'}${ignoreSuffix}`,
      )
    }
    return res.ok ? 0 : 1
  }

  if (subcommand === 'init') {
    const res = runInit({ targetDir, profile, force })
    if (withAntigravityIgnore) {
      res.antigravityIgnore = agyIgnoreMod.runAntigravityIgnore({
        targetDir,
        stacks,
        gitExclude,
        force,
      })
    }
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      const ignoreSuffix = res.antigravityIgnore
        ? `, antigravity-ignore=${res.antigravityIgnore.status}`
        : ''
      console.log(
        `agent-delivery init (${res.profiles.join(',')}): written=${res.written.length}, overwritten=${res.overwritten.length}, skipped=${res.skipped.length}${ignoreSuffix}`,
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
    process.exitCode = await runCli()
  } catch (err) {
    console.error(`✗ ${err.message}`)
    process.exitCode = 1
  }
}
