'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validate, checkLiveHistory, remoteIdentity } = require('./pre-push.cjs');

test('安装后新合并的 PR 也立即阻止重新建源分支', () => {
  const policy = { GitHubRepository:'example/private-project' };
  const remote = 'https://github.com/example/private-project.git';
  let merged = false;
  const lookup = () => merged ? [{number:123}] : [];
  checkLiveHistory(policy, 'codex/task', remote, lookup);
  merged = true;
  assert.throws(() => checkLiveHistory(policy, 'codex/task', remote, lookup), /已合并/);
});
test('网络失败、非数组响应、缺少仓库标识均不得降级放行', () => {
  const remote='git@github.com:example/private-project.git';
  const policy={GitHubRepository:'example/private-project'};
  assert.throws(() => checkLiveHistory(policy,'codex/task',remote,()=>{throw new Error('网络失败')}), /查询失败/);
  assert.throws(() => checkLiveHistory(policy,'codex/task',remote,()=>({})), /返回异常/);
  assert.throws(() => checkLiveHistory({},'codex/task',remote,()=>[]), /仓库标识/);
});
test('远端身份忽略传输用户信息且不接受相似域名', () => {
  assert.equal(remoteIdentity('https://unused:placeholder@github.com/example/private-project.git'),'github:example/private-project');
  assert.equal(remoteIdentity('ssh://git@github.com/example/private-project.git'),'github:example/private-project');
  assert.throws(() => remoteIdentity('https://github.com.invalid/example/private-project.git'), /主机/);
});
test('受信 HTTPS Gitea 远端身份严格校验协议、主机端口并忽略传输用户信息', () => {
  const policy = { GiteaBaseUrl: 'https://git.example.com:3443', GiteaRepository: 'acme/demo-platform' };
  assert.equal(
    remoteIdentity('https://tmy:placeholder@git.example.com:3443/acme/demo-platform.git', policy),
    'gitea:git.example.com:3443/acme/demo-platform'
  );
  assert.throws(() => remoteIdentity('http://git.example.com:3443/acme/demo-platform.git', policy), /识别远端/);
  assert.throws(() => remoteIdentity('https://git.example.com.invalid:3443/acme/demo-platform.git', policy), /主机/);
  assert.throws(() => remoteIdentity('https://git.example.com:3000/acme/demo-platform.git', policy), /主机/);
});
test('Gitea 远端实时合并历史同样阻断重建且网络异常不得降级放行', () => {
  const policy = { GiteaBaseUrl: 'https://git.example.com:3443', GiteaRepository: 'acme/demo-platform' };
  const remote = 'https://git.example.com:3443/acme/demo-platform.git';
  let merged = false;
  const lookup = () => merged ? [{ number: 1 }] : [];
  checkLiveHistory(policy, 'codex/gitea-task', remote, lookup);
  merged = true;
  assert.throws(() => checkLiveHistory(policy, 'codex/gitea-task', remote, lookup), /已合并/);
  assert.throws(() => checkLiveHistory(policy, 'codex/gitea-task', remote, () => { throw new Error('网络失败'); }), /查询失败/);
  assert.throws(() => checkLiveHistory(policy, 'codex/gitea-task', remote, () => ({})), /返回异常/);
  assert.throws(() => checkLiveHistory({ GiteaBaseUrl: policy.GiteaBaseUrl }, 'codex/gitea-task', remote, () => []), /仓库标识/);
});

test('Refinery 受控代推规则严格限定角色、目标分支、已有远端、单分支与安全校验', () => {
  const oid1 = '1'.repeat(40);
  const oid2 = '2'.repeat(40);
  const zeroOid = '0'.repeat(40);
  const basePolicy = {
    SchemaVersion: 1,
    Mode: 'registered-new-branches',
    GitCommonDirectory: 'C:/AcmeDev/AcmePlatform/.git',
    BaseBranch: 'master',
    GiteaBaseUrl: 'https://git.example.com:3443',
    RemoteIdentities: ['gitea:git.example.com:3443/acme/demo-platform'],
    LegacyWorktrees: [],
    IntegrationPaths: ['C:/AcmeDev/AcmePlatform'],
    RetiredBranches: [],
    RetiredHeads: [],
  };
  const remote = 'https://git.example.com:3443/acme/demo-platform.git';
  const root = 'C:/AcmeDev/.worktrees/refinery-pr-161-r2';
  const branch = 'codex/refinery-pr-161-r2';
  const refineryLease = {
    Path: root,
    Branch: branch,
    State: 'active',
    Owner: 'refinery-session',
    TaskId: 'refinery-pr-161-r2',
    Role: 'refinery',
    TargetBranch: 'codex/feat-x',
  };

  // 1. 合法 Refinery 代推放行
  let checkedTarget = '';
  validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: refineryLease,
    updates: [{ localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/codex/feat-x', remoteOid: oid2 }],
    remote,
    targetBranchSafeCheck: (t, r) => { checkedTarget = `${t}:${r}`; },
  });
  assert.equal(checkedTarget, `codex/feat-x:${oid2}`);

  // 2. 禁止 Refinery 推向 master
  assert.throws(() => validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: { ...refineryLease, TargetBranch: 'master' },
    updates: [{ localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/master', remoteOid: oid2 }],
    remote,
    targetBranchSafeCheck: () => {},
  }), /禁止把当前任务推到其他分支/);

  // 3. 禁止推向非 TargetBranch
  assert.throws(() => validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: refineryLease,
    updates: [{ localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/codex/other', remoteOid: oid2 }],
    remote,
    targetBranchSafeCheck: () => {},
  }), /禁止把当前任务推到其他分支/);

  // 4. 禁止 Refinery 创建新远端分支
  assert.throws(() => validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: refineryLease,
    updates: [{ localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/codex/feat-x', remoteOid: zeroOid }],
    remote,
    targetBranchSafeCheck: () => {},
  }), /禁止把当前任务推到其他分支/);

  // 5. 禁止 Refinery 删除远端分支
  assert.throws(() => validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: refineryLease,
    updates: [{ localRef: 'refs/heads/' + branch, localOid: zeroOid, remoteRef: 'refs/heads/codex/feat-x', remoteOid: oid2 }],
    remote,
    targetBranchSafeCheck: () => {},
  }), /不能删除远端分支/);

  // 6. 缺少或未通过目标分支安全校验必须拒绝
  assert.throws(() => validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: refineryLease,
    updates: [{ localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/codex/feat-x', remoteOid: oid2 }],
    remote,
  }), /缺少目标分支安全校验/);
  assert.throws(() => validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: refineryLease,
    updates: [{ localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/codex/feat-x', remoteOid: oid2 }],
    remote,
    targetBranchSafeCheck: () => { throw new Error('dirty_target'); },
  }), /dirty_target/);

  // 7. 禁止 Refinery 批量多分支推送
  assert.throws(() => validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: refineryLease,
    updates: [
      { localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/codex/feat-x', remoteOid: oid2 },
      { localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/' + branch, remoteOid: oid2 },
    ],
    remote,
    targetBranchSafeCheck: () => {},
  }), /禁止把当前任务推到其他分支/);

  // 8. 普通开发租约仍禁止跨分支推送
  assert.throws(() => validate({
    policy: basePolicy,
    common: basePolicy.GitCommonDirectory,
    root,
    branch,
    head: oid1,
    lease: { Path: root, Branch: branch, State: 'active', Owner: 'dev', TaskId: 'normal-task' },
    updates: [{ localRef: 'HEAD', localOid: oid1, remoteRef: 'refs/heads/codex/feat-x', remoteOid: oid2 }],
    remote,
    targetBranchSafeCheck: () => {},
  }), /禁止把当前任务推到其他分支/);
});
