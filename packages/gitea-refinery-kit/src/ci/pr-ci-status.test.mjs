import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectSnapshot, evaluateSnapshot, validateOutput, validatePreviousSnapshot } from './pr-ci-status.mjs'

const head = 'a'.repeat(40)
const pr = { number: 7, state: 'open', draft: false, head: { sha: head }, html_url: 'https://github.com/example/repo/pull/7' }
const run = { id: 12, run_attempt: 1, head_sha: head, event: 'pull_request', pull_requests: [{ number: 7 }], created_at: '2026-11-02T01:00:00Z', status: 'completed', conclusion: 'success' }
const gate = { run_id: 12, name: 'CI 全量门禁', status: 'completed', conclusion: 'success' }
const evaluate = (extra = {}) => evaluateSnapshot({ repo: 'example/repo', pr, runs: [run], jobs: [gate], expectedHead: head, ...extra })

test('仅精确 PR、SHA、最新 CI 及真实成功的全量门禁才 ready', () => {
  assert.equal(evaluate().state, 'ready')
  assert.equal(evaluate().mergeAuthorized, false)
  for (const conclusion of ['skipped', 'neutral', 'failure', 'cancelled', null]) {
    assert.equal(evaluate({ jobs: [{ ...gate, conclusion }] }).state, 'failed')
  }
  assert.equal(evaluate({ jobs: [] }).state, 'failed')
  assert.equal(evaluate({ jobs: [gate, gate] }).state, 'failed')
})

test('新提交、草稿和关闭不能复用旧绿色结果', () => {
  assert.equal(evaluate({ pr: { ...pr, head: { sha: 'b'.repeat(40) } } }).state, 'superseded')
  assert.equal(evaluate({ pr: { ...pr, draft: true } }).state, 'draft')
  assert.equal(evaluate({ pr: { ...pr, state: 'closed', merged: false } }).state, 'closed')
  assert.equal(evaluate({ pr: { ...pr, state: 'closed', merged: true } }).state, 'merged')
})

test('不混用同 SHA 的其他 PR 或 push 运行', () => {
  assert.equal(evaluate({ runs: [{ ...run, pull_requests: [{ number: 8 }] }], jobs: [] }).state, 'waiting')
  assert.equal(evaluate({ runs: [{ ...run, event: 'push' }], jobs: [] }).state, 'waiting')
  assert.equal(evaluate({ runs: [{ ...run, head_sha: 'b'.repeat(40) }], jobs: [] }).state, 'waiting')
})

test('以最新创建的运行判定，旧绿色或旧运行晚重跑不能盖过新失败', () => {
  const newer = { ...run, id: 13, status: 'completed', conclusion: 'failure', created_at: '2026-11-02T02:00:00Z' }
  assert.equal(evaluate({ runs: [run, newer], jobs: [] }).state, 'failed')
  assert.throws(() => evaluate({ runs: [newer, run] }), /Jobs 与最新/)
})

test('排队和执行状态立即返回，失败不自动重跑', () => {
  for (const status of ['queued', 'in_progress', 'waiting']) {
    assert.equal(evaluate({ runs: [{ ...run, status, conclusion: null }], jobs: [] }).state, 'running')
  }
  assert.equal(evaluate({ runs: [{ ...run, conclusion: 'cancelled' }] }).state, 'failed')
})

test('只提示终态变化，重复读取和排队保持静默', () => {
  const first = evaluate()
  assert.equal(first.notify, true)
  assert.equal(evaluate({ previous: first }).notify, false)
  assert.equal(evaluate({ runs: [], jobs: [] }).notify, false)
  assert.equal(evaluate({ pr: { ...pr, draft: true } }).notify, false)
})

test('元数据缺失或模糊结果拒绝放行', () => {
  assert.throws(() => evaluate({ expectedHead: 'main' }), /SHA/)
  assert.throws(() => evaluate({ pr: { ...pr, draft: undefined } }), /元数据/)
  assert.throws(() => evaluate({ jobs: null }), /查询结果/)
  assert.throws(() => evaluate({ jobs: [{ ...gate, run_id: 9 }] }), /Jobs/)
  for (const changes of [{ id: undefined }, { run_attempt: 0 }, { created_at: 'unknown' }]) {
    assert.throws(() => evaluate({ runs: [{ ...run, ...changes }] }), /身份元数据/)
  }
})

test('拒绝仓内文件和非 JSON 路径，避免快照覆盖代码或配置', () => {
  const fakeRepo = mkdtempSync(join(tmpdir(), 'pr-ci-status-git-'))
  try {
    mkdirSync(join(fakeRepo, '.git'))
    assert.throws(() => validateOutput(join(fakeRepo, 'sub', 'snapshot.json')), /Git 工作区/)
    assert.throws(() => validateOutput('report.txt'), /仓外 .json/)
  } finally {
    rmSync(fakeRepo, { recursive: true, force: true })
  }
})

test('已有 JSON 必须是同一 repo/PR 的真实快照，falsy 值不能绕过覆盖保护', () => {
  for (const value of [null, false, 0, '', [], {}, { ...evaluate(), repository: 'another/repo' }, { ...evaluate(), pr: 8 }]) {
    assert.throws(() => validatePreviousSnapshot(value, 'example/repo', 7), /拒绝覆盖/)
  }
  validatePreviousSnapshot(evaluate(), 'example/repo', 7)
})

test('同 SHA 的新 run 或新 attempt 在查询期间出现时旧绿色不能放行', () => {
  for (const change of [{ id: 13 }, { run_attempt: 2 }, { status: 'in_progress', conclusion: null }]) {
    let queries = 0
    const result = collectSnapshot({ repo: 'example/repo', number: 7, expectedHead: head,
      get: () => pr,
      list: endpoint => endpoint.includes('/jobs?') ? [gate] : [++queries === 1 ? run : { ...run, ...change }],
    })
    assert.equal(result.state, 'waiting')
    assert.equal(result.notify, false)
  }
})

test('查询后再次复核 PR，期间更新提交或转草稿立即废弃绿色', () => {
  for (const current of [{ ...pr, head: { sha: 'b'.repeat(40) } }, { ...pr, draft: true }]) {
    let reads = 0
    const result = collectSnapshot({ repo: 'example/repo', number: 7, expectedHead: head,
      get: () => ++reads === 1 ? pr : current,
      list: endpoint => endpoint.includes('/jobs?') ? [gate] : [run],
    })
    assert.equal(reads, 2)
    assert.equal(result.state, current.draft ? 'draft' : 'superseded')
  }
})

test('拒绝非法参数，API 失败原样抛出，不能用旧快照补成成功', () => {
  for (const repo of ['-R other/repo', 'owner/repo?token=x', 'owner/repo/extra']) {
    assert.throws(() => collectSnapshot({ repo, number: 7, expectedHead: head }), /合法/)
  }
  assert.throws(() => collectSnapshot({ repo: 'example/repo', number: 7, expectedHead: head, get: () => { throw new Error('offline') } }), /offline/)
})
