#!/usr/bin/env node
/**
 * 自动加载 Agent 指令与规则体积预算棘轮门禁。
 *
 * 测量口径与根 AGENTS.md / scripts/measure-bloat.ps1 完全一致：
 *   UTF-8 去除 CR (\r) 后的精确字节数（跨 Windows/Linux 一致）。
 *
 * 用法：
 *   node scripts/check-agent-context-budget.mjs                 # 校验全仓预算与单调递减棘轮
 *   node scripts/check-agent-context-budget.mjs --report        # 打印超标瘦身靶单（Markdown 表）
 *   node scripts/check-agent-context-budget.mjs --tighten-baseline  # 仅允许收紧或移除已达标条目
 *   node scripts/check-agent-context-budget.mjs --self-test     # 运行内置正反例自测
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(__dirname, '..')
export const DEFAULT_BASELINE_PATH = join(__dirname, 'agent-context-budget-baseline.json')

export const DEFAULT_CAPS = Object.freeze({
  root: 18432, // AGENTS.md & web-react/AGENTS.md（18 KB 硬顶）
  layer: 16384, // src/CLAUDE.md & weapp-taro/CLAUDE.md（16 KB 目标）
  domain: 12288, // 业务域 CLAUDE.md（12 KB 目标）
  rule: 10240, // .claude/rules/*.md（10 KB 目标）
})

export const DEFAULT_RULE_POOL_CAPS = Object.freeze({
  maxFiles: 24, // 全局规则文件数硬顶（防无限新建 rules/*.md 绕过单文件上限）
  maxTotalBytes: 122880, // 全局规则池总字节硬顶（120 KB）
  warnRatio: 0.8, // 80% 预警水位：进入零净增长模式（写一压/删一）
  criticalRatio: 0.95, // 95% 高危水位：写入前强制先瘦身外迁至 docs/ 或单测
})

export const DEFAULT_TOTAL_BUDGET_CAPS = Object.freeze({
  maxTotalBytes: 256000, // 全口径自动加载规范（root + layer + domain + rule）总字节硬顶（250 KiB）
  warnRatio: 0.9,
})

// 存量超标文件如果瘦身超过该值却未同步收紧基线，则报错防止基线变松弛。
export const DEFAULT_TIGHTEN_SLACK_BYTES = 512

export function stripCrUtf8Bytes(text) {
  return Buffer.byteLength(String(text).replace(/\r/g, ''), 'utf8')
}

export function classifyAutoLoadedFile(relPath) {
  const normalized = String(relPath).replace(/\\/g, '/')
  if (normalized === 'CLAUDE.md' || normalized === 'web-react/CLAUDE.md') {
    return null
  }
  if (normalized === 'AGENTS.md' || normalized === 'web-react/AGENTS.md') {
    return 'root'
  }
  if (normalized === 'src/CLAUDE.md' || normalized === 'weapp-taro/CLAUDE.md') {
    return 'layer'
  }
  if (/^\.claude\/rules\/.+\.md$/.test(normalized)) {
    return 'rule'
  }
  if (/\/(CLAUDE|AGENTS)\.md$/.test(normalized)) {
    return 'domain'
  }
  return null
}

export function listTrackedAutoLoadedFiles(repoRoot = REPO_ROOT) {
  const out = execFileSync(
    'git',
    ['ls-files', '*AGENTS.md', '*CLAUDE.md', '.claude/rules/*.md'],
    { cwd: repoRoot, encoding: 'utf8' },
  )
  const set = new Set(
    out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && classifyAutoLoadedFile(s) !== null),
  )
  return [...set].sort()
}

export function measureAutoLoadedFiles(repoRoot = REPO_ROOT, relPaths = null) {
  const files = relPaths ?? listTrackedAutoLoadedFiles(repoRoot)
  const records = []
  for (const rel of files) {
    const category = classifyAutoLoadedFile(rel)
    if (!category) continue
    const abs = join(repoRoot, rel)
    if (!existsSync(abs)) continue
    const bytes = stripCrUtf8Bytes(readFileSync(abs, 'utf8'))
    records.push({ path: rel, category, bytes })
  }
  return records.sort((a, b) => a.path.localeCompare(b.path))
}

export function evaluateBudget(records, baseline, options = {}) {
  const caps = { ...DEFAULT_CAPS, ...(baseline?.caps || {}), ...(options.caps || {}) }
  const rulePoolCaps = {
    ...DEFAULT_RULE_POOL_CAPS,
    ...(baseline?.rulePool || {}),
    ...(options.rulePool || {}),
  }
  const totalBudgetCaps = {
    ...DEFAULT_TOTAL_BUDGET_CAPS,
    ...(baseline?.totalBudget || {}),
    ...(options.totalBudget || {}),
  }
  const slack = options.slackBytes ?? DEFAULT_TIGHTEN_SLACK_BYTES
  const grandfathered = baseline?.grandfathered || {}
  const errors = []
  const warnings = []
  const overCapItems = []
  const ruleItems = []
  const seenPaths = new Set(records.map((r) => r.path))
  let totalBytes = 0
  let ruleTotalBytes = 0

  for (const rec of records) {
    totalBytes += rec.bytes
    const cap = caps[rec.category]
    if (!Number.isInteger(cap) || cap <= 0) {
      errors.push(`${rec.path}: 类别 ${rec.category} 缺少合法硬顶配置`)
      continue
    }
    const ceiling = grandfathered[rec.path]
    const hasBaseline = ceiling !== undefined

    if (rec.category === 'rule') {
      ruleTotalBytes += rec.bytes
      const ratio = cap > 0 ? rec.bytes / cap : 0
      const status =
        ratio >= rulePoolCaps.criticalRatio
          ? 'critical_95'
          : ratio >= rulePoolCaps.warnRatio
            ? 'warn_80'
            : 'ok'
      const learnPolicy =
        status === 'critical_95'
          ? 'must_compact_before_write'
          : status === 'warn_80'
            ? 'zero_net_growth'
            : 'allow_compact_append'
      ruleItems.push({
        path: rec.path,
        bytes: rec.bytes,
        cap,
        headroomBytes: Math.max(0, cap - rec.bytes),
        ratio: Number(ratio.toFixed(4)),
        status,
        learnPolicy,
      })
      if (status === 'critical_95') {
        warnings.push(
          `规则高危水位 (>=${Math.round(rulePoolCaps.criticalRatio * 100)}%): ${rec.path} (${rec.bytes}/${cap} B, 剩余 ${Math.max(0, cap - rec.bytes)} B) -> 写入前强制先压缩/外迁`,
        )
      } else if (status === 'warn_80') {
        warnings.push(
          `规则预警水位 (>=${Math.round(rulePoolCaps.warnRatio * 100)}%): ${rec.path} (${rec.bytes}/${cap} B, 剩余 ${Math.max(0, cap - rec.bytes)} B) -> 仅允许零净增长更新`,
        )
      }
    }

    if (rec.bytes > cap) {
      overCapItems.push({
        path: rec.path,
        category: rec.category,
        bytes: rec.bytes,
        cap,
        excessBytes: rec.bytes - cap,
        baselineMaxBytes: hasBaseline ? ceiling : null,
      })

      if (!hasBaseline) {
        errors.push(
          `新增或未登记超标：${rec.path}（${rec.category}）当前 ${rec.bytes} B > 硬顶 ${cap} B（超出 ${rec.bytes - cap} B）。请将详述迁至 docs/ 或按需读文件，禁止新增超标自动加载文件。`,
        )
      } else if (!Number.isInteger(ceiling) || ceiling <= cap) {
        errors.push(`基线配置非法：${rec.path} 的基线值 ${ceiling} 必须为大于硬顶 ${cap} 的整数`)
      } else if (rec.bytes > ceiling) {
        errors.push(
          `存量超标文件膨胀：${rec.path} 当前 ${rec.bytes} B > 基线上限 ${ceiling} B（+${rec.bytes - ceiling} B）。棘轮只允许单调收紧，请先削减后再提交。`,
        )
      } else if (ceiling - rec.bytes >= slack) {
        errors.push(
          `基线未同步收紧：${rec.path} 已从基线 ${ceiling} B 缩减至 ${rec.bytes} B（-${ceiling - rec.bytes} B），请运行 \`node scripts/check-agent-context-budget.mjs --tighten-baseline\` 锁定减重成果。`,
        )
      }
    } else if (hasBaseline) {
      errors.push(
        `过期基线条目：${rec.path} 已达标（${rec.bytes} B ≤ ${cap} B），请从 agent-context-budget-baseline.json 移除该豁免。`,
      )
    }
  }

  for (const basePath of Object.keys(grandfathered)) {
    if (!seenPaths.has(basePath)) {
      errors.push(`幽灵基线条目：${basePath} 不再存在于受监控的自动加载文件集合中，请移除。`)
    }
  }

  const ruleFileCount = ruleItems.length
  if (ruleFileCount > rulePoolCaps.maxFiles) {
    errors.push(
      `规则池文件数超限：当前 .claude/rules/*.md 共 ${ruleFileCount} 份 > 全局硬顶 ${rulePoolCaps.maxFiles} 份。禁止无限拆分新规则，请先合并同类规则或升维为代码单测/ESLint。`,
    )
  }
  if (ruleTotalBytes > rulePoolCaps.maxTotalBytes) {
    errors.push(
      `规则池总字节超限：当前 .claude/rules/*.md 合计 ${ruleTotalBytes} B > 全局硬顶 ${rulePoolCaps.maxTotalBytes} B。禁止继续膨胀，请先将详述外迁 docs/ 或合并精简。`,
    )
  }

  const poolFilesRatio = rulePoolCaps.maxFiles > 0 ? ruleFileCount / rulePoolCaps.maxFiles : 0
  const poolBytesRatio = rulePoolCaps.maxTotalBytes > 0 ? ruleTotalBytes / rulePoolCaps.maxTotalBytes : 0
  const poolStatus =
    poolFilesRatio >= rulePoolCaps.criticalRatio || poolBytesRatio >= rulePoolCaps.criticalRatio
      ? 'critical_95'
      : poolFilesRatio >= rulePoolCaps.warnRatio || poolBytesRatio >= rulePoolCaps.warnRatio
        ? 'warn_80'
        : 'ok'
  if (poolStatus === 'critical_95') {
    for (const item of ruleItems) {
      item.learnPolicy = 'must_compact_before_write'
    }
    warnings.push(
      `全局规则池已达高危水位 (${ruleFileCount}/${rulePoolCaps.maxFiles} 份, ${ruleTotalBytes}/${rulePoolCaps.maxTotalBytes} B)`,
    )
  } else if (poolStatus === 'warn_80') {
    warnings.push(
      `全局规则池已达预警水位 (${ruleFileCount}/${rulePoolCaps.maxFiles} 份, ${ruleTotalBytes}/${rulePoolCaps.maxTotalBytes} B)`,
    )
  }

  const rulePool = {
    fileCount: ruleFileCount,
    maxFiles: rulePoolCaps.maxFiles,
    totalBytes: ruleTotalBytes,
    maxTotalBytes: rulePoolCaps.maxTotalBytes,
    headroomFiles: Math.max(0, rulePoolCaps.maxFiles - ruleFileCount),
    headroomBytes: Math.max(0, rulePoolCaps.maxTotalBytes - ruleTotalBytes),
    warnRatio: rulePoolCaps.warnRatio,
    criticalRatio: rulePoolCaps.criticalRatio,
    poolStatus,
    items: ruleItems.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)),
  }

  if (totalBudgetCaps.maxTotalBytes > 0) {
    if (totalBytes > totalBudgetCaps.maxTotalBytes) {
      errors.push(
        `全口径自动加载总字节超限：当前合计 ${totalBytes} B（${(totalBytes / 1024).toFixed(1)} KB）> 总硬顶 ${totalBudgetCaps.maxTotalBytes} B（${(totalBudgetCaps.maxTotalBytes / 1024).toFixed(1)} KB）。请先瘦身外迁至 docs/，严禁继续扩充总上下文税。`,
      )
    } else if (totalBytes / totalBudgetCaps.maxTotalBytes >= totalBudgetCaps.warnRatio) {
      warnings.push(
        `全口径自动加载总字节接近硬顶：${totalBytes}/${totalBudgetCaps.maxTotalBytes} B (${((totalBytes / totalBudgetCaps.maxTotalBytes) * 100).toFixed(1)}%)`,
      )
    }
  }

  const totalBudget = {
    totalBytes,
    maxTotalBytes: totalBudgetCaps.maxTotalBytes,
    headroomBytes: Math.max(0, totalBudgetCaps.maxTotalBytes - totalBytes),
    ratio: totalBudgetCaps.maxTotalBytes > 0 ? Number((totalBytes / totalBudgetCaps.maxTotalBytes).toFixed(4)) : 0,
  }

  overCapItems.sort((a, b) => b.excessBytes - a.excessBytes || a.path.localeCompare(b.path))
  return {
    ok: errors.length === 0,
    fileCount: records.length,
    totalBytes,
    overCapCount: overCapItems.length,
    totalExcessBytes: overCapItems.reduce((sum, x) => sum + x.excessBytes, 0),
    caps,
    rulePool,
    totalBudget,
    overCapItems,
    errors,
    warnings,
  }
}

export function buildTightenedBaseline(records, currentBaseline) {
  const caps = { ...DEFAULT_CAPS, ...(currentBaseline?.caps || {}) }
  const currentMap = currentBaseline?.grandfathered || {}
  const nextMap = {}
  const rejectedIncreases = []

  for (const rec of records) {
    const cap = caps[rec.category]
    if (rec.bytes <= cap) continue
    const prev = currentMap[rec.path]
    if (prev === undefined) {
      rejectedIncreases.push(`${rec.path}（未在基线中登记，${rec.bytes} B > ${cap} B）`)
      continue
    }
    if (rec.bytes > prev) {
      rejectedIncreases.push(`${rec.path}（${rec.bytes} B > 基线 ${prev} B，拒绝调高上限）`)
      continue
    }
    nextMap[rec.path] = rec.bytes
  }

  if (rejectedIncreases.length > 0) {
    throw new Error(`--tighten-baseline 仅允许收紧或移除达标条目，拒绝以下超限项：\n- ${rejectedIncreases.join('\n- ')}`)
  }

  const sortedGrandfathered = Object.fromEntries(
    Object.entries(nextMap).sort(([a], [b]) => a.localeCompare(b)),
  )

  const nextBaseline = {
    schemaVersion: 1,
    description:
      '自动加载指令与规则体积棘轮基线（UTF-8 去 CR 字节数）。只允许单调收紧，禁止调高或新增超标项。',
    caps,
    ...(currentBaseline?.rulePool ? { rulePool: currentBaseline.rulePool } : {}),
    ...(currentBaseline?.totalBudget ? { totalBudget: currentBaseline.totalBudget } : {}),
    grandfathered: sortedGrandfathered,
  }
  return nextBaseline
}

export function renderRulesHeadroom(result, { json = false } = {}) {
  if (json) {
    return JSON.stringify(
      {
        ok: result.ok,
        rulePool: result.rulePool,
        warnings: result.warnings,
        errors: result.errors,
      },
      null,
      2,
    )
  }
  const pool = result.rulePool
  const lines = [
    '### 规则池余量与自动沉淀水位（--rules-headroom）',
    '',
    `- 全局规则池：**${pool.fileCount} / ${pool.maxFiles}** 份（余量 ${pool.headroomFiles} 份）｜ **${(pool.totalBytes / 1024).toFixed(1)} / ${(pool.maxTotalBytes / 1024).toFixed(1)} KB**（${pool.totalBytes} / ${pool.maxTotalBytes} B，余量 ${pool.headroomBytes} B）｜ 状态：\`${pool.poolStatus}\``,
    `- 水位口径：\`<80%\` \`allow_compact_append\` ｜ \`80%~95%\` \`zero_net_growth\`（写一压一） ｜ \`>=95%\` \`must_compact_before_write\`（先瘦身外迁至 \`docs/\` 或代码单测，严禁删安全红线）`,
    '',
    '| 规则文件 | 当前字节 | 占比 | 剩余额度 | 水位 | 自动沉淀策略 |',
    '|---|---:|---:|---:|---|---|',
  ]
  for (const item of pool.items) {
    lines.push(
      `| \`${item.path}\` | ${item.bytes} B | ${(item.ratio * 100).toFixed(1)}% | ${item.headroomBytes} B | \`${item.status}\` | \`${item.learnPolicy}\` |`,
    )
  }
  return lines.join('\n')
}

export function renderReportMarkdown(result) {
  const lines = [
    '### Agent 自动加载上下文体积预算巡检',
    '',
    `- 受控自动加载文件：**${result.fileCount}** 份，总计 **${(result.totalBytes / 1024).toFixed(1)} / ${(result.totalBudget.maxTotalBytes / 1024).toFixed(1)} KB**（${result.totalBytes} / ${result.totalBudget.maxTotalBytes} B，剩余 ${result.totalBudget.headroomBytes} B）`,
    `- 存量超标文件：**${result.overCapCount}** 份，总计超额 **${(result.totalExcessBytes / 1024).toFixed(1)} KB**（${result.totalExcessBytes} B）`,
    `- 硬顶口径：root=${result.caps.root} B | layer=${result.caps.layer} B | domain=${result.caps.domain} B | rule=${result.caps.rule} B`,
    '',
    '| 优先级 | 文件 | 类别 | 当前字节 | 硬顶 | 超额 | 建议动作 |',
    '|---:|---|---|---:|---:|---:|---|',
  ]
  result.overCapItems.forEach((item, idx) => {
    const action =
      item.excessBytes >= 15000
        ? 'Wave S2 优先拆瘦（迁详述至 docs/ + 删已机检教程）'
        : item.excessBytes >= 4000
          ? 'Wave S2 中批拆瘦'
          : '顺手收口至硬顶内'
    lines.push(
      `| ${idx + 1} | \`${item.path}\` | ${item.category} | ${item.bytes} (${(item.bytes / 1024).toFixed(1)} KB) | ${item.cap} | +${item.excessBytes} (+${(item.excessBytes / 1024).toFixed(1)} KB) | ${action} |`,
    )
  })
  if (result.rulePool) {
    lines.push(
      '',
      `- 规则池汇总：**${result.rulePool.fileCount}/${result.rulePool.maxFiles}** 份 ｜ **${(result.rulePool.totalBytes / 1024).toFixed(1)}/${(result.rulePool.maxTotalBytes / 1024).toFixed(1)} KB**（\`${result.rulePool.poolStatus}\`）`,
    )
    const highItems = result.rulePool.items.filter((x) => x.status !== 'ok')
    if (highItems.length > 0) {
      lines.push(`- 高水位规则（>=80%）：${highItems.map((x) => `\`${x.path}\` (${(x.ratio * 100).toFixed(1)}% / ${x.status})`).join('、')}`)
    }
  }
  return lines.join('\n')
}

export function runSelfTest() {
  const sampleBaseline = {
    schemaVersion: 1,
    caps: DEFAULT_CAPS,
    grandfathered: {
      'src/AcmePlatform.Application/Recruitment/CLAUDE.md': 60000,
    },
  }
  const cleanRecords = [
    { path: 'AGENTS.md', category: 'root', bytes: 17000 },
    { path: 'src/AcmePlatform.Application/Recruitment/CLAUDE.md', category: 'domain', bytes: 59800 },
  ]
  const r0 = evaluateBudget(cleanRecords, sampleBaseline)
  if (!r0.ok) throw new Error(`基线正例未通过：${r0.errors.join('; ')}`)

  const r1 = evaluateBudget(
    [...cleanRecords, { path: 'src/AcmePlatform.Application/NewDomain/CLAUDE.md', category: 'domain', bytes: 13000 }],
    sampleBaseline,
  )
  if (r1.ok || !r1.errors.some((e) => e.includes('新增或未登记超标'))) {
    throw new Error('反例1失败：未拦截新增超标域 CLAUDE.md')
  }

  const r2 = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 17000 },
      { path: 'src/AcmePlatform.Application/Recruitment/CLAUDE.md', category: 'domain', bytes: 60001 },
    ],
    sampleBaseline,
  )
  if (r2.ok || !r2.errors.some((e) => e.includes('存量超标文件膨胀'))) {
    throw new Error('反例2失败：未拦截存量超标文件增长 1 字节')
  }

  const r3 = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 17000 },
      { path: 'src/AcmePlatform.Application/Recruitment/CLAUDE.md', category: 'domain', bytes: 50000 },
    ],
    sampleBaseline,
  )
  if (r3.ok || !r3.errors.some((e) => e.includes('基线未同步收紧'))) {
    throw new Error('反例3失败：未强制收紧已瘦身基线')
  }

  const r4 = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 17000 },
      { path: 'src/AcmePlatform.Application/Recruitment/CLAUDE.md', category: 'domain', bytes: 11000 },
    ],
    sampleBaseline,
  )
  if (r4.ok || !r4.errors.some((e) => e.includes('过期基线条目'))) {
    throw new Error('反例4失败：未拦截已达标的过期豁免条目')
  }

  const r5 = evaluateBudget([{ path: 'AGENTS.md', category: 'root', bytes: 17000 }], sampleBaseline)
  if (r5.ok || !r5.errors.some((e) => e.includes('幽灵基线条目'))) {
    throw new Error('反例5失败：未拦截已删除文件的幽灵基线')
  }

  const r6 = evaluateBudget(
    [
      { path: 'AGENTS.md', category: 'root', bytes: 15000 },
      { path: 'web-react/AGENTS.md', category: 'root', bytes: 15000 },
    ],
    {
      schemaVersion: 1,
      caps: DEFAULT_CAPS,
      totalBudget: { maxTotalBytes: 25000, warnRatio: 0.9 },
      grandfathered: {},
    },
  )
  if (r6.ok || !r6.errors.some((e) => e.includes('全口径自动加载总字节超限'))) {
    throw new Error('反例6失败：未拦截全口径总字节超限')
  }

  return 6
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--self-test')) {
    const passed = runSelfTest()
    console.log(`✓ check-agent-context-budget 自测通过（${passed}/${passed}）`)
    return
  }

  const baselinePath = DEFAULT_BASELINE_PATH
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  const records = measureAutoLoadedFiles(REPO_ROOT)

  if (argv.includes('--tighten-baseline')) {
    const next = buildTightenedBaseline(records, baseline)
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    console.log(`✓ 已收紧基线至 ${Object.keys(next.grandfathered).length} 条超标豁免：${baselinePath}`)
    return
  }

  if (argv.includes('--rules-headroom')) {
    const result = evaluateBudget(records, baseline)
    console.log(renderRulesHeadroom(result, { json: argv.includes('--json') }))
    if (!result.ok) process.exitCode = 1
    return
  }

  const result = evaluateBudget(records, baseline)
  if (argv.includes('--report')) {
    console.log(renderReportMarkdown(result))
    if (!result.ok) process.exitCode = 1
    return
  }

  if (!result.ok) {
    console.error(`✗ Agent 自动加载上下文体积预算检查未通过（${result.errors.length} 项）：`)
    for (const err of result.errors) {
      console.error(`  - ${err}`)
    }
    process.exitCode = 1
    return
  }

  console.log(
    `✓ Agent 自动加载上下文体积预算通过：${result.fileCount} 份文件，总计 ${(result.totalBytes / 1024).toFixed(1)}/${(result.totalBudget.maxTotalBytes / 1024).toFixed(1)} KB（存量超标棘轮锁定 ${result.overCapCount} 份，超额 ${(result.totalExcessBytes / 1024).toFixed(1)} KB）`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main()
  } catch (err) {
    console.error(`check-agent-context-budget 失败：${err.message}`)
    process.exitCode = 1
  }
}
