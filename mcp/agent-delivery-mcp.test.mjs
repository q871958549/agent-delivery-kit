import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { PROTOCOL_VERSION, SERVER_INFO, TOOLS, handleRpcMessage } from './agent-delivery-mcp.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MCP_ENTRY = fileURLToPath(new URL('./agent-delivery-mcp.mjs', import.meta.url))
const preAckMod = await import(
  pathToFileURL(
    ['./pre-ack-ticket.mjs', '../packages/gitea-refinery-kit/src/ci/pre-ack-ticket.mjs']
      .map((rel) => path.resolve(__dirname, rel))
      .find((abs) => existsSync(abs)),
  ).href
)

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

  writeFileSync(path.join(repo, 'docs', 'README.md'), '# Docs updated\n', 'utf8')
  execFileSync('git', ['add', 'docs/README.md'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'docs: update readme'], { cwd: repo })
  const safeSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node", "app.js"]\n', 'utf8')
  execFileSync('git', ['add', 'Dockerfile'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'chore: expose port 8080'], { cwd: repo })
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  return { repo, baseSha, safeSha, headSha }
}

test('MCP initialize, ping, notifications 与 tools/list 符合 JSON-RPC 2.0 规范', async () => {
  const initResp = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(initResp.result.protocolVersion, PROTOCOL_VERSION)
  assert.equal(initResp.result.serverInfo.version, '0.5.0')
  assert.deepEqual(initResp.result.serverInfo, SERVER_INFO)

  const notifResp = await handleRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notifResp, null)

  const pingResp = await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.deepEqual(pingResp.result, {})

  const listResp = await handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
  assert.equal(listResp.result.tools.length, 7)
  assert.ok(listResp.result.tools.some((t) => t.name === 'plan_speculative_merge_train'))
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

test('MCP 六个工具端到端执行（预算/卫生/迁移/基建/综合风险评估与 Pre-Ack 验签）', async () => {
  const { repo, baseSha, safeSha, headSha } = setupTempGitRepo()
  const preAckDir = mkdtempSync(path.join(tmpdir(), 'oss-mcp-preack-'))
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

    const safeRisk = await callTool('assess_change_risk', { repoRoot: repo, baseRef: baseSha, headRef: safeSha })
    assert.equal(safeRisk.migrationLevel, 'L0')
    assert.equal(safeRisk.infraLevel, 'I0')
    assert.equal(safeRisk.autoDeployEligible, true)
    assert.equal(safeRisk.requiresManualApproval, false)
    assert.equal(safeRisk.recommendedAction, 'auto-merge-and-deploy')

    const riskyChange = await callTool('assess_change_risk', { repoRoot: repo, baseRef: baseSha, headRef: headSha })
    assert.equal(riskyChange.migrationLevel, 'L0')
    assert.equal(riskyChange.infraLevel, 'I2')
    assert.equal(riskyChange.autoDeployEligible, false)
    assert.equal(riskyChange.requiresManualApproval, true)
    assert.equal(riskyChange.recommendedAction, 'hold-for-pre-ack-or-manual-deploy')

    const hmacKeyFile = path.join(preAckDir, 'preack.key')
    writeFileSync(hmacKeyFile, 'unit-test-hmac-secret-key\n', 'utf8')
    const issued = preAckMod.issuePreAckTicket({
      preAckDir,
      sha: headSha,
      approvedBy: 'release-captain',
      approverFingerprint: 'ssh-ed25519-demo',
      reason: 'Approved Dockerfile port update',
      approvedInfraFiles: ['Dockerfile'],
      hmacKeyFile,
      writeAudit: false,
    })

    const verified = await callTool('verify_pre_ack_ticket', {
      ticketPath: issued.ticketPath,
      expectedSha: headSha,
      requiredInfraFiles: ['Dockerfile'],
      hmacKeyFile,
      requireSignature: true,
    })
    assert.equal(verified.valid, true)
    assert.equal(verified.signatureVerified, true)
    assert.equal(verified.statusReason, 'approved')

    const tampered = JSON.parse(readFileSync(issued.ticketPath, 'utf8'))
    tampered.reason = 'Tampered reason'
    const tamperedPath = path.join(preAckDir, 'tampered.json')
    writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2), 'utf8')
    const failVerify = await callTool('verify_pre_ack_ticket', {
      ticketPath: tamperedPath,
      expectedSha: headSha,
      hmacKeyFile,
      requireSignature: true,
    })
    assert.equal(failVerify.valid, false)
    assert.equal(failVerify.statusReason, 'payload-hash-mismatch')
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(preAckDir, { recursive: true, force: true })
  }
})

test('MCP plan_speculative_merge_train 离线识别无冲突并分离冲突 PR', async () => {
  const trainRepo = mkdtempSync(path.join(tmpdir(), 'oss-mcp-train-'))
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: trainRepo })
    execFileSync('git', ['config', 'user.name', 'Train Test'], { cwd: trainRepo })
    execFileSync('git', ['config', 'user.email', 'train-test@example.invalid'], { cwd: trainRepo })

    writeFileSync(path.join(trainRepo, 'a.txt'), 'base line A\n', 'utf8')
    writeFileSync(path.join(trainRepo, 'b.txt'), 'base line B\n', 'utf8')
    execFileSync('git', ['add', '-A'], { cwd: trainRepo })
    execFileSync('git', ['commit', '-q', '-m', 'chore: init base'], { cwd: trainRepo })
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: trainRepo, encoding: 'utf8' }).trim()

    execFileSync('git', ['checkout', '-q', '-b', 'feat/pr1', 'main'], { cwd: trainRepo })
    writeFileSync(path.join(trainRepo, 'a.txt'), 'pr1 changed line A\n', 'utf8')
    execFileSync('git', ['add', 'a.txt'], { cwd: trainRepo })
    execFileSync('git', ['commit', '-q', '-m', 'feat: pr1'], { cwd: trainRepo })

    execFileSync('git', ['checkout', '-q', '-b', 'feat/pr2', 'main'], { cwd: trainRepo })
    writeFileSync(path.join(trainRepo, 'b.txt'), 'pr2 changed line B\n', 'utf8')
    execFileSync('git', ['add', 'b.txt'], { cwd: trainRepo })
    execFileSync('git', ['commit', '-q', '-m', 'feat: pr2'], { cwd: trainRepo })

    execFileSync('git', ['checkout', '-q', '-b', 'feat/pr3-conflict', 'main'], { cwd: trainRepo })
    writeFileSync(path.join(trainRepo, 'a.txt'), 'pr3 conflicting change to line A\n', 'utf8')
    execFileSync('git', ['add', 'a.txt'], { cwd: trainRepo })
    execFileSync('git', ['commit', '-q', '-m', 'feat: pr3'], { cwd: trainRepo })

    execFileSync('git', ['checkout', '-q', 'main'], { cwd: trainRepo })

    const resp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'train-1',
      method: 'tools/call',
      params: {
        name: 'plan_speculative_merge_train',
        arguments: {
          repoRoot: trainRepo,
          baseRef: baseSha,
          candidates: [
            { number: 1, title: 'feat: pr1', headRef: 'feat/pr1', gateState: 'green' },
            { number: 2, title: 'feat: pr2', headRef: 'feat/pr2', gateState: 'ready' },
            { number: 3, title: 'feat: pr3', headRef: 'feat/pr3-conflict', gateState: 'ready' },
          ],
          maxBatchSize: 6,
        },
      },
    })
    assert.equal(resp.result.isError, false, resp.result.content[0].text)
    const plan = JSON.parse(resp.result.content[0].text)
    assert.deepEqual(
      plan.trainBatch.map((x) => x.number),
      [1, 2],
    )
    assert.equal(plan.deferred.length, 1)
    assert.equal(plan.deferred[0].number, 3)
    assert.equal(plan.deferred[0].reason, 'git-merge-conflict')
    assert.deepEqual(plan.deferred[0].conflicts, ['a.txt'])
  } finally {
    rmSync(trainRepo, { recursive: true, force: true })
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
  assert.equal(lines[1].result.tools.length, 7)
  assert.deepEqual(lines[2].result, {})
})
