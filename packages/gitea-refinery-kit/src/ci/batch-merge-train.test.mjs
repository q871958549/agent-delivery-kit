import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { DEFAULT_REQUIRED_CONTEXT } from '../gitea-pr.mjs'
import {
  assertSafeStageRef,
  detectForge,
  executeL0MergeTrain,
  fetchOpenPrCandidatesFromGitea,
  planMergeTrain,
  renderMergeTrainMarkdown,
  runCli,
  stageTrainRef,
} from './batch-merge-train.mjs'

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function writeAndCommit(repoDir, branch, baseSha, files, message) {
  const checkoutArgs = baseSha
    ? ['checkout', '-B', branch, baseSha]
    : ['checkout', '-B', branch]
  git(repoDir, checkoutArgs)
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(repoDir, relPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
    git(repoDir, ['add', relPath])
  }
  git(repoDir, ['commit', '-m', message])
  return git(repoDir, ['rev-parse', 'HEAD'])
}

test('内存级 ORT 递推：跳过文本冲突与同域 ModelSnapshot 碰撞，合并其余无冲突 PR 且不污染工作区', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'han-batch-train-'))
  try {
    git(tempRoot, ['init', '-b', 'master'])
    const baseSha = writeAndCommit(
      tempRoot,
      'master',
      '',
      {
        'src/ServiceA.cs': 'class ServiceA { int V = 1; }\n',
        'src/Shared.cs': 'class Shared { string Name = "init"; }\n',
        'src/Acme.EntityFrameworkCore/Migrations/Hr/HrDbContextModelSnapshot.cs':
          '// snapshot v1\nclass HrSnapshot {}\n',
      },
      'init master',
    )

    // PR #101: touches ServiceA + HrSnapshot + safe L1 migration
    const pr101Sha = writeAndCommit(
      tempRoot,
      'feat/pr-101',
      baseSha,
      {
        'src/ServiceA.cs': 'class ServiceA { int V = 2; }\n',
        'src/Acme.EntityFrameworkCore/Migrations/Hr/HrDbContextModelSnapshot.cs':
          '// snapshot v1\n// added col A\nclass HrSnapshot {}\n',
        'src/Acme.EntityFrameworkCore/Migrations/Hr/20261112010000_AddColA.cs': `
          public partial class AddColA : Migration {
            protected override void Up(MigrationBuilder migrationBuilder) {
              migrationBuilder.AddColumn<string>(name: "ColA", table: "AppStaff", nullable: true);
            }
          }
        `,
        'src/Acme.EntityFrameworkCore/Migrations/Hr/20261112010000_AddColA.Designer.cs':
          '// designer A\n',
      },
      'pr 101',
    )

    // PR #102: text conflict on ServiceA.cs with PR #101 -> must defer, not block #104
    const pr102Sha = writeAndCommit(
      tempRoot,
      'feat/pr-102',
      baseSha,
      {
        'src/ServiceA.cs': 'class ServiceA { int V = 999; }\n',
      },
      'pr 102 conflict',
    )

    // PR #103: non-conflicting lines in HrSnapshot, but touches SAME ModelSnapshot -> semantic conflict!
    const pr103Sha = writeAndCommit(
      tempRoot,
      'feat/pr-103',
      baseSha,
      {
        'src/Acme.EntityFrameworkCore/Migrations/Hr/HrDbContextModelSnapshot.cs':
          '// header change\n// snapshot v1\nclass HrSnapshot { /* tail */ }\n',
      },
      'pr 103 snapshot collision',
    )

    // PR #104: clean independent module -> should board the train together with #101!
    const pr104Sha = writeAndCommit(
      tempRoot,
      'feat/pr-104',
      baseSha,
      {
        'web-react/src/feature.ts': 'export const ok = true;\n',
      },
      'pr 104 clean',
    )

    // Switch working tree back to master and verify planMergeTrain leaves working tree 100% untouched
    git(tempRoot, ['checkout', 'master'])

    const plan = planMergeTrain({
      repoRoot: tempRoot,
      baseSha,
      allowFetch: false,
      candidates: [
        { number: 101, title: '人事字段扩展', headSha: pr101Sha, gateState: 'ready' },
        { number: 102, title: 'ServiceA 冲突改动', headSha: pr102Sha, gateState: 'ready' },
        { number: 103, title: '同域 Hr 快照改动', headSha: pr103Sha, gateState: 'ready' },
        { number: 104, title: '前端独立特性', headSha: pr104Sha, gateState: 'ready' },
        { number: 105, title: 'CI 仍在跑', headSha: pr104Sha, gateState: 'running' },
        { number: 106, title: '线上紧急修复', headSha: pr104Sha, labels: ['hotfix'], gateState: 'ready' },
      ],
    })

    assert.deepEqual(
      plan.trainBatch.map(i => i.number),
      [101, 104],
    )
    assert.equal(plan.savedMasterCiRuns, 1)
    assert.equal(plan.combinedMigrationRisk, 'L1')

    const def102 = plan.deferred.find(d => d.number === 102)
    assert.equal(def102?.reason, 'git-merge-conflict')
    assert.deepEqual(def102?.conflicts, ['src/ServiceA.cs'])

    const def103 = plan.deferred.find(d => d.number === 103)
    assert.equal(def103?.reason, 'semantic-conflict:model-snapshot')

    assert.equal(plan.excluded.length, 2)
    assert.equal(git(tempRoot, ['rev-parse', 'HEAD']), baseSha)
    assert.equal(git(tempRoot, ['status', '--porcelain']), '')

    // Stage to allowed ci-train/* ref works, while master/feature refs are strictly rejected
    const staged = stageTrainRef(
      tempRoot,
      'refs/heads/ci-train/batch-test',
      plan.syntheticHeadSha,
    )
    assert.equal(staged.headSha, plan.syntheticHeadSha)
    assert.equal(
      git(tempRoot, ['rev-parse', 'refs/heads/ci-train/batch-test']),
      plan.syntheticHeadSha,
    )

    assert.throws(
      () => assertSafeStageRef('refs/heads/master'),
      /严禁直写 master/,
    )
    assert.throws(
      () => assertSafeStageRef('refs/heads/feat/pr-101'),
      /仅允许/,
    )

    const md = renderMergeTrainMarkdown(plan)
    assert.match(md, /本班可零冲突合入数\*\*：\*\*2\*\* 个 PR/)
    assert.match(md, /semantic-conflict:model-snapshot/)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('detectForge 按参数、环境变量与 git remote 自动识别 Gitea 与 GitHub', () => {
  assert.equal(
    detectForge({ forge: 'auto', env: {}, remoteUrl: 'https://git.example.com/ACME/Demo.git' }),
    'gitea',
  )
  assert.equal(
    detectForge({ forge: 'auto', env: {}, remoteUrl: 'https://github.com/org/repo.git' }),
    'github',
  )
  assert.equal(
    detectForge({ forge: 'auto', env: { GITEA_TOKEN_FILE: '/tmp/tok' }, remoteUrl: 'https://github.com/org/repo.git' }),
    'gitea',
  )
  assert.equal(detectForge({ forge: 'github', env: { GITEA_URL: 'https://git.local' } }), 'github')
  assert.throws(() => detectForge({ forge: 'gitlab' }), /不支持的 --forge/)
})

test('Gitea 原生采集 + 投机合车编组：精确门禁判定、ModelSnapshot 拆批、草稿/阻断标签排除与 CLI 端到端', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'han-gitea-spec-train-'))
  const token = 'unit_test_gitea_train_secret_token'
  let server
  try {
    git(tempRoot, ['init', '-b', 'master'])
    const oldBaseSha = writeAndCommit(
      tempRoot,
      'master',
      '',
      {
        'src/Core.cs': 'class Core { int V = 1; }\n',
        'src/Acme.EntityFrameworkCore/Migrations/Sales/SalesDbContextModelSnapshot.cs':
          '// sales v1\nclass SalesSnapshot {}\n',
      },
      'initial base',
    )
    const masterSha = writeAndCommit(
      tempRoot,
      'master',
      oldBaseSha,
      {
        'README.md': '# Master Advanced\n',
      },
      'advance master',
    )

    // PR #201: ready + touches SalesSnapshot
    const sha201 = writeAndCommit(
      tempRoot,
      'feat/201',
      masterSha,
      {
        'src/Module201.cs': 'class M201 {}\n',
        'src/Acme.EntityFrameworkCore/Migrations/Sales/SalesDbContextModelSnapshot.cs':
          '// sales v2\nclass SalesSnapshot {}\n',
      },
      'pr 201 ready',
    )
    // PR #202: running + clean -> enters speculativeTrainBatch (needsRetest=true)
    const sha202 = writeAndCommit(
      tempRoot,
      'feat/202',
      masterSha,
      {
        'src/Module202.cs': 'class M202 {}\n',
      },
      'pr 202 running',
    )
    // PR #203: stale_base (based on oldBaseSha, green on old base) + clean -> enters speculativeTrainBatch
    const sha203 = writeAndCommit(
      tempRoot,
      'feat/203',
      oldBaseSha,
      {
        'src/Module203.cs': 'class M203 {}\n',
      },
      'pr 203 stale base green',
    )
    // PR #204: running + touches SAME SalesSnapshot -> deferred in speculative due to ModelSnapshot collision!
    const sha204 = writeAndCommit(
      tempRoot,
      'feat/204',
      masterSha,
      {
        'src/Acme.EntityFrameworkCore/Migrations/Sales/SalesDbContextModelSnapshot.cs':
          '// sales conflict\nclass SalesSnapshot { int X; }\n',
      },
      'pr 204 running snapshot conflict',
    )
    // PR #205: failed -> must NOT enter trainBatch OR speculativeTrainBatch
    const sha205 = writeAndCommit(
      tempRoot,
      'feat/205',
      masterSha,
      {
        'src/Module205.cs': 'class M205 {}\n',
      },
      'pr 205 failed',
    )
    // PR #206: waiting -> must NOT enter speculativeTrainBatch
    const sha206 = writeAndCommit(
      tempRoot,
      'feat/206',
      masterSha,
      {
        'src/Module206.cs': 'class M206 {}\n',
      },
      'pr 206 waiting',
    )
    // PR #207: draft via title prefix
    // PR #208: blocked label do-not-merge
    // PR #209: targets non-master branch (should be ignored)

    git(tempRoot, ['checkout', 'master'])

    const statusesBySha = {
      [sha201]: [{ context: DEFAULT_REQUIRED_CONTEXT, status: 'success', description: 'all green' }],
      [sha202]: [{ context: DEFAULT_REQUIRED_CONTEXT, status: 'pending', description: 'running pg18' }],
      [sha203]: [{ context: DEFAULT_REQUIRED_CONTEXT, status: 'success', description: 'green on old base' }],
      [sha204]: [{ context: DEFAULT_REQUIRED_CONTEXT, status: 'pending', description: 'running' }],
      [sha205]: [{ context: DEFAULT_REQUIRED_CONTEXT, status: 'failure', description: 'unit test failed' }],
      [sha206]: [],
    }
    const statusRequests = []

    const page1Prs = [
      {
        number: 201,
        title: '就绪销售快照 PR',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: masterSha },
        head: { ref: 'feat/201', sha: sha201 },
      },
      {
        number: 202,
        title: '运行中独立模块 PR',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: masterSha },
        head: { ref: 'feat/202', sha: sha202 },
      },
      {
        number: 203,
        title: '基线落后零冲突 PR',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: oldBaseSha },
        head: { ref: 'feat/203', sha: sha203 },
      },
      {
        number: 204,
        title: '运行中销售快照碰撞 PR',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: masterSha },
        head: { ref: 'feat/204', sha: sha204 },
      },
    ]
    const page2Prs = [
      {
        number: 205,
        title: '门禁失败 PR',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: masterSha },
        head: { ref: 'feat/205', sha: sha205 },
      },
      {
        number: 206,
        title: '待触发 PR',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: masterSha },
        head: { ref: 'feat/206', sha: sha206 },
      },
      {
        number: 207,
        title: 'draft: 标题草稿 PR',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: masterSha },
        head: { ref: 'feat/207', sha: sha202 },
      },
      {
        number: 208,
        title: '阻断标签 PR',
        draft: false,
        mergeable: true,
        labels: [{ name: 'do-not-merge' }],
        base: { ref: 'master', sha: masterSha },
        head: { ref: 'feat/208', sha: sha202 },
      },
      {
        number: 209,
        title: '非主干目标分支 PR',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'release/v2', sha: masterSha },
        head: { ref: 'feat/209', sha: sha202 },
      },
    ]

    server = http.createServer((req, res) => {
      if (req.headers.authorization !== `token ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: `bad token ${token}` }))
        return
      }
      const parsed = new URL(req.url, 'http://127.0.0.1')
      res.setHeader('Content-Type', 'application/json')

      if (req.method === 'GET' && parsed.pathname === '/api/v1/repos/ACME/Demo/pulls') {
        const page = Number(parsed.searchParams.get('page') || '1')
        const limit = Number(parsed.searchParams.get('limit') || '50')
        const all = [...page1Prs, ...page2Prs]
        const slice = all.slice((page - 1) * limit, page * limit)
        res.writeHead(200)
        res.end(JSON.stringify(slice))
        return
      }
      const statusMatch = parsed.pathname.match(/^\/api\/v1\/repos\/ACME\/Demo\/commits\/([a-f0-9]{40})\/status$/)
      if (req.method === 'GET' && statusMatch) {
        const sha = statusMatch[1]
        statusRequests.push(sha)
        const statuses = statusesBySha[sha] || []
        res.writeHead(200)
        res.end(JSON.stringify({ state: statuses[0]?.status || 'pending', statuses }))
        return
      }
      res.writeHead(404)
      res.end(JSON.stringify({ message: 'not found' }))
    })

    await new Promise(r => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    const baseUrl = `http://127.0.0.1:${port}`

    // 设置非 github.com 的 origin，校验无需 --repo/--url 亦可从 origin 推导（显式传 --url 测试回环）
    git(tempRoot, ['remote', 'add', 'origin', `${baseUrl}/ACME/Demo.git`])

    const candidates = await fetchOpenPrCandidatesFromGitea({
      baseUrl,
      repo: 'ACME/Demo',
      token,
      baseRefName: 'master',
      baseSha: masterSha,
      allowHttpLoopback: true,
      pageLimit: 4, // 强制触发多页分页
    })

    // #209 指向 release/v2 必须被跳过
    assert.equal(candidates.some(c => c.number === 209), false)
    assert.equal(candidates.find(c => c.number === 201)?.gateState, 'ready')
    assert.equal(candidates.find(c => c.number === 202)?.gateState, 'running')
    assert.equal(candidates.find(c => c.number === 203)?.gateState, 'stale_base')
    assert.equal(candidates.find(c => c.number === 203)?.staleBase, true)
    assert.equal(candidates.find(c => c.number === 205)?.gateState, 'failed')
    assert.equal(candidates.find(c => c.number === 206)?.gateState, 'waiting')
    assert.equal(candidates.find(c => c.number === 207)?.isDraft, true)
    // 草稿 #207 与阻断标签 #208 不应浪费额外的 /status API 请求
    assert.equal(statusRequests.length, 6)

    const plan = planMergeTrain({
      repoRoot: tempRoot,
      baseSha: masterSha,
      candidates,
      allowFetch: false,
      speculative: true,
    })

    // 常规 trainBatch 严格只包含就绪 #201（零放松）
    assert.deepEqual(plan.trainBatch.map(i => i.number), [201])
    assert.equal(plan.savedMasterCiRuns, 0)

    // 投机编组在 #201 基础上收入 running #202 与 stale_base #203
    assert.deepEqual(plan.speculativeTrainBatch.map(i => i.number), [201, 202, 203])
    assert.equal(plan.speculativeSavedRuns, 2)
    assert.equal(plan.speculativeTrainBatch[0].needsRetest, false)
    assert.equal(plan.speculativeTrainBatch[1].needsRetest, true)
    assert.equal(plan.speculativeTrainBatch[1].gateState, 'running')
    assert.equal(plan.speculativeTrainBatch[2].needsRetest, true)
    assert.equal(plan.speculativeTrainBatch[2].gateState, 'stale_base')

    // #204 同域 SalesSnapshot 碰撞被投机编组自动顺延
    const specDef204 = plan.speculativeDeferred.find(d => d.number === 204)
    assert.equal(specDef204?.reason, 'semantic-conflict:model-snapshot')

    // 草稿 #207、阻断标签 #208、失败 #205、待触发 #206 均被排除
    assert.equal(plan.excluded.find(e => e.number === 207)?.reason, 'draft')
    assert.equal(plan.excluded.find(e => e.number === 208)?.reason, 'blocked-label')
    assert.equal(plan.excluded.find(e => e.number === 205)?.reason, 'ci-failed')
    assert.equal(plan.excluded.find(e => e.number === 206)?.reason, 'ci-waiting')

    const md = renderMergeTrainMarkdown(plan)
    assert.match(md, /投机合车编组（Speculative）/)
    assert.match(md, /#202.*`running`.*是（投机）/)
    assert.match(md, /#203.*`stale_base`.*是（投机）/)
    assert.match(md, /blocked-label/)

    // CLI 端到端测试（不传 --repo/--url，直接由 origin 推导）
    const chunks = []
    const code = await runCli(
      [
        'plan',
        '--forge',
        'auto',
        '--repo-root',
        tempRoot,
        '--base',
        'master',
        '--allow-http-loopback',
        '--speculative',
        '--format',
        'json',
      ],
      {
        env: { GITEA_TOKEN: token },
        stdout: { write: chunk => { chunks.push(String(chunk)); return true } },
      },
    )
    assert.equal(code, 0)
    const cliJson = JSON.parse(chunks.join(''))
    assert.equal(cliJson.forge, 'gitea')
    assert.equal(cliJson.repo, 'ACME/Demo')
    assert.deepEqual(cliJson.trainBatch.map(i => i.number), [201])
    assert.deepEqual(cliJson.speculativeTrainBatch.map(i => i.number), [201, 202, 203])

    // 校验错误消息绝不泄露令牌明文
    await assert.rejects(
      () =>
        fetchOpenPrCandidatesFromGitea({
          baseUrl,
          repo: 'ACME/Demo',
          token: 'wrong_secret_xyz',
          allowHttpLoopback: true,
        }),
      err => {
        assert.match(err.message, /HTTP 401/)
        assert.ok(!err.message.includes('wrong_secret_xyz'))
        return true
      },
    )
  } finally {
    if (server) await new Promise(r => server.close(r))
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('executeL0MergeTrain & CLI execute-l0：支持 L0 批量 Squash 合入、Dry-Run 拦截、L1 拒绝与中途 409 Fail-Fast', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'han-batch-exec-l0-'))
  let server = null
  const mergeRequests = []
  let failOnPr = 0
  let pr202MergedFlag = false
  try {
    git(tempRoot, ['init', '-b', 'master'])
    const baseSha = writeAndCommit(
      tempRoot,
      'master',
      '',
      { 'README.md': 'init\n' },
      'init',
    )
    const pr201Sha = writeAndCommit(
      tempRoot,
      'feat/l0-201',
      baseSha,
      { 'src/A.cs': 'class A {}\n' },
      'pr 201',
    )
    const pr202Sha = writeAndCommit(
      tempRoot,
      'feat/l0-202',
      baseSha,
      { 'src/B.cs': 'class B {}\n' },
      'pr 202',
    )
    const pr203Sha = writeAndCommit(
      tempRoot,
      'feat/l0-203',
      baseSha,
      { 'src/C.cs': 'class C {}\n' },
      'pr 203',
    )
    git(tempRoot, ['checkout', 'master'])

    const token = 'exec_l0_test_token'
    const pullsList = [
      {
        number: 201,
        title: 'L0 A',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: baseSha },
        head: { ref: 'feat/l0-201', sha: pr201Sha },
      },
      {
        number: 202,
        title: 'L0 B',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: baseSha },
        head: { ref: 'feat/l0-202', sha: pr202Sha },
      },
      {
        number: 203,
        title: 'L0 C',
        draft: false,
        mergeable: true,
        labels: [],
        base: { ref: 'master', sha: baseSha },
        head: { ref: 'feat/l0-203', sha: pr203Sha },
      },
    ]

    server = http.createServer((req, res) => {
      if (req.headers.authorization !== `token ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'unauthorized' }))
        return
      }
      const reqUrl = new URL(req.url, 'http://127.0.0.1')
      const mPulls = reqUrl.pathname.match(/^\/api\/v1\/repos\/ACME\/Demo\/pulls$/)
      if (req.method === 'GET' && mPulls) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(pullsList))
        return
      }
      const mStatus = reqUrl.pathname.match(/^\/api\/v1\/repos\/ACME\/Demo\/commits\/([0-9a-f]{40})\/status$/)
      if (req.method === 'GET' && mStatus) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ statuses: [{ context: DEFAULT_REQUIRED_CONTEXT, status: 'success' }] }))
        return
      }
      const mView = reqUrl.pathname.match(/^\/api\/v1\/repos\/ACME\/Demo\/pulls\/(\d+)$/)
      if (req.method === 'GET' && mView) {
        const num = Number(mView[1])
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ number: num, merged: num === 202 ? pr202MergedFlag : false }))
        return
      }
      const mMerge = reqUrl.pathname.match(/^\/api\/v1\/repos\/ACME\/Demo\/pulls\/(\d+)\/merge$/)
      if (req.method === 'POST' && mMerge) {
        const num = Number(mMerge[1])
        const chunks = []
        req.on('data', c => chunks.push(c))
        req.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          mergeRequests.push({ number: num, payload })
          if (num === failOnPr) {
            res.writeHead(409, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ message: 'conflict or head mismatch' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ merged: true }))
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise(r => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const baseUrl = `http://127.0.0.1:${port}`
    git(tempRoot, ['remote', 'add', 'origin', `${baseUrl}/ACME/Demo.git`])

    // 1. L1 迁移风险批车必须被严格拒绝，0 次远端合入请求
    const l1Rejected = await executeL0MergeTrain({
      plan: {
        forge: 'gitea',
        combinedMigrationRisk: 'L1',
        trainBatch: [
          { number: 201, headSha: pr201Sha, gateState: 'ready', migrationRisk: 'L1' },
          { number: 202, headSha: pr202Sha, gateState: 'ready', migrationRisk: 'L0' },
        ],
      },
      baseUrl,
      repo: 'ACME/Demo',
      token,
      allowHttpLoopback: true,
      dryRun: false,
    })
    assert.equal(l1Rejected.eligible, false)
    assert.equal(l1Rejected.reason, 'non_l0_migration_risk')
    assert.equal(mergeRequests.length, 0)

    // 2. CLI execute-l0 默认 dry-run，不发 merge 请求
    const dryChunks = []
    const dryCode = await runCli(
      [
        'execute-l0',
        '--forge',
        'gitea',
        '--repo-root',
        tempRoot,
        '--base',
        'master',
        '--allow-http-loopback',
        '--max-apply',
        '2',
        '--format',
        'json',
      ],
      {
        env: { GITEA_TOKEN: token },
        stdout: { write: c => { dryChunks.push(String(c)); return true } },
      },
    )
    assert.equal(dryCode, 0)
    const dryOut = JSON.parse(dryChunks.join(''))
    assert.equal(dryOut.execution.dryRun, true)
    assert.equal(dryOut.execution.eligible, true)
    assert.deepEqual(dryOut.execution.wouldMergePrs, [201, 202])
    assert.equal(mergeRequests.length, 0)

    // 3. --apply 真实依次合并 2 个 PR（带精确 head_commit_id 与 delete_branch_after_merge）
    const applyChunks = []
    const applyCode = await runCli(
      [
        'execute-l0',
        '--forge',
        'gitea',
        '--repo-root',
        tempRoot,
        '--base',
        'master',
        '--allow-http-loopback',
        '--apply',
        '--max-apply',
        '2',
        '--format',
        'json',
      ],
      {
        env: { GITEA_TOKEN: token },
        stdout: { write: c => { applyChunks.push(String(c)); return true } },
      },
    )
    assert.equal(applyCode, 0)
    const applyOut = JSON.parse(applyChunks.join(''))
    assert.equal(applyOut.execution.executed, true)
    assert.equal(applyOut.execution.savedMasterCiRuns, 1)
    assert.deepEqual(applyOut.execution.mergedPrs.map(p => p.number), [201, 202])
    assert.equal(mergeRequests.length, 2)
    assert.equal(mergeRequests[0].payload.Do, 'squash')
    assert.equal(mergeRequests[0].payload.head_commit_id, pr201Sha)
    assert.equal(mergeRequests[0].payload.delete_branch_after_merge, true)
    assert.equal(mergeRequests[1].payload.head_commit_id, pr202Sha)

    // 4. 第 2 个 PR 返回 409 且回查 merged=false 时，Fail-Fast 跳过第 3 个 PR
    mergeRequests.length = 0
    failOnPr = 202
    pr202MergedFlag = false
    const failRes = await executeL0MergeTrain({
      plan: {
        forge: 'gitea',
        combinedMigrationRisk: 'L0',
        trainBatch: [
          { number: 201, headSha: pr201Sha, gateState: 'ready', migrationRisk: 'L0' },
          { number: 202, headSha: pr202Sha, gateState: 'ready', migrationRisk: 'L0' },
          { number: 203, headSha: pr203Sha, gateState: 'ready', migrationRisk: 'L0' },
        ],
      },
      baseUrl,
      repo: 'ACME/Demo',
      token,
      allowHttpLoopback: true,
      maxApply: 3,
      dryRun: false,
    })
    assert.equal(failRes.reason, 'partial_failure_stopped')
    assert.deepEqual(failRes.mergedPrs.map(p => p.number), [201])
    assert.equal(failRes.failedPr?.number, 202)
    assert.equal(failRes.failedPr?.status, 409)
    assert.deepEqual(failRes.skippedPrs, [203])
    assert.equal(mergeRequests.length, 2)
  } finally {
    if (server) await new Promise(r => server.close(r))
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
