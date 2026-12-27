import { execFileSync, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  DEFAULT_REQUIRED_CONTEXT,
  extractRequiredContextStatus,
  giteaRequest,
  parseRepoFromRemoteUrl,
  resolveToken,
  sanitizeSecret,
  validateBaseUrl,
  validateRepoSlug,
} from '../gitea-pr.mjs'
import { classifyGitRangeMigrations } from './classify-ef-migrations.mjs'
import { collectSnapshot } from './pr-ci-status.mjs'

const SHA40_RE = /^[a-f0-9]{40}$/i
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const DRAFT_TITLE_RE = /^\s*(\[wip\]|wip:|draft:)/i
const BLOCKED_LABELS = new Set(['do-not-merge', 'blocked', 'hold'])
const ALLOWED_STAGE_REF_PREFIXES = [
  'refs/heads/ci-train/',
  'refs/heads/batch-train/',
]

function gitExec(repoRoot, args) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function tryGitExec(repoRoot, args) {
  try {
    return gitExec(repoRoot, args)
  } catch {
    return ''
  }
}

function normalizeTargetBranchName(baseRef) {
  const raw = String(baseRef || '').trim()
  if (!raw || SHA40_RE.test(raw)) return 'master'
  return raw
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '') || 'master'
}

export function isDraftPullRequest(pr) {
  return Boolean(pr?.isDraft ?? pr?.draft) || DRAFT_TITLE_RE.test(String(pr?.title || ''))
}

function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return []
  return labels
    .map(l => (typeof l === 'string' ? l : l?.name))
    .map(s => String(s || '').trim())
    .filter(Boolean)
}

function findBlockedLabels(labels) {
  return labels.filter(l => BLOCKED_LABELS.has(l.toLowerCase()))
}

export function detectForge({
  forge = 'auto',
  url = '',
  env = process.env,
  repoRoot = process.cwd(),
  remote = 'origin',
  remoteUrl,
} = {}) {
  const normalized = String(forge || 'auto').trim().toLowerCase()
  if (normalized === 'gitea' || normalized === 'github') {
    return normalized
  }
  if (normalized !== 'auto') {
    throw new Error(`不支持的 --forge 取值: ${forge}（仅支持 auto|gitea|github）`)
  }
  if (
    String(url || '').trim() ||
    String(env.GITEA_URL || '').trim() ||
    String(env.GITEA_TOKEN_FILE || '').trim() ||
    String(env.GITEA_TOKEN || '').trim()
  ) {
    return 'gitea'
  }
  const resolvedRemote =
    remoteUrl !== undefined
      ? String(remoteUrl || '').trim()
      : tryGitExec(repoRoot, ['remote', 'get-url', remote])
  if (resolvedRemote && !/github\.com/i.test(resolvedRemote)) {
    return 'gitea'
  }
  return 'github'
}

function ensureCommitObject(repoRoot, sha, allowFetch = true, remote = 'origin') {
  const probe = spawnSync(
    'git',
    ['-C', repoRoot, 'cat-file', '-e', `${sha}^{commit}`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  if (probe.status === 0) return true
  if (!allowFetch) return false
  const fetched = spawnSync(
    'git',
    ['-C', repoRoot, 'fetch', '--quiet', '--no-tags', remote, sha],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  if (fetched.status !== 0) return false
  const verify = spawnSync(
    'git',
    ['-C', repoRoot, 'cat-file', '-e', `${sha}^{commit}`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return verify.status === 0
}

function isAncestor(repoRoot, older, newer) {
  const res = spawnSync(
    'git',
    ['-C', repoRoot, 'merge-base', '--is-ancestor', older, newer],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return res.status === 0
}

/**
 * Run `git merge-tree --write-tree --name-only <leftCommit> <rightCommit>`.
 * Returns `{ clean: true, treeSha }` or `{ clean: false, conflictFiles }`.
 */
export function mergeTreeInMemory(repoRoot, leftCommit, rightCommit) {
  const res = spawnSync(
    'git',
    [
      '-C',
      repoRoot,
      'merge-tree',
      '--write-tree',
      '--name-only',
      leftCommit,
      rightCommit,
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  const lines = String(res.stdout || '')
    .split(/\r?\n/)
    .map(l => l.trim())

  if (res.status === 0) {
    const treeSha = lines[0] || ''
    if (!SHA40_RE.test(treeSha)) {
      throw new Error(`git merge-tree 返回了无法识别的 tree OID: ${treeSha}`)
    }
    return { clean: true, treeSha, conflictFiles: [] }
  }

  if (res.status === 1) {
    // Line 0 is the conflicted tree OID; subsequent non-empty lines until blank line are conflicted paths
    const conflictFiles = []
    for (let i = 1; i < lines.length; i += 1) {
      if (!lines[i]) break
      conflictFiles.push(lines[i].replace(/\\/g, '/'))
    }
    return { clean: false, treeSha: lines[0] || null, conflictFiles }
  }

  throw new Error(
    `git merge-tree 执行失败（exit=${res.status}）：${String(res.stderr || '').trim()}`,
  )
}

function createSyntheticMergeCommit(repoRoot, treeSha, parentA, parentB, message) {
  const out = execFileSync(
    'git',
    [
      '-C',
      repoRoot,
      'commit-tree',
      treeSha,
      '-p',
      parentA,
      '-p',
      parentB,
      '-m',
      message,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: process.env.MERGE_TRAIN_GIT_NAME || 'batch-merge-train',
        GIT_AUTHOR_EMAIL: process.env.MERGE_TRAIN_GIT_EMAIL || 'noreply@merge-train.local',
        GIT_COMMITTER_NAME: process.env.MERGE_TRAIN_GIT_NAME || 'batch-merge-train',
        GIT_COMMITTER_EMAIL: process.env.MERGE_TRAIN_GIT_EMAIL || 'noreply@merge-train.local',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim()

  if (!SHA40_RE.test(out)) {
    throw new Error(`git commit-tree 返回异常 OID: ${out}`)
  }
  return out
}

function listChangedFilesSinceMergeBase(repoRoot, baseSha, headSha) {
  if (!SHA40_RE.test(String(baseSha || '')) || !SHA40_RE.test(String(headSha || ''))) {
    throw new Error(`listChangedFilesSinceMergeBase 要求 40 位提交 SHA（base=${baseSha}, head=${headSha}）`)
  }
  const mergeBase = gitExec(repoRoot, ['merge-base', baseSha, headSha])
  const raw = gitExec(repoRoot, [
    'diff',
    '--name-only',
    `${mergeBase}..${headSha}`,
    '--',
  ])
  if (!raw) return { mergeBase, files: [] }
  return {
    mergeBase,
    files: raw
      .split(/\r?\n/)
      .map(s => s.trim().replace(/\\/g, '/'))
      .filter(Boolean),
  }
}

export function assertSafeStageRef(stageRef) {
  const ref = String(stageRef || '').trim()
  if (
    !ALLOWED_STAGE_REF_PREFIXES.some(prefix => ref.startsWith(prefix)) ||
    ref.endsWith('/') ||
    ref.includes('..') ||
    /\s/.test(ref)
  ) {
    throw new Error(
      `拒绝写入非预检专用分支引用 "${ref}"；仅允许 ${ALLOWED_STAGE_REF_PREFIXES.join(' 或 ')} 前缀，严禁直写 master/业务分支`,
    )
  }
  return ref
}

function isSpeculativeEligible(pr) {
  if (pr.gateState === 'running') return true
  if (pr.gateState === 'stale_base') return true
  if (
    pr.staleBase === true &&
    (pr.gateState === 'ready' || pr.gateState === 'running')
  ) {
    return true
  }
  return false
}

/**
 * Plan a conflict-free, snapshot-safe batch merge train over candidate PRs.
 *
 * @param {{
 *   repoRoot: string,
 *   baseSha: string,
 *   candidates: Array<{
 *     number: number,
 *     title: string,
 *     headSha: string,
 *     headRefName?: string,
 *     isDraft?: boolean,
 *     labels?: string[],
 *     gateState: string,
 *     gateReason?: string,
 *     staleBase?: boolean
 *   }>,
 *   maxBatchSize?: number,
 *   allowFetch?: boolean,
 *   remote?: string,
 *   speculative?: boolean
 * }} options
 */
export function planMergeTrain({
  repoRoot,
  baseSha,
  candidates,
  maxBatchSize = 6,
  allowFetch = true,
  remote = 'origin',
  speculative = false,
}) {
  if (!SHA40_RE.test(baseSha || '')) {
    throw new Error(`baseSha 必须是 40 位完整提交 SHA，收到: ${baseSha}`)
  }
  if (!ensureCommitObject(repoRoot, baseSha, allowFetch, remote)) {
    throw new Error(`本地仓库缺少基准提交对象 ${baseSha}`)
  }

  const ordered = [...candidates].sort((a, b) => a.number - b.number)
  const trainBatch = []
  const deferred = []
  const excluded = []
  const claimedSnapshots = new Map() // snapshotPath -> prNumber
  const speculativeCandidates = []

  let currentCommit = baseSha.toLowerCase()

  for (const pr of ordered) {
    const labels = normalizeLabels(pr.labels)
    if (isDraftPullRequest(pr)) {
      excluded.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'draft',
        detail: '草稿 PR 不进入合并列车',
      })
      continue
    }
    if (labels.some(l => l.toLowerCase() === 'hotfix')) {
      excluded.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'hotfix-isolated-lane',
        detail: 'hotfix 须按发布治理先发生产再经 merge-hotfix.ps1 非压缩合回，不进普通合并列车',
      })
      continue
    }
    const blocked = findBlockedLabels(labels)
    if (blocked.length > 0) {
      excluded.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'blocked-label',
        detail: `命中阻断标签（${blocked.join(', ')}），跳过合并列车`,
      })
      continue
    }

    const effectiveGateState =
      pr.staleBase === true && pr.gateState === 'ready'
        ? 'stale_base'
        : pr.gateState || 'unknown'

    if (effectiveGateState !== 'ready') {
      excluded.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: `ci-${effectiveGateState}`,
        detail:
          pr.gateReason ||
          (effectiveGateState === 'stale_base'
            ? '基线已落后于当前主干，需变基或投机预检重测'
            : '当前精确头提交未通过 CI 全量门禁'),
      })
      if (speculative && isSpeculativeEligible({ ...pr, gateState: effectiveGateState })) {
        speculativeCandidates.push({
          ...pr,
          gateState: effectiveGateState,
        })
      }
      continue
    }

    if (trainBatch.length >= maxBatchSize) {
      deferred.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'batch-capacity-limit',
        detail: `已达单班列车上限（maxBatchSize=${maxBatchSize}），顺延下一班`,
        conflicts: [],
      })
      continue
    }

    if (!SHA40_RE.test(String(pr.headSha || ''))) {
      deferred.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'invalid-head-sha',
        detail: 'PR 头提交 headSha 必须是 40 位完整 SHA',
        conflicts: [],
      })
      continue
    }

    if (!ensureCommitObject(repoRoot, pr.headSha, allowFetch, remote)) {
      deferred.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'missing-commit-object',
        detail: '本地无法获取该 PR 的头提交对象',
        conflicts: [],
      })
      continue
    }

    if (isAncestor(repoRoot, pr.headSha, baseSha)) {
      excluded.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'already-ancestor',
        detail: '提交已在基准分支历史中',
      })
      continue
    }

    const { mergeBase, files } = listChangedFilesSinceMergeBase(
      repoRoot,
      baseSha,
      pr.headSha,
    )
    const touchedSnapshots = files.filter(f => f.endsWith('ModelSnapshot.cs'))
    const collidingSnapshots = touchedSnapshots.filter(s =>
      claimedSnapshots.has(s),
    )

    if (collidingSnapshots.length > 0) {
      const owners = collidingSnapshots.map(
        s => `${s} (已被 #${claimedSnapshots.get(s)} 占用)`,
      )
      deferred.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'semantic-conflict:model-snapshot',
        detail: `与本班前序 PR 修改同一 DbContext ModelSnapshot，为防双迁移快照撕裂自动顺延：${owners.join(', ')}`,
        conflicts: collidingSnapshots,
      })
      continue
    }

    const merged = mergeTreeInMemory(repoRoot, currentCommit, pr.headSha)
    if (!merged.clean) {
      deferred.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        reason: 'git-merge-conflict',
        detail: `与基线或前序已装车 PR 存在 ${merged.conflictFiles.length} 个文件冲突`,
        conflicts: merged.conflictFiles,
      })
      continue
    }

    const nextCommit = createSyntheticMergeCommit(
      repoRoot,
      merged.treeSha,
      currentCommit,
      pr.headSha,
      `chore(ci-train): integrate #${pr.number}`,
    )

    const prMigration = classifyGitRangeMigrations({
      repoRoot,
      baseSha: mergeBase,
      headSha: pr.headSha,
    })

    for (const snap of touchedSnapshots) {
      claimedSnapshots.set(snap, pr.number)
    }

    currentCommit = nextCommit
    trainBatch.push({
      order: trainBatch.length + 1,
      number: pr.number,
      title: pr.title,
      headSha: pr.headSha.toLowerCase(),
      headRefName: pr.headRefName || '',
      gateState: 'ready',
      labels: normalizeLabels(pr.labels),
      changedFileCount: files.length,
      migrationRisk: prMigration.level,
      syntheticCommit: currentCommit,
    })
  }

  const combinedMigration =
    trainBatch.length > 0
      ? classifyGitRangeMigrations({
          repoRoot,
          baseSha,
          headSha: currentCommit,
        })
      : {
          level: 'L0',
          autoDeployEligible: true,
          migrationFileCount: 0,
          summary: '本班列车无入选 PR',
        }

  const plan = {
    schemaVersion: 1,
    baseSha: baseSha.toLowerCase(),
    syntheticHeadSha: currentCommit,
    maxBatchSize,
    savedMasterCiRuns: Math.max(0, trainBatch.length - 1),
    combinedMigrationRisk: combinedMigration.level,
    combinedMigrationSummary: combinedMigration.summary,
    trainBatch,
    deferred,
    excluded,
    speculativeEnabled: Boolean(speculative),
  }

  if (speculative) {
    const speculativeTrainBatch = trainBatch.map(item => ({
      ...item,
      gateState: 'ready',
      staleBase: false,
      needsRetest: false,
      speculative: false,
    }))
    const speculativeDeferred = []
    const specClaimedSnapshots = new Map(claimedSnapshots)
    let specCommit = currentCommit

    for (const pr of speculativeCandidates) {
      if (speculativeTrainBatch.length >= maxBatchSize) {
        speculativeDeferred.push({
          number: pr.number,
          title: pr.title,
          headSha: pr.headSha,
          gateState: pr.gateState,
          reason: 'batch-capacity-limit',
          detail: `已达投机列车单班上限（maxBatchSize=${maxBatchSize}），顺延下一班`,
          conflicts: [],
        })
        continue
      }

      if (!SHA40_RE.test(String(pr.headSha || ''))) {
        speculativeDeferred.push({
          number: pr.number,
          title: pr.title,
          headSha: pr.headSha,
          gateState: pr.gateState,
          reason: 'invalid-head-sha',
          detail: '投机候选 PR 头提交 headSha 必须是 40 位完整 SHA',
          conflicts: [],
        })
        continue
      }

      if (!ensureCommitObject(repoRoot, pr.headSha, allowFetch, remote)) {
        speculativeDeferred.push({
          number: pr.number,
          title: pr.title,
          headSha: pr.headSha,
          gateState: pr.gateState,
          reason: 'missing-commit-object',
          detail: '本地无法获取该投机候选 PR 的头提交对象',
          conflicts: [],
        })
        continue
      }

      if (isAncestor(repoRoot, pr.headSha, baseSha)) {
        continue
      }

      const { mergeBase, files } = listChangedFilesSinceMergeBase(
        repoRoot,
        baseSha,
        pr.headSha,
      )
      const touchedSnapshots = files.filter(f => f.endsWith('ModelSnapshot.cs'))
      const collidingSnapshots = touchedSnapshots.filter(s =>
        specClaimedSnapshots.has(s),
      )

      if (collidingSnapshots.length > 0) {
        const owners = collidingSnapshots.map(
          s => `${s} (已被 #${specClaimedSnapshots.get(s)} 占用)`,
        )
        speculativeDeferred.push({
          number: pr.number,
          title: pr.title,
          headSha: pr.headSha,
          gateState: pr.gateState,
          reason: 'semantic-conflict:model-snapshot',
          detail: `与本班前序 PR 修改同一 DbContext ModelSnapshot，投机编组自动顺延：${owners.join(', ')}`,
          conflicts: collidingSnapshots,
        })
        continue
      }

      const merged = mergeTreeInMemory(repoRoot, specCommit, pr.headSha)
      if (!merged.clean) {
        speculativeDeferred.push({
          number: pr.number,
          title: pr.title,
          headSha: pr.headSha,
          gateState: pr.gateState,
          reason: 'git-merge-conflict',
          detail: `与基线或前序已装车 PR 存在 ${merged.conflictFiles.length} 个文件冲突`,
          conflicts: merged.conflictFiles,
        })
        continue
      }

      const nextSpecCommit = createSyntheticMergeCommit(
        repoRoot,
        merged.treeSha,
        specCommit,
        pr.headSha,
        `chore(ci-train-speculative): integrate #${pr.number}`,
      )

      const prMigration = classifyGitRangeMigrations({
        repoRoot,
        baseSha: mergeBase,
        headSha: pr.headSha,
      })

      for (const snap of touchedSnapshots) {
        specClaimedSnapshots.set(snap, pr.number)
      }

      specCommit = nextSpecCommit
      speculativeTrainBatch.push({
        order: speculativeTrainBatch.length + 1,
        number: pr.number,
        title: pr.title,
        headSha: pr.headSha.toLowerCase(),
        headRefName: pr.headRefName || '',
        changedFileCount: files.length,
        migrationRisk: prMigration.level,
        syntheticCommit: specCommit,
        gateState: pr.gateState,
        staleBase: Boolean(pr.staleBase),
        needsRetest: true,
        speculative: true,
      })
    }

    const speculativeCombinedMigration =
      speculativeTrainBatch.length > 0
        ? classifyGitRangeMigrations({
            repoRoot,
            baseSha,
            headSha: specCommit,
          })
        : {
            level: 'L0',
            autoDeployEligible: true,
            migrationFileCount: 0,
            summary: '本班投机列车无入选 PR',
          }

    plan.speculativeSyntheticHeadSha = specCommit
    plan.speculativeSavedRuns = Math.max(0, speculativeTrainBatch.length - 1)
    plan.speculativeCombinedMigrationRisk = speculativeCombinedMigration.level
    plan.speculativeCombinedMigrationSummary = speculativeCombinedMigration.summary
    plan.speculativeTrainBatch = speculativeTrainBatch
    plan.speculativeDeferred = speculativeDeferred
  }

  return plan
}

export function stageTrainRef(repoRoot, stageRef, syntheticHeadSha) {
  const safeRef = assertSafeStageRef(stageRef)
  if (!SHA40_RE.test(syntheticHeadSha || '')) {
    throw new Error('syntheticHeadSha 非法')
  }
  gitExec(repoRoot, ['update-ref', safeRef, syntheticHeadSha])
  return { stageRef: safeRef, headSha: syntheticHeadSha.toLowerCase() }
}

const EXECUTION_BLOCKED_LABELS = new Set([
  'hotfix',
  'do-not-merge',
  'blocked',
  'hold',
  'wip',
  'manual-merge',
])

export async function executeL0MergeTrain({
  plan,
  baseUrl,
  repo,
  token,
  caCertPath = '',
  allowHttpLoopback = false,
  minBatchSize = 2,
  maxApply = 3,
  dryRun = true,
  mergeFn = null,
  giteaRequestFn = giteaRequest,
}) {
  if (!plan || plan.forge !== 'gitea') {
    return {
      executed: false,
      dryRun: Boolean(dryRun),
      eligible: false,
      reason: 'unsupported_forge',
      wouldMergePrs: [],
      mergedPrs: [],
      failedPr: null,
      skippedPrs: [],
      savedMasterCiRuns: 0,
    }
  }
  if (plan.combinedMigrationRisk !== 'L0') {
    return {
      executed: false,
      dryRun: Boolean(dryRun),
      eligible: false,
      reason: 'non_l0_migration_risk',
      combinedMigrationRisk: plan.combinedMigrationRisk || 'unknown',
      wouldMergePrs: [],
      mergedPrs: [],
      failedPr: null,
      skippedPrs: [],
      savedMasterCiRuns: 0,
    }
  }

  const normalizedMin = Math.max(2, Math.min(6, Number(minBatchSize) || 2))
  const normalizedMax = Math.max(1, Math.min(6, Number(maxApply) || 3))
  const batch = Array.isArray(plan.trainBatch) ? plan.trainBatch : []
  const eligiblePrs = []
  for (const pr of batch) {
    if (!pr || (pr.gateState !== undefined && pr.gateState !== 'ready')) continue
    if (!SHA40_RE.test(String(pr.headSha || ''))) continue
    if (pr.migrationRisk && pr.migrationRisk !== 'L0') continue
    const labels = normalizeLabels(pr.labels).map(l => l.toLowerCase())
    if (labels.some(l => EXECUTION_BLOCKED_LABELS.has(l))) continue
    eligiblePrs.push({
      number: pr.number,
      headSha: String(pr.headSha).toLowerCase(),
      headRefName: pr.headRefName || '',
      title: pr.title || '',
    })
  }

  if (eligiblePrs.length < normalizedMin) {
    return {
      executed: false,
      dryRun: Boolean(dryRun),
      eligible: false,
      reason: 'batch_below_min_size',
      eligibleCount: eligiblePrs.length,
      minBatchSize: normalizedMin,
      wouldMergePrs: [],
      mergedPrs: [],
      failedPr: null,
      skippedPrs: [],
      savedMasterCiRuns: 0,
    }
  }

  const targetPrs = eligiblePrs.slice(0, normalizedMax)
  if (dryRun) {
    return {
      executed: false,
      dryRun: true,
      eligible: true,
      reason: 'dry_run_ready',
      wouldMergePrs: targetPrs.map(p => p.number),
      mergedPrs: [],
      failedPr: null,
      skippedPrs: [],
      savedMasterCiRuns: Math.max(0, targetPrs.length - 1),
    }
  }

  const validBaseUrl = validateBaseUrl(baseUrl, { allowHttpLoopback })
  const validRepo = validateRepoSlug(repo)
  const mergedPrs = []
  let failedPr = null
  const skippedPrs = []

  for (let i = 0; i < targetPrs.length; i += 1) {
    const pr = targetPrs[i]
    let resp
    try {
      if (typeof mergeFn === 'function') {
        resp = await mergeFn(pr)
      } else {
        resp = await giteaRequestFn({
          baseUrl: validBaseUrl,
          method: 'POST',
          path: `/api/v1/repos/${validRepo}/pulls/${pr.number}/merge`,
          token,
          caCertPath,
          body: {
            Do: 'squash',
            head_commit_id: pr.headSha,
            delete_branch_after_merge: true,
          },
        })
      }
    } catch (err) {
      failedPr = {
        number: pr.number,
        headSha: pr.headSha,
        status: 0,
        error: sanitizeSecret(err?.message || String(err), token),
      }
      skippedPrs.push(...targetPrs.slice(i + 1).map(p => p.number))
      break
    }

    const status = Number(resp?.status ?? 0)
    if (status >= 200 && status < 300) {
      mergedPrs.push({
        number: pr.number,
        headSha: pr.headSha,
        headRefName: pr.headRefName,
        idempotent: false,
      })
      continue
    }

    let idempotentMerged = false
    if ([405, 409, 422, 500].includes(status)) {
      try {
        const viewResp = await giteaRequestFn({
          baseUrl: validBaseUrl,
          method: 'GET',
          path: `/api/v1/repos/${validRepo}/pulls/${pr.number}`,
          token,
          caCertPath,
        })
        if (viewResp?.status >= 200 && viewResp.status < 300 && viewResp.json?.merged === true) {
          idempotentMerged = true
        }
      } catch {}
    }

    if (idempotentMerged) {
      mergedPrs.push({
        number: pr.number,
        headSha: pr.headSha,
        headRefName: pr.headRefName,
        idempotent: true,
      })
      continue
    }

    const rawErr = resp?.json?.message || resp?.text?.trim() || `HTTP ${status}`
    failedPr = {
      number: pr.number,
      headSha: pr.headSha,
      status,
      error: sanitizeSecret(rawErr, token),
    }
    skippedPrs.push(...targetPrs.slice(i + 1).map(p => p.number))
    break
  }

  return {
    executed: mergedPrs.length > 0 || failedPr !== null,
    dryRun: false,
    eligible: true,
    reason: failedPr ? 'partial_failure_stopped' : 'batch_merged',
    wouldMergePrs: targetPrs.map(p => p.number),
    mergedPrs,
    failedPr,
    skippedPrs,
    savedMasterCiRuns: Math.max(0, mergedPrs.length - 1),
  }
}

export function renderMergeTrainMarkdown(plan) {
  const lines = [
    '### 🚄 轻量批量合并列车编组计划（Batch Merge Train）',
    '',
    `- **基准主干提交**：\`${plan.baseSha.slice(0, 12)}\``,
    `- **合成预检提交**：\`${plan.syntheticHeadSha.slice(0, 12)}\``,
    `- **本班可零冲突合入数**：**${plan.trainBatch.length}** 个 PR（预计节省 **${plan.savedMasterCiRuns}** 轮 \`master\` 全量慢测 CI）`,
    `- **整车综合迁移风险**：**${plan.combinedMigrationRisk}**（${plan.combinedMigrationSummary}）`,
  ]

  if (plan.speculativeEnabled && Array.isArray(plan.speculativeTrainBatch)) {
    const specExtra = plan.speculativeTrainBatch.filter(i => i.needsRetest).length
    lines.push(
      `- **投机合车编组（Speculative）**：共 **${plan.speculativeTrainBatch.length}** 个 PR（其中 **${specExtra}** 个待重测投机车厢，合成提交 \`${String(plan.speculativeSyntheticHeadSha || plan.syntheticHeadSha).slice(0, 12)}\`，预计共省 **${plan.speculativeSavedRuns ?? 0}** 轮 \`master\` 慢测 CI）`,
    )
  }

  lines.push('')

  if (plan.trainBatch.length > 0) {
    lines.push(
      '#### ✅ 本班入选列车编组（按序合并零冲突）',
      '',
      '| 车厢 | PR | 头提交 | 改动文件数 | 迁移风险 | 标题 |',
      '| :---: | --- | --- | :---: | :---: | --- |',
    )
    for (const item of plan.trainBatch) {
      const safeTitle = String(item.title || '').replace(/\|/g, '\\|')
      lines.push(
        `| ${item.order} | #${item.number} | \`${item.headSha.slice(0, 12)}\` | ${item.changedFileCount} | **${item.migrationRisk}** | ${safeTitle} |`,
      )
    }
    lines.push('')
  }

  if (
    plan.speculativeEnabled &&
    Array.isArray(plan.speculativeTrainBatch) &&
    plan.speculativeTrainBatch.length > 0
  ) {
    lines.push(
      '#### 🚀 投机合车预检编组（Speculative Train，含运行中 / 基线落后零冲突 PR）',
      '',
      '| 车厢 | PR | 头提交 | 门禁态 | 需重测 | 改动文件数 | 迁移风险 | 标题 |',
      '| :---: | --- | --- | :---: | :---: | :---: | :---: | --- |',
    )
    for (const item of plan.speculativeTrainBatch) {
      const safeTitle = String(item.title || '').replace(/\|/g, '\\|')
      lines.push(
        `| ${item.order} | #${item.number} | \`${item.headSha.slice(0, 12)}\` | \`${item.gateState}\` | ${item.needsRetest ? '是（投机）' : '否（就绪）'} | ${item.changedFileCount} | **${item.migrationRisk}** | ${safeTitle} |`,
      )
    }
    lines.push('')
  }

  if (
    plan.speculativeEnabled &&
    Array.isArray(plan.speculativeDeferred) &&
    plan.speculativeDeferred.length > 0
  ) {
    lines.push(
      '#### ⚠️ 投机编组冲突或容量顺延',
      '',
      '| PR | 门禁态 | 顺延原因 | 详情 / 冲突文件 |',
      '| --- | :---: | --- | --- |',
    )
    for (const item of plan.speculativeDeferred) {
      const detail =
        item.conflicts && item.conflicts.length > 0
          ? `${item.detail}（\`${item.conflicts.slice(0, 4).join('`, `')}\`${item.conflicts.length > 4 ? '…' : ''}）`
          : item.detail
      lines.push(
        `| #${item.number} | \`${item.gateState}\` | \`${item.reason}\` | ${String(detail).replace(/\|/g, '\\|')} |`,
      )
    }
    lines.push('')
  }

  if (plan.deferred.length > 0) {
    lines.push(
      '#### ⏸️ 冲突或容量顺延下一班',
      '',
      '| PR | 顺延原因 | 详情 / 冲突文件 |',
      '| --- | --- | --- |',
    )
    for (const item of plan.deferred) {
      const detail =
        item.conflicts && item.conflicts.length > 0
          ? `${item.detail}（\`${item.conflicts.slice(0, 4).join('`, `')}\`${item.conflicts.length > 4 ? '…' : ''}）`
          : item.detail
      lines.push(
        `| #${item.number} | \`${item.reason}\` | ${String(detail).replace(/\|/g, '\\|')} |`,
      )
    }
    lines.push('')
  }

  if (plan.excluded.length > 0) {
    lines.push(
      '#### ⏭️ 未达准入条件（已跳过）',
      '',
      '| PR | 状态码 | 说明 |',
      '| --- | --- | --- |',
    )
    for (const item of plan.excluded) {
      lines.push(
        `| #${item.number} | \`${item.reason}\` | ${String(item.detail).replace(/\|/g, '\\|')} |`,
      )
    }
    lines.push('')
  }

  return lines.join('\n')
}

function assertGiteaOk(resp, action, token) {
  if (resp.status >= 200 && resp.status < 300) return
  const msg = resp.json?.message || resp.text?.trim() || `HTTP ${resp.status}`
  throw new Error(`${action}失败 (HTTP ${resp.status}): ${sanitizeSecret(msg, token)}`)
}

export async function fetchOpenPrCandidatesFromGitea({
  baseUrl,
  repo,
  token,
  caCertPath = '',
  baseRefName = 'master',
  baseSha = '',
  requiredContext = DEFAULT_REQUIRED_CONTEXT,
  prNumbersFilter = [],
  allowHttpLoopback = false,
  pageLimit = 50,
  maxPages = 20,
}) {
  const validBaseUrl = validateBaseUrl(baseUrl, { allowHttpLoopback })
  const validRepo = validateRepoSlug(repo)
  const filterSet =
    Array.isArray(prNumbersFilter) && prNumbersFilter.length > 0
      ? new Set(prNumbersFilter)
      : null
  const normalizedBaseSha = SHA40_RE.test(baseSha || '')
    ? baseSha.toLowerCase()
    : ''

  const openPrs = []
  for (let page = 1; page <= maxPages; page += 1) {
    const resp = await giteaRequest({
      baseUrl: validBaseUrl,
      path: `/api/v1/repos/${validRepo}/pulls?state=open&limit=${pageLimit}&page=${page}`,
      token,
      caCertPath,
    })
    assertGiteaOk(resp, `查询 Gitea Open PR（第 ${page} 页）`, token)
    const batch = Array.isArray(resp.json) ? resp.json : []
    openPrs.push(...batch)
    if (batch.length < pageLimit) break
  }

  const candidates = []
  for (const pr of openPrs) {
    if (!pr || typeof pr !== 'object') continue
    if ((pr.base?.ref || '') !== baseRefName) continue
    if (filterSet && !filterSet.has(pr.number)) continue

    const title = String(pr.title || '')
    const headSha = String(pr.head?.sha || '').trim()
    const headRefName = String(pr.head?.ref || pr.head?.label || '')
    const prBaseSha = String(pr.base?.sha || '').trim().toLowerCase()
    const staleBase = Boolean(
      normalizedBaseSha &&
        SHA40_RE.test(prBaseSha) &&
        prBaseSha !== normalizedBaseSha,
    )
    const labels = normalizeLabels(pr.labels)
    const isDraft = isDraftPullRequest(pr)

    if (isDraft) {
      candidates.push({
        number: pr.number,
        title,
        headSha,
        headRefName,
        isDraft: true,
        labels,
        staleBase,
        gateState: 'draft',
        gateReason: '草稿 / WIP PR，跳过门禁查询与编组',
      })
      continue
    }

    if (labels.some(l => l.toLowerCase() === 'hotfix') || findBlockedLabels(labels).length > 0) {
      candidates.push({
        number: pr.number,
        title,
        headSha,
        headRefName,
        isDraft: false,
        labels,
        staleBase,
        gateState: 'skipped',
        gateReason: '存在隔离或阻断标签，跳过普通列车',
      })
      continue
    }

    let statusPayload = { statuses: [] }
    if (SHA40_RE.test(headSha)) {
      const stResp = await giteaRequest({
        baseUrl: validBaseUrl,
        path: `/api/v1/repos/${validRepo}/commits/${headSha}/status`,
        token,
        caCertPath,
      })
      assertGiteaOk(stResp, `查询 PR #${pr.number} 提交门禁状态`, token)
      statusPayload = stResp.json || { statuses: [] }
    }

    const reqCheck = extractRequiredContextStatus(statusPayload, requiredContext)
    let gateState = 'waiting'
    let gateReason = reqCheck.description || '等待必选门禁上报'

    if (pr.mergeable === false) {
      gateState = 'conflict'
      gateReason = 'Gitea 检测到合并冲突'
    } else if (reqCheck.status === 'success') {
      if (staleBase) {
        gateState = 'stale_base'
        gateReason = `必选门禁曾绿，但基线 ${prBaseSha.slice(0, 9)} 落后于主干 ${normalizedBaseSha.slice(0, 9)}`
      } else {
        gateState = 'ready'
        gateReason = reqCheck.description || '必选门禁全绿且基线最新'
      }
    } else if (reqCheck.status === 'pending') {
      gateState = 'running'
      gateReason = reqCheck.description || '必选门禁执行中'
    } else if (reqCheck.status === 'failure' || reqCheck.status === 'error') {
      gateState = 'failed'
      gateReason = reqCheck.description || '必选门禁失败'
    }

    candidates.push({
      number: pr.number,
      title,
      headSha,
      headRefName,
      isDraft: false,
      labels,
      staleBase,
      requiredStatus: reqCheck.status,
      gateState,
      gateReason,
    })
  }

  return candidates
}

function fetchOpenPrCandidatesFromGitHub(repo, prNumbersFilter) {
  if (!REPO_SLUG_RE.test(repo || '')) {
    throw new Error(`非法的 --repo 参数: ${repo}`)
  }
  const raw = execFileSync(
    'gh',
    [
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--limit',
      '50',
      '--json',
      'number,title,headRefOid,headRefName,isDraft,labels',
    ],
    { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const prs = JSON.parse(raw)
  const filterSet =
    prNumbersFilter && prNumbersFilter.length > 0
      ? new Set(prNumbersFilter)
      : null

  const candidates = []
  for (const pr of prs) {
    if (filterSet && !filterSet.has(pr.number)) continue
    const labelNames = normalizeLabels(pr.labels)
    if (isDraftPullRequest(pr) || labelNames.some(l => l.toLowerCase() === 'hotfix')) {
      candidates.push({
        number: pr.number,
        title: pr.title,
        headSha: pr.headRefOid,
        headRefName: pr.headRefName,
        isDraft: isDraftPullRequest(pr),
        labels: labelNames,
        gateState: isDraftPullRequest(pr) ? 'draft' : 'skipped',
      })
      continue
    }
    const snap = collectSnapshot({
      repo,
      number: pr.number,
      expectedHead: pr.headRefOid,
    })
    candidates.push({
      number: pr.number,
      title: pr.title,
      headSha: pr.headRefOid,
      headRefName: pr.headRefName,
      isDraft: false,
      labels: labelNames,
      gateState: snap.state,
      gateReason: snap.reason,
    })
  }
  return candidates
}

export async function runCli(
  argv = process.argv.slice(2),
  { env = process.env, stdout = process.stdout } = {},
) {
  const subcommand = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'plan'
  const rest = argv[0] && !argv[0].startsWith('--') ? argv.slice(1) : argv

  let forge = 'auto'
  let url = ''
  let tokenFile = ''
  let caCertPath = ''
  let requiredContext = ''
  let allowHttpLoopback = false
  let remote = 'origin'
  let speculative = false
  let repo = ''
  let repoRoot = process.cwd()
  let baseRef = 'origin/master'
  let maxBatchSize = 6
  let format = 'json'
  let stageRef = ''
  let prNumbers = []
  let apply = false
  let minBatchSize = 2
  let maxApply = 3

  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i]
    if (flag === '--forge' && rest[i + 1]) forge = rest[++i]
    else if (flag === '--url' && rest[i + 1]) url = rest[++i]
    else if (flag === '--token-file' && rest[i + 1]) tokenFile = rest[++i]
    else if (flag === '--ca-cert' && rest[i + 1]) caCertPath = rest[++i]
    else if (flag === '--required-context' && rest[i + 1]) requiredContext = rest[++i]
    else if (flag === '--allow-http-loopback') allowHttpLoopback = true
    else if (flag === '--remote' && rest[i + 1]) remote = rest[++i]
    else if (flag === '--speculative') speculative = true
    else if (flag === '--apply') apply = true
    else if (flag === '--min-batch' && rest[i + 1]) {
      minBatchSize = Math.max(2, Math.min(6, Number.parseInt(rest[++i], 10) || 2))
    } else if (flag === '--max-apply' && rest[i + 1]) {
      maxApply = Math.max(1, Math.min(6, Number.parseInt(rest[++i], 10) || 3))
    } else if (flag === '--repo' && rest[i + 1]) repo = rest[++i]
    else if (flag === '--repo-root' && rest[i + 1]) repoRoot = resolve(rest[++i])
    else if (flag === '--base' && rest[i + 1]) baseRef = rest[++i]
    else if (flag === '--max-batch' && rest[i + 1]) {
      maxBatchSize = Math.max(1, Math.min(20, Number.parseInt(rest[++i], 10) || 6))
    } else if (flag === '--format' && rest[i + 1]) format = rest[++i]
    else if (flag === '--stage-ref' && rest[i + 1]) stageRef = rest[++i]
    else if (flag === '--prs' && rest[i + 1]) {
      prNumbers = rest[++i]
        .split(',')
        .map(s => Number.parseInt(s.trim(), 10))
        .filter(n => Number.isSafeInteger(n) && n > 0)
    } else {
      throw new Error(`未知或缺失值的参数: ${flag}`)
    }
  }

  const remoteUrl = tryGitExec(repoRoot, ['remote', 'get-url', remote])
  const selectedForge = detectForge({ forge, url, env, repoRoot, remote, remoteUrl })
  const targetBranch = normalizeTargetBranchName(baseRef)

  let baseSha = ''
  if (SHA40_RE.test(baseRef)) {
    baseSha = baseRef
  } else {
    baseSha = tryGitExec(repoRoot, ['rev-parse', `${baseRef}^{commit}`])
    if (!baseSha && baseRef === 'origin/master') {
      baseSha = tryGitExec(repoRoot, ['rev-parse', `${remote}/master^{commit}`]) ||
        tryGitExec(repoRoot, ['rev-parse', 'master^{commit}'])
    }
  }

  let candidates
  let giteaContext = null
  if (selectedForge === 'gitea') {
    const derived = remoteUrl ? parseRepoFromRemoteUrl(remoteUrl) : null
    const baseUrl = validateBaseUrl(url || env.GITEA_URL || derived?.baseUrl || '', {
      allowHttpLoopback,
    })
    repo = validateRepoSlug(repo || env.GITEA_REPO || derived?.repo || '')
    const token = resolveToken({ env, tokenFile })
    const effectiveCaCert = caCertPath || env.GITEA_CA_CERT || ''
    const effectiveContext = String(
      requiredContext || env.GITEA_REQUIRED_CONTEXT || DEFAULT_REQUIRED_CONTEXT,
    ).trim()
    giteaContext = { baseUrl, repo, token, caCertPath: effectiveCaCert }

    if (!baseSha) {
      const branchResp = await giteaRequest({
        baseUrl,
        path: `/api/v1/repos/${repo}/branches/${encodeURIComponent(targetBranch)}`,
        token,
        caCertPath: effectiveCaCert,
      })
      assertGiteaOk(branchResp, `读取 Gitea 分支 ${targetBranch}`, token)
      baseSha = String(branchResp.json?.commit?.id || '').trim()
    }
    if (!SHA40_RE.test(baseSha)) {
      throw new Error(`无法解析基准提交 SHA（--base=${baseRef}）`)
    }

    candidates = await fetchOpenPrCandidatesFromGitea({
      baseUrl,
      repo,
      token,
      caCertPath: effectiveCaCert,
      baseRefName: targetBranch,
      baseSha,
      requiredContext: effectiveContext,
      prNumbersFilter: prNumbers,
      allowHttpLoopback,
    })
  } else {
    if (!repo) {
      repo = execFileSync(
        'gh',
        ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
        { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim()
    }
    if (!SHA40_RE.test(baseSha)) {
      baseSha = gitExec(repoRoot, ['rev-parse', `${baseRef}^{commit}`])
    }
    candidates = fetchOpenPrCandidatesFromGitHub(repo, prNumbers)
  }

  const plan = planMergeTrain({
    repoRoot,
    baseSha,
    candidates,
    maxBatchSize,
    allowFetch: true,
    remote,
    speculative,
  })
  plan.forge = selectedForge
  plan.repo = repo

  let exitCode = 0
  if (subcommand === 'stage') {
    if (!stageRef) {
      throw new Error('stage 子命令必须提供 --stage-ref refs/heads/ci-train/<name>')
    }
    const useSpeculativeStage =
      speculative &&
      Array.isArray(plan.speculativeTrainBatch) &&
      plan.speculativeTrainBatch.length > 0
    const batchLen = useSpeculativeStage
      ? plan.speculativeTrainBatch.length
      : plan.trainBatch.length
    const targetHeadSha = useSpeculativeStage
      ? plan.speculativeSyntheticHeadSha
      : plan.syntheticHeadSha
    if (batchLen === 0) {
      throw new Error('当前无满足准入且无冲突的候选 PR，取消创建预检引用')
    }
    plan.staged = stageTrainRef(repoRoot, stageRef, targetHeadSha)
  } else if (subcommand === 'execute-l0') {
    if (selectedForge !== 'gitea' || !giteaContext) {
      throw new Error('execute-l0 仅支持 Gitea 主源')
    }
    plan.execution = await executeL0MergeTrain({
      plan,
      baseUrl: giteaContext.baseUrl,
      repo: giteaContext.repo,
      token: giteaContext.token,
      caCertPath: giteaContext.caCertPath,
      allowHttpLoopback,
      minBatchSize,
      maxApply,
      dryRun: !apply,
    })
    if (apply && plan.execution.failedPr) {
      exitCode = 1
    }
  } else if (subcommand !== 'plan') {
    throw new Error(`不支持的子命令: ${subcommand}（仅支持 plan、stage 或 execute-l0）`)
  }

  if (format === 'markdown') {
    stdout.write(`${renderMergeTrainMarkdown(plan)}\n`)
  } else {
    stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
  }
  return exitCode
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isMain) {
  runCli()
    .then(code => {
      process.exitCode = code
    })
    .catch(err => {
      console.error(
        `[batch-merge-train] ${err instanceof Error ? err.message : String(err)}`,
      )
      process.exitCode = 1
    })
}
