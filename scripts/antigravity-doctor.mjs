#!/usr/bin/env node
// Zero-dependency unified Antigravity workspace health & maturity doctor.
// Aggregates five local checks into a 0-100 score (Grades S/A/B/C/D):
//   1. Rules & 20K Context Budget (25 pts) — check-agent-context-budget.mjs (auditAntigravityRulesBudget)
//   2. Index Noise Isolation (20 pts) — antigravity-ignore.mjs (auditAntigravityIgnore, maxDepth=3)
//   3. Customization Contract Integrity (25 pts) — antigravity-lint.mjs (hooks, plugins, json configs, sidecars, skills)
//   4. Workflow Script Safety (15 pts) — workflow-lint.mjs (auto-scans .agents/, skills/, workflows/, workflow_scripts/)
//   5. MCP Transport & Binary Readiness (15 pts) — pure local static check (<50ms, zero network I/O)

import { accessSync, constants as fsConstants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { auditAntigravityIgnore } from './antigravity-ignore.mjs'
import { lintAntigravity } from './antigravity-lint.mjs'
import { lintWorkflowPaths } from './workflow-lint.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function resolveExistingModule(candidates) {
  for (const rel of candidates) {
    const abs = path.resolve(__dirname, rel)
    if (existsSync(abs)) {
      return pathToFileURL(abs).href
    }
  }
  throw new Error(`Unable to locate dependency module; tried: ${candidates.join(', ')}`)
}

const budgetMod = await import(
  resolveExistingModule([
    '../check-agent-context-budget.mjs',
    '../packages/agent-worktree-governor/scripts/check-agent-context-budget.mjs',
  ])
)

export const DOCTOR_SCHEMA_VERSION = 1

export const DIMENSION_MAX_SCORES = Object.freeze({
  rulesBudget: 25,
  indexNoiseIsolation: 20,
  customizationContracts: 25,
  workflowSafety: 15,
  mcpReadiness: 15,
})

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.worktrees',
  'dist',
  'build',
  'coverage',
  'target',
])

const NATIVE_PLUGIN_META_DIRS = new Set(['.antigravity-plugin', '.gemini-plugin'])
const WORKFLOW_DIR_NAMES = new Set(['workflows', 'workflow_scripts'])
const LEGACY_ROOT_FILES = ['CLAUDE.md', '.cursorrules', '.windsurfrules']
const SEVERITY_RANK = Object.freeze({ error: 0, warn: 1, info: 2 })
const PRIORITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2 })
const EFFORT_WEIGHT = Object.freeze({ low: 1, medium: 2, high: 4 })
const SSE_PATH_RE = /(?:^|\/)sse\/?$/i
const UNRESOLVED_VAR_RE = /\$\{[^}]+\}/
const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/
const TRUNCATION_ERROR_RE = /超硬截断线/
const POOL_WARNING_RE = /Antigravity 常驻规则(?:估算超|达高危降级水位|达预警水位)/

function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/')
}

function relDisplay(rootDir, filePath) {
  if (!filePath) return ''
  const abs = path.resolve(String(filePath))
  const rel = path.relative(rootDir, abs)
  if (
    rel &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !path.isAbsolute(rel)
  ) {
    return toPosix(rel)
  }
  return toPosix(abs)
}

function quoteShellArg(arg) {
  const value = String(arg ?? '')
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value
  return `'${value.replace(/'/g, "'\\''")}'`
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeIsDir(targetPath) {
  try {
    return statSync(targetPath).isDirectory()
  } catch {
    return false
  }
}

function safeIsFile(targetPath) {
  try {
    return statSync(targetPath).isFile()
  } catch {
    return false
  }
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

function isContainedIn(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function clampScore(value, maxScore) {
  return Math.max(0, Math.min(maxScore, Math.round(value)))
}

function countBySeverity(findings) {
  let error = 0
  let warn = 0
  let info = 0
  for (const f of findings) {
    if (f.severity === 'error') error += 1
    else if (f.severity === 'warn') warn += 1
    else info += 1
  }
  return { error, warn, info, total: findings.length }
}

function deriveStatus(counts, score, maxScore) {
  if (counts.error > 0) return 'fail'
  if (counts.warn > 0 || score < maxScore) return 'warn'
  return 'ok'
}

export function computeGrade(score) {
  const n = Number(score) || 0
  if (n >= 95) return 'S'
  if (n >= 85) return 'A'
  if (n >= 70) return 'B'
  if (n >= 55) return 'C'
  return 'D'
}

function makeFinding(dimension, { ruleId, severity, file = '', line = 1, column = 1, message, suggestion = '' }) {
  return {
    dimension,
    ruleId: String(ruleId || 'DR000'),
    severity: severity === 'error' || severity === 'warn' || severity === 'info' ? severity : 'warn',
    file: file ? toPosix(file) : '',
    line: Number.isInteger(line) && line > 0 ? line : 1,
    column: Number.isInteger(column) && column > 0 ? column : 1,
    message: String(message || ''),
    suggestion: String(suggestion || ''),
  }
}

function extractLeadingPath(message) {
  const text = String(message || '')
  const colonIdx = text.indexOf(': ')
  if (colonIdx > 0) {
    const candidate = text.slice(0, colonIdx).trim()
    if (
      candidate.includes('/') ||
      candidate.includes('\\') ||
      candidate.endsWith('.md') ||
      candidate.endsWith('.json')
    ) {
      return toPosix(candidate)
    }
  }
  const fwColonIdx = text.indexOf('：')
  if (fwColonIdx > 0) {
    const after = text.slice(fwColonIdx + 1).trim()
    const firstToken = after.split(/\s+/, 1)[0] || ''
    const cleaned = firstToken.replace(/[，。；、,.;:]+$/, '')
    if (
      cleaned &&
      (cleaned.includes('/') ||
        cleaned.includes('\\') ||
        cleaned.endsWith('.md') ||
        cleaned.endsWith('.json'))
    ) {
      return toPosix(cleaned)
    }
  }
  return ''
}

function discoverWorkspaceTargets(rootDir, maxDepth) {
  const rootReal = safeRealpath(rootDir)
  const visitedDirs = new Set()
  const ruleCandidates = new Set()
  const workflowFiles = new Set()
  const mcpConfigs = new Set()
  const rootBase = path.basename(rootDir)
  const rootIsScoped =
    rootBase === '.agents' || rootBase === 'skills' || WORKFLOW_DIR_NAMES.has(rootBase)

  const walk = (dir, depth, insideScanScope) => {
    if (depth > maxDepth) return
    const canonical = safeRealpath(dir)
    if (visitedDirs.has(canonical)) return
    visitedDirs.add(canonical)

    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      let lst
      try {
        lst = lstatSync(fullPath)
      } catch {
        continue
      }

      if (lst.isSymbolicLink()) {
        let targetStat
        let targetReal
        try {
          targetStat = statSync(fullPath)
          targetReal = realpathSync(fullPath)
        } catch {
          continue
        }
        if (!isContainedIn(rootReal, targetReal)) continue
        if (targetStat.isDirectory() && !SKIP_DIRS.has(entry.name)) {
          const nextScope =
            insideScanScope ||
            entry.name === '.agents' ||
            entry.name === 'skills' ||
            WORKFLOW_DIR_NAMES.has(entry.name)
          walk(fullPath, depth + 1, nextScope)
        } else if (targetStat.isFile()) {
          const relPosix = toPosix(path.relative(rootDir, fullPath))
          if (entry.name.endsWith('.py') && insideScanScope) {
            workflowFiles.add(path.resolve(fullPath))
          } else if (entry.name === 'mcp_config.json') {
            mcpConfigs.add(path.resolve(fullPath))
          } else if (budgetMod.classifyAntigravityFile(relPosix) !== null) {
            ruleCandidates.add(relPosix)
          }
        }
        continue
      }

      if (lst.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        const nextScope =
          insideScanScope ||
          entry.name === '.agents' ||
          entry.name === 'skills' ||
          WORKFLOW_DIR_NAMES.has(entry.name)
        walk(fullPath, depth + 1, nextScope)
        continue
      }

      if (!lst.isFile()) continue

      const relPosix = toPosix(path.relative(rootDir, fullPath))
      if (entry.name === 'mcp_config.json') {
        mcpConfigs.add(path.resolve(fullPath))
      } else if (entry.name.endsWith('.py') && insideScanScope) {
        workflowFiles.add(path.resolve(fullPath))
      }

      if (budgetMod.classifyAntigravityFile(relPosix) !== null) {
        ruleCandidates.add(relPosix)
      }
    }
  }

  walk(rootDir, 0, rootIsScoped)

  return {
    ruleCandidates: [...ruleCandidates].sort(),
    workflowFiles: [...workflowFiles].sort(),
    mcpConfigs: [...mcpConfigs].sort(),
  }
}

function loadBudgetBaseline(rootDir) {
  const baselinePath = path.join(rootDir, 'scripts', 'agent-context-budget-baseline.json')
  if (!safeIsFile(baselinePath)) return {}
  try {
    return JSON.parse(readFileSync(baselinePath, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return {}
  }
}

function detectLegacyMigrationSignals(rootDir) {
  const signals = []
  for (const rel of LEGACY_ROOT_FILES) {
    if (safeIsFile(path.join(rootDir, rel))) {
      signals.push(rel)
    }
  }
  const legacyWorkflows = path.join(rootDir, '.agent', 'workflows')
  if (safeIsDir(legacyWorkflows)) {
    signals.push('.agent/workflows')
  }
  return signals
}

function evaluateRulesBudgetDimension(absDir, ruleCandidates, options) {
  const maxScore = DIMENSION_MAX_SCORES.rulesBudget
  const strictAntigravityTokens = Boolean(options.strictAntigravityTokens ?? options.strict)
  const baseline = loadBudgetBaseline(absDir)

  const audit = budgetMod.auditAntigravityRulesBudget(absDir, {
    relPaths: ruleCandidates,
    baseline,
    strictAntigravityTokens,
  })

  const findings = []
  const truncatedFiles = Array.isArray(audit.truncatedFiles) ? audit.truncatedFiles : []
  let otherErrors = 0
  let otherWarnings = 0

  for (const msg of audit.errors || []) {
    if (POOL_WARNING_RE.test(msg)) continue
    const isTruncation = TRUNCATION_ERROR_RE.test(msg)
    if (!isTruncation) otherErrors += 1
    const leading = isTruncation
      ? truncatedFiles.find((f) => f.path && msg.includes(f.path))?.path || extractLeadingPath(msg)
      : extractLeadingPath(msg)
    findings.push(
      makeFinding('rulesBudget', {
        ruleId: isTruncation ? 'RB001' : 'RB003',
        severity: 'error',
        file: leading,
        message: msg,
        suggestion: isTruncation
          ? 'Split oversized rules below 24,000 bytes after @[label](path) expansion or migrate details to on-demand references.'
          : 'Fix invalid .agents/skills.json or .agents/plugins.json manifest structure.',
      }),
    )
  }

  for (const msg of audit.warnings || []) {
    const isPoolWarn = POOL_WARNING_RE.test(msg)
    if (!isPoolWarn) otherWarnings += 1
    const leading = extractLeadingPath(msg)
    findings.push(
      makeFinding('rulesBudget', {
        ruleId: 'RB002',
        severity: isPoolWarn && strictAntigravityTokens && audit.poolStatus === 'over_budget' ? 'error' : 'warn',
        file: leading,
        message: msg,
        suggestion: isPoolWarn
          ? 'Convert specialized always-on rules to trigger: model_decision or run agent-delivery agy-migrate --dry-run.'
          : 'Check include/trigger/manifest references in the cited rule file.',
      }),
    )
  }

  let penalty = truncatedFiles.length * 10 + otherErrors * 5
  if (audit.poolStatus === 'over_budget') penalty += 10
  else if (audit.poolStatus === 'demote_risk') penalty += 6
  else if (audit.poolStatus === 'warn') penalty += 3
  penalty += Math.min(8, otherWarnings * 2)

  const score = clampScore(maxScore - penalty, maxScore)
  const counts = countBySeverity(findings)
  const status =
    counts.error > 0 || audit.poolStatus === 'over_budget'
      ? 'fail'
      : deriveStatus(counts, score, maxScore)

  return {
    id: 'rulesBudget',
    label: 'Rules & 20K Context Budget',
    score,
    maxScore,
    status,
    counts,
    findings,
    details: {
      ok: Boolean(audit.ok),
      alwaysOnFileCount: audit.alwaysOnFileCount || 0,
      onDemandFileCount: audit.onDemandFileCount || 0,
      alwaysOnRawBytes: audit.alwaysOnRawBytes || 0,
      alwaysOnEffectiveBytes: audit.alwaysOnEffectiveBytes || 0,
      alwaysOnEstimatedTokens: audit.alwaysOnEstimatedTokens || 0,
      rulesBudgetTokens: audit.caps?.rulesBudgetTokens || 20000,
      rulesBudgetHeadroomTokens: audit.rulesBudgetHeadroomTokens ?? 20000,
      rulesBudgetRatio: audit.rulesBudgetRatio ?? 0,
      fileHardCapBytes: audit.caps?.fileHardCapBytes || 24000,
      poolStatus: audit.poolStatus || 'ok',
      demotionLikely: Boolean(audit.demotionLikely),
      truncatedFileCount: truncatedFiles.length,
      truncatedFiles: truncatedFiles.map((f) => ({
        path: f.path,
        effectiveBytes: f.effectiveBytes,
        excessBytes: f.excessBytes,
      })),
      estimateMethod: audit.estimateMethod || 'heuristic_cjk_aware_v1',
    },
  }
}

function evaluateIndexNoiseDimension(absDir) {
  const maxScore = DIMENSION_MAX_SCORES.indexNoiseIsolation
  let audit
  try {
    audit = auditAntigravityIgnore(absDir, { maxDepth: 3 })
  } catch (err) {
    const findings = [
      makeFinding('indexNoiseIsolation', {
        ruleId: 'IG001',
        severity: 'error',
        file: '.antigravityignore',
        message: `Failed to audit .antigravityignore: ${err?.message || err}`,
        suggestion: 'Repair unsafe symlinks or malformed markers in .antigravityignore and rerun agent-delivery antigravity-ignore --apply --exclude-local.',
      }),
    ]
    return {
      id: 'indexNoiseIsolation',
      label: 'Index Noise Isolation (.antigravityignore)',
      score: 0,
      maxScore,
      status: 'fail',
      counts: countBySeverity(findings),
      findings,
      details: {
        status: 'error',
        exists: false,
        managed: false,
        gitExcluded: false,
        detectedStacks: [],
        missingStacks: [],
        presentHighNoiseDirs: [],
        coveredHighNoiseDirs: [],
        missingHighNoiseDirs: [],
        coverageRatio: 0,
        maxDepth: 3,
      },
    }
  }

  const findings = []
  const presentDirs = audit.presentHighNoiseDirs || []
  const coveredDirs = audit.coveredHighNoiseDirs || []
  const missingDirs = audit.missingHighNoiseDirs || []
  const missingStacks = audit.missingStacks || []
  const detectedStacks = audit.detectedStacks || []

  let presencePts = 0
  if (audit.status === 'aligned') {
    presencePts = 8
  } else if (audit.status === 'custom') {
    presencePts = missingDirs.length === 0 ? (missingStacks.length === 0 ? 8 : 7) : 6
  } else if (audit.status === 'drifted') {
    presencePts = 4
  } else {
    presencePts = 0
  }

  let coveragePts = 12
  if (presentDirs.length > 0) {
    coveragePts = Math.round(12 * (coveredDirs.length / presentDirs.length))
  } else if (missingStacks.length > 0) {
    coveragePts = Math.max(4, 12 - missingStacks.length * 4)
  }

  const score = clampScore(presencePts + coveragePts, maxScore)
  const coverageRatio =
    presentDirs.length > 0
      ? Number((coveredDirs.length / presentDirs.length).toFixed(4))
      : audit.exists
        ? 1
        : 0

  if (audit.status === 'missing') {
    findings.push(
      makeFinding('indexNoiseIsolation', {
        ruleId: 'IG001',
        severity: missingDirs.length > 0 ? 'error' : 'warn',
        file: '.antigravityignore',
        message:
          missingDirs.length > 0
            ? `Missing .antigravityignore; ${missingDirs.length} high-noise director${missingDirs.length === 1 ? 'y is' : 'ies are'} exposed to indexing (${missingDirs.slice(0, 5).join(', ')}).`
            : 'Missing .antigravityignore baseline file.',
        suggestion: 'Run agent-delivery antigravity-ignore --apply --exclude-local.',
      }),
    )
  } else if (audit.status === 'drifted') {
    findings.push(
      makeFinding('indexNoiseIsolation', {
        ruleId: 'IG002',
        severity: 'warn',
        file: '.antigravityignore',
        message: `.antigravityignore managed block is drifted${missingStacks.length > 0 ? ` (missing stacks: ${missingStacks.join(', ')})` : ''}.`,
        suggestion: 'Run agent-delivery antigravity-ignore --apply --exclude-local to sync detected stacks.',
      }),
    )
  } else if (audit.status === 'custom' && missingStacks.length > 0) {
    findings.push(
      makeFinding('indexNoiseIsolation', {
        ruleId: 'IG003',
        severity: missingDirs.length > 0 ? 'warn' : 'info',
        file: '.antigravityignore',
        message: `Custom .antigravityignore does not declare managed patterns for detected stack(s): ${missingStacks.join(', ')}.`,
        suggestion: 'Optionally run agent-delivery antigravity-ignore --apply --exclude-local to append managed rules without overwriting custom entries.',
      }),
    )
  }

  if (missingDirs.length > 0 && audit.status !== 'missing') {
    findings.push(
      makeFinding('indexNoiseIsolation', {
        ruleId: 'IG004',
        severity: 'error',
        file: '.antigravityignore',
        message: `${missingDirs.length} high-noise director${missingDirs.length === 1 ? 'y is' : 'ies are'} not covered by .antigravityignore: ${missingDirs.slice(0, 8).join(', ')}.`,
        suggestion: 'Run agent-delivery antigravity-ignore --apply --exclude-local.',
      }),
    )
  }

  if (audit.exists && !audit.gitExcluded && !audit.gitError && safeIsDir(path.join(absDir, '.git'))) {
    findings.push(
      makeFinding('indexNoiseIsolation', {
        ruleId: 'IG005',
        severity: 'info',
        file: '.antigravityignore',
        message: '.antigravityignore is not listed in .git/info/exclude (fine if intentionally committed to the repository).',
        suggestion: 'For zero repo-pollution local ignore files, run agent-delivery antigravity-ignore --apply --exclude-local.',
      }),
    )
  }

  const counts = countBySeverity(findings)
  const status = deriveStatus(counts, score, maxScore)

  return {
    id: 'indexNoiseIsolation',
    label: 'Index Noise Isolation (.antigravityignore)',
    score,
    maxScore,
    status,
    counts,
    findings,
    details: {
      status: audit.status,
      exists: Boolean(audit.exists),
      managed: Boolean(audit.managed),
      foreignManagedBlock: Boolean(audit.foreignManagedBlock),
      gitExcluded: Boolean(audit.gitExcluded),
      declaredStacks: audit.declaredStacks || [],
      detectedStacks,
      missingStacks,
      presentHighNoiseDirs: presentDirs,
      coveredHighNoiseDirs: coveredDirs,
      missingHighNoiseDirs: missingDirs,
      coverageRatio,
      maxDepth: 3,
      ...(audit.gitError ? { gitError: audit.gitError } : {}),
    },
  }
}

function evaluateCustomizationContractsDimension(absDir, options) {
  const maxScore = DIMENSION_MAX_SCORES.customizationContracts
  const strict = Boolean(options.strict)
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 6
  const lintReport = options.lintReport || lintAntigravity(absDir, { strict, maxDepth })

  // Keep hooks, plugins (PL*), discovery JSON configs (JS*), sidecars (SC*), and skills (SK*).
  // Workflows (WF*), rulesBudget (RB*), and MCP configs (MC*) are scored in dedicated dimensions to avoid double-penalties.
  const contractFindings = (lintReport.findings || []).filter((f) => {
    if (f.category === 'hooks' || f.category === 'sidecarsAndSkills') return true
    if (f.category === 'pluginsAndMcp' && f.ruleId !== 'MC001') return true
    return false
  })

  const findings = contractFindings.map((f) =>
    makeFinding('customizationContracts', {
      ruleId: f.ruleId,
      severity: f.severity,
      file: f.file,
      line: f.line,
      column: f.column,
      message: f.message,
      suggestion: f.suggestion,
    }),
  )

  const counts = countBySeverity(findings)
  const score = clampScore(maxScore - counts.error * 7 - counts.warn * 3, maxScore)
  const status = deriveStatus(counts, score, maxScore)

  return {
    id: 'customizationContracts',
    label: 'Customization Contract Integrity (agy-lint)',
    score,
    maxScore,
    status,
    counts,
    findings,
    details: {
      rawAgyLintScore: lintReport.score,
      strict,
      hooks: lintReport.byCategory?.hooks || { files: 0, handlers: 0, scriptsScanned: 0, error: 0, warn: 0, info: 0 },
      pluginsAndJson: {
        plugins: lintReport.byCategory?.pluginsAndMcp?.plugins || 0,
        pluginManifests: lintReport.byCategory?.pluginsAndMcp?.pluginManifests || 0,
        jsonConfigs: lintReport.byCategory?.pluginsAndMcp?.jsonConfigs || 0,
      },
      sidecarsAndSkills: lintReport.byCategory?.sidecarsAndSkills || { sidecars: 0, skills: 0, error: 0, warn: 0, info: 0 },
    },
  }
}

function evaluateWorkflowSafetyDimension(absDir, workflowFiles, options) {
  const maxScore = DIMENSION_MAX_SCORES.workflowSafety
  const strict = Boolean(options.strict)

  if (workflowFiles.length === 0) {
    return {
      id: 'workflowSafety',
      label: 'Workflow Script Safety (workflow-lint)',
      score: maxScore,
      maxScore,
      status: 'ok',
      counts: { error: 0, warn: 0, info: 0, total: 0 },
      findings: [],
      details: {
        filesScanned: 0,
        engine: 'none',
        scannedFiles: [],
      },
    }
  }

  const wfReport = lintWorkflowPaths(workflowFiles, { strict })
  const findings = []

  for (const m of wfReport.missing || []) {
    findings.push(
      makeFinding('workflowSafety', {
        ruleId: 'WF000',
        severity: 'error',
        file: relDisplay(absDir, m.path),
        message: `Unable to read workflow script (${m.reason}).`,
        suggestion: 'Ensure the workflow script path is readable and not a dangling symlink.',
      }),
    )
  }

  for (const f of wfReport.findings || []) {
    findings.push(
      makeFinding('workflowSafety', {
        ruleId: f.ruleId,
        severity: f.severity,
        file: relDisplay(absDir, f.filePath),
        line: f.line,
        column: f.column,
        message: f.message,
        suggestion: f.suggestion || 'Fix the reported run_workflow anti-pattern and verify with agent-delivery workflow-lint --strict.',
      }),
    )
  }

  const counts = countBySeverity(findings)
  const score = clampScore(maxScore - counts.error * 5 - counts.warn * 2, maxScore)
  const status = deriveStatus(counts, score, maxScore)

  return {
    id: 'workflowSafety',
    label: 'Workflow Script Safety (workflow-lint)',
    score,
    maxScore,
    status,
    counts,
    findings,
    details: {
      filesScanned: wfReport.counts?.files || 0,
      engine: wfReport.engine || 'none',
      scannedFiles: workflowFiles.map((f) => relDisplay(absDir, f)),
    },
  }
}

function isLegacySseUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    return SSE_PATH_RE.test(parsed.pathname)
  } catch {
    const withoutQuery = String(rawUrl).split(/[?#]/, 1)[0]
    return SSE_PATH_RE.test(withoutQuery)
  }
}

function expandPluginRoot(rawValue, pluginRoot) {
  return String(rawValue).replaceAll('${PLUGIN_ROOT}', pluginRoot)
}

function resolveCandidateFileExecutable(candidatePath) {
  let st
  try {
    st = statSync(candidatePath)
  } catch {
    return { exists: false, executable: false, resolvedPath: null }
  }
  if (!st.isFile()) {
    return { exists: false, executable: false, resolvedPath: null }
  }
  if (process.platform === 'win32') {
    return { exists: true, executable: true, resolvedPath: candidatePath }
  }
  try {
    accessSync(candidatePath, fsConstants.X_OK)
    return { exists: true, executable: true, resolvedPath: candidatePath }
  } catch {
    return { exists: true, executable: false, resolvedPath: candidatePath }
  }
}

function isPathWithinRoot(rootPath, candidatePath) {
  const rootAbs = path.resolve(rootPath)
  const candAbs = path.resolve(candidatePath)
  if (!isContainedIn(rootAbs, candAbs)) return false
  if (existsSync(candAbs)) {
    const rootReal = safeRealpath(rootAbs)
    const candReal = safeRealpath(candAbs)
    if (!isContainedIn(rootReal, candReal)) return false
  }
  return true
}

function checkLocalCommandBinary(rawCommand, pluginRoot, workspaceRoot, pathEnv) {
  const usesPluginRoot = rawCommand.includes('${PLUGIN_ROOT}')
  const expanded = expandPluginRoot(rawCommand.trim(), pluginRoot)
  if (!expanded) {
    return { status: 'missing', expanded, resolvedPath: null }
  }
  if (UNRESOLVED_VAR_RE.test(expanded)) {
    return { status: 'unresolved', expanded, resolvedPath: null }
  }

  let candidate = expanded
  if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = path.join(os.homedir(), candidate.slice(2).replace(/\\/g, '/'))
  }

  const isPathLike =
    path.isAbsolute(candidate) ||
    WINDOWS_ABS_RE.test(candidate) ||
    candidate.includes('/') ||
    candidate.includes('\\') ||
    candidate.startsWith('.')

  if (isPathLike) {
    if (usesPluginRoot) {
      const resolved = path.isAbsolute(candidate) || WINDOWS_ABS_RE.test(candidate)
        ? path.resolve(candidate)
        : path.resolve(pluginRoot, candidate)
      if (!isPathWithinRoot(pluginRoot, resolved)) {
        return { status: 'traversal', expanded, resolvedPath: resolved, scope: '${PLUGIN_ROOT}' }
      }
      const check = resolveCandidateFileExecutable(resolved)
      if (check.exists && check.executable) {
        return { status: 'ok', expanded, resolvedPath: check.resolvedPath }
      }
      if (check.exists && !check.executable) {
        return { status: 'not_executable', expanded, resolvedPath: check.resolvedPath }
      }
      return { status: 'missing', expanded, resolvedPath: resolved }
    }

    const isAbsInput = path.isAbsolute(candidate) || WINDOWS_ABS_RE.test(candidate)
    const bases = [pluginRoot]
    if (path.resolve(workspaceRoot) !== path.resolve(pluginRoot)) {
      bases.push(workspaceRoot)
    }
    const candidates = isAbsInput
      ? [candidate]
      : bases.map((base) => path.resolve(base, candidate))

    if (!isAbsInput && !candidates.some((c) => bases.some((base) => isPathWithinRoot(base, c)))) {
      return { status: 'traversal', expanded, resolvedPath: candidates[0] || null, scope: 'workspace' }
    }

    let foundNonExecutable = null
    for (const c of candidates) {
      if (!isAbsInput && !bases.some((base) => isPathWithinRoot(base, c))) {
        continue
      }
      const check = resolveCandidateFileExecutable(c)
      if (check.exists && check.executable) {
        return { status: 'ok', expanded, resolvedPath: check.resolvedPath }
      }
      if (check.exists && !check.executable && !foundNonExecutable) {
        foundNonExecutable = check.resolvedPath
      }
    }
    if (foundNonExecutable) {
      return { status: 'not_executable', expanded, resolvedPath: foundNonExecutable }
    }
    return { status: 'missing', expanded, resolvedPath: candidates[0] || null }
  }

  // Bare command name: pure-local PATH lookup without spawning subprocesses.
  const pathDirs = String(pathEnv ?? '').split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32'
    ? (path.extname(candidate)
      ? ['']
      : String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean))
    : ['']

  let foundNonExecutable = null
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const probe = path.join(dir, `${candidate}${ext}`)
      const check = resolveCandidateFileExecutable(probe)
      if (check.exists && check.executable) {
        return { status: 'ok', expanded, resolvedPath: check.resolvedPath }
      }
      if (check.exists && !check.executable && !foundNonExecutable) {
        foundNonExecutable = check.resolvedPath
      }
    }
  }
  if (foundNonExecutable) {
    return { status: 'not_executable', expanded, resolvedPath: foundNonExecutable }
  }
  return { status: 'missing', expanded, resolvedPath: null }
}

function checkLocalScriptArgs(args, pluginRoot, workspaceRoot) {
  if (!Array.isArray(args)) return { missingArgs: [], escapedArgs: [] }
  const missingArgs = []
  const escapedArgs = []
  for (const rawArg of args) {
    if (typeof rawArg !== 'string') continue
    const trimmed = rawArg.trim()
    if (!trimmed || trimmed.startsWith('-')) continue
    const usesPluginRoot = trimmed.includes('${PLUGIN_ROOT}')
    const isRelScript = trimmed.startsWith('./') || trimmed.startsWith('../')
    if (!usesPluginRoot && !isRelScript) continue

    const expanded = expandPluginRoot(trimmed, pluginRoot)
    if (UNRESOLVED_VAR_RE.test(expanded)) continue
    const primary = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(pluginRoot, expanded)
    if (usesPluginRoot) {
      if (!isPathWithinRoot(pluginRoot, primary)) {
        escapedArgs.push({ raw: trimmed, resolved: primary, scope: '${PLUGIN_ROOT}' })
        continue
      }
      if (!safeIsFile(primary)) {
        missingArgs.push({ raw: trimmed, resolved: primary })
      }
      continue
    }

    const canFallback = path.resolve(workspaceRoot) !== path.resolve(pluginRoot)
    const fallback = canFallback ? path.resolve(workspaceRoot, expanded) : primary
    const primaryAllowed = isPathWithinRoot(pluginRoot, primary)
    const fallbackAllowed = canFallback && isPathWithinRoot(workspaceRoot, fallback)
    if (!primaryAllowed && !fallbackAllowed) {
      escapedArgs.push({ raw: trimmed, resolved: primary, scope: 'workspace' })
      continue
    }
    const primaryOk = primaryAllowed && safeIsFile(primary)
    const fallbackOk = fallbackAllowed && safeIsFile(fallback)
    if (!primaryOk && !fallbackOk) {
      missingArgs.push({ raw: trimmed, resolved: primary })
    }
  }
  return { missingArgs, escapedArgs }
}

function resolvePluginRootForMcpConfig(mcpPath) {
  const parent = path.dirname(mcpPath)
  if (NATIVE_PLUGIN_META_DIRS.has(path.basename(parent))) {
    return path.dirname(parent)
  }
  return parent
}

/**
 * Pure local, non-blocking MCP transport and binary readiness checker (< 50ms, zero network requests).
 *
 * @param {string} targetDir Workspace or plugin directory to inspect.
 * @param {{ maxDepth?: number, mcpConfigs?: string[], pathEnv?: string }} [options]
 */
export function checkMcpReadiness(targetDir = process.cwd(), options = {}) {
  const t0 = performance.now()
  if (targetDir !== undefined && String(targetDir).trim() === '') {
    throw new Error('Target directory must not be empty')
  }
  const absDir = path.resolve(String(targetDir ?? process.cwd()))
  const maxScore = DIMENSION_MAX_SCORES.mcpReadiness
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 6
  const pathEnv = options.pathEnv !== undefined ? options.pathEnv : process.env.PATH

  const mcpConfigs = Array.isArray(options.mcpConfigs)
    ? options.mcpConfigs
    : safeIsDir(absDir)
      ? discoverWorkspaceTargets(absDir, maxDepth).mcpConfigs
      : []

  const findings = []
  const servers = []
  let localServers = 0
  let remoteServers = 0

  for (const mcpPath of mcpConfigs) {
    const fileRel = relDisplay(absDir, mcpPath)
    const pluginRoot = resolvePluginRootForMcpConfig(mcpPath)
    let raw
    try {
      raw = readFileSync(mcpPath, 'utf8')
    } catch (err) {
      findings.push(
        makeFinding('mcpReadiness', {
          ruleId: 'MC001',
          severity: 'error',
          file: fileRel,
          message: `Failed to read mcp_config.json: ${err?.message || err}`,
          suggestion: 'Fix file permissions or remove broken symlink on mcp_config.json.',
        }),
      )
      continue
    }

    let parsed
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch (err) {
      findings.push(
        makeFinding('mcpReadiness', {
          ruleId: 'MC001',
          severity: 'error',
          file: fileRel,
          message: `Invalid JSON in mcp_config.json: ${err?.message || err}`,
          suggestion: 'Fix JSON syntax errors in mcp_config.json (strict JSON, no comments or trailing commas).',
        }),
      )
      continue
    }

    if (!isPlainObject(parsed)) {
      findings.push(
        makeFinding('mcpReadiness', {
          ruleId: 'MC001',
          severity: 'error',
          file: fileRel,
          message: 'mcp_config.json root value must be a JSON object.',
          suggestion: 'Wrap server definitions inside { "mcpServers": { ... } }.',
        }),
      )
      continue
    }

    if (parsed.mcpServers === undefined) continue
    if (!isPlainObject(parsed.mcpServers)) {
      findings.push(
        makeFinding('mcpReadiness', {
          ruleId: 'MC001',
          severity: 'error',
          file: fileRel,
          message: 'mcp_config.json "mcpServers" must be an object mapping server names to configurations.',
          suggestion: 'Change "mcpServers" to a JSON object keyed by server name.',
        }),
      )
      continue
    }

    for (const [serverName, cfg] of Object.entries(parsed.mcpServers)) {
      if (!isPlainObject(cfg)) {
        findings.push(
          makeFinding('mcpReadiness', {
            ruleId: 'MC001',
            severity: 'error',
            file: fileRel,
            message: `MCP server "${serverName}" configuration must be a JSON object.`,
            suggestion: 'Define either "command" (stdio) or "url"/"serverUrl" (Streamable HTTP).',
          }),
        )
        continue
      }

      const hasCommand = typeof cfg.command === 'string' && cfg.command.trim().length > 0
      const urlField =
        typeof cfg.url === 'string' && cfg.url.trim().length > 0
          ? 'url'
          : typeof cfg.serverUrl === 'string' && cfg.serverUrl.trim().length > 0
            ? 'serverUrl'
            : null
      const rawUrl = urlField ? cfg[urlField].trim() : ''
      const hasUrl = rawUrl.length > 0

      if (!hasCommand && !hasUrl) {
        findings.push(
          makeFinding('mcpReadiness', {
            ruleId: 'MC001',
            severity: 'error',
            file: fileRel,
            message: `MCP server "${serverName}" must define either "command" (Stdio) or "url"/"serverUrl" (Streamable HTTP).`,
            suggestion: 'Add a valid local "command" or a Streamable HTTP "/mcp" "url"/"serverUrl".',
          }),
        )
        servers.push({ file: fileRel, name: serverName, transport: 'invalid', status: 'error' })
        continue
      }

      if (hasCommand && hasUrl) {
        findings.push(
          makeFinding('mcpReadiness', {
            ruleId: 'MC001',
            severity: 'warn',
            file: fileRel,
            message: `MCP server "${serverName}" specifies both "command" and "${urlField}"; pick one transport to avoid ambiguous loading.`,
            suggestion: 'Keep only "command" for stdio or "url"/"serverUrl" for Streamable HTTP.',
          }),
        )
      }

      let serverStatus = 'ok'
      const transport = hasCommand && hasUrl ? 'mixed' : hasCommand ? 'stdio' : 'http'

      if (hasCommand) {
        localServers += 1
        const binCheck = checkLocalCommandBinary(cfg.command, pluginRoot, absDir, pathEnv)
        if (binCheck.status === 'traversal') {
          serverStatus = 'error'
          findings.push(
            makeFinding('mcpReadiness', {
              ruleId: 'MC002',
              severity: 'error',
              file: fileRel,
              message: `MCP server "${serverName}" local command "${cfg.command}" escapes allowed root (${binCheck.scope || 'workspace'}).`,
              suggestion: 'Remove path traversal or symlinks escaping ${PLUGIN_ROOT} / workspace root.',
            }),
          )
        } else if (binCheck.status === 'missing') {
          serverStatus = 'error'
          findings.push(
            makeFinding('mcpReadiness', {
              ruleId: 'MC002',
              severity: 'error',
              file: fileRel,
              message: `MCP server "${serverName}" local command "${cfg.command}" was not found (expanded: "${binCheck.expanded}").`,
              suggestion: 'Install the missing executable on PATH or fix the relative/${PLUGIN_ROOT} path.',
            }),
          )
        } else if (binCheck.status === 'not_executable') {
          if (serverStatus === 'ok') serverStatus = 'warn'
          findings.push(
            makeFinding('mcpReadiness', {
              ruleId: 'MC003',
              severity: 'warn',
              file: fileRel,
              message: `MCP server "${serverName}" command "${cfg.command}" exists but is not executable.`,
              suggestion: 'Add execute permission (chmod +x) or invoke it via an interpreter such as "node" or "python3".',
            }),
          )
        } else if (binCheck.status === 'unresolved') {
          findings.push(
            makeFinding('mcpReadiness', {
              ruleId: 'MC002',
              severity: 'info',
              file: fileRel,
              message: `MCP server "${serverName}" command "${cfg.command}" uses an unresolved placeholder; skipped local existence check.`,
            }),
          )
        }

        const { missingArgs, escapedArgs } = checkLocalScriptArgs(cfg.args, pluginRoot, absDir)
        for (const esc of escapedArgs) {
          serverStatus = 'error'
          findings.push(
            makeFinding('mcpReadiness', {
              ruleId: 'MC002',
              severity: 'error',
              file: fileRel,
              message: `MCP server "${serverName}" script argument "${esc.raw}" escapes allowed root (${esc.scope}).`,
              suggestion: 'Remove path traversal or symlinks escaping ${PLUGIN_ROOT} / workspace root.',
            }),
          )
        }
        for (const miss of missingArgs) {
          if (serverStatus === 'ok') serverStatus = 'warn'
          findings.push(
            makeFinding('mcpReadiness', {
              ruleId: 'MC002',
              severity: 'warn',
              file: fileRel,
              message: `MCP server "${serverName}" references missing local script argument "${miss.raw}".`,
              suggestion: 'Verify the ${PLUGIN_ROOT} or relative script path exists in the workspace/plugin.',
            }),
          )
        }
      }

      if (hasUrl) {
        remoteServers += 1
        if (UNRESOLVED_VAR_RE.test(rawUrl)) {
          if (isLegacySseUrl(rawUrl)) {
            serverStatus = 'error'
            findings.push(
              makeFinding('mcpReadiness', {
                ruleId: 'MC001',
                severity: 'error',
                file: fileRel,
                message: `MCP server "${serverName}" uses deprecated legacy HTTP+SSE endpoint "${rawUrl}".`,
                suggestion: 'Switch to the Streamable HTTP "/mcp" endpoint or wrap it with a stdio bridge such as "mcp-remote".',
              }),
            )
          } else {
            findings.push(
              makeFinding('mcpReadiness', {
                ruleId: 'MC004',
                severity: 'info',
                file: fileRel,
                message: `MCP server "${serverName}" remote URL "${rawUrl}" uses an unresolved placeholder; static scheme check skipped.`,
              }),
            )
          }
        } else {
          let parsedUrl = null
          try {
            parsedUrl = new URL(rawUrl)
          } catch {
            parsedUrl = null
          }
          if (!parsedUrl) {
            if (isLegacySseUrl(rawUrl)) {
              serverStatus = 'error'
              findings.push(
                makeFinding('mcpReadiness', {
                  ruleId: 'MC001',
                  severity: 'error',
                  file: fileRel,
                  message: `MCP server "${serverName}" uses deprecated legacy HTTP+SSE endpoint "${rawUrl}".`,
                  suggestion: 'Switch to the Streamable HTTP "/mcp" endpoint or wrap it with a stdio bridge such as "mcp-remote".',
                }),
              )
            } else {
              if (serverStatus === 'ok') serverStatus = 'warn'
              findings.push(
                makeFinding('mcpReadiness', {
                  ruleId: 'MC004',
                  severity: 'warn',
                  file: fileRel,
                  message: `MCP server "${serverName}" defines an invalid remote URL "${rawUrl}".`,
                  suggestion: 'Provide a valid http:// or https:// Streamable HTTP endpoint ending in /mcp.',
                }),
              )
            }
          } else {
            if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
              if (serverStatus === 'ok') serverStatus = 'warn'
              findings.push(
                makeFinding('mcpReadiness', {
                  ruleId: 'MC004',
                  severity: 'warn',
                  file: fileRel,
                  message: `MCP server "${serverName}" uses unsupported URL scheme "${parsedUrl.protocol}".`,
                  suggestion: 'Use http:// or https:// with Streamable HTTP (/mcp) instead.',
                }),
              )
            }
            if (isLegacySseUrl(rawUrl)) {
              serverStatus = 'error'
              findings.push(
                makeFinding('mcpReadiness', {
                  ruleId: 'MC001',
                  severity: 'error',
                  file: fileRel,
                  message: `MCP server "${serverName}" uses deprecated legacy HTTP+SSE endpoint "${rawUrl}".`,
                  suggestion: 'Switch to the Streamable HTTP "/mcp" endpoint or wrap it with a stdio bridge such as "mcp-remote".',
                }),
              )
            }
          }
        }
      }

      servers.push({ file: fileRel, name: serverName, transport, status: serverStatus })
    }
  }

  const durationMs = Number((performance.now() - t0).toFixed(2))
  const counts = countBySeverity(findings)
  const score = clampScore(maxScore - counts.error * 5 - counts.warn * 2, maxScore)
  const status = deriveStatus(counts, score, maxScore)

  return {
    id: 'mcpReadiness',
    label: 'MCP Transport & Binary Readiness',
    score,
    maxScore,
    status,
    counts,
    findings,
    details: {
      mcpConfigs: mcpConfigs.length,
      serversChecked: servers.length,
      localServers,
      remoteServers,
      networkRequests: 0,
      durationMs,
      servers,
    },
  }
}

function buildRecommendedActions(absDir, dimensions) {
  const actions = []
  const addAction = ({ id, dimension, priority, estimatedPointsGain, effort, command, reason }) => {
    const gain = Math.max(0, Math.round(estimatedPointsGain))
    const weight = EFFORT_WEIGHT[effort] || 2
    const roi = Number((gain / weight).toFixed(2))
    actions.push({
      id,
      dimension,
      priority,
      estimatedPointsGain: gain,
      effort,
      roi,
      command,
      reason,
    })
  }

  const ignoreDim = dimensions.indexNoiseIsolation
  const ignoreGain = ignoreDim.maxScore - ignoreDim.score
  if (
    ignoreDim.details.status === 'missing' ||
    ignoreDim.details.status === 'drifted' ||
    (ignoreDim.details.missingHighNoiseDirs || []).length > 0 ||
    (ignoreDim.details.missingStacks || []).length > 0
  ) {
    addAction({
      id: 'apply-antigravity-ignore',
      dimension: 'indexNoiseIsolation',
      priority: (ignoreDim.details.missingHighNoiseDirs || []).length > 0 || ignoreDim.details.status === 'missing' ? 'P0' : 'P1',
      estimatedPointsGain: ignoreGain,
      effort: 'low',
      command: 'agent-delivery antigravity-ignore --apply --exclude-local',
      reason:
        ignoreDim.details.status === 'missing'
          ? 'Create .antigravityignore with detected stacks and register it in .git/info/exclude.'
          : `Cover ${(ignoreDim.details.missingHighNoiseDirs || []).length} exposed noise dir(s) and sync detected stacks.`,
    })
  }

  const rulesDim = dimensions.rulesBudget
  const rulesGain = rulesDim.maxScore - rulesDim.score
  const legacySignals = detectLegacyMigrationSignals(absDir)
  const contractsDim = dimensions.customizationContracts
  const contractsGain = contractsDim.maxScore - contractsDim.score
  const hasMigratableContract = contractsDim.findings.some((f) =>
    ['PL001', 'PL002', 'HK002', 'HK003'].includes(f.ruleId),
  )

  if (
    rulesDim.details.truncatedFileCount > 0 ||
    rulesDim.details.poolStatus === 'over_budget' ||
    rulesDim.details.poolStatus === 'demote_risk' ||
    legacySignals.length > 0 ||
    hasMigratableContract
  ) {
    const estGain = Math.max(
      rulesDim.details.truncatedFileCount > 0 || rulesDim.details.poolStatus !== 'ok' ? rulesGain : 0,
      hasMigratableContract ? Math.min(contractsGain, 14) : 0,
    )
    if (estGain > 0 || legacySignals.length > 0) {
      addAction({
        id: 'preview-agy-migrate',
        dimension: rulesDim.details.truncatedFileCount > 0 || rulesDim.details.poolStatus !== 'ok' ? 'rulesBudget' : 'customizationContracts',
        priority: rulesDim.details.truncatedFileCount > 0 || rulesDim.details.poolStatus === 'over_budget' ? 'P0' : 'P1',
        estimatedPointsGain: estGain,
        effort: rulesDim.details.truncatedFileCount > 0 ? 'medium' : 'low',
        command: 'agent-delivery agy-migrate --dry-run',
        reason:
          rulesDim.details.truncatedFileCount > 0
            ? `Split ${rulesDim.details.truncatedFileCount} rule file(s) exceeding 24,000 bytes into progressive-disclosure .agents/ rules.`
            : legacySignals.length > 0
              ? `Preview migrating legacy configs (${legacySignals.join(', ')}) to native .agents/ layout.`
              : 'Preview migrating non-compliant plugin/hook contracts to native Antigravity schemas.',
      })
    }
  }

  if (contractsGain > 0 || (rulesGain > 0 && !actions.some((a) => a.dimension === 'rulesBudget'))) {
    const targetDim = contractsGain > 0 ? 'customizationContracts' : 'rulesBudget'
    const gain = contractsGain > 0 ? contractsGain : rulesGain
    const errCount = contractsGain > 0 ? contractsDim.counts.error : rulesDim.counts.error
    const warnCount = contractsGain > 0 ? contractsDim.counts.warn : rulesDim.counts.warn
    addAction({
      id: 'run-agy-lint-strict',
      dimension: targetDim,
      priority: errCount > 0 ? 'P0' : 'P1',
      estimatedPointsGain: gain,
      effort: errCount > 1 ? 'medium' : 'low',
      command: 'agent-delivery agy-lint --strict',
      reason:
        contractsGain > 0
          ? `Inspect and fix ${errCount} error(s) and ${warnCount} warning(s) across hooks, plugins, sidecars, and skills.`
          : `Inspect and fix ${errCount} error(s) and ${warnCount} warning(s) in Antigravity rule/manifest budgets.`,
    })
  }

  const wfDim = dimensions.workflowSafety
  const wfGain = wfDim.maxScore - wfDim.score
  if (wfGain > 0) {
    const scanDirs = [...new Set((wfDim.details.scannedFiles || []).map((f) => path.posix.dirname(f)))].slice(0, 3)
    const targetArg = scanDirs.length > 0 ? scanDirs.map(quoteShellArg).join(' ') : '.agents skills'
    addAction({
      id: 'run-workflow-lint',
      dimension: 'workflowSafety',
      priority: wfDim.counts.error > 0 ? 'P1' : 'P2',
      estimatedPointsGain: wfGain,
      effort: 'low',
      command: `agent-delivery workflow-lint ${targetArg} --strict`,
      reason: `Fix ${wfDim.counts.error} error(s) and ${wfDim.counts.warn} warning(s) in run_workflow Python scripts.`,
    })
  }

  const mcpDim = dimensions.mcpReadiness
  const mcpGain = mcpDim.maxScore - mcpDim.score
  if (mcpGain > 0) {
    const hasSse = mcpDim.findings.some((f) => f.ruleId === 'MC001' && /SSE/i.test(f.message))
    const hasMissingBin = mcpDim.findings.some((f) => f.ruleId === 'MC002' || f.ruleId === 'MC003')
    addAction({
      id: 'fix-mcp-readiness',
      dimension: 'mcpReadiness',
      priority: mcpDim.counts.error > 0 ? 'P0' : 'P1',
      estimatedPointsGain: mcpGain,
      effort: 'low',
      command: 'agent-delivery agy-lint --strict',
      reason: [
        hasMissingBin ? 'Install or fix missing/non-executable local MCP command paths' : '',
        hasSse ? 'migrate deprecated /sse URLs to Streamable HTTP /mcp' : '',
        !hasMissingBin && !hasSse ? 'fix invalid mcp_config.json entries' : '',
      ].filter(Boolean).join(' and ') + '.',
    })
  }

  if (
    rulesDim.details.alwaysOnFileCount === 0 &&
    rulesDim.details.onDemandFileCount === 0 &&
    contractsDim.details.hooks.files === 0 &&
    contractsDim.details.sidecarsAndSkills.skills === 0
  ) {
    addAction({
      id: 'scaffold-workspace',
      dimension: 'rulesBudget',
      priority: 'P2',
      estimatedPointsGain: 0,
      effort: 'low',
      command: 'agent-delivery agy-scaffold --dry-run',
      reason: 'Preview bootstrapping a starter .agents/ workspace layout with rules and team skills.',
    })
  }

  actions.sort((a, b) => {
    if (b.roi !== a.roi) return b.roi - a.roi
    if (b.estimatedPointsGain !== a.estimatedPointsGain) return b.estimatedPointsGain - a.estimatedPointsGain
    const pr = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9)
    if (pr !== 0) return pr
    return a.id.localeCompare(b.id)
  })

  return actions
}

/**
 * Run unified 0-100 Antigravity workspace health & maturity diagnosis.
 *
 * @param {string} [targetDir=process.cwd()] Target workspace directory.
 * @param {{ strict?: boolean, strictAntigravityTokens?: boolean, maxDepth?: number, pathEnv?: string }} [options]
 */
export function diagnoseAntigravity(targetDir = process.cwd(), options = {}) {
  const t0 = performance.now()
  const isEmptyTarget = targetDir !== undefined && String(targetDir).trim() === ''
  const absDir = isEmptyTarget ? '' : path.resolve(String(targetDir ?? process.cwd()))
  const strict = Boolean(options.strict)
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 6

  if (isEmptyTarget || !safeIsDir(absDir)) {
    const missingFinding = makeFinding('target', {
      ruleId: 'AG001',
      severity: 'error',
      file: absDir ? toPosix(absDir) : '',
      message: isEmptyTarget
        ? 'Target directory must not be empty.'
        : `Target directory does not exist or is not a directory: ${absDir}`,
      suggestion: 'Pass an existing workspace directory path.',
    })
    const emptyDim = (id, label, maxScore) => ({
      id,
      label,
      score: 0,
      maxScore,
      status: 'fail',
      counts: { error: 0, warn: 0, info: 0, total: 0 },
      findings: [],
      details: {},
    })
    const dimensions = {
      rulesBudget: emptyDim('rulesBudget', 'Rules & 20K Context Budget', DIMENSION_MAX_SCORES.rulesBudget),
      indexNoiseIsolation: emptyDim('indexNoiseIsolation', 'Index Noise Isolation (.antigravityignore)', DIMENSION_MAX_SCORES.indexNoiseIsolation),
      customizationContracts: emptyDim('customizationContracts', 'Customization Contract Integrity (agy-lint)', DIMENSION_MAX_SCORES.customizationContracts),
      workflowSafety: emptyDim('workflowSafety', 'Workflow Script Safety (workflow-lint)', DIMENSION_MAX_SCORES.workflowSafety),
      mcpReadiness: emptyDim('mcpReadiness', 'MCP Transport & Binary Readiness', DIMENSION_MAX_SCORES.mcpReadiness),
    }
    return {
      schemaVersion: DOCTOR_SCHEMA_VERSION,
      targetDir: absDir,
      missing: true,
      strict,
      ok: false,
      exitCode: 1,
      score: 0,
      maxScore: 100,
      grade: 'D',
      durationMs: Number((performance.now() - t0).toFixed(2)),
      counts: { error: 1, warn: 0, info: 0, total: 1 },
      dimensions,
      dimensionList: Object.values(dimensions),
      findings: [missingFinding],
      recommendedActions: [],
    }
  }

  const discovered = discoverWorkspaceTargets(absDir, maxDepth)
  const rulesBudget = evaluateRulesBudgetDimension(absDir, discovered.ruleCandidates, options)
  const indexNoiseIsolation = evaluateIndexNoiseDimension(absDir)
  const customizationContracts = evaluateCustomizationContractsDimension(absDir, { strict, maxDepth })
  const workflowSafety = evaluateWorkflowSafetyDimension(absDir, discovered.workflowFiles, { strict })
  const mcpReadiness = checkMcpReadiness(absDir, {
    maxDepth,
    mcpConfigs: discovered.mcpConfigs,
    ...(options.pathEnv !== undefined ? { pathEnv: options.pathEnv } : {}),
  })

  const dimensions = {
    rulesBudget,
    indexNoiseIsolation,
    customizationContracts,
    workflowSafety,
    mcpReadiness,
  }
  const dimensionList = [
    rulesBudget,
    indexNoiseIsolation,
    customizationContracts,
    workflowSafety,
    mcpReadiness,
  ]

  const findings = dimensionList.flatMap((d) => d.findings)
  findings.sort((a, b) => {
    const sr = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
    if (sr !== 0) return sr
    return (
      a.dimension.localeCompare(b.dimension) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.ruleId.localeCompare(b.ruleId)
    )
  })

  const score = clampScore(
    dimensionList.reduce((sum, d) => sum + d.score, 0),
    100,
  )
  const grade = computeGrade(score)
  const counts = countBySeverity(findings)
  const ok = counts.error === 0 && (!strict || counts.warn === 0)
  const recommendedActions = buildRecommendedActions(absDir, dimensions)

  return {
    schemaVersion: DOCTOR_SCHEMA_VERSION,
    targetDir: absDir,
    strict,
    ok,
    exitCode: ok ? 0 : 1,
    score,
    maxScore: 100,
    grade,
    durationMs: Number((performance.now() - t0).toFixed(2)),
    counts,
    dimensions,
    dimensionList,
    findings,
    recommendedActions,
  }
}

function statusBadge(status) {
  if (status === 'ok') return 'PASS'
  if (status === 'warn') return 'WARN'
  return 'FAIL'
}

export function formatAntigravityDoctorMarkdown(report) {
  const workspaceLabel = report.targetDir ? path.basename(report.targetDir) || report.targetDir : '(workspace)'
  const lines = [
    `# Antigravity Health Report — ${workspaceLabel}`,
    '',
    `- **Score**: **${report.score}/${report.maxScore || 100}** (Grade **${report.grade}**) | Status: \`${report.ok ? 'PASS' : 'FAIL'}\` | Errors: ${report.counts.error} | Warnings: ${report.counts.warn} | Info: ${report.counts.info} | Time: ${report.durationMs}ms`,
    '',
    '## Dimension Breakdown',
    '',
    '| Dimension | Score | Status | Issues | Key Metric |',
    '|---|---:|---|---|---|',
  ]

  for (const dim of report.dimensionList || []) {
    let metric = '-'
    if (dim.id === 'rulesBudget') {
      const d = dim.details || {}
      metric = `${d.alwaysOnEstimatedTokens ?? 0}/${d.rulesBudgetTokens ?? 20000} tok, truncated=${d.truncatedFileCount ?? 0}`
    } else if (dim.id === 'indexNoiseIsolation') {
      const d = dim.details || {}
      const pct = Math.round((d.coverageRatio ?? 0) * 100)
      metric = `${d.status || 'unknown'}, coverage=${pct}%, missing=${(d.missingHighNoiseDirs || []).length}`
    } else if (dim.id === 'customizationContracts') {
      const d = dim.details || {}
      metric = `hooks=${d.hooks?.files ?? 0}, plugins=${d.pluginsAndJson?.plugins ?? 0}, skills=${d.sidecarsAndSkills?.skills ?? 0}`
    } else if (dim.id === 'workflowSafety') {
      const d = dim.details || {}
      metric = `files=${d.filesScanned ?? 0}, engine=${d.engine || 'none'}`
    } else if (dim.id === 'mcpReadiness') {
      const d = dim.details || {}
      metric = `configs=${d.mcpConfigs ?? 0}, servers=${d.serversChecked ?? 0}, ${d.durationMs ?? 0}ms`
    }
    const issues = `err=${dim.counts?.error ?? 0} / warn=${dim.counts?.warn ?? 0}`
    lines.push(`| ${dim.label} | ${dim.score}/${dim.maxScore} | ${statusBadge(dim.status)} | ${issues} | ${metric} |`)
  }

  lines.push('', '## Recommended Actions (ROI-Sorted)', '')
  if (!report.recommendedActions || report.recommendedActions.length === 0) {
    lines.push('- No remediation actions needed.')
  } else {
    lines.push('| Priority | ROI | Gain | Effort | Command | Reason |')
    lines.push('|---|---:|---:|---|---|---|')
    for (const action of report.recommendedActions) {
      lines.push(
        `| ${action.priority} | ${action.roi} | +${action.estimatedPointsGain} | ${action.effort} | \`${action.command}\` | ${action.reason} |`,
      )
    }
  }

  if (report.findings && report.findings.length > 0) {
    lines.push('', '## Findings', '')
    for (const f of report.findings) {
      const loc = f.file ? `${f.file}:${f.line}:${f.column}` : '(workspace)'
      lines.push(`- \`${loc}\` **[${f.severity}]** \`${f.ruleId}\` (${f.dimension}): ${f.message}`)
      if (f.suggestion) {
        lines.push(`  - Fix: ${f.suggestion}`)
      }
    }
  }

  return lines.join('\n')
}

function requireNextArg(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for option: ${flag}`)
  }
  return argv[index + 1]
}

function parseCliArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let strict = false
  let jsonMode = false
  let maxDepth = 6
  let help = false

  const assignTarget = (val) => {
    if (String(val ?? '').trim() === '') {
      throw new Error('Target directory must not be empty')
    }
    if (targetSet) {
      throw new Error(`Unexpected extra target directory: ${val}`)
    }
    targetDir = val
    targetSet = true
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--strict') {
      strict = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg === '--markdown' || arg === '--md') {
      jsonMode = false
    } else if (arg === '--target' || arg === '--repo') {
      assignTarget(requireNextArg(argv, i, arg))
      i += 1
    } else if (arg.startsWith('--target=')) {
      assignTarget(arg.slice('--target='.length))
    } else if (arg.startsWith('--repo=')) {
      assignTarget(arg.slice('--repo='.length))
    } else if (arg === '--max-depth') {
      const raw = Number(requireNextArg(argv, i, arg))
      if (!Number.isInteger(raw) || raw < 0) {
        throw new Error(`Invalid --max-depth value: ${raw}`)
      }
      maxDepth = raw
      i += 1
    } else if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      assignTarget(arg)
    }
  }

  return { targetDir, strict, jsonMode, maxDepth, help }
}

function main() {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
    return
  }

  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/antigravity-doctor.mjs [targetDir] [--json|--markdown] [--strict] [--max-depth <n>]',
        '  --json       Output structured JSON report',
        '  --markdown   Output Markdown diagnosis report (default)',
        '  --strict     Treat warnings as failures (exit 1)',
        '  --max-depth  Max directory scan depth for rules/configs/workflows (default 6; ignore audit fixed at 3)',
      ].join('\n'),
    )
    return
  }

  const report = diagnoseAntigravity(opts.targetDir, {
    strict: opts.strict,
    maxDepth: opts.maxDepth,
  })
  if (opts.jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(`${formatAntigravityDoctorMarkdown(report)}\n`)
  }
  process.exitCode = report.exitCode
}

function isDirectMain() {
  if (!process.argv[1]) return false
  try {
    const lhs = realpathSync(process.argv[1])
    const rhs = realpathSync(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? lhs.toLowerCase() === rhs.toLowerCase() : lhs === rhs
  } catch {
    return false
  }
}

if (isDirectMain()) {
  main()
}
