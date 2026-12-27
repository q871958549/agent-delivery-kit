import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CHUNK_LINES,
  DEFAULT_THRESHOLD_BYTES,
  MAX_SUMMARY_BYTES,
  detectSqliteSupport,
  pruneSandbox,
  redactText,
  resolveBackend,
  runSandboxedCommand,
  searchSandbox,
  sliceSandbox,
  statsSandbox,
} from './antigravity-sandbox.mjs'

const SANDBOX_CLI = fileURLToPath(new URL('./antigravity-sandbox.mjs', import.meta.url))

function makeTempDir(prefix = 'agy-sandbox-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function makeLargeLinesScript(lineCount, { needleLine = 123, needle = 'NEEDLE_E0308_ALPHA', cjkLine = 240, cjk = '编译校验失败样例' } = {}) {
  return [
    `const lines = [];`,
    `for (let i = 1; i <= ${lineCount}; i++) {`,
    `  if (i === ${needleLine}) lines.push('line ' + String(i).padStart(4, '0') + ' ${needle} ' + 'x'.repeat(180));`,
    `  else if (i === ${cjkLine}) lines.push('line ' + String(i).padStart(4, '0') + ' ${cjk} ' + 'y'.repeat(180));`,
    `  else lines.push('line ' + String(i).padStart(4, '0') + ' regular build output payload ' + 'z'.repeat(180));`,
    `}`,
    `process.stdout.write(lines.join('\\n') + '\\n');`,
  ].join('\n')
}

test('outputs strictly below thresholdBytes pass through verbatim without creating storage', () => {
  const dir = makeTempDir()
  try {
    const res = runSandboxedCommand(
      [process.execPath, '-e', 'process.stdout.write("hello-verbatim\\n"); process.stderr.write("warn-verbatim\\n");'],
      { sandboxDir: dir },
    )
    assert.equal(res.mode, 'passthrough')
    assert.equal(res.sandboxed, false)
    assert.equal(res.runId, null)
    assert.equal(res.exitCode, 0)
    assert.equal(res.thresholdBytes, DEFAULT_THRESHOLD_BYTES)
    assert.equal(res.stdout, 'hello-verbatim\n')
    assert.equal(res.stderr, 'warn-verbatim\n')
    assert.ok(res.totalBytes < DEFAULT_THRESHOLD_BYTES)
    assert.equal(res.summary, null)
    assert.equal(existsSync(path.join(dir, 'sandbox.sqlite')), false)
    assert.equal(existsSync(path.join(dir, 'jsonl')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exact threshold boundary triggers sandboxing and keeps summary strictly under 600 bytes', () => {
  const dir = makeTempDir()
  try {
    const exactBelow = runSandboxedCommand(
      [process.execPath, '-e', `process.stdout.write('a'.repeat(${DEFAULT_THRESHOLD_BYTES - 1}))`],
      { sandboxDir: dir },
    )
    assert.equal(exactBelow.sandboxed, false)
    assert.equal(exactBelow.stdout.length, DEFAULT_THRESHOLD_BYTES - 1)

    const exactAt = runSandboxedCommand(
      [process.execPath, '-e', `process.stdout.write('b'.repeat(${DEFAULT_THRESHOLD_BYTES}))`],
      { sandboxDir: dir },
    )
    assert.equal(exactAt.sandboxed, true)
    assert.equal(exactAt.mode, 'sandboxed')
    assert.ok(exactAt.runId)
    assert.equal(exactAt.chunkCount, 1)
    assert.equal(exactAt.totalBytes, DEFAULT_THRESHOLD_BYTES)
    assert.ok(Buffer.byteLength(exactAt.summary, 'utf8') < MAX_SUMMARY_BYTES)
    assert.equal(exactAt.summaryBytes, Buffer.byteLength(exactAt.summary, 'utf8'))
    assert.equal(exactAt.stdout, undefined)
    assert.equal(exactAt.stderr, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const backend of ['sqlite', 'jsonl']) {
  test(`backend=${backend}: chunks 40 lines, searches ASCII/CJK/special punctuation, slices accurately, reports stats & prunes`, (t) => {
    if (backend === 'sqlite' && !detectSqliteSupport().available) {
      t.skip('node:sqlite with FTS5 is unavailable in this Node runtime')
      return
    }
    const dir = makeTempDir(`agy-sandbox-${backend}-`)
    try {
      const script = makeLargeLinesScript(260)
      const res = runSandboxedCommand([process.execPath, '-e', script], {
        sandboxDir: dir,
        backend,
        now: 1_000_000,
      })
      assert.equal(res.sandboxed, true)
      assert.equal(res.backend, backend)
      assert.equal(res.chunkLines, DEFAULT_CHUNK_LINES)
      assert.equal(res.totalLines, 260)
      assert.equal(res.chunkCount, Math.ceil(260 / 40))
      assert.ok(res.totalBytes >= DEFAULT_THRESHOLD_BYTES)
      assert.ok(Buffer.byteLength(res.summary, 'utf8') < MAX_SUMMARY_BYTES)

      // ASCII identifier search hits chunk containing line 123 (lines 121..160)
      const asciiSearch = searchSandbox(res.runId, 'NEEDLE_E0308_ALPHA', { sandboxDir: dir, backend })
      assert.equal(asciiSearch.backend, backend)
      assert.ok(asciiSearch.matches.length >= 1)
      assert.equal(asciiSearch.matches[0].startLine, 121)
      assert.equal(asciiSearch.matches[0].endLine, 160)
      assert.ok(asciiSearch.matches[0].matchedLines.includes(123))
      assert.match(asciiSearch.matches[0].snippet, /NEEDLE_E0308_ALPHA/)
      assert.ok(asciiSearch.matches[0].score > 0)

      // Special FTS5 punctuation query must never crash
      const specialSearch = searchSandbox(res.runId, 'error[E0308]: (NEEDLE_E0308_ALPHA) "unclosed OR NOT', {
        sandboxDir: dir,
        backend,
      })
      assert.ok(specialSearch.matches.length >= 1)
      assert.ok(specialSearch.matches[0].matchedLines.includes(123))

      // CJK substring search hits chunk containing line 240 (lines 201..240)
      const cjkSearch = searchSandbox(res.runId, '编译校验', { sandboxDir: dir, backend })
      assert.ok(cjkSearch.matches.length >= 1)
      assert.ok(cjkSearch.matches[0].matchedLines.includes(240))

      // Empty query returns empty matches safely
      const emptySearch = searchSandbox(res.runId, '   ', { sandboxDir: dir, backend })
      assert.equal(emptySearch.totalMatches, 0)
      assert.deepEqual(emptySearch.matches, [])

      // Cross-chunk slice spans lines 39..42 cleanly
      const slice = sliceSandbox(res.runId, 39, 42, { sandboxDir: dir, backend })
      assert.equal(slice.backend, backend)
      assert.equal(slice.lineCount, 4)
      assert.equal(slice.startLine, 39)
      assert.equal(slice.endLine, 42)
      assert.match(slice.lines[0], /^line 0039 /)
      assert.match(slice.lines[3], /^line 0042 /)

      // Clamped slice beyond EOF returns available lines
      const clamped = sliceSandbox(res.runId, 258, 999, { sandboxDir: dir, backend })
      assert.equal(clamped.lineCount, 3)
      assert.equal(clamped.endLine, 260)

      // Missing runId throws ENOENT
      assert.throws(
        () => searchSandbox('missing-run-id', 'foo', { sandboxDir: dir, backend }),
        (err) => err && err.code === 'ENOENT',
      )

      // Stats reflect stored run
      const stats = statsSandbox({ sandboxDir: dir, backend })
      assert.equal(stats.runCount, 1)
      assert.equal(stats.chunkCount, 7)
      assert.equal(stats.totalOutputBytes, res.totalBytes)
      assert.ok(stats.totalStorageBytes > 0)
      assert.equal(stats.runs[0].runId, res.runId)

      // Add a second run with newer timestamp so prune maxRuns=1 keeps only the newest
      const res2 = runSandboxedCommand([process.execPath, '-e', makeLargeLinesScript(85, { needleLine: 55 })], {
        sandboxDir: dir,
        backend,
        now: 2_000_000,
      })
      assert.equal(res2.sandboxed, true)
      assert.notEqual(res.runId, res2.runId)

      const dry = pruneSandbox({ sandboxDir: dir, backend, maxRuns: 1, maxAgeMs: Infinity, dryRun: true })
      assert.equal(dry.dryRun, true)
      assert.equal(dry.prunedCount, 1)
      assert.equal(dry.remainingCount, 1)
      assert.equal(statsSandbox({ sandboxDir: dir, backend }).runCount, 2)

      const pruned = pruneSandbox({ sandboxDir: dir, backend, maxRuns: 1, maxAgeMs: Infinity })
      assert.equal(pruned.dryRun, false)
      assert.equal(pruned.prunedCount, 1)
      assert.equal(pruned.prunedRunIds[0], res.runId)
      assert.equal(statsSandbox({ sandboxDir: dir, backend }).runCount, 1)

      // Prune remaining run via explicit maxTotalBytes=0
      const bytePruned = pruneSandbox({
        sandboxDir: dir,
        backend,
        maxRuns: Infinity,
        maxAgeMs: Infinity,
        maxTotalBytes: 0,
      })
      assert.equal(bytePruned.prunedCount, 1)
      assert.equal(bytePruned.prunedRunIds[0], res2.runId)
      assert.equal(statsSandbox({ sandboxDir: dir, backend }).runCount, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('auto backend falls back cleanly to JSONL when node:sqlite is unavailable or lacks FTS5', () => {
  const missingProbe = detectSqliteSupport({
    sqliteLoader: () => {
      const err = new Error('No such built-in module: node:sqlite')
      err.code = 'ERR_UNKNOWN_BUILTIN_MODULE'
      throw err
    },
  })
  assert.equal(missingProbe.available, false)
  assert.equal(missingProbe.reason, 'ERR_UNKNOWN_BUILTIN_MODULE')

  const fallback = resolveBackend({
    backend: 'auto',
    sqliteLoader: () => {
      const err = new Error('No such built-in module: node:sqlite')
      err.code = 'ERR_UNKNOWN_BUILTIN_MODULE'
      throw err
    },
  })
  assert.equal(fallback.backend, 'jsonl')
  assert.equal(fallback.fallbackReason, 'ERR_UNKNOWN_BUILTIN_MODULE')

  const noFts = resolveBackend({
    backend: 'auto',
    sqliteLoader: () => ({
      DatabaseSync: class FakeDb {
        exec() {
          throw new Error('no such module: fts5')
        }
        close() {}
      },
    }),
  })
  assert.equal(noFts.backend, 'jsonl')
  assert.match(noFts.fallbackReason, /fts5/i)

  const seenWarnings = []
  const origEmit = process.emitWarning
  process.emitWarning = (w, opts) => {
    seenWarnings.push([String(w), opts])
  }
  try {
    const warnProbe = detectSqliteSupport({
      sqliteLoader: () => {
        process.emitWarning('SQLite is an experimental feature and might change at any time', {
          type: 'ExperimentalWarning',
        })
        process.emitWarning('unrelated custom warning', 'DeprecationWarning')
        return {
          DatabaseSync: class FakeDb {
            exec() {}
            prepare() {
              return { run() {}, get: () => ({ score: -1 }) }
            }
            close() {}
          },
        }
      },
    })
    assert.equal(warnProbe.available, true)
    assert.equal(seenWarnings.length, 1)
    assert.equal(seenWarnings[0][0], 'unrelated custom warning')
  } finally {
    process.emitWarning = origEmit
  }
})

test('auto backend reads cross-backend JSONL run even when SQLite is active', () => {
  const dir = makeTempDir('agy-sandbox-cross-')
  try {
    const res = runSandboxedCommand([process.execPath, '-e', makeLargeLinesScript(100, { needleLine: 55 })], {
      sandboxDir: dir,
      backend: 'jsonl',
    })
    assert.equal(res.backend, 'jsonl')
    const found = searchSandbox(res.runId, 'NEEDLE_E0308_ALPHA', { sandboxDir: dir, backend: 'auto' })
    assert.equal(found.backend, 'jsonl')
    assert.equal(found.matches.length, 1)

    const sliced = sliceSandbox(res.runId, 1, 2, { sandboxDir: dir, backend: 'auto' })
    assert.equal(sliced.backend, 'jsonl')
    assert.equal(sliced.lineCount, 2)

    const stats = statsSandbox({ sandboxDir: dir, backend: 'auto' })
    assert.equal(stats.runCount, 1)
    assert.ok(stats.backendsPresent.includes('jsonl'))

    const pruned = pruneSandbox({ sandboxDir: dir, backend: 'auto', maxAgeMs: 0, now: Date.now() + 1000 })
    assert.equal(pruned.prunedCount, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('summary redacts personal home paths and secret tokens and stays under 600 bytes with CJK output', () => {
  const dir = makeTempDir('agy-sandbox-redact-')
  try {
    const fakeHome = ['', 'home', 'alice', 'repo', 'file.js'].join('/')
    const fakeWinHome = ['C:', 'Users', 'alice', 'work', 'app.ts'].join('\\')
    const fakeTok = ['ghp', '1234567890abcdefghij12345'].join('_')
    const redacted = redactText(`path=${fakeHome} win=${fakeWinHome} tok=${fakeTok}`)
    assert.ok(!redacted.includes('alice'))
    assert.ok(!redacted.includes(fakeTok))
    assert.match(redacted, /<HOME>/)
    assert.match(redacted, /\[REDACTED_TOKEN\]/)

    const longCjkScript = `const line = '中文日志路径=${fakeHome} 密钥=${fakeTok} ' + '排错'.repeat(120); process.stdout.write((line + '\\n').repeat(60));`
    const res = runSandboxedCommand([process.execPath, '-e', longCjkScript], {
      sandboxDir: dir,
      backend: 'auto',
    })
    assert.equal(res.sandboxed, true)
    assert.ok(Buffer.byteLength(res.summary, 'utf8') < MAX_SUMMARY_BYTES)
    assert.ok(!res.summary.includes('alice'))
    assert.ok(!res.summary.includes(fakeTok))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rejects invalid cmdArgs, path traversal runId, and symlink sandbox directory', () => {
  const dir = makeTempDir('agy-sandbox-sec-')
  const target = makeTempDir('agy-sandbox-target-')
  const linkDir = path.join(dir, 'sym-sandbox')
  symlinkSync(target, linkDir)
  try {
    assert.throws(() => runSandboxedCommand('echo hello', { sandboxDir: dir }), TypeError)
    assert.throws(() => runSandboxedCommand([], { sandboxDir: dir }), TypeError)
    assert.throws(() => searchSandbox('../escape', 'foo', { sandboxDir: dir }), TypeError)
    assert.throws(() => sliceSandbox('a/b', 1, 5, { sandboxDir: dir }), TypeError)
    assert.throws(
      () =>
        runSandboxedCommand([process.execPath, '-e', `process.stdout.write('x'.repeat(${DEFAULT_THRESHOLD_BYTES}))`], {
          sandboxDir: linkDir,
        }),
      /symlink/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
  }
})

test('CLI emits zero ExperimentalWarning/stderr noise across run, search, slice, stats, prune', () => {
  const dir = makeTempDir('agy-sandbox-cli-')
  try {
    const runProc = spawnSync(
      process.execPath,
      [
        SANDBOX_CLI,
        'run',
        '--dir',
        dir,
        '--json',
        '--',
        process.execPath,
        '-e',
        makeLargeLinesScript(100, { needleLine: 55 }),
      ],
      { encoding: 'utf8' },
    )
    assert.equal(runProc.status, 0, runProc.stderr)
    assert.equal(runProc.stderr, '')
    assert.doesNotMatch(runProc.stderr, /ExperimentalWarning/i)
    const runJson = JSON.parse(runProc.stdout)
    assert.equal(runJson.sandboxed, true)
    assert.ok(runJson.summaryBytes < MAX_SUMMARY_BYTES)

    const searchProc = spawnSync(
      process.execPath,
      [SANDBOX_CLI, 'search', runJson.runId, 'NEEDLE_E0308_ALPHA', '--dir', dir, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(searchProc.status, 0, searchProc.stderr)
    assert.equal(searchProc.stderr, '')
    const searchJson = JSON.parse(searchProc.stdout)
    assert.equal(searchJson.matches.length, 1)

    const sliceProc = spawnSync(
      process.execPath,
      [SANDBOX_CLI, 'slice', runJson.runId, '1', '3', '--dir', dir, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(sliceProc.status, 0, sliceProc.stderr)
    assert.equal(sliceProc.stderr, '')
    const sliceJson = JSON.parse(sliceProc.stdout)
    assert.equal(sliceJson.lineCount, 3)

    const statsProc = spawnSync(
      process.execPath,
      [SANDBOX_CLI, 'stats', '--dir', dir, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(statsProc.status, 0, statsProc.stderr)
    assert.equal(statsProc.stderr, '')
    const statsJson = JSON.parse(statsProc.stdout)
    assert.equal(statsJson.runCount, 1)

    const pruneProc = spawnSync(
      process.execPath,
      [SANDBOX_CLI, 'prune', '--dir', dir, '--max-runs', '0', '--max-age-ms', '0', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(pruneProc.status, 0, pruneProc.stderr)
    assert.equal(pruneProc.stderr, '')
    const pruneJson = JSON.parse(pruneProc.stdout)
    assert.equal(pruneJson.prunedCount, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
