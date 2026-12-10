'use strict';
/**
 * Antigravity Hook —— MCP 工具调用会话熔断与失效工作目录拦截守卫。
 *
 * PreToolUse (--phase pre):
 *   1) 拦截 Arguments.workingDirectory 或 Arguments.tasks[*].workingDirectory 指向不存在目录的派发；
 *   2) 校验同会话同 MCP server 是否处于熔断冷却期（默认 30 分钟），命中直接拒绝并指导降级内置工具。
 * PostToolUse (--phase post):
 *   检测 call_mcp_tool 的超时 / 断连 / deadline exceeded 响应，命中后原子写入会话级熔断标记。
 *
 * 100% fail-open：任何 I/O 或解析异常均放行（pre 返回 allow，post 返回 {}）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { isHookDisabled, loadKitConfig } = require('./lib/config-loader.cjs');

const DEFAULT_BREAKER_TTL_MS = 30 * 60 * 1000;
const MAX_BREAKER_ENTRIES = 40;
const TRANSPORT_TIMEOUT_RE =
  /timed\s*out|\btimeout\b|deadline\s*exceeded|broken\s*pipe|connection\s*(?:closed|reset|refused)|\beof\b|mcp_deadline_exceeded|mcp_batch_deadline_exceeded|transport.*closed/i;

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStateSafe(statePath, state, nowMs) {
  try {
    if (!statePath) return;
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const entries = Object.entries(state.breakers || {}).filter(
      ([, v]) => v && typeof v === 'object' && Number(v.untilMs) > nowMs
    );
    entries.sort((a, b) => (Number(b[1].updatedMs) || 0) - (Number(a[1].updatedMs) || 0));
    const pruned = {
      schemaVersion: 1,
      breakers: Object.fromEntries(entries.slice(0, MAX_BREAKER_ENTRIES)),
    };
    const tmp = `${statePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(pruned, null, 2), 'utf8');
    fs.renameSync(tmp, statePath);
  } catch {
    // 100% fail-open
  }
}

function extractMcpCallMeta(event) {
  if (!event || typeof event !== 'object') return null;
  const tc = event.toolCall || event.tool || null;
  if (!tc || !/^call_mcp_tool$/i.test(String(tc.name || ''))) return null;
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const serverName = String(args.ServerName || args.serverName || args.server || '').trim() || '_unknown_mcp';
  const toolName = String(args.ToolName || args.toolName || '').trim() || 'unknown_tool';
  const rawArguments = args.Arguments;
  let toolArgs = {};
  if (rawArguments && typeof rawArguments === 'object') {
    toolArgs = rawArguments;
  } else if (typeof rawArguments === 'string' && rawArguments.trim()) {
    try {
      const parsed = JSON.parse(rawArguments);
      if (parsed && typeof parsed === 'object') toolArgs = parsed;
    } catch {
      toolArgs = {};
    }
  }
  const conversationId = String(event.conversationId || '').trim() || '_default';
  return { serverName, toolName, toolArgs, conversationId };
}

function collectWorkingDirectories(toolArgs) {
  const dirs = [];
  if (toolArgs && typeof toolArgs.workingDirectory === 'string' && toolArgs.workingDirectory.trim()) {
    dirs.push({ field: 'Arguments.workingDirectory', dir: toolArgs.workingDirectory.trim() });
  }
  if (toolArgs && Array.isArray(toolArgs.tasks)) {
    toolArgs.tasks.forEach((item, idx) => {
      if (item && typeof item.workingDirectory === 'string' && item.workingDirectory.trim()) {
        dirs.push({ field: `Arguments.tasks[${idx}].workingDirectory`, dir: item.workingDirectory.trim() });
      }
    });
  }
  return dirs;
}

function evaluatePreMcpCall(event, options = {}) {
  try {
    const meta = extractMcpCallMeta(event);
    if (!meta) return { decision: 'allow' };

    const cfg = loadKitConfig(options);
    if (isHookDisabled(cfg, 'mcp-circuit-breaker')) return { decision: 'allow' };

    const existsFn = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;
    const wdList = collectWorkingDirectories(meta.toolArgs);
    for (const item of wdList) {
      if (!existsFn(item.dir)) {
        return {
          decision: 'deny',
          reason: `[MCP 工作目录护栏] 拒绝调用 ${meta.serverName}.${meta.toolName}：${item.field} 指向不存在的目录（${item.dir}）。请先运行 git worktree list 确认有效工作树路径后再调用。`,
        };
      }
    }

    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const statePath = Object.prototype.hasOwnProperty.call(options, 'statePath')
      ? options.statePath
      : path.join(cfg.telemetryDir, 'mcp-circuit-breaker.json');
    const state = readJsonSafe(statePath);
    const key = `${meta.conversationId}::${meta.serverName}`;
    const entry = state.breakers && state.breakers[key];
    if (entry && typeof entry === 'object' && Number(entry.untilMs) > nowMs) {
      const remainMin = Math.max(1, Math.ceil((Number(entry.untilMs) - nowMs) / 60000));
      return {
        decision: 'deny',
        reason: `[MCP 会话熔断器] 本会话中 MCP 服务 ${meta.serverName} 因先前调用 ${entry.toolName || '未知工具'} 发生超时/断连（${entry.reason || 'timeout'}），已进入熔断冷却期（剩余约 ${remainMin} 分钟）。请立即改用内置 run_command / read_file / invoke_subagent(Model="flash")，严禁重复重试失效 MCP。`,
      };
    }

    return { decision: 'allow' };
  } catch {
    return { decision: 'allow' };
  }
}

function extractResultTexts(payload) {
  const texts = [];
  const visit = (node, depth = 0) => {
    if (depth > 4 || node == null) return;
    if (typeof node === 'string') {
      texts.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      if (typeof node.message === 'string') texts.push(node.message);
      if (typeof node.text === 'string') texts.push(node.text);
      if (typeof node.error === 'string') texts.push(node.error);
      if (node.error && typeof node.error === 'object') visit(node.error, depth + 1);
      if (Array.isArray(node.content)) visit(node.content, depth + 1);
      if (node.structuredContent && typeof node.structuredContent === 'object') visit(node.structuredContent, depth + 1);
      if (node.result && typeof node.result === 'object') visit(node.result, depth + 1);
    }
  };
  visit(payload);
  return texts;
}

function detectMcpFailureReason(event) {
  if (!event || typeof event !== 'object') return '';

  const errTexts = [];
  if (event.error) {
    errTexts.push(typeof event.error === 'string' ? event.error : JSON.stringify(event.error));
  }
  const resp = event.toolResponse ?? event.toolOutput ?? event.toolResult ?? event.result ?? event.output ?? null;
  const hasIsError = Boolean(event.isError || (resp && typeof resp === 'object' && resp.isError));

  if (errTexts.length > 0) {
    const joined = errTexts.join('\n');
    const m = joined.match(TRANSPORT_TIMEOUT_RE);
    return m ? `transport_error:${m[0].toLowerCase()}` : 'tool_error';
  }

  if (resp && typeof resp === 'object') {
    if (
      resp.timedOut === true ||
      resp.code === 'mcp_deadline_exceeded' ||
      resp.code === 'mcp_batch_deadline_exceeded' ||
      (resp.ok === false && resp.code === 'timeout')
    ) {
      return `structured:${resp.code || 'timedOut'}`;
    }
    const sc = resp.structuredContent || resp.result || null;
    if (sc && typeof sc === 'object') {
      if (
        sc.timedOut === true ||
        sc.code === 'mcp_deadline_exceeded' ||
        sc.code === 'mcp_batch_deadline_exceeded' ||
        (sc.ok === false && sc.code === 'timeout')
      ) {
        return `structured:${sc.code || 'timedOut'}`;
      }
    }
  }

  const candidateTexts = extractResultTexts(resp);
  for (const txt of candidateTexts) {
    const trimmed = String(txt || '').trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (
          parsed &&
          (parsed.timedOut === true ||
            parsed.code === 'mcp_deadline_exceeded' ||
            parsed.code === 'mcp_batch_deadline_exceeded' ||
            (parsed.ok === false && (parsed.code === 'timeout' || TRANSPORT_TIMEOUT_RE.test(String(parsed.message || '')))))
        ) {
          return `json_result:${parsed.code || 'timedOut'}`;
        }
      } catch {
        // non-JSON
      }
    }
    if (hasIsError) {
      const m = trimmed.match(TRANSPORT_TIMEOUT_RE);
      if (m) return `is_error:${m[0].toLowerCase()}`;
    }
  }

  return '';
}

function evaluatePostMcpCall(event, options = {}) {
  try {
    const meta = extractMcpCallMeta(event);
    if (!meta) return {};

    const cfg = loadKitConfig(options);
    if (isHookDisabled(cfg, 'mcp-circuit-breaker')) return {};

    const reason = detectMcpFailureReason(event);
    if (!reason) return {};

    const cooldownMin = Number(cfg.mcpCircuitBreaker && cfg.mcpCircuitBreaker.cooldownMinutes);
    const ttlMs = Number.isFinite(cooldownMin) && cooldownMin > 0 ? cooldownMin * 60 * 1000 : DEFAULT_BREAKER_TTL_MS;

    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const statePath = Object.prototype.hasOwnProperty.call(options, 'statePath')
      ? options.statePath
      : path.join(cfg.telemetryDir, 'mcp-circuit-breaker.json');
    const state = readJsonSafe(statePath);
    if (!state.breakers || typeof state.breakers !== 'object') {
      state.breakers = {};
    }
    const key = `${meta.conversationId}::${meta.serverName}`;
    state.breakers[key] = {
      conversationId: meta.conversationId,
      serverName: meta.serverName,
      toolName: meta.toolName,
      reason,
      trippedAtMs: nowMs,
      untilMs: nowMs + ttlMs,
      updatedMs: nowMs,
    };
    writeStateSafe(statePath, state, nowMs);
  } catch {
    // 100% fail-open
  }
  return {};
}

if (require.main === module) {
  const phaseIdx = process.argv.indexOf('--phase');
  const phaseArg = phaseIdx >= 0 ? process.argv[phaseIdx + 1] : process.argv[2];
  const isPost = String(phaseArg || 'pre').trim().toLowerCase() === 'post';
  let out = isPost ? {} : { decision: 'allow' };
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const event = JSON.parse(raw || '{}');
    out = isPost ? evaluatePostMcpCall(event) : evaluatePreMcpCall(event);
  } catch {
    out = isPost ? {} : { decision: 'allow' };
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = {
  DEFAULT_BREAKER_TTL_MS,
  detectMcpFailureReason,
  evaluatePostMcpCall,
  evaluatePreMcpCall,
  extractMcpCallMeta,
};
