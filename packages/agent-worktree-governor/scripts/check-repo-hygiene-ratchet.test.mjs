import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildBaselineFromSnapshot,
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
