import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  auditAntigravityIgnore,
  detectStacks,
  ensureGitExcludeEntry,
  IGNORE_FILENAME,
  inspectAntigravityIgnore,
  MANAGED_BEGIN,
  MANAGED_END,
  mergeManagedBlock,
  parseStacks,
  renderManagedBlock,
  resolveGitExcludePath,
  runAntigravityIgnore,
  VALID_STACKS,
} from './antigravity-ignore.mjs'

function makeTempDir(prefix = 'agy-ignore-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir })
  writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: dir })
}

test('detectStacks 识别 5 大单栈、混合栈且跳过重型目录', () => {
  const cases = [
    ['rust', 'Cargo.toml'],
    ['dotnet', 'App.sln'],
    ['dotnet', 'src/App.csproj'],
    ['node', 'package.json'],
    ['python', 'pyproject.toml'],
    ['python', 'requirements.txt'],
    ['go', 'go.mod'],
  ]

  for (const [expected, relPath] of cases) {
    const dir = makeTempDir()
    try {
      const full = path.join(dir, relPath)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, '', 'utf8')
      assert.deepEqual(detectStacks(dir), [expected], `应识别 ${relPath} -> ${expected}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const mixed = makeTempDir()
  try {
    writeFileSync(path.join(mixed, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8')
    mkdirSync(path.join(mixed, 'web'), { recursive: true })
    writeFileSync(path.join(mixed, 'web', 'package.json'), '{}', 'utf8')
    mkdirSync(path.join(mixed, 'services', 'api'), { recursive: true })
    writeFileSync(path.join(mixed, 'services', 'api', 'go.mod'), 'module demo\n', 'utf8')
    // 噪声目录中的标记文件必须被跳过。
    mkdirSync(path.join(mixed, 'node_modules', 'fake'), { recursive: true })
    writeFileSync(path.join(mixed, 'node_modules', 'fake', 'pyproject.toml'), '', 'utf8')
    mkdirSync(path.join(mixed, 'target', 'debug'), { recursive: true })
    writeFileSync(path.join(mixed, 'target', 'debug', 'App.csproj'), '', 'utf8')
    mkdirSync(path.join(mixed, '.venv', 'lib'), { recursive: true })
    writeFileSync(path.join(mixed, '.venv', 'lib', 'requirements.txt'), '', 'utf8')

    assert.deepEqual(detectStacks(mixed), ['rust', 'node', 'go'])
  } finally {
    rmSync(mixed, { recursive: true, force: true })
  }
})

test('parseStacks 支持 auto、手动组合并拒绝非法栈名', () => {
  assert.deepEqual(parseStacks('rust,node'), ['baseline', 'rust', 'node'])
  assert.deepEqual(parseStacks('auto,ai', ['go', 'node']), ['baseline', 'go', 'node', 'ai'])
  assert.deepEqual(parseStacks('node,baseline,node'), ['baseline', 'node'])
  assert.throws(
    () => parseStacks('java'),
    (err) => VALID_STACKS.every((s) => err.message.includes(s)),
  )
})

test('renderManagedBlock 输出严格 LF、通用受控标记且无私人标识', () => {
  const block = renderManagedBlock(['baseline', 'rust', 'node', 'python', 'go', 'ai'])
  assert.ok(!block.includes('\r'), '不得包含 CRLF/CR')
  assert.ok(block.startsWith(`${MANAGED_BEGIN}\n`))
  assert.ok(block.endsWith(`\n${MANAGED_END}`))
  assert.match(block, /AGENT-DELIVERY-ANTIGRAVITY-IGNORE/)
  assert.match(block, /# Managed by agent-delivery antigravity-ignore \| stacks:/)
  assert.match(block, /target\//)
  assert.match(block, /\*\*\/node_modules\//)
  assert.match(block, /\*\*\/\.venv\//)
  assert.match(block, /vendor\//)
  assert.match(block, /\*\.gguf/)
  assert.equal((block.match(/^# BEGIN /gm) || []).length, 1)
  assert.equal((block.match(/^# END /gm) || []).length, 1)
})

test('mergeManagedBlock 保留自定义条目、幂等且保护其他工具受控块', () => {
  const block = renderManagedBlock(['baseline', 'node'])
  const fresh = mergeManagedBlock(null, block)
  assert.equal(fresh.changed, true)
  assert.equal(fresh.content, `${block}\n`)

  const withUser = `# top note\nmy-custom-dir/\n\n${block}\n\n# bottom note\n*.local\n`
  const sameRun = mergeManagedBlock(withUser, block)
  assert.equal(sameRun.changed, false)
  assert.equal(sameRun.content, withUser)

  const crlfRun = mergeManagedBlock(withUser.replace(/\n/g, '\r\n'), block)
  assert.equal(crlfRun.changed, false)
  assert.ok(!crlfRun.content.includes('\r'))

  const updatedBlock = renderManagedBlock(['baseline', 'node', 'go'])
  const updated = mergeManagedBlock(withUser, updatedBlock)
  assert.equal(updated.changed, true)
  assert.match(updated.content, /# top note\nmy-custom-dir\//)
  assert.match(updated.content, /# bottom note\n\*\.local\n$/)
  assert.match(updated.content, /vendor\//)

  const foreign = '# BEGIN OTHER-TOOL-IGNORE\nforeign-cache/\n# END OTHER-TOOL-IGNORE\n'
  const mergedForeign = mergeManagedBlock(foreign, block)
  assert.equal(mergedForeign.foreignManagedBlock, true)
  assert.equal(mergedForeign.changed, true)
  assert.ok(mergedForeign.content.includes(foreign.trim()))
  assert.ok(mergedForeign.content.includes(MANAGED_BEGIN))

  const rerunForeign = mergeManagedBlock(mergedForeign.content, block)
  assert.equal(rerunForeign.foreignManagedBlock, true)
  assert.equal(rerunForeign.changed, false)

  // 半损坏标记默认 fail-closed，显式 force 才修复。
  const broken = `${MANAGED_BEGIN}\ncorrupt/\nuser-keep/\n`
  assert.throws(() => mergeManagedBlock(broken, block), /不完整或重复/)
  const repaired = mergeManagedBlock(broken, block, { force: true })
  assert.equal(repaired.repaired, true)
  assert.ok(repaired.content.includes('user-keep/'))
  assert.equal((repaired.content.match(new RegExp(MANAGED_BEGIN, 'g')) || []).length, 1)
  assert.equal((repaired.content.match(new RegExp(MANAGED_END, 'g')) || []).length, 1)
})

test('runAntigravityIgnore --dry-run 不落盘，--check 校验对齐与漂移返回 0/2，--audit 识别缺失高噪目录', () => {
  const dir = makeTempDir()
  try {
    writeFileSync(path.join(dir, 'package.json'), '{}', 'utf8')
    mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
    mkdirSync(path.join(dir, 'dist'), { recursive: true })

    const dry = runAntigravityIgnore({ targetDir: dir, dryRun: true })
    assert.equal(dry.exitCode, 0)
    assert.equal(dry.status, 'would_create')
    assert.equal(existsSync(path.join(dir, IGNORE_FILENAME)), false)

    const missingCheck = runAntigravityIgnore({ targetDir: dir, check: true })
    assert.equal(missingCheck.exitCode, 2)
    assert.equal(missingCheck.status, 'drifted')

    const auditMissing = auditAntigravityIgnore(dir)
    assert.equal(auditMissing.status, 'missing')
    assert.deepEqual(auditMissing.missingHighNoiseDirs, ['dist/', 'node_modules/'])

    const created = runAntigravityIgnore({ targetDir: dir })
    assert.equal(created.exitCode, 0)
    assert.equal(created.created, true)
    assert.equal(created.changed, true)

    const alignedCheck = runAntigravityIgnore({ targetDir: dir, check: true })
    assert.equal(alignedCheck.exitCode, 0)
    assert.equal(alignedCheck.status, 'aligned')

    const auditAligned = auditAntigravityIgnore(dir)
    assert.equal(auditAligned.status, 'aligned')
    assert.deepEqual(auditAligned.missingHighNoiseDirs, [])

    const second = runAntigravityIgnore({ targetDir: dir })
    assert.equal(second.changed, false)
    assert.equal(second.status, 'aligned')

    // 新增 Go 栈触发漂移。
    writeFileSync(path.join(dir, 'go.mod'), 'module example.invalid/demo\n', 'utf8')
    const driftedCheck = runAntigravityIgnore({ targetDir: dir, check: true })
    assert.equal(driftedCheck.exitCode, 2)
    assert.equal(driftedCheck.status, 'drifted')

    const inspected = inspectAntigravityIgnore(dir)
    assert.equal(inspected.status, 'drifted')
    assert.deepEqual(inspected.missingStacks, ['go'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--git-exclude 在普通 Git 仓与 linked Git worktree 中均幂等写入且不污染 .gitignore 与 git status', () => {
  const base = makeTempDir('agy-ignore-wt-')
  const mainRepo = path.join(base, 'main')
  const worktreeDir = path.join(base, 'wt-feature')
  mkdirSync(mainRepo, { recursive: true })
  try {
    initGitRepo(mainRepo)
    writeFileSync(path.join(mainRepo, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8')
    execFileSync('git', ['add', 'Cargo.toml'], { cwd: mainRepo })
    execFileSync('git', ['commit', '-q', '-m', 'feat: add cargo'], { cwd: mainRepo })

    const mainExclude = resolveGitExcludePath(mainRepo)
    assert.ok(mainExclude && mainExclude.endsWith(path.join('info', 'exclude')))

    const resMain = runAntigravityIgnore({ targetDir: mainRepo, gitExclude: true })
    assert.equal(resMain.gitExclude.status, 'added')
    assert.equal(existsSync(path.join(mainRepo, '.gitignore')), false)
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: mainRepo, encoding: 'utf8' }).trim(),
      '',
    )

    const resMainAgain = ensureGitExcludeEntry(mainExclude)
    assert.equal(resMainAgain.status, 'already_present')

    // 创建 linked Git worktree（其 .git 为文件而非目录）。
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat-wt', worktreeDir], { cwd: mainRepo })
    const wtExclude = resolveGitExcludePath(worktreeDir)
    assert.ok(wtExclude && existsSync(path.dirname(wtExclude)))

    // 清空 info/exclude 以验证 worktree 场景独立追加写入。
    writeFileSync(wtExclude, '', 'utf8')
    const checkBefore = runAntigravityIgnore({ targetDir: worktreeDir, gitExclude: true, check: true })
    assert.equal(checkBefore.exitCode, 2)

    const resWt = runAntigravityIgnore({ targetDir: worktreeDir, gitExclude: true })
    assert.equal(resWt.gitExclude.status, 'added')
    const excludeBody = readFileSync(wtExclude, 'utf8')
    assert.equal(excludeBody.trim(), IGNORE_FILENAME)
    assert.equal(existsSync(path.join(worktreeDir, '.gitignore')), false)
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: worktreeDir, encoding: 'utf8' }).trim(),
      '',
    )

    const checkAfter = runAntigravityIgnore({ targetDir: worktreeDir, gitExclude: true, check: true })
    assert.equal(checkAfter.exitCode, 0)
    assert.equal(checkAfter.gitExclude.status, 'already_present')
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: mainRepo, stdio: 'ignore' })
    } catch {
      // 忽略清理失败
    }
    rmSync(base, { recursive: true, force: true })
  }
})

test('Wave 11 安全回归：悬空/循环/越界符号链接拒绝、CRLF 保留与 GIT_DIR 隔离', () => {
  const base = makeTempDir()
  const repo = path.join(base, 'repo')
  const otherRepo = path.join(base, 'other')
  const outsideTarget = path.join(base, 'outside-ignore')
  try {
    mkdirSync(repo, { recursive: true })
    mkdirSync(otherRepo, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: otherRepo })

    // Dangling symlink pointing outside repo must NOT report missing/created or write outside.
    symlinkSync(outsideTarget, path.join(repo, IGNORE_FILENAME))
    assert.throws(() => inspectAntigravityIgnore(repo), /悬空符号链接/)
    assert.throws(() => runAntigravityIgnore({ targetDir: repo }), /悬空符号链接/)
    assert.equal(existsSync(outsideTarget), false)
    rmSync(path.join(repo, IGNORE_FILENAME))

    // Valid symlink escaping repo must be refused.
    writeFileSync(outsideTarget, '# outside\n', 'utf8')
    symlinkSync(outsideTarget, path.join(repo, IGNORE_FILENAME))
    assert.throws(() => inspectAntigravityIgnore(repo), /越界/)
    assert.throws(() => runAntigravityIgnore({ targetDir: repo }), /越界/)
    rmSync(path.join(repo, IGNORE_FILENAME))

    // Circular symlink must fail loudly instead of reporting missing.
    const loopDir = path.join(base, 'loop-dir')
    symlinkSync(loopDir, loopDir)
    assert.throws(() => runAntigravityIgnore({ targetDir: loopDir }), /符号链接循环/)
    symlinkSync(path.join(repo, IGNORE_FILENAME), path.join(repo, IGNORE_FILENAME))
    assert.throws(() => inspectAntigravityIgnore(repo), /循环符号链接/)
    rmSync(path.join(repo, IGNORE_FILENAME))

    // Inherited GIT_DIR must NOT hijack resolveGitExcludePath / ensureGitExcludeEntry.
    const prevGitDir = process.env.GIT_DIR
    const prevWorkTree = process.env.GIT_WORK_TREE
    try {
      process.env.GIT_DIR = path.join(otherRepo, '.git')
      process.env.GIT_WORK_TREE = otherRepo
      const res = runAntigravityIgnore({ targetDir: repo, gitExclude: true })
      assert.ok(res.gitExclude.path.startsWith(repo))
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = prevGitDir
      if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE
      else process.env.GIT_WORK_TREE = prevWorkTree
    }

    // ensureGitExcludeEntry preserves CRLF line endings when appending.
    const crlfExclude = path.join(base, 'crlf-exclude')
    writeFileSync(crlfExclude, '# header\r\n*.tmp\r\n', 'utf8')
    ensureGitExcludeEntry(crlfExclude, IGNORE_FILENAME)
    const afterExclude = readFileSync(crlfExclude, 'utf8')
    assert.equal(afterExclude, `# header\r\n*.tmp\r\n${IGNORE_FILENAME}\r\n`)

    // UTF-8 BOM on line 0 still inspects as aligned.
    const block = renderManagedBlock(['baseline'])
    writeFileSync(path.join(repo, IGNORE_FILENAME), `\uFEFF${block}\n`, 'utf8')
    assert.equal(inspectAntigravityIgnore(repo).status, 'aligned')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('深度嵌套混合 Monorepo 自动合并识别子栈（maxDepth = 3）、跳过噪声与符号链接循环并补齐高噪模式', () => {
  const base = makeTempDir('agy-ignore-mono-')
  const mono = path.join(base, 'monorepo')
  const externalGo = path.join(base, 'external-go')
  try {
    mkdirSync(path.join(mono, 'web'), { recursive: true })
    writeFileSync(path.join(mono, 'web', 'package.json'), '{}', 'utf8')
    mkdirSync(path.join(mono, 'src', 'Api'), { recursive: true })
    writeFileSync(path.join(mono, 'src', 'Api', 'Api.csproj'), '<Project />', 'utf8')
    mkdirSync(path.join(mono, 'crates', 'core'), { recursive: true })
    writeFileSync(path.join(mono, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\n', 'utf8')
    mkdirSync(path.join(mono, 'packages', 'ml', 'worker'), { recursive: true })
    writeFileSync(path.join(mono, 'packages', 'ml', 'worker', 'pyproject.toml'), '', 'utf8')

    // 超过默认 maxDepth = 3 的标记目录应被截断。
    mkdirSync(path.join(mono, 'a', 'b', 'c', 'd'), { recursive: true })
    writeFileSync(path.join(mono, 'a', 'b', 'c', 'd', 'go.mod'), 'module too.deep\n', 'utf8')

    // 所有要求跳过的重型目录（根目录及子目录）中的标记文件均应被忽略。
    const skippedCases = [
      ['.git', 'hooks', 'go.mod'],
      ['node_modules', 'pkg', 'go.mod'],
      ['target', 'debug', 'go.mod'],
      ['bin', 'Debug', 'go.mod'],
      ['obj', 'Debug', 'go.mod'],
      ['dist', 'bundle', 'go.mod'],
      ['.venv', 'lib', 'go.mod'],
      ['apps', 'target-linux', 'go.mod'],
    ]
    for (const parts of skippedCases) {
      const full = path.join(mono, ...parts)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, 'module ignored\n', 'utf8')
    }

    // 符号链接目录（含指向外部有效栈与循环/ELOOP）必须安全跳过。
    mkdirSync(externalGo, { recursive: true })
    writeFileSync(path.join(externalGo, 'go.mod'), 'module external\n', 'utf8')
    symlinkSync(externalGo, path.join(mono, 'linked-go'))
    symlinkSync(path.join(mono, 'loop-self'), path.join(mono, 'loop-self'))
    mkdirSync(path.join(mono, 'nested'), { recursive: true })
    symlinkSync(mono, path.join(mono, 'nested', 'loop-parent'))

    assert.deepEqual(detectStacks(mono), ['rust', 'dotnet', 'node', 'python'])
    assert.deepEqual(detectStacks(mono, { maxDepth: 0 }), [])
    assert.deepEqual(detectStacks(mono, { maxDepth: 4 }), ['rust', 'dotnet', 'node', 'python', 'go'])

    // 嵌套高噪产物目录在 audit 与生成结果中均应被识别和覆盖。
    mkdirSync(path.join(mono, 'web', '.next'), { recursive: true })
    mkdirSync(path.join(mono, 'src', 'Api', 'TestResults'), { recursive: true })
    mkdirSync(path.join(mono, 'crates', 'core', 'target'), { recursive: true })

    const expectedHighNoiseDirs = [
      '.venv/',
      'apps/target-linux/',
      'bin/',
      'crates/core/target/',
      'dist/',
      'node_modules/',
      'obj/',
      'packages/',
      'src/Api/TestResults/',
      'target/',
      'web/.next/',
    ]
    const auditBefore = auditAntigravityIgnore(mono)
    assert.deepEqual(auditBefore.missingHighNoiseDirs, expectedHighNoiseDirs)

    const generated = runAntigravityIgnore({ targetDir: mono })
    assert.equal(generated.exitCode, 0)
    assert.deepEqual(generated.stacks, ['baseline', 'rust', 'dotnet', 'node', 'python'])
    assert.match(generated.block, /\*\*\/\.next\//)
    assert.match(generated.block, /\*\*\/\*\.js\.map/)
    assert.match(generated.block, /\*\*\/TestResults\//)
    assert.match(generated.block, /\*\*\/target\//)
    assert.equal((generated.block.match(/^\*\*\/dist\/$/gm) || []).length, 1, '重复高噪模式应自动去重')

    const auditAfter = auditAntigravityIgnore(mono)
    assert.equal(auditAfter.status, 'aligned')
    assert.deepEqual(auditAfter.missingHighNoiseDirs, [])
    assert.deepEqual(auditAfter.coveredHighNoiseDirs, expectedHighNoiseDirs)

    const checkRes = runAntigravityIgnore({ targetDir: mono, check: true })
    assert.equal(checkRes.exitCode, 0)
    assert.equal(checkRes.status, 'aligned')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('detectStacks 对深层 ELOOP 符号链接链安全跳过且不影响同级子栈识别', () => {
  const base = makeTempDir('agy-ignore-eloop-')
  try {
    mkdirSync(path.join(base, 'web'), { recursive: true })
    writeFileSync(path.join(base, 'web', 'package.json'), '{}', 'utf8')
    const linkA = path.join(base, 'eloop-a')
    const linkB = path.join(base, 'eloop-b')
    symlinkSync(linkB, linkA)
    symlinkSync(linkA, linkB)
    assert.deepEqual(detectStacks(base), ['node'])
    assert.deepEqual(auditAntigravityIgnore(base).missingHighNoiseDirs, [])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
