'use strict';
/**
 * Cross-platform transparent verbose-output slimming wrapper with disk archival.
 *
 * Usage:
 *   node slim-run.cjs [--max-lines 80] [--max-bytes 6144] [--log-dir <dir>] [--label <slug>] [--shell <cmd> | -- <cmd...>]
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { expandHome, loadKitConfig } = require('./lib/config-loader.cjs');

const DEFAULT_MAX_LINES = 80;
const DEFAULT_MAX_BYTES = 6144;
const LOG_RETENTION_MS = 7 * 86400 * 1000;
const MAX_LINE_LEN = 240;

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;
const BARE_SGR_RE = /\[(?:0|1|2|4|7|22|24|27|3[0-9]|4[0-9]|9[0-7]|10[0-7])(?:;[0-9]{1,3})*m(?![\]\w])/g;
const TS_PREFIX_RE = /^(?:\[?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\]?|\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:\d{2})?\]?)\s*/;
const SIGNAL_RE =
  /(?:\berror\b|error\[|(?:\bfailed\b|\bfailing\b|\bfailure\b)|\bpanic(?:ked)?\b|traceback|assertionerror|\bwarning\b|test result:|tests?\s+ran|====|@@|diff --git|\bFAIL\b|\bWARN\b|\bERROR\b)/i;

function stripAnsi(text) {
  return String(text || '').replace(ANSI_CSI_RE, '').replace(BARE_SGR_RE, '');
}

function splitLinesPreserve(text) {
  const s = String(text || '');
  if (!s) return [];
  return s.replace(/\r?\n$/, '').split(/\r?\n/);
}

function resolveLogDir(override, cfg) {
  const fromArg = String(override || '').trim();
  if (fromArg) return expandHome(fromArg);
  const fromEnv = String(process.env.AGY_SLIM_LOG_DIR || '').trim();
  if (fromEnv) return expandHome(fromEnv);
  const baseState = (cfg && cfg.stateDir) || expandHome('~/.antigravity-kit/state');
  return path.join(baseState, 'slim-logs');
}

function pruneOldLogs(logDir, maxAgeMs = LOG_RETENTION_MS, nowMs = Date.now()) {
  try {
    if (!logDir || !fs.existsSync(logDir)) return;
    for (const entry of fs.readdirSync(logDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.log')) continue;
      const full = path.join(logDir, entry.name);
      try {
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs > maxAgeMs) {
          fs.unlinkSync(full);
        }
      } catch {
        // fail-open pruning
      }
    }
  } catch {
    // fail-open pruning
  }
}

function collapseSpamLines(lines) {
  const counts = new Map();
  const samples = new Map();
  const order = [];

  for (const raw of lines || []) {
    const ln = String(raw || '').replace(/\s+$/, '');
    const key = ln.replace(TS_PREFIX_RE, '').trim();
    if (!key) continue;
    if (!counts.has(key)) {
      counts.set(key, 0);
      samples.set(key, ln);
      order.push(key);
    }
    counts.set(key, counts.get(key) + 1);
  }

  const out = [];
  let collapsedDupes = 0;
  for (const key of order) {
    const cnt = counts.get(key);
    const sample = samples.get(key);
    if (cnt > 1) {
      collapsedDupes += cnt - 1;
      out.push(`${sample.slice(0, MAX_LINE_LEN)} (×${cnt})`);
    } else {
      out.push(sample.slice(0, MAX_LINE_LEN));
    }
  }
  return { lines: out, collapsedDupes };
}

function buildSlimDigest(rawOutput, { rc = 0, cmd = '', archivePath = '' } = {}) {
  const raw = String(rawOutput || '');
  const clean = stripAnsi(raw);
  const rawLines = splitLinesPreserve(clean);
  const rawKb = Buffer.byteLength(raw, 'utf8') / 1024;

  const head = [];
  for (let i = 0; i < Math.min(12, rawLines.length); i++) {
    const trimmedRight = rawLines[i].replace(/\s+$/, '');
    if (trimmedRight.trim()) head.push(trimmedRight.slice(0, MAX_LINE_LEN));
  }
  const headSet = new Set(head);

  const tail = [];
  const tailStart = Math.max(0, rawLines.length - 20);
  for (let i = tailStart; i < rawLines.length; i++) {
    const trimmedRight = rawLines[i].replace(/\s+$/, '');
    if (!trimmedRight.trim()) continue;
    const clipped = trimmedRight.slice(0, MAX_LINE_LEN);
    if (!headSet.has(clipped)) tail.push(clipped);
  }

  const signalRaw = rawLines.filter((ln) => SIGNAL_RE.test(ln));
  const { lines: signalCollapsed, collapsedDupes } = collapseSpamLines(signalRaw);
  const signals = signalCollapsed.slice(0, 28);

  const cmdDisplay = Array.isArray(cmd) ? cmd.join(' ') : String(cmd || '');
  const parts = [
    `[slim-run] 完整输出已归档: ${archivePath} (原始 ${rawLines.length} 行 / ${rawKb.toFixed(1)} KB, rc=${rc}, dup_collapsed=${collapsedDupes})`,
    `Command: ${cmdDisplay.slice(0, 200)}`,
  ];
  if (head.length > 0) {
    parts.push('--- Head ---', ...head);
  }
  if (signals.length > 0) {
    parts.push('--- Errors / Warnings / Signals ---', ...signals);
  }
  if (tail.length > 0) {
    parts.push('--- Tail ---', ...tail);
  }
  return parts.join('\n');
}

function formatTimestampSlug(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

function sanitizeSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'cmd';
}

function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const envMaxLines = Number(process.env.AGY_SLIM_MAX_LINES);
  const envMaxBytes = Number(process.env.AGY_SLIM_MAX_BYTES);
  const parsed = {
    maxLines: Number.isFinite(envMaxLines) && envMaxLines > 0 ? Math.floor(envMaxLines) : DEFAULT_MAX_LINES,
    maxBytes: Number.isFinite(envMaxBytes) && envMaxBytes > 0 ? Math.floor(envMaxBytes) : DEFAULT_MAX_BYTES,
    logDir: '',
    label: '',
    shellCmd: '',
    cmd: [],
    error: '',
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      parsed.cmd = args.slice(i + 1);
      break;
    }
    if (a === '--max-lines') {
      if (i + 1 >= args.length) {
        parsed.error = 'Missing value for --max-lines';
        break;
      }
      const val = Number(args[++i]);
      if (!Number.isFinite(val) || val <= 0) {
        parsed.error = `Invalid --max-lines value: ${args[i]}`;
        break;
      }
      parsed.maxLines = Math.floor(val);
    } else if (a === '--max-bytes') {
      if (i + 1 >= args.length) {
        parsed.error = 'Missing value for --max-bytes';
        break;
      }
      const val = Number(args[++i]);
      if (!Number.isFinite(val) || val <= 0) {
        parsed.error = `Invalid --max-bytes value: ${args[i]}`;
        break;
      }
      parsed.maxBytes = Math.floor(val);
    } else if (a === '--log-dir') {
      if (i + 1 >= args.length) {
        parsed.error = 'Missing value for --log-dir';
        break;
      }
      parsed.logDir = String(args[++i] || '');
    } else if (a === '--label') {
      if (i + 1 >= args.length) {
        parsed.error = 'Missing value for --label';
        break;
      }
      parsed.label = String(args[++i] || '');
    } else if (a === '--shell') {
      if (i + 1 >= args.length) {
        parsed.error = 'Missing value for --shell';
        break;
      }
      parsed.shellCmd = String(args[++i] || '');
    } else {
      parsed.cmd = args.slice(i);
      break;
    }
  }
  return parsed;
}

function runSlimCommand({
  cmd = [],
  shellCmd = '',
  maxLines = DEFAULT_MAX_LINES,
  maxBytes = DEFAULT_MAX_BYTES,
  logDir = '',
  label = '',
  cwd = process.cwd(),
  configOptions = {},
} = {}) {
  const spawnOpts = {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  };

  let res;
  if (shellCmd) {
    res = spawnSync(shellCmd, { ...spawnOpts, shell: true });
  } else {
    if (!Array.isArray(cmd) || cmd.length === 0) {
      return { exitCode: 2, output: 'Usage: node slim-run.cjs [options] -- <command...>\n', archived: false, archivePath: '' };
    }
    res = spawnSync(cmd[0], cmd.slice(1), { ...spawnOpts, shell: false });
    if (res.error && res.error.code === 'ENOENT' && process.platform === 'win32') {
      const safeCmd = cmd.map((part) => {
        const s = String(part);
        if (/^[A-Za-z0-9_./:=\\-]+$/.test(s)) return s;
        return `"${s.replace(/"/g, '""')}"`;
      });
      if (safeCmd.every((s) => !/[%!&|<>^\r\n]/.test(s))) {
        res = spawnSync(safeCmd.join(' '), { ...spawnOpts, shell: true });
      }
    }
  }

  let exitCode = Number.isInteger(res.status) ? res.status : 1;
  let combined = '';
  if (res.stdout) combined += res.stdout;
  if (res.stderr) {
    if (combined && !combined.endsWith('\n')) combined += '\n';
    combined += res.stderr;
  }
  if (res.error) {
    const errMsg = `[slim-run] Failed to start command: ${res.error.message || res.error}\n`;
    combined = combined ? `${combined}${combined.endsWith('\n') ? '' : '\n'}${errMsg}` : errMsg;
    if (res.error.code === 'ENOENT') exitCode = 127;
  }

  const lines = splitLinesPreserve(combined);
  const byteLen = Buffer.byteLength(combined, 'utf8');
  if (lines.length <= maxLines && byteLen <= maxBytes) {
    return { exitCode, output: combined, archived: false, archivePath: '' };
  }

  const cfg = loadKitConfig(configOptions);
  const resolvedDir = resolveLogDir(logDir, cfg);
  let archivePath = '';
  try {
    fs.mkdirSync(resolvedDir, { recursive: true });
    pruneOldLogs(resolvedDir);
    const slugSrc = label || (shellCmd ? shellCmd.split(/\s+/)[0] : path.basename(String(cmd[0] || 'cmd')));
    const slug = sanitizeSlug(slugSrc);
    archivePath = path.join(resolvedDir, `${formatTimestampSlug()}-${slug}-${process.pid}.log`);
    fs.writeFileSync(archivePath, combined, 'utf8');
  } catch {
    archivePath = '(archive write failed)';
  }

  const digest = buildSlimDigest(combined, {
    rc: exitCode,
    cmd: shellCmd || cmd,
    archivePath,
  });
  return { exitCode, output: `${digest}\n`, archived: true, archivePath };
}

if (require.main === module) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error || (!parsed.shellCmd && parsed.cmd.length === 0)) {
    const msg = parsed.error
      ? `${parsed.error}\n`
      : 'Usage: node slim-run.cjs [--max-lines 80] [--max-bytes 6144] [--log-dir <dir>] [--label <slug>] [--shell <cmd> | -- <cmd...>]\n';
    process.stderr.write(msg);
    process.exit(2);
  }
  const result = runSlimCommand(parsed);
  if (result.output) {
    process.stdout.write(result.output);
  }
  process.exit(result.exitCode);
}

module.exports = {
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_BYTES,
  LOG_RETENTION_MS,
  stripAnsi,
  collapseSpamLines,
  buildSlimDigest,
  runSlimCommand,
  parseCliArgs,
};
