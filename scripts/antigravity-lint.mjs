#!/usr/bin/env node
// Unified zero-dependency static linter facade for Antigravity customizations.
// Aggregates:
//   - scripts/lib/agy-lint-hooks.mjs (HK001-HK008)
//   - scripts/lib/agy-lint-plugins-mcp.mjs (PL001-PL004, MC001, JS001)
//   - scripts/lib/agy-lint-sidecars-skills.mjs (SC001-SC003, SK001-SK004)
//   - scripts/workflow-lint.mjs (WF001-WF008)
//   - check-agent-context-budget.mjs Antigravity 20K rules budget (RB001-RB002)

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { lintHooksConfig } from './lib/agy-lint-hooks.mjs'
import { lintPluginAndMcp } from './lib/agy-lint-plugins-mcp.mjs'
import { lintSidecarsAndSkills } from './lib/agy-lint-sidecars-skills.mjs'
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

export const LINT_SCHEMA_VERSION = 1

export const SCORE_WEIGHTS = Object.freeze({
  error: 15,
  warn: 5,
  info: 0,
})

export const REMEDIATION_BY_RULE = Object.freeze({
  AG001: 'Pass an existing directory path (repository root, .agents/, plugin directory, or Antigravity config root).',
  HK001: 'Fix JSON syntax and ensure the top-level hooks.json value is an object mapping hook names to event specs.',
  HK002: 'Use { matcher, hooks: [...] } groups for PreToolUse/PostToolUse and flat handler arrays for SessionStart/PreInvocation/PostInvocation/Stop.',
  HK003: 'Use only documented lifecycle event names, boolean "enabled", handler type "command", non-empty "command", and positive integer "timeout".',
  HK004: 'Replace invalid regex syntax in "matcher" with a valid regular expression, "*", or "".',
  HK005: 'Verify the referenced hook script path exists relative to the hooks.json directory (or fix the path typo).',
  HK006: 'Debounce PreInvocation hooks by checking "invocationNum" (0-based) or persisting state to a scratch state file.',
  HK007: 'Guard Stop hooks that emit "continue" with "continuationActive" or "executionNum" to prevent infinite loops.',
  HK008: 'Emit only documented camelCase protojson top-level output keys for the target hook event (remove snake_case or unsupported keys).',
  PL001: 'Remove unknown top-level keys from plugin.json; keep only name, description, logo, suggestedPrompts, displayName, version, author, homepage, repository, disabled.',
  PL002: 'Move plugin hook configuration from hooks/hooks.json to <plugin_dir>/hooks.json for native plugins.',
  PL003: 'Use a relative local logo path (.png/.svg/.jpg/.jpeg/.webp) inside the plugin directory and keep suggestedPrompts to at most 3 non-empty strings.',
  PL004: 'Give each plugin a unique "name" so no plugin is silently shadowed in the global namespace.',
  MC001: 'Define either "command" (stdio) or a Streamable HTTP "/mcp" "url"/"serverUrl" in mcp_config.json (avoid legacy HTTP+SSE endpoints).',
  JS001: 'Use literal item names or relative subpaths without leading "/", "..", globs ("*"/"?"), or regex metacharacters in skills.json/plugins.json filters.',
  SC001: 'Use snake_case keys and lowercase restart_policy literals ("always", "on-failure", "never") in sidecar.json.',
  SC002: 'Format schedule sidecar args as ["CRON_TZ=<IANA_Zone> <5-field cron>", "agentapi", "new-conversation", "--", "<prompt>"].',
  SC003: 'Replace wildcard or overly broad access_grants entries with narrowly scoped command/read_file/write_file/mcp/read_url/execute_url grants.',
  SK001: 'Add YAML frontmatter delimited by "---" with non-empty "name" and "description" fields to SKILL.md.',
  SK002: 'Replace template placeholder descriptions and move bulky SKILL.md guidance into references/ files.',
  SK003: 'Trim SKILL.md frontmatter description below 1,200 UTF-8 bytes to keep always-on skill index overhead lean.',
  SK004: 'Move infrequently used skills out of the active root or tighten frontmatter descriptions so total index bytes stay under 16 KiB.',
  WF001: 'Fix Python syntax errors (top-level await is supported in run_workflow scripts).',
  WF002: 'Remove relative or local module imports from run_workflow scripts; keep each workflow script self-contained.',
  WF003: 'Provide an explicit output schema argument on every agent() call.',
  WF004: 'Do not both await and invoke the same persistent agent handle; pick one usage pattern.',
  WF005: 'Use only valid workspace values: "inherit", "branch", or "share".',
  WF006: 'Await or return every agent() / call_tool() promise (e.g., via parallel(), pipeline(), or await).',
  WF007: 'Remove ask_question calls inside run_workflow scripts; return structured options to the caller instead.',
  WF008: 'Pass an explicit lightweight model tier (model="flash" or model="flash_lite") to parallel() agent() calls.',
  RB001: 'Keep each GEMINI.md / AGENTS.md / .agents/rules/*.md file under 24,000 bytes after @[label](path) expansion and fix invalid rule/manifest entries.',
  RB002: 'Trim always-on rules or convert specialized rules to on-demand triggers to stay comfortably below the 20,000-token rules pool budget.',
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

const SEVERITY_RANK = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
})

const WORKFLOW_DIR_RE = /(?:^|\/)(?:workflows|workflow_scripts)\//
const WORKFLOW_PRIMITIVE_RE = /\b(?:await\s+(?:parallel|pipeline|agent|call_tool)\s*\(|with\s+phase\s*\(|trajectory\s*\()/

function toPosix(p) {
  return String(p ?? '').split(path.sep).join('/')
}

function relativeDisplay(rootDir, filePath) {
  if (!filePath) return ''
  const absPath = path.resolve(String(filePath))
  const rel = path.relative(rootDir, absPath)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return toPosix(rel)
  }
  return toPosix(absPath)
}

function safeIsDir(targetPath) {
  try {
    return statSync(targetPath).isDirectory()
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

function hasGitMarker(dir) {
  return existsSync(path.join(dir, '.git'))
}

const MAX_PY_PROBE_BYTES = 2 * 1024 * 1024
const MAX_VISITED_DIRS = 2000
const MAX_WALK_MS = 8000

function isContainedIn(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function looksLikeWorkflowPythonFile(absPath, relPosix) {
  if (WORKFLOW_DIR_RE.test(relPosix)) return true
  try {
    const st = statSync(absPath)
    if (!st.isFile() || st.size > MAX_PY_PROBE_BYTES) return false
    const raw = readFileSync(absPath, 'utf8')
    return WORKFLOW_PRIMITIVE_RE.test(raw)
  } catch {
    return false
  }
}

function collectExtraTargets(rootDir, maxDepth) {
  const hooksFiles = []
  const workflowFiles = []
  const ruleCandidates = []
  const visitedDirs = new Set()
  const seenHooksReal = new Set()
  const seenWorkflowReal = new Set()
  const rootReal = safeRealpath(rootDir)
  const deadlineMs = Date.now() + MAX_WALK_MS
  const rootIsWorkflowsDir = path.basename(rootDir) === 'workflows'

  const walk = (dir, depth) => {
    if (depth > maxDepth || visitedDirs.size >= MAX_VISITED_DIRS || Date.now() > deadlineMs) return
    const canonical = safeRealpath(dir)
    if (visitedDirs.has(canonical) || !isContainedIn(rootReal, canonical)) return
    visitedDirs.add(canonical)

    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (Date.now() > deadlineMs) return
      const fullPath = path.join(dir, entry.name)
      let st
      try {
        st = lstatSync(fullPath)
      } catch {
        continue
      }

      let realTarget = fullPath
      let isDir = st.isDirectory()
      let isFile = st.isFile()

      if (st.isSymbolicLink()) {
        let targetStat
        try {
          realTarget = realpathSync(fullPath)
          targetStat = statSync(realTarget)
        } catch {
          continue
        }
        if (!isContainedIn(rootReal, realTarget)) continue
        isDir = targetStat.isDirectory()
        isFile = targetStat.isFile()
      }

      if (isDir) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(fullPath, depth + 1)
        continue
      }

      if (!isFile) continue

      const relPosix = toPosix(path.relative(rootDir, fullPath))
      const parentBase = path.basename(dir)

      if (entry.name === 'hooks.json' && parentBase !== '.claude-plugin') {
        const canonicalFile = st.isSymbolicLink() ? realTarget : safeRealpath(fullPath)
        if (!seenHooksReal.has(canonicalFile)) {
          seenHooksReal.add(canonicalFile)
          hooksFiles.push(path.resolve(fullPath))
        }
      } else if (entry.name.endsWith('.py')) {
        if (rootIsWorkflowsDir || looksLikeWorkflowPythonFile(st.isSymbolicLink() ? realTarget : fullPath, relPosix)) {
          const canonicalFile = st.isSymbolicLink() ? realTarget : safeRealpath(fullPath)
          if (!seenWorkflowReal.has(canonicalFile)) {
            seenWorkflowReal.add(canonicalFile)
            workflowFiles.push(path.resolve(fullPath))
          }
        }
      }

      if (
        entry.name === 'GEMINI.md' ||
        entry.name === 'AGENTS.md' ||
        /^\.agents\/rules\/[^/]+\.md$/.test(relPosix) ||
        relPosix === '.agents/skills.json' ||
        relPosix === '.agents/plugins.json'
      ) {
        ruleCandidates.push(relPosix)
      }
    }
  }

  walk(rootDir, 0)

  hooksFiles.sort()
  workflowFiles.sort()
  ruleCandidates.sort()
  return { hooksFiles, workflowFiles, ruleCandidates }
}

function normalizeFinding(rootDir, category, raw) {
  const severity = raw.severity === 'error' || raw.severity === 'warn' || raw.severity === 'info'
    ? raw.severity
    : 'warn'
  const ruleId = String(raw.ruleId || 'AG000')
  const fileRef = raw.filePath || raw.file || ''
  const line = Number.isInteger(raw.line) && raw.line > 0 ? raw.line : 1
  const column = Number.isInteger(raw.column) && raw.column > 0 ? raw.column : 1
  return {
    ruleId,
    severity,
    category,
    file: fileRef ? relativeDisplay(rootDir, path.isAbsolute(String(fileRef)) ? fileRef : path.resolve(rootDir, String(fileRef))) : '',
    line,
    column,
    message: String(raw.message || ''),
    suggestion: raw.suggestion || REMEDIATION_BY_RULE[ruleId] || 'Review the referenced Antigravity customization specification.',
  }
}

function extractLeadingPath(message) {
  const text = String(message || '')
  const colonIdx = text.indexOf(': ')
  if (colonIdx <= 0) return ''
  const candidate = text.slice(0, colonIdx).trim()
  if (candidate.includes('/') || candidate.endsWith('.md') || candidate.endsWith('.json')) {
    return candidate
  }
  return ''
}

function countBySeverity(items) {
  let error = 0
  let warn = 0
  let info = 0
  for (const item of items) {
    if (item.severity === 'error') error += 1
    else if (item.severity === 'warn') warn += 1
    else info += 1
  }
  return { error, warn, info, total: items.length }
}

export function computeScore(counts = {}) {
  const errors = Number(counts.error) || 0
  const warnings = Number(counts.warn) || 0
  const infos = Number(counts.info) || 0
  const raw = 100 - errors * SCORE_WEIGHTS.error - warnings * SCORE_WEIGHTS.warn - infos * SCORE_WEIGHTS.info
  return Math.max(0, Math.min(100, raw))
}

function runRulesBudgetCheck(absDir, ruleCandidates, options) {
  const strictAntigravityTokens = Boolean(options.strictAntigravityTokens)
  let budgetRoot = absDir
  let explicitRelPaths = ruleCandidates

  const extraErrors = []
  if (path.basename(absDir) === '.agents') {
    budgetRoot = path.dirname(absDir)
    explicitRelPaths = []
    const rulesDir = path.join(absDir, 'rules')
    if (safeIsDir(rulesDir)) {
      try {
        for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith('.md')) {
            explicitRelPaths.push(`.agents/rules/${entry.name}`)
          }
        }
      } catch (err) {
        extraErrors.push(
          normalizeFinding(absDir, 'rulesBudget', {
            ruleId: 'RB001',
            severity: 'error',
            file: relativeDisplay(absDir, rulesDir),
            message: `Failed to read rules directory (${err?.code || err?.message || err}).`,
          }),
        )
      }
    }
    for (const manifestName of ['skills.json', 'plugins.json']) {
      if (existsSync(path.join(absDir, manifestName))) {
        explicitRelPaths.push(`.agents/${manifestName}`)
      }
    }
  }

  const baselinePath = path.join(budgetRoot, 'scripts', 'agent-context-budget-baseline.json')
  let baseline = {}
  if (existsSync(baselinePath)) {
    try {
      baseline = JSON.parse(readFileSync(baselinePath, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      baseline = {}
    }
  }

  let measured
  if (budgetRoot === absDir && hasGitMarker(absDir)) {
    try {
      measured = budgetMod.measureAntigravityFiles(absDir, null)
    } catch {
      measured = budgetMod.measureAntigravityFiles(absDir, explicitRelPaths)
    }
  } else {
    measured = budgetMod.measureAntigravityFiles(budgetRoot, explicitRelPaths)
  }

  const evaluation = budgetMod.evaluateAntigravityBudget(measured, baseline, {
    strictAntigravityTokens,
  })

  const findings = [...extraErrors]
  for (const msg of evaluation.errors || []) {
    const leading = extractLeadingPath(msg)
    const file = leading ? relativeDisplay(absDir, path.resolve(budgetRoot, leading)) : ''
    findings.push(
      normalizeFinding(absDir, 'rulesBudget', {
        ruleId: 'RB001',
        severity: 'error',
        file,
        message: msg,
      }),
    )
  }
  for (const msg of evaluation.warnings || []) {
    const leading = extractLeadingPath(msg)
    const file = leading ? relativeDisplay(absDir, path.resolve(budgetRoot, leading)) : ''
    const isManifestWarn = /manifest_|missing_relative_entry|skills\.json|plugins\.json/.test(msg)
    findings.push(
      normalizeFinding(absDir, 'rulesBudget', {
        ruleId: 'RB002',
        severity: 'warn',
        file,
        message: msg,
        ...(isManifestWarn
          ? { suggestion: 'Verify the relative path in skills.json/plugins.json exists inside the repository root and avoid symlink escapes.' }
          : {}),
      }),
    )
  }

  const counts = countBySeverity(findings)
  return {
    findings,
    summary: {
      ...counts,
      ok: Boolean(evaluation.ok),
      alwaysOnFileCount: evaluation.alwaysOnFileCount || 0,
      onDemandFileCount: evaluation.onDemandFileCount || 0,
      alwaysOnEstimatedTokens: evaluation.alwaysOnEstimatedTokens || 0,
      rulesBudgetTokens: evaluation.caps?.rulesBudgetTokens || 20000,
      fileHardCapBytes: evaluation.caps?.fileHardCapBytes || 24000,
      poolStatus: evaluation.poolStatus || 'ok',
      truncatedFileCount: (evaluation.truncatedFiles || []).length,
    },
  }
}

/**
 * Run the full-stack Antigravity customization linter across hooks, plugins/MCP,
 * sidecars/skills, run_workflow scripts, and the 20K rules context budget.
 *
 * @param {string} [targetDir=process.cwd()] Directory to inspect (repo root, .agents/, plugin dir, or config root).
 * @param {{ strict?: boolean, strictAntigravityTokens?: boolean, maxDepth?: number }} [options]
 */
export function lintAntigravity(targetDir = process.cwd(), options = {}) {
  const absDir = path.resolve(String(targetDir || process.cwd()))
  const strict = Boolean(options.strict)
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 6

  if (!safeIsDir(absDir)) {
    const finding = {
      ruleId: 'AG001',
      severity: 'error',
      category: 'target',
      file: toPosix(absDir),
      line: 1,
      column: 1,
      message: `Target directory does not exist or is not a directory: ${absDir}`,
      suggestion: REMEDIATION_BY_RULE.AG001,
    }
    const counts = { error: 1, warn: 0, info: 0, total: 1 }
    return {
      schemaVersion: LINT_SCHEMA_VERSION,
      targetDir: absDir,
      strict,
      missing: true,
      ok: false,
      exitCode: 1,
      score: 0,
      counts,
      byCategory: {
        hooks: { error: 0, warn: 0, info: 0, files: 0, handlers: 0, scriptsScanned: 0 },
        pluginsAndMcp: { error: 0, warn: 0, info: 0, plugins: 0, pluginManifests: 0, mcpConfigs: 0, jsonConfigs: 0 },
        sidecarsAndSkills: { error: 0, warn: 0, info: 0, sidecars: 0, skills: 0 },
        workflows: { error: 0, warn: 0, info: 0, files: 0, engine: 'none' },
        rulesBudget: {
          error: 0,
          warn: 0,
          info: 0,
          ok: true,
          alwaysOnFileCount: 0,
          onDemandFileCount: 0,
          alwaysOnEstimatedTokens: 0,
          rulesBudgetTokens: 20000,
          fileHardCapBytes: 24000,
          poolStatus: 'ok',
          truncatedFileCount: 0,
        },
      },
      findings: [finding],
    }
  }

  const { hooksFiles, workflowFiles, ruleCandidates } = collectExtraTargets(absDir, maxDepth)

  // 1. Hooks (HK001-HK008)
  const hooksFindings = []
  let handlersChecked = 0
  let scriptsScanned = 0
  for (const hooksFile of hooksFiles) {
    const res = lintHooksConfig(hooksFile, { baseDir: path.dirname(hooksFile) })
    handlersChecked += res.summary?.handlersChecked || 0
    scriptsScanned += res.summary?.scriptsScanned || 0
    for (const f of res.findings || []) {
      hooksFindings.push(normalizeFinding(absDir, 'hooks', f))
    }
  }
  const hooksCounts = countBySeverity(hooksFindings)

  // 2. Plugins, MCP configs, and discovery JSON configs (PL001-PL004, MC001, JS001)
  const pmRes = lintPluginAndMcp(absDir, { strict, maxDepth })
  const pmFindings = (pmRes.findings || []).map((f) => normalizeFinding(absDir, 'pluginsAndMcp', f))
  const pmCounts = countBySeverity(pmFindings)

  // 3. Sidecars & Skills (SC001-SC003, SK001-SK004)
  const ssRes = lintSidecarsAndSkills(absDir, { strict, maxDepth })
  const ssFindings = (ssRes.findings || []).map((f) => normalizeFinding(absDir, 'sidecarsAndSkills', f))
  const ssCounts = countBySeverity(ssFindings)

  // 4. Workflows (WF001-WF008)
  const wfRes = workflowFiles.length > 0
    ? lintWorkflowPaths(workflowFiles, { strict })
    : { findings: [], counts: { files: 0, error: 0, warn: 0, info: 0, total: 0 }, engine: 'none' }
  const wfFindings = (wfRes.findings || []).map((f) => normalizeFinding(absDir, 'workflows', f))
  const wfCounts = countBySeverity(wfFindings)

  // 5. Antigravity 20K rules budget & 24KB truncation check (RB001-RB002)
  const rulesRes = runRulesBudgetCheck(absDir, ruleCandidates, options)
  const invalidManifestFiles = new Set(
    pmFindings
      .filter((f) => f.ruleId === 'JS001' && /Invalid JSON/i.test(f.message))
      .map((f) => f.file),
  )
  const filteredRulesFindings = rulesRes.findings.filter(
    (f) => !(f.ruleId === 'RB001' && invalidManifestFiles.has(f.file) && /JSON 解析失败/.test(f.message)),
  )

  const combinedRaw = [
    ...hooksFindings,
    ...pmFindings,
    ...ssFindings,
    ...wfFindings,
    ...filteredRulesFindings,
  ]

  const seen = new Set()
  const findings = []
  for (const f of combinedRaw) {
    const key = `${f.ruleId}|${f.file}|${f.line}|${f.column}|${f.message}`
    if (seen.has(key)) continue
    seen.add(key)
    findings.push(f)
  }

  findings.sort((a, b) => {
    const sr = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
    if (sr !== 0) return sr
    return (
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.ruleId.localeCompare(b.ruleId)
    )
  })

  const counts = countBySeverity(findings)
  const ok = counts.error === 0 && (!strict || counts.warn === 0)
  const score = computeScore(counts)

  return {
    schemaVersion: LINT_SCHEMA_VERSION,
    targetDir: absDir,
    strict,
    ok,
    exitCode: ok ? 0 : 1,
    score,
    counts,
    byCategory: {
      hooks: {
        error: hooksCounts.error,
        warn: hooksCounts.warn,
        info: hooksCounts.info,
        files: hooksFiles.length,
        handlers: handlersChecked,
        scriptsScanned,
      },
      pluginsAndMcp: {
        error: pmCounts.error,
        warn: pmCounts.warn,
        info: pmCounts.info,
        plugins: pmRes.scanned?.plugins || 0,
        pluginManifests: pmRes.scanned?.pluginManifests || 0,
        mcpConfigs: pmRes.scanned?.mcpConfigs || 0,
        jsonConfigs: pmRes.scanned?.jsonConfigs || 0,
      },
      sidecarsAndSkills: {
        error: ssCounts.error,
        warn: ssCounts.warn,
        info: ssCounts.info,
        sidecars: ssRes.counts?.sidecars || 0,
        skills: ssRes.counts?.skills || 0,
      },
      workflows: {
        error: wfCounts.error,
        warn: wfCounts.warn,
        info: wfCounts.info,
        files: wfRes.counts?.files || 0,
        engine: wfRes.engine || 'none',
      },
      rulesBudget: rulesRes.summary,
    },
    findings,
  }
}

export function formatAntigravityLintReport(report) {
  const lines = []
  for (const f of report.findings || []) {
    const loc = f.file ? `${f.file}:${f.line}:${f.column}` : '(budget)'
    lines.push(`${loc} [${f.severity}] ${f.ruleId} (${f.category}) ${f.message}`)
    if (f.suggestion) {
      lines.push(`  fix: ${f.suggestion}`)
    }
  }
  const c = report.counts || { error: 0, warn: 0, info: 0 }
  lines.push(
    `agy-lint: ${report.ok ? 'PASS' : 'FAIL'} (score=${report.score}/100, errors=${c.error}, warnings=${c.warn}, info=${c.info}, strict=${Boolean(report.strict)})`,
  )
  return lines.join('\n')
}

function parseCliArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let strict = false
  let jsonMode = false
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--strict') {
      strict = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else if (!targetSet) {
      targetDir = arg
      targetSet = true
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`)
    }
  }

  return { targetDir, strict, jsonMode, help }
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
        'Usage: node scripts/antigravity-lint.mjs [targetDir] [--strict] [--json]',
        '  --strict  Treat warnings as failures (exit 1)',
        '  --json    Output machine-readable JSON report',
      ].join('\n'),
    )
    return
  }

  const report = lintAntigravity(opts.targetDir, { strict: opts.strict })
  if (opts.jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    console.log(formatAntigravityLintReport(report))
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
