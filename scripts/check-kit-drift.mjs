#!/usr/bin/env node

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..')

const REQUIRED_KIT_INVARIANTS = Object.freeze([
  {
    rel: 'rules/communication-style.md',
    requiredSnippets: ['≤ 25 字', '行动信号置顶', '≤ 180 字', '禁括号套娃'],
    forbiddenSnippets: [],
  },
  {
    rel: 'rules/quota-and-routing.md',
    requiredSnippets: ['只分析时不修改、不推送', '发版需单独确认', '静音上下文自控', '严禁向用户输出“建议执行 `/compact`”'],
    forbiddenSnippets: [],
  },
  {
    rel: 'hooks/habit-coach.cjs',
    requiredSnippets: ['严禁向用户输出', '静音', 'invNum === 0', 'invNum === 1'],
    forbiddenSnippets: ['建议顺手执行 /compact', '建议执行 /compact'],
  },
  {
    rel: 'hooks.json',
    requiredSnippets: [
      'pre-run-command-bus.cjs',
      'pre-subagent-model-guard.cjs',
      'pre-read-flood-guard.cjs',
      'swarm',
    ],
    forbiddenSnippets: [],
  },
  {
    rel: 'hooks/pre-subagent-model-guard.cjs',
    requiredSnippets: ['swarm', 'overwrite', 'FRONTIER_DISPLAY_MODEL_RE', 'LIGHT_DISPLAY_MODEL_RE'],
    forbiddenSnippets: [],
  },
  {
    rel: 'hooks/pre-read-flood-guard.cjs',
    requiredSnippets: ['elevatedReadThreshold'],
    forbiddenSnippets: [],
  },
  {
    rel: 'hooks/pre-command-bloat-guard.cjs',
    requiredSnippets: ['elevatedBurstThreshold', 'slim-run.cjs', 'tryBuildAutoBoundedCommand'],
    forbiddenSnippets: [],
  },
  {
    rel: 'workflows/ci-failure-diagnose.py',
    requiredSnippets: ['with_budget', 'tokens_used', 'trajectory'],
    forbiddenSnippets: [],
  },
  {
    rel: 'workflows/pr-conflict-triage.py',
    requiredSnippets: ['with_budget', 'tokens_used'],
    forbiddenSnippets: [],
  },
  {
    rel: 'workflows/pre-pr-tri-review.py',
    requiredSnippets: ['with_budget', 'tokens_used'],
    forbiddenSnippets: [],
  },
  {
    rel: 'workflows/auto-fix-and-verify.py',
    requiredSnippets: ['with_budget', 'trajectory', 'workflowTokens'],
    forbiddenSnippets: [],
  },
  {
    rel: 'workflows/targeted-e2e-verify.py',
    requiredSnippets: ['verified_screenshots', 'integrityWarning', 'with_budget'],
    forbiddenSnippets: [],
  },
])

const REQUIRED_ENTERPRISE_MIRROR_RELS = Object.freeze([
  'rules/communication-style.md',
  'rules/quota-and-routing.md',
  'hooks.json',
  'hooks/habit-coach.cjs',
  'hooks/pre-subagent-model-guard.cjs',
  'hooks/pre-read-flood-guard.cjs',
  'hooks/pre-command-bloat-guard.cjs',
  'hooks/mcp-circuit-breaker.cjs',
  'hooks/guard-secrets.cjs',
])

export function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

export function sha256Lf(text) {
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex')
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function sha256File(filePath) {
  const buf = readFileSync(filePath)
  if (!buf.includes(0)) {
    try {
      const decoded = UTF8_DECODER.decode(buf)
      return sha256Lf(decoded)
    } catch {
      // Binary or non-UTF-8 content: hash raw bytes directly.
    }
  }
  return createHash('sha256').update(buf).digest('hex')
}

function inspectPath(targetPath) {
  let lst
  try {
    lst = lstatSync(targetPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { kind: 'missing' }
    if (err && err.code === 'ELOOP') return { kind: 'eloop' }
    return { kind: 'error', error: err?.message || String(err) }
  }
  if (lst.isSymbolicLink()) {
    try {
      const st = statSync(targetPath)
      const realPath = realpathSync(targetPath)
      if (st.isFile()) return { kind: 'file', isSymlink: true, realPath }
      if (st.isDirectory()) return { kind: 'dir', isSymlink: true, realPath }
      return { kind: 'other', isSymlink: true, realPath }
    } catch (err) {
      if (err && err.code === 'ENOENT') return { kind: 'dangling_symlink', isSymlink: true }
      if (err && err.code === 'ELOOP') return { kind: 'eloop', isSymlink: true }
      return { kind: 'error', isSymlink: true, error: err?.message || String(err) }
    }
  }
  if (lst.isFile()) return { kind: 'file', isSymlink: false }
  if (lst.isDirectory()) return { kind: 'dir', isSymlink: false }
  return { kind: 'other', isSymlink: false }
}

export function expandHome(inputPath, homeDir = os.homedir()) {
  const raw = String(inputPath || '').trim()
  if (!raw) return ''
  if (raw === '~') return homeDir
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(homeDir, raw.slice(2).replace(/\\/g, '/'))
  }
  return raw
}

function readTextLf(filePath) {
  return normalizeLf(readFileSync(filePath, 'utf8'))
}

function readJsonSafe(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    return { ok: true, data: JSON.parse(raw) }
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'invalid_json' }
  }
}

function collectPersonalInstallPlan(kitRoot, targetRoot) {
  const plan = []
  const invalidSources = []
  const pluginDst = path.join(targetRoot, 'plugins', 'antigravity-kit')

  const recordSourceIssue = (rel, src, info) => {
    invalidSources.push({ rel, src, reason: info.kind })
  }

  for (const rel of ['plugin.json', 'hooks.json', 'hooks/lib/config-loader.cjs']) {
    const src = path.join(kitRoot, rel)
    const info = inspectPath(src)
    if (info.kind === 'file') {
      plan.push({
        rel: `plugins/antigravity-kit/${rel}`,
        src,
        dst: path.join(pluginDst, rel),
      })
    } else if (info.kind !== 'missing') {
      recordSourceIssue(`plugins/antigravity-kit/${rel}`, src, info)
    }
  }

  const rulesDir = path.join(kitRoot, 'rules')
  const rulesDirInfo = inspectPath(rulesDir)
  if (rulesDirInfo.kind === 'dir') {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
      const src = path.join(rulesDir, entry.name)
      const info = inspectPath(src)
      if (info.kind === 'file') {
        plan.push({
          rel: `plugins/antigravity-kit/rules/${entry.name}`,
          src,
          dst: path.join(pluginDst, 'rules', entry.name),
        })
      } else if (info.kind !== 'dir' && info.kind !== 'missing') {
        recordSourceIssue(`plugins/antigravity-kit/rules/${entry.name}`, src, info)
      }
    }
  } else if (rulesDirInfo.kind !== 'missing') {
    recordSourceIssue('plugins/antigravity-kit/rules', rulesDir, rulesDirInfo)
  }

  const hooksDir = path.join(kitRoot, 'hooks')
  const hooksDirInfo = inspectPath(hooksDir)
  if (hooksDirInfo.kind === 'dir') {
    for (const entry of readdirSync(hooksDir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.cjs')) continue
      const src = path.join(hooksDir, entry.name)
      const info = inspectPath(src)
      if (info.kind === 'file') {
        plan.push({
          rel: `plugins/antigravity-kit/hooks/${entry.name}`,
          src,
          dst: path.join(pluginDst, 'hooks', entry.name),
        })
      } else if (info.kind !== 'dir' && info.kind !== 'missing') {
        recordSourceIssue(`plugins/antigravity-kit/hooks/${entry.name}`, src, info)
      }
    }
  } else if (hooksDirInfo.kind !== 'missing') {
    recordSourceIssue('plugins/antigravity-kit/hooks', hooksDir, hooksDirInfo)
  }

  const skillsDir = path.join(kitRoot, 'skills')
  const skillsDirInfo = inspectPath(skillsDir)
  if (skillsDirInfo.kind === 'dir') {
    const visitedDirs = new Set()
    const walkSkills = (absDir, relPrefix) => {
      let realDir
      try {
        realDir = realpathSync(absDir)
      } catch (err) {
        recordSourceIssue(`plugins/antigravity-kit/skills/${relPrefix}`, absDir, {
          kind: err?.code === 'ELOOP' ? 'eloop' : 'error',
        })
        return
      }
      if (visitedDirs.has(realDir)) return
      visitedDirs.add(realDir)
      for (const entry of readdirSync(absDir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue
        const absPath = path.join(absDir, entry.name)
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
        const info = inspectPath(absPath)
        if (info.kind === 'dir') {
          walkSkills(absPath, relPath)
        } else if (info.kind === 'file') {
          if (/\.(test|spec)\.[cm]?[jt]s$/i.test(entry.name)) continue
          plan.push({
            rel: `plugins/antigravity-kit/skills/${relPath}`,
            src: absPath,
            dst: path.join(pluginDst, 'skills', relPath),
          })
        } else if (info.kind !== 'missing') {
          recordSourceIssue(`plugins/antigravity-kit/skills/${relPath}`, absPath, info)
        }
      }
    }
    walkSkills(skillsDir, '')
  } else if (skillsDirInfo.kind !== 'missing') {
    recordSourceIssue('plugins/antigravity-kit/skills', skillsDir, skillsDirInfo)
  }

  const wfDir = path.join(kitRoot, 'workflows')
  const wfDirInfo = inspectPath(wfDir)
  if (wfDirInfo.kind === 'dir') {
    for (const entry of readdirSync(wfDir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.py')) continue
      const src = path.join(wfDir, entry.name)
      const info = inspectPath(src)
      if (info.kind === 'file') {
        plan.push({
          rel: `workflows/${entry.name}`,
          src,
          dst: path.join(targetRoot, 'workflows', entry.name),
        })
      } else if (info.kind !== 'dir' && info.kind !== 'missing') {
        recordSourceIssue(`workflows/${entry.name}`, src, info)
      }
    }
  } else if (wfDirInfo.kind !== 'missing') {
    recordSourceIssue('workflows', wfDir, wfDirInfo)
  }

  plan.sort((a, b) => a.rel.localeCompare(b.rel))
  return { plan, invalidSources }
}

function checkKitSelf(repoRoot, kitRoot) {
  const issues = []
  const versions = {}

  const rootPkgPath = path.join(repoRoot, 'package.json')
  const kitPkgPath = path.join(kitRoot, 'package.json')
  const cliEntryPath = path.join(repoRoot, 'bin', 'agent-delivery.mjs')

  const rootPkgInfo = inspectPath(rootPkgPath)
  if (rootPkgInfo.kind === 'file') {
    const parsed = readJsonSafe(rootPkgPath)
    if (!parsed.ok) {
      issues.push({ code: 'invalid_root_package_json', detail: parsed.error })
    } else {
      versions.rootPackage = String(parsed.data?.version || '')
    }
  } else if (rootPkgInfo.kind === 'missing') {
    issues.push({ code: 'missing_root_package_json', path: rootPkgPath })
  } else {
    issues.push({ code: 'invalid_root_package_path', path: rootPkgPath, reason: rootPkgInfo.kind })
  }

  const kitPkgInfo = inspectPath(kitPkgPath)
  if (kitPkgInfo.kind === 'file') {
    const parsed = readJsonSafe(kitPkgPath)
    if (!parsed.ok) {
      issues.push({ code: 'invalid_kit_package_json', detail: parsed.error })
    } else {
      versions.kitPackage = String(parsed.data?.version || '')
    }
  } else if (kitPkgInfo.kind === 'missing') {
    issues.push({ code: 'missing_kit_package_json', path: kitPkgPath })
  } else {
    issues.push({ code: 'invalid_kit_package_path', path: kitPkgPath, reason: kitPkgInfo.kind })
  }

  const cliEntryInfo = inspectPath(cliEntryPath)
  if (cliEntryInfo.kind === 'file') {
    const cliText = readTextLf(cliEntryPath)
    const match = cliText.match(/export\s+const\s+CLI_VERSION\s*=\s*['"]([^'"]+)['"]/)
    if (!match) {
      issues.push({ code: 'missing_cli_version_constant', path: cliEntryPath })
    } else {
      versions.cliEntry = match[1]
    }
  } else if (cliEntryInfo.kind === 'missing') {
    issues.push({ code: 'missing_cli_entry', path: cliEntryPath })
  } else {
    issues.push({ code: 'invalid_cli_entry_path', path: cliEntryPath, reason: cliEntryInfo.kind })
  }

  const versionValues = Object.values(versions).filter(Boolean)
  if (
    versions.rootPackage &&
    versions.kitPackage &&
    versions.cliEntry &&
    new Set(versionValues).size !== 1
  ) {
    issues.push({
      code: 'version_mismatch',
      versions,
    })
  }

  for (const spec of REQUIRED_KIT_INVARIANTS) {
    const abs = path.join(kitRoot, spec.rel)
    const info = inspectPath(abs)
    if (info.kind === 'missing') {
      issues.push({ code: 'missing_kit_asset', rel: spec.rel })
      continue
    }
    if (info.kind !== 'file') {
      issues.push({ code: 'invalid_kit_asset', rel: spec.rel, reason: info.kind })
      continue
    }
    const text = readTextLf(abs)
    for (const req of spec.requiredSnippets) {
      if (!text.includes(req)) {
        issues.push({ code: 'missing_kit_invariant', rel: spec.rel, snippet: req })
      }
    }
    for (const forbidden of spec.forbiddenSnippets) {
      if (text.includes(forbidden)) {
        issues.push({ code: 'forbidden_kit_snippet', rel: spec.rel, snippet: forbidden })
      }
    }
  }

  return {
    status: issues.length === 0 ? 'aligned' : 'drifted',
    version: versions.kitPackage || versions.rootPackage || null,
    versions,
    issues,
  }
}

function checkPersonalInstall(kitRoot, targetRoot) {
  const { plan, invalidSources } = collectPersonalInstallPlan(kitRoot, targetRoot)
  const missing = []
  const drifted = []
  let alignedCount = 0

  for (const bad of invalidSources) {
    drifted.push(`${bad.rel} (${bad.reason})`)
  }

  for (const item of plan) {
    const dstInfo = inspectPath(item.dst)
    if (dstInfo.kind === 'missing') {
      missing.push(item.rel)
      continue
    }
    if (dstInfo.kind !== 'file') {
      drifted.push(item.rel)
      continue
    }
    const srcHash = sha256File(item.src)
    const dstHash = sha256File(item.dst)
    if (srcHash !== dstHash) {
      drifted.push(item.rel)
    } else {
      alignedCount += 1
    }
  }

  return {
    enabled: true,
    status: missing.length === 0 && drifted.length === 0 ? 'aligned' : 'drifted',
    targetRoot,
    total: plan.length,
    aligned: alignedCount,
    missing,
    drifted,
    ...(invalidSources.length > 0 ? { invalidSources } : {}),
  }
}

function isContainedRelative(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function resolveInsideRoot(rootDir, relPath) {
  const normalizedRel = String(relPath || '').replace(/\\/g, '/')
  if (!normalizedRel || path.isAbsolute(normalizedRel) || /^[A-Za-z]:/.test(normalizedRel) || normalizedRel.startsWith('//')) {
    return { ok: false, reason: 'invalid_kit_source_path' }
  }
  const absRoot = path.resolve(rootDir)
  const absTarget = path.resolve(absRoot, normalizedRel)
  if (!isContainedRelative(absRoot, absTarget)) {
    return { ok: false, reason: 'kit_source_out_of_root' }
  }
  let realRoot
  try {
    realRoot = realpathSync(absRoot)
  } catch (err) {
    return { ok: false, reason: err?.code === 'ELOOP' ? 'kit_root_symlink_cycle' : 'missing_kit_root' }
  }
  const info = inspectPath(absTarget)
  if (info.kind === 'eloop') return { ok: false, reason: 'kit_source_symlink_cycle' }
  if (info.kind === 'dangling_symlink') return { ok: false, reason: 'kit_source_dangling_symlink' }
  if (info.kind === 'missing') return { ok: false, reason: 'missing_kit_source' }
  if (info.kind !== 'file') return { ok: false, reason: 'kit_source_not_file' }
  let realTarget
  try {
    realTarget = realpathSync(absTarget)
  } catch (err) {
    return { ok: false, reason: err?.code === 'ELOOP' ? 'kit_source_symlink_cycle' : 'missing_kit_source' }
  }
  if (!isContainedRelative(realRoot, realTarget)) {
    return { ok: false, reason: 'kit_source_out_of_root' }
  }
  return { ok: true, path: realTarget }
}

function checkEnterpriseMirrors(kitRoot, driftSyncCfg, homeDir) {
  const mirrors = Array.isArray(driftSyncCfg?.mirrors) ? driftSyncCfg.mirrors : []
  const results = []
  const registeredRels = new Set()
  let alignedCount = 0
  let driftedCount = 0

  for (const mirror of mirrors) {
    const id = String(mirror?.id || mirror?.kitRel || 'unnamed')
    const mode = String(mirror?.mode || '')
    const kitRel = String(mirror?.kitRel || '').trim()
    const localPath = expandHome(mirror?.localPath, homeDir)
    if (kitRel) registeredRels.add(kitRel)

    if (!kitRel || !localPath || (mode !== 'exact' && mode !== 'invariants')) {
      driftedCount += 1
      results.push({ id, mode: mode || 'invalid', status: 'drifted', reason: 'invalid_mirror_spec' })
      continue
    }

    const srcResolved = resolveInsideRoot(kitRoot, kitRel)
    if (!srcResolved.ok) {
      driftedCount += 1
      results.push({ id, mode, kitRel, localPath, status: 'drifted', reason: srcResolved.reason })
      continue
    }
    const srcAbs = srcResolved.path

    const localInfo = inspectPath(localPath)
    if (localInfo.kind !== 'file') {
      driftedCount += 1
      const reason =
        localInfo.kind === 'missing'
          ? 'missing_local_file'
          : localInfo.kind === 'eloop'
            ? 'local_symlink_cycle'
            : localInfo.kind === 'dangling_symlink'
              ? 'local_dangling_symlink'
              : 'local_path_not_file'
      results.push({ id, mode, kitRel, localPath, status: 'drifted', reason })
      continue
    }

    if (mode === 'exact') {
      const srcHash = sha256File(srcAbs)
      const dstHash = sha256File(localPath)
      if (srcHash !== dstHash) {
        driftedCount += 1
        results.push({ id, mode, kitRel, localPath, status: 'drifted', reason: 'sha256_mismatch' })
      } else {
        alignedCount += 1
        results.push({ id, mode, kitRel, localPath, status: 'aligned' })
      }
      continue
    }

    // mode === 'invariants'
    const text = readTextLf(localPath)
    const requiredSnippets = Array.isArray(mirror.requiredSnippets) ? mirror.requiredSnippets : []
    const forbiddenSnippets = Array.isArray(mirror.forbiddenSnippets) ? mirror.forbiddenSnippets : []
    const missingSnippets = requiredSnippets.filter((s) => !text.includes(normalizeLf(String(s))))
    const hitForbidden = forbiddenSnippets.filter((s) => text.includes(normalizeLf(String(s))))

    if (missingSnippets.length > 0 || hitForbidden.length > 0) {
      driftedCount += 1
      results.push({
        id,
        mode,
        kitRel,
        localPath,
        status: 'drifted',
        missingSnippets,
        hitForbidden,
      })
    } else {
      alignedCount += 1
      results.push({ id, mode, kitRel, localPath, status: 'aligned' })
    }
  }

  const missingRequiredMirrors = REQUIRED_ENTERPRISE_MIRROR_RELS.filter((rel) => !registeredRels.has(rel))
  const hasDrift = driftedCount > 0 || missingRequiredMirrors.length > 0

  return {
    enabled: true,
    status: hasDrift ? 'drifted' : 'aligned',
    total: results.length,
    aligned: alignedCount,
    drifted: driftedCount,
    missingRequiredMirrors,
    mirrors: results,
  }
}

export function runKitDriftCheck(options = {}) {
  const homeDir = options.homeDir || os.homedir()
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT)
  const kitRoot = path.resolve(options.kitRoot || path.join(repoRoot, 'packages', 'antigravity-kit'))
  const configPath = path.resolve(
    expandHome(options.configPath || path.join(homeDir, '.config', 'antigravity-kit', 'local.env.json'), homeDir),
  )
  const targetRoot = path.resolve(
    expandHome(options.targetRoot || path.join(homeDir, '.gemini', 'config'), homeDir),
  )
  const selfOnly = Boolean(options.selfOnly)
  const strict = Boolean(options.strict)

  const kitSelf = checkKitSelf(repoRoot, kitRoot)

  if (selfOnly) {
    const status = kitSelf.status === 'aligned' ? 'aligned' : 'drifted'
    return {
      status,
      exitCode: status === 'aligned' ? 0 : 2,
      selfOnly: true,
      strict,
      kitRoot,
      kitSelf,
      configStatus: 'skipped',
      personalInstall: { enabled: false, status: 'skipped' },
      enterpriseMirrors: { enabled: false, status: 'skipped' },
    }
  }

  const configInfo = inspectPath(configPath)
  if (configInfo.kind === 'missing') {
    const status = kitSelf.status !== 'aligned' || strict ? 'drifted' : 'aligned'
    return {
      status,
      exitCode: status === 'aligned' ? 0 : 2,
      selfOnly: false,
      strict,
      kitRoot,
      configPath,
      targetRoot,
      kitSelf,
      configStatus: 'missing',
      personalInstall: { enabled: false, status: 'skipped' },
      enterpriseMirrors: { enabled: false, status: 'skipped' },
    }
  }
  if (configInfo.kind !== 'file') {
    return {
      status: 'error',
      exitCode: 1,
      selfOnly: false,
      strict,
      kitRoot,
      configPath,
      targetRoot,
      kitSelf,
      configStatus: 'invalid_config_path',
      error: `invalid_config_path:${configInfo.kind}`,
      personalInstall: { enabled: false, status: 'skipped' },
      enterpriseMirrors: { enabled: false, status: 'skipped' },
    }
  }

  const parsedCfg = readJsonSafe(configPath)
  if (!parsedCfg.ok || !parsedCfg.data || typeof parsedCfg.data !== 'object' || Array.isArray(parsedCfg.data)) {
    return {
      status: 'error',
      exitCode: 1,
      selfOnly: false,
      strict,
      kitRoot,
      configPath,
      targetRoot,
      kitSelf,
      configStatus: 'invalid_json',
      error: parsedCfg.error || 'config_root_must_be_object',
      personalInstall: { enabled: false, status: 'skipped' },
      enterpriseMirrors: { enabled: false, status: 'skipped' },
    }
  }

  const cfg = parsedCfg.data
  const profile = String(cfg.profile || '').trim()
  if (profile !== 'personal' && profile !== 'enterprise') {
    return {
      status: 'error',
      exitCode: 1,
      selfOnly: false,
      strict,
      kitRoot,
      configPath,
      targetRoot,
      kitSelf,
      configStatus: 'invalid_profile',
      error: `invalid_profile:${profile || 'empty'}`,
      personalInstall: { enabled: false, status: 'skipped' },
      enterpriseMirrors: { enabled: false, status: 'skipped' },
    }
  }

  const personalInstall =
    profile === 'personal'
      ? checkPersonalInstall(kitRoot, targetRoot)
      : { enabled: false, status: 'skipped' }

  const driftSync = cfg.driftSync
  let enterpriseMirrors = { enabled: false, status: 'skipped' }
  if (driftSync && driftSync.enabled === true) {
    if (!Array.isArray(driftSync.mirrors)) {
      return {
        status: 'error',
        exitCode: 1,
        selfOnly: false,
        strict,
        kitRoot,
        configPath,
        targetRoot,
        kitSelf,
        configStatus: 'invalid_drift_sync_mirrors',
        error: 'driftSync.mirrors must be an array when driftSync.enabled is true',
        personalInstall,
        enterpriseMirrors: { enabled: true, status: 'error' },
      }
    }
    enterpriseMirrors = checkEnterpriseMirrors(kitRoot, driftSync, homeDir)
  }

  const hasDrift =
    kitSelf.status !== 'aligned' ||
    personalInstall.status === 'drifted' ||
    enterpriseMirrors.status === 'drifted'

  const status = hasDrift ? 'drifted' : 'aligned'
  return {
    status,
    exitCode: status === 'aligned' ? 0 : 2,
    selfOnly: false,
    strict,
    profile,
    kitRoot,
    configPath,
    targetRoot,
    kitSelf,
    configStatus: 'aligned',
    personalInstall,
    enterpriseMirrors,
  }
}

function parseCliArgs(argv) {
  const opts = {
    selfOnly: false,
    asJson: false,
    strict: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--self') {
      opts.selfOnly = true
    } else if (arg === '--json') {
      opts.asJson = true
    } else if (arg === '--strict') {
      opts.strict = true
    } else if (arg === '--kit-root') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --kit-root')
      opts.kitRoot = argv[++i]
    } else if (arg === '--config') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --config')
      opts.configPath = argv[++i]
    } else if (arg === '--target-root') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --target-root')
      opts.targetRoot = argv[++i]
    } else if (arg === '--repo-root') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --repo-root')
      opts.repoRoot = argv[++i]
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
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
        'Usage: node scripts/check-kit-drift.mjs [options]',
        '  --kit-root <dir>      Kit root directory (default: packages/antigravity-kit)',
        '  --config <path>       Local override JSON (default: ~/.config/antigravity-kit/local.env.json)',
        '  --target-root <dir>   Target Antigravity config root (default: ~/.gemini/config)',
        '  --self                Audit kit self-consistency and invariants only',
        '  --strict              Treat missing local config as drift (exit 2)',
        '  --json                Output machine-readable JSON',
      ].join('\n'),
    )
    return
  }

  const report = runKitDriftCheck(opts)
  if (opts.asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    console.log(
      `antigravity-kit drift check: ${report.status.toUpperCase()} (version=${report.kitSelf.version || 'unknown'}, config=${report.configStatus})`,
    )
    if (report.kitSelf.issues.length > 0) {
      console.log(`  kitSelf issues: ${JSON.stringify(report.kitSelf.issues)}`)
    }
    if (report.personalInstall.enabled) {
      console.log(
        `  personalInstall: ${report.personalInstall.aligned}/${report.personalInstall.total} aligned, missing=${report.personalInstall.missing.length}, drifted=${report.personalInstall.drifted.length}`,
      )
    }
    if (report.enterpriseMirrors.enabled) {
      console.log(
        `  enterpriseMirrors: ${report.enterpriseMirrors.aligned}/${report.enterpriseMirrors.total} aligned, drifted=${report.enterpriseMirrors.drifted}, missingRequired=${(report.enterpriseMirrors.missingRequiredMirrors || []).length}`,
      )
    }
    if (report.error) {
      console.error(`  error: ${report.error}`)
    }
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
