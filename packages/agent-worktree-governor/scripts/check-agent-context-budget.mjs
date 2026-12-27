#!/usr/bin/env node
/**
 * 自动加载 Agent 指令与规则体积预算棘轮门禁。
 *
 * 测量口径与根 AGENTS.md / scripts/measure-bloat.ps1 完全一致：
 *   UTF-8 去除 CR (\r) 后的精确字节数（跨 Windows/Linux 一致）。
 *
 * 用法：
 *   node scripts/check-agent-context-budget.mjs                 # 校验全仓预算与单调递减棘轮
 *   node scripts/check-agent-context-budget.mjs --report        # 打印超标瘦身靶单（Markdown 表）
 *   node scripts/check-agent-context-budget.mjs --tighten-baseline  # 仅允许收紧或移除已达标条目
 *   node scripts/check-agent-context-budget.mjs --self-test     # 运行内置正反例自测
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(__dirname, '..')
export const DEFAULT_BASELINE_PATH = join(__dirname, 'agent-context-budget-baseline.json')

export const DEFAULT_CAPS = Object.freeze({
  root: 18432, // AGENTS.md & web-react/AGENTS.md（18 KB 硬顶）
  layer: 16384, // src/CLAUDE.md & weapp-taro/CLAUDE.md（16 KB 目标）
  domain: 12288, // 业务域 CLAUDE.md（12 KB 目标）
  rule: 10240, // .claude/rules/*.md（10 KB 目标）
})

export const DEFAULT_RULE_POOL_CAPS = Object.freeze({
  maxFiles: 24, // 全局规则文件数硬顶（防无限新建 rules/*.md 绕过单文件上限）
  maxTotalBytes: 122880, // 全局规则池总字节硬顶（120 KB）
  warnRatio: 0.8, // 80% 预警水位：进入零净增长模式（写一压/删一）
  criticalRatio: 0.95, // 95% 高危水位：写入前强制先瘦身外迁至 docs/ 或单测
})

export const DEFAULT_TOTAL_BUDGET_CAPS = Object.freeze({
  maxTotalBytes: 256000, // 全口径自动加载规范（root + layer + domain + rule）总字节硬顶（250 KiB）
  warnRatio: 0.9,
})

export const DEFAULT_ANTIGRAVITY_CAPS = Object.freeze({
  fileHardCapBytes: 24000, // 单规则文件硬截断线：精确十进制 24,000 Bytes（非 24,576），展开 @[label](path) 后按行边界截断
  rulesBudgetTokens: 20000, // 常驻/全局规则池 defaultRulesBudget：20,000 Tokens（超额静默降级为路径指针）
  warnRatio: 0.75, // 15,000 Tokens 预警水位（warn）
  demoteRiskRatio: 0.9, // 18,000 Tokens 高危降级水位（demote_risk）
  asciiCharsPerToken: 4, // 确定性零依赖估算：ASCII 约 4 chars/token
  nonAsciiTokensPerChar: 1.0, // 保守 CJK/非 ASCII 估算（1 char ≈ 1 token，避免中文低估静默降级）
})

const ANTIGRAVITY_ESTIMATE_METHOD = 'heuristic_cjk_aware_v1'
const MAX_INCLUDE_DEPTH = 16
const MAX_TOTAL_INCLUDES = 128
const MAX_EFFECTIVE_BYTES = 1024 * 1024
const KNOWN_RULE_TRIGGERS = new Set(['always_on', 'model_decision', 'glob', 'manual'])

// 存量超标文件如果瘦身超过该值却未同步收紧基线，则报错防止基线变松弛。
export const DEFAULT_TIGHTEN_SLACK_BYTES = 512

function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function cleanGitEnv() {
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_COMMON_DIR
  delete env.GIT_INDEX_FILE
  delete env.GIT_OBJECT_DIRECTORY
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  return env
}

export function stripCrUtf8Bytes(text) {
  return Buffer.byteLength(normalizeLf(text), 'utf8')
}

function normalizeRelPath(relPath) {
  return String(relPath ?? '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
}

function isExternalOrAbsoluteTarget(target) {
  return (
    isAbsolute(target) ||
    /^[A-Za-z]:/.test(target) ||
    /^\\\\/.test(target) ||
    /^\/\//.test(target) ||
    /^\\/.test(target) ||
    /^~(?:[\\/]|$)/.test(target)
  )
}

export function classifyAutoLoadedFile(relPath) {
  const normalized = normalizeRelPath(relPath)
  if (normalized === 'CLAUDE.md' || normalized === 'web-react/CLAUDE.md') {
    return null
  }
  if (normalized === 'AGENTS.md' || normalized === 'web-react/AGENTS.md' || /^\.agents\/(AGENTS|GEMINI)\.md$/.test(normalized)) {
    return 'root'
  }
  if (normalized === 'src/CLAUDE.md' || normalized === 'weapp-taro/CLAUDE.md') {
    return 'layer'
  }
  if (/^\.claude\/rules\/.+\.md$/.test(normalized)) {
    return 'rule'
  }
  if (/\/(CLAUDE|AGENTS)\.md$/.test(normalized)) {
    return 'domain'
  }
  return null
}

function inspectFileEntry(absPath) {
  let lst
  try {
    lst = lstatSync(absPath)
  } catch (err) {
    if (err && err.code === 'ELOOP') return { kind: 'eloop' }
    if (err && err.code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'error', error: err }
  }
  if (lst.isSymbolicLink()) {
    try {
      const st = statSync(absPath)
      if (st.isFile()) return { kind: 'symlink_file' }
      if (st.isDirectory()) return { kind: 'symlink_dir' }
      return { kind: 'other' }
    } catch (err) {
      if (err && err.code === 'ELOOP') return { kind: 'eloop' }
      if (err && err.code === 'ENOENT') return { kind: 'dangling_symlink' }
      return { kind: 'error', error: err }
    }
  }
  if (lst.isFile()) return { kind: 'file' }
  if (lst.isDirectory()) return { kind: 'dir' }
  return { kind: 'other' }
}

function isRegularFile(absPath) {
  const info = inspectFileEntry(absPath)
  return info.kind === 'file' || info.kind === 'symlink_file'
}

function resolveRealRoot(repoRoot) {
  const fallback = resolve(repoRoot)
  try {
    return { ok: true, realRoot: realpathSync(fallback) }
  } catch (err) {
    if (err && err.code === 'ELOOP') return { ok: false, realRoot: fallback, reason: 'eloop' }
    if (err && err.code === 'ENOENT') return { ok: false, realRoot: fallback, reason: 'missing' }
    return { ok: false, realRoot: fallback, reason: 'error' }
  }
}

function resolveRealContainedFile(absPath, resolvedRoot) {
  const info = inspectFileEntry(absPath)
  if (info.kind === 'eloop') return { ok: false, reason: 'eloop' }
  if (info.kind === 'missing' || info.kind === 'dangling_symlink') return { ok: false, reason: 'missing' }
  if (info.kind !== 'file' && info.kind !== 'symlink_file') return { ok: false, reason: 'not_file' }
  let realPath
  try {
    realPath = realpathSync(absPath)
  } catch (err) {
    if (err && err.code === 'ELOOP') return { ok: false, reason: 'eloop' }
    return { ok: false, reason: 'missing' }
  }
  if (!isPathInsideRoot(realPath, resolvedRoot)) return { ok: false, reason: 'out_of_repo' }
  return { ok: true, realPath }
}

function isPathInsideRoot(candidatePath, rootPath) {
  const rel = relative(rootPath, candidatePath)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function classifyAntigravityFile(relPath) {
  const normalized = normalizeRelPath(relPath)
  if (/(^|\/)(GEMINI|AGENTS)\.md$/.test(normalized)) {
    return 'rule_always_on'
  }
  if (/^\.agents\/(GEMINI|AGENTS)\.md$/.test(normalized)) {
    return 'rule_always_on'
  }
  if (/^\.agents\/rules\/.+\.md$/.test(normalized)) {
    return 'rule_scoped'
  }
  if (/^\.agents\/(skills|plugins)\.json$/.test(normalized)) {
    return 'manifest'
  }
  return null
}

function parseYamlScalarValue(rawTail) {
  const trimmed = String(rawTail ?? '').trim()
  if (!trimmed || trimmed.startsWith('#')) {
    return { ok: true, value: '' }
  }
  const quote = trimmed[0]
  if (quote === '"' || quote === "'") {
    let value = ''
    let closed = false
    let idx = 1
    for (; idx < trimmed.length; idx += 1) {
      const ch = trimmed[idx]
      if (quote === '"' && ch === '\\' && idx + 1 < trimmed.length) {
        value += trimmed[idx + 1]
        idx += 1
        continue
      }
      if (quote === "'" && ch === "'" && trimmed[idx + 1] === "'") {
        value += "'"
        idx += 1
        continue
      }
      if (ch === quote) {
        closed = true
        idx += 1
        break
      }
      value += ch
    }
    if (!closed) {
      return { ok: false, warning: 'malformed_trigger_quote' }
    }
    const after = trimmed.slice(idx)
    if (after && !/^[ \t]*(?:#.*)?$/.test(after)) {
      return { ok: false, warning: 'malformed_trigger_trailing' }
    }
    return { ok: true, value: value.trim() }
  }
  const stripped = trimmed.replace(/[ \t]+#.*$/, '').trim()
  return { ok: true, value: stripped }
}

function parseRuleTriggerDetails(text) {
  const normalized = normalizeLf(String(text ?? '').replace(/^\uFEFF/, ''))
  const allLines = normalized.split('\n')
  if (!/^---[ \t]*$/.test(allLines[0] || '')) {
    return { trigger: 'always_on', warnings: [] }
  }
  let closeIdx = -1
  for (let i = 1; i < allLines.length; i += 1) {
    if (/^---[ \t]*$/.test(allLines[i])) {
      closeIdx = i
      break
    }
  }
  if (closeIdx === -1) {
    return { trigger: 'always_on', warnings: ['unclosed_frontmatter'] }
  }

  let inBlockScalar = false
  let blockIndent = 0
  for (let i = 1; i < closeIdx; i += 1) {
    const line = allLines[i]
    if (inBlockScalar) {
      if (line.trim() === '') continue
      const indentMatch = line.match(/^[ \t]*/)
      const indent = indentMatch ? indentMatch[0].length : 0
      if (indent > blockIndent) continue
      inBlockScalar = false
    }
    const topKeyMatch = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/)
    if (!topKeyMatch) continue
    const [, key, rest] = topKeyMatch
    const trimmedRest = rest.trim()
    if (/^[|>][+-]?\d*(?:[ \t]+#.*)?$/.test(trimmedRest)) {
      inBlockScalar = true
      blockIndent = 0
      if (key === 'trigger') {
        return { trigger: 'always_on', warnings: ['block_scalar_trigger'] }
      }
      continue
    }
    if (key !== 'trigger') continue
    const parsedVal = parseYamlScalarValue(rest)
    if (!parsedVal.ok) {
      return { trigger: 'always_on', warnings: [parsedVal.warning] }
    }
    if (!parsedVal.value) {
      return { trigger: 'always_on', warnings: [] }
    }
    const lower = parsedVal.value.toLowerCase()
    if (!KNOWN_RULE_TRIGGERS.has(lower)) {
      return { trigger: 'always_on', warnings: [`unknown_trigger:${lower}`] }
    }
    return { trigger: lower, warnings: [] }
  }
  return { trigger: 'always_on', warnings: [] }
}

export function parseRuleTrigger(text) {
  return parseRuleTriggerDetails(text).trigger
}

export function expandSafeIncludes(text, relPath, repoRoot, visited = new Set(), options = {}) {
  const raw = String(text)
  const rawBytes = stripCrUtf8Bytes(raw)
  const maxTotalIncludes =
    Number.isInteger(options?.maxTotalIncludes) && options.maxTotalIncludes > 0
      ? options.maxTotalIncludes
      : MAX_TOTAL_INCLUDES
  const maxEffectiveBytes =
    Number.isInteger(options?.maxEffectiveBytes) && options.maxEffectiveBytes > 0
      ? options.maxEffectiveBytes
      : MAX_EFFECTIVE_BYTES
  const normStartRel = normalizeRelPath(relPath)
  const rootInfo = resolveRealRoot(repoRoot)
  const resolvedRoot = rootInfo.realRoot
  if (rootInfo.reason === 'eloop') {
    return {
      rawBytes,
      effectiveBytes: rawBytes,
      effectiveText: raw,
      includeCount: 0,
      includeWarnings: [`${normStartRel}: include_cycle（仓库根目录存在符号链接循环）`],
    }
  }
  const startAbs = resolve(resolvedRoot, normStartRel)
  let startReal = startAbs
  try {
    if (existsSync(startAbs)) {
      startReal = realpathSync(startAbs)
    }
  } catch {
    startReal = startAbs
  }
  const budgetState = {
    totalIncludes: 0,
    totalBytes: rawBytes,
  }

  const expand = (content, currentRel, currentAbs, activeVisited, depth) => {
    let includeCount = 0
    const includeWarnings = []

    const effectiveText = String(content).replace(/@\[[^\]]*\]\(([^)\r\n]+)\)/g, (full, rawTarget) => {
      const target = String(rawTarget).trim()
      if (!target) return full
      if (/^(?:https?:|mailto:|data:|#)/i.test(target)) return full
      if (isExternalOrAbsoluteTarget(target)) return full

      if (depth >= MAX_INCLUDE_DEPTH) {
        includeWarnings.push(`${currentRel}: include_depth_exceeded（超过最大展开深度 ${MAX_INCLUDE_DEPTH}），已跳过 ${target}`)
        return full
      }
      if (budgetState.totalIncludes >= maxTotalIncludes) {
        includeWarnings.push(`${currentRel}: include_limit_exceeded（超过最大展开次数 ${maxTotalIncludes}），已跳过 ${target}`)
        return full
      }

      const targetPosix = target.replace(/\\/g, '/')
      const candidateAbs = resolve(dirname(currentAbs), targetPosix)
      if (!isPathInsideRoot(candidateAbs, resolvedRoot)) {
        includeWarnings.push(`${currentRel}: include_out_of_repo（引用越界，已跳过 ${target}）`)
        return full
      }
      const resolvedFile = resolveRealContainedFile(candidateAbs, resolvedRoot)
      if (!resolvedFile.ok) {
        if (resolvedFile.reason === 'eloop') {
          includeWarnings.push(`${currentRel}: include_cycle（检测到符号链接循环，已跳过 ${target}）`)
        } else if (resolvedFile.reason === 'out_of_repo') {
          includeWarnings.push(`${currentRel}: include_out_of_repo（符号链接越界，已跳过 ${target}）`)
        } else {
          includeWarnings.push(`${currentRel}: include_missing（引用文件不存在，已跳过 ${target}）`)
        }
        return full
      }

      const candidateReal = resolvedFile.realPath
      if (activeVisited.has(candidateReal)) {
        includeWarnings.push(`${currentRel}: include_cycle（检测到循环引用，已跳过 ${target}）`)
        return full
      }

      budgetState.totalIncludes += 1
      const nextVisited = new Set(activeVisited)
      nextVisited.add(candidateReal)
      const nextRel = normalizeRelPath(relative(resolvedRoot, candidateReal))
      const childRaw = readFileSync(candidateReal, 'utf8')
      const childBytes = stripCrUtf8Bytes(childRaw)
      if (budgetState.totalBytes + childBytes > maxEffectiveBytes) {
        includeWarnings.push(`${currentRel}: include_bytes_exceeded（超过展开体积上限 ${maxEffectiveBytes} B），已跳过 ${target}`)
        return full
      }
      budgetState.totalBytes += childBytes - stripCrUtf8Bytes(full)
      const child = expand(childRaw, nextRel, candidateReal, nextVisited, depth + 1)
      includeCount += 1 + child.includeCount
      includeWarnings.push(...child.includeWarnings)
      return child.effectiveText
    })

    return { effectiveText, includeCount, includeWarnings }
  }

  const initialVisited = new Set(visited)
  initialVisited.add(startReal)
  const expanded = expand(raw, normStartRel, startReal, initialVisited, 0)
  return {
    rawBytes,
    effectiveBytes: stripCrUtf8Bytes(expanded.effectiveText),
    effectiveText: expanded.effectiveText,
    includeCount: expanded.includeCount,
    includeWarnings: expanded.includeWarnings,
  }
}

export function estimateTokens(text, caps = DEFAULT_ANTIGRAVITY_CAPS) {
  const asciiCharsPerToken = caps?.asciiCharsPerToken ?? DEFAULT_ANTIGRAVITY_CAPS.asciiCharsPerToken
  const nonAsciiTokensPerChar = caps?.nonAsciiTokensPerChar ?? DEFAULT_ANTIGRAVITY_CAPS.nonAsciiTokensPerChar
  let asciiCount = 0
  let nonAsciiCount = 0
  for (const ch of normalizeLf(text)) {
    if (ch.codePointAt(0) <= 0x7f) {
      asciiCount += 1
    } else {
      nonAsciiCount += 1
    }
  }
  return Math.ceil(asciiCount / asciiCharsPerToken + nonAsciiCount * nonAsciiTokensPerChar)
}

export function listTrackedAntigravityFiles(repoRoot = REPO_ROOT, options = {}) {
  const args = ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached']
  if (options?.includeUntracked) {
    args.push('--others', '--exclude-standard')
  }
  args.push('--', '*GEMINI.md', '*AGENTS.md', '.agents/AGENTS.md', '.agents/GEMINI.md', '.agents/rules/*.md', '.agents/skills.json', '.agents/plugins.json')
  const out = execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', env: cleanGitEnv() })
  const set = new Set(
    out
      .split('\0')
      .map((s) => normalizeRelPath(s.trim()))
      .filter((s) => s && classifyAntigravityFile(s) !== null),
  )
  return [...set].sort()
}

function parseJsoncManifest(rawText) {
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
      if (!closed) throw new SyntaxError('Unterminated block comment in JSONC')
      continue
    }
    noComments += ch
    i += 1
  }
  let cleaned = ''
  let j = 0
  let inStr = false
  let lastNonWs = ''
  while (j < noComments.length) {
    const c = noComments[j]
    if (inStr) {
      cleaned += c
      if (c === '\\' && j + 1 < noComments.length) {
        cleaned += noComments[j + 1]
        j += 2
        continue
      }
      if (c === '"') {
        inStr = false
        lastNonWs = '"'
      }
      j += 1
      continue
    }
    if (c === '"') {
      inStr = true
      cleaned += c
      j += 1
      continue
    }
    if (c === ',') {
      let k = j + 1
      while (k < noComments.length && (noComments[k] === ' ' || noComments[k] === '\t' || noComments[k] === '\r' || noComments[k] === '\n')) k += 1
      const follower = noComments[k]
      if ((follower === '}' || follower === ']') && lastNonWs !== '' && lastNonWs !== ',' && lastNonWs !== '{' && lastNonWs !== '[') {
        cleaned += ' '
        j += 1
        continue
      }
    }
    cleaned += c
    if (c !== ' ' && c !== '\t' && c !== '\r' && c !== '\n') lastNonWs = c
    j += 1
  }
  return JSON.parse(cleaned)
}

export function validateAntigravityManifest(relPath, rawText, repoRoot) {
  const normalizedRel = normalizeRelPath(relPath)
  const bytes = stripCrUtf8Bytes(rawText)
  const errors = []
  const warnings = []
  const externalPaths = []
  let entryCount = 0
  let inheritCount = 0

  let parsed
  try {
    parsed = parseJsoncManifest(rawText)
  } catch (err) {
    errors.push(`${normalizedRel}: JSON 解析失败（${err.message}）`)
    return { path: normalizedRel, bytes, valid: false, entryCount, inheritCount, externalPaths, warnings, errors }
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push(`${normalizedRel}: 顶层必须为 JSON 对象`)
    return { path: normalizedRel, bytes, valid: false, entryCount, inheritCount, externalPaths, warnings, errors }
  }

  for (const key of Object.keys(parsed)) {
    if (key !== 'entries' && key !== 'inherits') {
      warnings.push(`${normalizedRel}: unknown_key（未知顶层字段 ${key}）`)
    }
  }

  const rootInfo = resolveRealRoot(repoRoot)
  const resolvedRoot = rootInfo.realRoot
  const dotDirParent = resolve(resolvedRoot, dirname(dirname(normalizedRel)))
  const listFields = [
    { key: 'entries', missingCode: 'missing_relative_entry' },
    { key: 'inherits', missingCode: 'missing_relative_inherit' },
  ]

  for (const { key, missingCode } of listFields) {
    const list = parsed[key]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      errors.push(`${normalizedRel}: ${key} 必须为数组`)
      continue
    }
    if (key === 'entries') entryCount = list.length
    if (key === 'inherits') inheritCount = list.length

    for (let i = 0; i < list.length; i += 1) {
      const item = list[i]
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`${normalizedRel}: ${key}[${i}] 必须为对象`)
        continue
      }
      if (typeof item.path !== 'string' || item.path.trim().length === 0) {
        errors.push(`${normalizedRel}: ${key}[${i}].path 必须为非空字符串`)
        continue
      }
      for (const filterKey of ['include_only', 'exclude']) {
        const val = item[filterKey]
        if (val !== undefined && (!Array.isArray(val) || !val.every((x) => typeof x === 'string'))) {
          errors.push(`${normalizedRel}: ${key}[${i}].${filterKey} 必须为字符串数组`)
        }
      }

      const targetPath = item.path.trim()
      if (isExternalOrAbsoluteTarget(targetPath)) {
        externalPaths.push(targetPath)
      } else {
        const targetPosix = targetPath.replace(/\\/g, '/')
        const candidates = [resolve(dotDirParent, targetPosix), resolve(resolvedRoot, targetPosix)]
        const hasRootRef = candidates.some((c) => c === resolvedRoot)
        const insideCandidates = candidates.filter((c) => isPathInsideRoot(c, resolvedRoot))
        if (insideCandidates.length === 0) {
          if (hasRootRef) {
            // Repo root '.' is inside the repository rather than out-of-repo; skip out-of-repo warning.
            continue
          }
          warnings.push(`${normalizedRel}: manifest_out_of_repo（${key}[${i}].path 越界: ${targetPath}）`)
          continue
        }
        let foundValid = false
        let foundEloop = false
        let foundEscape = false
        for (const cand of insideCandidates) {
          const info = inspectFileEntry(cand)
          if (info.kind === 'eloop') {
            foundEloop = true
            continue
          }
          if (info.kind === 'missing' || info.kind === 'dangling_symlink') {
            continue
          }
          try {
            const realCand = realpathSync(cand)
            if (!isPathInsideRoot(realCand, resolvedRoot)) {
              foundEscape = true
              continue
            }
            foundValid = true
            break
          } catch (err) {
            if (err && err.code === 'ELOOP') foundEloop = true
          }
        }
        if (!foundValid) {
          if (foundEloop) {
            warnings.push(`${normalizedRel}: manifest_symlink_cycle（${key}[${i}].path 存在符号链接循环: ${targetPath}）`)
          } else if (foundEscape) {
            warnings.push(`${normalizedRel}: manifest_out_of_repo（${key}[${i}].path 符号链接越界: ${targetPath}）`)
          } else {
            warnings.push(`${normalizedRel}: ${missingCode}（${key}[${i}].path 不存在: ${targetPath}）`)
          }
        }
      }
    }
  }

  return {
    path: normalizedRel,
    bytes,
    valid: errors.length === 0,
    entryCount,
    inheritCount,
    externalPaths,
    warnings,
    errors,
  }
}

export function measureAntigravityFiles(repoRoot = REPO_ROOT, relPaths = null, options = {}) {
  const caps = {
    ...DEFAULT_ANTIGRAVITY_CAPS,
    ...(options?.antigravity || {}),
  }
  const rootInfo = resolveRealRoot(repoRoot)
  if (!rootInfo.ok) {
    return { rules: [], manifests: [] }
  }
  const resolvedRoot = rootInfo.realRoot
  const files = relPaths ?? listTrackedAntigravityFiles(resolvedRoot, options)
  const rules = []
  const manifests = []

  for (const rawRel of files) {
    const rel = normalizeRelPath(rawRel)
    const kind = classifyAntigravityFile(rel)
    if (!kind) continue
    const abs = resolve(resolvedRoot, rel)
    if (!isPathInsideRoot(abs, resolvedRoot)) continue
    const resolvedFile = resolveRealContainedFile(abs, resolvedRoot)
    if (!resolvedFile.ok) continue
    let rawText
    try {
      rawText = readFileSync(resolvedFile.realPath, 'utf8')
    } catch (err) {
      if (kind === 'manifest') {
        manifests.push({
          path: rel,
          bytes: 0,
          valid: false,
          entryCount: 0,
          inheritCount: 0,
          externalPaths: [],
          warnings: [],
          errors: [`${rel}: 文件读取失败（${err?.code || err?.message || err}）`],
        })
      } else {
        rules.push({
          path: rel,
          kind,
          trigger: kind === 'rule_always_on' ? 'always_on' : 'unknown',
          alwaysOn: kind === 'rule_always_on',
          sharedWithClaude: /(^|\/)AGENTS\.md$/.test(rel),
          rawBytes: 0,
          effectiveBytes: 0,
          includeCount: 0,
          includeWarnings: [`${rel}: 文件读取失败（${err?.code || err?.message || err}）`],
          estimatedTokens: 0,
        })
      }
      continue
    }

    if (kind === 'manifest') {
      manifests.push(validateAntigravityManifest(rel, rawText, resolvedRoot))
      continue
    }

    const triggerDetails =
      kind === 'rule_always_on' ? { trigger: 'always_on', warnings: [] } : parseRuleTriggerDetails(rawText)
    const trigger = triggerDetails.trigger
    const alwaysOn = kind === 'rule_always_on' || trigger === 'always_on'
    const sharedWithClaude = /(^|\/)AGENTS\.md$/.test(rel)
    const expanded = expandSafeIncludes(rawText, rel, resolvedRoot, new Set())
    const estimatedTokens = estimateTokens(expanded.effectiveText, caps)
    const combinedWarnings = [
      ...triggerDetails.warnings.map((w) => `${rel}: ${w}`),
      ...expanded.includeWarnings,
    ]

    rules.push({
      path: rel,
      kind,
      trigger,
      alwaysOn,
      sharedWithClaude,
      rawBytes: expanded.rawBytes,
      effectiveBytes: expanded.effectiveBytes,
      includeCount: expanded.includeCount,
      includeWarnings: combinedWarnings,
      estimatedTokens,
    })
  }

  rules.sort((a, b) => a.path.localeCompare(b.path))
  manifests.sort((a, b) => a.path.localeCompare(b.path))
  return { rules, manifests }
}

export function evaluateAntigravityBudget(measured, baseline = {}, options = {}) {
  const caps = {
    ...DEFAULT_ANTIGRAVITY_CAPS,
    ...(baseline?.antigravity || {}),
    ...(options?.antigravity || {}),
  }
  const strictTokens = Boolean(options?.strictAntigravityTokens)
  const rules = Array.isArray(measured?.rules) ? measured.rules : []
  const manifests = Array.isArray(measured?.manifests) ? measured.manifests : []
  const errors = []
  const warnings = []
  const truncatedFiles = []
  const alwaysOnFiles = []
  const onDemandRules = []
  let alwaysOnRawBytes = 0
  let alwaysOnEffectiveBytes = 0
  let alwaysOnEstimatedTokens = 0

  for (const rule of rules) {
    if (Array.isArray(rule.includeWarnings) && rule.includeWarnings.length > 0) {
      warnings.push(...rule.includeWarnings)
    }

    const truncated = rule.effectiveBytes > caps.fileHardCapBytes
    const entry = { ...rule, truncated }
    if (truncated) {
      const excessBytes = rule.effectiveBytes - caps.fileHardCapBytes
      truncatedFiles.push({ ...entry, excessBytes })
      errors.push(
        `Antigravity 单规则文件超硬截断线：${rule.path} 展开后 ${rule.effectiveBytes} B（原始 ${rule.rawBytes} B）> ${caps.fileHardCapBytes} B（超出 ${excessBytes} B），将被按行边界硬截断。`,
      )
    }

    if (rule.alwaysOn) {
      alwaysOnFiles.push(entry)
      alwaysOnRawBytes += rule.rawBytes
      alwaysOnEffectiveBytes += rule.effectiveBytes
      alwaysOnEstimatedTokens += rule.estimatedTokens
    } else {
      onDemandRules.push(entry)
    }
  }

  const rulesBudgetRatio =
    caps.rulesBudgetTokens > 0 ? Number((alwaysOnEstimatedTokens / caps.rulesBudgetTokens).toFixed(4)) : 0
  let poolStatus = 'ok'
  let demotionLikely = false

  if (alwaysOnEstimatedTokens > caps.rulesBudgetTokens) {
    poolStatus = 'over_budget'
    demotionLikely = true
    const msg = `Antigravity 常驻规则估算超 defaultRulesBudget（启发式估算，非真实 tokenizer 精确值）：${alwaysOnEstimatedTokens} / ${caps.rulesBudgetTokens} tokens（${(rulesBudgetRatio * 100).toFixed(1)}%），超额规则可能被静默降级为文件路径指针。`
    warnings.push(msg)
    if (strictTokens) {
      errors.push(msg)
    }
  } else if (alwaysOnEstimatedTokens >= caps.rulesBudgetTokens * caps.demoteRiskRatio) {
    poolStatus = 'demote_risk'
    warnings.push(
      `Antigravity 常驻规则达高危降级水位（启发式估算）：${alwaysOnEstimatedTokens} / ${caps.rulesBudgetTokens} tokens（${(rulesBudgetRatio * 100).toFixed(1)}%）。`,
    )
  } else if (alwaysOnEstimatedTokens >= caps.rulesBudgetTokens * caps.warnRatio) {
    poolStatus = 'warn'
    warnings.push(
      `Antigravity 常驻规则达预警水位（启发式估算）：${alwaysOnEstimatedTokens} / ${caps.rulesBudgetTokens} tokens（${(rulesBudgetRatio * 100).toFixed(1)}%）。`,
    )
  }

  for (const manifest of manifests) {
    if (Array.isArray(manifest.warnings) && manifest.warnings.length > 0) {
      warnings.push(...manifest.warnings)
    }
    if (Array.isArray(manifest.errors) && manifest.errors.length > 0) {
      errors.push(...manifest.errors)
    }
  }

  return {
    ok: errors.length === 0,
    caps,
    estimateMethod: ANTIGRAVITY_ESTIMATE_METHOD,
    alwaysOnFileCount: alwaysOnFiles.length,
    onDemandFileCount: onDemandRules.length,
    alwaysOnRawBytes,
    alwaysOnEffectiveBytes,
    alwaysOnEstimatedTokens,
    rulesBudgetHeadroomTokens: Math.max(0, caps.rulesBudgetTokens - alwaysOnEstimatedTokens),
    rulesBudgetRatio,
    poolStatus,
    demotionLikely,
    truncatedFiles,
    alwaysOnFiles,
    onDemandRules,
    manifests,
    errors,
    warnings,
  }
}

export function auditAntigravityRulesBudget(repoRoot = REPO_ROOT, options = {}) {
  const measured = measureAntigravityFiles(repoRoot, options?.relPaths ?? null, options)
  return evaluateAntigravityBudget(measured, options?.baseline || {}, options)
}

export function renderAntigravityReportMarkdown(agyResult) {
  const lines = [
    '### Antigravity 原生规则与 Manifest 预算巡检',
    '',
    `- 常驻规则：**${agyResult.alwaysOnFileCount}** 份（按需 ${agyResult.onDemandFileCount} 份）｜ 展开后 **${agyResult.alwaysOnEffectiveBytes} B** ｜ 估算 **${agyResult.alwaysOnEstimatedTokens} / ${agyResult.caps.rulesBudgetTokens} tokens**（${(agyResult.rulesBudgetRatio * 100).toFixed(1)}%，状态：\`${agyResult.poolStatus}\`，余量 ${agyResult.rulesBudgetHeadroomTokens} tokens）`,
    `- 估算方法：\`${agyResult.estimateMethod}\`（启发式估算，非真实 tokenizer 精确值）｜ 单文件硬截断线：**${agyResult.caps.fileHardCapBytes} B** ｜ 截断风险文件：**${agyResult.truncatedFiles.length}** 份`,
    '',
    '| 文件 | 模式 | 触发器 | 原始字节 | 展开字节 | 估算 Tokens | 截断风险 |',
    '|---|---|---|---:|---:|---:|---|',
  ]
  const allRules = [...agyResult.alwaysOnFiles, ...agyResult.onDemandRules]
  if (allRules.length === 0) {
    lines.push('| _（无规则文件）_ | - | - | 0 | 0 | 0 | - |')
  } else {
    for (const r of allRules) {
      const mode = r.alwaysOn ? 'always_on' : 'on_demand'
      const risk = r.truncated ? `TRUNCATED (>${agyResult.caps.fileHardCapBytes} B)` : 'ok'
      lines.push(`| \`${r.path}\` | ${mode} | \`${r.trigger}\` | ${r.rawBytes} | ${r.effectiveBytes} | ${r.estimatedTokens} | ${risk} |`)
    }
  }
  lines.push(
    '',
    '| Manifest | 合法性 | entries | inherits | 外部路径 | 告警/错误 |',
    '|---|---|---:|---:|---:|---|',
  )
  if (agyResult.manifests.length === 0) {
    lines.push('| _（无 manifest 文件）_ | - | 0 | 0 | 0 | - |')
  } else {
    for (const m of agyResult.manifests) {
      const status = m.valid ? 'ok' : 'invalid'
      const issueCount = `warn=${m.warnings.length} / err=${m.errors.length}`
      lines.push(`| \`${m.path}\` | ${status} | ${m.entryCount} | ${m.inheritCount} | ${m.externalPaths.length} | ${issueCount} |`)
    }
  }
  return lines.join('\n')
}

export function listTrackedAutoLoadedFiles(repoRoot = REPO_ROOT) {
  const out = execFileSync(
    'git',
    ['-c', 'core.quotepath=false', 'ls-files', '-z', '--', '*AGENTS.md', '*CLAUDE.md', '.agents/AGENTS.md', '.agents/GEMINI.md', '.claude/rules/*.md'],
    { cwd: repoRoot, encoding: 'utf8', env: cleanGitEnv() },
  )
  const set = new Set(
    out
      .split('\0')
      .map((s) => normalizeRelPath(s.trim()))
      .filter((s) => s && classifyAutoLoadedFile(s) !== null),
  )
  return [...set].sort()
}

export function measureAutoLoadedFiles(repoRoot = REPO_ROOT, relPaths = null) {
  const rootInfo = resolveRealRoot(repoRoot)
  if (!rootInfo.ok) return []
  const resolvedRoot = rootInfo.realRoot
  const files = relPaths ?? listTrackedAutoLoadedFiles(resolvedRoot)
  const records = []
  for (const rawRel of files) {
    const rel = normalizeRelPath(rawRel)
    const category = classifyAutoLoadedFile(rel)
    if (!category) continue
    const abs = resolve(resolvedRoot, rel)
    if (!isPathInsideRoot(abs, resolvedRoot)) continue
    const resolvedFile = resolveRealContainedFile(abs, resolvedRoot)
    if (!resolvedFile.ok) continue
    const bytes = stripCrUtf8Bytes(readFileSync(resolvedFile.realPath, 'utf8'))
    records.push({ path: rel, category, bytes })
  }
  return records.sort((a, b) => a.path.localeCompare(b.path))
}

function normalizeGrandfatheredMap(rawMap) {
  const out = Object.create(null)
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out
  for (const [k, v] of Object.entries(rawMap)) {
    out[normalizeRelPath(k)] = v
  }
  return out
}

export function evaluateBudget(records, baseline, options = {}) {
  const caps = { ...DEFAULT_CAPS, ...(baseline?.caps || {}), ...(options.caps || {}) }
  const rulePoolCaps = {
    ...DEFAULT_RULE_POOL_CAPS,
    ...(baseline?.rulePool || {}),
    ...(options.rulePool || {}),
  }
  const totalBudgetCaps = {
    ...DEFAULT_TOTAL_BUDGET_CAPS,
    ...(baseline?.totalBudget || {}),
    ...(options.totalBudget || {}),
  }
  const slack = options.slackBytes ?? DEFAULT_TIGHTEN_SLACK_BYTES
  const grandfathered = normalizeGrandfatheredMap(baseline?.grandfathered)
  const errors = []
  const warnings = []
  const overCapItems = []
  const ruleItems = []
  const seenPaths = new Set(records.map((r) => normalizeRelPath(r.path)))
  let totalBytes = 0
  let ruleTotalBytes = 0

  for (const rawRec of records) {
    const rec = { ...rawRec, path: normalizeRelPath(rawRec.path) }
    totalBytes += rec.bytes
    const cap = caps[rec.category]
    if (!Number.isInteger(cap) || cap <= 0) {
      errors.push(`${rec.path}: 类别 ${rec.category} 缺少合法硬顶配置`)
      continue
    }
    const ceiling = grandfathered[rec.path]
    const hasBaseline = ceiling !== undefined

    if (rec.category === 'rule') {
      ruleTotalBytes += rec.bytes
      const ratio = cap > 0 ? rec.bytes / cap : 0
      const status =
        ratio >= rulePoolCaps.criticalRatio
          ? 'critical_95'
          : ratio >= rulePoolCaps.warnRatio
            ? 'warn_80'
            : 'ok'
      const learnPolicy =
        status === 'critical_95'
          ? 'must_compact_before_write'
          : status === 'warn_80'
            ? 'zero_net_growth'
            : 'allow_compact_append'
      ruleItems.push({
        path: rec.path,
        bytes: rec.bytes,
        cap,
        headroomBytes: Math.max(0, cap - rec.bytes),
        ratio: Number(ratio.toFixed(4)),
        status,
        learnPolicy,
      })
      if (status === 'critical_95') {
        warnings.push(
          `规则高危水位 (>=${Math.round(rulePoolCaps.criticalRatio * 100)}%): ${rec.path} (${rec.bytes}/${cap} B, 剩余 ${Math.max(0, cap - rec.bytes)} B) -> 写入前强制先压缩/外迁`,
        )
      } else if (status === 'warn_80') {
        warnings.push(
          `规则预警水位 (>=${Math.round(rulePoolCaps.warnRatio * 100)}%): ${rec.path} (${rec.bytes}/${cap} B, 剩余 ${Math.max(0, cap - rec.bytes)} B) -> 仅允许零净增长更新`,
        )
      }
    }

    if (rec.bytes > cap) {
      overCapItems.push({
        path: rec.path,
        category: rec.category,
        bytes: rec.bytes,
        cap,
        excessBytes: rec.bytes - cap,
        baselineMaxBytes: hasBaseline ? ceiling : null,
      })

      if (!hasBaseline) {
        errors.push(
          `新增或未登记超标：${rec.path}（${rec.category}）当前 ${rec.bytes} B > 硬顶 ${cap} B（超出 ${rec.bytes - cap} B）。请将详述迁至 docs/ 或按需读文件，禁止新增超标自动加载文件。`,
        )
      } else if (!Number.isInteger(ceiling) || ceiling <= cap) {
        errors.push(`基线配置非法：${rec.path} 的基线值 ${ceiling} 必须为大于硬顶 ${cap} 的整数`)
      } else if (rec.bytes > ceiling) {
        errors.push(
          `存量超标文件膨胀：${rec.path} 当前 ${rec.bytes} B > 基线上限 ${ceiling} B（+${rec.bytes - ceiling} B）。棘轮只允许单调收紧，请先削减后再提交。`,
        )
      } else if (ceiling - rec.bytes >= slack) {
        errors.push(
          `基线未同步收紧：${rec.path} 已从基线 ${ceiling} B 缩减至 ${rec.bytes} B（-${ceiling - rec.bytes} B），请运行 \`node scripts/check-agent-context-budget.mjs --tighten-baseline\` 锁定减重成果。`,
        )
      }
    } else if (hasBaseline) {
      errors.push(
        `过期基线条目：${rec.path} 已达标（${rec.bytes} B ≤ ${cap} B），请从 agent-context-budget-baseline.json 移除该豁免。`,
      )
    }
  }

  for (const basePath of Object.keys(grandfathered)) {
    if (!seenPaths.has(basePath)) {
      errors.push(`幽灵基线条目：${basePath} 不再存在于受监控的自动加载文件集合中，请移除。`)
    }
  }

  const ruleFileCount = ruleItems.length
  if (ruleFileCount > rulePoolCaps.maxFiles) {
    errors.push(
      `规则池文件数超限：当前 .claude/rules/*.md 共 ${ruleFileCount} 份 > 全局硬顶 ${rulePoolCaps.maxFiles} 份。禁止无限拆分新规则，请先合并同类规则或升维为代码单测/ESLint。`,
    )
  }
  if (ruleTotalBytes > rulePoolCaps.maxTotalBytes) {
    errors.push(
      `规则池总字节超限：当前 .claude/rules/*.md 合计 ${ruleTotalBytes} B > 全局硬顶 ${rulePoolCaps.maxTotalBytes} B。禁止继续膨胀，请先将详述外迁 docs/ 或合并精简。`,
    )
  }

  const poolFilesRatio = rulePoolCaps.maxFiles > 0 ? ruleFileCount / rulePoolCaps.maxFiles : 0
  const poolBytesRatio = rulePoolCaps.maxTotalBytes > 0 ? ruleTotalBytes / rulePoolCaps.maxTotalBytes : 0
  const poolStatus =
    poolFilesRatio >= rulePoolCaps.criticalRatio || poolBytesRatio >= rulePoolCaps.criticalRatio
      ? 'critical_95'
      : poolFilesRatio >= rulePoolCaps.warnRatio || poolBytesRatio >= rulePoolCaps.warnRatio
        ? 'warn_80'
        : 'ok'
  if (poolStatus === 'critical_95') {
    for (const item of ruleItems) {
      item.learnPolicy = 'must_compact_before_write'
    }
    warnings.push(
      `全局规则池已达高危水位 (${ruleFileCount}/${rulePoolCaps.maxFiles} 份, ${ruleTotalBytes}/${rulePoolCaps.maxTotalBytes} B)`,
    )
  } else if (poolStatus === 'warn_80') {
    warnings.push(
      `全局规则池已达预警水位 (${ruleFileCount}/${rulePoolCaps.maxFiles} 份, ${ruleTotalBytes}/${rulePoolCaps.maxTotalBytes} B)`,
    )
  }

  const rulePool = {
    fileCount: ruleFileCount,
    maxFiles: rulePoolCaps.maxFiles,
    totalBytes: ruleTotalBytes,
    maxTotalBytes: rulePoolCaps.maxTotalBytes,
    headroomFiles: Math.max(0, rulePoolCaps.maxFiles - ruleFileCount),
    headroomBytes: Math.max(0, rulePoolCaps.maxTotalBytes - ruleTotalBytes),
    warnRatio: rulePoolCaps.warnRatio,
    criticalRatio: rulePoolCaps.criticalRatio,
    poolStatus,
    items: ruleItems.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)),
  }

  if (totalBudgetCaps.maxTotalBytes > 0) {
    if (totalBytes > totalBudgetCaps.maxTotalBytes) {
      errors.push(
        `全口径自动加载总字节超限：当前合计 ${totalBytes} B（${(totalBytes / 1024).toFixed(1)} KB）> 总硬顶 ${totalBudgetCaps.maxTotalBytes} B（${(totalBudgetCaps.maxTotalBytes / 1024).toFixed(1)} KB）。请先瘦身外迁至 docs/，严禁继续扩充总上下文税。`,
      )
    } else if (totalBytes / totalBudgetCaps.maxTotalBytes >= totalBudgetCaps.warnRatio) {
      warnings.push(
        `全口径自动加载总字节接近硬顶：${totalBytes}/${totalBudgetCaps.maxTotalBytes} B (${((totalBytes / totalBudgetCaps.maxTotalBytes) * 100).toFixed(1)}%)`,
      )
    }
  }

  const totalBudget = {
    totalBytes,
    maxTotalBytes: totalBudgetCaps.maxTotalBytes,
    headroomBytes: Math.max(0, totalBudgetCaps.maxTotalBytes - totalBytes),
    ratio: totalBudgetCaps.maxTotalBytes > 0 ? Number((totalBytes / totalBudgetCaps.maxTotalBytes).toFixed(4)) : 0,
  }

  overCapItems.sort((a, b) => b.excessBytes - a.excessBytes || a.path.localeCompare(b.path))
  return {
    ok: errors.length === 0,
    fileCount: records.length,
    totalBytes,
    overCapCount: overCapItems.length,
    totalExcessBytes: overCapItems.reduce((sum, x) => sum + x.excessBytes, 0),
    caps,
    rulePool,
    totalBudget,
    overCapItems,
    errors,
    warnings,
  }
}

export function buildTightenedBaseline(records, currentBaseline) {
  const caps = { ...DEFAULT_CAPS, ...(currentBaseline?.caps || {}) }
  const currentMap = normalizeGrandfatheredMap(currentBaseline?.grandfathered)
  const nextMap = {}
  const rejectedIncreases = []

  for (const rawRec of records) {
    const rec = { ...rawRec, path: normalizeRelPath(rawRec.path) }
    const cap = caps[rec.category]
    if (rec.bytes <= cap) continue
    const prev = currentMap[rec.path]
    if (prev === undefined) {
      rejectedIncreases.push(`${rec.path}（未在基线中登记，${rec.bytes} B > ${cap} B）`)
      continue
    }
    if (rec.bytes > prev) {
      rejectedIncreases.push(`${rec.path}（${rec.bytes} B > 基线 ${prev} B，拒绝调高上限）`)
      continue
    }
    nextMap[rec.path] = rec.bytes
  }

  if (rejectedIncreases.length > 0) {
    throw new Error(`--tighten-baseline 仅允许收紧或移除达标条目，拒绝以下超限项：\n- ${rejectedIncreases.join('\n- ')}`)
  }

  const sortedGrandfathered = Object.fromEntries(
    Object.entries(nextMap).sort(([a], [b]) => a.localeCompare(b)),
  )

  const nextBaseline = {
    schemaVersion: 1,
    description:
      '自动加载指令与规则体积棘轮基线（UTF-8 去 CR 字节数）。只允许单调收紧，禁止调高或新增超标项。',
    caps,
    ...(currentBaseline?.rulePool ? { rulePool: currentBaseline.rulePool } : {}),
    ...(currentBaseline?.totalBudget ? { totalBudget: currentBaseline.totalBudget } : {}),
    grandfathered: sortedGrandfathered,
  }
  return nextBaseline
}

export function renderRulesHeadroom(result, { json = false } = {}) {
  if (json) {
    return JSON.stringify(
      {
        ok: result.ok,
        rulePool: result.rulePool,
        warnings: result.warnings,
        errors: result.errors,
      },
      null,
      2,
    )
  }
  const pool = result.rulePool
  const lines = [
    '### 规则池余量与自动沉淀水位（--rules-headroom）',
    '',
    `- 全局规则池：**${pool.fileCount} / ${pool.maxFiles}** 份（余量 ${pool.headroomFiles} 份）｜ **${(pool.totalBytes / 1024).toFixed(1)} / ${(pool.maxTotalBytes / 1024).toFixed(1)} KB**（${pool.totalBytes} / ${pool.maxTotalBytes} B，余量 ${pool.headroomBytes} B）｜ 状态：\`${pool.poolStatus}\``,
    `- 水位口径：\`<80%\` \`allow_compact_append\` ｜ \`80%~95%\` \`zero_net_growth\`（写一压一） ｜ \`>=95%\` \`must_compact_before_write\`（先瘦身外迁至 \`docs/\` 或代码单测，严禁删安全红线）`,
    '',
    '| 规则文件 | 当前字节 | 占比 | 剩余额度 | 水位 | 自动沉淀策略 |',
    '|---|---:|---:|---:|---|---|',
  ]
  for (const item of pool.items) {
    lines.push(
      `| \`${item.path}\` | ${item.bytes} B | ${(item.ratio * 100).toFixed(1)}% | ${item.headroomBytes} B | \`${item.status}\` | \`${item.learnPolicy}\` |`,
    )
  }
  return lines.join('\n')
}

export function renderReportMarkdown(result) {
  const lines = [
    '### Agent 自动加载上下文体积预算巡检',
    '',
    `- 受控自动加载文件：**${result.fileCount}** 份，总计 **${(result.totalBytes / 1024).toFixed(1)} / ${(result.totalBudget.maxTotalBytes / 1024).toFixed(1)} KB**（${result.totalBytes} / ${result.totalBudget.maxTotalBytes} B，剩余 ${result.totalBudget.headroomBytes} B）`,
    `- 存量超标文件：**${result.overCapCount}** 份，总计超额 **${(result.totalExcessBytes / 1024).toFixed(1)} KB**（${result.totalExcessBytes} B）`,
    `- 硬顶口径：root=${result.caps.root} B | layer=${result.caps.layer} B | domain=${result.caps.domain} B | rule=${result.caps.rule} B`,
    '',
    '| 优先级 | 文件 | 类别 | 当前字节 | 硬顶 | 超额 | 建议动作 |',
    '|---:|---|---|---:|---:|---:|---|',
  ]
  result.overCapItems.forEach((item, idx) => {
    const action =
      item.excessBytes >= 15000
        ? 'Wave S2 优先拆瘦（迁详述至 docs/ + 删已机检教程）'
        : item.excessBytes >= 4000
          ? 'Wave S2 中批拆瘦'
          : '顺手收口至硬顶内'
    lines.push(
      `| ${idx + 1} | \`${item.path}\` | ${item.category} | ${item.bytes} (${(item.bytes / 1024).toFixed(1)} KB) | ${item.cap} | +${item.excessBytes} (+${(item.excessBytes / 1024).toFixed(1)} KB) | ${action} |`,
    )
  })
  if (result.rulePool) {
    lines.push(
      '',
      `- 规则池汇总：**${result.rulePool.fileCount}/${result.rulePool.maxFiles}** 份 ｜ **${(result.rulePool.totalBytes / 1024).toFixed(1)}/${(result.rulePool.maxTotalBytes / 1024).toFixed(1)} KB**（\`${result.rulePool.poolStatus}\`）`,
    )
    const highItems = result.rulePool.items.filter((x) => x.status !== 'ok')
    if (highItems.length > 0) {
      lines.push(`- 高水位规则（>=80%）：${highItems.map((x) => `\`${x.path}\` (${(x.ratio * 100).toFixed(1)}% / ${x.status})`).join('、')}`)
    }
  }
  return lines.join('\n')
}

export function runSelfTest() {
  const sampleBaseline = {
    schemaVersion: 1,
    caps: DEFAULT_CAPS,
    grandfathered: {
      'src/AcmePlatform.Application/Recruitment/CLAUDE.md': 60000,
    },
  }
  const cleanRecords = [
    { path: 'AGENTS.md', category: 'root', bytes: 17000 },
    { path: 'src/AcmePlatform.Application/Recruitment/CLAUDE.md', category: 'domain', bytes: 59800 },
  ]
  const r0 = evaluateBudget(cleanRecords, sampleBaseline)
  if (!r0.ok) throw new Error(`基线正例未通过：${r0.errors.join('; ')}`)

  const r1 = evaluateBudget(
    [...cleanRecords, { path: 'src/AcmePlatform.Application/NewDomain/CLAUDE.md', category: 'domain', bytes: 13000 }],
    sampleBaseline,
  )
  if (r1.ok || !r1.errors.some((e) => e.includes('新增或未登记超标'))) {
    throw new Error('反例1失败：未拦截新增超标域 CLAUDE.md')
  }

  const r2 = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 17000 },
      { path: 'src/AcmePlatform.Application/Recruitment/CLAUDE.md', category: 'domain', bytes: 60001 },
    ],
    sampleBaseline,
  )
  if (r2.ok || !r2.errors.some((e) => e.includes('存量超标文件膨胀'))) {
    throw new Error('反例2失败：未拦截存量超标文件增长 1 字节')
  }

  const r3 = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 17000 },
      { path: 'src/AcmePlatform.Application/Recruitment/CLAUDE.md', category: 'domain', bytes: 50000 },
    ],
    sampleBaseline,
  )
  if (r3.ok || !r3.errors.some((e) => e.includes('基线未同步收紧'))) {
    throw new Error('反例3失败：未强制收紧已瘦身基线')
  }

  const r4 = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 17000 },
      { path: 'src/AcmePlatform.Application/Recruitment/CLAUDE.md', category: 'domain', bytes: 11000 },
    ],
    sampleBaseline,
  )
  if (r4.ok || !r4.errors.some((e) => e.includes('过期基线条目'))) {
    throw new Error('反例4失败：未拦截已达标的过期豁免条目')
  }

  const r5 = evaluateBudget([{ path: 'AGENTS.md', category: 'root', bytes: 17000 }], sampleBaseline)
  if (r5.ok || !r5.errors.some((e) => e.includes('幽灵基线条目'))) {
    throw new Error('反例5失败：未拦截已删除文件的幽灵基线')
  }

  const r6 = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 15000 },
      { path: 'web-react/AGENTS.md', category: 'root', bytes: 15000 },
    ],
    {
      schemaVersion: 1,
      caps: DEFAULT_CAPS,
      totalBudget: { maxTotalBytes: 25000, warnRatio: 0.9 },
      grandfathered: {},
    },
  )
  if (r6.ok || !r6.errors.some((e) => e.includes('全口径自动加载总字节超限'))) {
    throw new Error('反例6失败：未拦截全口径总字节超限')
  }

  return 6
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--self-test')) {
    const passed = runSelfTest()
    console.log(`✓ check-agent-context-budget 自测通过（${passed}/${passed}）`)
    return
  }

  const baselinePath = DEFAULT_BASELINE_PATH
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  const records = measureAutoLoadedFiles(REPO_ROOT)

  if (argv.includes('--tighten-baseline')) {
    const next = buildTightenedBaseline(records, baseline)
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    console.log(`✓ 已收紧基线至 ${Object.keys(next.grandfathered).length} 条超标豁免：${baselinePath}`)
    return
  }

  if (argv.includes('--rules-headroom')) {
    const result = evaluateBudget(records, baseline)
    console.log(renderRulesHeadroom(result, { json: argv.includes('--json') }))
    if (!result.ok) process.exitCode = 1
    return
  }

  const result = evaluateBudget(records, baseline)
  const includeAntigravity = argv.includes('--include-antigravity')
  const strictAntigravityTokens = argv.includes('--strict-antigravity-tokens')
  if (includeAntigravity) {
    const agyMeasured = measureAntigravityFiles(REPO_ROOT)
    const antigravityBudget = evaluateAntigravityBudget(agyMeasured, baseline, {
      strictAntigravityTokens,
    })
    const combinedOk = result.ok && antigravityBudget.ok
    if (argv.includes('--json')) {
      console.log(
        JSON.stringify(
          {
            ...result,
            claudeOk: result.ok,
            ok: combinedOk,
            antigravityBudget,
          },
          null,
          2,
        ),
      )
      if (!combinedOk) process.exitCode = 1
      return
    }
    if (argv.includes('--report')) {
      console.log(`${renderReportMarkdown(result)}\n\n${renderAntigravityReportMarkdown(antigravityBudget)}`)
      if (!combinedOk) process.exitCode = 1
      return
    }
    if (!combinedOk) {
      const allErrors = [...result.errors, ...antigravityBudget.errors]
      console.error(`✗ Agent/Antigravity 上下文体积预算检查未通过（${allErrors.length} 项）：`)
      for (const err of allErrors) {
        console.error(`  - ${err}`)
      }
      process.exitCode = 1
      return
    }
    console.log(
      `✓ Agent 自动加载上下文体积预算通过：${result.fileCount} 份文件，总计 ${(result.totalBytes / 1024).toFixed(1)}/${(result.totalBudget.maxTotalBytes / 1024).toFixed(1)} KB（存量超标棘轮锁定 ${result.overCapCount} 份，超额 ${(result.totalExcessBytes / 1024).toFixed(1)} KB）｜ Antigravity 常驻 ${antigravityBudget.alwaysOnFileCount} 份，估算 ${antigravityBudget.alwaysOnEstimatedTokens}/${antigravityBudget.caps.rulesBudgetTokens} tokens（${antigravityBudget.poolStatus}）`,
    )
    return
  }

  if (argv.includes('--report')) {
    console.log(renderReportMarkdown(result))
    if (!result.ok) process.exitCode = 1
    return
  }

  if (!result.ok) {
    console.error(`✗ Agent 自动加载上下文体积预算检查未通过（${result.errors.length} 项）：`)
    for (const err of result.errors) {
      console.error(`  - ${err}`)
    }
    process.exitCode = 1
    return
  }

  console.log(
    `✓ Agent 自动加载上下文体积预算通过：${result.fileCount} 份文件，总计 ${(result.totalBytes / 1024).toFixed(1)}/${(result.totalBudget.maxTotalBytes / 1024).toFixed(1)} KB（存量超标棘轮锁定 ${result.overCapCount} 份，超额 ${(result.totalExcessBytes / 1024).toFixed(1)} KB）`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main()
  } catch (err) {
    console.error(`check-agent-context-budget 失败：${err.message}`)
    process.exitCode = 1
  }
}
