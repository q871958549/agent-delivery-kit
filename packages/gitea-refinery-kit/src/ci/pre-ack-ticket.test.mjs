import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildCanonicalPreAckPayload,
  issuePreAckTicket,
  normalizeRepoRelativePaths,
  runCli,
  serializeCanonicalPreAckPayload,
  verifyPreAckTicket,
} from './pre-ack-ticket.mjs'

const SAMPLE_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const TEST_KEY = 'wave9d-test-hmac-secret-key-at-least-32-bytes'

test('路径规范化与 canonical payload 字段顺序固定且去重排序', () => {
  assert.deepEqual(
    normalizeRepoRelativePaths(['./docker\\deploy-remote.ps1', 'docker/deploy-remote.ps1', 'web-react/Dockerfile']),
    ['docker/deploy-remote.ps1', 'web-react/Dockerfile'],
  )

  const payload = buildCanonicalPreAckPayload({
    sha: SAMPLE_SHA.toUpperCase(),
    approvedBy: ' tianye ',
    approverFingerprint: 'ssh-ed25519-SHA256:testfp',
    issuedAt: '2026-11-28T08:00:00.000Z',
    expiresAt: '2026-11-29T08:00:00.000Z',
    reason: '已核对 Dockerfile 与迁移脚本，确认可自动化发布',
    approvedInfraFiles: ['web-react/Dockerfile', './docker\\compose.yml'],
    approvedMigrationFiles: [],
  })

  const json = serializeCanonicalPreAckPayload(payload)
  assert.deepEqual(Object.keys(JSON.parse(json)), [
    'schemaVersion',
    'sha',
    'approvedBy',
    'approverFingerprint',
    'issuedAt',
    'expiresAt',
    'reason',
    'approvedInfraFiles',
    'approvedMigrationFiles',
  ])
  assert.equal(payload.sha, SAMPLE_SHA)
  assert.deepEqual(payload.approvedInfraFiles, ['docker/compose.yml', 'web-react/Dockerfile'])
})

test('issuePreAckTicket 签发 v2 票据、追加审计账本并通过验签；篡改后 fail-closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'han-preack-'))
  try {
    const issuedAt = new Date().toISOString()
    const { ticketPath, auditPath } = issuePreAckTicket({
      preAckDir: dir,
      sha: SAMPLE_SHA,
      approvedBy: 'tianye',
      approverFingerprint: 'yubikey-fp-01',
      reason: '中文原因：已双人复核 Nginx 与 Dockerfile 变更',
      approvedInfraFiles: ['web-react/Dockerfile'],
      approvedMigrationFiles: ['src/Acme.EntityFrameworkCore/Migrations/20261128_AddCol.cs'],
      ttlHours: 12,
      issuedAt,
      hmacKey: TEST_KEY,
    })

    const okRes = verifyPreAckTicket(ticketPath, {
      expectedSha: SAMPLE_SHA,
      requiredInfraFiles: ['./web-react\\Dockerfile'],
      requiredMigrationFiles: ['src/Acme.EntityFrameworkCore/Migrations/20261128_AddCol.cs'],
      hmacKey: TEST_KEY,
      requireSignature: true,
    })
    assert.equal(okRes.valid, true)
    assert.equal(okRes.statusReason, 'approved')
    assert.equal(okRes.signatureVerified, true)

    // 审计账本校验（JSONL 至少一行，含 SHA 与 payloadSha256）
    const auditLines = readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(auditLines.length, 1)
    assert.equal(auditLines[0].event, 'preack.issued')
    assert.equal(auditLines[0].sha, SAMPLE_SHA)

    // 篡改 reason 后必须拦截
    const tampered = JSON.parse(readFileSync(ticketPath, 'utf8'))
    tampered.reason = 'tampered reason'
    writeFileSync(ticketPath, JSON.stringify(tampered), 'utf8')
    const tamperedRes = verifyPreAckTicket(ticketPath, {
      expectedSha: SAMPLE_SHA,
      requiredInfraFiles: ['web-react/Dockerfile'],
      hmacKey: TEST_KEY,
      requireSignature: true,
    })
    assert.equal(tamperedRes.valid, false)
    assert.equal(tamperedRes.statusReason, 'payload-hash-mismatch')

    // 伪造 hash 但用错误签名也必须拦截
    const wrongKeyRes = verifyPreAckTicket(
      {
        ...tampered,
        payloadSha256: tamperedRes ? undefined : '',
      },
      { expectedSha: SAMPLE_SHA, hmacKey: 'wrong-key' },
    )
    assert.equal(wrongKeyRes.valid, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requireSignature=true 时拒绝 v1 票据；v2 缺少 HMAC 密钥 fail-closed', () => {
  const future = new Date(Date.now() + 6 * 3600 * 1000).toISOString()
  const v1 = {
    schemaVersion: 1,
    sha: SAMPLE_SHA,
    approvedBy: 'tianye',
    reason: 'legacy v1 ticket',
    expiresAt: future,
    approvedInfraFiles: ['web-react/Dockerfile'],
  }

  const compatRes = verifyPreAckTicket(v1, {
    expectedSha: SAMPLE_SHA,
    requiredInfraFiles: ['web-react/Dockerfile'],
    requireSignature: false,
  })
  assert.equal(compatRes.valid, true)

  const strictRes = verifyPreAckTicket(v1, {
    expectedSha: SAMPLE_SHA,
    requiredInfraFiles: ['web-react/Dockerfile'],
    requireSignature: true,
  })
  assert.equal(strictRes.valid, false)
  assert.equal(strictRes.statusReason, 'signature-required-v1-rejected')

  const dir = mkdtempSync(join(tmpdir(), 'han-preack-nokey-'))
  try {
    const { ticket } = issuePreAckTicket({
      preAckDir: dir,
      sha: SAMPLE_SHA,
      approvedBy: 'tianye',
      approverFingerprint: 'fp-02',
      reason: 'require key check',
      approvedInfraFiles: ['web-react/Dockerfile'],
      hmacKey: TEST_KEY,
      writeAudit: false,
    })
    const noKeyRes = verifyPreAckTicket(ticket, {
      expectedSha: SAMPLE_SHA,
      requiredInfraFiles: ['web-react/Dockerfile'],
      env: {},
    })
    assert.equal(noKeyRes.valid, false)
    assert.equal(noKeyRes.statusReason, 'hmac-key-missing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI 严禁通过明文 --hmac-key 传参，仅允许 --hmac-key-file 或环境变量文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'han-preack-cli-sec-'))
  try {
    const keyFile = join(dir, 'hmac.key')
    writeFileSync(keyFile, `${TEST_KEY}\n`, 'utf8')

    await assert.rejects(
      runCli([
        'issue',
        '--dir',
        dir,
        '--sha',
        SAMPLE_SHA,
        '--approved-by',
        'tianye',
        '--fingerprint',
        'fp-cli',
        '--reason',
        'security check',
        '--hmac-key',
        'plain-secret',
      ]),
      /安全红线：禁止通过明文命令行参数 --hmac-key/,
    )

    await assert.rejects(
      runCli(['verify', join(dir, `${SAMPLE_SHA}.json`), '--sha', SAMPLE_SHA, '--hmac-key=plain-secret']),
      /安全红线：禁止通过明文命令行参数 --hmac-key/,
    )

    const issueCode = await runCli([
      'issue',
      '--dir',
      dir,
      '--sha',
      SAMPLE_SHA,
      '--approved-by',
      'tianye',
      '--fingerprint',
      'fp-cli',
      '--reason',
      '已通过密钥文件签发',
      '--infra',
      'web-react/Dockerfile',
      '--hmac-key-file',
      keyFile,
    ])
    assert.equal(issueCode, 0)

    const verifyCode = await runCli([
      'verify',
      join(dir, `${SAMPLE_SHA}.json`),
      '--sha',
      SAMPLE_SHA,
      '--infra',
      'web-react/Dockerfile',
      '--hmac-key-file',
      keyFile,
      '--require-signature',
    ])
    assert.equal(verifyCode, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v1.5.0 verifyPreAckTicket enforces allowedRoots, rejects symlinks, and caps file size', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preack-sec-'))
  const otherDir = mkdtempSync(join(tmpdir(), 'preack-sec-out-'))
  try {
    const key = 'test-hmac-key-v150'
    const issued = issuePreAckTicket({
      preAckDir: dir,
      sha: SAMPLE_SHA,
      approvedBy: 'lead',
      approverFingerprint: 'fp-150',
      reason: 'security test',
      approvedInfraFiles: [],
      approvedMigrationFiles: [],
      hmacKey: key,
    })

    const outOfRoot = verifyPreAckTicket(issued.ticketPath, {
      expectedSha: SAMPLE_SHA,
      hmacKey: key,
      allowedRoots: [otherDir],
      requireSignature: true,
    })
    assert.equal(outOfRoot.valid, false)
    assert.equal(outOfRoot.statusReason, 'path-outside-allowed-root')

    if (process.platform !== 'win32') {
      const linkPath = join(otherDir, 'link.json')
      symlinkSync(issued.ticketPath, linkPath)
      const symRes = verifyPreAckTicket(linkPath, {
        expectedSha: SAMPLE_SHA,
        hmacKey: key,
        requireSignature: true,
      })
      assert.equal(symRes.valid, false)
      assert.equal(symRes.statusReason, 'invalid-file-type')
    }

    const hugePath = join(dir, 'huge.json')
    writeFileSync(hugePath, ' '.repeat(1024 * 1024 + 32), 'utf8')
    const bigRes = verifyPreAckTicket(hugePath, { expectedSha: SAMPLE_SHA })
    assert.equal(bigRes.valid, false)
    assert.equal(bigRes.statusReason, 'file-too-large')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(otherDir, { recursive: true, force: true })
  }
})
