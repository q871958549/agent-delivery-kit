import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TEXT_EXT_ALLOWLIST = new Set([
  '.md',
  '.txt',
  '.json',
  '.yml',
  '.yaml',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.ps1',
  '.psm1',
  '.sh',
  '.cmd',
  '.bat',
  '.example',
]);

const SKIP_BINARY_DIRS = new Set(['node_modules', '.git', '__pycache__']);

function buildBaselineRules() {
  return [
    {
      id: 'credential-or-private-key',
      regex: /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/,
      description: 'Credential token or private key material',
    },
    {
      id: 'private-rfc1918-ipv4',
      regex: /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/,
      description: 'Private RFC1918 IPv4 address outside explicit examples/tests',
      exemptPrefixes: ['examples/', 'templates/'],
      allowLineRegex: /(?:192\.168\.(?:0|1)\.1\b|sanitize-ignore)/,
    },
    {
      id: 'local-user-home-path',
      regex: /(?:[A-Za-z]:[\\/]Users[\\/](?!(?:developer|dev|example|user|yourname|runneradmin|Public)\b)[A-Za-z0-9._-]+|\/home\/(?!(?:developer|dev|example|user|runner|ci-runner|ubuntu)\b)[a-z0-9._-]+\/)/,
      description: 'Machine-specific developer home directory path',
    },
  ];
}

export function getDefaultExtraRulesPath() {
  const fromEnv = String(process.env.SANITIZE_EXTRA_RULES_FILE || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), '.config', 'antigravity-kit', 'sanitize-rules.local.json');
}

export function loadExtraRules(extraRulesFile) {
  const target = extraRulesFile || getDefaultExtraRulesPath();
  try {
    if (!target || !fs.existsSync(target)) return [];
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.rules) ? parsed.rules : [];
    const compiled = [];
    for (const item of list) {
      if (!item || typeof item.pattern !== 'string' || !item.pattern) continue;
      compiled.push({
        id: String(item.id || 'local-extra-rule'),
        regex: new RegExp(item.pattern, String(item.flags || 'i')),
        description: String(item.description || 'Matched local sanitization rule'),
        exemptPrefixes: Array.isArray(item.exemptPrefixes) ? item.exemptPrefixes.map(String) : [],
      });
    }
    return compiled;
  } catch {
    return [];
  }
}

function shouldScanFile(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  const parts = norm.split('/');
  if (parts.some((p) => SKIP_BINARY_DIRS.has(p))) return false;
  const base = path.basename(norm);
  if (base === 'LICENSE' || base === 'CHANGELOG.md') return true;
  const ext = path.extname(base).toLowerCase();
  return TEXT_EXT_ALLOWLIST.has(ext);
}

function collectCandidateFiles(repoRoot) {
  try {
    const out = execFileSync(
      'git',
      ['-C', repoRoot, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return out
      .split('\0')
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_BINARY_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          files.push(path.relative(repoRoot, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(repoRoot);
    return files;
  }
}

export function scanRepository(repoRoot, options = {}) {
  const baseRules = buildBaselineRules();
  const extraRules = Array.isArray(options.extraRules)
    ? options.extraRules
    : loadExtraRules(options.extraRulesFile);
  const rules = [...baseRules, ...extraRules];
  const candidates = collectCandidateFiles(repoRoot).filter(shouldScanFile);
  const findings = [];

  for (const rel of candidates) {
    const full = path.join(repoRoot, rel);
    let content;
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }

    const normRel = rel.replace(/\\/g, '/');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of rules) {
        if (
          Array.isArray(rule.exemptPrefixes) &&
          rule.exemptPrefixes.some((p) => normRel.startsWith(p))
        ) {
          continue;
        }
        if (rule.allowLineRegex && rule.allowLineRegex.test(line)) {
          continue;
        }
        if (rule.regex.test(line)) {
          findings.push({
            file: normRel,
            line: i + 1,
            ruleId: rule.id,
            description: rule.description,
          });
        }
      }
    }
  }

  return {
    scannedFiles: candidates.length,
    extraRulesLoaded: extraRules.length,
    findings,
    ok: findings.length === 0,
  };
}

function main() {
  const args = process.argv.slice(2);
  const rootFlagIdx = args.indexOf('--root');
  const repoRoot =
    rootFlagIdx >= 0 && args[rootFlagIdx + 1]
      ? path.resolve(args[rootFlagIdx + 1])
      : path.resolve(process.cwd());
  const extraIdx = args.indexOf('--extra-rules');
  const extraRulesFile = extraIdx >= 0 && args[extraIdx + 1] ? path.resolve(args[extraIdx + 1]) : undefined;
  const asJson = args.includes('--json');

  const result = scanRepository(repoRoot, { extraRulesFile });
  if (asJson) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else if (result.ok) {
    process.stdout.write(
      `Public sanitization gate PASSED (${result.scannedFiles} files scanned, ${result.extraRulesLoaded} local rule(s) active, 0 findings).\n`
    );
  } else {
    process.stderr.write(
      `Public sanitization gate FAILED (${result.findings.length} finding(s) across ${result.scannedFiles} files):\n`
    );
    for (const f of result.findings) {
      process.stderr.write(`  - ${f.file}:${f.line} [${f.ruleId}] ${f.description}\n`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main();
}
