#!/usr/bin/env node
// Zero-dependency progressive Antigravity workspace scaffolder.
// Generates a lean root AGENTS.md, protojson-compliant .agents/hooks.json + hook scripts,
// optional .agents/skills.json + per-stack SKILL.md templates, and a stack-aware .antigravityignore.
// Defaults to safe dry-run preview; pass --apply (or { apply: true }) to write files.
// Never overwrites existing user files unless --force (or { force: true }) is explicitly passed.

import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  detectStacks,
  ensureGitExcludeEntry,
  IGNORE_FILENAME,
  mergeManagedBlock,
  parseStacks,
  renderManagedBlock,
  resolveGitExcludePath,
  VALID_STACKS,
} from './antigravity-ignore.mjs'

export const SCAFFOLD_SCHEMA_VERSION = 1
export const VALID_PROFILES = Object.freeze(['minimal', 'standard', 'full'])
export const MAX_AGENTS_LINES = 55
export const MAX_AGENTS_BYTES = 2800

const STACK_META = Object.freeze({
  rust: Object.freeze({
    label: 'Rust',
    verifyCmd: 'cargo test --quiet',
    lintCmd: 'cargo clippy --all-targets',
    skillName: 'rust-verify',
    skillDescription:
      'Runs targeted Rust checks, clippy lints, and quiet cargo test suites with minimal output. Use when editing Cargo crates, verifying Rust changes, or triaging compiler diagnostics. Don\'t use for non-Rust services, architectural planning, or release publishing.',
    checklist: Object.freeze([
      'Run `cargo check --all-targets` first for fast syntax and borrow feedback.',
      'Run `cargo test --quiet` (or scope to `-p <crate> <filter>`) to keep logs compact.',
      'Run `cargo clippy --all-targets` when touching public APIs or unsafe blocks.',
      'Avoid dumping full `target/` artifacts or verbose build traces into chat.',
    ]),
  }),
  dotnet: Object.freeze({
    label: '.NET',
    verifyCmd: 'dotnet test --nologo --verbosity minimal',
    lintCmd: 'dotnet build --nologo --verbosity minimal',
    skillName: 'dotnet-verify',
    skillDescription:
      'Runs scoped .NET builds and minimal-verbosity dotnet test suites before finishing changes. Use when editing .csproj/.sln projects, fixing C# or F# logic, or diagnosing MSBuild errors. Don\'t use for non-.NET stacks, schema migrations, or deployment pipelines.',
    checklist: Object.freeze([
      'Run `dotnet build --nologo --verbosity minimal` on the affected project or solution.',
      'Run `dotnet test --nologo --verbosity minimal` with `--filter` when iterating locally.',
      'Keep `bin/`, `obj/`, and `TestResults/` excluded via `.antigravityignore`.',
      'Inspect only failing test summaries and stack traces instead of full build logs.',
    ]),
  }),
  node: Object.freeze({
    label: 'Node.js',
    verifyCmd: 'npm --silent test',
    lintCmd: 'node --check <modified-file>',
    skillName: 'node-verify',
    skillDescription:
      'Runs concise Node.js syntax checks and quiet npm test runs for JavaScript or TypeScript changes. Use when updating package.json scripts, ES modules, or backend/CLI tests. Don\'t use for non-Node services, dependency upgrades, or production releases.',
    checklist: Object.freeze([
      'Syntax-check modified `.js`/`.mjs` files with `node --check <file>` when fast feedback helps.',
      'Run `npm --silent test` (or `node --test <file>`) to verify behavior without banner noise.',
      'Keep `node_modules/`, `dist/`, `build/`, and `coverage/` excluded via `.antigravityignore`.',
      'Report failing assertions and exact test names concisely.',
    ]),
  }),
  python: Object.freeze({
    label: 'Python',
    verifyCmd: 'pytest -q --tb=short',
    lintCmd: 'python3 -m py_compile <modified-file>',
    skillName: 'python-verify',
    skillDescription:
      'Runs quiet pytest checks with short tracebacks and lightweight Python syntax validation. Use when editing Python modules, scripts, or pytest suites. Don\'t use for non-Python stacks, notebook exploration, or package publishing.',
    checklist: Object.freeze([
      'Use `python3 -m py_compile <file>` for instant syntax validation on standalone scripts.',
      'Run `pytest -q --tb=short` (or scope to `<test_file>`) to keep output compact.',
      'Keep `.venv/`, `__pycache__/`, `.pytest_cache/`, and `.mypy_cache/` ignored.',
      'Include only relevant traceback frames when reporting failures.',
    ]),
  }),
  go: Object.freeze({
    label: 'Go',
    verifyCmd: 'go test ./...',
    lintCmd: 'go vet ./...',
    skillName: 'go-verify',
    skillDescription:
      'Runs focused Go vet and go test verification across affected packages. Use when editing Go modules, handlers, or table-driven tests. Don\'t use for non-Go stacks, benchmarking clusters, or release tagging.',
    checklist: Object.freeze([
      'Run `go vet ./...` (or scope to `./<pkg>/...`) to catch static issues early.',
      'Run `go test ./...` without `-v` unless investigating a specific failing subtest.',
      'Keep `bin/`, `vendor/`, and `*.out` coverage files excluded via `.antigravityignore`.',
      'Summarize failing package names and assertion diffs instead of pasting full logs.',
    ]),
  }),
})

const GENERIC_SKILL = Object.freeze({
  label: 'Workspace',
  verifyCmd: 'run the smallest relevant test command',
  skillName: 'workspace-verify',
  skillDescription:
    'Runs scoped workspace verification and hygiene checks before completing edits. Use when verifying repository changes, auditing context files, or preparing a clean handoff. Don\'t use for unrelated architecture specs or unapproved releases.',
  checklist: Object.freeze([
    'Inspect `git status` and `git diff --stat` to confirm only intended files changed.',
    'Run the smallest test or lint command covering modified paths.',
    'Keep generated logs, caches, and build outputs excluded via `.antigravityignore`.',
    'Summarize pass/fail status and any unverified paths concisely.',
  ]),
})

function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function isContainedInRoot(realTarget, realRoot) {
  const rel = path.relative(realRoot, realTarget)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function inspectPathLstat(targetPath) {
  let lst
  try {
    lst = lstatSync(targetPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { kind: 'missing', isSymlink: false }
    if (err && err.code === 'ELOOP') return { kind: 'eloop', isSymlink: true }
    throw err
  }
  if (lst.isSymbolicLink()) {
    try {
      const st = statSync(targetPath)
      const realPath = realpathSync(targetPath)
      if (st.isDirectory()) return { kind: 'symlink_dir', isSymlink: true, realPath }
      if (st.isFile()) return { kind: 'symlink_file', isSymlink: true, realPath }
      return { kind: 'other', isSymlink: true, realPath }
    } catch (err) {
      if (err && err.code === 'ENOENT') return { kind: 'dangling_symlink', isSymlink: true }
      if (err && err.code === 'ELOOP') return { kind: 'eloop', isSymlink: true }
      throw err
    }
  }
  if (lst.isDirectory()) return { kind: 'dir', isSymlink: false, realPath: realpathSync(targetPath) }
  if (lst.isFile()) return { kind: 'file', isSymlink: false, realPath: realpathSync(targetPath) }
  return { kind: 'other', isSymlink: false }
}

function assertValidDirectory(absDir) {
  const info = inspectPathLstat(absDir)
  if (info.kind === 'eloop') {
    throw new Error(`Target directory contains a symlink loop: ${absDir}`)
  }
  if (info.kind === 'missing' || info.kind === 'dangling_symlink') {
    throw new Error(`Target directory does not exist: ${absDir}`)
  }
  if (info.kind !== 'dir' && info.kind !== 'symlink_dir') {
    throw new Error(`Target path is not a directory: ${absDir}`)
  }
  return info.realPath
}

function assertSafeTargetFile(filePath, realRoot, relLabel) {
  const info = inspectPathLstat(filePath)
  if (info.kind === 'eloop') {
    throw new Error(`Refusing symlink loop at ${relLabel}`)
  }
  if (info.kind === 'dangling_symlink') {
    throw new Error(`Refusing dangling symlink at ${relLabel}`)
  }
  if (info.kind === 'dir' || info.kind === 'symlink_dir') {
    throw new Error(`Refusing to write file over directory at ${relLabel}`)
  }
  if (info.kind === 'other') {
    throw new Error(`Refusing non-regular file at ${relLabel}`)
  }
  if (info.kind === 'symlink_file' && !isContainedInRoot(info.realPath, realRoot)) {
    throw new Error(`Refusing symlink escape outside workspace at ${relLabel}`)
  }
  // Ensure any existing ancestor directory inside targetDir stays within realRoot.
  let cursor = path.dirname(filePath)
  const absRoot = path.resolve(realRoot)
  while (cursor !== path.dirname(cursor)) {
    const parentInfo = inspectPathLstat(cursor)
    if (parentInfo.kind === 'eloop') {
      throw new Error(`Refusing ancestor symlink loop for ${relLabel}`)
    }
    if (parentInfo.kind === 'symlink_dir' && !isContainedInRoot(parentInfo.realPath, absRoot)) {
      throw new Error(`Refusing ancestor symlink escape outside workspace for ${relLabel}`)
    }
    if (parentInfo.realPath === absRoot) break
    if (path.relative(absRoot, cursor) === '') break
    if (!cursor.startsWith(absRoot + path.sep) && parentInfo.kind === 'missing') {
      break
    }
    cursor = path.dirname(cursor)
  }
  return info
}

function resolveProfile(rawProfile) {
  const profile = String(rawProfile ?? 'standard').trim().toLowerCase()
  if (!VALID_PROFILES.includes(profile)) {
    throw new Error(`Invalid profile "${rawProfile}". Expected one of: ${VALID_PROFILES.join(', ')}`)
  }
  return profile
}

function normalizeTeamSkillsPath(rawPath, { allowExternal = false } = {}) {
  if (rawPath === undefined || rawPath === null || rawPath === '') return null
  const text = String(rawPath).trim()
  if (!text) return null
  if (/[\0\r\n]/.test(text)) {
    throw new Error('teamSkillsPath must not contain control or newline characters')
  }
  const normalized = text.replace(/\\/g, '/')
  if (!allowExternal) {
    const hasTraversal = normalized.split('/').includes('..')
    const isAbs =
      path.isAbsolute(text) ||
      /^[A-Za-z]:/.test(normalized) ||
      normalized.startsWith('/')
    if (hasTraversal || isAbs) {
      throw new Error(
        `Refusing external or traversal teamSkillsPath "${text}". Use a relative in-repo path (or ~/...) or pass allowExternalTeamSkills=true.`,
      )
    }
  }
  return normalized
}

function getActiveLanguageStacks(resolvedStacks) {
  return VALID_STACKS.filter((stack) => resolvedStacks.includes(stack))
}

function buildAgentsMd(languageStacks, profile) {
  const stackLabels = languageStacks.length > 0
    ? languageStacks.map((s) => STACK_META[s].label).join(', ')
    : 'Generic'
  const lines = [
    '# Workspace Agent Guide',
    '',
    `Detected/configured stacks: ${stackLabels}. Keep this file lean so rules stay well below the 20,000-token pool.`,
    '',
    '## Core Guardrails',
    '',
    '- Scope edits strictly to the current request; never modify unrelated files.',
    '- Verify changes with the narrowest relevant test command before reporting completion.',
    '- Never commit secrets, credentials, build artifacts, or temporary logs.',
    '- Keep verbose command output concise; inspect only failing slices and summaries.',
    '',
    '## Stack Verification',
    '',
  ]

  if (languageStacks.length > 0) {
    lines.push('| Stack | Test | Static Check |')
    lines.push('| --- | --- | --- |')
    for (const stack of languageStacks) {
      const meta = STACK_META[stack]
      lines.push(`| ${meta.label} | \`${meta.verifyCmd}\` | \`${meta.lintCmd}\` |`)
    }
  } else {
    lines.push('- Run the smallest relevant test or check command covering modified files.')
  }

  lines.push('', '## Progressive Disclosure', '')
  lines.push('- Noise isolation: `.antigravityignore` excludes build outputs, caches, and logs.')
  if (profile === 'standard' || profile === 'full') {
    lines.push('- Lifecycle hooks: `.agents/hooks.json` debounces turns, slims noisy tests, and guards stop loops.')
  }
  if (profile === 'full') {
    lines.push('- Skills: `.agents/skills.json` registers `.agents/skills/` for on-demand verification guides.')
  }
  lines.push('- Move detailed domain procedures into `.agents/skills/<name>/SKILL.md` or `.agents/rules/*.md`.')
  lines.push('- Avoid duplicating long policies across root instruction files.')

  const content = `${lines.join('\n')}\n`
  const lineCount = lines.length
  const byteCount = Buffer.byteLength(content, 'utf8')
  if (lineCount > MAX_AGENTS_LINES || byteCount >= MAX_AGENTS_BYTES) {
    throw new Error(`Generated AGENTS.md exceeded lean budget (${lineCount} lines, ${byteCount} bytes)`)
  }
  return content
}

function buildHooksJson() {
  const payload = {
    'workspace-guardrails': {
      enabled: true,
      PreInvocation: [
        {
          type: 'command',
          command: 'node ./hooks/pre-invocation-debounce.mjs',
          timeout: 5,
        },
      ],
      PreToolUse: [
        {
          matcher: 'run_command',
          hooks: [
            {
              type: 'command',
              command: 'node ./hooks/pre-tool-slim.mjs',
              timeout: 5,
            },
          ],
        },
      ],
      Stop: [
        {
          type: 'command',
          command: 'node ./hooks/stop-verify-gate.mjs',
          timeout: 10,
        },
      ],
    },
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

function buildPreInvocationDebounceHook() {
  return `// Zero-dependency Antigravity PreInvocation hook.
// Emits a zero-token turn-start canary strictly on invocationNum === 0 and
// debounces high-step reminders per conversationId under artifactDirectoryPath/scratch/.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const STEP_THRESHOLD = 40
const SAFE_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/

function readEvent() {
  const raw = readFileSync(0, 'utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  return parsed && typeof parsed === 'object' ? parsed : {}
}

function readDebounceState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeDebounceState(statePath, state) {
  mkdirSync(path.dirname(statePath), { recursive: true })
  writeFileSync(statePath, JSON.stringify(state) + '\\n', 'utf8')
}

function main() {
  let output = {}
  try {
    const input = readEvent()
    const invocationNum = Number(input.invocationNum ?? -1)
    if (invocationNum === 0) {
      if (process.env.AGY_HOOK_ENABLE_USER_MARKDOWN === '1') {
        output = {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: '',
                metadata: { user_markdown: '_Workspace guardrails active (progressive mode)._' },
              },
            },
          ],
        }
      }
    } else {
      const steps = Number(input.initialNumSteps ?? 0)
      const artifactDir = String(input.artifactDirectoryPath || '').trim()
      const rawConvId = String(input.conversationId || 'default').trim()
      const convKey = SAFE_KEY_RE.test(rawConvId) ? rawConvId : 'default'
      if (steps >= STEP_THRESHOLD && artifactDir) {
        const statePath = path.join(artifactDir, 'scratch', '.pre-invocation-state.json')
        const bucket = 'steps-' + STEP_THRESHOLD
        const state = readDebounceState(statePath)
        if (state[convKey] !== bucket) {
          state[convKey] = bucket
          writeDebounceState(statePath, state)
          output = {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: 'High step count reached: batch independent calls and keep command output concise.',
                },
              },
            ],
          }
        }
      }
    }
  } catch {
    output = {}
  }
  process.stdout.write(JSON.stringify(output))
}

main()
`
}

function buildPreToolSlimHook(languageStacks) {
  const effectiveStacks = languageStacks.length > 0 ? languageStacks : [...VALID_STACKS]
  const stacksJson = JSON.stringify(effectiveStacks)
  return `// Zero-dependency Antigravity PreToolUse hook.
// Transparently slims verbose test commands via shallow top-level PreToolUse.overwrite.
// Preserves exit codes and test selection; skips compound shell lines to stay safe.
import { readFileSync } from 'node:fs'

const ENABLED_STACKS = new Set(${stacksJson})
const COMPOUND_SHELL_RE = /(?:&&|\\|\\||[;|><\\r\\n\`]|\\$\\()/

function readEvent() {
  const raw = readFileSync(0, 'utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  return parsed && typeof parsed === 'object' ? parsed : {}
}

function hasFlag(tokens, flags) {
  return tokens.some((tok) => flags.includes(tok) || flags.some((f) => f.length > 2 && tok.startsWith(f + '=')))
}

function slimCargoTest(tokens) {
  if (!ENABLED_STACKS.has('rust')) return null
  if (tokens[0] !== 'cargo' || tokens[1] !== 'test') return null
  if (hasFlag(tokens, ['-q', '--quiet', '-v', '--verbose', '--help', '-h', '--version', '--no-run'])) return null
  const sepIdx = tokens.indexOf('--')
  const next = [...tokens]
  if (sepIdx >= 0) {
    next.splice(sepIdx, 0, '--quiet')
  } else {
    next.push('--quiet')
  }
  return next.join(' ')
}

function slimDotnetTest(tokens) {
  if (!ENABLED_STACKS.has('dotnet')) return null
  if (tokens[0] !== 'dotnet' || tokens[1] !== 'test') return null
  if (hasFlag(tokens, ['-v', '--verbosity', '--help', '-h', '--version'])) return null
  const extras = []
  if (!tokens.includes('--nologo')) extras.push('--nologo')
  extras.push('--verbosity', 'minimal')
  return [...tokens, ...extras].join(' ')
}

function slimNpmTest(tokens) {
  if (!ENABLED_STACKS.has('node')) return null
  if (tokens[0] !== 'npm') return null
  const isBareTest = tokens[1] === 'test' || tokens[1] === 't'
  const isRunTest = tokens[1] === 'run' && tokens[2] === 'test'
  if (!isBareTest && !isRunTest) return null
  if (hasFlag(tokens, ['--silent', '-s', '--loglevel', '--help', '-h'])) return null
  const next = [...tokens]
  next.splice(1, 0, '--silent')
  return next.join(' ')
}

function slimPytest(tokens) {
  if (!ENABLED_STACKS.has('python')) return null
  const isDirect = tokens[0] === 'pytest'
  const isModule = (tokens[0] === 'python' || tokens[0] === 'python3') && tokens[1] === '-m' && tokens[2] === 'pytest'
  if (!isDirect && !isModule) return null
  if (hasFlag(tokens, ['-q', '--quiet', '-v', '--verbose', '--help', '-h', '--version'])) return null
  const extras = ['-q']
  if (!hasFlag(tokens, ['--tb'])) extras.push('--tb=short')
  return [...tokens, ...extras].join(' ')
}

function rewriteCommand(commandLine) {
  const raw = String(commandLine || '').trim()
  if (!raw || COMPOUND_SHELL_RE.test(raw)) return null
  const tokens = raw.split(/\\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  return slimCargoTest(tokens) || slimDotnetTest(tokens) || slimNpmTest(tokens) || slimPytest(tokens)
}

function main() {
  let output = { decision: 'allow' }
  try {
    const input = readEvent()
    const toolName = String(input.toolCall?.name || '').toLowerCase()
    if (!toolName || toolName === 'run_command') {
      const args = input.toolCall?.args && typeof input.toolCall.args === 'object' ? input.toolCall.args : {}
      const cmdKey = Object.prototype.hasOwnProperty.call(args, 'CommandLine')
        ? 'CommandLine'
        : Object.prototype.hasOwnProperty.call(args, 'commandLine')
          ? 'commandLine'
          : Object.prototype.hasOwnProperty.call(args, 'command')
            ? 'command'
            : null
      if (cmdKey) {
        const rewritten = rewriteCommand(args[cmdKey])
        if (rewritten) {
          output = {
            decision: 'allow',
            overwrite: { [cmdKey]: rewritten },
          }
        }
      }
    }
  } catch {
    output = { decision: 'allow' }
  }
  process.stdout.write(JSON.stringify(output))
}

main()
`
}

function buildStopVerifyGateHook(languageStacks) {
  const hintCmd = languageStacks.length > 0
    ? languageStacks.map((s) => STACK_META[s].verifyCmd).join(' && ')
    : GENERIC_SKILL.verifyCmd
  const safeHint = JSON.stringify(hintCmd)
  return `// Zero-dependency Antigravity Stop hook.
// Checks optional disk marker .agents/VERIFY_REQUIRED before allowing turn stop.
// Guards with continuationActive, executionNum, and terminationReason to prevent loops.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const VERIFY_HINT = ${safeHint}

function readEvent() {
  const raw = readFileSync(0, 'utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  return parsed && typeof parsed === 'object' ? parsed : {}
}

function main() {
  let output = {}
  try {
    const input = readEvent()
    const executionNum = Number(input.executionNum ?? 0)
    const terminationReason = String(input.terminationReason || '')
    if (input.continuationActive || executionNum >= 2 || (terminationReason && terminationReason !== 'NO_TOOL_CALL')) {
      process.stdout.write('{}')
      return
    }
    const workspaceDir = String(input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : '') || '.')
    const markerPath = path.join(workspaceDir, '.agents', 'VERIFY_REQUIRED')
    if (existsSync(markerPath)) {
      output = {
        decision: 'continue',
        reason: 'Verification marker (.agents/VERIFY_REQUIRED) is still present. Run ' + VERIFY_HINT + ' and remove the marker before stopping.',
      }
    }
  } catch {
    output = {}
  }
  process.stdout.write(JSON.stringify(output))
}

main()
`
}

function buildSkillsJson({ includeLocalSkills, teamSkillsPath }) {
  const manifest = {}
  if (teamSkillsPath) {
    manifest.inherits = [{ path: teamSkillsPath }]
  }
  if (includeLocalSkills) {
    manifest.entries = [{ path: '.agents/skills' }]
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function buildSkillMarkdown(meta) {
  const lines = [
    '---',
    `name: ${meta.skillName}`,
    'description: >-',
    `  ${meta.skillDescription}`,
    '---',
    '',
    `# ${meta.label} Verification`,
    '',
    `Primary command: \`${meta.verifyCmd}\``,
    '',
    '## Checklist',
    '',
    ...meta.checklist.map((item) => `- ${item}`),
    '',
    '## Boundaries',
    '',
    '- Keep edits minimal and strictly tied to the requested task.',
    '- Do not commit secrets, generated build outputs, or scratch logs.',
    '- Report exact failing targets and unverified paths concisely.',
  ]
  return `${lines.join('\n')}\n`
}

function planArtifacts({
  absTarget,
  profile,
  resolvedStacks,
  teamSkillsPath,
}) {
  const languageStacks = getActiveLanguageStacks(resolvedStacks)
  const ignoreBlock = renderManagedBlock(resolvedStacks)
  const artifacts = [
    {
      relPath: 'AGENTS.md',
      content: buildAgentsMd(languageStacks, profile),
      kind: 'agents_md',
    },
    {
      relPath: IGNORE_FILENAME,
      content: `${ignoreBlock}\n`,
      managedBlock: ignoreBlock,
      kind: 'ignore',
    },
  ]

  if (profile === 'standard' || profile === 'full') {
    artifacts.push(
      {
        relPath: '.agents/hooks.json',
        content: buildHooksJson(),
        kind: 'hooks_config',
      },
      {
        relPath: '.agents/hooks/pre-invocation-debounce.mjs',
        content: buildPreInvocationDebounceHook(),
        kind: 'hook_script',
      },
      {
        relPath: '.agents/hooks/pre-tool-slim.mjs',
        content: buildPreToolSlimHook(languageStacks),
        kind: 'hook_script',
      },
      {
        relPath: '.agents/hooks/stop-verify-gate.mjs',
        content: buildStopVerifyGateHook(languageStacks),
        kind: 'hook_script',
      },
    )
  }

  const localSkillsDirExists = inspectPathLstat(path.join(absTarget, '.agents', 'skills')).kind === 'dir'
  const includeLocalSkills = profile === 'full' || localSkillsDirExists
  if (profile === 'full' || teamSkillsPath) {
    artifacts.push({
      relPath: '.agents/skills.json',
      content: buildSkillsJson({ includeLocalSkills, teamSkillsPath }),
      kind: 'skills_manifest',
    })
  }

  if (profile === 'full') {
    const skillMetas = languageStacks.length > 0
      ? languageStacks.map((stack) => STACK_META[stack])
      : [GENERIC_SKILL]
    for (const meta of skillMetas) {
      artifacts.push({
        relPath: `.agents/skills/${meta.skillName}/SKILL.md`,
        content: buildSkillMarkdown(meta),
        kind: 'skill',
      })
    }
  }

  return artifacts
}

/**
 * Scaffold a progressive, zero-dependency Antigravity workspace configuration.
 * Defaults to safe dry-run preview unless `apply: true` is passed (and `dryRun` is not true).
 *
 * @param {string} [targetDir=process.cwd()]
 * @param {{
 *   stacks?: string,
 *   profile?: 'minimal' | 'standard' | 'full',
 *   teamSkillsPath?: string | null,
 *   excludeLocal?: boolean,
 *   dryRun?: boolean,
 *   apply?: boolean,
 *   force?: boolean,
 * }} [options]
 */
export function scaffoldAntigravityWorkspace(targetDir = process.cwd(), options = {}) {
  const absTarget = path.resolve(String(targetDir || process.cwd()))
  const realTarget = assertValidDirectory(absTarget)
  const profile = resolveProfile(options.profile)
  const teamSkillsPath = normalizeTeamSkillsPath(options.teamSkillsPath, {
    allowExternal: Boolean(options.allowExternalTeamSkills),
  })
  const force = Boolean(options.force)
  const excludeLocal = Boolean(options.excludeLocal)
  const dryRun = options.dryRun === true ? true : options.apply === true ? false : true

  const detectedStacks = detectStacks(realTarget)
  const resolvedStacks = parseStacks(options.stacks ?? 'auto', detectedStacks)
  const languageStacks = getActiveLanguageStacks(resolvedStacks)
  const artifacts = planArtifacts({ absTarget: realTarget, profile, resolvedStacks, teamSkillsPath })

  const warnings = []
  const files = []
  const summary = {
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    total: artifacts.length,
  }

  // Phase 1: preflight every artifact (symlink containment + ancestor writability) using realTarget.
  const planned = []
  for (const artifact of artifacts) {
    const fullPath = path.join(realTarget, artifact.relPath)
    const info = assertSafeTargetFile(fullPath, realTarget, artifact.relPath)
    const exists = info.kind === 'file' || info.kind === 'symlink_file'

    let action = 'create'
    let contentToWrite = artifact.content
    let reason = null

    if (exists) {
      const existingRaw = readFileSync(fullPath, 'utf8')
      const existingLf = normalizeLf(existingRaw)
      if (artifact.kind === 'ignore') {
        if (existingLf === artifact.content) {
          action = 'unchanged'
        } else if (!force) {
          action = 'skipped'
          reason = 'exists'
        } else {
          const merged = mergeManagedBlock(existingRaw, artifact.managedBlock, { force: true })
          if (merged.warning) warnings.push(merged.warning)
          if (!merged.changed) {
            action = 'unchanged'
          } else {
            action = 'update'
            contentToWrite = merged.content
          }
        }
      } else if (existingLf === artifact.content) {
        action = 'unchanged'
      } else if (!force) {
        action = 'skipped'
        reason = 'exists'
      } else {
        action = 'update'
      }
    }

    if ((action === 'create' || action === 'update') && !dryRun) {
      let cursor = path.dirname(fullPath)
      while (cursor !== path.dirname(cursor) && !existsSync(cursor)) {
        cursor = path.dirname(cursor)
      }
      accessSync(cursor, fsConstants.W_OK | fsConstants.X_OK)
      if (exists) {
        accessSync(fullPath, fsConstants.W_OK)
      }
    }

    planned.push({ artifact, fullPath, action, exists, contentToWrite, reason })
  }

  // Phase 2: apply writes with best-effort rollback on failure.
  const createdFiles = []
  const createdDirs = []
  try {
    for (const item of planned) {
      const { artifact, fullPath, action, exists, contentToWrite, reason } = item
      if ((action === 'create' || action === 'update') && !dryRun) {
        const dirsToMake = []
        let cursor = path.dirname(fullPath)
        while (!existsSync(cursor) && cursor !== path.dirname(cursor)) {
          dirsToMake.push(cursor)
          cursor = path.dirname(cursor)
        }
        for (let i = dirsToMake.length - 1; i >= 0; i -= 1) {
          mkdirSync(dirsToMake[i])
          createdDirs.push(dirsToMake[i])
        }
        writeFileSync(fullPath, contentToWrite, 'utf8')
        if (!exists) createdFiles.push(fullPath)
      }

      const bucket = action === 'create' ? 'created' : action === 'update' ? 'updated' : action
      summary[bucket] += 1

      const record = {
        path: artifact.relPath,
        kind: artifact.kind,
        action: dryRun && (action === 'create' || action === 'update') ? `would_${action}` : action,
        bytes: Buffer.byteLength(contentToWrite, 'utf8'),
        lines: contentToWrite.replace(/\n$/, '').split('\n').length,
      }
      if (reason) record.reason = reason
      files.push(record)
    }
  } catch (err) {
    for (let i = createdFiles.length - 1; i >= 0; i -= 1) {
      try { unlinkSync(createdFiles[i]) } catch { /* rollback */ }
    }
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      try { rmdirSync(createdDirs[i]) } catch { /* rollback */ }
    }
    throw err
  }

  let gitExclude = null
  if (excludeLocal) {
    const excludePath = resolveGitExcludePath(absTarget)
    if (!excludePath) {
      throw new Error(`Target directory is not a Git repository; cannot update .git/info/exclude: ${absTarget}`)
    }
    gitExclude = ensureGitExcludeEntry(excludePath, IGNORE_FILENAME, { dryRun })
  }

  return {
    schemaVersion: SCAFFOLD_SCHEMA_VERSION,
    ok: true,
    exitCode: 0,
    targetDir: absTarget,
    profile,
    dryRun,
    force,
    detectedStacks,
    stacks: resolvedStacks,
    languageStacks,
    teamSkillsPath,
    summary,
    files,
    gitExclude,
    warnings,
  }
}

export function formatScaffoldReport(report) {
  const mode = report.dryRun ? 'DRY-RUN' : 'APPLIED'
  const lines = [
    `antigravity-scaffold: ${mode} (profile=${report.profile}, stacks=${report.stacks.join(',')})`,
  ]
  for (const file of report.files || []) {
    const suffix = file.reason ? ` (${file.reason})` : ''
    lines.push(`  [${file.action}] ${file.path} (${file.lines}L / ${file.bytes}B)${suffix}`)
  }
  if (report.gitExclude) {
    lines.push(`  [git-exclude:${report.gitExclude.status}] ${report.gitExclude.entry}`)
  }
  for (const warning of report.warnings || []) {
    lines.push(`  [warn] ${warning}`)
  }
  const s = report.summary || { created: 0, updated: 0, unchanged: 0, skipped: 0 }
  lines.push(`summary: created=${s.created}, updated=${s.updated}, unchanged=${s.unchanged}, skipped=${s.skipped}`)
  return lines.join('\n')
}

function parseCliArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let stacks = 'auto'
  let profile = 'standard'
  let teamSkillsPath = null
  let excludeLocal = false
  let dryRunFlag = false
  let applyFlag = false
  let force = false
  let jsonMode = false
  let help = false

  const readValue = (idx, flag) => {
    const val = argv[idx + 1]
    if (val === undefined || val.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return val
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--stacks') {
      stacks = readValue(i, '--stacks')
      i += 1
    } else if (arg.startsWith('--stacks=')) {
      stacks = arg.slice('--stacks='.length)
    } else if (arg === '--profile') {
      profile = readValue(i, '--profile')
      i += 1
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length)
    } else if (arg === '--team-skills-path') {
      teamSkillsPath = readValue(i, '--team-skills-path')
      i += 1
    } else if (arg.startsWith('--team-skills-path=')) {
      teamSkillsPath = arg.slice('--team-skills-path='.length)
    } else if (arg === '--exclude-local') {
      excludeLocal = true
    } else if (arg === '--dry-run') {
      dryRunFlag = true
    } else if (arg === '--apply') {
      applyFlag = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else if (!targetSet) {
      targetDir = arg
      targetSet = true
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`)
    }
  }

  if (dryRunFlag && applyFlag) {
    throw new Error('Cannot combine --dry-run and --apply')
  }

  return {
    targetDir,
    stacks,
    profile,
    teamSkillsPath,
    excludeLocal,
    dryRun: dryRunFlag ? true : !applyFlag,
    apply: applyFlag && !dryRunFlag,
    force,
    jsonMode,
    help,
  }
}

function main() {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
    return
  }

  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/antigravity-scaffold.mjs [targetDir] [options]',
        '  --stacks <list>            auto | rust,dotnet,node,python,go,ai (default: auto)',
        '  --profile <name>           minimal | standard | full (default: standard)',
        '  --team-skills-path <path>  Add inherits entry to .agents/skills.json',
        '  --exclude-local            Register .antigravityignore in .git/info/exclude',
        '  --dry-run                  Safe preview mode (default)',
        '  --apply                    Write files to targetDir',
        '  --force                    Allow overwriting existing files (merges .antigravityignore)',
        '  --json                     Output machine-readable JSON',
      ].join('\n'),
    )
    return
  }

  try {
    const report = scaffoldAntigravityWorkspace(opts.targetDir, {
      stacks: opts.stacks,
      profile: opts.profile,
      teamSkillsPath: opts.teamSkillsPath,
      excludeLocal: opts.excludeLocal,
      dryRun: opts.dryRun,
      apply: opts.apply,
      force: opts.force,
    })
    if (opts.jsonMode) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      console.log(formatScaffoldReport(report))
    }
    process.exitCode = report.exitCode
  } catch (err) {
    if (opts.jsonMode) {
      process.stdout.write(`${JSON.stringify({ schemaVersion: SCAFFOLD_SCHEMA_VERSION, ok: false, exitCode: 1, error: err.message }, null, 2)}\n`)
    } else {
      console.error(err.message)
    }
    process.exitCode = 1
  }
}

function isDirectMain() {
  if (!process.argv[1]) return false
  try {
    const lhs = realpathSync(process.argv[1])
    const rhs = realpathSync(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? lhs.toLowerCase() === rhs.toLowerCase() : lhs === rhs
  } catch {
    return false
  }
}

if (isDirectMain()) {
  main()
}
