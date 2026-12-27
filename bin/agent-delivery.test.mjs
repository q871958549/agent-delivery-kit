import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_ENTRY = ['./agent-delivery-cli.mjs', './agent-delivery.mjs']
  .map((rel) => path.resolve(__dirname, rel))
  .find((abs) => existsSync(abs))
assert.ok(CLI_ENTRY, '无法定位 agent-delivery CLI 入口文件')

const { CLI_VERSION, runDoctor, runInit, runRisk } = await import(pathToFileURL(CLI_ENTRY).href)

function setupRiskRepo() {
  const repo = mkdtempSync(path.join(tmpdir(), 'oss-cli-risk-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'CLI Test'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'cli-test@example.invalid'], { cwd: repo })

  writeFileSync(path.join(repo, 'AGENTS.md'), '# Demo Repo\n', 'utf8')
  mkdirSync(path.join(repo, '.claude', 'rules'), { recursive: true })
  writeFileSync(path.join(repo, '.claude', 'rules', 'sample.md'), '# Sample Rule\n', 'utf8')
  mkdirSync(path.join(repo, 'src'), { recursive: true })
  writeFileSync(path.join(repo, 'src', 'app.js'), 'export const v = 1\n', 'utf8')
  writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:22-alpine\nCMD ["node", "src/app.js"]\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: repo })
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  writeFileSync(path.join(repo, 'src', 'app.js'), 'export const v = 2\n', 'utf8')
  execFileSync('git', ['add', 'src/app.js'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'feat: update app code'], { cwd: repo })
  const safeSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node", "src/app.js"]\n', 'utf8')
  execFileSync('git', ['add', 'Dockerfile'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'chore: expose port'], { cwd: repo })
  const riskySha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  return { repo, baseSha, safeSha, riskySha }
}

test('CLI --help 与 --version 正常输出', () => {
  const ver = spawnSync(process.execPath, [CLI_ENTRY, '--version'], { encoding: 'utf8' })
  assert.equal(ver.status, 0, ver.stderr)
  assert.equal(ver.stdout.trim(), CLI_VERSION)

  const help = spawnSync(process.execPath, [CLI_ENTRY, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /doctor/)
  assert.match(help.stdout, /init/)
  assert.match(help.stdout, /risk/)
  assert.match(help.stdout, /antigravity-ignore/)
  assert.match(help.stdout, /workflow-lint/)
  assert.match(help.stdout, /agy-lint/)
  assert.match(help.stdout, /agy-doctor/)
  assert.match(help.stdout, /agy-scaffold/)
  assert.match(help.stdout, /agy-migrate/)
  assert.match(help.stdout, /agy-mcp-app/)
  assert.match(help.stdout, /agy-sdk-harness/)
})

test('doctor 对独立 Git 仓与非 Git 空目录返回结构化体检结果', () => {
  const { repo } = setupRiskRepo()
  const emptyDir = mkdtempSync(path.join(tmpdir(), 'oss-cli-empty-'))
  try {
    const repoRes = runDoctor({ repoRoot: repo })
    assert.equal(repoRes.cliVersion, CLI_VERSION)
    assert.equal(repoRes.runtimeOk, true)
    assert.equal(repoRes.repoOk, true)
    assert.equal(repoRes.ok, true)
    assert.equal(repoRes.tools.node.ok, true)
    assert.equal(repoRes.tools.git.ok, true)
    assert.equal(repoRes.repoChecks.skipped, false)
    assert.equal(repoRes.repoChecks.contextBudget.ok, true)
    assert.equal(repoRes.repoChecks.repoHygiene.ok, true)

    const emptyRes = runDoctor({ repoRoot: emptyDir })
    assert.equal(emptyRes.runtimeOk, true)
    assert.equal(emptyRes.ok, true)
    assert.equal(emptyRes.repoChecks.skipped, true)
    assert.equal(emptyRes.repoChecks.reason, 'not-a-git-repo')

    const proc = spawnSync(process.execPath, [CLI_ENTRY, 'doctor', '--repo', repo, '--json'], {
      encoding: 'utf8',
    })
    assert.equal(proc.status, 0, proc.stderr)
    const parsed = JSON.parse(proc.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.repoOk, true)
    assert.equal(parsed.repoChecks.contextBudget.fileCount, 2)
    assert.equal(parsed.repoChecks.antigravityIgnore.status, 'missing')
    assert.equal(parsed.repoChecks.antigravityIgnore.exists, false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(emptyDir, { recursive: true, force: true })
  }
})

test('init 支持 mcp 与 all profile 脚手架生成，默认防误覆盖且支持 --force', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-cli-init-'))
  try {
    const mcpFirst = runInit({ targetDir: dir, profile: 'mcp', force: false })
    assert.deepEqual(mcpFirst.written, ['.mcp.json'])
    assert.deepEqual(mcpFirst.skipped, [])
    const mcpCfg = JSON.parse(readFileSync(path.join(dir, '.mcp.json'), 'utf8'))
    assert.equal(mcpCfg.mcpServers['agent-delivery'].command, 'npx')

    writeFileSync(path.join(dir, '.mcp.json'), '{"custom":true}\n', 'utf8')
    const allSecond = runInit({ targetDir: dir, profile: 'all', force: false })
    assert.deepEqual(allSecond.skipped, ['.mcp.json'])
    assert.equal(readFileSync(path.join(dir, '.mcp.json'), 'utf8'), '{"custom":true}\n')
    for (const rel of [
      '.github/workflows/agent-delivery-risk-gate.yml',
      '.gitea/workflows/agent-delivery-risk-gate.yml',
      '.forgejo/workflows/agent-delivery-risk-gate.yml',
      'ops/blue-green/.env.example',
      'ops/prometheus/delivery-alerts.yml',
    ]) {
      assert.ok(allSecond.written.includes(rel), `应生成模板: ${rel}`)
      assert.ok(existsSync(path.join(dir, rel)), `目标文件应存在: ${rel}`)
    }

    const forced = runInit({ targetDir: dir, profile: 'mcp', force: true })
    assert.deepEqual(forced.overwritten, ['.mcp.json'])
    const restored = JSON.parse(readFileSync(path.join(dir, '.mcp.json'), 'utf8'))
    assert.ok(restored.mcpServers['agent-delivery'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('risk 对 L0/I0 安全改动返回 exit 0，对 I2 基建改动返回 exit 2', () => {
  const { repo, baseSha, safeSha, riskySha } = setupRiskRepo()
  try {
    const directSafe = runRisk({ repoRoot: repo, baseRef: baseSha, headRef: safeSha })
    assert.equal(directSafe.migrationLevel, 'L0')
    assert.equal(directSafe.infraLevel, 'I0')
    assert.equal(directSafe.autoDeployEligible, true)

    const procSafe = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'risk', '--repo', repo, '--base', baseSha, '--head', safeSha, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(procSafe.status, 0, procSafe.stderr)
    assert.equal(JSON.parse(procSafe.stdout).recommendedAction, 'auto-merge-and-deploy')

    const procRisky = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'risk', '--repo', repo, '--base', baseSha, '--head', riskySha, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(procRisky.status, 2, procRisky.stderr)
    const parsedRisky = JSON.parse(procRisky.stdout)
    assert.equal(parsedRisky.infraLevel, 'I2')
    assert.equal(parsedRisky.autoDeployEligible, false)
    assert.equal(parsedRisky.requiresManualApproval, true)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('未知子命令与缺参返回非零退出码 1', () => {
  const badSub = spawnSync(process.execPath, [CLI_ENTRY, 'bogus'], { encoding: 'utf8' })
  assert.equal(badSub.status, 1)

  const missingBase = spawnSync(process.execPath, [CLI_ENTRY, 'risk'], { encoding: 'utf8' })
  assert.equal(missingBase.status, 1)
})

test('antigravity-ignore 子命令与 init --antigravity-ignore 端到端行为符合规格', () => {
  const { repo } = setupRiskRepo()
  const initOnly = mkdtempSync(path.join(tmpdir(), 'oss-cli-init-plain-'))
  try {
    // 写入模式 + --git-exclude
    const gen = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'antigravity-ignore', '--target', repo, '--stacks', 'rust,go', '--git-exclude', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(gen.status, 0, gen.stderr)
    const genJson = JSON.parse(gen.stdout)
    assert.equal(genJson.ok, true)
    assert.deepEqual(genJson.stacks, ['baseline', 'rust', 'go'])
    assert.equal(genJson.gitExclude.status, 'added')
    assert.equal(existsSync(path.join(repo, '.antigravityignore')), true)
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(),
      '',
    )

    // --check 对齐返回 exit 0
    const checkOk = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'antigravity-ignore', '--target', repo, '--stacks', 'rust,go', '--git-exclude', '--check', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(checkOk.status, 0, checkOk.stderr)
    assert.equal(JSON.parse(checkOk.stdout).status, 'aligned')

    // 手动篡改受控区块内内容触发 --check exit 2
    const ignorePath = path.join(repo, '.antigravityignore')
    writeFileSync(ignorePath, readFileSync(ignorePath, 'utf8').replace('vendor/', 'vendor-changed/'), 'utf8')
    const checkDrift = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'antigravity-ignore', '--target', repo, '--stacks', 'rust,go', '--check', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(checkDrift.status, 2, checkDrift.stderr)
    assert.equal(JSON.parse(checkDrift.stdout).status, 'drifted')

    // --stdout 输出受控区块
    const stdoutRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'antigravity-ignore', '--target', repo, '--stacks', 'node', '--stdout'],
      { encoding: 'utf8' },
    )
    assert.equal(stdoutRes.status, 0, stdoutRes.stderr)
    assert.match(stdoutRes.stdout, /# BEGIN AGENT-DELIVERY-ANTIGRAVITY-IGNORE/)
    assert.match(stdoutRes.stdout, /\*\*\/node_modules\//)

    // --audit 与别名 --repo/--exclude-local 返回覆盖诊断
    mkdirSync(path.join(repo, 'node_modules'), { recursive: true })
    writeFileSync(path.join(repo, 'package.json'), '{}', 'utf8')
    const auditRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'antigravity-ignore', '--repo', repo, '--audit', '--exclude-local', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(auditRes.status, 0, auditRes.stderr)
    const auditJson = JSON.parse(auditRes.stdout)
    assert.equal(auditJson.gitExclude.status, 'already_present')
    assert.deepEqual(auditJson.audit.missingHighNoiseDirs, ['node_modules/'])

    // init 默认 profile=all 不生成 .antigravityignore
    const plainRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', '--target', initOnly, '--profile', 'all', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(plainRes.status, 0, plainRes.stderr)
    assert.equal(existsSync(path.join(initOnly, '.antigravityignore')), false)
    assert.equal('antigravityIgnore' in JSON.parse(plainRes.stdout), false)

    // init --profile mcp --antigravity-ignore 联动生成
    const linkedRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', '--target', initOnly, '--profile', 'mcp', '--antigravity-ignore', '--stacks', 'node', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(linkedRes.status, 0, linkedRes.stderr)
    const linkedJson = JSON.parse(linkedRes.stdout)
    assert.equal(linkedJson.antigravityIgnore.status, 'created')
    assert.equal(existsSync(path.join(initOnly, '.antigravityignore')), true)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(initOnly, { recursive: true, force: true })
  }
})

test('workflow-lint 子命令支持多路径扫描、--strict、--json 与参数校验', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-cli-wf-lint-'))
  try {
    const cleanFile = path.join(dir, 'clean.py')
    const warnFile = path.join(dir, 'warn.py')
    const errFile = path.join(dir, 'error.py')
    writeFileSync(
      cleanFile,
      'res = await parallel(["a"], lambda x: agent(x, {"type": "string"}, model="flash"))\nlog(res)\n',
      'utf8',
    )
    writeFileSync(
      warnFile,
      'res = await parallel(["a"], lambda x: agent(x, {"type": "string"}))\nlog(res)\n',
      'utf8',
    )
    writeFileSync(errFile, 'from .local_helper import run\n', 'utf8')

    const cleanRes = spawnSync(process.execPath, [CLI_ENTRY, 'workflow-lint', cleanFile, '--strict', '--json'], {
      encoding: 'utf8',
    })
    assert.equal(cleanRes.status, 0, cleanRes.stderr)
    const cleanJson = JSON.parse(cleanRes.stdout)
    assert.equal(cleanJson.ok, true)
    assert.equal(cleanJson.counts.error, 0)
    assert.equal(cleanJson.counts.warn, 0)

    const warnPass = spawnSync(process.execPath, [CLI_ENTRY, 'workflow-lint', cleanFile, warnFile, '--json'], {
      encoding: 'utf8',
    })
    assert.equal(warnPass.status, 0, warnPass.stderr)
    const warnPassJson = JSON.parse(warnPass.stdout)
    assert.equal(warnPassJson.counts.files, 2)
    assert.equal(warnPassJson.counts.warn, 1)
    assert.equal(warnPassJson.ok, true)

    const warnStrict = spawnSync(process.execPath, [CLI_ENTRY, 'workflow-lint', warnFile, '--strict', '--json'], {
      encoding: 'utf8',
    })
    assert.equal(warnStrict.status, 1)
    assert.equal(JSON.parse(warnStrict.stdout).ok, false)

    const errRes = spawnSync(process.execPath, [CLI_ENTRY, 'workflow-lint', errFile], { encoding: 'utf8' })
    assert.equal(errRes.status, 1)
    assert.match(errRes.stdout, /WF002/)
    assert.match(errRes.stdout, /workflow-lint: FAIL/)

    const missingPathArg = spawnSync(process.execPath, [CLI_ENTRY, 'workflow-lint'], { encoding: 'utf8' })
    assert.equal(missingPathArg.status, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agy-lint 子命令支持目录扫描、--strict、--json 与错误码', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-cli-agy-lint-'))
  try {
    mkdirSync(path.join(dir, 'skills', 'demo'), { recursive: true })
    writeFileSync(
      path.join(dir, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Replace with description\n---\n# Demo\n',
      'utf8',
    )

    const warnPass = spawnSync(process.execPath, [CLI_ENTRY, 'agy-lint', dir, '--json'], { encoding: 'utf8' })
    assert.equal(warnPass.status, 0, warnPass.stderr)
    const warnJson = JSON.parse(warnPass.stdout)
    assert.equal(warnJson.ok, true)
    assert.equal(warnJson.counts.error, 0)
    assert.equal(warnJson.counts.warn, 1)
    assert.equal(warnJson.score, 95)

    const warnStrict = spawnSync(process.execPath, [CLI_ENTRY, 'agy-lint', dir, '--strict', '--json'], { encoding: 'utf8' })
    assert.equal(warnStrict.status, 1)
    assert.equal(JSON.parse(warnStrict.stdout).ok, false)

    writeFileSync(
      path.join(dir, 'plugin.json'),
      JSON.stringify({ name: 'bad-pkg', description: 'Invalid key test', keywords: ['invalid'] }),
      'utf8',
    )
    const errRes = spawnSync(process.execPath, [CLI_ENTRY, 'agy-lint', dir], { encoding: 'utf8' })
    assert.equal(errRes.status, 1)
    assert.match(errRes.stdout, /PL001/)
    assert.match(errRes.stdout, /agy-lint: FAIL/)

    const extraPositional = spawnSync(process.execPath, [CLI_ENTRY, 'agy-lint', dir, dir], { encoding: 'utf8' })
    assert.equal(extraPositional.status, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agy-scaffold 子命令默认 dry-run，支持 --apply、--profile full 与参数校验', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-cli-agy-scaffold-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }), 'utf8')

    const dryRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-scaffold', dir, '--profile', 'full', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(dryRes.status, 0, dryRes.stderr)
    const dryJson = JSON.parse(dryRes.stdout)
    assert.equal(dryJson.dryRun, true)
    assert.equal(existsSync(path.join(dir, 'AGENTS.md')), false)
    assert.equal(existsSync(path.join(dir, '.agents', 'hooks.json')), false)

    const applyRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-scaffold', dir, '--profile', 'full', '--apply', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(applyRes.status, 0, applyRes.stderr)
    const applyJson = JSON.parse(applyRes.stdout)
    assert.equal(applyJson.dryRun, false)
    assert.ok(applyJson.summary.created > 0)
    assert.equal(existsSync(path.join(dir, 'AGENTS.md')), true)
    assert.equal(existsSync(path.join(dir, '.agents', 'hooks.json')), true)
    assert.equal(existsSync(path.join(dir, '.agents', 'skills.json')), true)

    const lintRes = spawnSync(process.execPath, [CLI_ENTRY, 'agy-lint', dir, '--strict', '--json'], { encoding: 'utf8' })
    assert.equal(lintRes.status, 0, lintRes.stdout || lintRes.stderr)
    assert.equal(JSON.parse(lintRes.stdout).score, 100)

    const conflictRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-scaffold', dir, '--dry-run', '--apply'],
      { encoding: 'utf8' },
    )
    assert.equal(conflictRes.status, 1)

    const extraPositional = spawnSync(process.execPath, [CLI_ENTRY, 'agy-scaffold', dir, dir], { encoding: 'utf8' })
    assert.equal(extraPositional.status, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agy-migrate 子命令默认只读 dry-run，支持 --apply 渐进式拆分并生成备份', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-cli-agy-migrate-'))
  try {
    const bloated = [
      '# Legacy Project Guide',
      '',
      '## Core Rules',
      '',
      '- Always run unit tests before committing.',
      '',
      '## Deployment Manual',
      '',
      'Detailed runbook line. '.repeat(600),
      '',
    ].join('\n')
    writeFileSync(path.join(dir, 'CLAUDE.md'), bloated, 'utf8')

    const dryRes = spawnSync(process.execPath, [CLI_ENTRY, 'agy-migrate', dir, '--json'], { encoding: 'utf8' })
    assert.equal(dryRes.status, 0, dryRes.stderr)
    const dryJson = JSON.parse(dryRes.stdout)
    assert.equal(dryJson.dryRun, true)
    assert.equal(dryJson.apply, false)
    assert.ok(dryJson.metrics.savedBytes > 0)
    assert.equal(existsSync(path.join(dir, 'AGENTS.md')), false)
    assert.equal(existsSync(path.join(dir, '.agents')), false)

    const applyRes = spawnSync(process.execPath, [CLI_ENTRY, 'agy-migrate', dir, '--apply', '--json'], { encoding: 'utf8' })
    assert.equal(applyRes.status, 0, applyRes.stderr)
    const applyJson = JSON.parse(applyRes.stdout)
    assert.equal(applyJson.apply, true)
    assert.equal(existsSync(path.join(dir, 'AGENTS.md')), true)
    assert.ok(applyJson.rules.skillsCreated.length >= 1)

    const conflictRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-migrate', dir, '--dry-run', '--apply'],
      { encoding: 'utf8' },
    )
    assert.equal(conflictRes.status, 1)

    const extraPositional = spawnSync(process.execPath, [CLI_ENTRY, 'agy-migrate', dir, dir], { encoding: 'utf8' })
    assert.equal(extraPositional.status, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agy-mcp-app 子命令默认 dry-run，支持 node/python --apply、--force 与参数校验', () => {
  const nodeDir = mkdtempSync(path.join(tmpdir(), 'oss-cli-agy-mcp-app-node-'))
  const pyDir = mkdtempSync(path.join(tmpdir(), 'oss-cli-agy-mcp-app-py-'))
  try {
    const dryRes = spawnSync(
      process.execPath,
      [
        CLI_ENTRY,
        'agy-mcp-app',
        '--target',
        nodeDir,
        '--name',
        'demo-board',
        '--title',
        'Demo Board',
        '--runtime',
        'node',
        '--dry-run',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(dryRes.status, 0, dryRes.stderr)
    const dryJson = JSON.parse(dryRes.stdout)
    assert.equal(dryJson.dryRun, true)
    assert.equal(dryJson.name, 'demo-board')
    assert.equal(dryJson.runtime, 'node')
    assert.equal(existsSync(path.join(nodeDir, 'plugin.json')), false)
    assert.equal(existsSync(path.join(nodeDir, 'assets', 'app.html')), false)

    const applyNodeRes = spawnSync(
      process.execPath,
      [
        CLI_ENTRY,
        'agy-mcp-app',
        '--target',
        nodeDir,
        '--name',
        'demo-board',
        '--title',
        'Demo Board',
        '--runtime',
        'node',
        '--apply',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(applyNodeRes.status, 0, applyNodeRes.stderr)
    const applyNodeJson = JSON.parse(applyNodeRes.stdout)
    assert.equal(applyNodeJson.dryRun, false)
    assert.equal(applyNodeJson.summary.created, 4)
    assert.equal(existsSync(path.join(nodeDir, 'bin', 'server.mjs')), true)

    const lintNode = spawnSync(process.execPath, [CLI_ENTRY, 'agy-lint', nodeDir, '--strict', '--json'], {
      encoding: 'utf8',
    })
    assert.equal(lintNode.status, 0, lintNode.stdout || lintNode.stderr)
    assert.equal(JSON.parse(lintNode.stdout).score, 100)

    const manifestPath = path.join(nodeDir, 'plugin.json')
    writeFileSync(manifestPath, '{"name":"custom-keep"}\n', 'utf8')
    const skipRes = spawnSync(
      process.execPath,
      [
        CLI_ENTRY,
        'agy-mcp-app',
        '--target',
        nodeDir,
        '--name',
        'demo-board',
        '--title',
        'Demo Board',
        '--apply',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(skipRes.status, 0, skipRes.stderr)
    assert.equal(JSON.parse(skipRes.stdout).summary.skipped, 1)
    assert.equal(readFileSync(manifestPath, 'utf8'), '{"name":"custom-keep"}\n')

    const forceRes = spawnSync(
      process.execPath,
      [
        CLI_ENTRY,
        'agy-mcp-app',
        '--target',
        nodeDir,
        '--name',
        'demo-board',
        '--title',
        'Demo Board',
        '--apply',
        '--force',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(forceRes.status, 0, forceRes.stderr)
    assert.equal(JSON.parse(forceRes.stdout).summary.updated, 1)
    assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).name, 'demo-board')

    const applyPyRes = spawnSync(
      process.execPath,
      [
        CLI_ENTRY,
        'agy-mcp-app',
        '--target',
        pyDir,
        '--name',
        'py-panel',
        '--title',
        'Py Panel',
        '--runtime',
        'python',
        '--apply',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(applyPyRes.status, 0, applyPyRes.stderr)
    assert.equal(existsSync(path.join(pyDir, 'bin', 'server.py')), true)
    const lintPy = spawnSync(process.execPath, [CLI_ENTRY, 'agy-lint', pyDir, '--strict', '--json'], {
      encoding: 'utf8',
    })
    assert.equal(lintPy.status, 0, lintPy.stdout || lintPy.stderr)
    assert.equal(JSON.parse(lintPy.stdout).score, 100)

    const conflictRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-mcp-app', '--target', nodeDir, '--dry-run', '--apply'],
      { encoding: 'utf8' },
    )
    assert.equal(conflictRes.status, 1)

    const badRuntimeRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-mcp-app', '--target', nodeDir, '--runtime', 'ruby'],
      { encoding: 'utf8' },
    )
    assert.equal(badRuntimeRes.status, 1)

    const extraPositional = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-mcp-app', nodeDir, pyDir],
      { encoding: 'utf8' },
    )
    assert.equal(extraPositional.status, 1)
  } finally {
    rmSync(nodeDir, { recursive: true, force: true })
    rmSync(pyDir, { recursive: true, force: true })
  }
})

test('agy-doctor 与 agy-sdk-harness 子命令支持 --json/--markdown/--strict/--dry-run/--apply 与空参拒绝', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oss-cli-agy-w25-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'w25-demo' }), 'utf8')

    // agy-doctor JSON & Markdown
    const docJsonRes = spawnSync(process.execPath, [CLI_ENTRY, 'agy-doctor', dir, '--json'], { encoding: 'utf8' })
    assert.equal(docJsonRes.status, 0, docJsonRes.stdout || docJsonRes.stderr)
    const docReport = JSON.parse(docJsonRes.stdout)
    assert.equal(docReport.schemaVersion, 1)
    assert.equal(docReport.maxScore, 100)
    assert.equal(docReport.dimensionList.length, 5)
    assert.ok(['S', 'A', 'B', 'C', 'D'].includes(docReport.grade))

    const docMdRes = spawnSync(process.execPath, [CLI_ENTRY, 'agy-doctor', '--target', dir, '--markdown'], { encoding: 'utf8' })
    assert.equal(docMdRes.status, 0, docMdRes.stderr)
    assert.match(docMdRes.stdout, /# Antigravity Health Report/)

    // missing .antigravityignore => warning => --strict exits 1
    const docStrictRes = spawnSync(process.execPath, [CLI_ENTRY, 'agy-doctor', dir, '--strict'], { encoding: 'utf8' })
    assert.equal(docStrictRes.status, 1)

    const docEmptyTarget = spawnSync(process.execPath, [CLI_ENTRY, 'agy-doctor', '--target='], { encoding: 'utf8' })
    assert.equal(docEmptyTarget.status, 1)

    // agy-sdk-harness dry-run default + --apply
    const hDryRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-sdk-harness', dir, '--suite-name', 'ci-smoke', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(hDryRes.status, 0, hDryRes.stderr)
    const hDry = JSON.parse(hDryRes.stdout)
    assert.equal(hDry.dryRun, true)
    assert.equal(hDry.summary.created, 0)
    assert.equal(hDry.summary.wouldCreate, 5)
    assert.equal(existsSync(path.join(dir, 'ci-smoke')), false)

    const hApplyRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-sdk-harness', '--target', dir, '--suite-name', 'ci-smoke', '--apply', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(hApplyRes.status, 0, hApplyRes.stderr)
    const hApply = JSON.parse(hApplyRes.stdout)
    assert.equal(hApply.dryRun, false)
    assert.equal(hApply.summary.created, 5)
    assert.equal(existsSync(path.join(dir, 'ci-smoke', 'run_eval.py')), true)

    const hConflictRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-sdk-harness', dir, '--dry-run', '--apply'],
      { encoding: 'utf8' },
    )
    assert.equal(hConflictRes.status, 1)

    const hEmptyTarget = spawnSync(process.execPath, [CLI_ENTRY, 'agy-sdk-harness', '--target='], { encoding: 'utf8' })
    assert.equal(hEmptyTarget.status, 1)

    const transcriptPath = path.join(dir, 'transcript.jsonl')
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          timestamp: '2026-12-27T00:00:00Z',
          model: 'gemini-pro',
          usage: { input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 200 },
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          timestamp: '2026-12-27T00:00:10Z',
          model: 'gemini-pro',
          usage: { input_tokens: 500, cache_read_tokens: 9500, output_tokens: 150 },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const trajJson = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-trajectory', transcriptPath, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(trajJson.status, 0, trajJson.stderr)
    const trajReport = JSON.parse(trajJson.stdout)
    assert.equal(trajReport.ok, true)
    assert.equal(trajReport.summary.weightedCacheHitPct, 92.5)

    const trajText = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-trajectory', transcriptPath],
      { encoding: 'utf8' },
    )
    assert.equal(trajText.status, 0, trajText.stderr)
    assert.match(trajText.stdout, /KV Cache|Weighted/i)

    const trajMissing = spawnSync(process.execPath, [CLI_ENTRY, 'agy-trajectory'], { encoding: 'utf8' })
    assert.equal(trajMissing.status, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI agy-sandbox indexes large output and supports search/slice/stats/prune', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-cli-sandbox-'))
  try {
    const sbDir = path.join(dir, 'sb')
    const runRes = spawnSync(
      process.execPath,
      [
        CLI_ENTRY,
        'agy-sandbox',
        'run',
        '--dir',
        sbDir,
        '--backend',
        'jsonl',
        '--threshold',
        '512',
        '--json',
        '--',
        process.execPath,
        '-e',
        'for (let i = 1; i <= 60; i++) console.log(`row ${i}: ${i === 42 ? "alpha_sentinel" : "padding_data_0123456789"}`)',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(runRes.status, 0, runRes.stderr)
    const runJson = JSON.parse(runRes.stdout)
    assert.equal(runJson.sandboxed, true)
    assert.ok(runJson.summaryBytes < 600)

    const searchRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-sandbox', 'search', runJson.runId, 'alpha_sentinel', '--dir', sbDir],
      { encoding: 'utf8' },
    )
    assert.equal(searchRes.status, 0, searchRes.stderr)
    assert.equal(JSON.parse(searchRes.stdout).totalMatches, 1)

    const sliceRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-sandbox', 'slice', runJson.runId, '41', '43', '--dir', sbDir],
      { encoding: 'utf8' },
    )
    assert.equal(sliceRes.status, 0, sliceRes.stderr)
    assert.match(JSON.parse(sliceRes.stdout).content, /alpha_sentinel/)

    const statsRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-sandbox', 'stats', '--dir', sbDir],
      { encoding: 'utf8' },
    )
    assert.equal(statsRes.status, 0, statsRes.stderr)
    assert.equal(JSON.parse(statsRes.stdout).runCount, 1)

    const pruneRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'agy-sandbox', 'prune', '--dir', sbDir, '--max-runs', '0'],
      { encoding: 'utf8' },
    )
    assert.equal(pruneRes.status, 0, pruneRes.stderr)
    assert.equal(JSON.parse(pruneRes.stdout).prunedCount, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
