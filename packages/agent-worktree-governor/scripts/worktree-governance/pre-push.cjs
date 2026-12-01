#!/usr/bin/env node
'use strict';

// Git 原生 pre-push：只约束当前共享仓库的新入口，不替代服务器权限。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
class PolicyError extends Error {}
const full = value => path.resolve(value).replace(/[\\/]+$/, '').toLowerCase();
const zero = value => /^0{40,64}$/.test(value);
const oid = value => /^[a-f0-9]{40,64}$/.test(value);

function allowedGiteaAuthority(policy) {
  const raw = typeof policy?.GiteaBaseUrl === 'string' ? policy.GiteaBaseUrl.trim() : '';
  if (!raw) return '';
  let parsed;
  try { parsed = new URL(raw); }
  catch { throw new PolicyError('策略中的 Gitea 地址格式无效'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new PolicyError('策略中的 Gitea 地址必须为无凭据 HTTPS');
  }
  return parsed.host.toLowerCase();
}

function remoteIdentity(value, policy = null) {
  const scp = /^git@github\.com:([^\s]+)$/i.exec(value);
  if (scp) return 'github:' + scp[1].replace(/\.git$/, '').toLowerCase();
  if (/^https:\/\//i.test(value) || /^ssh:\/\//i.test(value)) {
    const url = new URL(value);
    const repoPath = url.pathname.replace(/^\/+|\.git$|\/+$/g, '').toLowerCase();
    if (url.hostname.toLowerCase() === 'github.com') return 'github:' + repoPath;
    const giteaHost = allowedGiteaAuthority(policy);
    if (url.protocol === 'https:' && giteaHost && url.host.toLowerCase() === giteaHost) {
      return 'gitea:' + giteaHost + '/' + repoPath;
    }
    throw new PolicyError('远端不在已配置的允许主机内');
  }
  // 本地隔离回归使用；生产策略不配置 local 目标。
  if (path.isAbsolute(value)) return 'local:' + full(value);
  throw new PolicyError('不能识别远端，拒绝推送');
}

function checkTargetBranchWorktreesSafe(git, targetBranch, remoteOid, currentRoot) {
  const raw = git(['-C', currentRoot, 'worktree', 'list', '--porcelain']);
  const lines = raw.split(/\r?\n/);
  lines.push('');
  let curWt = '';
  let curBr = '';
  const targetRef = 'refs/heads/' + targetBranch;
  for (const line of lines) {
    if (!line.trim()) {
      if (curWt && curBr === targetRef && full(curWt) !== full(currentRoot) && fs.existsSync(curWt)) {
        const dirty = git(['-C', curWt, 'status', '--porcelain']);
        if (dirty) throw new PolicyError('目标分支本地工作树存在未提交改动，Refinery 拒绝代推');
        const gitDirRaw = git(['-C', curWt, 'rev-parse', '--git-dir']);
        const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.join(curWt, gitDirRaw);
        for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']) {
          if (fs.existsSync(path.join(gitDir, marker))) {
            throw new PolicyError('目标分支本地工作树正在执行合并或变基，Refinery 拒绝代推');
          }
        }
        const wtHead = git(['-C', curWt, 'rev-parse', 'HEAD']);
        if (wtHead !== remoteOid) {
          try {
            git(['merge-base', '--is-ancestor', wtHead, remoteOid]);
          } catch {
            throw new PolicyError('目标分支本地工作树存在领先或分叉的未推送提交，Refinery 拒绝代推');
          }
        }
      }
      curWt = '';
      curBr = '';
      continue;
    }
    if (line.startsWith('worktree ')) curWt = line.slice('worktree '.length).trim();
    else if (line.startsWith('branch ')) curBr = line.slice('branch '.length).trim();
  }
}

function validate({ policy, common, root, branch, head, lease, updates, remote, targetBranchSafeCheck }) {
  if (policy.SchemaVersion !== 1 || policy.Mode !== 'registered-new-branches') throw new PolicyError('入口策略版本不受支持');
  if (full(policy.GitCommonDirectory) !== full(common)) throw new PolicyError('入口策略不属于当前共享仓库');
  if (!policy.RemoteIdentities.includes(remoteIdentity(remote, policy))) throw new PolicyError('远端不在允许列表，先由治理持有者确认');
  const legacy = policy.LegacyWorktrees.some(row => full(row.Path) === full(root) && row.Branch === branch);
  const active = lease && full(lease.Path) === full(root) && lease.Branch === branch && lease.State === 'active' &&
    typeof lease.Owner === 'string' && lease.Owner.trim() && typeof lease.TaskId === 'string' && lease.TaskId.trim();
  for (const update of updates) {
    if (!oid(update.localOid) || !oid(update.remoteOid)) throw new PolicyError('推送引用格式异常');
    if (!update.remoteRef.startsWith('refs/heads/')) continue; // 保持既有发布标签流程。
    if (zero(update.localOid)) throw new PolicyError('普通任务不能删除远端分支；需经保全与精确 SHA 回收流程');
    if (!branch || !['refs/heads/' + branch, 'HEAD'].includes(update.localRef) || update.localOid !== head) throw new PolicyError('仅允许推送当前任务分支的当前 HEAD，禁止批量/跨分支重推');
    const target = update.remoteRef.slice('refs/heads/'.length);
    if (target !== branch) {
      const refineryDelegated = Boolean(
        active &&
        lease.Role === 'refinery' &&
        typeof lease.TargetBranch === 'string' &&
        lease.TargetBranch === target &&
        /^refinery-pr-\d+/.test(lease.TaskId) &&
        target !== policy.BaseBranch &&
        !zero(update.remoteOid) &&
        updates.length === 1
      );
      if (!refineryDelegated) throw new PolicyError('禁止把当前任务推到其他分支');
      if (typeof targetBranchSafeCheck !== 'function') throw new PolicyError('缺少目标分支安全校验，Refinery 拒绝代推');
      targetBranchSafeCheck(target, update.remoteOid);
      continue;
    }
    if (target === policy.BaseBranch) {
      if (!policy.IntegrationPaths.some(value => full(value) === full(root))) throw new PolicyError('主分支仅允许既有受控集成检出推送');
      continue;
    }
    if (lease && !active) throw new PolicyError('任务已释放或登记与当前分支不一致；先由当前持有者 Start');
    if (zero(update.remoteOid)) {
      if (!active) throw new PolicyError('创建远端分支前必须登记 active 的 Owner/TaskId/Path/Branch');
      if (policy.RetiredBranches.includes(target) || policy.RetiredHeads.includes(update.localOid)) throw new PolicyError('禁止重新创建已合并的旧源分支；新任务使用新分支');
    } else if (!active && !legacy) {
      throw new PolicyError('工作树未登记且不属于安装前的既有任务，先 Start');
    }
  }
}

function checkLiveHistory(policy, branch, remote, lookup) {
  const id = remoteIdentity(remote, policy);
  let repoSlug = '';
  if (id.startsWith('github:')) {
    repoSlug = policy.GitHubRepository || '';
  } else if (id.startsWith('gitea:')) {
    allowedGiteaAuthority(policy);
    repoSlug = policy.GiteaRepository || '';
  } else {
    return;
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug)) throw new PolicyError('缺少可核验的仓库标识');
  let history;
  try { history = lookup(repoSlug, branch, policy); }
  catch { throw new PolicyError('新分支合并历史查询失败，拒绝创建；网络恢复后重试'); }
  if (!Array.isArray(history)) throw new PolicyError('新分支合并历史返回异常，拒绝创建');
  if (history.length) throw new PolicyError('该源分支已合并，禁止再次创建；新任务使用新分支');
}

function lookupGiteaMergedHistory(repository, branch, policy) {
  const baseUrl = String(policy.GiteaBaseUrl || '').trim().replace(/\/+$/, '');
  const defaultTokFile = path.join(os.homedir(), '.config', 'han-gitea', 'token');
  const tokenFile = (process.env.GITEA_TOKEN_FILE || '').trim() || (fs.existsSync(defaultTokFile) ? defaultTokFile : '');
  const token = tokenFile && fs.existsSync(tokenFile)
    ? fs.readFileSync(tokenFile, 'utf8').trim()
    : (process.env.GITEA_TOKEN || '').trim();
  if (!token) throw new Error('missing gitea token');
  const probe = `
    const https = require('node:https');
    const baseUrl = process.env._WG_GITEA_BASE;
    const repo = process.env._WG_GITEA_REPO;
    const branch = process.env._WG_GITEA_BRANCH;
    const token = process.env._WG_GITEA_TOKEN;
    function getPage(page) {
      return new Promise((resolve, reject) => {
        const u = new URL(baseUrl + '/api/v1/repos/' + repo + '/pulls?state=closed&limit=50&page=' + page);
        const req = https.request(u, {
          method: 'GET',
          headers: { Authorization: 'token ' + token, Accept: 'application/json' },
          timeout: 15000
        }, res => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { body += chunk; });
          res.on('end', () => {
            if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('HTTP ' + res.statusCode));
            try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
          });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
      });
    }
    (async () => {
      const matched = [];
      for (let page = 1; page <= 10; page++) {
        const rows = await getPage(page);
        if (!Array.isArray(rows)) throw new Error('non-array');
        for (const pr of rows) {
          if (pr && pr.merged === true && pr.head && pr.head.ref === branch) {
            matched.push({ number: pr.number });
          }
        }
        if (matched.length || rows.length < 50) break;
      }
      process.stdout.write(JSON.stringify(matched));
    })().catch(() => { process.exit(1); });
  `;
  const raw = execFileSync(process.execPath, ['-e', probe], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 20000,
    env: {
      ...process.env,
      _WG_GITEA_BASE: baseUrl,
      _WG_GITEA_REPO: repository,
      _WG_GITEA_BRANCH: branch,
      _WG_GITEA_TOKEN: token
    }
  });
  return JSON.parse(raw);
}

function main() {
  const index = process.argv.indexOf('--policy');
  if (index < 0 || !process.argv[index + 1]) throw new PolicyError('缺少稳定入口策略');
  const policy = JSON.parse(fs.readFileSync(process.argv[index + 1], 'utf8').replace(/^\uFEFF/, ''));
  const remote = process.argv[index + 3]; // --policy 文件之后是 Git 传来的 remote-name remote-location。
  if (!remote) throw new PolicyError('缺少 Git 远端参数');
  const git = args => execFileSync('git', ['--no-optional-locks', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
  }).trim();
  const root = git(['rev-parse', '--show-toplevel']);
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  let branch;
  try { branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']); }
  catch (error) { if (error.status !== 1) throw error; branch = ''; }
  const head = git(['rev-parse', 'HEAD']);
  const key = crypto.createHash('sha256').update(full(root)).digest('hex');
  const leaseFile = path.join(policy.StateRoot, 'leases', key + '.json');
  const lease = fs.existsSync(leaseFile) ? JSON.parse(fs.readFileSync(leaseFile, 'utf8').replace(/^\uFEFF/, '')) : null;
  const input = fs.readFileSync(0, 'utf8');
  if (input.length > 1024 * 1024) throw new PolicyError('推送引用数量异常');
  const updates = input.split(/\r?\n/).filter(Boolean).map(line => {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4) throw new PolicyError('推送引用格式异常');
    return { localRef: parts[0], localOid: parts[1], remoteRef: parts[2], remoteOid: parts[3] };
  });
  const cleanEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_SUPER_PREFIX']) {
    delete cleanEnv[k];
  }
  const gitClean = args => execFileSync('git', ['--no-optional-locks', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
    env: cleanEnv
  }).trim();
  validate({
    policy,
    common,
    root,
    branch,
    head,
    lease,
    updates,
    remote,
    targetBranchSafeCheck: (target, remoteOid) => checkTargetBranchWorktreesSafe(gitClean, target, remoteOid, root),
  });
  if (updates.some(row => row.remoteRef.startsWith('refs/heads/') && zero(row.remoteOid))) {
    const id = remoteIdentity(remote, policy);
    const liveLookup = id.startsWith('gitea:')
      ? lookupGiteaMergedHistory
      : (repository, source) => JSON.parse(execFileSync('gh', [
          'pr', 'list', '--repo', repository, '--state', 'merged', '--head', source, '--limit', '1', '--json', 'number'
        ], { encoding:'utf8', stdio:['ignore','pipe','ignore'], timeout:20000, env:{...process.env,GH_PROMPT_DISABLED:'1'} }));
    checkLiveHistory(policy, branch, remote, liveLookup);
  }
}

module.exports = { validate, remoteIdentity, checkLiveHistory, checkTargetBranchWorktreesSafe };
if (require.main === module) {
  try { main(); }
  catch (error) {
    // 不回显工具 stderr、远端 URL、原始输入或配置内容，避免带出凭据。
    const known = error instanceof PolicyError ? error.message : '本地元数据读取失败';
    process.stderr.write('工作树入口拒绝：' + known + '\n');
    process.exitCode = 1;
  }
}
