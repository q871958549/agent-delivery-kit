import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { lintAntigravity } from './antigravity-lint.mjs'
import { scaffoldMcpAppPlugin } from './antigravity-mcp-app.mjs'

const GENERATOR_CLI = fileURLToPath(new URL('./antigravity-mcp-app.mjs', import.meta.url))
const LINT_CLI = fileURLToPath(new URL('./antigravity-lint.mjs', import.meta.url))

const ALLOWED_PLUGIN_FIELDS = new Set([
  'name',
  'displayName',
  'description',
  'version',
  'suggestedPrompts',
])

function makeTempDir(prefix = 'agy-mcp-app-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function createJsonRpcClient(command, args, options = {}) {
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...(options.env || {}) },
  })
  let stdoutBuf = ''
  let stderrBuf = ''
  let nextId = 1
  const pending = new Map()

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk
  })
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk
    while (true) {
      const nl = stdoutBuf.indexOf('\n')
      if (nl < 0) break
      const line = stdoutBuf.slice(0, nl).trim()
      stdoutBuf = stdoutBuf.slice(nl + 1)
      if (!line) continue
      const parsed = JSON.parse(line)
      if (Object.prototype.hasOwnProperty.call(parsed, 'id') && pending.has(parsed.id)) {
        const entry = pending.get(parsed.id)
        pending.delete(parsed.id)
        clearTimeout(entry.timer)
        entry.resolve(parsed)
      }
    }
  })

  function request(method, params = {}) {
    const id = nextId
    nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`RPC timeout for ${method} (stderr=${stderrBuf})`))
      }, 5000)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  async function close() {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
    }
    pending.clear()
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL')
      }, 2000)
      child.once('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })
      child.stdin.end()
    })
    return { stderr: stderrBuf, stdoutRemainder: stdoutBuf }
  }

  return { request, notify, close }
}

function assertValidAppHtml(html) {
  assert.match(html, /^<!doctype html>/i)
  // Zero external CDN / network references under default CSP (default-src 'none').
  assert.doesNotMatch(html, /https?:\/\//i)
  assert.doesNotMatch(html, /wss?:\/\//i)
  assert.doesNotMatch(html, /\bfetch\s*\(/)
  assert.doesNotMatch(html, /\bWebSocket\b/)
  assert.doesNotMatch(html, /<form\b/i)
  assert.doesNotMatch(html, /<base\b/i)
  assert.doesNotMatch(html, /<iframe\b/i)
  assert.doesNotMatch(html, /\blocalStorage\b/)
  assert.doesNotMatch(html, /\bsessionStorage\b/)
  assert.doesNotMatch(html, /\bIndexedDB\b/i)
  assert.doesNotMatch(html, /\bdocument\.cookie\b/)

  // Required SEP-1865 handshake, theming, and Antigravity extension hooks.
  for (const token of [
    'ui/initialize',
    'ui/notifications/initialized',
    'ui/notifications/host-context-changed',
    'styles.variables',
    '--color-background-primary',
    '--color-text-primary',
    '--color-border-primary',
    '--font-sans',
    'ui/update-model-context',
    'resource_link',
    'com.google.antigravity/toggle-aux-pane',
    '-32601',
    'ui/message',
    'com.google.antigravity/message',
    "target: 'new'",
  ]) {
    assert.ok(html.includes(token), `assets/app.html must include ${token}`)
  }

  // Verify the inline script parses cleanly with zero syntax errors.
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch, 'assets/app.html must contain an inline <script> block')
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1], { filename: 'assets/app.html' }))
}

async function verifyServerLifecycle({ command, serverPath, pluginDir, dataDir, name, title, openToolName, appUri, statusUri, htmlEnvVar }) {
  const expectedHtml = readFileSync(path.join(pluginDir, 'assets', 'app.html'), 'utf8')
  const client = createJsonRpcClient(command, [serverPath, `--data-dir=${dataDir}`])
  try {
    const initResp = await client.request('initialize', { protocolVersion: '2025-11-25' })
    assert.equal(initResp.jsonrpc, '2.0')
    assert.equal(initResp.result.protocolVersion, '2025-11-25')
    assert.deepEqual(initResp.result.serverInfo, { name, version: '0.1.0' })
    assert.ok(initResp.result.capabilities.tools)
    assert.ok(initResp.result.capabilities.resources)

    // Notification must not trigger any error or stdout response.
    client.notify('notifications/initialized', {})

    const pingResp = await client.request('ping')
    assert.deepEqual(pingResp.result, {})

    const toolsResp = await client.request('tools/list')
    const tools = toolsResp.result.tools
    assert.equal(tools.length, 3)

    const openTool = tools.find((t) => t.name === openToolName)
    assert.ok(openTool, `Expected tool ${openToolName}`)
    assert.equal(openTool.inputSchema.required, undefined)
    assert.equal(openTool._meta.ui.resourceUri, appUri)
    assert.deepEqual(openTool._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title, hideFloatingComposer: true },
      { type: 'global', title },
    ])

    for (const appOnlyName of ['app_refresh_state', 'app_save_item']) {
      const tool = tools.find((t) => t.name === appOnlyName)
      assert.ok(tool, `Expected app-only tool ${appOnlyName}`)
      assert.deepEqual(tool._meta.ui.visibility, ['app'])
    }

    const resourcesResp = await client.request('resources/list')
    const resources = resourcesResp.result.resources
    assert.equal(resources.length, 2)
    const appRes = resources.find((r) => r.uri === appUri)
    assert.ok(appRes)
    assert.equal(appRes.mimeType, 'text/html;profile=mcp-app')
    assert.deepEqual(appRes._meta, { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } })
    const statusRes = resources.find((r) => r.uri === statusUri)
    assert.ok(statusRes)
    assert.equal(statusRes.mimeType, 'text/markdown')

    const readAppResp = await client.request('resources/read', { uri: appUri })
    assert.equal(readAppResp.result.contents.length, 1)
    assert.equal(readAppResp.result.contents[0].mimeType, 'text/html;profile=mcp-app')
    assert.deepEqual(readAppResp.result.contents[0]._meta, { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } })
    assert.equal(readAppResp.result.contents[0].text, expectedHtml)

    // Empty {} call returns sensible default structuredContent.
    const openEmptyResp = await client.request('tools/call', { name: openToolName, arguments: {} })
    assert.ok(Array.isArray(openEmptyResp.result.content))
    assert.equal(openEmptyResp.result.structuredContent.pluginName, name)
    assert.equal(openEmptyResp.result.structuredContent.count, 0)
    assert.deepEqual(openEmptyResp.result.structuredContent.items, [])

    // Invalid empty title returns tool-level isError result.
    const badSaveResp = await client.request('tools/call', { name: 'app_save_item', arguments: { title: '   ' } })
    assert.equal(badSaveResp.result.isError, true)

    // Valid app_save_item persists to PLUGIN_DATA.
    const saveResp = await client.request('tools/call', {
      name: 'app_save_item',
      arguments: { title: 'Alpha Task', note: 'Persisted check', status: 'open' },
    })
    assert.equal(saveResp.result.structuredContent.count, 1)
    assert.equal(saveResp.result.structuredContent.saved.title, 'Alpha Task')
    assert.equal(saveResp.result.structuredContent.saved.note, 'Persisted check')
    assert.ok(existsSync(path.join(dataDir, 'state.json')))

    // Update existing item by id.
    const savedId = saveResp.result.structuredContent.saved.id
    const updateResp = await client.request('tools/call', {
      name: 'app_save_item',
      arguments: { id: savedId, title: 'Alpha Task', note: 'Updated note', status: 'done' },
    })
    assert.equal(updateResp.result.structuredContent.count, 1)
    assert.equal(updateResp.result.structuredContent.items[0].status, 'done')

    // Dynamic Markdown summary reflects saved state.
    const statusRead = await client.request('resources/read', { uri: statusUri })
    assert.equal(statusRead.result.contents[0].mimeType, 'text/markdown')
    assert.match(statusRead.result.contents[0].text, /Alpha Task/)
    assert.match(statusRead.result.contents[0].text, /Updated note/)

    // Error paths return standard JSON-RPC error codes.
    const unknownTool = await client.request('tools/call', { name: 'nope_tool', arguments: {} })
    assert.equal(unknownTool.error.code, -32602)

    const unknownRes = await client.request('resources/read', { uri: `${name}://missing/doc` })
    assert.equal(unknownRes.error.code, -32002)

    const unknownMethod = await client.request('does/not/exist')
    assert.equal(unknownMethod.error.code, -32601)
  } finally {
    const { stderr, stdoutRemainder } = await client.close()
    assert.equal(stderr, '', `Unexpected stderr from ${serverPath}: ${stderr}`)
    assert.equal(stdoutRemainder.trim(), '')
  }

  // Restart server against the same --data-dir to prove state survives view/server teardown.
  // Override HTML must live inside pluginDir/assets/ unless AGENT_DELIVERY_ALLOW_EXTERNAL_HTML=1.
  const assetsDir = path.join(pluginDir, 'assets')
  const overrideHtml = path.join(assetsDir, 'override.html')
  writeFileSync(overrideHtml, '<!doctype html><html><body>override</body></html>\n', 'utf8')
  const outsideHtml = path.join(dataDir, 'outside.html')
  writeFileSync(outsideHtml, '<!doctype html><html><body>outside</body></html>\n', 'utf8')
  const restarted = createJsonRpcClient(command, [serverPath, `--data-dir=${dataDir}`], {
    env: { [htmlEnvVar]: overrideHtml },
  })
  try {
    await restarted.request('initialize', { protocolVersion: '2025-11-25' })
    const refreshResp = await restarted.request('tools/call', {
      name: 'app_refresh_state',
      arguments: { filter: 'updated' },
    })
    assert.equal(refreshResp.result.structuredContent.count, 1)
    assert.equal(refreshResp.result.structuredContent.items[0].note, 'Updated note')

    const overrideRead = await restarted.request('resources/read', { uri: appUri })
    assert.match(overrideRead.result.contents[0].text, /override/)
  } finally {
    const { stderr } = await restarted.close()
    assert.equal(stderr, '')
  }

  const rejectedClient = createJsonRpcClient(command, [serverPath, `--data-dir=${dataDir}`], {
    env: { [htmlEnvVar]: outsideHtml },
  })
  try {
    await rejectedClient.request('initialize', { protocolVersion: '2025-11-25' })
    const rejectedRead = await rejectedClient.request('resources/read', { uri: appUri })
    assert.ok(rejectedRead.error)
    assert.equal(rejectedRead.error.code, -32603)
  } finally {
    const { stderr } = await rejectedClient.close()
    assert.equal(stderr, '')
  }
}

test('default mode is dry-run preview and writes no files', () => {
  const dir = makeTempDir()
  try {
    const report = scaffoldMcpAppPlugin(dir, {
      name: 'task-board',
      title: 'Task Board',
      runtime: 'node',
    })
    assert.equal(report.ok, true)
    assert.equal(report.dryRun, true)
    assert.equal(report.summary.created, 4)
    assert.ok(report.files.every((f) => f.action === 'would_create'))
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const runtime of ['node', 'python']) {
  test(`generated ${runtime} MCP App plugin passes antigravity-lint --strict at 100/100 and full stdio JSON-RPC lifecycle`, async () => {
    const baseDir = makeTempDir(`agy-mcp-${runtime}-`)
    const pluginDir = path.join(baseDir, `demo-${runtime}-app`)
    const dataDir = path.join(baseDir, 'plugin-data')
    const name = `demo-${runtime}-app`
    const title = runtime === 'node' ? 'Demo Node App' : 'Demo Python App'
    const openToolName = `open_demo_${runtime}_app`
    const appUri = `ui://${name}/app.html`
    const statusUri = `${name}://status/summary`
    const htmlEnvVar = `DEMO_${runtime.toUpperCase()}_APP_APP_HTML`
    const serverFile = runtime === 'node' ? 'bin/server.mjs' : 'bin/server.py'

    try {
      const report = scaffoldMcpAppPlugin(pluginDir, {
        name,
        title,
        runtime,
        entrypoints: 'aux_pane,global',
        apply: true,
      })
      assert.equal(report.ok, true)
      assert.equal(report.dryRun, false)
      assert.equal(report.openToolName, openToolName)
      assert.equal(report.summary.created, 4)

      // Validate plugin.json uses only official allowlist fields and exactly 3 suggestedPrompts.
      const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'))
      assert.deepEqual(new Set(Object.keys(manifest)), ALLOWED_PLUGIN_FIELDS)
      assert.equal(manifest.name, name)
      assert.equal(manifest.displayName, title)
      assert.equal(manifest.version, '0.1.0')
      assert.equal(manifest.suggestedPrompts.length, 3)
      assert.ok(manifest.suggestedPrompts.every((p) => typeof p === 'string' && p.trim().length > 0))

      // Validate mcp_config.json uses standard ${PLUGIN_ROOT} and ${PLUGIN_DATA} variables.
      const mcpConfig = JSON.parse(readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'))
      const serverCfg = mcpConfig.mcpServers[name]
      assert.ok(serverCfg)
      assert.equal(serverCfg.command, runtime === 'node' ? 'node' : 'python3')
      assert.deepEqual(serverCfg.args, [
        `\${PLUGIN_ROOT}/${serverFile}`,
        '--data-dir=${PLUGIN_DATA}',
      ])

      // Validate assets/app.html CSP compliance, handshake, theming, and inline JS syntax.
      const appHtml = readFileSync(path.join(pluginDir, 'assets', 'app.html'), 'utf8')
      assertValidAppHtml(appHtml)

      // Direct API lint check at strict 100/100 (0 errors, 0 warnings).
      const lintReport = lintAntigravity(pluginDir, { strict: true })
      assert.equal(lintReport.ok, true, JSON.stringify(lintReport.findings, null, 2))
      assert.equal(lintReport.exitCode, 0)
      assert.equal(lintReport.score, 100)
      assert.deepEqual(lintReport.counts, { error: 0, warn: 0, info: 0, total: 0 })
      assert.equal(lintReport.byCategory.pluginsAndMcp.plugins, 1)
      assert.equal(lintReport.byCategory.pluginsAndMcp.mcpConfigs, 1)

      // CLI lint check matches API check.
      const cliLint = spawnSync(process.execPath, [LINT_CLI, pluginDir, '--strict', '--json'], {
        encoding: 'utf8',
      })
      assert.equal(cliLint.status, 0, cliLint.stdout + cliLint.stderr)
      const parsedCliLint = JSON.parse(cliLint.stdout)
      assert.equal(parsedCliLint.score, 100)
      assert.equal(parsedCliLint.counts.error, 0)
      assert.equal(parsedCliLint.counts.warn, 0)

      // Spawn the real generated server binary and exercise the full stdio JSON-RPC lifecycle.
      await verifyServerLifecycle({
        command: runtime === 'node' ? process.execPath : 'python3',
        serverPath: path.join(pluginDir, serverFile),
        pluginDir,
        dataDir,
        name,
        title,
        openToolName,
        appUri,
        statusUri,
        htmlEnvVar,
      })
    } finally {
      rmSync(baseDir, { recursive: true, force: true })
    }
  })
}

test('CLI flags, overwrite protection, --force, entrypoints filtering, and validation errors', () => {
  const baseDir = makeTempDir('agy-mcp-cli-')
  const pluginDir = path.join(baseDir, 'custom-panel')
  try {
    const applyRes = spawnSync(
      process.execPath,
      [
        GENERATOR_CLI,
        pluginDir,
        '--name', 'custom-panel',
        '--title', 'Custom Panel',
        '--runtime', 'node',
        '--entrypoints', 'global',
        '--apply',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(applyRes.status, 0, applyRes.stderr)
    const applyJson = JSON.parse(applyRes.stdout)
    assert.equal(applyJson.ok, true)
    assert.deepEqual(applyJson.entrypoints, ['global'])
    assert.equal(applyJson.summary.created, 4)

    const serverSource = readFileSync(path.join(pluginDir, 'bin', 'server.mjs'), 'utf8')
    assert.ok(!serverSource.includes('hideFloatingComposer'), 'global-only entrypoint must not emit hideFloatingComposer')

    // Modifying plugin.json without --force skips overwriting.
    const manifestPath = path.join(pluginDir, 'plugin.json')
    writeFileSync(manifestPath, '{"name":"custom-panel","description":"edited"}\n', 'utf8')
    const skipRes = scaffoldMcpAppPlugin(pluginDir, {
      name: 'custom-panel',
      title: 'Custom Panel',
      entrypoints: 'global',
      apply: true,
    })
    assert.equal(skipRes.summary.skipped, 1)
    assert.equal(skipRes.summary.unchanged, 3)

    // With --force, plugin.json is restored cleanly.
    const forceRes = scaffoldMcpAppPlugin(pluginDir, {
      name: 'custom-panel',
      title: 'Custom Panel',
      entrypoints: 'global',
      apply: true,
      force: true,
    })
    assert.equal(forceRes.summary.updated, 1)
    assert.equal(forceRes.summary.unchanged, 3)

    // Symlink escape must be refused.
    const escapeTarget = path.join(baseDir, 'outside.json')
    writeFileSync(escapeTarget, '{}\n', 'utf8')
    rmSync(manifestPath)
    symlinkSync(escapeTarget, manifestPath)
    assert.throws(
      () => scaffoldMcpAppPlugin(pluginDir, { name: 'custom-panel', apply: true, force: true }),
      /symlink escape/,
    )

    // Invalid flags / options fail cleanly.
    assert.throws(() => scaffoldMcpAppPlugin(pluginDir, { name: 'Bad_Name' }), /kebab-case/)
    assert.throws(() => scaffoldMcpAppPlugin(pluginDir, { runtime: 'ruby' }), /Invalid runtime/)
    assert.throws(() => scaffoldMcpAppPlugin(pluginDir, { entrypoints: 'modal' }), /Invalid entrypoint/)

    const conflictRes = spawnSync(
      process.execPath,
      [GENERATOR_CLI, pluginDir, '--dry-run', '--apply'],
      { encoding: 'utf8' },
    )
    assert.equal(conflictRes.status, 1)
    assert.match(conflictRes.stderr, /Cannot combine/)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('红队回归：严格插件名、ANSI 转义净化、软链工作区防逃逸与可执行权限漂移修复', () => {
  const baseDir = mkdtempSync(path.join(tmpdir(), 'agy-mcp-app-rt-'))
  const linkParent = mkdtempSync(path.join(tmpdir(), 'agy-mcp-app-lnk-'))
  const outside = mkdtempSync(path.join(tmpdir(), 'agy-mcp-app-out-'))
  try {
    assert.throws(() => scaffoldMcpAppPlugin(baseDir, { name: '' }), /kebab-case/)
    assert.throws(() => scaffoldMcpAppPlugin(baseDir, { name: '   ' }), /kebab-case/)
    assert.throws(() => scaffoldMcpAppPlugin(baseDir, { name: '123-app' }), /kebab-case/)
    assert.throws(() => scaffoldMcpAppPlugin(baseDir, { name: 'a'.repeat(64) }), /kebab-case/)

    const ansiRes = spawnSync(
      process.execPath,
      [GENERATOR_CLI, baseDir, '--name', '\u001b[31mEVIL\u001b[0m', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(ansiRes.status, 1)
    assert.equal(ansiRes.stdout.includes('\u001b'), false)
    assert.equal(JSON.parse(ansiRes.stdout).ok, false)

    // Symlinked plugin root + assets -> outside rejected before any write
    symlinkSync(outside, path.join(baseDir, 'assets'))
    const linkDir = path.join(linkParent, 'plug')
    symlinkSync(baseDir, linkDir)
    assert.throws(
      () => scaffoldMcpAppPlugin(linkDir, { name: 'safe-app', apply: true }),
      /symlink escape/i,
    )
    assert.equal(existsSync(path.join(baseDir, 'plugin.json')), false)
    assert.equal(readdirSync(outside).length, 0)

    // Mode drift on bin/server.mjs repaired on re-run --apply
    const cleanDir = mkdtempSync(path.join(tmpdir(), 'agy-mcp-app-mode-'))
    try {
      scaffoldMcpAppPlugin(cleanDir, { name: 'mode-app', runtime: 'node', apply: true })
      const serverFile = path.join(cleanDir, 'bin', 'server.mjs')
      if (process.platform !== 'win32') {
        chmodSync(serverFile, 0o644)
        const rerun = scaffoldMcpAppPlugin(cleanDir, { name: 'mode-app', runtime: 'node', apply: true })
        assert.equal(statSync(serverFile).mode & 0o777, 0o755)
        assert.equal(rerun.summary.updated, 1)
      }
    } finally {
      rmSync(cleanDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
    rmSync(linkParent, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
