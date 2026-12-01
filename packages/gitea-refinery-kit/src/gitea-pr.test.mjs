import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { mergePullRequest, runCli } from './gitea-pr.mjs'

async function withMockGitea(handler, fn) {
  const server = http.createServer(async (req, res) => {
    let rawBody = ''
    for await (const chunk of req) rawBody += chunk
    const body = rawBody ? JSON.parse(rawBody) : null
    const out = await handler(req.method, req.url, body)
    res.writeHead(out.status || 200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(out.body ?? {}))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    await fn(baseUrl)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('mergePullRequest: 正常 200 合入返回 already_merged=false', async () => {
  await withMockGitea(async (method, url) => {
    if (method === 'POST' && url.endsWith('/pulls/10/merge')) {
      return { status: 200, body: { sha: 'abc123', merged: true } }
    }
    throw new Error(`unexpected ${method} ${url}`)
  }, async (baseUrl) => {
    const res = await mergePullRequest({
      baseUrl,
      repo: 'acme/demo-platform',
      prNumber: 10,
      method: 'squash',
      deleteBranch: true,
      token: 'tok-test',
    })
    assert.deepEqual(res, {
      merged: true,
      already_merged: false,
      pr: 10,
      method: 'squash',
      delete_branch: true,
    })
  })
})

test('mergePullRequest: 并发合入引发 HTTP 500 时回查 merged=true 幂等返回成功', async () => {
  await withMockGitea(async (method, url) => {
    if (method === 'POST' && url.endsWith('/pulls/114/merge')) {
      return { status: 500, body: { message: 'PullRequest[114] already merged' } }
    }
    if (method === 'GET' && url.endsWith('/pulls/114')) {
      return { status: 200, body: { number: 114, state: 'closed', merged: true, merge_commit_sha: '532273225ae2' } }
    }
    throw new Error(`unexpected ${method} ${url}`)
  }, async (baseUrl) => {
    const res = await mergePullRequest({
      baseUrl,
      repo: 'acme/demo-platform',
      prNumber: 114,
      method: 'squash',
      deleteBranch: true,
      token: 'tok-test',
    })
    assert.equal(res.merged, true)
    assert.equal(res.already_merged, true)
    assert.equal(res.merge_commit_sha, '532273225ae2')

    const code = await runCli(
      ['merge', '114', '--method', 'squash', '--delete-branch', '--allow-http-loopback', '--url', baseUrl, '--repo', 'acme/demo-platform'],
      { env: { GITEA_TOKEN: 'tok-test' } },
    )
    assert.equal(code, 0)
  })
})

test('mergePullRequest: 真正门禁拦截 HTTP 405 且回查 merged=false 时准确抛错', async () => {
  await withMockGitea(async (method, url) => {
    if (method === 'POST' && url.endsWith('/pulls/120/merge')) {
      return { status: 405, body: { message: 'Required status check is failing' } }
    }
    if (method === 'GET' && url.endsWith('/pulls/120')) {
      return { status: 200, body: { number: 120, state: 'open', merged: false } }
    }
    throw new Error(`unexpected ${method} ${url}`)
  }, async (baseUrl) => {
    await assert.rejects(
      () =>
        mergePullRequest({
          baseUrl,
          repo: 'acme/demo-platform',
          prNumber: 120,
          method: 'squash',
          deleteBranch: false,
          token: 'tok-test',
        }),
      /HTTP 405/,
    )
  })
})

test('mergePullRequest: 真正服务端 HTTP 500 且回查 merged=false 时仍抛 HTTP 500 异常', async () => {
  await withMockGitea(async (method, url) => {
    if (method === 'POST' && url.endsWith('/pulls/121/merge')) {
      return { status: 500, body: { message: 'database disk full' } }
    }
    if (method === 'GET' && url.endsWith('/pulls/121')) {
      return { status: 200, body: { number: 121, state: 'open', merged: false } }
    }
    throw new Error(`unexpected ${method} ${url}`)
  }, async (baseUrl) => {
    await assert.rejects(
      () =>
        mergePullRequest({
          baseUrl,
          repo: 'acme/demo-platform',
          prNumber: 121,
          method: 'squash',
          deleteBranch: false,
          token: 'tok-test',
        }),
      /HTTP 500/,
    )
  })
})

test('label 子命令支持查看、自动建签添加与移除标签', async () => {
  const repoLabels = [{ id: 7, name: 'existing-tag' }]
  const prLabels = []
  await withMockGitea(async (method, url, body) => {
    if (method === 'GET' && url.includes('/repos/acme/demo-platform/labels')) {
      return { status: 200, body: repoLabels }
    }
    if (method === 'POST' && url.endsWith('/repos/acme/demo-platform/labels')) {
      const created = { id: 8, name: body.name }
      repoLabels.push(created)
      return { status: 201, body: created }
    }
    if (method === 'GET' && url.endsWith('/issues/275/labels')) {
      return { status: 200, body: prLabels }
    }
    if (method === 'POST' && url.endsWith('/issues/275/labels')) {
      for (const id of body.labels) {
        const lbl = repoLabels.find((l) => l.id === id)
        if (lbl && !prLabels.some((p) => p.id === id)) prLabels.push(lbl)
      }
      return { status: 200, body: prLabels }
    }
    if (method === 'DELETE' && url.endsWith('/issues/275/labels/8')) {
      const idx = prLabels.findIndex((p) => p.id === 8)
      if (idx >= 0) prLabels.splice(idx, 1)
      return { status: 204, body: {} }
    }
    throw new Error(`unexpected ${method} ${url}`)
  }, async (baseUrl) => {
    const common = ['--allow-http-loopback', '--url', baseUrl, '--repo', 'acme/demo-platform']
    const addCode = await runCli(['label', '275', '--add', 'api-breaking-approved', ...common], {
      env: { GITEA_TOKEN: 'tok-test' },
    })
    assert.equal(addCode, 0)
    assert.deepEqual(prLabels.map((l) => l.name), ['api-breaking-approved'])

    const listCode = await runCli(['label', '275', '--list', ...common], {
      env: { GITEA_TOKEN: 'tok-test' },
    })
    assert.equal(listCode, 0)

    const rmCode = await runCli(['label', '275', '--remove', 'api-breaking-approved', ...common], {
      env: { GITEA_TOKEN: 'tok-test' },
    })
    assert.equal(rmCode, 0)
    assert.deepEqual(prLabels, [])
  })
})
