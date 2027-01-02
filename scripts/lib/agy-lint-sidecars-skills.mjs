// Zero-dependency static linter for Antigravity sidecar.json and SKILL.md files.
// Validates rules SC001-SC003 (sidecars) and SK001-SK002 (skills).

import fs from 'node:fs'
import path from 'node:path'
import { parseJsonc } from './agy-lint-plugins-mcp.mjs'

export const VALID_RESTART_POLICIES = Object.freeze(['always', 'on-failure', 'never'])
export const DEFAULT_SKILL_MAX_LINES = 200
export const DEFAULT_SKILL_MAX_BYTES = 18 * 1024
export const DEFAULT_SKILL_MAX_DESC_BYTES = 1200
export const DEFAULT_SKILLS_TOTAL_INDEX_BYTES = 16 * 1024

export const RULES = Object.freeze({
  SC001: Object.freeze({
    id: 'SC001',
    severity: 'error',
    title: 'sidecar.json must use snake_case keys and valid restart_policy enum literals',
  }),
  SC002: Object.freeze({
    id: 'SC002',
    severity: 'error',
    title: 'schedule sidecar args must follow the positional CRON_TZ + separator contract',
  }),
  SC003: Object.freeze({
    id: 'SC003',
    severity: 'error',
    title: 'agent_permissions.access_grants must not use broad wildcards or invalid wrappers',
  }),
  SK001: Object.freeze({
    id: 'SK001',
    severity: 'error',
    title: 'SKILL.md must include YAML frontmatter with required name and description fields',
  }),
  SK002: Object.freeze({
    id: 'SK002',
    severity: 'warn',
    title: 'SKILL.md should split large bodies into references/ and replace placeholder descriptions',
  }),
  SK003: Object.freeze({
    id: 'SK003',
    severity: 'warn',
    title: 'SKILL.md frontmatter description should stay concise to limit always-on index token tax',
  }),
  SK004: Object.freeze({
    id: 'SK004',
    severity: 'warn',
    title: 'Total active SKILL.md index descriptions in a skills root should stay within the shared prompt budget',
  }),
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
])

const SKILL_SUPPORT_SUBDIRS = new Set(['references', 'examples', 'resources', 'templates', 'fixtures'])
const VALID_RESTART_POLICY_SET = new Set(VALID_RESTART_POLICIES)
const VALID_GRANT_WRAPPERS = new Set([
  'command',
  'read_file',
  'write_file',
  'mcp',
  'read_url',
  'execute_url',
])
const NON_SCHEMA_MAP_KEYS = new Set(['env'])
const PROTO_ENUM_RE = /^SIDECAR_[A-Z0-9_]+$/
const CAMEL_CASE_KEY_RE = /[A-Z]/
const RAW_OFFSET_TZ_RE = /^(?:[+-]\d{2}(?::?\d{2})?|(?:UTC|GMT)[+-]\d{1,2}(?::?\d{2})?)$/i
const IANA_AREA_LOC_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/
const CRON_PREFIX_RE = /^CRON_TZ=([^\s]+)\s+(.+)$/
const SCHEDULE_WRAPPER_FLAG_RE = /^--?(?:cron|schedule|command|prompt)(?:=|$)/i
const MONTH_NAMES = new Set(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'])
const DOW_NAMES = new Set(['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'])
const PLACEHOLDER_DESCRIPTION_RES = [
  /^replace\s+with\s+(?:a\s+|the\s+)?description\b/i,
  /^(?:todo|tbd|fixme)(?:$|[\s:.-])/i,
  /^placeholder(?:$|[\s:.-])/i,
  /^<[^>]*description[^>]*>$/i,
  /^\[[^\]]*description[^\]]*\]$/i,
  /^insert\s+(?:a\s+|the\s+|your\s+)?description\b/i,
  /^add\s+(?:a\s+|the\s+|your\s+)?description\b/i,
  /^describe\s+when\s+the\s+agent\s+should\s+use\s+this\s+skill\b/i,
]

function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toPosixRelative(rootDir, filePath) {
  const rel = path.relative(rootDir, filePath)
  return (rel || path.basename(filePath)).replace(/\\/g, '/')
}

function camelToSnake(key) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
}

function findJsonKeyLine(rawText, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`"${escaped}"\\s*:`)
  const lines = rawText.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    if (re.test(lines[i])) return i + 1
  }
  return 1
}

function isInsideDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

function collectTargets(rootDir, maxDepth = 6) {
  const sidecars = []
  const skills = []
  const visitedDirs = new Set()
  const seenFiles = new Set()
  const rootReal = safeRealpath(rootDir)
  const MAX_VISITED_DIRS = 2000

  const walk = (dir, insideSkillDir, depth) => {
    if (depth > maxDepth || visitedDirs.size >= MAX_VISITED_DIRS) return
    const realDir = safeRealpath(dir)
    if (visitedDirs.has(realDir) || !isInsideDir(rootReal, realDir)) return
    visitedDirs.add(realDir)

    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    const hasSkillMdHere = entries.some((entry) => entry.isFile() && entry.name === 'SKILL.md')
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        let realTarget
        let st
        try {
          realTarget = fs.realpathSync(fullPath)
          st = fs.statSync(realTarget)
        } catch {
          continue
        }
        if (!isInsideDir(rootReal, realTarget)) continue
        if (st.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue
          if ((insideSkillDir || hasSkillMdHere) && SKILL_SUPPORT_SUBDIRS.has(entry.name)) continue
          walk(fullPath, insideSkillDir || hasSkillMdHere, depth + 1)
        } else if (st.isFile() && !seenFiles.has(realTarget)) {
          if (entry.name === 'sidecar.json') {
            seenFiles.add(realTarget)
            sidecars.push(fullPath)
          } else if (entry.name === 'SKILL.md') {
            seenFiles.add(realTarget)
            skills.push(fullPath)
          }
        }
      } else if (entry.isFile()) {
        const realTarget = safeRealpath(fullPath)
        if (seenFiles.has(realTarget)) continue
        if (entry.name === 'sidecar.json') {
          seenFiles.add(realTarget)
          sidecars.push(fullPath)
        } else if (entry.name === 'SKILL.md') {
          seenFiles.add(realTarget)
          skills.push(fullPath)
        }
      } else if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if ((insideSkillDir || hasSkillMdHere) && SKILL_SUPPORT_SUBDIRS.has(entry.name)) continue
        walk(fullPath, insideSkillDir || hasSkillMdHere, depth + 1)
      }
    }
  }

  walk(rootDir, false, 0)
  return { sidecars, skills }
}

function isValidIanaTimezone(zone) {
  if (!zone || typeof zone !== 'string') return false
  if (RAW_OFFSET_TZ_RE.test(zone)) return false
  if (zone === 'UTC') return true
  if (!IANA_AREA_LOC_RE.test(zone)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

function parseCronEndpoint(token, min, max, names) {
  if (/^\d+$/.test(token)) {
    const num = Number(token)
    return num >= min && num <= max ? num : null
  }
  if (names && names.has(token.toUpperCase())) {
    return token.toUpperCase()
  }
  return null
}

function isValidCronField(field, min, max, names) {
  if (!field) return false
  const parts = field.split(',')
  for (const part of parts) {
    if (!part) return false
    const stepSplit = part.split('/')
    if (stepSplit.length > 2) return false
    const [base, stepStr] = stepSplit
    if (!base) return false
    if (stepStr !== undefined && !/^[1-9]\d*$/.test(stepStr)) return false

    if (base === '*') continue
    if (base.includes('-')) {
      const bounds = base.split('-')
      if (bounds.length !== 2) return false
      const start = parseCronEndpoint(bounds[0], min, max, names)
      const end = parseCronEndpoint(bounds[1], min, max, names)
      if (start === null || end === null) return false
      continue
    }
    if (parseCronEndpoint(base, min, max, names) === null) return false
  }
  return true
}

function validateCronExpression(cronExpr) {
  const fields = cronExpr.trim().split(/\s+/).filter(Boolean)
  if (fields.length !== 5) {
    return `expected exactly 5 cron fields (minute hour day-of-month month day-of-week), got ${fields.length}`
  }
  const specs = [
    ['minute', 0, 59, null],
    ['hour', 0, 23, null],
    ['day-of-month', 1, 31, null],
    ['month', 1, 12, MONTH_NAMES],
    ['day-of-week', 0, 7, DOW_NAMES],
  ]
  for (let i = 0; i < specs.length; i += 1) {
    const [label, min, max, names] = specs[i]
    if (!isValidCronField(fields[i], min, max, names)) {
      return `invalid ${label} field "${fields[i]}" in cron expression "${cronExpr}"`
    }
  }
  return null
}

function checkSidecarSchemaKeys(obj, rawText, file, emit, depth = 0) {
  for (const [key, value] of Object.entries(obj)) {
    const line = findJsonKeyLine(rawText, key)
    if (CAMEL_CASE_KEY_RE.test(key)) {
      const suggested = camelToSnake(key)
      emit(
        'SC001',
        file,
        line,
        `Field "${key}" uses camelCase/uppercase; use snake_case "${suggested}" instead`,
      )
    }

    if (key === 'restart_policy' || key === 'restartPolicy') {
      if (typeof value !== 'string' || !VALID_RESTART_POLICY_SET.has(value)) {
        emit(
          'SC001',
          file,
          line,
          `Invalid ${key} value ${JSON.stringify(value)}; expected one of "always", "on-failure", or "never"`,
        )
      }
      continue
    }

    if (typeof value === 'string' && PROTO_ENUM_RE.test(value) && key !== 'description') {
      emit(
        'SC001',
        file,
        line,
        `Field "${key}" uses proto enum string ${JSON.stringify(value)}; use lowercase literal values`,
      )
    }

    if (depth < 2 && isPlainObject(value) && !NON_SCHEMA_MAP_KEYS.has(key)) {
      checkSidecarSchemaKeys(value, rawText, file, emit, depth + 1)
    }
  }
}

function lintScheduleArgs(data, rawText, file, emit) {
  if (data.builtin !== 'schedule') return
  const line = findJsonKeyLine(rawText, 'args')
  const { args } = data

  if (!Array.isArray(args) || args.length === 0) {
    emit(
      'SC002',
      file,
      line,
      'schedule sidecar requires non-empty "args" array starting with "CRON_TZ=<IANA_Zone> <5-field cron>"',
    )
    return
  }

  for (let i = 0; i < args.length; i += 1) {
    if (typeof args[i] !== 'string') {
      emit('SC002', file, line, `args[${i}] must be a string, got ${typeof args[i]}`)
      return
    }
  }

  const first = args[0]
  if (first === 'agentapi' || SCHEDULE_WRAPPER_FLAG_RE.test(first) || first.startsWith('-')) {
    emit(
      'SC002',
      file,
      line,
      `args[0] must be a "CRON_TZ=<IANA_Zone> <5-field cron>" string, not ${JSON.stringify(first)}`,
    )
  } else {
    const match = CRON_PREFIX_RE.exec(first)
    if (!match) {
      emit(
        'SC002',
        file,
        line,
        `args[0] must start with "CRON_TZ=<IANA_Zone> " followed by a 5-field cron expression, got ${JSON.stringify(first)}`,
      )
    } else {
      const [, zone, cronExpr] = match
      if (!isValidIanaTimezone(zone)) {
        emit(
          'SC002',
          file,
          line,
          `args[0] uses invalid or non-IANA timezone "${zone}" (abbreviations like PST and offsets like +08:00 are forbidden)`,
        )
      }
      const cronErr = validateCronExpression(cronExpr)
      if (cronErr) {
        emit('SC002', file, line, `args[0] ${cronErr}`)
      }
    }
  }

  const sepIdx = args.indexOf('--')
  const limitBeforeSep = sepIdx >= 0 ? sepIdx : args.length
  for (let i = 0; i < limitBeforeSep; i += 1) {
    if (args[i] === '--reuse-conversation' && i !== 1) {
      emit(
        'SC002',
        file,
        line,
        `"--reuse-conversation" must immediately follow args[0] (found at args[${i}])`,
      )
    }
  }

  const cmdIdx = args[1] === '--reuse-conversation' ? 2 : 1
  if (cmdIdx >= args.length) {
    emit('SC002', file, line, 'schedule sidecar args missing command after schedule/flags')
    return
  }

  const cmd = args[cmdIdx]
  if (cmd === '--' || cmd === 'new-conversation' || SCHEDULE_WRAPPER_FLAG_RE.test(cmd)) {
    emit(
      'SC002',
      file,
      line,
      `Expected executable (e.g. "agentapi") at args[${cmdIdx}], got ${JSON.stringify(cmd)}`,
    )
  } else if (cmd === 'agentapi' && args[cmdIdx + 1] !== 'new-conversation') {
    emit(
      'SC002',
      file,
      line,
      `Expected "new-conversation" immediately after "agentapi" at args[${cmdIdx + 1}]`,
    )
  }

  if (sepIdx < 0) {
    emit('SC002', file, line, 'schedule sidecar args must include "--" separator before the prompt')
    return
  }
  if (sepIdx <= cmdIdx) {
    emit('SC002', file, line, '"--" separator must appear after the command and before the prompt')
    return
  }
  const prompt = args[sepIdx + 1]
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    emit('SC002', file, line, 'schedule sidecar args must include a non-empty prompt after "--"')
  }
}

function getForbiddenGrantReason(grant) {
  if (typeof grant !== 'string') {
    return `grant must be a string, got ${typeof grant}`
  }
  const trimmed = grant.trim()
  if (!trimmed) {
    return 'grant must not be empty'
  }
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\((.*)\)$/.exec(trimmed)
  if (!match) {
    return `invalid grant syntax "${trimmed}"`
  }
  const [, wrapper, rawInner] = match
  if (!VALID_GRANT_WRAPPERS.has(wrapper)) {
    return `invalid grant wrapper "${wrapper}(...)"`
  }
  const inner = rawInner.trim()
  if (!inner) {
    return `grant "${trimmed}" has an empty target`
  }
  if (/^[\s*]+$/.test(inner) || inner === '.*' || inner === '*/*') {
    return `broad wildcard grant "${trimmed}" is forbidden`
  }

  if (wrapper === 'read_file' || wrapper === 'write_file') {
    const collapsed = inner.replace(/\\/g, '/').replace(/\/+/g, '/')
    if (
      collapsed === '/' ||
      collapsed === '/*' ||
      collapsed === '/**' ||
      collapsed === '~' ||
      collapsed === '~/*' ||
      collapsed === '~/**' ||
      /^[A-Za-z]:\/?\*{0,2}$/.test(collapsed)
    ) {
      return `overly broad filesystem grant "${trimmed}" is forbidden`
    }
  } else if (wrapper === 'mcp') {
    if (inner.includes('*')) {
      return `wildcard MCP grant "${trimmed}" is forbidden`
    }
  } else if (wrapper === 'read_url' || wrapper === 'execute_url') {
    const withoutScheme = inner.replace(/^https?:\/\//i, '')
    if (!withoutScheme || withoutScheme.startsWith('*') || withoutScheme === '/*') {
      return `wildcard URL grant "${trimmed}" is forbidden`
    }
  }

  return null
}

function lintAccessGrants(data, rawText, file, emit) {
  const permContainers = []
  if (isPlainObject(data.agent_permissions)) permContainers.push(data.agent_permissions)
  if (isPlainObject(data.agentPermissions)) permContainers.push(data.agentPermissions)

  for (const perms of permContainers) {
    const grantsKey = Array.isArray(perms.access_grants)
      ? 'access_grants'
      : Array.isArray(perms.accessGrants)
        ? 'accessGrants'
        : null
    if (!grantsKey) continue

    const line = findJsonKeyLine(rawText, grantsKey)
    for (const grant of perms[grantsKey]) {
      const reason = getForbiddenGrantReason(grant)
      if (reason) {
        emit('SC003', file, line, `Forbidden access_grants entry: ${reason}`)
      }
    }
  }
}

function lintSidecarFile(fullPath, rootDir, emit) {
  const file = toPosixRelative(rootDir, fullPath)
  let rawText
  try {
    rawText = stripBom(fs.readFileSync(fullPath, 'utf8'))
  } catch (err) {
    emit('SC001', file, 1, `Failed to read sidecar.json (${err?.code || err?.message || err})`)
    return
  }
  let data
  try {
    data = parseJsonc(rawText)
  } catch (err) {
    emit('SC001', file, 1, `Invalid JSON in sidecar.json: ${err.message}`)
    return
  }

  if (!isPlainObject(data)) {
    emit('SC001', file, 1, 'sidecar.json root must be a JSON object')
    return
  }

  checkSidecarSchemaKeys(data, rawText, file, emit)
  lintScheduleArgs(data, rawText, file, emit)
  lintAccessGrants(data, rawText, file, emit)
}

function stripInlineYamlComment(value) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle && value[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trimEnd()
    }
  }
  return value.trimEnd()
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\')
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function parseYamlFrontmatter(rawText) {
  const lines = rawText.split(/\r?\n/)
  if (lines.length === 0 || !/^---[ \t]*$/.test(lines[0])) {
    return { present: false, fields: {}, body: rawText }
  }

  let endIdx = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      endIdx = i
      break
    }
  }
  if (endIdx < 0) {
    return { present: false, unclosed: true, fields: {}, body: '' }
  }

  const fields = {}
  let i = 1
  while (i < endIdx) {
    const line = lines[i]
    const match = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line)
    if (!match) {
      i += 1
      continue
    }

    const key = match[1]
    const rawRest = stripInlineYamlComment(match[2]).trim()
    const keyLine = i + 1

    if (/^[>|][+-]?\d*$/.test(rawRest)) {
      const isFolded = rawRest.startsWith('>')
      const blockLines = []
      i += 1
      while (i < endIdx && (lines[i].trim() === '' || /^[ \t]+/.test(lines[i]))) {
        blockLines.push(lines[i].trim())
        i += 1
      }
      const value = isFolded
        ? blockLines.filter(Boolean).join(' ').trim()
        : blockLines.join('\n').trim()
      fields[key] = { value, line: keyLine }
      continue
    }

    if (
      rawRest &&
      ((rawRest.startsWith('"') && (rawRest.length === 1 || !rawRest.endsWith('"'))) ||
        (rawRest.startsWith("'") && (rawRest.length === 1 || !rawRest.endsWith("'"))))
    ) {
      const quote = rawRest[0]
      const chunks = [rawRest]
      i += 1
      while (i < endIdx) {
        const nextLine = lines[i]
        const stripped = stripInlineYamlComment(nextLine).trim()
        chunks.push(stripped)
        i += 1
        if (stripped.endsWith(quote)) break
      }
      fields[key] = { value: unquoteYamlScalar(chunks.join(' ')), line: keyLine }
      continue
    }

    if (!rawRest) {
      const contLines = []
      let j = i + 1
      while (j < endIdx && (lines[j].trim() === '' || /^[ \t]+/.test(lines[j]))) {
        const t = lines[j].trim()
        if (/^[A-Za-z0-9_-]+[ \t]*:/.test(t)) {
          // Nested YAML mapping (e.g. metadata:) does not supply a scalar string value.
          contLines.length = 0
          break
        }
        if (t) contLines.push(t)
        j += 1
      }
      fields[key] = { value: contLines.join(' ').trim(), line: keyLine }
      i = j
      continue
    }

    fields[key] = { value: unquoteYamlScalar(rawRest), line: keyLine }
    i += 1
  }

  const body = lines.slice(endIdx + 1).join('\n')
  return { present: true, fields, body }
}

function hasReferencesSplit(skillFile) {
  const refsDir = path.join(path.dirname(skillFile), 'references')
  let stat
  try {
    stat = fs.statSync(refsDir)
  } catch {
    return false
  }
  if (!stat.isDirectory()) return false

  const hasNonHiddenFile = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isFile()) return true
      if (entry.isDirectory() && hasNonHiddenFile(path.join(dir, entry.name))) return true
    }
    return false
  }

  return hasNonHiddenFile(refsDir)
}

function countBodyLines(body) {
  const normalized = body.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
  if (normalized === '') return 0
  return normalized.split(/\r?\n/).length
}

function isPlaceholderDescription(description) {
  const trimmed = description.trim()
  return PLACEHOLDER_DESCRIPTION_RES.some((re) => re.test(trimmed))
}

function lintSkillFile(fullPath, rootDir, options, emit) {
  const file = toPosixRelative(rootDir, fullPath)
  let rawText
  try {
    rawText = stripBom(fs.readFileSync(fullPath, 'utf8'))
  } catch (err) {
    emit('SK001', file, 1, `Failed to read SKILL.md (${err?.code || err?.message || err})`)
    return 0
  }
  const parsed = parseYamlFrontmatter(rawText)
  let nonPlaceholderDescBytes = 0

  if (!parsed.present) {
    emit(
      'SK001',
      file,
      1,
      parsed.unclosed
        ? 'SKILL.md YAML frontmatter is missing its closing "---" delimiter'
        : 'SKILL.md is missing YAML frontmatter (must start with "---")',
    )
  } else {
    const nameField = parsed.fields.name
    const descField = parsed.fields.description
    if (!nameField || !nameField.value) {
      emit('SK001', file, nameField ? nameField.line : 1, 'SKILL.md frontmatter is missing required non-empty "name"')
    }
    if (!descField || !descField.value) {
      emit(
        'SK001',
        file,
        descField ? descField.line : 1,
        'SKILL.md frontmatter is missing required non-empty "description"',
      )
    } else if (isPlaceholderDescription(descField.value)) {
      emit(
        'SK002',
        file,
        descField.line,
        `SKILL.md description still looks like a template placeholder: ${JSON.stringify(descField.value)}`,
      )
    } else {
      const maxDescBytes = Number.isFinite(options.maxSkillDescBytes)
        ? options.maxSkillDescBytes
        : DEFAULT_SKILL_MAX_DESC_BYTES
      const descBytes = Buffer.byteLength(descField.value, 'utf8')
      nonPlaceholderDescBytes = descBytes
      if (descBytes > maxDescBytes) {
        emit(
          'SK003',
          file,
          descField.line,
          `SKILL.md description exceeds always-on index budget (${descBytes} bytes > ${maxDescBytes} bytes); tighten trigger summary`,
        )
      }
    }
  }

  const maxLines = Number.isFinite(options.maxSkillLines) ? options.maxSkillLines : DEFAULT_SKILL_MAX_LINES
  const maxBytes = Number.isFinite(options.maxSkillBytes) ? options.maxSkillBytes : DEFAULT_SKILL_MAX_BYTES
  const bodyLines = countBodyLines(parsed.body)
  const bodyBytes = Buffer.byteLength(parsed.body, 'utf8')

  if ((bodyLines > maxLines || bodyBytes > maxBytes) && !hasReferencesSplit(fullPath)) {
    const reasons = []
    if (bodyLines > maxLines) reasons.push(`${bodyLines} lines > ${maxLines}`)
    if (bodyBytes > maxBytes) reasons.push(`${bodyBytes} bytes > ${maxBytes}`)
    emit(
      'SK002',
      file,
      1,
      `SKILL.md body exceeds progressive disclosure budget (${reasons.join(', ')}) without a references/ split`,
    )
  }
  return nonPlaceholderDescBytes
}

export function lintSidecarsAndSkills(targetDir, options = {}) {
  const resolvedDir = path.resolve(String(targetDir || '.'))
  const strict = Boolean(options.strict)
  const findings = []

  const emit = (ruleId, file, line, message) => {
    const rule = RULES[ruleId]
    findings.push({
      ruleId,
      severity: rule.severity,
      file,
      line: Math.max(1, Number(line) || 1),
      message,
    })
  }

  let stat
  try {
    stat = fs.statSync(resolvedDir)
  } catch {
    return {
      ok: false,
      missing: true,
      targetDir: resolvedDir,
      counts: { sidecars: 0, skills: 0, error: 0, warn: 0 },
      findings: [],
    }
  }

  if (!stat.isDirectory()) {
    return {
      ok: false,
      missing: true,
      targetDir: resolvedDir,
      counts: { sidecars: 0, skills: 0, error: 0, warn: 0 },
      findings: [],
    }
  }

  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 6
  const { sidecars, skills } = collectTargets(resolvedDir, maxDepth)

  let totalSkillDescBytes = 0
  let countedSkills = 0
  for (const sidecarPath of sidecars) {
    lintSidecarFile(sidecarPath, resolvedDir, emit)
  }
  for (const skillPath of skills) {
    const descBytes = lintSkillFile(skillPath, resolvedDir, options, emit)
    if (descBytes > 0) {
      totalSkillDescBytes += descBytes
      countedSkills += 1
    }
  }
  const maxTotalSkillDescBytes = Number.isFinite(options.maxTotalSkillDescBytes)
    ? options.maxTotalSkillDescBytes
    : DEFAULT_SKILLS_TOTAL_INDEX_BYTES
  if (totalSkillDescBytes > maxTotalSkillDescBytes) {
    emit(
      'SK004',
      '.',
      1,
      `Aggregate SKILL.md index descriptions exceed budget (${totalSkillDescBytes} bytes > ${maxTotalSkillDescBytes} bytes across ${countedSkills} skills); archive unused skills or tighten summaries`,
    )
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId))

  const errorCount = findings.filter((f) => f.severity === 'error').length
  const warnCount = findings.filter((f) => f.severity === 'warn').length

  return {
    ok: errorCount === 0 && (!strict || warnCount === 0),
    targetDir: resolvedDir,
    counts: {
      sidecars: sidecars.length,
      skills: skills.length,
      error: errorCount,
      warn: warnCount,
    },
    findings,
  }
}
