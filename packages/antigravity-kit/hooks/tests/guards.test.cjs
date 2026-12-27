'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Hook tests must not inherit the developer's live thresholds or disabled hooks.
process.env.ANTIGRAVITY_KIT_CONFIG = path.resolve(__dirname, '../../config/local.env.example.json');

const { evaluateSubagentModelGuard } = require('../pre-subagent-model-guard.cjs');
const { evaluateReadFloodGuard } = require('../pre-read-flood-guard.cjs');
const { evaluateCommandBloatGuard, isUnboundedDumpCommand } = require('../pre-command-bloat-guard.cjs');
const { evaluatePreMcpCall, evaluatePostMcpCall } = require('../mcp-circuit-breaker.cjs');
const { evaluateCommand } = require('../guard-secrets.cjs');

const KIT_ROOT = path.resolve(__dirname, '../..');

test('hooks.json references existing hook scripts cleanly', () => {
  const hooksCfg = JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'hooks.json'), 'utf8'));
  const cmds = [];
  for (const group of Object.values(hooksCfg)) {
    for (const phaseEntries of Object.values(group)) {
      for (const entry of phaseEntries) {
        for (const h of entry.hooks || []) {
          cmds.push(h.command);
        }
      }
    }
  }
  assert.ok(cmds.length >= 6);
  for (const cmd of cmds) {
    const match = cmd.match(/^node\s+\.\/(hooks\/[^\s]+\.cjs)/);
    assert.ok(match, `Expected relative node hook command, got: ${cmd}`);
    assert.ok(fs.existsSync(path.join(KIT_ROOT, match[1])), `Missing hook target: ${match[1]}`);
  }
});

test('pre-subagent-model-guard enforces flash/flash_lite downgrade and [allow-pro] opt-in', () => {
  const omit = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'find files' } } },
    { telemetryFile: '', configOverride: { externalOffload: { enabled: false } } }
  );
  assert.equal(omit.decision, 'deny');
  assert.match(omit.reason, /Model: "flash"/);

  const allowFlash = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash', Prompt: 'find files' } } },
    { telemetryFile: '' }
  );
  assert.equal(allowFlash.decision, 'allow');

  const proBlocked = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'pro', Prompt: 'solve bug' } } },
    { telemetryFile: '' }
  );
  assert.equal(proBlocked.decision, 'deny');

  const proAllowed = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'pro', Prompt: '[allow-pro] solve hard race' } } },
    { telemetryFile: '' }
  );
  assert.equal(proAllowed.decision, 'allow');
});

test('pre-read-flood-guard triggers once at >=150k burst then allows retry immediately', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-read-flood-'));
  const st = path.join(dir, 'read-flood.json');
  const base = 5_000_000;
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(
      evaluateReadFloodGuard(
        { conversationId: 'rf-1', toolCall: { name: 'read_file', args: { Path: `f${i}.ts` } } },
        { statePath: st, activeTokensOverride: 165000, nowMs: base + i * 1000 }
      ),
      { decision: 'allow' }
    );
  }
  const sixth = evaluateReadFloodGuard(
    { conversationId: 'rf-1', toolCall: { name: 'read_file', args: { Path: 'f5.ts' } } },
    { statePath: st, activeTokensOverride: 165000, nowMs: base + 5000 }
  );
  assert.equal(sixth.decision, 'deny');
  assert.deepEqual(
    evaluateReadFloodGuard(
      { conversationId: 'rf-1', toolCall: { name: 'read_file', args: { Path: 'f5.ts' } } },
      { statePath: st, activeTokensOverride: 165000, nowMs: base + 6000 }
    ),
    { decision: 'allow' }
  );
});

test('pre-command-bloat-guard catches unbounded dumps and burst retries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cmd-bloat-'));
  const sp = path.join(dir, 'cmd-bloat.json');

  assert.equal(isUnboundedDumpCommand('cat app.log'), true);
  assert.equal(isUnboundedDumpCommand('git diff --stat'), false);

  const dumpDeny = evaluateCommandBloatGuard(
    { conversationId: 'cmd-1', toolCall: { name: 'run_command', args: { CommandLine: 'git log origin/main' } } },
    { activeTokensOverride: 110000, nowMs: 1_000_000, statePath: sp }
  );
  assert.equal(dumpDeny.decision, 'deny');

  const dumpRetry = evaluateCommandBloatGuard(
    { conversationId: 'cmd-1', toolCall: { name: 'run_command', args: { CommandLine: 'git log origin/main' } } },
    { activeTokensOverride: 110000, nowMs: 1_005_000, statePath: sp }
  );
  assert.equal(dumpRetry.decision, 'allow');
});

test('mcp-circuit-breaker trips on timeout and blocks missing workingDirectory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-breaker-'));
  const sp = path.join(dir, 'breaker.json');

  const badDir = evaluatePreMcpCall(
    {
      conversationId: 'c1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'demo-mcp', ToolName: 'run', Arguments: { workingDirectory: '/does/not/exist/12345' } },
      },
    },
    { statePath: sp, existsSync: () => false }
  );
  assert.equal(badDir.decision, 'deny');

  evaluatePostMcpCall(
    {
      conversationId: 'c1',
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'demo-mcp', ToolName: 'search', Arguments: {} } },
      error: 'mcp_deadline_exceeded: timeout after 60s',
    },
    { statePath: sp, nowMs: 1_000_000 }
  );

  const tripped = evaluatePreMcpCall(
    {
      conversationId: 'c1',
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'demo-mcp', ToolName: 'search', Arguments: {} } },
    },
    { statePath: sp, nowMs: 1_060_000, existsSync: () => true }
  );
  assert.equal(tripped.decision, 'deny');
  assert.match(tripped.reason, /熔断冷却期/);
});

test('guard-secrets blocks .env.prod and custom extraPatterns while allowing .example and git diff', () => {
  assert.equal(evaluateCommand('git add .env.prod'), '.env.prod');
  assert.equal(evaluateCommand('git add .env.prod.example'), null);
  assert.equal(evaluateCommand('git diff .env.prod'), null);
  assert.equal(
    evaluateCommand('git commit -m "oops" private-corp.json', { extraPatterns: ['private-corp.json'] }),
    'private-corp.json'
  );
});

test('CLI stdin fail-open smoke checks pass for all hooks', () => {
  const scripts = [
    ['hooks/habit-coach.cjs'],
    ['hooks/pre-subagent-model-guard.cjs'],
    ['hooks/pre-read-flood-guard.cjs'],
    ['hooks/pre-command-bloat-guard.cjs'],
    ['hooks/mcp-circuit-breaker.cjs', '--phase', 'pre'],
    ['hooks/mcp-circuit-breaker.cjs', '--phase', 'post'],
    ['hooks/guard-secrets.cjs'],
  ];
  for (const args of scripts) {
    const out = execFileSync(process.execPath, args, {
      cwd: KIT_ROOT,
      input: '{invalid json',
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    assert.ok(parsed && typeof parsed === 'object');
  }
});

test('disabledHooks bypasses all 5 PreToolUse/PostToolUse guards cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-disabled-guards-'));
  const sp = path.join(dir, 'state.json');

  assert.deepEqual(
    evaluateSubagentModelGuard(
      { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'scan' } } },
      { telemetryFile: '', configOverride: { disabledHooks: ['pre-subagent-model-guard'] } }
    ),
    { decision: 'allow' }
  );

  for (let i = 0; i < 6; i++) {
    assert.deepEqual(
      evaluateReadFloodGuard(
        { conversationId: 'rf-disabled', toolCall: { name: 'read_file', args: { Path: `f${i}.ts` } } },
        {
          statePath: sp,
          activeTokensOverride: 180000,
          nowMs: 1_000_000 + i * 100,
          configOverride: { disabledHooks: ['pre-read-flood-guard'] },
        }
      ),
      { decision: 'allow' }
    );
  }

  assert.deepEqual(
    evaluateCommandBloatGuard(
      { conversationId: 'cmd-disabled', toolCall: { name: 'run_command', args: { CommandLine: 'git diff' } } },
      {
        statePath: sp,
        activeTokensOverride: 150000,
        nowMs: 2_000_000,
        configOverride: { disabledHooks: ['pre-command-bloat-guard'] },
      }
    ),
    { decision: 'allow' }
  );

  const breakerState = path.join(dir, 'breaker.json');
  assert.deepEqual(
    evaluatePostMcpCall(
      {
        conversationId: 'c-disabled',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'demo-mcp', ToolName: 'search', Arguments: {} } },
        error: 'mcp_deadline_exceeded',
      },
      { statePath: breakerState, nowMs: 1_000_000, configOverride: { disabledHooks: ['mcp-circuit-breaker'] } }
    ),
    {}
  );
  assert.equal(fs.existsSync(breakerState), false);
  assert.deepEqual(
    evaluatePreMcpCall(
      {
        conversationId: 'c-disabled',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'demo-mcp', ToolName: 'run', Arguments: { workingDirectory: '/missing/dir' } },
        },
      },
      {
        statePath: breakerState,
        existsSync: () => false,
        configOverride: { disabledHooks: ['mcp-circuit-breaker'] },
      }
    ),
    { decision: 'allow' }
  );

  assert.equal(
    evaluateCommand('git add .env.prod', { configOverride: { disabledHooks: ['guard-secrets'] } }),
    null
  );
});

test('pre-command-bloat-guard auto-wraps simple unbounded dumps when commandSlimming.enabled=true', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cmd-slim-'));
  const sp = path.join(dir, 'cmd-slim.json');
  const slimRes = evaluateCommandBloatGuard(
    { conversationId: 'cmd-slim-1', toolCall: { name: 'run_command', args: { CommandLine: 'git log origin/main' } } },
    {
      statePath: sp,
      activeTokensOverride: 120000,
      nowMs: 1_000_000,
      configOverride: { commandSlimming: { enabled: true, maxLines: 55, maxBytes: 4096 } },
    }
  );
  assert.equal(slimRes.decision, 'allow');
  assert.ok(slimRes.overwrite && typeof slimRes.overwrite.CommandLine === 'string');
  assert.match(slimRes.overwrite.CommandLine, /slim-run\.cjs/);
  assert.match(slimRes.overwrite.CommandLine, /--max-lines 55 --max-bytes 4096 -- git log origin\/main$/);
});

test('Wave 11 钩子安全回归：guard-secrets/mcp-circuit-breaker/read-flood/cmd-bloat/subagent-guard 边界加固', () => {
  // guard-secrets: git global flags, quoted subcommand, stage/update-index, suffix bypasses, case-insensitivity, extraPatterns filtering
  assert.equal(evaluateCommand('git -C repo add .env.prod'), '.env.prod');
  assert.equal(evaluateCommand('git -c core.autocrlf=false "add" .env.production'), '.env.production');
  assert.equal(evaluateCommand('git stage server.pem.example.bak'), '.pem');
  assert.equal(evaluateCommand('git add .env.prod.example.local'), '.env.prod');
  assert.equal(evaluateCommand('git add .ENV.PRODUCTION.example'), null);
  assert.equal(evaluateCommand('git add server.pem.example'), null);
  assert.equal(evaluateCommand('git add ID_RSA'), 'id_rsa');
  assert.equal(evaluateCommand('git add docker\\certs\\app.crt'), 'docker/certs/');
  assert.equal(evaluateCommand('git add README.md', { extraPatterns: [null, '   ', ''] }), null);

  // pre-subagent-model-guard: BOM stdin, stringified args, quoted [allow-pro] ignored
  const quotedTag = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'pro', Prompt: 'Audit rule for `[allow-pro]` tag' } } },
    { telemetryFile: '' }
  );
  assert.equal(quotedTag.decision, 'deny');
  const bomOut = execFileSync(
    process.execPath,
    [path.join(KIT_ROOT, 'hooks/pre-subagent-model-guard.cjs')],
    {
      input: `\uFEFF${JSON.stringify({ toolCall: { name: 'INVOKE_SUBAGENT', arguments: JSON.stringify({ TypeName: 'research' }) } })}`,
      encoding: 'utf8',
    }
  );
  assert.equal(JSON.parse(bomOut).decision, 'deny');

  // mcp-circuit-breaker: --phase=post never outputs decision, empty/non-transport errors do not trip breaker, invalid Arguments denied
  const postOut = execFileSync(
    process.execPath,
    [path.join(KIT_ROOT, 'hooks/mcp-circuit-breaker.cjs'), '--phase=post'],
    {
      input: JSON.stringify({ conversationId: 'p1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 's1', ToolName: 't1' } }, error: 'invalid param repoRoot' }),
      encoding: 'utf8',
    }
  );
  assert.deepEqual(JSON.parse(postOut), {});

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w11-hooks-'));
  try {
    const breakerState = path.join(tmpDir, 'breaker.json');
    evaluatePostMcpCall(
      { conversationId: 'b1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'srv', ToolName: 't' } }, error: {} },
      { statePath: breakerState, nowMs: 1000 }
    );
    evaluatePostMcpCall(
      { conversationId: 'b1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'srv', ToolName: 't' } }, error: 'invalid param repoRoot' },
      { statePath: breakerState, nowMs: 1000 }
    );
    assert.equal(fs.existsSync(breakerState), false);

    // Empty toolResponse string must not mask toolOutput timedOut.
    evaluatePostMcpCall(
      {
        conversationId: 'b2',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'srv', ToolName: 't' } },
        toolResponse: '',
        toolOutput: { timedOut: true },
      },
      { statePath: breakerState, nowMs: 1000 }
    );
    assert.equal(
      evaluatePreMcpCall(
        { conversationId: 'b2', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'srv', ToolName: 't' } } },
        { statePath: breakerState, nowMs: 2000 }
      ).decision,
      'deny'
    );

    // Invalid JSON Arguments must deny instead of bypassing workingDirectory check.
    assert.equal(
      evaluatePreMcpCall(
        { conversationId: 'b3', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'srv', ToolName: 't', Arguments: '{bad' } } },
        { statePath: breakerState, nowMs: 2000 }
      ).decision,
      'deny'
    );

    // Regular file as workingDirectory must deny.
    const plainFile = path.join(tmpDir, 'plain.txt');
    fs.writeFileSync(plainFile, 'x', 'utf8');
    assert.equal(
      evaluatePreMcpCall(
        { conversationId: 'b4', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'srv', ToolName: 't', Arguments: { workingDirectory: plainFile } } } },
        { statePath: breakerState, nowMs: 2000 }
      ).decision,
      'deny'
    );

    // pre-command-bloat-guard: cat -n, 2>&1, quoted -> still unbounded; command key preserved on overwrite; negative threshold ignored
    assert.equal(isUnboundedDumpCommand('cat -n big.log'), true);
    assert.equal(isUnboundedDumpCommand('cat big.log 2>&1'), true);
    assert.equal(isUnboundedDumpCommand('git log --format="a->b"'), true);
    const cmdState = path.join(tmpDir, 'cmd.json');
    const slimLower = evaluateCommandBloatGuard(
      { conversationId: 'c-lower', toolCall: { name: 'run_command', args: { command: 'git log origin/main' } } },
      { statePath: cmdState, activeTokensOverride: 120000, nowMs: 1000, configOverride: { commandSlimming: { enabled: true }, contextThresholds: { cmdDumpTokens: -1 } } }
    );
    assert.equal(slimLower.decision, 'allow');
    assert.ok(slimLower.overwrite && typeof slimLower.overwrite.command === 'string');

    // pre-read-flood-guard: StartLine-only and relative Path resolved against event.cwd
    const bigFile = path.join(tmpDir, 'big.log');
    fs.writeFileSync(bigFile, 'x'.repeat(45000), 'utf8');
    const rfState = path.join(tmpDir, 'rf.json');
    const partialRange = evaluateReadFloodGuard(
      { conversationId: 'rf-rel', cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'big.log', StartLine: 1 } } },
      { statePath: rfState, activeTokensOverride: 120000, nowMs: 1_000_000 }
    );
    assert.equal(partialRange.decision, 'deny');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
