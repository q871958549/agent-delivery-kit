import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  DEFAULT_BASELINE_PATH,
  DEFAULT_RULE_POOL_CAPS,
  REPO_ROOT,
  buildTightenedBaseline,
  classifyAutoLoadedFile,
  evaluateBudget,
  measureAutoLoadedFiles,
  renderReportMarkdown,
  renderRulesHeadroom,
  runSelfTest,
  stripCrUtf8Bytes,
} from './check-agent-context-budget.mjs'

test('stripCrUtf8Bytes 跨 CRLF/LF 口径一致', () => {
  assert.equal(stripCrUtf8Bytes('你好\r\n世界\r\n'), stripCrUtf8Bytes('你好\n世界\n'))
})

test('classifyAutoLoadedFile 准确区分四类自动加载面', () => {
  assert.equal(classifyAutoLoadedFile('AGENTS.md'), 'root')
  assert.equal(classifyAutoLoadedFile('web-react/AGENTS.md'), 'root')
  assert.equal(classifyAutoLoadedFile('src/CLAUDE.md'), 'layer')
  assert.equal(classifyAutoLoadedFile('weapp-taro/CLAUDE.md'), 'layer')
  assert.equal(classifyAutoLoadedFile('src/AcmePlatform.Application/Recruitment/CLAUDE.md'), 'domain')
  assert.equal(classifyAutoLoadedFile('.claude/rules/frontend-crud.md'), 'rule')
  assert.equal(classifyAutoLoadedFile('docs/README.md'), null)
})

test('内置 6 组正反例自测全过', () => {
  assert.equal(runSelfTest(), 6)
})

test('buildTightenedBaseline 拒绝增涨并自动移除已达标条目', () => {
  const baseline = {
    schemaVersion: 1,
    caps: { root: 18432, layer: 16384, domain: 12288, rule: 10240 },
    grandfathered: {
      'src/CLAUDE.md': 30000,
      'src/AcmePlatform.Application/Out/CLAUDE.md': 16000,
    },
  }
  const tightened = buildTightenedBaseline(
    [
      { path: 'src/CLAUDE.md', category: 'layer', bytes: 20000 },
      { path: 'src/AcmePlatform.Application/Out/CLAUDE.md', category: 'domain', bytes: 11000 },
    ],
    baseline,
  )
  assert.deepEqual(tightened.grandfathered, { 'src/CLAUDE.md': 20000 })

  assert.throws(
    () =>
      buildTightenedBaseline(
        [{ path: 'src/CLAUDE.md', category: 'layer', bytes: 30001 }],
        baseline,
      ),
    /拒绝调高上限/,
  )
})

test('当前真实仓库通过预算棘轮并能输出靶单报告', () => {
  const baseline = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'))
  if (existsSync(path.join(REPO_ROOT, '.git'))) {
    const records = measureAutoLoadedFiles(REPO_ROOT)
    const result = evaluateBudget(records, baseline)
    assert.equal(result.ok, true, result.errors.join('\n'))
    assert.ok(result.fileCount >= 35)
    const md = renderReportMarkdown(result)
    assert.match(md, /Agent 自动加载上下文体积预算巡检/)
    assert.match(md, /存量超标文件/)
    assert.ok(result.rulePool.fileCount >= 10)
    const headroomMd = renderRulesHeadroom(result)
    assert.match(headroomMd, /规则池余量与自动沉淀水位/)
    return
  }

  // 脱离业务 Git 仓上下文（如零历史纯净 OSS 包）时，使用临时隔离 Git 仓自举校验。
  const tmpRepo = mkdtempSync(path.join(tmpdir(), 'agent-budget-repo-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmpRepo, stdio: 'ignore' })
    writeFileSync(path.join(tmpRepo, 'AGENTS.md'), '# Sample Repo\n', 'utf8')
    mkdirSync(path.join(tmpRepo, '.claude', 'rules'), { recursive: true })
    writeFileSync(path.join(tmpRepo, '.claude', 'rules', 'sample.md'), '# Sample Rule\n', 'utf8')
    execFileSync('git', ['add', 'AGENTS.md', '.claude/rules/sample.md'], { cwd: tmpRepo, stdio: 'ignore' })

    const records = measureAutoLoadedFiles(tmpRepo)
    const result = evaluateBudget(records, baseline)
    assert.equal(result.ok, true, result.errors.join('\n'))
    assert.equal(result.fileCount, 2)
    assert.equal(result.rulePool.fileCount, 1)
    assert.match(renderReportMarkdown(result), /Agent 自动加载上下文体积预算巡检/)
    assert.match(renderRulesHeadroom(result), /规则池余量与自动沉淀水位/)
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true })
  }
})

test('rulePool 全局文件数/总字节双硬顶拦截与 80%/95% 水位分级', () => {
  const base = {
    schemaVersion: 1,
    caps: { root: 18432, layer: 16384, domain: 12288, rule: 10240 },
    rulePool: { maxFiles: 5, maxTotalBytes: 30000, warnRatio: 0.8, criticalRatio: 0.95 },
    grandfathered: {},
  }

  // 1. 单文件 80% warn_80 与 95% critical_95 分级（全局池低于 80%）
  const resWarn = evaluateBudget(
    [
      { path: '.claude/rules/a.md', category: 'rule', bytes: 8300 },
      { path: '.claude/rules/b.md', category: 'rule', bytes: 9800 },
      { path: '.claude/rules/c.md', category: 'rule', bytes: 2000 },
    ],
    base,
  )
  assert.equal(resWarn.ok, true)
  const itemA = resWarn.rulePool.items.find((x) => x.path === '.claude/rules/a.md')
  const itemB = resWarn.rulePool.items.find((x) => x.path === '.claude/rules/b.md')
  const itemC = resWarn.rulePool.items.find((x) => x.path === '.claude/rules/c.md')
  assert.equal(itemA.status, 'warn_80')
  assert.equal(itemA.learnPolicy, 'zero_net_growth')
  assert.equal(itemB.status, 'critical_95')
  assert.equal(itemB.learnPolicy, 'must_compact_before_write')
  assert.equal(itemC.status, 'ok')
  assert.equal(itemC.learnPolicy, 'allow_compact_append')
  const jsonText = JSON.parse(renderRulesHeadroom(resWarn, { json: true }))
  assert.equal(jsonText.rulePool.fileCount, 3)

  // 2. 文件数超过 rulePool.maxFiles 阻断
  const resTooManyFiles = evaluateBudget(
    [
      { path: '.claude/rules/a.md', category: 'rule', bytes: 1000 },
      { path: '.claude/rules/b.md', category: 'rule', bytes: 1000 },
      { path: '.claude/rules/c.md', category: 'rule', bytes: 1000 },
      { path: '.claude/rules/d.md', category: 'rule', bytes: 1000 },
      { path: '.claude/rules/e.md', category: 'rule', bytes: 1000 },
      { path: '.claude/rules/f.md', category: 'rule', bytes: 1000 },
    ],
    base,
  )
  assert.equal(resTooManyFiles.ok, false)
  assert.ok(resTooManyFiles.errors.some((e) => e.includes('规则池文件数超限')))

  // 3. 总字节超过 rulePool.maxTotalBytes 阻断
  const resTooHeavy = evaluateBudget(
    [
      { path: '.claude/rules/a.md', category: 'rule', bytes: 9000 },
      { path: '.claude/rules/b.md', category: 'rule', bytes: 9000 },
      { path: '.claude/rules/c.md', category: 'rule', bytes: 9000 },
      { path: '.claude/rules/d.md', category: 'rule', bytes: 9000 },
    ],
    base,
  )
  assert.equal(resTooHeavy.ok, false)
  assert.ok(resTooHeavy.errors.some((e) => e.includes('规则池总字节超限')))
  assert.equal(DEFAULT_RULE_POOL_CAPS.maxFiles, 24)
})

test('totalBudget 全口径总字节硬顶拦截与 90% 预警水位', () => {
  const base = {
    schemaVersion: 1,
    caps: { root: 18432, layer: 12288, domain: 9216, rule: 8192 },
    totalBudget: { maxTotalBytes: 20000, warnRatio: 0.9 },
    grandfathered: {},
  }

  const okBelowWarn = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 10000 },
      { path: 'src/CLAUDE.md', category: 'layer', bytes: 5000 },
    ],
    base,
  )
  assert.equal(okBelowWarn.ok, true)
  assert.equal(okBelowWarn.warnings.length, 0)
  assert.equal(okBelowWarn.totalBudget.headroomBytes, 5000)

  const warnNearCap = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 12000 },
      { path: 'src/CLAUDE.md', category: 'layer', bytes: 6500 },
    ],
    base,
  )
  assert.equal(warnNearCap.ok, true)
  assert.ok(warnNearCap.warnings.some((w) => w.includes('全口径自动加载总字节接近硬顶')))

  const blockedOverCap = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 12000 },
      { path: 'src/CLAUDE.md', category: 'layer', bytes: 8001 },
    ],
    base,
  )
  assert.equal(blockedOverCap.ok, false)
  assert.ok(blockedOverCap.errors.some((e) => e.includes('全口径自动加载总字节超限')))
})
