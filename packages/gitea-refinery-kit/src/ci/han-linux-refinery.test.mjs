import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_REQUIRED_CONTEXT } from '../gitea-pr.mjs'
import {
  acquireLockFile,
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
