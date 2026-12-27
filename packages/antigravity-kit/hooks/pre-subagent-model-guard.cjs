'use strict';
/**
 * Antigravity PreToolUse Hook —— 拦截未降级或错误继承顶配主模型的内置子代理调用。
 *
 * 规则：
 *   1) 只读研究 / 审查 / browser 子代理（research, browser, *-reviewer, *-checker）：
 *      - 未传 Model、传 "inherit" 或未标注 [allow-pro] 时传 "pro" -> 拦截并引导改用
 *        Model="flash"/"flash_lite"（若配置了 externalOffload 则同时引导外部只读引擎）；
 *   2) "self" 或通用子代理：
 *      - 未传 Model 或传 "inherit"（且未含 [allow-inherit]/[allow-pro]）-> 拦截并引导显式传 flash/flash_lite；
 *      - 显式传 "pro" 需在 Prompt 中附加 [allow-pro]；
 *   3) 100% fail-open。
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  extractToolCall,
  isHookDisabled,
  loadKitConfig,
  parseEventStdin,
} = require('./lib/config-loader.cjs');

const READONLY_OR_LIGHT_TYPES = new Set([
  'research',
  'browser',
  'api-sync-checker',
  'db-migration-reviewer',
  'security-reviewer',
  'ui-reviewer',
]);
const LIGHT_MODELS = new Set(['flash', 'flash_lite']);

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
    if (!tc || tc.name !== 'invoke_subagent') {
      return { decision: 'allow' };
    }

    const args = tc.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { decision: 'allow' };
    }

    const cfg = loadKitConfig(options);
    if (isHookDisabled(cfg, 'pre-subagent-model-guard')) return { decision: 'allow' };
    const typeName =
      stripOuterQuotes(args.TypeName !== undefined ? args.TypeName : args.typeName || 'self').toLowerCase() || 'self';
    const rawModel = args.Model !== undefined ? args.Model : args.model;
    const model = stripOuterQuotes(rawModel).toLowerCase();
    const prompt = String(args.Prompt || args.prompt || '');
    const allowProOverride = hasControlTag(prompt, 'allow-pro');
    const allowInheritOverride = hasControlTag(prompt, 'allow-inherit') || allowProOverride;

    const telemetryFile = Object.prototype.hasOwnProperty.call(options, 'telemetryFile')
      ? options.telemetryFile
      : path.join(cfg.telemetryDir, 'subagent-guard-events.jsonl');

    const ext = cfg.externalOffload || {};
    const extHint =
      ext.enabled && (ext.researchTool || ext.batchTool || ext.workerTool)
        ? `；或改调外部卸载工具（${[ext.researchTool, ext.batchTool, ext.workerTool].filter(Boolean).join(' / ')}）`
        : '';

    if (isReadOnlyOrLightType(typeName)) {
      if (LIGHT_MODELS.has(model) || (model === 'pro' && allowProOverride)) {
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

    if ((model === '' || model === 'inherit') && allowInheritOverride) {
      return { decision: 'allow' };
    }

    const modelLabel = model || '<omitted>';
    appendGuardTelemetry(
      {
        action: 'denied',
        rule: 'general_subagent_explicit_model_required',
        typeName,
        requestedModel: modelLabel,
        conversationId: String(event.conversationId || ''),
      },
      telemetryFile
    );
    return {
      decision: 'deny',
      reason: `[子代理额度守卫] \`${typeName}\` 子代理禁止使用 \`${modelLabel}\`（易默认继承高配额度）。请显式传入 \`Model: "flash"\` 或 \`"flash_lite"\`${extHint}；仅当必须继承主模型时于 Prompt 加 \`[allow-inherit]\`。`,
    };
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
  READONLY_OR_LIGHT_TYPES,
  LIGHT_MODELS,
};
