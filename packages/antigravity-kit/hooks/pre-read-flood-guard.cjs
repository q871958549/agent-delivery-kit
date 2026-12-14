'use strict';
/**
 * Antigravity PreToolUse Hook —— 中/高水位连续读文件、搜索爆量、高步深或大文件整篇直读一次性防膨胀守卫。
 *
 * 规则：
 *   - 自动化/子代理会话立即放行；
 *   - 支持 read_file 与 grep_search / find_by_name / list_dir 滑窗防膨胀；
 *   - 上下文 >= 90k（8 次 / 120s）或 >= 150k（6 次 / 120s，elevated/critical 水位收紧至 elevatedReadThreshold）连续读文件，
 *     或步深 >= 800（且上下文 >= 60k）时 4 次读/搜索，或 >= 100k 时整篇读取 >40KB 大文件：
 *     触发一次劝导式 deny 并立即刷新 10 分钟冷却、清空对应计数，确保重试同一调用时 100% 放行。
 *   - 100% fail-open。
 */
const fs = require('node:fs');
const path = require('node:path');
const { inspectTranscriptTail, isAutomatedSession } = require('./habit-coach.cjs');
const { isHookDisabled, loadKitConfig } = require('./lib/config-loader.cjs');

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
const NUDGE_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_TRACKED_CONVS = 40;

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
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

    const tc = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : null;
    const name = String((tc && tc.name) || event.tool_name || event.toolName || '').trim();
    const isReadTool = READ_TOOLS.has(name);
    const isSearchTool = SEARCH_TOOLS.has(name);
    if (!isReadTool && !isSearchTool) return { decision: 'allow' };

    const cfg = loadKitConfig(options);
    if (isHookDisabled(cfg, 'pre-read-flood-guard')) return { decision: 'allow' };
    const mediumTokens = Number(cfg.contextThresholds.readFloodMediumTokens) || 90000;
    const highTokens = Number(cfg.contextThresholds.readFloodHighTokens) || 150000;
    const hugeTokens = Number(cfg.contextThresholds.hugeFileTokens) || 100000;
    const hugeBytes = Number(cfg.contextThresholds.hugeFileBytes) || 40960;

    const quotaCfg = cfg.quotaControl || {};
    const elevatedReadThreshold =
      Number.isFinite(Number(quotaCfg.elevatedReadThreshold)) && Number(quotaCfg.elevatedReadThreshold) > 0
        ? Math.floor(Number(quotaCfg.elevatedReadThreshold))
        : ELEVATED_READ_THRESHOLD;
    const elevatedSearchThreshold =
      Number.isFinite(Number(quotaCfg.elevatedSearchThreshold)) && Number(quotaCfg.elevatedSearchThreshold) > 0
        ? Math.floor(Number(quotaCfg.elevatedSearchThreshold))
        : ELEVATED_SEARCH_THRESHOLD;

    const needTailInfo =
      !Number.isFinite(Number(options.activeTokensOverride)) ||
      !Number.isFinite(Number(options.latestStepIdxOverride));
    const tailInfo = needTailInfo
      ? inspectTranscriptTail(event.transcriptPath, event.initialNumSteps)
      : { activeTokens: 0, latestStepIdx: 0 };
    const activeTokens = Number.isFinite(Number(options.activeTokensOverride))
      ? Number(options.activeTokensOverride)
      : tailInfo.activeTokens;
    const latestStepIdx = Number.isFinite(Number(options.latestStepIdxOverride))
      ? Number(options.latestStepIdxOverride)
      : tailInfo.latestStepIdx;
    const isHighStepDepth = latestStepIdx >= HIGH_STEP_DEPTH_THRESHOLD && activeTokens >= HIGH_STEP_ACTIVE_TOKENS;

    if (isReadTool && activeTokens < mediumTokens && !isHighStepDepth) {
      return { decision: 'allow' };
    }
    if (isSearchTool && activeTokens < SEARCH_WATERMARK_TOKENS && !isHighStepDepth) {
      return { decision: 'allow' };
    }

    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const statePath = Object.prototype.hasOwnProperty.call(options, 'statePath')
      ? options.statePath
      : path.join(cfg.telemetryDir, 'read-flood-state.json');
    const cid = String(event.conversationId || '').trim() || '_default';

    const state = readJsonSafe(statePath);
    if (!state.conversations || typeof state.conversations !== 'object') {
      state.conversations = {};
    }
    const prev =
      state.conversations[cid] && typeof state.conversations[cid] === 'object' ? state.conversations[cid] : {};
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

    const args = (tc && (tc.args || tc.arguments)) || {};
    const hasStart = args.StartLine !== undefined && args.StartLine !== null && String(args.StartLine) !== '';
    const hasEnd = args.EndLine !== undefined && args.EndLine !== null && String(args.EndLine) !== '';
    const targetPath = String(args.Path || args.path || '').trim();
    let hugeFileBytes = 0;
    if (activeTokens >= hugeTokens && !hasStart && !hasEnd && targetPath) {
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
      const approxK = Math.round(activeTokens / 1000);
      if (hitHugeFullRead) {
        const sizeKb = Math.round(hugeFileBytes / 1024);
        return {
          decision: 'deny',
          reason: `[大文件整篇直读防膨胀守卫] 主会话活跃上下文已达 ~${approxK}k tokens，正整篇读取 ~${sizeKb}KB 大文件（>40KB 且未设 StartLine/EndLine）。请改用 \`StartLine/EndLine\` 分段精确读取，或${offloadAlt}提取摘要；若确需全量直读，直接重试本调用即可立即放行（10 分钟冷却）。`,
        };
      }
      const wmNote =
        (hitHighBurst || hitHighStepBurst) && isHighWatermark
          ? `（当前额度水位=${watermarkLevel}，高水位触发阈值已自适应收紧至 ${effectiveReadThreshold} 次）`
          : hitHighStepBurst
            ? `（长会话步深已达 ${latestStepIdx} 步，触发阈值收紧至 ${effectiveReadThreshold} 次）`
            : '';
      return {
        decision: 'deny',
        reason: `[${hitHighBurst || hitHighStepBurst ? '高水位连续读文件守卫' : '中水位连续读文件守卫'}] 主会话活跃上下文已达 ~${approxK}k tokens，且近 2 分钟已连续触发 ${recentReads.length} 次 read_file${wmNote}。请优先${offloadAlt}批量汇总，再回主会话精读关键行；若确需直接读取，重试本调用即可立即放行（10 分钟冷却）。`,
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
  } catch {
    return { decision: 'allow' };
  }
}

if (require.main === module) {
  let out = { decision: 'allow' };
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const event = JSON.parse(raw || '{}');
    out = evaluateReadFloodGuard(event);
  } catch {
    out = { decision: 'allow' };
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = {
  evaluateReadFloodGuard,
  readWatermarkLevel,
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
  WINDOW_MS,
  NUDGE_COOLDOWN_MS,
};
