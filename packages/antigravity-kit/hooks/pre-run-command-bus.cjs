'use strict';
/**
 * Antigravity PreToolUse(run_command) single-process hook bus.
 *
 * Evaluates in sequence inside one Node process:
 *   1. ./guard-secrets.cjs           (highest priority; short-circuits verbatim on any non-'allow' decision)
 *   2. ./pre-command-bloat-guard.cjs (context-hygiene auto-bounding / slimming / burst guard)
 *
 * Overwrites from earlier guards are shallow-merged and forwarded to subsequent guards.
 * Bus wrapper is 100% fail-open on parse or unexpected runtime exceptions.
 */
const fs = require('node:fs');
const {
  extractCommandLine,
  extractToolCall,
  parseEventStdin,
} = require('./lib/config-loader.cjs');
const guardSecrets = require('./guard-secrets.cjs');
const { evaluateCommandBloatGuard } = require('./pre-command-bloat-guard.cjs');

function applyCommandOverwrite(event, overwrite) {
  if (!overwrite || typeof overwrite !== 'object') return event;
  const hasCmdLine = typeof overwrite.CommandLine === 'string';
  const hasCmd = typeof overwrite.command === 'string';
  if (!hasCmdLine && !hasCmd) return event;

  const patchTarget = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const next = { ...obj };
    if (hasCmdLine) next.CommandLine = overwrite.CommandLine;
    if (hasCmd) next.command = overwrite.command;
    return next;
  };

  const nextEvent = { ...event };
  if (event.toolCall && typeof event.toolCall === 'object') {
    const nextTc = { ...event.toolCall };
    if (nextTc.args && typeof nextTc.args === 'object') nextTc.args = patchTarget(nextTc.args);
    if (nextTc.arguments && typeof nextTc.arguments === 'object') nextTc.arguments = patchTarget(nextTc.arguments);
    if (!nextTc.args && !nextTc.arguments) nextTc.args = patchTarget({});
    nextEvent.toolCall = nextTc;
  }
  if (event.tool && typeof event.tool === 'object') {
    const nextTool = { ...event.tool };
    if (nextTool.args && typeof nextTool.args === 'object') nextTool.args = patchTarget(nextTool.args);
    if (nextTool.arguments && typeof nextTool.arguments === 'object') nextTool.arguments = patchTarget(nextTool.arguments);
    nextEvent.tool = nextTool;
  }
  if (event.tool_input && typeof event.tool_input === 'object') {
    nextEvent.tool_input = patchTarget(event.tool_input);
  }
  if (event.toolInput && typeof event.toolInput === 'object') {
    nextEvent.toolInput = patchTarget(event.toolInput);
  }
  return nextEvent;
}

function mapSecretHitToDecision(hit) {
  if (!hit) return { decision: 'allow' };
  if (typeof hit === 'object') {
    if (hit.decision && hit.decision !== 'allow') return hit;
    if (hit.overwrite && typeof hit.overwrite === 'object') {
      return { decision: 'allow', overwrite: hit.overwrite };
    }
    return { decision: 'allow' };
  }
  if (hit === 'protected-guard-config') {
    return {
      decision: 'ask',
      reason: '修改已生效的运行态插件或 local.env.json 配置需你确认放行（可勾选本会话始终允许，无需关闭插件；开源源码仓不受此限制）。',
    };
  }
  return {
    decision: 'deny',
    reason:
      `已拦截：命令触发密钥/配置守卫（${hit}）。` +
      '请将真实密钥保留在 .gitignore 并仅提交 .example 模板，切勿读取凭据或篡改安全钩子配置。',
  };
}

function evaluateSecretStep(event, tc, options) {
  if (typeof options.evaluateSecretHook === 'function') {
    return options.evaluateSecretHook(event, options);
  }
  if (typeof options.evaluateCommand === 'function') {
    const cmd = extractCommandLine(tc.args);
    return mapSecretHitToDecision(options.evaluateCommand(cmd, options));
  }
  if (tc.argsParseError) {
    return {
      decision: 'deny',
      reason: '已拦截（fail-closed）：guard-secrets 检测到工具参数解析失败。',
    };
  }

  const hasSecretOptionOverride =
    options.configOverride !== undefined ||
    options.configPath !== undefined ||
    options.extraPatterns !== undefined ||
    options.checkStaged !== undefined;

  if (!hasSecretOptionOverride && typeof guardSecrets.handleHookEvent === 'function') {
    return guardSecrets.handleHookEvent(JSON.stringify(event), false);
  }

  const cwd = event.cwd || event.workingDirectory || '';
  const cmd = extractCommandLine(tc.args);
  const hit = guardSecrets.evaluateCommand(cmd, { ...options, cwd });
  return mapSecretHitToDecision(hit);
}

function evaluateRunCommandBus(event, options = {}) {
  try {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return { decision: 'allow' };
    }
    const tc = extractToolCall(event);
    if (!tc || tc.name !== 'run_command') {
      return { decision: 'allow' };
    }

    let mergedOverwrite = null;
    let currentEvent = event;

    // 1. Secret guard (highest priority; short-circuit verbatim on any non-'allow' decision)
    const secretRes = evaluateSecretStep(currentEvent, tc, options);
    if (secretRes && typeof secretRes === 'object') {
      if (secretRes.decision && secretRes.decision !== 'allow') {
        return secretRes;
      }
      if (secretRes.overwrite && typeof secretRes.overwrite === 'object') {
        mergedOverwrite = { ...(mergedOverwrite || {}), ...secretRes.overwrite };
        currentEvent = applyCommandOverwrite(currentEvent, secretRes.overwrite);
      }
    }

    // 2. Command bloat guard (receives updated CommandLine if prior step emitted overwrite)
    const bloatFn =
      typeof options.evaluateCommandBloatGuard === 'function'
        ? options.evaluateCommandBloatGuard
        : evaluateCommandBloatGuard;
    const bloatRes = bloatFn(currentEvent, options.bloatGuardOptions || options);
    if (bloatRes && typeof bloatRes === 'object') {
      if (bloatRes.decision && bloatRes.decision !== 'allow') {
        return bloatRes;
      }
      if (bloatRes.overwrite && typeof bloatRes.overwrite === 'object') {
        mergedOverwrite = { ...(mergedOverwrite || {}), ...bloatRes.overwrite };
      }
    }

    if (mergedOverwrite && Object.keys(mergedOverwrite).length > 0) {
      return { decision: 'allow', overwrite: mergedOverwrite };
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
    out = evaluateRunCommandBus(event);
  } catch {
    out = { decision: 'allow' };
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = {
  evaluateRunCommandBus,
  applyCommandOverwrite,
  mapSecretHitToDecision,
};
