import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { expandHome, runKitDriftCheck } from './check-kit-drift.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const KIT_ROOT = path.join(REPO_ROOT, 'packages', 'antigravity-kit')

function createTempKitCopy() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kit-drift-test-'))
  const repo = path.join(dir, 'repo')
  const kit = path.join(repo, 'packages', 'antigravity-kit')
  mkdirSync(path.join(repo, 'bin'), { recursive: true })
  mkdirSync(kit, { recursive: true })

  const rootPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  const kitPkg = JSON.parse(readFileSync(path.join(KIT_ROOT, 'package.json'), 'utf8'))
  const ver = String(kitPkg.version || rootPkg.version)
  rootPkg.version = ver
  kitPkg.version = ver

  writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify(rootPkg, null, 2)}\n`, 'utf8')
  writeFileSync(path.join(kit, 'package.json'), `${JSON.stringify(kitPkg, null, 2)}\n`, 'utf8')
  writeFileSync(path.join(repo, 'bin', 'agent-delivery.mjs'), `export const CLI_VERSION = '${ver}'\n`, 'utf8')

  for (const rel of ['plugin.json', 'hooks.json', 'rules', 'hooks', 'workflows', 'skills']) {
    cpSync(path.join(KIT_ROOT, rel), path.join(kit, rel), { recursive: true })
  }

  return { dir, repo, kit }
}

function installPersonalTree(kitRoot, targetRoot, { crlf = false } = {}) {
  const pluginDst = path.join(targetRoot, 'plugins', 'antigravity-kit')
  cpSync(path.join(kitRoot, 'plugin.json'), path.join(pluginDst, 'plugin.json'))
  cpSync(path.join(kitRoot, 'hooks.json'), path.join(pluginDst, 'hooks.json'))
  cpSync(path.join(kitRoot, 'hooks'), path.join(pluginDst, 'hooks'), { recursive: true })
  cpSync(path.join(kitRoot, 'rules'), path.join(pluginDst, 'rules'), { recursive: true })
  cpSync(path.join(kitRoot, 'workflows'), path.join(targetRoot, 'workflows'), { recursive: true })
  cpSync(path.join(kitRoot, 'skills'), path.join(pluginDst, 'skills'), {
    recursive: true,
    filter: (src) => !/\.(test|spec)\.[cm]?[jt]s$/i.test(path.basename(src)),
  })

  if (crlf) {
    const ruleFile = path.join(pluginDst, 'rules', 'communication-style.md')
    const raw = readFileSync(ruleFile, 'utf8').replace(/\r\n/g, '\n')
    writeFileSync(ruleFile, raw.replace(/\n/g, '\r\n'), 'utf8')
  }
}

test('self 模式通过内部不变量检查且能捕获版本漂移', () => {
  const { dir, repo, kit } = createTempKitCopy()
  try {
    const okRes = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, selfOnly: true })
    assert.equal(okRes.status, 'aligned')
    assert.equal(okRes.exitCode, 0)
    assert.equal(okRes.kitSelf.issues.length, 0)

    const kitPkgPath = path.join(kit, 'package.json')
    const broken = JSON.parse(readFileSync(kitPkgPath, 'utf8'))
    broken.version = '9.9.9'
    writeFileSync(kitPkgPath, `${JSON.stringify(broken, null, 2)}\n`, 'utf8')

    const badRes = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, selfOnly: true })
    assert.equal(badRes.status, 'drifted')
    assert.equal(badRes.exitCode, 2)
    assert.ok(badRes.kitSelf.issues.some((i) => i.code === 'version_mismatch'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('personal 模式识别全对齐、CRLF 标准化豁免、以及规则篡改漂移', () => {
  const { dir, repo, kit } = createTempKitCopy()
  const targetRoot = path.join(dir, 'home', '.gemini', 'config')
  const configPath = path.join(dir, 'home', '.config', 'antigravity-kit', 'local.env.json')
  try {
    installPersonalTree(kit, targetRoot, { crlf: true })
    mkdirSync(path.dirname(configPath), { recursive: true })
    writeFileSync(configPath, JSON.stringify({ profile: 'personal' }, null, 2), 'utf8')

    const aligned = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, targetRoot })
    assert.equal(aligned.status, 'aligned')
    assert.equal(aligned.exitCode, 0)
    assert.equal(aligned.personalInstall.drifted.length, 0)
    assert.equal(aligned.personalInstall.missing.length, 0)

    const ruleFile = path.join(targetRoot, 'plugins', 'antigravity-kit', 'rules', 'quota-and-routing.md')
    writeFileSync(ruleFile, `${readFileSync(ruleFile, 'utf8')}\n# local drift\n`, 'utf8')

    const drifted = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, targetRoot })
    assert.equal(drifted.status, 'drifted')
    assert.equal(drifted.exitCode, 2)
    assert.deepEqual(drifted.personalInstall.drifted, ['plugins/antigravity-kit/rules/quota-and-routing.md'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enterprise 模式校验 exact 与 invariants 镜像规则并支持自定义段落共存', () => {
  const { dir, repo, kit } = createTempKitCopy()
  const homeDir = path.join(dir, 'userhome')
  const entDir = path.join(homeDir, 'custom-plugin')
  const configPath = path.join(dir, 'local.env.json')
  try {
    mkdirSync(entDir, { recursive: true })
    const exactDst = path.join(entDir, 'quota-and-routing.md')
    cpSync(path.join(kit, 'rules', 'quota-and-routing.md'), exactDst)

    const invDst = path.join(entDir, 'communication-style.md')
    const baseStyle = readFileSync(path.join(kit, 'rules', 'communication-style.md'), 'utf8')
    writeFileSync(invDst, `${baseStyle}\n\n## 企业扩展段落\n保留内部规范。\n`, 'utf8')

    const extraRels = [
      ['hooks.json', 'hooks.json'],
      ['hooks/habit-coach.cjs', 'habit-coach.cjs'],
      ['hooks/pre-subagent-model-guard.cjs', 'pre-subagent-model-guard.cjs'],
      ['hooks/pre-read-flood-guard.cjs', 'pre-read-flood-guard.cjs'],
      ['hooks/pre-command-bloat-guard.cjs', 'pre-command-bloat-guard.cjs'],
      ['hooks/mcp-circuit-breaker.cjs', 'mcp-circuit-breaker.cjs'],
      ['hooks/guard-secrets.cjs', 'guard-secrets.cjs'],
    ]
    for (const [srcRel, dstName] of extraRels) {
      cpSync(path.join(kit, srcRel), path.join(entDir, dstName))
    }

    writeFileSync(
      configPath,
      JSON.stringify(
        {
          profile: 'enterprise',
          driftSync: {
            enabled: true,
            mirrors: [
              {
                id: 'exact-routing',
                kitRel: 'rules/quota-and-routing.md',
                localPath: '~/custom-plugin/quota-and-routing.md',
                mode: 'exact',
              },
              {
                id: 'style-invariants',
                kitRel: 'rules/communication-style.md',
                localPath: '~/custom-plugin/communication-style.md',
                mode: 'invariants',
                requiredSnippets: ['≤ 25 字', '行动信号置顶', '≤ 180 字', '禁括号套娃'],
                forbiddenSnippets: ['建议执行 /compact'],
              },
              ...extraRels.map(([kitRel, dstName]) => ({
                id: dstName,
                kitRel,
                localPath: `~/custom-plugin/${dstName}`,
                mode: 'exact',
              })),
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const aligned = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, homeDir })
    assert.equal(aligned.status, 'aligned')
    assert.equal(aligned.exitCode, 0)
    assert.equal(aligned.enterpriseMirrors.aligned, 9)
    assert.deepEqual(aligned.enterpriseMirrors.missingRequiredMirrors, [])

    // 破坏不变量并命中禁止片段 -> 必须报 drifted (exit 2)
    writeFileSync(invDst, '# stripped\n建议执行 /compact\n', 'utf8')
    const drifted = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, homeDir })
    assert.equal(drifted.status, 'drifted')
    assert.equal(drifted.exitCode, 2)
    assert.equal(drifted.enterpriseMirrors.drifted, 1)
    const mirror = drifted.enterpriseMirrors.mirrors.find((m) => m.id === 'style-invariants')
    assert.equal(mirror.status, 'drifted')
    assert.ok(mirror.missingSnippets.includes('≤ 25 字'))
    assert.deepEqual(mirror.hitForbidden, ['建议执行 /compact'])

    // 本地镜像文件缺失 -> 同样报 drifted (missing_local_file)
    rmSync(exactDst, { force: true })
    const missingMirror = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, homeDir })
    assert.equal(missingMirror.status, 'drifted')
    assert.equal(missingMirror.exitCode, 2)
    assert.equal(missingMirror.enterpriseMirrors.drifted, 2)
    const missingExact = missingMirror.enterpriseMirrors.mirrors.find((m) => m.id === 'exact-routing')
    assert.equal(missingExact.reason, 'missing_local_file')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enterprise 模式缺少必需镜像（REQUIRED_ENTERPRISE_MIRROR_RELS）直接判 drifted', () => {
  const { dir, repo, kit } = createTempKitCopy()
  const homeDir = path.join(dir, 'userhome')
  const entDir = path.join(homeDir, 'custom-plugin')
  const configPath = path.join(dir, 'local.env.json')
  try {
    mkdirSync(entDir, { recursive: true })
    cpSync(path.join(kit, 'rules', 'quota-and-routing.md'), path.join(entDir, 'quota-and-routing.md'))
    cpSync(path.join(kit, 'rules', 'communication-style.md'), path.join(entDir, 'communication-style.md'))

    writeFileSync(
      configPath,
      JSON.stringify(
        {
          profile: 'enterprise',
          driftSync: {
            enabled: true,
            mirrors: [
              {
                id: 'exact-routing',
                kitRel: 'rules/quota-and-routing.md',
                localPath: '~/custom-plugin/quota-and-routing.md',
                mode: 'exact',
              },
              {
                id: 'style-invariants',
                kitRel: 'rules/communication-style.md',
                localPath: '~/custom-plugin/communication-style.md',
                mode: 'exact',
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const res = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, homeDir })
    assert.equal(res.status, 'drifted')
    assert.equal(res.exitCode, 2)
    assert.equal(res.enterpriseMirrors.status, 'drifted')
    assert.ok(res.enterpriseMirrors.missingRequiredMirrors.includes('hooks.json'))
    assert.ok(res.enterpriseMirrors.missingRequiredMirrors.includes('hooks/pre-subagent-model-guard.cjs'))
    assert.ok(res.enterpriseMirrors.missingRequiredMirrors.includes('hooks/guard-secrets.cjs'))
    assert.equal(res.enterpriseMirrors.missingRequiredMirrors.length, 7)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('非法 JSON 配置 fail-closed 返回 error (exit 1)，缺失配置在 --strict 下报 drifted (exit 2)', () => {
  const { dir, repo, kit } = createTempKitCopy()
  const configPath = path.join(dir, 'broken.local.env.json')
  try {
    const missingLoose = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, strict: false })
    assert.equal(missingLoose.configStatus, 'missing')
    assert.equal(missingLoose.status, 'aligned')

    const missingStrict = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, strict: true })
    assert.equal(missingStrict.configStatus, 'missing')
    assert.equal(missingStrict.status, 'drifted')
    assert.equal(missingStrict.exitCode, 2)

    writeFileSync(configPath, '{ invalid json', 'utf8')
    const badJson = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath })
    assert.equal(badJson.status, 'error')
    assert.equal(badJson.exitCode, 1)
    assert.equal(badJson.configStatus, 'invalid_json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Wave 11 跨平台与安全回归：expandHome 反斜杠、symlink 越界、ELOOP、CRLF snippet 与 BOM JSON', () => {
  assert.equal(expandHome('~\\a\\b', '/home/demo'), path.join('/home/demo', 'a/b'))

  const { dir, repo, kit } = createTempKitCopy()
  const outside = path.join(dir, 'outside.md')
  const configPath = path.join(dir, 'local.env.json')
  const targetRoot = path.join(dir, 'home', '.gemini', 'config')
  try {
    writeFileSync(outside, 'SECRET\n', 'utf8')
    writeFileSync(path.join(kit, 'rules', '..valid.md'), 'valid file\n', 'utf8')
    symlinkSync(outside, path.join(kit, 'rules', 'escape.md'))

    const localMirror = path.join(dir, 'mirror.md')
    writeFileSync(localMirror, 'line1\nFORBIDDEN\n', 'utf8')
    const validMirror = path.join(dir, 'valid-mirror.md')
    writeFileSync(validMirror, 'valid file\n', 'utf8')
    const mirrorDir = path.join(dir, 'mirror-dir')
    mkdirSync(mirrorDir, { recursive: true })

    // UTF-8 BOM JSON must parse cleanly.
    const cfgObj = {
      profile: 'enterprise',
      driftSync: {
        enabled: true,
        mirrors: [
          { id: 'escape', mode: 'exact', kitRel: 'rules/escape.md', localPath: outside },
          { id: 'backslash', mode: 'exact', kitRel: 'rules\\..valid.md', localPath: validMirror },
          { id: 'crlf-forbid', mode: 'invariants', kitRel: 'rules/communication-style.md', localPath: localMirror, forbiddenSnippets: ['line1\r\nFORBIDDEN'] },
          { id: 'dir-target', mode: 'exact', kitRel: 'rules/communication-style.md', localPath: mirrorDir },
        ],
      },
    }
    writeFileSync(configPath, `\uFEFF${JSON.stringify(cfgObj, null, 2)}`, 'utf8')

    const res = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath, targetRoot })
    const byId = Object.fromEntries(res.enterpriseMirrors.mirrors.map((m) => [m.id, m]))
    assert.equal(byId.escape.status, 'drifted')
    assert.equal(byId.escape.reason, 'kit_source_out_of_root')
    assert.equal(byId.backslash.status, 'aligned')
    assert.equal(byId['crlf-forbid'].status, 'drifted')
    assert.deepEqual(byId['crlf-forbid'].hitForbidden, ['line1\r\nFORBIDDEN'])
    assert.equal(byId['dir-target'].status, 'drifted')
    assert.equal(byId['dir-target'].reason, 'local_path_not_file')

    // Circular symlink configPath must fail loudly instead of silently reporting missing/aligned.
    const loopA = path.join(dir, 'cfg-loop-a.json')
    const loopB = path.join(dir, 'cfg-loop-b.json')
    symlinkSync(loopB, loopA)
    symlinkSync(loopA, loopB)
    const loopRes = runKitDriftCheck({ repoRoot: repo, kitRoot: kit, configPath: loopA, targetRoot })
    assert.equal(loopRes.status, 'error')
    assert.equal(loopRes.exitCode, 1)
    assert.equal(loopRes.configStatus, 'invalid_config_path')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
