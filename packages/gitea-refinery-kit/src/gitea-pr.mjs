#!/usr/bin/env node

// 零第三方依赖、跨平台内网 Gitea PR 协作 CLI（面向开发机与多会话代理，平滑替代 gh pr 高频命令）。
//
// 配置方式（优先级：命令行参数 > 环境变量 > git remote origin 自动推导）：
//   GITEA_URL          受信 HTTPS Gitea 地址（例如 https://git.example.com）
//   GITEA_REPO         仓库全名（例如 acme/demo-platform）
//   GITEA_TOKEN_FILE   推荐：指向仅本人可读的 PAT 文件（避免令牌出现在 shell 历史或进程列表）
//   GITEA_TOKEN        备选：环境变量直接注入令牌（切勿硬编码进仓库）
//   GITEA_CA_CERT      可选：内网私有 CA 证书路径（始终强制开启 TLS 证书校验，绝不跳过验签）
//
// 常用子命令：
//   node scripts/gitea-pr.mjs list [--state open|closed|all] [--json]
//   node scripts/gitea-pr.mjs create --title "..." [--body "..." | --body-file path] [--base master] [--head <branch>] [--json]
//   node scripts/gitea-pr.mjs view <prNumber> [--json]
//   node scripts/gitea-pr.mjs checks <prNumber> [--json]
//   node scripts/gitea-pr.mjs queue [--base master] [--required-context "..."] [--merge-next] [--method squash] [--delete-branch] [--json]
//   node scripts/gitea-pr.mjs merge <prNumber> [--method squash|merge|rebase] [--delete-branch] [--json]
//   node scripts/gitea-pr.mjs label <prNumber> [--add <name>] [--remove <name>] [--list] [--json]

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { fileURLToPath } from 'node:url'

export const DEFAULT_REQUIRED_CONTEXT =
  process.env.GITEA_REQUIRED_CONTEXT ||
  'acme/ci-validator: han-p0-required / han-p0-synthetic-pg18 (pull_request)'

export const DEFAULT_EXCLUSIVE_OVERLAP_PREFIXES = [
  'scripts/ops/gitea-control-plane/',
  'docker/deploy',
  'docker/Caddyfile',
  'docker/lib/blue-green-cutover.sh',
  'docs/pr-to-deployment-optimization-blueprint.md',
]

function normalizeRepoPath(p) {
  return String(p || '').trim().replace(/\\/g, '/')
}

/**
 * 检测待创建的 PR 变更文件集是否与同 base 的开放 PR 高度重叠或命中独占热点前缀。
 */
export function detectOpenPrScopeOverlap(
  candidateFiles,
  openPrsWithFiles,
  {
    overlapThreshold = 0.5,
    exclusivePrefixes = DEFAULT_EXCLUSIVE_OVERLAP_PREFIXES,
  } = {},
) {
  const candidates = [...new Set((candidateFiles || []).map(normalizeRepoPath).filter(Boolean))]
  if (candidates.length === 0 || !Array.isArray(openPrsWithFiles) || openPrsWithFiles.length === 0) {
    return []
  }

  const hits = []
  for (const pr of openPrsWithFiles) {
    const openSet = new Set((pr?.files || []).map(normalizeRepoPath).filter(Boolean))
    if (openSet.size === 0) continue

    const overlapFiles = candidates.filter((file) => openSet.has(file))
    if (overlapFiles.length === 0) continue

    const overlapRatio = overlapFiles.length / candidates.length
    const exclusiveOverlapFiles = overlapFiles.filter((file) =>
      exclusivePrefixes.some((prefix) => file === prefix || file.startsWith(prefix)),
    )
    if ((overlapFiles.length >= 2 && overlapRatio >= overlapThreshold) || exclusiveOverlapFiles.length >= 1) {
      hits.push({
        number: pr.number,
        title: String(pr.title || ''),
        headRef: String(pr.headRef || ''),
        overlapFiles,
        overlapRatio,
        exclusiveOverlapFiles,
      })
    }
  }

  hits.sort(
    (a, b) =>
      b.exclusiveOverlapFiles.length - a.exclusiveOverlapFiles.length ||
      b.overlapRatio - a.overlapRatio ||
      a.number - b.number,
  )
  return hits
}

export function parseRepoFromRemoteUrl(remoteUrl) {
  const trimmed = String(remoteUrl || '').trim()
  if (!trimmed) {
    return null
  }
  if (/^https?:\/\/[^/\s@]+@/i.test(trimmed)) {
    throw new Error('拒绝使用在 URL 中内嵌凭据的远端地址，请改用 GITEA_TOKEN_FILE / GITEA_TOKEN')
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null
  }
  const segments = parsed.pathname
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean)
  if (segments.length < 2) {
    return null
  }
  return {
    baseUrl: `${parsed.protocol}//${parsed.host}`,
    repo: `${segments[segments.length - 2]}/${segments[segments.length - 1]}`,
  }
}

export function validateBaseUrl(baseUrl, { allowHttpLoopback = false } = {}) {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('缺少 Gitea 地址：请设置 GITEA_URL 或传入 --url（或配置 HTTPS git origin）')
  }
  if (/^https?:\/\/[^/\s@]+@/i.test(trimmed)) {
    throw new Error('安全红线：GITEA_URL 禁止内嵌用户名/令牌')
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`无效的 GITEA_URL: ${trimmed}`)
  }
  if (parsed.protocol === 'https:') {
    return `${parsed.protocol}//${parsed.host}`
  }
  if (
    allowHttpLoopback &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  ) {
    return `${parsed.protocol}//${parsed.host}`
  }
  throw new Error('安全红线：Gitea API 地址必须使用 https://（仅本机自测允许 --allow-http-loopback）')
}

export function validateRepoSlug(repo) {
  const trimmed = String(repo || '').trim().replace(/\.git$/i, '')
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`无效的仓库名（需为 OWNER/REPO 格式）: ${repo || '<空>'}`)
  }
  return trimmed
}

export function resolveToken({ env = process.env, tokenFile } = {}) {
  const filePath = tokenFile || env.GITEA_TOKEN_FILE
  if (filePath) {
    const content = readFileSync(filePath, 'utf8').trim()
    if (!content) {
      throw new Error(`令牌文件为空: ${filePath}`)
    }
    return content
  }
  const inline = (env.GITEA_TOKEN || '').trim()
  if (inline) {
    return inline
  }
  throw new Error('缺少 Gitea 访问令牌：请设置 GITEA_TOKEN_FILE（推荐）或 GITEA_TOKEN')
}

export function sanitizeSecret(text, secret) {
  const raw = String(text ?? '')
  if (!secret) {
    return raw
  }
  return raw.split(secret).join('***')
}

export function giteaRequest({
  baseUrl,
  method = 'GET',
  path,
  token,
  body,
  caCertPath,
  timeoutMs = 20_000,
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const target = new URL(path, `${baseUrl}/`)
    const isHttps = target.protocol === 'https:'
    const transport = isHttps ? https : http
    const payload = body === undefined ? null : JSON.stringify(body)
    const headers = {
      Accept: 'application/json',
      Authorization: `token ${token}`,
      'User-Agent': 'han-gitea-pr-cli/1.0',
    }
    if (payload !== null) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(payload)
    }

    const reqOptions = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      timeout: timeoutMs,
    }
    if (isHttps) {
      reqOptions.rejectUnauthorized = true
      if (caCertPath) {
        reqOptions.ca = readFileSync(caCertPath, 'utf8')
      }
    }

    const req = transport.request(reqOptions, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        if (text.trim()) {
          try {
            json = JSON.parse(text)
          } catch {
            json = null
          }
        }
        resolvePromise({
          status: res.statusCode ?? 0,
          text,
          json,
        })
      })
    })

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms): ${method} ${path}`))
    })
    req.on('error', (err) => {
      rejectPromise(new Error(sanitizeSecret(err.message || String(err), token)))
    })

    if (payload !== null) {
      req.write(payload)
    }
    req.end()
  })
}

export function parseCliArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eqIndex = arg.indexOf('=')
    if (eqIndex >= 0) {
      flags[arg.slice(2, eqIndex)] = arg.slice(eqIndex + 1)
      continue
    }
    const name = arg.slice(2)
    if (
      name === 'json' ||
      name === 'delete-branch' ||
      name === 'allow-http-loopback' ||
      name === 'allow-overlap' ||
      name === 'merge-next' ||
      name === 'list' ||
      name === 'help'
    ) {
      flags[name] = true
      continue
    }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`参数 --${name} 缺少取值`)
    }
    flags[name] = next
    i += 1
  }
  return { command: positionals[0] || '', args: positionals.slice(1), flags }
}

function tryGit(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

export function resolveDiffBaseRef(base, verifyRef = (ref) => Boolean(tryGit(['rev-parse', '--verify', ref]))) {
  const trimmed = String(base || '').trim()
  if (!trimmed) return null
  if (!trimmed.startsWith('origin/') && !trimmed.startsWith('refs/')) {
    const remoteRef = `origin/${trimmed}`
    if (verifyRef(remoteRef)) {
      return remoteRef
    }
  }
  return verifyRef(trimmed) ? trimmed : null
}

function printUsage() {
  console.log(`用法：node scripts/gitea-pr.mjs <command> [options]

命令：
  list   [--state open|closed|all] [--limit 20] [--json]
  create --title "标题" [--body "说明" | --body-file 文件路径] [--base master] [--head <当前分支>] [--allow-overlap] [--json]
  view   <pr编号> [--json]
  checks <pr编号> [--json]
  queue  [--base master] [--required-context "..."] [--limit 50] [--merge-next] [--method squash] [--delete-branch] [--json]
  merge  <pr编号> [--method squash|merge|rebase] [--delete-branch] [--json]
  label  <pr编号> [--add <标签名>] [--remove <标签名>] [--list] [--json]

公共选项 / 环境变量：
  --url / GITEA_URL            受信 HTTPS 地址（默认尝试从 git origin 推导）
  --repo / GITEA_REPO          OWNER/REPO（默认尝试从 git origin 推导）
  --token-file / GITEA_TOKEN_FILE  推荐：读取 PAT 文件（或使用 GITEA_TOKEN）
  --ca-cert / GITEA_CA_CERT    可选：内网私有 CA 证书路径
  --required-context / GITEA_REQUIRED_CONTEXT  可选：必选门禁上下文（默认 P0 门禁）`)
}

export function extractRequiredContextStatus(statusPayload, requiredContext = DEFAULT_REQUIRED_CONTEXT) {
  const statuses = Array.isArray(statusPayload?.statuses) ? statusPayload.statuses : []
  const matched = statuses.find((s) => s && s.context === requiredContext)
  if (!matched) {
    return { status: 'missing', description: '', target_url: '' }
  }
  return {
    status: String(matched.status || 'unknown').toLowerCase(),
    description: String(matched.description || ''),
    target_url: String(matched.target_url || ''),
  }
}

export function classifyPrQueueItem(
  pr,
  statusPayload,
  { baseHeadSha = '', requiredContext = DEFAULT_REQUIRED_CONTEXT } = {},
) {
  const title = String(pr?.title || '')
  const isDraft = Boolean(pr?.draft) || /^\s*(\[wip\]|wip:)/i.test(title)
  const baseSha = String(pr?.base?.sha || '')
  const headSha = String(pr?.head?.sha || '')
  const reqCheck = extractRequiredContextStatus(statusPayload, requiredContext)

  let category = 'waiting'
  let reason = '等待必需门禁上报'

  if (isDraft) {
    category = 'draft'
    reason = '草稿/WIP PR，跳过合入队列'
  } else if (baseHeadSha && baseSha && baseSha.toLowerCase() !== baseHeadSha.toLowerCase()) {
    category = 'stale_base'
    reason = `基线 ${baseSha.slice(0, 9)} 落后于主干 ${baseHeadSha.slice(0, 9)}，需变基/合主后重推`
  } else if (pr?.mergeable === false) {
    category = 'conflict'
    reason = '存在合并冲突，需先解决冲突'
  } else if (reqCheck.status === 'success') {
    category = 'ready'
    reason = '必选 P0 门禁全绿且基线最新，可顺序合入'
  } else if (reqCheck.status === 'pending') {
    category = 'running'
    reason = reqCheck.description || '必选 P0 门禁执行中'
  } else if (reqCheck.status === 'failure' || reqCheck.status === 'error') {
    category = 'failed'
    reason = reqCheck.description || '必选 P0 门禁失败（请核查日志或是否命中旧 Broker 429）'
  }

  return {
    number: pr.number,
    title,
    head_ref: pr?.head?.ref || pr?.head?.label || '?',
    head_sha: headSha,
    base_ref: pr?.base?.ref || '?',
    base_sha: baseSha,
    mergeable: pr?.mergeable ?? null,
    draft: isDraft,
    required_status: reqCheck.status,
    required_description: reqCheck.description,
    category,
    reason,
  }
}

export function summarizePrQueue(
  items,
  { base = 'master', baseHeadSha = '', requiredContext = DEFAULT_REQUIRED_CONTEXT } = {},
) {
  const ordered = [...items].sort((a, b) => a.number - b.number)
  const counts = {
    total: ordered.length,
    ready: 0,
    running: 0,
    waiting: 0,
    stale_base: 0,
    conflict: 0,
    failed: 0,
    draft: 0,
  }
  const activeRunningPrs = []
  const readyPrs = []

  for (const item of ordered) {
    if (Object.prototype.hasOwnProperty.call(counts, item.category)) {
      counts[item.category] += 1
    }
    if (item.category === 'running') activeRunningPrs.push(item.number)
    if (item.category === 'ready') readyPrs.push(item.number)
  }

  const nextMergeCandidate = readyPrs.length > 0 ? readyPrs[0] : null
  const brokerSlotBusy = activeRunningPrs.length > 0

  let advice = '当前目标分支队列空闲，可直接创建/触发新 PR。'
  if (nextMergeCandidate !== null) {
    advice = `PR #${nextMergeCandidate} 已满足必选门禁，可执行 --merge-next 顺序合入。`
  } else if (brokerSlotBusy) {
    advice = `PR #${activeRunningPrs.join(', #')} 正在占用 P0 门禁执行槽；升级 Broker FIFO 排队前建议错峰触发新 PR。`
  } else if (counts.stale_base > 0) {
    advice = `存在 ${counts.stale_base} 个基线过时 PR，需变基至 ${baseHeadSha.slice(0, 9) || base} 后重推。`
  } else if (counts.failed > 0) {
    advice = `存在 ${counts.failed} 个门禁失败 PR，请先核查失败原因后重推。`
  }

  return {
    base,
    base_head_sha: baseHeadSha,
    required_context: requiredContext,
    broker_slot_busy: brokerSlotBusy,
    active_running_prs: activeRunningPrs,
    ready_prs: readyPrs,
    next_merge_candidate: nextMergeCandidate,
    counts,
    advice,
    items: ordered,
  }
}

export async function mergePullRequest({ baseUrl, repo, prNumber, method, deleteBranch, token, caCertPath }) {
  if (!['squash', 'merge', 'rebase'].includes(method)) {
    throw new Error(`不支持的合并方式: ${method}（仅支持 squash|merge|rebase）`)
  }
  const resp = await giteaRequest({
    baseUrl,
    method: 'POST',
    path: `/api/v1/repos/${repo}/pulls/${prNumber}/merge`,
    token,
    caCertPath,
    body: {
      Do: method,
      delete_branch_after_merge: Boolean(deleteBranch),
    },
  })
  if (resp.status >= 200 && resp.status < 300) {
    return { merged: true, already_merged: false, pr: prNumber, method, delete_branch: Boolean(deleteBranch) }
  }
  if (resp.status === 405 || resp.status === 409 || resp.status === 422 || resp.status === 500) {
    const checkResp = await giteaRequest({
      baseUrl,
      path: `/api/v1/repos/${repo}/pulls/${prNumber}`,
      token,
      caCertPath,
    })
    if (checkResp.status >= 200 && checkResp.status < 300 && checkResp.json?.merged === true) {
      return {
        merged: true,
        already_merged: true,
        pr: prNumber,
        method,
        delete_branch: Boolean(deleteBranch),
        merge_commit_sha: String(checkResp.json?.merge_commit_sha || ''),
      }
    }
  }
  if (resp.status === 405) {
    const reason = sanitizeSecret(resp.json?.message || resp.text || '受保护分支门禁未满足', token)
    throw new Error(`PR #${prNumber} 合入被门禁拦截 (HTTP 405): ${reason}`)
  }
  assertOk(resp, `合入 PR #${prNumber}`, token)
  return { merged: true, already_merged: false, pr: prNumber, method, delete_branch: Boolean(deleteBranch) }
}

function assertOk(resp, action, token) {
  if (resp.status >= 200 && resp.status < 300) {
    return
  }
  const msg = resp.json?.message || resp.text?.trim() || `HTTP ${resp.status}`
  const detail = sanitizeSecret(msg, token)
  throw new Error(`${action}失败 (HTTP ${resp.status}): ${detail}`)
}

export async function runCli(argv, { env = process.env, getChangedFiles } = {}) {
  const { command, args, flags } = parseCliArgs(argv)
  if (!command || command === 'help' || flags.help) {
    printUsage()
    return 0
  }

  const originUrl = !flags.url && !env.GITEA_URL ? tryGit(['remote', 'get-url', 'origin']) : ''
  const derived = originUrl ? parseRepoFromRemoteUrl(originUrl) : null

  const baseUrl = validateBaseUrl(flags.url || env.GITEA_URL || derived?.baseUrl || '', {
    allowHttpLoopback: Boolean(flags['allow-http-loopback']),
  })
  const repo = validateRepoSlug(flags.repo || env.GITEA_REPO || derived?.repo || '')
  const token = resolveToken({ env, tokenFile: flags['token-file'] })
  const caCertPath = flags['ca-cert'] || env.GITEA_CA_CERT || ''
  const asJson = Boolean(flags.json)

  if (command === 'list') {
    const state = flags.state || 'open'
    const limit = Number(flags.limit || 20)
    const resp = await giteaRequest({
      baseUrl,
      path: `/api/v1/repos/${repo}/pulls?state=${encodeURIComponent(state)}&limit=${limit}`,
      token,
      caCertPath,
    })
    assertOk(resp, '查询 PR 列表', token)
    const prs = Array.isArray(resp.json) ? resp.json : []
    if (asJson) {
      console.log(JSON.stringify(prs, null, 2))
      return 0
    }
    if (prs.length === 0) {
      console.log(`(${repo} 当前没有 state=${state} 的 PR)`)
      return 0
    }
    for (const pr of prs) {
      const headRef = pr.head?.ref || '?'
      const baseRef = pr.base?.ref || '?'
      console.log(`#${pr.number}\t[${pr.state}]\t${headRef} -> ${baseRef}\t${pr.title}`)
    }
    return 0
  }

  if (command === 'create') {
    const title = String(flags.title || '').trim()
    if (!title) {
      throw new Error('create 需要 --title "PR 标题"')
    }
    const base = String(flags.base || 'master').trim()
    const head = String(flags.head || tryGit(['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    if (!head || head === 'HEAD') {
      throw new Error('无法自动识别当前分支，请显式传入 --head <分支名>')
    }
    const bodyText = flags['body-file']
      ? readFileSync(flags['body-file'], 'utf8')
      : String(flags.body || '')

    const candidateFiles =
      typeof getChangedFiles === 'function'
        ? await getChangedFiles({ base, head })
        : (() => {
            const diffBase = resolveDiffBaseRef(base)
            if (!diffBase || !tryGit(['rev-parse', '--verify', head])) {
              return []
            }
            const rawDiff = tryGit(['diff', '--name-only', `${diffBase}...${head}`])
            return rawDiff ? rawDiff.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : []
          })()

    if (Array.isArray(candidateFiles) && candidateFiles.length > 0) {
      const openResp = await giteaRequest({
        baseUrl,
        path: `/api/v1/repos/${repo}/pulls?state=open&limit=50`,
        token,
        caCertPath,
      })
      if (openResp.status >= 200 && openResp.status < 300 && Array.isArray(openResp.json)) {
        const sameBaseOpen = openResp.json.filter(
          (pr) => (pr?.base?.ref || '') === base && (pr?.head?.ref || '') !== head,
        )
        const openPrsWithFiles = []
        for (const pr of sameBaseOpen) {
          const filesResp = await giteaRequest({
            baseUrl,
            path: `/api/v1/repos/${repo}/pulls/${pr.number}/files`,
            token,
            caCertPath,
          })
          if (filesResp.status >= 200 && filesResp.status < 300 && Array.isArray(filesResp.json)) {
            openPrsWithFiles.push({
              number: pr.number,
              title: pr.title || '',
              headRef: pr.head?.ref || '',
              files: filesResp.json.map((f) => f?.filename).filter(Boolean),
            })
          }
        }
        const overlaps = detectOpenPrScopeOverlap(candidateFiles, openPrsWithFiles)
        if (overlaps.length > 0) {
          const summary = overlaps
            .map((o) => {
              const pct = Math.round(o.overlapRatio * 100)
              const sample = o.overlapFiles.slice(0, 4).join(', ')
              const more = o.overlapFiles.length > 4 ? ` 等 ${o.overlapFiles.length} 个文件` : ''
              return `#${o.number} (${o.headRef}, 重叠 ${o.overlapFiles.length}/${candidateFiles.length} = ${pct}%: ${sample}${more})`
            })
            .join('；')
          if (!flags['allow-overlap']) {
            throw new Error(
              `检测到与现有开放 PR 作用域重叠，已阻止重复提 PR：${summary}。请优先在已有 PR 上续接或合并；若确认属独立并行改动，请显式传入 --allow-overlap。`,
            )
          }
          console.error(`⚠️ 已通过 --allow-overlap 放行作用域重叠 PR 创建：${summary}`)
        }
      }
    }

    const resp = await giteaRequest({
      baseUrl,
      method: 'POST',
      path: `/api/v1/repos/${repo}/pulls`,
      token,
      caCertPath,
      body: { title, body: bodyText, base, head },
    })
    assertOk(resp, '创建 PR', token)
    if (asJson) {
      console.log(JSON.stringify(resp.json, null, 2))
      return 0
    }
    console.log(`✓ 已创建 PR #${resp.json.number}: ${resp.json.html_url || resp.json.url}`)
    return 0
  }

  if (command === 'view') {
    const prNumber = Number(args[0])
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error('view 需要有效的 PR 编号')
    }
    const resp = await giteaRequest({
      baseUrl,
      path: `/api/v1/repos/${repo}/pulls/${prNumber}`,
      token,
      caCertPath,
    })
    assertOk(resp, `查看 PR #${prNumber}`, token)
    const pr = resp.json
    if (asJson) {
      console.log(JSON.stringify(pr, null, 2))
      return 0
    }
    console.log(`PR #${pr.number}: ${pr.title}`)
    console.log(`状态: ${pr.state}  merged=${Boolean(pr.merged)}  mergeable=${pr.mergeable}`)
    console.log(`分支: ${pr.head?.ref} (${pr.head?.sha?.slice(0, 12)}) -> ${pr.base?.ref} (${pr.base?.sha?.slice(0, 12)})`)
    if (pr.html_url) {
      console.log(`链接: ${pr.html_url}`)
    }
    return 0
  }

  if (command === 'checks') {
    const prNumber = Number(args[0])
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error('checks 需要有效的 PR 编号')
    }
    const prResp = await giteaRequest({
      baseUrl,
      path: `/api/v1/repos/${repo}/pulls/${prNumber}`,
      token,
      caCertPath,
    })
    assertOk(prResp, `读取 PR #${prNumber}`, token)
    const headSha = prResp.json?.head?.sha
    if (!headSha) {
      throw new Error(`PR #${prNumber} 缺少 head.sha`)
    }
    const stResp = await giteaRequest({
      baseUrl,
      path: `/api/v1/repos/${repo}/commits/${headSha}/status`,
      token,
      caCertPath,
    })
    assertOk(stResp, `查询 PR #${prNumber} 检查状态`, token)
    const result = {
      pr: prNumber,
      head_sha: headSha,
      state: stResp.json?.state || 'unknown',
      statuses: (stResp.json?.statuses || []).map((s) => ({
        context: s.context,
        status: s.status,
        description: s.description || '',
        target_url: s.target_url || '',
      })),
    }
    if (asJson) {
      console.log(JSON.stringify(result, null, 2))
      return 0
    }
    console.log(`PR #${prNumber} (${headSha.slice(0, 12)}) 汇总状态: ${result.state}`)
    if (result.statuses.length === 0) {
      console.log('  (暂无 commit status 上报)')
      return 0
    }
    for (const s of result.statuses) {
      console.log(`  [${s.status}]\t${s.context}${s.description ? ` — ${s.description}` : ''}`)
    }
    return 0
  }

  if (command === 'queue') {
    const base = String(flags.base || 'master').trim()
    const limit = Number(flags.limit || 50)
    const requiredContext = String(
      flags['required-context'] || env.GITEA_REQUIRED_CONTEXT || DEFAULT_REQUIRED_CONTEXT,
    ).trim()

    const branchResp = await giteaRequest({
      baseUrl,
      path: `/api/v1/repos/${repo}/branches/${encodeURIComponent(base)}`,
      token,
      caCertPath,
    })
    assertOk(branchResp, `读取目标分支 ${base}`, token)
    const baseHeadSha = String(branchResp.json?.commit?.id || '').trim()

    const listResp = await giteaRequest({
      baseUrl,
      path: `/api/v1/repos/${repo}/pulls?state=open&limit=${limit}`,
      token,
      caCertPath,
    })
    assertOk(listResp, '查询队列 PR 列表', token)
    const allOpen = Array.isArray(listResp.json) ? listResp.json : []
    const targetingBase = allOpen.filter((pr) => (pr?.base?.ref || '') === base)

    const items = []
    for (const pr of targetingBase) {
      const headSha = String(pr?.head?.sha || '').trim()
      let statusPayload = { statuses: [] }
      if (headSha) {
        const stResp = await giteaRequest({
          baseUrl,
          path: `/api/v1/repos/${repo}/commits/${headSha}/status`,
          token,
          caCertPath,
        })
        assertOk(stResp, `查询 PR #${pr.number} 检查状态`, token)
        statusPayload = stResp.json || { statuses: [] }
      }
      items.push(classifyPrQueueItem(pr, statusPayload, { baseHeadSha, requiredContext }))
    }

    const summary = summarizePrQueue(items, { base, baseHeadSha, requiredContext })
    let mergeResult = null
    if (flags['merge-next']) {
      if (summary.next_merge_candidate !== null) {
        const method = String(flags.method || 'squash').trim()
        mergeResult = await mergePullRequest({
          baseUrl,
          repo,
          prNumber: summary.next_merge_candidate,
          method,
          deleteBranch: Boolean(flags['delete-branch']),
          token,
          caCertPath,
        })
      } else {
        mergeResult = { merged: false, pr: null, reason: 'no-ready-pr' }
      }
    }

    const output = mergeResult ? { ...summary, merge_result: mergeResult } : summary
    if (asJson) {
      console.log(JSON.stringify(output, null, 2))
      return 0
    }

    console.log(
      `Gitea 合入队列 (${repo} -> ${base} @ ${baseHeadSha ? baseHeadSha.slice(0, 9) : '?'})`,
    )
    console.log(
      `统计: total=${summary.counts.total} ready=${summary.counts.ready} running=${summary.counts.running} ` +
        `waiting=${summary.counts.waiting} stale=${summary.counts.stale_base} failed=${summary.counts.failed} ` +
        `conflict=${summary.counts.conflict} draft=${summary.counts.draft}  broker_slot_busy=${summary.broker_slot_busy}`,
    )
    for (const item of summary.items) {
      console.log(
        `  #${item.number}\t[${item.category}]\t${item.head_ref} (${item.head_sha.slice(0, 9)})\t${item.reason}`,
      )
    }
    console.log(`建议: ${summary.advice}`)
    if (mergeResult) {
      if (mergeResult.merged) {
        console.log(
          mergeResult.already_merged
            ? `✓ PR #${mergeResult.pr} 已由并发流程合入（幂等放行）`
            : `✓ 已按 FIFO 顺序通过 ${mergeResult.method} 合入队头 PR #${mergeResult.pr}`,
        )
      } else {
        console.log('ℹ 当前无满足门禁的就绪队头 PR，未执行合入')
      }
    }
    return 0
  }

  if (command === 'merge') {
    const prNumber = Number(args[0])
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error('merge 需要有效的 PR 编号')
    }
    const method = String(flags.method || 'squash').trim()
    const result = await mergePullRequest({
      baseUrl,
      repo,
      prNumber,
      method,
      deleteBranch: Boolean(flags['delete-branch']),
      token,
      caCertPath,
    })
    if (asJson) {
      console.log(JSON.stringify(result, null, 2))
      return 0
    }
    console.log(
      result.already_merged
        ? `✓ PR #${prNumber} 已由并发流程合入（幂等放行）`
        : `✓ PR #${prNumber} 已通过 ${method} 合入`,
    )
    return 0
  }

  if (command === 'label') {
    const prNumber = Number(args[0])
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error('label 需要有效的 PR 编号')
    }
    const addName = String(flags.add || '').trim()
    const removeName = String(flags.remove || '').trim()
    const showList = Boolean(flags.list) || (!addName && !removeName)

    if (showList && !addName && !removeName) {
      const resp = await giteaRequest({
        baseUrl,
        path: `/api/v1/repos/${repo}/issues/${prNumber}/labels`,
        token,
        caCertPath,
      })
      assertOk(resp, `读取 PR #${prNumber} 标签`, token)
      const labels = Array.isArray(resp.json) ? resp.json : []
      if (asJson) {
        console.log(JSON.stringify(labels, null, 2))
        return 0
      }
      if (labels.length === 0) {
        console.log(`(PR #${prNumber} 暂无标签)`)
        return 0
      }
      for (const lbl of labels) {
        console.log(`- ${lbl.name} (id=${lbl.id})`)
      }
      return 0
    }

    const repoLabelsResp = await giteaRequest({
      baseUrl,
      path: `/api/v1/repos/${repo}/labels?limit=100`,
      token,
      caCertPath,
    })
    assertOk(repoLabelsResp, '读取仓库标签清单', token)
    const repoLabels = Array.isArray(repoLabelsResp.json) ? repoLabelsResp.json : []

    let added = null
    if (addName) {
      let target = repoLabels.find((l) => l && l.name === addName)
      if (!target) {
        const createResp = await giteaRequest({
          baseUrl,
          method: 'POST',
          path: `/api/v1/repos/${repo}/labels`,
          token,
          caCertPath,
          body: { name: addName, color: '#fbca04', description: `Managed via gitea-pr.mjs (${addName})` },
        })
        assertOk(createResp, `创建仓库标签 ${addName}`, token)
        target = createResp.json
      }
      const addResp = await giteaRequest({
        baseUrl,
        method: 'POST',
        path: `/api/v1/repos/${repo}/issues/${prNumber}/labels`,
        token,
        caCertPath,
        body: { labels: [target.id] },
      })
      assertOk(addResp, `为 PR #${prNumber} 添加标签 ${addName}`, token)
      added = target.name
    }

    let removed = null
    if (removeName) {
      const target = repoLabels.find((l) => l && l.name === removeName)
      if (target) {
        const delResp = await giteaRequest({
          baseUrl,
          method: 'DELETE',
          path: `/api/v1/repos/${repo}/issues/${prNumber}/labels/${target.id}`,
          token,
          caCertPath,
        })
        assertOk(delResp, `移除 PR #${prNumber} 标签 ${removeName}`, token)
        removed = target.name
      }
    }

    const result = { pr: prNumber, added, removed }
    if (asJson) {
      console.log(JSON.stringify(result, null, 2))
      return 0
    }
    if (added) console.log(`✓ 已为 PR #${prNumber} 添加标签: ${added}`)
    if (removed) console.log(`✓ 已从 PR #${prNumber} 移除标签: ${removed}`)
    return 0
  }

  throw new Error(`未知子命令: ${command}（运行 --help 查看用法）`)
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code)
    })
    .catch((err) => {
      console.error(`✗ gitea-pr: ${err.message || err}`)
      process.exit(1)
    })
}
