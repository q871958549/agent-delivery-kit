// 零第三方依赖 .antigravityignore 生成器与诊断模块。
// 提供技术栈安全递归自动探测（默认 maxDepth = 3）、受控区块幂等合成、.git/info/exclude 零污染登记及只读状态审计。

import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const IGNORE_FILENAME = '.antigravityignore'
export const MANAGED_BEGIN = '# BEGIN AGENT-DELIVERY-ANTIGRAVITY-IGNORE'
export const MANAGED_END = '# END AGENT-DELIVERY-ANTIGRAVITY-IGNORE'

export const VALID_STACKS = Object.freeze(['rust', 'dotnet', 'node', 'python', 'go'])
const OPTIONAL_STACKS = Object.freeze(['ai'])
const KNOWN_STACKS = Object.freeze([...VALID_STACKS, ...OPTIONAL_STACKS])

export const STACK_PATTERNS = Object.freeze({
  baseline: Object.freeze([
    '.git/',
    '.worktrees/',
    '.agents/handoff/',
    '*.transcript.jsonl',
    '**/.DS_Store',
    '*.log',
    'tmp/',
    'temp/',
  ]),
  rust: Object.freeze([
    '**/target/',
    '**/target-*/',
    '**/*.rlib',
    '**/*.rmeta',
    '**/*.pdb',
    '*.profraw',
    '*.gcda',
  ]),
  dotnet: Object.freeze([
    '**/bin/',
    '**/obj/',
    '**/.vs/',
    '**/TestResults/',
    '*.nupkg',
    '*.snupkg',
    '*.user',
    'packages/',
    'publish/',
    '*.dll',
    '*.pdb',
    '*.exe',
  ]),
  node: Object.freeze([
    '**/node_modules/',
    '**/dist/',
    '**/build/',
    '**/.next/',
    '**/.nuxt/',
    '**/.turbo/',
    '**/.vite/',
    '**/coverage/',
    '**/*.js.map',
    '*.min.js',
    '*.bundle.js',
    '*.tsbuildinfo',
  ]),
  python: Object.freeze([
    '**/.venv/',
    '**/venv/',
    '**/.conda/',
    '**/__pycache__/',
    '**/.pytest_cache/',
    '**/.mypy_cache/',
    '**/.ruff_cache/',
    '*.pyc',
    '*.pyo',
    '*.egg-info/',
    '**/dist/',
    '**/build/',
  ]),
  go: Object.freeze([
    'bin/',
    'vendor/',
    'coverage.out',
    'coverage.html',
    '*.test',
    '*.prof',
    '*.out',
  ]),
  ai: Object.freeze([
    '*.gguf',
    '*.safetensors',
    '*.onnx',
    '*.pt',
    '*.pth',
    'screenshots/',
    'logs/',
    'runs/',
    'artifacts/',
  ]),
})

const SKIP_DETECT_DIRS = new Set([
  '.git',
  '.worktrees',
  'node_modules',
  'target',
  'bin',
  'obj',
  '.venv',
  'venv',
  '.conda',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  '.vite',
  'coverage',
  'vendor',
  'TestResults',
  '.vs',
])

const PYTHON_MARKERS = new Set([
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'setup.cfg',
  'Pipfile',
  'uv.lock',
])

const DOTNET_EXACT_MARKERS = new Set(['Directory.Build.props', 'global.json'])

const MANAGED_HEADER_PREFIX = '# Managed by agent-delivery antigravity-ignore | stacks:'
const FOREIGN_BLOCK_BEGIN_RE = /^#\s*BEGIN\s+\S.*IGNORE\s*$/i

export function normalizeLf(text) {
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

function isContainedInRoot(realTarget, realRoot) {
  const rel = path.relative(realRoot, realTarget)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function inspectPathLstat(targetPath) {
  let lst
  try {
    lst = lstatSync(targetPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { kind: 'missing', isSymlink: false }
    if (err && err.code === 'ELOOP') return { kind: 'eloop', isSymlink: true }
    throw err
  }
  if (lst.isSymbolicLink()) {
    try {
      const st = statSync(targetPath)
      const realPath = realpathSync(targetPath)
      if (st.isDirectory()) return { kind: 'symlink_dir', isSymlink: true, realPath }
      if (st.isFile()) return { kind: 'symlink_file', isSymlink: true, realPath }
      return { kind: 'other', isSymlink: true, realPath }
    } catch (err) {
      if (err && err.code === 'ENOENT') return { kind: 'dangling_symlink', isSymlink: true }
      if (err && err.code === 'ELOOP') return { kind: 'eloop', isSymlink: true }
      throw err
    }
  }
  if (lst.isDirectory()) return { kind: 'dir', isSymlink: false, realPath: realpathSync(targetPath) }
  if (lst.isFile()) return { kind: 'file', isSymlink: false, realPath: realpathSync(targetPath) }
  return { kind: 'other', isSymlink: false }
}

function assertValidDirectory(absDir) {
  const info = inspectPathLstat(absDir)
  if (info.kind === 'eloop') {
    throw new Error(`目标目录存在符号链接循环: ${absDir}`)
  }
  if (info.kind === 'missing' || info.kind === 'dangling_symlink') {
    throw new Error(`目标目录不存在: ${absDir}`)
  }
  if (info.kind !== 'dir' && info.kind !== 'symlink_dir') {
    throw new Error(`目标路径不是目录: ${absDir}`)
  }
  return info.realPath
}

function assertSafeTargetFile(filePath, allowedRootReal, label = '目标文件') {
  const info = inspectPathLstat(filePath)
  if (info.kind === 'eloop') {
    throw new Error(`检测到循环符号链接（${label}）: ${filePath}`)
  }
  if (info.kind === 'dangling_symlink') {
    throw new Error(`检测到悬空符号链接（${label}）: ${filePath}`)
  }
  if (info.kind === 'dir' || info.kind === 'symlink_dir') {
    throw new Error(`目标路径是目录而非文件（${label}）: ${filePath}`)
  }
  if (info.kind === 'other') {
    throw new Error(`目标路径不是常规文件（${label}）: ${filePath}`)
  }
  if (info.kind === 'symlink_file' && allowedRootReal && !isContainedInRoot(info.realPath, allowedRootReal)) {
    throw new Error(`符号链接越界，拒绝访问（${label}）: ${filePath}`)
  }
  return info
}

function detectDominantEol(raw) {
  const crlfCount = (String(raw ?? '').match(/\r\n/g) || []).length
  if (crlfCount > 0) return '\r\n'
  return '\n'
}

const SKIPPABLE_FS_ERRORS = new Set(['ELOOP', 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])

function isSkippableFsError(err) {
  return Boolean(err && SKIPPABLE_FS_ERRORS.has(err.code))
}

function resolveSafeSubdir(dirPath, visitedRealDirs, rootReal) {
  let lst
  try {
    lst = lstatSync(dirPath)
  } catch (err) {
    if (isSkippableFsError(err)) return null
    throw err
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) return null
  let realPath
  try {
    realPath = realpathSync(dirPath)
  } catch (err) {
    if (isSkippableFsError(err)) return null
    throw err
  }
  if (!isContainedInRoot(realPath, rootReal) || visitedRealDirs.has(realPath)) return null
  visitedRealDirs.add(realPath)
  return realPath
}

function safeDirentKind(entry, fullPath) {
  if (entry.isSymbolicLink()) return 'skip'
  if (entry.isDirectory()) return 'dir'
  if (entry.isFile()) return 'file'
  try {
    const lst = lstatSync(fullPath)
    if (lst.isSymbolicLink()) return 'skip'
    if (lst.isDirectory()) return 'dir'
    if (lst.isFile()) return 'file'
    return 'skip'
  } catch (err) {
    if (isSkippableFsError(err)) return 'skip'
    throw err
  }
}

export function detectStacks(targetDir, { maxDepth = 3 } = {}) {
  const absDir = path.resolve(String(targetDir || process.cwd()))
  const realRoot = assertValidDirectory(absDir)
  const safeMaxDepth = Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 3

  const found = new Set()
  const visitedRealDirs = new Set([realRoot])

  const walk = (dir, depth) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      if (isSkippableFsError(err)) return
      throw err
    }
    for (const entry of entries) {
      const name = entry.name
      const fullPath = path.join(dir, name)
      const kind = safeDirentKind(entry, fullPath)
      if (kind === 'skip') continue
      if (kind === 'dir') {
        if (depth < safeMaxDepth && !SKIP_DETECT_DIRS.has(name) && !name.startsWith('target-')) {
          const safeSubdir = resolveSafeSubdir(fullPath, visitedRealDirs, realRoot)
          if (safeSubdir) {
            walk(fullPath, depth + 1)
          }
        }
        continue
      }
      if (name === 'Cargo.toml') found.add('rust')
      if (
        DOTNET_EXACT_MARKERS.has(name) ||
        name.endsWith('.sln') ||
        name.endsWith('.slnx') ||
        name.endsWith('.csproj') ||
        name.endsWith('.fsproj')
      ) {
        found.add('dotnet')
      }
      if (name === 'package.json') found.add('node')
      if (PYTHON_MARKERS.has(name)) found.add('python')
      if (name === 'go.mod') found.add('go')
    }
  }

  walk(absDir, 0)
  return VALID_STACKS.filter((stack) => found.has(stack))
}

export function parseStacks(raw = 'auto', detectedStacks = null) {
  const text = String(raw ?? 'auto').trim().toLowerCase()
  const tokens = text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (tokens.length === 0) {
    throw new Error(
      `stacks 不能为空（可选值: ${VALID_STACKS.join(', ')}；另支持可选: ${OPTIONAL_STACKS.join(', ')}, auto）`,
    )
  }

  let hasAuto = false
  const manual = []
  for (const token of tokens) {
    if (token === 'auto') {
      hasAuto = true
    } else if (token === 'baseline') {
      continue
    } else if (KNOWN_STACKS.includes(token)) {
      manual.push(token)
    } else {
      throw new Error(
        `未知技术栈: ${token}（可选值: ${VALID_STACKS.join(', ')}；另支持可选: ${OPTIONAL_STACKS.join(', ')}, auto）`,
      )
    }
  }

  const expanded = []
  if (hasAuto) {
    if (Array.isArray(detectedStacks)) {
      expanded.push(...detectedStacks)
    } else {
      expanded.push('auto')
    }
  }
  expanded.push(...manual)
  return ['baseline', ...new Set(expanded)]
}

export function renderManagedBlock(stacks = ['baseline']) {
  const normalized = ['baseline', ...new Set(stacks.filter((s) => s !== 'baseline' && KNOWN_STACKS.includes(s)))]
  const lines = [MANAGED_BEGIN, `${MANAGED_HEADER_PREFIX} ${normalized.join(', ')}`]
  const seenPatterns = new Set()

  for (const stack of normalized) {
    const patterns = STACK_PATTERNS[stack] || []
    const sectionLines = []
    if (stack === 'rust') {
      sectionLines.push('# Optional: uncomment Cargo.lock if lockfile indexing is unwanted')
      sectionLines.push('# Cargo.lock')
    }
    for (const pattern of patterns) {
      if (seenPatterns.has(pattern)) continue
      seenPatterns.add(pattern)
      sectionLines.push(pattern)
    }
    if (sectionLines.length > 0) {
      lines.push(`# [${stack}]`)
      lines.push(...sectionLines)
    }
  }

  lines.push(MANAGED_END)
  return lines.join('\n')
}

function findMarkerPositions(lines) {
  const beginIndices = []
  const endIndices = []
  let foreignManagedBlock = false

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed === MANAGED_BEGIN) {
      beginIndices.push(i)
    } else if (trimmed === MANAGED_END) {
      endIndices.push(i)
    } else if (FOREIGN_BLOCK_BEGIN_RE.test(trimmed)) {
      foreignManagedBlock = true
    }
  }

  return { beginIndices, endIndices, foreignManagedBlock }
}

export function mergeManagedBlock(existingContent, renderedBlock, { force = false } = {}) {
  const block = normalizeLf(renderedBlock).replace(/\n+$/, '')
  const blockLines = block.split('\n')

  if (existingContent === null || existingContent === undefined) {
    return {
      content: `${block}\n`,
      changed: true,
      foreignManagedBlock: false,
      repaired: false,
      warning: null,
    }
  }

  const existingLf = normalizeLf(existingContent)
  if (existingLf === '') {
    return {
      content: `${block}\n`,
      changed: true,
      foreignManagedBlock: false,
      repaired: false,
      warning: null,
    }
  }

  const hadTrailingNewline = existingLf.endsWith('\n')
  const rawLines = hadTrailingNewline ? existingLf.slice(0, -1).split('\n') : existingLf.split('\n')
  const { beginIndices, endIndices, foreignManagedBlock } = findMarkerPositions(rawLines)

  if (beginIndices.length === 1 && endIndices.length === 1 && beginIndices[0] < endIndices[0]) {
    const nextLines = [
      ...rawLines.slice(0, beginIndices[0]),
      ...blockLines,
      ...rawLines.slice(endIndices[0] + 1),
    ]
    const contentLf = `${nextLines.join('\n')}\n`
    const semanticChanged = contentLf !== existingLf
    const eol = detectDominantEol(existingContent)
    const content = semanticChanged && eol === '\r\n' ? contentLf.replace(/\n/g, '\r\n') : contentLf
    return {
      content,
      changed: semanticChanged,
      foreignManagedBlock,
      repaired: false,
      warning: null,
    }
  }

  if (beginIndices.length > 0 || endIndices.length > 0) {
    if (!force) {
      throw new Error(
        '检测到不完整或重复的 AGENT-DELIVERY-ANTIGRAVITY-IGNORE 受控标记，已拒绝静默覆盖；请先修复或显式传入 --force',
      )
    }
    const markerLineSet = new Set([...beginIndices, ...endIndices])
    const cleaned = rawLines.filter((_, idx) => !markerLineSet.has(idx))
    while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') {
      cleaned.pop()
    }
    const nextLines = cleaned.length > 0 ? [...cleaned, '', ...blockLines] : [...blockLines]
    const eol = detectDominantEol(existingContent)
    return {
      content: `${nextLines.join(eol)}${eol}`,
      changed: true,
      foreignManagedBlock,
      repaired: true,
      warning: '已使用 --force 移除孤立/重复受控标记并重新追加受控区块（其余用户条目已保留）',
    }
  }

  const baseLines = [...rawLines]
  while (baseLines.length > 0 && baseLines[baseLines.length - 1] === '') {
    baseLines.pop()
  }
  const eol = detectDominantEol(existingContent)
  const content = baseLines.length > 0 ? `${baseLines.join(eol)}${eol}${eol}${block.replace(/\n/g, eol)}${eol}` : `${block}\n`
  return {
    content,
    changed: true,
    foreignManagedBlock,
    repaired: false,
    warning: null,
  }
}

function resolveGitExcludeInfo(repoRoot) {
  const absRepo = path.resolve(String(repoRoot || process.cwd()))
  const env = cleanGitEnv()
  try {
    const raw = execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], {
      cwd: absRepo,
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (!raw) return { excludePath: null, isLinkedWorktree: false, error: null }
    const excludePath = path.isAbsolute(raw) ? raw : path.resolve(absRepo, raw)
    let isLinkedWorktree = false
    try {
      const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
        cwd: absRepo,
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
        cwd: absRepo,
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      if (gitDir && commonDir) {
        const absGitDir = path.isAbsolute(gitDir) ? path.resolve(gitDir) : path.resolve(absRepo, gitDir)
        const absCommonDir = path.isAbsolute(commonDir) ? path.resolve(commonDir) : path.resolve(absRepo, commonDir)
        isLinkedWorktree = absGitDir !== absCommonDir
      }
    } catch {
      isLinkedWorktree = false
    }
    return { excludePath, isLinkedWorktree, error: null }
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '')
    const notRepo = /not a git repository/i.test(stderr)
    return {
      excludePath: null,
      isLinkedWorktree: false,
      error: notRepo ? null : stderr.trim() || 'git_rev_parse_failed',
    }
  }
}

export function resolveGitExcludePath(repoRoot) {
  return resolveGitExcludeInfo(repoRoot).excludePath
}

function isExcludeEntryPresent(content, entry) {
  const bare = entry.replace(/^\/+/, '')
  const candidates = new Set([entry, bare, `/${bare}`])
  const lines = normalizeLf(content).split('\n')
  return lines.some((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return false
    return candidates.has(trimmed)
  })
}

export function ensureGitExcludeEntry(excludePath, entry = IGNORE_FILENAME, { dryRun = false } = {}) {
  if (!excludePath) {
    throw new Error('目标目录不是有效的 Git 仓库，无法定位 .git/info/exclude')
  }
  const gitBase = path.resolve(path.dirname(excludePath), '..')
  let gitBaseReal = null
  try {
    gitBaseReal = realpathSync(gitBase)
  } catch {
    gitBaseReal = null
  }
  const info = assertSafeTargetFile(excludePath, gitBaseReal, 'git info/exclude')
  const existing = info.kind === 'missing' ? '' : readFileSync(excludePath, 'utf8')
  if (isExcludeEntryPresent(existing, entry)) {
    return { path: excludePath, entry, status: 'already_present' }
  }
  if (dryRun) {
    return { path: excludePath, entry, status: 'would_add' }
  }
  mkdirSync(path.dirname(excludePath), { recursive: true })
  const eol = detectDominantEol(existing)
  const separator = existing === '' || existing.endsWith('\n') || existing.endsWith('\r') ? '' : eol
  writeFileSync(excludePath, `${existing}${separator}${entry}${eol}`, 'utf8')
  return { path: excludePath, entry, status: 'added' }
}

function parseDeclaredStacksFromLines(blockLines) {
  for (const line of blockLines) {
    const trimmed = line.trim()
    if (trimmed.startsWith(MANAGED_HEADER_PREFIX)) {
      return trimmed
        .slice(MANAGED_HEADER_PREFIX.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    }
  }
  return []
}

function extractActiveIgnorePatterns(content) {
  return normalizeLf(content)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
}

function patternCoversDir(pattern, dirRel) {
  const normDir = dirRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const normPat = String(pattern ?? '').replace(/\\([ #!])/g, '$1')
  const baseName = path.posix.basename(normDir)
  if (normPat === `${normDir}/` || normPat === normDir || normPat === `/${normDir}/` || normPat === `/${normDir}`) {
    return true
  }
  if (normPat === `**/${baseName}/` || normPat === `**/${baseName}` || normPat === `${baseName}/` || normPat === baseName) {
    return true
  }
  const wildcardMatch = normPat.match(/^(?:\*\*\/|\/)?([^*]+)-\*\/?$/)
  if (wildcardMatch) {
    const prefix = `${wildcardMatch[1]}-`
    return baseName.startsWith(prefix) || normDir.startsWith(prefix)
  }
  return false
}

export function inspectAntigravityIgnore(repoRoot) {
  const absRepo = path.resolve(String(repoRoot || process.cwd()))
  const realRepo = assertValidDirectory(absRepo)
  const ignorePath = path.join(absRepo, IGNORE_FILENAME)
  const detectedStacks = detectStacks(absRepo)
  const excludeInfo = resolveGitExcludeInfo(absRepo)
  const excludePath = excludeInfo.excludePath
  let gitExcluded = false
  if (excludePath) {
    const gitBase = path.resolve(path.dirname(excludePath), '..')
    let gitBaseReal = null
    try {
      gitBaseReal = realpathSync(gitBase)
    } catch {
      gitBaseReal = null
    }
    const exInfo = inspectPathLstat(excludePath)
    if (exInfo.kind === 'file' || (exInfo.kind === 'symlink_file' && (!gitBaseReal || isContainedInRoot(exInfo.realPath, gitBaseReal)))) {
      gitExcluded = isExcludeEntryPresent(readFileSync(excludePath, 'utf8'), IGNORE_FILENAME)
    }
  }

  const ignoreInfo = assertSafeTargetFile(ignorePath, realRepo, IGNORE_FILENAME)
  if (ignoreInfo.kind === 'missing') {
    return {
      exists: false,
      path: ignorePath,
      managed: false,
      foreignManagedBlock: false,
      declaredStacks: [],
      detectedStacks,
      missingStacks: detectedStacks,
      gitExcluded,
      ...(excludeInfo.error ? { gitError: excludeInfo.error } : {}),
      ...(excludeInfo.isLinkedWorktree ? { sharedWorktreeExclude: true } : {}),
      status: 'missing',
    }
  }

  const rawLf = normalizeLf(readFileSync(ignorePath, 'utf8')).replace(/^\uFEFF/, '')
  const lines = rawLf.endsWith('\n') ? rawLf.slice(0, -1).split('\n') : rawLf.split('\n')
  const { beginIndices, endIndices, foreignManagedBlock } = findMarkerPositions(lines)

  if (beginIndices.length === 1 && endIndices.length === 1 && beginIndices[0] < endIndices[0]) {
    const blockLines = lines.slice(beginIndices[0], endIndices[0] + 1)
    const declaredStacks = parseDeclaredStacksFromLines(blockLines)
    const declaredSet = new Set(declaredStacks)
    const missingStacks = detectedStacks.filter((stack) => !declaredSet.has(stack))
    const expectedBlock = declaredStacks.length > 0 ? renderManagedBlock(declaredStacks) : null
    const actualBlock = blockLines.map((line, i) => (i === 0 || i === blockLines.length - 1 ? line.trim() : line)).join('\n')
    const blockAligned = Boolean(expectedBlock && actualBlock === expectedBlock)

    return {
      exists: true,
      path: ignorePath,
      managed: true,
      foreignManagedBlock,
      declaredStacks,
      detectedStacks,
      missingStacks,
      gitExcluded,
      ...(excludeInfo.error ? { gitError: excludeInfo.error } : {}),
      ...(excludeInfo.isLinkedWorktree ? { sharedWorktreeExclude: true } : {}),
      status: blockAligned && missingStacks.length === 0 ? 'aligned' : 'drifted',
    }
  }

  if (beginIndices.length > 0 || endIndices.length > 0) {
    return {
      exists: true,
      path: ignorePath,
      managed: false,
      foreignManagedBlock,
      declaredStacks: [],
      detectedStacks,
      missingStacks: detectedStacks,
      gitExcluded,
      status: 'drifted',
    }
  }

  return {
    exists: true,
    path: ignorePath,
    managed: false,
    foreignManagedBlock,
    declaredStacks: [],
    detectedStacks,
    missingStacks: detectedStacks,
    gitExcluded,
    status: 'custom',
  }
}

export function auditAntigravityIgnore(repoRoot, { maxDepth = 3 } = {}) {
  const absRepo = path.resolve(String(repoRoot || process.cwd()))
  const realRoot = assertValidDirectory(absRepo)
  const safeMaxDepth = Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 3
  const inspection = inspectAntigravityIgnore(absRepo)
  const ignorePatterns = inspection.exists
    ? extractActiveIgnorePatterns(readFileSync(inspection.path, 'utf8'))
    : []

  const candidateDirPatterns = []
  for (const stack of ['baseline', ...inspection.detectedStacks]) {
    for (const pat of STACK_PATTERNS[stack] || []) {
      if (pat.endsWith('/') && pat !== '.git/') {
        candidateDirPatterns.push(pat)
      }
    }
  }

  const presentSet = new Set()
  const visitedRealDirs = new Set([realRoot])
  const walk = (dir, relBase, depth) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      if (isSkippableFsError(err)) return
      throw err
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (safeDirentKind(entry, fullPath) !== 'dir') continue
      if (entry.name === '.git') continue
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name
      if (candidateDirPatterns.some((pat) => patternCoversDir(pat, rel))) {
        presentSet.add(`${rel}/`)
        continue
      }
      if (depth < safeMaxDepth) {
        const safeSubdir = resolveSafeSubdir(fullPath, visitedRealDirs, realRoot)
        if (safeSubdir) {
          walk(fullPath, rel, depth + 1)
        }
      }
    }
  }

  walk(absRepo, '', 0)
  const presentHighNoiseDirs = [...presentSet].sort()
  const coveredHighNoiseDirs = []
  const missingHighNoiseDirs = []

  for (const dirRel of presentHighNoiseDirs) {
    if (ignorePatterns.some((pat) => patternCoversDir(pat, dirRel))) {
      coveredHighNoiseDirs.push(dirRel)
    } else {
      missingHighNoiseDirs.push(dirRel)
    }
  }

  return {
    ...inspection,
    presentHighNoiseDirs,
    coveredHighNoiseDirs,
    missingHighNoiseDirs,
  }
}

export function runAntigravityIgnore({
  targetDir = process.cwd(),
  stacks = 'auto',
  dryRun = false,
  check = false,
  gitExclude = false,
  stdout = false,
  force = false,
  audit = false,
} = {}) {
  const absTarget = path.resolve(String(targetDir || process.cwd()))
  const realTarget = assertValidDirectory(absTarget)

  const ignorePath = path.join(absTarget, IGNORE_FILENAME)
  const ignoreInfo = assertSafeTargetFile(ignorePath, realTarget, IGNORE_FILENAME)
  const detectedStacks = detectStacks(absTarget)
  const resolvedStacks = parseStacks(stacks, detectedStacks)
  const block = renderManagedBlock(resolvedStacks)
  const existingContent = ignoreInfo.kind === 'missing' ? null : readFileSync(ignorePath, 'utf8')
  const created = existingContent === null

  let merged
  let mergeError = null
  try {
    merged = mergeManagedBlock(existingContent, block, { force })
  } catch (err) {
    if (!check) {
      throw err
    }
    mergeError = err.message
    merged = {
      content: null,
      changed: true,
      foreignManagedBlock: false,
      repaired: false,
      warning: null,
    }
  }

  let gitExcludeResult = null
  let sharedWorktreeWarning = null
  if (gitExclude) {
    const excludeInfo = resolveGitExcludeInfo(absTarget)
    if (!excludeInfo.excludePath) {
      const detail = excludeInfo.error ? `（${excludeInfo.error}）` : ''
      throw new Error(`目标目录不是 Git 仓库，无法写入 .git/info/exclude${detail}: ${absTarget}`)
    }
    gitExcludeResult = {
      ...ensureGitExcludeEntry(excludeInfo.excludePath, IGNORE_FILENAME, {
        dryRun: Boolean(dryRun || check || stdout || audit),
      }),
      ...(excludeInfo.isLinkedWorktree ? { sharedWorktreeExclude: true } : {}),
    }
    if (excludeInfo.isLinkedWorktree && gitExcludeResult.status !== 'already_present') {
      sharedWorktreeWarning = '目标位于 linked git worktree：info/exclude 由所有关联工作树共享'
    }
  }

  if (stdout) {
    return {
      schemaVersion: 1,
      ok: true,
      exitCode: 0,
      status: 'stdout',
      targetDir: absTarget,
      ignorePath,
      detectedStacks,
      stacks: resolvedStacks,
      changed: merged.changed,
      created,
      foreignManagedBlock: merged.foreignManagedBlock,
      gitExclude: gitExcludeResult,
      block,
    }
  }

  if (check) {
    const excludeAligned = !gitExclude || gitExcludeResult?.status === 'already_present'
    const aligned = !created && !merged.changed && !mergeError && excludeAligned
    const result = {
      schemaVersion: 1,
      ok: aligned,
      exitCode: aligned ? 0 : 2,
      status: aligned ? 'aligned' : 'drifted',
      targetDir: absTarget,
      ignorePath,
      detectedStacks,
      stacks: resolvedStacks,
      changed: merged.changed,
      created,
      foreignManagedBlock: merged.foreignManagedBlock,
      gitExclude: gitExcludeResult,
      block,
      ...(mergeError ? { warning: mergeError } : {}),
    }
    if (audit) {
      result.audit = auditAntigravityIgnore(absTarget)
    }
    return result
  }

  if (audit && !dryRun) {
    const auditReport = auditAntigravityIgnore(absTarget)
    return {
      schemaVersion: 1,
      ok: true,
      exitCode: 0,
      status: auditReport.status,
      targetDir: absTarget,
      ignorePath,
      detectedStacks,
      stacks: resolvedStacks,
      changed: merged.changed,
      created,
      foreignManagedBlock: merged.foreignManagedBlock,
      gitExclude: gitExcludeResult,
      block,
      audit: auditReport,
    }
  }

  if (dryRun) {
    return {
      schemaVersion: 1,
      ok: true,
      exitCode: 0,
      status: created ? 'would_create' : merged.changed ? 'would_update' : 'aligned',
      targetDir: absTarget,
      ignorePath,
      detectedStacks,
      stacks: resolvedStacks,
      changed: merged.changed,
      created,
      foreignManagedBlock: merged.foreignManagedBlock,
      gitExclude: gitExcludeResult,
      block,
      ...(merged.warning ? { warning: merged.warning } : {}),
    }
  }

  if (merged.changed) {
    assertSafeTargetFile(ignorePath, realTarget, IGNORE_FILENAME)
    writeFileSync(ignorePath, merged.content, 'utf8')
  }

  const combinedWarning = [merged.warning, sharedWorktreeWarning].filter(Boolean).join('；') || null
  return {
    schemaVersion: 1,
    ok: true,
    exitCode: 0,
    status: created ? 'created' : merged.changed ? 'updated' : 'aligned',
    targetDir: absTarget,
    ignorePath,
    detectedStacks,
    stacks: resolvedStacks,
    changed: merged.changed,
    created,
    foreignManagedBlock: merged.foreignManagedBlock,
    gitExclude: gitExcludeResult,
    block,
    ...(combinedWarning ? { warning: combinedWarning } : {}),
  }
}
