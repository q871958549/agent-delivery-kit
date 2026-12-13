'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Hook tests must not inherit the developer's live thresholds or disabled hooks.
process.env.ANTIGRAVITY_KIT_CONFIG = path.resolve(__dirname, '../../config/local.env.example.json');

const { stripAnsi, collapseSpamLines, buildSlimDigest } = require('../slim-run.cjs');

const SLIM_SCRIPT = path.resolve(__dirname, '../slim-run.cjs');

test('stripAnsi and collapseSpamLines clean ANSI codes, bare SGR resets, and repeated spam', () => {
  const cleaned = stripAnsi('\x1b[33m[WARN]\x1b[0m empty[0m [32m[OK][0m [2ms]');
  assert.equal(cleaned, '[WARN] empty [OK] [2ms]');

  const collapsed = collapseSpamLines([
    '12:00:01 [WARN] empty',
    '12:00:02 [WARN] empty',
    '12:00:03 [ERROR] fatal boom',
    '12:00:04 [WARN] empty',
  ]);
  assert.equal(collapsed.collapsedDupes, 2);
  assert.deepEqual(collapsed.lines, [
    '12:00:01 [WARN] empty (×3)',
    '12:00:03 [ERROR] fatal boom',
  ]);
});

test('slim-run passes short output verbatim and preserves exit codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-slim-short-'));
  const ok = spawnSync(
    process.execPath,
    [SLIM_SCRIPT, '--log-dir', dir, '--', process.execPath, '-e', "console.log('short ok');"],
    { encoding: 'utf8' }
  );
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), 'short ok');
  assert.equal(fs.readdirSync(dir).length, 0);

  const fail = spawnSync(
    process.execPath,
    [SLIM_SCRIPT, '--log-dir', dir, '--', process.execPath, '-e', "console.error('short fail'); process.exit(7);"],
    { encoding: 'utf8' }
  );
  assert.equal(fail.status, 7);
  assert.equal(fail.stdout.trim(), 'short fail');
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('slim-run archives verbose noisy output, emits compact digest, and preserves non-zero exit code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-slim-long-'));
  const res = spawnSync(
    process.execPath,
    [
      SLIM_SCRIPT,
      '--max-lines',
      '10',
      '--log-dir',
      dir,
      '--label',
      'unit-noise',
      '--',
      process.execPath,
      '-e',
      "for (let i = 0; i < 40; i++) console.log('12:00:0' + (i % 10) + ' noise[0m'); console.error('\\x1b[31mERROR: real failure\\x1b[0m'); process.exit(3);",
    ],
    { encoding: 'utf8' }
  );

  assert.equal(res.status, 3);
  assert.match(res.stdout, /^\[slim-run\] 完整输出已归档:/);
  assert.match(res.stdout, /rc=3/);
  assert.match(res.stdout, /ERROR: real failure/);

  const archived = fs.readdirSync(dir).filter((f) => f.endsWith('.log'));
  assert.equal(archived.length, 1);
  const rawArchived = fs.readFileSync(path.join(dir, archived[0]), 'utf8');
  assert.match(rawArchived, /noise\[0m/);
  assert.match(rawArchived, /ERROR: real failure/);

  const digestOnly = buildSlimDigest('line1\nERROR: boom\nERROR: boom\n', {
    rc: 1,
    cmd: 'demo test',
    archivePath: '/tmp/demo.log',
  });
  assert.match(digestOnly, /dup_collapsed=1/);
  assert.match(digestOnly, /ERROR: boom \(×2\)/);
});
