// Zero-dependency static linter for Antigravity plugins, MCP configs, and JSON discovery manifests.
// Detects silent-drop traps documented in agy-customizations (plugins.md, mcp_servers.md, json_configs.md)
// and the plugin skill manifest specification (plugin/SKILL.md).

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

// Strict top-level allowlist from official plugin/SKILL.md (lines 297-336).
// Note: `keywords` is intentionally excluded because it is not in the official allowlist table;
// unknown top-level keys are silently discarded by the loader.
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

export const ALLOWED_LOGO_EXTENSIONS = Object.freeze([
  '.png',
  '.svg',
  '.jpg',
  '.jpeg',
  '.webp',
])

const ALLOWED_LOGO_EXT_SET = new Set(ALLOWED_LOGO_EXTENSIONS)

export const MAX_SUGGESTED_PROMPTS = 3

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

const NATIVE_PLUGIN_SUBDIR_MANIFESTS = Object.freeze([
  '.antigravity-plugin',
  '.gemini-plugin',
])

const GLOB_WILDCARD_RE = /[*?]/
const REGEX_META_RE = /[\[\](){}^$+|\\]/
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/
const SSE_PATH_RE = /(?:^|\/)sse\/?$/i

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toPosix(p) {
  return p.split(path.sep).join('/')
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

/**
 * Strip `//` and `/* *\/` comments from JSONC while keeping string literals intact
 * and replacing comment bytes (except `\r` and `\n`) with spaces so line/column offsets stay accurate.
 */
function stripJsoncCommentsKeepLines(source) {
  let out = ''
  let i = 0
  const len = source.length
  let inString = false

  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]

    if (inString) {
      out += ch
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1]
        i += 2
        continue
      }
      if (ch === '"') {
        inString = false
      }
      i += 1
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }

    if (ch === '/' && next === '/') {
      out += '  '
      i += 2
      while (i < len && source[i] !== '\n' && source[i] !== '\r') {
        out += ' '
        i += 1
      }
      continue
    }

    if (ch === '/' && next === '*') {
      out += '  '
      i += 2
      let closed = false
      while (i < len) {
        const c = source[i]
        const n = source[i + 1]
        if (c === '*' && n === '/') {
          out += '  '
          i += 2
          closed = true
          break
        }
        out += c === '\n' || c === '\r' ? c : ' '
        i += 1
      }
      if (!closed) {
        throw new SyntaxError('Unterminated block comment in JSONC')
      }
      continue
    }

    out += ch
    i += 1
  }

  return out
}

/**
 * Remove trailing commas before `}` or `]` outside strings, preserving line/column offsets.
 * Malformed sequences like `[,]` or `{,}` are left intact so JSON.parse rejects them.
 */
function stripTrailingCommasKeepLines(commentFree) {
  let out = ''
  let i = 0
  const len = commentFree.length
  let inString = false
  let lastNonWs = ''

  while (i < len) {
    const ch = commentFree[i]

    if (inString) {
      out += ch
      if (ch === '\\' && i + 1 < len) {
        out += commentFree[i + 1]
        i += 2
        continue
      }
      if (ch === '"') {
        inString = false
        lastNonWs = '"'
      }
      i += 1
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }

    if (ch === ',') {
      let j = i + 1
      while (j < len && (commentFree[j] === ' ' || commentFree[j] === '\t' || commentFree[j] === '\r' || commentFree[j] === '\n')) {
        j += 1
      }
      const follower = commentFree[j]
      if (
        (follower === '}' || follower === ']') &&
        lastNonWs !== '' &&
        lastNonWs !== ',' &&
        lastNonWs !== '{' &&
        lastNonWs !== '['
      ) {
        out += ' '
        i += 1
        continue
      }
    }

    out += ch
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      lastNonWs = ch
    }
    i += 1
  }

  return out
}

/**
 * Parse a JSONC string (BOM, line/block comments, and trailing commas supported).
 */
export function parseJsonc(rawText) {
  const withoutBom = String(rawText ?? '').replace(/^\uFEFF/, '')
  const stripped = stripJsoncCommentsKeepLines(withoutBom)
  const cleaned = stripTrailingCommasKeepLines(stripped)
  return JSON.parse(cleaned)
}

function sanitizeForPositionScan(rawText) {
  const withoutBom = String(rawText ?? '').replace(/^\uFEFF/, '')
  try {
    return stripJsoncCommentsKeepLines(withoutBom)
  } catch {
    return withoutBom
  }
}

function offsetToLineCol(text, offset) {
  let line = 1
  let lastNewline = -1
  const limit = Math.min(offset, text.length)
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === '\n') {
      line += 1
      lastNewline = i
    }
  }
  return { line, column: limit - lastNewline }
}

/**
 * Locate the 1-based line/column of a key at a given object nesting depth
 * (depth 1 = top-level object keys, depth 2 = immediate children like mcpServers entries).
 */
function findKeyPosition(rawText, targetKey, targetDepth = 1, parentKey = null) {
  const text = sanitizeForPositionScan(rawText)
  let i = 0
  let depth = 0
  let inString = false
  const containerKeys = []
  let pendingKey = null

  while (i < text.length) {
    const ch = text[i]

    if (inString) {
      if (ch === '\\' && i + 1 < text.length) {
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }

    if (ch === '"') {
      const start = i
      let val = ''
      i += 1
      while (i < text.length) {
        const sc = text[i]
        if (sc === '\\' && i + 1 < text.length) {
          val += sc + text[i + 1]
          i += 2
          continue
        }
        if (sc === '"') {
          i += 1
          break
        }
        val += sc
        i += 1
      }
      let j = i
      while (j < text.length && /\s/.test(text[j])) j += 1
      if (text[j] === ':') {
        let decoded = val
        try {
          decoded = JSON.parse(`"${val}"`)
        } catch {
          // keep raw slice
        }
        const activeParent = containerKeys[containerKeys.length - 1] ?? null
        if (
          depth === targetDepth &&
          decoded === targetKey &&
          (parentKey === null || activeParent === parentKey)
        ) {
          return offsetToLineCol(text, start)
        }
        pendingKey = decoded
      }
      continue
    }

    if (ch === '{') {
      containerKeys.push(pendingKey)
      pendingKey = null
      depth += 1
    } else if (ch === '}') {
      containerKeys.pop()
      pendingKey = null
      depth = Math.max(0, depth - 1)
    } else if (ch === ',') {
      pendingKey = null
    }

    i += 1
  }

  return { line: 1, column: 1 }
}

function findStringLiteralPosition(rawText, needle) {
  const text = sanitizeForPositionScan(rawText)
  const quoted = JSON.stringify(needle)
  const idx = text.indexOf(quoted)
  if (idx < 0) return { line: 1, column: 1 }
  return offsetToLineCol(text, idx)
}

function makeFinding(rootDir, { ruleId, severity, filePath, line = 1, column = 1, message }) {
  const absPath = path.resolve(filePath)
  const rel = path.relative(rootDir, absPath)
  const file = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? toPosix(rel) : toPosix(absPath)
  return {
    ruleId,
    severity,
    file,
    filePath: absPath,
    line,
    column,
    message,
  }
}

function isLegacySseUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    return SSE_PATH_RE.test(parsed.pathname)
  } catch {
    const withoutQuery = rawUrl.split(/[?#]/, 1)[0]
    return SSE_PATH_RE.test(withoutQuery)
  }
}

function discoverTargets(rootDir, maxDepth) {
  const pluginManifests = []
  const nativePluginDirs = new Map()
  const mcpConfigs = new Set()
  const jsonConfigs = new Set()
  const visitedDirs = new Set()

  const registerNativePlugin = (pluginDir, marker) => {
    const absDir = path.resolve(pluginDir)
    const canonical = safeRealpath(absDir)
    if (!nativePluginDirs.has(canonical)) {
      nativePluginDirs.set(canonical, {
        dir: absDir,
        canonical,
        markers: new Set(),
        manifest: null,
        manifestPath: null,
        manifestRaw: null,
      })
    }
    nativePluginDirs.get(canonical).markers.add(marker)
    return nativePluginDirs.get(canonical)
  }

  const walk = (dir, depth) => {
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
      let st
      try {
        st = lstatSync(fullPath)
      } catch {
        continue
      }

      if (st.isSymbolicLink()) {
        let realTarget
        let targetStat
        try {
          realTarget = realpathSync(fullPath)
          targetStat = statSync(realTarget)
        } catch {
          continue
        }
        if (!isInsideDir(safeRealpath(rootDir), realTarget)) {
          continue
        }
        if (targetStat.isDirectory() && !SKIP_DIRS.has(entry.name)) {
          walk(fullPath, depth + 1)
          continue
        }
        if (!targetStat.isFile()) continue
        if (entry.name === 'plugin.json') {
          const parentBase = path.basename(dir)
          if (parentBase === '.claude-plugin') continue
          const pluginRecord = registerNativePlugin(dir, 'plugin.json')
          pluginManifests.push({ filePath: realTarget, pluginRecord })
        } else if (entry.name === 'mcp_config.json') {
          mcpConfigs.push(realTarget)
        } else if (entry.name === 'skills.json' || entry.name === 'plugins.json') {
          jsonConfigs.push(realTarget)
        }
        continue
      }

      if (st.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (NATIVE_PLUGIN_SUBDIR_MANIFESTS.includes(entry.name)) {
          const nestedManifest = path.join(fullPath, 'plugin.json')
          if (safeIsFile(nestedManifest)) {
            const pluginRecord = registerNativePlugin(dir, `${entry.name}/plugin.json`)
            pluginManifests.push({ filePath: path.resolve(nestedManifest), pluginRecord })
          }
          continue
        }
        walk(fullPath, depth + 1)
        continue
      }

      if (!st.isFile()) continue

      if (entry.name === 'plugin.json') {
        const parentBase = path.basename(dir)
        // Skip Claude Code plugin manifests; those use extension staging on install.
        if (parentBase === '.claude-plugin') continue
        const pluginRecord = registerNativePlugin(dir, 'plugin.json')
        pluginManifests.push({ filePath: path.resolve(fullPath), pluginRecord })
      } else if (entry.name === 'mcp_config.json') {
        mcpConfigs.add(path.resolve(fullPath))
      } else if (entry.name === 'skills.json' || entry.name === 'plugins.json') {
        jsonConfigs.add(path.resolve(fullPath))
      }
    }
  }

  walk(rootDir, 0)

  return {
    pluginManifests,
    nativePluginDirs,
    mcpConfigs: [...mcpConfigs].sort(),
    jsonConfigs: [...jsonConfigs].sort(),
  }
}

function registerPluginsFromJsonConfigs(rootDir, jsonConfigs, nativePluginDirs) {
  for (const configPath of jsonConfigs) {
    if (path.basename(configPath) !== 'plugins.json') continue
    let parsed
    try {
      parsed = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      continue
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.entries)) continue

    const configDir = path.dirname(configPath)
    for (const entry of parsed.entries) {
      if (!isPlainObject(entry) || typeof entry.path !== 'string') continue
      const rawEntryPath = entry.path.trim()
      if (!rawEntryPath || rawEntryPath.startsWith('~/') || path.isAbsolute(rawEntryPath)) continue

      let resolved = path.resolve(configDir, rawEntryPath)
      if (!safeIsDir(resolved)) {
        resolved = path.resolve(rootDir, rawEntryPath)
      }
      if (!safeIsDir(resolved) || !isInsideDir(rootDir, resolved)) continue

      let children
      try {
        children = readdirSync(resolved, { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of children) {
        if (!child.isDirectory() || SKIP_DIRS.has(child.name)) continue
        const childDir = path.join(resolved, child.name)
        const hasClaudeManifest = safeIsFile(path.join(childDir, '.claude-plugin', 'plugin.json'))
        const hasGeminiExt = safeIsFile(path.join(childDir, 'gemini-extension.json'))
        const hasNativeMarker =
          safeIsFile(path.join(childDir, 'plugin.json')) ||
          safeIsFile(path.join(childDir, '.antigravity-plugin', 'plugin.json')) ||
          safeIsFile(path.join(childDir, '.gemini-plugin', 'plugin.json'))
        if (!hasNativeMarker && (hasClaudeManifest || hasGeminiExt)) continue
        if (hasNativeMarker || safeIsFile(path.join(childDir, 'hooks', 'hooks.json'))) {
          const canonical = safeRealpath(childDir)
          if (!nativePluginDirs.has(canonical)) {
            nativePluginDirs.set(canonical, {
              dir: path.resolve(childDir),
              canonical,
              markers: new Set(['plugins.json']),
              manifest: null,
              manifestPath: null,
              manifestRaw: null,
            })
          } else {
            nativePluginDirs.get(canonical).markers.add('plugins.json')
          }
        }
      }
    }
  }
}

function lintPluginManifest(rootDir, entry, findings) {
  const { filePath, pluginRecord } = entry
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'PL001',
        severity: 'error',
        filePath,
        message: `Failed to read plugin manifest: ${err?.message || err}`,
      }),
    )
    return
  }

  let parsed
  try {
    parsed = parseJsonc(raw)
  } catch (err) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'PL001',
        severity: 'error',
        filePath,
        message: `Invalid JSONC in plugin manifest: ${err?.message || err}`,
      }),
    )
    return
  }

  if (!isPlainObject(parsed)) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'PL001',
        severity: 'error',
        filePath,
        message: 'plugin.json root value must be a JSON object',
      }),
    )
    return
  }

  if (pluginRecord.manifest === null || path.basename(path.dirname(filePath)) !== '.antigravity-plugin') {
    pluginRecord.manifest = parsed
    pluginRecord.manifestPath = filePath
    pluginRecord.manifestRaw = raw
  }

  // PL001: unknown top-level fields are silently discarded by the loader.
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_PLUGIN_KEY_SET.has(key)) {
      const pos = findKeyPosition(raw, key, 1)
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'PL001',
          severity: 'error',
          filePath,
          line: pos.line,
          column: pos.column,
          message: `Unknown top-level field "${key}" in plugin.json will be silently discarded by the loader; allowed fields: ${ALLOWED_PLUGIN_TOP_LEVEL_KEYS.join(', ')}`,
        }),
      )
    }
  }

  // PL003: logo validation (silent rejection leaves icon blank).
  if (Object.prototype.hasOwnProperty.call(parsed, 'logo') && parsed.logo !== undefined) {
    const pos = findKeyPosition(raw, 'logo', 1)
    if (typeof parsed.logo !== 'string' || parsed.logo.trim().length === 0) {
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'PL003',
          severity: 'warn',
          filePath,
          line: pos.line,
          column: pos.column,
          message: 'plugin.json "logo" must be a non-empty relative file path; invalid values are silently rejected',
        }),
      )
    } else {
      const logo = parsed.logo.trim()
      const isUrl = /^https?:\/\//i.test(logo) || (!WINDOWS_ABS_RE.test(logo) && URL_SCHEME_RE.test(logo))
      const isAbs =
        path.isAbsolute(logo) ||
        logo.startsWith('/') ||
        logo.startsWith('\\') ||
        logo.startsWith('~/') ||
        WINDOWS_ABS_RE.test(logo)
      if (isUrl) {
        findings.push(
          makeFinding(rootDir, {
            ruleId: 'PL003',
            severity: 'warn',
            filePath,
            line: pos.line,
            column: pos.column,
            message: `plugin.json "logo" ("${logo}") must be a relative local file path; URLs are silently rejected and render no icon`,
          }),
        )
      } else if (isAbs) {
        findings.push(
          makeFinding(rootDir, {
            ruleId: 'PL003',
            severity: 'warn',
            filePath,
            line: pos.line,
            column: pos.column,
            message: `plugin.json "logo" ("${logo}") must be relative to the plugin directory; absolute paths are silently rejected`,
          }),
        )
      } else {
        const ext = path.extname(logo).toLowerCase()
        const resolvedLogo = path.resolve(pluginRecord.dir, logo)
        if (!isInsideDir(pluginRecord.dir, resolvedLogo)) {
          findings.push(
            makeFinding(rootDir, {
              ruleId: 'PL003',
              severity: 'warn',
              filePath,
              line: pos.line,
              column: pos.column,
              message: `plugin.json "logo" ("${logo}") escapes the plugin directory and will be silently rejected`,
            }),
          )
        } else if (!ALLOWED_LOGO_EXT_SET.has(ext)) {
          findings.push(
            makeFinding(rootDir, {
              ruleId: 'PL003',
              severity: 'warn',
              filePath,
              line: pos.line,
              column: pos.column,
              message: `plugin.json "logo" ("${logo}") has unsupported extension "${ext || '(none)'}"; allowed: ${ALLOWED_LOGO_EXTENSIONS.join(', ')}`,
            }),
          )
        } else if (!safeIsFile(resolvedLogo)) {
          findings.push(
            makeFinding(rootDir, {
              ruleId: 'PL003',
              severity: 'warn',
              filePath,
              line: pos.line,
              column: pos.column,
              message: `plugin.json "logo" points to missing file "${logo}" and will render no icon`,
            }),
          )
        }
      }
    }
  }

  // PL003: suggestedPrompts limit (empty strings are skipped; entries beyond 3 are silently ignored).
  if (
    Object.prototype.hasOwnProperty.call(parsed, 'suggestedPrompts') &&
    parsed.suggestedPrompts !== undefined
  ) {
    const pos = findKeyPosition(raw, 'suggestedPrompts', 1)
    if (!Array.isArray(parsed.suggestedPrompts)) {
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'PL003',
          severity: 'warn',
          filePath,
          line: pos.line,
          column: pos.column,
          message: 'plugin.json "suggestedPrompts" must be an array of up to 3 prompt strings',
        }),
      )
    } else {
      const nonEmpty = parsed.suggestedPrompts.filter(
        (item) => typeof item === 'string' && item.trim().length > 0,
      )
      if (nonEmpty.length > MAX_SUGGESTED_PROMPTS) {
        findings.push(
          makeFinding(rootDir, {
            ruleId: 'PL003',
            severity: 'warn',
            filePath,
            line: pos.line,
            column: pos.column,
            message: `plugin.json "suggestedPrompts" has ${nonEmpty.length} non-empty prompts; entries beyond ${MAX_SUGGESTED_PROMPTS} are silently ignored`,
          }),
        )
      }
    }
  }
}

function lintPluginHooks(rootDir, nativePluginDirs, findings) {
  const plugins = [...nativePluginDirs.values()].sort((a, b) => a.dir.localeCompare(b.dir))
  for (const plugin of plugins) {
    const nestedHooks = path.join(plugin.dir, 'hooks', 'hooks.json')
    const rootHooks = path.join(plugin.dir, 'hooks.json')
    if (safeIsFile(nestedHooks) && !safeIsFile(rootHooks)) {
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'PL002',
          severity: 'error',
          filePath: nestedHooks,
          message:
            'Native plugins do not run extension staging, so hooks/hooks.json is completely ignored; move hooks configuration to <plugin_dir>/hooks.json',
        }),
      )
    }
  }
}

function lintPluginCollisions(rootDir, nativePluginDirs, findings) {
  const plugins = [...nativePluginDirs.values()].sort((a, b) =>
    toPosix(a.dir).localeCompare(toPosix(b.dir)),
  )
  const seenNames = new Map()

  for (const plugin of plugins) {
    // Skip plugins whose manifest failed to parse (already reported via PL001).
    if (plugin.manifest === null && plugin.manifestPath !== null) continue
    const explicitName =
      plugin.manifest && typeof plugin.manifest.name === 'string' && plugin.manifest.name.trim()
        ? plugin.manifest.name.trim()
        : null
    const effectiveName = explicitName || path.basename(plugin.dir)
    const reportFile = plugin.manifestPath || path.join(plugin.dir, 'plugin.json')

    if (seenNames.has(effectiveName)) {
      const winner = seenNames.get(effectiveName)
      const winnerRel = path.relative(rootDir, winner.dir)
      const winnerLabel =
        winnerRel && !winnerRel.startsWith('..') && !path.isAbsolute(winnerRel)
          ? toPosix(winnerRel)
          : toPosix(winner.dir)
      const pos =
        plugin.manifestRaw && explicitName
          ? findKeyPosition(plugin.manifestRaw, 'name', 1)
          : { line: 1, column: 1 }
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'PL004',
          severity: 'error',
          filePath: reportFile,
          line: pos.line,
          column: pos.column,
          message: `Plugin name "${effectiveName}" collides with "${winnerLabel}"; plugin names share one global namespace and the later-discovered plugin is silently dropped`,
        }),
      )
    } else {
      seenNames.set(effectiveName, plugin)
    }
  }
}

function lintMcpConfig(rootDir, filePath, findings) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'MC001',
        severity: 'error',
        filePath,
        message: `Failed to read mcp_config.json: ${err?.message || err}`,
      }),
    )
    return
  }

  let parsed
  try {
    parsed = parseJsonc(raw)
  } catch (err) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'MC001',
        severity: 'error',
        filePath,
        message: `Invalid JSON in mcp_config.json: ${err?.message || err}`,
      }),
    )
    return
  }

  if (!isPlainObject(parsed)) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'MC001',
        severity: 'error',
        filePath,
        message: 'mcp_config.json root value must be a JSON object',
      }),
    )
    return
  }

  if (parsed.mcpServers === undefined) return
  if (!isPlainObject(parsed.mcpServers)) {
    const pos = findKeyPosition(raw, 'mcpServers', 1)
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'MC001',
        severity: 'error',
        filePath,
        line: pos.line,
        column: pos.column,
        message: 'mcp_config.json "mcpServers" must be an object mapping server names to configurations',
      }),
    )
    return
  }

  for (const [serverName, cfg] of Object.entries(parsed.mcpServers)) {
    const serverPos = findKeyPosition(raw, serverName, 2, 'mcpServers')
    if (!isPlainObject(cfg)) {
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'MC001',
          severity: 'error',
          filePath,
          line: serverPos.line,
          column: serverPos.column,
          message: `MCP server "${serverName}" configuration must be a JSON object`,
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
        makeFinding(rootDir, {
          ruleId: 'MC001',
          severity: 'error',
          filePath,
          line: serverPos.line,
          column: serverPos.column,
          message: `MCP server "${serverName}" must define either "command" (Stdio) or "url"/"serverUrl" (Streamable HTTP)`,
        }),
      )
      continue
    }

    if (hasUrl && isLegacySseUrl(rawUrl)) {
      const urlPos = findKeyPosition(raw, urlField, 3, serverName)
      const line = urlPos.line > 1 || urlPos.column > 1 ? urlPos.line : serverPos.line
      const column = urlPos.line > 1 || urlPos.column > 1 ? urlPos.column : serverPos.column
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'MC001',
          severity: 'error',
          filePath,
          line,
          column,
          message: `MCP server "${serverName}" uses unsupported legacy HTTP+SSE endpoint "${rawUrl}"; switch to the Streamable HTTP "/mcp" endpoint or wrap it with a stdio bridge such as "mcp-remote"`,
        }),
      )
    }
  }
}

function checkFilterPatterns(rootDir, filePath, raw, patterns, { section, field }, findings) {
  if (!Array.isArray(patterns)) return
  const isEntriesIncludeOnly = section === 'entries' && field === 'include_only'

  for (const item of patterns) {
    if (typeof item !== 'string') {
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'JS001',
          severity: 'error',
          filePath,
          message: `${section}.${field} must contain only string literal entries`,
        }),
      )
      continue
    }

    const pos = findStringLiteralPosition(raw, item)

    if (isEntriesIncludeOnly && (item.startsWith('/') || item.includes('..'))) {
      const reason = item.startsWith('/') ? 'starts with "/"' : 'contains ".."'
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'JS001',
          severity: 'error',
          filePath,
          line: pos.line,
          column: pos.column,
          message: `entries[].include_only pattern "${item}" ${reason} and will be silently ignored; use a literal item name or relative subpath without leading "/" or ".."`,
        }),
      )
    }

    if (GLOB_WILDCARD_RE.test(item)) {
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'JS001',
          severity: 'error',
          filePath,
          line: pos.line,
          column: pos.column,
          message: `${section}.${field} pattern "${item}" contains wildcard ("*" or "?"); only literal string matching is supported so wildcards silently match nothing`,
        }),
      )
    } else if (REGEX_META_RE.test(item)) {
      findings.push(
        makeFinding(rootDir, {
          ruleId: 'JS001',
          severity: 'warn',
          filePath,
          line: pos.line,
          column: pos.column,
          message: `${section}.${field} pattern "${item}" contains regex metacharacters; only literal string matching is supported and regex syntax will not match as expected`,
        }),
      )
    }
  }
}

function lintJsonConfig(rootDir, filePath, findings) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'JS001',
        severity: 'error',
        filePath,
        message: `Failed to read ${path.basename(filePath)}: ${err?.message || err}`,
      }),
    )
    return
  }

  let parsed
  try {
    parsed = parseJsonc(raw)
  } catch (err) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'JS001',
        severity: 'error',
        filePath,
        message: `Invalid JSON in ${path.basename(filePath)}: ${err?.message || err}`,
      }),
    )
    return
  }

  if (!isPlainObject(parsed)) {
    findings.push(
      makeFinding(rootDir, {
        ruleId: 'JS001',
        severity: 'error',
        filePath,
        message: `${path.basename(filePath)} root value must be a JSON object`,
      }),
    )
    return
  }

  for (const field of ['include_only', 'exclude']) {
    if (parsed[field] !== undefined) {
      checkFilterPatterns(rootDir, filePath, raw, parsed[field], { section: 'top-level', field }, findings)
    }
  }

  for (const section of ['entries', 'inherits']) {
    if (!Array.isArray(parsed[section])) continue
    for (const item of parsed[section]) {
      if (!isPlainObject(item)) continue
      if (item.include_only !== undefined) {
        checkFilterPatterns(rootDir, filePath, raw, item.include_only, { section, field: 'include_only' }, findings)
      }
      if (item.exclude !== undefined) {
        checkFilterPatterns(rootDir, filePath, raw, item.exclude, { section, field: 'exclude' }, findings)
      }
    }
  }
}

/**
 * Lint Antigravity plugin manifests, plugin hooks placement, MCP configs,
 * and skills.json / plugins.json discovery configs under `targetDir`.
 *
 * @param {string} targetDir Directory to scan recursively.
 * @param {{ strict?: boolean, maxDepth?: number }} [options]
 */
export function lintPluginAndMcp(targetDir, options = {}) {
  const rootDir = path.resolve(String(targetDir))
  const strict = Boolean(options.strict)
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 6
  const findings = []

  if (!safeIsDir(rootDir)) {
    return {
      findings: [
        makeFinding(rootDir, {
          ruleId: 'PL001',
          severity: 'error',
          filePath: rootDir,
          message: `Target directory does not exist or is not a directory: ${rootDir}`,
        }),
      ],
      counts: { error: 1, warn: 0, info: 0, total: 1 },
      scanned: { plugins: 0, pluginManifests: 0, mcpConfigs: 0, jsonConfigs: 0 },
      strict,
      ok: false,
      exitCode: 1,
    }
  }

  const discovered = discoverTargets(rootDir, maxDepth)
  registerPluginsFromJsonConfigs(rootDir, discovered.jsonConfigs, discovered.nativePluginDirs)

  for (const entry of discovered.pluginManifests) {
    lintPluginManifest(rootDir, entry, findings)
  }
  lintPluginHooks(rootDir, discovered.nativePluginDirs, findings)
  lintPluginCollisions(rootDir, discovered.nativePluginDirs, findings)

  for (const mcpPath of discovered.mcpConfigs) {
    lintMcpConfig(rootDir, mcpPath, findings)
  }
  for (const jsonCfgPath of discovered.jsonConfigs) {
    lintJsonConfig(rootDir, jsonCfgPath, findings)
  }

  let error = 0
  let warn = 0
  let info = 0
  for (const f of findings) {
    if (f.severity === 'error') error += 1
    else if (f.severity === 'warn') warn += 1
    else info += 1
  }

  const ok = error === 0 && (!strict || warn === 0)
  return {
    findings,
    counts: {
      error,
      warn,
      info,
      total: findings.length,
    },
    scanned: {
      plugins: discovered.nativePluginDirs.size,
      pluginManifests: discovered.pluginManifests.length,
      mcpConfigs: discovered.mcpConfigs.length,
      jsonConfigs: discovered.jsonConfigs.length,
    },
    strict,
    ok,
    exitCode: ok ? 0 : 1,
  }
}
