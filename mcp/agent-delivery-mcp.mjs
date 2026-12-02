#!/usr/bin/env node

// 零第三方依赖 Stdio MCP Server（JSON-RPC 2.0），面向 Claude Code / Codex / Cursor 等 AI 编程客户端。
// 暴露只读治理与风险分级工具：
//   - check_agent_context_budget
//   - check_repo_hygiene
//   - classify_ef_migrations
//   - classify_infra_surface
//   - assess_change_risk
//   - verify_pre_ack_ticket

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function resolveExistingModule(candidates) {
  for (const rel of candidates) {
    const abs = path.resolve(__dirname, rel)
    if (existsSync(abs)) {
      return pathToFileURL(abs).href
    }
  }
  throw new Error(`无法定位依赖模块，已尝试: ${candidates.join(', ')}`)
}

const [efMod, infraMod, preAckMod, budgetMod, hygieneMod] = await Promise.all([
  import(
    resolveExistingModule([
      './classify-ef-migrations.mjs',
      '../packages/gitea-refinery-kit/src/ci/classify-ef-migrations.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      './classify-infra-surface.mjs',
      '../packages/gitea-refinery-kit/src/ci/classify-infra-surface.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      './pre-ack-ticket.mjs',
      '../packages/gitea-refinery-kit/src/ci/pre-ack-ticket.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      '../check-agent-context-budget.mjs',
      '../packages/agent-worktree-governor/scripts/check-agent-context-budget.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      '../check-repo-hygiene-ratchet.mjs',
      '../packages/agent-worktree-governor/scripts/check-repo-hygiene-ratchet.mjs',
    ])
  ),
])

export const SERVER_INFO = {
  name: 'agent-delivery-mcp',
  version: '0.3.0',
}

export const PROTOCOL_VERSION = '2024-11-05'

export const TOOLS = [
  {
    name: 'check_agent_context_budget',
    description:
      'Audit auto-loaded AI instruction files (AGENTS.md, CLAUDE.md, .claude/rules/*.md) against byte caps and rule-pool watermarks.',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: {
          type: 'string',
          description: 'Absolute path to target Git repository root.',
        },
      },
      required: ['repoRoot'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_repo_hygiene',
    description:
      'Check tracked docs/ and scripts/ against anti-bloat hygiene ratchets (no root dated audit docs, oversized binaries, or unprefixed top-level scripts).',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: {
          type: 'string',
          description: 'Absolute path to target Git repository root.',
        },
      },
      required: ['repoRoot'],
      additionalProperties: false,
    },
  },
  {
    name: 'classify_ef_migrations',
    description:
      'Classify Entity Framework Core C# migration changes between baseRef and headRef into L0 (none), L1 (online additive), or L2 (blocking schema change).',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: {
          type: 'string',
          description: 'Absolute path to target Git repository root.',
        },
        baseRef: {
          type: 'string',
          description: 'Base Git ref or commit SHA (e.g. origin/main).',
        },
        headRef: {
          type: 'string',
          description: 'Head Git ref or commit SHA (defaults to HEAD).',
        },
      },
      required: ['repoRoot', 'baseRef'],
      additionalProperties: false,
    },
  },
  {
    name: 'classify_infra_surface',
    description:
      'Classify infrastructure / Dockerfile / deployment changes between baseRef and headRef into I0 (none), I1 (build-stage only), or I2 (runtime-affecting).',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: {
          type: 'string',
          description: 'Absolute path to target Git repository root.',
        },
        baseRef: {
          type: 'string',
          description: 'Base Git ref or commit SHA (e.g. origin/main).',
        },
        headRef: {
          type: 'string',
          description: 'Head Git ref or commit SHA (defaults to HEAD).',
        },
      },
      required: ['repoRoot', 'baseRef'],
      additionalProperties: false,
    },
  },
  {
    name: 'assess_change_risk',
    description:
      'Run combined EF Core migration and infrastructure surface classification between baseRef and headRef to determine whether unattended auto-deploy is eligible.',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: {
          type: 'string',
          description: 'Absolute path to target Git repository root.',
        },
        baseRef: {
          type: 'string',
          description: 'Base Git ref or commit SHA (e.g. origin/main).',
        },
        headRef: {
          type: 'string',
          description: 'Head Git ref or commit SHA (defaults to HEAD).',
        },
      },
      required: ['repoRoot', 'baseRef'],
      additionalProperties: false,
    },
  },
  {
    name: 'verify_pre_ack_ticket',
    description:
      'Verify an HMAC-SHA256 pre-ack release approval ticket against target SHA and approved migration/infrastructure file lists (fail-closed, read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        ticketPath: {
          type: 'string',
          description: 'Absolute or workspace-relative path to the pre-ack JSON ticket file.',
        },
        expectedSha: {
          type: 'string',
          description: 'Expected 40-char Git commit SHA bound to the approval ticket.',
        },
        requiredInfraFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of changed infrastructure files requiring pre-ack coverage.',
        },
        requiredMigrationFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of changed EF Core migration files requiring pre-ack coverage.',
        },
        hmacKeyFile: {
          type: 'string',
          description: 'Path to file containing the verification HMAC key (or use HAN_PREACK_HMAC_KEY_FILE / HAN_PREACK_HMAC_KEY env vars).',
        },
        requireSignature: {
          type: 'boolean',
          description: 'Enforce schemaVersion 2 HMAC-SHA256 signature verification.',
        },
      },
      required: ['ticketPath'],
      additionalProperties: false,
    },
  },
]

function requireRepoRoot(args) {
  const raw = String(args?.repoRoot ?? '').trim()
  if (!raw) {
    throw new Error('缺少必填参数 repoRoot')
  }
  const absRoot = path.resolve(raw)
  if (!existsSync(absRoot)) {
    throw new Error(`repoRoot 不存在: ${absRoot}`)
  }
  return absRoot
}

function resolveCommitSha(repoRoot, ref) {
  const trimmed = String(ref ?? '').trim()
  if (!trimmed) {
    throw new Error('Git ref 不能为空')
  }
  return execFileSync('git', ['rev-parse', '--verify', `${trimmed}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export function runTool(name, args = {}) {
  if (name === 'check_agent_context_budget') {
    const absRoot = requireRepoRoot(args)
    const baselinePath = path.join(absRoot, 'scripts/agent-context-budget-baseline.json')
    const baseline = existsSync(baselinePath)
      ? JSON.parse(readFileSync(baselinePath, 'utf8'))
      : {
          schemaVersion: 1,
          caps: budgetMod.DEFAULT_CAPS,
          rulePool: budgetMod.DEFAULT_RULE_POOL_CAPS,
          totalBudget: budgetMod.DEFAULT_TOTAL_BUDGET_CAPS,
          grandfathered: {},
        }
    const records = budgetMod.measureAutoLoadedFiles(absRoot)
    const result = budgetMod.evaluateBudget(records, baseline)
    const headroom = JSON.parse(budgetMod.renderRulesHeadroom(result, { json: true }))
    return { ...result, headroom }
  }

  if (name === 'check_repo_hygiene') {
    const absRoot = requireRepoRoot(args)
    const baselinePath = path.join(absRoot, 'scripts/repo-hygiene-baseline.json')
    const baseline = existsSync(baselinePath)
      ? JSON.parse(readFileSync(baselinePath, 'utf8'))
      : {
          schemaVersion: 1,
          docsRootLegacyAdhoc: [],
          legacyRestrictedBinaries: [],
          scriptsTopLevelLegacyNonStandard: [],
        }
    const snapshot = hygieneMod.collectRepoHygieneSnapshot(absRoot)
    const result = hygieneMod.evaluateRepoHygiene(snapshot, baseline)
    return { ...result, snapshot }
  }

  if (name === 'classify_ef_migrations') {
    const absRoot = requireRepoRoot(args)
    const baseSha = resolveCommitSha(absRoot, args.baseRef)
    const headSha = resolveCommitSha(absRoot, args.headRef || 'HEAD')
    return efMod.classifyGitRangeMigrations({ repoRoot: absRoot, baseSha, headSha })
  }

  if (name === 'classify_infra_surface') {
    const absRoot = requireRepoRoot(args)
    const baseSha = resolveCommitSha(absRoot, args.baseRef)
    const headSha = resolveCommitSha(absRoot, args.headRef || 'HEAD')
    return infraMod.classifyGitRangeInfra({ repoRoot: absRoot, baseSha, headSha })
  }

  if (name === 'assess_change_risk') {
    const absRoot = requireRepoRoot(args)
    const baseSha = resolveCommitSha(absRoot, args.baseRef)
    const headSha = resolveCommitSha(absRoot, args.headRef || 'HEAD')
    const migrations = efMod.classifyGitRangeMigrations({ repoRoot: absRoot, baseSha, headSha })
    const infra = infraMod.classifyGitRangeInfra({ repoRoot: absRoot, baseSha, headSha })
    const autoDeployEligible = Boolean(migrations?.autoDeployEligible && infra?.autoDeployEligible)
    const blockingReasons = []
    if (Array.isArray(migrations?.reasons) && !migrations?.autoDeployEligible) {
      blockingReasons.push(...migrations.reasons)
    } else if (!migrations?.autoDeployEligible) {
      blockingReasons.push(`Migration level ${migrations?.level || 'unknown'} requires manual gate`)
    }
    if (Array.isArray(infra?.reasons) && !infra?.autoDeployEligible) {
      blockingReasons.push(...infra.reasons)
    } else if (!infra?.autoDeployEligible) {
      blockingReasons.push(`Infra surface level ${infra?.level || 'unknown'} requires manual gate`)
    }
    return {
      schemaVersion: 1,
      baseSha,
      headSha,
      migrationLevel: migrations.level,
      infraLevel: infra.level,
      autoDeployEligible,
      requiresManualApproval: !autoDeployEligible,
      recommendedAction: autoDeployEligible ? 'auto-merge-and-deploy' : 'hold-for-pre-ack-or-manual-deploy',
      blockingReasons: [...new Set(blockingReasons)],
      migrations,
      infra,
    }
  }

  if (name === 'verify_pre_ack_ticket') {
    const rawTicket = String(args?.ticketPath ?? '').trim()
    if (!rawTicket) {
      throw new Error('缺少必填参数 ticketPath')
    }
    const hmacKeyFile = String(args?.hmacKeyFile ?? '').trim()
    return preAckMod.verifyPreAckTicket(path.resolve(rawTicket), {
      expectedSha: String(args?.expectedSha ?? '').trim(),
      requiredInfraFiles: Array.isArray(args?.requiredInfraFiles) ? args.requiredInfraFiles : [],
      requiredMigrationFiles: Array.isArray(args?.requiredMigrationFiles) ? args.requiredMigrationFiles : [],
      hmacKeyFile: hmacKeyFile ? path.resolve(hmacKeyFile) : '',
      requireSignature: Boolean(args?.requireSignature),
    })
  }

  const err = new Error(`未知工具: ${name}`)
  err.rpcCode = -32601
  throw err
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

export async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id, -32600, 'Invalid JSON-RPC 2.0 request')
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
  const { id, method, params = {} } = msg

  if (method === 'notifications/initialized' || !hasId) {
    return null
  }

  if (method === 'initialize') {
    return rpcResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    })
  }

  if (method === 'ping') {
    return rpcResult(id, {})
  }

  if (method === 'tools/list') {
    return rpcResult(id, { tools: TOOLS })
  }

  if (method === 'tools/call') {
    const toolName = String(params?.name ?? '').trim()
    if (!toolName || !TOOLS.some((t) => t.name === toolName)) {
      return rpcError(id, -32602, `Unknown tool: ${toolName}`)
    }
    try {
      const payload = runTool(toolName, params?.arguments || {})
      return rpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError: false,
      })
    } catch (err) {
      return rpcResult(id, {
        content: [{ type: 'text', text: String(err?.message || err) }],
        isError: true,
      })
    }
  }

  return rpcError(id, -32601, `Method not found: ${method}`)
}

export function startStdioServer(input = process.stdin, output = process.stdout) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let response
    try {
      const parsed = JSON.parse(trimmed)
      response = await handleRpcMessage(parsed)
    } catch (err) {
      response = rpcError(null, -32700, `Parse error: ${err?.message || err}`)
    }
    if (response !== null) {
      output.write(`${JSON.stringify(response)}\n`)
    }
  })
  return rl
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStdioServer()
}
