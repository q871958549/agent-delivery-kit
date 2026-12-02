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
    assert.equal(parsed.repoChecks.contextBudget.fileCount, 2)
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
