#!/usr/bin/env node
// Zero-dependency migration tool converting legacy AI-agent configs
// (bloated CLAUDE.md/.cursorrules/.windsurfrules/AGENTS.md, .agent/workflows/*.md,
// legacy or inverted hooks.json, and non-compliant plugin.json) into Antigravity's
// progressive-disclosure .agents/ architecture.

import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MIGRATE_SCHEMA_VERSION = 1

export const DEFAULT_BLOAT_THRESHOLD_BYTES = 10 * 1024
export const DEFAULT_HARD_CAP_BYTES = 24000
export const DEFAULT_SLIM_TARGET_BYTES = 3800
export const DEFAULT_INLINE_SECTION_LIMIT_BYTES = 900
export const DEFAULT_SKILL_MAX_INLINE_BYTES = 16 * 1024
export const DEFAULT_SKILL_MAX_INLINE_LINES = 180

export const GROUPED_EVENTS = Object.freeze(['PreToolUse', 'PostToolUse'])
export const FLAT_EVENTS = Object.freeze([
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'Stop',
])
export const VALID_EVENTS = Object.freeze([...GROUPED_EVENTS, ...FLAT_EVENTS])

export const ALLOWED_PLUGIN_TOP_LEVEL_KEYS = Object.freeze([
  'name',
  'description',
  'logo',
  'suggestedPrompts',
  'displayName',
  'version',
  'author',
  'homepage',
  'repository',
  'disabled',
])

const ALLOWED_PLUGIN_KEY_SET = new Set(ALLOWED_PLUGIN_TOP_LEVEL_KEYS)
const GROUPED_EVENT_SET = new Set(GROUPED_EVENTS)
const FLAT_EVENT_SET = new Set(FLAT_EVENTS)
const VALID_EVENT_SET = new Set(VALID_EVENTS)

const EVENT_CANONICAL_BY_KEY = new Map([
  ...VALID_EVENTS.map((ev) => [ev.toLowerCase().replace(/[_-]/g, ''), ev]),
  ['userpromptsubmit', 'PreInvocation'],
  ['subagentstop', 'Stop'],
])

const LEGACY_RULE_FILES = Object.freeze([
  'CLAUDE.md',
  '.cursorrules',
  '.windsurfrules',
  'AGENTS.md',
])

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
  'backups',
])

const NATIVE_PLUGIN_SUBDIR_MANIFESTS = Object.freeze([
  '.antigravity-plugin',
  '.gemini-plugin',
])

const CORE_HEADING_RE =
  /(?:^|\b)(?:core|rules?|redlines?|invariants?|constraints?|conventions?|guidelines?|security|safety|forbidden|never|always|critical|must|overview|summary|architecture\s+overview|project|quick\s*start|build|test(?:s|ing)?|lint(?:ing)?|commands?|scripts?|dev|verify|verification|setup|install|checks?|ci)(?:\b|$)|核心|红线|禁令|禁止|约束|铁律|原则|安全|底线|约定|概览|简介|必读|构建|测试|命令|启动|安装|校验|检查/i

const SKILL_HEADING_RE =
  /(?:^|\b)(?:workflows?|playbooks?|runbooks?|manuals?|guides?|handbooks?|tutorials?|troubleshoot(?:ing)?|debug(?:ging)?|incidents?|postmortems?|api|references?|schemas?|endpoints?|migrations?|deploy(?:ment|ing)?|releases?|rollbacks?|appendix|changelogs?|history|examples?|faq|matrix|catalog|glossary|database|sql|docker|kubernetes|k8s|observability|monitoring|performance|benchmarks?|recipes?|patterns?)(?:\b|$)|流程|手册|剧本|排障|排查|故障|调试|参考|接口|详解|附录|发布|部署|回滚|迁移|示例|常见问题|清单|日志|监控|性能|配方/i

const SLUG_TERM_MAP = Object.freeze([
  ['核心红线', 'core-redlines'],
  ['排障剧本', 'troubleshooting-playbook'],
  ['故障排查', 'incident-troubleshooting'],
  ['发布流程', 'release-workflow'],
  ['部署手册', 'deployment-manual'],
  ['接口参考', 'api-reference'],
  ['回滚流程', 'rollback-workflow'],
  ['数据库', 'database'],
  ['构建', 'build'],
  ['测试', 'testing'],
  ['命令', 'commands'],
  ['规范', 'standards'],
  ['安全', 'security'],
  ['红线', 'redlines'],
  ['核心', 'core'],
  ['排障', 'troubleshooting'],
  ['排查', 'debug'],
  ['故障', 'incident'],
  ['发布', 'release'],
  ['部署', 'deploy'],
  ['回滚', 'rollback'],
  ['迁移', 'migration'],
  ['流程', 'workflow'],
  ['手册', 'manual'],
  ['剧本', 'playbook'],
  ['接口', 'api'],
  ['参考', 'reference'],
  ['配置', 'config'],
  ['监控', 'monitoring'],
  ['日志', 'logging'],
  ['性能', 'performance'],
  ['架构', 'architecture'],
  ['开发', 'dev'],
  ['运维', 'ops'],
  ['示例', 'examples'],
  ['附录', 'appendix'],
])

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

const SCRIPT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.py',
  '.sh',
  '.bash',
  '.zsh',
  '.rb',
  '.pl',
  '.php',
  '.ps1',
])

const MAX_SUGGESTED_PROMPTS = 3
const BACKUP_SUBDIR = '.agents/backups'

function normalizeLf(text) {
  return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function byteLengthLf(text) {
  return Buffer.byteLength(normalizeLf(text), 'utf8')
}

function toPosix(p) {
  return String(p ?? '').split(path.sep).join('/')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isInsideDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

function safeIsFile(targetPath) {
  try {
    return statSync(targetPath).isFile()
  } catch {
    return false
  }
}

function safeIsDir(targetPath) {
  try {
    return statSync(targetPath).isDirectory()
  } catch {
    return false
  }
}

function isSafeContainedFile(baseDir, targetPath) {
  let lst
  try {
    lst = lstatSync(targetPath)
  } catch {
    return false
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return false
  const realBase = safeRealpath(baseDir)
  const realTarget = safeRealpath(targetPath)
  return isInsideDir(realBase, realTarget)
}

/**
 * Deterministic zero-dependency CJK-aware token estimate (heuristic_cjk_aware_v1):
 * ASCII ~4 chars/token, non-ASCII ~1 char/token.
 */
export function estimateTokens(text) {
  let asciiCount = 0
  let nonAsciiCount = 0
  for (const ch of normalizeLf(text)) {
    if (ch.codePointAt(0) <= 0x7f) asciiCount += 1
    else nonAsciiCount += 1
  }
  return Math.ceil(asciiCount / 4 + nonAsciiCount)
}

function parseJsonc(rawText) {
  const src = String(rawText ?? '').replace(/^\uFEFF/, '')
  let noComments = ''
  let i = 0
  let inString = false

  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (inString) {
      noComments += ch
      if (ch === '\\' && i + 1 < src.length) {
        noComments += src[i + 1]
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      noComments += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      let closed = false
      while (i < src.length) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2
          closed = true
          break
        }
        if (src[i] === '\n' || src[i] === '\r') noComments += src[i]
        i += 1
      }
      if (!closed) throw new SyntaxError('Unterminated block comment')
      continue
    }
    noComments += ch
    i += 1
  }

  let cleaned = ''
  inString = false
  let lastNonWs = ''
  for (let j = 0; j < noComments.length; j += 1) {
    const ch = noComments[j]
    if (inString) {
      cleaned += ch
      if (ch === '\\' && j + 1 < noComments.length) {
        cleaned += noComments[j + 1]
        j += 1
        continue
      }
      if (ch === '"') {
        inString = false
        lastNonWs = '"'
      }
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let k = j + 1
      while (k < noComments.length && /\s/.test(noComments[k])) k += 1
      const follower = noComments[k]
      if (
        (follower === '}' || follower === ']') &&
        lastNonWs !== '' &&
        lastNonWs !== ',' &&
        lastNonWs !== '{' &&
        lastNonWs !== '['
      ) {
        continue
      }
    }
    cleaned += ch
    if (!/\s/.test(ch)) lastNonWs = ch
  }

  return JSON.parse(cleaned)
}

function stripFrontmatter(rawText) {
  const normalized = normalizeLf(rawText)
  const lines = normalized.split('\n')
  if (!/^---[ \t]*$/.test(lines[0] || '')) {
    return { present: false, fields: {}, body: normalized }
  }
  let endIdx = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      endIdx = i
      break
    }
  }
  if (endIdx < 0) {
    return { present: false, fields: {}, body: normalized }
  }
  const fields = {}
  for (let i = 1; i < endIdx; i += 1) {
    const match = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(lines[i])
    if (!match) continue
    const key = match[1]
    let val = match[2].trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    fields[key] = val
  }
  return { present: true, fields, body: lines.slice(endIdx + 1).join('\n').replace(/^\n+/, '') }
}

function isPlaceholderDescription(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return true
  return PLACEHOLDER_DESCRIPTION_RES.some((re) => re.test(trimmed))
}

function slugify(raw, fallback = 'section') {
  let text = String(raw || '').trim()
  for (const [term, mapped] of SLUG_TERM_MAP) {
    if (text.includes(term)) {
      text = text.split(term).join(` ${mapped} `)
    }
  }
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')
  return cleaned || fallback
}

function allocateUniqueSlug(baseSlug, usedSlugs) {
  let candidate = baseSlug
  let counter = 2
  while (usedSlugs.has(candidate)) {
    candidate = `${baseSlug}-${counter}`
    counter += 1
  }
  usedSlugs.add(candidate)
  return candidate
}

function buildSkillFrontmatter(name, description) {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n`
}

function countLines(text) {
  const trimmed = normalizeLf(text).replace(/^\n/, '').replace(/\n$/, '')
  return trimmed ? trimmed.split('\n').length : 0
}

function truncateToBytes(text, maxBytes) {
  const normalized = normalizeLf(text)
  if (byteLengthLf(normalized) <= maxBytes) return normalized
  const lines = normalized.split('\n')
  const kept = []
  let used = 0
  for (const line of lines) {
    const cost = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
    if (used + cost > maxBytes) break
    kept.push(line)
    used += cost
  }
  return kept.join('\n').trimEnd()
}

function parseMarkdownSections(rawText) {
  const { body } = stripFrontmatter(rawText)
  const lines = body.split('\n')
  const preambleLines = []
  const sections = []
  let current = null
  let fenceMarker = null

  const flush = () => {
    if (!current) return
    const sectionBody = current.lines.join('\n').trim()
    const fullText = `## ${current.heading}\n\n${sectionBody}`.trim()
    sections.push({
      heading: current.heading,
      body: sectionBody,
      fullText,
      bytes: byteLengthLf(fullText),
    })
    current = null
  }

  for (const line of lines) {
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fenceMarker) {
        fenceMarker = marker
      } else if (fenceMarker === marker) {
        fenceMarker = null
      }
    }

    if (!fenceMarker) {
      const h2Match = /^##[ \t]+(.+?)[ \t]*#*$/.exec(line)
      if (h2Match) {
        flush()
        current = { heading: h2Match[1].trim(), lines: [] }
        continue
      }
    }

    if (current) current.lines.push(line)
    else preambleLines.push(line)
  }
  flush()

  // Fallback for bloated files without H2 headings: split on H1 headings.
  if (sections.length === 0) {
    let h1Current = null
    const h1Preamble = []
    fenceMarker = null
    const flushH1 = () => {
      if (!h1Current) return
      const sectionBody = h1Current.lines.join('\n').trim()
      const fullText = `## ${h1Current.heading}\n\n${sectionBody}`.trim()
      sections.push({
        heading: h1Current.heading,
        body: sectionBody,
        fullText,
        bytes: byteLengthLf(fullText),
      })
      h1Current = null
    }
    for (const line of lines) {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(line)
      if (fenceMatch) {
        const marker = fenceMatch[1][0]
        if (!fenceMarker) fenceMarker = marker
        else if (fenceMarker === marker) fenceMarker = null
      }
      if (!fenceMarker) {
        const h1Match = /^#[ \t]+(.+?)[ \t]*#*$/.exec(line)
        if (h1Match) {
          flushH1()
          h1Current = { heading: h1Match[1].trim(), lines: [] }
          continue
        }
      }
      if (h1Current) h1Current.lines.push(line)
      else h1Preamble.push(line)
    }
    flushH1()
    if (sections.length > 0) {
      return { preamble: h1Preamble.join('\n').trim(), sections }
    }
  }

  return { preamble: preambleLines.join('\n').trim(), sections }
}

function classifySection(section, options) {
  const inlineLimit = options.inlineSectionLimitBytes
  const heading = section.heading
  const isSkillHeading = SKILL_HEADING_RE.test(heading)
  const isCoreHeading = CORE_HEADING_RE.test(heading)

  if (isSkillHeading && !isCoreHeading) return 'skill'
  if (isSkillHeading && section.bytes > 600) return 'skill'
  if (section.bytes > inlineLimit) {
    return isCoreHeading ? 'core_overflow' : 'skill'
  }
  if (isCoreHeading) return 'core'
  return section.bytes <= 400 ? 'core' : 'skill'
}

function extractCompactCoreLines(body, maxBytes) {
  const lines = normalizeLf(body).split('\n')
  const highlights = []
  let inCode = false
  let codeLines = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      if (!inCode) {
        inCode = true
        codeLines = [line]
      } else {
        inCode = false
        codeLines.push(line)
        if (codeLines.length <= 10) {
          highlights.push(...codeLines)
        }
        codeLines = []
      }
      continue
    }
    if (inCode) {
      codeLines.push(line)
      continue
    }
    if (
      /^[-*+][ \t]+/.test(trimmed) ||
      /^\d+\.[ \t]+/.test(trimmed) ||
      /\b(?:must|never|always|do not|forbidden|build|test|lint|npm |pnpm |yarn |cargo |dotnet |pytest|go test|node )/i.test(trimmed)
    ) {
      highlights.push(trimmed)
    }
  }

  const candidate = highlights.length > 0 ? highlights.join('\n') : body
  return truncateToBytes(candidate, maxBytes)
}

function summarizeSkillSection(section, refRelPath) {
  const lines = normalizeLf(section.body).split('\n')
  const bullets = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) continue
    if (/^(?:[-*+]|\d+\.)[ \t]+/.test(trimmed)) {
      bullets.push(trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed)
    } else if (bullets.length === 0 && !trimmed.startsWith('#')) {
      bullets.push(trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed)
    }
    if (bullets.length >= 6) break
  }

  const parts = [`# ${section.heading}`, '']
  if (bullets.length > 0) {
    parts.push('## Summary', '', ...bullets, '')
  } else {
    parts.push(`On-demand guidance migrated from the "${section.heading}" section.`, '')
  }
  parts.push('## Full Reference', '', `- Read [${section.heading}](${refRelPath}) for complete details.`, '')
  return parts.join('\n')
}

function makeSkillDescription(heading, sourceRel) {
  const cleanHeading = String(heading || 'migrated guidance').replace(/\s+/g, ' ').trim()
  return `Use when working on "${cleanHeading}" tasks migrated from ${sourceRel}. Provides on-demand procedures and reference details.`
}

const PLUGIN_KEBAB_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

function assertSafeTargetPath(absPath, realRoot, relLabel, { allowDir = false } = {}) {
  let info
  try {
    const lst = lstatSync(absPath)
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symlink target outside safety boundary at ${relLabel}`)
    }
    if (lst.isDirectory() && !allowDir) {
      throw new Error(`Refusing to write file over directory at ${relLabel}`)
    }
    if (!lst.isFile() && !(allowDir && lst.isDirectory())) {
      throw new Error(`Refusing non-regular target at ${relLabel}`)
    }
    info = { exists: true, realPath: realpathSync(absPath) }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      info = { exists: false, realPath: null }
    } else if (err && err.code === 'ELOOP') {
      throw new Error(`Refusing symlink loop at ${relLabel}`)
    } else {
      throw err
    }
  }
  if (info.exists && !isInsideDir(realRoot, info.realPath)) {
    throw new Error(`Refusing target escaping workspace root at ${relLabel}`)
  }
  let cursor = path.dirname(absPath)
  const resolvedRealRoot = path.resolve(realRoot)
  while (cursor !== path.dirname(cursor)) {
    let parentLst
    try {
      parentLst = lstatSync(cursor)
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        cursor = path.dirname(cursor)
        continue
      }
      if (err && err.code === 'ELOOP') {
        throw new Error(`Refusing ancestor symlink loop for ${relLabel}`)
      }
      throw err
    }
    if (parentLst.isSymbolicLink()) {
      let parentReal
      try {
        parentReal = realpathSync(cursor)
      } catch (err) {
        throw new Error(`Refusing dangling/looping ancestor symlink for ${relLabel}: ${err.message}`)
      }
      if (!isInsideDir(resolvedRealRoot, parentReal)) {
        throw new Error(`Refusing ancestor symlink escape outside workspace for ${relLabel}`)
      }
    }
    if (safeRealpath(cursor) === resolvedRealRoot || path.relative(resolvedRealRoot, cursor) === '') break
    cursor = path.dirname(cursor)
  }
  return info
}

function assertWritableNearestParent(absPath, relLabel) {
  let cursor = path.dirname(absPath)
  while (cursor !== path.dirname(cursor)) {
    if (existsSync(cursor)) {
      accessSync(cursor, fsConstants.W_OK | fsConstants.X_OK)
      return
    }
    cursor = path.dirname(cursor)
  }
  throw new Error(`No writable parent directory found for ${relLabel}`)
}

function ensureDirsTracked(dirPath, createdDirs) {
  const toCreate = []
  let cursor = path.resolve(dirPath)
  while (!existsSync(cursor) && cursor !== path.dirname(cursor)) {
    toCreate.push(cursor)
    cursor = path.dirname(cursor)
  }
  for (let i = toCreate.length - 1; i >= 0; i -= 1) {
    mkdirSync(toCreate[i])
    createdDirs.push(toCreate[i])
  }
}

function writeFileIfChanged(absPath, content, { apply, backupAbs, backupRel, rootDir, realRoot, actions, targetRel, createdFiles, createdDirs }) {
  const canonicalRoot = realRoot || safeRealpath(rootDir)
  assertSafeTargetPath(absPath, canonicalRoot, targetRel)
  if (backupAbs) {
    assertSafeTargetPath(backupAbs, canonicalRoot, backupRel || targetRel)
  }
  const normalized = normalizeLf(content)
  const existed = existsSync(absPath)
  if (existed) {
    const current = normalizeLf(readFileSync(absPath, 'utf8'))
    if (current === normalized) {
      actions.push({ type: 'unchanged', target: targetRel, backup: null })
      return { changed: false, created: false, backedUp: false }
    }
  }

  if (!apply) {
    actions.push({
      type: existed ? 'update' : 'create',
      target: targetRel,
      backup: existed && backupRel ? backupRel : null,
      bytes: byteLengthLf(normalized),
    })
    return { changed: true, created: !existed, backedUp: Boolean(existed && backupRel) }
  }

  ensureDirsTracked(path.dirname(absPath), createdDirs)
  let backedUp = false
  if (existed && backupAbs && isInsideDir(canonicalRoot, path.resolve(backupAbs))) {
    ensureDirsTracked(path.dirname(backupAbs), createdDirs)
    if (!existsSync(backupAbs)) {
      writeFileSync(backupAbs, readFileSync(absPath, 'utf8'), 'utf8')
      createdFiles.push(backupAbs)
    }
    backedUp = true
  }
  writeFileSync(absPath, normalized, 'utf8')
  if (!existed) {
    createdFiles.push(absPath)
  }
  actions.push({
    type: existed ? 'update' : 'create',
    target: targetRel,
    backup: backedUp ? backupRel : null,
    bytes: byteLengthLf(normalized),
  })
  return { changed: true, created: !existed, backedUp }
}

function backupPathFor(rootDir, relPosix) {
  const flat = relPosix.replace(/[\\/]+/g, '__')
  const backupRel = `${BACKUP_SUBDIR}/${flat}.bak`
  return {
    backupRel,
    backupAbs: path.join(rootDir, BACKUP_SUBDIR, `${flat}.bak`),
  }
}

function extractFirstSentence(body) {
  const lines = normalizeLf(body).split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed.startsWith('---')) continue
    const cleaned = trimmed.replace(/^[-*+\d.)\s]+/, '').trim()
    if (cleaned.length >= 12) {
      return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned
    }
  }
  return ''
}

function extractTitle(body, fallback) {
  const lines = normalizeLf(body).split('\n')
  for (const line of lines) {
    const match = /^#[ \t]+(.+?)[ \t]*#*$/.exec(line)
    if (match) return match[1].trim()
  }
  return fallback
}

const GENERATED_AGENTS_MARKER =
  '> Concise always-on project guardrails migrated for Antigravity progressive disclosure.'

function migrateLegacyRules(absRoot, opts, usedSlugs, plannedWrites, report) {
  const sources = []
  let existingGeneratedAgents = false
  for (const name of LEGACY_RULE_FILES) {
    const absPath = path.join(absRoot, name)
    if (!isSafeContainedFile(absRoot, absPath)) continue
    const raw = normalizeLf(readFileSync(absPath, 'utf8'))
    const isGeneratedAgents = name === 'AGENTS.md' && raw.includes(GENERATED_AGENTS_MARKER)
    if (isGeneratedAgents) {
      existingGeneratedAgents = true
      const { backupAbs } = backupPathFor(absRoot, 'AGENTS.md')
      if (isSafeContainedFile(absRoot, backupAbs)) {
        const bakRaw = normalizeLf(readFileSync(backupAbs, 'utf8'))
        if (bakRaw && !bakRaw.includes(GENERATED_AGENTS_MARKER)) {
          const bakBytes = byteLengthLf(bakRaw)
          const bakTokens = estimateTokens(bakRaw)
          sources.push({
            name,
            rel: name,
            absPath: backupAbs,
            raw: bakRaw,
            bytes: bakBytes,
            tokens: bakTokens,
            bloated: bakBytes > opts.bloatThresholdBytes,
            exceedsHardCap: bakBytes > opts.hardCapBytes,
          })
        }
      }
      continue
    }
    const bytes = byteLengthLf(raw)
    const tokens = estimateTokens(raw)
    sources.push({
      name,
      rel: name,
      absPath,
      raw,
      bytes,
      tokens,
      bloated: bytes > opts.bloatThresholdBytes,
      exceedsHardCap: bytes > opts.hardCapBytes,
    })
  }

  report.metrics.before.files = sources.map((s) => ({
    file: s.rel,
    bytes: s.bytes,
    tokens: s.tokens,
    bloated: s.bloated,
    exceedsHardCap: s.exceedsHardCap,
  }))
  report.metrics.before.bytes = sources.reduce((sum, s) => sum + s.bytes, 0)
  report.metrics.before.tokens = sources.reduce((sum, s) => sum + s.tokens, 0)

  const hasLegacyNonAgents = sources.some((s) => s.name !== 'AGENTS.md')
  const hasBloatedAny = sources.some((s) => s.bloated)

  if (sources.length === 0) {
    return
  }

  // If only a compact AGENTS.md exists (< threshold) and no legacy rule files exist, leave it untouched.
  if (!hasLegacyNonAgents && !hasBloatedAny) {
    report.metrics.after.bytes = report.metrics.before.bytes
    report.metrics.after.tokens = report.metrics.before.tokens
    return
  }

  const coreBlocks = []
  const pointerLines = []
  const seenCoreLineKeys = new Set()

  const addUniqueCoreBlock = (heading, text, sourceRel = 'AGENTS.md') => {
    const lines = normalizeLf(text)
      .split('\n')
      .map((l) => l.trimEnd())
    const kept = []
    for (const line of lines) {
      const key = line.trim().toLowerCase()
      if (!key) {
        if (kept.length > 0 && kept[kept.length - 1] !== '') kept.push('')
        continue
      }
      if (seenCoreLineKeys.has(key)) continue
      seenCoreLineKeys.add(key)
      kept.push(line)
    }
    const body = kept.join('\n').trim()
    if (!body) return
    coreBlocks.push({ heading, body, sourceRel })
  }

  const offloadToSkill = (source, section, reason) => {
    const baseSlug = slugify(section.heading, `skill-${report.rules.skillsCreated.length + 1}`)
    const slug = allocateUniqueSlug(baseSlug, usedSlugs)
    const refRel = `./references/${slug}.md`
    const skillRel = `.agents/skills/${slug}/SKILL.md`
    const refTargetRel = `.agents/skills/${slug}/references/${slug}.md`
    const desc = makeSkillDescription(section.heading, source.rel)
    const skillBody = summarizeSkillSection(section, refRel)
    const skillContent = `${buildSkillFrontmatter(slug, desc)}\n${skillBody}`
    const refContent = `# ${section.heading}\n\n> Migrated from \`${source.rel}\`.\n\n${section.body || section.fullText}\n`

    plannedWrites.push({
      targetRel: refTargetRel,
      content: refContent,
      allowBackup: false,
    })
    plannedWrites.push({
      targetRel: skillRel,
      content: skillContent,
      allowBackup: false,
    })

    report.rules.skillsCreated.push({
      name: slug,
      skillFile: skillRel,
      referenceFile: refTargetRel,
      source: source.rel,
      heading: section.heading,
      reason,
      bytes: section.bytes,
      tokens: estimateTokens(section.fullText),
    })

    pointerLines.push(`- **${section.heading}**: invoke skill \`${slug}\` (\`${skillRel}\`)`)
    report.metrics.after.skillMetadataTokens += estimateTokens(`${slug}: ${desc}`)
  }

  for (const source of sources) {
    const parsed = parseMarkdownSections(source.raw)
    if (source.bloated) {
      report.rules.bloatedFiles.push({
        file: source.rel,
        bytes: source.bytes,
        tokens: source.tokens,
        exceedsHardCap: source.exceedsHardCap,
        sectionsFound: parsed.sections.length,
      })

      if (parsed.preamble && byteLengthLf(parsed.preamble) <= 400) {
        addUniqueCoreBlock(`${source.name} Summary`, parsed.preamble, source.rel)
      } else if (parsed.preamble) {
        offloadToSkill(
          source,
          {
            heading: `${path.basename(source.name, path.extname(source.name))} Overview`,
            body: parsed.preamble,
            fullText: parsed.preamble,
            bytes: byteLengthLf(parsed.preamble),
          },
          'bloated_preamble',
        )
      }

      if (parsed.sections.length === 0 && !parsed.preamble) {
        continue
      }

      if (parsed.sections.length === 0 && parsed.preamble) {
        continue
      }

      for (const section of parsed.sections) {
        const kind = classifySection(section, opts)
        if (kind === 'core') {
          addUniqueCoreBlock(section.heading, section.body, source.rel)
        } else if (kind === 'core_overflow') {
          const compact = extractCompactCoreLines(section.body, 550)
          addUniqueCoreBlock(section.heading, compact, source.rel)
          offloadToSkill(source, section, 'core_section_overflow')
        } else {
          offloadToSkill(source, section, 'on_demand_manual')
        }
      }
    } else if (parsed.sections.length > 0) {
      for (const section of parsed.sections) {
        const kind = classifySection(section, opts)
        if (kind === 'skill') {
          offloadToSkill(source, section, 'legacy_on_demand_section')
        } else if (kind === 'core_overflow') {
          const compact = extractCompactCoreLines(section.body, 450)
          addUniqueCoreBlock(section.heading, compact, source.rel)
          offloadToSkill(source, section, 'legacy_core_overflow')
        } else {
          addUniqueCoreBlock(section.heading, section.body, source.rel)
        }
      }
    } else if (parsed.preamble) {
      if (byteLengthLf(parsed.preamble) <= 600) {
        addUniqueCoreBlock(`Legacy Rules (${source.name})`, parsed.preamble, source.rel)
      } else {
        offloadToSkill(
          source,
          {
            heading: `${source.name.replace(/^\./, '')} Rules`,
            body: parsed.preamble,
            fullText: parsed.preamble,
            bytes: byteLengthLf(parsed.preamble),
          },
          'legacy_rule_file',
        )
      }
    }

    if (source.name !== 'AGENTS.md') {
      report.rules.preservedOriginals.push(source.rel)
    }
  }

  // Assemble slim AGENTS.md strictly below slimTargetBytes (< 4 KB).
  const header = [
    '# AGENTS.md',
    '',
    GENERATED_AGENTS_MARKER,
    '> Detailed workflows and manuals live on demand in `.agents/skills/`.',
    '',
  ].join('\n')

  const pointersSection =
    pointerLines.length > 0
      ? `## On-Demand Skills\n\n${pointerLines.join('\n')}\n`
      : ''

  let composedCore = coreBlocks.map((b) => `## ${b.heading}\n\n${b.body}\n`).join('\n')
  let agentsContent = `${header}${composedCore}${composedCore && pointersSection ? '\n' : ''}${pointersSection}`

  // If composed content exceeds slimTargetBytes, progressively demote the largest core blocks into skills.
  const demotableBlocks = [...coreBlocks]
  while (byteLengthLf(agentsContent) > opts.slimTargetBytes && demotableBlocks.length > 0) {
    let largestIdx = 0
    for (let i = 1; i < demotableBlocks.length; i += 1) {
      if (byteLengthLf(demotableBlocks[i].body) > byteLengthLf(demotableBlocks[largestIdx].body)) {
        largestIdx = i
      }
    }
    const [removed] = demotableBlocks.splice(largestIdx, 1)
    const fallbackSource = { rel: removed.sourceRel || sources[0].rel }
    offloadToSkill(
      fallbackSource,
      {
        heading: removed.heading,
        body: removed.body,
        fullText: `## ${removed.heading}\n\n${removed.body}`,
        bytes: byteLengthLf(removed.body),
      },
      'budget_trim',
    )
    const updatedPointers =
      pointerLines.length > 0
        ? `## On-Demand Skills\n\n${pointerLines.join('\n')}\n`
        : ''
    composedCore = demotableBlocks.map((b) => `## ${b.heading}\n\n${b.body}\n`).join('\n')
    agentsContent = `${header}${composedCore}${composedCore && updatedPointers ? '\n' : ''}${updatedPointers}`
  }

  // Final hard safeguard for slimTargetBytes (e.g., dozens of on-demand skill pointers).
  if (byteLengthLf(agentsContent) > opts.slimTargetBytes) {
    const pointerBudget = Math.max(200, opts.slimTargetBytes - byteLengthLf(header) - byteLengthLf(composedCore) - 80)
    const keptPointers = []
    let used = 0
    for (const line of pointerLines) {
      const cost = Buffer.byteLength(line, 'utf8') + 1
      if (used + cost > pointerBudget) break
      keptPointers.push(line)
      used += cost
    }
    const omitted = pointerLines.length - keptPointers.length
    const compactPointers =
      `## On-Demand Skills\n\n${keptPointers.join('\n')}` +
      (omitted > 0 ? `\n- _(+${omitted} more skills in \`.agents/skills/\`)_` : '') +
      '\n'
    agentsContent = `${header}${composedCore}${composedCore ? '\n' : ''}${compactPointers}`
  }

  if (byteLengthLf(agentsContent) > opts.slimTargetBytes) {
    agentsContent = `${truncateToBytes(agentsContent, opts.slimTargetBytes - 2)}\n`
  }

  const agentsRel = 'AGENTS.md'
  plannedWrites.push({
    targetRel: agentsRel,
    content: agentsContent,
    allowBackup: sources.some((s) => s.name === 'AGENTS.md') && !existingGeneratedAgents,
  })

  report.rules.slimAgentsFile = agentsRel
  report.rules.slimAgentsBytes = byteLengthLf(agentsContent)
  report.rules.slimAgentsTokens = estimateTokens(agentsContent)
  report.metrics.after.bytes = report.rules.slimAgentsBytes
  report.metrics.after.tokens = report.rules.slimAgentsTokens
}

function migrateLegacyWorkflows(absRoot, usedSlugs, plannedWrites, report) {
  const workflowsDir = path.join(absRoot, '.agent', 'workflows')
  if (!safeIsDir(workflowsDir)) return

  const entries = readdirSync(workflowsDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    const absPath = path.join(workflowsDir, entry.name)
    if (!isSafeContainedFile(absRoot, absPath)) continue

    const raw = normalizeLf(readFileSync(absPath, 'utf8'))
    const parsed = stripFrontmatter(raw)
    const stem = path.basename(entry.name, path.extname(entry.name))
    const title = extractTitle(parsed.body, stem)
    const preferredName = parsed.fields.name || stem
    const slug = allocateUniqueSlug(slugify(preferredName, 'workflow'), usedSlugs)
    const existingDesc = parsed.fields.description
    const summarySentence = extractFirstSentence(parsed.body)
    const description =
      existingDesc && !isPlaceholderDescription(existingDesc)
        ? existingDesc
        : summarySentence
          ? `Use when executing the "${title}" workflow (${summarySentence}).`
          : `Use when executing the "${title}" workflow migrated from .agent/workflows/${entry.name}.`

    const skillRel = `.agents/skills/${slug}/SKILL.md`
    const bodyLines = countLines(parsed.body)
    const bodyBytes = byteLengthLf(parsed.body)
    let referenceRel = null

    if (bodyLines > DEFAULT_SKILL_MAX_INLINE_LINES || bodyBytes > DEFAULT_SKILL_MAX_INLINE_BYTES) {
      referenceRel = `.agents/skills/${slug}/references/${slug}.md`
      plannedWrites.push({
        targetRel: referenceRel,
        content: `${parsed.body.trim()}\n`,
        allowBackup: false,
      })
      const compactBody = summarizeSkillSection(
        { heading: title, body: parsed.body },
        `./references/${slug}.md`,
      )
      plannedWrites.push({
        targetRel: skillRel,
        content: `${buildSkillFrontmatter(slug, description)}\n${compactBody}`,
        allowBackup: false,
      })
    } else {
      const contentBody = parsed.body.trim() || `# ${title}\n\nMigrated workflow from \`.agent/workflows/${entry.name}\`.\n`
      plannedWrites.push({
        targetRel: skillRel,
        content: `${buildSkillFrontmatter(slug, description)}\n${contentBody}\n`,
        allowBackup: false,
      })
    }

    report.workflows.migrated.push({
      source: `.agent/workflows/${entry.name}`,
      name: slug,
      skillFile: skillRel,
      referenceFile: referenceRel,
    })
  }
}

function canonicalizeEventName(rawName) {
  if (typeof rawName !== 'string') return null
  if (VALID_EVENT_SET.has(rawName)) return rawName
  const key = rawName.toLowerCase().replace(/[_-]/g, '')
  return EVENT_CANONICAL_BY_KEY.get(key) || null
}

function rebaseRelativeScriptRefs(command, sourceDir, destDir) {
  if (path.resolve(sourceDir) === path.resolve(destDir)) return { command, changed: false }
  let changed = false
  const updated = command.replace(/(^|\s)(['"]?)(\.\.?\/[^\s'"]+)\2(?=\s|$)/g, (full, prefix, quote, relRef) => {
    const ext = path.extname(relRef).toLowerCase()
    if (!SCRIPT_EXTENSIONS.has(ext) && !relRef.startsWith('./') && !relRef.startsWith('../')) {
      return full
    }
    const fromSource = path.resolve(sourceDir, relRef)
    const fromDest = path.resolve(destDir, relRef)
    if (safeIsFile(fromSource) && !safeIsFile(fromDest)) {
      let nextRel = toPosix(path.relative(destDir, fromSource))
      if (!nextRel.startsWith('./') && !nextRel.startsWith('../')) nextRel = `./${nextRel}`
      changed = true
      return `${prefix}${quote}${nextRel}${quote}`
    }
    return full
  })
  return { command: updated, changed }
}

function normalizeHandlerObject(rawHandler, ctx) {
  if (!isPlainObject(rawHandler)) {
    ctx.warnings.push(`Dropped non-object handler in ${ctx.label}`)
    return null
  }
  if (rawHandler.type !== undefined && rawHandler.type !== 'command') {
    ctx.warnings.push(`Dropped unsupported handler type "${rawHandler.type}" in ${ctx.label} (only "command" is supported)`)
    return null
  }
  if (typeof rawHandler.command !== 'string' || rawHandler.command.trim().length === 0) {
    ctx.warnings.push(`Dropped handler missing non-empty "command" in ${ctx.label}`)
    return null
  }

  let command = rawHandler.command.trim()
  const rebased = rebaseRelativeScriptRefs(command, ctx.sourceDir, ctx.destDir)
  if (rebased.changed) {
    command = rebased.command
    ctx.changes.push(`Rebased relative script path in ${ctx.label}`)
  }

  const normalized = {
    type: 'command',
    command,
  }
  if (rawHandler.type === undefined) {
    ctx.changes.push(`Added default type "command" in ${ctx.label}`)
  }
  if (rawHandler.timeout !== undefined) {
    const num = typeof rawHandler.timeout === 'string' && /^\d+$/.test(rawHandler.timeout.trim())
      ? Number(rawHandler.timeout.trim())
      : rawHandler.timeout
    if (Number.isFinite(num) && num > 0) {
      const intTimeout = Math.ceil(num)
      normalized.timeout = intTimeout
      if (intTimeout !== rawHandler.timeout) {
        ctx.changes.push(`Normalized timeout to integer ${intTimeout} in ${ctx.label}`)
      }
    } else {
      ctx.changes.push(`Dropped invalid timeout ${JSON.stringify(rawHandler.timeout)} in ${ctx.label}`)
    }
  }
  return normalized
}

function sanitizeMatcher(rawMatcher, label, changes) {
  if (rawMatcher === undefined || rawMatcher === null) {
    changes.push(`Added default matcher "*" in ${label}`)
    return '*'
  }
  if (typeof rawMatcher !== 'string') {
    changes.push(`Replaced non-string matcher with "*" in ${label}`)
    return '*'
  }
  if (rawMatcher === '' || rawMatcher === '*') return rawMatcher
  try {
    new RegExp(rawMatcher)
    return rawMatcher
  } catch {
    changes.push(`Replaced invalid regex matcher ${JSON.stringify(rawMatcher)} with "*" in ${label}`)
    return '*'
  }
}

function normalizeEventEntries(eventName, rawValue, hookName, ctx) {
  const items = Array.isArray(rawValue) ? rawValue : [rawValue]
  if (!Array.isArray(rawValue)) {
    ctx.changes.push(`Wrapped non-array ${hookName}.${eventName} in an array`)
  }

  if (GROUPED_EVENT_SET.has(eventName)) {
    const groups = []
    items.forEach((item, idx) => {
      const label = `${hookName}.${eventName}[${idx}]`
      if (!isPlainObject(item)) {
        ctx.warnings.push(`Dropped non-object entry in ${label}`)
        return
      }
      if (Array.isArray(item.hooks)) {
        const matcher = sanitizeMatcher(item.matcher, label, ctx.changes)
        const handlers = []
        if (Object.hasOwn(item, 'command')) {
          ctx.changes.push(`Moved inline "command" into "hooks" array in ${label}`)
          const extra = normalizeHandlerObject(
            { type: item.type, command: item.command, timeout: item.timeout },
            { ...ctx, label: `${label}.command` },
          )
          if (extra) handlers.push(extra)
        }
        item.hooks.forEach((h, hIdx) => {
          const nh = normalizeHandlerObject(h, { ...ctx, label: `${label}.hooks[${hIdx}]` })
          if (nh) handlers.push(nh)
        })
        if (handlers.length > 0) groups.push({ matcher, hooks: handlers })
        return
      }
      if (isPlainObject(item.hooks)) {
        ctx.changes.push(`Wrapped single "hooks" object into array in ${label}`)
        const matcher = sanitizeMatcher(item.matcher, label, ctx.changes)
        const nh = normalizeHandlerObject(item.hooks, { ...ctx, label: `${label}.hooks[0]` })
        if (nh) groups.push({ matcher, hooks: [nh] })
        return
      }
      // Flat handler placed directly inside a grouped event (e.g. PreToolUse missing matcher/hooks wrapper).
      const matcher = sanitizeMatcher(item.matcher, label, ctx.changes)
      ctx.changes.push(`Wrapped flat handler into { matcher, hooks: [...] } group in ${label}`)
      const nh = normalizeHandlerObject(item, { ...ctx, label })
      if (nh) groups.push({ matcher, hooks: [nh] })
    })
    return groups
  }

  if (FLAT_EVENT_SET.has(eventName)) {
    const handlers = []
    items.forEach((item, idx) => {
      const label = `${hookName}.${eventName}[${idx}]`
      if (!isPlainObject(item)) {
        ctx.warnings.push(`Dropped non-object entry in ${label}`)
        return
      }
      if (Object.hasOwn(item, 'hooks') || Object.hasOwn(item, 'matcher')) {
        ctx.changes.push(`Unwrapped matcher/hooks wrapper from flat event ${label}`)
        if (Array.isArray(item.hooks)) {
          item.hooks.forEach((h, hIdx) => {
            const nh = normalizeHandlerObject(h, { ...ctx, label: `${label}.hooks[${hIdx}]` })
            if (nh) handlers.push(nh)
          })
        } else if (isPlainObject(item.hooks)) {
          const nh = normalizeHandlerObject(item.hooks, { ...ctx, label: `${label}.hooks` })
          if (nh) handlers.push(nh)
        }
        if (Object.hasOwn(item, 'command')) {
          const nh = normalizeHandlerObject(
            { type: item.type, command: item.command, timeout: item.timeout },
            { ...ctx, label },
          )
          if (nh) handlers.push(nh)
        }
        return
      }
      const nh = normalizeHandlerObject(item, { ...ctx, label })
      if (nh) handlers.push(nh)
    })
    return handlers
  }

  return []
}

function normalizeHookSpec(hookName, rawSpec, ctx) {
  const spec = {}
  if (!isPlainObject(rawSpec)) {
    ctx.warnings.push(`Skipped non-object hook spec "${hookName}"`)
    return null
  }
  for (const [field, value] of Object.entries(rawSpec)) {
    if (field === 'enabled') {
      if (typeof value === 'boolean') {
        spec.enabled = value
      } else {
        ctx.changes.push(`Dropped non-boolean "enabled" field on hook "${hookName}"`)
      }
      continue
    }
    const canonical = canonicalizeEventName(field)
    if (!canonical) {
      ctx.warnings.push(`Dropped unsupported event/field "${field}" on hook "${hookName}"`)
      ctx.changes.push(`Removed unsupported event/field "${field}" from hook "${hookName}"`)
      continue
    }
    if (canonical !== field) {
      ctx.changes.push(`Renamed event "${field}" -> "${canonical}" on hook "${hookName}"`)
    }
    const normalizedEntries = normalizeEventEntries(canonical, value, hookName, ctx)
    if (normalizedEntries.length > 0) {
      if (!spec[canonical]) spec[canonical] = []
      spec[canonical].push(...normalizedEntries)
    }
  }
  return Object.keys(spec).length > 0 ? spec : null
}

export function normalizeHooksObject(rawObj, options = {}) {
  const sourceDir = options.sourceDir || process.cwd()
  const destDir = options.destDir || sourceDir
  const defaultHookName = options.defaultHookName || 'migrated-hooks'
  const changes = []
  const warnings = []

  if (!isPlainObject(rawObj)) {
    warnings.push('Top-level hooks.json value is not a JSON object; replaced with empty object.')
    changes.push('Replaced non-object top-level hooks.json with {}')
    return { normalized: {}, changes, warnings }
  }

  const keys = Object.keys(rawObj)
  const looksLikeEventMap =
    keys.length > 0 && keys.every((k) => k === 'enabled' || canonicalizeEventName(k) !== null)
  const looksLikeHooksWrapper =
    keys.length === 1 && keys[0] === 'hooks' && isPlainObject(rawObj.hooks)

  let namedInput
  if (looksLikeHooksWrapper) {
    namedInput = { [defaultHookName]: rawObj.hooks }
    changes.push(`Unwrapped legacy top-level "hooks" wrapper into named hook "${defaultHookName}"`)
  } else if (looksLikeEventMap) {
    namedInput = { [defaultHookName]: rawObj }
    changes.push(`Wrapped root-level lifecycle events into named hook "${defaultHookName}"`)
  } else {
    namedInput = rawObj
  }

  const normalized = {}
  const ctx = { sourceDir, destDir, changes, warnings }
  for (const [hookName, spec] of Object.entries(namedInput)) {
    const cleanName = slugify(hookName, defaultHookName)
    if (cleanName !== hookName) {
      changes.push(`Normalized hook name "${hookName}" -> "${cleanName}"`)
    }
    const cleanSpec = normalizeHookSpec(cleanName, spec, ctx)
    if (cleanSpec) {
      normalized[cleanName] = cleanSpec
    }
  }

  return { normalized, changes, warnings }
}

function discoverNativePluginDirs(absRoot, maxDepth = 5) {
  const pluginDirs = new Map()
  const manifestEntries = []
  const visited = new Set()

  const registerPlugin = (dir, manifestPath) => {
    const canonical = safeRealpath(dir)
    if (!pluginDirs.has(canonical)) {
      pluginDirs.set(canonical, { dir: path.resolve(dir), manifestPaths: [] })
    }
    pluginDirs.get(canonical).manifestPaths.push(manifestPath)
    manifestEntries.push({ pluginDir: path.resolve(dir), manifestPath: path.resolve(manifestPath) })
  }

  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    const canonical = safeRealpath(dir)
    if (visited.has(canonical)) return
    visited.add(canonical)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (NATIVE_PLUGIN_SUBDIR_MANIFESTS.includes(entry.name)) {
          const nested = path.join(fullPath, 'plugin.json')
          if (isSafeContainedFile(absRoot, nested)) {
            registerPlugin(dir, nested)
          }
          continue
        }
        if (entry.name === '.claude-plugin') continue
        walk(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name === 'plugin.json') {
        if (isSafeContainedFile(absRoot, fullPath)) {
          registerPlugin(dir, fullPath)
        }
      }
    }
  }

  walk(absRoot, 0)
  return { pluginDirs: [...pluginDirs.values()], manifestEntries }
}

function migrateHooksConfigs(absRoot, pluginDirs, plannedWrites, report) {
  const pluginDirSet = new Set(pluginDirs.map((p) => safeRealpath(p.dir)))
  const sources = []

  // Workspace hooks candidates.
  const workspaceCandidates = [
    { rel: '.agents/hooks.json', destRel: '.agents/hooks.json' },
    { rel: 'hooks/hooks.json', destRel: '.agents/hooks.json' },
    { rel: 'hooks.json', destRel: '.agents/hooks.json' },
  ]
  for (const cand of workspaceCandidates) {
    const absPath = path.join(absRoot, cand.rel)
    if (!isSafeContainedFile(absRoot, absPath)) continue
    if (cand.rel === 'hooks.json' && pluginDirSet.has(safeRealpath(absRoot))) {
      // Root itself is a native plugin; handled below as plugin root hooks.
      continue
    }
    sources.push({
      sourceAbs: absPath,
      sourceRel: cand.rel,
      destAbs: path.join(absRoot, cand.destRel),
      destRel: cand.destRel,
      defaultHookName: 'migrated-hooks',
      isPlugin: false,
    })
  }

  // Native plugin hooks candidates (move hooks/hooks.json -> <pluginDir>/hooks.json and normalize).
  for (const plugin of pluginDirs) {
    const rootHooks = path.join(plugin.dir, 'hooks.json')
    const nestedHooks = path.join(plugin.dir, 'hooks', 'hooks.json')
    const pluginSlug = slugify(path.basename(plugin.dir), 'plugin-hooks')
    if (isSafeContainedFile(absRoot, rootHooks)) {
      sources.push({
        sourceAbs: rootHooks,
        sourceRel: toPosix(path.relative(absRoot, rootHooks)),
        destAbs: rootHooks,
        destRel: toPosix(path.relative(absRoot, rootHooks)),
        defaultHookName: pluginSlug,
        isPlugin: true,
      })
    } else if (isSafeContainedFile(absRoot, nestedHooks)) {
      sources.push({
        sourceAbs: nestedHooks,
        sourceRel: toPosix(path.relative(absRoot, nestedHooks)),
        destAbs: rootHooks,
        destRel: toPosix(path.relative(absRoot, rootHooks)),
        defaultHookName: pluginSlug,
        isPlugin: true,
      })
    }
  }

  const byDest = new Map()
  for (const src of sources) {
    if (!byDest.has(src.destRel)) byDest.set(src.destRel, [])
    byDest.get(src.destRel).push(src)
  }

  const supersededPluginHooks = []

  for (const [destRel, group] of byDest.entries()) {
    const destAbs = path.join(absRoot, destRel)
    const mergedHooks = {}
    const allChanges = []
    const allWarnings = []
    const sourceRels = []

    for (const src of group) {
      sourceRels.push(src.sourceRel)
      let parsed
      try {
        parsed = parseJsonc(readFileSync(src.sourceAbs, 'utf8'))
      } catch (err) {
        allWarnings.push(`Failed to parse ${src.sourceRel}: ${err.message}`)
        continue
      }

      const { normalized, changes, warnings } = normalizeHooksObject(parsed, {
        sourceDir: path.dirname(src.sourceAbs),
        destDir: path.dirname(destAbs),
        defaultHookName: src.defaultHookName,
      })
      allChanges.push(...changes)
      allWarnings.push(...warnings)
      if (src.sourceRel !== destRel) {
        allChanges.push(`Staged hooks from ${src.sourceRel} -> ${destRel}`)
        if (src.isPlugin && src.sourceRel.startsWith('.agents/')) {
          supersededPluginHooks.push(src)
        }
      }

      const seenSpecJson = new Set(Object.values(mergedHooks).map((s) => JSON.stringify(s)))
      for (const [hookName, spec] of Object.entries(normalized)) {
        const nextJson = JSON.stringify(spec)
        if (seenSpecJson.has(nextJson)) {
          continue
        }
        let targetName = hookName
        if (Object.hasOwn(mergedHooks, targetName)) {
          let suffix = 2
          while (Object.hasOwn(mergedHooks, `${hookName}-${suffix}`)) suffix += 1
          targetName = `${hookName}-${suffix}`
          allChanges.push(`Renamed colliding hook "${hookName}" -> "${targetName}"`)
        }
        mergedHooks[targetName] = spec
        seenSpecJson.add(nextJson)
      }
    }

    if (allChanges.length === 0 && sourceRels.length === 1 && sourceRels[0] === destRel && allWarnings.length === 0) {
      continue
    }

    const content = `${JSON.stringify(mergedHooks, null, 2)}\n`
    plannedWrites.push({
      targetRel: destRel,
      content,
      allowBackup: sourceRels.includes(destRel) || existsSync(destAbs),
    })

    report.hooks.normalized.push({
      sources: sourceRels,
      target: destRel,
      changes: allChanges,
      warnings: allWarnings,
    })
  }

  return supersededPluginHooks
}

export function normalizePluginObject(rawObj) {
  const changes = []
  const warnings = []
  const removedKeys = []

  if (!isPlainObject(rawObj)) {
    warnings.push('plugin.json root value is not a JSON object.')
    return { normalized: null, changes, warnings, removedKeys }
  }

  const normalized = {}
  for (const [key, value] of Object.entries(rawObj)) {
    if (!ALLOWED_PLUGIN_KEY_SET.has(key)) {
      removedKeys.push(key)
      changes.push(`Removed non-allowlisted top-level key "${key}"`)
      continue
    }
    if (key === 'suggestedPrompts' && Array.isArray(value)) {
      const nonEmpty = value.filter((item) => typeof item === 'string' && item.trim().length > 0)
      if (nonEmpty.length > MAX_SUGGESTED_PROMPTS) {
        normalized.suggestedPrompts = nonEmpty.slice(0, MAX_SUGGESTED_PROMPTS)
        changes.push(`Trimmed suggestedPrompts from ${nonEmpty.length} to ${MAX_SUGGESTED_PROMPTS}`)
        continue
      }
      normalized.suggestedPrompts = nonEmpty
      continue
    }
    if (key === 'name') {
      if (typeof value !== 'string' || value.length > 63 || !PLUGIN_KEBAB_NAME_RE.test(value)) {
        warnings.push(`Invalid plugin name "${value}" (must match lowercase kebab-case /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/ and length <= 63)`)
      }
      normalized[key] = value
      continue
    }
    if (key === 'logo') {
      const trimmedLogo = typeof value === 'string' ? value.trim() : ''
      const normalizedLogo = trimmedLogo.replace(/\\/g, '/')
      const hasTraversal =
        normalizedLogo.split('/').includes('..') ||
        path.isAbsolute(trimmedLogo) ||
        /^[A-Za-z]:/.test(trimmedLogo)
      if (
        typeof value !== 'string' ||
        trimmedLogo.length === 0 ||
        /^https?:\/\//i.test(trimmedLogo) ||
        hasTraversal
      ) {
        warnings.push(`Invalid plugin logo "${value}" (must be relative local image path without ".." traversal)`)
      }
    }
    normalized[key] = value
  }

  return { normalized, changes, warnings, removedKeys }
}

function migratePlugins(absRoot, manifestEntries, plannedWrites, report) {
  for (const entry of manifestEntries) {
    const rel = toPosix(path.relative(absRoot, entry.manifestPath))
    let parsed
    try {
      parsed = parseJsonc(readFileSync(entry.manifestPath, 'utf8'))
    } catch (err) {
      report.plugins.warnings.push(`Failed to parse ${rel}: ${err.message}`)
      continue
    }
    const { normalized, changes, warnings, removedKeys } = normalizePluginObject(parsed)
    report.plugins.warnings.push(...warnings.map((w) => `${rel}: ${w}`))
    if (!normalized || changes.length === 0) continue

    plannedWrites.push({
      targetRel: rel,
      content: `${JSON.stringify(normalized, null, 2)}\n`,
      allowBackup: true,
    })
    report.plugins.normalized.push({
      target: rel,
      removedKeys,
      changes,
      warnings,
    })
  }
}

/**
 * Migrate legacy AI-agent configurations in `targetDir` to Antigravity's
 * progressive-disclosure architecture.
 *
 * Defaults to dry-run mode (returns plan and estimated always-on token savings
 * without modifying any file). Pass `{ apply: true }` or `{ dryRun: false }`
 * to perform a lossless migration with `.bak` backups for overwritten files.
 *
 * @param {string} [targetDir=process.cwd()]
 * @param {{
 *   apply?: boolean,
 *   dryRun?: boolean,
 *   bloatThresholdBytes?: number,
 *   hardCapBytes?: number,
 *   slimTargetBytes?: number,
 *   inlineSectionLimitBytes?: number,
 * }} [options]
 */
export function migrateToAntigravity(targetDir = process.cwd(), options = {}) {
  const absRoot = path.resolve(String(targetDir || process.cwd()))
  const apply = options.apply === true || options.dryRun === false
  const dryRun = !apply
  const opts = {
    apply,
    dryRun,
    bloatThresholdBytes:
      Number.isInteger(options.bloatThresholdBytes) && options.bloatThresholdBytes > 0
        ? options.bloatThresholdBytes
        : DEFAULT_BLOAT_THRESHOLD_BYTES,
    hardCapBytes:
      Number.isInteger(options.hardCapBytes) && options.hardCapBytes > 0
        ? options.hardCapBytes
        : DEFAULT_HARD_CAP_BYTES,
    slimTargetBytes:
      Number.isInteger(options.slimTargetBytes) && options.slimTargetBytes > 0
        ? options.slimTargetBytes
        : DEFAULT_SLIM_TARGET_BYTES,
    inlineSectionLimitBytes:
      Number.isInteger(options.inlineSectionLimitBytes) && options.inlineSectionLimitBytes > 0
        ? options.inlineSectionLimitBytes
        : DEFAULT_INLINE_SECTION_LIMIT_BYTES,
  }

  if (!safeIsDir(absRoot)) {
    throw new Error(`Target directory does not exist or is not a directory: ${absRoot}`)
  }

  const report = {
    schemaVersion: MIGRATE_SCHEMA_VERSION,
    targetDir: absRoot,
    mode: apply ? 'apply' : 'dry-run',
    dryRun,
    apply,
    ok: true,
    exitCode: 0,
    metrics: {
      before: { bytes: 0, tokens: 0, files: [] },
      after: { bytes: 0, tokens: 0, skillMetadataTokens: 0 },
      savedBytes: 0,
      savedTokens: 0,
      savingsPercent: 0,
      tokenSavingsPercent: 0,
    },
    rules: {
      bloatedFiles: [],
      preservedOriginals: [],
      slimAgentsFile: null,
      slimAgentsBytes: 0,
      slimAgentsTokens: 0,
      skillsCreated: [],
    },
    workflows: {
      migrated: [],
    },
    hooks: {
      normalized: [],
    },
    plugins: {
      normalized: [],
      warnings: [],
    },
    plan: [],
  }

  const usedSlugs = new Set()
  const plannedWrites = []

  // 1. Bloat Splitter for CLAUDE.md, .cursorrules, .windsurfrules, AGENTS.md
  migrateLegacyRules(absRoot, opts, usedSlugs, plannedWrites, report)

  // 2. Legacy .agent/workflows/*.md -> .agents/skills/*/SKILL.md
  migrateLegacyWorkflows(absRoot, usedSlugs, plannedWrites, report)

  // 3. Discover native plugins, normalize hooks.json and plugin.json
  const { pluginDirs, manifestEntries } = discoverNativePluginDirs(absRoot)
  const supersededPluginHooks = migrateHooksConfigs(absRoot, pluginDirs, plannedWrites, report)
  migratePlugins(absRoot, manifestEntries, plannedWrites, report)

  // Deduplicate planned writes by target path (last write wins cleanly).
  const writeMap = new Map()
  for (const item of plannedWrites) {
    writeMap.set(item.targetRel, item)
  }

  // Preflight all planned writes, backups, and superseded unlinks before touching disk.
  const realRoot = safeRealpath(absRoot)
  if (apply) {
    for (const item of writeMap.values()) {
      const absTarget = path.join(realRoot, item.targetRel)
      assertSafeTargetPath(absTarget, realRoot, item.targetRel)
      assertWritableNearestParent(absTarget, item.targetRel)
      if (item.allowBackup) {
        const { backupAbs, backupRel } = backupPathFor(realRoot, item.targetRel)
        assertSafeTargetPath(backupAbs, realRoot, backupRel)
        assertWritableNearestParent(backupAbs, backupRel)
      }
    }
    for (const src of supersededPluginHooks) {
      const absSrc = path.join(realRoot, src.sourceRel)
      assertSafeTargetPath(absSrc, realRoot, src.sourceRel)
      const { backupAbs, backupRel } = backupPathFor(realRoot, src.sourceRel)
      assertSafeTargetPath(backupAbs, realRoot, backupRel)
      assertWritableNearestParent(backupAbs, backupRel)
    }
  }

  const createdFiles = []
  const createdDirs = []
  try {
    for (const item of writeMap.values()) {
      const absTarget = path.join(realRoot, item.targetRel)
      const { backupAbs, backupRel } = item.allowBackup
        ? backupPathFor(realRoot, item.targetRel)
        : { backupAbs: null, backupRel: null }
      writeFileIfChanged(absTarget, item.content, {
        apply,
        backupAbs,
        backupRel,
        rootDir: absRoot,
        realRoot,
        actions: report.plan,
        targetRel: item.targetRel,
        createdFiles,
        createdDirs,
      })
    }

    // Move superseded legacy hooks/hooks.json inside .agents/ plugins into backups so lint sees only root hooks.json.
    for (const src of supersededPluginHooks) {
      const absSrc = path.join(realRoot, src.sourceRel)
      const { backupAbs, backupRel } = backupPathFor(realRoot, src.sourceRel)
      if (!apply) {
        report.plan.push({
          type: 'backup-move',
          target: src.sourceRel,
          backup: backupRel,
        })
        continue
      }
      assertSafeTargetPath(absSrc, realRoot, src.sourceRel)
      assertSafeTargetPath(backupAbs, realRoot, backupRel)
      if (existsSync(absSrc) && isInsideDir(realRoot, path.resolve(backupAbs))) {
        ensureDirsTracked(path.dirname(backupAbs), createdDirs)
        if (!existsSync(backupAbs)) {
          writeFileSync(backupAbs, readFileSync(absSrc, 'utf8'), 'utf8')
          createdFiles.push(backupAbs)
        }
        unlinkSync(absSrc)
        report.plan.push({
          type: 'backup-move',
          target: src.sourceRel,
          backup: backupRel,
        })
      }
    }
  } catch (err) {
    for (let i = createdFiles.length - 1; i >= 0; i -= 1) {
      try { unlinkSync(createdFiles[i]) } catch { /* best-effort rollback */ }
    }
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      try { rmdirSync(createdDirs[i]) } catch { /* best-effort rollback */ }
    }
    throw err
  }

  // Final metrics computation.
  const beforeBytes = report.metrics.before.bytes
  const beforeTokens = report.metrics.before.tokens
  const afterBytes = report.metrics.after.bytes
  const afterTokens = report.metrics.after.tokens
  const savedBytes = Math.max(0, beforeBytes - afterBytes)
  const savedTokens = Math.max(0, beforeTokens - afterTokens)
  report.metrics.savedBytes = savedBytes
  report.metrics.savedTokens = savedTokens
  report.metrics.savingsPercent =
    beforeBytes > 0 ? Number(((savedBytes / beforeBytes) * 100).toFixed(1)) : 0
  report.metrics.tokenSavingsPercent =
    beforeTokens > 0 ? Number(((savedTokens / beforeTokens) * 100).toFixed(1)) : 0

  return report
}

export function formatMigrationReport(report) {
  const m = report.metrics
  const lines = [
    `antigravity-migrate (${report.mode}): ${report.targetDir}`,
    `always-on rules: ${m.before.bytes} B (${m.before.tokens} tok) -> ${m.after.bytes} B (${m.after.tokens} tok)`,
    `saved: ${m.savedBytes} B (${m.savingsPercent}%) / ${m.savedTokens} tok (${m.tokenSavingsPercent}%)`,
  ]
  if (m.after.skillMetadataTokens > 0) {
    lines.push(`on-demand skill index metadata: ~${m.after.skillMetadataTokens} tok (loaded only when matched)`)
  }
  lines.push(
    `summary: skills=${report.rules.skillsCreated.length}, workflows=${report.workflows.migrated.length}, hooks=${report.hooks.normalized.length}, plugins=${report.plugins.normalized.length}, actions=${report.plan.length}`,
  )
  for (const action of report.plan) {
    if (action.type === 'unchanged') continue
    const bak = action.backup ? ` (backup: ${action.backup})` : ''
    lines.push(`  [${action.type}] ${action.target}${bak}`)
  }
  for (const h of report.hooks.normalized) {
    for (const w of h.warnings) lines.push(`  [warn] hooks: ${w}`)
  }
  for (const w of report.plugins.warnings) {
    lines.push(`  [warn] plugins: ${w}`)
  }
  return lines.join('\n')
}

function parseCliArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let apply = false
  let dryRun = true
  let jsonMode = false
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--apply') {
      apply = true
      dryRun = false
    } else if (arg === '--dry-run') {
      apply = false
      dryRun = true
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

  return { targetDir, apply, dryRun, jsonMode, help }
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
        'Usage: node scripts/antigravity-migrate.mjs [targetDir] [--dry-run | --apply] [--json]',
        '  --dry-run  Preview migration plan and estimated always-on token savings (default)',
        '  --apply    Write slim AGENTS.md, .agents/skills/, and normalized hooks/plugins with backups',
        '  --json     Output machine-readable JSON report',
      ].join('\n'),
    )
    return
  }

  try {
    const report = migrateToAntigravity(opts.targetDir, { apply: opts.apply, dryRun: opts.dryRun })
    if (opts.jsonMode) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      console.log(formatMigrationReport(report))
    }
    process.exitCode = report.exitCode
  } catch (err) {
    if (opts.jsonMode) {
      process.stdout.write(
        `${JSON.stringify({ schemaVersion: MIGRATE_SCHEMA_VERSION, ok: false, exitCode: 1, error: err.message }, null, 2)}\n`,
      )
    } else {
      console.error(err.message)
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
