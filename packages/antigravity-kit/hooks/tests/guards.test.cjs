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
const {
  evaluateCommandBloatGuard,
  isUnboundedDumpCommand,
  tryBuildAutoBoundedCommand,
} = require('../pre-command-bloat-guard.cjs');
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

test('pre-subagent-model-guard silently downgrades omit/inherit, guards swarm, and enforces [allow-pro]', () => {
  const omit = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'find files' } } },
    { telemetryFile: '', configOverride: { externalOffload: { enabled: false } } }
  );
  assert.deepEqual(omit, { decision: 'allow', overwrite: { Model: 'flash' } });

  const omitStructured = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: '请批量清单枚举并提取字段' } } },
    { telemetryFile: '', configOverride: { externalOffload: { enabled: false } } }
  );
  assert.deepEqual(omitStructured, { decision: 'allow', overwrite: { Model: 'flash_lite' } });

  const inheritGeneral = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: 'edit file' } } },
    { telemetryFile: '' }
  );
  assert.deepEqual(inheritGeneral, { decision: 'allow', overwrite: { Model: 'flash' } });

  const allowInherit = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: '[allow-inherit] keep' } } },
    { telemetryFile: '' }
  );
  assert.deepEqual(allowInherit, { decision: 'allow' });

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

  const swarmOmit = evaluateSubagentModelGuard(
    { toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-1', brief: 'check module' } } },
    { telemetryFile: '' }
  );
  assert.deepEqual(swarmOmit, { decision: 'allow' });

  const swarmInheritAlias = evaluateSubagentModelGuard(
    { toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-2', model: 'inherit', brief: 'check module' } } },
    { telemetryFile: '' }
  );
  assert.deepEqual(swarmInheritAlias, { decision: 'allow', overwrite: { model: '' } });

  const swarmFlashAlias = evaluateSubagentModelGuard(
    { toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-3', model: 'flash', brief: 'check module' } } },
    { telemetryFile: '' }
  );
  assert.deepEqual(swarmFlashAlias, { decision: 'allow', overwrite: { model: '' } });

  const swarmProBlocked = evaluateSubagentModelGuard(
    { toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-1', model: 'pro', brief: 'check module' } } },
    { telemetryFile: '' }
  );
  assert.equal(swarmProBlocked.decision, 'deny');

  const swarmProAllowed = evaluateSubagentModelGuard(
    { toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-1', model: 'pro', brief: '[allow-pro] deep design' } } },
    { telemetryFile: '' }
  );
  assert.equal(swarmProAllowed.decision, 'allow');

  const swarmStatus = evaluateSubagentModelGuard(
    { toolCall: { name: 'swarm', args: { action: 'status' } } },
    { telemetryFile: '' }
  );
  assert.equal(swarmStatus.decision, 'allow');

  const frontierNeon = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'Gemini Neon (High)', Prompt: 'find files' } } },
    { telemetryFile: '', configOverride: { externalOffload: { enabled: false } } }
  );
  assert.deepEqual(frontierNeon, { decision: 'allow', overwrite: { Model: 'flash' } });

  const frontierOrchestrator = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'Orchestrator (Carbon)', Prompt: 'fix' } } },
    { telemetryFile: '' }
  );
  assert.deepEqual(frontierOrchestrator, { decision: 'allow', overwrite: { Model: 'flash' } });

  const frontierOverride = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'Gemini Carbon (High)', Prompt: '[allow-pro] deep trace' } } },
    { telemetryFile: '', configOverride: { externalOffload: { enabled: false } } }
  );
  assert.equal(frontierOverride.decision, 'allow');
  assert.equal(frontierOverride.overwrite, undefined);

  const hydrogenAllow = evaluateSubagentModelGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'Gemini Hydrogen (Medium)', Prompt: 'find files' } } },
    { telemetryFile: '', configOverride: { externalOffload: { enabled: false } } }
  );
  assert.equal(hydrogenAllow.decision, 'allow');
  assert.equal(hydrogenAllow.overwrite, undefined);
});

test('pre-subagent-model-guard optional watermark + credit ledger offload nudge respects providerDepleted and cooldown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-subagent-offload-'));
  const wmPath = path.join(dir, 'watermark.json');
  const ledgerPath = path.join(dir, 'credit-ledger.json');
  const nudgePath = path.join(dir, 'nudge-state.json');

  const now = new Date();
  const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  fs.writeFileSync(wmPath, JSON.stringify({ watermarkLevel: 'elevated' }), 'utf8');
  fs.writeFileSync(
    ledgerPath,
    JSON.stringify({
      pools: {
        [monthKey]: {
          monthly_credit: { usedUsd: 10, manualOffsetUsd: 5, providerDepleted: false },
        },
      },
    }),
    'utf8'
  );

  const cfgOverride = {
    externalOffload: { enabled: true, researchTool: 'ext_research', batchTool: 'ext_batch' },
    quotaControl: { watermarkPath: wmPath, creditLedgerPath: ledgerPath, creditFallbackThresholdUsd: 95 },
  };

  const firstNudge = evaluateSubagentModelGuard(
    {
      conversationId: 'conv-offload-1',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash', Prompt: 'scan logs' } },
    },
    { telemetryFile: '', nudgeStatePath: nudgePath, nowMs: now.getTime(), configOverride: cfgOverride }
  );
  assert.equal(firstNudge.decision, 'deny');
  assert.match(firstNudge.reason, /ext_research/);

  const retryAllow = evaluateSubagentModelGuard(
    {
      conversationId: 'conv-offload-1',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash', Prompt: 'scan logs' } },
    },
    { telemetryFile: '', nudgeStatePath: nudgePath, nowMs: now.getTime() + 5000, configOverride: cfgOverride }
  );
  assert.equal(retryAllow.decision, 'allow');

  fs.writeFileSync(
    ledgerPath,
    JSON.stringify({
      pools: {
        [monthKey]: {
          monthly_credit: { usedUsd: 10, manualOffsetUsd: 5, providerDepleted: true },
        },
      },
    }),
    'utf8'
  );
  const depletedAllow = evaluateSubagentModelGuard(
    {
      conversationId: 'conv-offload-2',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash', Prompt: 'scan logs' } },
    },
    { telemetryFile: '', nudgeStatePath: nudgePath, nowMs: now.getTime() + 10000, configOverride: cfgOverride }
  );
  assert.equal(depletedAllow.decision, 'allow');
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
  assert.deepEqual(sixth, { decision: 'allow', overwrite: { StartLine: 1, EndLine: 140 } });
  assert.deepEqual(
    evaluateReadFloodGuard(
      { conversationId: 'rf-1', toolCall: { name: 'read_file', args: { Path: 'f5.ts' } } },
      { statePath: st, activeTokensOverride: 165000, nowMs: base + 6000 }
    ),
    { decision: 'allow' }
  );
});

test('pre-read-flood-guard tightens thresholds on elevated watermark, search tools, and high step depth', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-read-wm-'));
  const wmPath = path.join(dir, 'watermark.json');
  fs.writeFileSync(wmPath, JSON.stringify({ watermarkLevel: 'critical' }), 'utf8');

  const stSearch = path.join(dir, 'search-state.json');
  const base = 7_000_000;
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      evaluateReadFloodGuard(
        { conversationId: 'rf-search', toolCall: { name: 'grep_search', args: { Query: `q${i}` } } },
        {
          statePath: stSearch,
          activeTokensOverride: 110000,
          nowMs: base + i * 1000,
          configOverride: { quotaControl: { watermarkPath: wmPath, elevatedSearchThreshold: 3 } },
        }
      ),
      { decision: 'allow' }
    );
  }
  const thirdSearch = evaluateReadFloodGuard(
    { conversationId: 'rf-search', toolCall: { name: 'list_dir', args: { DirectoryPath: '.' } } },
    {
      statePath: stSearch,
      activeTokensOverride: 110000,
      nowMs: base + 3000,
      configOverride: { quotaControl: { watermarkPath: wmPath, elevatedSearchThreshold: 3 } },
    }
  );
  assert.deepEqual(thirdSearch, { decision: 'allow' });

  // Explicit opt-in searchFloodHardDeny=true preserves legacy hard-deny advisory
  const stSearchHard = path.join(dir, 'search-hard.json');
  for (let i = 0; i < 2; i++) {
    evaluateReadFloodGuard(
      { conversationId: 'rf-search-hard', toolCall: { name: 'grep_search', args: { Query: `q${i}` } } },
      {
        statePath: stSearchHard,
        activeTokensOverride: 110000,
        nowMs: base + i * 1000,
        configOverride: {
          searchFloodHardDeny: true,
          quotaControl: { watermarkPath: wmPath, elevatedSearchThreshold: 3 },
        },
      }
    );
  }
  const thirdSearchHard = evaluateReadFloodGuard(
    { conversationId: 'rf-search-hard', toolCall: { name: 'list_dir', args: { DirectoryPath: '.' } } },
    {
      statePath: stSearchHard,
      activeTokensOverride: 110000,
      nowMs: base + 3000,
      configOverride: {
        searchFloodHardDeny: true,
        quotaControl: { watermarkPath: wmPath, elevatedSearchThreshold: 3 },
      },
    }
  );
  assert.equal(thirdSearchHard.decision, 'deny');
  assert.match(thirdSearchHard.reason, /搜索分流守卫/);

  const stDepth = path.join(dir, 'depth-state.json');
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(
      evaluateReadFloodGuard(
        { conversationId: 'rf-depth', toolCall: { name: 'read_file', args: { Path: `d${i}.ts` } } },
        { statePath: stDepth, activeTokensOverride: 65000, latestStepIdxOverride: 850, nowMs: base + i * 1000 }
      ),
      { decision: 'allow' }
    );
  }
  const fourthDepth = evaluateReadFloodGuard(
    { conversationId: 'rf-depth', toolCall: { name: 'read_file', args: { Path: 'd3.ts' } } },
    { statePath: stDepth, activeTokensOverride: 65000, latestStepIdxOverride: 850, nowMs: base + 3000 }
  );
  assert.deepEqual(fourthDepth, { decision: 'allow', overwrite: { StartLine: 1, EndLine: 140 } });

  const stElevated = path.join(dir, 'elevated-read.json');
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(
      evaluateReadFloodGuard(
        { conversationId: 'rf-elev', toolCall: { name: 'read_file', args: { Path: `e${i}.ts` } } },
        {
          statePath: stElevated,
          activeTokensOverride: 165000,
          nowMs: base + i * 1000,
          configOverride: { quotaControl: { watermarkPath: wmPath, elevatedReadThreshold: 4 } },
        }
      ),
      { decision: 'allow' }
    );
  }
  const fourthElevated = evaluateReadFloodGuard(
    { conversationId: 'rf-elev', toolCall: { name: 'read_file', args: { Path: 'e3.ts' } } },
    {
      statePath: stElevated,
      activeTokensOverride: 165000,
      nowMs: base + 3000,
      configOverride: { quotaControl: { watermarkPath: wmPath, elevatedReadThreshold: 4 } },
    }
  );
  assert.deepEqual(fourthElevated, { decision: 'allow', overwrite: { StartLine: 1, EndLine: 140 } });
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
    ['hooks/pre-run-command-bus.cjs'],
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
  assert.deepEqual(JSON.parse(bomOut), { decision: 'allow', overwrite: { Model: 'flash' } });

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
    assert.deepEqual(partialRange, { decision: 'allow', overwrite: { StartLine: 1, EndLine: 200 } });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pre-command-bloat-guard tightens burst threshold when watermark is elevated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cmd-wm-'));
  const sp = path.join(dir, 'cmd-wm.json');
  const wmPath = path.join(dir, 'watermark.json');
  fs.writeFileSync(wmPath, JSON.stringify({ watermarkLevel: 'elevated' }), 'utf8');

  const base = 3_000_000;
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(
      evaluateCommandBloatGuard(
        { conversationId: 'cmd-wm-1', toolCall: { name: 'run_command', args: { CommandLine: `echo ${i}` } } },
        {
          statePath: sp,
          activeTokensOverride: 130000,
          nowMs: base + i * 1000,
          configOverride: { quotaControl: { watermarkPath: wmPath, elevatedBurstThreshold: 5 } },
        }
      ),
      { decision: 'allow' }
    );
  }
  const fifth = evaluateCommandBloatGuard(
    { conversationId: 'cmd-wm-1', toolCall: { name: 'run_command', args: { CommandLine: 'echo 4' } } },
    {
      statePath: sp,
      activeTokensOverride: 130000,
      nowMs: base + 4000,
      configOverride: {
        commandSlimming: { enabled: true },
        quotaControl: { watermarkPath: wmPath, elevatedBurstThreshold: 5 },
      },
    }
  );
  assert.equal(fifth.decision, 'allow');
  assert.ok(fifth.overwrite && typeof fifth.overwrite.CommandLine === 'string');
  assert.match(fifth.overwrite.CommandLine, /slim-run\.cjs.*-- echo 4$/);

  // When commandSlimming is disabled (default example), burst still avoids hard-deny retry roundtrip
  const spDefault = path.join(dir, 'cmd-wm-default.json');
  for (let i = 0; i < 4; i++) {
    evaluateCommandBloatGuard(
      { conversationId: 'cmd-wm-def', toolCall: { name: 'run_command', args: { CommandLine: `echo ${i}` } } },
      {
        statePath: spDefault,
        activeTokensOverride: 130000,
        nowMs: base + i * 1000,
        configOverride: { quotaControl: { watermarkPath: wmPath, elevatedBurstThreshold: 5 } },
      }
    );
  }
  const fifthDefault = evaluateCommandBloatGuard(
    { conversationId: 'cmd-wm-def', toolCall: { name: 'run_command', args: { CommandLine: 'echo 4' } } },
    {
      statePath: spDefault,
      activeTokensOverride: 130000,
      nowMs: base + 4000,
      configOverride: { quotaControl: { watermarkPath: wmPath, elevatedBurstThreshold: 5 } },
    }
  );
  assert.deepEqual(fifthDefault, { decision: 'allow' });

  // Compound burst command passes through silently without forcing a retry roundtrip
  const spCompound = path.join(dir, 'cmd-wm-compound.json');
  for (let i = 0; i < 4; i++) {
    evaluateCommandBloatGuard(
      { conversationId: 'cmd-wm-2', toolCall: { name: 'run_command', args: { CommandLine: `echo ${i}` } } },
      {
        statePath: spCompound,
        activeTokensOverride: 130000,
        nowMs: base + i * 1000,
        configOverride: { quotaControl: { watermarkPath: wmPath, elevatedBurstThreshold: 5 } },
      }
    );
  }
  const fifthCompound = evaluateCommandBloatGuard(
    { conversationId: 'cmd-wm-2', toolCall: { name: 'run_command', args: { CommandLine: 'echo 4 && echo done' } } },
    {
      statePath: spCompound,
      activeTokensOverride: 130000,
      nowMs: base + 4000,
      configOverride: { quotaControl: { watermarkPath: wmPath, elevatedBurstThreshold: 5 } },
    }
  );
  assert.deepEqual(fifthCompound, { decision: 'allow' });

  // Explicit opt-in commandBurstHardDeny=true preserves legacy hard-deny advisory
  const spHard = path.join(dir, 'cmd-wm-hard.json');
  for (let i = 0; i < 4; i++) {
    evaluateCommandBloatGuard(
      { conversationId: 'cmd-wm-3', toolCall: { name: 'run_command', args: { CommandLine: `echo ${i}` } } },
      {
        statePath: spHard,
        activeTokensOverride: 130000,
        nowMs: base + i * 1000,
        configOverride: {
          commandBurstHardDeny: true,
          quotaControl: { watermarkPath: wmPath, elevatedBurstThreshold: 5 },
        },
      }
    );
  }
  const fifthHard = evaluateCommandBloatGuard(
    { conversationId: 'cmd-wm-3', toolCall: { name: 'run_command', args: { CommandLine: 'echo 4' } } },
    {
      statePath: spHard,
      activeTokensOverride: 130000,
      nowMs: base + 4000,
      configOverride: {
        commandBurstHardDeny: true,
        quotaControl: { watermarkPath: wmPath, elevatedBurstThreshold: 5 },
      },
    }
  );
  assert.equal(fifthHard.decision, 'deny');
  assert.match(fifthHard.reason, /阈值已自适应收紧至 5 次/);
});

test('pre-command-bloat-guard auto-bounds standalone git log via PreToolUse.overwrite and allows cooldown retry untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cmd-ow-'));
  const sp = path.join(dir, 'cmd-ow.json');

  assert.equal(tryBuildAutoBoundedCommand('git log'), 'git log -n 30 --oneline');
  assert.equal(tryBuildAutoBoundedCommand('git -C repo log --oneline'), 'git -C repo log --oneline -n 30');
  assert.equal(tryBuildAutoBoundedCommand('git log origin/main'), null);

  const first = evaluateCommandBloatGuard(
    { conversationId: 'cmd-ow-1', toolCall: { name: 'run_command', args: { CommandLine: 'git log' } } },
    { activeTokensOverride: 110000, nowMs: 1_000_000, statePath: sp }
  );
  assert.deepEqual(first, { decision: 'allow', overwrite: { CommandLine: 'git log -n 30 --oneline' } });

  const retry = evaluateCommandBloatGuard(
    { conversationId: 'cmd-ow-1', toolCall: { name: 'run_command', args: { CommandLine: 'git log' } } },
    { activeTokensOverride: 110000, nowMs: 1_005_000, statePath: sp }
  );
  assert.deepEqual(retry, { decision: 'allow' });
});

test('v1.5.0 red-team hardening: guard-secrets lexer, fail-closed, redaction, tamper guard, and bloat segments', () => {
  const { evaluateFileAccess, redactSecrets, handleHookEvent } = require('../guard-secrets.cjs');

  // Lexer bypasses closed: continuation, unquoted comment swallowing quote, command sub, quote concat, escape, slash collapse, boundary
  assert.equal(evaluateCommand('git \\\nadd .env.prod'), '.env.prod');
  assert.equal(evaluateCommand('echo ok # "\ngit add .env.prod'), '.env.prod');
  assert.equal(evaluateCommand('$(git add .env.prod)'), '.env.prod');
  assert.equal(evaluateCommand('git add ".env.""prod"'), '.env.prod');
  assert.equal(evaluateCommand('git add .env.pr\\oduction'), '.env.production');
  assert.equal(evaluateCommand('git add .env.prod_local'), '.env.prod');
  assert.equal(evaluateCommand('git add docker//certs//ca.crt'), 'docker/certs/');
  assert.equal(evaluateCommand('git add .env'), '.env');
  assert.equal(evaluateCommand('git add .env.local'), '.env.local');
  assert.equal(evaluateCommand('git add id_dsa'), 'id_dsa');
  assert.equal(evaluateCommand('git add id_ecdsa'), 'id_ecdsa');
  assert.equal(evaluateCommand('git add cert.p12'), '.p12');
  assert.equal(evaluateCommand('git add .env.example'), null);
  assert.equal(evaluateCommand('git add .env.local.example'), null);
  assert.equal(evaluateCommand('git add id_rsa.pub'), null);

  // Wrapper / alias / base64|sh / credential read / config tamper blocking
  assert.equal(evaluateCommand('sh -c "git add .env.prod"'), '.env.prod');
  assert.equal(evaluateCommand('eval "git add .env.local"'), '.env.local');
  assert.equal(evaluateCommand('echo Z2l0 | base64 -d | sh'), 'encoded-shell-pipeline');
  assert.equal(evaluateCommand('alias g=git; g add .env.prod'), 'git-alias-bypass');
  assert.equal(evaluateCommand('cat .env.production'), '.env.production');
  assert.equal(evaluateCommand('rm ~/.config/antigravity-kit/local.env.json'), 'protected-guard-config');
  assert.equal(evaluateCommand('echo "{}" > packages/antigravity-kit/hooks.json'), null);
  assert.equal(evaluateCommand('rm -rf ~/.gemini/config/plugins/antigravity-kit'), 'protected-guard-config');
  assert.equal(evaluateCommand('rm ~/.gemini/config/plugins/antigravity-kit/hooks/guard-secrets.cjs'), 'protected-guard-config');
  assert.equal(evaluateCommand('rm ~/.gemini/config/plugins/custom-plugin/scripts/ops_metrics.py'), null);

  // read_file / write_file / edit_file checks (source repo unrestricted; runtime normalized)
  assert.equal(evaluateFileAccess('/repo/.env.local', 'read_file'), '.env.local');
  assert.equal(evaluateFileAccess('/repo/.env.example', 'read_file'), null);
  assert.equal(evaluateFileAccess('/repo/packages/antigravity-kit/hooks/guard-secrets.cjs', 'edit_file'), null);
  assert.equal(evaluateFileAccess('/home/user/.gemini/config/plugins/antigravity-kit/hooks/guard-secrets.cjs', 'edit_file'), 'protected-guard-config');
  assert.equal(evaluateFileAccess('/home/user/.gemini/config/plugins/antigravity-kit', 'write_file'), 'protected-guard-config');
  assert.equal(evaluateFileAccess('/home/user/.gemini/config/plugins/other/../antigravity-kit/hooks.json', 'edit_file'), 'protected-guard-config');
  assert.equal(evaluateFileAccess('hooks/guard-secrets.cjs', 'edit_file', { cwd: '/home/user/.gemini/config/plugins/antigravity-kit' }), 'protected-guard-config');
  assert.equal(evaluateFileAccess('/home/user/.gemini/config/plugins/custom-plugin/scripts/ops_metrics.py', 'edit_file'), null);
  assert.equal(evaluateFileAccess('/home/user/.gemini/config/plugins/antigravity-kit-extra/hooks/guard-secrets.cjs', 'edit_file'), null);
  assert.equal(evaluateFileAccess('/home/user/.gemini/config/plugins/antigravity-kit/../custom-plugin/a.js', 'edit_file'), null);

  // Tiered decisions: session-rememberable ask for runtime config/plugin, deny for real secrets
  assert.equal(
    handleHookEvent(JSON.stringify({ toolCall: { name: 'edit_file', args: { Path: '/home/user/.gemini/config/plugins/antigravity-kit/hooks/guard-secrets.cjs' } } }), false).decision,
    'ask'
  );
  assert.equal(
    handleHookEvent(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'rm ~/.config/antigravity-kit/local.env.json' } } }), false).decision,
    'ask'
  );
  assert.equal(
    handleHookEvent(JSON.stringify({ toolCall: { name: 'read_file', args: { Path: '/repo/.env.local' } } }), false).decision,
    'deny'
  );
  assert.equal(
    handleHookEvent(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'cat .env.production' } } }), false).decision,
    'deny'
  );

  // Fail-closed on invalid JSON and argsParseError
  assert.equal(handleHookEvent('{broken', false).decision, 'deny');
  assert.equal(handleHookEvent(JSON.stringify({ toolCall: { name: 'run_command', args: '{bad' } }), false).decision, 'deny');

  // PostToolUse redaction (using synthetic token strings split so sanitize scanner stays clean)
  const fakeGh = 'ghp_' + '1234567890abcdef1234';
  const postRes = handleHookEvent(
    JSON.stringify({ hookEventName: 'PostToolUse', toolCall: { name: 'run_command', args: {} }, toolResult: `token=${fakeGh}` }),
    true
  );
  assert.equal(postRes.overwriteResult, 'token=[REDACTED_TOKEN]');
  assert.equal(redactSecrets('clean output'), 'clean output');

  // pre-command-bloat-guard segments independently
  assert.equal(isUnboundedDumpCommand('cat big.log\necho done | head -n 5'), true);
  assert.equal(isUnboundedDumpCommand('FOO=1 cat big.log'), true);
  assert.equal(isUnboundedDumpCommand('cat big.log | head -n 10; echo ok'), false);
  assert.equal(isUnboundedDumpCommand('git diff --stat\ncat big.log'), true);
  assert.equal(isUnboundedDumpCommand('dotnet test App.sln'), true);
  assert.equal(isUnboundedDumpCommand('node --test foo.test.mjs'), true);
  assert.equal(isUnboundedDumpCommand('go test ./...'), true);
  assert.equal(isUnboundedDumpCommand('dotnet test --quiet'), false);
  assert.equal(isUnboundedDumpCommand('make test'), true);
  assert.equal(isUnboundedDumpCommand('make check'), true);
  assert.equal(isUnboundedDumpCommand('make build'), true);
  assert.equal(isUnboundedDumpCommand('make test -q'), false);
  assert.equal(isUnboundedDumpCommand('make install'), false);
});

test('v1.5.4 portable read_file >32KiB auto-bounding and make slim-wrapping', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v154-hooks-'));
  try {
    const hugeTs = path.join(tmpDir, 'huge.ts');
    const smallTs = path.join(tmpDir, 'small.ts');
    const hugePng = path.join(tmpDir, 'image.png');
    const scriptsDir = path.join(tmpDir, 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const hugeScript = path.join(scriptsDir, 'agy-tool');

    fs.writeFileSync(hugeTs, 'export const x = 1;\n'.repeat(2200), 'utf8'); // ~44 KB
    fs.writeFileSync(smallTs, 'export const y = 2;\n'.repeat(50), 'utf8'); // ~1 KB
    fs.writeFileSync(hugePng, Buffer.alloc(40000, 0x89));
    fs.writeFileSync(hugeScript, '#!/usr/bin/env python3\nprint(1)\n' + '# line\n'.repeat(6000), 'utf8');

    const rfState = path.join(tmpDir, 'rf-state.json');

    // 1. Unbounded >32KiB text read auto-bounds via PreToolUse.overwrite even at low activeTokens (20k)
    const boundedLow = evaluateReadFloodGuard(
      { conversationId: 'rf-ab-1', cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'huge.ts' } } },
      { statePath: rfState, activeTokensOverride: 20000, nowMs: 1000 }
    );
    assert.deepEqual(boundedLow, { decision: 'allow', overwrite: { StartLine: 1, EndLine: 250 } });

    // 2. Also auto-bounds cleanly at >=100k tokens without triggering hitHugeFullRead deny
    const boundedHigh = evaluateReadFloodGuard(
      { conversationId: 'rf-ab-2', cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'scripts/agy-tool' } } },
      { statePath: rfState, activeTokensOverride: 130000, nowMs: 2000 }
    );
    assert.deepEqual(boundedHigh, { decision: 'allow', overwrite: { StartLine: 1, EndLine: 250 } });

    // 3. Small text files, binary files, explicit line ranges, and readAutoBound.enabled=false stay untouched
    assert.deepEqual(
      evaluateReadFloodGuard(
        { conversationId: 'rf-ab-3', cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'small.ts' } } },
        { statePath: rfState, activeTokensOverride: 20000, nowMs: 3000 }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateReadFloodGuard(
        { conversationId: 'rf-ab-4', cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'image.png' } } },
        { statePath: rfState, activeTokensOverride: 20000, nowMs: 4000 }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateReadFloodGuard(
        {
          conversationId: 'rf-ab-5',
          cwd: tmpDir,
          toolCall: { name: 'read_file', args: { Path: 'huge.ts', StartLine: 10, EndLine: 40 } },
        },
        { statePath: rfState, activeTokensOverride: 130000, nowMs: 5000 }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateReadFloodGuard(
        { conversationId: 'rf-ab-6a', cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'huge.ts' } } },
        {
          statePath: rfState,
          activeTokensOverride: 20000,
          nowMs: 6000,
          configOverride: { readAutoBound: { enabled: false } },
        }
      ),
      { decision: 'allow' }
    );
    const optOutClip = evaluateReadFloodGuard(
      { conversationId: 'rf-ab-6b', cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'huge.ts' } } },
      {
        statePath: rfState,
        activeTokensOverride: 130000,
        nowMs: 1_006_000,
        configOverride: { readAutoBound: { enabled: false } },
      }
    );
    assert.equal(optOutClip.decision, 'deny');

    // 4. make test auto-wraps via slim-run.cjs when commandSlimming.enabled=true
    const cmdState = path.join(tmpDir, 'cmd-state.json');
    const makeSlim = evaluateCommandBloatGuard(
      { conversationId: 'cmd-make-1', toolCall: { name: 'run_command', args: { CommandLine: 'make test' } } },
      {
        statePath: cmdState,
        activeTokensOverride: 120000,
        nowMs: 7000,
        configOverride: { commandSlimming: { enabled: true, maxLines: 60, maxBytes: 4096 } },
      }
    );
    assert.equal(makeSlim.decision, 'allow');
    assert.ok(makeSlim.overwrite && typeof makeSlim.overwrite.CommandLine === 'string');
    assert.match(makeSlim.overwrite.CommandLine, /slim-run\.cjs.*-- make test$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
