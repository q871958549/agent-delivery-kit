#!/usr/bin/env node
// Zero-dependency Antigravity command output sandbox with dual storage backends:
// 1. Primary: Node built-in `node:sqlite` (DatabaseSync + FTS5 + bm25)
// 2. Fallback: Pure-JS JSONL chunked BM25 inverted-index file store
// Compatible with Node 22 (zero experimental warnings/errors) and Node 26+.
// Outputs below thresholdBytes (default 16 KiB) pass through verbatim;
// larger outputs are split into 40-line chunks and replaced by a < 600B summary.

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SANDBOX_SCHEMA_VERSION = 1
export const DEFAULT_THRESHOLD_BYTES = 16384
export const DEFAULT_CHUNK_LINES = 40
export const MAX_SUMMARY_BYTES = 600
export const DEFAULT_MAX_BUFFER_BYTES = 32 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 120_000
export const DEFAULT_SEARCH_LIMIT = 5
export const DEFAULT_STATS_RUN_LIMIT = 20
export const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_MAX_RUNS = 200
export const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024
export const DEFAULT_SNIPPET_CHARS = 400
export const RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

const SQLITE_DB_FILENAME = 'sandbox.sqlite'
const JSONL_DIRNAME = 'jsonl'
const JSONL_RUNS_DIRNAME = 'runs'
const JSONL_CHUNKS_FILENAME = 'chunks.jsonl'
const JSONL_INDEX_FILENAME = 'index.json'
const BM25_K1 = 1.5
const BM25_B = 0.75
const MAX_TOKEN_LEN = 64
const MAX_MATCHED_LINES_PER_CHUNK = 5

const WORD_TOKEN_RE = /[\p{L}\p{N}_]+/gu
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu
const HOME_UNIX_RE = new RegExp(`\\/${'home'}\\/[^/\\s'"]+(\\/|$)`, 'g')
const HOME_MAC_RE = new RegExp(`\\/${'Users'}\\/[^/\\s'"]+(\\/|$)`, 'g')
const HOME_WIN_RE = new RegExp(`[A-Za-z]:[\\\\/]${'Users'}[\\\\/][^\\\\/\\s'"]+([\\\\/]|$)`, 'g')
const SECRET_TOKEN_RE =
  /\b(?:ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g
const PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|$)/g

const requireBuiltin = createRequire(import.meta.url)

let cachedSqliteProbe = null

function isSqliteExperimentalWarning(warning, typeOrOptions, code) {
  const name =
    typeof typeOrOptions === 'string'
      ? typeOrOptions
      : typeOrOptions && typeof typeOrOptions === 'object'
        ? String(typeOrOptions.type || '')
        : warning && typeof warning === 'object'
          ? String(warning.name || '')
          : ''
  const warnCode =
    typeof code === 'string'
      ? code
      : typeOrOptions && typeof typeOrOptions === 'object'
        ? String(typeOrOptions.code || '')
        : warning && typeof warning === 'object'
          ? String(warning.code || '')
          : ''
  const msg =
    typeof warning === 'string'
      ? warning
      : warning && typeof warning === 'object'
        ? String(warning.message || '')
        : ''
  if (name === 'ExperimentalWarning' && /sqlite/i.test(msg)) return true
  if (warnCode === 'EXPERIMENTAL_SQLITE') return true
  return false
}

function withSuppressedSqliteWarning(fn) {
  const originalEmitWarning = process.emitWarning
  process.emitWarning = function filteredEmitWarning(warning, typeOrOptions, code, ...rest) {
    if (isSqliteExperimentalWarning(warning, typeOrOptions, code)) {
      return undefined
    }
    return originalEmitWarning.call(this, warning, typeOrOptions, code, ...rest)
  }
  try {
    return fn()
  } finally {
    process.emitWarning = originalEmitWarning
  }
}

export function detectSqliteSupport(options = {}) {
  const loader = typeof options.sqliteLoader === 'function' ? options.sqliteLoader : null
  if (!loader && cachedSqliteProbe !== null) {
    return cachedSqliteProbe
  }

  let probeResult
  try {
    const sqliteMod = withSuppressedSqliteWarning(() =>
      loader ? loader() : requireBuiltin('node:sqlite'),
    )
    if (!sqliteMod || typeof sqliteMod.DatabaseSync !== 'function') {
      probeResult = { available: false, DatabaseSync: null, reason: 'missing-DatabaseSync' }
    } else {
      const db = withSuppressedSqliteWarning(() => new sqliteMod.DatabaseSync(':memory:'))
      try {
        db.exec('CREATE VIRTUAL TABLE _fts_probe USING fts5(content)')
        db.prepare('INSERT INTO _fts_probe(content) VALUES (?)').run('sandbox probe token')
        const row = db
          .prepare('SELECT bm25(_fts_probe) AS score FROM _fts_probe WHERE _fts_probe MATCH ?')
          .get('probe')
        if (!row || typeof row.score !== 'number') {
          probeResult = { available: false, DatabaseSync: null, reason: 'fts5-bm25-unavailable' }
        } else {
          probeResult = { available: true, DatabaseSync: sqliteMod.DatabaseSync, reason: null }
        }
      } finally {
        db.close()
      }
    }
  } catch (err) {
    const reason = err && (err.code || err.message) ? String(err.code || err.message) : 'sqlite-load-failed'
    probeResult = { available: false, DatabaseSync: null, reason }
  }

  if (!loader) {
    cachedSqliteProbe = probeResult
  }
  return probeResult
}

export function resolveBackend(options = {}) {
  const requested = String(options.backend || 'auto').toLowerCase()
  if (requested === 'jsonl') {
    return { backend: 'jsonl', DatabaseSync: null, fallbackReason: null }
  }
  if (requested !== 'auto' && requested !== 'sqlite') {
    throw new TypeError(`Invalid backend "${options.backend}". Expected "auto", "sqlite", or "jsonl".`)
  }
  const probe = detectSqliteSupport(options)
  if (probe.available) {
    return { backend: 'sqlite', DatabaseSync: probe.DatabaseSync, fallbackReason: null }
  }
  if (requested === 'sqlite') {
    const err = new Error(`SQLite backend with FTS5 is unavailable: ${probe.reason}`)
    err.code = 'ESQLITEUNAVAILABLE'
    throw err
  }
  return { backend: 'jsonl', DatabaseSync: null, fallbackReason: probe.reason }
}

export function redactText(text) {
  return String(text ?? '')
    .replace(PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(SECRET_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(HOME_UNIX_RE, '<HOME>$1')
    .replace(HOME_MAC_RE, '<HOME>$1')
    .replace(HOME_WIN_RE, '<HOME>$1')
}

function truncateUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0) return ''
  const str = String(text ?? '')
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  let used = 0
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > maxBytes) break
    out += ch
    used += chBytes
  }
  return out
}

function sanitizeLinePreview(line, maxChars = 100) {
  const cleaned = redactText(String(line ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim())
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 3))}...`
}

function sanitizeCommandLabel(cmdArgs) {
  const parts = cmdArgs.map((arg, idx) => {
    const redacted = redactText(arg)
    if (idx === 0) {
      const base = path.basename(redacted.replace(/\\/g, '/'))
      return base || redacted
    }
    if (redacted.length > 48) {
      return `${redacted.slice(0, 45)}...`
    }
    return redacted
  })
  const joined = parts.join(' ').replace(/[\r\n\t]+/g, ' ')
  return joined.length <= 160 ? joined : `${joined.slice(0, 157)}...`
}

function resolveSandboxDir(options = {}) {
  const raw = options.sandboxDir || options.dir || process.env.AGENT_DELIVERY_SANDBOX_DIR || ''
  if (raw && String(raw).trim()) {
    return path.resolve(String(raw).trim())
  }
  return path.join(os.tmpdir(), 'agent-delivery-sandbox')
}

function ensurePrivateDir(dirPath) {
  if (existsSync(dirPath)) {
    const lst = lstatSync(dirPath)
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symlink sandbox directory: ${dirPath}`)
    }
    if (!lst.isDirectory()) {
      throw new Error(`Sandbox path is not a directory: ${dirPath}`)
    }
    return
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
}

function validateRunId(runId) {
  const value = String(runId ?? '')
  if (!RUN_ID_RE.test(value) || value.includes('..') || value.includes('/') || value.includes('\\')) {
    const err = new TypeError(`Invalid runId "${value}".`)
    err.code = 'EINVAL'
    throw err
  }
  return value
}

function generateRunId() {
  const ts = Date.now().toString(36)
  const rand = randomBytes(4).toString('hex')
  return `run-${ts}-${rand}`
}

function normalizePositiveInt(value, fallback) {
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) {
    throw new TypeError(`Expected positive integer, received ${String(value)}.`)
  }
  return n
}

function normalizeNonNegInt(value, fallback) {
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) {
    throw new TypeError(`Expected non-negative integer, received ${String(value)}.`)
  }
  return n
}

function splitLines(text) {
  if (!text) return []
  const normalized = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const parts = normalized.split('\n')
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop()
  }
  return parts
}

function buildChunks(runId, lines, chunkLines) {
  const chunks = []
  for (let i = 0; i < lines.length; i += chunkLines) {
    const slice = lines.slice(i, i + chunkLines)
    const content = slice.join('\n')
    chunks.push({
      runId,
      chunkIndex: chunks.length,
      startLine: i + 1,
      endLine: i + slice.length,
      byteLength: Buffer.byteLength(content, 'utf8'),
      content,
    })
  }
  return chunks
}

function combineOutputs(stdout, stderr) {
  const out = stdout || ''
  const err = stderr || ''
  if (!err) return out
  if (!out) return err
  return `${out}${out.endsWith('\n') ? '' : '\n'}--- stderr ---\n${err}`
}

function tokenize(text) {
  const src = String(text ?? '').toLowerCase()
  const tokens = []
  WORD_TOKEN_RE.lastIndex = 0
  let match
  while ((match = WORD_TOKEN_RE.exec(src)) !== null) {
    const tok = match[0].length > MAX_TOKEN_LEN ? match[0].slice(0, MAX_TOKEN_LEN) : match[0]
    tokens.push(tok)
  }
  CJK_RUN_RE.lastIndex = 0
  while ((match = CJK_RUN_RE.exec(src)) !== null) {
    const run = match[0]
    const limit = Math.min(run.length - 1, 256)
    for (let i = 0; i < limit; i += 1) {
      tokens.push(run.slice(i, i + 2))
    }
  }
  return tokens
}

function extractQueryTerms(query) {
  const seen = new Set()
  const terms = []
  for (const tok of tokenize(query)) {
    if (!seen.has(tok)) {
      seen.add(tok)
      terms.push(tok)
    }
  }
  return terms
}

function buildSafeFtsQuery(query) {
  const src = String(query ?? '')
  const seen = new Set()
  const tokens = []
  WORD_TOKEN_RE.lastIndex = 0
  let match
  while ((match = WORD_TOKEN_RE.exec(src)) !== null) {
    const raw = match[0].toLowerCase()
    const tok = raw.length > MAX_TOKEN_LEN ? raw.slice(0, MAX_TOKEN_LEN) : raw
    if (!seen.has(tok)) {
      seen.add(tok)
      tokens.push(`"${tok.replace(/"/g, '""')}"`)
    }
  }
  return tokens.join(' OR ')
}

function escapeLikePattern(text) {
  return String(text ?? '').replace(/[\\%_]/g, '\\$&')
}

function findMatchedLines(content, startLine, queryTerms, rawQuery) {
  const lines = content.length === 0 ? [] : content.split('\n')
  const matched = []
  const loweredQuery = String(rawQuery ?? '').trim().toLowerCase()
  for (let i = 0; i < lines.length; i += 1) {
    const lower = lines[i].toLowerCase()
    const hit =
      (loweredQuery && lower.includes(loweredQuery)) ||
      queryTerms.some((term) => lower.includes(term))
    if (hit) {
      matched.push(startLine + i)
      if (matched.length >= MAX_MATCHED_LINES_PER_CHUNK) break
    }
  }
  return matched
}

function buildSnippet(content, startLine, matchedLines, maxChars = DEFAULT_SNIPPET_CHARS) {
  const lines = content.length === 0 ? [] : content.split('\n')
  if (lines.length === 0) return ''
  const focusLine = matchedLines.length > 0 ? matchedLines[0] : startLine
  const focusIdx = Math.max(0, Math.min(lines.length - 1, focusLine - startLine))
  const windowStart = Math.max(0, focusIdx - 1)
  const windowEnd = Math.min(lines.length, focusIdx + 3)
  const text = lines
    .slice(windowStart, windowEnd)
    .map((line, offset) => `${startLine + windowStart + offset}: ${line}`)
    .join('\n')
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`
}

function buildBoundedSummary(meta, lines) {
  const firstNonEmpty = lines.find((l) => l.trim().length > 0) || ''
  let lastNonEmpty = ''
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim().length > 0) {
      lastNonEmpty = lines[i]
      break
    }
  }
  const head = sanitizeLinePreview(firstNonEmpty, 90)
  const tail = sanitizeLinePreview(lastNonEmpty, 90)
  const cmd = sanitizeLinePreview(meta.command, 90)
  const exitLabel = meta.timedOut ? 'TIMEOUT' : meta.exitCode === null ? String(meta.signal || meta.error || 'ERR') : String(meta.exitCode)
  const parts = [
    `[sandbox] run=${meta.runId} backend=${meta.backend} exit=${exitLabel} lines=${meta.totalLines} chunks=${meta.chunkCount} bytes=${meta.totalBytes} (${meta.durationMs}ms)`,
    `cmd: ${cmd}`,
  ]
  if (head) parts.push(`head: ${head}`)
  if (tail && tail !== head) parts.push(`tail: ${tail}`)
  parts.push(`next: search ${meta.runId} "<query>" | slice ${meta.runId} 1 ${Math.min(meta.chunkLines, Math.max(1, meta.totalLines))}`)
  const candidate = parts.join('\n')
  if (Buffer.byteLength(candidate, 'utf8') < MAX_SUMMARY_BYTES) {
    return candidate
  }
  const ellipsis = '...'
  const trimmed = truncateUtf8Bytes(candidate, MAX_SUMMARY_BYTES - 1 - Buffer.byteLength(ellipsis, 'utf8'))
  return `${trimmed}${ellipsis}`
}

function getSqlitePath(sandboxDir) {
  return path.join(sandboxDir, SQLITE_DB_FILENAME)
}

function getJsonlRoot(sandboxDir) {
  return path.join(sandboxDir, JSONL_DIRNAME)
}

function getJsonlRunsDir(sandboxDir) {
  return path.join(getJsonlRoot(sandboxDir), JSONL_RUNS_DIRNAME)
}

function getJsonlRunDir(sandboxDir, runId) {
  return path.join(getJsonlRunsDir(sandboxDir), validateRunId(runId))
}

function assertNotSymlinkIfExists(targetPath) {
  if (!existsSync(targetPath)) return
  const lst = lstatSync(targetPath)
  if (lst.isSymbolicLink()) {
    throw new Error(`Refusing symlink path in sandbox: ${targetPath}`)
  }
}

function atomicWriteFile(filePath, content) {
  assertNotSymlinkIfExists(filePath)
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, filePath)
}

function initSqliteSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      command TEXT NOT NULL,
      exit_code INTEGER,
      signal TEXT,
      timed_out INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      stdout_bytes INTEGER NOT NULL DEFAULT 0,
      stderr_bytes INTEGER NOT NULL DEFAULT 0,
      total_lines INTEGER NOT NULL DEFAULT 0,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      chunk_lines INTEGER NOT NULL DEFAULT 40
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      byte_length INTEGER NOT NULL,
      content TEXT NOT NULL,
      UNIQUE(run_id, chunk_index)
    );

    CREATE INDEX IF NOT EXISTS idx_chunks_run_lines ON chunks(run_id, start_line, end_line);

    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      content,
      run_id UNINDEXED,
      chunk_index UNINDEXED,
      start_line UNINDEXED,
      end_line UNINDEXED,
      tokenize = 'unicode61'
    );
  `)
}

function openSqliteDb(DatabaseSync, sandboxDir, { create = false } = {}) {
  const dbPath = getSqlitePath(sandboxDir)
  if (!create && !existsSync(dbPath)) {
    return null
  }
  ensurePrivateDir(sandboxDir)
  assertNotSymlinkIfExists(dbPath)
  const db = withSuppressedSqliteWarning(() => new DatabaseSync(dbPath))
  if (create) {
    initSqliteSchema(db)
  } else {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
  }
  return db
}

function storeRunSqlite(DatabaseSync, sandboxDir, meta, chunks) {
  const db = openSqliteDb(DatabaseSync, sandboxDir, { create: true })
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const insertRun = db.prepare(`
        INSERT OR REPLACE INTO runs (
          run_id, created_at, command, exit_code, signal, timed_out, error,
          duration_ms, total_bytes, stdout_bytes, stderr_bytes, total_lines,
          chunk_count, chunk_lines
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      db.prepare('DELETE FROM chunks_fts WHERE run_id = ?').run(meta.runId)
      db.prepare('DELETE FROM chunks WHERE run_id = ?').run(meta.runId)
      insertRun.run(
        meta.runId,
        meta.createdAt,
        meta.command,
        meta.exitCode,
        meta.signal,
        meta.timedOut ? 1 : 0,
        meta.error,
        meta.durationMs,
        meta.totalBytes,
        meta.stdoutBytes,
        meta.stderrBytes,
        meta.totalLines,
        meta.chunkCount,
        meta.chunkLines,
      )
      const insertChunk = db.prepare(`
        INSERT INTO chunks (run_id, chunk_index, start_line, end_line, byte_length, content)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      const insertFts = db.prepare(`
        INSERT INTO chunks_fts (content, run_id, chunk_index, start_line, end_line)
        VALUES (?, ?, ?, ?, ?)
      `)
      for (const chunk of chunks) {
        insertChunk.run(
          chunk.runId,
          chunk.chunkIndex,
          chunk.startLine,
          chunk.endLine,
          chunk.byteLength,
          chunk.content,
        )
        insertFts.run(
          chunk.content,
          chunk.runId,
          chunk.chunkIndex,
          chunk.startLine,
          chunk.endLine,
        )
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  } finally {
    db.close()
  }
}

function searchRunSqlite(DatabaseSync, sandboxDir, runId, query, limit) {
  const db = openSqliteDb(DatabaseSync, sandboxDir, { create: false })
  if (!db) return null
  try {
    const runRow = db.prepare('SELECT run_id FROM runs WHERE run_id = ?').get(runId)
    if (!runRow) return null
    const trimmed = String(query ?? '').trim()
    if (!trimmed) {
      return { totalMatches: 0, matches: [] }
    }
    const queryTerms = extractQueryTerms(trimmed)
    const ftsQuery = buildSafeFtsQuery(trimmed)
    let rows = []
    let totalMatches = 0

    if (ftsQuery) {
      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM chunks_fts WHERE chunks_fts MATCH ? AND run_id = ?')
        .get(ftsQuery, runId)
      totalMatches = countRow ? Number(countRow.cnt) : 0
      if (totalMatches > 0) {
        rows = db
          .prepare(`
            SELECT
              chunk_index AS chunkIndex,
              start_line AS startLine,
              end_line AS endLine,
              content,
              bm25(chunks_fts) AS rawScore
            FROM chunks_fts
            WHERE chunks_fts MATCH ? AND run_id = ?
            ORDER BY rawScore ASC, chunk_index ASC
            LIMIT ?
          `)
          .all(ftsQuery, runId, limit)
      }
    }

    if (totalMatches === 0) {
      const likePattern = `%${escapeLikePattern(trimmed)}%`
      const countRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM chunks WHERE run_id = ? AND lower(content) LIKE lower(?) ESCAPE '\\'")
        .get(runId, likePattern)
      totalMatches = countRow ? Number(countRow.cnt) : 0
      if (totalMatches > 0) {
        rows = db
          .prepare(`
            SELECT
              chunk_index AS chunkIndex,
              start_line AS startLine,
              end_line AS endLine,
              content,
              byte_length AS byteLength,
              -1.0 AS rawScore
            FROM chunks
            WHERE run_id = ? AND lower(content) LIKE lower(?) ESCAPE '\\'
            ORDER BY chunk_index ASC
            LIMIT ?
          `)
          .all(runId, likePattern, limit)
      }
    }

    const matches = rows.map((row) => {
      const content = String(row.content)
      const startLine = Number(row.startLine)
      const endLine = Number(row.endLine)
      const matchedLines = findMatchedLines(content, startLine, queryTerms, trimmed)
      return {
        runId,
        chunkIndex: Number(row.chunkIndex),
        startLine,
        endLine,
        score: Math.round(Math.abs(Number(row.rawScore || 0)) * 1e6) / 1e6,
        byteLength: row.byteLength !== undefined ? Number(row.byteLength) : Buffer.byteLength(content, 'utf8'),
        matchedLines,
        snippet: buildSnippet(content, startLine, matchedLines),
      }
    })

    return { totalMatches, matches }
  } finally {
    db.close()
  }
}

function sliceRunSqlite(DatabaseSync, sandboxDir, runId, requestedStartLine, requestedEndLine) {
  const db = openSqliteDb(DatabaseSync, sandboxDir, { create: false })
  if (!db) return null
  try {
    const runRow = db.prepare('SELECT total_lines AS totalLines FROM runs WHERE run_id = ?').get(runId)
    if (!runRow) return null
    const totalLines = Number(runRow.totalLines)
    const startLine = Math.max(1, requestedStartLine)
    const endLine = Math.min(totalLines, requestedEndLine)
    if (totalLines === 0 || startLine > endLine) {
      return {
        runId,
        backend: 'sqlite',
        requestedStartLine,
        requestedEndLine,
        startLine: startLine > totalLines ? 0 : startLine,
        endLine: 0,
        totalLines,
        lineCount: 0,
        lines: [],
        content: '',
      }
    }
    const rows = db
      .prepare(`
        SELECT start_line AS startLine, content
        FROM chunks
        WHERE run_id = ? AND end_line >= ? AND start_line <= ?
        ORDER BY chunk_index ASC
      `)
      .all(runId, startLine, endLine)

    const lines = []
    for (const row of rows) {
      const chunkStart = Number(row.startLine)
      const chunkLines = String(row.content).split('\n')
      const localStart = Math.max(0, startLine - chunkStart)
      const localEnd = Math.min(chunkLines.length - 1, endLine - chunkStart)
      for (let i = localStart; i <= localEnd; i += 1) {
        lines.push(chunkLines[i])
      }
    }
    return {
      runId,
      backend: 'sqlite',
      requestedStartLine,
      requestedEndLine,
      startLine,
      endLine: startLine + lines.length - 1,
      totalLines,
      lineCount: lines.length,
      lines,
      content: lines.join('\n'),
    }
  } finally {
    db.close()
  }
}

function listRunsSqlite(DatabaseSync, sandboxDir) {
  const db = openSqliteDb(DatabaseSync, sandboxDir, { create: false })
  if (!db) return []
  try {
    const rows = db
      .prepare(`
        SELECT
          run_id AS runId,
          created_at AS createdAt,
          command,
          exit_code AS exitCode,
          signal,
          timed_out AS timedOut,
          error,
          duration_ms AS durationMs,
          total_bytes AS totalBytes,
          stdout_bytes AS stdoutBytes,
          stderr_bytes AS stderrBytes,
          total_lines AS totalLines,
          chunk_count AS chunkCount,
          chunk_lines AS chunkLines
        FROM runs
        ORDER BY created_at DESC, run_id DESC
      `)
      .all()
    return rows.map((row) => ({
      runId: String(row.runId),
      backend: 'sqlite',
      createdAt: Number(row.createdAt),
      command: String(row.command),
      exitCode: row.exitCode === null ? null : Number(row.exitCode),
      signal: row.signal === null ? null : String(row.signal),
      timedOut: Boolean(row.timedOut),
      error: row.error === null ? null : String(row.error),
      durationMs: Number(row.durationMs),
      totalBytes: Number(row.totalBytes),
      stdoutBytes: Number(row.stdoutBytes),
      stderrBytes: Number(row.stderrBytes),
      totalLines: Number(row.totalLines),
      chunkCount: Number(row.chunkCount),
      chunkLines: Number(row.chunkLines),
    }))
  } catch {
    return []
  } finally {
    db.close()
  }
}

function deleteRunsSqlite(DatabaseSync, sandboxDir, runIds) {
  if (runIds.length === 0) return
  const db = openSqliteDb(DatabaseSync, sandboxDir, { create: false })
  if (!db) return
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const delFts = db.prepare('DELETE FROM chunks_fts WHERE run_id = ?')
      const delChunks = db.prepare('DELETE FROM chunks WHERE run_id = ?')
      const delRun = db.prepare('DELETE FROM runs WHERE run_id = ?')
      for (const id of runIds) {
        delFts.run(id)
        delChunks.run(id)
        delRun.run(id)
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;')
    } catch {
      // Non-fatal compaction hint
    }
  } finally {
    db.close()
  }
}

function storeRunJsonl(sandboxDir, meta, chunks) {
  ensurePrivateDir(sandboxDir)
  const jsonlRoot = getJsonlRoot(sandboxDir)
  const runsDir = getJsonlRunsDir(sandboxDir)
  const runDir = getJsonlRunDir(sandboxDir, meta.runId)
  ensurePrivateDir(jsonlRoot)
  ensurePrivateDir(runsDir)
  ensurePrivateDir(runDir)

  const docLengths = []
  const inverted = Object.create(null)
  const termDocFreq = Object.create(null)
  const jsonlLines = []
  let totalDocLen = 0

  for (const chunk of chunks) {
    jsonlLines.push(
      JSON.stringify({
        chunkIndex: chunk.chunkIndex,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        byteLength: chunk.byteLength,
        content: chunk.content,
      }),
    )
    const tokens = tokenize(chunk.content)
    docLengths.push(tokens.length)
    totalDocLen += tokens.length

    const tfMap = new Map()
    for (const tok of tokens) {
      tfMap.set(tok, (tfMap.get(tok) || 0) + 1)
    }
    for (const [term, tf] of tfMap.entries()) {
      if (!inverted[term]) {
        inverted[term] = []
        termDocFreq[term] = 0
      }
      inverted[term].push([chunk.chunkIndex, tf])
      termDocFreq[term] += 1
    }
  }

  const indexPayload = {
    schemaVersion: SANDBOX_SCHEMA_VERSION,
    meta,
    docCount: chunks.length,
    avgDocLen: chunks.length > 0 ? totalDocLen / chunks.length : 0,
    docLengths,
    termDocFreq,
    inverted,
  }

  atomicWriteFile(path.join(runDir, JSONL_CHUNKS_FILENAME), jsonlLines.length > 0 ? `${jsonlLines.join('\n')}\n` : '')
  atomicWriteFile(path.join(runDir, JSONL_INDEX_FILENAME), JSON.stringify(indexPayload))
}

function loadJsonlIndex(sandboxDir, runId) {
  const runDir = getJsonlRunDir(sandboxDir, runId)
  const indexPath = path.join(runDir, JSONL_INDEX_FILENAME)
  const chunksPath = path.join(runDir, JSONL_CHUNKS_FILENAME)
  if (!existsSync(indexPath) || !existsSync(chunksPath)) return null
  assertNotSymlinkIfExists(runDir)
  assertNotSymlinkIfExists(indexPath)
  assertNotSymlinkIfExists(chunksPath)
  try {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8'))
    if (!parsed || !parsed.meta) return null
    return { index: parsed, chunksPath }
  } catch {
    return null
  }
}

function readJsonlChunksByIndices(chunksPath, indexSet) {
  const raw = readFileSync(chunksPath, 'utf8')
  const result = new Map()
  if (!raw) return result
  const lines = raw.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line) continue
    if (indexSet && !indexSet.has(i)) continue
    try {
      const obj = JSON.parse(line)
      result.set(Number(obj.chunkIndex), obj)
    } catch {
      continue
    }
  }
  return result
}

function searchRunJsonl(sandboxDir, runId, query, limit) {
  const loaded = loadJsonlIndex(sandboxDir, runId)
  if (!loaded) return null
  const { index, chunksPath } = loaded
  const trimmed = String(query ?? '').trim()
  if (!trimmed) {
    return { totalMatches: 0, matches: [] }
  }

  const queryTerms = extractQueryTerms(trimmed)
  const docCount = Number(index.docCount || 0)
  const avgDocLen = Number(index.avgDocLen || 0) || 1
  const docLengths = Array.isArray(index.docLengths) ? index.docLengths : []
  const inverted = index.inverted || {}
  const termDocFreq = index.termDocFreq || {}

  const scores = new Map()
  for (const term of queryTerms) {
    const postings = Object.prototype.hasOwnProperty.call(inverted, term) ? inverted[term] : null
    if (!Array.isArray(postings) || postings.length === 0) continue
    const df = Number(termDocFreq[term] || postings.length)
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
    for (const [chunkIdx, tf] of postings) {
      const dl = Number(docLengths[chunkIdx] || 0)
      const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgDocLen))
      const contrib = idf * ((tf * (BM25_K1 + 1)) / denom)
      scores.set(chunkIdx, (scores.get(chunkIdx) || 0) + contrib)
    }
  }

  let ranked = []
  if (scores.size > 0) {
    ranked = Array.from(scores.entries())
      .map(([chunkIndex, score]) => ({ chunkIndex, score }))
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.chunkIndex - b.chunkIndex))
  } else {
    const lowered = trimmed.toLowerCase()
    const raw = readFileSync(chunksPath, 'utf8')
    const fileLines = raw ? raw.split('\n') : []
    for (const line of fileLines) {
      if (!line) continue
      try {
        const obj = JSON.parse(line)
        if (String(obj.content || '').toLowerCase().includes(lowered)) {
          ranked.push({ chunkIndex: Number(obj.chunkIndex), score: 1.0 })
        }
      } catch {
        continue
      }
    }
  }

  const totalMatches = ranked.length
  const top = ranked.slice(0, limit)
  const needed = new Set(top.map((item) => item.chunkIndex))
  const chunksMap = readJsonlChunksByIndices(chunksPath, needed)

  const matches = top
    .map((item) => {
      const chunk = chunksMap.get(item.chunkIndex)
      if (!chunk) return null
      const content = String(chunk.content)
      const startLine = Number(chunk.startLine)
      const endLine = Number(chunk.endLine)
      const matchedLines = findMatchedLines(content, startLine, queryTerms, trimmed)
      return {
        runId,
        chunkIndex: item.chunkIndex,
        startLine,
        endLine,
        score: Math.round(item.score * 1e6) / 1e6,
        byteLength: Number(chunk.byteLength || Buffer.byteLength(content, 'utf8')),
        matchedLines,
        snippet: buildSnippet(content, startLine, matchedLines),
      }
    })
    .filter(Boolean)

  return { totalMatches, matches }
}

function sliceRunJsonl(sandboxDir, runId, requestedStartLine, requestedEndLine) {
  const loaded = loadJsonlIndex(sandboxDir, runId)
  if (!loaded) return null
  const { index, chunksPath } = loaded
  const totalLines = Number(index.meta.totalLines || 0)
  const chunkLinesSize = Number(index.meta.chunkLines || DEFAULT_CHUNK_LINES)
  const startLine = Math.max(1, requestedStartLine)
  const endLine = Math.min(totalLines, requestedEndLine)
  if (totalLines === 0 || startLine > endLine) {
    return {
      runId,
      backend: 'jsonl',
      requestedStartLine,
      requestedEndLine,
      startLine: startLine > totalLines ? 0 : startLine,
      endLine: 0,
      totalLines,
      lineCount: 0,
      lines: [],
      content: '',
    }
  }

  const startChunk = Math.floor((startLine - 1) / chunkLinesSize)
  const endChunk = Math.floor((endLine - 1) / chunkLinesSize)
  const needed = new Set()
  for (let idx = startChunk; idx <= endChunk; idx += 1) {
    needed.add(idx)
  }
  const chunksMap = readJsonlChunksByIndices(chunksPath, needed)
  const lines = []
  for (let idx = startChunk; idx <= endChunk; idx += 1) {
    const chunk = chunksMap.get(idx)
    if (!chunk) continue
    const chunkStart = Number(chunk.startLine)
    const parts = String(chunk.content).split('\n')
    const localStart = Math.max(0, startLine - chunkStart)
    const localEnd = Math.min(parts.length - 1, endLine - chunkStart)
    for (let i = localStart; i <= localEnd; i += 1) {
      lines.push(parts[i])
    }
  }
  return {
    runId,
    backend: 'jsonl',
    requestedStartLine,
    requestedEndLine,
    startLine,
    endLine: startLine + lines.length - 1,
    totalLines,
    lineCount: lines.length,
    lines,
    content: lines.join('\n'),
  }
}

function listRunsJsonl(sandboxDir) {
  const runsDir = getJsonlRunsDir(sandboxDir)
  if (!existsSync(runsDir)) return []
  assertNotSymlinkIfExists(runsDir)
  const entries = readdirSync(runsDir, { withFileTypes: true })
  const runs = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (!RUN_ID_RE.test(entry.name)) continue
    const loaded = loadJsonlIndex(sandboxDir, entry.name)
    if (!loaded) continue
    const m = loaded.index.meta
    runs.push({
      runId: String(m.runId),
      backend: 'jsonl',
      createdAt: Number(m.createdAt),
      command: String(m.command),
      exitCode: m.exitCode === null ? null : Number(m.exitCode),
      signal: m.signal === null ? null : String(m.signal),
      timedOut: Boolean(m.timedOut),
      error: m.error === null ? null : String(m.error),
      durationMs: Number(m.durationMs),
      totalBytes: Number(m.totalBytes),
      stdoutBytes: Number(m.stdoutBytes),
      stderrBytes: Number(m.stderrBytes),
      totalLines: Number(m.totalLines),
      chunkCount: Number(m.chunkCount),
      chunkLines: Number(m.chunkLines),
    })
  }
  runs.sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.runId.localeCompare(a.runId)))
  return runs
}

function deleteRunsJsonl(sandboxDir, runIds) {
  for (const id of runIds) {
    const runDir = getJsonlRunDir(sandboxDir, id)
    if (!existsSync(runDir)) continue
    assertNotSymlinkIfExists(runDir)
    rmSync(runDir, { recursive: true, force: true })
  }
}

function measurePathBytes(targetPath) {
  if (!existsSync(targetPath)) return 0
  let lst
  try {
    lst = lstatSync(targetPath)
  } catch {
    return 0
  }
  if (lst.isSymbolicLink()) return 0
  if (lst.isFile()) return lst.size
  if (!lst.isDirectory()) return 0
  let total = 0
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    total += measurePathBytes(path.join(targetPath, entry.name))
  }
  return total
}

function measureSqliteStorageBytes(sandboxDir) {
  const base = getSqlitePath(sandboxDir)
  return measurePathBytes(base) + measurePathBytes(`${base}-wal`) + measurePathBytes(`${base}-shm`)
}

function getBackendsToInspect(options) {
  const requested = String(options.backend || 'auto').toLowerCase()
  const resolved = resolveBackend(options)
  if (requested === 'sqlite') {
    return { active: resolved, checkSqlite: true, checkJsonl: false }
  }
  if (requested === 'jsonl') {
    return { active: resolved, checkSqlite: false, checkJsonl: true }
  }
  const probe = detectSqliteSupport(options)
  return {
    active: resolved,
    checkSqlite: probe.available,
    checkJsonl: true,
  }
}

export function runSandboxedCommand(cmdArgs, options = {}) {
  if (!Array.isArray(cmdArgs) || cmdArgs.length === 0 || cmdArgs.some((a) => typeof a !== 'string') || !cmdArgs[0]) {
    throw new TypeError('cmdArgs must be a non-empty array of strings.')
  }

  const thresholdBytes = normalizeNonNegInt(options.thresholdBytes, DEFAULT_THRESHOLD_BYTES)
  const chunkLines = normalizePositiveInt(options.chunkLines, DEFAULT_CHUNK_LINES)
  const maxBuffer = normalizePositiveInt(options.maxBuffer, DEFAULT_MAX_BUFFER_BYTES)
  const timeout = normalizePositiveInt(options.timeoutMs ?? options.timeout, DEFAULT_TIMEOUT_MS)
  const sandboxDir = resolveSandboxDir(options)
  const requestedBackend = resolveBackend(options)

  const startedAt = Date.now()
  const spawnResult = spawnSync(cmdArgs[0], cmdArgs.slice(1), {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    timeout,
    maxBuffer,
    encoding: 'utf8',
    shell: false,
  })
  const durationMs = Math.max(0, Date.now() - startedAt)

  const stdout = typeof spawnResult.stdout === 'string' ? spawnResult.stdout : ''
  const stderr = typeof spawnResult.stderr === 'string' ? spawnResult.stderr : ''
  const timedOut = Boolean(spawnResult.error && spawnResult.error.code === 'ETIMEDOUT')
  const error = spawnResult.error ? String(spawnResult.error.code || spawnResult.error.message) : null
  const exitCode = typeof spawnResult.status === 'number' ? spawnResult.status : null
  const signal = spawnResult.signal || null

  const stdoutBytes = Buffer.byteLength(stdout, 'utf8')
  const stderrBytes = Buffer.byteLength(stderr, 'utf8')
  const totalBytes = stdoutBytes + stderrBytes
  const combined = combineOutputs(stdout, stderr)
  const lines = splitLines(combined)
  const totalLines = lines.length
  const commandLabel = sanitizeCommandLabel(cmdArgs)

  if (totalBytes < thresholdBytes) {
    return {
      schemaVersion: SANDBOX_SCHEMA_VERSION,
      mode: 'passthrough',
      sandboxed: false,
      runId: null,
      backend: requestedBackend.backend,
      command: commandLabel,
      exitCode,
      signal,
      timedOut,
      error,
      durationMs,
      totalBytes,
      stdoutBytes,
      stderrBytes,
      totalLines,
      thresholdBytes,
      stdout,
      stderr,
      output: combined,
      summary: null,
    }
  }

  const createdAt = options.now !== undefined ? Number(options.now) : Date.now()
  if (!Number.isFinite(createdAt)) {
    throw new TypeError('options.now must be a finite timestamp.')
  }
  const runId = options.runId ? validateRunId(options.runId) : generateRunId()
  const chunks = buildChunks(runId, lines, chunkLines)
  const meta = {
    runId,
    backend: requestedBackend.backend,
    createdAt,
    command: commandLabel,
    exitCode,
    signal,
    timedOut,
    error,
    durationMs,
    totalBytes,
    stdoutBytes,
    stderrBytes,
    totalLines,
    chunkCount: chunks.length,
    chunkLines,
  }

  if (requestedBackend.backend === 'sqlite') {
    storeRunSqlite(requestedBackend.DatabaseSync, sandboxDir, meta, chunks)
  } else {
    storeRunJsonl(sandboxDir, meta, chunks)
  }

  const summary = buildBoundedSummary(meta, lines)
  const summaryBytes = Buffer.byteLength(summary, 'utf8')

  return {
    schemaVersion: SANDBOX_SCHEMA_VERSION,
    mode: 'sandboxed',
    sandboxed: true,
    runId,
    backend: requestedBackend.backend,
    fallbackReason: requestedBackend.fallbackReason,
    command: commandLabel,
    exitCode,
    signal,
    timedOut,
    error,
    durationMs,
    totalBytes,
    stdoutBytes,
    stderrBytes,
    totalLines,
    chunkCount: chunks.length,
    chunkLines,
    thresholdBytes,
    summaryBytes,
    summary,
  }
}

export function searchSandbox(runId, query, options = {}) {
  const safeRunId = validateRunId(runId)
  const limit = normalizePositiveInt(options.limit, DEFAULT_SEARCH_LIMIT)
  const sandboxDir = resolveSandboxDir(options)
  const { active, checkSqlite, checkJsonl } = getBackendsToInspect(options)

  const order = active.backend === 'sqlite'
    ? [
        ...(checkSqlite ? ['sqlite'] : []),
        ...(checkJsonl ? ['jsonl'] : []),
      ]
    : [
        ...(checkJsonl ? ['jsonl'] : []),
        ...(checkSqlite ? ['sqlite'] : []),
      ]

  for (const backendName of order) {
    const res =
      backendName === 'sqlite'
        ? searchRunSqlite(detectSqliteSupport(options).DatabaseSync, sandboxDir, safeRunId, query, limit)
        : searchRunJsonl(sandboxDir, safeRunId, query, limit)
    if (res !== null) {
      return {
        schemaVersion: SANDBOX_SCHEMA_VERSION,
        runId: safeRunId,
        backend: backendName,
        query: String(query ?? ''),
        limit,
        totalMatches: res.totalMatches,
        matches: res.matches,
      }
    }
  }

  const err = new Error(`Sandbox run not found: ${safeRunId}`)
  err.code = 'ENOENT'
  throw err
}

export function sliceSandbox(runId, startLine, endLine, options = {}) {
  const safeRunId = validateRunId(runId)
  const requestedStart = Number(startLine)
  const requestedEnd = Number(endLine)
  if (!Number.isInteger(requestedStart) || !Number.isInteger(requestedEnd)) {
    throw new TypeError('startLine and endLine must be integers.')
  }
  const sandboxDir = resolveSandboxDir(options)
  const { active, checkSqlite, checkJsonl } = getBackendsToInspect(options)

  const order = active.backend === 'sqlite'
    ? [
        ...(checkSqlite ? ['sqlite'] : []),
        ...(checkJsonl ? ['jsonl'] : []),
      ]
    : [
        ...(checkJsonl ? ['jsonl'] : []),
        ...(checkSqlite ? ['sqlite'] : []),
      ]

  for (const backendName of order) {
    const res =
      backendName === 'sqlite'
        ? sliceRunSqlite(detectSqliteSupport(options).DatabaseSync, sandboxDir, safeRunId, requestedStart, requestedEnd)
        : sliceRunJsonl(sandboxDir, safeRunId, requestedStart, requestedEnd)
    if (res !== null) {
      return {
        schemaVersion: SANDBOX_SCHEMA_VERSION,
        ...res,
      }
    }
  }

  const err = new Error(`Sandbox run not found: ${safeRunId}`)
  err.code = 'ENOENT'
  throw err
}

export function statsSandbox(options = {}) {
  const sandboxDir = resolveSandboxDir(options)
  const limit = normalizeNonNegInt(options.limit, DEFAULT_STATS_RUN_LIMIT)
  const { active, checkSqlite, checkJsonl } = getBackendsToInspect(options)
  const probe = detectSqliteSupport(options)

  const sqliteRuns = checkSqlite ? listRunsSqlite(probe.DatabaseSync, sandboxDir) : []
  const jsonlRuns = checkJsonl ? listRunsJsonl(sandboxDir) : []
  const allRuns = [...sqliteRuns, ...jsonlRuns].sort((a, b) =>
    b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.runId.localeCompare(a.runId),
  )

  const backendsPresent = []
  if (sqliteRuns.length > 0 || (checkSqlite && existsSync(getSqlitePath(sandboxDir)))) {
    backendsPresent.push('sqlite')
  }
  if (jsonlRuns.length > 0 || (checkJsonl && existsSync(getJsonlRunsDir(sandboxDir)))) {
    backendsPresent.push('jsonl')
  }

  let chunkCount = 0
  let totalOutputBytes = 0
  let oldestTs = null
  let newestTs = null
  for (const run of allRuns) {
    chunkCount += run.chunkCount
    totalOutputBytes += run.totalBytes
    if (oldestTs === null || run.createdAt < oldestTs) oldestTs = run.createdAt
    if (newestTs === null || run.createdAt > newestTs) newestTs = run.createdAt
  }

  const totalStorageBytes =
    (checkSqlite ? measureSqliteStorageBytes(sandboxDir) : 0) +
    (checkJsonl ? measurePathBytes(getJsonlRoot(sandboxDir)) : 0)

  return {
    schemaVersion: SANDBOX_SCHEMA_VERSION,
    sandboxDir,
    backend: active.backend,
    backendsAvailable: { sqlite: probe.available, jsonl: true },
    backendsPresent,
    runCount: allRuns.length,
    chunkCount,
    totalOutputBytes,
    totalStorageBytes,
    oldestRunAt: oldestTs === null ? null : new Date(oldestTs).toISOString(),
    newestRunAt: newestTs === null ? null : new Date(newestTs).toISOString(),
    runs: allRuns.slice(0, limit).map((r) => ({
      runId: r.runId,
      backend: r.backend,
      createdAt: new Date(r.createdAt).toISOString(),
      command: r.command,
      exitCode: r.exitCode,
      totalBytes: r.totalBytes,
      totalLines: r.totalLines,
      chunkCount: r.chunkCount,
    })),
  }
}

export function pruneSandbox(options = {}) {
  const sandboxDir = resolveSandboxDir(options)
  const dryRun = Boolean(options.dryRun)
  const now = options.now !== undefined ? Number(options.now) : Date.now()
  if (!Number.isFinite(now)) {
    throw new TypeError('options.now must be a finite timestamp.')
  }
  const maxAgeMs =
    options.maxAgeMs === undefined || options.maxAgeMs === null ? DEFAULT_MAX_AGE_MS : Number(options.maxAgeMs)
  const maxRuns =
    options.maxRuns === undefined || options.maxRuns === null ? DEFAULT_MAX_RUNS : Number(options.maxRuns)
  const maxTotalBytes =
    options.maxTotalBytes === undefined || options.maxTotalBytes === null
      ? DEFAULT_MAX_TOTAL_BYTES
      : Number(options.maxTotalBytes)
  const explicitIds = Array.isArray(options.runIds)
    ? new Set(options.runIds.map((id) => validateRunId(id)))
    : null

  const { checkSqlite, checkJsonl } = getBackendsToInspect(options)
  const probe = detectSqliteSupport(options)
  const sqliteRuns = checkSqlite ? listRunsSqlite(probe.DatabaseSync, sandboxDir) : []
  const jsonlRuns = checkJsonl ? listRunsJsonl(sandboxDir) : []

  // Newest first so retention keeps latest runs.
  const allRuns = [...sqliteRuns, ...jsonlRuns].sort((a, b) =>
    b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.runId.localeCompare(a.runId),
  )

  const toPrune = []
  const kept = []

  for (const run of allRuns) {
    const explicitHit = explicitIds ? explicitIds.has(run.runId) : false
    const ageHit = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 && run.createdAt <= now - maxAgeMs
    if (explicitHit || ageHit) {
      toPrune.push(run)
    } else {
      kept.push(run)
    }
  }

  let runningBytes = 0
  const finalKept = []
  for (let i = 0; i < kept.length; i += 1) {
    const run = kept[i]
    const overRunCap = Number.isFinite(maxRuns) && maxRuns >= 0 && finalKept.length >= maxRuns
    const overByteCap =
      Number.isFinite(maxTotalBytes) && maxTotalBytes >= 0 && runningBytes + run.totalBytes > maxTotalBytes
    if (overRunCap || overByteCap) {
      toPrune.push(run)
    } else {
      finalKept.push(run)
      runningBytes += run.totalBytes
    }
  }

  const sqliteToDelete = toPrune.filter((r) => r.backend === 'sqlite').map((r) => r.runId)
  const jsonlToDelete = toPrune.filter((r) => r.backend === 'jsonl').map((r) => r.runId)

  if (!dryRun) {
    if (sqliteToDelete.length > 0 && checkSqlite) {
      deleteRunsSqlite(probe.DatabaseSync, sandboxDir, sqliteToDelete)
    }
    if (jsonlToDelete.length > 0 && checkJsonl) {
      deleteRunsJsonl(sandboxDir, jsonlToDelete)
    }
  }

  const prunedBytes = toPrune.reduce((sum, r) => sum + r.totalBytes, 0)
  const remainingBytes = finalKept.reduce((sum, r) => sum + r.totalBytes, 0)

  return {
    schemaVersion: SANDBOX_SCHEMA_VERSION,
    sandboxDir,
    dryRun,
    prunedCount: toPrune.length,
    prunedBytes,
    prunedRunIds: toPrune.map((r) => r.runId),
    remainingCount: finalKept.length,
    remainingBytes,
  }
}

function parseFlagValue(args, idx, flag) {
  const val = args[idx + 1]
  if (val === undefined) {
    throw new TypeError(`Missing value for ${flag}`)
  }
  return val
}

function parseCli(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    return { help: true }
  }
  const subcommand = argv[0]
  const opts = { json: false }
  const positionals = []
  let cmdArgs = null

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      cmdArgs = argv.slice(i + 1)
      break
    }
    if (arg === '--json') {
      opts.json = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--dir' || arg === '--sandbox-dir') {
      opts.sandboxDir = parseFlagValue(argv, i, arg)
      i += 1
    } else if (arg === '--backend') {
      opts.backend = parseFlagValue(argv, i, arg)
      i += 1
    } else if (arg === '--threshold') {
      opts.thresholdBytes = Number(parseFlagValue(argv, i, arg))
      i += 1
    } else if (arg === '--chunk-lines') {
      opts.chunkLines = Number(parseFlagValue(argv, i, arg))
      i += 1
    } else if (arg === '--limit') {
      opts.limit = Number(parseFlagValue(argv, i, arg))
      i += 1
    } else if (arg === '--max-age-ms') {
      opts.maxAgeMs = Number(parseFlagValue(argv, i, arg))
      i += 1
    } else if (arg === '--max-runs') {
      opts.maxRuns = Number(parseFlagValue(argv, i, arg))
      i += 1
    } else if (arg === '--max-total-bytes') {
      opts.maxTotalBytes = Number(parseFlagValue(argv, i, arg))
      i += 1
    } else {
      positionals.push(arg)
    }
  }

  return { help: false, subcommand, opts, positionals, cmdArgs }
}

function main() {
  try {
    const parsed = parseCli(process.argv.slice(2))
    if (parsed.help) {
      process.stdout.write(
        [
          'Usage: node scripts/antigravity-sandbox.mjs <command> [options]',
          'Commands:',
          '  run [opts] -- <cmd> [args...]        Run command and sandbox output >= thresholdBytes',
          '  search <runId> <query> [opts]        Search indexed chunks in a run',
          '  slice <runId> <startLine> <endLine>  Slice exact 1-based line range from a run',
          '  stats [opts]                         Show sandbox storage and run stats',
          '  prune [opts]                         Prune old or oversized runs',
          'Options:',
          '  --dir <dir>              Sandbox directory',
          '  --backend <mode>         auto | sqlite | jsonl (default: auto)',
          `  --threshold <bytes>      Passthrough threshold (default: ${DEFAULT_THRESHOLD_BYTES})`,
          `  --chunk-lines <n>        Lines per chunk (default: ${DEFAULT_CHUNK_LINES})`,
          '  --limit <n>              Max search matches or stats runs',
          '  --max-age-ms <n>         Prune runs older than n ms',
          '  --max-runs <n>           Keep at most n newest runs',
          '  --max-total-bytes <n>    Keep at most n total output bytes',
          '  --dry-run                Preview prune deletions',
          '  --json                   Emit JSON output',
          '',
        ].join('\n'),
      )
      return
    }

    const { subcommand, opts, positionals, cmdArgs } = parsed
    let result
    if (subcommand === 'run') {
      const target = cmdArgs && cmdArgs.length > 0 ? cmdArgs : positionals
      result = runSandboxedCommand(target, opts)
      if (!opts.json) {
        if (result.sandboxed) {
          process.stdout.write(`${result.summary}\n`)
        } else {
          if (result.stdout) process.stdout.write(result.stdout)
          if (result.stderr) process.stderr.write(result.stderr)
        }
        process.exitCode = result.exitCode === null ? 1 : result.exitCode
        return
      }
    } else if (subcommand === 'search') {
      result = searchSandbox(positionals[0], positionals.slice(1).join(' '), opts)
    } else if (subcommand === 'slice') {
      result = sliceSandbox(positionals[0], Number(positionals[1]), Number(positionals[2]), opts)
    } else if (subcommand === 'stats') {
      result = statsSandbox(opts)
    } else if (subcommand === 'prune') {
      result = pruneSandbox(opts)
    } else {
      throw new TypeError(`Unknown subcommand "${subcommand}". Use --help for usage.`)
    }

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch (err) {
    process.stderr.write(`${err.message}\n`)
    process.exitCode = 1
  }
}

function isDirectMain() {
  if (!process.argv[1]) return false
  try {
    const lhs = realpathSync(process.argv[1])
    const rhs = realpathSync(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? lhs.toLowerCase() === rhs.toLowerCase() : lhs === rhs
  } catch {
    return false
  }
}

if (isDirectMain()) {
  main()
}
