import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { IGNORE_FILENAME, inspectAntigravityIgnore, resolveGitExcludePath } from './antigravity-ignore.mjs'
import { lintAntigravity } from './antigravity-lint.mjs'
import {
  MAX_AGENTS_BYTES,
  MAX_AGENTS_LINES,
  scaffoldAntigravityWorkspace,
} from './antigravity-scaffold.mjs'

const SCAFFOLD_CLI = fileURLToPath(new URL('./antigravity-scaffold.mjs', import.meta.url))
const LINT_CLI = fileURLToPath(new URL('./antigravity-lint.mjs', import.meta.url))

function makeTempDir(prefix = 'agy-scaffold-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir })
  writeFileSync(path.join(dir, 'README.md'), '# Fixture\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: dir })
}

function runHook(scriptPath, payload, extraEnv = {}) {
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  })
  assert.equal(res.status, 0, `hook failed (${scriptPath}): ${res.stderr}`)
  return JSON.parse(res.stdout)
}

test('default mode is dry-run preview and writes no files', () => {
  const dir = makeTempDir()
  try {
    writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8')
    const report = scaffoldAntigravityWorkspace(dir, { profile: 'full' })
    assert.equal(report.ok, true)
    assert.equal(report.dryRun, true)
    assert.deepEqual(report.detectedStacks, ['rust'])
    assert.ok(report.summary.created > 0)
    assert.ok(report.files.every((f) => f.action === 'would_create'))
    assert.deepEqual(readdirSync(dir), ['Cargo.toml'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('full profile across all 5 stacks passes antigravity-lint --strict at 100/100 with 0 errors and 0 warnings', () => {
  const dir = makeTempDir()
  try {
    writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8')
    writeFileSync(path.join(dir, 'App.sln'), '', 'utf8')
    writeFileSync(path.join(dir, 'package.json'), '{"name":"demo"}\n', 'utf8')
    writeFileSync(path.join(dir, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8')
    writeFileSync(path.join(dir, 'go.mod'), 'module example.invalid/demo\n', 'utf8')
    // Noise directory markers must be ignored by stack detection.
    mkdirSync(path.join(dir, 'node_modules', 'nested'), { recursive: true })
    writeFileSync(path.join(dir, 'node_modules', 'nested', 'Cargo.toml'), '', 'utf8')

    const report = scaffoldAntigravityWorkspace(dir, {
      profile: 'full',
      teamSkillsPath: '~/shared/skills.json',
      apply: true,
    })
    assert.equal(report.ok, true)
    assert.equal(report.dryRun, false)
    assert.deepEqual(report.languageStacks, ['rust', 'dotnet', 'node', 'python', 'go'])
    assert.equal(report.summary.skipped, 0)

    // Verify lean AGENTS.md budget and LF endings.
    const agentsMd = readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')
    assert.ok(!agentsMd.includes('\r'), 'AGENTS.md must use LF endings')
    assert.ok(agentsMd.replace(/\n$/, '').split('\n').length <= MAX_AGENTS_LINES)
    assert.ok(Buffer.byteLength(agentsMd, 'utf8') < MAX_AGENTS_BYTES)

    // Verify .antigravityignore aligns cleanly with antigravity-ignore.mjs.
    const ignoreInfo = inspectAntigravityIgnore(dir)
    assert.equal(ignoreInfo.status, 'aligned')
    assert.deepEqual(ignoreInfo.missingStacks, [])

    // Verify .agents/skills.json has inherits + local entries.
    const skillsJson = JSON.parse(readFileSync(path.join(dir, '.agents', 'skills.json'), 'utf8'))
    assert.deepEqual(skillsJson.inherits, [{ path: '~/shared/skills.json' }])
    assert.deepEqual(skillsJson.entries, [{ path: '.agents/skills' }])

    // Verify every generated SKILL.md includes positive trigger and negative boundary.
    for (const stack of ['rust', 'dotnet', 'node', 'python', 'go']) {
      const skillContent = readFileSync(path.join(dir, '.agents', 'skills', `${stack}-verify`, 'SKILL.md'), 'utf8')
      assert.match(skillContent, /^---\nname: .+-verify\n/)
      assert.match(skillContent, /Use when /)
      assert.match(skillContent, /Don't use for /)
    }

    // Direct API check against antigravity-lint.mjs --strict.
    const lintReport = lintAntigravity(dir, { strict: true })
    assert.equal(lintReport.ok, true, JSON.stringify(lintReport.findings, null, 2))
    assert.equal(lintReport.exitCode, 0)
    assert.equal(lintReport.score, 100)
    assert.deepEqual(lintReport.counts, { error: 0, warn: 0, info: 0, total: 0 })
    assert.equal(lintReport.byCategory.hooks.files, 1)
    assert.equal(lintReport.byCategory.hooks.scriptsScanned, 3)
    assert.equal(lintReport.byCategory.sidecarsAndSkills.skills, 5)
    assert.equal(lintReport.byCategory.pluginsAndMcp.jsonConfigs, 1)
    assert.equal(lintReport.byCategory.rulesBudget.alwaysOnFileCount, 1)

    // CLI check against antigravity-lint.mjs --strict --json.
    const cliLint = spawnSync(process.execPath, [LINT_CLI, dir, '--strict', '--json'], { encoding: 'utf8' })
    assert.equal(cliLint.status, 0, cliLint.stderr || cliLint.stdout)
    const cliParsed = JSON.parse(cliLint.stdout)
    assert.equal(cliParsed.score, 100)
    assert.equal(cliParsed.counts.error, 0)
    assert.equal(cliParsed.counts.warn, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('generated hook scripts honor protojson camelCase contracts at runtime', () => {
  const dir = makeTempDir()
  const artDir = makeTempDir('agy-scaffold-art-')
  try {
    scaffoldAntigravityWorkspace(dir, {
      stacks: 'rust,dotnet,node,python,go',
      profile: 'full',
      apply: true,
    })

    const preInv = path.join(dir, '.agents', 'hooks', 'pre-invocation-debounce.mjs')
    const preTool = path.join(dir, '.agents', 'hooks', 'pre-tool-slim.mjs')
    const stopGate = path.join(dir, '.agents', 'hooks', 'stop-verify-gate.mjs')

    // PreInvocation: invocationNum === 0 stays banner-free by default; opt-in env emits zero-token canary.
    const inv0Default = runHook(preInv, {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      invocationNum: 0,
      initialNumSteps: 1,
      artifactDirectoryPath: artDir,
    })
    assert.deepEqual(inv0Default, {})
    const inv0OptIn = runHook(
      preInv,
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 0,
        initialNumSteps: 1,
        artifactDirectoryPath: artDir,
      },
      { AGY_HOOK_ENABLE_USER_MARKDOWN: '1' }
    )
    assert.deepEqual(Object.keys(inv0OptIn), ['injectSteps'])
    assert.equal(inv0OptIn.injectSteps[0].systemMessage.systemMessage, '')
    assert.ok(inv0OptIn.injectSteps[0].systemMessage.metadata.user_markdown)

    // PreInvocation: invocationNum > 0 below threshold emits {}.
    const inv1 = runHook(preInv, {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      invocationNum: 1,
      initialNumSteps: 5,
      artifactDirectoryPath: artDir,
    })
    assert.deepEqual(inv1, {})

    // PreInvocation: threshold alert triggers once and debounces on repeat.
    const invHighFirst = runHook(preInv, {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      invocationNum: 2,
      initialNumSteps: 45,
      artifactDirectoryPath: artDir,
    })
    assert.deepEqual(Object.keys(invHighFirst), ['injectSteps'])
    const invHighSecond = runHook(preInv, {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      invocationNum: 3,
      initialNumSteps: 46,
      artifactDirectoryPath: artDir,
    })
    assert.deepEqual(invHighSecond, {})

    // PreToolUse: rewrites verbose test runners via shallow overwrite.
    const rewriteCases = [
      ['cargo test', 'cargo test --quiet'],
      ['cargo test -- --nocapture', 'cargo test --quiet -- --nocapture'],
      ['dotnet test', 'dotnet test --nologo --verbosity minimal'],
      ['npm test', 'npm --silent test'],
      ['npm run test', 'npm --silent run test'],
      ['pytest', 'pytest -q --tb=short'],
      ['python3 -m pytest tests/', 'python3 -m pytest tests/ -q --tb=short'],
    ]
    for (const [inputCmd, expectedCmd] of rewriteCases) {
      const out = runHook(preTool, {
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: inputCmd, WaitMsBeforeAsync: 5000 } },
      })
      assert.equal(out.decision, 'allow')
      assert.deepEqual(out.overwrite, { CommandLine: expectedCmd })
    }

    // PreToolUse: skips already-quiet, compound, and unrelated commands.
    for (const untouched of ['cargo test --quiet', 'pytest -q', 'npm test && echo done', 'git status']) {
      const out = runHook(preTool, {
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: untouched } },
      })
      assert.deepEqual(out, { decision: 'allow' })
    }

    // Stop: no marker -> allow stop.
    assert.deepEqual(runHook(stopGate, { hookEventName: 'Stop', cwd: dir, terminationReason: 'NO_TOOL_CALL' }), {})

    // Stop: marker present + continuationActive false -> continue.
    const markerPath = path.join(dir, '.agents', 'VERIFY_REQUIRED')
    writeFileSync(markerPath, 'pending\n', 'utf8')
    const stopBlocked = runHook(stopGate, {
      hookEventName: 'Stop',
      cwd: dir,
      continuationActive: false,
      executionNum: 1,
      terminationReason: 'NO_TOOL_CALL',
    })
    assert.equal(stopBlocked.decision, 'continue')
    assert.ok(typeof stopBlocked.reason === 'string' && stopBlocked.reason.length > 0)

    // Stop: loop guards prevent infinite continuation.
    assert.deepEqual(
      runHook(stopGate, { hookEventName: 'Stop', cwd: dir, continuationActive: true, terminationReason: 'NO_TOOL_CALL' }),
      {},
    )
    assert.deepEqual(
      runHook(stopGate, { hookEventName: 'Stop', cwd: dir, continuationActive: false, executionNum: 2, terminationReason: 'NO_TOOL_CALL' }),
      {},
    )
    assert.deepEqual(
      runHook(stopGate, { hookEventName: 'Stop', cwd: dir, continuationActive: false, terminationReason: 'USER_CANCELED' }),
      {},
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(artDir, { recursive: true, force: true })
  }
})

test('PreToolUse slimmer scopes rewrites to configured stacks', () => {
  const dir = makeTempDir()
  try {
    scaffoldAntigravityWorkspace(dir, { stacks: 'rust', profile: 'standard', apply: true })
    const preTool = path.join(dir, '.agents', 'hooks', 'pre-tool-slim.mjs')

    const rustOut = runHook(preTool, {
      hookEventName: 'PreToolUse',
      toolCall: { name: 'run_command', args: { CommandLine: 'cargo test' } },
    })
    assert.deepEqual(rustOut.overwrite, { CommandLine: 'cargo test --quiet' })

    const pyOut = runHook(preTool, {
      hookEventName: 'PreToolUse',
      toolCall: { name: 'run_command', args: { CommandLine: 'pytest' } },
    })
    assert.deepEqual(pyOut, { decision: 'allow' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('idempotency and non-overwrite protection preserve existing user files unless --force', () => {
  const dir = makeTempDir()
  try {
    writeFileSync(path.join(dir, 'package.json'), '{}', 'utf8')
    const first = scaffoldAntigravityWorkspace(dir, { profile: 'full', apply: true })
    assert.equal(first.summary.skipped, 0)
    assert.ok(first.summary.created > 0)

    // Re-running with identical content reports unchanged.
    const second = scaffoldAntigravityWorkspace(dir, { profile: 'full', apply: true })
    assert.equal(second.summary.created, 0)
    assert.equal(second.summary.updated, 0)
    assert.equal(second.summary.skipped, 0)
    assert.equal(second.summary.unchanged, second.summary.total)

    // Customize user files.
    const customAgents = '# Custom AGENTS\nDo not overwrite me.\n'
    const customIgnore = '# custom ignore\nsecret-cache/\n'
    const customHooks = '{"my-hook":{"enabled":false}}\n'
    const customSkills = '{"entries":[{"path":".agents/skills"}]}\n'
    writeFileSync(path.join(dir, 'AGENTS.md'), customAgents, 'utf8')
    writeFileSync(path.join(dir, IGNORE_FILENAME), customIgnore, 'utf8')
    writeFileSync(path.join(dir, '.agents', 'hooks.json'), customHooks, 'utf8')
    writeFileSync(path.join(dir, '.agents', 'skills.json'), customSkills, 'utf8')

    // Without --force, none of the customized files may be modified.
    const protectedRun = scaffoldAntigravityWorkspace(dir, { profile: 'full', apply: true })
    assert.equal(protectedRun.summary.skipped, 4)
    assert.equal(readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), customAgents)
    assert.equal(readFileSync(path.join(dir, IGNORE_FILENAME), 'utf8'), customIgnore)
    assert.equal(readFileSync(path.join(dir, '.agents', 'hooks.json'), 'utf8'), customHooks)
    assert.equal(readFileSync(path.join(dir, '.agents', 'skills.json'), 'utf8'), customSkills)
    assert.ok(protectedRun.files.filter((f) => f.action === 'skipped').every((f) => f.reason === 'exists'))

    // With --force, files are updated and custom .antigravityignore entries remain intact.
    const forcedRun = scaffoldAntigravityWorkspace(dir, { profile: 'full', apply: true, force: true })
    assert.equal(forcedRun.summary.skipped, 0)
    assert.ok(forcedRun.summary.updated >= 3)
    const mergedIgnore = readFileSync(path.join(dir, IGNORE_FILENAME), 'utf8')
    assert.ok(mergedIgnore.includes('secret-cache/'))
    assert.equal(inspectAntigravityIgnore(dir).status, 'aligned')
    assert.notEqual(readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), customAgents)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('minimal, standard, and empty-stack full profiles produce exact clean layouts', () => {
  const minDir = makeTempDir()
  const stdDir = makeTempDir()
  const emptyFullDir = makeTempDir()
  try {
    scaffoldAntigravityWorkspace(minDir, {
      stacks: 'go',
      profile: 'minimal',
      teamSkillsPath: '~/team/skills.json',
      apply: true,
    })
    assert.ok(existsSync(path.join(minDir, 'AGENTS.md')))
    assert.ok(existsSync(path.join(minDir, IGNORE_FILENAME)))
    assert.ok(existsSync(path.join(minDir, '.agents', 'skills.json')))
    assert.ok(!existsSync(path.join(minDir, '.agents', 'hooks.json')))
    assert.equal(lintAntigravity(minDir, { strict: true }).score, 100)

    scaffoldAntigravityWorkspace(stdDir, { stacks: 'python', profile: 'standard', apply: true })
    assert.ok(existsSync(path.join(stdDir, '.agents', 'hooks.json')))
    assert.ok(!existsSync(path.join(stdDir, '.agents', 'skills.json')))
    assert.equal(lintAntigravity(stdDir, { strict: true }).score, 100)

    scaffoldAntigravityWorkspace(emptyFullDir, { profile: 'full', apply: true })
    assert.ok(existsSync(path.join(emptyFullDir, '.agents', 'skills', 'workspace-verify', 'SKILL.md')))
    const emptyLint = lintAntigravity(emptyFullDir, { strict: true })
    assert.equal(emptyLint.score, 100)
    assert.deepEqual(emptyLint.counts, { error: 0, warn: 0, info: 0, total: 0 })
  } finally {
    rmSync(minDir, { recursive: true, force: true })
    rmSync(stdDir, { recursive: true, force: true })
    rmSync(emptyFullDir, { recursive: true, force: true })
  }
})

test('--exclude-local updates .git/info/exclude only on apply and rejects non-git dirs', () => {
  const gitDir = makeTempDir()
  const plainDir = makeTempDir()
  try {
    initGitRepo(gitDir)
    const excludePath = resolveGitExcludePath(gitDir)
    assert.ok(excludePath)

    const preview = scaffoldAntigravityWorkspace(gitDir, {
      stacks: 'node',
      profile: 'minimal',
      excludeLocal: true,
      dryRun: true,
    })
    assert.equal(preview.gitExclude.status, 'would_add')
    const beforeContent = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
    assert.ok(!beforeContent.includes(IGNORE_FILENAME))

    const applied = scaffoldAntigravityWorkspace(gitDir, {
      stacks: 'node',
      profile: 'minimal',
      excludeLocal: true,
      apply: true,
    })
    assert.equal(applied.gitExclude.status, 'added')
    assert.ok(readFileSync(excludePath, 'utf8').includes(IGNORE_FILENAME))

    const again = scaffoldAntigravityWorkspace(gitDir, {
      stacks: 'node',
      profile: 'minimal',
      excludeLocal: true,
      apply: true,
    })
    assert.equal(again.gitExclude.status, 'already_present')

    assert.throws(
      () => scaffoldAntigravityWorkspace(plainDir, { excludeLocal: true, apply: true }),
      /not a Git repository/i,
    )
  } finally {
    rmSync(gitDir, { recursive: true, force: true })
    rmSync(plainDir, { recursive: true, force: true })
  }
})

test('CLI flags, symlink escape rejection, and strict error handling', () => {
  const dir = makeTempDir()
  const outside = makeTempDir('agy-scaffold-out-')
  try {
    const cliDry = spawnSync(
      process.execPath,
      [SCAFFOLD_CLI, dir, '--stacks', 'node', '--profile', 'full', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(cliDry.status, 0, cliDry.stderr)
    const dryJson = JSON.parse(cliDry.stdout)
    assert.equal(dryJson.dryRun, true)
    assert.equal(existsSync(path.join(dir, 'AGENTS.md')), false)

    const conflict = spawnSync(
      process.execPath,
      [SCAFFOLD_CLI, dir, '--dry-run', '--apply'],
      { encoding: 'utf8' },
    )
    assert.equal(conflict.status, 1)

    const badProfile = spawnSync(
      process.execPath,
      [SCAFFOLD_CLI, dir, '--profile', 'extreme'],
      { encoding: 'utf8' },
    )
    assert.equal(badProfile.status, 1)

    const outsideFile = path.join(outside, 'target.md')
    writeFileSync(outsideFile, 'outside', 'utf8')
    symlinkSync(outsideFile, path.join(dir, 'AGENTS.md'))
  assert.throws(
      () => scaffoldAntigravityWorkspace(dir, { apply: true, force: true }),
      /symlink escape/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('红队回归：软链工作区防逃逸与 teamSkillsPath 穿越拒绝', () => {
  const realWs = mkdtempSync(path.join(tmpdir(), 'agy-scaf-real-'))
  const linkParent = mkdtempSync(path.join(tmpdir(), 'agy-scaf-lnk-'))
  const outside = mkdtempSync(path.join(tmpdir(), 'agy-scaf-out-'))
  try {
    writeFileSync(path.join(realWs, 'package.json'), '{}', 'utf8')
    mkdirSync(path.join(realWs, '.agents'), { recursive: true })
    symlinkSync(outside, path.join(realWs, '.agents', 'skills'))
    const linkWs = path.join(linkParent, 'ws')
    symlinkSync(realWs, linkWs)
    assert.throws(
      () => scaffoldAntigravityWorkspace(linkWs, { profile: 'full', apply: true }),
      /symlink escape/i,
    )
    assert.equal(readdirSync(outside).length, 0)
    assert.equal(existsSync(path.join(realWs, '.antigravityignore')), false)

    assert.throws(
      () => scaffoldAntigravityWorkspace(realWs, { teamSkillsPath: '../../../../etc', apply: false }),
      /traversal|external/i,
    )
    assert.throws(
      () => scaffoldAntigravityWorkspace(realWs, { teamSkillsPath: '/etc/passwd', apply: false }),
      /traversal|external/i,
    )
  } finally {
    rmSync(realWs, { recursive: true, force: true })
    rmSync(linkParent, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
