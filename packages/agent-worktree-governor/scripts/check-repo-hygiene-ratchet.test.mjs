import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildBaselineFromSnapshot,
  collectRepoHygieneSnapshot,
  evaluateRepoHygiene,
  isAdhocRootDoc,
  isNonStandardTopScript,
  isRestrictedDocBinary,
} from './check-repo-hygiene-ratchet.mjs'

test('isAdhocRootDoc 准确拦截根目录一次性报告并放行正规蓝图与子目录归档', () => {
  assert.equal(isAdhocRootDoc('docs/architecture-review-2026-08-11.md'), true)
  assert.equal(isAdhocRootDoc('docs/postmortem-2026-10-21-alert-storm.md'), true)
  assert.equal(isAdhocRootDoc('docs/ui-audit-2026-11.md'), true)
  assert.equal(isAdhocRootDoc('docs/customs-ad01-release.md'), true)
  assert.equal(isAdhocRootDoc('docs/release-governance.md'), false)
  assert.equal(isAdhocRootDoc('docs/worktree-branch-governance.md'), false)
  assert.equal(isAdhocRootDoc('docs/full-lifecycle-governance-blueprint.md'), false)
  assert.equal(isAdhocRootDoc('docs/evolution-roadmap.md'), false)
  assert.equal(isAdhocRootDoc('docs/archive/2026-11/ui-audit-2026-11.md'), false)
  assert.equal(isAdhocRootDoc('docs/README.md'), false)
})

test('isRestrictedDocBinary 准确拦截 verification/screenshots 与超 300KB 图片', () => {
  assert.equal(isRestrictedDocBinary('docs/verification/pr123/home.png', 1024), true)
  assert.equal(isRestrictedDocBinary('docs/screenshots/ui.jpg', 1024), true)
  assert.equal(isRestrictedDocBinary('docs/diagram.png', 350 * 1024), true)
  assert.equal(isRestrictedDocBinary('docs/diagram.png', 50 * 1024), false)
  assert.equal(isRestrictedDocBinary('docs/business-landscape-overview.svg', 900 * 1024), false)
})

test('isNonStandardTopScript 允许子目录与规范前缀脚本，拦截无前缀散落脚本', () => {
  assert.equal(isNonStandardTopScript('scripts/check-repo-hygiene-ratchet.mjs'), false)
  assert.equal(isNonStandardTopScript('scripts/antigravity-lint.mjs'), false)
  assert.equal(isNonStandardTopScript('scripts/antigravity-ignore.test.mjs'), false)
  assert.equal(isNonStandardTopScript('scripts/workflow-lint.mjs'), false)
  assert.equal(isNonStandardTopScript('scripts/repo-hygiene-baseline.json'), false)
  assert.equal(isNonStandardTopScript('scripts/ci/helper.sh'), false)
  assert.equal(isNonStandardTopScript('scripts/tmp-oneoff-fix.mjs'), true)
  assert.equal(isNonStandardTopScript('scripts/my_random_tool.ps1'), true)
})

test('evaluateRepoHygiene 支持存量通过、新增拦截以及单调收窄提示', () => {
  const initialSnap = {
    docsRootCount: 10,
    adhocRootDocs: ['docs/old-audit-2026-08-01.md'],
    restrictedBinaries: ['docs/verification/old.png'],
    topScriptsCount: 5,
    nonStandardTopScripts: ['scripts/legacy_helper.ps1'],
  }
  const baseline = buildBaselineFromSnapshot(initialSnap)

  // 1. 存量完全匹配通过
  const passRes = evaluateRepoHygiene(initialSnap, baseline)
  assert.equal(passRes.ok, true)
  assert.equal(passRes.warnings.length, 0)

  // 2. 新增违规全部拦截
  const badRes = evaluateRepoHygiene(
    {
      ...initialSnap,
      adhocRootDocs: [...initialSnap.adhocRootDocs, 'docs/new-review-2026-11-27.md'],
      restrictedBinaries: [...initialSnap.restrictedBinaries, 'docs/verification/new.png'],
      nonStandardTopScripts: [...initialSnap.nonStandardTopScripts, 'scripts/adhoc_patch.ps1'],
    },
    baseline,
  )
  assert.equal(badRes.ok, false)
  assert.equal(badRes.errors.length, 3)

  // 3. 清理存量后单调收窄正常通过并提示收紧基线
  const shrunkRes = evaluateRepoHygiene(
    {
      docsRootCount: 9,
      adhocRootDocs: [],
      restrictedBinaries: [],
      topScriptsCount: 4,
      nonStandardTopScripts: [],
    },
    baseline,
  )
  assert.equal(shrunkRes.ok, true)
  assert.equal(shrunkRes.summary.shrunkCount, 3)
  assert.equal(shrunkRes.warnings.length, 1)
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hygiene launchers '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root })
  git('init', '-q')
  mkdirSync(join(root, 'scripts'))
  const file = name => join(root, 'scripts', name)
  return {
    file,
    write: (name, body = 'implementation') => writeFileSync(file(name), body),
    stage: () => git('add', '--force', '--', 'scripts'),
    check: () => collectRepoHygieneSnapshot(root),
  }
}

test('a session command requires a separate tracked test with the same stem', t => {
  const { write, stage, check } = fixture(t)
  write('session-resume.mjs')
  stage()
  write('session-resume.test.mjs')
  assert.deepEqual(check().nonStandardTopScripts, ['scripts/session-resume.mjs'])
  stage()
  assert.deepEqual(check().nonStandardTopScripts, [])
  assert.deepEqual(check().verifiedEntrypoints.map(item => item.kind), ['session', 'session'])
  write('session-notes.sh')
  write('session-misc.mjs')
  stage()
  assert.deepEqual(check().nonStandardTopScripts, ['scripts/session-misc.mjs', 'scripts/session-notes.sh'])
})

test('accept literal forwards across platforms without evaluating project code', t => {
  const { write, stage, check } = fixture(t)
  write('dev-run.sh')
  write('dev-run.ps1')
  write('check-example.mjs', "throw new Error('must not run')")
  write('old.sh', '#!/usr/bin/env bash\nexec bash "$(dirname -- "$0")/dev-run.sh" "$@"\n')
  write('old.ps1', "$ErrorActionPreference = 'Stop'\r\n& \"$PSScriptRoot/dev-run.ps1\" @args\r\n")
  write('example.mjs', "#!/usr/bin/env node\nexport * from './check-example.mjs'\n")
  write('example.test.mjs', "import './check-example.mjs';\n")
  stage()
  const snapshot = check()
  assert.deepEqual(snapshot.nonStandardTopScripts, [])
  assert.equal(snapshot.verifiedEntrypoints.length, 4)
  assert.equal(snapshot.verifiedEntrypoints[0].target, 'scripts/check-example.mjs')
  assert.equal(evaluateRepoHygiene(snapshot, {}).ok, true)
  write('example.mjs', "import './check-example.mjs'\nconsole.log('extra')\n")
  write('old.ps1', '& "$PSScriptRoot/dev-run.ps1" @args\n')
  write('old.sh', '#!/usr/bin/env bash\nexec bash "$(dirname -- "$0")/dev-run.sh"\n')
  assert.deepEqual(check().nonStandardTopScripts, ['scripts/example.mjs', 'scripts/old.ps1', 'scripts/old.sh'])
})

test('untracked, chained, missing and out-of-tree targets still fail the ratchet', t => {
  const { write, stage, check } = fixture(t)
  write('a.mjs', "import './check-new.mjs'\n")
  write('b.mjs', "import './a.mjs'\n")
  write('c.mjs', "import '../check-new.mjs'\n")
  write('d.mjs', "import './check-gone.mjs'\n")
  stage()
  write('check-new.mjs')
  assert.deepEqual(check().nonStandardTopScripts, ['scripts/a.mjs', 'scripts/b.mjs', 'scripts/c.mjs', 'scripts/d.mjs'])
  assert.equal(evaluateRepoHygiene(check(), {}).ok, false)
})

test('relative links must resolve directly to a tracked regular sibling of the same type',
  { skip: process.platform === 'win32' }, t => {
    const { file, write, stage, check } = fixture(t)
    write('measure-data.py')
    symlinkSync('measure-data.py', file('bench-data.py'))
    symlinkSync('measure-data.py', file('wrong.sh'))
    symlinkSync('../measure-data.py', file('external.py'))
    symlinkSync('measure-data.py', file('check-indirect.py'))
    symlinkSync('check-indirect.py', file('indirect.py'))
    stage()
    assert.deepEqual(check().nonStandardTopScripts, ['scripts/external.py', 'scripts/indirect.py', 'scripts/wrong.sh'])
    assert.deepEqual(check().verifiedEntrypoints, [
      { path: 'scripts/bench-data.py', kind: 'forwarder', target: 'scripts/measure-data.py' },
    ])
    rmSync(file('measure-data.py'))
    assert.ok(check().nonStandardTopScripts.includes('scripts/bench-data.py'))
  })
