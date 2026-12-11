#!/usr/bin/env node

// 零第三方依赖 Multi-Forge 双生态适配层（Gitea / Forgejo / GitHub）。
// 统一封装仓库检测、Base URL 安全归一化、最小权限令牌读取、PR 查询/评论/合并及提交检查归一。

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SUPPORTED_FORGES = ['gitea', 'forgejo', 'github']
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const MERGE_METHODS = new Set(['merge', 'squash', 'rebase'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const CHECK_RUN_PASS_CONCLUSIONS = new Set(['success', 'neutral', 'skipped'])

export function detectForgeType({ baseUrl = '', forgeType = '' } = {}) {
  const explicit = String(forgeType || '').trim().toLowerCase()
  if (explicit) {
    if (!SUPPORTED_FORGES.includes(explicit)) {
      throw new Error(`不支持的 Forge 类型: ${forgeType}（可选: ${SUPPORTED_FORGES.join(', ')}）`)
    }
    return explicit
  }

  const rawUrl = String(baseUrl || '').trim().toLowerCase()
  if (!rawUrl) {
    return 'gitea'
  }
  if (
    rawUrl.includes('api.github.com') ||
    /^https?:\/\/(?:www\.)?github\.com(?:\/|$)/.test(rawUrl) ||
    rawUrl.includes('/api/v3')
  ) {
    return 'github'
  }
  if (rawUrl.includes('forgejo') || rawUrl.includes('codeberg.org')) {
    return 'forgejo'
  }
  return 'gitea'
}

export function normalizeBaseUrl({ forgeType = '', baseUrl = '' } = {}) {
  const resolvedForge = detectForgeType({ baseUrl, forgeType })
  const raw = String(baseUrl || '').trim()

  if (!raw) {
    if (resolvedForge === 'github') {
      return 'https://api.github.com'
    }
    throw new Error(`${resolvedForge} 模式必须提供 --base-url 或配置对应环境变量`)
  }

  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`无效的 Forge URL: ${raw}`)
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`不支持的 URL 协议（仅允许 https/http）: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('安全红线：禁止在 URL 中内嵌用户名或凭据，请改用 tokenFile 或环境变量')
  }
  const hostnameLower = parsed.hostname.toLowerCase()
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(hostnameLower)) {
    throw new Error(`安全红线：非本地回环地址必须使用 HTTPS: ${raw}`)
  }

  if (resolvedForge === 'github' && (hostnameLower === 'github.com' || hostnameLower === 'www.github.com')) {
    return 'https://api.github.com'
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return cleanPath && cleanPath !== '/' ? `${parsed.origin}${cleanPath}` : parsed.origin
}

function readTokenFileValue(filePath) {
  const target = resolve(String(filePath).trim())
  const val = readFileSync(target, 'utf8').trim()
  if (!val) {
    throw new Error(`令牌文件为空: ${target}`)
  }
  return val
}

export function resolveAuthToken({ forgeType = 'gitea', env = process.env, token = '', tokenFile = '' } = {}) {
  const resolvedForge = detectForgeType({ forgeType })

  const explicitFile = String(tokenFile || '').trim()
  if (explicitFile) {
    return readTokenFileValue(explicitFile)
  }

  const directToken = String(token || '').trim()
  if (directToken) {
    return directToken
  }

  const envMap = env || {}
  const fileKeysByForge = {
    github: ['GITHUB_TOKEN_FILE'],
    forgejo: ['FORGEJO_TOKEN_FILE', 'GITEA_TOKEN_FILE'],
    gitea: ['GITEA_TOKEN_FILE'],
  }
  for (const key of fileKeysByForge[resolvedForge] || []) {
    const p = String(envMap[key] || '').trim()
    if (p) {
      return readTokenFileValue(p)
    }
  }

  const tokenKeysByForge = {
    github: ['GITHUB_TOKEN', 'GH_TOKEN'],
    forgejo: ['FORGEJO_TOKEN', 'GITEA_TOKEN'],
    gitea: ['GITEA_TOKEN'],
  }
  for (const key of tokenKeysByForge[resolvedForge] || []) {
    const v = String(envMap[key] || '').trim()
    if (v) {
      return v
    }
  }

  return ''
}

function mapStatusState(rawState) {
  const s = String(rawState || '').trim().toLowerCase()
  if (s === 'success') return 'success'
  if (s === 'pending' || s === 'queued' || s === 'in_progress') return 'pending'
  return 'failure'
}

function mapCheckRunState(run) {
  const status = String(run?.status || '').trim().toLowerCase()
  const conclusion = String(run?.conclusion || '').trim().toLowerCase()
  if (status !== 'completed') {
    return 'pending'
  }
  return CHECK_RUN_PASS_CONCLUSIONS.has(conclusion) ? 'success' : 'failure'
}

function mergeStateFailClosed(prevState, nextState) {
  if (prevState === 'failure' || nextState === 'failure') return 'failure'
  if (prevState === 'pending' || nextState === 'pending') return 'pending'
  return 'success'
}

export function normalizeCommitChecks({
  forgeType = 'gitea',
  requiredContext = '',
  commitStatuses = [],
  checkRuns = [],
} = {}) {
  const resolvedForge = detectForgeType({ forgeType })
  const byName = new Map()

  const upsertCheck = (rawName, state, rawState, source, url = '') => {
    const name = String(rawName || '').trim()
    if (!name) return
    const existing = byName.get(name)
    if (!existing) {
      byName.set(name, {
        name,
        state,
        rawState,
        source,
        url: String(url || ''),
      })
      return
    }
    byName.set(name, {
      name,
      state: mergeStateFailClosed(existing.state, state),
      rawState: state === 'failure' ? rawState : existing.rawState,
      source: existing.source === source ? source : `${existing.source}+${source}`,
      url: String(url || existing.url || ''),
    })
  }

  for (const item of Array.isArray(commitStatuses) ? commitStatuses : []) {
    const state = mapStatusState(item?.state)
    upsertCheck(
      item?.context || item?.name,
      state,
      String(item?.state || '').toLowerCase() || state,
      'commit-status',
      item?.target_url || item?.url,
    )
  }

  for (const run of Array.isArray(checkRuns) ? checkRuns : []) {
    const state = mapCheckRunState(run)
    const rawState = run?.status === 'completed' ? String(run?.conclusion || 'failure') : String(run?.status || 'pending')
    upsertCheck(
      run?.name,
      state,
      rawState.toLowerCase(),
      'check-run',
      run?.html_url || run?.details_url,
    )
  }

  const checks = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const failedChecks = checks.filter((c) => c.state === 'failure')
  const pendingChecks = checks.filter((c) => c.state === 'pending')

  let overallState = 'success'
  if (failedChecks.length > 0) {
    overallState = 'failure'
  } else if (pendingChecks.length > 0 || checks.length === 0) {
    overallState = 'pending'
  }

  const req = String(requiredContext || '').trim()
  const matchedRequired = req ? checks.find((c) => c.name === req) : null
  const requiredContextMet = req
    ? Boolean(matchedRequired && matchedRequired.state === 'success')
    : overallState === 'success'

  return {
    forgeType: resolvedForge,
    overallState,
    requiredContext: req,
    requiredContextMet,
    checks,
    failedChecks,
    pendingChecks,
  }
}

export function createForgeClient({
  forgeType = '',
  baseUrl = '',
  repo = '',
  token = '',
  tokenFile = '',
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const repoSlug = String(repo || '').trim()
  if (!REPO_SLUG_RE.test(repoSlug)) {
    throw new Error(`仓库标识必须为 owner/repo 格式，收到: ${repo || '<空>'}`)
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('缺少可用的 fetch 实现')
  }

  const resolvedForge = detectForgeType({ baseUrl, forgeType })
  const normalizedBaseUrl = normalizeBaseUrl({ forgeType: resolvedForge, baseUrl })
  const authToken = resolveAuthToken({ forgeType: resolvedForge, env, token, tokenFile })
  const apiRoot = resolvedForge === 'github' ? normalizedBaseUrl : `${normalizedBaseUrl}/api/v1`
  const [owner, repoName] = repoSlug.split('/')

  const buildHeaders = (hasBody = false) => {
    const headers = {
      'User-Agent': 'agent-delivery-kit',
      Accept: resolvedForge === 'github' ? 'application/vnd.github+json' : 'application/json',
    }
    if (resolvedForge === 'github') {
      headers['X-GitHub-Api-Version'] = '2022-11-28'
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`
      }
    } else if (authToken) {
      headers.Authorization = `token ${authToken}`
    }
    if (hasBody) {
      headers['Content-Type'] = 'application/json'
    }
    return headers
  }

  const requestJson = async (method, apiPath, bodyObj = undefined) => {
    const url = `${apiRoot}${apiPath}`
    const hasBody = bodyObj !== undefined
    const res = await fetchImpl(url, {
      method,
      headers: buildHeaders(hasBody),
      body: hasBody ? JSON.stringify(bodyObj) : undefined,
    })
    const rawText = typeof res.text === 'function' ? await res.text() : ''
    let data = null
    if (rawText) {
      try {
        data = JSON.parse(rawText)
      } catch {
        data = { rawText }
      }
    }
    if (!res.ok) {
      const msg = data?.message || rawText || `HTTP ${res.status}`
      throw new Error(`Forge API 请求失败 (${resolvedForge} ${method} ${apiPath} -> ${res.status}): ${msg}`)
    }
    return data
  }

  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`

  return {
    forgeType: resolvedForge,
    baseUrl: normalizedBaseUrl,
    apiRoot,
    repo: repoSlug,

    async listOpenPullRequests({ base = '', limit = 50 } = {}) {
      const perPage = Math.max(1, Math.min(100, Number(limit) || 50))
      const baseRef = String(base || '').trim()
      if (resolvedForge === 'github') {
        const qs = new URLSearchParams({ state: 'open', per_page: String(perPage) })
        if (baseRef) qs.set('base', baseRef)
        const list = await requestJson('GET', `${repoPath}/pulls?${qs.toString()}`)
        return Array.isArray(list) ? list : []
      }
      const qs = new URLSearchParams({ state: 'open', limit: String(perPage) })
      const list = await requestJson('GET', `${repoPath}/pulls?${qs.toString()}`)
      const items = Array.isArray(list) ? list : []
      return baseRef ? items.filter((pr) => pr?.base?.ref === baseRef) : items
    },

    async getPullRequest(prNumber) {
      const n = Number(prNumber)
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`无效 PR 编号: ${prNumber}`)
      }
      return requestJson('GET', `${repoPath}/pulls/${n}`)
    },

    async getBranchHeadSha(branch) {
      const cleanBranch = String(branch || '').trim()
      if (!cleanBranch) {
        throw new Error('分支名不能为空')
      }
      const res = await requestJson('GET', `${repoPath}/branches/${encodeURIComponent(cleanBranch)}`)
      const sha = String(
        resolvedForge === 'github' ? res?.commit?.sha || '' : res?.commit?.id || res?.commit?.sha || '',
      )
        .trim()
        .toLowerCase()
      if (!/^[a-f0-9]{40}$/.test(sha)) {
        throw new Error(`分支 ${cleanBranch} 未返回有效 40 位提交 SHA: ${sha || '<空>'}`)
      }
      return sha
    },

    async deleteBranch(branchName) {
      const cleanBranch = String(branchName || '').trim()
      if (!cleanBranch) {
        throw new Error('分支名不能为空')
      }
      if (resolvedForge === 'github') {
        const refPath = cleanBranch
          .split('/')
          .filter(Boolean)
          .map(encodeURIComponent)
          .join('/')
        return requestJson('DELETE', `${repoPath}/git/refs/heads/${refPath}`)
      }
      return requestJson('DELETE', `${repoPath}/branches/${encodeURIComponent(cleanBranch)}`)
    },

    async listPullRequestFiles(prNumber) {
      const n = Number(prNumber)
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`无效 PR 编号: ${prNumber}`)
      }
      const list = await requestJson('GET', `${repoPath}/pulls/${n}/files`)
      return Array.isArray(list) ? list : []
    },

    async getCommitChecks(sha, { requiredContext = '' } = {}) {
      const cleanSha = String(sha || '').trim()
      if (!cleanSha) {
        throw new Error('提交 SHA 不能为空')
      }
      const encodedSha = encodeURIComponent(cleanSha)
      if (resolvedForge === 'github') {
        const [statusRes, runsRes] = await Promise.all([
          requestJson('GET', `${repoPath}/commits/${encodedSha}/status`),
          requestJson('GET', `${repoPath}/commits/${encodedSha}/check-runs`),
        ])
        return normalizeCommitChecks({
          forgeType: resolvedForge,
          requiredContext,
          commitStatuses: Array.isArray(statusRes?.statuses) ? statusRes.statuses : [],
          checkRuns: Array.isArray(runsRes?.check_runs) ? runsRes.check_runs : [],
        })
      }

      const statusRes = await requestJson('GET', `${repoPath}/commits/${encodedSha}/status`)
      const statuses = Array.isArray(statusRes)
        ? statusRes
        : Array.isArray(statusRes?.statuses)
          ? statusRes.statuses
          : []
      return normalizeCommitChecks({
        forgeType: resolvedForge,
        requiredContext,
        commitStatuses: statuses,
      })
    },

    async postPullRequestComment(prNumber, body) {
      const n = Number(prNumber)
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`无效 PR 编号: ${prNumber}`)
      }
      const commentBody = String(body || '').trim()
      if (!commentBody) {
        throw new Error('PR 评论内容不能为空')
      }
      return requestJson('POST', `${repoPath}/issues/${n}/comments`, { body: commentBody })
    },

    async mergePullRequest(
      prNumber,
      { method = 'squash', expectedHeadSha = '', commitTitle = '', deleteBranch = false } = {},
    ) {
      const n = Number(prNumber)
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`无效 PR 编号: ${prNumber}`)
      }
      const cleanMethod = String(method || 'squash').trim().toLowerCase()
      if (!MERGE_METHODS.has(cleanMethod)) {
        throw new Error(`不支持的合并方式: ${method}（可选: merge, squash, rebase）`)
      }
      const headSha = String(expectedHeadSha || '').trim()
      const title = String(commitTitle || '').trim()

      if (resolvedForge === 'github') {
        const payload = { merge_method: cleanMethod }
        if (headSha) payload.sha = headSha
        if (title) payload.commit_title = title
        return requestJson('PUT', `${repoPath}/pulls/${n}/merge`, payload)
      }

      const payload = {
        Do: cleanMethod,
        delete_branch_after_merge: Boolean(deleteBranch),
      }
      if (headSha) payload.head_commit_id = headSha
      if (title) payload.MergeTitleField = title
      return requestJson('POST', `${repoPath}/pulls/${n}/merge`, payload)
    },
  }
}

function parseCliArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eqIdx = arg.indexOf('=')
    let key
    let val
    if (eqIdx >= 0) {
      key = arg.slice(2, eqIdx)
      val = arg.slice(eqIdx + 1)
    } else {
      key = arg.slice(2)
      if (key === 'token') {
        throw new Error('安全红线：禁止通过明文 --token 传入凭据，请改用 --token-file 或 GITHUB_TOKEN / GITEA_TOKEN / FORGEJO_TOKEN 环境变量')
      }
      if (key === 'json' || key === 'help') {
        flags[key] = true
        continue
      }
      val = argv[i + 1]
      if (val === undefined) {
        throw new Error(`参数 --${key} 缺少取值`)
      }
      i += 1
    }
    if (key === 'token') {
      throw new Error('安全红线：禁止通过明文 --token 传入凭据，请改用 --token-file 或 GITHUB_TOKEN / GITEA_TOKEN / FORGEJO_TOKEN 环境变量')
    }
    flags[key] = val
  }
  return { command: positionals[0] || '', flags }
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const { env = process.env, fetchImpl = globalThis.fetch, log = console.log } = deps
  const { command, flags } = parseCliArgs(argv)

  if (!command || command === 'help' || flags.help) {
    log(`用法：
  node scripts/ci/forge-adapter.mjs detect [--base-url <url>] [--forge gitea|forgejo|github] [--json]
  node scripts/ci/forge-adapter.mjs list-prs --repo <owner/repo> [--base-url <url>] [--forge <type>] [--base <branch>] [--token-file <path>] [--json]
  node scripts/ci/forge-adapter.mjs check-pr --repo <owner/repo> --pr <num> [--base-url <url>] [--forge <type>] [--required-context <ctx>] [--token-file <path>] [--json]`)
    return 0
  }

  if (command === 'detect') {
    const forgeType = detectForgeType({ baseUrl: flags['base-url'], forgeType: flags.forge })
    const baseUrl =
      forgeType === 'github' || flags['base-url']
        ? normalizeBaseUrl({ forgeType, baseUrl: flags['base-url'] })
        : ''
    const out = { forgeType, baseUrl }
    log(flags.json ? JSON.stringify(out, null, 2) : `forgeType=${forgeType}${baseUrl ? ` baseUrl=${baseUrl}` : ''}`)
    return 0
  }

  const client = createForgeClient({
    forgeType: flags.forge,
    baseUrl: flags['base-url'],
    repo: flags.repo,
    tokenFile: flags['token-file'],
    env,
    fetchImpl,
  })

  if (command === 'list-prs') {
    const prs = await client.listOpenPullRequests({ base: flags.base || '' })
    const summary = prs.map((p) => ({
      number: p.number,
      title: p.title,
      draft: Boolean(p.draft),
      headRef: p.head?.ref || '',
      headSha: p.head?.sha || '',
      baseRef: p.base?.ref || '',
    }))
    if (flags.json) {
      log(JSON.stringify({ forgeType: client.forgeType, repo: client.repo, count: summary.length, prs: summary }, null, 2))
    } else {
      log(`${client.forgeType} ${client.repo}: ${summary.length} open PR(s)`)
    }
    return 0
  }

  if (command === 'check-pr') {
    const pr = await client.getPullRequest(flags.pr)
    const headSha = pr?.head?.sha || ''
    const checks = await client.getCommitChecks(headSha, { requiredContext: flags['required-context'] || '' })
    const result = {
      forgeType: client.forgeType,
      repo: client.repo,
      pr: pr.number,
      headSha,
      draft: Boolean(pr.draft),
      ...checks,
    }
    if (flags.json) {
      log(JSON.stringify(result, null, 2))
    } else {
      log(`PR #${pr.number} (${client.forgeType}): overall=${checks.overallState}, requiredContextMet=${checks.requiredContextMet}`)
    }
    return 0
  }

  throw new Error(`未知子命令: ${command}`)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  runCli()
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(`✗ ${err.message}`)
      process.exitCode = 1
    })
}
