'use strict';
/**
 * Antigravity Security Guard Hook —— 守护生产密钥、私钥文件与钩子配置，
 * 覆盖 PreToolUse (run_command / read_file / write_file / edit_file) 与 PostToolUse 输出脱敏，
 * 并支持 `--pre-commit` 模式通过 `git diff --cached --name-only` 扫描暂存文件。
 * 安全边界遵循 fail-closed：解析异常或 argsParseError 时拒绝放行。
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  extractCommandLine,
  extractFilePath,
  extractToolCall,
  isHookDisabled,
  loadKitConfig,
  parseEventStdinStrict,
} = require('./lib/config-loader.cjs');

const DEFAULT_SECRET_PATTERNS = [
  'appsettings.Development.json',
  'appsettings.Production.json',
  '.env.production',
  '.env.prod',
  '.env.local',
  '.env',
  'alertmanager.yml',
  'external-deps.json',
  'docker/certs/',
  'tempkey.rsa',
  'tempkey.jwk',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.p12',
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

const READ_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'awk',
  'sed',
  'type',
  'get-content',
  'gc',
  'base64',
  'xxd',
  'od',
  'strings',
  'nl',
  'bat',
]);

const WRITE_OR_MUTATE_COMMANDS = new Set([
  'rm',
  'mv',
  'cp',
  'chmod',
  'chown',
  'tee',
  'truncate',
  'dd',
  'install',
  'ln',
]);

const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'eval', 'cmd', 'cmd.exe', 'pwsh', 'powershell']);
const PROTECTED_RUNTIME_DIRS = [
  '/.gemini/config/plugins/antigravity-kit',
];
const PROTECTED_RUNTIME_FILES = [
  '/.config/antigravity-kit/local.env.json',
];

const SECRET_OUTPUT_PATTERNS = [
  {
    re: /-----BEGIN (?:RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----|$)/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    re: /\b(?:ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
];

function normalizeForMatch(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .toLowerCase();
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getEffectivePatterns(options = {}) {
  const cfg = options._loadedConfig || loadKitConfig(options);
  const rawExtra = Array.isArray(options.extraPatterns)
    ? options.extraPatterns
    : Array.isArray(cfg.secretGuard && cfg.secretGuard.extraPatterns)
      ? cfg.secretGuard.extraPatterns
      : [];
  const extra = rawExtra
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  return [...DEFAULT_SECRET_PATTERNS, ...extra];
}

function tokenizeShellSimple(cmd, options = {}) {
  const preserveBackslash = Boolean(options.preserveBackslash);
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;
  const src = String(cmd || '');

  const flushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < src.length) {
        if (src[i + 1] === '\n') {
          i += 1;
          continue;
        }
        if (src[i + 1] === '\r' && src[i + 2] === '\n') {
          i += 2;
          continue;
        }
        if (preserveBackslash && src[i + 1] !== '"' && src[i + 1] !== '\\') {
          current += ch;
        } else {
          current += src[i + 1];
          i += 1;
        }
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length) {
      if (src[i + 1] === '\n') {
        i += 1;
        continue;
      }
      if (src[i + 1] === '\r' && src[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (preserveBackslash && /[A-Za-z0-9._-]/.test(src[i + 1])) {
        current += '/';
        hasToken = true;
        continue;
      }
      current += src[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (ch === '#' && !hasToken) {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
        i += 1;
      }
      if (i < src.length) {
        tokens.push('|');
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '`' || ch === '\n' || ch === '\r') {
      flushToken();
      tokens.push('|');
      continue;
    }
    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flushToken();
  return tokens;
}

function splitSegments(tokens) {
  const segments = [];
  let cur = [];
  for (const tok of tokens) {
    if (tok === '|') {
      if (cur.length > 0) {
        segments.push(cur);
        cur = [];
      }
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) segments.push(cur);
  return segments;
}

function stripLeadingAssignments(seg) {
  let idx = 0;
  while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx])) {
    idx += 1;
  }
  return seg.slice(idx);
}

function extractBaseName(tok) {
  return normalizeForMatch(tok).split('/').pop() || '';
}

function parseGitCommand(seg) {
  const body = stripLeadingAssignments(seg);
  if (body.length === 0) return null;
  const base = extractBaseName(body[0]);
  if (base !== 'git' && base !== 'git.exe') return null;
  let j = 1;
  let repoDir = '';
  while (j < body.length) {
    const arg = body[j];
    if (arg === '-C' && j + 1 < body.length) {
      repoDir = body[j + 1];
      j += 2;
      continue;
    }
    if (/^-C.+/.test(arg)) {
      repoDir = arg.slice(2);
      j += 1;
      continue;
    }
    if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) {
      j += 2;
      continue;
    }
    if (/^--(?:git-dir|work-tree|namespace|super-prefix|exec-path|config-env)=/.test(arg) || /^-c.+/.test(arg)) {
      j += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      j += 1;
      continue;
    }
    return { subcommand: arg.toLowerCase(), args: body.slice(j + 1), repoDir };
  }
  return null;
}

function matchesSecretPattern(normToken, rawPattern) {
  const p = normalizeForMatch(rawPattern);
  if (!p || !normToken) return false;
  const clean = normToken.replace(/^['"]+|['"]+$/g, '');
  if (!clean) return false;
  if (p === '.env') {
    return /(?:^|\/)\.env$/.test(clean);
  }
  if (p === '.env.local') {
    const m = clean.match(/(?:^|\/)\.env\.local(.*)$/i);
    if (!m) return false;
    const tail = m[1];
    if (/^\.(?:example|template|sample)$/i.test(tail)) return false;
    return true;
  }
  if (p === '.env.prod' || p === '.env.production') {
    const m = clean.match(new RegExp(`(?:^|/)${escapeRegExp(p)}(.*)$`, 'i'));
    if (!m) return false;
    const tail = m[1];
    if (/^\.(?:example|template|sample)$/i.test(tail)) return false;
    if (tail && !/^[._/-]/.test(tail) && !/^uction/i.test(tail)) return false;
    if (p === '.env.prod' && /^uction/i.test(tail)) {
      const rest = tail.slice(6);
      if (/^\.(?:example|template|sample)$/i.test(rest)) return false;
      if (rest && !/^[._/-]/.test(rest)) return false;
    }
    return true;
  }
  if (p === '.pem' || p === '.key' || p === '.pfx' || p === '.p12') {
    const m = clean.match(new RegExp(`${escapeRegExp(p)}(.*)$`, 'i'));
    if (!m) return false;
    const tail = m[1];
    if (/^\.(?:example|sample|template)$/i.test(tail)) return false;
    return tail === '' || tail.startsWith('.');
  }
  if (p === 'id_rsa' || p === 'id_dsa' || p === 'id_ecdsa' || p === 'id_ed25519') {
    const m = clean.match(new RegExp(`(?:^|/)${escapeRegExp(p)}(.*)$`, 'i'));
    if (!m) return false;
    const tail = m[1];
    if (/^\.pub$/i.test(tail) || /^\.(?:example|sample|template)$/i.test(tail)) return false;
    return tail === '' || tail.startsWith('.') || tail.startsWith('_');
  }
  if (p.endsWith('/')) {
    return clean.includes(p);
  }
  return clean.includes(p);
}

function findPatternInTokens(tokens, patterns) {
  for (const tok of tokens) {
    const normTok = normalizeForMatch(tok);
    for (const pattern of patterns) {
      if (matchesSecretPattern(normTok, pattern)) return pattern;
    }
    const eqIdx = normTok.indexOf('=');
    if (eqIdx > 0 && eqIdx < normTok.length - 1) {
      const rhs = normTok.slice(eqIdx + 1).replace(/^@/, '');
      for (const pattern of patterns) {
        if (matchesSecretPattern(rhs, pattern)) return pattern;
      }
    }
    if (normTok.startsWith('@') && normTok.length > 1) {
      const stripped = normTok.slice(1);
      for (const pattern of patterns) {
        if (matchesSecretPattern(stripped, pattern)) return pattern;
      }
    }
  }
  return null;
}

function normalizeRuntimePath(rawPath, cwd = '') {
  let clean = String(rawPath ?? '').trim().replace(/^['"]+|['"]+$/g, '');
  if (!clean) return '';
  const home = String(os.homedir() || '/home/user').replace(/\\/g, '/');
  const expandHome = (val) =>
    String(val)
      .replace(/\$\{HOME\}/gi, home)
      .replace(/%USERPROFILE%/gi, home)
      .replace(/\$HOME(?=$|[\\/])/g, home)
      .replace(/^~(?=$|[\\/])/, home)
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/');

  let expanded = expandHome(clean);
  if (cwd && !expanded.startsWith('/') && !/^[a-zA-Z]:\//.test(expanded)) {
    const cleanCwd = expandHome(String(cwd).trim().replace(/^['"]+|['"]+$/g, ''));
    if (cleanCwd) {
      expanded = `${cleanCwd.replace(/\/+$/, '')}/${expanded}`.replace(/\/+/g, '/');
    }
  }
  let norm = path.posix.normalize(expanded).toLowerCase();
  if (norm.length > 1 && norm.endsWith('/')) {
    norm = norm.replace(/\/+$/, '') || '/';
  }
  return norm.startsWith('/') || /^[a-z]:\//.test(norm) ? norm : `/${norm}`;
}

function isProtectedConfigPath(rawPath, cwd = '') {
  const probe = normalizeRuntimePath(rawPath, cwd);
  if (!probe) return false;
  if (PROTECTED_RUNTIME_DIRS.some((dir) => probe === dir || probe.endsWith(dir) || probe.includes(`${dir}/`))) {
    return true;
  }
  return PROTECTED_RUNTIME_FILES.some((file) => probe.endsWith(file) || probe.includes(`${file}.`));
}

function isTamperingProtectedConfig(seg, rawCmd, cwd = '') {
  const body = stripLeadingAssignments(seg);
  if (body.length === 0) return false;
  const base = extractBaseName(body[0]);
  const hasProtectedArg = body.some((t) => isProtectedConfigPath(t, cwd));
  if (hasProtectedArg) {
    if (WRITE_OR_MUTATE_COMMANDS.has(base)) return true;
    if (base === 'sed' && body.some((t) => /^-i/i.test(t))) return true;
    if (base === 'perl' && body.some((t) => /^-[a-z]*i/i.test(t))) return true;
    if ((base === 'node' || base === 'python' || base === 'python3') && /writefile|write_text|unlink|remove|rename|replace/i.test(rawCmd)) {
      return true;
    }
  }
  for (let i = 0; i < body.length; i += 1) {
    const tok = body[i];
    if (tok === '>' || tok === '>>' || tok === '1>' || tok === '2>') {
      if (i + 1 < body.length && isProtectedConfigPath(body[i + 1], cwd)) return true;
    } else if (/^[12]?>>?/.test(tok) && isProtectedConfigPath(tok.replace(/^[12]?>>?/, ''), cwd)) {
      return true;
    }
  }
  return false;
}

function scanGitFilesForSecrets(cwd, gitArgs, patterns) {
  try {
    const out = execFileSync('git', gitArgs, {
      cwd: cwd || process.cwd(),
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const files = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return findPatternInTokens(files, patterns);
  } catch {
    return null;
  }
}

function isBulkGitAdd(args) {
  return args.some((a) => a === '.' || a === '-A' || a === '--all' || a === '-u' || a === '--update');
}

function isCommitAll(args) {
  return args.some((a) => a === '-a' || a === '--all' || /^-[a-z]*a[a-z]*$/i.test(a) && !a.startsWith('--'));
}

function isWrappedShellExec(seg) {
  const body = stripLeadingAssignments(seg);
  if (body.length < 2) return null;
  const base = extractBaseName(body[0]);
  if (base === 'eval') {
    return body.slice(1).join(' ');
  }
  if (SHELL_WRAPPERS.has(base)) {
    for (let i = 1; i < body.length; i += 1) {
      if (body[i] === '-c' || body[i] === '-lc' || body[i] === '/c' || body[i] === '-Command') {
        return body.slice(i + 1).join(' ');
      }
    }
  }
  return null;
}

function evaluateCommand(cmd, options = {}, _depth = 0) {
  if (typeof cmd !== 'string' || !cmd) return null;
  if (_depth > 4) return 'obfuscated-shell-nesting';

  const cfg = options._loadedConfig || loadKitConfig(options);
  if (isHookDisabled(cfg, 'guard-secrets')) return null;
  const patterns = getEffectivePatterns({ ...options, _loadedConfig: cfg });
  const tokens = tokenizeShellSimple(cmd);
  const winTokens = cmd.includes('\\') ? tokenizeShellSimple(cmd, { preserveBackslash: true }) : null;
  const segments = splitSegments(tokens);
  const winSegments = winTokens ? splitSegments(winTokens) : null;

  const inspectSegments = (segs) => {
    for (let s = 0; s < segs.length; s += 1) {
      const seg = segs[s];
      const body = stripLeadingAssignments(seg);
      if (body.length === 0) continue;

      // 1. Protect runtime plugin directory and local.env.json from silent agent tampering
      if (isTamperingProtectedConfig(seg, cmd, options.cwd || '')) {
        return 'protected-guard-config';
      }

      // 2. Unwrap shell -c / eval invocations recursively
      const inner = isWrappedShellExec(seg);
      if (inner) {
        const innerHit = evaluateCommand(inner, { ...options, _loadedConfig: cfg }, _depth + 1);
        if (innerHit) return innerHit;
      }

      // 3. Guard `base64 ... | sh` obfuscated execution pipelines
      const base = extractBaseName(body[0]);
      if (base === 'base64' && s + 1 < segs.length) {
        const nextBody = stripLeadingAssignments(segs[s + 1]);
        if (nextBody.length > 0 && SHELL_WRAPPERS.has(extractBaseName(nextBody[0]))) {
          return 'encoded-shell-pipeline';
        }
      }

      // 4. Check git alias masking (`alias x=git`)
      if (base === 'alias' && body.some((t) => /=\s*(?:\/[^\s]*\/)?git(?:\.exe)?\b/i.test(t))) {
        return 'git-alias-bypass';
      }

      // 5. Git staging commands (explicit token check + staged/bulk index check)
      const gitCmd = parseGitCommand(seg);
      if (gitCmd && GIT_STAGING_SUBCOMMANDS.has(gitCmd.subcommand)) {
        const directHit = findPatternInTokens(gitCmd.args, patterns);
        if (directHit) return directHit;

        const repoCwd = gitCmd.repoDir || options.cwd || '';
        if (options.checkStaged !== false && repoCwd) {
          if (gitCmd.subcommand === 'commit' || gitCmd.subcommand === 'stage') {
            const stagedHit = scanGitFilesForSecrets(repoCwd, ['diff', '--cached', '--name-only'], patterns);
            if (stagedHit) return stagedHit;
          }
          if (
            (gitCmd.subcommand === 'add' && isBulkGitAdd(gitCmd.args)) ||
            (gitCmd.subcommand === 'commit' && isCommitAll(gitCmd.args))
          ) {
            const modifiedHit = scanGitFilesForSecrets(repoCwd, ['diff', '--name-only'], patterns);
            if (modifiedHit) return modifiedHit;
            if (gitCmd.subcommand === 'add') {
              const untrackedHit = scanGitFilesForSecrets(
                repoCwd,
                ['ls-files', '--others', '--exclude-standard'],
                patterns
              );
              if (untrackedHit) return untrackedHit;
            }
          }
        }
        continue;
      }

      // 6. Direct credential reads via run_command (excluding git diff/log/status)
      if (READ_COMMANDS.has(base)) {
        const hit = findPatternInTokens(body.slice(1), patterns);
        if (hit) return hit;
      }
      if (base === 'curl' || base === 'wget') {
        const hit = findPatternInTokens(body.slice(1), patterns);
        if (hit) return hit;
      }
    }
    return null;
  };

  return inspectSegments(segments) || (winSegments ? inspectSegments(winSegments) : null);
}

function evaluateFileAccess(filePath, toolName, options = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) return null;
  const cfg = options._loadedConfig || loadKitConfig(options);
  if (isHookDisabled(cfg, 'guard-secrets')) return null;

  if (toolName === 'write_file' || toolName === 'edit_file') {
    if (isProtectedConfigPath(raw, options.cwd || '')) {
      return 'protected-guard-config';
    }
    return null;
  }

  if (toolName === 'read_file') {
    const patterns = getEffectivePatterns({ ...options, _loadedConfig: cfg });
    return findPatternInTokens([raw], patterns);
  }
  return null;
}

function redactSecrets(text) {
  let out = String(text ?? '');
  for (const rule of SECRET_OUTPUT_PATTERNS) {
    out = out.replace(rule.re, rule.replacement);
  }
  return out;
}

function scanPreCommit(cwd = process.cwd(), options = {}) {
  const patterns = getEffectivePatterns(options);
  const nameHit = scanGitFilesForSecrets(cwd, ['diff', '--cached', '--name-only'], patterns);
  if (nameHit) return { ok: false, reason: `staged secret file matched: ${nameHit}` };
  try {
    const diffOut = execFileSync('git', ['diff', '--cached', '-U0'], {
      cwd,
      encoding: 'utf8',
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const addedLines = diffOut
      .split(/\r?\n/)
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .join('\n');
    for (const rule of SECRET_OUTPUT_PATTERNS) {
      rule.re.lastIndex = 0;
      if (rule.re.test(addedLines)) {
        return { ok: false, reason: `staged diff contains secret material (${rule.replacement})` };
      }
    }
  } catch {
    return { ok: true, reason: 'no-staged-diff' };
  }
  return { ok: true, reason: 'clean' };
}

function handleHookEvent(raw, isPostPhase) {
  const parsed = parseEventStdinStrict(raw);
  if (!parsed.ok) {
    return isPostPhase
      ? {}
      : { decision: 'deny', reason: '已拦截（fail-closed）：guard-secrets 无法解析输入事件 JSON。' };
  }
  const event = parsed.event;
  const tc = extractToolCall(event);
  if (!tc) return isPostPhase ? {} : { decision: 'allow' };
  if (tc.argsParseError) {
    return isPostPhase
      ? {}
      : { decision: 'deny', reason: '已拦截（fail-closed）：guard-secrets 检测到工具参数解析失败。' };
  }

  if (isPostPhase || event.hookEventName === 'PostToolUse' || event.toolResult !== undefined) {
    const rawResult =
      event.toolResult !== undefined
        ? event.toolResult
        : event.tool_response !== undefined
          ? event.tool_response
          : event.result;
    if (typeof rawResult === 'string') {
      const redacted = redactSecrets(rawResult);
      if (redacted !== rawResult) {
        return { overwriteResult: redacted };
      }
    }
    return {};
  }

  const cwd = event.cwd || event.workingDirectory || '';
  if (tc.name === 'run_command') {
    const cmd = extractCommandLine(tc.args);
    const hit = evaluateCommand(cmd, { cwd });
    if (hit === 'protected-guard-config') {
      return {
        decision: 'ask',
        reason: '修改已生效的运行态插件或 local.env.json 配置需你确认放行（可勾选本会话始终允许，无需关闭插件；开源源码仓不受此限制）。',
      };
    }
    if (hit) {
      return {
        decision: 'deny',
        reason:
          `已拦截：命令触发密钥/配置守卫（${hit}）。` +
          '请将真实密钥保留在 .gitignore 并仅提交 .example 模板，切勿读取凭据或篡改安全钩子配置。',
      };
    }
  } else if (tc.name === 'read_file' || tc.name === 'write_file' || tc.name === 'edit_file') {
    const fp = extractFilePath(tc.args);
    const hit = evaluateFileAccess(fp, tc.name, { cwd });
    if (hit === 'protected-guard-config') {
      return {
        decision: 'ask',
        reason: '修改已生效的运行态插件或 local.env.json 配置需你确认放行（可勾选本会话始终允许，无需关闭插件；开源源码仓不受此限制）。',
      };
    }
    if (hit) {
      return {
        decision: 'deny',
        reason: `已拦截：${tc.name} 触及受保护的密钥或安全钩子路径（${hit}）。`,
      };
    }
  }
  return { decision: 'allow' };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--pre-commit')) {
    const scan = scanPreCommit(process.cwd());
    if (!scan.ok) {
      process.stderr.write(`guard-secrets pre-commit blocked: ${scan.reason}\n`);
      process.exitCode = 1;
    } else {
      process.exitCode = 0;
    }
  } else {
    const isPostPhase = argv.includes('--post') || (argv.indexOf('--phase') >= 0 && argv[argv.indexOf('--phase') + 1] === 'post');
    let out = isPostPhase ? {} : { decision: 'allow' };
    try {
      const raw = fs.readFileSync(0, 'utf8');
      out = handleHookEvent(raw, isPostPhase);
    } catch {
      out = isPostPhase
        ? {}
        : { decision: 'deny', reason: '已拦截（fail-closed）：guard-secrets 执行异常。' };
    }
    process.stdout.write(JSON.stringify(out));
  }
}

module.exports = {
  evaluateCommand,
  evaluateFileAccess,
  redactSecrets,
  scanPreCommit,
  handleHookEvent,
  tokenizeShellSimple,
  DEFAULT_SECRET_PATTERNS,
};
