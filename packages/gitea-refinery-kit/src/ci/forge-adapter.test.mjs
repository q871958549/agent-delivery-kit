import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createForgeClient,
  detectForgeType,
  normalizeBaseUrl,
  normalizeCommitChecks,
  resolveAuthToken,
  runCli,
} from './forge-adapter.mjs'

function mockJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body)
    },
  }
}

test('detectForgeType 自动识别 github / forgejo / gitea 并拒绝未知类型', () => {
  assert.equal(detectForgeType({ baseUrl: 'https://github.com/acme/demo' }), 'github')
  assert.equal(detectForgeType({ baseUrl: 'https://api.github.com' }), 'github')
  assert.equal(detectForgeType({ baseUrl: 'https://ghes.example.com/api/v3' }), 'github')
  assert.equal(detectForgeType({ baseUrl: 'https://codeberg.org/acme/demo' }), 'forgejo')
  assert.equal(detectForgeType({ baseUrl: 'https://forgejo.example.com' }), 'forgejo')
  assert.equal(detectForgeType({ baseUrl: 'https://git.example.com:3443' }), 'gitea')
  assert.equal(detectForgeType({ forgeType: 'Forgejo', baseUrl: 'https://git.example.com' }), 'forgejo')
  assert.throws(() => detectForgeType({ forgeType: 'bitbucket' }), /不支持的 Forge 类型/)
})

test('normalizeBaseUrl 规范 GitHub/GHES/Gitea 地址并执行 HTTPS 与防凭据拦截', () => {
  assert.equal(normalizeBaseUrl({ forgeType: 'github' }), 'https://api.github.com')
  assert.equal(normalizeBaseUrl({ forgeType: 'github', baseUrl: 'https://github.com/' }), 'https://api.github.com')
  assert.equal(
    normalizeBaseUrl({ forgeType: 'github', baseUrl: 'https://ghes.example.com/api/v3/' }),
    'https://ghes.example.com/api/v3',
  )
  assert.equal(
    normalizeBaseUrl({ forgeType: 'gitea', baseUrl: 'https://git.example.com:3443/' }),
    'https://git.example.com:3443',
  )
  assert.equal(
    normalizeBaseUrl({ forgeType: 'gitea', baseUrl: 'http://127.0.0.1:3000/' }),
    'http://127.0.0.1:3000',
  )
  assert.throws(() => normalizeBaseUrl({ forgeType: 'gitea' }), /必须提供 --base-url/)
  assert.throws(() => normalizeBaseUrl({ forgeType: 'gitea', baseUrl: 'http://git.example.com' }), /必须使用 HTTPS/)
  assert.throws(
    () => normalizeBaseUrl({ forgeType: 'gitea', baseUrl: 'https://user:secret@git.example.com' }),
    /禁止在 URL 中内嵌用户名或凭据/,
  )
})

test('resolveAuthToken 按 tokenFile -> token -> env 顺序解析并区分生态变量', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'forge-token-test-'))
  try {
    const filePath = path.join(dir, 'token.txt')
    writeFileSync(filePath, '  file-secret-value \n', 'utf8')

    assert.equal(
      resolveAuthToken({ forgeType: 'github', tokenFile: filePath, token: 'direct', env: { GITHUB_TOKEN: 'env' } }),
      'file-secret-value',
    )
    assert.equal(
      resolveAuthToken({ forgeType: 'github', env: { GH_TOKEN: 'gh-cli-token' } }),
      'gh-cli-token',
    )
    assert.equal(
      resolveAuthToken({ forgeType: 'forgejo', env: { FORGEJO_TOKEN: 'fj-1', GITEA_TOKEN: 'gt-1' } }),
      'fj-1',
    )
    assert.equal(
      resolveAuthToken({ forgeType: 'forgejo', env: { GITEA_TOKEN: 'gt-fallback' } }),
      'gt-fallback',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeCommitChecks 对 Gitea Status + GitHub Check Runs 执行 Fail-Closed 归并', () => {
  const ghChecks = normalizeCommitChecks({
    forgeType: 'github',
    requiredContext: 'ci / build',
    commitStatuses: [{ context: 'legacy-lint', state: 'success' }],
    checkRuns: [
      { name: 'ci / build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/r/1' },
      { name: 'ci / build', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/r/2' },
      { name: 'optional-docs', status: 'completed', conclusion: 'skipped' },
    ],
  })
  assert.equal(ghChecks.overallState, 'failure')
  assert.equal(ghChecks.requiredContextMet, false)
  assert.equal(ghChecks.failedChecks.length, 1)
  assert.equal(ghChecks.failedChecks[0].name, 'ci / build')

  const passChecks = normalizeCommitChecks({
    forgeType: 'gitea',
    requiredContext: 'CI / Required',
    commitStatuses: [
      { context: 'CI / Required', state: 'success', target_url: 'https://git.example.com/run/1' },
      { context: 'lint', state: 'success' },
    ],
  })
  assert.equal(passChecks.overallState, 'success')
  assert.equal(passChecks.requiredContextMet, true)

  const emptyChecks = normalizeCommitChecks({ forgeType: 'gitea', commitStatuses: [] })
  assert.equal(emptyChecks.overallState, 'pending')
  assert.equal(emptyChecks.requiredContextMet, false)
})

test('createForgeClient 在 GitHub 与 Gitea/Forgejo 模式下构造正确 API 路径与鉴权头', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null })
    if (url.endsWith('/pulls?state=open&per_page=20&base=main')) {
      return mockJsonResponse(200, [{ number: 12, title: 'feat: sync', draft: false, head: { ref: 'f1', sha: 'a'.repeat(40) }, base: { ref: 'main' } }])
    }
    if (url.endsWith('/branches/main')) {
      return mockJsonResponse(200, url.includes('forgejo') ? { commit: { id: 'e'.repeat(40) } } : { commit: { sha: 'f'.repeat(40) } })
    }
    if (url.endsWith('/commits/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/status')) {
      return mockJsonResponse(200, { statuses: [{ context: 'status-check', state: 'success' }] })
    }
    if (url.endsWith('/commits/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/check-runs')) {
      return mockJsonResponse(200, { check_runs: [{ name: 'ci / test', status: 'completed', conclusion: 'success' }] })
    }
    if (url.endsWith('/pulls/12/merge') && init.method === 'PUT') {
      return mockJsonResponse(200, { merged: true, sha: 'b'.repeat(40) })
    }
    if (url.includes('/api/v1/repos/acme/demo/pulls/7/merge') && init.method === 'POST') {
      return mockJsonResponse(200, { ok: true })
    }
    if (url.includes('/api/v1/repos/acme/demo/issues/7/comments')) {
      return mockJsonResponse(201, { id: 99 })
    }
    return mockJsonResponse(404, { message: 'not found' })
  }

  const ghClient = createForgeClient({
    repo: 'acme/demo',
    baseUrl: 'https://github.com',
    token: 'gh-secret',
    fetchImpl: fakeFetch,
  })
  const prs = await ghClient.listOpenPullRequests({ base: 'main', limit: 20 })
  assert.equal(prs.length, 1)
  const ghMainSha = await ghClient.getBranchHeadSha('main')
  assert.equal(ghMainSha, 'f'.repeat(40))
  const checks = await ghClient.getCommitChecks('a'.repeat(40), { requiredContext: 'ci / test' })
  assert.equal(checks.overallState, 'success')
  assert.equal(checks.requiredContextMet, true)
  const mergeRes = await ghClient.mergePullRequest(12, { method: 'squash', expectedHeadSha: 'a'.repeat(40) })
  assert.equal(mergeRes.merged, true)
  assert.equal(calls[0].headers.Authorization, 'Bearer gh-secret')
  assert.equal(calls[4].body.merge_method, 'squash')

  const fjClient = createForgeClient({
    forgeType: 'forgejo',
    repo: 'acme/demo',
    baseUrl: 'https://forgejo.example.com/',
    token: 'fj-secret',
    fetchImpl: fakeFetch,
  })
  const fjMainSha = await fjClient.getBranchHeadSha('main')
  assert.equal(fjMainSha, 'e'.repeat(40))
  await fjClient.postPullRequestComment(7, 'Ready to merge')
  await fjClient.mergePullRequest(7, { method: 'merge', expectedHeadSha: 'c'.repeat(40), deleteBranch: true })
  assert.equal(calls[6].headers.Authorization, 'token fj-secret')
  assert.deepEqual(calls[7].body, { Do: 'merge', head_commit_id: 'c'.repeat(40), delete_branch_after_merge: true })
})

test('runCli 支持 detect/check-pr 并拒收明文 --token 参数', async () => {
  const logs = []
  await assert.rejects(
    () => runCli(['list-prs', '--repo', 'acme/demo', '--token', 'plain-secret'], { log: (m) => logs.push(m) }),
    /禁止通过明文 --token/,
  )

  const rc = await runCli(['detect', '--base-url', 'https://github.com/acme/demo', '--json'], {
    log: (m) => logs.push(m),
  })
  assert.equal(rc, 0)
  const parsed = JSON.parse(logs[0])
  assert.equal(parsed.forgeType, 'github')
  assert.equal(parsed.baseUrl, 'https://api.github.com')

  const fakeFetch = async (url) => {
    if (url.endsWith('/pulls/5')) {
      return mockJsonResponse(200, { number: 5, draft: false, head: { sha: 'd'.repeat(40) } })
    }
    if (url.endsWith('/commits/' + 'd'.repeat(40) + '/status')) {
      return mockJsonResponse(200, { statuses: [{ context: 'ci/ok', state: 'success' }] })
    }
    if (url.endsWith('/commits/' + 'd'.repeat(40) + '/check-runs')) {
      return mockJsonResponse(200, { check_runs: [] })
    }
    return mockJsonResponse(404, {})
  }
  logs.length = 0
  const rc2 = await runCli(
    ['check-pr', '--repo', 'acme/demo', '--pr', '5', '--base-url', 'https://github.com', '--required-context', 'ci/ok', '--json'],
    { fetchImpl: fakeFetch, log: (m) => logs.push(m), env: { GITHUB_TOKEN: 't' } },
  )
  assert.equal(rc2, 0)
  const checkOut = JSON.parse(logs[0])
  assert.equal(checkOut.requiredContextMet, true)
})
