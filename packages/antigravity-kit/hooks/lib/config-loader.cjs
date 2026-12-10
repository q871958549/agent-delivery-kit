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
  verifyCommandHint: '',
});

function expandHome(inputPath) {
  const s = String(inputPath || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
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
        ? override.secretGuard.extraPatterns.map(String).filter(Boolean)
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
    verifyCommandHint: String(
      (override && typeof override.verifyCommandHint === 'string' && override.verifyCommandHint) ||
        base.verifyCommandHint ||
        ''
    ),
  };
  return result;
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
  getDefaultConfigPath,
  loadKitConfig,
};
