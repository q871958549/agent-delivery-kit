#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ZERO_SHA_RE = /^0+$/
const DOCKERFILE_PATH_RE = /(^|\/)Dockerfile(\.[^/]+)?$/

/**
 * 判断仓库相对路径是否属于发布基础设施/入口/编排骨架表面（与 deploy-train.ps1 Test-HanReleaseInfraSurfacePath 同源）。
 * @param {string} relPath
 * @returns {boolean}
 */
export function isInfraSurfacePath(relPath) {
  const normalized = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim()
  if (!normalized) return false
  if (/^docker\/tests\//.test(normalized)) return false
  return (
    /^docker\/deploy\.sh$/.test(normalized) ||
    /^docker\/restore-production\.sh$/.test(normalized) ||
    /^docker\/Caddyfile(\..*)?$/.test(normalized) ||
    /^docker\/docker-compose.*\.yml$/.test(normalized) ||
    /^docker\/caddy-upstreams\//.test(normalized) ||
    DOCKERFILE_PATH_RE.test(normalized)
  )
}

/**
 * 将 Dockerfile 原文解析为逻辑指令序列，合并行尾 `\` 续行并剥离注释/空行。
 * @param {string} source
 * @returns {{ ok: boolean, reason?: string, globalArgs: string[], stages: Array<{ index: number, fromText: string, platform: string, baseImage: string, alias: string, instructions: Array<{ keyword: string, text: string }> }> }}
 */
export function parseDockerfileStages(source) {
  if (typeof source !== 'string' || !source.trim()) {
    return { ok: false, reason: 'empty-dockerfile', globalArgs: [], stages: [] }
  }

  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/)
  const logicalLines = []
  let current = ''
  let continuing = false

  for (const rawLine of lines) {
    const trimmedStart = rawLine.trimStart()
    if (!continuing) {
      if (!trimmedStart || trimmedStart.startsWith('#')) continue
    } else {
      // Docker BuildKit 允许续行块内穿插注释行或空白行，保持继续拼接下一有效行
      if (!trimmedStart || trimmedStart.startsWith('#')) continue
    }

    const strippedRight = rawLine.replace(/[ \t]+$/, '')
    const hasTrailingSlash = strippedRight.endsWith('\\')
    const fragment = hasTrailingSlash
      ? strippedRight.slice(0, -1).trim()
      : strippedRight.trim()

    if (fragment) {
      current = current ? `${current} ${fragment}` : fragment
    }

    if (hasTrailingSlash) {
      continuing = true
    } else {
      if (current) {
        logicalLines.push(current.replace(/\s+/g, ' ').trim())
        current = ''
      }
      continuing = false
    }
  }

  if (continuing || current) {
    return {
      ok: false,
      reason: 'unterminated-line-continuation',
      globalArgs: [],
      stages: [],
    }
  }

  if (logicalLines.length === 0) {
    return { ok: false, reason: 'no-instructions', globalArgs: [], stages: [] }
  }

  const globalArgs = []
  const stages = []
  let seenFirstFrom = false

  for (const line of logicalLines) {
    const spaceIdx = line.indexOf(' ')
    const keyword = (spaceIdx < 0 ? line : line.slice(0, spaceIdx)).toUpperCase()
    const rest = spaceIdx < 0 ? '' : line.slice(spaceIdx + 1).trim()

    if (!seenFirstFrom) {
      if (keyword === 'ARG') {
        globalArgs.push(`ARG ${rest}`)
        continue
      }
      if (keyword !== 'FROM') {
        return {
          ok: false,
          reason: `unexpected-instruction-before-from:${keyword}`,
          globalArgs: [],
          stages: [],
        }
      }
      seenFirstFrom = true
    }

    if (keyword === 'FROM') {
      const fromParsed = parseFromInstruction(rest)
      if (!fromParsed.ok) {
        return {
          ok: false,
          reason: fromParsed.reason,
          globalArgs: [],
          stages: [],
        }
      }
      stages.push({
        index: stages.length,
        fromText: `FROM ${rest}`,
        platform: fromParsed.platform,
        baseImage: fromParsed.baseImage,
        alias: fromParsed.alias,
        instructions: [],
      })
      continue
    }

    stages[stages.length - 1].instructions.push({
      keyword,
      text: `${keyword}${rest ? ` ${rest}` : ''}`,
      rest,
    })
  }

  if (stages.length === 0) {
    return { ok: false, reason: 'missing-from', globalArgs: [], stages: [] }
  }

  return { ok: true, globalArgs, stages }
}

function parseFromInstruction(rest) {
  const tokens = rest.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) {
    return { ok: false, reason: 'empty-from-args' }
  }
  let idx = 0
  let platform = ''
  if (tokens[idx].startsWith('--platform=')) {
    platform = tokens[idx]
    idx += 1
  }
  if (idx >= tokens.length || tokens[idx].startsWith('--')) {
    return { ok: false, reason: 'invalid-from-image' }
  }
  const baseImage = tokens[idx]
  idx += 1

  let alias = ''
  if (idx < tokens.length) {
    if (tokens[idx].toUpperCase() === 'AS' && idx + 1 === tokens.length - 1) {
      alias = tokens[idx + 1]
    } else {
      return { ok: false, reason: 'invalid-from-alias' }
    }
  }
  return { ok: true, platform, baseImage, alias }
}

function parseCopyInstruction(rest) {
  const tokens = rest.split(/\s+/).filter(Boolean)
  const flags = []
  let fromSource = null
  let idx = 0
  while (idx < tokens.length && tokens[idx].startsWith('--')) {
    const flag = tokens[idx]
    if (flag.startsWith('--from=')) {
      if (fromSource !== null) {
        return { ok: false, reason: 'duplicate-copy-from' }
      }
      fromSource = flag.slice('--from='.length)
      if (!fromSource) {
        return { ok: false, reason: 'empty-copy-from' }
      }
    } else {
      flags.push(flag)
    }
    idx += 1
  }
  const pathsPart = tokens.slice(idx).join(' ')
  if (!pathsPart) {
    return { ok: false, reason: 'missing-copy-paths' }
  }
  return {
    ok: true,
    fromSource,
    otherFlagsKey: flags.slice().sort().join(' '),
    pathsKey: pathsPart,
  }
}

function isExternalImageRef(fromSource) {
  return fromSource.includes('/') || fromSource.includes(':')
}

function validateStageCopyReferences(stages) {
  const definedAliases = new Set()
  for (let sIdx = 0; sIdx < stages.length; sIdx += 1) {
    const stage = stages[sIdx]
    for (const inst of stage.instructions) {
      if (inst.keyword !== 'COPY') continue
      const parsed = parseCopyInstruction(inst.rest)
      if (!parsed.ok) {
        return { ok: false, reason: parsed.reason }
      }
      if (parsed.fromSource !== null) {
        const src = parsed.fromSource
        if (/^\d+$/.test(src)) {
          const refIdx = Number(src)
          if (!Number.isInteger(refIdx) || refIdx < 0 || refIdx >= sIdx) {
            return { ok: false, reason: `invalid-copy-from-index:${src}` }
          }
        } else if (!isExternalImageRef(src)) {
          if (!definedAliases.has(src.toLowerCase())) {
            return { ok: false, reason: `unknown-copy-from-stage:${src}` }
          }
        }
      }
    }
    if (stage.alias) {
      definedAliases.add(stage.alias.toLowerCase())
    }
  }
  return { ok: true }
}

/**
 * 分级多阶段 Dockerfile 变更：仅当前后均为多阶段且最终运行时阶段契约零漂移时判 I1，否则一律 fail-closed 判 I2。
 * @param {string} beforeContent
 * @param {string} afterContent
 * @param {string} relPath
 * @returns {{ level: 'I1' | 'I2', reason: string }}
 */
export function classifyDockerfileChange(beforeContent, afterContent, relPath = 'Dockerfile') {
  const beforeParsed = parseDockerfileStages(beforeContent)
  if (!beforeParsed.ok) {
    return { level: 'I2', reason: `${relPath}: before parse failed (${beforeParsed.reason})` }
  }
  const afterParsed = parseDockerfileStages(afterContent)
  if (!afterParsed.ok) {
    return { level: 'I2', reason: `${relPath}: after parse failed (${afterParsed.reason})` }
  }

  if (beforeParsed.stages.length < 2 || afterParsed.stages.length < 2) {
    return {
      level: 'I2',
      reason: `${relPath}: single-stage Dockerfile change requires manual supervision`,
    }
  }

  const refValidation = validateStageCopyReferences(afterParsed.stages)
  if (!refValidation.ok) {
    return {
      level: 'I2',
      reason: `${relPath}: invalid after COPY --from reference (${refValidation.reason})`,
    }
  }

  if (
    beforeParsed.globalArgs.length !== afterParsed.globalArgs.length ||
    beforeParsed.globalArgs.some((arg, i) => arg !== afterParsed.globalArgs[i])
  ) {
    return {
      level: 'I2',
      reason: `${relPath}: global ARG changed before first FROM`,
    }
  }

  const beforeFinal = beforeParsed.stages[beforeParsed.stages.length - 1]
  const afterFinal = afterParsed.stages[afterParsed.stages.length - 1]

  if (
    beforeFinal.platform !== afterFinal.platform ||
    beforeFinal.baseImage !== afterFinal.baseImage
  ) {
    return {
      level: 'I2',
      reason: `${relPath}: final runtime stage FROM changed (${beforeFinal.baseImage} -> ${afterFinal.baseImage})`,
    }
  }

  if (beforeFinal.instructions.length !== afterFinal.instructions.length) {
    return {
      level: 'I2',
      reason: `${relPath}: final runtime stage instruction count changed (${beforeFinal.instructions.length} -> ${afterFinal.instructions.length})`,
    }
  }

  for (let i = 0; i < beforeFinal.instructions.length; i += 1) {
    const bInst = beforeFinal.instructions[i]
    const aInst = afterFinal.instructions[i]
    if (bInst.keyword !== aInst.keyword) {
      return {
        level: 'I2',
        reason: `${relPath}: final runtime stage instruction #${i + 1} changed (${bInst.keyword} -> ${aInst.keyword})`,
      }
    }
    if (bInst.keyword !== 'COPY') {
      if (bInst.text !== aInst.text) {
        return {
          level: 'I2',
          reason: `${relPath}: final runtime stage ${bInst.keyword} instruction modified`,
        }
      }
      continue
    }

    const bCopy = parseCopyInstruction(bInst.rest)
    const aCopy = parseCopyInstruction(aInst.rest)
    if (!bCopy.ok || !aCopy.ok) {
      return {
        level: 'I2',
        reason: `${relPath}: failed to parse final stage COPY instruction`,
      }
    }
    if (bCopy.otherFlagsKey !== aCopy.otherFlagsKey || bCopy.pathsKey !== aCopy.pathsKey) {
      return {
        level: 'I2',
        reason: `${relPath}: final runtime stage COPY flags or paths modified`,
      }
    }

    const bHasFrom = bCopy.fromSource !== null
    const aHasFrom = aCopy.fromSource !== null
    if (bHasFrom !== aHasFrom) {
      return {
        level: 'I2',
        reason: `${relPath}: final runtime stage COPY --from presence changed`,
      }
    }
    if (bHasFrom && aHasFrom) {
      if (
        (isExternalImageRef(bCopy.fromSource) || isExternalImageRef(aCopy.fromSource)) &&
        bCopy.fromSource !== aCopy.fromSource
      ) {
        return {
          level: 'I2',
          reason: `${relPath}: final runtime stage COPY external image ref changed (${bCopy.fromSource} -> ${aCopy.fromSource})`,
        }
      }
    }
  }

  return {
    level: 'I1',
    reason: `${relPath}: build-stage-only multi-stage Dockerfile change (final runtime stage unchanged)`,
  }
}

/**
 * 批量评估一组 diff 条目，输出整体风险级别 I0/I1/I2。
 * @param {Array<{ status: string, path: string, beforeContent?: string, afterContent?: string }>} entries
 */
export function classifyInfraDiffEntries(entries) {
  const infraFiles = []
  const blockingFiles = []
  const reasons = []
  const files = []
  let hasI1 = false

  for (const entry of entries) {
    const path = String(entry?.path || '').replace(/\\/g, '/').replace(/^\.\//, '').trim()
    const status = String(entry?.status || '').trim().charAt(0).toUpperCase() || '?'
    if (!isInfraSurfacePath(path)) continue

    infraFiles.push(path)
    let fileLevel = 'I2'
    let reason = ''

    if (status !== 'M') {
      reason = `${path}: status=${status} requires manual supervision`
    } else if (!DOCKERFILE_PATH_RE.test(path)) {
      reason = `${path}: core runtime/ingress/orchestration skeleton changed`
    } else if (
      typeof entry.beforeContent !== 'string' ||
      typeof entry.afterContent !== 'string'
    ) {
      reason = `${path}: missing before/after content (fail-closed)`
    } else {
      const dfResult = classifyDockerfileChange(entry.beforeContent, entry.afterContent, path)
      fileLevel = dfResult.level
      reason = dfResult.reason
    }

    if (fileLevel === 'I1') {
      hasI1 = true
    } else {
      blockingFiles.push(path)
    }
    reasons.push(reason)
    files.push({ path, status, level: fileLevel, reason })
  }

  if (infraFiles.length === 0) {
    return {
      level: 'I0',
      autoDeployEligible: true,
      files: [],
      infraFiles: [],
      blockingFiles: [],
      reasons: [],
      summary: 'No release infrastructure surface changes detected (I0).',
    }
  }

  const level = blockingFiles.length > 0 ? 'I2' : hasI1 ? 'I1' : 'I0'
  const autoDeployEligible = level === 'I0' || level === 'I1'
  const summary =
    level === 'I1'
      ? `Safe build-stage-only Dockerfile change across ${files.length} file(s) (I1).`
      : `Blocking release infrastructure surface change in ${blockingFiles.length}/${files.length} file(s) (I2): ${blockingFiles.join(', ')}`

  return {
    level,
    autoDeployEligible,
    files,
    infraFiles,
    blockingFiles,
    reasons,
    summary,
  }
}

function runGit(repoRoot, args) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const SHA40_RE = /^[a-f0-9]{40}$/i

/**
 * 评估 git 提交区间 `baseSha..headSha` 内的发布基础设施变更分级。
 * @param {{ repoRoot: string, baseSha: string, headSha: string }} options
 */
export function classifyGitRangeInfra({ repoRoot, baseSha, headSha }) {
  const normBase = String(baseSha ?? '').trim()
  const normHead = String(headSha ?? '').trim()
  if (!SHA40_RE.test(normBase) || !SHA40_RE.test(normHead)) {
    throw new Error(`classifyGitRangeInfra 要求 40 位提交 SHA（base=${normBase || '<空>'}, head=${normHead || '<空>'}）`)
  }
  const diffRaw = runGit(repoRoot, [
    'diff',
    '--name-status',
    '--no-renames',
    `${normBase}..${normHead}`,
    '--',
  ])

  const entries = []
  for (const line of diffRaw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const tabIdx = trimmed.indexOf('\t')
    if (tabIdx < 0) continue
    const status = trimmed.slice(0, tabIdx).trim().charAt(0).toUpperCase()
    const filePath = trimmed.slice(tabIdx + 1).trim().replace(/\\/g, '/')
    if (!isInfraSurfacePath(filePath)) continue

    let beforeContent
    let afterContent
    if (status === 'M' && DOCKERFILE_PATH_RE.test(filePath)) {
      beforeContent = runGit(repoRoot, ['show', `${baseSha}:${filePath}`])
      afterContent = runGit(repoRoot, ['show', `${headSha}:${filePath}`])
    }
    entries.push({ status, path: filePath, beforeContent, afterContent })
  }

  return classifyInfraDiffEntries(entries)
}

export function runCli(argv = process.argv.slice(2)) {
  let repoRoot = process.cwd()
  let base = ''
  let head = 'HEAD'
  let format = 'json'
  let githubOutput = ''
  let afterFile = ''
  let beforeFile = ''
  let targetPath = 'Dockerfile'

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--repo-root' && argv[i + 1]) {
      repoRoot = resolve(argv[++i])
    } else if (arg === '--base' && argv[i + 1] !== undefined) {
      base = argv[++i].trim()
    } else if (arg === '--head' && argv[i + 1] !== undefined) {
      head = argv[++i].trim() || 'HEAD'
    } else if (arg === '--format' && argv[i + 1]) {
      format = argv[++i].trim()
    } else if (arg === '--github-output' && argv[i + 1] !== undefined) {
      githubOutput = argv[++i].trim()
    } else if (arg === '--before-file' && argv[i + 1]) {
      beforeFile = resolve(argv[++i])
    } else if (arg === '--after-file' && argv[i + 1]) {
      afterFile = resolve(argv[++i])
    } else if (arg === '--path' && argv[i + 1]) {
      targetPath = argv[++i].trim()
    }
  }

  let report
  if (beforeFile && afterFile) {
    report = classifyInfraDiffEntries([
      {
        status: 'M',
        path: targetPath,
        beforeContent: readFileSync(beforeFile, 'utf8'),
        afterContent: readFileSync(afterFile, 'utf8'),
      },
    ])
  } else {
    if (base.startsWith('-') || head.startsWith('-')) {
      throw new Error('拒绝以 "-" 开头的 --base 或 --head 参数')
    }
    const resolvedHead = runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${head}^{commit}`]).trim()
    const resolvedBase =
      !base || ZERO_SHA_RE.test(base)
        ? runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${resolvedHead}~1^{commit}`]).trim()
        : runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).trim()
    report = classifyGitRangeInfra({ repoRoot, baseSha: resolvedBase, headSha: resolvedHead })
  }

  if (githubOutput) {
    appendFileSync(
      githubOutput,
      `infra_risk=${report.level}\ninfra_auto_eligible=${report.autoDeployEligible}\n`,
      'utf8',
    )
  }

  if (format === 'text') {
    process.stdout.write(`${report.level}: ${report.summary}\n`)
  } else {
    process.stdout.write(`${JSON.stringify(report)}\n`)
  }
  return 0
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isMain) {
  try {
    process.exitCode = runCli()
  } catch (err) {
    console.error(
      `[classify-infra-surface] error: ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exitCode = 1
  }
}
