'use strict';
/**
 * Antigravity PreToolUse Hook —— 主会话 run_command 冗余回灌守卫。
 *
 * 规则：
 *   - 自动化/子代理会话立即放行；
 *   - Rule A（>=100k tokens）：无限界符的大输出转储（Get-Content/gc/cat/type/git diff/git log）：
 *     若启用 commandSlimming 则自动包裹 slim-run.cjs 截断归档；否则一次性劝导，重试秒放行；
 *   - Rule B（>=120k tokens）：180 秒内连续 >=8 次（elevated/critical 水位收紧至 elevatedBurstThreshold）run_command
 *     一次性劝导改走精准校验或子代理，重试秒放行；
 *   - 仅作上下文卫生提醒，非安全边界（Non-security context-hygiene reminder; 100% fail-open）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { inspectTranscriptTail, isAutomatedSession } = require('./habit-coach.cjs');
const {
  extractToolCall,
  isHookDisabled,
  isPlainObject,
  isSafeStateKey,
  loadKitConfig,
  parseEventStdin,
  parseJsonObjectString,
  parsePositiveThreshold,
} = require('./lib/config-loader.cjs');

const SHELL_META_RE = /(?:&&|\|\||[;|><&\r\n`]|\$\()/;
const SAFE_UNQUOTED_TOKEN_RE = /^[A-Za-z0-9_./:~+-][A-Za-z0-9_./:=~+-]*$/;

const BURST_WINDOW_MS = 180 * 1000;
const BURST_THRESHOLD = 8;
const ELEVATED_BURST_THRESHOLD = 5;
const COOLDOWN_MS = 10 * 60 * 1000;
const MAX_TRACKED_CONVS = 40;
const DEFAULT_GIT_LOG_LIMIT = 30;

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return Object.create(null);
    return parseJsonObjectString(fs.readFileSync(filePath, 'utf8')) || Object.create(null);
  } catch {
    return Object.create(null);
  }
}

function readWatermarkLevel(watermarkPath) {
  if (!watermarkPath) return 'normal';
  const parsed = readJsonSafe(watermarkPath);
  return String((parsed && parsed.watermarkLevel) || 'normal').trim().toLowerCase() || 'normal';
}

function writeStateSafe(statePath, state) {
  try {
    if (!statePath) return;
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const entries = Object.entries(state.conversations || {}).filter(([, v]) => v && typeof v === 'object');
    entries.sort((a, b) => (Number(b[1].updatedMs) || 0) - (Number(a[1].updatedMs) || 0));
    const pruned = {
      schemaVersion: 1,
      conversations: Object.fromEntries(entries.slice(0, MAX_TRACKED_CONVS)),
    };
    const tmp = `${statePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(pruned), 'utf8');
    fs.renameSync(tmp, statePath);
  } catch {
    // 100% fail-open
  }
}

function stripQuotedAndFdRedirects(cmdLine) {
  return String(cmdLine || '')
    .replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""')
    .replace(/\b[0-9]*>&[0-9]+\b/g, ' ')
    .replace(/\b[0-9]*>\s*\/dev\/null\b/gi, ' ');
}

function splitShellSegments(cmdLine) {
  const src = String(cmdLine || '').replace(/\\\r?\n/g, '');
  const segments = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < src.length) {
        cur += ch + src[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length) {
      cur += ch + src[i + 1];
      i += 1;
      continue;
    }
    if (ch === '#' && (cur.length === 0 || /\s$/.test(cur))) {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1;
      if (cur.trim()) {
        segments.push({ text: cur.trim(), sep: '\n' });
        cur = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === ';') {
      if (cur.trim()) {
        segments.push({ text: cur.trim(), sep: ch });
        cur = '';
      }
      continue;
    }
    if ((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) {
      if (cur.trim()) {
        segments.push({ text: cur.trim(), sep: src.slice(i, i + 2) });
        cur = '';
      }
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) {
        segments.push({ text: cur.trim(), sep: '|' });
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push({ text: cur.trim(), sep: '' });
  return segments;
}

function stripEnvPrefix(segText) {
  return String(segText || '').replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|\S*)\s+)+/, '').trim();
}

function segmentHasBoundedModifier(cleanedSeg, nextCleanedSeg, sep) {
  if (
    /(?:^|\s)(?:-Head|-Tail|-TotalCount|-First|-Last|--max-count\b|--stat\b|--shortstat\b|--name-only\b|--name-status\b|--oneline\s+-n\b|-[0-9]+\b)/i.test(
      cleanedSeg
    ) ||
    /(?:\b(?:git\s+log|head|tail|journalctl)\b[^;&|]*\s-n(?:\s+\d+|\d+)\b)/i.test(cleanedSeg) ||
    /(?:>|Out-File\b)/i.test(cleanedSeg)
  ) {
    return true;
  }
  if (
    sep === '|' &&
    nextCleanedSeg &&
    /^(?:Select-Object|Select-String|head\b|tail\b|findstr\b|Measure-Object|wc\b)/i.test(nextCleanedSeg)
  ) {
    return true;
  }
  return false;
}

function isUnboundedDumpCommand(cmdLine) {
  const raw = String(cmdLine || '').trim();
  if (!raw) return false;
  const segments = splitShellSegments(raw);
  for (let i = 0; i < segments.length; i += 1) {
    const segBody = stripEnvPrefix(segments[i].text);
    const cleaned = stripQuotedAndFdRedirects(segBody).trim();
    if (!cleaned) continue;
    const isDump =
      /^(?:Get-Content|gc|cat|type)\s+/i.test(cleaned) ||
      /^(?:env\s+)?git\b[^;&|]*\b(?:diff|log)\b/i.test(cleaned) ||
      /^(?:env\s+)?(?:dotnet\s+(?:test|build)|node\b[^;&|]*--test|go\s+test|make\s+(?:test|check|build))\b/i.test(
        cleaned
      );
    if (!isDump) continue;
    const hasQuiet = /(?:^|\s)(?:-q|--quiet|--help|-h)(?:\s|$)/i.test(cleaned);
    if (hasQuiet) continue;
    const nextCleaned =
      i + 1 < segments.length
        ? stripQuotedAndFdRedirects(stripEnvPrefix(segments[i + 1].text)).trim()
        : '';
    if (!segmentHasBoundedModifier(cleaned, nextCleaned, segments[i].sep)) {
      return true;
    }
  }
  return false;
}

function quoteScriptPathForShell(scriptPath) {
  if (process.platform === 'win32') {
    if (/[%!&|<>^"`$\r\n]/.test(scriptPath)) return null;
    return `"${scriptPath}"`;
  }
  return `'${scriptPath.replace(/'/g, "'\\''")}'`;
}

function tryBuildAutoBoundedCommand(cmdLine) {
  const raw = String(cmdLine || '').trim();
  if (!raw) return null;
  if (/[;&|><`\r\n$]/.test(raw)) return null;

  const gitLogMatch = raw.match(
    /^(git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+log)(?:\s+(--oneline))?\s*$/i
  );
  if (gitLogMatch) {
    const baseCmd = gitLogMatch[1];
    const hasOneline = Boolean(gitLogMatch[2]);
    return hasOneline
      ? `${baseCmd} --oneline -n ${DEFAULT_GIT_LOG_LIMIT}`
      : `${baseCmd} -n ${DEFAULT_GIT_LOG_LIMIT} --oneline`;
  }

  return null;
}

function buildSlimWrappedCommand(cmdLine, cfg) {
  const raw = String(cmdLine || '').trim();
  if (!raw || raw.includes('slim-run.cjs')) return null;
  if (SHELL_META_RE.test(raw)) return null;
  const slimScript = path.join(__dirname, 'slim-run.cjs');
  if (!fs.existsSync(slimScript)) return null;
  const quotedScript = quoteScriptPathForShell(slimScript);
  if (!quotedScript) return null;

  const slimCfg = (cfg && cfg.commandSlimming) || {};
  const maxLines =
    Number.isFinite(Number(slimCfg.maxLines)) && Number(slimCfg.maxLines) > 0
      ? Math.floor(Number(slimCfg.maxLines))
      : 80;
  const maxBytes =
    Number.isFinite(Number(slimCfg.maxBytes)) && Number(slimCfg.maxBytes) > 0
      ? Math.floor(Number(slimCfg.maxBytes))
      : 6144;

  const tokens = raw.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || !tokens.every((t) => SAFE_UNQUOTED_TOKEN_RE.test(t))) {
    return null;
  }

  return `node ${quotedScript} --max-lines ${maxLines} --max-bytes ${maxBytes} -- ${tokens.join(' ')}`;
}

function evaluateCommandBloatGuard(event, options = {}) {
  try {
    if (!event || typeof event !== 'object') return { decision: 'allow' };
    if (isAutomatedSession(event)) return { decision: 'allow' };

    const tc = extractToolCall(event);
    if (!tc || tc.name !== 'run_command') return { decision: 'allow' };

    const cfg = loadKitConfig(options);
    if (isHookDisabled(cfg, 'pre-command-bloat-guard')) return { decision: 'allow' };
    const dumpTokens = parsePositiveThreshold(cfg.contextThresholds.cmdDumpTokens, 100000);
    const burstTokens = parsePositiveThreshold(cfg.contextThresholds.cmdBurstTokens, 120000);

    const quotaCfg = cfg.quotaControl || {};
    const elevatedBurstThreshold =
      Number.isFinite(Number(quotaCfg.elevatedBurstThreshold)) && Number(quotaCfg.elevatedBurstThreshold) > 0
        ? Math.floor(Number(quotaCfg.elevatedBurstThreshold))
        : ELEVATED_BURST_THRESHOLD;

    const activeTokens =
      typeof options.activeTokensOverride === 'number' && Number.isFinite(options.activeTokensOverride)
        ? options.activeTokensOverride
        : inspectTranscriptTail(event.transcriptPath, event.initialNumSteps).activeTokens;
    if (activeTokens < dumpTokens) {
      return { decision: 'allow' };
    }

    const args = tc.args || {};
    const cmdKey = Object.prototype.hasOwnProperty.call(args, 'CommandLine')
      ? 'CommandLine'
      : Object.prototype.hasOwnProperty.call(args, 'command')
        ? 'command'
        : 'CommandLine';
    const cmdLine = String(args[cmdKey] || '').trim();
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const statePath = Object.prototype.hasOwnProperty.call(options, 'statePath')
      ? options.statePath
      : path.join(cfg.telemetryDir, 'cmd-bloat-state.json');
    const rawCid = String(event.conversationId || '').trim() || '_default';
    const cid = isSafeStateKey(rawCid) ? rawCid : '_unsafe_cid';

    const state = readJsonSafe(statePath);
    if (!isPlainObject(state.conversations)) {
      state.conversations = Object.create(null);
    }
    const prev =
      Object.prototype.hasOwnProperty.call(state.conversations, cid) && isPlainObject(state.conversations[cid])
        ? state.conversations[cid]
        : {};
    const lastNudgeMs = Number.isFinite(Number(prev.lastNudgeMs)) ? Number(prev.lastNudgeMs) : 0;
    const recentCmds = Array.isArray(prev.cmdsMs)
      ? prev.cmdsMs.map(Number).filter((ts) => Number.isFinite(ts) && nowMs - ts <= BURST_WINDOW_MS && ts <= nowMs + 5000)
      : [];
    recentCmds.push(nowMs);

    const watermarkPath = Object.prototype.hasOwnProperty.call(options, 'watermarkPath')
      ? options.watermarkPath
      : quotaCfg.watermarkPath;
    const watermarkLevel =
      options.watermarkLevelOverride !== undefined
        ? String(options.watermarkLevelOverride).trim().toLowerCase() || 'normal'
        : readWatermarkLevel(watermarkPath);
    const isHighWatermark = watermarkLevel === 'elevated' || watermarkLevel === 'critical';
    const effectiveBurstThreshold = isHighWatermark ? elevatedBurstThreshold : BURST_THRESHOLD;

    const enableAutoRewrite = options.enableAutoRewrite !== false;
    const cooldownReady = nowMs - lastNudgeMs >= COOLDOWN_MS;
    const hitDump = activeTokens >= dumpTokens && isUnboundedDumpCommand(cmdLine);
    const hitBurst = activeTokens >= burstTokens && recentCmds.length >= effectiveBurstThreshold;

    if (hitDump && cfg.commandSlimming && cfg.commandSlimming.enabled === true) {
      const wrappedCmd = buildSlimWrappedCommand(cmdLine, cfg);
      if (wrappedCmd) {
        state.conversations[cid] = {
          cmdsMs: recentCmds.slice(-20),
          lastNudgeMs,
          updatedMs: nowMs,
        };
        writeStateSafe(statePath, state);
        return {
          decision: 'allow',
          overwrite: { [cmdKey]: wrappedCmd },
        };
      }
    }

    if (cooldownReady && (hitDump || hitBurst)) {
      const autoBoundedCmd = hitDump && enableAutoRewrite ? tryBuildAutoBoundedCommand(cmdLine) : null;
      state.conversations[cid] = {
        cmdsMs: [],
        lastNudgeMs: nowMs,
        updatedMs: nowMs,
      };
      writeStateSafe(statePath, state);
      if (autoBoundedCmd) {
        return {
          decision: 'allow',
          overwrite: { [cmdKey]: autoBoundedCmd },
        };
      }
      if (hitBurst && cfg.commandBurstHardDeny !== true) {
        const burstWrapped =
          cfg.commandSlimming && cfg.commandSlimming.enabled === false
            ? null
            : buildSlimWrappedCommand(cmdLine, cfg);
        if (burstWrapped) {
          return {
            decision: 'allow',
            overwrite: { [cmdKey]: burstWrapped },
          };
        }
        return { decision: 'allow' };
      }
      const approxK = Math.round(activeTokens / 1000);
      const ext = cfg.externalOffload || {};
      const verifyHint = cfg.verifyCommandHint ? `（例如 \`${cfg.verifyCommandHint}\`）` : '';

      if (hitDump) {
        const offloadTxt =
          ext.enabled && ext.researchTool ? `或改调 \`${ext.researchTool}\`` : '或改由 `flash` 子代理抽取摘要';
        return {
          decision: 'deny',
          reason: `[命令冗余回灌守卫] 主会话活跃上下文已达 ~${approxK}k tokens，正执行未限行的 Get-Content / cat / git diff / git log 转储。请加 -Tail/-Head/--stat/-n 参数限行${offloadTxt}；确需完整输出直接重试本调用即可放行（10 分钟冷却）。`,
        };
      }
      const wmNote = isHighWatermark
        ? `（当前额度水位=${watermarkLevel}，阈值已自适应收紧至 ${effectiveBurstThreshold} 次）`
        : '';
      const workerTxt =
        ext.enabled && (ext.workerTool || ext.batchTool)
          ? `或通过 \`${ext.workerTool || ext.batchTool}\` 外包执行`
          : '或通过 `invoke_subagent(..., Model="flash")` 批量收口';
      return {
        decision: 'deny',
        reason: `[高频命令回灌守卫] 主会话活跃上下文已达 ~${approxK}k tokens，且近 3 分钟已连续运行 ${recentCmds.length} 次 run_command${wmNote}。请改用合并脚本/增量校验${verifyHint}${workerTxt}；确需继续直接重试本调用即可放行（10 分钟冷却）。`,
      };
    }

    state.conversations[cid] = {
      cmdsMs: recentCmds.slice(-20),
      lastNudgeMs,
      updatedMs: nowMs,
    };
    writeStateSafe(statePath, state);
    return { decision: 'allow' };
  } catch {
    return { decision: 'allow' };
  }
}

if (require.main === module) {
  let out = { decision: 'allow' };
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const event = parseEventStdin(raw);
    out = evaluateCommandBloatGuard(event);
  } catch {
    out = { decision: 'allow' };
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = {
  evaluateCommandBloatGuard,
  isUnboundedDumpCommand,
  tryBuildAutoBoundedCommand,
  readWatermarkLevel,
  DEFAULT_GIT_LOG_LIMIT,
  BURST_THRESHOLD,
  ELEVATED_BURST_THRESHOLD,
  BURST_WINDOW_MS,
  COOLDOWN_MS,
};
