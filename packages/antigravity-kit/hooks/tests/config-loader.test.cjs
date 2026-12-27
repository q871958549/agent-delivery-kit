'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DEFAULT_CONFIG, expandHome, isHookDisabled, loadKitConfig } = require('../lib/config-loader.cjs');

test('expandHome resolves ~/ and bare ~ safely', () => {
  const home = os.homedir();
  assert.equal(expandHome('~'), home);
  assert.equal(expandHome('~/.antigravity-kit/state'), path.join(home, '.antigravity-kit', 'state'));
  assert.equal(expandHome('/tmp/custom'), '/tmp/custom');
});

test('loadKitConfig returns sane defaults when file is missing or malformed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cfg-missing-'));
  const missing = loadKitConfig({ configPath: path.join(dir, 'nope.json') });
  assert.equal(missing.profile, 'personal');
  assert.equal(missing.externalOffload.enabled, false);
  assert.equal(missing.contextThresholds.offloadTokens, DEFAULT_CONFIG.contextThresholds.offloadTokens);

  const corruptPath = path.join(dir, 'bad.json');
  fs.writeFileSync(corruptPath, '{not-valid-json', 'utf8');
  const corrupt = loadKitConfig({ configPath: corruptPath });
  assert.equal(corrupt.profile, 'personal');
  assert.equal(corrupt.mcpCircuitBreaker.cooldownMinutes, 30);
});

test('loadKitConfig merges user overrides and expands home paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cfg-override-'));
  const cfgPath = path.join(dir, 'local.env.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      profile: 'enterprise',
      stateDir: '~/custom-state',
      externalOffload: {
        enabled: true,
        researchTool: 'custom_research',
        batchTool: 'custom_batch',
      },
      secretGuard: {
        extraPatterns: ['private-corp-secrets.json'],
      },
      contextThresholds: {
        offloadTokens: 180000,
      },
    }),
    'utf8'
  );

  const loaded = loadKitConfig({ configPath: cfgPath });
  assert.equal(loaded.profile, 'enterprise');
  assert.equal(loaded.stateDir, path.join(os.homedir(), 'custom-state'));
  assert.equal(loaded.externalOffload.enabled, true);
  assert.equal(loaded.externalOffload.researchTool, 'custom_research');
  assert.deepEqual(loaded.secretGuard.extraPatterns, ['private-corp-secrets.json']);
  assert.equal(loaded.contextThresholds.offloadTokens, 180000);
  assert.equal(loaded.contextThresholds.stepDepthInterval, 400);
  assert.deepEqual(loaded.disabledHooks, []);
  assert.deepEqual(loaded.commandSlimming, { enabled: false, maxLines: 80, maxBytes: 6144 });
  assert.deepEqual(loaded.quotaControl, {
    watermarkPath: '',
    creditLedgerPath: '',
    elevatedReadThreshold: 4,
    elevatedBurstThreshold: 5,
    elevatedSearchThreshold: 3,
    creditFallbackThresholdUsd: 95,
  });
});

test('quotaControl merges overrides and expands home paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cfg-quota-'));
  const cfgPath = path.join(dir, 'local.env.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      quotaControl: {
        watermarkPath: '~/runtime/watermark.json',
        creditLedgerPath: '~/runtime/credit.json',
        elevatedReadThreshold: 3,
        elevatedBurstThreshold: 4,
        elevatedSearchThreshold: 2,
        creditFallbackThresholdUsd: 80,
      },
    }),
    'utf8'
  );

  const loaded = loadKitConfig({ configPath: cfgPath });
  assert.equal(loaded.quotaControl.watermarkPath, path.join(os.homedir(), 'runtime', 'watermark.json'));
  assert.equal(loaded.quotaControl.creditLedgerPath, path.join(os.homedir(), 'runtime', 'credit.json'));
  assert.equal(loaded.quotaControl.elevatedReadThreshold, 3);
  assert.equal(loaded.quotaControl.elevatedBurstThreshold, 4);
  assert.equal(loaded.quotaControl.elevatedSearchThreshold, 2);
  assert.equal(loaded.quotaControl.creditFallbackThresholdUsd, 80);
});

test('disabledHooks normalization, isHookDisabled, and commandSlimming overrides work cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cfg-hooks-'));
  const cfgPath = path.join(dir, 'local.env.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      disabledHooks: [' Habit-Coach:Context-Guard ', 'pre-command-bloat-guard', 'PRE-COMMAND-BLOAT-GUARD', ''],
      commandSlimming: {
        enabled: true,
        maxLines: 50,
        maxBytes: 4096,
      },
    }),
    'utf8'
  );

  const loaded = loadKitConfig({ configPath: cfgPath });
  assert.deepEqual(loaded.disabledHooks, ['habit-coach:context-guard', 'pre-command-bloat-guard']);
  assert.equal(isHookDisabled(loaded, 'HABIT-COACH:CONTEXT-GUARD'), true);
  assert.equal(isHookDisabled(loaded, 'pre-command-bloat-guard'), true);
  assert.equal(isHookDisabled(loaded, 'habit-coach'), false);
  assert.deepEqual(loaded.commandSlimming, { enabled: true, maxLines: 50, maxBytes: 4096 });
});
