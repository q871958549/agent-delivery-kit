import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  COCKPIT_RESOURCE_URI,
  GUIDE_RESOURCE_URI,
  MCP_APP_MIME_TYPE,
  PROTOCOL_VERSION,
  RESOURCES,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOLS,
  handleRpcMessage,
} from './agent-delivery-mcp.mjs'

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
  assert.equal(initResp.result.serverInfo.version, '1.5.3')
  assert.deepEqual(initResp.result.serverInfo, SERVER_INFO)
  assert.deepEqual(initResp.result.capabilities, { tools: {}, resources: {} })

  const init2025Resp = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26' },
  })
  assert.equal(init2025Resp.result.protocolVersion, '2025-03-26')
  assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes('2025-03-26'))
  assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes('2024-11-05'))

  const initUnknownResp = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  })
  assert.equal(initUnknownResp.result.protocolVersion, PROTOCOL_VERSION)

  const notifResp = await handleRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notifResp, null)

  const pingResp = await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.deepEqual(pingResp.result, {})

  const listResp = await handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
  assert.equal(listResp.result.tools.length, TOOLS.length)
  assert.equal(listResp.result.tools.length, 14)
  assert.ok(listResp.result.tools.some((t) => t.name === 'plan_speculative_merge_train'))
  assert.ok(listResp.result.tools.some((t) => t.name === 'lint_antigravity_customizations'))
  assert.ok(listResp.result.tools.some((t) => t.name === 'plan_antigravity_migration'))
  assert.ok(listResp.result.tools.some((t) => t.name === 'diagnose_antigravity_setup'))
  assert.ok(listResp.result.tools.some((t) => t.name === 'open_delivery_cockpit'))
  assert.ok(listResp.result.tools.some((t) => t.name === 'cockpit_refresh_audit'))
  assert.ok(listResp.result.tools.some((t) => t.name === 'audit_conversation_trajectory'))
  assert.ok(listResp.result.tools.some((t) => t.name === 'query_sandboxed_output'))
  assert.deepEqual(
    listResp.result.tools.map((t) => t.name),
    TOOLS.map((t) => t.name),
  )
  for (const tool of listResp.result.tools) {
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }, `expected read-only annotations on ${tool.name}`)
  }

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
      allowedRoot: preAckDir,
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
      allowedRoot: preAckDir,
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
  assert.equal(lines[1].result.tools.length, TOOLS.length)
  assert.deepEqual(lines[2].result, {})
})

test('MCP check_agent_context_budget 兼容默认路径并支持 includeAntigravity 审计', async () => {
  const { repo } = setupTempGitRepo()
  try {
    const callBudget = async (args) => {
      const resp = await handleRpcMessage({
        jsonrpc: '2.0',
        id: 'agy-budget',
        method: 'tools/call',
        params: { name: 'check_agent_context_budget', arguments: args },
      })
      assert.equal(resp.result.isError, false, resp.result.content[0].text)
      return JSON.parse(resp.result.content[0].text)
    }

    mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true })
    writeFileSync(path.join(repo, 'GEMINI.md'), '# Clean Gemini Rule\n', 'utf8')
    writeFileSync(path.join(repo, '.agents', 'skills.json'), JSON.stringify({ entries: [] }), 'utf8')
    execFileSync('git', ['add', 'GEMINI.md', '.agents/skills.json'], { cwd: repo })

    const defaultRes = await callBudget({ repoRoot: repo })
    assert.equal(defaultRes.ok, true)
    assert.equal(defaultRes.fileCount, 2)
    assert.equal(defaultRes.antigravityBudget, undefined)

    const agyRes = await callBudget({ repoRoot: repo, includeAntigravity: true })
    assert.equal(agyRes.ok, true)
    assert.equal(agyRes.claudeOk, true)
    assert.equal(agyRes.antigravityBudget.caps.fileHardCapBytes, 24000)
    assert.equal(agyRes.antigravityBudget.caps.rulesBudgetTokens, 20000)
    assert.equal(agyRes.antigravityBudget.poolStatus, 'ok')
    assert.equal(agyRes.antigravityBudget.manifests.length, 1)
    assert.equal(agyRes.antigravityBudget.truncatedFiles.length, 0)

    writeFileSync(path.join(repo, 'GEMINI.md'), 'x'.repeat(24001), 'utf8')
    const overRes = await callBudget({ repoRoot: repo, includeAntigravity: true })
    assert.equal(overRes.claudeOk, true)
    assert.equal(overRes.ok, false)
    assert.equal(overRes.antigravityBudget.truncatedFiles.length, 1)
    assert.equal(overRes.antigravityBudget.truncatedFiles[0].path, 'GEMINI.md')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('SEP-1865 resources/list 与 resources/read 提供无外部依赖的 cockpit HTML 与动态 Markdown 指南', async () => {
  const listResp = await handleRpcMessage({ jsonrpc: '2.0', id: 'res-list', method: 'resources/list' })
  assert.equal(listResp.result.resources.length, RESOURCES.length)
  const uiRes = listResp.result.resources.find((r) => r.uri === COCKPIT_RESOURCE_URI)
  const guideRes = listResp.result.resources.find((r) => r.uri === GUIDE_RESOURCE_URI)
  assert.ok(uiRes, 'ui:// cockpit resource must be listed')
  assert.equal(uiRes.mimeType, MCP_APP_MIME_TYPE)
  assert.equal(uiRes._meta?.ui?.prefersBorder, false)
  assert.ok(guideRes, 'governance guide resource must be listed')
  assert.equal(guideRes.mimeType, 'text/markdown')

  const uiRead = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 'res-read-ui',
    method: 'resources/read',
    params: { uri: COCKPIT_RESOURCE_URI },
  })
  assert.equal(uiRead.result.contents.length, 1)
  const html = uiRead.result.contents[0].text
  assert.equal(uiRead.result.contents[0].mimeType, 'text/html;profile=mcp-app')
  assert.equal(uiRead.result.contents[0]._meta?.ui?.prefersBorder, false)
  assert.ok(html.length > 1000 && Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024)
  assert.match(html, /ui\/initialize/)
  assert.match(html, /ui\/notifications\/initialized/)
  assert.match(html, /ui\/notifications\/tool-result/)
  assert.match(html, /ui\/notifications\/host-context-changed/)
  assert.match(html, /ui\/update-model-context/)
  assert.match(html, /com\.google\.antigravity\/toggle-aux-pane/)
  assert.match(html, /id="doctor-badge"/)
  assert.match(html, /--color-background-primary/)
  assert.match(html, /--color-text-primary/)
  assert.match(html, /--color-border-primary/)
  assert.match(html, /--font-sans/)
  // 零外部 CDN / 严守 default-src 'none' CSP
  assert.doesNotMatch(html, /<(?:script|link|img|iframe)[^>]+(?:src|href)=["']https?:\/\//i)
  assert.doesNotMatch(html, /\bfetch\s*\(/i)
  assert.doesNotMatch(html, /<form\b/i)

  const guideRead = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 'res-read-guide',
    method: 'resources/read',
    params: { uri: GUIDE_RESOURCE_URI },
  })
  assert.equal(guideRead.result.contents[0].mimeType, 'text/markdown')
  assert.match(guideRead.result.contents[0].text, /# Delivery Governance Guide/)
  assert.match(guideRead.result.contents[0].text, /24,000 bytes/)
  assert.match(guideRead.result.contents[0].text, /20,000 tokens/)

  const missingResp = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 'res-missing',
    method: 'resources/read',
    params: { uri: 'ui://agent-delivery/nope.html' },
  })
  assert.equal(missingResp.error.code, -32002)

  const emptyUriResp = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 'res-empty',
    method: 'resources/read',
    params: {},
  })
  assert.equal(emptyUriResp.error.code, -32602)
})

test('SEP-1865 open_delivery_cockpit 与 APP_ONLY cockpit_refresh_audit 元数据与空参/带参审计闭环', async () => {
  const openMeta = TOOLS.find((t) => t.name === 'open_delivery_cockpit')?._meta
  assert.equal(openMeta?.ui?.resourceUri, COCKPIT_RESOURCE_URI)
  const entrypoints = openMeta?.['com.google.antigravity/ui']?.entrypoints
  assert.ok(Array.isArray(entrypoints) && entrypoints.length === 2)
  assert.deepEqual(entrypoints[0], { type: 'aux_pane', title: 'Delivery Governance', hideFloatingComposer: true })
  assert.deepEqual(entrypoints[1], { type: 'global', title: 'Delivery Governance' })

  const refreshMeta = TOOLS.find((t) => t.name === 'cockpit_refresh_audit')?._meta
  assert.deepEqual(refreshMeta?.ui?.visibility, ['app'])

  // 空参 {} 必须可正常审计当前工作目录
  const defaultOpen = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 'cockpit-default',
    method: 'tools/call',
    params: { name: 'open_delivery_cockpit', arguments: {} },
  })
  assert.equal(defaultOpen.result.isError, false)
  assert.equal(defaultOpen.result.structuredContent.schemaVersion, 1)
  assert.ok(defaultOpen.result.content[0].text.includes('Delivery Governance Cockpit'))
  assert.equal(defaultOpen.result.structuredContent.repoRoot, process.cwd())

  // 在临时仓库验证截断警告、.antigravityignore 覆盖与 live Git diff 风险评估
  const { repo, baseSha, headSha } = setupTempGitRepo()
  try {
    writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo' }), 'utf8')
    mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(path.join(repo, 'GEMINI.md'), 'x'.repeat(24010), 'utf8')
    execFileSync('git', ['add', 'GEMINI.md', 'package.json'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'chore: add oversized gemini rule'], { cwd: repo })

    const refreshResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'cockpit-refresh',
      method: 'tools/call',
      params: {
        name: 'cockpit_refresh_audit',
        arguments: { repoRoot: repo, baseRef: baseSha, headRef: headSha },
      },
    })
    assert.equal(refreshResp.result.isError, false)
    const snap = refreshResp.result.structuredContent
    assert.equal(snap.overallStatus, 'error')
    assert.equal(snap.antigravity.truncatedFiles.length, 1)
    assert.equal(snap.antigravity.truncatedFiles[0].path, 'GEMINI.md')
    assert.ok(snap.antigravity.files.every((f) => f.fileUri.startsWith('file:///')))
    assert.equal(snap.antigravityIgnore.status, 'missing')
    assert.ok(snap.antigravityIgnore.detectedStacks.includes('node'))
    assert.ok(snap.antigravityIgnore.missingHighNoiseDirs.includes('node_modules/'))
    assert.equal(typeof snap.agyLint.score, 'number')
    assert.ok(snap.agyLint.counts.error >= 1)
    assert.equal(typeof snap.agyDoctor.score, 'number')
    assert.equal(snap.agyDoctor.maxScore, 100)
    assert.ok(['S', 'A', 'B', 'C', 'D'].includes(snap.agyDoctor.grade))
    assert.equal(snap.summary.doctorScore, snap.agyDoctor.score)
    assert.equal(snap.summary.doctorGrade, snap.agyDoctor.grade)
    assert.equal(snap.riskAssessment.migrationLevel, 'L0')
    assert.equal(snap.riskAssessment.infraLevel, 'I2')
    assert.equal(snap.riskAssessment.autoDeployEligible, false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }

  // 非 Git 目录也应优雅返回 structuredContent，不得崩盘
  const plainDir = mkdtempSync(path.join(tmpdir(), 'oss-mcp-plain-'))
  try {
    const plainResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'cockpit-plain',
      method: 'tools/call',
      params: { name: 'open_delivery_cockpit', arguments: { repoRoot: plainDir } },
    })
    assert.equal(plainResp.result.isError, false)
    assert.equal(plainResp.result.structuredContent.isGitRepo, false)
    assert.ok(plainResp.result.structuredContent.contextBudget.error)
    assert.ok(plainResp.result.structuredContent.repoHygiene.error)
    assert.equal(plainResp.result.structuredContent.antigravityIgnore.status, 'missing')
    assert.equal(plainResp.result.structuredContent.agyLint.score, 100)
    assert.equal(plainResp.result.structuredContent.agyLint.counts.error, 0)
  } finally {
    rmSync(plainDir, { recursive: true, force: true })
  }
})

test('lint_antigravity_customizations 只读工具支持 targetDir 与 strict 参数', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-mcp-agy-lint-'))
  try {
    mkdirSync(path.join(dir, 'skills', 'sample'), { recursive: true })
    writeFileSync(
      path.join(dir, 'skills', 'sample', 'SKILL.md'),
      '---\nname: sample\ndescription: TODO placeholder\n---\n# Sample\n',
      'utf8',
    )
    const normalResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-lint-normal',
      method: 'tools/call',
      params: { name: 'lint_antigravity_customizations', arguments: { targetDir: dir } },
    })
    assert.equal(normalResp.result.isError, false)
    const normalPayload = JSON.parse(normalResp.result.content[0].text)
    assert.equal(normalPayload.ok, true)
    assert.equal(normalPayload.counts.warn, 1)
    assert.equal(normalPayload.score, 95)

    const strictResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-lint-strict',
      method: 'tools/call',
      params: { name: 'lint_antigravity_customizations', arguments: { targetDir: dir, strict: true } },
    })
    assert.equal(strictResp.result.isError, false)
    const strictPayload = JSON.parse(strictResp.result.content[0].text)
    assert.equal(strictPayload.ok, false)
    assert.equal(strictPayload.exitCode, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plan_antigravity_migration 只读 dry-run 预览渐进式拆分且拒绝写盘参数', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-mcp-agy-migrate-'))
  try {
    const legacyPath = path.join(dir, 'CLAUDE.md')
    const bloated = [
      '# Legacy Guide',
      '',
      '## Core Rules',
      '',
      '- Always run focused unit tests before committing.',
      '',
      '## Troubleshooting Playbook',
      '',
      'Detailed incident step. '.repeat(600),
      '',
    ].join('\n')
    writeFileSync(legacyPath, bloated, 'utf8')

    const planResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-migrate-plan',
      method: 'tools/call',
      params: { name: 'plan_antigravity_migration', arguments: { targetDir: dir } },
    })
    assert.equal(planResp.result.isError, false, planResp.result.content[0].text)
    const plan = JSON.parse(planResp.result.content[0].text)
    assert.equal(plan.dryRun, true)
    assert.equal(plan.apply, false)
    assert.equal(plan.mode, 'dry-run')
    assert.ok(plan.metrics.savedBytes > 0)
    assert.ok(plan.rules.skillsCreated.length >= 1)
    assert.equal(existsSync(path.join(dir, 'AGENTS.md')), false)
    assert.equal(existsSync(path.join(dir, '.agents')), false)

    // 严禁通过 additionalProperties 注入 apply/dryRun 写盘
    const applyAttempt = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-migrate-no-apply',
      method: 'tools/call',
      params: { name: 'plan_antigravity_migration', arguments: { targetDir: dir, apply: true } },
    })
    assert.equal(applyAttempt.error.code, -32602)

    const badThreshold = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-migrate-bad-threshold',
      method: 'tools/call',
      params: { name: 'plan_antigravity_migration', arguments: { targetDir: dir, bloatThresholdBytes: 0 } },
    })
    assert.equal(badThreshold.error.code, -32602)

    const fileAsDir = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-migrate-file-target',
      method: 'tools/call',
      params: { name: 'plan_antigravity_migration', arguments: { targetDir: legacyPath } },
    })
    assert.equal(fileAsDir.result.isError, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('diagnose_antigravity_setup 只读工具返回 0-100 体检报告且校验非法参数', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-mcp-agy-doctor-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'doctor-mcp-demo' }), 'utf8')
    const resp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-doc-1',
      method: 'tools/call',
      params: { name: 'diagnose_antigravity_setup', arguments: { targetDir: dir } },
    })
    assert.equal(resp.result.isError, false, resp.result.content[0].text)
    const report = JSON.parse(resp.result.content[0].text)
    assert.equal(report.schemaVersion, 1)
    assert.equal(report.maxScore, 100)
    assert.equal(report.dimensionList.length, 5)
    assert.ok(['S', 'A', 'B', 'C', 'D'].includes(report.grade))
    assert.equal(report.ok, true)

    const strictResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-doc-strict',
      method: 'tools/call',
      params: { name: 'diagnose_antigravity_setup', arguments: { targetDir: dir, strict: true } },
    })
    assert.equal(strictResp.result.isError, false)
    assert.equal(JSON.parse(strictResp.result.content[0].text).ok, false)

    const emptyTarget = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-doc-empty',
      method: 'tools/call',
      params: { name: 'diagnose_antigravity_setup', arguments: { targetDir: '' } },
    })
    assert.equal(emptyTarget.error.code, -32602)

    const badDepth = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 'agy-doc-depth',
      method: 'tools/call',
      params: { name: 'diagnose_antigravity_setup', arguments: { targetDir: dir, maxDepth: -1 } },
    })
    assert.equal(badDepth.error.code, -32602)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Wave 11 回归：MCP 严格 JSON-RPC 2.0 与 schema 校验阻断 fail-open 与非目录/负 ref 边界', async () => {
  // Invalid id / params / arguments
  const badId = await handleRpcMessage({ jsonrpc: '2.0', id: true, method: 'ping' })
  assert.equal(badId.error.code, -32600)
  assert.equal(badId.id, null)

  const badParams = await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: 'bad' })
  assert.equal(badParams.error.code, -32602)

  const badArgsArr = await handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'check_repo_hygiene', arguments: [] } })
  assert.equal(badArgsArr.error.code, -32602)

  // verify_pre_ack_ticket must reject non-array requiredInfraFiles / string requireSignature
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'oss-mcp-w11-'))
  try {
    const dummyTicket = path.join(tmpDir, 'ticket.json')
    writeFileSync(dummyTicket, '{}', 'utf8')
    const bypassAttempt = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'verify_pre_ack_ticket', arguments: { ticketPath: dummyTicket, requiredInfraFiles: 'Dockerfile' } },
    })
    assert.equal(bypassAttempt.error.code, -32602)

    const strBoolAttempt = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'verify_pre_ack_ticket', arguments: { ticketPath: dummyTicket, requireSignature: 'false' } },
    })
    assert.equal(strBoolAttempt.error.code, -32602)

    // plan_speculative_merge_train rejects boolean candidate number
    const boolNumAttempt = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'plan_speculative_merge_train', arguments: { repoRoot: tmpDir, baseRef: 'HEAD', candidates: [{ number: true }] } },
    })
    assert.equal(boolNumAttempt.error.code, -32602)

    // Plain file passed as repoRoot fails cleanly with isError=true instead of ENOTDIR spawn crash
    const fileAsRepo = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'check_repo_hygiene', arguments: { repoRoot: dummyTicket } },
    })
    assert.equal(fileAsRepo.result.isError, true)
    assert.match(fileAsRepo.result.content[0].text, /不是目录/)

    // Leading dash ref rejected
    const dashRef = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'classify_infra_surface', arguments: { repoRoot: tmpDir, baseRef: '--help' } },
    })
    assert.equal(dashRef.result.isError, true)
    assert.match(dashRef.result.content[0].text, /非法 Git ref/)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v1.4.0 audit_conversation_trajectory 与红队边界回归', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'agy-mcp-v14-'))
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'agy-mcp-out-'))
  try {
    const insideLog = path.join(tmpDir, 'transcript.jsonl')
    const outsideLog = path.join(outsideDir, 'outside.jsonl')
    const nonJsonl = path.join(tmpDir, 'notes.txt')
    const sample =
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        timestamp: '2026-12-27T00:00:00Z',
        model: 'gemini-pro',
        usage: { input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 100 },
      }) + '\n'
    writeFileSync(insideLog, sample, 'utf8')
    writeFileSync(outsideLog, sample, 'utf8')
    writeFileSync(nonJsonl, sample, 'utf8')

    // Valid call inside allowedRoot
    const okResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 't1',
      method: 'tools/call',
      params: {
        name: 'audit_conversation_trajectory',
        arguments: { transcriptPath: insideLog, allowedRoot: tmpDir },
      },
    })
    assert.equal(okResp.result.isError, false)
    const report = JSON.parse(okResp.result.content[0].text)
    assert.equal(report.ok, true)
    assert.equal(report.summary.weightedCacheHitPct, 80)

    // Reject escape outside allowedRoot
    const escapeResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 't2',
      method: 'tools/call',
      params: {
        name: 'audit_conversation_trajectory',
        arguments: { transcriptPath: outsideLog, allowedRoot: tmpDir },
      },
    })
    assert.equal(escapeResp.error.code, -32602)

    // Reject non-.jsonl and directory
    const badExt = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 't3',
      method: 'tools/call',
      params: { name: 'audit_conversation_trajectory', arguments: { transcriptPath: nonJsonl } },
    })
    assert.equal(badExt.error.code, -32602)
    const dirTarget = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 't4',
      method: 'tools/call',
      params: { name: 'audit_conversation_trajectory', arguments: { transcriptPath: tmpDir } },
    })
    assert.equal(dirTarget.error.code, -32602)

    // Non-string / toString:null protocolVersion & uri preserve original id and return -32602
    const badInit = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 42,
      method: 'initialize',
      params: { protocolVersion: Object.assign(Object.create(null), { toString: null }) },
    })
    assert.equal(badInit.id, 42)
    assert.equal(badInit.error.code, -32602)

    const badUri = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 43,
      method: 'resources/read',
      params: { uri: ['ui://agent-delivery/cockpit.html'] },
    })
    assert.equal(badUri.id, 43)
    assert.equal(badUri.error.code, -32602)

    // Echoed huge URI is truncated
    const hugeUriResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 44,
      method: 'resources/read',
      params: { uri: 'x'.repeat(2000) },
    })
    assert.equal(hugeUriResp.error.code, -32002)
    assert.ok(hugeUriResp.error.message.length < 400)

    // Negative candidate number & maxBatchSize return -32602
    const negCand = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 45,
      method: 'tools/call',
      params: { name: 'plan_speculative_merge_train', arguments: { repoRoot: tmpDir, baseRef: 'HEAD', candidates: [{ number: -1 }] } },
    })
    assert.equal(negCand.error.code, -32602)

    const negBatch = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 46,
      method: 'tools/call',
      params: { name: 'plan_speculative_merge_train', arguments: { repoRoot: tmpDir, baseRef: 'HEAD', candidates: [{ number: 1 }], maxBatchSize: -5 } },
    })
    assert.equal(negBatch.error.code, -32602)

    // notifications/initialized with id returns -32600 instead of silently dropping
    const notifWithId = await handleRpcMessage({ jsonrpc: '2.0', id: 999, method: 'notifications/initialized' })
    assert.equal(notifWithId.id, 999)
    assert.equal(notifWithId.error.code, -32600)

    // Tool name with surrounding whitespace rejected
    const wsTool = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 47,
      method: 'tools/call',
      params: { name: '  open_delivery_cockpit  ', arguments: {} },
    })
    assert.equal(wsTool.error.code, -32602)

    // Whitespace-only repoRoot rejected on open_delivery_cockpit
    const wsRepo = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 48,
      method: 'tools/call',
      params: { name: 'open_delivery_cockpit', arguments: { repoRoot: '   ' } },
    })
    assert.equal(wsRepo.error.code, -32602)

    // JSON-RPC batch dispatch
    const batchResp = await handleRpcMessage([
      { jsonrpc: '2.0', id: 'b1', method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b2', method: 'ping' },
    ])
    assert.ok(Array.isArray(batchResp))
    assert.deepEqual(
      batchResp.map((r) => r.id),
      ['b1', 'b2'],
    )

    // verify_pre_ack_ticket rejects directory path with -32602
    const ticketDir = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 49,
      method: 'tools/call',
      params: { name: 'verify_pre_ack_ticket', arguments: { ticketPath: tmpDir } },
    })
    assert.equal(ticketDir.error.code, -32602)

    // NUL byte rejected
    const nulRef = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: { name: 'classify_infra_surface', arguments: { repoRoot: tmpDir, baseRef: 'HEAD\0x' } },
    })
    assert.equal(nulRef.error.code, -32602)

    // Streaming >2MiB stdio line without newline returns -32600 cleanly
    const overLine = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./agent-delivery-mcp.mjs', import.meta.url))],
      { input: `${'a'.repeat(2 * 1024 * 1024 + 64)}\n`, encoding: 'utf8', timeout: 10000 },
    )
    assert.equal(overLine.status, 0, overLine.stderr)
    const errObj = JSON.parse(overLine.stdout.trim())
    assert.equal(errObj.error.code, -32600)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('v1.5.0 query_sandboxed_output, CSP/cockpit hardening, and symlink/root guards', async () => {
  const sandboxMod = await import('../scripts/antigravity-sandbox.mjs')
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'mcp-v150-'))
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'mcp-v150-out-'))
  const sandboxDir = path.join(tmpDir, 'sandbox')
  try {
    // 1. query_sandboxed_output: search, slice, stats
    const payload = Array.from({ length: 120 }, (_, i) => `line ${i + 1}: token_${i === 75 ? 'needle_v150' : 'filler'} ${'x'.repeat(160)}`).join('\n')
    const runRes = sandboxMod.runSandboxedCommand(
      [process.execPath, '-e', `process.stdout.write(${JSON.stringify(payload)})`],
      { sandboxDir, backend: 'jsonl', thresholdBytes: 1024, chunkLines: 40 },
    )
    assert.equal(runRes.sandboxed, true)

    const statsResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'query_sandboxed_output', arguments: { action: 'stats', sandboxDir, backend: 'jsonl' } },
    })
    assert.equal(statsResp.result.isError, false)
    const statsJson = JSON.parse(statsResp.result.content[0].text)
    assert.equal(statsJson.runCount, 1)

    const searchResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'query_sandboxed_output', arguments: { action: 'search', runId: runRes.runId, query: 'needle_v150', sandboxDir } },
    })
    assert.equal(searchResp.result.isError, false)
    const searchJson = JSON.parse(searchResp.result.content[0].text)
    assert.equal(searchJson.totalMatches, 1)
    assert.ok(searchJson.matches[0].matchedLines.includes(76))

    const sliceResp = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'query_sandboxed_output', arguments: { action: 'slice', runId: runRes.runId, startLine: 75, endLine: 77, sandboxDir } },
    })
    assert.equal(sliceResp.result.isError, false)
    const sliceJson = JSON.parse(sliceResp.result.content[0].text)
    assert.equal(sliceJson.lineCount, 3)
    assert.match(sliceJson.content, /needle_v150/)

    // 2. Cockpit CSP metadata & HTML hardening + external override rejection
    const cockpitRes = RESOURCES.find((r) => r.uri === COCKPIT_RESOURCE_URI)
    assert.deepEqual(cockpitRes._meta.ui.csp, { connectDomains: [], resourceDomains: [] })

    const readCockpit = await handleRpcMessage({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: COCKPIT_RESOURCE_URI } })
    assert.deepEqual(readCockpit.result.contents[0]._meta.ui.csp, { connectDomains: [], resourceDomains: [] })
    const html = readCockpit.result.contents[0].text
    assert.match(html, /http-equiv="Content-Security-Policy"/)
    assert.match(html, /ALLOWED_CSS_VAR_RE/)
    assert.match(html, /isSafeWorkspaceFileUri/)
    assert.match(html, /sanitizeSingleLine/)
    assert.match(html, /event\.origin !== state\.hostOrigin/)
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    assert.ok(scriptMatch, 'cockpit inline script should exist')
    assert.doesNotThrow(() => new Function(scriptMatch[1]))

    const externalHtml = path.join(outsideDir, 'evil.html')
    writeFileSync(externalHtml, '<html><body>evil</body></html>', 'utf8')
    const origOverride = process.env.AGENT_DELIVERY_COCKPIT_HTML
    try {
      process.env.AGENT_DELIVERY_COCKPIT_HTML = externalHtml
      const blockedRead = await handleRpcMessage({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: COCKPIT_RESOURCE_URI } })
      assert.ok(blockedRead.error)
      assert.equal(blockedRead.error.code, -32603)
    } finally {
      if (origOverride === undefined) delete process.env.AGENT_DELIVERY_COCKPIT_HTML
      else process.env.AGENT_DELIVERY_COCKPIT_HTML = origOverride
    }

    // 3. audit_conversation_trajectory rejects symlinks and outside-default-brain paths
    const realLog = path.join(tmpDir, 't.jsonl')
    writeFileSync(realLog, '{"type":"user","timestamp":"2026-01-01T00:00:00Z"}\n', 'utf8')
    const defaultBlocked = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'audit_conversation_trajectory', arguments: { transcriptPath: realLog } },
    })
    assert.equal(defaultBlocked.error?.code, -32602)

    if (process.platform !== 'win32') {
      const symLog = path.join(tmpDir, 'sym.jsonl')
      symlinkSync(realLog, symLog)
      const symBlocked = await handleRpcMessage({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'audit_conversation_trajectory', arguments: { transcriptPath: symLog, allowedRoot: tmpDir } },
      })
      assert.equal(symBlocked.error?.code, -32602)

      // 4. check_agent_context_budget rejects symlink baseline JSON
      const repoDir = path.join(tmpDir, 'repo')
      mkdirSync(path.join(repoDir, 'scripts'), { recursive: true })
      const outsideBaseline = path.join(outsideDir, 'baseline.json')
      writeFileSync(outsideBaseline, '{}', 'utf8')
      symlinkSync(outsideBaseline, path.join(repoDir, 'scripts/agent-context-budget-baseline.json'))
      const baseBlocked = await handleRpcMessage({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'check_agent_context_budget', arguments: { repoRoot: repoDir } },
      })
      assert.equal(baseBlocked.result?.isError, true)

      // 5. verify_pre_ack_ticket rejects symlink & out-of-root paths
      const outsideTicket = path.join(outsideDir, 'ticket.json')
      writeFileSync(outsideTicket, '{}', 'utf8')
      const rootBlocked = await handleRpcMessage({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'verify_pre_ack_ticket', arguments: { ticketPath: outsideTicket, allowedRoot: tmpDir } },
      })
      assert.equal(rootBlocked.error?.code, -32602)
      const symTicket = path.join(tmpDir, 'ticket.json')
      symlinkSync(outsideTicket, symTicket)
      const symTicketBlocked = await handleRpcMessage({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'verify_pre_ack_ticket', arguments: { ticketPath: symTicket, allowedRoot: tmpDir } },
      })
      assert.equal(symTicketBlocked.error?.code, -32602)
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})
