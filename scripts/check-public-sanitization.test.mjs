import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { scanRepository } from './check-public-sanitization.mjs';

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'adk-sanitize-test-'));
}

test('passes cleanly on sanitized public documentation and code', () => {
  const dir = mkTmp();
  try {
    fs.writeFileSync(
      path.join(dir, 'README.md'),
      '# Sample Package\nRuns against https://git.example.com and C:\\Users\\developer\\repo (198.51.100.10).\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'index.mjs'),
      'export const apiBase = "https://github.com/example/demo";\n',
      'utf8'
    );
    const res = scanRepository(dir, { extraRulesFile: path.join(dir, 'no-extra.json') });
    assert.equal(res.ok, true);
    assert.equal(res.findings.length, 0);
    assert.equal(res.scannedFiles, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detects private RFC1918 IP, personal user home path, credential literal, and local extra rules', () => {
  const dir = mkTmp();
  try {
    const extraPath = path.join(dir, 'local-rules.json');
    fs.writeFileSync(
      extraPath,
      JSON.stringify({
        rules: [
          {
            id: 'custom-internal-domain',
            pattern: 'acme-internal\\.local',
            description: 'Custom internal domain rule',
          },
        ],
      }),
      'utf8'
    );

    const fakeTok = ['ghp', '1234567890abcdefghij12345'].join('_');
    const fakeIp = ['10', '240', '12', '34'].join('.');
    const fakePath = ['C:', 'Users', 'alice', 'work', 'app'].join('\\');
    fs.writeFileSync(
      path.join(dir, 'leak.md'),
      `url=https://git.acme-internal.local/org/repo\npath=${fakePath}\nip=${fakeIp}\ntok=${fakeTok}\n`,
      'utf8'
    );

    const res = scanRepository(dir, { extraRulesFile: extraPath });
    assert.equal(res.ok, false);
    assert.equal(res.extraRulesLoaded, 1);
    const ids = new Set(res.findings.map((f) => f.ruleId));
    assert.ok(ids.has('private-rfc1918-ipv4'));
    assert.ok(ids.has('local-user-home-path'));
    assert.ok(ids.has('credential-or-private-key'));
    assert.ok(ids.has('custom-internal-domain'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
