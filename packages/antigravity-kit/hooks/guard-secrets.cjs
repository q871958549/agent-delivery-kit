'use strict';
/**
 * Antigravity PreToolUse Hook —— 守护生产密钥与私钥文件，禁止通过 git add/commit 纳入版本控制。
 * 支持通过 ~/.config/antigravity-kit/local.env.json 中的 secretGuard.extraPatterns 扩展私有文件黑名单。
 * 100% fail-open：任何解析/非 run_command/只读查询均返回 {"decision":"allow"}。
 */
const fs = require('node:fs');
const {
  extractToolCall,
  isHookDisabled,
  loadKitConfig,
  parseEventStdin,
} = require('./lib/config-loader.cjs');

const DEFAULT_SECRET_PATTERNS = [
  'appsettings.Development.json',
  'appsettings.Production.json',
  '.env.production',
  '.env.prod',
  'alertmanager.yml',
  'external-deps.json',
  'docker/certs/',
  'tempkey.rsa',
  'tempkey.jwk',
  'id_rsa',
  'id_ed25519',
  '.pfx',
  '.pem',
  '.key',
];

const GIT_STAGING_SUBCOMMANDS = new Set(['add', 'commit', 'stage', 'update-index']);
const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
  '--list-cmds',
]);

function tokenizeShellSimple(cmd) {
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < cmd.length) {
        current += cmd[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      current += cmd[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      tokens.push('|');
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function isGitStagingCommand(cmd) {
  const tokens = tokenizeShellSimple(cmd);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const base = tok.replace(/\\/g, '/').split('/').pop().toLowerCase();
    if (base !== 'git' && base !== 'git.exe') continue;
    let j = i + 1;
    while (j < tokens.length && tokens[j] !== '|') {
      const arg = tokens[j];
      if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) {
        j += 2;
        continue;
      }
      if (/^--(?:git-dir|work-tree|namespace|super-prefix|exec-path|config-env)=/.test(arg) || /^-[Cc].+/.test(arg)) {
        j += 1;
        continue;
      }
      if (arg.startsWith('-')) {
        j += 1;
        continue;
      }
      if (GIT_STAGING_SUBCOMMANDS.has(arg.toLowerCase())) {
        return true;
      }
      break;
    }
  }
  return false;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesSecretPattern(normCmd, rawPattern) {
  const p = rawPattern.replace(/\\/g, '/').toLowerCase();
  if (!normCmd.includes(p)) return false;
  if (p === '.env.prod' || p === '.env.production') {
    const re = new RegExp(
      `${escapeRegExp(p)}(?!\\.(?:example|template)(?=$|[\\s"'\`;|&)]))(?=$|[\\s"'\`;|&)./])`,
      'i'
    );
    return re.test(normCmd);
  }
  if (p === '.pem' || p === '.key') {
    const re = new RegExp(
      `${escapeRegExp(p)}(?!\\.(?:example|sample)(?=$|[\\s"'\`;|&)]))(?=$|[\\s"'\`;|&).])`,
      'i'
    );
    return re.test(normCmd);
  }
  return true;
}

function evaluateCommand(cmd, options = {}) {
  if (typeof cmd !== 'string' || !cmd) return null;
  if (!isGitStagingCommand(cmd)) return null;

  const cfg = loadKitConfig(options);
  if (isHookDisabled(cfg, 'guard-secrets')) return null;
  const rawExtra = Array.isArray(options.extraPatterns)
    ? options.extraPatterns
    : Array.isArray(cfg.secretGuard && cfg.secretGuard.extraPatterns)
      ? cfg.secretGuard.extraPatterns
      : [];
  const extra = rawExtra
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  const patterns = [...DEFAULT_SECRET_PATTERNS, ...extra];
  const normCmd = cmd.replace(/\\/g, '/').toLowerCase();

  const hit = patterns.find((p) => matchesSecretPattern(normCmd, p));
  return hit || null;
}

if (require.main === module) {
  let out = { decision: 'allow' };
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const event = parseEventStdin(raw);
    const tc = extractToolCall(event);
    if (tc && tc.name === 'run_command') {
      const cmd = (tc.args && (tc.args.CommandLine || tc.args.command)) || '';
      const hit = evaluateCommand(cmd);
      if (hit) {
        out = {
          decision: 'deny',
          reason:
            `已拦截：命令试图把可能含真实密钥/私钥的文件「${hit}」纳入 Git。` +
            `请将其保留在 .gitignore 并只通过示例模板（如 .example）提交结构改动。`,
        };
      }
    }
  } catch {
    out = { decision: 'allow' };
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = {
  evaluateCommand,
  DEFAULT_SECRET_PATTERNS,
};
