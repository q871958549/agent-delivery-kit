import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_REQUIRED_CONTEXT } from '../gitea-pr.mjs'
import {
  acquireLockFile,
  resolveRequiredContext,
  runRefineryCycle,
  summarizeRefineryCandidates,
} from './han-linux-refinery.mjs'

const SECRET_TOKEN = 'super-secret-pat-should-never-leak'
const BASE_SHA = '1111111111111111111111111111111111111111'
const HEAD_SHA_1 = '2222222222222222222222222222222222222222'
const HEAD_SHA_2 = '3333333333333333333333333333333333333333'

function createFakeGitRepo(baseDir) {
  const git = (...args) => execFileSync('git', ['-C', baseDir, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'master')
  git('config', 'user.email', 'ci@example.com')
  git('config', 'user.name', 'CI Bot')
  writeFileSync(join(baseDir, 'a.txt'), 'base\n', 'utf8')
  git('add', 'a.txt')
  git('commit', '-m', 'base')
  const baseSha = git('rev-parse', 'HEAD')

  git('checkout', '-b', 'pr-101')
  writeFileSync(join(baseDir, 'b.txt'), 'pr101\n', 'utf8')
  git('add', 'b.txt')
  git('commit', '-m', 'pr101')
  const sha1 = git('rev-parse', 'HEAD')

  git('checkout', 'master')
  git('checkout', '-b', 'pr-102')
  writeFileSync(join(baseDir, 'c.txt'), 'pr102\n', 'utf8')
  git('add', 'c.txt')
  git('commit', '-m', 'pr102')
  const sha2 = git('rev-parse', 'HEAD')

  git('checkout', 'master')
  return { baseSha, sha1, sha2 }
}

test('summarizeRefineryCandidates 精确归类 ready 并按 PR 编号升序 FIFO 排序', () => {
  const { counts, readyPrs } = summarizeRefineryCandidates([
    { number: 205, gateState: 'ready' },
    { number: 201, gateState: 'running' },
    { number: 202, gateState: 'ready' },
    { number: 203, gateState: 'stale_base' },
    { number: 204, gateState: 'draft' },
  ])
  assert.equal(counts.total, 5)
  assert.equal(counts.ready, 2)
  assert.equal(counts.running, 1)
  assert.equal(counts.stale_base, 1)
  assert.equal(counts.draft, 1)
  assert.deepEqual(readyPrs.map(p => p.number), [202, 205])
})

test('dry-run 只读规划单 PR FIFO 并写状态与审计文件，绝不触发 merge 写调用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'han-refinery-dry-'))
  try {
    const stateFile = join(dir, 'state', 'refinery.json')
    const auditFile = join(dir, 'state', 'audit.jsonl')
    const lockFile = join(dir, 'state', 'refinery.lock')
    let mergeCalled = 0

    const report = await runRefineryCycle({
      baseUrl: 'https://git.example.com',
      repo: 'acme/demo-platform',
      token: SECRET_TOKEN,
      dryRun: true,
      batchMerge: false,
      stateFile,
      auditFile,
      lockFile,
      giteaRequestFn: async () => ({ status: 200, json: { commit: { id: BASE_SHA } } }),
      fetchCandidatesFn: async () => [
        { number: 12, headSha: HEAD_SHA_2, headRefName: 'feat/b', gateState: 'ready', labels: [] },
        { number: 10, headSha: HEAD_SHA_1, headRefName: 'feat/a', gateState: 'ready', labels: [] },
        { number: 11, headSha: HEAD_SHA_2, headRefName: 'feat/hotfix', gateState: 'ready', labels: ['hotfix'] },
      ],
      mergePullRequestFn: async () => {
        mergeCalled += 1
        return { merged: true }
      },
    })

    assert.equal(mergeCalled, 0)
    assert.equal(report.action, 'single_planned')
    assert.deepEqual(report.wouldMergePrs, [10])
    assert.equal(report.mergedPrs.length, 0)

    const savedState = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.equal(savedState.action, 'single_planned')
    const auditLines = readFileSync(auditFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(auditLines.length, 1)
    assert.deepEqual(auditLines[0].wouldMergePrs, [10])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存在 >=2 个无冲突 L0 ready PR 时走批量合并列车（非 dryRun 执行，错误时脱敏 token）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'han-refinery-batch-'))
  try {
    const { baseSha, sha1, sha2 } = createFakeGitRepo(dir)
    const mergedNumbers = []

    const batchReport = await runRefineryCycle({
      baseUrl: 'https://git.example.com',
      repo: 'acme/demo-platform',
      token: SECRET_TOKEN,
      repoRoot: dir,
      gitSync: false,
      dryRun: false,
      batchMerge: true,
      minBatchSize: 2,
      maxBatchApply: 3,
      requiredContext: DEFAULT_REQUIRED_CONTEXT,
      giteaRequestFn: async () => ({ status: 200, json: { commit: { id: baseSha } } }),
      fetchCandidatesFn: async () => [
        { number: 101, title: 'feat 101', headSha: sha1, headRefName: 'pr-101', gateState: 'ready', labels: [] },
        { number: 102, title: 'feat 102', headSha: sha2, headRefName: 'pr-102', gateState: 'ready', labels: [] },
      ],
      executeL0MergeTrainFn: async ({ plan, dryRun }) => {
        assert.equal(dryRun, false)
        assert.equal(plan.combinedMigrationRisk, 'L0')
        assert.deepEqual(plan.trainBatch.map(p => p.number), [101, 102])
        mergedNumbers.push(...plan.trainBatch.map(p => p.number))
        return {
          executed: true,
          dryRun: false,
          eligible: true,
          reason: 'batch_merged',
          wouldMergePrs: [101, 102],
          mergedPrs: plan.trainBatch.map(p => ({ number: p.number, headSha: p.headSha })),
          failedPr: null,
          skippedPrs: [],
          savedMasterCiRuns: 1,
        }
      },
    })

    assert.equal(batchReport.action, 'batch_merged')
    assert.deepEqual(mergedNumbers, [101, 102])
    assert.equal(batchReport.trainSummary.savedMasterCiRuns, 1)

    // 单 PR 失败时错误信息必须对 token 脱敏
    const failReport = await runRefineryCycle({
      baseUrl: 'https://git.example.com',
      repo: 'acme/demo-platform',
      token: SECRET_TOKEN,
      dryRun: false,
      batchMerge: false,
      giteaRequestFn: async () => ({ status: 200, json: { commit: { id: baseSha } } }),
      fetchCandidatesFn: async () => [
        { number: 300, headSha: sha1, headRefName: 'pr-101', gateState: 'ready', labels: [] },
      ],
      mergePullRequestFn: async () => {
        throw new Error(`HTTP 405 header token=${SECRET_TOKEN}`)
      },
    })
    assert.equal(failReport.action, 'single_merge_failed')
    assert.equal(failReport.failedPr.error.includes(SECRET_TOKEN), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('acquireLockFile 阻止并发双实例并支持过期陈旧锁自愈', () => {
  const dir = mkdtempSync(join(tmpdir(), 'han-refinery-lock-'))
  try {
    const lockPath = join(dir, 'refinery.lock')
    const release = acquireLockFile(lockPath, { nowMs: 1_000_000 })
    assert.throws(() => acquireLockFile(lockPath, { nowMs: 1_001_000 }), /Refinery 锁已被活跃实例持有/)
    release()

    // 写入一个已超期的陈旧锁文件，新实例应能自动清理并接管
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, acquiredAtMs: 1000 }), 'utf8')
    const release2 = acquireLockFile(lockPath, { staleMs: 5000, nowMs: 20_000 })
    release2()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('promFile 原子输出低基数 Prometheus textfile 指标', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'han-refinery-prom-'))
  try {
    const promFile = join(dir, 'metrics', 'han_linux_refinery.prom')
    await runRefineryCycle({
      baseUrl: 'https://git.example.com',
      repo: 'acme/demo-platform',
      token: SECRET_TOKEN,
      dryRun: true,
      batchMerge: false,
      promFile,
      giteaRequestFn: async () => ({ status: 200, json: { commit: { id: BASE_SHA } } }),
      fetchCandidatesFn: async () => [
        { number: 10, headSha: HEAD_SHA_1, headRefName: 'feat/a', gateState: 'ready', labels: [] },
        { number: 11, headSha: HEAD_SHA_2, headRefName: 'feat/b', gateState: 'running', labels: [] },
      ],
    })
    const promText = readFileSync(promFile, 'utf8')
    assert.match(promText, /^han_linux_refinery_dry_run 1$/m)
    assert.match(promText, /^han_linux_refinery_open_prs 2$/m)
    assert.match(promText, /^han_linux_refinery_ready_prs 1$/m)
    assert.match(promText, /^han_linux_refinery_running_prs 1$/m)
    assert.match(promText, /^han_linux_refinery_merged_prs_last_cycle 0$/m)
    assert.match(promText, /^han_linux_refinery_cycle_failed 0$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('单 PR 自动合入路径拦截未带 l2-migration-approved 的 L2 迁移并在带标签后放行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'han-refinery-l2-gate-'))
  try {
    const { baseSha, sha1, sha2 } = createFakeGitRepo(dir)
    const merged = []

    const blockedReport = await runRefineryCycle({
      baseUrl: 'https://git.example.com',
      repo: 'acme/demo-platform',
      token: SECRET_TOKEN,
      repoRoot: dir,
      gitSync: false,
      dryRun: false,
      batchMerge: false,
      giteaRequestFn: async () => ({ status: 200, json: { commit: { id: baseSha } } }),
      fetchCandidatesFn: async () => [
        { number: 209, headSha: sha1, headRefName: 'codex/ef-version-boundary-v2', gateState: 'ready', labels: [] },
      ],
      classifyEfMigrationFn: async () => ({
        ok: true,
        level: 'L2',
        autoDeployEligible: false,
        summary: 'L2 version boundary rewrite',
      }),
      mergePullRequestFn: async ({ prNumber }) => {
        merged.push(prNumber)
        return { merged: true }
      },
    })

    assert.equal(merged.length, 0)
    assert.equal(blockedReport.action, 'idle')
    assert.equal(blockedReport.actionReason, 'blocked_l2_migration_requires_human')
    assert.equal(blockedReport.skippedPrs.length, 1)
    assert.equal(blockedReport.skippedPrs[0].number, 209)
    assert.equal(blockedReport.skippedPrs[0].reason, 'needs_human_l2_migration')

    const approvedReport = await runRefineryCycle({
      baseUrl: 'https://git.example.com',
      repo: 'acme/demo-platform',
      token: SECRET_TOKEN,
      repoRoot: dir,
      gitSync: false,
      dryRun: false,
      batchMerge: false,
      giteaRequestFn: async () => ({ status: 200, json: { commit: { id: baseSha } } }),
      fetchCandidatesFn: async () => [
        {
          number: 209,
          headSha: sha2,
          headRefName: 'codex/ef-version-boundary-v2',
          gateState: 'ready',
          labels: ['l2-migration-approved'],
        },
      ],
      classifyEfMigrationFn: async () => ({
        ok: true,
        level: 'L2',
        autoDeployEligible: false,
        summary: 'L2 version boundary rewrite',
      }),
      mergePullRequestFn: async ({ prNumber }) => {
        merged.push(prNumber)
        return { merged: true }
      },
    })

    assert.equal(approvedReport.action, 'single_merged')
    assert.deepEqual(merged, [209])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GitHub Multi-Forge 模式支持 dry-run 规划、live squash 合入与 /files L2 迁移文件清单阻断', async () => {
  const ghCalls = []
  let pr20Files = [{ filename: 'README.md' }]
  let pr20Status = 'success'

  const fakeFetch = async (url, init) => {
    ghCalls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null })
    if (url.endsWith('/branches/main')) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ commit: { sha: BASE_SHA } }) } }
    }
    if (url.includes('/pulls?state=open') && url.includes('base=main')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify([
            {
              number: 20,
              title: 'feat: github pr 20',
              draft: false,
              mergeable: true,
              head: { ref: 'feat/gh-20', sha: HEAD_SHA_1 },
              base: { ref: 'main', sha: BASE_SHA },
              labels: [],
            },
            {
              number: 21,
              title: 'wip: draft',
              draft: true,
              mergeable: true,
              head: { ref: 'feat/gh-21', sha: HEAD_SHA_2 },
              base: { ref: 'main', sha: BASE_SHA },
              labels: [],
            },
          ])
        },
      }
    }
    if (url.endsWith(`/commits/${HEAD_SHA_1}/status`)) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ statuses: [] }) } }
    }
    if (url.endsWith(`/commits/${HEAD_SHA_1}/check-runs`)) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            check_runs: [{ name: 'ci / required', status: 'completed', conclusion: pr20Status }],
          })
        },
      }
    }
    if (url.endsWith('/pulls/20/files')) {
      return { ok: true, status: 200, async text() { return JSON.stringify(pr20Files) } }
    }
    if (url.includes('/git/refs/heads/') && init.method === 'DELETE') {
      return { ok: true, status: 204, async text() { return '' } }
    }
    if (url.endsWith('/pulls/20/merge') && init.method === 'PUT') {
      return { ok: true, status: 200, async text() { return JSON.stringify({ merged: true }) } }
    }
    return { ok: false, status: 404, async text() { return JSON.stringify({ message: 'not found' }) } }
  }

  // 1. Dry-run plan
  const dryReport = await runRefineryCycle({
    forgeType: 'github',
    repo: 'acme/demo-platform',
    token: SECRET_TOKEN,
    base: 'main',
    requiredContext: 'ci / required',
    dryRun: true,
    fetchImpl: fakeFetch,
  })
  assert.equal(dryReport.forge, 'github')
  assert.equal(dryReport.action, 'single_planned')
  assert.deepEqual(dryReport.wouldMergePrs, [20])
  assert.equal(ghCalls.some(c => c.method === 'PUT'), false)

  // 2. Live blocked by migration files changed on /pulls/20/files
  pr20Files = [{ filename: 'src/Acme.EntityFrameworkCore/Migrations/20261202_DropCol.cs' }]
  const migRootBefore = process.env.EF_MIGRATION_ROOT
  // Use default MIGRATION_PATH_PREFIX when testing inside repo unless overridden cleanly:
  pr20Files = [{ filename: 'scripts/ci/ef-version-boundary.allow' }]
  const blockedReport = await runRefineryCycle({
    forgeType: 'github',
    repo: 'acme/demo-platform',
    token: SECRET_TOKEN,
    base: 'main',
    requiredContext: 'ci / required',
    dryRun: false,
    fetchImpl: fakeFetch,
  })
  assert.equal(migRootBefore, undefined)
  assert.equal(blockedReport.action, 'idle')
  assert.equal(blockedReport.actionReason, 'blocked_l2_migration_requires_human')
  assert.equal(blockedReport.skippedPrs[0].number, 20)

  // 3. Clean PR -> live squash merge via PUT /pulls/20/merge
  pr20Files = [{ filename: 'README.md' }]
  const liveReport = await runRefineryCycle({
    forgeType: 'github',
    repo: 'acme/demo-platform',
    token: SECRET_TOKEN,
    base: 'main',
    requiredContext: 'ci / required',
    dryRun: false,
    method: 'squash',
    fetchImpl: fakeFetch,
  })
  assert.equal(liveReport.forge, 'github')
  assert.equal(liveReport.action, 'single_merged')
  assert.equal(liveReport.mergedPrs[0].number, 20)
  const mergeCall = ghCalls.find(c => c.url.endsWith('/pulls/20/merge') && c.method === 'PUT')
  assert.ok(mergeCall)
  assert.equal(mergeCall.body.merge_method, 'squash')
  assert.equal(mergeCall.body.sha, HEAD_SHA_1)
})

test('resolveRequiredContext：GitHub 默认不限定上下文，Gitea/Forgejo 仍要求默认 context', () => {
  assert.equal(resolveRequiredContext({ forgeType: 'github' }), '')
  assert.equal(resolveRequiredContext({ envValue: 'ci / required', forgeType: 'github' }), 'ci / required')
  assert.equal(
    resolveRequiredContext({ flagValue: 'ci / explicit', envValue: 'ci / required', forgeType: 'github' }),
    'ci / explicit',
  )
  assert.equal(resolveRequiredContext({ forgeType: 'gitea' }), DEFAULT_REQUIRED_CONTEXT)
  assert.equal(resolveRequiredContext({ forgeType: 'forgejo' }), DEFAULT_REQUIRED_CONTEXT)
})
