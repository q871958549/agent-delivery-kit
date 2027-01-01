#!/usr/bin/env node

// 零第三方依赖 Stdio MCP Server（JSON-RPC 2.0），面向 Claude Code / Codex / Cursor 等 AI 编程客户端。
// 暴露只读治理与风险分级工具：
//   - check_agent_context_budget
//   - check_repo_hygiene
//   - classify_ef_migrations
//   - classify_infra_surface
//   - assess_change_risk
//   - verify_pre_ack_ticket
//   - plan_speculative_merge_train
//   - lint_antigravity_customizations
//   - plan_antigravity_migration
//   - diagnose_antigravity_setup
//   - open_delivery_cockpit (SEP-1865 MCP App entrypoint: aux_pane / global)
//   - cockpit_refresh_audit (app-only refresh tool)
//   - audit_conversation_trajectory (read-only streaming JSONL KV-cache & loop forensics)
//   - query_sandboxed_output (read-only search/slice/stats over sandboxed CLI output)

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

const [efMod, infraMod, preAckMod, batchTrainMod, budgetMod, hygieneMod, ignoreMod, agyLintMod, agyMigrateMod, agyDoctorMod, agyTrajectoryMod, agySandboxMod] = await Promise.all([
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
      './batch-merge-train.mjs',
      '../packages/gitea-refinery-kit/src/ci/batch-merge-train.mjs',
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
  import(
    resolveExistingModule([
      './antigravity-ignore.mjs',
      '../scripts/antigravity-ignore.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      './antigravity-lint.mjs',
      '../scripts/antigravity-lint.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      './antigravity-migrate.mjs',
      '../scripts/antigravity-migrate.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      './antigravity-doctor.mjs',
      '../scripts/antigravity-doctor.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      './antigravity-trajectory.mjs',
      '../scripts/antigravity-trajectory.mjs',
    ])
  ),
  import(
    resolveExistingModule([
      './antigravity-sandbox.mjs',
      '../scripts/antigravity-sandbox.mjs',
    ])
  ),
])

export const SERVER_INFO = {
  name: 'agent-delivery-mcp',
  version: '1.5.1',
}

export const PROTOCOL_VERSION = '2024-11-05'
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05']

export const COCKPIT_RESOURCE_URI = 'ui://agent-delivery/cockpit.html'
export const GUIDE_RESOURCE_URI = 'agent-delivery://governance/guide'
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'

const COCKPIT_HTML_PATH = path.resolve(__dirname, 'assets/delivery-cockpit.html')

const RISK_REFERENCE = Object.freeze({
  migrationLevels: Object.freeze([
    Object.freeze({
      level: 'L0',
      title: '无迁移',
      autoDeploy: true,
      examples: '未触及 EF Core 迁移目录',
      action: 'auto-merge-and-deploy',
    }),
    Object.freeze({
      level: 'L1',
      title: '在线增量',
      autoDeploy: true,
      examples: '新增可空列、非破坏性索引或向后兼容新表',
      action: 'auto-merge-and-deploy',
    }),
    Object.freeze({
      level: 'L2',
      title: '阻塞/破坏',
      autoDeploy: false,
      examples: '删改列或表、改字段类型、裸 Sql()、缺 Down()、解析失败',
      action: 'hold-for-pre-ack-or-manual-deploy',
    }),
  ]),
  infraLevels: Object.freeze([
    Object.freeze({
      level: 'I0',
      title: '无基建面',
      autoDeploy: true,
      examples: '业务代码、文档、单测、docker/tests/**',
      action: 'auto-merge-and-deploy',
    }),
    Object.freeze({
      level: 'I1',
      title: '仅构建阶段',
      autoDeploy: true,
      examples: '仅改动 Dockerfile 非最终构建阶段（运行阶段不变）',
      action: 'auto-merge-and-deploy',
    }),
    Object.freeze({
      level: 'I2',
      title: '影响运行态',
      autoDeploy: false,
      examples: '最终阶段 EXPOSE/ENV/CMD/ENTRYPOINT/FROM、compose、Caddyfile、deploy.sh',
      action: 'hold-for-pre-ack-or-manual-deploy',
    }),
  ]),
})

export const RESOURCES = [
  {
    uri: COCKPIT_RESOURCE_URI,
    name: 'Delivery Governance Cockpit',
    description:
      'Interactive SEP-1865 MCP App sidebar panel for Antigravity 20K rules budget, 24KB truncation caps, .antigravityignore stack coverage, repo hygiene ratchet, and EF/infra change risk lookup.',
    mimeType: MCP_APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [], resourceDomains: [] },
      },
    },
  },
  {
    uri: GUIDE_RESOURCE_URI,
    name: 'Delivery Governance Guide',
    description:
      'Dynamic read-only Markdown guide summarizing active context budget, Antigravity rules pool, .antigravityignore coverage, repo hygiene ratchet, and L0-L2/I0-I2 risk rules.',
    mimeType: 'text/markdown',
  },
]

const READ_ONLY_LOCAL_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
})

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
        includeAntigravity: {
          type: 'boolean',
          description: 'Also audit Antigravity native files (GEMINI.md, AGENTS.md, .agents/rules/*.md, .agents/skills.json, .agents/plugins.json) against the 24,000-byte per-file truncation cap and 20,000-token defaultRulesBudget watermark.',
        },
        strictAntigravityTokens: {
          type: 'boolean',
          description: 'Treat estimated always-on tokens exceeding defaultRulesBudget (20,000) as a hard failure (ok=false) instead of a demotion warning.',
        },
      },
      required: ['repoRoot'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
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
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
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
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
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
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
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
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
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
        allowedRoot: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: 'Optional allowed directory root confining ticketPath and hmacKeyFile after realpath resolution (defaults to AGENT_DELIVERY_PREACK_ROOT or cwd).',
        },
        requireSignature: {
          type: 'boolean',
          description: 'Enforce schemaVersion 2 HMAC-SHA256 signature verification.',
        },
      },
      required: ['ticketPath'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
  },
  {
    name: 'plan_speculative_merge_train',
    description:
      'Plan a conflict-free speculative batch merge train offline via git merge-tree over candidate PR refs/SHAs (read-only working tree, no network fetch).',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: {
          type: 'string',
          description: 'Absolute path to target Git repository root.',
        },
        baseRef: {
          type: 'string',
          description: 'Base Git ref or commit SHA (e.g. main or master).',
        },
        candidates: {
          type: 'array',
          description: 'Candidate pull requests to pack into a conflict-free merge train.',
          items: {
            type: 'object',
            properties: {
              number: { type: 'integer', minimum: 1, description: 'Pull request number.' },
              title: { type: 'string', description: 'Optional PR title.' },
              headRef: { type: 'string', description: 'Branch/ref name (used if headSha omitted).' },
              headSha: { type: 'string', description: '40-char commit SHA (optional if headRef given).' },
              isDraft: { type: 'boolean', description: 'Whether the PR is a draft.' },
              labels: { type: 'array', items: { type: 'string' }, description: 'PR labels.' },
              gateState: {
                type: 'string',
                description: 'Gate state: ready (or green), running, stale_base, failing.',
              },
              staleBase: { type: 'boolean', description: 'Whether PR base branch is stale.' },
            },
            required: ['number'],
            additionalProperties: false,
          },
        },
        maxBatchSize: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum PRs packed into a single merge train (default 6).',
        },
        speculative: {
          type: 'boolean',
          description: 'Include speculative planning for running/stale_base candidates (default true).',
        },
      },
      required: ['repoRoot', 'baseRef', 'candidates'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
  },
  {
    name: 'lint_antigravity_customizations',
    description:
      'Read-only full-stack static linter for Antigravity hooks.json, plugin.json, mcp_config.json, skills.json/plugins.json, sidecar.json, SKILL.md, run_workflow Python scripts, and 20K/24KB rules context budget.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Optional path to repository root, .agents/, plugin directory, or Antigravity config root (defaults to current working directory).',
        },
        strict: {
          type: 'boolean',
          description: 'Treat warnings as failures (ok=false, exitCode=1).',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
  },
  {
    name: 'plan_antigravity_migration',
    description:
      'Read-only dry-run migration planner analyzing bloated legacy rule files (CLAUDE.md/.cursorrules/.windsurfrules/AGENTS.md), .agent/workflows/*.md, hooks.json, and plugin.json to propose progressive-disclosure splitting into AGENTS.md + .agents/ without writing to disk.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Optional path to target repository root (defaults to current working directory).',
        },
        bloatThresholdBytes: {
          type: 'integer',
          minimum: 1,
          description: 'Optional byte threshold above which a rule file is flagged for splitting (default 10240).',
        },
        hardCapBytes: {
          type: 'integer',
          minimum: 1,
          description: 'Optional per-file hard truncation cap in bytes (default 24000).',
        },
        slimTargetBytes: {
          type: 'integer',
          minimum: 1,
          description: 'Optional target byte cap for slimmed root AGENTS.md (default 3800).',
        },
        inlineSectionLimitBytes: {
          type: 'integer',
          minimum: 1,
          description: 'Optional max bytes kept inline for a single section (default 900).',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
  },
  {
    name: 'diagnose_antigravity_setup',
    description:
      'Read-only unified 0-100 Antigravity workspace health & maturity doctor aggregating rules budget (25), .antigravityignore depth-3 isolation (20), agy-lint customization contracts (25), workflow-lint Python safety (15), and pure-local <50ms MCP transport/binary readiness (15), returning S/A/B/C/D grades and ROI-sorted recommendedActions.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          minLength: 1,
          description: 'Optional path to target workspace directory (defaults to current working directory).',
        },
        strict: {
          type: 'boolean',
          description: 'Treat warnings as failures (ok=false, exitCode=1).',
        },
        strictAntigravityTokens: {
          type: 'boolean',
          description: 'Treat estimated always-on tokens exceeding defaultRulesBudget (20,000) as a hard error.',
        },
        maxDepth: {
          type: 'integer',
          minimum: 0,
          description: 'Optional max directory scan depth for rules/configs/workflows (default 6; ignore audit fixed at 3).',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
  },
  {
    name: 'open_delivery_cockpit',
    title: 'Delivery Governance',
    description:
      'Open the interactive Delivery Governance MCP App cockpit (aux pane or global sidebar). All arguments are optional; calling with {} audits the current working directory for context budget, Antigravity 20K rules pool, .antigravityignore coverage, and repo hygiene ratchet.',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: {
          type: 'string',
          description: 'Optional absolute path to target repository root (defaults to current working directory).',
        },
        strictAntigravityTokens: {
          type: 'boolean',
          description: 'Treat estimated always-on tokens exceeding defaultRulesBudget (20,000) as a hard error.',
        },
        baseRef: {
          type: 'string',
          description: 'Optional base Git ref/SHA to include live EF/infra change risk assessment.',
        },
        headRef: {
          type: 'string',
          description: 'Optional head Git ref/SHA (defaults to HEAD when baseRef is provided).',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    _meta: {
      ui: {
        resourceUri: COCKPIT_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Delivery Governance', hideFloatingComposer: true },
          { type: 'global', title: 'Delivery Governance' },
        ],
      },
    },
  },
  {
    name: 'cockpit_refresh_audit',
    title: 'Refresh Governance Audit',
    description:
      'App-only tool invoked by the Delivery Governance MCP App cockpit to refresh audit metrics and optional live Git diff risk assessment.',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: {
          type: 'string',
          description: 'Optional absolute path to target repository root (defaults to current working directory).',
        },
        strictAntigravityTokens: {
          type: 'boolean',
          description: 'Treat estimated always-on tokens exceeding defaultRulesBudget (20,000) as a hard error.',
        },
        baseRef: {
          type: 'string',
          description: 'Optional base Git ref/SHA to include live EF/infra change risk assessment.',
        },
        headRef: {
          type: 'string',
          description: 'Optional head Git ref/SHA (defaults to HEAD when baseRef is provided).',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'audit_conversation_trajectory',
    title: 'Audit Conversation Trajectory',
    description:
      'Read-only streaming forensics engine for Antigravity transcript.jsonl files. Computes weighted KV-cache hit %, 4-dimension cache-bust attribution, self-correction retry spirals, Top-N token spike steps, and executable prescriptions in bounded memory.',
    inputSchema: {
      type: 'object',
      properties: {
        transcriptPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: 'Absolute or relative path to a regular .jsonl transcript file.',
        },
        allowedRoot: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: 'Optional directory root confining transcriptPath after realpath resolution.',
        },
        idleTtlMinutes: {
          type: 'number',
          minimum: 0.01,
          description: 'Optional idle TTL cliff threshold in minutes (default 5).',
        },
        largeOutputBytes: {
          type: 'integer',
          minimum: 1,
          description: 'Optional large tool-output threshold in UTF-8 bytes (default 20480).',
        },
        lookaheadSteps: {
          type: 'integer',
          minimum: 1,
          description: 'Optional post-output compaction lookahead steps (default 3).',
        },
        topSpikes: {
          type: 'integer',
          minimum: 1,
          description: 'Optional number of top token spike steps to return (default 5).',
        },
        retrySpiralThreshold: {
          type: 'integer',
          minimum: 1,
          description: 'Optional consecutive failure threshold for retry spirals (default 3).',
        },
        maxSamples: {
          type: 'integer',
          minimum: 1,
          description: 'Optional maximum sample records retained per category (default 25).',
        },
        strict: {
          type: 'boolean',
          description: 'Mark severe cache/loop findings with exitCode=2.',
        },
      },
      required: ['transcriptPath'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
  },
  {
    name: 'query_sandboxed_output',
    title: 'Query Sandboxed Output',
    description:
      'Read-only search, exact line slicing, and stats lookup over command outputs indexed by agy-sandbox (node:sqlite FTS5 with pure-JS JSONL BM25 fallback).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'Operation mode: "search", "slice", or "stats".',
        },
        runId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Sandbox run identifier (required for search and slice).',
        },
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Search query text (required for search).',
        },
        startLine: {
          type: 'integer',
          minimum: 1,
          description: '1-based start line (required for slice).',
        },
        endLine: {
          type: 'integer',
          minimum: 1,
          description: '1-based inclusive end line (required for slice).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum search matches or stats runs returned.',
        },
        sandboxDir: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: 'Optional sandbox storage directory (defaults to AGENT_DELIVERY_SANDBOX_DIR or OS temp dir).',
        },
        backend: {
          type: 'string',
          description: 'Optional backend filter: "auto", "sqlite", or "jsonl".',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL_ANNOTATIONS,
  },
]

const MAX_ECHO_LEN = 256
const MAX_REF_LEN = 512
const MAX_PATH_LEN = 4096
const MAX_BATCH_REQUESTS = 50

function truncateEcho(value, maxLen = MAX_ECHO_LEN) {
  const s = String(value ?? '')
  if (s.length <= maxLen) return s
  return `${s.slice(0, maxLen)}…`
}

function isInsideDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function makeRpcValidationError(message) {
  const err = new Error(message)
  err.rpcCode = -32602
  return err
}

function readJsonObjectFile(filePath, label) {
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  const parsed = JSON.parse(raw)
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} 必须为 JSON 对象: ${filePath}`)
  }
  return parsed
}

function validateSchemaValue(value, schema, label) {
  if (!schema || typeof schema !== 'object') return
  if (schema.type === 'object') {
    if (!isPlainObject(value)) {
      throw makeRpcValidationError(`参数 ${label} 必须为对象`)
    }
    const props = schema.properties || {}
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, req) || value[req] === undefined) {
          throw makeRpcValidationError(`缺少必填参数 ${label === 'arguments' ? req : `${label}.${req}`}`)
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          throw makeRpcValidationError(`未知参数 ${label === 'arguments' ? key : `${label}.${key}`}`)
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
        validateSchemaValue(value[key], propSchema, label === 'arguments' ? key : `${label}.${key}`)
      }
    }
    return
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') {
      throw makeRpcValidationError(`参数 ${label} 必须为字符串`)
    }
    if (value.includes('\0')) {
      throw makeRpcValidationError(`参数 ${label} 不允许包含 NUL 字符`)
    }
    const maxLen = typeof schema.maxLength === 'number' ? schema.maxLength : MAX_PATH_LEN
    if (value.length > maxLen) {
      throw makeRpcValidationError(`参数 ${label} 长度超过上限 ${maxLen}`)
    }
    if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) {
      throw makeRpcValidationError(`参数 ${label} 不能为空字符串`)
    }
    return
  }
  if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw makeRpcValidationError(`参数 ${label} 必须为有限数值`)
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      throw makeRpcValidationError(`参数 ${label} 必须 >= ${schema.minimum}`)
    }
    return
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw makeRpcValidationError(`参数 ${label} 必须为布尔值`)
    }
    return
  }
  if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw makeRpcValidationError(`参数 ${label} 必须为整数`)
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      throw makeRpcValidationError(`参数 ${label} 必须 >= ${schema.minimum}`)
    }
    return
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      throw makeRpcValidationError(`参数 ${label} 必须为数组`)
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        validateSchemaValue(value[i], schema.items, `${label}[${i}]`)
      }
    }
  }
}

function validateToolArguments(toolName, args) {
  const tool = TOOLS.find((t) => t.name === toolName)
  if (!tool) {
    throw makeRpcValidationError(`Unknown tool: ${toolName}`)
  }
  if (!isPlainObject(args)) {
    throw makeRpcValidationError('arguments 必须为对象')
  }
  validateSchemaValue(args, tool.inputSchema, 'arguments')
}

function requireRepoRoot(args) {
  if (typeof args?.repoRoot !== 'string' || !args.repoRoot.trim()) {
    throw makeRpcValidationError('缺少必填参数 repoRoot')
  }
  if (args.repoRoot.includes('\0') || args.repoRoot.length > MAX_PATH_LEN) {
    throw makeRpcValidationError('参数 repoRoot 非法')
  }
  const absRoot = path.resolve(args.repoRoot.trim())
  if (!existsSync(absRoot)) {
    throw new Error(`repoRoot 不存在: ${truncateEcho(absRoot)}`)
  }
  if (!statSync(absRoot).isDirectory()) {
    throw new Error(`repoRoot 不是目录: ${truncateEcho(absRoot)}`)
  }
  return absRoot
}

function readContainedJsonObjectFile(absRoot, relOrAbsPath, label) {
  const realRoot = realpathSync(absRoot)
  const target = path.resolve(absRoot, relOrAbsPath)
  const lst = lstatSync(target)
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`${label} 必须为非符号链接常规文件: ${truncateEcho(target)}`)
  }
  const realTarget = realpathSync(target)
  if (!isInsideDir(realRoot, realTarget)) {
    throw new Error(`${label} 越出仓库允许范围: ${truncateEcho(target)}`)
  }
  return readJsonObjectFile(realTarget, label)
}

function getDefaultTrajectoryRoots() {
  const roots = []
  const envRoots = String(process.env.AGENT_DELIVERY_TRAJECTORY_ROOTS || '').trim()
  if (envRoots) {
    for (const part of envRoots.split(path.delimiter)) {
      if (part.trim()) roots.push(path.resolve(part.trim()))
    }
  }
  const home = os.homedir()
  if (home) {
    roots.push(path.join(home, '.gemini', 'antigravity', 'brain'))
    roots.push(path.join(home, '.orca', 'brain'))
  }
  return roots
}

function resolveContainedRegularFile(rawPath, { label, allowedRoots, maxBytes = 1024 * 1024 }) {
  const absPath = path.resolve(rawPath)
  let lst
  try {
    lst = lstatSync(absPath)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`${label} 不存在: ${truncateEcho(absPath)}`)
    }
    throw makeRpcValidationError(`无法访问 ${label}: ${truncateEcho(err?.code || err?.message || err)}`)
  }
  if (lst.isSymbolicLink()) {
    throw makeRpcValidationError(`${label} 拒绝符号链接: ${truncateEcho(absPath)}`)
  }
  if (!lst.isFile()) {
    throw makeRpcValidationError(`${label} 必须为常规文件: ${truncateEcho(absPath)}`)
  }
  if (typeof maxBytes === 'number' && lst.size > maxBytes) {
    throw makeRpcValidationError(`${label} 超过大小上限 (${maxBytes} bytes): ${truncateEcho(absPath)}`)
  }
  const realFile = realpathSync(absPath)
  const inside = allowedRoots.some((root) => {
    try {
      const realRoot = realpathSync(path.resolve(root))
      return statSync(realRoot).isDirectory() && isInsideDir(realRoot, realFile)
    } catch {
      return false
    }
  })
  if (!inside) {
    throw makeRpcValidationError(`${label} 越出允许根目录范围: ${truncateEcho(absPath)}`)
  }
  return realFile
}

function resolveCommitSha(repoRoot, ref) {
  const trimmed = String(ref ?? '').trim()
  if (!trimmed) {
    throw new Error('Git ref 不能为空')
  }
  if (trimmed.includes('\0') || trimmed.length > MAX_REF_LEN) {
    throw makeRpcValidationError(`非法 Git ref: ${truncateEcho(trimmed)}`)
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`非法 Git ref: ${truncateEcho(trimmed)}`)
  }
  return execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${trimmed}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function toFileUri(absRoot, relPath) {
  return pathToFileURL(path.resolve(absRoot, relPath)).href
}

function resolveOptionalRepoRoot(args) {
  if (args?.repoRoot !== undefined) {
    if (typeof args.repoRoot !== 'string' || !args.repoRoot.trim()) {
      throw makeRpcValidationError('参数 repoRoot 不能为空字符串')
    }
    if (args.repoRoot.includes('\0') || args.repoRoot.length > MAX_PATH_LEN) {
      throw makeRpcValidationError('参数 repoRoot 非法')
    }
  }
  const raw = typeof args?.repoRoot === 'string' ? args.repoRoot.trim() : ''
  const absRoot = raw ? path.resolve(raw) : process.cwd()
  if (!existsSync(absRoot)) {
    throw new Error(`repoRoot 不存在: ${truncateEcho(absRoot)}`)
  }
  if (!statSync(absRoot).isDirectory()) {
    throw new Error(`repoRoot 不是目录: ${truncateEcho(absRoot)}`)
  }
  return absRoot
}

function detectIsGitRepo(repoRoot) {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return out === 'true'
  } catch {
    return false
  }
}

export function buildCockpitSnapshot(args = {}) {
  const absRoot = resolveOptionalRepoRoot(args)
  const isGitRepo = detectIsGitRepo(absRoot)
  const strictAntigravityTokens = Boolean(args?.strictAntigravityTokens)
  const baseRef = String(args?.baseRef ?? '').trim()
  const headRef = String(args?.headRef ?? '').trim() || 'HEAD'

  let contextBudget
  let antigravity
  if (!isGitRepo) {
    contextBudget = { ok: false, error: '当前目录不是 Git 仓库，跳过受追踪指令文件预算统计。' }
    antigravity = { ok: false, error: '当前目录不是 Git 仓库，跳过 Antigravity 规则文件统计。' }
  } else {
    try {
      const budgetRes = runTool('check_agent_context_budget', {
        repoRoot: absRoot,
        includeAntigravity: true,
        strictAntigravityTokens,
      })
      contextBudget = {
        ok: Boolean(budgetRes.claudeOk),
        claudeOk: Boolean(budgetRes.claudeOk),
        fileCount: budgetRes.fileCount,
        totalBytes: budgetRes.totalBytes,
        maxTotalBytes: budgetRes.totalBudget.maxTotalBytes,
        totalRatio: budgetRes.totalBudget.ratio,
        overCapCount: budgetRes.overCapCount,
        rulePool: {
          fileCount: budgetRes.rulePool.fileCount,
          maxFiles: budgetRes.rulePool.maxFiles,
          totalBytes: budgetRes.rulePool.totalBytes,
          maxTotalBytes: budgetRes.rulePool.maxTotalBytes,
          headroomFiles: budgetRes.rulePool.headroomFiles,
          headroomBytes: budgetRes.rulePool.headroomBytes,
          poolStatus: budgetRes.rulePool.poolStatus,
        },
        overCapItems: (budgetRes.overCapItems || []).map((item) => ({
          path: item.path,
          fileUri: toFileUri(absRoot, item.path),
          category: item.category,
          bytes: item.bytes,
          cap: item.cap,
          excessBytes: item.excessBytes,
        })),
        errors: budgetRes.errors || [],
        warnings: budgetRes.warnings || [],
      }

      const agy = budgetRes.antigravityBudget
      const fileCap = agy.caps.fileHardCapBytes || 24000
      const combinedRules = [...(agy.alwaysOnFiles || []), ...(agy.onDemandRules || [])]
        .sort((a, b) => b.effectiveBytes - a.effectiveBytes || a.path.localeCompare(b.path))
        .map((r) => ({
          path: r.path,
          fileUri: toFileUri(absRoot, r.path),
          kind: r.kind,
          trigger: r.trigger,
          alwaysOn: Boolean(r.alwaysOn),
          sharedWithClaude: Boolean(r.sharedWithClaude),
          rawBytes: r.rawBytes,
          effectiveBytes: r.effectiveBytes,
          includeCount: r.includeCount || 0,
          estimatedTokens: r.estimatedTokens,
          truncated: Boolean(r.truncated),
          capRatio: fileCap > 0 ? Number((r.effectiveBytes / fileCap).toFixed(4)) : 0,
        }))

      antigravity = {
        ok: Boolean(agy.ok),
        caps: agy.caps,
        estimateMethod: agy.estimateMethod,
        alwaysOnFileCount: agy.alwaysOnFileCount,
        onDemandFileCount: agy.onDemandFileCount,
        alwaysOnRawBytes: agy.alwaysOnRawBytes,
        alwaysOnEffectiveBytes: agy.alwaysOnEffectiveBytes,
        alwaysOnEstimatedTokens: agy.alwaysOnEstimatedTokens,
        rulesBudgetHeadroomTokens: agy.rulesBudgetHeadroomTokens,
        rulesBudgetRatio: agy.rulesBudgetRatio,
        poolStatus: agy.poolStatus,
        demotionLikely: Boolean(agy.demotionLikely),
        truncatedFiles: (agy.truncatedFiles || []).map((t) => ({
          path: t.path,
          fileUri: toFileUri(absRoot, t.path),
          effectiveBytes: t.effectiveBytes,
          rawBytes: t.rawBytes,
          excessBytes: t.excessBytes,
        })),
        files: combinedRules,
        manifests: (agy.manifests || []).map((m) => ({
          path: m.path,
          fileUri: toFileUri(absRoot, m.path),
          valid: Boolean(m.valid),
          entryCount: m.entryCount,
          inheritCount: m.inheritCount,
          externalPathCount: (m.externalPaths || []).length,
          warningCount: (m.warnings || []).length,
          errorCount: (m.errors || []).length,
        })),
        errors: agy.errors || [],
        warnings: agy.warnings || [],
      }
    } catch (err) {
      const msg = String(err?.message || err)
      contextBudget = { ok: false, error: msg }
      antigravity = { ok: false, error: msg }
    }
  }

  let repoHygiene
  if (!isGitRepo) {
    repoHygiene = { ok: false, error: '当前目录不是 Git 仓库，跳过仓库卫生棘轮审计。' }
  } else {
    try {
      const hyRes = runTool('check_repo_hygiene', { repoRoot: absRoot })
      const hySnap = hyRes.snapshot || {}
      repoHygiene = {
        ok: Boolean(hyRes.ok),
        summary: hyRes.summary,
        adhocRootDocs: (hySnap.adhocRootDocs || []).map((p) => ({ path: p, fileUri: toFileUri(absRoot, p) })),
        restrictedBinaries: (hySnap.restrictedBinaries || []).map((p) => ({ path: p, fileUri: toFileUri(absRoot, p) })),
        nonStandardTopScripts: (hySnap.nonStandardTopScripts || []).map((p) => ({ path: p, fileUri: toFileUri(absRoot, p) })),
        errors: hyRes.errors || [],
        warnings: hyRes.warnings || [],
      }
    } catch (err) {
      repoHygiene = { ok: false, error: String(err?.message || err) }
    }
  }

  let antigravityIgnore
  try {
    const ig = ignoreMod.auditAntigravityIgnore(absRoot)
    antigravityIgnore = {
      exists: Boolean(ig.exists),
      path: ignoreMod.IGNORE_FILENAME,
      fileUri: ig.exists ? pathToFileURL(ig.path).href : null,
      managed: Boolean(ig.managed),
      foreignManagedBlock: Boolean(ig.foreignManagedBlock),
      status: ig.status,
      gitExcluded: Boolean(ig.gitExcluded),
      declaredStacks: ig.declaredStacks || [],
      detectedStacks: ig.detectedStacks || [],
      missingStacks: ig.missingStacks || [],
      presentHighNoiseDirs: ig.presentHighNoiseDirs || [],
      coveredHighNoiseDirs: ig.coveredHighNoiseDirs || [],
      missingHighNoiseDirs: ig.missingHighNoiseDirs || [],
    }
  } catch (err) {
    antigravityIgnore = { error: String(err?.message || err) }
  }

  let agyLint
  let rawLintReport = null
  try {
    const lr = agyLintMod.lintAntigravity(absRoot, { strict: false })
    rawLintReport = lr
    agyLint = {
      ok: Boolean(lr.ok),
      score: lr.score,
      counts: lr.counts,
      byCategory: lr.byCategory,
      findings: (lr.findings || []).slice(0, 12).map((f) => ({
        ruleId: f.ruleId,
        severity: f.severity,
        category: f.category,
        file: f.file,
        line: f.line,
        column: f.column,
        message: f.message,
        suggestion: f.suggestion,
        fileUri: f.file && !path.isAbsolute(f.file) ? toFileUri(absRoot, f.file) : null,
      })),
    }
  } catch (err) {
    agyLint = { error: String(err?.message || err) }
  }

  let agyDoctor
  try {
    const dr = agyDoctorMod.diagnoseAntigravity(absRoot, {
      strict: false,
      strictAntigravityTokens,
      ...(rawLintReport ? { lintReport: rawLintReport } : {}),
    })
    agyDoctor = {
      ok: Boolean(dr.ok),
      score: dr.score,
      maxScore: dr.maxScore,
      grade: dr.grade,
      counts: dr.counts,
      dimensions: (dr.dimensionList || []).map((d) => ({
        id: d.id,
        label: d.label,
        score: d.score,
        maxScore: d.maxScore,
        status: d.status,
      })),
      recommendedActions: (dr.recommendedActions || []).slice(0, 5),
    }
  } catch (err) {
    agyDoctor = { error: String(err?.message || err) }
  }

  let riskAssessment = null
  if (baseRef) {
    const safeBaseRef = truncateEcho(baseRef)
    const safeHeadRef = truncateEcho(headRef)
    if (!isGitRepo) {
      riskAssessment = { error: '当前目录不是 Git 仓库，无法执行 diff 风险评估。', baseRef: safeBaseRef, headRef: safeHeadRef }
    } else {
      try {
        riskAssessment = runTool('assess_change_risk', { repoRoot: absRoot, baseRef, headRef })
      } catch (err) {
        riskAssessment = { error: truncateEcho(String(err?.message || err), 512), baseRef: safeBaseRef, headRef: safeHeadRef }
      }
    }
  }

  const hygieneIssueCount =
    repoHygiene && !repoHygiene.error
      ? (repoHygiene.summary.adhocRootDocsCount || 0) +
        (repoHygiene.summary.restrictedBinariesCount || 0) +
        (repoHygiene.summary.nonStandardTopScriptsCount || 0)
      : 0

  const hasError =
    (contextBudget && !contextBudget.error && !contextBudget.ok) ||
    (antigravity && !antigravity.error && !antigravity.ok) ||
    (repoHygiene && !repoHygiene.error && !repoHygiene.ok) ||
    (agyLint && !agyLint.error && agyLint.counts.error > 0) ||
    (agyDoctor && !agyDoctor.error && agyDoctor.counts.error > 0) ||
    (riskAssessment && !riskAssessment.error && riskAssessment.autoDeployEligible === false)

  const hasWarn =
    !hasError &&
    ((antigravity && !antigravity.error && antigravity.poolStatus !== 'ok') ||
      (contextBudget && !contextBudget.error && contextBudget.rulePool.poolStatus !== 'ok') ||
      (antigravityIgnore &&
        !antigravityIgnore.error &&
        (antigravityIgnore.status !== 'aligned' || antigravityIgnore.missingHighNoiseDirs.length > 0)) ||
      (agyLint && !agyLint.error && agyLint.counts.warn > 0) ||
      (agyDoctor && !agyDoctor.error && agyDoctor.counts.warn > 0) ||
      (antigravity && !antigravity.error && antigravity.warnings.length > 0) ||
      (contextBudget && !contextBudget.error && contextBudget.warnings.length > 0))

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    repoRoot: absRoot,
    repoName: path.basename(absRoot) || absRoot,
    isGitRepo,
    overallStatus: hasError ? 'error' : hasWarn ? 'warn' : 'ok',
    appliedRefs: {
      baseRef: baseRef || null,
      headRef: baseRef ? headRef : null,
    },
    summary: {
      alwaysOnTokens: antigravity && !antigravity.error ? antigravity.alwaysOnEstimatedTokens : 0,
      rulesBudgetTokens: antigravity && !antigravity.error ? antigravity.caps.rulesBudgetTokens : 20000,
      truncatedFileCount: antigravity && !antigravity.error ? antigravity.truncatedFiles.length : 0,
      hygieneIssueCount,
      ignoreStatus: antigravityIgnore && !antigravityIgnore.error ? antigravityIgnore.status : 'error',
      ignoreMissingStackCount: antigravityIgnore && !antigravityIgnore.error ? antigravityIgnore.missingStacks.length : 0,
      ignoreMissingDirCount: antigravityIgnore && !antigravityIgnore.error ? antigravityIgnore.missingHighNoiseDirs.length : 0,
      agyLintScore: agyLint && !agyLint.error ? agyLint.score : null,
      agyLintErrors: agyLint && !agyLint.error ? agyLint.counts.error : 0,
      agyLintWarnings: agyLint && !agyLint.error ? agyLint.counts.warn : 0,
      doctorScore: agyDoctor && !agyDoctor.error ? agyDoctor.score : null,
      doctorGrade: agyDoctor && !agyDoctor.error ? agyDoctor.grade : null,
      riskVerdict:
        riskAssessment && !riskAssessment.error
          ? `${riskAssessment.migrationLevel}/${riskAssessment.infraLevel}`
          : null,
    },
    contextBudget,
    antigravity,
    repoHygiene,
    antigravityIgnore,
    agyLint,
    agyDoctor,
    riskAssessment,
    riskReference: RISK_REFERENCE,
  }
}

function renderCockpitSummaryText(snapshot) {
  const s = snapshot.summary || {}
  const parts = [
    `Delivery Governance Cockpit (${snapshot.repoName}): status=${snapshot.overallStatus}`,
    `Always-on rules: ${s.alwaysOnTokens}/${s.rulesBudgetTokens} tokens, truncated(>24KB)=${s.truncatedFileCount}`,
    `Repo hygiene issues: ${s.hygieneIssueCount}`,
    `.antigravityignore: ${s.ignoreStatus} (missingStacks=${s.ignoreMissingStackCount}, missingDirs=${s.ignoreMissingDirCount})`,
    `agy-lint: score=${s.agyLintScore ?? 'n/a'}/100 (errors=${s.agyLintErrors}, warnings=${s.agyLintWarnings})`,
    `agy-doctor: score=${s.doctorScore ?? 'n/a'}/100 (grade=${s.doctorGrade ?? 'n/a'})`,
  ]
  if (s.riskVerdict) {
    parts.push(`Live change risk: ${s.riskVerdict}`)
  }
  return parts.join('\n')
}

function renderGovernanceGuideMarkdown(repoRoot = process.cwd()) {
  const snap = buildCockpitSnapshot({ repoRoot })
  const lines = [
    '# Delivery Governance Guide',
    '',
    `- Repository: \`${snap.repoName}\``,
    `- Overall status: **${snap.overallStatus}**`,
    `- Always-on rules pool: **${snap.summary.alwaysOnTokens} / ${snap.summary.rulesBudgetTokens} tokens** (truncated >24,000 B: ${snap.summary.truncatedFileCount})`,
    `- Repo hygiene issues: **${snap.summary.hygieneIssueCount}**`,
    `- \`.antigravityignore\`: \`${snap.summary.ignoreStatus}\` (missing stacks: ${snap.summary.ignoreMissingStackCount}, uncovered high-noise dirs: ${snap.summary.ignoreMissingDirCount})`,
    '',
    '## Budget Watermarks',
    '',
    '- Antigravity per-file hard truncation cap: **24,000 bytes** (post-include expansion).',
    '- Antigravity `defaultRulesBudget`: **20,000 tokens** (`warn` at 75% / 15,000; `demote_risk` at 90% / 18,000).',
    '- Classic `.claude/rules/*.md` pool: **24 files / 120 KB** (`warn_80` at 80%; `critical_95` at 95%).',
    '',
    '## Change Risk Matrix (Auto-Deploy Eligibility)',
    '',
    '| Axis | Level | Auto-Deploy | Typical Scope |',
    '|---|---|---|---|',
    ...RISK_REFERENCE.migrationLevels.map(
      (m) => `| EF Migration | \`${m.level}\` | ${m.autoDeploy ? 'Yes' : 'No (Pre-Ack)'} | ${m.examples} |`,
    ),
    ...RISK_REFERENCE.infraLevels.map(
      (i) => `| Infra Surface | \`${i.level}\` | ${i.autoDeploy ? 'Yes' : 'No (Pre-Ack)'} | ${i.examples} |`,
    ),
  ]
  return lines.join('\n')
}

function readCockpitHtml() {
  const overridePath = String(process.env.AGENT_DELIVERY_COCKPIT_HTML ?? '').trim()
  const assetsDir = path.dirname(COCKPIT_HTML_PATH)
  const targetPath = overridePath ? path.resolve(overridePath) : COCKPIT_HTML_PATH
  if (!existsSync(targetPath)) {
    throw new Error(`MCP App HTML asset missing: ${targetPath}`)
  }
  const lst = lstatSync(targetPath)
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`MCP App HTML asset must be a regular non-symlink file: ${targetPath}`)
  }
  const realTarget = realpathSync(targetPath)
  if (overridePath && process.env.AGENT_DELIVERY_ALLOW_EXTERNAL_HTML !== '1') {
    const realAssets = realpathSync(assetsDir)
    if (!isInsideDir(realAssets, realTarget)) {
      throw new Error(`AGENT_DELIVERY_COCKPIT_HTML must reside inside mcp/assets/: ${targetPath}`)
    }
  }
  const html = readFileSync(realTarget, 'utf8')
  if (!html.trim()) {
    throw new Error(`MCP App HTML asset is empty: ${targetPath}`)
  }
  return html
}

export function runTool(name, args = {}) {
  if (name === 'open_delivery_cockpit' || name === 'cockpit_refresh_audit') {
    return buildCockpitSnapshot(args)
  }

  if (name === 'lint_antigravity_customizations') {
    const rawTarget = typeof args?.targetDir === 'string' && args.targetDir.trim()
      ? path.resolve(args.targetDir.trim())
      : process.cwd()
    return agyLintMod.lintAntigravity(rawTarget, { strict: args?.strict === true })
  }

  if (name === 'plan_antigravity_migration') {
    const rawTarget = typeof args?.targetDir === 'string' && args.targetDir.trim()
      ? path.resolve(args.targetDir.trim())
      : process.cwd()
    const positiveIntFields = [
      'bloatThresholdBytes',
      'hardCapBytes',
      'slimTargetBytes',
      'inlineSectionLimitBytes',
    ]
    const migrateOpts = { apply: false, dryRun: true }
    for (const field of positiveIntFields) {
      if (args?.[field] !== undefined) {
        if (!Number.isInteger(args[field]) || args[field] <= 0) {
          throw makeRpcValidationError(`参数 ${field} 必须为正整数`)
        }
        migrateOpts[field] = args[field]
      }
    }
    return agyMigrateMod.migrateToAntigravity(rawTarget, migrateOpts)
  }

  if (name === 'diagnose_antigravity_setup') {
    if (typeof args?.targetDir === 'string' && !args.targetDir.trim()) {
      throw makeRpcValidationError('参数 targetDir 不能为空字符串')
    }
    const rawTarget = typeof args?.targetDir === 'string'
      ? path.resolve(args.targetDir.trim())
      : process.cwd()
    const doctorOpts = {
      strict: args?.strict === true,
      strictAntigravityTokens: args?.strictAntigravityTokens === true,
    }
    if (args?.maxDepth !== undefined) {
      if (!Number.isInteger(args.maxDepth) || args.maxDepth < 0) {
        throw makeRpcValidationError('参数 maxDepth 必须为非负整数')
      }
      doctorOpts.maxDepth = args.maxDepth
    }
    return agyDoctorMod.diagnoseAntigravity(rawTarget, doctorOpts)
  }

  if (name === 'check_agent_context_budget') {
    const absRoot = requireRepoRoot(args)
    const baselinePath = path.join(absRoot, 'scripts/agent-context-budget-baseline.json')
    const baseline = existsSync(baselinePath)
      ? readContainedJsonObjectFile(absRoot, 'scripts/agent-context-budget-baseline.json', 'agent-context-budget baseline')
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
    if (args?.includeAntigravity !== true) {
      return { ...result, headroom }
    }
    const agyMeasured = budgetMod.measureAntigravityFiles(absRoot)
    const antigravityBudget = budgetMod.evaluateAntigravityBudget(agyMeasured, baseline, {
      strictAntigravityTokens: Boolean(args?.strictAntigravityTokens),
    })
    return {
      ...result,
      headroom,
      claudeOk: Boolean(result.ok),
      antigravityBudget,
      ok: Boolean(result.ok && antigravityBudget.ok),
    }
  }

  if (name === 'check_repo_hygiene') {
    const absRoot = requireRepoRoot(args)
    const baselinePath = path.join(absRoot, 'scripts/repo-hygiene-baseline.json')
    const baseline = existsSync(baselinePath)
      ? readContainedJsonObjectFile(absRoot, 'scripts/repo-hygiene-baseline.json', 'repo-hygiene baseline')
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
    if (typeof args?.ticketPath !== 'string' || !args.ticketPath.trim()) {
      throw makeRpcValidationError('缺少必填参数 ticketPath')
    }
    if (args?.requiredInfraFiles !== undefined && (!Array.isArray(args.requiredInfraFiles) || !args.requiredInfraFiles.every((x) => typeof x === 'string'))) {
      throw makeRpcValidationError('参数 requiredInfraFiles 必须为字符串数组')
    }
    if (args?.requiredMigrationFiles !== undefined && (!Array.isArray(args.requiredMigrationFiles) || !args.requiredMigrationFiles.every((x) => typeof x === 'string'))) {
      throw makeRpcValidationError('参数 requiredMigrationFiles 必须为字符串数组')
    }
    if (args?.requireSignature !== undefined && typeof args.requireSignature !== 'boolean') {
      throw makeRpcValidationError('参数 requireSignature 必须为布尔值')
    }
    if (args?.expectedSha !== undefined && typeof args.expectedSha !== 'string') {
      throw makeRpcValidationError('参数 expectedSha 必须为字符串')
    }
    const rawTicket = args.ticketPath.trim()
    if (rawTicket.includes('\0') || rawTicket.length > MAX_PATH_LEN) {
      throw makeRpcValidationError('参数 ticketPath 非法')
    }
    const hmacKeyFile = typeof args?.hmacKeyFile === 'string' ? args.hmacKeyFile.trim() : ''
    if (hmacKeyFile && (hmacKeyFile.includes('\0') || hmacKeyFile.length > MAX_PATH_LEN)) {
      throw makeRpcValidationError('参数 hmacKeyFile 非法')
    }
    let allowedRoots
    if (args?.allowedRoot !== undefined) {
      const rawAllowed = String(args.allowedRoot).trim()
      if (!rawAllowed || rawAllowed.includes('\0') || rawAllowed.length > MAX_PATH_LEN) {
        throw makeRpcValidationError('参数 allowedRoot 非法')
      }
      allowedRoots = [path.resolve(rawAllowed)]
    } else if (String(process.env.AGENT_DELIVERY_PREACK_ROOT || '').trim()) {
      allowedRoots = String(process.env.AGENT_DELIVERY_PREACK_ROOT)
        .split(path.delimiter)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => path.resolve(s))
    } else {
      allowedRoots = [process.cwd()]
    }
    const absTicket = path.resolve(rawTicket)
    if (existsSync(absTicket)) {
      resolveContainedRegularFile(absTicket, {
        label: 'ticketPath',
        allowedRoots,
        maxBytes: 1024 * 1024,
      })
    }
    let resolvedKeyFile = ''
    if (hmacKeyFile) {
      const absKey = path.resolve(hmacKeyFile)
      if (existsSync(absKey)) {
        resolvedKeyFile = resolveContainedRegularFile(absKey, {
          label: 'hmacKeyFile',
          allowedRoots,
          maxBytes: 64 * 1024,
        })
      } else {
        resolvedKeyFile = absKey
      }
    }
    return preAckMod.verifyPreAckTicket(absTicket, {
      expectedSha: typeof args?.expectedSha === 'string' ? args.expectedSha.trim() : '',
      requiredInfraFiles: args?.requiredInfraFiles ?? [],
      requiredMigrationFiles: args?.requiredMigrationFiles ?? [],
      hmacKeyFile: resolvedKeyFile,
      allowedRoots,
      requireSignature: args?.requireSignature === true,
    })
  }

  if (name === 'plan_speculative_merge_train') {
    const absRoot = requireRepoRoot(args)
    const baseSha = resolveCommitSha(absRoot, args.baseRef)
    if (!Array.isArray(args?.candidates)) {
      throw makeRpcValidationError('缺少必填数组参数 candidates')
    }
    const candidates = args.candidates.map((raw, idx) => {
      if (!isPlainObject(raw)) {
        throw makeRpcValidationError(`candidates[${idx}] 必须为对象`)
      }
      if (typeof raw.number !== 'number' || !Number.isInteger(raw.number) || raw.number <= 0) {
        throw makeRpcValidationError(`candidates[${idx}].number 必须为正整数`)
      }
      if (raw.isDraft !== undefined && typeof raw.isDraft !== 'boolean') {
        throw makeRpcValidationError(`candidates[${idx}].isDraft 必须为布尔值`)
      }
      if (raw.staleBase !== undefined && typeof raw.staleBase !== 'boolean') {
        throw makeRpcValidationError(`candidates[${idx}].staleBase 必须为布尔值`)
      }
      const trimmedHeadSha = typeof raw.headSha === 'string' ? raw.headSha.trim() : ''
      const headSha = trimmedHeadSha
        ? resolveCommitSha(absRoot, trimmedHeadSha)
        : resolveCommitSha(absRoot, typeof raw.headRef === 'string' ? raw.headRef : '')
      const rawGate = typeof raw.gateState === 'string' ? raw.gateState.trim().toLowerCase() : 'ready'
      const gateState = rawGate === 'green' || !rawGate ? 'ready' : rawGate
      return {
        number: raw.number,
        title: typeof raw.title === 'string' && raw.title ? raw.title : `PR #${raw.number}`,
        headSha,
        headRefName: typeof raw.headRef === 'string' ? raw.headRef : '',
        isDraft: raw.isDraft === true,
        labels: Array.isArray(raw.labels) ? raw.labels.map(String) : [],
        gateState,
        staleBase: raw.staleBase === true,
      }
    })
    if (args?.maxBatchSize !== undefined && (typeof args.maxBatchSize !== 'number' || !Number.isInteger(args.maxBatchSize) || args.maxBatchSize <= 0)) {
      throw makeRpcValidationError('参数 maxBatchSize 必须为正整数')
    }
    const maxBatchSize = args?.maxBatchSize !== undefined ? args.maxBatchSize : 6
    if (args?.speculative !== undefined && typeof args.speculative !== 'boolean') {
      throw makeRpcValidationError('参数 speculative 必须为布尔值')
    }
    return batchTrainMod.planMergeTrain({
      repoRoot: absRoot,
      baseSha,
      candidates,
      maxBatchSize,
      allowFetch: false,
      speculative: args?.speculative !== false,
    })
  }

  if (name === 'query_sandboxed_output') {
    const action = String(args?.action ?? '').trim().toLowerCase()
    const sandboxOpts = {}
    if (typeof args?.sandboxDir === 'string' && args.sandboxDir.trim()) {
      sandboxOpts.sandboxDir = path.resolve(args.sandboxDir.trim())
    }
    if (typeof args?.backend === 'string' && args.backend.trim()) {
      const b = args.backend.trim().toLowerCase()
      if (!['auto', 'sqlite', 'jsonl'].includes(b)) {
        throw makeRpcValidationError(`参数 backend 必须为 auto | sqlite | jsonl，收到: ${truncateEcho(b)}`)
      }
      sandboxOpts.backend = b
    }
    if (args?.limit !== undefined) {
      sandboxOpts.limit = args.limit
    }
    if (action === 'stats') {
      return agySandboxMod.statsSandbox(sandboxOpts)
    }
    if (action === 'search') {
      if (typeof args?.runId !== 'string' || !args.runId.trim()) {
        throw makeRpcValidationError('action=search 缺少必填参数 runId')
      }
      if (typeof args?.query !== 'string' || !args.query.trim()) {
        throw makeRpcValidationError('action=search 缺少必填参数 query')
      }
      try {
        return agySandboxMod.searchSandbox(args.runId.trim(), args.query, sandboxOpts)
      } catch (err) {
        if (err?.code === 'EINVAL') throw makeRpcValidationError(String(err.message))
        throw err
      }
    }
    if (action === 'slice') {
      if (typeof args?.runId !== 'string' || !args.runId.trim()) {
        throw makeRpcValidationError('action=slice 缺少必填参数 runId')
      }
      if (!Number.isInteger(args?.startLine) || !Number.isInteger(args?.endLine)) {
        throw makeRpcValidationError('action=slice 需要整数 startLine 与 endLine')
      }
      try {
        return agySandboxMod.sliceSandbox(args.runId.trim(), args.startLine, args.endLine, sandboxOpts)
      } catch (err) {
        if (err?.code === 'EINVAL') throw makeRpcValidationError(String(err.message))
        throw err
      }
    }
    throw makeRpcValidationError(`参数 action 必须为 search | slice | stats，收到: ${truncateEcho(action)}`)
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

async function runAuditTrajectoryTool(args = {}) {
  const rawPath = typeof args.transcriptPath === 'string' ? args.transcriptPath.trim() : ''
  if (!rawPath || rawPath.includes('\0') || rawPath.length > MAX_PATH_LEN) {
    throw makeRpcValidationError('参数 transcriptPath 必须为合法非空路径')
  }
  const absPath = path.resolve(rawPath)
  if (path.extname(absPath).toLowerCase() !== '.jsonl') {
    throw makeRpcValidationError('参数 transcriptPath 必须指向 .jsonl 轨迹文件')
  }
  let lst
  try {
    lst = lstatSync(absPath)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`轨迹文件不存在: ${truncateEcho(absPath)}`)
    }
    throw new Error(`无法访问轨迹文件: ${truncateEcho(err?.code || err?.message || err)}`)
  }
  if (lst.isSymbolicLink()) {
    throw makeRpcValidationError(`transcriptPath 拒绝符号链接: ${truncateEcho(absPath)}`)
  }
  if (!lst.isFile()) {
    throw makeRpcValidationError(`transcriptPath 必须为常规文件: ${truncateEcho(absPath)}`)
  }
  let realFile
  let fileStat
  try {
    realFile = realpathSync(absPath)
    fileStat = statSync(realFile)
  } catch (err) {
    throw new Error(`无法解析轨迹文件: ${truncateEcho(err?.code || err?.message || err)}`)
  }
  if (!fileStat.isFile()) {
    throw makeRpcValidationError(`transcriptPath 必须为常规文件: ${truncateEcho(absPath)}`)
  }
  if (path.extname(realFile).toLowerCase() !== '.jsonl') {
    throw makeRpcValidationError('transcriptPath 实际目标必须为 .jsonl 文件')
  }
  let allowedRoots
  if (args.allowedRoot !== undefined) {
    const rawRoot = String(args.allowedRoot).trim()
    if (!rawRoot || rawRoot.includes('\0') || rawRoot.length > MAX_PATH_LEN) {
      throw makeRpcValidationError('参数 allowedRoot 非法')
    }
    let realAllowed
    let rootStat
    try {
      realAllowed = realpathSync(path.resolve(rawRoot))
      rootStat = statSync(realAllowed)
    } catch {
      throw makeRpcValidationError(`allowedRoot 不存在或不可访问: ${truncateEcho(rawRoot)}`)
    }
    if (!rootStat.isDirectory()) {
      throw makeRpcValidationError('参数 allowedRoot 必须为目录')
    }
    allowedRoots = [realAllowed]
  } else {
    allowedRoots = getDefaultTrajectoryRoots()
  }
  const insideAllowed = allowedRoots.some((root) => {
    try {
      const realRoot = realpathSync(path.resolve(root))
      return statSync(realRoot).isDirectory() && isInsideDir(realRoot, realFile)
    } catch {
      return false
    }
  })
  if (!insideAllowed) {
    throw makeRpcValidationError('transcriptPath 越出 allowedRoot 允许范围')
  }
  const opts = {
    strict: args.strict === true,
  }
  if (args.idleTtlMinutes !== undefined) {
    opts.idleTtlMs = Math.round(args.idleTtlMinutes * 60 * 1000)
  }
  if (args.largeOutputBytes !== undefined) opts.largeOutputBytes = args.largeOutputBytes
  if (args.lookaheadSteps !== undefined) opts.lookaheadSteps = args.lookaheadSteps
  if (args.topSpikes !== undefined) opts.topSpikes = args.topSpikes
  if (args.retrySpiralThreshold !== undefined) opts.retrySpiralThreshold = args.retrySpiralThreshold
  if (args.maxSamples !== undefined) opts.maxSamples = args.maxSamples

  return agyTrajectoryMod.analyzeTrajectoryFile(realFile, opts)
}

export async function handleRpcMessage(msg) {
  if (Array.isArray(msg)) {
    if (msg.length === 0) {
      return rpcError(null, -32600, 'Invalid JSON-RPC 2.0 batch request')
    }
    if (msg.length > MAX_BATCH_REQUESTS) {
      return rpcError(null, -32600, `JSON-RPC batch exceeds max size ${MAX_BATCH_REQUESTS}`)
    }
    const results = []
    for (const item of msg) {
      const res = await handleRpcMessage(item)
      if (res !== null) results.push(res)
    }
    return results.length > 0 ? results : null
  }

  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    const safeId =
      isPlainObject(msg) && (msg.id === null || typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isFinite(msg.id)))
        ? msg.id
        : null
    return rpcError(safeId, -32600, 'Invalid JSON-RPC 2.0 request')
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
  if (hasId && msg.id !== null && typeof msg.id !== 'string' && (typeof msg.id !== 'number' || !Number.isFinite(msg.id))) {
    return rpcError(null, -32600, 'Invalid JSON-RPC 2.0 request id')
  }
  const { id, method } = msg
  const params = msg.params === undefined ? {} : msg.params

  if (!hasId) {
    return null
  }
  if (method === 'notifications/initialized') {
    return rpcError(id, -32600, 'notifications/initialized must be sent as a notification without id')
  }
  if (!isPlainObject(params)) {
    return rpcError(id, -32602, 'Invalid params: expected JSON object')
  }

  if (method === 'initialize') {
    if (params.protocolVersion !== undefined && typeof params.protocolVersion !== 'string') {
      return rpcError(id, -32602, 'Invalid params: protocolVersion must be a string')
    }
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : ''
    const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
      ? requestedVersion
      : PROTOCOL_VERSION
    return rpcResult(id, {
      protocolVersion: negotiatedVersion,
      capabilities: { tools: {}, resources: {} },
      serverInfo: SERVER_INFO,
    })
  }

  if (method === 'ping') {
    return rpcResult(id, {})
  }

  if (method === 'resources/list') {
    return rpcResult(id, { resources: RESOURCES })
  }

  if (method === 'resources/read') {
    if (params.uri !== undefined && typeof params.uri !== 'string') {
      return rpcError(id, -32602, 'Invalid params: uri must be a string')
    }
    const uri = typeof params.uri === 'string' ? params.uri.trim() : ''
    if (!uri) {
      return rpcError(id, -32602, 'Missing required parameter: uri')
    }
    try {
      if (uri === COCKPIT_RESOURCE_URI) {
        return rpcResult(id, {
          contents: [
            {
              uri: COCKPIT_RESOURCE_URI,
              mimeType: MCP_APP_MIME_TYPE,
              text: readCockpitHtml(),
              _meta: { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } },
            },
          ],
        })
      }
      if (uri === GUIDE_RESOURCE_URI) {
        return rpcResult(id, {
          contents: [
            {
              uri: GUIDE_RESOURCE_URI,
              mimeType: 'text/markdown',
              text: renderGovernanceGuideMarkdown(),
            },
          ],
        })
      }
      return rpcError(id, -32002, `Resource not found: ${truncateEcho(uri)}`)
    } catch (err) {
      return rpcError(id, -32603, String(err?.message || err))
    }
  }

  if (method === 'tools/list') {
    return rpcResult(id, { tools: TOOLS })
  }

  if (method === 'tools/call') {
    const rawName = params?.name
    if (typeof rawName !== 'string' || !rawName || rawName !== rawName.trim()) {
      return rpcError(id, -32602, `Unknown tool: ${truncateEcho(rawName)}`)
    }
    const toolName = rawName
    if (!TOOLS.some((t) => t.name === toolName)) {
      return rpcError(id, -32602, `Unknown tool: ${truncateEcho(toolName)}`)
    }
    const rawArgs = params.arguments === undefined ? {} : params.arguments
    if (!isPlainObject(rawArgs)) {
      return rpcError(id, -32602, 'Invalid params: arguments must be a JSON object')
    }
    try {
      validateToolArguments(toolName, rawArgs)
    } catch (err) {
      return rpcError(id, err?.rpcCode || -32602, String(err?.message || err))
    }
    try {
      const payload =
        toolName === 'audit_conversation_trajectory'
          ? await runAuditTrajectoryTool(rawArgs)
          : runTool(toolName, rawArgs)
      if (toolName === 'open_delivery_cockpit' || toolName === 'cockpit_refresh_audit') {
        return rpcResult(id, {
          content: [{ type: 'text', text: renderCockpitSummaryText(payload) }],
          structuredContent: payload,
          isError: false,
        })
      }
      return rpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError: false,
      })
    } catch (err) {
      if (typeof err?.rpcCode === 'number') {
        return rpcError(id, err.rpcCode, truncateEcho(err?.message || err, 512))
      }
      return rpcResult(id, {
        content: [{ type: 'text', text: truncateEcho(err?.message || err, 512) }],
        isError: true,
      })
    }
  }

  return rpcError(id, -32601, `Method not found: ${truncateEcho(method)}`)
}

const MAX_STDIO_LINE_BYTES = 2 * 1024 * 1024

export function startStdioServer(input = process.stdin, output = process.stdout) {
  let outputClosed = false
  let closed = false
  let chunks = []
  let lineBytes = 0
  let discardingLine = false
  let queue = Promise.resolve()

  const enqueueLine = (rawLine, tooLarge) => {
    queue = queue
      .then(async () => {
        if (outputClosed) return
        if (tooLarge) {
          output.write(`${JSON.stringify(rpcError(null, -32600, `Request line exceeds ${MAX_STDIO_LINE_BYTES} bytes`))}\n`)
          return
        }
        const trimmed = rawLine.trim()
        if (!trimmed) return
        let parsed
        try {
          parsed = JSON.parse(trimmed)
        } catch (err) {
          output.write(`${JSON.stringify(rpcError(null, -32700, `Parse error: ${truncateEcho(err?.message || err, 256)}`))}\n`)
          return
        }
        let response
        try {
          response = await handleRpcMessage(parsed)
        } catch (err) {
          const safeId =
            isPlainObject(parsed) &&
            (parsed.id === null || typeof parsed.id === 'string' || (typeof parsed.id === 'number' && Number.isFinite(parsed.id)))
              ? parsed.id
              : null
          response = rpcError(safeId, -32603, `Internal error: ${truncateEcho(err?.message || err, 256)}`)
        }
        if (response !== null && !outputClosed) {
          output.write(`${JSON.stringify(response)}\n`)
        }
      })
      .catch(() => {
        // Keep stdio loop alive against unexpected write errors.
      })
  }

  const onData = (chunk) => {
    if (closed || outputClosed) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    let start = 0
    while (start < buf.length) {
      const nlIdx = buf.indexOf(0x0a, start)
      if (nlIdx === -1) {
        const segLen = buf.length - start
        if (!discardingLine) {
          if (lineBytes + segLen > MAX_STDIO_LINE_BYTES) {
            chunks = []
            lineBytes = 0
            discardingLine = true
          } else {
            chunks.push(buf.subarray(start))
            lineBytes += segLen
          }
        }
        break
      }
      const segLen = nlIdx - start
      if (discardingLine) {
        discardingLine = false
        lineBytes = 0
        chunks = []
        enqueueLine('', true)
      } else if (lineBytes + segLen > MAX_STDIO_LINE_BYTES) {
        chunks = []
        lineBytes = 0
        enqueueLine('', true)
      } else {
        chunks.push(buf.subarray(start, nlIdx))
        const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
        chunks = []
        lineBytes = 0
        enqueueLine(full.toString('utf8'), false)
      }
      start = nlIdx + 1
    }
  }

  const onEnd = () => {
    if (closed) return
    if (discardingLine) {
      discardingLine = false
      chunks = []
      lineBytes = 0
      enqueueLine('', true)
    } else if (lineBytes > 0) {
      const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
      chunks = []
      lineBytes = 0
      enqueueLine(full.toString('utf8'), false)
    }
  }

  const close = () => {
    if (closed) return
    closed = true
    input.off('data', onData)
    input.off('end', onEnd)
    chunks = []
    lineBytes = 0
  }

  const handleStreamError = () => {
    outputClosed = true
    close()
  }

  input.on('data', onData)
  input.on('end', onEnd)
  input.on('error', handleStreamError)
  output.on('error', handleStreamError)
  return { close }
}

if (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  startStdioServer()
}
