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
  readActiveClaimAndPrAnchor,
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
