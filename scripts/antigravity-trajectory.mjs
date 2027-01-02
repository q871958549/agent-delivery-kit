#!/usr/bin/env node
// Zero-dependency Antigravity Trajectory Cache Physics & Infinite-Loop Forensics Engine.
// Streams JSONL trajectories line-by-line via node:readline with O(1) bounded memory (< 30MB
// even on 100MB+ logs). Computes weighted KV cache hit %, 4-dimension cache-bust attribution,
// self-correction retry spirals, Top-N token spike steps, and executable prescriptions for
// hooks.json, .antigravityignore, and run_workflow.

import { createHash } from 'node:crypto'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

export const TRAJECTORY_SCHEMA_VERSION = 1
export const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000
export const DEFAULT_LARGE_OUTPUT_BYTES = 20 * 1024
export const DEFAULT_COMPACTION_LOOKAHEAD = 3
export const DEFAULT_TOP_SPIKES = 5
export const DEFAULT_RETRY_SPIRAL_THRESHOLD = 3
export const DEFAULT_MAX_SAMPLES = 25
export const DEFAULT_MAX_TRACKED_PATHS = 50_000
export const DEFAULT_TOKEN_CLIFF_MIN_TOKENS = 40_000
export const DEFAULT_TOKEN_CLIFF_DROP_RATIO = 0.45
export const DEFAULT_STRICT_MIN_CACHE_HIT_PCT = 60

const FILE_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'read',
  'open_file',
  'get_file_contents',
  'inspect_file',
  'read_resource',
  'view_file_outline',
  'view_code_item',
])

const TOOL_OUTPUT_TYPES = new Set([
  'GENERIC',
  'TOOL_RESULT',
  'TOOL_OUTPUT',
  'TOOL',
  'FUNCTION_RESPONSE',
  'OBSERVATION',
  'COMMAND_OUTPUT',
])

const COMPACTION_TYPES = new Set([
  'CHECKPOINT',
  'COMPACTION',
  'CONTEXT_COMPACTION',
  'SUMMARY',
  'CONVERSATION_SUMMARY',
])

const CACHEABLE_TYPES = new Set([
  'PLANNER_RESPONSE',
  'MODEL_CALL',
  'ASSISTANT',
  'LLM_CALL',
  'AGENT_RESPONSE',
])

const FAILURE_STATUSES = new Set([
  'ERROR',
  'FAILED',
  'FAILURE',
  'TIMEOUT',
  'TIMED_OUT',
  'CRASHED',
])

const COMPACTION_TEXT_RE =
  /(?:\b(?:context|conversation)\s+(?:has been |was )?(?:compacted|truncated|summarized)\b|\[compaction\]|<compaction_summary>|上下文已压缩|自动压缩上下文|触发上下文压缩)/i

const EXIT_ZERO_RE = /\b(?:command exited with code 0|exited with (?:status|code) 0)\b/i

const TOOL_FAILURE_TEXT_RE =
  /\b(?:command exited with code [1-9]\d*|exited with (?:status|code) [1-9]\d*|EACCES|ENOENT|ECONNREFUSED|SyntaxError:|TypeError:|ReferenceError:|AssertionError:|ModuleNotFoundError:|Traceback \(most recent call last\)|error\[E\d+\]|build failed|fatal:|npm ERR!|FAIL(?:ED)?\s+[a-z0-9_./-]+)\b/i

const NOISE_DIR_PATTERNS = [
  { re: /(?:^|\/)node_modules(?:\/|$)/i, ignore: 'node_modules/' },
  { re: /(?:^|\/)dist(?:\/|$)/i, ignore: 'dist/' },
  { re: /(?:^|\/)build(?:\/|$)/i, ignore: 'build/' },
  { re: /(?:^|\/)coverage(?:\/|$)/i, ignore: 'coverage/' },
  { re: /(?:^|\/)\.next(?:\/|$)/i, ignore: '.next/' },
  { re: /(?:^|\/)target(?:\/|$)/i, ignore: 'target/' },
  { re: /(?:^|\/)__pycache__(?:\/|$)/i, ignore: '__pycache__/' },
  { re: /(?:^|\/)\.venv(?:\/|$)/i, ignore: '.venv/' },
  { re: /\.(?:log|lock)$/i, ignore: '*.log' },
  { re: /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock)$/i, ignore: '*-lock.*' },
  { re: /(?:^|\/)(?:transcript|transcript_full)\.jsonl$/i, ignore: '**/*.jsonl' },
]

const HOME_UNIX_RE = new RegExp(`\\/${'home'}\\/[^/\\s]+\\/`, 'g')
const HOME_MAC_RE = new RegExp(`\\/${'Users'}\\/[^/\\s]+\\/`, 'g')
const HOME_WIN_RE = new RegExp(`[A-Za-z]:[\\\\/]${'Users'}[\\\\/][^\\\\/\\s]+`, 'g')
const SECRET_TOKEN_RE =
  /\b(?:ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16})\b/g

function round2(n) {
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100) / 100
}

function toFiniteNonNegNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return 0
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Interpret epoch seconds vs milliseconds
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const trimmed = raw.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      if (Number.isFinite(n) && n > 0) {
        return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
      }
    }
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

export function sanitizeText(value, maxLen = 140) {
  if (value === null || value === undefined) return ''
  let s = typeof value === 'string' ? value : safeCompactString(value, maxLen * 2)
  s = s
    .replace(HOME_UNIX_RE, '<home>/')
    .replace(HOME_MAC_RE, '<home>/')
    .replace(HOME_WIN_RE, '<home>')
    .replace(SECRET_TOKEN_RE, '<redacted-token>')
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length > maxLen) {
    return `${s.slice(0, maxLen - 3)}...`
  }
  return s
}

export function sanitizePathForDisplay(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return ''
  let p = rawPath.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/')
  p = p
    .replace(HOME_UNIX_RE, '<home>/')
    .replace(HOME_MAC_RE, '<home>/')
    .replace(HOME_WIN_RE, '<home>')
  if (p.length > 160) {
    const base = path.posix.basename(p)
    return `.../${base}`
  }
  return p
}

function safeCompactString(value, maxLen = 200) {
  try {
    const s = JSON.stringify(value)
    return s.length > maxLen ? s.slice(0, maxLen) : s
  } catch {
    return String(value).slice(0, maxLen)
  }
}

function normalizeFilePathKey(rawPath) {
  if (typeof rawPath !== 'string') return ''
  let p = rawPath.trim().replace(/^['"]|['"]$/g, '')
  if (!p) return ''
  p = p.replace(/\\/g, '/')
  if (p.startsWith('file://')) {
    p = p.slice('file://'.length)
  }
  // Collapse redundant slashes and ./ segments while preserving absolute vs relative
  const isWinAbs = /^[A-Za-z]:\//.test(p)
  const isUnixAbs = p.startsWith('/')
  const normalized = path.posix.normalize(p)
  let clean = normalized
  if (clean.length > 1 && clean.endsWith('/')) {
    clean = clean.slice(0, -1)
  }
  if (isWinAbs && !/^[A-Za-z]:\//.test(clean)) {
    clean = p
  } else if (isUnixAbs && !clean.startsWith('/')) {
    clean = `/${clean}`
  }
  return process.platform === 'win32' || isWinAbs ? clean.toLowerCase() : clean
}

function hashPathKey(normalizedPath) {
  return createHash('sha256').update(normalizedPath).digest('hex').slice(0, 16)
}

function extractByteLength(value) {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (typeof value === 'number' || typeof value === 'boolean') {
    return Buffer.byteLength(String(value), 'utf8')
  }
  if (typeof value === 'object') {
    try {
      return Buffer.byteLength(JSON.stringify(value), 'utf8')
    } catch {
      return 0
    }
  }
  return 0
}

function extractStringPreview(value, maxChars = 600) {
  if (typeof value === 'string') return value.length > maxChars ? value.slice(0, maxChars) : value
  if (value && typeof value === 'object') {
    if (typeof value.content === 'string') return value.content.slice(0, maxChars)
    if (typeof value.text === 'string') return value.text.slice(0, maxChars)
    if (typeof value.output === 'string') return value.output.slice(0, maxChars)
    if (typeof value.stdout === 'string') return value.stdout.slice(0, maxChars)
    if (typeof value.stderr === 'string') return value.stderr.slice(0, maxChars)
    return safeCompactString(value, maxChars)
  }
  return ''
}

function extractTokens(rec, tokenAccounting = 'auto') {
  const usage = rec.usage && typeof rec.usage === 'object' ? rec.usage : null
  const rawInput =
    rec.input_tokens ?? rec.inputTokens ?? usage?.input_tokens ?? usage?.prompt_tokens
  const rawCacheRead =
    rec.cache_read_tokens ??
    rec.cacheReadTokens ??
    rec.cache_read_input_tokens ??
    usage?.cache_read_input_tokens ??
    usage?.cache_read_tokens ??
    usage?.cached_tokens ??
    usage?.prompt_tokens_details?.cached_tokens
  const rawCacheCreate =
    rec.cache_creation_input_tokens ??
    rec.cacheCreationTokens ??
    rec.cache_write_tokens ??
    usage?.cache_creation_input_tokens ??
    usage?.cache_write_tokens
  const rawOutput =
    rec.output_tokens ?? rec.outputTokens ?? usage?.output_tokens ?? usage?.completion_tokens

  const inputTokens = toFiniteNonNegNumber(rawInput)
  const cacheReadTokens = toFiniteNonNegNumber(rawCacheRead)
  const cacheCreateTokens = toFiniteNonNegNumber(rawCacheCreate)
  const outputTokens = toFiniteNonNegNumber(rawOutput)

  // Determine additive (Antigravity / Anthropic) vs inclusive (OpenAI prompt_tokens).
  const hasExplicitOpenAiInclusive =
    rec.input_tokens === undefined &&
    rec.inputTokens === undefined &&
    usage?.prompt_tokens !== undefined &&
    usage?.cache_read_input_tokens === undefined &&
    rec.cache_read_tokens === undefined &&
    rec.cacheReadTokens === undefined &&
    (usage?.cached_tokens !== undefined || usage?.prompt_tokens_details?.cached_tokens !== undefined)

  const mode =
    tokenAccounting === 'inclusive'
      ? 'inclusive'
      : tokenAccounting === 'additive'
        ? 'additive'
        : hasExplicitOpenAiInclusive && cacheReadTokens <= inputTokens
          ? 'inclusive'
          : 'additive'

  if (mode === 'inclusive') {
    const totalPromptTokens = Math.max(inputTokens, cacheReadTokens)
    const uncachedInputTokens = Math.max(0, totalPromptTokens - cacheReadTokens)
    return {
      inputTokens: uncachedInputTokens,
      cacheReadTokens,
      cacheCreateTokens,
      outputTokens,
      totalPromptTokens: totalPromptTokens + cacheCreateTokens,
      uncachedInputTokens: uncachedInputTokens + cacheCreateTokens,
      totalTokens: totalPromptTokens + cacheCreateTokens + outputTokens,
      accountingMode: 'inclusive',
    }
  }

  const totalPromptTokens = inputTokens + cacheReadTokens + cacheCreateTokens
  const uncachedInputTokens = inputTokens + cacheCreateTokens
  return {
    inputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    outputTokens,
    totalPromptTokens,
    uncachedInputTokens,
    totalTokens: totalPromptTokens + outputTokens,
    accountingMode: 'additive',
  }
}

function normalizeModelName(rec) {
  const raw = rec.model ?? rec.model_name ?? rec.modelName ?? rec.meta?.model
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

function extractToolCalls(rec) {
  const calls = []
  const list = Array.isArray(rec.tool_calls)
    ? rec.tool_calls
    : Array.isArray(rec.toolCalls)
      ? rec.toolCalls
      : null

  if (list) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const name = String(item.name ?? item.tool_name ?? item.tool ?? item.function?.name ?? '').trim()
      if (!name) continue
      let args = item.args ?? item.arguments ?? item.input ?? item.function?.arguments ?? {}
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          args = {}
        }
      }
      if (!args || typeof args !== 'object') args = {}
      calls.push({ name, args })
    }
  } else {
    const singleName = String(rec.tool_name ?? rec.toolName ?? rec.tool ?? '').trim()
    if (singleName) {
      const args =
        rec.args && typeof rec.args === 'object'
          ? rec.args
          : rec.arguments && typeof rec.arguments === 'object'
            ? rec.arguments
            : rec
      calls.push({ name: singleName, args })
    }
  }
  return calls
}

function parseLineRange(rangeStr) {
  if (!rangeStr || rangeStr === 'full') return [1, 1e9]
  const m = String(rangeStr).match(/^(\d+)-(\d+|eof)$/)
  if (!m) return [1, 1e9]
  const start = Math.max(1, Number(m[1]))
  const end = m[2] === 'eof' ? 1e9 : Math.max(start, Number(m[2]))
  return [start, end]
}

function rangesOverlap(a, b) {
  return a[0] <= b[1] && b[0] <= a[1]
}

function extractFileReadFromCall(call) {
  if (!call || !FILE_READ_TOOLS.has(call.name.toLowerCase())) return null
  const a = call.args || {}
  const rawPath =
    a.Path ?? a.path ?? a.file_path ?? a.filePath ?? a.AbsolutePath ?? a.absolute_path ?? a.target ?? a.Uri ?? a.uri
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return null
  const normalized = normalizeFilePathKey(rawPath)
  if (!normalized) return null
  const startLine = a.StartLine ?? a.start_line ?? a.startLine ?? null
  const endLine = a.EndLine ?? a.end_line ?? a.endLine ?? null
  const range =
    startLine !== null || endLine !== null ? `${startLine ?? 1}-${endLine ?? 'eof'}` : 'full'
  return {
    toolName: call.name,
    rawPath,
    normalized,
    pathHash: hashPathKey(normalized),
    displayPath: sanitizePathForDisplay(rawPath),
    range,
  }
}

function extractCommandSignature(call) {
  if (!call) return 'unknown'
  const name = call.name.toLowerCase()
  const a = call.args || {}
  if (name === 'run_command' || name === 'bash' || name === 'shell' || name === 'exec') {
    const cmd = String(a.CommandLine ?? a.command ?? a.cmd ?? '').trim()
    if (cmd) {
      // Collapse arguments after the first 2 tokens to group retries on the same command family
      const head = cmd.split(/\s+/).slice(0, 3).join(' ')
      return `${name}:${sanitizeText(head, 60)}`
    }
  }
  const target = a.Path ?? a.path ?? a.file_path ?? a.filePath ?? a.Url ?? a.url ?? ''
  if (typeof target === 'string' && target.trim()) {
    return `${name}:${sanitizePathForDisplay(target).slice(0, 60)}`
  }
  return name
}

function recordNoiseHits(text, noiseHits) {
  if (!text) return
  for (const pat of NOISE_DIR_PATTERNS) {
    if (pat.re.test(text)) {
      noiseHits.set(pat.ignore, (noiseHits.get(pat.ignore) ?? 0) + 1)
    }
  }
}

function isExplicitCompaction(rec, type, previewText) {
  if (COMPACTION_TYPES.has(type)) return true
  if (rec.compacted === true || rec.is_compaction === true || rec.isCompaction === true) return true
  if (String(rec.event ?? rec.event_type ?? '').toLowerCase() === 'compaction') return true
  if (
    (type === 'SYSTEM_MESSAGE' || type === 'CHECKPOINT' || type === 'GENERIC' || type === 'EVENT' || type === 'USER_INPUT') &&
    previewText &&
    COMPACTION_TEXT_RE.test(previewText)
  ) {
    return true
  }
  return false
}

function isToolOutputRecord(rec, type) {
  if (TOOL_OUTPUT_TYPES.has(type)) return true
  if (
    rec.tool_output !== undefined ||
    rec.tool_result !== undefined ||
    rec.toolOutput !== undefined ||
    rec.toolResult !== undefined ||
    rec.observation !== undefined
  ) {
    return true
  }
  return false
}

function getToolOutputPayload(rec) {
  if (rec.tool_output !== undefined) return rec.tool_output
  if (rec.toolOutput !== undefined) return rec.toolOutput
  if (rec.tool_result !== undefined) return rec.tool_result
  if (rec.toolResult !== undefined) return rec.toolResult
  if (rec.observation !== undefined) return rec.observation
  if (rec.result !== undefined) return rec.result
  if (rec.content !== undefined) return rec.content
  if (rec.output !== undefined) return rec.output
  return ''
}

function detectToolFailure(rec, previewText) {
  const status = String(rec.status ?? '').toUpperCase()
  if (FAILURE_STATUSES.has(status)) {
    const detail = previewText && /plan mode is on|tool call denied/i.test(previewText)
      ? sanitizeText(previewText, 80)
      : `status=${status}`
    return { failed: true, reason: detail }
  }
  if (rec.ok === false || rec.is_error === true || rec.isError === true) {
    return { failed: true, reason: sanitizeText(rec.error ?? 'tool_error_flag', 80) }
  }
  if (rec.error !== undefined && rec.error !== null && rec.error !== false && rec.error !== '') {
    return { failed: true, reason: sanitizeText(rec.error, 80) }
  }
  if (typeof rec.exit_code === 'number' && rec.exit_code !== 0) {
    return { failed: true, reason: `exit_code=${rec.exit_code}` }
  }
  if (typeof rec.exitCode === 'number' && rec.exitCode !== 0) {
    return { failed: true, reason: `exitCode=${rec.exitCode}` }
  }
  if (previewText) {
    // Strip harmless exit code 0 notices before checking concrete failure signatures
    if (EXIT_ZERO_RE.test(previewText) && !/(?:AssertionError:|SyntaxError:|TypeError:|command exited with code [1-9]\d*|FAIL(?:ED)?\s+[a-z0-9_./-])/i.test(previewText)) {
      return { failed: false, reason: '' }
    }
    const match = previewText.match(TOOL_FAILURE_TEXT_RE)
    if (match) {
      return { failed: true, reason: sanitizeText(match[0], 80) }
    }
  }
  return { failed: false, reason: '' }
}

function insertTopSpike(spikes, candidate, maxSpikes) {
  if (maxSpikes <= 0 || candidate.totalTokens <= 0) return
  if (
    spikes.length >= maxSpikes &&
    candidate.totalTokens <= spikes[spikes.length - 1].totalTokens
  ) {
    return
  }
  spikes.push(candidate)
  spikes.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
    if (b.totalPromptTokens !== a.totalPromptTokens) return b.totalPromptTokens - a.totalPromptTokens
    return a.stepIndex - b.stepIndex
  })
  if (spikes.length > maxSpikes) {
    spikes.length = maxSpikes
  }
}

function buildPrescriptions(reportData) {
  const {
    summary,
    attribution,
    retrySpirals,
    noiseIgnoreSuggestions,
    idleTtlMs,
    largeOutputBytes,
  } = reportData

  const idleMin = round2(idleTtlMs / 60000)
  const largeKb = Math.round(largeOutputBytes / 1024)
  const triggers = []

  const needOutputSlimming = attribution.largeToolOutputs20Kb.count > 0
  const needRetryGuard = retrySpirals.count > 0
  const needCompactionDigest = attribution.postCompactionDuplicateReads.count > 0
  const needModelPinning = attribution.modelSwitchBusts.count > 0
  const needIdleHint = attribution.idleTtlBusts.count > 0
  const needWorkflowFanout =
    summary.cacheableSteps >= 12 ||
    retrySpirals.count > 0 ||
    (summary.weightedCacheHitPct !== null && summary.weightedCacheHitPct < 75) ||
    needModelPinning

  const hooksConfig = { hooks: {} }
  const hooksReasons = []

  if (needOutputSlimming) {
    triggers.push(`large_tool_outputs_${largeKb}kb`)
    hooksReasons.push(
      `Detected ${attribution.largeToolOutputs20Kb.count} tool output(s) >= ${largeKb}KB; cap stdout via PreToolUse.overwrite and truncate oversized results via PostToolUse.overwriteResult.`,
    )
    hooksConfig.hooks.PreToolUse = [
      {
        matcher: 'run_command',
        hooks: [
          {
            type: 'command',
            command: 'node scripts/slim-command-hook.mjs',
            timeout: 5,
          },
        ],
      },
    ]
    hooksConfig.hooks.PostToolUse = [
      {
        matcher: 'run_command|read_file',
        hooks: [
          {
            type: 'command',
            command: `node scripts/truncate-result-hook.mjs --max-bytes ${Math.max(4096, largeOutputBytes - 4096)}`,
            timeout: 5,
          },
        ],
      },
    ]
  }

  if (needCompactionDigest) {
    triggers.push('post_compaction_amnesia_reads')
    hooksReasons.push(
      `Detected ${attribution.postCompactionDuplicateReads.count} post-compaction duplicate read(s) across ${attribution.postCompactionDuplicateReads.uniqueFilesReRead} file(s); inject a compact file-footprint digest via PreInvocation before re-reading.`,
    )
    hooksConfig.hooks.PreInvocation = [
      {
        hooks: [
          {
            type: 'command',
            command: 'node scripts/inject-file-footprint-hook.mjs --max-tokens 600',
            timeout: 5,
          },
        ],
      },
    ]
  }

  if (needRetryGuard) {
    triggers.push('self_correction_retry_spiral')
    hooksReasons.push(
      `Detected ${retrySpirals.count} self-correction retry spiral(s); enforce a Stop verification gate with continuationActive loop protection.`,
    )
    hooksConfig.hooks.Stop = [
      {
        hooks: [
          {
            type: 'command',
            command: 'node scripts/stop-retry-guard-hook.mjs --max-continuations 2',
            timeout: 10,
          },
        ],
      },
    ]
  }
  const hasPlanModeDenial = (retrySpirals.items || []).some((it) =>
    /plan mode is on|tool call denied/i.test(String(it.sampleError || '')),
  )

  const ignorePatterns =
    noiseIgnoreSuggestions.length > 0
      ? noiseIgnoreSuggestions
      : needOutputSlimming || needCompactionDigest
        ? ['node_modules/', 'dist/', 'build/', 'coverage/', '*.log', '*-lock.*']
        : []

  const workflowSnippet = needWorkflowFanout
    ? [
        'from workflow import agent, parallel, phase, trajectory',
        '',
        'async def main():',
        '    with phase("slice-failures"):',
        '        recent = await trajectory(tools=["run_command"], last=15)',
        '        slices = [',
        '            {"id": f"s{i}", "excerpt": str(step)[-4000:]}',
        '            for i, step in enumerate(recent)',
        '        ]',
        '    with phase("isolated-triage"):',
        '        findings = await parallel(',
        '            agent(f"Summarize root cause only: {s[\'excerpt\']}", model="flash")',
        '            for s in slices',
        '        )',
        '    return {"findings": findings, "note": "O(N) isolated fan-out avoids O(N^2) prefix replay"}',
      ].join('\n')
    : null

  const operationalRules = []
  if (needModelPinning) {
    triggers.push('mid_session_model_switch')
    operationalRules.push(
      `Pin one primary model per conversation (${attribution.modelSwitchBusts.count} switch bust(s) detected). Delegate cross-tier tasks to isolated subagents or run_workflow instead of toggling the session model.`,
    )
  }
  if (hasPlanModeDenial) {
    triggers.push('plan_mode_denial_retry')
    operationalRules.push(
      'Detected retry spiral blocked by Plan mode / tool denial. Call exit_plan_mode before retrying edit_file or write_file.',
    )
  }
  if (needIdleHint) {
    triggers.push('idle_ttl_cliff')
    operationalRules.push(
      `Detected ${attribution.idleTtlBusts.count} idle gap(s) >= ${idleMin} min causing KV cache TTL expiry. Batch prompts into contiguous bursts or checkpoint state before long breaks.`,
    )
  }

  return {
    triggers,
    hooksJson: {
      recommended: Object.keys(hooksConfig.hooks).length > 0,
      reasons: hooksReasons,
      schema: 'grouped-camelCase',
      config: hooksConfig,
    },
    antigravityIgnore: {
      recommended: ignorePatterns.length > 0,
      command: 'npx agent-delivery ignore --apply',
      patterns: ignorePatterns,
    },
    runWorkflow: {
      recommended: needWorkflowFanout,
      reason: needWorkflowFanout
        ? 'Isolate repetitive inspections/retries in parallel worker slices to reduce O(N^2) prefix replay to O(N).'
        : 'Current step count and cache stability do not require workflow fan-out.',
      snippet: workflowSnippet,
    },
    operationalRules,
  }
}

function finalizeReport(state, meta) {
  const {
    idleTtlMs,
    largeOutputBytes,
    lookaheadSteps,
    retrySpiralThreshold,
    strictMinCacheHitPct,
    topSpikes,
  } = meta

  const weightedCacheHitPct =
    state.totalPromptTokens > 0
      ? round2((state.totalCacheReadTokens / state.totalPromptTokens) * 100)
      : null
  const unweightedAvgCacheHitPct =
    state.cacheableStepHitCount > 0
      ? round2(state.cacheableStepHitSum / state.cacheableStepHitCount)
      : null

  const modelBreakdown = []
  for (const [model, stats] of state.modelStats.entries()) {
    modelBreakdown.push({
      model,
      steps: stats.steps,
      inputTokens: stats.inputTokens,
      cacheReadTokens: stats.cacheReadTokens,
      cacheCreateTokens: stats.cacheCreateTokens,
      outputTokens: stats.outputTokens,
      totalPromptTokens: stats.totalPromptTokens,
      weightedCacheHitPct:
        stats.totalPromptTokens > 0
          ? round2((stats.cacheReadTokens / stats.totalPromptTokens) * 100)
          : null,
    })
  }
  modelBreakdown.sort((a, b) => b.totalPromptTokens - a.totalPromptTokens)

  const totalUncached = state.totalUncachedInputTokens
  const pctOfUncached = (n) => (totalUncached > 0 ? round2((n / totalUncached) * 100) : 0)

  const largeCount = state.largeOutputs.count
  const largeTriggered = state.largeOutputs.followedByCompactionInWindow
  const baseCount = state.baselineWindows.completed
  const baseTriggered = state.baselineWindows.followedByCompactionInWindow

  const largeCompactionRatePct = largeCount > 0 ? round2((largeTriggered / largeCount) * 100) : null
  const baselineCompactionRatePct = baseCount > 0 ? round2((baseTriggered / baseCount) * 100) : null
  const compactionLiftMultiplier =
    largeCompactionRatePct !== null &&
    baselineCompactionRatePct !== null &&
    baselineCompactionRatePct > 0
      ? round2(largeCompactionRatePct / baselineCompactionRatePct)
      : null

  const attribution = {
    modelSwitchBusts: {
      count: state.modelSwitches.count,
      confirmedDropCount: state.modelSwitches.confirmedDropCount,
      rebuiltUncachedTokens: state.modelSwitches.rebuiltUncachedTokens,
      shareOfUncachedPct: pctOfUncached(state.modelSwitches.rebuiltUncachedTokens),
      samples: state.modelSwitches.samples,
    },
    orchestratorHandoffBusts: {
      count: state.orchestratorHandoffs.count,
      confirmedDropCount: state.orchestratorHandoffs.confirmedDropCount,
      rebuiltUncachedTokens: state.orchestratorHandoffs.rebuiltUncachedTokens,
      shareOfUncachedPct: pctOfUncached(state.orchestratorHandoffs.rebuiltUncachedTokens),
      samples: state.orchestratorHandoffs.samples,
    },
    idleTtlBusts: {
      count: state.idleTtls.count,
      thresholdMs: idleTtlMs,
      coldDropCount: state.idleTtls.coldDropCount,
      rebuiltUncachedTokens: state.idleTtls.rebuiltUncachedTokens,
      shareOfUncachedPct: pctOfUncached(state.idleTtls.rebuiltUncachedTokens),
      maxGapMs: state.idleTtls.maxGapMs,
      samples: state.idleTtls.samples,
    },
    postCompactionDuplicateReads: {
      count: state.postCompactionDupes.count,
      uniqueFilesReRead: state.postCompactionDupes.uniqueFilesReRead,
      compactionCount: state.compactions.count,
      explicitCompactions: state.compactions.explicit,
      heuristicTokenCliffCompactions: state.compactions.tokenCliff,
      estimatedBytesReRead: state.postCompactionDupes.estimatedBytesReRead,
      trackedPaths: state.fileReadMap.size,
      trackedPathsTruncated: state.trackedPathsTruncated,
      samples: state.postCompactionDupes.samples,
    },
    largeToolOutputs20Kb: {
      count: largeCount,
      thresholdBytes: largeOutputBytes,
      lookaheadSteps,
      totalBytes: state.largeOutputs.totalBytes,
      maxBytes: state.largeOutputs.maxBytes,
      followedByCompactionInWindow: largeTriggered,
      compactionRatePct: largeCompactionRatePct,
      baselineToolOutputsEvaluated: baseCount,
      baselineFollowedByCompaction: baseTriggered,
      baselineCompactionRatePct,
      compactionLiftMultiplier,
      largeNonToolSteps: state.largeNonToolSteps,
      samples: state.largeOutputs.samples,
    },
  }

  const retrySpirals = {
    count: state.retrySpirals.totalCount,
    unresolvedCount: state.retrySpirals.unresolvedCount,
    threshold: retrySpiralThreshold,
    maxStreak: state.retrySpirals.maxStreak,
    totalFailureEvents: state.retrySpirals.totalFailureEvents,
    estimatedTokensBurned: state.retrySpirals.estimatedTokensBurned,
    items: state.retrySpirals.items,
  }

  const sameTargetChurn = {
    count: state.sameTargetChurn.totalCount,
    items: state.sameTargetChurn.items,
  }

  const summary = {
    totalLines: state.totalLines,
    parsedSteps: state.parsedSteps,
    cacheableSteps: state.cacheableSteps,
    blankLines: state.blankLines,
    malformedLines: state.malformedLines,
    clockAnomalies: state.clockAnomalies,
    tokenAccountingModes: [...state.accountingModes],
    totalInputTokens: state.totalInputTokens,
    totalCacheReadTokens: state.totalCacheReadTokens,
    totalCacheCreateTokens: state.totalCacheCreateTokens,
    totalPromptTokens: state.totalPromptTokens,
    totalUncachedInputTokens: state.totalUncachedInputTokens,
    totalOutputTokens: state.totalOutputTokens,
    totalTokens: state.totalPromptTokens + state.totalOutputTokens,
    weightedCacheHitPct,
    unweightedAvgCacheHitPct,
    compactionCount: state.compactions.count,
    durationMs:
      state.firstTsMs !== null && state.lastTsMs !== null && state.lastTsMs >= state.firstTsMs
        ? state.lastTsMs - state.firstTsMs
        : null,
  }

  const noiseIgnoreSuggestions = [...state.noiseHits.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([pattern]) => pattern)

  const prescriptions = buildPrescriptions({
    summary,
    attribution,
    retrySpirals,
    noiseIgnoreSuggestions,
    idleTtlMs,
    largeOutputBytes,
  })

  const severeIssues = []
  if (attribution.modelSwitchBusts.count > 0) severeIssues.push('model_switch_bust')
  if (attribution.idleTtlBusts.count > 0) severeIssues.push('idle_ttl_bust')
  if (attribution.postCompactionDuplicateReads.count > 0) {
    severeIssues.push('post_compaction_duplicate_read')
  }
  if (attribution.largeToolOutputs20Kb.followedByCompactionInWindow > 0) {
    severeIssues.push('large_output_compaction_correlation')
  }
  if (retrySpirals.count > 0) severeIssues.push('self_correction_retry_spiral')
  if (weightedCacheHitPct !== null && weightedCacheHitPct < strictMinCacheHitPct) {
    severeIssues.push('low_weighted_cache_hit')
  }

  return {
    schemaVersion: TRAJECTORY_SCHEMA_VERSION,
    ok: true,
    exitCode: meta.strict && severeIssues.length > 0 ? 2 : 0,
    ...(meta.fileInfo ? { file: meta.fileInfo } : {}),
    config: {
      idleTtlMs,
      largeOutputBytes,
      lookaheadSteps,
      topSpikes,
      retrySpiralThreshold,
      strictMinCacheHitPct,
    },
    summary,
    modelBreakdown,
    attribution,
    retrySpirals,
    sameTargetChurn,
    topTokenSpikes: state.topSpikes,
    malformedSamples: state.malformedSamples,
    compactionEvents: state.compactions.samples,
    prescriptions,
    severeIssues,
  }
}

export async function analyzeTrajectoryStream(readableStream, options = {}) {
  if (!readableStream || typeof readableStream[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('analyzeTrajectoryStream requires a readable async-iterable stream')
  }

  const idleTtlMs =
    options.idleTtlMs !== undefined ? Math.max(1, Number(options.idleTtlMs)) : DEFAULT_IDLE_TTL_MS
  const largeOutputBytes =
    options.largeOutputBytes !== undefined
      ? Math.max(1, Number(options.largeOutputBytes))
      : DEFAULT_LARGE_OUTPUT_BYTES
  const lookaheadSteps =
    options.lookaheadSteps !== undefined
      ? Math.max(1, Math.floor(Number(options.lookaheadSteps)))
      : DEFAULT_COMPACTION_LOOKAHEAD
  const topSpikes =
    options.topSpikes !== undefined
      ? Math.max(1, Math.floor(Number(options.topSpikes)))
      : DEFAULT_TOP_SPIKES
  const retrySpiralThreshold =
    options.retrySpiralThreshold !== undefined
      ? Math.max(2, Math.floor(Number(options.retrySpiralThreshold)))
      : DEFAULT_RETRY_SPIRAL_THRESHOLD
  const maxSamples =
    options.maxSamples !== undefined
      ? Math.max(1, Math.floor(Number(options.maxSamples)))
      : DEFAULT_MAX_SAMPLES
  const maxTrackedPaths =
    options.maxTrackedPaths !== undefined
      ? Math.max(100, Math.floor(Number(options.maxTrackedPaths)))
      : DEFAULT_MAX_TRACKED_PATHS
  const detectTokenCliffCompaction = options.detectTokenCliffCompaction !== false
  const tokenAccounting = options.tokenAccounting ?? 'auto'
  const strict = Boolean(options.strict)
  const strictMinCacheHitPct =
    options.strictMinCacheHitPct !== undefined
      ? Number(options.strictMinCacheHitPct)
      : DEFAULT_STRICT_MIN_CACHE_HIT_PCT

  const state = {
    totalLines: 0,
    parsedSteps: 0,
    cacheableSteps: 0,
    blankLines: 0,
    malformedLines: 0,
    malformedSamples: [],
    clockAnomalies: 0,
    accountingModes: new Set(),
    firstTsMs: null,
    lastTsMs: null,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreateTokens: 0,
    totalPromptTokens: 0,
    totalUncachedInputTokens: 0,
    totalOutputTokens: 0,
    cacheableStepHitSum: 0,
    cacheableStepHitCount: 0,
    modelStats: new Map(),
    prevModel: null,
    prevCacheableTsMs: null,
    prevCacheablePromptTokens: 0,
    prevCacheableHitPct: null,
    hasOrchestratorSignal: false,
    modelSwitches: { count: 0, confirmedDropCount: 0, rebuiltUncachedTokens: 0, samples: [] },
    orchestratorHandoffs: { count: 0, confirmedDropCount: 0, rebuiltUncachedTokens: 0, samples: [] },
    idleTtls: { count: 0, coldDropCount: 0, rebuiltUncachedTokens: 0, maxGapMs: 0, samples: [] },
    compactionEpoch: 0,
    compactions: { count: 0, explicit: 0, tokenCliff: 0, samples: [] },
    fileReadMap: new Map(),
    trackedPathsTruncated: false,
    postCompactionDupes: { count: 0, uniqueFilesReRead: 0, estimatedBytesReRead: 0, samples: [] },
    pendingReadQueue: [],
    pendingToolQueue: [],
    largeOutputs: { count: 0, totalBytes: 0, maxBytes: 0, followedByCompactionInWindow: 0, samples: [] },
    largeNonToolSteps: 0,
    pendingLargeWatchers: [],
    baselineWindows: { completed: 0, followedByCompactionInWindow: 0 },
    pendingBaselineWatchers: [],
    retrySpirals: { totalCount: 0, unresolvedCount: 0, maxStreak: 0, totalFailureEvents: 0, estimatedTokensBurned: 0, items: [] },
    activeSpiral: null,
    sameTargetChurn: { totalCount: 0, items: [] },
    activeEditStreak: null,
    topSpikes: [],
    noiseHits: new Map(),
  }

  function flushActiveSpiral(resolvedAfter = false) {
    const sp = state.activeSpiral
    state.activeSpiral = null
    if (!sp) return
    if (sp.count >= retrySpiralThreshold) {
      state.retrySpirals.totalCount += 1
      if (!resolvedAfter) {
        state.retrySpirals.unresolvedCount += 1
      }
      if (sp.count > state.retrySpirals.maxStreak) {
        state.retrySpirals.maxStreak = sp.count
      }
      state.retrySpirals.estimatedTokensBurned += sp.tokensBurned
      if (state.retrySpirals.items.length < maxSamples) {
        state.retrySpirals.items.push({
          startStep: sp.startStep,
          endStep: sp.endStep,
          count: sp.count,
          toolName: sp.toolName,
          signature: sp.signature,
          sampleError: sp.sampleError,
          estimatedTokensBurned: sp.tokensBurned,
          resolvedAfter: Boolean(resolvedAfter),
        })
      }
    }
  }

  function flushActiveEditStreak() {
    const es = state.activeEditStreak
    state.activeEditStreak = null
    if (!es || es.count < 3) return
    state.sameTargetChurn.totalCount += 1
    if (state.sameTargetChurn.items.length < maxSamples) {
      state.sameTargetChurn.items.push({
        startStep: es.startStep,
        endStep: es.endStep,
        count: es.count,
        toolName: es.toolName,
        target: es.target,
      })
    }
  }

  function registerCompaction(stepIndex, createdAt, method, detail) {
    state.compactionEpoch += 1
    state.compactions.count += 1
    if (method === 'explicit') {
      state.compactions.explicit += 1
      // Prevent the immediate post-checkpoint smaller prompt from double-triggering token_cliff
      state.prevCacheablePromptTokens = 0
    } else {
      state.compactions.tokenCliff += 1
    }

    if (state.compactions.samples.length < maxSamples) {
      state.compactions.samples.push({
        epoch: state.compactionEpoch,
        stepIndex,
        createdAt: createdAt || null,
        method,
        detail: sanitizeText(detail, 100),
      })
    }

    // Correlate any active >=20KB tool-output watchers within lookaheadSteps
    for (const watcher of state.pendingLargeWatchers) {
      if (!watcher.triggered) {
        const within =
          watcher.useStepDelta && stepIndex >= watcher.stepIndex
            ? stepIndex - watcher.stepIndex <= lookaheadSteps
            : watcher.stepsAfter <= lookaheadSteps
        if (within) {
          watcher.triggered = true
          state.largeOutputs.followedByCompactionInWindow += 1
          if (watcher.sampleRef) {
            watcher.sampleRef.triggeredCompaction = true
            watcher.sampleRef.compactionStep = stepIndex
            watcher.sampleRef.stepsToCompaction =
              watcher.useStepDelta && stepIndex >= watcher.stepIndex
                ? stepIndex - watcher.stepIndex
                : watcher.stepsAfter
          }
        }
      }
    }

    // Correlate baseline (<20KB) tool-output watchers for relative lift calculation
    for (const watcher of state.pendingBaselineWatchers) {
      if (!watcher.triggered) {
        const within =
          watcher.useStepDelta && stepIndex >= watcher.stepIndex
            ? stepIndex - watcher.stepIndex <= lookaheadSteps
            : watcher.stepsAfter <= lookaheadSteps
        if (within) {
          watcher.triggered = true
          state.baselineWindows.followedByCompactionInWindow += 1
        }
      }
    }
  }

  function advanceWatchers(currentStepIndex) {
    // Advance large-output watchers and drop expired entries to keep O(1) bounded memory
    let writeIdx = 0
    for (let i = 0; i < state.pendingLargeWatchers.length; i += 1) {
      const w = state.pendingLargeWatchers[i]
      w.stepsAfter += 1
      const expired = w.useStepDelta
        ? currentStepIndex - w.stepIndex > lookaheadSteps
        : w.stepsAfter > lookaheadSteps
      if (!w.triggered && !expired) {
        state.pendingLargeWatchers[writeIdx++] = w
      }
    }
    state.pendingLargeWatchers.length = writeIdx

    // Advance baseline watchers and count completed windows
    writeIdx = 0
    for (let i = 0; i < state.pendingBaselineWatchers.length; i += 1) {
      const w = state.pendingBaselineWatchers[i]
      w.stepsAfter += 1
      const expired = w.useStepDelta
        ? currentStepIndex - w.stepIndex > lookaheadSteps
        : w.stepsAfter > lookaheadSteps
      if (expired) {
        state.baselineWindows.completed += 1
      } else {
        state.pendingBaselineWatchers[writeIdx++] = w
      }
    }
    state.pendingBaselineWatchers.length = writeIdx
  }

  const rl = readline.createInterface({
    input: readableStream,
    crlfDelay: Infinity,
  })

  try {
    for await (let rawLine of rl) {
      state.totalLines += 1
      if (state.totalLines === 1 && rawLine.charCodeAt(0) === 0xfeff) {
        rawLine = rawLine.slice(1)
      }
      if (rawLine.trim() === '') {
        state.blankLines += 1
        continue
      }

      let rec
      try {
        rec = JSON.parse(rawLine)
      } catch (err) {
        state.malformedLines += 1
        if (state.malformedSamples.length < maxSamples) {
          state.malformedSamples.push({
            lineNumber: state.totalLines,
            reason: sanitizeText(err && err.message ? err.message : 'invalid_json', 80),
          })
        }
        continue
      }

      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        state.malformedLines += 1
        if (state.malformedSamples.length < maxSamples) {
          state.malformedSamples.push({
            lineNumber: state.totalLines,
            reason: 'expected_json_object',
          })
        }
        continue
      }

      state.parsedSteps += 1
      const rawStepIndex = rec.step_index ?? rec.stepIndex ?? rec.index
      const hasNumericStepIndex =
        typeof rawStepIndex === 'number' && Number.isFinite(rawStepIndex)
      const stepIndex = hasNumericStepIndex ? rawStepIndex : state.parsedSteps - 1
      const type = String(rec.type ?? rec.kind ?? rec.event_type ?? rec.role ?? 'UNKNOWN')
        .trim()
        .toUpperCase()
      const createdAtRaw = rec.created_at ?? rec.createdAt ?? rec.timestamp ?? rec.ts ?? rec.time
      const tsMs = parseTimestampMs(createdAtRaw)
      const createdAt = typeof createdAtRaw === 'string' ? createdAtRaw : tsMs !== null ? new Date(tsMs).toISOString() : null

      if (tsMs !== null) {
        if (state.firstTsMs === null || tsMs < state.firstTsMs) state.firstTsMs = tsMs
        if (state.lastTsMs !== null && tsMs < state.lastTsMs) {
          state.clockAnomalies += 1
        } else {
          state.lastTsMs = tsMs
        }
      }

      // Advance active lookahead windows for previous tool outputs before handling this record
      advanceWatchers(stepIndex)

      const tok = extractTokens(rec, tokenAccounting)
      const model = normalizeModelName(rec)
      const toolCalls = extractToolCalls(rec)
      const toolOutputFlag = isToolOutputRecord(rec, type)
      const previewSource = toolOutputFlag ? getToolOutputPayload(rec) : (rec.content ?? rec.message ?? rec.summary ?? '')
      const previewText = extractStringPreview(previewSource, 600)

      // Explicit compaction boundary check
      const explicitComp = isExplicitCompaction(rec, type, previewText)
      if (explicitComp) {
        registerCompaction(stepIndex, createdAt, 'explicit', previewText || type)
      }

      // Handle cacheable / LLM turns (never treat explicit CHECKPOINT / compaction rollups as single turns)
      const isCacheable =
        !explicitComp &&
        (tok.totalPromptTokens > 0 ||
          tok.outputTokens > 0 ||
          CACHEABLE_TYPES.has(type) ||
          (Boolean(model) && !toolOutputFlag))

      let stepLikelyCause = 'steady_prefix'
      let stepCacheHitPct = null

      if (isCacheable) {
        state.cacheableSteps += 1
        if (tok.totalPromptTokens > 0 || tok.outputTokens > 0) {
          state.accountingModes.add(tok.accountingMode)
        }
        state.totalInputTokens += tok.inputTokens
        state.totalCacheReadTokens += tok.cacheReadTokens
        state.totalCacheCreateTokens += tok.cacheCreateTokens
        state.totalPromptTokens += tok.totalPromptTokens
        state.totalUncachedInputTokens += tok.uncachedInputTokens
        state.totalOutputTokens += tok.outputTokens

        if (tok.totalPromptTokens > 0) {
          stepCacheHitPct = round2((tok.cacheReadTokens / tok.totalPromptTokens) * 100)
          state.cacheableStepHitSum += stepCacheHitPct
          state.cacheableStepHitCount += 1
        }

        if (model) {
          let m = state.modelStats.get(model)
          if (!m) {
            m = {
              steps: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              outputTokens: 0,
              totalPromptTokens: 0,
            }
            state.modelStats.set(model, m)
          }
          m.steps += 1
          m.inputTokens += tok.inputTokens
          m.cacheReadTokens += tok.cacheReadTokens
          m.cacheCreateTokens += tok.cacheCreateTokens
          m.outputTokens += tok.outputTokens
          m.totalPromptTokens += tok.totalPromptTokens
        }

        // Detect Orchestrator planner<->executor sessions
        if (
          (model && model.toLowerCase().includes('orchestrator')) ||
          toolCalls.some((tc) => tc.name === 'exit_plan_mode' || tc.name === 'enter_plan_mode')
        ) {
          state.hasOrchestratorSignal = true
        }

        // Dimension ①: Model switch busts (separate legitimate Orchestrator handoffs)
        const modelSwitched = Boolean(model && state.prevModel !== null && model !== state.prevModel)
        const isOrchPair = (a, b) => {
          const la = String(a || '').toLowerCase()
          const lb = String(b || '').toLowerCase()
          const isExec = (s) => s.includes('helium') || s.includes('hydrogen')
          const isPlan = (s) =>
            s.includes('neon') ||
            s.includes('carbon') ||
            s.includes('pro') ||
            s.includes('opus') ||
            s.includes('sonnet')
          return (isExec(la) && isPlan(lb)) || (isPlan(la) && isExec(lb)) || (isExec(la) && isExec(lb))
        }
        if (modelSwitched) {
          const confirmedDrop =
            tok.uncachedInputTokens > 0 &&
            (state.prevCacheableHitPct === null ||
              stepCacheHitPct === null ||
              stepCacheHitPct < state.prevCacheableHitPct ||
              stepCacheHitPct < 50)
          const bucket =
            state.hasOrchestratorSignal && isOrchPair(state.prevModel, model)
              ? state.orchestratorHandoffs
              : state.modelSwitches
          bucket.count += 1
          bucket.rebuiltUncachedTokens += tok.uncachedInputTokens
          if (confirmedDrop) bucket.confirmedDropCount += 1
          stepLikelyCause =
            bucket === state.orchestratorHandoffs ? 'orchestrator_handoff' : 'model_switch'
          if (bucket.samples.length < maxSamples) {
            bucket.samples.push({
              stepIndex,
              createdAt,
              fromModel: state.prevModel,
              toModel: model,
              uncachedInputTokens: tok.uncachedInputTokens,
              cacheReadTokens: tok.cacheReadTokens,
              totalPromptTokens: tok.totalPromptTokens,
              stepCacheHitPct,
              confirmedDrop,
            })
          }
        }

        // Dimension ②: Idle TTL busts (>= 5 min gap between consecutive cacheable turns)
        if (tsMs !== null && state.prevCacheableTsMs !== null && tsMs >= state.prevCacheableTsMs) {
          const gapMs = tsMs - state.prevCacheableTsMs
          if (gapMs >= idleTtlMs) {
            state.idleTtls.count += 1
            state.idleTtls.rebuiltUncachedTokens += tok.uncachedInputTokens
            if (gapMs > state.idleTtls.maxGapMs) state.idleTtls.maxGapMs = gapMs
            const isColdDrop = stepCacheHitPct === null ? true : stepCacheHitPct < 50
            if (isColdDrop) state.idleTtls.coldDropCount += 1
            if (stepLikelyCause === 'steady_prefix') stepLikelyCause = 'idle_ttl'
            if (state.idleTtls.samples.length < maxSamples) {
              state.idleTtls.samples.push({
                stepIndex,
                createdAt,
                gapMs,
                gapMinutes: round2(gapMs / 60000),
                model: model ?? state.prevModel,
                uncachedInputTokens: tok.uncachedInputTokens,
                cacheReadTokens: tok.cacheReadTokens,
                totalPromptTokens: tok.totalPromptTokens,
                stepCacheHitPct,
                isColdDrop,
              })
            }
          }
        }

        // Heuristic token-cliff compaction detection (only when not already explicit & no model switch)
        if (
          detectTokenCliffCompaction &&
          !explicitComp &&
          !modelSwitched &&
          state.prevCacheablePromptTokens >= DEFAULT_TOKEN_CLIFF_MIN_TOKENS &&
          tok.totalPromptTokens > 0 &&
          tok.totalPromptTokens <= state.prevCacheablePromptTokens * DEFAULT_TOKEN_CLIFF_DROP_RATIO
        ) {
          registerCompaction(
            stepIndex,
            createdAt,
            'token_cliff',
            `prompt dropped ${state.prevCacheablePromptTokens} -> ${tok.totalPromptTokens}`,
          )
          if (stepLikelyCause === 'steady_prefix') stepLikelyCause = 'post_compaction'
        }

        if (state.activeSpiral) {
          state.activeSpiral.tokensBurned += tok.totalTokens
        }

        insertTopSpike(
          state.topSpikes,
          {
            stepIndex,
            type,
            createdAt,
            model: model ?? state.prevModel,
            inputTokens: tok.inputTokens,
            cacheReadTokens: tok.cacheReadTokens,
            cacheCreateTokens: tok.cacheCreateTokens,
            outputTokens: tok.outputTokens,
            totalPromptTokens: tok.totalPromptTokens,
            uncachedInputTokens: tok.uncachedInputTokens,
            totalTokens: tok.totalTokens,
            stepCacheHitPct,
            toolNames: toolCalls.slice(0, 6).map((c) => c.name),
            likelyCause:
              state.pendingLargeWatchers.length > 0 && stepLikelyCause === 'steady_prefix'
                ? 'large_tool_output'
                : stepLikelyCause,
          },
          topSpikes,
        )

        if (model) state.prevModel = model
        if (tsMs !== null && (state.prevCacheableTsMs === null || tsMs >= state.prevCacheableTsMs)) {
          state.prevCacheableTsMs = tsMs
        }
        if (tok.totalPromptTokens > 0) {
          state.prevCacheablePromptTokens = tok.totalPromptTokens
          state.prevCacheableHitPct = stepCacheHitPct
        }
      }

      // Extract tool calls: Dimension ③ (post-compaction duplicate reads) & retry-spiral correlation
      if (toolCalls.length > 0 && !toolOutputFlag) {
        for (const call of toolCalls) {
          const sig = extractCommandSignature(call)
          const rawEditTarget =
            call.name === 'edit_file' || call.name === 'write_file'
              ? String(call.args?.Path ?? call.args?.path ?? call.args?.file_path ?? call.args?.TargetFile ?? '').trim()
              : ''
          const editTarget = rawEditTarget ? sanitizePathForDisplay(rawEditTarget) : ''
          state.pendingToolQueue.push({ name: call.name, signature: sig, editTarget, stepIndex })
          if (state.pendingToolQueue.length > 64) state.pendingToolQueue.shift()

          const readInfo = extractFileReadFromCall(call)
          if (readInfo) {
            recordNoiseHits(readInfo.normalized, state.noiseHits)
            const existing = state.fileReadMap.get(readInfo.pathHash)
            const curRange = parseLineRange(readInfo.range)
            const isFullRead = readInfo.range === 'full'
            if (existing) {
              const prevRanges = existing.seenRanges || [[1, 1e9]]
              const overlapsPrev =
                isFullRead || prevRanges.some((r) => rangesOverlap(curRange, r))
              if (
                state.compactionEpoch > 0 &&
                existing.lastReadEpoch < state.compactionEpoch &&
                overlapsPrev
              ) {
                state.postCompactionDupes.count += 1
                const isFirstReReadThisEpoch = existing.reReadInEpoch !== state.compactionEpoch
                if (isFirstReReadThisEpoch) {
                  state.postCompactionDupes.uniqueFilesReRead += 1
                  existing.reReadInEpoch = state.compactionEpoch
                }
                existing.lastReadEpoch = state.compactionEpoch
                existing.lastStep = stepIndex
                existing.readCount += 1

                let sampleRef = null
                if (state.postCompactionDupes.samples.length < maxSamples) {
                  sampleRef = {
                    stepIndex,
                    createdAt,
                    compactionEpoch: state.compactionEpoch,
                    path: readInfo.displayPath,
                    range: readInfo.range,
                    previousReadStep: existing.prevStepBeforeUpdate,
                    previousReadEpoch: existing.prevEpochBeforeUpdate,
                    estimatedBytes: 0,
                  }
                  state.postCompactionDupes.samples.push(sampleRef)
                }
                existing.prevStepBeforeUpdate = stepIndex
                existing.prevEpochBeforeUpdate = state.compactionEpoch
                state.pendingReadQueue.push({ stepIndex, sampleRef })
                if (state.pendingReadQueue.length > 64) state.pendingReadQueue.shift()
              } else {
                existing.lastReadEpoch = state.compactionEpoch
                existing.lastStep = stepIndex
                existing.prevStepBeforeUpdate = stepIndex
                existing.prevEpochBeforeUpdate = state.compactionEpoch
                existing.readCount += 1
              }
              if (prevRanges.length < 32) {
                prevRanges.push(curRange)
                existing.seenRanges = prevRanges
              }
            } else if (state.fileReadMap.size < maxTrackedPaths) {
              state.fileReadMap.set(readInfo.pathHash, {
                lastReadEpoch: state.compactionEpoch,
                prevEpochBeforeUpdate: state.compactionEpoch,
                lastStep: stepIndex,
                prevStepBeforeUpdate: stepIndex,
                reReadInEpoch: -1,
                readCount: 1,
                seenRanges: [curRange],
              })
            } else {
              state.trackedPathsTruncated = true
            }
          }
        }
      }

      // Reset retry spiral on explicit new user input turn
      if (type === 'USER_INPUT') {
        flushActiveSpiral()
        flushActiveEditStreak()
      }

      // Tool output inspection: Dimension ④ (>=20KB large output) + retry spirals
      if (toolOutputFlag) {
        const payload = getToolOutputPayload(rec)
        const outputBytes = extractByteLength(payload)
        const pairedTool =
          state.pendingToolQueue.length > 0
            ? state.pendingToolQueue.shift()
            : {
                name: String(rec.tool_name ?? rec.toolName ?? rec.tool ?? 'tool'),
                signature: String(rec.tool_name ?? rec.toolName ?? rec.tool ?? 'tool'),
                stepIndex,
              }

        if (outputBytes > 0 && state.pendingReadQueue.length > 0) {
          const pendingRead = state.pendingReadQueue.shift()
          state.postCompactionDupes.estimatedBytesReRead += outputBytes
          if (pendingRead && pendingRead.sampleRef) {
            pendingRead.sampleRef.estimatedBytes = outputBytes
          }
        }

        if (outputBytes >= largeOutputBytes) {
          recordNoiseHits(previewText, state.noiseHits)
          state.largeOutputs.count += 1
          state.largeOutputs.totalBytes += outputBytes
          if (outputBytes > state.largeOutputs.maxBytes) {
            state.largeOutputs.maxBytes = outputBytes
          }
          let sampleRef = null
          if (state.largeOutputs.samples.length < maxSamples) {
            sampleRef = {
              stepIndex,
              createdAt,
              toolName: pairedTool.name,
              outputBytes,
              outputKb: round2(outputBytes / 1024),
              triggeredCompaction: false,
              compactionStep: null,
              stepsToCompaction: null,
            }
            state.largeOutputs.samples.push(sampleRef)
          }
          state.pendingLargeWatchers.push({
            stepIndex,
            useStepDelta: hasNumericStepIndex,
            stepsAfter: 0,
            triggered: false,
            sampleRef,
          })
          // Bound pending watcher queue even under pathological consecutive large outputs
          if (state.pendingLargeWatchers.length > 64) {
            state.pendingLargeWatchers.shift()
          }
        } else {
          state.pendingBaselineWatchers.push({
            stepIndex,
            useStepDelta: hasNumericStepIndex,
            stepsAfter: 0,
            triggered: false,
          })
          if (state.pendingBaselineWatchers.length > 128) {
            state.pendingBaselineWatchers.shift()
          }
        }

        // Failure & retry-spiral detection
        const failure = detectToolFailure(rec, previewText)
        if (failure.failed) {
          flushActiveEditStreak()
          state.retrySpirals.totalFailureEvents += 1
          if (state.activeSpiral) {
            state.activeSpiral.count += 1
            state.activeSpiral.endStep = stepIndex
          } else {
            state.activeSpiral = {
              startStep: stepIndex,
              endStep: stepIndex,
              count: 1,
              toolName: pairedTool.name,
              signature: pairedTool.signature,
              sampleError: failure.reason,
              tokensBurned: 0,
            }
          }
        } else {
          flushActiveSpiral(true)
          if (pairedTool.editTarget) {
            if (state.activeEditStreak && state.activeEditStreak.target === pairedTool.editTarget) {
              state.activeEditStreak.count += 1
              state.activeEditStreak.endStep = stepIndex
            } else {
              flushActiveEditStreak()
              state.activeEditStreak = {
                startStep: stepIndex,
                endStep: stepIndex,
                count: 1,
                toolName: pairedTool.name,
                target: pairedTool.editTarget,
              }
            }
          } else {
            flushActiveEditStreak()
          }
        }
      } else if (!isCacheable && !explicitComp) {
        // Track oversized non-tool records separately so they don't pollute tool-output stats
        const nonToolBytes = extractByteLength(rec.content ?? rec.message ?? '')
        if (nonToolBytes >= largeOutputBytes) {
          state.largeNonToolSteps += 1
        }
      }
    }
  } finally {
    rl.close()
  }

  // Flush trailing active spiral, edit streak, and partial baseline windows at EOF
  flushActiveSpiral(false)
  flushActiveEditStreak()
  for (const w of state.pendingBaselineWatchers) {
    if (!w.triggered && w.stepsAfter > 0) {
      state.baselineWindows.completed += 1
    }
  }

  return finalizeReport(state, {
    idleTtlMs,
    largeOutputBytes,
    lookaheadSteps,
    topSpikes,
    retrySpiralThreshold,
    strict,
    strictMinCacheHitPct,
    fileInfo: options.fileInfo ?? null,
  })
}

export async function analyzeTrajectoryFile(jsonlPath, options = {}) {
  if (typeof jsonlPath !== 'string' || jsonlPath.trim() === '') {
    throw new Error('Trajectory JSONL path must be a non-empty string')
  }
  const absPath = path.resolve(jsonlPath)
  const st = statSync(absPath)
  if (!st.isFile()) {
    throw new Error(`Trajectory path is not a regular file: ${path.basename(absPath)}`)
  }
  const stream = createReadStream(absPath, {
    encoding: 'utf8',
    highWaterMark: 64 * 1024,
  })
  try {
    return await analyzeTrajectoryStream(stream, {
      ...options,
      fileInfo: {
        fileName: path.basename(absPath),
        displayPath: sanitizePathForDisplay(absPath),
        fileSizeBytes: st.size,
      },
    })
  } finally {
    if (!stream.destroyed) stream.destroy()
  }
}

export function formatTrajectoryReport(report) {
  const s = report.summary
  const a = report.attribution
  const r = report.retrySpirals
  const hitLabel = s.weightedCacheHitPct === null ? 'n/a' : `${s.weightedCacheHitPct}%`
  const unwtLabel = s.unweightedAvgCacheHitPct === null ? 'n/a' : `${s.unweightedAvgCacheHitPct}%`
  const liftLabel =
    a.largeToolOutputs20Kb.compactionLiftMultiplier === null
      ? 'n/a'
      : `${a.largeToolOutputs20Kb.compactionLiftMultiplier}x`

  const lines = [
    'Antigravity Trajectory Cache Forensics Report',
    `  File: ${report.file ? `${report.file.fileName} (${report.file.fileSizeBytes} B)` : '<stream>'}`,
    `  Steps: ${s.parsedSteps} parsed (${s.cacheableSteps} cacheable, ${s.malformedLines} malformed, ${s.blankLines} blank)`,
    `  Tokens: prompt=${s.totalPromptTokens} (cached=${s.totalCacheReadTokens}, uncached=${s.totalUncachedInputTokens}), output=${s.totalOutputTokens}`,
    `  Weighted KV Cache Hit: ${hitLabel} (unweighted avg: ${unwtLabel})`,
    '',
    'Four-Dimension Cache-Bust Attribution:',
    `  1. modelSwitchBusts: ${a.modelSwitchBusts.count} (confirmedDrops=${a.modelSwitchBusts.confirmedDropCount}, rebuilt=${a.modelSwitchBusts.rebuiltUncachedTokens} tok, ${a.modelSwitchBusts.shareOfUncachedPct}%)`,
    `     orchestratorHandoffBusts: ${a.orchestratorHandoffBusts?.count ?? 0} (rebuilt=${a.orchestratorHandoffBusts?.rebuiltUncachedTokens ?? 0} tok)`,
    `  2. idleTtlBusts (>=${round2(a.idleTtlBusts.thresholdMs / 60000)}m): ${a.idleTtlBusts.count} (coldDrops=${a.idleTtlBusts.coldDropCount}, rebuilt=${a.idleTtlBusts.rebuiltUncachedTokens} tok, ${a.idleTtlBusts.shareOfUncachedPct}%)`,
    `  3. postCompactionDuplicateReads: ${a.postCompactionDuplicateReads.count} (uniqueFiles=${a.postCompactionDuplicateReads.uniqueFilesReRead}, compactions=${a.postCompactionDuplicateReads.compactionCount})`,
    `  4. largeToolOutputs20Kb (>=${Math.round(a.largeToolOutputs20Kb.thresholdBytes / 1024)}KB): ${a.largeToolOutputs20Kb.count} (compactionIn${a.largeToolOutputs20Kb.lookaheadSteps}Steps=${a.largeToolOutputs20Kb.followedByCompactionInWindow}, lift=${liftLabel})`,
    '',
    `Self-Correction Retry Spirals (>=${r.threshold} failures): ${r.count} (unresolved=${r.unresolvedCount ?? 0}, maxStreak=${r.maxStreak}, totalFailures=${r.totalFailureEvents})`,
  ]

  if (report.topTokenSpikes.length > 0) {
    lines.push('', 'Top Token Spikes:')
    for (const sp of report.topTokenSpikes) {
      lines.push(
        `  - step #${sp.stepIndex} total=${sp.totalTokens} (prompt=${sp.totalPromptTokens}, cached=${sp.cacheReadTokens}, out=${sp.outputTokens}, hit=${sp.stepCacheHitPct ?? 'n/a'}%, cause=${sp.likelyCause})`,
      )
    }
  }

  lines.push(
    '',
    'Prescriptions:',
    `  - hooks.json: ${report.prescriptions.hooksJson.recommended ? 'recommended (grouped camelCase)' : 'optional'}`,
    `  - .antigravityignore: ${report.prescriptions.antigravityIgnore.recommended ? report.prescriptions.antigravityIgnore.patterns.join(', ') : 'none needed'}`,
    `  - run_workflow: ${report.prescriptions.runWorkflow.recommended ? 'recommended (O(N^2) -> O(N) fan-out)' : 'optional'}`,
  )
  if (report.prescriptions.operationalRules.length > 0) {
    for (const rule of report.prescriptions.operationalRules) {
      lines.push(`  - ops: ${rule}`)
    }
  }
  return `${lines.join('\n')}\n`
}

export function parseCliArgs(argv) {
  let filePath = null
  let jsonMode = false
  let strict = false
  let help = false
  let idleTtlMs = DEFAULT_IDLE_TTL_MS
  let largeOutputBytes = DEFAULT_LARGE_OUTPUT_BYTES
  let lookaheadSteps = DEFAULT_COMPACTION_LOOKAHEAD
  let topSpikes = DEFAULT_TOP_SPIKES
  let retrySpiralThreshold = DEFAULT_RETRY_SPIRAL_THRESHOLD
  let maxSamples = DEFAULT_MAX_SAMPLES

  const readNumberFlag = (flag, raw) => {
    if (raw === undefined || raw.trim() === '') {
      throw new Error(`Missing numeric value for ${flag}`)
    }
    const n = Number(raw)
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`Invalid positive number for ${flag}: ${raw}`)
    }
    return n
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      jsonMode = true
    } else if (arg === '--strict') {
      strict = true
    } else if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg === '--file' || arg === '--path') {
      filePath = argv[++i] ?? null
    } else if (arg === '--idle-ttl-minutes') {
      idleTtlMs = Math.round(readNumberFlag(arg, argv[++i]) * 60 * 1000)
    } else if (arg === '--idle-ttl-ms') {
      idleTtlMs = Math.round(readNumberFlag(arg, argv[++i]))
    } else if (arg === '--large-bytes') {
      largeOutputBytes = Math.round(readNumberFlag(arg, argv[++i]))
    } else if (arg === '--lookahead') {
      lookaheadSteps = Math.floor(readNumberFlag(arg, argv[++i]))
    } else if (arg === '--top') {
      topSpikes = Math.floor(readNumberFlag(arg, argv[++i]))
    } else if (arg === '--retry-threshold') {
      retrySpiralThreshold = Math.floor(readNumberFlag(arg, argv[++i]))
    } else if (arg === '--max-samples') {
      maxSamples = Math.floor(readNumberFlag(arg, argv[++i]))
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else if (filePath === null) {
      filePath = arg
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`)
    }
  }

  return {
    filePath,
    jsonMode,
    strict,
    help,
    idleTtlMs,
    largeOutputBytes,
    lookaheadSteps,
    topSpikes,
    retrySpiralThreshold,
    maxSamples,
  }
}

async function main() {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`${err.message}\n`)
    process.exitCode = 1
    return
  }

  if (opts.help) {
    process.stdout.write(
      [
        'Usage: node scripts/antigravity-trajectory.mjs <transcript.jsonl> [options]',
        '  --file, --path <jsonl>      Input JSONL trajectory path',
        '  --json                      Emit machine-readable JSON report',
        '  --strict                    Exit 2 when severe cache/loop issues are found',
        '  --idle-ttl-minutes <n>      Idle TTL cliff threshold in minutes (default: 5)',
        '  --idle-ttl-ms <n>           Idle TTL cliff threshold in milliseconds',
        '  --large-bytes <n>           Large tool-output threshold in UTF-8 bytes (default: 20480)',
        '  --lookahead <n>             Post-output compaction lookahead steps (default: 3)',
        '  --top <n>                   Number of top token spike steps to report (default: 5)',
        '  --retry-threshold <n>       Consecutive failures to flag retry spiral (default: 3)',
        '  --max-samples <n>           Max sample records retained per category (default: 25)',
      ].join('\n') + '\n',
    )
    return
  }

  if (!opts.filePath) {
    process.stderr.write('Missing required trajectory JSONL path (use --help for usage).\n')
    process.exitCode = 1
    return
  }

  try {
    const report = await analyzeTrajectoryFile(opts.filePath, opts)
    if (opts.jsonMode) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      process.stdout.write(formatTrajectoryReport(report))
    }
    process.exitCode = report.exitCode
  } catch (err) {
    if (opts.jsonMode) {
      process.stdout.write(
        `${JSON.stringify(
          {
            schemaVersion: TRAJECTORY_SCHEMA_VERSION,
            ok: false,
            exitCode: 1,
            error: sanitizeText(err && err.message ? err.message : String(err), 200),
          },
          null,
          2,
        )}\n`,
      )
    } else {
      process.stderr.write(`${sanitizeText(err && err.message ? err.message : String(err), 200)}\n`)
    }
    process.exitCode = 1
  }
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
