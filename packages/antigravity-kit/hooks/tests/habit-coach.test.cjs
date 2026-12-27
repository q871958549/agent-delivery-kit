'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Hook tests must not inherit the developer's live thresholds or disabled hooks.
process.env.ANTIGRAVITY_KIT_CONFIG = path.resolve(__dirname, '../../config/local.env.example.json');

const {
  evaluateHabitCoach,
  inspectTranscriptTail,
  isAutomatedSession,
  isSiblingContextGuardActive,
  readActiveClaimAndPrAnchor,
  COOLDOWN_MS,
} = require('../habit-coach.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-habit-coach-test-'));
}

function writeTranscript(filePath, records) {
  const lines = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(filePath, lines, 'utf8');
}

test('新 CHECKPOINT 触发一次压缩后锚点，下一轮不重复注入', () => {
  const dir = makeTempDir();
  const tPath = path.join(dir, 'transcript.jsonl');
  const sPath = path.join(dir, 'state.json');

  writeTranscript(tPath, [
    { step_index: 10, type: 'USER_INPUT', content: 'hello' },
    { step_index: 12, type: 'CHECKPOINT', content: 'summary' },
    { step_index: 15, type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 30000 },
  ]);

  const event = {
    conversationId: 'conv-anchor-1',
    invocationNum: 5,
    initialNumSteps: 15,
    transcriptPath: tPath,
    cwd: '/tmp/sample-repo',
    lastUserInput: '继续推进下一步',
  };

  const first = evaluateHabitCoach(event, {
    statePath: sPath,
    claimsPath: '',
    refineryStatusPath: '',
    nowMs: 1_000_000,
    gitInfoRunner: () => ({
      toplevel: '/tmp/sample-repo',
      branch: 'feat/sample-task',
      shortSha: 'abc1234',
      dirtyCount: 2,
    }),
  });
  assert.equal(first.injectSteps?.length, 1);
  const msg = first.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /\[压缩后原位续接锚点\]/);
  assert.match(msg, /分支=feat\/sample-task \| HEAD=abc1234 \| 脏文件=2/);

  const second = evaluateHabitCoach(
    { ...event, invocationNum: 6, initialNumSteps: 18 },
    {
      statePath: sPath,
      claimsPath: '',
      refineryStatusPath: '',
      nowMs: 1_005_000,
      gitInfoRunner: () => ({ toplevel: '/tmp/sample-repo', branch: 'feat/sample-task', shortSha: 'abc1234', dirtyCount: 2 }),
    }
  );
  assert.deepEqual(second, {});
});

test('静音上下文回归：高水位与 400 步绝不向用户发送 /compact 提醒（即使 enableUserMarkdown=true）', () => {
  const dir = makeTempDir();
  const tPath = path.join(dir, 'transcript.jsonl');
  const sPath = path.join(dir, 'state.json');

  // 170k：未达 220k offload，完全静音
  writeTranscript(tPath, [
    { step_index: 5, type: 'CHECKPOINT', content: 'cp1' },
    { step_index: 35, type: 'PLANNER_RESPONSE', input_tokens: 40000, cache_read_tokens: 130000 },
  ]);
  fs.writeFileSync(
    sPath,
    JSON.stringify({ conversations: { 'conv-silent': { lastCheckpointStep: 5, updatedMs: 1000 } } }),
    'utf8'
  );
  const at170k = evaluateHabitCoach(
    { conversationId: 'conv-silent', invocationNum: 6, transcriptPath: tPath, lastUserInput: '继续分析' },
    { statePath: sPath, nowMs: 10_000_000, enableUserMarkdown: true, gitInfoRunner: () => null }
  );
  assert.deepEqual(at170k, {});

  // 240k + personal 默认配置：只注入纯内部防膨胀守卫，推荐 flash 子代理，绝无 user_markdown
  writeTranscript(tPath, [
    { step_index: 5, type: 'CHECKPOINT', content: 'cp1' },
    { step_index: 70, type: 'PLANNER_RESPONSE', input_tokens: 60000, cache_read_tokens: 180000 },
  ]);
  const at240k = evaluateHabitCoach(
    { conversationId: 'conv-silent', invocationNum: 10, transcriptPath: tPath, lastUserInput: '继续' },
    { statePath: sPath, nowMs: 20_000_000, enableUserMarkdown: true, gitInfoRunner: () => null }
  );
  assert.equal(at240k.injectSteps?.length, 1);
  assert.equal(at240k.injectSteps[0].systemMessage.metadata, undefined);
  assert.match(at240k.injectSteps[0].systemMessage.systemMessage, /\[防上下文膨胀守卫\]/);
  assert.match(at240k.injectSteps[0].systemMessage.systemMessage, /Model="flash"/);
  assert.match(at240k.injectSteps[0].systemMessage.systemMessage, /严禁向用户提示执行 \/compact/);

  // 420 步 + enterprise 外部卸载配置：注入外部卸载工具名，同样绝无 user_markdown
  writeTranscript(tPath, [
    { step_index: 5, type: 'CHECKPOINT', content: 'cp1' },
    { step_index: 430, type: 'PLANNER_RESPONSE', input_tokens: 60000, cache_read_tokens: 180000 },
  ]);
  const at425Steps = evaluateHabitCoach(
    { conversationId: 'conv-silent', invocationNum: 20, transcriptPath: tPath, lastUserInput: '继续' },
    {
      statePath: sPath,
      nowMs: 30_000_000,
      enableUserMarkdown: true,
      gitInfoRunner: () => null,
      configOverride: {
        profile: 'enterprise',
        externalOffload: {
          enabled: true,
          researchTool: 'ext_research',
          batchTool: 'ext_batch',
        },
      },
    }
  );
  assert.equal(at425Steps.injectSteps[0].systemMessage.metadata, undefined);
  assert.match(at425Steps.injectSteps[0].systemMessage.systemMessage, /\[长会话步深软刹车\]/);
  assert.match(at425Steps.injectSteps[0].systemMessage.systemMessage, /ext_research/);
  assert.doesNotMatch(at425Steps.injectSteps[0].systemMessage.systemMessage, /主动建议用户执行/);
});

test('可选配置 claimsPath 与 refineryStatusPath 时可追加认领与 PR 实况锚点', () => {
  const dir = makeTempDir();
  const cPath = path.join(dir, 'claims.json');
  const rPath = path.join(dir, 'status.json');
  fs.writeFileSync(
    cPath,
    JSON.stringify({
      claims: [
        {
          conversationId: 'conv-1',
          taskId: 'fix-ci',
          worktreePath: '/tmp/wt/fix-ci',
          branch: 'feat/fix-ci',
          prNumber: 42,
          state: 'active',
        },
      ],
    }),
    'utf8'
  );
  fs.writeFileSync(
    rPath,
    JSON.stringify({ Results: [{ Pr: 42, Branch: 'feat/fix-ci', Decision: 'ReadyToMerge' }] }),
    'utf8'
  );

  const seg = readActiveClaimAndPrAnchor({
    cid: 'conv-1',
    toplevel: '/tmp/wt/fix-ci',
    branch: 'feat/fix-ci',
    claimsPath: cPath,
    refineryStatusPath: rPath,
  });
  assert.match(seg, /认领=fix-ci \| PR#42\(ReadyToMerge\)；/);
});

test('自动化会话与缺失损坏文件严格 fail-open', () => {
  assert.equal(isAutomatedSession({ isSubagent: true, lastUserInput: 'check' }), true);
  assert.equal(isAutomatedSession({ parentConversationId: 'p1', lastUserInput: 'check' }), true);
  assert.equal(isAutomatedSession({ lastUserInput: 'Anchor strictly to this unique worktree x' }), true);

  const tailMissing = inspectTranscriptTail('/nonexistent/file.jsonl', 4);
  assert.deepEqual(tailMissing, { latestCheckpointStep: -1, latestStepIdx: 4, activeTokens: 0 });
  assert.deepEqual(evaluateHabitCoach({ isSubagent: true, lastUserInput: 'anything' }), {});
});

test('disabledHooks 支持整钩禁用与仅保留锚点而关闭 context-guard，且绝不注入 metadata', () => {
  const dir = makeTempDir();
  const tPath = path.join(dir, 'transcript.jsonl');
  const sPath1 = path.join(dir, 'state1.json');
  const sPath2 = path.join(dir, 'state2.json');

  writeTranscript(tPath, [
    { step_index: 5, type: 'CHECKPOINT', content: 'cp1' },
    { step_index: 430, type: 'PLANNER_RESPONSE', input_tokens: 80000, cache_read_tokens: 180000 },
  ]);

  // 1) disabledHooks: ['habit-coach'] -> 完全静音
  const fullyDisabled = evaluateHabitCoach(
    {
      conversationId: 'conv-disabled',
      invocationNum: 10,
      transcriptPath: tPath,
      cwd: '/tmp/sample-repo',
      lastUserInput: '继续推进',
    },
    {
      statePath: sPath1,
      nowMs: 1_000_000,
      gitInfoRunner: () => ({ toplevel: '/tmp/sample-repo', branch: 'main', shortSha: 'abc1234', dirtyCount: 0 }),
      configOverride: { disabledHooks: ['habit-coach'] },
    }
  );
  assert.deepEqual(fullyDisabled, {});

  // 2) disabledHooks: ['habit-coach:context-guard'] -> 屏蔽 240k/425步提醒，保留新 CHECKPOINT 锚点
  fs.writeFileSync(
    sPath2,
    JSON.stringify({ conversations: { 'conv-anchor-only': { lastCheckpointStep: 2, updatedMs: 1000 } } }),
    'utf8'
  );
  const anchorOnly = evaluateHabitCoach(
    {
      conversationId: 'conv-anchor-only',
      invocationNum: 10,
      transcriptPath: tPath,
      cwd: '/tmp/sample-repo',
      lastUserInput: '继续推进',
    },
    {
      statePath: sPath2,
      nowMs: 2_000_000,
      gitInfoRunner: () => ({ toplevel: '/tmp/sample-repo', branch: 'feat/sync', shortSha: 'def5678', dirtyCount: 1 }),
      configOverride: { disabledHooks: ['habit-coach:context-guard'] },
    }
  );
  assert.equal(anchorOnly.injectSteps?.length, 1);
  assert.equal(anchorOnly.injectSteps[0].systemMessage.metadata, undefined);
  const anchorMsg = anchorOnly.injectSteps[0].systemMessage.systemMessage;
  assert.match(anchorMsg, /\[压缩后原位续接锚点\]/);
  assert.doesNotMatch(anchorMsg, /\[防上下文膨胀守卫\]/);
  assert.doesNotMatch(anchorMsg, /\[长会话步深软刹车\]/);

  // 3) invNum === 0 (0-based 首轮) 触发微提示，紧接着 invNum === 1 / 2 跟进调用自动节流，且绝不写入 systemMessage.metadata
  const tipZero = evaluateHabitCoach(
    {
      conversationId: 'conv-first-turn-zero',
      invocationNum: 0,
      lastUserInput: '帮我重新设计整个状态机架构方案',
    },
    {
      statePath: path.join(dir, 'state3.json'),
      nowMs: 3_000_000,
      enableUserMarkdown: true,
    }
  );
  assert.equal(tipZero.injectSteps?.length, 1);
  assert.equal(tipZero.injectSteps[0].systemMessage.metadata, undefined);
  assert.match(tipZero.injectSteps[0].systemMessage.systemMessage, /习惯微提示/);

  const followUpOne = evaluateHabitCoach(
    {
      conversationId: 'conv-first-turn-zero',
      invocationNum: 1,
      lastUserInput: '帮我重新设计整个状态机架构方案',
    },
    {
      statePath: path.join(dir, 'state3.json'),
      nowMs: 3_005_000,
      enableUserMarkdown: true,
    }
  );
  assert.deepEqual(followUpOne, {});

  const followUpTwo = evaluateHabitCoach(
    {
      conversationId: 'conv-first-turn-other',
      invocationNum: 2,
      lastUserInput: '帮我重新设计整个状态机架构方案',
    },
    {
      statePath: path.join(dir, 'state3.json'),
      nowMs: 9_900_000,
      enableUserMarkdown: true,
    }
  );
  assert.deepEqual(followUpTwo, {});

  // 4) invNum === 1 也保持兼容
  const tipOne = evaluateHabitCoach(
    {
      conversationId: 'conv-first-turn-one',
      invocationNum: 1,
      lastUserInput: '帮我重新设计整个状态机架构方案',
    },
    {
      statePath: path.join(dir, 'state4.json'),
      nowMs: 4_000_000,
      enableUserMarkdown: true,
    }
  );
  assert.equal(tipOne.injectSteps?.length, 1);
  assert.equal(tipOne.injectSteps[0].systemMessage.metadata, undefined);
  assert.match(tipOne.injectSteps[0].systemMessage.systemMessage, /习惯微提示/);
});

test('isSiblingContextGuardActive 支持兄弟插件自动退让去重并可被显式强制覆盖', () => {
  const dir = makeTempDir();
  const pluginsRoot = path.join(dir, 'plugins');
  const selfDir = path.join(pluginsRoot, 'antigravity-kit');
  const companionDir = path.join(pluginsRoot, 'companion-kit');
  fs.mkdirSync(selfDir, { recursive: true });
  fs.mkdirSync(companionDir, { recursive: true });
  const hooksJsonPath = path.join(companionDir, 'hooks.json');
  const tPath = path.join(dir, 'transcript.jsonl');
  const sPath = path.join(dir, 'state.json');

  // 1) 未启用 / 缺失文件 -> false
  assert.equal(isSiblingContextGuardActive({ siblingHooksPath: hooksJsonPath }), false);
  assert.equal(isSiblingContextGuardActive({ pluginsRoot }), false);

  // 2) 兄弟插件 context-bloat-guard 开启且配置 PreInvocation -> true
  fs.writeFileSync(
    hooksJsonPath,
    JSON.stringify({
      'context-bloat-guard': {
        enabled: true,
        PreInvocation: [{ type: 'command', command: './scripts/guard' }],
      },
    }),
    'utf8'
  );
  assert.equal(isSiblingContextGuardActive({ siblingHooksPath: hooksJsonPath }), true);
  assert.equal(isSiblingContextGuardActive({ pluginsRoot }), true);

  // 2b) 缺少 PreInvocation handler 数组 -> false
  fs.writeFileSync(
    hooksJsonPath,
    JSON.stringify({ 'context-bloat-guard': { enabled: true } }),
    'utf8'
  );
  assert.equal(isSiblingContextGuardActive({ siblingHooksPath: hooksJsonPath }), false);

  // 3) context-bloat-guard 显式禁用 -> false
  fs.writeFileSync(
    hooksJsonPath,
    JSON.stringify({
      'context-bloat-guard': {
        enabled: false,
        PreInvocation: [{ type: 'command', command: './scripts/guard' }],
      },
    }),
    'utf8'
  );
  assert.equal(isSiblingContextGuardActive({ siblingHooksPath: hooksJsonPath }), false);

  // 4) 环境变量 AGY_FORCE_HABIT_CONTEXT_GUARD=1 强制关闭退让 -> false
  fs.writeFileSync(
    hooksJsonPath,
    JSON.stringify({
      'context-bloat-guard': {
        enabled: true,
        PreInvocation: [{ type: 'command', command: './scripts/guard' }],
      },
    }),
    'utf8'
  );
  const prevForce = process.env.AGY_FORCE_HABIT_CONTEXT_GUARD;
  process.env.AGY_FORCE_HABIT_CONTEXT_GUARD = '1';
  try {
    assert.equal(isSiblingContextGuardActive({ siblingHooksPath: hooksJsonPath }), false);
  } finally {
    if (prevForce === undefined) {
      delete process.env.AGY_FORCE_HABIT_CONTEXT_GUARD;
    } else {
      process.env.AGY_FORCE_HABIT_CONTEXT_GUARD = prevForce;
    }
  }

  // 5) statePath 隔离时默认不读取宿主机兄弟 hooks，除非显式传入 siblingContextGuardActive: true
  assert.equal(isSiblingContextGuardActive({ statePath: sPath, siblingHooksPath: hooksJsonPath }), false);
  assert.equal(isSiblingContextGuardActive({ statePath: sPath, siblingContextGuardActive: true }), true);

  // 6) evaluateHabitCoach 在 siblingContextGuardActive=true 时自动退让锚点与上下文守卫，但保留首轮微教练
  writeTranscript(tPath, [
    { step_index: 5, type: 'CHECKPOINT', content: 'cp1' },
    { step_index: 430, type: 'PLANNER_RESPONSE', input_tokens: 80000, cache_read_tokens: 180000 },
  ]);
  const yielded = evaluateHabitCoach(
    {
      conversationId: 'conv-sibling-yield',
      invocationNum: 5,
      transcriptPath: tPath,
      cwd: '/tmp/sample-repo',
      lastUserInput: '继续推进',
    },
    {
      statePath: sPath,
      nowMs: 1_000_000,
      siblingContextGuardActive: true,
      gitInfoRunner: () => ({ toplevel: '/tmp/sample-repo', branch: 'main', shortSha: 'abc1234', dirtyCount: 0 }),
    }
  );
  assert.deepEqual(yielded, {});

  const firstTurnWithYield = evaluateHabitCoach(
    {
      conversationId: 'conv-sibling-yield-first',
      invocationNum: 0,
      transcriptPath: tPath,
      cwd: '/tmp/sample-repo',
      lastUserInput: '帮我重新设计整个状态机架构方案',
    },
    {
      statePath: sPath,
      nowMs: 2_000_000,
      siblingContextGuardActive: true,
      enableUserMarkdown: true,
      gitInfoRunner: () => ({ toplevel: '/tmp/sample-repo', branch: 'main', shortSha: 'abc1234', dirtyCount: 0 }),
    }
  );
  assert.equal(firstTurnWithYield.injectSteps?.length, 1);
  const msg = firstTurnWithYield.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /习惯微提示/);
  assert.doesNotMatch(msg, /\[压缩后原位续接锚点\]/);
  assert.doesNotMatch(msg, /\[防上下文膨胀守卫\]/);
  assert.doesNotMatch(msg, /\[长会话步深软刹车\]/);
});

test('0-based invocationNum=0 触发首轮微教练并记录 sawZeroInv，同会话 inv=1 不再重复且空值不误判为 0', () => {
  const dir = makeTempDir();
  const sPath = path.join(dir, 'state.json');

  // 1) invocationNum === 0 命中首轮微教练，并持久化 sawZeroInv: true
  const turn0 = evaluateHabitCoach(
    {
      conversationId: 'conv-zero-based',
      invocationNum: 0,
      lastUserInput: '帮我重新设计整个状态机架构方案',
    },
    {
      statePath: sPath,
      nowMs: 1_000_000,
      enableUserMarkdown: true,
    }
  );
  assert.equal(turn0.injectSteps?.length, 1);
  assert.match(turn0.injectSteps[0].systemMessage.systemMessage, /习惯微提示/);
  const savedAfter0 = JSON.parse(fs.readFileSync(sPath, 'utf8'));
  assert.equal(savedAfter0.conversations['conv-zero-based'].sawZeroInv, true);

  // 2) 即使另一个会话刷新了 lastConversationId 且冷却时间已过，conv-zero-based 在 invocationNum === 1 也不再触发
  const otherConv = evaluateHabitCoach(
    {
      conversationId: 'conv-other',
      invocationNum: 0,
      lastUserInput: '帮我重构整体架构并梳理边界',
    },
    {
      statePath: sPath,
      nowMs: 1_000_000 + COOLDOWN_MS + 1000,
      enableUserMarkdown: true,
    }
  );
  assert.equal(otherConv.injectSteps?.length, 1);

  const turn1AfterZero = evaluateHabitCoach(
    {
      conversationId: 'conv-zero-based',
      invocationNum: 1,
      lastUserInput: '帮我重新设计整个状态机架构方案',
    },
    {
      statePath: sPath,
      nowMs: 1_000_000 + COOLDOWN_MS * 2 + 2000,
      enableUserMarkdown: true,
    }
  );
  assert.deepEqual(turn1AfterZero, {});

  // 3) 兼容未出现 invocationNum=0、直接从 invocationNum=1 启动的旧宿主（!convState.sawZeroInv）
  const legacyTurn1 = evaluateHabitCoach(
    {
      conversationId: 'conv-legacy-one-based',
      invocationNum: 1,
      lastUserInput: '帮我重新设计整个状态机架构方案',
    },
    {
      statePath: sPath,
      nowMs: 1_000_000 + COOLDOWN_MS * 3 + 3000,
      enableUserMarkdown: true,
    }
  );
  assert.equal(legacyTurn1.injectSteps?.length, 1);
  assert.match(legacyTurn1.injectSteps[0].systemMessage.systemMessage, /习惯微提示/);

  // 4) 空字符串 / null / undefined / false 不得被 Number() 强转为 0 而误触发或写入 sawZeroInv
  for (const [idx, badInv] of ['', null, undefined, false].entries()) {
    const cid = `conv-bad-inv-${idx}`;
    const res = evaluateHabitCoach(
      {
        conversationId: cid,
        invocationNum: badInv,
        lastUserInput: '帮我重新设计整个状态机架构方案',
      },
      {
        statePath: sPath,
        nowMs: 1_000_000 + COOLDOWN_MS * (4 + idx),
        enableUserMarkdown: true,
      }
    );
    assert.deepEqual(res, {});
    const st = JSON.parse(fs.readFileSync(sPath, 'utf8'));
    assert.equal(st.conversations[cid], undefined);
  }
});

test('Wave 11 回归：inspectTranscriptTail 自动扩窗应对 >64KB 工具输出并拒绝 step_index: null 污染', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hc-w11-'));
  try {
    const tPath = path.join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({ step_index: 12, type: 'PLANNER_RESPONSE', input_tokens: 180000, cache_read_tokens: 50000 }),
      JSON.stringify({ step_index: null, type: 'TOOL_OUTPUT', text: 'z'.repeat(80000) }),
    ];
    fs.writeFileSync(tPath, `${lines.join('\n')}\n`, 'utf8');
    const tail = inspectTranscriptTail(tPath, -1);
    assert.equal(tail.activeTokens, 230000);
    assert.equal(tail.latestStepIdx, 12);
    assert.equal(tail.latestCheckpointStep, -1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
