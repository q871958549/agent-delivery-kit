'use strict';
/**
 * Antigravity PreToolUse Hook —— 拦截未降级或错误继承顶配主模型的子代理与 swarm 调用。
 *
 * 规则：
 *   1) swarm(action="add")：
 *      - 未传 model 或传 "inherit"（且 brief 未含 [allow-inherit]/[allow-pro]）-> 静音自动降级 overwrite: { model: "flash" }；
 *      - 显式传 "pro" 需在 brief 中附加 [allow-pro]；
 *   2) 只读研究 / 审查 / browser 子代理（research, browser, *-reviewer, *-checker）与通用子代理：
 *      - 未传 Model 或传 "inherit"（且 Prompt 未含 [allow-inherit]/[allow-pro]）-> 静音自动降级 overwrite: { Model: "flash" }
 *        （research 命中批量结构化抽取关键词时优先 "flash_lite"）；
 *      - 显式传 "pro" 需在 Prompt 中附加 [allow-pro]；
 *   3) 可选水位 + 赠金池分流提示（需配置 quotaControl.watermarkPath / creditLedgerPath 且启用 externalOffload）：
 *      - elevated/critical 水位且外部额度池可用时，对显式 flash 的只读研究/审查子代理触发一次 10 分钟冷却分流提醒；
 *   4) 100% fail-open。
 */
const fs = require('node:fs');
const path = require('node:path');
const { isAutomatedSession } = require('./habit-coach.cjs');
const {
  extractToolCall,
  isHookDisabled,
  loadKitConfig,
  parseEventStdin,
} = require('./lib/config-loader.cjs');

const OFFLOAD_NUDGE_COOLDOWN_MS = 10 * 60 * 1000;

const READONLY_OR_LIGHT_TYPES = new Set([
  'research',
  'browser',
  'api-sync-checker',
  'db-migration-reviewer',
  'security-reviewer',
  'ui-reviewer',
]);
const LIGHT_MODELS = new Set(['flash', 'flash_lite']);
const FRONTIER_DISPLAY_MODEL_RE = /\b(?:gemini\s*(?:\d+\s*)?)?(?:neon|carbon|helium)\b|\borchestrator\b/i;
const LIGHT_DISPLAY_MODEL_RE = /\b(?:gemini\s*(?:\d+\s*)?)?hydrogen\b/i;
const STRUCTURED_EXTRACT_RE = /(?:枚举|批量清单|JSON\s*抽取|提取字段|列表扫描|多文件枚举|分类统计|schema\s*回传)/i;

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readWatermarkLevel(watermarkPath) {
  if (!watermarkPath) return 'normal';
  const data = readJsonSafe(watermarkPath);
  return String((data && data.watermarkLevel) || 'normal').trim().toLowerCase() || 'normal';
}

function isCreditAvailable(creditLedgerPath, thresholdUsd = 95, nowMs = Date.now()) {
  if (!creditLedgerPath) return false;
  const data = readJsonSafe(creditLedgerPath);
  if (!data || typeof data !== 'object') return false;
  const d = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const pools = data.pools && typeof data.pools === 'object' ? data.pools : {};
  const monthMap = pools[monthKey] && typeof pools[monthKey] === 'object' ? pools[monthKey] : {};
  const rec =
    monthMap.default ||
    monthMap.monthlyCredit ||
    Object.values(monthMap).find(
      (v) => v && typeof v === 'object' && ('usedUsd' in v || 'manualOffsetUsd' in v || 'providerDepleted' in v)
    );
  if (!rec || typeof rec !== 'object') return true;
  if (rec.providerDepleted === true) return false;
  const totalUsd = Number(rec.usedUsd || 0) + Number(rec.manualOffsetUsd || 0);
  return totalUsd < thresholdUsd;
}

function shouldNudgeAndRecord(nudgeStatePath, key, nowMs) {
  if (!nudgeStatePath) return true;
  const raw = readJsonSafe(nudgeStatePath);
  const entries = raw && raw.entries && typeof raw.entries === 'object' ? { ...raw.entries } : {};
  const lastMs = Number(entries[key]);
  if (Number.isFinite(lastMs) && nowMs - lastMs < OFFLOAD_NUDGE_COOLDOWN_MS) {
    return false;
  }
  const pruneCutoff = nowMs - 24 * 60 * 60 * 1000;
  for (const [k, v] of Object.entries(entries)) {
    if (!Number.isFinite(Number(v)) || Number(v) < pruneCutoff) {
      delete entries[k];
    }
  }
  entries[key] = nowMs;
  try {
    fs.mkdirSync(path.dirname(nudgeStatePath), { recursive: true });
    const tmp = `${nudgeStatePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ schemaVersion: 1, entries }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, nudgeStatePath);
  } catch {
    // fail-open state persistence
  }
  return true;
}

function appendGuardTelemetry(evt, telemetryFile) {
  try {
    if (!telemetryFile) return;
    fs.mkdirSync(path.dirname(telemetryFile), { recursive: true });
    if (fs.existsSync(telemetryFile)) {
      const st = fs.statSync(telemetryFile);
      if (st.size > 1048576) {
        const rawBuf = fs.readFileSync(telemetryFile);
        const start = Math.floor(rawBuf.length / 2);
        const nlIdx = rawBuf.indexOf(0x0a, start);
        const sliced = nlIdx >= 0 ? rawBuf.subarray(nlIdx + 1) : rawBuf.subarray(start);
        const tmp = `${telemetryFile}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, sliced);
        fs.renameSync(tmp, telemetryFile);
      }
    }
    fs.appendFileSync(telemetryFile, `${JSON.stringify({ tsUtc: new Date().toISOString(), ...evt })}\n`, 'utf8');
  } catch {
    // fail-open telemetry
  }
}

function stripOuterQuotes(v) {
  let s = String(v === undefined || v === null ? '' : v).trim();
  while (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isReadOnlyOrLightType(typeName) {
  return READONLY_OR_LIGHT_TYPES.has(typeName) || /-(reviewer|checker)$/i.test(typeName);
}

function hasControlTag(prompt, tagName) {
  const stripped = String(prompt || '').replace(/```[\s\S]*?```/g, '');
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\r?\\n)[ \\t]*\\[${escaped}\\](?:[ \\t]+|\\r?\\n|$)`, 'i');
  return re.test(stripped);
}

function evaluateSubagentModelGuard(event, options = {}) {
  try {
    if (!event || typeof event !== 'object') return { decision: 'allow' };
    const tc = extractToolCall(event);
    if (!tc || (tc.name !== 'invoke_subagent' && tc.name !== 'swarm')) {
      return { decision: 'allow' };
    }
    const name = tc.name;

    const args = tc.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { decision: 'allow' };
    }

    const cfg = loadKitConfig(options);
    if (isHookDisabled(cfg, 'pre-subagent-model-guard')) return { decision: 'allow' };

    const telemetryFile = Object.prototype.hasOwnProperty.call(options, 'telemetryFile')
      ? options.telemetryFile
      : path.join(cfg.telemetryDir, 'subagent-guard-events.jsonl');

    const ext = cfg.externalOffload || {};
    const extTools = [ext.researchTool, ext.batchTool, ext.workerTool].filter(Boolean);
    const extHint =
      ext.enabled && extTools.length > 0 ? `；或改调外部卸载工具（${extTools.join(' / ')}）` : '';

    if (name === 'swarm') {
      const action = stripOuterQuotes(args.action !== undefined ? args.action : args.Action).toLowerCase();
      if (action !== 'add') {
        return { decision: 'allow' };
      }
      const rawModel = args.model !== undefined ? args.model : args.Model;
      const model = stripOuterQuotes(rawModel).toLowerCase();
      const brief = String(args.brief || args.Brief || '');
      const allowProOverride = hasControlTag(brief, 'allow-pro');
      const allowInheritOverride = hasControlTag(brief, 'allow-inherit') || allowProOverride;

      if (!model) {
        return { decision: 'allow' };
      }

      if (model === 'inherit' || model === 'flash' || model === 'flash_lite') {
        if (model === 'inherit' && allowInheritOverride) {
          return { decision: 'allow', overwrite: { model: '' } };
        }
        appendGuardTelemetry(
          {
            action: 'auto_sanitized',
            rule: 'swarm_add_strip_tier_alias',
            typeName: 'swarm',
            requestedModel: model,
            overwrittenModel: '',
            conversationId: String(event.conversationId || ''),
          },
          telemetryFile
        );
        return {
          decision: 'allow',
          overwrite: { model: '' },
        };
      }

      if (model === 'pro' && !allowProOverride) {
        appendGuardTelemetry(
          {
            action: 'denied',
            rule: 'swarm_add_pro_requires_tag',
            typeName: 'swarm',
            requestedModel: model,
            conversationId: String(event.conversationId || ''),
          },
          telemetryFile
        );
        return {
          decision: 'deny',
          reason: `[子代理额度守卫] \`swarm(action="add")\` 不接受 \`invoke_subagent\` 专用的 \`model: "pro"\` 档位别名且顶配推理需明确依据。请省略 \`model\` 以继承当前会话模型，或调用 \`swarm(action="models")\` 选用轻量真实模型名${extHint}；确需顶配模型时请在 \`brief\` 中标注 \`[allow-pro]\`。`,
        };
      }
      return { decision: 'allow' };
    }

    const typeName =
      stripOuterQuotes(args.TypeName !== undefined ? args.TypeName : args.typeName || 'self').toLowerCase() || 'self';
    const rawModel = args.Model !== undefined ? args.Model : args.model;
    const model = stripOuterQuotes(rawModel).toLowerCase();
    const prompt = String(args.Prompt || args.prompt || '');
    const allowProOverride = hasControlTag(prompt, 'allow-pro');
    const allowInheritOverride = hasControlTag(prompt, 'allow-inherit') || allowProOverride;

    if (isReadOnlyOrLightType(typeName)) {
      if (!model || model === 'inherit') {
        if (allowInheritOverride) {
          return { decision: 'allow' };
        }
        const preferLite = typeName === 'research' && STRUCTURED_EXTRACT_RE.test(prompt);
        const targetLightModel = preferLite ? 'flash_lite' : 'flash';
        appendGuardTelemetry(
          {
            action: 'auto_downgraded',
            rule:
              typeName === 'browser'
                ? 'browser_auto_downgrade_flash'
                : preferLite
                  ? 'readonly_light_auto_downgrade_flash_lite'
                  : 'readonly_light_auto_downgrade_flash',
            typeName,
            requestedModel: model || '<omitted/inherit>',
            overwrittenModel: targetLightModel,
            conversationId: String(event.conversationId || ''),
          },
          telemetryFile
        );
        return {
          decision: 'allow',
          overwrite: { Model: targetLightModel },
        };
      }

      if (model === 'pro' && allowProOverride) {
        return { decision: 'allow' };
      }

      if (FRONTIER_DISPLAY_MODEL_RE.test(model)) {
        if (allowInheritOverride) {
          return { decision: 'allow' };
        }
        const preferLite = typeName === 'research' && STRUCTURED_EXTRACT_RE.test(prompt);
        const targetLightModel = preferLite ? 'flash_lite' : 'flash';
        appendGuardTelemetry(
          {
            action: 'auto_downgraded',
            rule: 'frontier_display_model_auto_downgrade_flash',
            typeName,
            requestedModel: String(rawModel || model),
            overwrittenModel: targetLightModel,
            conversationId: String(event.conversationId || ''),
          },
          telemetryFile
        );
        return {
          decision: 'allow',
          overwrite: { Model: targetLightModel },
        };
      }

      if (LIGHT_DISPLAY_MODEL_RE.test(model)) {
        return { decision: 'allow' };
      }

      if (LIGHT_MODELS.has(model)) {
        const conversationId = String(event.conversationId || '').trim();
        const isReviewer = /-(reviewer|checker)$/i.test(typeName);
        const isOffloadTarget = typeName === 'research' || isReviewer;
        if (
          model === 'flash' &&
          isOffloadTarget &&
          conversationId &&
          !isAutomatedSession(event) &&
          ext.enabled &&
          extTools.length > 0 &&
          !/\[(external-fallback|allow-builtin)\]/i.test(prompt)
        ) {
          const quotaCfg = cfg.quotaControl || {};
          const watermarkPath = Object.prototype.hasOwnProperty.call(options, 'watermarkPath')
            ? options.watermarkPath
            : quotaCfg.watermarkPath;
          const creditLedgerPath = Object.prototype.hasOwnProperty.call(options, 'creditLedgerPath')
            ? options.creditLedgerPath
            : quotaCfg.creditLedgerPath;
          const nudgeStatePath = Object.prototype.hasOwnProperty.call(options, 'nudgeStatePath')
            ? options.nudgeStatePath
            : path.join(cfg.stateDir, 'subagent-offload-nudge-state.json');
          const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
          const watermarkLevel =
            options.watermarkLevelOverride !== undefined
              ? String(options.watermarkLevelOverride).trim().toLowerCase()
              : readWatermarkLevel(watermarkPath);
          const thresholdUsd =
            Number.isFinite(Number(quotaCfg.creditFallbackThresholdUsd)) &&
            Number(quotaCfg.creditFallbackThresholdUsd) > 0
              ? Number(quotaCfg.creditFallbackThresholdUsd)
              : 95;
          const creditAvailable =
            options.creditAvailableOverride !== undefined
              ? Boolean(options.creditAvailableOverride)
              : isCreditAvailable(creditLedgerPath, thresholdUsd, nowMs);

          if ((watermarkLevel === 'elevated' || watermarkLevel === 'critical') && creditAvailable) {
            const category = isReviewer ? 'reviewer' : 'research';
            const nudgeKey = `${conversationId}|${category}`;
            if (shouldNudgeAndRecord(nudgeStatePath, nudgeKey, nowMs)) {
              appendGuardTelemetry(
                {
                  action: 'offload_nudged',
                  rule: category === 'reviewer' ? 'credit_offload_nudge_reviewer' : 'credit_offload_nudge_research',
                  typeName,
                  requestedModel: 'flash',
                  watermarkLevel,
                  category,
                  conversationId,
                },
                telemetryFile
              );
              const preferredTool = isReviewer
                ? ext.batchTool || ext.researchTool || ext.workerTool
                : ext.researchTool || ext.batchTool || ext.workerTool;
              const preferLiteNote =
                typeName === 'research' && STRUCTURED_EXTRACT_RE.test(prompt)
                  ? '（此类枚举/结构化抽取也推荐 `Model="flash_lite"`）'
                  : '';
              return {
                decision: 'deny',
                reason: `[子代理外部配额分流守卫] 当前水位=${watermarkLevel} 且外部额度池可用，请优先调用 \`${preferredTool}\` 分流以节省主订阅配额${preferLiteNote}。若确需内置 \`${typeName}\` 兜底，直接重试本调用（同会话 10 分钟内自动放行）或在 Prompt 标注 \`[allow-builtin]\`。`,
              };
            }
          }
        }
        return { decision: 'allow' };
      }

      const modelLabel = model || '<omitted/inherit>';
      appendGuardTelemetry(
        {
          action: 'denied',
          rule: 'readonly_light_subagent_downgrade',
          typeName,
          requestedModel: modelLabel,
          conversationId: String(event.conversationId || ''),
        },
        telemetryFile
      );
      return {
        decision: 'deny',
        reason: `[子代理额度守卫] \`${typeName}\` 子代理禁止以 \`${modelLabel}\` 消耗主模型顶配额度。请显式指定 \`Model: "flash"\`（批量结构化提取用 \`"flash_lite"\`）${extHint}；仅在极端疑难复核时于 Prompt 附加 \`[allow-pro]\`。`,
      };
    }

    if (model === 'flash' || model === 'flash_lite' || model === 'pro') {
      if (model === 'pro' && !allowProOverride) {
        appendGuardTelemetry(
          {
            action: 'denied',
            rule: 'general_subagent_pro_requires_tag',
            typeName,
            requestedModel: model,
            conversationId: String(event.conversationId || ''),
          },
          telemetryFile
        );
        return {
          decision: 'deny',
          reason: `[子代理额度守卫] \`${typeName}\` 子代理请求 \`Model: "pro"\` 需具备高复杂度依据。请优先改用 \`Model: "flash"\`${extHint}；确需 Pro 级推理时请在 Prompt 中标注 \`[allow-pro]\`。`,
        };
      }
      return { decision: 'allow' };
    }

    if (!model || model === 'inherit' || FRONTIER_DISPLAY_MODEL_RE.test(model)) {
      if (allowInheritOverride) {
        return { decision: 'allow' };
      }
      const isFrontierDisplay = Boolean(model) && model !== 'inherit';
      const modelLabel = isFrontierDisplay ? String(rawModel || model) : model || '<omitted/inherit>';
      appendGuardTelemetry(
        {
          action: 'auto_downgraded',
          rule: isFrontierDisplay ? 'frontier_display_model_auto_downgrade_flash' : 'implicit_inherit_auto_downgrade_flash',
          typeName,
          requestedModel: modelLabel,
          overwrittenModel: 'flash',
          conversationId: String(event.conversationId || ''),
        },
        telemetryFile
      );
      return {
        decision: 'allow',
        overwrite: { Model: 'flash' },
      };
    }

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
    out = evaluateSubagentModelGuard(event);
  } catch {
    out = { decision: 'allow' };
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = {
  evaluateSubagentModelGuard,
  isReadOnlyOrLightType,
  readWatermarkLevel,
  isCreditAvailable,
  OFFLOAD_NUDGE_COOLDOWN_MS,
  READONLY_OR_LIGHT_TYPES,
  LIGHT_MODELS,
  FRONTIER_DISPLAY_MODEL_RE,
  LIGHT_DISPLAY_MODEL_RE,
};
