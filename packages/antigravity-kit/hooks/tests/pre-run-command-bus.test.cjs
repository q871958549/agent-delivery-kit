'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ANTIGRAVITY_KIT_CONFIG = path.resolve(__dirname, '../../config/local.env.example.json');

const { evaluateRunCommandBus } = require('../pre-run-command-bus.cjs');

const KIT_ROOT = path.resolve(__dirname, '../..');
const BUS_SCRIPT = path.join(KIT_ROOT, 'hooks/pre-run-command-bus.cjs');

test('pre-run-command-bus allows safe commands and ignores non-run_command events', () => {
  const safeRes = evaluateRunCommandBus(
    { conversationId: 'bus-safe', toolCall: { name: 'run_command', args: { CommandLine: 'git status -sb' } } },
    { activeTokensOverride: 150000, statePath: '' }
  );
  assert.deepEqual(safeRes, { decision: 'allow' });

  const otherTool = evaluateRunCommandBus(
    { conversationId: 'bus-other', toolCall: { name: 'read_file', args: { Path: 'README.md' } } }
  );
  assert.deepEqual(otherTool, { decision: 'allow' });
});

test('pre-run-command-bus short-circuits deny, force_ask, and ask from guard-secrets verbatim', () => {
  let bloatCalled = false;
  const spyBloat = () => {
    bloatCalled = true;
    return { decision: 'allow' };
  };

  const denyRes = evaluateRunCommandBus(
    { conversationId: 'bus-deny', toolCall: { name: 'run_command', args: { CommandLine: 'git add .env.prod' } } },
    { evaluateCommandBloatGuard: spyBloat }
  );
  assert.equal(denyRes.decision, 'deny');
  assert.match(denyRes.reason, /\.env\.prod/);
  assert.equal(bloatCalled, false);

  const configAskRes = evaluateRunCommandBus(
    {
      conversationId: 'bus-config-ask',
      toolCall: { name: 'run_command', args: { CommandLine: 'rm ~/.config/antigravity-kit/local.env.json' } },
    },
    { evaluateCommandBloatGuard: spyBloat }
  );
  assert.equal(configAskRes.decision, 'ask');
  assert.match(configAskRes.reason, /local\.env\.json/);
  assert.equal(bloatCalled, false);

  const forceAskRes = evaluateRunCommandBus(
    {
      conversationId: 'bus-force-ask',
      toolCall: { name: 'run_command', args: { CommandLine: 'echo system-critical' } },
    },
    {
      evaluateSecretHook: () => ({ decision: 'force_ask', reason: 'confirm critical action' }),
      evaluateCommandBloatGuard: spyBloat,
    }
  );
  assert.deepEqual(forceAskRes, { decision: 'force_ask', reason: 'confirm critical action' });
  assert.equal(bloatCalled, false);

  const askRes = evaluateRunCommandBus(
    {
      conversationId: 'bus-ask',
      toolCall: { name: 'run_command', args: { CommandLine: 'echo custom' } },
    },
    {
      evaluateSecretHook: () => ({ decision: 'ask', reason: 'confirm custom action' }),
      evaluateCommandBloatGuard: spyBloat,
    }
  );
  assert.deepEqual(askRes, { decision: 'ask', reason: 'confirm custom action' });
  assert.equal(bloatCalled, false);
});

test('pre-run-command-bus rewrites bare git log and wraps dumps with slim-run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bus-'));
  try {
    const sp1 = path.join(dir, 'state1.json');
    const gitLogRes = evaluateRunCommandBus(
      { conversationId: 'bus-log', toolCall: { name: 'run_command', args: { CommandLine: 'git log' } } },
      { activeTokensOverride: 110000, nowMs: 1_000_000, statePath: sp1 }
    );
    assert.deepEqual(gitLogRes, { decision: 'allow', overwrite: { CommandLine: 'git log -n 30 --oneline' } });

    const sp2 = path.join(dir, 'state2.json');
    const slimRes = evaluateRunCommandBus(
      { conversationId: 'bus-slim', toolCall: { name: 'run_command', args: { CommandLine: 'git log origin/main' } } },
      {
        activeTokensOverride: 120000,
        nowMs: 1_000_000,
        statePath: sp2,
        configOverride: { commandSlimming: { enabled: true, maxLines: 40, maxBytes: 4096 } },
      }
    );
    assert.equal(slimRes.decision, 'allow');
    assert.ok(slimRes.overwrite && typeof slimRes.overwrite.CommandLine === 'string');
    assert.match(slimRes.overwrite.CommandLine, /slim-run\.cjs/);
    assert.match(slimRes.overwrite.CommandLine, /--max-lines 40 --max-bytes 4096 -- git log origin\/main$/);

    // Overwrite produced by an earlier step is shallow-merged and forwarded to bloat guard
    const sp3 = path.join(dir, 'state3.json');
    const chainedRes = evaluateRunCommandBus(
      { conversationId: 'bus-chain', toolCall: { name: 'run_command', args: { CommandLine: 'echo placeholder' } } },
      {
        activeTokensOverride: 110000,
        nowMs: 1_000_000,
        statePath: sp3,
        evaluateSecretHook: () => ({ decision: 'allow', overwrite: { CommandLine: 'git log', WaitMsBeforeAsync: 5000 } }),
      }
    );
    assert.deepEqual(chainedRes, {
      decision: 'allow',
      overwrite: { CommandLine: 'git log -n 30 --oneline', WaitMsBeforeAsync: 5000 },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-run-command-bus is fail-open on unexpected exceptions and works via CLI stdin/stdout', () => {
  const errRes = evaluateRunCommandBus(
    { conversationId: 'bus-err', toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } } },
    {
      evaluateSecretHook: () => {
        throw new Error('simulated failure');
      },
    }
  );
  assert.deepEqual(errRes, { decision: 'allow' });

  const allowCli = execFileSync(process.execPath, [BUS_SCRIPT], {
    cwd: KIT_ROOT,
    input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(allowCli), { decision: 'allow' });

  const denyCli = execFileSync(process.execPath, [BUS_SCRIPT], {
    cwd: KIT_ROOT,
    input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'cat .env.production' } } }),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(denyCli).decision, 'deny');

  const askCli = execFileSync(process.execPath, [BUS_SCRIPT], {
    cwd: KIT_ROOT,
    input: JSON.stringify({
      toolCall: { name: 'run_command', args: { CommandLine: 'rm ~/.gemini/config/plugins/antigravity-kit/hooks.json' } },
    }),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(askCli).decision, 'ask');

  const badJsonCli = execFileSync(process.execPath, [BUS_SCRIPT], {
    cwd: KIT_ROOT,
    input: '{invalid json',
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(badJsonCli), { decision: 'allow' });
});
