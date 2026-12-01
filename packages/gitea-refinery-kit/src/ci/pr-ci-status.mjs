// 精确提交的只读 CI 交接快照；一次调用即返回，不轮询、不重跑、不合并。
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SHA = /^[a-f0-9]{40}$/i
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const TERMINAL = new Set(['ready', 'failed', 'superseded', 'merged', 'closed'])
const GATE = 'CI 全量门禁'

function latestRun(runs, number, head) {
  if (!Array.isArray(runs)) throw new Error('缺少完整 CI 查询结果')
  const candidates = runs.filter(run => run.event === 'pull_request'
    && run.head_sha?.toLowerCase() === head.toLowerCase()
    && run.pull_requests?.some(item => item.number === number))
  for (const run of candidates) {
    if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !Number.isFinite(Date.parse(run.created_at))) {
      throw new Error('CI 运行身份元数据不完整')
    }
  }
  return candidates.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)[0]
}

export function evaluateSnapshot({ repo, pr, runs, jobs = [], expectedHead, previous, unstableRun = false }) {
  if (!REPO.test(repo ?? '') || !Number.isSafeInteger(pr?.number) || pr.number < 1 || !SHA.test(expectedHead ?? '') || !SHA.test(pr?.head?.sha ?? '') || typeof pr?.draft !== 'boolean') {
    throw new Error('PR 元数据或期望 SHA 缺失，拒绝判定通过')
  }
  const snapshot = {
    schemaVersion: 1,
    repository: repo,
    pr: pr.number,
    expectedHead: expectedHead.toLowerCase(),
    actualHead: pr.head.sha.toLowerCase(),
    url: pr.html_url,
    // ready 只表示本 CI 门禁通过；审批与合并授权另行核验。
    mergeAuthorized: false,
  }
  const finish = (state, reason, details = {}) => {
    const result = { ...snapshot, ...details, state, reason }
    const fingerprint = JSON.stringify([result.repository, result.pr, result.expectedHead, result.actualHead, state, result.runId, result.attempt, result.failures])
    return { ...result, fingerprint, notify: TERMINAL.has(state) && fingerprint !== previous?.fingerprint }
  }
  if (snapshot.actualHead !== snapshot.expectedHead) return finish('superseded', 'PR 提交已更新；旧 SHA 的结果作废，重新交接新 SHA')
  if (pr.state === 'closed') return finish(pr.merged ? 'merged' : 'closed', pr.merged ? '该提交已合入' : 'PR 已关闭且未合入')
  if (pr.state !== 'open') throw new Error('PR 状态无法识别')
  if (pr.draft) return finish('draft', '草稿阶段；开发会话可继续工作，Ready 后再验完整门禁')
  if (unstableRun) return finish('waiting', '查询期间同 SHA 的最新 CI 或重跑批次发生变化，下次重新采样；旧绿色不放行')
  if (!Array.isArray(runs) || !Array.isArray(jobs)) throw new Error('缺少完整 CI 查询结果')
  const run = latestRun(runs, pr.number, expectedHead)
  if (!run) return finish('waiting', '该 PR 的精确 SHA 尚无 CI；不要复用其他 PR 或旧提交的结果')
  const details = { runId: run.id, attempt: run.run_attempt, runUrl: run.html_url }
  if (jobs.some(job => job.run_id !== run.id)) throw new Error('Jobs 与最新 CI run 不一致')
  if (run.status !== 'completed') return finish('running', 'CI 尚未终止；结束本轮查询，不占用本机计算名额等待', details)
  if (run.conclusion !== 'success') {
    return finish('failed', `CI 终态为 ${run.conclusion ?? '未知'}；交回原任务处理，不自动重跑`, {
      ...details,
      failures: jobs.filter(job => ['failure', 'cancelled', 'timed_out', 'action_required'].includes(job.conclusion))
        .map(job => ({ name: job.name, conclusion: job.conclusion, url: job.html_url })),
    })
  }
  const gate = jobs.filter(job => job.name === GATE)
  if (gate.length !== 1 || gate[0].status !== 'completed' || gate[0].conclusion !== 'success') {
    return finish('failed', 'CI 缺少唯一且成功的全量门禁；旧流程、skipped 或不完整结果不能放行', details)
  }
  return finish('ready', '精确 SHA 的最新 CI 与全量门禁均成功；仍需核验审批、范围和合并授权', details)
}

function api(endpoint) {
  const raw = execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })
  return JSON.parse(raw)
}

function collection(endpoint, key) {
  const items = []
  for (let page = 1; page <= 10; page++) {
    const data = api(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    if (!Array.isArray(data[key]) || !Number.isInteger(data.total_count)) throw new Error(`API 集合 ${key} 格式错误`)
    items.push(...data[key])
    if (items.length >= data.total_count) return items
    if (data[key].length === 0) throw new Error(`API 集合 ${key} 被截断`)
  }
  throw new Error(`API 集合 ${key} 超过分页上限，拒绝部分结果`)
}

export function collectSnapshot({ repo, number, expectedHead, previous, get = api, list = collection }) {
  if (!REPO.test(repo ?? '') || !Number.isSafeInteger(number) || number < 1 || !SHA.test(expectedHead ?? '')) {
    throw new Error('需要合法 --repo owner/name、--pr 正整数、--head 40 位 SHA')
  }
  const endpoint = `repos/${repo}`
  const pr = get(`${endpoint}/pulls/${number}`)
  if (pr.number !== number) throw new Error('API 返回了另一条 PR')
  if (pr.state === 'closed' || pr.draft || pr.head?.sha?.toLowerCase() !== expectedHead.toLowerCase()) {
    return evaluateSnapshot({ repo, pr, runs: [], expectedHead, previous })
  }
  const runs = list(`${endpoint}/actions/workflows/ci.yml/runs?head_sha=${expectedHead}&event=pull_request`, 'workflow_runs')
  const selected = latestRun(runs, number, expectedHead)
  const jobs = selected ? list(`${endpoint}/actions/runs/${selected.id}/jobs?filter=latest`, 'jobs') : []
  const freshRuns = list(`${endpoint}/actions/workflows/ci.yml/runs?head_sha=${expectedHead}&event=pull_request`, 'workflow_runs')
  const latest = latestRun(freshRuns, number, expectedHead)
  const identity = run => JSON.stringify(run && [run.id, run.run_attempt, run.status, run.conclusion])
  // 网络查询期间可能有新提交或转草稿，返回前再次确认，防止旧结果覆盖新状态。
  const current = get(`${endpoint}/pulls/${number}`)
  if (current.number !== number) throw new Error('复查返回了另一条 PR')
  return evaluateSnapshot({ repo, pr: current, runs, jobs, expectedHead, previous, unstableRun: identity(selected) !== identity(latest) })
}

export function validateOutput(path) {
  const output = resolve(path)
  if (extname(output).toLowerCase() !== '.json') throw new Error('交接输出必须是仓外 .json')
  if (existsSync(output) && lstatSync(output).isSymbolicLink()) throw new Error('交接输出不能是符号链接')
  let ancestor = dirname(output)
  while (!existsSync(ancestor)) ancestor = dirname(ancestor)
  ancestor = realpathSync(ancestor)
  for (;;) {
    if (existsSync(join(ancestor, '.git'))) throw new Error('交接输出必须位于所有 Git 工作区之外')
    const parent = dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  return output
}

export function validatePreviousSnapshot(value, repo, number) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 || value.repository !== repo || value.pr !== number || typeof value.fingerprint !== 'string') {
    throw new Error('已有文件不是该仓库和 PR 的交接快照，拒绝覆盖')
  }
}

function main(args) {
  const options = {}
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--require-ready') { options.requireReady = true; continue }
    if (!['--repo', '--pr', '--head', '--output'].includes(flag) || options[flag] !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error('用法：--repo owner/name --pr 编号 --head 精确SHA [--output 仓外JSON路径] [--require-ready]')
    }
    options[flag] = args[++i]
  }
  let previous
  const output = options['--output'] ? validateOutput(options['--output']) : null
  if (output) {
    try {
      previous = JSON.parse(readFileSync(output, 'utf8'))
      validatePreviousSnapshot(previous, options['--repo'], Number(options['--pr']))
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('已有交接快照不可读，拒绝覆盖')
    }
  }
  const result = collectSnapshot({ repo: options['--repo'], number: Number(options['--pr']), expectedHead: options['--head'], previous })
  const rendered = `${JSON.stringify({ ...result, checkedAt: new Date().toISOString() }, null, 2)}\n`
  if (output) {
    mkdirSync(dirname(output), { recursive: true })
    validateOutput(output)
    const temporary = `${output}.${process.pid}.writing`
    writeFileSync(temporary, rendered, { flag: 'wx' })
    renameSync(temporary, output)
  }
  process.stdout.write(rendered)
  if (options.requireReady && result.state !== 'ready') {
    process.exitCode = ['superseded', 'closed', 'merged'].includes(result.state) ? 4 : result.state === 'failed' ? 1 : 3
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)) } catch (error) {
    // 不回显 gh 错误的 stderr、响应正文或环境，避免私有数据和认证信息进日志。
    console.error(`CI 快照失败：${error.message?.startsWith('Command failed:') ? 'GitHub 查询失败，保留旧快照；检查连接与权限' : error.message}`)
    process.exitCode = 2
  }
}
