// Zero-dependency static linter for Antigravity hooks.json configurations and
// referenced local hook scripts. Focuses on silent fail-open traps documented
// in the Antigravity lifecycle hooks contract (protojson camelCase payloads).

import { readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseJsonc } from './agy-lint-plugins-mcp.mjs'

export const GROUPED_EVENTS = Object.freeze(['PreToolUse', 'PostToolUse'])
export const FLAT_EVENTS = Object.freeze([
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'Stop',
])
export const VALID_EVENTS = Object.freeze([...GROUPED_EVENTS, ...FLAT_EVENTS])
export const VALID_HANDLER_TYPES = Object.freeze(['command'])

export const VALID_OUTPUT_KEYS_BY_EVENT = Object.freeze({
  PreToolUse: Object.freeze([
    'decision',
    'reason',
    'permissionOverrides',
    'overwrite',
    'allowTool',
    'denyReason',
  ]),
  PostToolUse: Object.freeze(['overwriteResult']),
  SessionStart: Object.freeze(['injectSteps']),
  PreInvocation: Object.freeze(['injectSteps', 'terminationBehavior']),
  PostInvocation: Object.freeze(['injectSteps', 'terminationBehavior']),
  Stop: Object.freeze(['decision', 'reason']),
})

export const RULES = Object.freeze({
  HK001: Object.freeze({
    id: 'HK001',
    severity: 'error',
    title: 'Invalid JSON syntax or non-object top-level hooks configuration',
  }),
  HK002: Object.freeze({
    id: 'HK002',
    severity: 'error',
    title: 'Mismatched grouped vs flat event structure',
  }),
  HK003: Object.freeze({
    id: 'HK003',
    severity: 'error',
    title: 'Unknown lifecycle event/field or invalid hook handler definition',
  }),
  HK004: Object.freeze({
    id: 'HK004',
    severity: 'error',
    title: 'Invalid matcher regular expression syntax',
  }),
  HK005: Object.freeze({
    id: 'HK005',
    severity: 'warn',
    title: 'Referenced local hook script does not exist on disk',
  }),
  HK006: Object.freeze({
    id: 'HK006',
    severity: 'warn',
    title: 'PreInvocation script lacks invocationNum or state-file debounce',
  }),
  HK007: Object.freeze({
    id: 'HK007',
    severity: 'warn',
    title: 'Stop script emits continue without continuationActive or executionNum guard',
  }),
  HK008: Object.freeze({
    id: 'HK008',
    severity: 'error',
    title: 'Hook script appears to emit unknown or non-camelCase top-level output key',
  }),
})

const GROUPED_EVENT_SET = new Set(GROUPED_EVENTS)
const FLAT_EVENT_SET = new Set(FLAT_EVENTS)
const VALID_EVENT_SET = new Set(VALID_EVENTS)
const VALID_HANDLER_TYPE_SET = new Set(VALID_HANDLER_TYPES)

const EVENT_CANONICAL_BY_LOWER = new Map(VALID_EVENTS.map((ev) => [ev.toLowerCase(), ev]))

const KNOWN_INVALID_OUTPUT_KEYS = new Map([
  ['additionalContext', 'injectSteps (wrapped in systemMessage.systemMessage)'],
  ['additional_context', 'injectSteps (wrapped in systemMessage.systemMessage)'],
  ['allow_tool', 'decision ("allow" | "deny" | "ask" | "force_ask")'],
  ['deny_reason', 'reason'],
  ['inject_steps', 'injectSteps'],
  ['overwrite_result', 'overwriteResult'],
  ['termination_behavior', 'terminationBehavior'],
  ['permission_overrides', 'permissionOverrides'],
  ['hookSpecificOutput', 'event-specific top-level camelCase protojson fields'],
  ['hook_specific_output', 'event-specific top-level camelCase protojson fields'],
  ['updatedInput', 'overwrite (on PreToolUse)'],
  ['updated_input', 'overwrite (on PreToolUse)'],
  ['stopReason', 'reason (on Stop)'],
  ['stop_reason', 'reason (on Stop)'],
  ['suppressOutput', 'overwriteResult (on PostToolUse)'],
  ['suppress_output', 'overwriteResult (on PostToolUse)'],
  ['system_message', 'injectSteps[].systemMessage.systemMessage'],
  ['user_message', 'injectSteps[].userMessage'],
  ['ephemeral_message', 'injectSteps[].systemMessage.systemMessage'],
  ['error_message', 'injectSteps[].errorMessage.userMessage'],
])

const SCRIPT_INTERPRETERS = new Set([
  'node',
  'nodejs',
  'bun',
  'deno',
  'python',
  'python3',
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'ruby',
  'perl',
  'php',
  'pwsh',
  'powershell',
])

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

const INTERPRETER_INLINE_FLAGS = Object.freeze({
  node: new Set(['-e', '-p', '--eval', '--print']),
  nodejs: new Set(['-e', '-p', '--eval', '--print']),
  bun: new Set(['-e', '-p', '--eval', '--print']),
  deno: new Set(['eval']),
  python: new Set(['-c', '-m']),
  python3: new Set(['-c', '-m']),
  sh: new Set(['-c']),
  bash: new Set(['-c']),
  zsh: new Set(['-c']),
  dash: new Set(['-c']),
  fish: new Set(['-c']),
  ruby: new Set(['-e']),
  perl: new Set(['-e', '-E']),
  php: new Set(['-r']),
  pwsh: new Set(['-command', '-c', '-encodedcommand', '-ec']),
  powershell: new Set(['-command', '-c', '-encodedcommand', '-ec']),
})

const INTERPRETER_VALUE_FLAGS = Object.freeze({
  node: new Set(['-r', '--require', '--loader', '--import', '--input-type', '--conditions', '-C', '--experimental-loader']),
  nodejs: new Set(['-r', '--require', '--loader', '--import', '--input-type', '--conditions', '-C', '--experimental-loader']),
  bun: new Set(['-r', '--preload', '--env-file', '--config', '-c']),
  deno: new Set(['-c', '--config', '--import-map', '--env', '--env-file']),
  python: new Set(['-W', '-X']),
  python3: new Set(['-W', '-X']),
  sh: new Set(['-o', '+o']),
  bash: new Set(['-o', '+o', '--rcfile', '--init-file']),
  zsh: new Set(['-o', '+o']),
  dash: new Set(['-o', '+o']),
  ruby: new Set(['-I', '-r', '-E', '-W']),
  perl: new Set(['-I', '-M', '-m']),
  php: new Set(['-c', '-d']),
  pwsh: new Set(['-executionpolicy', '-ep', '-outputformat', '-of']),
  powershell: new Set(['-executionpolicy', '-ep', '-outputformat', '-of']),
})

const STATE_DEBOUNCE_RE =
  /\b(?:hook[_-]?state|state[_-]?(?:file|path)|debounce(?:[_-]?(?:file|path|state|key|window|sec|ms))?|cooldown(?:[_-]?(?:file|path|state))?|last[_-]?injected|already[_-]?injected|seen[_-]?(?:file|state)|marker[_-]?file|lock[_-]?file)\b/i
const STATE_FILENAME_RE = /(?:^|[/\\'"])(?:\.?hook[_-]?state|[^/\s'"]*[_-]state\.json|state\.json|\.state)\b/i

const STOP_DECISION_CONTINUE_RE =
  /\bdecision\b[^\n;]{0,40}(?:["'`]|\\")continue(?:["'`]|\\")/
const STOP_OUTPUT_CONTINUE_RE =
  /(?:stdout\.write|console\.log|print\s*\(|echo\b|printf\b|JSON\.stringify|json\.dumps)[^\n]{0,160}(?:["'`]|\\")continue(?:["'`]|\\")/
const STOP_LOOP_GUARD_RE = /\b(?:continuationActive|executionNum)\b/

const SHELL_OPERATORS = new Set(['&&', '||', ';', '|'])
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'])
const PY_EXTENSIONS = new Set(['.py'])
const SH_EXTENSIONS = new Set(['.sh', '.bash', '.zsh', '.dash', '.fish', '.rb', '.pl'])
const PS_EXTENSIONS = new Set(['.ps1'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function addFinding(findings, ruleId, file, message) {
  const meta = RULES[ruleId]
  findings.push({
    ruleId,
    severity: meta ? meta.severity : 'error',
    file,
    message,
  })
}

function expandHome(targetPath, homeDir) {
  if (targetPath === '~') return homeDir
  if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    return path.join(homeDir, targetPath.slice(2))
  }
  return targetPath
}

function inspectFile(targetPath) {
  try {
    const st = statSync(targetPath)
    if (st.isFile()) return 'file'
    return 'not-file'
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return 'missing'
    return 'error'
  }
}

function tokenizeShellSegments(command) {
  const segments = []
  let current = []
  let buf = ''
  let inToken = false
  let quote = null

  const pushToken = () => {
    if (inToken) {
      current.push(buf)
      buf = ''
      inToken = false
    }
  }

  const pushSegment = () => {
    pushToken()
    if (current.length > 0) {
      segments.push(current)
      current = []
    }
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    const next = command[i + 1]

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        buf += ch
        inToken = true
      }
      continue
    }

    if (quote === '"') {
      if (ch === '\\' && next !== undefined && (next === '"' || next === '\\' || next === '$' || next === '`')) {
        buf += next
        inToken = true
        i++
      } else if (ch === '"') {
        quote = null
      } else {
        buf += ch
        inToken = true
      }
      continue
    }

    if (ch === '\\' && next !== undefined) {
      buf += next
      inToken = true
      i++
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }

    if (/\s/.test(ch)) {
      pushToken()
      continue
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushSegment()
      i++
      continue
    }

    if (ch === ';' || ch === '|') {
      pushSegment()
      continue
    }

    buf += ch
    inToken = true
  }

  pushSegment()
  return segments
}

function hasDynamicShellSyntax(token) {
  return (
    token.includes('$') ||
    token.includes('`') ||
    token.includes('*') ||
    token.includes('?') ||
    token.includes('<') ||
    token.includes('>') ||
    URL_SCHEME_RE.test(token)
  )
}

function isRelativeScriptRef(token) {
  return (
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('.\\') ||
    token.startsWith('..\\')
  )
}

function looksLikeLocalPath(token, allowBareScriptExt = false) {
  if (!token || hasDynamicShellSyntax(token)) return false
  if (token === '-' || token === '--') return false
  if (isRelativeScriptRef(token)) return true
  if (token.startsWith('~/') || token.startsWith('~\\')) return true
  if (token.includes('/') || token.includes('\\')) return true
  if (allowBareScriptExt) {
    const ext = path.extname(token).toLowerCase()
    if (SCRIPT_EXTENSIONS.has(ext)) return true
  }
  return false
}

function stripRedirections(tokens) {
  const out = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (/^\d*[<>]+$/.test(tok)) {
      i++
      continue
    }
    if (/^\d*[<>]/.test(tok)) {
      continue
    }
    out.push(tok)
  }
  return out
}

function extractScriptPathFromSegment(rawTokens) {
  const tokens = stripRedirections(rawTokens).filter((t) => !SHELL_OPERATORS.has(t))
  let idx = 0

  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx])) {
    idx++
  }
  if (idx >= tokens.length) return null

  // Skip `env` wrapper and its flags / assignments.
  const firstBase = path.basename(tokens[idx]).toLowerCase()
  if (firstBase === 'env') {
    idx++
    while (idx < tokens.length) {
      const tok = tokens[idx]
      if (tok === '--') {
        idx++
        break
      }
      if (tok === '-S' || tok === '-u' || tok === '-C') {
        idx += 2
        continue
      }
      if (tok.startsWith('-') || ENV_ASSIGN_RE.test(tok)) {
        idx++
        continue
      }
      break
    }
    if (idx >= tokens.length) return null
  }

  const cmdToken = tokens[idx]
  const cmdBase = path.basename(cmdToken).toLowerCase().replace(/\.exe$/, '')

  if (SCRIPT_INTERPRETERS.has(cmdBase)) {
    const inlineFlags = INTERPRETER_INLINE_FLAGS[cmdBase] || new Set()
    const valueFlags = INTERPRETER_VALUE_FLAGS[cmdBase] || new Set()
    let argIdx = idx + 1

    if (cmdBase === 'deno' && argIdx < tokens.length) {
      const sub = tokens[argIdx].toLowerCase()
      if (sub === 'eval') return null
      if (sub === 'run') argIdx++
    }

    while (argIdx < tokens.length) {
      const tok = tokens[argIdx]
      const lower = tok.toLowerCase()

      if (tok === '--') {
        argIdx++
        break
      }
      if (inlineFlags.has(lower)) {
        return null
      }
      if ((cmdBase === 'pwsh' || cmdBase === 'powershell') && (lower === '-file' || lower === '-f')) {
        const fileArg = tokens[argIdx + 1]
        if (fileArg && looksLikeLocalPath(fileArg, true)) {
          return fileArg
        }
        return null
      }
      if (valueFlags.has(tok) || valueFlags.has(lower)) {
        argIdx += 2
        continue
      }
      if (tok.startsWith('-') && tok !== '-') {
        // Handle bundled flags like `-e'code'` or `--eval=code`.
        if (
          lower.startsWith('--eval=') ||
          lower.startsWith('--print=') ||
          (cmdBase === 'python' || cmdBase === 'python3') && /^-[cm].+/.test(tok) ||
          (cmdBase === 'sh' || cmdBase === 'bash' || cmdBase === 'zsh' || cmdBase === 'dash' || cmdBase === 'fish') && /^-.*c/.test(tok)
        ) {
          return null
        }
        argIdx++
        continue
      }
      break
    }

    const candidate = tokens[argIdx]
    if (!candidate) return null
    if (looksLikeLocalPath(candidate, true)) return candidate
    return null
  }

  // Direct execution of a local script path (not an interpreter).
  if (hasDynamicShellSyntax(cmdToken)) return null
  if (isRelativeScriptRef(cmdToken) || cmdToken.startsWith('~/') || cmdToken.startsWith('~\\')) {
    return cmdToken
  }
  if (!path.isAbsolute(cmdToken) && (cmdToken.includes('/') || cmdToken.includes('\\'))) {
    return cmdToken
  }
  if (path.isAbsolute(cmdToken)) {
    // Allow scanning existing absolute script files, while avoiding bare system binaries.
    const ext = path.extname(cmdToken).toLowerCase()
    if (SCRIPT_EXTENSIONS.has(ext)) return cmdToken
    return { absMaybeScript: cmdToken }
  }
  return null
}

function extractLocalScriptRefs(command, baseDir, homeDir) {
  const refs = []
  const seen = new Set()
  const segments = tokenizeShellSegments(command)

  for (const segment of segments) {
    const extracted = extractScriptPathFromSegment(segment)
    if (!extracted) continue

    const isAbsMaybe = typeof extracted === 'object' && extracted.absMaybeScript
    const rawRef = isAbsMaybe ? extracted.absMaybeScript : extracted
    const expanded = expandHome(rawRef, homeDir)
    const resolved = path.isAbsolute(expanded)
      ? path.normalize(expanded)
      : path.resolve(baseDir, expanded)

    if (seen.has(resolved)) continue
    seen.add(resolved)

    refs.push({
      raw: rawRef,
      resolved,
      reportMissing: !isAbsMaybe,
    })
  }

  return refs
}

function detectLanguage(filePath, content) {
  const ext = path.extname(filePath).toLowerCase()
  if (JS_EXTENSIONS.has(ext)) return 'js'
  if (PY_EXTENSIONS.has(ext)) return 'py'
  if (PS_EXTENSIONS.has(ext)) return 'ps'
  if (SH_EXTENSIONS.has(ext)) return 'sh'

  const firstLine = content.split(/\r?\n/, 1)[0] || ''
  if (firstLine.startsWith('#!')) {
    if (/\b(?:node|nodejs|bun|deno)\b/i.test(firstLine)) return 'js'
    if (/\bpython3?\b/i.test(firstLine)) return 'py'
    if (/\b(?:pwsh|powershell)\b/i.test(firstLine)) return 'ps'
    if (/\b(?:sh|bash|zsh|dash|fish|ruby|perl)\b/i.test(firstLine)) return 'sh'
  }
  return 'generic'
}

function stripJsComments(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      out += ch
      i++
      while (i < source.length) {
        const c = source[i]
        out += c
        if (c === '\\' && i + 1 < source.length) {
          out += source[i + 1]
          i += 2
          continue
        }
        i++
        if (c === q) break
      }
      continue
    }

    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }

    out += ch
    i++
  }
  return out
}

function stripPythonComments(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]

    if (ch === "'" || ch === '"') {
      const isTriple = source[i + 1] === ch && source[i + 2] === ch
      const delim = isTriple ? ch + ch + ch : ch
      out += delim
      i += delim.length
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += source[i] + source[i + 1]
          i += 2
          continue
        }
        if (source.startsWith(delim, i)) {
          out += delim
          i += delim.length
          break
        }
        out += source[i]
        i++
      }
      continue
    }

    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }

    out += ch
    i++
  }
  return out
}

function stripShellComments(source, allowBlockPs = false) {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const prev = i === 0 ? '\n' : source[i - 1]

    if (ch === "'") {
      out += ch
      i++
      while (i < source.length) {
        out += source[i]
        i++
        if (source[i - 1] === "'") break
      }
      continue
    }

    if (ch === '"') {
      out += ch
      i++
      while (i < source.length) {
        const c = source[i]
        out += c
        if (c === '\\' && i + 1 < source.length) {
          out += source[i + 1]
          i += 2
          continue
        }
        i++
        if (c === '"') break
      }
      continue
    }

    if (allowBlockPs && ch === '<' && source[i + 1] === '#') {
      i += 2
      while (i < source.length && !(source[i] === '#' && source[i + 1] === '>')) {
        if (source[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }

    if (ch === '#' && (prev === '\n' || prev === '\r' || prev === ' ' || prev === '\t' || prev === ';')) {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }

    out += ch
    i++
  }
  return out
}

function stripComments(source, lang) {
  if (lang === 'js') return stripJsComments(source)
  if (lang === 'py') return stripPythonComments(source)
  if (lang === 'ps') return stripShellComments(source, true)
  if (lang === 'sh') return stripShellComments(source, false)
  // Generic fallback: strip full-line // or # comments while leaving inline code intact.
  return source
    .split(/\r?\n/)
    .map((line) => (/^\s*(?:\/\/|#)/.test(line) ? '' : line))
    .join('\n')
}

function extractTopLevelKeysFromBrace(source, openBraceIdx, allowShorthand) {
  if (source[openBraceIdx] !== '{') return null
  let depthBrace = 1
  let depthBracket = 0
  let depthParen = 0
  let entry = ''
  const entries = []
  let i = openBraceIdx + 1

  while (i < source.length && depthBrace > 0) {
    const ch = source[i]

    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      let chunk = ch
      i++
      while (i < source.length) {
        const c = source[i]
        chunk += c
        if (c === '\\' && i + 1 < source.length) {
          chunk += source[i + 1]
          i += 2
          continue
        }
        i++
        if (c === q) break
      }
      if (depthBrace === 1 && depthBracket === 0 && depthParen === 0) entry += chunk
      continue
    }

    if (ch === '{') {
      depthBrace++
      if (depthBrace > 1 && depthBracket === 0 && depthParen === 0) entry += ch
      i++
      continue
    }
    if (ch === '}') {
      depthBrace--
      if (depthBrace === 0) {
        entries.push(entry)
        break
      }
      if (depthBracket === 0 && depthParen === 0) entry += ch
      i++
      continue
    }
    if (ch === '[') {
      depthBracket++
      if (depthBrace === 1) entry += ch
      i++
      continue
    }
    if (ch === ']') {
      if (depthBracket > 0) depthBracket--
      if (depthBrace === 1) entry += ch
      i++
      continue
    }
    if (ch === '(') {
      depthParen++
      if (depthBrace === 1) entry += ch
      i++
      continue
    }
    if (ch === ')') {
      if (depthParen > 0) depthParen--
      if (depthBrace === 1) entry += ch
      i++
      continue
    }

    if (ch === ',' && depthBrace === 1 && depthBracket === 0 && depthParen === 0) {
      entries.push(entry)
      entry = ''
      i++
      continue
    }

    if (depthBrace === 1 && depthBracket === 0 && depthParen === 0) {
      entry += ch
    }
    i++
  }

  if (depthBrace !== 0) return null

  const keys = []
  for (const raw of entries) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('...')) continue

    const quotedMatch = /^(['"`])((?:\\.|(?!\1).)+)\1\s*:/.exec(trimmed)
    if (quotedMatch) {
      keys.push(quotedMatch[2].replace(/\\(.)/g, '$1'))
      continue
    }

    const bareMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*:/.exec(trimmed)
    if (bareMatch) {
      keys.push(bareMatch[1])
      continue
    }

    if (allowShorthand) {
      const shorthandMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed)
      if (shorthandMatch) {
        keys.push(shorthandMatch[1])
      }
    }
  }

  return keys
}

function unescapeDoubleQuotedJson(text) {
  return text.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
}

function findMatchingBraceEnd(text, openBraceIdx) {
  let depth = 1
  let i = openBraceIdx + 1
  while (i < text.length && depth > 0) {
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i++
      while (i < text.length) {
        const c = text[i]
        if (c === '\\' && i + 1 < text.length) {
          i += 2
          continue
        }
        i++
        if (c === q) break
      }
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') depth--
    i++
  }
  return depth === 0 ? i : -1
}

function isRedirectedToFile(lineAfter) {
  // Ignore lines that redirect stdout (unnumbered > or 1>) to a file, while keeping 2>/dev/null and >&1.
  return /(?:^|[\s'"])(?:1)?>(?!>?\s*&[12]\b)\s*\S/.test(lineAfter)
}

function matchQuotedPayload(match) {
  if (match[1] !== undefined) return { raw: match[1], doubleQuoted: true }
  if (match[2] !== undefined) return { raw: match[2], doubleQuoted: false }
  return { raw: match[3] || '', doubleQuoted: false }
}

function collectStdoutTopLevelKeys(code, lang) {
  const keys = new Set()
  const emittedVars = new Set()
  const allowShorthand = lang === 'js'

  const recordKeysFromBrace = (text, openBraceIdx, shorthand) => {
    const extracted = extractTopLevelKeysFromBrace(text, openBraceIdx, shorthand)
    if (!extracted) return
    for (const k of extracted) keys.add(k)
  }

  // 1. Direct JSON.stringify({ ... }) / json.dumps({ ... }) inside stdout calls.
  const directSerializerRe =
    /(?:console\.log|process\.stdout\.write|sys\.stdout\.write|print)\s*\(\s*(?:JSON\.stringify|json\.dumps)\s*\(\s*\{/g
  let m
  while ((m = directSerializerRe.exec(code)) !== null) {
    const braceIdx = m.index + m[0].length - 1
    recordKeysFromBrace(code, braceIdx, allowShorthand)
  }

  // 2. Variable references passed to stdout serializers.
  const varSerializerRe =
    /(?:console\.log|process\.stdout\.write|sys\.stdout\.write|print)\s*\(\s*(?:JSON\.stringify|json\.dumps)\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/g
  while ((m = varSerializerRe.exec(code)) !== null) {
    emittedVars.add(m[1])
  }

  for (const varName of emittedVars) {
    const esc = varName.replace(/\$/g, '\\$')
    const assignRe = new RegExp(`(?:^|[\\n;])\\s*(?:(?:const|let|var)\\s+)?${esc}\\s*=\\s*\\{`, 'g')
    while ((m = assignRe.exec(code)) !== null) {
      const braceIdx = m.index + m[0].length - 1
      recordKeysFromBrace(code, braceIdx, allowShorthand)
    }
    const dotAssignRe = new RegExp(`\\b${esc}\\.([A-Za-z_$][A-Za-z0-9_$]*)\\s*=`, 'g')
    while ((m = dotAssignRe.exec(code)) !== null) {
      keys.add(m[1])
    }
    const bracketAssignRe = new RegExp(`\\b${esc}\\[\\s*(['"])([^'"]+)\\1\\s*\\]\\s*=`, 'g')
    while ((m = bracketAssignRe.exec(code)) !== null) {
      keys.add(m[2])
    }
  }

  // 3. Direct quoted JSON strings in stdout calls (JS / Python).
  const directStringRe =
    /(?:console\.log|process\.stdout\.write|sys\.stdout\.write|print)\s*\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/g
  while ((m = directStringRe.exec(code)) !== null) {
    const { raw, doubleQuoted } = matchQuotedPayload(m)
    const candidate = doubleQuoted ? unescapeDoubleQuotedJson(raw) : raw
    const braceIdx = candidate.indexOf('{')
    if (braceIdx >= 0) {
      recordKeysFromBrace(candidate, braceIdx, false)
    }
  }

  // 4. Shell echo / printf / jq -n / heredoc JSON outputs.
  const shellJsonRe =
    /(?:^|[\n;|&])\s*(?:echo|printf)\s+(?:-[a-zA-Z]+\s+)*(?:"((?:\\.|[^"\\])*)"|'([^']*)')/g
  while ((m = shellJsonRe.exec(code)) !== null) {
    const lineEnd = code.indexOf('\n', m.index + m[0].length)
    const after = code.slice(m.index + m[0].length, lineEnd === -1 ? code.length : lineEnd)
    if (isRedirectedToFile(after)) continue
    const doubleQuoted = m[1] !== undefined
    const raw = doubleQuoted ? m[1] : m[2]
    const content = doubleQuoted ? unescapeDoubleQuotedJson(raw) : raw
    const braceIdx = content.indexOf('{')
    if (braceIdx >= 0) {
      recordKeysFromBrace(content, braceIdx, false)
    }
  }

  const jqJsonRe = /\bjq\b[^\n]*?-n[^\n]*?(?:"((?:\\.|[^"\\])*)"|'([^']*)')/g
  while ((m = jqJsonRe.exec(code)) !== null) {
    const lineEnd = code.indexOf('\n', m.index + m[0].length)
    const after = code.slice(m.index + m[0].length, lineEnd === -1 ? code.length : lineEnd)
    if (isRedirectedToFile(after)) continue
    const doubleQuoted = m[1] !== undefined
    const raw = doubleQuoted ? m[1] : m[2]
    const content = doubleQuoted ? unescapeDoubleQuotedJson(raw) : raw
    const braceIdx = content.indexOf('{')
    if (braceIdx >= 0) {
      recordKeysFromBrace(content, braceIdx, false)
    }
  }

  const heredocRe = /\bcat\s+<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?([^\n]*)\n([\s\S]*?)\n\1\b/g
  while ((m = heredocRe.exec(code)) !== null) {
    if (isRedirectedToFile(m[2])) continue
    const body = m[3]
    const braceIdx = body.indexOf('{')
    if (braceIdx >= 0) {
      const endIdx = findMatchingBraceEnd(body, braceIdx)
      if (endIdx > braceIdx) {
        recordKeysFromBrace(body.slice(braceIdx, endIdx), 0, false)
      }
    }
  }

  return keys
}

function collectKnownInvalidObjectKeys(code) {
  const found = new Set()
  const keyNames = [...KNOWN_INVALID_OUTPUT_KEYS.keys()]
  const alternation = keyNames.join('|')
  const keyRe = new RegExp(
    `(?:[{,]\\s*)(?:['"\`]|\\\\")?(${alternation})(?:['"\`]|\\\\")?\\s*:`,
    'g',
  )
  let m
  while ((m = keyRe.exec(code)) !== null) {
    found.add(m[1])
  }
  return found
}

function hasPreInvocationDebounce(code) {
  if (/\binvocationNum\b/.test(code)) return true
  if (STATE_DEBOUNCE_RE.test(code) || STATE_FILENAME_RE.test(code)) return true
  if (
    /\bartifactDirectoryPath\b/.test(code) &&
    /\bscratch\b/.test(code) &&
    /\b(?:state|cache|seen|stamp|marker|json)\b/i.test(code)
  ) {
    return true
  }
  return false
}

function emitsStopContinue(code) {
  return STOP_DECISION_CONTINUE_RE.test(code) || STOP_OUTPUT_CONTINUE_RE.test(code)
}

function validateMatcher(matcher, locationLabel, hooksFile, findings) {
  if (typeof matcher !== 'string') {
    addFinding(
      findings,
      'HK004',
      hooksFile,
      `${locationLabel}: "matcher" must be a string regex (got ${matcher === null ? 'null' : typeof matcher}).`,
    )
    return
  }
  // Per Antigravity hooks.md, "" and "*" are wildcard match-all shorthands.
  if (matcher === '' || matcher === '*') return
  try {
    new RegExp(matcher)
  } catch (err) {
    addFinding(
      findings,
      'HK004',
      hooksFile,
      `${locationLabel}: invalid "matcher" regular expression ${JSON.stringify(matcher)} (${err.message}).`,
    )
  }
}

function validateHandlerObject({
  handler,
  hookName,
  eventName,
  locationLabel,
  hooksFile,
  baseDir,
  homeDir,
  scanScripts,
  scriptEvents,
  findings,
}) {
  if (!isPlainObject(handler)) {
    addFinding(
      findings,
      'HK003',
      hooksFile,
      `${locationLabel}: hook handler must be an object with a required "command" string.`,
    )
    return false
  }

  let validCommand = false

  if (handler.type !== undefined) {
    if (typeof handler.type !== 'string' || !VALID_HANDLER_TYPE_SET.has(handler.type)) {
      addFinding(
        findings,
        'HK003',
        hooksFile,
        `${locationLabel}: unsupported handler "type" ${JSON.stringify(handler.type)} (only "command" is supported).`,
      )
    }
  }

  if (typeof handler.command !== 'string' || handler.command.trim().length === 0) {
    addFinding(
      findings,
      'HK003',
      hooksFile,
      `${locationLabel}: handler is missing a required non-empty "command" string.`,
    )
  } else {
    validCommand = true
  }

  if (handler.timeout !== undefined) {
    if (!Number.isInteger(handler.timeout) || handler.timeout <= 0) {
      addFinding(
        findings,
        'HK003',
        hooksFile,
        `${locationLabel}: handler "timeout" must be a positive integer (seconds), got ${JSON.stringify(handler.timeout)}.`,
      )
    }
  }

  if (validCommand && scanScripts) {
    const refs = extractLocalScriptRefs(handler.command, baseDir, homeDir)
    for (const ref of refs) {
      const kind = inspectFile(ref.resolved)
      if (kind === 'missing') {
        if (ref.reportMissing) {
          addFinding(
            findings,
            'HK005',
            hooksFile,
            `${locationLabel} (${hookName}/${eventName}): referenced local script "${ref.raw}" does not exist on disk.`,
          )
        }
        continue
      }
      if (kind === 'not-file') {
        if (ref.reportMissing) {
          addFinding(
            findings,
            'HK005',
            hooksFile,
            `${locationLabel} (${hookName}/${eventName}): referenced local script "${ref.raw}" is not a regular file.`,
          )
        }
        continue
      }
      if (kind !== 'file') continue

      let entry = scriptEvents.get(ref.resolved)
      if (!entry) {
        entry = { events: new Set(), hooks: new Set() }
        scriptEvents.set(ref.resolved, entry)
      }
      entry.events.add(eventName)
      entry.hooks.add(hookName)
    }
  }

  return true
}

function scanReferencedScripts(scriptEvents, findings) {
  let scriptsScanned = 0

  for (const [scriptPath, meta] of scriptEvents.entries()) {
    let rawBuffer
    try {
      rawBuffer = readFileSync(scriptPath)
    } catch {
      continue
    }
    // Skip binary executables.
    if (rawBuffer.includes(0)) continue

    const source = rawBuffer.toString('utf8')
    const lang = detectLanguage(scriptPath, source)
    const code = stripComments(source, lang)
    scriptsScanned++

    if (meta.events.has('PreInvocation') && !hasPreInvocationDebounce(code)) {
      addFinding(
        findings,
        'HK006',
        scriptPath,
        'PreInvocation script does not check "invocationNum" or use state-file debouncing; a turn with 10 tool-call rounds invokes it 11 times.',
      )
    }

    if (meta.events.has('Stop') && emitsStopContinue(code) && !STOP_LOOP_GUARD_RE.test(code)) {
      addFinding(
        findings,
        'HK007',
        scriptPath,
        'Stop script emits "continue" without checking "continuationActive" or "executionNum" (infinite-loop risk).',
      )
    }

    const allowedKeys = new Set()
    for (const ev of meta.events) {
      const evKeys = VALID_OUTPUT_KEYS_BY_EVENT[ev] || []
      for (const k of evKeys) allowedKeys.add(k)
    }

    const reportedKeys = new Set()
    const knownBadKeys = collectKnownInvalidObjectKeys(code)
    for (const key of knownBadKeys) {
      if (reportedKeys.has(key)) continue
      reportedKeys.add(key)
      const hint = KNOWN_INVALID_OUTPUT_KEYS.get(key)
      addFinding(
        findings,
        'HK008',
        scriptPath,
        `Detected non-protojson or unsupported hook output key "${key}" (silent fail-open risk; expected ${hint}).`,
      )
    }

    const stdoutKeys = collectStdoutTopLevelKeys(code, lang)
    const eventList = [...meta.events].join(', ')
    for (const key of stdoutKeys) {
      if (allowedKeys.has(key) || reportedKeys.has(key)) continue
      reportedKeys.add(key)
      const knownHint = KNOWN_INVALID_OUTPUT_KEYS.get(key)
      const expected = allowedKeys.size > 0 ? [...allowedKeys].join(', ') : 'empty object {}'
      addFinding(
        findings,
        'HK008',
        scriptPath,
        knownHint
          ? `Detected non-protojson or unsupported top-level output key "${key}" for [${eventList}] (expected ${knownHint}).`
          : `Detected unknown top-level stdout key "${key}" for [${eventList}] (strict protojson fails open; allowed: ${expected}).`,
      )
    }
  }

  return scriptsScanned
}

function buildSummary(findings, hooksChecked, handlersChecked, scriptsScanned) {
  let errors = 0
  let warnings = 0
  const byRule = {}

  for (const f of findings) {
    if (f.severity === 'error') errors++
    else if (f.severity === 'warn') warnings++
    byRule[f.ruleId] = (byRule[f.ruleId] || 0) + 1
  }

  return {
    total: findings.length,
    errors,
    warnings,
    ok: errors === 0,
    hooksChecked,
    handlersChecked,
    scriptsScanned,
    byRule,
  }
}

export function lintHooksConfig(hooksJsonPath, options = {}) {
  const findings = []
  const fileLabel = String(hooksJsonPath || '')
  const resolvedHooksPath = path.resolve(fileLabel)
  const baseDir = options.baseDir ? path.resolve(options.baseDir) : path.dirname(resolvedHooksPath)
  const homeDir = options.homeDir || os.homedir()
  const scanScripts = options.scanScripts !== false

  let rawText
  if (typeof options.content === 'string') {
    rawText = options.content
  } else {
    try {
      rawText = readFileSync(resolvedHooksPath, 'utf8')
    } catch (err) {
      addFinding(
        findings,
        'HK001',
        fileLabel,
        `Failed to read hooks configuration file (${err.code || err.message}).`,
      )
      return { findings, summary: buildSummary(findings, 0, 0, 0) }
    }
  }

  let parsed
  try {
    parsed = parseJsonc(rawText)
  } catch (err) {
    addFinding(findings, 'HK001', fileLabel, `Invalid JSON syntax (${err.message}).`)
    return { findings, summary: buildSummary(findings, 0, 0, 0) }
  }

  if (!isPlainObject(parsed)) {
    addFinding(
      findings,
      'HK001',
      fileLabel,
      `Top-level hooks.json value must be a JSON object mapping hook names to specs (got ${parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed}).`,
    )
    return { findings, summary: buildSummary(findings, 0, 0, 0) }
  }

  const scriptEvents = new Map()
  let hooksChecked = 0
  let handlersChecked = 0

  for (const [hookName, spec] of Object.entries(parsed)) {
    hooksChecked++
    if (!isPlainObject(spec)) {
      addFinding(
        findings,
        'HK001',
        fileLabel,
        `Hook "${hookName}" spec must be a JSON object (got ${spec === null ? 'null' : Array.isArray(spec) ? 'array' : typeof spec}).`,
      )
      continue
    }

    for (const [field, value] of Object.entries(spec)) {
      if (field === 'enabled') {
        if (typeof value !== 'boolean') {
          addFinding(
            findings,
            'HK003',
            fileLabel,
            `Hook "${hookName}": "enabled" must be a boolean (got ${value === null ? 'null' : typeof value}).`,
          )
        }
        continue
      }

      if (!VALID_EVENT_SET.has(field)) {
        const canonical = EVENT_CANONICAL_BY_LOWER.get(field.toLowerCase())
        addFinding(
          findings,
          'HK003',
          fileLabel,
          canonical
            ? `Hook "${hookName}": unknown event/field "${field}" (did you mean "${canonical}"?).`
            : `Hook "${hookName}": unknown lifecycle event or field "${field}".`,
        )
        continue
      }

      const eventName = field

      if (GROUPED_EVENT_SET.has(eventName)) {
        if (!Array.isArray(value)) {
          addFinding(
            findings,
            'HK002',
            fileLabel,
            `${hookName}.${eventName}: expected an array of { matcher, hooks: [...] } group objects.`,
          )
          continue
        }

        value.forEach((group, groupIdx) => {
          const groupLabel = `${hookName}.${eventName}[${groupIdx}]`
          if (!isPlainObject(group)) {
            addFinding(
              findings,
              'HK002',
              fileLabel,
              `${groupLabel}: expected a { matcher, hooks: [...] } group object.`,
            )
            return
          }

          if (Object.hasOwn(group, 'command') && !Array.isArray(group.hooks)) {
            addFinding(
              findings,
              'HK002',
              fileLabel,
              `${groupLabel}: "${eventName}" requires { matcher, hooks: [...] } grouping rather than a flat handler object (silent deserialization failure).`,
            )
            return
          }

          if (!Array.isArray(group.hooks)) {
            addFinding(
              findings,
              'HK002',
              fileLabel,
              `${groupLabel}: "${eventName}" group object must contain a "hooks" array.`,
            )
            return
          }

          if (Object.hasOwn(group, 'command')) {
            addFinding(
              findings,
              'HK002',
              fileLabel,
              `${groupLabel}: "${eventName}" group object must not place "command" alongside "hooks"; move handlers inside "hooks".`,
            )
          }

          if (Object.hasOwn(group, 'matcher') && group.matcher !== undefined) {
            validateMatcher(group.matcher, groupLabel, fileLabel, findings)
          }

          group.hooks.forEach((handler, handlerIdx) => {
            handlersChecked++
            validateHandlerObject({
              handler,
              hookName,
              eventName,
              locationLabel: `${groupLabel}.hooks[${handlerIdx}]`,
              hooksFile: fileLabel,
              baseDir,
              homeDir,
              scanScripts,
              scriptEvents,
              findings,
            })
          })
        })
      } else if (FLAT_EVENT_SET.has(eventName)) {
        if (!Array.isArray(value)) {
          addFinding(
            findings,
            'HK002',
            fileLabel,
            `${hookName}.${eventName}: expected a flat array of handler objects.`,
          )
          continue
        }

        value.forEach((handler, handlerIdx) => {
          const handlerLabel = `${hookName}.${eventName}[${handlerIdx}]`
          if (!isPlainObject(handler)) {
            addFinding(
              findings,
              'HK002',
              fileLabel,
              `${handlerLabel}: expected a flat handler object.`,
            )
            return
          }

          if (Object.hasOwn(handler, 'matcher') || Object.hasOwn(handler, 'hooks')) {
            addFinding(
              findings,
              'HK002',
              fileLabel,
              `${handlerLabel}: "${eventName}" uses a flat handler list and must NOT wrap handlers in "matcher"/"hooks" (silent deserialization failure).`,
            )
            return
          }

          handlersChecked++
          validateHandlerObject({
            handler,
            hookName,
            eventName,
            locationLabel: handlerLabel,
            hooksFile: fileLabel,
            baseDir,
            homeDir,
            scanScripts,
            scriptEvents,
            findings,
          })
        })
      }
    }
  }

  const scriptsScanned = scanScripts ? scanReferencedScripts(scriptEvents, findings) : 0
  const summary = buildSummary(findings, hooksChecked, handlersChecked, scriptsScanned)

  return { findings, summary }
}
