#!/usr/bin/env node
/**
 * 仓内非代码资产抗膨胀棘轮守卫（零第三方依赖）。
 *
 * 守卫三条红线：
 *   1. docs/ 根目录禁止新增带日期一次性报告或审计/复盘/诊断散文件（须入 docs/archive/ 等分区）；
 *   2. docs/verification/**、docs/screenshots/** 及 docs/** 下 >300KB 二进制图片禁止新增入库；
 *   3. scripts/ 顶层禁止新增无标准前缀的一次性临时脚本（须归入子目录或使用规范前缀）。
 *
 * 用法：
 *   node scripts/check-repo-hygiene-ratchet.mjs
 *   node scripts/check-repo-hygiene-ratchet.mjs --write-baseline
 *   node scripts/check-repo-hygiene-ratchet.mjs --json
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(__dirname, '..')
export const DEFAULT_BASELINE_PATH = join(__dirname, 'repo-hygiene-baseline.json')

export const MAX_IMAGE_BYTES = 300 * 1024
export const BINARY_MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|mp4)$/i
export const DOCS_ADHOC_NAME_RE =
  /(?:-(?:202\d-\d{2}(?:-\d{2})?|202\d{5})|(?:^|-)(?:audit|review|analysis|diagnosis|report|snapshot|postmortem|retrospective)(?:-|\.|$)|-(?:release|iteration|branch|rootcause|evidence)\.md$)/i
export const DOCS_EXEMPT_RE = /-(?:blueprint|roadmap|user-guide)\.md$/i
export const STANDARD_TOP_SCRIPT_RE =
  /^(?:check|verify|audit|test|query|sync|gen|measure|report|export|build|install|gitea|pr|dev|release|gc|antigravity|workflow)-|^worktree(?:-|\.)|[.-]baseline\.json$/i

function normalizePath(p) {
  return String(p).replace(/\\/g, '/')
}

export function isAdhocRootDoc(relPath) {
  const norm = normalizePath(relPath)
  const parts = norm.split('/')
  if (parts.length !== 2 || parts[0] !== 'docs' || !norm.endsWith('.md')) return false
  const name = parts[1]
  if (DOCS_EXEMPT_RE.test(name)) return false
  return DOCS_ADHOC_NAME_RE.test(name)
}

export function isRestrictedDocBinary(relPath, sizeBytes = 0) {
  const norm = normalizePath(relPath)
  if (!norm.startsWith('docs/')) return false
  if (!BINARY_MEDIA_EXT_RE.test(norm)) return false
  if (norm.startsWith('docs/verification/') || norm.startsWith('docs/screenshots/')) {
    return true
  }
  return sizeBytes > MAX_IMAGE_BYTES
}

export function isNonStandardTopScript(relPath) {
  const norm = normalizePath(relPath)
  const parts = norm.split('/')
  if (parts.length !== 2 || parts[0] !== 'scripts') return false
  return !STANDARD_TOP_SCRIPT_RE.test(parts[1])
}

// A public entry point can survive a rename. Accept only a single, literal
// forward to a tracked, conventionally named sibling. Never run project code.
const FORWARDERS = {
  sh: /^#!\/usr\/bin\/env bash\nexec bash "\$\(dirname -- "\$0"\)\/([a-zA-Z0-9.-]+\.sh)" "\$@"$/,
  ps1: /^\$ErrorActionPreference = 'Stop'\n& "\$PSScriptRoot\/([a-zA-Z0-9.-]+\.ps1)" @args$/,
  mjs: /^(?:#!\/usr\/bin\/env node\n)?(?:import|export \* from) '\.\/([a-zA-Z0-9.-]+\.mjs)';?$/,
}

function recognizedEntry(root, rel, modes) {
  const name = rel.slice('scripts/'.length)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*\.(sh|ps1|mjs|py)$/.test(name)) return null
  const regular = (file) =>
    /^100(?:644|755)$/.test(modes.get(file)) && lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile()
  const absolute = join(root, rel)
  try {
    if (!lstatSync(join(root, 'scripts')).isDirectory()) return null
    // Session lifecycle tools are a named family. Require the executable
    // and its colocated regression suite together, including on Windows.
    const session = name.match(/^(session-[a-z0-9]+(?:-[a-z0-9]+)*)(?:\.test)?\.mjs$/)
    if (session) {
      const stem = 'scripts/' + session[1]
      if (regular(stem + '.mjs') && regular(stem + '.test.mjs')) return { path: rel, kind: 'session' }
    }
    const ext = name.split('.').pop()
    const info = lstatSync(absolute)
    let target
    if (modes.get(rel) === '120000' && info.isSymbolicLink()) {
      target = readlinkSync(absolute)
    } else if (FORWARDERS[ext] && info.size <= 256 && regular(rel)) {
      const text = readFileSync(absolute, 'utf8').replaceAll('\r\n', '\n').replace(/\n$/, '')
      target = FORWARDERS[ext].exec(text)?.[1]
    }
    if (!target || !/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/.test(target) || !target.endsWith('.' + ext)) return null
    const destination = 'scripts/' + target
    if (isNonStandardTopScript(destination) || !regular(destination)) return null
    return { path: rel, kind: 'forwarder', target: destination }
  } catch {
    return null // Missing, inaccessible or changing entries still fail the ordinary check.
  }
}

export function collectRepoHygieneSnapshot(repoRoot = REPO_ROOT) {
  const out = execFileSync('git', ['ls-files', '--stage', '-z', '--', 'docs', 'scripts'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const modes = new Map()
  for (const record of out.split('\0')) {
    if (!record) continue
    const split = record.indexOf('\t')
    const [mode, , stage] = record.slice(0, split).split(' ')
    modes.set(normalizePath(record.slice(split + 1)), stage === '0' ? mode : 'unmerged')
  }
  const tracked = [...modes.keys()].sort()
  const verifiedEntrypoints = []
  const docsRootFiles = []
  const adhocRootDocs = []
  const restrictedBinaries = []
  const topScripts = []
  const nonStandardTopScripts = []

  for (const rel of tracked) {
    if (rel.startsWith('docs/')) {
      const parts = rel.split('/')
      if (parts.length === 2 && rel.endsWith('.md')) {
        docsRootFiles.push(rel)
        if (isAdhocRootDoc(rel)) adhocRootDocs.push(rel)
      }
      if (BINARY_MEDIA_EXT_RE.test(rel)) {
        const abs = join(repoRoot, rel)
        const sizeBytes = existsSync(abs) ? statSync(abs).size : 0
        if (isRestrictedDocBinary(rel, sizeBytes)) {
          restrictedBinaries.push(rel)
        }
      }
    } else if (rel.startsWith('scripts/')) {
      const parts = rel.split('/')
      if (parts.length === 2) {
        topScripts.push(rel)
        if (isNonStandardTopScript(rel)) {
          const entry = recognizedEntry(repoRoot, rel, modes)
          if (entry) verifiedEntrypoints.push(entry)
          else nonStandardTopScripts.push(rel)
        }
      }
    }
  }

  return {
    docsRootCount: docsRootFiles.length,
    adhocRootDocs: adhocRootDocs.sort(),
    restrictedBinaries: restrictedBinaries.sort(),
    topScriptsCount: topScripts.length,
    nonStandardTopScripts: nonStandardTopScripts.sort(),
    verifiedEntrypoints,
  }
}

export function buildBaselineFromSnapshot(snapshot) {
  return {
    schemaVersion: 1,
    description: '仓内非代码资产抗膨胀棘轮基线（只减不增；存量迁移归档后可刷新收紧）',
    docsRootLegacyAdhoc: [...snapshot.adhocRootDocs].sort(),
    legacyRestrictedBinaries: [...snapshot.restrictedBinaries].sort(),
    scriptsTopLevelLegacyNonStandard: [...snapshot.nonStandardTopScripts].sort(),
  }
}

export function evaluateRepoHygiene(snapshot, baseline) {
  const errors = []
  const warnings = []

  const legacyAdhocSet = new Set(baseline?.docsRootLegacyAdhoc ?? [])
  const legacyBinarySet = new Set(baseline?.legacyRestrictedBinaries ?? [])
  const legacyScriptSet = new Set(baseline?.scriptsTopLevelLegacyNonStandard ?? [])

  const newAdhocDocs = snapshot.adhocRootDocs.filter((p) => !legacyAdhocSet.has(p))
  if (newAdhocDocs.length > 0) {
    errors.push(
      `禁止在 docs/ 根目录新增带日期或审计/复盘类散文件（请归入 docs/archive/YYYY-MM/、docs/domains/ 或 docs/runbooks/）：\n  - ${newAdhocDocs.join('\n  - ')}`,
    )
  }

  const newBinaries = snapshot.restrictedBinaries.filter((p) => !legacyBinarySet.has(p))
  if (newBinaries.length > 0) {
    errors.push(
      `禁止向 docs/verification/、docs/screenshots/ 新增截图或向 docs/ 提交 >300KB 二进制图片（请挂在 PR 附件或使用轻量 SVG）：\n  - ${newBinaries.join('\n  - ')}`,
    )
  }

  const newNonStandardScripts = snapshot.nonStandardTopScripts.filter((p) => !legacyScriptSet.has(p))
  if (newNonStandardScripts.length > 0) {
    errors.push(
      `禁止在 scripts/ 顶层平铺无规范前缀的散落脚本（请归入 scripts/ci/、scripts/ops/ 等子目录，或使用 check-/verify-/audit-/test-/query-/sync-/gen-/measure- 等标准前缀）：\n  - ${newNonStandardScripts.join('\n  - ')}`,
    )
  }

  const shrunkAdhoc = [...legacyAdhocSet].filter((p) => !snapshot.adhocRootDocs.includes(p))
  const shrunkBinaries = [...legacyBinarySet].filter((p) => !snapshot.restrictedBinaries.includes(p))
  const shrunkScripts = [...legacyScriptSet].filter((p) => !snapshot.nonStandardTopScripts.includes(p))
  const totalShrunk = shrunkAdhoc.length + shrunkBinaries.length + shrunkScripts.length
  if (totalShrunk > 0) {
    warnings.push(
      `检测到 ${totalShrunk} 项存量历史文件已清理或归档（adhocDocs=-${shrunkAdhoc.length}, binaries=-${shrunkBinaries.length}, scripts=-${shrunkScripts.length}），建议运行 node scripts/check-repo-hygiene-ratchet.mjs --write-baseline 收紧棘轮。`,
    )
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      docsRootCount: snapshot.docsRootCount,
      adhocRootDocsCount: snapshot.adhocRootDocs.length,
      restrictedBinariesCount: snapshot.restrictedBinaries.length,
      topScriptsCount: snapshot.topScriptsCount,
      nonStandardTopScriptsCount: snapshot.nonStandardTopScripts.length,
      shrunkCount: totalShrunk,
    },
  }
}

export function main(argv = process.argv.slice(2)) {
  const writeBaseline = argv.includes('--write-baseline')
  const asJson = argv.includes('--json')
  const snapshot = collectRepoHygieneSnapshot(REPO_ROOT)

  if (writeBaseline) {
    const nextBaseline = buildBaselineFromSnapshot(snapshot)
    if (existsSync(DEFAULT_BASELINE_PATH)) {
      const oldBaseline = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'))
      const oldSets = {
        adhoc: new Set(oldBaseline.docsRootLegacyAdhoc ?? []),
        bin: new Set(oldBaseline.legacyRestrictedBinaries ?? []),
        scr: new Set(oldBaseline.scriptsTopLevelLegacyNonStandard ?? []),
      }
      const added = [
        ...nextBaseline.docsRootLegacyAdhoc.filter((p) => !oldSets.adhoc.has(p)),
        ...nextBaseline.legacyRestrictedBinaries.filter((p) => !oldSets.bin.has(p)),
        ...nextBaseline.scriptsTopLevelLegacyNonStandard.filter((p) => !oldSets.scr.has(p)),
      ]
      if (added.length > 0 && !argv.includes('--force-expand')) {
        console.error(`✗ 拒绝膨胀基线（共 ${added.length} 项新增违规文件）：\n  - ${added.join('\n  - ')}`)
        process.exit(1)
      }
    }
    writeFileSync(DEFAULT_BASELINE_PATH, JSON.stringify(nextBaseline, null, 2) + '\n', 'utf8')
    console.log(
      `✓ 已写入仓库卫生棘轮基线：adhocDocs=${nextBaseline.docsRootLegacyAdhoc.length}, binaries=${nextBaseline.legacyRestrictedBinaries.length}, nonStdScripts=${nextBaseline.scriptsTopLevelLegacyNonStandard.length}`,
    )
    return
  }

  if (!existsSync(DEFAULT_BASELINE_PATH)) {
    console.error(`✗ 缺少基线文件：${DEFAULT_BASELINE_PATH}`)
    process.exit(1)
  }
  const baseline = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'))
  const result = evaluateRepoHygiene(snapshot, baseline)

  if (asJson) {
    console.log(JSON.stringify(result, null, 2))
  } else if (!result.ok) {
    console.error(`✗ 仓库卫生棘轮校验失败：\n${result.errors.join('\n\n')}`)
  } else {
    console.log(
      `✓ 仓库卫生棘轮通过（docs根=${result.summary.docsRootCount}，存量临时文档=${result.summary.adhocRootDocsCount}，存量截图=${result.summary.restrictedBinariesCount}，scripts顶层=${result.summary.topScriptsCount}，存量非标脚本=${result.summary.nonStandardTopScriptsCount}）`,
    )
    for (const w of result.warnings) {
      console.log(`! ${w}`)
    }
  }

  if (!result.ok) process.exit(1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
