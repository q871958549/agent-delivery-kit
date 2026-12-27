#!/usr/bin/env node

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SHA40_RE = /^[a-f0-9]{40}$/i
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i
const TZ_ISO_RE = /(Z|[+-]\d{2}:\d{2})$/
const MAX_TTL_HOURS = 72
const MAX_TTL_MS = MAX_TTL_HOURS * 60 * 60 * 1000
const MAX_TICKET_BYTES = 1024 * 1024
const MAX_HMAC_KEY_BYTES = 64 * 1024

function isInsideDir(baseDir, candidatePath) {
  const rel = relative(baseDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function readRegularFileBounded(filePath, { maxBytes, allowedRoots = null, label = 'file' }) {
  const abs = resolve(filePath)
  let lst
  try {
    lst = lstatSync(abs)
  } catch (err) {
    const code = err?.code === 'ENOENT' ? 'ENOENT' : 'EACCESS'
    const outErr = new Error(`无法访问${label}: ${abs}`)
    outErr.code = code
    throw outErr
  }
  if (lst.isSymbolicLink()) {
    const outErr = new Error(`拒绝读取符号链接${label}: ${abs}`)
    outErr.code = 'ESYMLINK'
    throw outErr
  }
  if (!lst.isFile()) {
    const outErr = new Error(`${label}必须为常规文件: ${abs}`)
    outErr.code = 'ENOTFILE'
    throw outErr
  }
  if (lst.size > maxBytes) {
    const outErr = new Error(`${label}大小超过上限 (${maxBytes} bytes): ${abs}`)
    outErr.code = 'EFBIG'
    throw outErr
  }
  const realFile = realpathSync(abs)
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    const inside = allowedRoots.some((root) => {
      try {
        const realRoot = realpathSync(resolve(root))
        return statSync(realRoot).isDirectory() && isInsideDir(realRoot, realFile)
      } catch {
        return false
      }
    })
    if (!inside) {
      const outErr = new Error(`${label}越出允许根目录: ${abs}`)
      outErr.code = 'EPERM'
      throw outErr
    }
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0)
  const fd = openSync(realFile, openFlags)
  try {
    const fst = fstatSync(fd)
    if (!fst.isFile()) {
      const outErr = new Error(`${label}必须为常规文件: ${abs}`)
      outErr.code = 'ENOTFILE'
      throw outErr
    }
    if (fst.size > maxBytes) {
      const outErr = new Error(`${label}大小超过上限 (${maxBytes} bytes): ${abs}`)
      outErr.code = 'EFBIG'
      throw outErr
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null)
      if (n === 0) break
      total += n
    }
    if (total > maxBytes) {
      const outErr = new Error(`${label}大小超过上限 (${maxBytes} bytes): ${abs}`)
      outErr.code = 'EFBIG'
      throw outErr
    }
    return buf.subarray(0, total).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

export function normalizeRepoRelativePaths(files = []) {
  const seen = new Set()
  for (const item of Array.isArray(files) ? files : []) {
    const norm = String(item || '')
      .replace(/\\/g, '/')
      .trim()
      .replace(/^(\.\/)+/, '')
    if (norm) seen.add(norm)
  }
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export function resolveHmacKey({ env = process.env, hmacKey = '', hmacKeyFile = '', allowedRoots = null } = {}) {
  const direct = String(hmacKey || '').trim()
  if (direct) return direct

  const envSecret = String(env.HAN_PREACK_HMAC_KEY || '').trim()
  if (envSecret) return envSecret

  const envFile = String(env.HAN_PREACK_HMAC_KEY_FILE || '').trim()
  if (envFile) {
    return readRegularFileBounded(envFile, {
      maxBytes: MAX_HMAC_KEY_BYTES,
      allowedRoots,
      label: 'HMAC key 文件',
    }).trim()
  }

  const explicitFile = String(hmacKeyFile || '').trim()
  if (explicitFile) {
    return readRegularFileBounded(explicitFile, {
      maxBytes: MAX_HMAC_KEY_BYTES,
      allowedRoots,
      label: 'HMAC key 文件',
    }).trim()
  }

  return ''
}

export function buildCanonicalPreAckPayload({
  sha,
  approvedBy,
  approverFingerprint,
  issuedAt,
  expiresAt,
  reason,
  approvedInfraFiles = [],
  approvedMigrationFiles = [],
}) {
  const normSha = String(sha || '').trim().toLowerCase()
  if (!SHA40_RE.test(normSha)) {
    throw new Error(`无效的提交 SHA（须为 40 位 hex）: ${sha || '<空>'}`)
  }
  const normApprovedBy = String(approvedBy || '').trim()
  if (!normApprovedBy) {
    throw new Error('缺少批准人 approvedBy')
  }
  const normFingerprint = String(approverFingerprint || '').trim()
  if (!normFingerprint) {
    throw new Error('缺少批准人指纹 approverFingerprint')
  }
  const normIssuedAt = String(issuedAt || '').trim()
  if (!normIssuedAt || !TZ_ISO_RE.test(normIssuedAt) || Number.isNaN(Date.parse(normIssuedAt))) {
    throw new Error(`issuedAt 必须为带时区偏移的 ISO-8601 时间戳: ${issuedAt || '<空>'}`)
  }
  const normExpiresAt = String(expiresAt || '').trim()
  if (!normExpiresAt || !TZ_ISO_RE.test(normExpiresAt) || Number.isNaN(Date.parse(normExpiresAt))) {
    throw new Error(`expiresAt 必须为带时区偏移的 ISO-8601 时间戳: ${expiresAt || '<空>'}`)
  }
  const issuedMs = Date.parse(normIssuedAt)
  const expiresMs = Date.parse(normExpiresAt)
  if (expiresMs <= issuedMs) {
    throw new Error('expiresAt 必须晚于 issuedAt')
  }
  if (expiresMs - issuedMs > MAX_TTL_MS) {
    throw new Error(`Pre-Ack 有效期不得超过 ${MAX_TTL_HOURS} 小时`)
  }
  const normReason = String(reason || '').trim()
  if (!normReason) {
    throw new Error('缺少批准原因 reason')
  }

  return {
    schemaVersion: 2,
    sha: normSha,
    approvedBy: normApprovedBy,
    approverFingerprint: normFingerprint,
    issuedAt: normIssuedAt,
    expiresAt: normExpiresAt,
    reason: normReason,
    approvedInfraFiles: normalizeRepoRelativePaths(approvedInfraFiles),
    approvedMigrationFiles: normalizeRepoRelativePaths(approvedMigrationFiles),
  }
}

export function serializeCanonicalPreAckPayload(payload) {
  return JSON.stringify(payload)
}

export function computePayloadSha256(canonicalJson) {
  return createHash('sha256').update(canonicalJson, 'utf8').digest('hex')
}

export function signPreAckPayload(canonicalJson, hmacKey) {
  const key = String(hmacKey || '')
  if (!key) {
    throw new Error('缺少 Pre-Ack HMAC 签名密钥')
  }
  return createHmac('sha256', Buffer.from(key, 'utf8'))
    .update(canonicalJson, 'utf8')
    .digest('hex')
}

export function timingSafeHexEquals(leftHex, rightHex) {
  const a = String(leftHex || '').trim().toLowerCase()
  const b = String(rightHex || '').trim().toLowerCase()
  if (!SHA256_HEX_RE.test(a) || !SHA256_HEX_RE.test(b)) return false
  const bufA = Buffer.from(a, 'hex')
  const bufB = Buffer.from(b, 'hex')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function appendPreAckAuditEvent(auditPath, eventRecord) {
  const target = resolve(auditPath)
  mkdirSync(dirname(target), { recursive: true })
  const entry = {
    ts: new Date().toISOString(),
    ...eventRecord,
  }
  appendFileSync(target, `${JSON.stringify(entry)}\n`, 'utf8')
  return entry
}

export function issuePreAckTicket({
  preAckDir,
  sha,
  approvedBy,
  approverFingerprint,
  reason,
  approvedInfraFiles = [],
  approvedMigrationFiles = [],
  ttlHours = 24,
  issuedAt = new Date().toISOString(),
  hmacKey,
  hmacKeyFile = '',
  env = process.env,
  writeAudit = true,
}) {
  const dir = resolve(preAckDir)
  const resolvedKey = resolveHmacKey({ env, hmacKey, hmacKeyFile })
  if (!resolvedKey) {
    throw new Error('签发 v2 Pre-Ack 票据必须提供 HMAC 密钥（--hmac-key-file / HAN_PREACK_HMAC_KEY_FILE / HAN_PREACK_HMAC_KEY）')
  }
  const ttl = Number(ttlHours)
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_TTL_HOURS) {
    throw new Error(`--ttl-hours 必须在 (0, ${MAX_TTL_HOURS}] 范围内，收到: ${ttlHours}`)
  }
  const issuedMs = Date.parse(String(issuedAt))
  if (Number.isNaN(issuedMs)) {
    throw new Error(`无效的 issuedAt: ${issuedAt}`)
  }
  const expiresAt = new Date(issuedMs + Math.round(ttl * 3600 * 1000)).toISOString()

  const payload = buildCanonicalPreAckPayload({
    sha,
    approvedBy,
    approverFingerprint,
    issuedAt,
    expiresAt,
    reason,
    approvedInfraFiles,
    approvedMigrationFiles,
  })
  const canonicalJson = serializeCanonicalPreAckPayload(payload)
  const payloadSha256 = computePayloadSha256(canonicalJson)
  const signature = signPreAckPayload(canonicalJson, resolvedKey)

  const ticket = {
    ...payload,
    payloadSha256,
    signatureAlgorithm: 'hmac-sha256',
    signature,
  }

  mkdirSync(dir, { recursive: true })
  const ticketPath = join(dir, `${payload.sha}.json`)
  writeFileSync(ticketPath, `${JSON.stringify(ticket, null, 2)}\n`, 'utf8')

  let auditPath = join(dir, 'audit.jsonl')
  if (writeAudit) {
    appendPreAckAuditEvent(auditPath, {
      event: 'preack.issued',
      schemaVersion: 2,
      sha: payload.sha,
      approvedBy: payload.approvedBy,
      approverFingerprint: payload.approverFingerprint,
      issuedAt: payload.issuedAt,
      expiresAt: payload.expiresAt,
      payloadSha256,
      approvedInfraFiles: payload.approvedInfraFiles,
      approvedMigrationFiles: payload.approvedMigrationFiles,
      ticketPath,
    })
  }

  return { ticket, ticketPath, auditPath }
}

export function verifyPreAckTicket(
  ticketOrPath,
  {
    expectedSha = '',
    requiredInfraFiles = [],
    requiredMigrationFiles = [],
    hmacKey = '',
    hmacKeyFile = '',
    allowedRoots = null,
    requireSignature = false,
    env = process.env,
    now = new Date(),
  } = {},
) {
  const fail = (statusReason, extra = {}) => ({
    valid: false,
    statusReason,
    infraApproved: false,
    migrationApproved: false,
    schemaVersion: null,
    approvedBy: '',
    approverFingerprint: '',
    reason: '',
    ...extra,
  })

  let ticket = ticketOrPath
  if (typeof ticketOrPath === 'string') {
    let rawText
    try {
      rawText = readRegularFileBounded(ticketOrPath, {
        maxBytes: MAX_TICKET_BYTES,
        allowedRoots,
        label: 'Pre-Ack 票据',
      })
    } catch (err) {
      if (err?.code === 'ENOENT') return fail('no-ticket')
      if (err?.code === 'ESYMLINK' || err?.code === 'ENOTFILE') return fail('invalid-file-type')
      if (err?.code === 'EFBIG') return fail('file-too-large')
      if (err?.code === 'EPERM') return fail('path-outside-allowed-root')
      return fail('invalid-json')
    }
    try {
      ticket = JSON.parse(rawText)
    } catch {
      return fail('invalid-json')
    }
  }

  if (!ticket || typeof ticket !== 'object') {
    return fail('invalid-json')
  }

  const schemaVersion = Number(ticket.schemaVersion)
  if (schemaVersion !== 1 && schemaVersion !== 2) {
    return fail('unsupported-schema-version', { schemaVersion })
  }
  if (requireSignature && schemaVersion !== 2) {
    return fail('signature-required-v1-rejected', { schemaVersion })
  }

  const targetSha = String(expectedSha || ticket.sha || '').trim().toLowerCase()
  const ticketSha = String(ticket.sha || '').trim().toLowerCase()
  if (!SHA40_RE.test(targetSha) || ticketSha !== targetSha) {
    return fail('sha-mismatch', { schemaVersion })
  }

  const approvedBy = String(ticket.approvedBy || '').trim()
  const ticketReason = String(ticket.reason || '').trim()
  if (!approvedBy || !ticketReason) {
    return fail('missing-audit-fields', { schemaVersion, approvedBy, reason: ticketReason })
  }

  const expiresRaw = String(ticket.expiresAt || '').trim()
  const expiresMs = Date.parse(expiresRaw)
  if (!expiresRaw || !TZ_ISO_RE.test(expiresRaw) || Number.isNaN(expiresMs)) {
    return fail('invalid-expiry', { schemaVersion, approvedBy, reason: ticketReason })
  }
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now))
  if (expiresMs <= nowMs) {
    return fail('expired', { schemaVersion, approvedBy, reason: ticketReason })
  }
  if (expiresMs - nowMs > MAX_TTL_MS) {
    return fail('ttl-exceeded-72h', { schemaVersion, approvedBy, reason: ticketReason })
  }

  let signatureVerified = false
  let approverFingerprint = String(ticket.approverFingerprint || '').trim()
  if (schemaVersion === 2) {
    if (!approverFingerprint) {
      return fail('missing-approver-fingerprint', { schemaVersion, approvedBy, reason: ticketReason })
    }
    const issuedRaw = String(ticket.issuedAt || '').trim()
    const issuedMs = Date.parse(issuedRaw)
    if (!issuedRaw || !TZ_ISO_RE.test(issuedRaw) || Number.isNaN(issuedMs)) {
      return fail('invalid-issued-at', { schemaVersion, approvedBy, approverFingerprint, reason: ticketReason })
    }
    if (expiresMs <= issuedMs || expiresMs - issuedMs > MAX_TTL_MS) {
      return fail('ttl-exceeded-72h', { schemaVersion, approvedBy, approverFingerprint, reason: ticketReason })
    }

    let canonicalPayload
    try {
      canonicalPayload = buildCanonicalPreAckPayload({
        sha: ticketSha,
        approvedBy,
        approverFingerprint,
        issuedAt: issuedRaw,
        expiresAt: expiresRaw,
        reason: ticketReason,
        approvedInfraFiles: ticket.approvedInfraFiles,
        approvedMigrationFiles: ticket.approvedMigrationFiles,
      })
    } catch {
      return fail('invalid-canonical-payload', { schemaVersion, approvedBy, approverFingerprint, reason: ticketReason })
    }

    const canonicalJson = serializeCanonicalPreAckPayload(canonicalPayload)
    const expectedHash = computePayloadSha256(canonicalJson)
    if (!timingSafeHexEquals(expectedHash, ticket.payloadSha256)) {
      return fail('payload-hash-mismatch', { schemaVersion, approvedBy, approverFingerprint, reason: ticketReason })
    }

    if (String(ticket.signatureAlgorithm || '').trim().toLowerCase() !== 'hmac-sha256') {
      return fail('unsupported-signature-algorithm', { schemaVersion, approvedBy, approverFingerprint, reason: ticketReason })
    }

    let resolvedKey
    try {
      resolvedKey = resolveHmacKey({ env, hmacKey, hmacKeyFile, allowedRoots })
    } catch {
      return fail('hmac-key-invalid', { schemaVersion, approvedBy, approverFingerprint, reason: ticketReason })
    }
    if (!resolvedKey) {
      return fail('hmac-key-missing', { schemaVersion, approvedBy, approverFingerprint, reason: ticketReason })
    }
    const expectedSig = signPreAckPayload(canonicalJson, resolvedKey)
    if (!timingSafeHexEquals(expectedSig, ticket.signature)) {
      return fail('invalid-signature', { schemaVersion, approvedBy, approverFingerprint, reason: ticketReason })
    }
    signatureVerified = true
  }

  const approvedInfraSet = new Set(normalizeRepoRelativePaths(ticket.approvedInfraFiles))
  const approvedMigSet = new Set(normalizeRepoRelativePaths(ticket.approvedMigrationFiles))
  const reqInfra = normalizeRepoRelativePaths(requiredInfraFiles)
  const reqMig = normalizeRepoRelativePaths(requiredMigrationFiles)

  const infraOk = reqInfra.every(item => approvedInfraSet.has(item))
  const migOk = reqMig.every(item => approvedMigSet.has(item))
  const valid = infraOk && migOk

  return {
    valid,
    statusReason: valid ? 'approved' : infraOk ? 'missing-migration-approval' : 'missing-infra-approval',
    infraApproved: infraOk,
    migrationApproved: migOk,
    schemaVersion,
    signatureVerified,
    approvedBy,
    approverFingerprint,
    reason: ticketReason,
    sha: ticketSha,
  }
}

function parseCsvList(value) {
  return String(value || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
}

function parseCliArgs(argv) {
  const positionals = []
  const flags = {}
  const multi = { infra: [], migration: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eqIdx = arg.indexOf('=')
    let name
    let val
    if (eqIdx >= 0) {
      name = arg.slice(2, eqIdx)
      val = arg.slice(eqIdx + 1)
    } else {
      name = arg.slice(2)
      if (name === 'hmac-key') {
        throw new Error('安全红线：禁止通过明文命令行参数 --hmac-key 传入密钥（会暴露于进程表与 Shell 历史），请改用 --hmac-key-file 或 HAN_PREACK_HMAC_KEY_FILE')
      }
      if (name === 'json' || name === 'help' || name === 'require-signature' || name === 'no-audit') {
        flags[name] = true
        continue
      }
      val = argv[i + 1]
      if (val === undefined) {
        throw new Error(`参数 --${name} 缺少取值`)
      }
      i += 1
    }
    if (name === 'hmac-key') {
      throw new Error('安全红线：禁止通过明文命令行参数 --hmac-key 传入密钥（会暴露于进程表与 Shell 历史），请改用 --hmac-key-file 或 HAN_PREACK_HMAC_KEY_FILE')
    }
    if (name === 'infra') {
      multi.infra.push(...parseCsvList(val))
    } else if (name === 'migration') {
      multi.migration.push(...parseCsvList(val))
    } else {
      flags[name] = val
    }
  }
  return { command: positionals[0] || '', positionals: positionals.slice(1), flags, multi }
}

export async function runCli(argv = process.argv.slice(2), { env = process.env } = {}) {
  const { command, positionals, flags, multi } = parseCliArgs(argv)
  if (!command || command === 'help' || flags.help) {
    console.log(`用法：
  node scripts/ci/pre-ack-ticket.mjs issue --dir <approvalsDir> --sha <40位SHA> --approved-by <人> --fingerprint <指纹> --reason <说明> [--infra a,b] [--migration c,d] [--ttl-hours 24] [--hmac-key-file path] [--json]
  node scripts/ci/pre-ack-ticket.mjs verify <ticket.json> --sha <40位SHA> [--infra a,b] [--migration c,d] [--hmac-key-file path] [--require-signature] [--json]`)
    return 0
  }

  const asJson = Boolean(flags.json)

  if (command === 'issue') {
    const dir = String(flags.dir || env.HAN_RELEASE_PREACK_DIR || '').trim()
    if (!dir) throw new Error('issue 需要 --dir 或 HAN_RELEASE_PREACK_DIR')
    const res = issuePreAckTicket({
      preAckDir: dir,
      sha: flags.sha,
      approvedBy: flags['approved-by'],
      approverFingerprint: flags.fingerprint,
      reason: flags.reason,
      approvedInfraFiles: multi.infra,
      approvedMigrationFiles: multi.migration,
      ttlHours: flags['ttl-hours'] ? Number(flags['ttl-hours']) : 24,
      issuedAt: flags['issued-at'] || new Date().toISOString(),
      hmacKeyFile: flags['hmac-key-file'] || '',
      env,
      writeAudit: !flags['no-audit'],
    })
    if (asJson) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(`已签发 Pre-Ack v2 票据: ${res.ticketPath} (sha=${res.ticket.sha.slice(0, 12)})`)
    }
    return 0
  }

  if (command === 'verify') {
    const ticketPath = positionals[0] || flags.ticket || ''
    if (!ticketPath) throw new Error('verify 需要传入票据路径')
    const requireSig =
      Boolean(flags['require-signature']) ||
      ['1', 'true', 'yes'].includes(String(env.HAN_PREACK_REQUIRE_SIGNATURE || '').trim().toLowerCase())
    const res = verifyPreAckTicket(ticketPath, {
      expectedSha: flags.sha || '',
      requiredInfraFiles: multi.infra,
      requiredMigrationFiles: multi.migration,
      hmacKeyFile: flags['hmac-key-file'] || '',
      requireSignature: requireSig,
      env,
    })
    if (asJson) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(`${res.valid ? 'PASS' : 'FAIL'}: ${res.statusReason} (schema=v${res.schemaVersion ?? '?'}, sig=${res.signatureVerified})`)
    }
    return res.valid ? 0 : 1
  }

  throw new Error(`未知子命令: ${command}`)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runCli().then(
    code => process.exit(code),
    err => {
      console.error(`pre-ack-ticket 错误: ${err?.message || err}`)
      process.exit(1)
    },
  )
}
