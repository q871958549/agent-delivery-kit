'use strict';
/**
 * Shared configuration loader for antigravity-kit hooks.
 *
 * Resolution priority:
 *   1. `options.configOverride` (in-memory override for tests)
 *   2. `process.env.ANTIGRAVITY_KIT_CONFIG`
 *   3. `~/.config/antigravity-kit/local.env.json`
 *
 * 100% fail-open: missing files, unreadable paths, or malformed JSON safely fall back to defaults.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_CONFIG = Object.freeze({
  profile: 'personal',
  language: 'zh-CN',
  stateDir: '~/.antigravity-kit/state',
  telemetryDir: '~/.antigravity-kit/telemetry',
  contextThresholds: {
    offloadTokens: 220000,
    stepDepthInterval: 400,
    readFloodMediumTokens: 90000,
    readFloodHighTokens: 150000,
    hugeFileTokens: 100000,
    hugeFileBytes: 40960,
    cmdDumpTokens: 100000,
    cmdBurstTokens: 120000,
  },
  externalOffload: {
    enabled: false,
    researchTool: '',
    batchTool: '',
    workerTool: '',
  },
  secretGuard: {
    extraPatterns: [],
  },
  worktreeAnchor: {
    claimsPath: '',
    refineryStatusPath: '',
  },
  mcpCircuitBreaker: {
    cooldownMinutes: 30,
  },
  quotaControl: Object.freeze({
    watermarkPath: '',
    creditLedgerPath: '',
    elevatedReadThreshold: 4,
    elevatedBurstThreshold: 5,
    elevatedSearchThreshold: 3,
    creditFallbackThresholdUsd: 95,
  }),
  disabledHooks: Object.freeze([]),
  commandSlimming: Object.freeze({
    enabled: false,
    maxLines: 80,
    maxBytes: 6144,
  }),
  readAutoBound: Object.freeze({
    enabled: true,
    maxBytes: 32768,
    endLine: 250,
  }),
  commandBurstHardDeny: false,
  searchFloodHardDeny: false,
  verifyCommandHint: '',
});

function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeStateKey(key) {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function parseJsonObjectString(raw) {
  try {
    const cleaned = stripBom(raw).trim();
    if (!cleaned) return null;
    const parsed = JSON.parse(cleaned);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseEventStdin(raw) {
  const cleaned = stripBom(raw).trim();
  if (!cleaned) return {};
  return parseJsonObjectString(cleaned) || {};
}

function parseEventStdinStrict(raw) {
  const cleaned = stripBom(raw).trim();
  if (!cleaned) return { ok: true, event: {} };
  const parsed = parseJsonObjectString(cleaned);
  if (!parsed) {
    return { ok: false, error: 'Malformed or non-object hook event JSON on stdin' };
  }
  return { ok: true, event: parsed };
}

function extractCommandLine(args) {
  if (!isPlainObject(args)) return '';
  if (typeof args.CommandLine === 'string') return args.CommandLine;
  if (typeof args.command === 'string') return args.command;
  return '';
}

function extractFilePath(args) {
  if (!isPlainObject(args)) return '';
  if (typeof args.Path === 'string') return args.Path;
  if (typeof args.file_path === 'string') return args.file_path;
  if (typeof args.filePath === 'string') return args.filePath;
  return '';
}

function extractToolCall(event) {
  if (!isPlainObject(event)) return null;
  const rawTc = isPlainObject(event.toolCall) ? event.toolCall : isPlainObject(event.tool) ? event.tool : null;
  const name = String((rawTc && rawTc.name) || event.tool_name || event.toolName || '')
    .trim()
    .toLowerCase();
  if (!name) return null;
  const candidateArgs =
    (rawTc && (rawTc.args !== undefined ? rawTc.args : rawTc.arguments)) !== undefined
      ? rawTc.args !== undefined
        ? rawTc.args
        : rawTc.arguments
      : event.tool_input !== undefined
        ? event.tool_input
        : event.toolInput;
  let args = {};
  let argsParseError = false;
  if (isPlainObject(candidateArgs)) {
    args = candidateArgs;
  } else if (typeof candidateArgs === 'string' && candidateArgs.trim()) {
    const parsed = parseJsonObjectString(candidateArgs);
    if (parsed) {
      args = parsed;
    } else {
      argsParseError = true;
    }
  } else if (candidateArgs !== undefined && candidateArgs !== null) {
    argsParseError = true;
  }
  return { name, args, argsParseError, rawToolCall: rawTc };
}

function parsePositiveThreshold(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function safeStringify(value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(value, (_, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
  } catch {
    return String(value ?? '');
  }
}

function expandHome(inputPath) {
  const s = String(inputPath || '').replace(/\0/g, '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2).replace(/\\/g, '/'));
  }
  return s;
}

function getDefaultConfigPath() {
  const fromEnv = String(process.env.ANTIGRAVITY_KIT_CONFIG || '').trim();
  if (fromEnv) return expandHome(fromEnv);
  return path.join(os.homedir(), '.config', 'antigravity-kit', 'local.env.json');
}

function readJsonObjectSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function deepMergeConfig(base, override) {
  const result = {
    profile: String((override && override.profile) || base.profile || 'personal'),
    language: String((override && override.language) || base.language || 'zh-CN'),
    stateDir: expandHome((override && override.stateDir) || base.stateDir),
    telemetryDir: expandHome((override && override.telemetryDir) || base.telemetryDir),
    contextThresholds: {
      ...base.contextThresholds,
      ...(override && override.contextThresholds && typeof override.contextThresholds === 'object'
        ? override.contextThresholds
        : {}),
    },
    externalOffload: {
      ...base.externalOffload,
      ...(override && override.externalOffload && typeof override.externalOffload === 'object'
        ? override.externalOffload
        : {}),
    },
    secretGuard: {
      extraPatterns: Array.isArray(override && override.secretGuard && override.secretGuard.extraPatterns)
        ? override.secretGuard.extraPatterns
            .filter((item) => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean)
        : [...base.secretGuard.extraPatterns],
    },
    worktreeAnchor: {
      claimsPath: expandHome(
        (override && override.worktreeAnchor && override.worktreeAnchor.claimsPath) || base.worktreeAnchor.claimsPath
      ),
      refineryStatusPath: expandHome(
        (override && override.worktreeAnchor && override.worktreeAnchor.refineryStatusPath) ||
          base.worktreeAnchor.refineryStatusPath
      ),
    },
    mcpCircuitBreaker: {
      ...base.mcpCircuitBreaker,
      ...(override && override.mcpCircuitBreaker && typeof override.mcpCircuitBreaker === 'object'
        ? override.mcpCircuitBreaker
        : {}),
    },
    quotaControl: (() => {
      const rawQuota =
        override && override.quotaControl && typeof override.quotaControl === 'object'
          ? override.quotaControl
          : {};
      const pickPosInt = (val, fallback) =>
        Number.isFinite(Number(val)) && Number(val) > 0 ? Math.floor(Number(val)) : fallback;
      const pickPosNum = (val, fallback) =>
        Number.isFinite(Number(val)) && Number(val) > 0 ? Number(val) : fallback;
      return {
        watermarkPath: expandHome(
          Object.prototype.hasOwnProperty.call(rawQuota, 'watermarkPath')
            ? rawQuota.watermarkPath
            : base.quotaControl.watermarkPath
        ),
        creditLedgerPath: expandHome(
          Object.prototype.hasOwnProperty.call(rawQuota, 'creditLedgerPath')
            ? rawQuota.creditLedgerPath
            : base.quotaControl.creditLedgerPath
        ),
        elevatedReadThreshold: pickPosInt(rawQuota.elevatedReadThreshold, base.quotaControl.elevatedReadThreshold),
        elevatedBurstThreshold: pickPosInt(rawQuota.elevatedBurstThreshold, base.quotaControl.elevatedBurstThreshold),
        elevatedSearchThreshold: pickPosInt(
          rawQuota.elevatedSearchThreshold,
          base.quotaControl.elevatedSearchThreshold
        ),
        creditFallbackThresholdUsd: pickPosNum(
          rawQuota.creditFallbackThresholdUsd,
          base.quotaControl.creditFallbackThresholdUsd
        ),
      };
    })(),
    disabledHooks: Array.from(
      new Set(
        (Array.isArray(override && override.disabledHooks) ? override.disabledHooks : base.disabledHooks)
          .map((item) => String(item || '').trim().toLowerCase())
          .filter(Boolean)
      )
    ),
    commandSlimming: (() => {
      const rawSlim =
        override && override.commandSlimming && typeof override.commandSlimming === 'object'
          ? override.commandSlimming
          : {};
      return {
        enabled: Boolean(
          Object.prototype.hasOwnProperty.call(rawSlim, 'enabled') ? rawSlim.enabled : base.commandSlimming.enabled
        ),
        maxLines:
          Number.isFinite(Number(rawSlim.maxLines)) && Number(rawSlim.maxLines) > 0
            ? Math.floor(Number(rawSlim.maxLines))
            : base.commandSlimming.maxLines,
        maxBytes:
          Number.isFinite(Number(rawSlim.maxBytes)) && Number(rawSlim.maxBytes) > 0
            ? Math.floor(Number(rawSlim.maxBytes))
            : base.commandSlimming.maxBytes,
      };
    })(),
    readAutoBound: (() => {
      const rawAuto =
        override && override.readAutoBound && typeof override.readAutoBound === 'object'
          ? override.readAutoBound
          : {};
      return {
        enabled: Boolean(
          Object.prototype.hasOwnProperty.call(rawAuto, 'enabled') ? rawAuto.enabled : base.readAutoBound.enabled
        ),
        maxBytes:
          Number.isFinite(Number(rawAuto.maxBytes)) && Number(rawAuto.maxBytes) > 0
            ? Math.floor(Number(rawAuto.maxBytes))
            : base.readAutoBound.maxBytes,
        endLine:
          Number.isFinite(Number(rawAuto.endLine)) && Number(rawAuto.endLine) > 0
            ? Math.floor(Number(rawAuto.endLine))
            : base.readAutoBound.endLine,
      };
    })(),
    commandBurstHardDeny: Boolean(
      override && Object.prototype.hasOwnProperty.call(override, 'commandBurstHardDeny')
        ? override.commandBurstHardDeny
        : base.commandBurstHardDeny
    ),
    searchFloodHardDeny: Boolean(
      override && Object.prototype.hasOwnProperty.call(override, 'searchFloodHardDeny')
        ? override.searchFloodHardDeny
        : base.searchFloodHardDeny
    ),
    verifyCommandHint: String(
      (override && typeof override.verifyCommandHint === 'string' && override.verifyCommandHint) ||
        base.verifyCommandHint ||
        ''
    ),
  };
  return result;
}

function isHookDisabled(cfg, hookName) {
  const list = cfg && Array.isArray(cfg.disabledHooks) ? cfg.disabledHooks : [];
  const target = String(hookName || '').trim().toLowerCase();
  if (!target || list.length === 0) return false;
  return list.some((entry) => String(entry || '').trim().toLowerCase() === target);
}

function loadKitConfig(options = {}) {
  if (options && options.configOverride && typeof options.configOverride === 'object') {
    return deepMergeConfig(DEFAULT_CONFIG, options.configOverride);
  }
  const configPath = options && options.configPath ? expandHome(options.configPath) : getDefaultConfigPath();
  const userCfg = readJsonObjectSafe(configPath);
  return deepMergeConfig(DEFAULT_CONFIG, userCfg || {});
}

module.exports = {
  DEFAULT_CONFIG,
  expandHome,
  extractCommandLine,
  extractFilePath,
  extractToolCall,
  getDefaultConfigPath,
  isHookDisabled,
  isPlainObject,
  isSafeStateKey,
  loadKitConfig,
  parseEventStdin,
  parseEventStdinStrict,
  parseJsonObjectString,
  parsePositiveThreshold,
  safeStringify,
  stripBom,
};
