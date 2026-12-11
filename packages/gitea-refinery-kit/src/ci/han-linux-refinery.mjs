#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  DEFAULT_REQUIRED_CONTEXT,
  giteaRequest,
  mergePullRequest,
  parseRepoFromRemoteUrl,
  resolveToken,
  sanitizeSecret,
  validateBaseUrl,
  validateRepoSlug,
} from '../gitea-pr.mjs'
import {
  executeL0MergeTrain,
  fetchOpenPrCandidatesFromGitea,
  planMergeTrain,
} from './batch-merge-train.mjs'
import { checkGitEfMigrationHistory } from './classify-ef-migrations.mjs'
import {
  createForgeClient,
  detectForgeType,
  resolveAuthToken,
} from './forge-adapter.mjs'

const SHA40_RE = /^[a-f0-9]{40}$/i
const BLOCKED_SINGLE_LABELS = new Set(['hotfix', 'do-not-merge', 'blocked', 'hold', 'wip', 'manual-merge'])
const L2_MIGRATION_APPROVED_LABEL = 'l2-migration-approved'
const DEFAULT_MIGRATION_ROOT = (
  process.env.REFINERY_MIGRATION_ROOT ||
  process.env.EF_MIGRATION_ROOT ||
  'src/Acme.EntityFrameworkCore/Migrations'
)
  .replace(/\\/g, '/')
  .replace(/\/+$/, '')
const MIGRATION_PATH_PREFIX = `${DEFAULT_MIGRATION_ROOT}/`
const VERSION_BOUNDARY_ALLOW_PATH = 'scripts/ci/ef-version-boundary.allow'

function assertOk(resp, action, token) {
  if (resp && resp.status >= 200 && resp.status < 300) return
  const msg = resp?.json?.message || resp?.text?.trim() || `HTTP ${resp?.status ?? 0}`
  throw new Error(`${action}失败 (HTTP ${resp?.status ?? 0}): ${sanitizeSecret(msg, token)}`)
}

function tryGit(repoRoot, args) {
  if (!repoRoot || !existsSync(repoRoot)) return { ok: false, stdout: '' }
  try {
    const stdout = execFileSync('git', ['-C', repoRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return { ok: true, stdout }
  } catch {
    return { ok: false, stdout: '' }
  }
}

export function acquireLockFile(lockPath, { staleMs = 15 * 60 * 1000, nowMs = Date.now() } = {}) {
  if (!lockPath) return () => {}
  const target = resolve(lockPath)
  mkdirSync(dirname(target), { recursive: true })

  const tryCreate = () => {
    const fd = openSync(target, 'wx')
    try {
      const meta = JSON.stringify({ pid: process.pid, acquiredAtMs: nowMs, acquiredAt: new Date(nowMs).toISOString() })
      writeFileSync(fd, `${meta}\n`, 'utf8')
    } finally {
      closeSync(fd)
    }
  }

  try {
    tryCreate()
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err
    let isStale = false
    try {
      const raw = JSON.parse(readFileSync(target, 'utf8'))
      const age = nowMs - Number(raw?.acquiredAtMs || 0)
      if (!Number.isFinite(age) || age > staleMs) {
        isStale = true
      } else if (Number.isInteger(raw?.pid) && raw.pid > 0 && raw.pid !== process.pid) {
        try {
          process.kill(raw.pid, 0)
        } catch (killErr) {
          if (killErr?.code === 'ESRCH') isStale = true
        }
      }
    } catch {
      isStale = true
    }
    if (!isStale) {
      throw new Error(`Refinery 锁已被活跃实例持有: ${target}`)
    }
    try {
      unlinkSync(target)
    } catch {}
    tryCreate()
  }

  let released = false
  return () => {
    if (released) return
    released = true
    try {
      unlinkSync(target)
    } catch {}
  }
}

function atomicWriteJson(filePath, data) {
  const target = resolve(filePath)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  renameSync(tmp, target)
}

function appendJsonl(filePath, record) {
  const target = resolve(filePath)
  mkdirSync(dirname(target), { recursive: true })
  appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8')
}

export function summarizeRefineryCandidates(candidates = []) {
  const counts = {
    total: candidates.length,
    ready: 0,
    running: 0,
    waiting: 0,
    stale_base: 0,
    conflict: 0,
    failed: 0,
    draft: 0,
    skipped: 0,
  }
  const readyPrs = []
  for (const c of candidates) {
    const state = String(c?.gateState || 'waiting')
    if (Object.prototype.hasOwnProperty.call(counts, state)) {
      counts[state] += 1
    } else {
      counts.waiting += 1
    }
    if (state === 'ready') {
      readyPrs.push(c)
    }
  }
  readyPrs.sort((a, b) => a.number - b.number)
  return { counts, readyPrs }
}

function ensureLocalObjectsForTrain(repoRoot, base, candidates) {
  if (!repoRoot || !existsSync(repoRoot)) return { available: false, reason: 'no_repo_root' }
  const isGit = tryGit(repoRoot, ['rev-parse', '--git-dir'])
  if (!isGit.ok) return { available: false, reason: 'not_a_git_repo' }
  tryGit(repoRoot, ['fetch', '--quiet', 'origin', base])
  const missingShas = []
  for (const pr of candidates) {
    if (pr.gateState !== 'ready') continue
    const sha = String(pr.headSha || '').trim()
    if (!SHA40_RE.test(sha)) continue
    const hasObj = tryGit(repoRoot, ['cat-file', '-e', `${sha}^{commit}`]).ok
    if (!hasObj && pr.headRefName) {
      tryGit(repoRoot, ['fetch', '--quiet', 'origin', `${pr.headRefName}:refs/remotes/origin/pr/${pr.number}`])
    }
    if (!tryGit(repoRoot, ['cat-file', '-e', `${sha}^{commit}`]).ok) {
      missingShas.push(pr.number)
    }
  }
  return { available: missingShas.length === 0, reason: missingShas.length === 0 ? 'ok' : 'missing_pr_objects', missingShas }
}

function hasL2ApprovedLabel(pr) {
  const labels = Array.isArray(pr?.labels) ? pr.labels : []
  return labels.some(l => String(typeof l === 'string' ? l : l?.name || '').trim().toLowerCase() === L2_MIGRATION_APPROVED_LABEL)
}

async function evaluatePrL2MigrationGate({
  pr,
  repoRoot,
  baseSha,
  gitSync,
  baseUrl,
  repo,
  token,
  caCertPath,
  giteaRequestFn,
  forgeClient = null,
  classifyEfMigrationFn,
}) {
  if (hasL2ApprovedLabel(pr)) {
    return { blocked: false, reason: 'l2_migration_approved_label' }
  }

  const headSha = String(pr?.headSha || '').trim()
  if (typeof classifyEfMigrationFn === 'function') {
    const res = await classifyEfMigrationFn({ repoRoot, baseRef: baseSha, headRef: headSha, pr })
    if (res && (res.level === 'L2' || res.autoDeployEligible === false || res.ok === false)) {
      return { blocked: true, reason: 'needs_human_l2_migration', summary: res.summary || '' }
    }
    return { blocked: false, reason: res?.level || 'ok' }
  }

  if (repoRoot && existsSync(repoRoot) && tryGit(repoRoot, ['rev-parse', '--git-dir']).ok) {
    if (SHA40_RE.test(baseSha) && SHA40_RE.test(headSha)) {
      if (gitSync && !tryGit(repoRoot, ['cat-file', '-e', `${headSha}^{commit}`]).ok && pr?.headRefName) {
        tryGit(repoRoot, ['fetch', '--quiet', 'origin', `${pr.headRefName}:refs/remotes/origin/pr/${pr.number}`])
      }
      if (
        tryGit(repoRoot, ['cat-file', '-e', `${baseSha}^{commit}`]).ok &&
        tryGit(repoRoot, ['cat-file', '-e', `${headSha}^{commit}`]).ok
      ) {
        const migDiff = tryGit(repoRoot, [
          'diff',
          '--name-only',
          `${baseSha}..${headSha}`,
          '--',
          DEFAULT_MIGRATION_ROOT,
          VERSION_BOUNDARY_ALLOW_PATH,
        ])
        const changedMigFiles = migDiff.ok ? migDiff.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : []
        if (changedMigFiles.length > 0) {
          if (changedMigFiles.includes(VERSION_BOUNDARY_ALLOW_PATH) && changedMigFiles.some(f => f.startsWith(MIGRATION_PATH_PREFIX))) {
            return { blocked: true, reason: 'needs_human_l2_migration', summary: 'ef-version-boundary rewrite requires human approval' }
          }
          const res = checkGitEfMigrationHistory({ repoRoot, baseRef: baseSha, headRef: headSha })
          if (res && (res.level === 'L2' || res.autoDeployEligible === false || res.ok === false)) {
            return { blocked: true, reason: 'needs_human_l2_migration', summary: res.summary || '' }
          }
        }
        return { blocked: false, reason: 'checked_git' }
      }
    }
  }

  // 无本地完整 Git 对象时尝试只读查询 PR 文件清单（若 API 返回数组则做保守路径判定）
  const readFilesList = async () => {
    if (forgeClient && pr?.number) {
      return forgeClient.listPullRequestFiles(pr.number)
    }
    if (typeof giteaRequestFn === 'function' && pr?.number) {
      const filesResp = await giteaRequestFn({
        baseUrl,
        path: `/api/v1/repos/${repo}/pulls/${pr.number}/files`,
        token,
        caCertPath,
      })
      if (filesResp?.status >= 200 && filesResp?.status < 300 && Array.isArray(filesResp.json)) {
        return filesResp.json
      }
    }
    return null
  }
  try {
    const fileItems = await readFilesList()
    if (Array.isArray(fileItems)) {
      const touched = fileItems
        .map(item => String(item?.filename || item?.path || '').replace(/\\/g, '/'))
        .filter(f => f.startsWith(MIGRATION_PATH_PREFIX) || f === VERSION_BOUNDARY_ALLOW_PATH)
      if (touched.length > 0) {
        return { blocked: true, reason: 'needs_human_l2_migration', summary: 'migration files changed without local git inspection' }
      }
    }
  } catch {
    // 忽略旧桩函数不支持 /files 路由的情况
  }

  return { blocked: false, reason: 'unchecked_no_migration' }
}

export async function fetchOpenPrCandidatesFromForge({
  forgeClient,
  baseRefName = 'master',
  baseSha = '',
  requiredContext = '',
}) {
  const prs = await forgeClient.listOpenPullRequests({ base: baseRefName })
  const out = []
  for (const pr of Array.isArray(prs) ? prs : []) {
    const headSha = String(pr?.head?.sha || '').trim().toLowerCase()
    const prBaseSha = String(pr?.base?.sha || '').trim().toLowerCase()
    const labels = Array.isArray(pr?.labels)
      ? pr.labels.map(l => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
      : []
    const staleBase = Boolean(prBaseSha && baseSha && prBaseSha !== String(baseSha).trim().toLowerCase())

    let gateState = 'waiting'
    let gateReason = 'awaiting_checks'
    if (pr?.draft) {
      gateState = 'draft'
      gateReason = 'pr_is_draft'
    } else if (pr?.mergeable === false) {
      gateState = 'conflict'
      gateReason = 'merge_conflict'
    } else if (!SHA40_RE.test(headSha)) {
      gateState = 'waiting'
      gateReason = 'missing_head_sha'
    } else {
      const checks = await forgeClient.getCommitChecks(headSha, { requiredContext })
      if (checks.requiredContextMet) {
        gateState = 'ready'
        gateReason = 'checks_passed'
      } else if (checks.failedChecks.length > 0) {
        gateState = 'failed'
        gateReason = 'checks_failed'
      } else {
        gateState = 'running'
        gateReason = 'checks_pending'
      }
    }

    out.push({
      number: pr.number,
      title: pr.title || '',
      draft: Boolean(pr.draft),
      headRefName: pr?.head?.ref || '',
      headSha,
      labels,
      gateState,
      staleBase,
      gateReason,
    })
  }
  return out.sort((a, b) => a.number - b.number)
}

export function renderRefineryPrometheusMetrics(report) {
  const counts = report?.counts || {}
  const epochSec = Math.floor((Date.parse(report?.timestamp || '') || Date.now()) / 1000)
  const mergedCount = Array.isArray(report?.mergedPrs) ? report.mergedPrs.length : 0
  const lines = [
    '# HELP han_linux_refinery_last_run_timestamp_seconds Unix timestamp of last Linux Refinery cycle.',
    '# TYPE han_linux_refinery_last_run_timestamp_seconds gauge',
    `han_linux_refinery_last_run_timestamp_seconds ${epochSec}`,
    '# HELP han_linux_refinery_dry_run Whether Linux Refinery ran in dry-run shadow mode (1=yes, 0=live).',
    '# TYPE han_linux_refinery_dry_run gauge',
    `han_linux_refinery_dry_run ${report?.dryRun ? 1 : 0}`,
    '# HELP han_linux_refinery_open_prs Total open PRs targeting base branch.',
    '# TYPE han_linux_refinery_open_prs gauge',
    `han_linux_refinery_open_prs ${Number(counts.total || 0)}`,
    '# HELP han_linux_refinery_ready_prs Open PRs passing required gate and ready to merge.',
    '# TYPE han_linux_refinery_ready_prs gauge',
    `han_linux_refinery_ready_prs ${Number(counts.ready || 0)}`,
    '# HELP han_linux_refinery_running_prs Open PRs currently running required CI gate.',
    '# TYPE han_linux_refinery_running_prs gauge',
    `han_linux_refinery_running_prs ${Number(counts.running || 0)}`,
    '# HELP han_linux_refinery_failed_prs Open PRs currently failing required CI gate.',
    '# TYPE han_linux_refinery_failed_prs gauge',
    `han_linux_refinery_failed_prs ${Number(counts.failed || 0)}`,
    '# HELP han_linux_refinery_conflict_prs Open PRs with merge conflicts.',
    '# TYPE han_linux_refinery_conflict_prs gauge',
    `han_linux_refinery_conflict_prs ${Number(counts.conflict || 0)}`,
    '# HELP han_linux_refinery_merged_prs_last_cycle Number of PRs merged in the last Refinery cycle.',
    '# TYPE han_linux_refinery_merged_prs_last_cycle gauge',
    `han_linux_refinery_merged_prs_last_cycle ${mergedCount}`,
    '# HELP han_linux_refinery_cycle_failed Whether last Refinery cycle hit a merge error (1=failed, 0=ok).',
    '# TYPE han_linux_refinery_cycle_failed gauge',
    `han_linux_refinery_cycle_failed ${report?.failedPr != null ? 1 : 0}`,
  ]
  return `${lines.join('\n')}\n`
}

function atomicWriteText(filePath, content) {
  const target = resolve(filePath)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, target)
}

export async function runRefineryCycle({
  baseUrl = '',
  forgeType = '',
  repo,
  token,
  caCertPath = '',
  allowHttpLoopback = false,
  base = 'master',
  requiredContext = DEFAULT_REQUIRED_CONTEXT,
  repoRoot = '',
  dryRun = false,
  batchMerge = true,
  minBatchSize = 2,
  maxBatchApply = 3,
  method = 'squash',
  deleteBranch = true,
  gitSync = true,
  stateFile = '',
  auditFile = '',
  lockFile = '',
  promFile = '',
  giteaRequestFn = giteaRequest,
  fetchCandidatesFn = fetchOpenPrCandidatesFromGitea,
  planMergeTrainFn = planMergeTrain,
  executeL0MergeTrainFn = executeL0MergeTrain,
  mergePullRequestFn = mergePullRequest,
  classifyEfMigrationFn = null,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
} = {}) {
  const explicitForge = String(forgeType || '').trim().toLowerCase()
  const resolvedForge = detectForgeType({ baseUrl, forgeType: explicitForge })
  const useForgeAdapter = resolvedForge === 'github' || explicitForge === 'forgejo'
  const forgeClient = useForgeAdapter
    ? createForgeClient({
        forgeType: resolvedForge,
        baseUrl,
        repo,
        token,
        fetchImpl,
      })
    : null
  const validBaseUrl = forgeClient ? forgeClient.baseUrl : validateBaseUrl(baseUrl, { allowHttpLoopback })
  const validRepo = forgeClient ? forgeClient.repo : validateRepoSlug(repo)
  const releaseLock = acquireLockFile(lockFile)

  try {
    let baseSha
    if (forgeClient) {
      baseSha = await forgeClient.getBranchHeadSha(base)
    } else {
      const branchResp = await giteaRequestFn({
        baseUrl: validBaseUrl,
        path: `/api/v1/repos/${validRepo}/branches/${encodeURIComponent(base)}`,
        token,
        caCertPath,
      })
      assertOk(branchResp, `读取基准分支 ${base}`, token)
      baseSha = String(branchResp?.json?.commit?.id || '').trim().toLowerCase()
      if (!SHA40_RE.test(baseSha)) {
        throw new Error(`基准分支 ${base} 缺少有效的 40 位 commit id: ${baseSha || '<空>'}`)
      }
    }

    const candidates =
      forgeClient && fetchCandidatesFn === fetchOpenPrCandidatesFromGitea
        ? await fetchOpenPrCandidatesFromForge({
            forgeClient,
            baseRefName: base,
            baseSha,
            requiredContext,
          })
        : await fetchCandidatesFn({
            baseUrl: validBaseUrl,
            repo: validRepo,
            token,
            caCertPath,
            baseRefName: base,
            baseSha,
            requiredContext,
            allowHttpLoopback,
          })

    const sortedCandidates = [...candidates].sort((a, b) => a.number - b.number)
    const { counts, readyPrs } = summarizeRefineryCandidates(sortedCandidates)
    const autoMergeEligibleReadyPrs = readyPrs.filter(pr => {
      const labels = Array.isArray(pr.labels) ? pr.labels.map(l => String(l).toLowerCase()) : []
      return !labels.some(l => BLOCKED_SINGLE_LABELS.has(l))
    })

    let action = 'idle'
    let actionReason = 'no_ready_prs'
    let trainSummary = null
    let mergedPrs = []
    let wouldMergePrs = []
    let skippedPrs = []
    let failedPr = null

    let triedBatch = false
    if (!forgeClient && batchMerge && autoMergeEligibleReadyPrs.length >= minBatchSize && repoRoot) {
      const objState = gitSync
        ? ensureLocalObjectsForTrain(repoRoot, base, autoMergeEligibleReadyPrs)
        : { available: tryGit(repoRoot, ['cat-file', '-e', `${baseSha}^{commit}`]).ok }
      if (objState.available) {
        triedBatch = true
        const plan = planMergeTrainFn({
          repoRoot,
          baseSha,
          candidates: sortedCandidates,
          maxBatchSize: 6,
          allowFetch: false,
        })
        const execRes = await executeL0MergeTrainFn({
          plan,
          baseUrl: validBaseUrl,
          repo: validRepo,
          token,
          caCertPath,
          allowHttpLoopback,
          minBatchSize,
          maxApply: maxBatchApply,
          dryRun,
        })
        trainSummary = {
          combinedMigrationRisk: plan.combinedMigrationRisk,
          trainBatch: (plan.trainBatch || []).map(p => p.number),
          deferred: (plan.deferred || []).map(p => ({ number: p.number, reason: p.reason })),
          execReason: execRes.reason,
          savedMasterCiRuns: execRes.savedMasterCiRuns || 0,
        }
        if (execRes.eligible) {
          wouldMergePrs = execRes.wouldMergePrs || []
          mergedPrs = execRes.mergedPrs || []
          skippedPrs = execRes.skippedPrs || []
          failedPr = execRes.failedPr || null
          action = dryRun
            ? 'batch_planned'
            : failedPr
              ? 'batch_partial'
              : 'batch_merged'
          actionReason = execRes.reason
        } else {
          actionReason = execRes.reason
        }
      } else {
        trainSummary = { skippedReason: objState.reason, missingShas: objState.missingShas || [] }
      }
    }

    if (action === 'idle' && autoMergeEligibleReadyPrs.length > 0) {
      let nextPr = null
      for (const cand of autoMergeEligibleReadyPrs) {
        const l2Gate = await evaluatePrL2MigrationGate({
          pr: cand,
          repoRoot,
          baseSha,
          gitSync,
          baseUrl: validBaseUrl,
          repo: validRepo,
          token,
          caCertPath,
          giteaRequestFn,
          forgeClient,
          classifyEfMigrationFn,
        })
        if (l2Gate.blocked) {
          skippedPrs.push({
            number: cand.number,
            headSha: cand.headSha,
            reason: l2Gate.reason,
            summary: l2Gate.summary || '',
          })
          continue
        }
        nextPr = cand
        break
      }

      if (!nextPr) {
        action = 'idle'
        actionReason = 'blocked_l2_migration_requires_human'
      } else if (dryRun) {
        action = 'single_planned'
        actionReason = triedBatch ? `${actionReason}_fallback_single_fifo` : 'single_ready_fifo'
        wouldMergePrs = [nextPr.number]
      } else {
        try {
          const mRes =
            forgeClient && mergePullRequestFn === mergePullRequest
              ? await forgeClient.mergePullRequest(nextPr.number, {
                  method,
                  expectedHeadSha: nextPr.headSha,
                  deleteBranch,
                })
              : await mergePullRequestFn({
                  baseUrl: validBaseUrl,
                  repo: validRepo,
                  prNumber: nextPr.number,
                  method,
                  deleteBranch,
                  token,
                  caCertPath,
                })
          action = 'single_merged'
          actionReason = mRes?.already_merged ? 'already_merged' : 'single_ready_fifo'
          if (
            forgeClient?.forgeType === 'github' &&
            deleteBranch &&
            nextPr.headRefName &&
            typeof forgeClient.deleteBranch === 'function'
          ) {
            try {
              await forgeClient.deleteBranch(nextPr.headRefName)
            } catch {
              // 分支可能刚被删除或受保护：合入已成功，不阻断本轮
            }
          }
          mergedPrs = [
            {
              number: nextPr.number,
              headSha: nextPr.headSha,
              headRefName: nextPr.headRefName || '',
              alreadyMerged: Boolean(mRes?.already_merged),
            },
          ]
        } catch (err) {
          action = 'single_merge_failed'
          actionReason = 'merge_rejected'
          failedPr = {
            number: nextPr.number,
            headSha: nextPr.headSha,
            error: sanitizeSecret(err?.message || String(err), token),
          }
        }
      }
    }

    const report = {
      schemaVersion: 1,
      timestamp: now().toISOString(),
      forge: resolvedForge,
      repo: validRepo,
      base,
      baseSha,
      requiredContext,
      dryRun: Boolean(dryRun),
      action,
      actionReason,
      counts,
      wouldMergePrs,
      mergedPrs,
      skippedPrs,
      failedPr,
      trainSummary,
      items: sortedCandidates.map(c => ({
        number: c.number,
        headRefName: c.headRefName,
        headSha: c.headSha ? c.headSha.slice(0, 12) : '',
        gateState: c.gateState,
        staleBase: Boolean(c.staleBase),
        gateReason: c.gateReason,
      })),
    }

    if (stateFile) {
      atomicWriteJson(stateFile, report)
    }
    if (promFile) {
      atomicWriteText(promFile, renderRefineryPrometheusMetrics(report))
    }
    if (auditFile) {
      appendJsonl(auditFile, {
        ts: report.timestamp,
        repo: report.repo,
        base: report.base,
        baseSha: report.baseSha.slice(0, 12),
        dryRun: report.dryRun,
        action: report.action,
        actionReason: report.actionReason,
        counts: report.counts,
        wouldMergePrs: report.wouldMergePrs,
        mergedPrs: report.mergedPrs.map(m => m.number),
        failedPr: report.failedPr ? report.failedPr.number : null,
      })
    }

    return report
  } finally {
    releaseLock()
  }
}

function parseCliArgs(argv) {
  const flags = {}
  const boolFlags = new Set([
    'dry-run',
    'daemon',
    'once',
    'json',
    'help',
    'allow-http-loopback',
    'no-batch-merge',
    'no-delete-branch',
    'no-git-fetch',
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      throw new Error(`未识别的位置参数: ${arg}`)
    }
    const eq = arg.indexOf('=')
    if (eq >= 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      continue
    }
    const name = arg.slice(2)
    if (boolFlags.has(name)) {
      flags[name] = true
      continue
    }
    const val = argv[i + 1]
    if (val === undefined) {
      throw new Error(`参数 --${name} 缺少取值`)
    }
    flags[name] = val
    i += 1
  }
  return flags
}

/**
 * Resolve the CI context that must be green before auto-merge.
 * GitHub repositories do not use the Gitea "required context" convention, so an
 * unset context means "every check must be success" (overallState gate).
 */
export function resolveRequiredContext({ flagValue, envValue, forgeType } = {}) {
  const explicit = String(flagValue || '').trim() || String(envValue || '').trim()
  if (explicit) return explicit
  return String(forgeType || '').trim().toLowerCase() === 'github' ? '' : DEFAULT_REQUIRED_CONTEXT
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

export async function runCli(argv = process.argv.slice(2), { env = process.env } = {}) {
  const flags = parseCliArgs(argv)
  if (flags.help) {
    console.log(`用法：node scripts/ci/han-linux-refinery.mjs [options]

核心选项：
  --once | --daemon              单轮退出（默认）或持续巡检循环
  --dry-run                      只读规划与输出，不执行任何 PR 合入写操作
  --forge <gitea|forgejo|github> Git 托管平台适配类型（默认按 URL 自动识别）
  --url / GITEA_URL              Gitea / Forgejo / GitHub API 地址（可从 git origin 自动推导）
  --repo / GITEA_REPO            OWNER/REPO（可从 git origin 自动推导）
  --base <master>                目标合入分支（默认 master）
  --token-file / GITEA_TOKEN_FILE  PAT 文件路径（或使用 GITHUB_TOKEN / FORGEJO_TOKEN / GITEA_TOKEN）
  --repo-root <path>             本地 git 仓库目录（用于 L0 批量合并列车 tree 试拼）
  --state-file <path>            原子状态 JSON 落盘路径
  --audit-file <path>            追加式 JSONL 审计日志路径
  --prom-file <path>             Prometheus textfile .prom 指标输出路径
  --lock-file <path>             单实例互斥锁路径
  --interval-sec <60>            daemon 轮询间隔秒数
  --max-ticks <N>                daemon 最大循环次数（默认无限）
  --required-context <name>      必需的 CI 检查上下文（GitHub forge 默认不限定，全部 check 通过才合入）
  --no-batch-merge               关闭 L0 批量合并列车，仅执行 FIFO 单合入
  --json                         以 JSON 格式输出轮次结果`)
    return 0
  }

  const repoRoot = resolve(String(flags['repo-root'] || env.HAN_REFINERY_REPO_ROOT || process.cwd()))
  const originOut = !flags.url && !env.GITEA_URL ? tryGit(repoRoot, ['remote', 'get-url', 'origin']).stdout : ''
  const derived = originOut ? parseRepoFromRemoteUrl(originOut) : null

  const forgeType = String(flags.forge || env.HAN_REFINERY_FORGE || env.REFINERY_FORGE || '').trim().toLowerCase()
  const baseUrl = flags.url || env.GITEA_URL || env.FORGEJO_URL || derived?.baseUrl || (forgeType === 'github' ? 'https://api.github.com' : '')
  const resolvedForge = detectForgeType({ baseUrl, forgeType })
  const repo = flags.repo || env.GITEA_REPO || env.GITHUB_REPOSITORY || derived?.repo || ''
  const token =
    resolveAuthToken({ forgeType: resolvedForge, env, tokenFile: flags['token-file'] }) ||
    resolveToken({ env, tokenFile: flags['token-file'] })
  const caCertPath = flags['ca-cert'] || env.GITEA_CA_CERT || ''
  const base = String(flags.base || env.HAN_REFINERY_BASE || 'master').trim()
  const requiredContext = resolveRequiredContext({
    flagValue: flags['required-context'],
    envValue: env.GITEA_REQUIRED_CONTEXT,
    forgeType: resolvedForge,
  })

  const batchMergeEnv = String(env.HAN_REFINERY_BATCH_MERGE || '1').trim().toLowerCase()
  const batchMerge = flags['no-batch-merge'] ? false : !['0', 'false', 'no'].includes(batchMergeEnv)
  const dryRun = Boolean(flags['dry-run']) || ['1', 'true', 'yes'].includes(String(env.HAN_REFINERY_DRY_RUN || '').trim().toLowerCase())
  const daemon = Boolean(flags.daemon) && !flags.once
  const intervalSec = Math.max(5, Number(flags['interval-sec'] || env.HAN_REFINERY_INTERVAL_SEC || 60))
  const maxTicks = flags['max-ticks'] ? Math.max(1, Number(flags['max-ticks'])) : Infinity

  const stateFile = flags['state-file'] || env.HAN_REFINERY_STATE_FILE || ''
  const auditFile = flags['audit-file'] || env.HAN_REFINERY_AUDIT_FILE || ''
  const lockFile = flags['lock-file'] || env.HAN_REFINERY_LOCK_FILE || ''
  const promFile = flags['prom-file'] || env.HAN_REFINERY_PROM_FILE || ''

  let tick = 0
  let exitCode = 0
  while (tick < maxTicks) {
    tick += 1
    try {
      const report = await runRefineryCycle({
        forgeType: resolvedForge,
        baseUrl,
        repo,
        token,
        caCertPath,
        allowHttpLoopback: Boolean(flags['allow-http-loopback']),
        base,
        requiredContext,
        repoRoot,
        dryRun,
        batchMerge,
        minBatchSize: Number(flags['min-batch-size'] || 2),
        maxBatchApply: Number(flags['max-batch-apply'] || 3),
        method: String(flags.method || 'squash').trim(),
        deleteBranch: !flags['no-delete-branch'],
        gitSync: !flags['no-git-fetch'],
        stateFile,
        auditFile,
        lockFile,
        promFile,
      })

      if (flags.json) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(
          `[han-linux-refinery] ${report.repo}@${report.base}(${report.baseSha.slice(0, 9)}) dryRun=${report.dryRun} action=${report.action} reason=${report.actionReason} counts=${JSON.stringify(report.counts)}`,
        )
      }
      if (report.failedPr && !daemon) {
        exitCode = 1
      }
    } catch (err) {
      const msg = sanitizeSecret(err?.message || String(err), token)
      console.error(`[han-linux-refinery] 轮次异常: ${msg}`)
      if (!daemon) return 1
    }

    if (!daemon || tick >= maxTicks) break
    await sleep(intervalSec * 1000)
  }

  return exitCode
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runCli().then(
    code => process.exit(code),
    err => {
      console.error(`han-linux-refinery 错误: ${err?.message || err}`)
      process.exit(1)
    },
  )
}
