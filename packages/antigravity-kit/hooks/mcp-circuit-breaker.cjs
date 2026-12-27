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
const {
  extractToolCall,
  isHookDisabled,
  isPlainObject,
  isSafeStateKey,
  loadKitConfig,
  parseEventStdin,
  parseJsonObjectString,
  safeStringify,
} = require('./lib/config-loader.cjs');

const DEFAULT_BREAKER_TTL_MS = 30 * 60 * 1000;
const MAX_BREAKER_ENTRIES = 40;
const TRANSPORT_TIMEOUT_RE =
  /timed\s*out|\btimeout\b|deadline\s*exceeded|broken\s*pipe|connection\s*(?:closed|reset|refused)|\b(?:etimedout|econnreset|econnrefused|epipe|eof)\b|mcp_deadline_exceeded|mcp_batch_deadline_exceeded|transport.*closed/i;

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return Object.create(null);
    const parsed = parseJsonObjectString(fs.readFileSync(filePath, 'utf8'));
    return parsed || Object.create(null);
  } catch {
    return Object.create(null);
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
  const tc = extractToolCall(event);
  if (!tc || tc.name !== 'call_mcp_tool') return null;
  const args = tc.args;
  const serverName = String(args.ServerName || args.serverName || args.server || '').trim() || '_unknown_mcp';
  const toolName = String(args.ToolName || args.toolName || '').trim() || 'unknown_tool';
  const rawArguments = args.Arguments !== undefined ? args.Arguments : args.arguments;
  let toolArgs = {};
  let argumentsInvalid = false;
  if (isPlainObject(rawArguments)) {
    toolArgs = rawArguments;
  } else if (typeof rawArguments === 'string' && rawArguments.trim()) {
    const parsed = parseJsonObjectString(rawArguments);
    if (parsed) {
      toolArgs = parsed;
    } else {
      argumentsInvalid = true;
    }
  } else if (rawArguments !== undefined && rawArguments !== null) {
    argumentsInvalid = true;
  }
  const conversationId = String(event.conversationId || '').trim() || '_default';
  const baseCwd = String(
    event.cwd || (Array.isArray(event.workspacePaths) ? event.workspacePaths[0] : '') || ''
  ).trim();
  return { serverName, toolName, toolArgs, argumentsInvalid, conversationId, baseCwd };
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

    if (meta.argumentsInvalid) {
      return {
        decision: 'deny',
        reason: `[MCP 参数护栏] 拒绝调用 ${meta.serverName}.${meta.toolName}：Arguments 必须是合法 JSON 对象。`,
      };
    }

    const hasCustomExists = typeof options.existsSync === 'function';
    const wdList = collectWorkingDirectories(meta.toolArgs);
    for (const item of wdList) {
      const resolvedDir =
        path.isAbsolute(item.dir) || !meta.baseCwd ? item.dir : path.resolve(meta.baseCwd, item.dir);
      let isValidDir = false;
      if (hasCustomExists) {
        isValidDir = Boolean(options.existsSync(resolvedDir));
      } else {
        try {
          isValidDir = fs.statSync(resolvedDir).isDirectory();
        } catch {
          isValidDir = false;
        }
      }
      if (!isValidDir) {
        return {
          decision: 'deny',
          reason: `[MCP 工作目录护栏] 拒绝调用 ${meta.serverName}.${meta.toolName}：${item.field} 指向不存在或非目录路径（${item.dir}）。请先运行 git worktree list 确认有效工作树路径后再调用。`,
        };
      }
    }

    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const statePath = Object.prototype.hasOwnProperty.call(options, 'statePath')
      ? options.statePath
      : path.join(cfg.telemetryDir, 'mcp-circuit-breaker.json');
    const state = readJsonSafe(statePath);
    const key = `${meta.conversationId}::${meta.serverName}`;
    const entry =
      isSafeStateKey(key) && isPlainObject(state.breakers) && Object.prototype.hasOwnProperty.call(state.breakers, key)
        ? state.breakers[key]
        : null;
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
  const seen = new WeakSet();
  const visit = (node, depth = 0) => {
    if (depth > 4 || node == null) return;
    if (typeof node === 'string') {
      texts.push(node);
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node.message === 'string') texts.push(node.message);
    if (typeof node.text === 'string') texts.push(node.text);
    if (typeof node.error === 'string') texts.push(node.error);
    if (node.error && typeof node.error === 'object') visit(node.error, depth + 1);
    if (Array.isArray(node.content)) visit(node.content, depth + 1);
    if (node.structuredContent && typeof node.structuredContent === 'object') visit(node.structuredContent, depth + 1);
    if (node.result && typeof node.result === 'object') visit(node.result, depth + 1);
  };
  visit(payload);
  return texts;
}

function firstNonEmptyResponse(event) {
  const keys = ['toolResponse', 'toolOutput', 'toolResult', 'result', 'output'];
  for (const k of keys) {
    const val = event[k];
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' && val.trim() === '') continue;
    return val;
  }
  return null;
}

function isStructuredTimeoutCode(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (obj.timedOut === true) return 'timedOut';
  const code = String(obj.code || '').trim();
  const lower = code.toLowerCase();
  if (
    lower === 'mcp_deadline_exceeded' ||
    lower === 'mcp_batch_deadline_exceeded' ||
    lower === 'etimedout' ||
    lower === 'econnreset' ||
    lower === 'econnrefused' ||
    lower === 'epipe' ||
    (obj.ok === false && lower === 'timeout')
  ) {
    return code;
  }
  return '';
}

function detectMcpFailureReason(event) {
  if (!event || typeof event !== 'object') return '';

  if (event.error !== undefined && event.error !== null) {
    if (typeof event.error === 'string') {
      const m = event.error.match(TRANSPORT_TIMEOUT_RE);
      if (m) return `transport_error:${m[0].toLowerCase()}`;
    } else if (typeof event.error === 'object') {
      const codeHit = isStructuredTimeoutCode(event.error);
      if (codeHit) return `structured:${codeHit}`;
      const serialized = safeStringify(event.error);
      if (serialized && serialized !== '{}') {
        const m = serialized.match(TRANSPORT_TIMEOUT_RE);
        if (m) return `transport_error:${m[0].toLowerCase()}`;
      }
    }
  }
  const resp = firstNonEmptyResponse(event);
  const hasIsError = Boolean(event.isError || (resp && typeof resp === 'object' && resp.isError));

  if (resp && typeof resp === 'object') {
    const topCode = isStructuredTimeoutCode(resp);
    if (topCode) return `structured:${topCode}`;
    const sc = resp.structuredContent || resp.result || null;
    const scCode = isStructuredTimeoutCode(sc);
    if (scCode) return `structured:${scCode}`;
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
    if (!isPlainObject(state.breakers)) {
      state.breakers = Object.create(null);
    }
    const key = `${meta.conversationId}::${meta.serverName}`;
    if (!isSafeStateKey(key)) return {};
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

function parsePhaseArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--phase=')) {
      const val = arg.slice('--phase='.length).trim().toLowerCase();
      return val === 'post' || val === 'pre' ? val : 'invalid';
    }
    if (arg === '--phase') {
      const next = i + 1 < argv.length ? String(argv[i + 1] || '').trim().toLowerCase() : '';
      return next === 'post' || next === 'pre' ? next : 'invalid';
    }
  }
  if (argv.length === 1) {
    const bare = String(argv[0] || '').trim().toLowerCase();
    if (bare === 'post' || bare === 'pre') return bare;
  }
  return 'pre';
}

if (require.main === module) {
  const phase = parsePhaseArg(process.argv.slice(2));
  if (phase === 'invalid') {
    process.stdout.write('{}');
  } else {
    const isPost = phase === 'post';
    let out = isPost ? {} : { decision: 'allow' };
    try {
      const raw = fs.readFileSync(0, 'utf8');
      const event = parseEventStdin(raw);
      out = isPost ? evaluatePostMcpCall(event) : evaluatePreMcpCall(event);
    } catch {
      out = isPost ? {} : { decision: 'allow' };
    }
    process.stdout.write(JSON.stringify(out));
  }
}

module.exports = {
  DEFAULT_BREAKER_TTL_MS,
  detectMcpFailureReason,
  evaluatePostMcpCall,
  evaluatePreMcpCall,
  extractMcpCallMeta,
};
