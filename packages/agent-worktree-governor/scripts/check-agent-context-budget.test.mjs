import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  DEFAULT_ANTIGRAVITY_CAPS,
  DEFAULT_BASELINE_PATH,
  DEFAULT_RULE_POOL_CAPS,
  REPO_ROOT,
  auditAntigravityRulesBudget,
  buildTightenedBaseline,
  classifyAntigravityFile,
  classifyAutoLoadedFile,
  estimateTokens,
  evaluateAntigravityBudget,
  evaluateBudget,
  expandSafeIncludes,
  listTrackedAntigravityFiles,
  measureAntigravityFiles,
  measureAutoLoadedFiles,
  parseRuleTrigger,
  renderAntigravityReportMarkdown,
  renderReportMarkdown,
  renderRulesHeadroom,
  runSelfTest,
  stripCrUtf8Bytes,
  validateAntigravityManifest,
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

test('Antigravity 文件分类与 trigger frontmatter 解析', () => {
  assert.equal(classifyAntigravityFile('GEMINI.md'), 'rule_always_on')
  assert.equal(classifyAntigravityFile('packages/app/GEMINI.md'), 'rule_always_on')
  assert.equal(classifyAntigravityFile('AGENTS.md'), 'rule_always_on')
  assert.equal(classifyAntigravityFile('services/api/AGENTS.md'), 'rule_always_on')
  assert.equal(classifyAntigravityFile('.agents/rules/core.md'), 'rule_scoped')
  assert.equal(classifyAntigravityFile('.agents/rules/nested/domain.md'), 'rule_scoped')
  assert.equal(classifyAntigravityFile('.agents/skills.json'), 'manifest')
  assert.equal(classifyAntigravityFile('.agents/plugins.json'), 'manifest')
  assert.equal(classifyAntigravityFile('docs/README.md'), null)
  assert.equal(classifyAntigravityFile('.claude/rules/legacy.md'), null)

  assert.equal(parseRuleTrigger('# No frontmatter\nAlways on'), 'always_on')
  assert.equal(parseRuleTrigger('---\ntrigger: always_on\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('---\ntrigger: "model_decision"\n---\nbody'), 'model_decision')
  assert.equal(parseRuleTrigger("---\ntrigger: 'GLOB'\n---\nbody"), 'glob')
  assert.equal(parseRuleTrigger('---\ntrigger: manual\n---\nbody'), 'manual')
  assert.equal(parseRuleTrigger('---\ndescription: no trigger key\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('\uFEFF---\ntrigger: glob # comment\n---\nbody'), 'glob')
})

test('Antigravity @[label](path) 展开超 24,000 B 硬阻断，循环引用与越界路径安全告警', () => {
  const tmpRepo = mkdtempSync(path.join(tmpdir(), 'agy-include-test-'))
  try {
    mkdirSync(path.join(tmpRepo, '.agents', 'rules'), { recursive: true })
    mkdirSync(path.join(tmpRepo, 'docs'), { recursive: true })
    writeFileSync(path.join(tmpRepo, 'docs', 'large.md'), 'a'.repeat(24001), 'utf8')
    writeFileSync(
      path.join(tmpRepo, 'GEMINI.md'),
      '# Entry\n@[large](docs/large.md)\n[web](https://example.com)\n@[mail](mailto:demo@example.invalid)\n@[abs](/opt/shared/rule.md)\n',
      'utf8',
    )
    writeFileSync(path.join(tmpRepo, '.agents', 'rules', 'a.md'), '@[b](b.md)\n', 'utf8')
    writeFileSync(path.join(tmpRepo, '.agents', 'rules', 'b.md'), '@[a](a.md)\n', 'utf8')
    writeFileSync(path.join(tmpRepo, '.agents', 'rules', 'escape.md'), '@[out](../../../etc/hosts)\n@[miss](no-such.md)\n', 'utf8')

    const expanded = expandSafeIncludes(readFileSync(path.join(tmpRepo, 'GEMINI.md'), 'utf8'), 'GEMINI.md', tmpRepo)
    assert.ok(expanded.rawBytes < DEFAULT_ANTIGRAVITY_CAPS.fileHardCapBytes)
    assert.ok(expanded.effectiveBytes > DEFAULT_ANTIGRAVITY_CAPS.fileHardCapBytes)
    assert.equal(expanded.includeCount, 1)
    assert.equal(expanded.includeWarnings.length, 0)

    const cycleRes = expandSafeIncludes(readFileSync(path.join(tmpRepo, '.agents/rules/a.md'), 'utf8'), '.agents/rules/a.md', tmpRepo)
    assert.ok(cycleRes.includeWarnings.some((w) => w.includes('include_cycle')))

    const escapeRes = expandSafeIncludes(readFileSync(path.join(tmpRepo, '.agents/rules/escape.md'), 'utf8'), '.agents/rules/escape.md', tmpRepo)
    assert.ok(escapeRes.includeWarnings.some((w) => w.includes('include_out_of_repo')))
    assert.ok(escapeRes.includeWarnings.some((w) => w.includes('include_missing')))

    const measured = measureAntigravityFiles(tmpRepo, ['GEMINI.md', '.agents/rules/a.md', '.agents/rules/escape.md'])
    const evaluated = evaluateAntigravityBudget(measured)
    assert.equal(evaluated.ok, false)
    assert.equal(evaluated.truncatedFiles.length, 1)
    assert.equal(evaluated.truncatedFiles[0].path, 'GEMINI.md')
    assert.ok(evaluated.errors.some((e) => e.includes('24000')))
    assert.ok(evaluated.warnings.some((w) => w.includes('include_cycle')))
    assert.ok(evaluated.warnings.some((w) => w.includes('include_out_of_repo')))
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true })
  }
})

test('Antigravity 20,000 Tokens 水位分级、CJK 保守估算、model_decision 隔离与 strict 开关', () => {
  const asciiSample = 'a'.repeat(100)
  const cjkSample = '你'.repeat(100)
  const asciiTokens = estimateTokens(asciiSample)
  const cjkTokens = estimateTokens(cjkSample)
  assert.equal(asciiTokens, 25)
  assert.equal(cjkTokens, 100)
  assert.ok(cjkTokens > asciiTokens)

  const makeRule = (rel, tokens, alwaysOn = true, effectiveBytes = 1000) => ({
    path: rel,
    kind: alwaysOn ? 'rule_always_on' : 'rule_scoped',
    trigger: alwaysOn ? 'always_on' : 'model_decision',
    alwaysOn,
    sharedWithClaude: false,
    rawBytes: effectiveBytes,
    effectiveBytes,
    includeCount: 0,
    includeWarnings: [],
    estimatedTokens: tokens,
  })

  const okRes = evaluateAntigravityBudget({
    rules: [makeRule('GEMINI.md', 14999, true), makeRule('.agents/rules/on-demand.md', 9000, false)],
    manifests: [],
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.poolStatus, 'ok')
  assert.equal(okRes.demotionLikely, false)
  assert.equal(okRes.alwaysOnEstimatedTokens, 14999)
  assert.equal(okRes.onDemandFileCount, 1)
  assert.equal(okRes.estimateMethod, 'heuristic_cjk_aware_v1')

  const warnRes = evaluateAntigravityBudget({
    rules: [makeRule('GEMINI.md', 15000, true)],
    manifests: [],
  })
  assert.equal(warnRes.ok, true)
  assert.equal(warnRes.poolStatus, 'warn')
  assert.equal(warnRes.demotionLikely, false)

  const demoteRiskRes = evaluateAntigravityBudget({
    rules: [makeRule('GEMINI.md', 18000, true)],
    manifests: [],
  })
  assert.equal(demoteRiskRes.ok, true)
  assert.equal(demoteRiskRes.poolStatus, 'demote_risk')
  assert.equal(demoteRiskRes.demotionLikely, false)

  const overRes = evaluateAntigravityBudget({
    rules: [makeRule('GEMINI.md', 20001, true)],
    manifests: [],
  })
  assert.equal(overRes.ok, true)
  assert.equal(overRes.poolStatus, 'over_budget')
  assert.equal(overRes.demotionLikely, true)
  assert.ok(overRes.warnings.some((w) => w.includes('静默降级为文件路径指针')))

  const strictOverRes = evaluateAntigravityBudget(
    { rules: [makeRule('GEMINI.md', 20001, true)], manifests: [] },
    {},
    { strictAntigravityTokens: true },
  )
  assert.equal(strictOverRes.ok, false)
  assert.equal(strictOverRes.poolStatus, 'over_budget')
  assert.ok(strictOverRes.errors.length >= 1)

  const onDemandTruncated = evaluateAntigravityBudget({
    rules: [makeRule('.agents/rules/heavy-on-demand.md', 6000, false, 24001)],
    manifests: [],
  })
  assert.equal(onDemandTruncated.ok, false)
  assert.equal(onDemandTruncated.alwaysOnEstimatedTokens, 0)
  assert.equal(onDemandTruncated.truncatedFiles.length, 1)

  const md = renderAntigravityReportMarkdown(strictOverRes)
  assert.match(md, /Antigravity 原生规则与 Manifest 预算巡检/)
  assert.match(md, /24000 B/)
  assert.match(md, /heuristic_cjk_aware_v1/)
})

test('Antigravity manifests (.agents/skills.json 与 .agents/plugins.json) 校验', () => {
  const tmpRepo = mkdtempSync(path.join(tmpdir(), 'agy-manifest-test-'))
  try {
    mkdirSync(path.join(tmpRepo, 'local-skills'), { recursive: true })
    mkdirSync(path.join(tmpRepo, 'base-plugins'), { recursive: true })

    const validSkills = validateAntigravityManifest(
      '.agents/skills.json',
      JSON.stringify({
        entries: [
          { path: 'local-skills', include_only: ['alpha'] },
          { path: '/opt/shared-skills/team', exclude: ['draft'] },
          { path: '~/shared-skills/personal' },
        ],
        inherits: [{ path: 'base-plugins' }],
      }),
      tmpRepo,
    )
    assert.equal(validSkills.valid, true)
    assert.equal(validSkills.entryCount, 3)
    assert.equal(validSkills.inheritCount, 1)
    assert.deepEqual(validSkills.externalPaths, ['/opt/shared-skills/team', '~/shared-skills/personal'])
    assert.equal(validSkills.warnings.length, 0)
    assert.equal(validSkills.errors.length, 0)

    const missingRel = validateAntigravityManifest(
      '.agents/plugins.json',
      JSON.stringify({
        entries: [{ path: 'missing-dir' }],
        inherits: [{ path: 'missing-inherit' }],
        extraField: true,
      }),
      tmpRepo,
    )
    assert.equal(missingRel.valid, true)
    assert.ok(missingRel.warnings.some((w) => w.includes('missing_relative_entry')))
    assert.ok(missingRel.warnings.some((w) => w.includes('missing_relative_inherit')))
    assert.ok(missingRel.warnings.some((w) => w.includes('unknown_key')))

    const badJson = validateAntigravityManifest('.agents/skills.json', '{bad json', tmpRepo)
    assert.equal(badJson.valid, false)
    assert.ok(badJson.errors.length >= 1)

    const badEntries = validateAntigravityManifest('.agents/skills.json', JSON.stringify({ entries: 'not-array' }), tmpRepo)
    assert.equal(badEntries.valid, false)
    assert.ok(badEntries.errors.some((e) => e.includes('entries 必须为数组')))
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true })
  }
})

test('默认 measureAutoLoadedFiles/evaluateBudget 不受 GEMINI.md 与 .agents/ 污染，且 listTrackedAntigravityFiles 准确枚举', () => {
  const tmpRepo = mkdtempSync(path.join(tmpdir(), 'agy-isolation-test-'))
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tmpRepo })
    mkdirSync(path.join(tmpRepo, '.claude', 'rules'), { recursive: true })
    mkdirSync(path.join(tmpRepo, '.agents', 'rules', 'sub'), { recursive: true })
    writeFileSync(path.join(tmpRepo, 'AGENTS.md'), '# Shared Root\n', 'utf8')
    writeFileSync(path.join(tmpRepo, 'GEMINI.md'), '# Antigravity Root\n', 'utf8')
    writeFileSync(path.join(tmpRepo, '.claude', 'rules', 'claude-only.md'), '# Claude Rule\n', 'utf8')
    writeFileSync(path.join(tmpRepo, '.agents', 'rules', 'always.md'), '# Always On\n', 'utf8')
    writeFileSync(path.join(tmpRepo, '.agents', 'rules', 'sub', 'lazy.md'), '---\ntrigger: model_decision\n---\n# Lazy\n', 'utf8')
    writeFileSync(path.join(tmpRepo, '.agents', 'skills.json'), JSON.stringify({ entries: [] }), 'utf8')
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo })

    const claudeRecords = measureAutoLoadedFiles(tmpRepo)
    assert.deepEqual(
      claudeRecords.map((r) => r.path),
      ['.claude/rules/claude-only.md', 'AGENTS.md'],
    )
    const claudeRes = evaluateBudget(claudeRecords, { schemaVersion: 1, grandfathered: {} })
    assert.equal(claudeRes.ok, true)
    assert.equal(claudeRes.fileCount, 2)
    assert.equal(claudeRes.rulePool.fileCount, 1)

    const agyFiles = listTrackedAntigravityFiles(tmpRepo)
    assert.deepEqual(agyFiles, [
      '.agents/rules/always.md',
      '.agents/rules/sub/lazy.md',
      '.agents/skills.json',
      'AGENTS.md',
      'GEMINI.md',
    ])

    const audit = auditAntigravityRulesBudget(tmpRepo)
    assert.equal(audit.ok, true)
    assert.equal(audit.alwaysOnFileCount, 3)
    assert.equal(audit.onDemandFileCount, 1)
    assert.equal(audit.alwaysOnFiles.find((r) => r.path === 'AGENTS.md')?.sharedWithClaude, true)
    assert.equal(audit.manifests.length, 1)
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true })
  }
})

test('Wave 11 安全回归：parseRuleTrigger 严格 YAML、CRL/LF token 一致、路径归一化、symlink/ELOOP/DAG 防护与 manifest 越界检查', () => {
  assert.equal(parseRuleTrigger('---\ntrigger: "always_on" # keep\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('---\ntrigger: "glob" # match\n---\nbody'), 'glob')
  assert.equal(parseRuleTrigger('---\ntrigger: # todo\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('---\ntrigger: "always_on\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('---\ntrigger: always-on\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('---\ntrigger: "\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('---\nmeta:\n  trigger: manual\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('---\nbody: |\n  trigger: manual\n---\nbody'), 'always_on')
  assert.equal(parseRuleTrigger('---\ndescription: unclosed\n\n---\ntrigger: manual\n'), 'always_on')
  assert.equal(parseRuleTrigger('---\rtrigger: glob\r---\rbody'), 'glob')

  // Exact `---` line closes frontmatter; unclosed frontmatter fails closed to always_on.
  assert.equal(parseRuleTrigger('---\nfoo: bar\n\n# Body\n\n---\ntrigger: manual\n'), 'always_on')
  assert.equal(parseRuleTrigger('---\nfoo: bar\ntrigger: manual\n'), 'always_on')
  assert.equal(parseRuleTrigger('---\nfoo: bar\n'), 'always_on')

  const lfText = 'line\n'.repeat(400)
  const crlfText = 'line\r\n'.repeat(400)
  assert.equal(estimateTokens(lfText), estimateTokens(crlfText))
  assert.equal(stripCrUtf8Bytes('a\rb'), stripCrUtf8Bytes('a\nb'))

  assert.equal(classifyAutoLoadedFile('./AGENTS.md'), 'root')
  assert.equal(classifyAutoLoadedFile('.\\AGENTS.md'), 'root')
  assert.equal(classifyAutoLoadedFile('./CLAUDE.md'), null)
  assert.equal(classifyAutoLoadedFile('./.claude/rules/a.md'), 'rule')

  const tmpBase = mkdtempSync(path.join(tmpdir(), 'agent-budget-w11-'))
  const repo = path.join(tmpBase, 'repo')
  const outside = path.join(tmpBase, 'outside.md')
  try {
    mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true })
    writeFileSync(outside, 'secret outside content\n', 'utf8')
    writeFileSync(path.join(repo, '..notes.md'), 'valid dot-dot prefixed file\n', 'utf8')

    // In-repo ..notes.md must be allowed.
    const dotNotes = expandSafeIncludes('@[n](..notes.md)\n', 'GEMINI.md', repo)
    assert.equal(dotNotes.includeCount, 1)
    assert.equal(dotNotes.includeWarnings.length, 0)

    // External/UNC/device/tilde-backslash paths are skipped cleanly (not include_missing).
    const ext = expandSafeIncludes('@[u](\\\\srv\\share\\x.md)\n@[t](~\\secret.md)\n@[d](C:foo.md)\n', 'GEMINI.md', repo)
    assert.equal(ext.includeCount, 0)
    assert.equal(ext.includeWarnings.length, 0)

    // Symlink loop reports include_cycle instead of include_missing.
    const loop1 = path.join(repo, 'loop1.md')
    const loop2 = path.join(repo, 'loop2.md')
    symlinkSync(loop2, loop1)
    symlinkSync(loop1, loop2)
    const loopRes = expandSafeIncludes('@[l](loop1.md)\n', 'GEMINI.md', repo)
    assert.ok(loopRes.includeWarnings.some((w) => w.includes('include_cycle')))

    // Exponential DAG capped by maxTotalIncludes.
    writeFileSync(path.join(repo, 'd0.md'), 'leaf\n', 'utf8')
    for (let i = 1; i <= 8; i += 1) {
      writeFileSync(path.join(repo, `d${i}.md`), `@[a](d${i - 1}.md)\n@[b](d${i - 1}.md)\n`, 'utf8')
    }
    const dagRes = expandSafeIncludes('@[top](d8.md)\n', 'GEMINI.md', repo, new Set(), { maxTotalIncludes: 16 })
    assert.ok(dagRes.includeCount <= 16)
    assert.ok(dagRes.includeWarnings.some((w) => w.includes('include_limit_exceeded')))

    // Tracked symlink escaping repo is skipped by measureAntigravityFiles and measureAutoLoadedFiles.
    symlinkSync(outside, path.join(repo, 'AGENTS.md'))
    const autoRecs = measureAutoLoadedFiles(repo, ['AGENTS.md'])
    assert.equal(autoRecs.length, 0)
    const agyRes = measureAntigravityFiles(repo, ['AGENTS.md'])
    assert.equal(agyRes.rules.length, 0)

    // Manifest containment rejects ../outside.
    const mRes = validateAntigravityManifest(
      '.agents/skills.json',
      JSON.stringify({ entries: [{ path: '../../outside.md' }] }),
      repo,
    )
    assert.ok(mRes.warnings.some((w) => w.includes('manifest_out_of_repo')))
  } finally {
    rmSync(tmpBase, { recursive: true, force: true })
  }
})

test('v1.5.0 tracks .agents/AGENTS.md and .agents/GEMINI.md in both classic and Antigravity budgets', () => {
  assert.equal(classifyAutoLoadedFile('.agents/AGENTS.md'), 'root')
  assert.equal(classifyAutoLoadedFile('.agents/GEMINI.md'), 'root')
  assert.equal(classifyAntigravityFile('.agents/AGENTS.md'), 'rule_always_on')
  assert.equal(classifyAntigravityFile('.agents/GEMINI.md'), 'rule_always_on')

  const repo = mkdtempSync(path.join(tmpdir(), 'budget-dot-agents-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo })
    mkdirSync(path.join(repo, '.agents'), { recursive: true })
    writeFileSync(path.join(repo, '.agents/AGENTS.md'), '# Agents rules\n', 'utf8')
    writeFileSync(path.join(repo, '.agents/GEMINI.md'), '# Gemini rules\n', 'utf8')
    execFileSync('git', ['add', '.agents/AGENTS.md', '.agents/GEMINI.md'], { cwd: repo })

    const tracked = listTrackedAntigravityFiles(repo)
    assert.ok(tracked.includes('.agents/AGENTS.md'))
    assert.ok(tracked.includes('.agents/GEMINI.md'))

    const autoRecs = measureAutoLoadedFiles(repo)
    assert.ok(autoRecs.some((r) => r.path === '.agents/AGENTS.md' && r.category === 'root'))
    assert.ok(autoRecs.some((r) => r.path === '.agents/GEMINI.md' && r.category === 'root'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
