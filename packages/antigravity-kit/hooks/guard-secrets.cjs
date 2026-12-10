'use strict';
/**
 * Antigravity PreToolUse Hook —— 守护生产密钥与私钥文件，禁止通过 git add/commit 纳入版本控制。
 * 支持通过 ~/.config/antigravity-kit/local.env.json 中的 secretGuard.extraPatterns 扩展私有文件黑名单。
 * 100% fail-open：任何解析/非 run_command/只读查询均返回 {"decision":"allow"}。
 */
const fs = require('node:fs');
const { isHookDisabled, loadKitConfig } = require('./lib/config-loader.cjs');

const DEFAULT_SECRET_PATTERNS = [
  'appsettings.Development.json',
  'appsettings.Production.json',
  '.env.prod',
  '.env.production',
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

function evaluateCommand(cmd, options = {}) {
  if (typeof cmd !== 'string' || !cmd) return null;
  if (!/\bgit\s+(add|commit)\b/i.test(cmd)) return null;

  const cfg = loadKitConfig(options);
  if (isHookDisabled(cfg, 'guard-secrets')) return null;
  const extra = Array.isArray(options.extraPatterns)
    ? options.extraPatterns
    : Array.isArray(cfg.secretGuard && cfg.secretGuard.extraPatterns)
      ? cfg.secretGuard.extraPatterns
      : [];
  const patterns = [...DEFAULT_SECRET_PATTERNS, ...extra.map(String).filter(Boolean)];

  const hit = patterns.find((p) => {
    if (!cmd.includes(p)) return false;
    if (p === '.env.prod') return /\.env\.prod(?!\.example|\.template)/.test(cmd);
    if (p === '.env.production') return /\.env\.production(?!\.example|\.template)/.test(cmd);
    if (p === '.pem' || p === '.key') {
      return new RegExp(`\\${p}(?![\\w.-]*\\.(?:example|sample))`, 'i').test(cmd);
    }
    return true;
  });
  return hit || null;
}

if (require.main === module) {
  let out = { decision: 'allow' };
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const event = JSON.parse(raw || '{}');
    const tc = event && event.toolCall;
    if (tc && /^run_command$/i.test(tc.name || '')) {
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
