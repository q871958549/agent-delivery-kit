'use strict';
/**
 * Antigravity PreInvocation hook —— 压缩后实况锚点 + 静音防膨胀/步深自控 + 首轮现代路由微教练。
 *
 * 三层能力（单进程、零额外开销、100% fail-open）：
 *   A. 压缩后原位续接锚点：检测到新 CHECKPOINT step 时注入 1 次实时 git 工作区锚点（可选附加外部认领/PR 锚点）；
 *   B. 长会话静音防膨胀与步深自控：高水位或长步深仅向模型注入内部卸载守卫，上下文压缩交由平台自动完成，
 *      严禁向用户输出 /compact 提醒或劝说新开会话；
 *   C. 首轮现代路由微教练：兼容 Antigravity 0-based invocationNum（0 或 1，同回合跟进自动节流）命中高阶场景注入简洁提示
 *      （默认关闭；AGY_HOOK_ENABLE_USER_MARKDOWN=1 时为规避宿主 protobuf scrubber 对 systemMessage.metadata 的 panic，会并入 systemMessage.systemMessage）。
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  isHookDisabled,
  isPlainObject,
  isSafeStateKey,
  loadKitConfig,
  parseEventStdin,
  parseJsonObjectString,
  parsePositiveThreshold,
} = require('./lib/config-loader.cjs');

const COOLDOWN_MS = 90 * 60 * 1000;
const CONTEXT_OFFLOAD_TOKENS_DEFAULT = 220000;
const STEP_DEPTH_BRAKE_INTERVAL_DEFAULT = 400;
const MAX_TRACKED_CONVS = 60;
const TAIL_READ_BYTES = 65536;
const MAX_TAIL_READ_BYTES = 1024 * 1024;

function sanitizeAnchorText(value, maxLen = 120) {
  return String(value || '')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

const BUCKETS = [
  {
    category: 'hard_debug',
    pattern: /死锁|竞态|偶发|诡异|疑难|深层根因|性能瓶颈|内存泄漏|算法难点|deadlock|race condition/i,
    tip: '💡 **习惯微提示**：疑难根因、竞态或性能瓶颈可直接使用 `/boost` 启动多代理深度排障；零散旁支查证也可用 `/btw <问题>`。',
  },
  {
    category: 'architecture',
    pattern: /重构|架构|改造方案|重新设计|状态机|大改|全面优化|refactor|architecture/i,
    tip: '💡 **习惯微提示**：架构/重构类任务可直接用 `/grill-me` 或 `/plan` 先锁死边界再实施，减少返工。',
  },
  {
    category: 'frontend_e2e',
    pattern: /页面|交互|弹窗|表单|前端|组件|列表页|E2E|Playwright|样式/i,
    tip: '💡 **习惯微提示**：涉及前端页面/交互改动时，优先用内置 `browser` 子代理（`Model="flash"`）自验首屏渲染与零控制台报错。',
  },
  {
    category: 'parallel',
    pattern: /并行|批量|多个\s*PR|前后端|全栈|联调|多模块|一起修|同时处理/i,
    tip: '💡 **习惯微提示**：多端联动或批量分片任务建议首轮拆出轻量子代理（`Model="flash"`）或 `run_workflow` 并行推进。',
  },
  {
    category: 'learn',
    pattern: /踩坑|复盘|教训|以后注意|别再|每次都|规范化|沉淀规则/i,
    tip: '💡 **习惯微提示**：排障踩坑或流程纠偏收尾时，可用 `/learn` 将经验固化为单测、静态守卫或就近规则，防止复发。',
  },
];

function normalizePathKey(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    return parseJsonObjectString(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function formatOffloadRecommendation(cfg) {
  const ext = (cfg && cfg.externalOffload) || {};
  if (ext.enabled) {
    const tools = [ext.researchTool, ext.batchTool, ext.workerTool].filter(Boolean);
    if (tools.length > 0) {
      return `优先调用已配置的外部卸载工具（${tools.map((t) => `\`${t}\``).join(' / ')}），次选 \`invoke_subagent(..., Model="flash")\` / \`flash_lite\``;
    }
  }
  return `优先调用 \`invoke_subagent(..., Model="flash")\` / \`"flash_lite"\` 或 \`run_workflow\`（按需先 \`ask_question\` 锁定范围）`;
}

function readActiveClaimAndPrAnchor({
  cid = '',
  toplevel = '',
  branch = '',
  claimsPath = '',
  refineryStatusPath = '',
} = {}) {
  if (!claimsPath && !refineryStatusPath) return '';

  const normCid = String(cid || '').trim();
  const normToplevel = normalizePathKey(toplevel);
  const normBranch = String(branch || '').trim();

  let matchedClaim = null;
  const claimsData = readJsonSafe(claimsPath);
  const claimsList = Array.isArray(claimsData && claimsData.claims) ? claimsData.claims : [];
  for (const c of claimsList) {
    if (!c || String(c.state || '').toLowerCase() !== 'active') continue;
    const cCid = String(c.conversationId || '').trim();
    const cPath = normalizePathKey(c.worktreePath);
    const cBranch = String(c.branch || '').trim();
    if (
      (normCid && cCid === normCid) ||
      (normToplevel && cPath && cPath === normToplevel) ||
      (normBranch && cBranch && cBranch === normBranch)
    ) {
      matchedClaim = c;
      break;
    }
  }

  let matchedPr = null;
  const statusData = readJsonSafe(refineryStatusPath);
  const results = Array.isArray(statusData && statusData.Results)
    ? statusData.Results
    : Array.isArray(statusData && statusData.results)
      ? statusData.results
      : [];
  const targetPrNum =
    matchedClaim && Number.isFinite(Number(matchedClaim.prNumber)) && Number(matchedClaim.prNumber) > 0
      ? Number(matchedClaim.prNumber)
      : 0;
  const lookupBranch = normBranch || (matchedClaim ? String(matchedClaim.branch || '').trim() : '');

  for (const r of results) {
    if (!r) continue;
    const dec = String(r.Decision || r.decision || '').trim();
    if (/^(merged|closed)$/i.test(dec)) continue;
    const rPr = Number(r.Pr || r.pr || 0);
    const rBranch = String(r.Branch || r.branch || '').trim();
    if ((targetPrNum && rPr === targetPrNum) || (lookupBranch && rBranch && rBranch === lookupBranch)) {
      matchedPr = r;
      break;
    }
  }

  if (!matchedClaim && !matchedPr) return '';

  const parts = [];
  if (matchedClaim) {
    const taskLabel = sanitizeAnchorText(matchedClaim.taskId || 'active', 48) || 'active';
    parts.push(`认领=${taskLabel}`);
    if (!normBranch && matchedClaim.branch) {
      parts.push(`分支=${sanitizeAnchorText(matchedClaim.branch, 48)}`);
    }
  }
  if (matchedPr) {
    const prNum = Number(matchedPr.Pr || matchedPr.pr || 0);
    const dec = sanitizeAnchorText(matchedPr.Decision || matchedPr.decision || '', 32);
    parts.push(`PR#${prNum}${dec ? `(${dec})` : ''}`);
  } else if (targetPrNum) {
    parts.push(`PR#${targetPrNum}`);
  }

  let seg = `${parts.join(' | ')}；`;
  if (seg.length > 96) {
    seg = `${seg.slice(0, 92)}…；`;
  }
  return seg;
}

function isAutomatedSession(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.isSubagent === true || Boolean(event.parentConversationId) || Boolean(event.agentRole)) {
    return true;
  }
  const input = String(event.lastUserInput || '').trim();
  if (!input) return false;
  if (
    /^(?:Anchor strictly to this unique worktree|Diagnose failing CI|Analyze PR #|Automated PR triage|Generate weekly report)/i.test(
      input
    )
  ) {
    return true;
  }
  if (/(?:^|\n)\s*(?:你是|作为|扮演).{0,24}(?:只读|审查|调研|实现)?子代理/.test(input)) {
    return true;
  }
  return false;
}

function inspectTranscriptTail(transcriptPath, fallbackSteps = 0, tailBytes = TAIL_READ_BYTES) {
  const result = {
    latestCheckpointStep: -1,
    latestStepIdx: Number.isFinite(Number(fallbackSteps)) ? Number(fallbackSteps) : 0,
    activeTokens: 0,
  };
  if (!transcriptPath || typeof transcriptPath !== 'string') return result;

  let fd = null;
  try {
    if (!fs.existsSync(transcriptPath)) return result;
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size <= 0) return result;

    fd = fs.openSync(transcriptPath, 'r');
    const maxWindow = Math.min(stat.size, Math.max(tailBytes, MAX_TAIL_READ_BYTES));
    let windowSize = Math.min(stat.size, Math.max(1024, tailBytes));

    while (windowSize > 0) {
      const readLen = Math.min(stat.size, windowSize);
      const offset = Math.max(0, stat.size - readLen);
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
      if (bytesRead <= 0) break;
      let text = buf.toString('utf8', 0, bytesRead);
      let truncatedFirstLine = false;
      if (offset > 0) {
        const nl = text.indexOf('\n');
        if (nl >= 0) {
          text = text.slice(nl + 1);
        } else {
          truncatedFirstLine = true;
          text = '';
        }
      }

      let foundCheckpoint = false;
      let foundTokens = false;
      if (text) {
        const lines = text.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const rawLine = lines[i].trim();
          if (!rawLine || rawLine[0] !== '{') continue;
          let obj;
          try {
            obj = JSON.parse(rawLine);
          } catch {
            continue;
          }
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;

          const hasStepIdx = typeof obj.step_index === 'number' && Number.isFinite(obj.step_index);
          const sIdx = hasStepIdx ? obj.step_index : NaN;
          if (hasStepIdx && sIdx > result.latestStepIdx) {
            result.latestStepIdx = sIdx;
          }
          if (!foundCheckpoint && obj.type === 'CHECKPOINT' && hasStepIdx) {
            result.latestCheckpointStep = Math.max(result.latestCheckpointStep, sIdx);
            foundCheckpoint = true;
          }
          if (!foundTokens && obj.type === 'PLANNER_RESPONSE') {
            const inTok = typeof obj.input_tokens === 'number' && Number.isFinite(obj.input_tokens) ? obj.input_tokens : 0;
            const cacheTok =
              typeof obj.cache_read_tokens === 'number' && Number.isFinite(obj.cache_read_tokens)
                ? obj.cache_read_tokens
                : 0;
            const sum = inTok + cacheTok;
            if (sum > 0) {
              result.activeTokens = sum;
              foundTokens = true;
            }
          }
        }
      }

      if ((foundTokens && !truncatedFirstLine) || offset === 0 || readLen >= maxWindow) {
        break;
      }
      windowSize = Math.min(maxWindow, windowSize * 4);
    }
  } catch {
    // 100% fail-open
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return result;
}

function defaultGitInfoRunner(targetDir) {
  if (!targetDir) return null;
  try {
    if (!fs.statSync(targetDir).isDirectory()) return null;
    const run = (gitArgs) =>
      execFileSync(
        'git',
        ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', targetDir, ...gitArgs],
        {
          encoding: 'utf8',
          timeout: 1200,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      ).trim();
    const toplevel = sanitizeAnchorText(run(['rev-parse', '--show-toplevel']).replace(/\\/g, '/'), 160);
    if (!toplevel) return null;
    const branch = sanitizeAnchorText(run(['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD', 80) || 'HEAD';
    const shortSha = sanitizeAnchorText(run(['rev-parse', '--short', 'HEAD']) || '', 20);
    const porcelain = run(['status', '--porcelain']);
    const dirtyCount = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
    return { toplevel, branch, shortSha, dirtyCount };
  } catch {
    return null;
  }
}

function readState(statePath) {
  try {
    return parseJsonObjectString(fs.readFileSync(statePath, 'utf8')) || Object.create(null);
  } catch {}
  return Object.create(null);
}

function pruneConversations(convs) {
  const entries = Object.entries(convs || {}).filter(([, v]) => v && typeof v === 'object');
  if (entries.length <= MAX_TRACKED_CONVS) return Object.fromEntries(entries);
  entries.sort((a, b) => (Number(b[1].updatedMs) || 0) - (Number(a[1].updatedMs) || 0));
  return Object.fromEntries(entries.slice(0, MAX_TRACKED_CONVS));
}

function writeState(statePath, state) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const nextState = {
      ...state,
      conversations: pruneConversations(state.conversations),
    };
    const tmp = `${statePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(nextState, null, 2), 'utf8');
    fs.renameSync(tmp, statePath);
  } catch {
    // fail-open
  }
}

function hasEnabledContextGuard(hooksCfg) {
  if (!hooksCfg || typeof hooksCfg !== 'object') {
    return false;
  }
  for (const [hookName, guard] of Object.entries(hooksCfg)) {
    if (!/context[-_](?:bloat[-_])?guard/i.test(hookName)) {
      continue;
    }
    if (!guard || typeof guard !== 'object') {
      continue;
    }
    if (guard.enabled === false) {
      continue;
    }
    if (Array.isArray(guard.PreInvocation) && guard.PreInvocation.length > 0) {
      return true;
    }
  }
  return false;
}

function isSiblingContextGuardActive(options = {}) {
  if (options && typeof options.siblingContextGuardActive === 'boolean') {
    return options.siblingContextGuardActive;
  }
  if (process.env.AGY_FORCE_HABIT_CONTEXT_GUARD === '1' || (options && options.statePath)) {
    return false;
  }
  if (options && options.siblingHooksPath) {
    return hasEnabledContextGuard(readJsonSafe(options.siblingHooksPath));
  }
  try {
    const selfPluginDir = path.resolve(__dirname, '..');
    const selfPluginName = path.basename(selfPluginDir);
    const pluginsRoot = (options && options.pluginsRoot) || path.resolve(selfPluginDir, '..');
    if (!fs.existsSync(pluginsRoot)) {
      return false;
    }
    for (const entry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
      if (entry.name === selfPluginName) {
        continue;
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const candidateHooks = path.join(pluginsRoot, entry.name, 'hooks.json');
      if (hasEnabledContextGuard(readJsonSafe(candidateHooks))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function evaluateHabitCoach(event, options = {}) {
  try {
    if (!event || typeof event !== 'object') return {};
    if (isAutomatedSession(event)) return {};

    const cfg = loadKitConfig(options);
    if (isHookDisabled(cfg, 'habit-coach')) return {};
    const offloadTokens = parsePositiveThreshold(cfg.contextThresholds.offloadTokens, CONTEXT_OFFLOAD_TOKENS_DEFAULT);
    const depthInterval = parsePositiveThreshold(cfg.contextThresholds.stepDepthInterval, STEP_DEPTH_BRAKE_INTERVAL_DEFAULT);

    const statePath = options.statePath || path.join(cfg.stateDir, 'habit-coach-state.json');
    const claimsPath = Object.prototype.hasOwnProperty.call(options, 'claimsPath')
      ? options.claimsPath
      : cfg.worktreeAnchor.claimsPath;
    const refineryStatusPath = Object.prototype.hasOwnProperty.call(options, 'refineryStatusPath')
      ? options.refineryStatusPath
      : cfg.worktreeAnchor.refineryStatusPath;

    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const cid = String(event.conversationId || '').trim();
    const enableUserMarkdown =
      options.enableUserMarkdown === true || process.env.AGY_HOOK_ENABLE_USER_MARKDOWN === '1';

    const state = readState(statePath);
    if (!isPlainObject(state.conversations)) {
      state.conversations = Object.create(null);
    }

    const rawConvKey = cid || '_default';
    const convKey = isSafeStateKey(rawConvKey) ? rawConvKey : '_unsafe_cid';
    const prevConv =
      Object.prototype.hasOwnProperty.call(state.conversations, convKey) && isPlainObject(state.conversations[convKey])
        ? state.conversations[convKey]
        : {};
    const convState = { ...prevConv };
    let stateDirty = false;

    const siblingGuardActive = isSiblingContextGuardActive(options);
    const tailInfo = siblingGuardActive
      ? { latestCheckpointStep: -1, latestStepIdx: Number(event.initialNumSteps) || 0, activeTokens: 0 }
      : inspectTranscriptTail(event.transcriptPath, event.initialNumSteps);
    const sysParts = [];
    const userParts = [];

    // A. 压缩后原位续接锚点
    const prevCp = Number.isFinite(Number(convState.lastCheckpointStep)) ? Number(convState.lastCheckpointStep) : -1;
    let triggeredCompactAnchor = false;
    if (!siblingGuardActive && tailInfo.latestCheckpointStep >= 0 && tailInfo.latestCheckpointStep > prevCp) {
      const targetDir = String(
        event.cwd || (Array.isArray(event.workspacePaths) ? event.workspacePaths[0] : '') || ''
      ).trim();
      const gitRunner = Object.prototype.hasOwnProperty.call(options, 'gitInfoRunner')
        ? options.gitInfoRunner
        : defaultGitInfoRunner;
      const gitInfo = typeof gitRunner === 'function' ? gitRunner(targetDir) : null;
      const gitSeg = gitInfo
        ? `当前工作区实况：${sanitizeAnchorText(gitInfo.toplevel, 160)} | 分支=${sanitizeAnchorText(gitInfo.branch, 80)} | HEAD=${sanitizeAnchorText(gitInfo.shortSha, 20)} | 脏文件=${Number(gitInfo.dirtyCount) || 0}；`
        : '';
      const claimAnchorSeg = readActiveClaimAndPrAnchor({
        cid: String(event.conversationId || event.conversation_id || event.sessionId || '').trim(),
        toplevel: (gitInfo && gitInfo.toplevel) || targetDir,
        branch: (gitInfo && gitInfo.branch) || '',
        claimsPath,
        refineryStatusPath,
      });
      sysParts.push(
        `[压缩后原位续接锚点] 保持简洁表达并严禁要求用户新开会话或手动压缩。${gitSeg}${claimAnchorSeg}后续判断一律以磁盘/git 实时事实源为准，不盲信压缩摘要旧态。`
      );
      convState.lastCheckpointStep = tailInfo.latestCheckpointStep;
      convState.lastDepthBrakeBucket = 0;
      convState.updatedMs = nowMs;
      stateDirty = true;
      triggeredCompactAnchor = true;
    }

    // B. 长会话静音防膨胀自控（彻底移除向用户输出 /compact 的提示）
    const effectiveCheckpointStep = Math.max(
      0,
      tailInfo.latestCheckpointStep,
      Number.isFinite(Number(convState.lastCheckpointStep)) ? Number(convState.lastCheckpointStep) : -1
    );
    const stepsSinceCp = Math.max(0, tailInfo.latestStepIdx - effectiveCheckpointStep);
    const offloadAdvice = formatOffloadRecommendation(cfg);

    if (!siblingGuardActive && !isHookDisabled(cfg, 'habit-coach:context-guard')) {
      if (
        tailInfo.activeTokens >= offloadTokens &&
        stepsSinceCp > 20 &&
        convState.lastOffloadCheckpoint !== effectiveCheckpointStep
      ) {
        const approxK = Math.round(tailInfo.activeTokens / 1000);
        sysParts.push(
          `[防上下文膨胀守卫] 当前活跃上下文约 ~${approxK}k tokens，${offloadAdvice}，避免大读与命令输出打穿主上下文前缀缓存；保持轻编排并由管线静音自控，严禁向用户提示执行 /compact 或建议新开会话。`
        );
        convState.lastOffloadCheckpoint = effectiveCheckpointStep;
        convState.updatedMs = nowMs;
        stateDirty = true;
      }

      // Wave Q6. 主会话步深静音软刹车
      const depthBucket = Math.floor(stepsSinceCp / depthInterval);
      const prevDepthBucket = Number.isFinite(Number(convState.lastDepthBrakeBucket))
        ? Number(convState.lastDepthBrakeBucket)
        : 0;
      if (depthBucket >= 1 && depthBucket > prevDepthBucket && tailInfo.latestStepIdx >= depthInterval) {
        const approxK = tailInfo.activeTokens > 0 ? Math.round(tailInfo.activeTokens / 1000) : 0;
        sysParts.push(
          `[长会话步深软刹车] 距上次压缩已累计推进 ${stepsSinceCp} 步（总步数 ${tailInfo.latestStepIdx}${approxK > 0 ? `，约 ~${approxK}k tokens` : ''}）。后续多路调研或写+测循环请${offloadAdvice}；保持轻编排并由管线静音自控，上下文压缩交由平台自动完成，严禁向用户提示执行 /compact 或建议切新会话。`
        );
        convState.lastDepthBrakeBucket = depthBucket;
        convState.updatedMs = nowMs;
        stateDirty = true;
      }
    }

    // C. 首轮现代路由微教练（可选开启；兼容 0-based invocationNum === 0 与 1，记录 sawZeroInv 避免同回合跟进重复触发）
    const rawInv = event.invocationNum;
    const hasInvNum = rawInv !== undefined && rawInv !== null && rawInv !== '' && typeof rawInv !== 'boolean';
    const invNum = hasInvNum ? Number(rawInv) : NaN;
    const isZeroInv = Number.isFinite(invNum) && invNum === 0;
    const shouldCoachFirstTurn =
      Number.isFinite(invNum) && (invNum === 0 || (invNum === 1 && !convState.sawZeroInv));
    if (isZeroInv && !convState.sawZeroInv) {
      convState.sawZeroInv = true;
      convState.updatedMs = nowMs;
      stateDirty = true;
    }
    const input = String(event.lastUserInput || '').trim();
    if (
      enableUserMarkdown &&
      shouldCoachFirstTurn &&
      !triggeredCompactAnchor &&
      input.length >= 8 &&
      !/\/(?:plan|grill-me|swarm|goal|learn|automation|boost|compact|btw|teamwork)\b/i.test(input)
    ) {
      const notSameConv = !(cid && state.lastConversationId === cid);
      const cooldownOk = !Number.isFinite(state.lastTipMs) || nowMs - state.lastTipMs >= COOLDOWN_MS;
      if (notSameConv && cooldownOk) {
        const hit = BUCKETS.find((b) => b.pattern.test(input));
        if (hit) {
          userParts.push(hit.tip);
          state.lastConversationId = cid;
          state.lastTipMs = nowMs;
          state.lastCategory = hit.category;
          stateDirty = true;
        }
      }
    }

    if (stateDirty) {
      if (Object.keys(convState).length > 0) {
        state.conversations[convKey] = convState;
      }
      writeState(statePath, state);
    }

    // Antigravity protobuf scrubber panics on systemMessage.metadata; fold optional user tips into plain systemMessage.
    const allSysParts = [...sysParts];
    if (enableUserMarkdown && userParts.length > 0) {
      allSysParts.push(...userParts);
    }

    if (allSysParts.length === 0) {
      return {};
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: allSysParts.join('\n'),
          },
        },
      ],
    };
  } catch {
    return {};
  }
}

if (require.main === module) {
  let out = {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const event = parseEventStdin(raw);
    out = evaluateHabitCoach(event);
  } catch {
    out = {};
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = {
  evaluateHabitCoach,
  inspectTranscriptTail,
  isAutomatedSession,
  isSiblingContextGuardActive,
  readActiveClaimAndPrAnchor,
  BUCKETS,
  COOLDOWN_MS,
  CONTEXT_OFFLOAD_TOKENS_DEFAULT,
  STEP_DEPTH_BRAKE_INTERVAL_DEFAULT,
};
