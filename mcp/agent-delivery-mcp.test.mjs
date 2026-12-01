import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { PROTOCOL_VERSION, SERVER_INFO, TOOLS, handleRpcMessage } from './agent-delivery-mcp.mjs'

const MCP_ENTRY = fileURLToPath(new URL('./agent-delivery-mcp.mjs', import.meta.url))

function setupTempGitRepo() {
  const repo = mkdtempSync(path.join(tmpdir(), 'oss-mcp-repo-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'MCP Test'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'mcp-test@example.invalid'], { cwd: repo })

  writeFileSync(path.join(repo, 'AGENTS.md'), '# Demo Repo\n', 'utf8')
  mkdirSync(path.join(repo, '.claude', 'rules'), { recursive: true })
  writeFileSync(path.join(repo, '.claude', 'rules', 'sample.md'), '# Sample Rule\n', 'utf8')
  mkdirSync(path.join(repo, 'docs'), { recursive: true })
  writeFileSync(path.join(repo, 'docs', 'README.md'), '# Docs\n', 'utf8')
  writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:22-alpine\nCMD ["node", "app.js"]\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: repo })
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node", "app.js"]\n', 'utf8')
  execFileSync('git', ['add', 'Dockerfile'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'chore: expose port 8080'], { cwd: repo })
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  return { repo, baseSha, headSha }
}

test('MCP initialize, ping, notifications 与 tools/list 符合 JSON-RPC 2.0 规范', async () => {
  const initResp = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(initResp.result.protocolVersion, PROTOCOL_VERSION)
  assert.deepEqual(initResp.result.serverInfo, SERVER_INFO)

  const notifResp = await handleRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notifResp, null)

  const pingResp = await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.deepEqual(pingResp.result, {})

  const listResp = await handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
  assert.equal(listResp.result.tools.length, 4)
  assert.deepEqual(
    listResp.result.tools.map((t) => t.name),
    TOOLS.map((t) => t.name),
  )

  const unknownToolResp = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'non_existent', arguments: {} },
  })
  assert.equal(unknownToolResp.error.code, -32602)
})

test('MCP 四个工具端到端执行（预算/卫生棘轮 + L0 迁移 + I2 基础设施面）', async () => {
  const { repo, baseSha, headSha } = setupTempGitRepo()
  try {
    const callTool = async (name, args) => {
      const resp = await handleRpcMessage({
        jsonrpc: '2.0',
        id: name,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      assert.equal(resp.result.isError, false, resp.result.content[0].text)
      return JSON.parse(resp.result.content[0].text)
    }

    const budget = await callTool('check_agent_context_budget', { repoRoot: repo })
    assert.equal(budget.ok, true)
    assert.equal(budget.fileCount, 2)

    const hygiene = await callTool('check_repo_hygiene', { repoRoot: repo })
    assert.equal(hygiene.ok, true)

    const migrations = await callTool('classify_ef_migrations', { repoRoot: repo, baseRef: baseSha, headRef: headSha })
    assert.equal(migrations.level, 'L0')
    assert.equal(migrations.autoDeployEligible, true)

    const infra = await callTool('classify_infra_surface', { repoRoot: repo, baseRef: baseSha, headRef: headSha })
    assert.equal(infra.level, 'I2')
    assert.equal(infra.autoDeployEligible, false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('Stdio 子进程往返执行 initialize + tools/list + ping', () => {
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
  ].join('\n') + '\n'

  const res = spawnSync(process.execPath, [MCP_ENTRY], { input, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  assert.equal(lines.length, 3)
  assert.equal(lines[0].id, 1)
  assert.equal(lines[1].id, 2)
  assert.equal(lines[1].result.tools.length, 4)
  assert.deepEqual(lines[2].result, {})
})
