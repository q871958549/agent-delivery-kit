'use strict';
/**
 * Antigravity PreToolUse Hook —— 中/高水位连续读文件、搜索爆量、高步深或大文件整篇直读一次性防膨胀守卫。
 *
 * 规则：
 *   - 自动化/子代理会话立即放行；
 *   - 支持 read_file 与 grep_search / find_by_name / list_dir 滑窗防膨胀；
 *   - 上下文 >= 90k（8 次 / 120s）或 >= 150k（6 次 / 120s，elevated/critical 水位收紧至 elevatedReadThreshold）连续读文件，
 *     或步深 >= 800（且上下文 >= 60k）时 4 次读，或 >= 100k 时整篇读取 >40KB 大文件：
 *     采用零额外轮次的 `PreToolUse.overwrite` 静默裁剪行距（高水位/高步深 140 行，常规 200 行）并刷新 10 分钟冷却，
 *     彻底消除“硬 deny 迫使模型重发一轮白烧 150K+ 上下文”的反向耗能，重试同一调用时 100% 原样放行。
 *   - 100% fail-open。
 */
const fs = require('node:fs');
const path = require('node:path');
const { inspectTranscriptTail, isAutomatedSession } = require('./habit-coach.cjs');
const {
  expandHome,
  extractToolCall,
  isHookDisabled,
  isPlainObject,
  isSafeStateKey,
  loadKitConfig,
  parseEventStdin,
  parseJsonObjectString,
  parsePositiveThreshold,
} = require('./lib/config-loader.cjs');

const WINDOW_MS = 120 * 1000;
const READ_THRESHOLD = 6;
const ELEVATED_READ_THRESHOLD = 4;
const HIGH_STEP_READ_THRESHOLD = 4;
const MEDIUM_READ_THRESHOLD = 8;
const SEARCH_WATERMARK_TOKENS = 100000;
const SEARCH_THRESHOLD = 5;
const ELEVATED_SEARCH_THRESHOLD = 3;
const HIGH_STEP_DEPTH_THRESHOLD = 800;
const HIGH_STEP_ACTIVE_TOKENS = 60000;
const READ_TOOLS = new Set(['read_file']);
const SEARCH_TOOLS = new Set(['grep_search', 'find_by_name', 'list_dir']);
const AUTO_CLIP_DEFAULT_LINES = 200;
const AUTO_CLIP_TIGHT_LINES = 140;
const NUDGE_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_TRACKED_CONVS = 40;
const DEFAULT_READ_AUTOBOUND_BYTES = 32 * 1024;
const DEFAULT_READ_AUTOBOUND_ENDLINE = 250;
const READ_RANGE_KEYS = Object.freeze([
  'StartLine',
  'EndLine',
  'ByteOffset',
  'start_line',
  'end_line',
  'offset',
  'limit',
]);
const TEXT_READ_EXTS = new Set([
  '.py',
  '.rs',
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.cs',
  '.go',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.md',
  '.json',
  '.jsonl',
  '.log',
  '.txt',
  '.toml',
  '.yaml',
  '.yml',
  '.sh',
  '.bash',
  '.fish',
  '.ps1',
  '.psm1',
  '.css',
  '.scss',
  '.html',
  '.xml',
  '.sql',
  '.ini',
  '.cfg',
  '.conf',
]);

function resolveReadTargetPath(args, event) {
  const rawPath = String(
    (args && (args.Path || args.path || args.file_path || args.filePath || args.AbsolutePath)) || ''
  ).trim();
  if (!rawPath) return '';
  const expanded = expandHome(rawPath);
  const baseCwd = String(
    (event && (event.cwd || (Array.isArray(event.workspacePaths) ? event.workspacePaths[0] : ''))) || ''
  ).trim();
  return expanded && !path.isAbsolute(expanded) && baseCwd ? path.resolve(baseCwd, expanded) : expanded;
}

function maybeBuildReadAutoBound(args, event, cfg) {
  if (String(process.env.AGY_READ_AUTOBOUND || '1').trim() === '0') return null;
  const autoCfg = cfg && isPlainObject(cfg.readAutoBound) ? cfg.readAutoBound : null;
  if (autoCfg && autoCfg.enabled === false) return null;
  if (!isPlainObject(args)) return null;
  for (const key of READ_RANGE_KEYS) {
    const val = args[key];
    if (val !== undefined && val !== null && val !== '') {
      return null;
    }
  }
  const targetPath = resolveReadTargetPath(args, event);
  if (!targetPath) return null;
  try {
    if (!fs.existsSync(targetPath)) return null;
    const st = fs.statSync(targetPath);
    if (!st || !st.isFile()) return null;
    const ext = path.extname(targetPath).toLowerCase();
    const parentName = path.basename(path.dirname(targetPath)).toLowerCase();
    const eligible = TEXT_READ_EXTS.has(ext) || (!ext && (parentName === 'scripts' || parentName === 'bin'));
    if (!eligible) return null;

    const envBytes = Number(process.env.AGY_READ_AUTOBOUND_BYTES);
    const maxBytes =
      Number.isFinite(envBytes) && envBytes > 0
        ? Math.floor(envBytes)
        : parsePositiveThreshold(autoCfg && autoCfg.maxBytes, DEFAULT_READ_AUTOBOUND_BYTES);
    const envEnd = Number(process.env.AGY_READ_AUTOBOUND_ENDLINE);
    const endLine =
      Number.isFinite(envEnd) && envEnd > 0
        ? Math.floor(envEnd)
        : parsePositiveThreshold(autoCfg && autoCfg.endLine, DEFAULT_READ_AUTOBOUND_ENDLINE);
    if (st.size > maxBytes) {
      return { StartLine: 1, EndLine: endLine };
    }
  } catch {
    return null;
  }
  return null;
}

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

function evaluateReadFloodGuard(event, options = {}) {
  try {
    if (!event || typeof event !== 'object') return { decision: 'allow' };
    if (isAutomatedSession(event)) return { decision: 'allow' };

    const tc = extractToolCall(event);
    if (!tc) return { decision: 'allow' };
    const isReadTool = READ_TOOLS.has(tc.name);
    const isSearchTool = SEARCH_TOOLS.has(tc.name);
    if (!isReadTool && !isSearchTool) return { decision: 'allow' };

    const cfg = loadKitConfig(options);
    if (isHookDisabled(cfg, 'pre-read-flood-guard')) return { decision: 'allow' };
    const mediumTokens = parsePositiveThreshold(cfg.contextThresholds.readFloodMediumTokens, 90000);
    const highTokens = parsePositiveThreshold(cfg.contextThresholds.readFloodHighTokens, 150000);
    const hugeTokens = parsePositiveThreshold(cfg.contextThresholds.hugeFileTokens, 100000);
    const hugeBytes = parsePositiveThreshold(cfg.contextThresholds.hugeFileBytes, 40960);

    const quotaCfg = cfg.quotaControl || {};
    const elevatedReadThreshold =
      Number.isFinite(Number(quotaCfg.elevatedReadThreshold)) && Number(quotaCfg.elevatedReadThreshold) > 0
        ? Math.floor(Number(quotaCfg.elevatedReadThreshold))
        : ELEVATED_READ_THRESHOLD;
    const elevatedSearchThreshold =
      Number.isFinite(Number(quotaCfg.elevatedSearchThreshold)) && Number(quotaCfg.elevatedSearchThreshold) > 0
        ? Math.floor(Number(quotaCfg.elevatedSearchThreshold))
        : ELEVATED_SEARCH_THRESHOLD;

    const hasActiveOverride =
      typeof options.activeTokensOverride === 'number' && Number.isFinite(options.activeTokensOverride);
    const hasStepOverride =
      typeof options.latestStepIdxOverride === 'number' && Number.isFinite(options.latestStepIdxOverride);
    const tailInfo =
      !hasActiveOverride || !hasStepOverride
        ? inspectTranscriptTail(event.transcriptPath, event.initialNumSteps)
        : { activeTokens: 0, latestStepIdx: 0 };
    const activeTokens = hasActiveOverride ? options.activeTokensOverride : tailInfo.activeTokens;
    const latestStepIdx = hasStepOverride ? options.latestStepIdxOverride : tailInfo.latestStepIdx;
    const isHighStepDepth = latestStepIdx >= HIGH_STEP_DEPTH_THRESHOLD && activeTokens >= HIGH_STEP_ACTIVE_TOKENS;

    if (isReadTool && activeTokens < mediumTokens && !isHighStepDepth) {
      const autoBound = maybeBuildReadAutoBound(tc.args || {}, event, cfg);
      return autoBound ? { decision: 'allow', overwrite: autoBound } : { decision: 'allow' };
    }
    if (isSearchTool && activeTokens < SEARCH_WATERMARK_TOKENS && !isHighStepDepth) {
      return { decision: 'allow' };
    }

    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const statePath = Object.prototype.hasOwnProperty.call(options, 'statePath')
      ? options.statePath
      : path.join(cfg.telemetryDir, 'read-flood-state.json');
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
    const filterTs = (arr) =>
      Array.isArray(arr)
        ? arr.map(Number).filter((ts) => Number.isFinite(ts) && nowMs - ts <= WINDOW_MS && ts <= nowMs + 5000)
        : [];
    const recentReads = filterTs(prev.readsMs);
    const recentSearches = filterTs(prev.searchesMs);
    if (isReadTool) {
      recentReads.push(nowMs);
    } else {
      recentSearches.push(nowMs);
    }

    const cooldownReady = nowMs - lastNudgeMs >= NUDGE_COOLDOWN_MS;
    const watermarkPath = Object.prototype.hasOwnProperty.call(options, 'watermarkPath')
      ? options.watermarkPath
      : quotaCfg.watermarkPath;
    const watermarkLevel =
      options.watermarkLevelOverride !== undefined
        ? String(options.watermarkLevelOverride).trim().toLowerCase() || 'normal'
        : readWatermarkLevel(watermarkPath);
    const isHighWatermark = watermarkLevel === 'elevated' || watermarkLevel === 'critical';

    const ext = cfg.externalOffload || {};
    const offloadAlt =
      ext.enabled && (ext.researchTool || ext.batchTool)
        ? `调用 \`${ext.researchTool || ext.batchTool}\``
        : '委派 `invoke_subagent(TypeName="research", Model="flash")`';

    if (isSearchTool) {
      const effectiveSearchThreshold = isHighWatermark ? elevatedSearchThreshold : SEARCH_THRESHOLD;
      if (cooldownReady && recentSearches.length >= effectiveSearchThreshold) {
        state.conversations[cid] = {
          readsMs: recentReads.slice(-20),
          searchesMs: [],
          lastNudgeMs: nowMs,
          updatedMs: nowMs,
        };
        writeStateSafe(statePath, state);
        if (cfg.searchFloodHardDeny !== true) {
          return { decision: 'allow' };
        }
        const approxK = Math.round(activeTokens / 1000);
        const wmNote = isHighWatermark
          ? `（当前额度水位=${watermarkLevel}，阈值已收紧至 ${effectiveSearchThreshold} 次）`
          : '';
        const searchOffloadAlt =
          ext.enabled && (ext.researchTool || ext.batchTool)
            ? `调用 \`${ext.researchTool || ext.batchTool}\``
            : '委派 `invoke_subagent(TypeName="research", Model="flash_lite")`';
        return {
          decision: 'deny',
          reason: `[高水位连续搜索分流守卫] 主会话活跃上下文约 ~${approxK}k tokens${isHighStepDepth ? `（累计 ${latestStepIdx} 步）` : ''}，近 2 分钟已连续触发 ${recentSearches.length} 次搜索调用${wmNote}。请改用${searchOffloadAlt}批量检索；若确需直接执行本搜索，重试即可立即放行（10 分钟冷却）。`,
        };
      }
      state.conversations[cid] = {
        readsMs: recentReads.slice(-20),
        searchesMs: recentSearches.slice(-20),
        lastNudgeMs,
        updatedMs: nowMs,
      };
      writeStateSafe(statePath, state);
      return { decision: 'allow' };
    }

    const args = tc.args || {};
    const parseLineInt = (v) => {
      if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? v : null;
      if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
        const n = Number(v.trim());
        return Number.isInteger(n) && n > 0 ? n : null;
      }
      return null;
    };
    const startLine = parseLineInt(args.StartLine);
    const endLine = parseLineInt(args.EndLine);
    const autoBound = maybeBuildReadAutoBound(args, event, cfg);
    const isBoundedRange = (startLine !== null && endLine !== null && endLine >= startLine) || Boolean(autoBound);
    const targetPath = resolveReadTargetPath(args, event);
    let hugeFileBytes = 0;
    if (activeTokens >= hugeTokens && !isBoundedRange && targetPath) {
      try {
        if (fs.existsSync(targetPath)) {
          const st = fs.statSync(targetPath);
          if (st && st.isFile() && st.size > hugeBytes) {
            hugeFileBytes = st.size;
          }
        }
      } catch {
        hugeFileBytes = 0;
      }
    }

    const effectiveReadThreshold = isHighWatermark
      ? elevatedReadThreshold
      : isHighStepDepth
        ? HIGH_STEP_READ_THRESHOLD
        : READ_THRESHOLD;

    const hitHighBurst = activeTokens >= highTokens && recentReads.length >= effectiveReadThreshold;
    const hitMediumBurst = activeTokens >= mediumTokens && recentReads.length >= MEDIUM_READ_THRESHOLD;
    const hitHighStepBurst = isHighStepDepth && recentReads.length >= effectiveReadThreshold;
    const hitHugeFullRead = hugeFileBytes > hugeBytes;

    if (cooldownReady && (hitHighBurst || hitMediumBurst || hitHighStepBurst || hitHugeFullRead)) {
      state.conversations[cid] = {
        readsMs: [],
        searchesMs: recentSearches.slice(-20),
        lastNudgeMs: nowMs,
        updatedMs: nowMs,
      };
      writeStateSafe(statePath, state);
      const autoBoundDisabled = Boolean(cfg && cfg.readAutoBound && cfg.readAutoBound.enabled === false);
      if (autoBoundDisabled && hitHugeFullRead) {
        const approxK = Math.round(activeTokens / 1000);
        const sizeKb = Math.round(hugeFileBytes / 1024);
        const capKb = Math.round(hugeBytes / 1024);
        return {
          decision: 'deny',
          reason: `[大文件整篇直读防膨胀守卫] 主会话活跃上下文已达 ~${approxK}k tokens，正整篇读取 ~${sizeKb}KB 大文件（>${capKb}KB 且已关闭 readAutoBound）。请改用 \`StartLine/EndLine\` 分段精确读取，或${offloadAlt}提取摘要；重试本调用即可立即放行（10 分钟冷却）。`,
        };
      }
      const clipLines =
        isHighWatermark || hitHighBurst || hitHighStepBurst
          ? AUTO_CLIP_TIGHT_LINES
          : AUTO_CLIP_DEFAULT_LINES;
      const hasExplicitValidRange = startLine !== null && endLine !== null && endLine >= startLine;
      if (!hasExplicitValidRange || endLine - startLine + 1 > clipLines) {
        const clipStart = startLine !== null ? startLine : 1;
        const clipEnd = clipStart + clipLines - 1;
        return {
          decision: 'allow',
          overwrite: {
            StartLine: clipStart,
            EndLine: clipEnd,
          },
        };
      }
      return { decision: 'allow' };
    }

    state.conversations[cid] = {
      readsMs: recentReads.slice(-20),
      searchesMs: recentSearches.slice(-20),
      lastNudgeMs,
      updatedMs: nowMs,
    };
    writeStateSafe(statePath, state);
    return autoBound ? { decision: 'allow', overwrite: autoBound } : { decision: 'allow' };
  } catch {
    return { decision: 'allow' };
  }
}

if (require.main === module) {
  let out = { decision: 'allow' };
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const event = parseEventStdin(raw);
    out = evaluateReadFloodGuard(event);
  } catch {
    out = { decision: 'allow' };
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = {
  evaluateReadFloodGuard,
  maybeBuildReadAutoBound,
  readWatermarkLevel,
  DEFAULT_READ_AUTOBOUND_BYTES,
  DEFAULT_READ_AUTOBOUND_ENDLINE,
  TEXT_READ_EXTS,
  READ_THRESHOLD,
  ELEVATED_READ_THRESHOLD,
  HIGH_STEP_READ_THRESHOLD,
  MEDIUM_READ_THRESHOLD,
  SEARCH_WATERMARK_TOKENS,
  SEARCH_THRESHOLD,
  ELEVATED_SEARCH_THRESHOLD,
  HIGH_STEP_DEPTH_THRESHOLD,
  HIGH_STEP_ACTIVE_TOKENS,
  READ_TOOLS,
  SEARCH_TOOLS,
  AUTO_CLIP_DEFAULT_LINES,
  AUTO_CLIP_TIGHT_LINES,
  WINDOW_MS,
  NUDGE_COOLDOWN_MS,
};
