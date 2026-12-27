#!/usr/bin/env node
// Zero-dependency SEP-1865 Antigravity MCP App plugin scaffolder.
// Generates a self-contained plugin bundle (plugin.json, mcp_config.json,
// stdio MCP server in Node.js or Python, and single-file assets/app.html).
// Defaults to safe dry-run preview; pass --apply (or { apply: true }) to write.
// Never overwrites existing files unless --force (or { force: true }) is passed.

import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MCP_APP_SCHEMA_VERSION = 1
export const VALID_RUNTIMES = Object.freeze(['node', 'python'])
export const VALID_ENTRYPOINTS = Object.freeze(['aux_pane', 'global'])

const KEBAB_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const MAX_PLUGIN_NAME_LENGTH = 63

function sanitizeErrorText(text) {
  return String(text ?? '')
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
}

function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function toSnakeCase(kebab) {
  return kebab.replace(/-/g, '_')
}

function toTitleCase(kebab) {
  return kebab
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function toEnvPrefix(kebab) {
  return kebab.replace(/-/g, '_').toUpperCase()
}

function sanitizeDerivedName(rawName) {
  const cleaned = String(rawName ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'mcp-app'
}

function resolvePluginName(rawName, absTarget) {
  if (rawName === undefined || rawName === null) {
    const derived = sanitizeDerivedName(path.basename(absTarget))
    const prefixed = /^[a-z]/.test(derived) ? derived : `app-${derived}`
    return prefixed.slice(0, MAX_PLUGIN_NAME_LENGTH).replace(/-+$/, '') || 'mcp-app'
  }
  const safeRaw = sanitizeErrorText(rawName)
  const name = String(rawName).trim()
  if (!name || name.length > MAX_PLUGIN_NAME_LENGTH || !KEBAB_NAME_RE.test(name)) {
    throw new Error(
      `Invalid plugin name "${safeRaw}". Expected lowercase kebab-case matching /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/ with length <= ${MAX_PLUGIN_NAME_LENGTH}.`,
    )
  }
  return name
}

function resolveDisplayTitle(rawTitle, pluginName) {
  if (rawTitle === undefined || rawTitle === null || String(rawTitle).trim() === '') {
    return toTitleCase(pluginName)
  }
  const title = String(rawTitle).trim()
  if (/[\0\r\n]/.test(title)) {
    throw new Error('Plugin title must not contain control or newline characters.')
  }
  return title
}

function resolveRuntime(rawRuntime) {
  const runtime = String(rawRuntime ?? 'node').trim().toLowerCase()
  if (!VALID_RUNTIMES.includes(runtime)) {
    throw new Error(`Invalid runtime "${rawRuntime}". Expected one of: ${VALID_RUNTIMES.join(', ')}.`)
  }
  return runtime
}

function resolveEntrypoints(rawEntrypoints) {
  if (rawEntrypoints === undefined || rawEntrypoints === null || rawEntrypoints === '') {
    return [...VALID_ENTRYPOINTS]
  }
  const items = Array.isArray(rawEntrypoints)
    ? rawEntrypoints
    : String(rawEntrypoints).split(',')
  const result = []
  const seen = new Set()
  for (const item of items) {
    const ep = String(item ?? '').trim().toLowerCase()
    if (!ep) continue
    if (!VALID_ENTRYPOINTS.includes(ep)) {
      throw new Error(
        `Invalid entrypoint "${item}". Expected comma-separated values from: ${VALID_ENTRYPOINTS.join(', ')}.`,
      )
    }
    if (!seen.has(ep)) {
      seen.add(ep)
      result.push(ep)
    }
  }
  if (result.length === 0) {
    throw new Error(`At least one entrypoint is required (${VALID_ENTRYPOINTS.join(', ')}).`)
  }
  return result
}

function resolveDescription(rawDescription, title) {
  if (rawDescription === undefined || rawDescription === null || String(rawDescription).trim() === '') {
    return `Interactive ${title} MCP App plugin with server-backed persistence and live host theme sync.`
  }
  const desc = String(rawDescription).trim()
  if (/[\0\r\n]/.test(desc)) {
    throw new Error('Plugin description must not contain control or newline characters.')
  }
  return desc
}

function resolveVersion(rawVersion) {
  const version = String(rawVersion ?? '0.1.0').trim()
  if (!version || /[\0\r\n]/.test(version)) {
    throw new Error('Plugin version must be a non-empty single-line string.')
  }
  return version
}

function isContainedInRoot(realTarget, realRoot) {
  const rel = path.relative(realRoot, realTarget)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function inspectPathLstat(targetPath) {
  let lst
  try {
    lst = lstatSync(targetPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { kind: 'missing', isSymlink: false }
    if (err && err.code === 'ELOOP') return { kind: 'eloop', isSymlink: true }
    throw err
  }
  if (lst.isSymbolicLink()) {
    try {
      const st = statSync(targetPath)
      const realPath = realpathSync(targetPath)
      if (st.isDirectory()) return { kind: 'symlink_dir', isSymlink: true, realPath }
      if (st.isFile()) return { kind: 'symlink_file', isSymlink: true, realPath }
      return { kind: 'other', isSymlink: true, realPath }
    } catch (err) {
      if (err && err.code === 'ENOENT') return { kind: 'dangling_symlink', isSymlink: true }
      if (err && err.code === 'ELOOP') return { kind: 'eloop', isSymlink: true }
      throw err
    }
  }
  if (lst.isDirectory()) return { kind: 'dir', isSymlink: false, realPath: realpathSync(targetPath) }
  if (lst.isFile()) return { kind: 'file', isSymlink: false, realPath: realpathSync(targetPath) }
  return { kind: 'other', isSymlink: false }
}

function resolveTargetRoot(absTarget) {
  const info = inspectPathLstat(absTarget)
  if (info.kind === 'eloop') {
    throw new Error(`Target directory contains a symlink loop: ${absTarget}`)
  }
  if (info.kind === 'dangling_symlink') {
    throw new Error(`Target directory is a dangling symlink: ${absTarget}`)
  }
  if (info.kind === 'file' || info.kind === 'symlink_file' || info.kind === 'other') {
    throw new Error(`Target path is not a directory: ${absTarget}`)
  }
  if (info.kind === 'dir' || info.kind === 'symlink_dir') {
    return { realRoot: info.realPath, targetExists: true }
  }
  // Target does not exist yet: walk up to nearest existing ancestor to resolve real path.
  const segments = []
  let cursor = absTarget
  while (true) {
    const parentInfo = inspectPathLstat(cursor)
    if (parentInfo.kind === 'eloop') {
      throw new Error(`Target ancestor contains a symlink loop: ${cursor}`)
    }
    if (parentInfo.kind === 'dangling_symlink') {
      throw new Error(`Target ancestor is a dangling symlink: ${cursor}`)
    }
    if (parentInfo.kind === 'dir' || parentInfo.kind === 'symlink_dir') {
      return {
        realRoot: path.join(parentInfo.realPath, ...segments.reverse()),
        targetExists: false,
      }
    }
    if (parentInfo.kind !== 'missing') {
      throw new Error(`Target ancestor is not a directory: ${cursor}`)
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) {
      return { realRoot: absTarget, targetExists: false }
    }
    segments.push(path.basename(cursor))
    cursor = parent
  }
}

function assertSafeTargetFile(filePath, realRoot, relLabel) {
  const info = inspectPathLstat(filePath)
  if (info.kind === 'eloop') {
    throw new Error(`Refusing symlink loop at ${relLabel}`)
  }
  if (info.kind === 'dangling_symlink') {
    throw new Error(`Refusing dangling symlink at ${relLabel}`)
  }
  if (info.kind === 'dir' || info.kind === 'symlink_dir') {
    throw new Error(`Refusing to write file over directory at ${relLabel}`)
  }
  if (info.kind === 'other') {
    throw new Error(`Refusing non-regular file at ${relLabel}`)
  }
  if (info.kind === 'symlink_file' && !isContainedInRoot(info.realPath, realRoot)) {
    throw new Error(`Refusing symlink escape outside plugin directory at ${relLabel}`)
  }
  let cursor = path.dirname(filePath)
  const absRoot = path.resolve(realRoot)
  while (cursor !== path.dirname(cursor)) {
    const parentInfo = inspectPathLstat(cursor)
    if (parentInfo.kind === 'eloop') {
      throw new Error(`Refusing ancestor symlink loop for ${relLabel}`)
    }
    if (parentInfo.kind === 'symlink_dir' && !isContainedInRoot(parentInfo.realPath, absRoot)) {
      throw new Error(`Refusing ancestor symlink escape outside plugin directory for ${relLabel}`)
    }
    if (parentInfo.realPath === absRoot || path.relative(absRoot, cursor) === '') break
    if (!cursor.startsWith(absRoot + path.sep) && parentInfo.kind === 'missing') break
    cursor = path.dirname(cursor)
  }
  return info
}

function buildEntrypointConfigs(entrypoints, title) {
  return entrypoints.map((type) => {
    if (type === 'aux_pane') {
      return { type: 'aux_pane', title, hideFloatingComposer: true }
    }
    return { type: 'global', title }
  })
}

function buildPluginJson({ name, title, description, version }) {
  // Strictly limited to the official plugin.json allowlist fields.
  const manifest = {
    name,
    displayName: title,
    description,
    version,
    suggestedPrompts: [
      `Open the ${title} panel and show current saved items`,
      `Filter ${title} entries and attach the status summary`,
      `Review ${title} state updates in a background conversation`,
    ],
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function buildMcpConfigJson({ name, runtime }) {
  const isPython = runtime === 'python'
  const config = {
    mcpServers: {
      [name]: {
        command: isPython ? 'python3' : 'node',
        args: [
          isPython ? '${PLUGIN_ROOT}/bin/server.py' : '${PLUGIN_ROOT}/bin/server.mjs',
          '--data-dir=${PLUGIN_DATA}',
        ],
      },
    },
  }
  return `${JSON.stringify(config, null, 2)}\n`
}

function buildNodeServer({ name, title, version, openToolName, appUri, statusUri, htmlEnvVar, entrypointConfigs }) {
  const cfgJson = JSON.stringify({
    name,
    title,
    version,
    openToolName,
    appUri,
    statusUri,
    htmlEnvVar,
    entrypoints: entrypointConfigs,
  }, null, 2)

  return `#!/usr/bin/env node
// Zero-dependency SEP-1865 MCP App stdio server generated by antigravity-mcp-app.mjs.
// Handles JSON-RPC 2.0 over newline-delimited stdin/stdout.

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_CONFIG = ${cfgJson}

const DEFAULT_PROTOCOL_VERSION = '2025-11-25'
const MAX_ITEMS = 500
const MAX_TITLE_LEN = 200
const MAX_NOTE_LEN = 4000
const APP_MIME = 'text/html;profile=mcp-app'
const STATUS_MIME = 'text/markdown'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_HTML_PATH = path.resolve(__dirname, '..', 'assets', 'app.html')

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length)
    }
    if (arg.startsWith('--data_dir=')) {
      return arg.slice('--data_dir='.length)
    }
    if ((arg === '--data-dir' || arg === '--data_dir') && argv[i + 1]) {
      return argv[i + 1]
    }
  }
  return path.join(os.tmpdir(), APP_CONFIG.name + '-u' + (typeof process.getuid === 'function' ? process.getuid() : 'user') + '-data')
}

const DATA_DIR = path.resolve(parseDataDir(process.argv.slice(2)))
const STATE_FILE = path.join(DATA_DIR, 'state.json')

function defaultState() {
  return {
    version: 1,
    nextSeq: 1,
    updatedAt: null,
    items: [],
  }
}

function loadState() {
  try {
    if (!existsSync(STATE_FILE)) return defaultState()
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) {
      return defaultState()
    }
    const items = raw.items
      .filter((item) => item && typeof item === 'object' && typeof item.title === 'string')
      .slice(-MAX_ITEMS)
      .map((item) => ({
        id: String(item.id || ''),
        title: String(item.title).slice(0, MAX_TITLE_LEN),
        note: typeof item.note === 'string' ? item.note.slice(0, MAX_NOTE_LEN) : '',
        status: item.status === 'done' ? 'done' : 'open',
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
      }))
    const nextSeq = Number.isInteger(raw.nextSeq) && raw.nextSeq > 0 ? raw.nextSeq : items.length + 1
    return {
      version: 1,
      nextSeq,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      items,
    }
  } catch {
    return defaultState()
  }
}

function ensurePrivateDataDir() {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
  try {
    const lst = lstatSync(DATA_DIR)
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('Data directory must be a non-symlink directory')
    }
    if (process.platform !== 'win32') {
      chmodSync(DATA_DIR, 0o700)
    }
  } catch (err) {
    if (err && String(err.message || '').includes('non-symlink')) throw err
  }
}

function saveState(state) {
  ensurePrivateDataDir()
  try {
    if (existsSync(STATE_FILE) && lstatSync(STATE_FILE).isSymbolicLink()) {
      throw new Error('Refusing symlink state file')
    }
  } catch (err) {
    if (err && String(err.message || '').includes('symlink')) throw err
  }
  const nonce = Math.random().toString(16).slice(2) + '-' + process.hrtime.bigint().toString(16)
  const tmpFile = path.join(DATA_DIR, '.state.' + process.pid + '.' + nonce + '.tmp')
  writeFileSync(tmpFile, JSON.stringify(state, null, 2) + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  renameSync(tmpFile, STATE_FILE)
}

function filterItems(items, filterText) {
  const needle = String(filterText ?? '').trim().toLowerCase()
  if (!needle) return items
  return items.filter((item) =>
    item.title.toLowerCase().includes(needle) ||
    item.note.toLowerCase().includes(needle) ||
    item.status.toLowerCase().includes(needle),
  )
}

function buildStatePayload(state, filterText = '') {
  const filter = String(filterText ?? '').trim()
  const items = filterItems(state.items, filter)
  return {
    pluginName: APP_CONFIG.name,
    title: APP_CONFIG.title,
    statusUri: APP_CONFIG.statusUri,
    stateFile: path.basename(STATE_FILE),
    filter,
    updatedAt: state.updatedAt,
    count: items.length,
    totalCount: state.items.length,
    items,
  }
}

const ITEM_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
const ASSETS_DIR = path.resolve(__dirname, '..', 'assets')

function escapeMdCell(value) {
  return String(value ?? '').replace(/[\\x00-\\x1f\\x7f\\r\\n]+/g, ' ').replace(/\\|/g, '\\\\|').trim()
}

function buildStatusMarkdown(state) {
  const lines = [
    '# ' + APP_CONFIG.title + ' Status Summary',
    '',
    '- Plugin: \`' + APP_CONFIG.name + '\`',
    '- Updated: ' + (state.updatedAt || 'never'),
    '- Saved items: ' + state.items.length,
    '',
  ]
  if (state.items.length === 0) {
    lines.push('No items saved yet.')
  } else {
    lines.push('| ID | Status | Title | Note |')
    lines.push('| --- | --- | --- | --- |')
    for (const item of state.items) {
      lines.push('| ' + escapeMdCell(item.id) + ' | ' + escapeMdCell(item.status) + ' | ' + escapeMdCell(item.title) + ' | ' + escapeMdCell(item.note) + ' |')
    }
  }
  return lines.join('\\n') + '\\n'
}

function readAppHtml() {
  const override = process.env[APP_CONFIG.htmlEnvVar]
  const htmlPath = override && override.trim() ? path.resolve(override.trim()) : DEFAULT_HTML_PATH
  const lst = lstatSync(htmlPath)
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error('App HTML asset must be a regular non-symlink file: ' + htmlPath)
  }
  const realHtml = realpathSync(htmlPath)
  const realAssets = realpathSync(ASSETS_DIR)
  const rel = path.relative(realAssets, realHtml)
  if (override && override.trim() && (rel.startsWith('..') || path.isAbsolute(rel)) && process.env.AGENT_DELIVERY_ALLOW_EXTERNAL_HTML !== '1') {
    throw new Error('HTML override must reside inside plugin assets/ directory: ' + htmlPath)
  }
  return readFileSync(realHtml, 'utf8')
}

function getToolsList() {
  return [
    {
      name: APP_CONFIG.openToolName,
      title: APP_CONFIG.title,
      description: 'Open the ' + APP_CONFIG.title + ' MCP App panel. All arguments are optional; empty {} returns the default state view.',
      inputSchema: {
        type: 'object',
        properties: {
          filter: {
            type: 'string',
            description: 'Optional substring filter applied to saved items.',
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: {
          resourceUri: APP_CONFIG.appUri,
        },
        'com.google.antigravity/ui': {
          entrypoints: APP_CONFIG.entrypoints,
        },
      },
    },
    {
      name: 'app_refresh_state',
      title: 'Refresh ' + APP_CONFIG.title + ' State',
      description: 'App-only tool that reloads persisted state from PLUGIN_DATA.',
      inputSchema: {
        type: 'object',
        properties: {
          filter: {
            type: 'string',
            description: 'Optional substring filter applied to saved items.',
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    {
      name: 'app_save_item',
      title: 'Save ' + APP_CONFIG.title + ' Item',
      description: 'App-only tool that eagerly persists an item to PLUGIN_DATA.',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Optional existing item ID to update.',
          },
          title: {
            type: 'string',
            description: 'Item title (required).',
          },
          note: {
            type: 'string',
            description: 'Optional note text.',
          },
          status: {
            type: 'string',
            enum: ['open', 'done'],
            description: 'Optional item status.',
          },
        },
        required: ['title'],
        additionalProperties: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
  ]
}

function getResourcesList() {
  return [
    {
      uri: APP_CONFIG.appUri,
      name: APP_CONFIG.title + ' App',
      description: 'Self-contained SEP-1865 MCP App UI for ' + APP_CONFIG.title + '.',
      mimeType: APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
          csp: { connectDomains: [], resourceDomains: [] },
        },
      },
    },
    {
      uri: APP_CONFIG.statusUri,
      name: APP_CONFIG.title + ' Status Summary',
      description: 'Read-only dynamic Markdown summary of persisted state.',
      mimeType: STATUS_MIME,
    },
  ]
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

function sendResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  sendJson({ jsonrpc: '2.0', id, error })
}

function handleToolCall(id, params) {
  const toolName = params && typeof params.name === 'string' ? params.name : ''
  const args = params && params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
    ? params.arguments
    : {}

  if (toolName === APP_CONFIG.openToolName) {
    const state = loadState()
    const payload = buildStatePayload(state, args.filter)
    const summaryText = APP_CONFIG.title + ' ready (' + payload.count + '/' + payload.totalCount + ' items).'
    sendResult(id, {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: payload,
    })
    return
  }

  if (toolName === 'app_refresh_state') {
    const state = loadState()
    const payload = buildStatePayload(state, args.filter)
    sendResult(id, {
      content: [{ type: 'text', text: 'Loaded ' + payload.count + ' item(s).' }],
      structuredContent: payload,
    })
    return
  }

  if (toolName === 'app_save_item') {
    const itemTitle = typeof args.title === 'string' ? args.title.trim().slice(0, MAX_TITLE_LEN) : ''
    if (!itemTitle) {
      sendResult(id, {
        isError: true,
        content: [{ type: 'text', text: 'Parameter "title" must be a non-empty string.' }],
      })
      return
    }
    const note = typeof args.note === 'string' ? args.note.slice(0, MAX_NOTE_LEN) : ''
    const status = args.status === 'done' ? 'done' : 'open'
    const requestedId = typeof args.id === 'string' ? args.id.trim() : ''
    if (requestedId && !ITEM_ID_RE.test(requestedId)) {
      sendResult(id, {
        isError: true,
        content: [{ type: 'text', text: 'Parameter "id" must match ^[A-Za-z0-9._-]{1,64}$.' }],
      })
      return
    }

    const state = loadState()
    const now = new Date().toISOString()
    let saved
    if (requestedId) {
      const existing = state.items.find((item) => item.id === requestedId)
      if (existing) {
        existing.title = itemTitle
        existing.note = note
        existing.status = status
        existing.updatedAt = now
        saved = existing
      }
    }
    if (!saved) {
      const newId = requestedId || ('item-' + state.nextSeq)
      state.nextSeq += 1
      saved = { id: newId, title: itemTitle, note, status, updatedAt: now }
      state.items.push(saved)
      if (state.items.length > MAX_ITEMS) {
        state.items = state.items.slice(-MAX_ITEMS)
      }
    }
    state.updatedAt = now
    saveState(state)

    const payload = {
      ...buildStatePayload(state),
      saved,
    }
    sendResult(id, {
      content: [{ type: 'text', text: 'Saved item ' + saved.id + ': ' + saved.title }],
      structuredContent: payload,
    })
    return
  }

  sendError(id, -32602, 'Unknown tool: ' + toolName)
}

function handleMessage(rawLine) {
  const line = rawLine.trim()
  if (!line) return

  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    sendError(null, -32700, 'Parse error')
    return
  }

  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
    sendError(msg && 'id' in msg ? msg.id : null, -32600, 'Invalid Request')
    return
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id')
  const method = msg.method
  if (typeof method !== 'string' || !method) {
    if (hasId) sendError(msg.id, -32600, 'Invalid Request')
    return
  }

  // Notifications carry no id and expect no response.
  if (!hasId) return

  const params = msg.params && typeof msg.params === 'object' ? msg.params : {}

  try {
    if (method === 'initialize') {
      const protocolVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION
      sendResult(msg.id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: {
          name: APP_CONFIG.name,
          version: APP_CONFIG.version,
        },
      })
      return
    }

    if (method === 'ping') {
      sendResult(msg.id, {})
      return
    }

    if (method === 'tools/list') {
      sendResult(msg.id, { tools: getToolsList() })
      return
    }

    if (method === 'tools/call') {
      handleToolCall(msg.id, params)
      return
    }

    if (method === 'resources/list') {
      sendResult(msg.id, { resources: getResourcesList() })
      return
    }

    if (method === 'resources/read') {
      const uri = typeof params.uri === 'string' ? params.uri : ''
      if (uri === APP_CONFIG.appUri) {
        const html = readAppHtml()
        sendResult(msg.id, {
          contents: [
            {
              uri: APP_CONFIG.appUri,
              mimeType: APP_MIME,
              text: html,
              _meta: { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } },
            },
          ],
        })
        return
      }
      if (uri === APP_CONFIG.statusUri) {
        const state = loadState()
        sendResult(msg.id, {
          contents: [
            {
              uri: APP_CONFIG.statusUri,
              mimeType: STATUS_MIME,
              text: buildStatusMarkdown(state),
            },
          ],
        })
        return
      }
      sendError(msg.id, -32002, 'Resource not found: ' + uri)
      return
    }

    sendError(msg.id, -32601, 'Method not found: ' + method)
  } catch (err) {
    sendError(msg.id, -32603, err instanceof Error ? err.message : String(err))
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  while (true) {
    const nlIndex = buffer.indexOf('\\n')
    if (nlIndex < 0) break
    const line = buffer.slice(0, nlIndex).replace(/\\r$/, '')
    buffer = buffer.slice(nlIndex + 1)
    handleMessage(line)
  }
})
process.stdin.on('end', () => {
  if (buffer.trim()) {
    handleMessage(buffer.replace(/\\r$/, ''))
    buffer = ''
  }
})
`
}

function buildPythonServer({ name, title, version, openToolName, appUri, statusUri, htmlEnvVar, entrypointConfigs }) {
  // Embed config as JSON string literal parsed via json.loads to keep Python booleans exact.
  const cfgJson = JSON.stringify({
    name,
    title,
    version,
    openToolName,
    appUri,
    statusUri,
    htmlEnvVar,
    entrypoints: entrypointConfigs,
  })
  const pyCfgLiteral = JSON.stringify(cfgJson)

  return `#!/usr/bin/env python3
"""Zero-dependency SEP-1865 MCP App stdio server generated by antigravity-mcp-app.mjs."""

import datetime
import json
import os
import re
import sys
import tempfile

APP_CONFIG = json.loads(${pyCfgLiteral})

DEFAULT_PROTOCOL_VERSION = "2025-11-25"
MAX_ITEMS = 500
MAX_TITLE_LEN = 200
MAX_NOTE_LEN = 4000
APP_MIME = "text/html;profile=mcp-app"
STATUS_MIME = "text/markdown"

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_HTML_PATH = os.path.normpath(os.path.join(BASE_DIR, "..", "assets", "app.html"))


def parse_data_dir(argv):
    for i, arg in enumerate(argv):
        if arg.startswith("--data-dir="):
            return arg[len("--data-dir="):]
        if arg.startswith("--data_dir="):
            return arg[len("--data_dir="):]
        if arg in ("--data-dir", "--data_dir") and i + 1 < len(argv):
            return argv[i + 1]
    return os.path.join(tempfile.gettempdir(), APP_CONFIG["name"] + "-u" + str(os.getuid() if hasattr(os, "getuid") else "user") + "-data")


DATA_DIR = os.path.abspath(parse_data_dir(sys.argv[1:]))
STATE_FILE = os.path.join(DATA_DIR, "state.json")


def default_state():
    return {
        "version": 1,
        "nextSeq": 1,
        "updatedAt": None,
        "items": [],
    }


def load_state():
    if not os.path.exists(STATE_FILE):
        return default_state()
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
            return default_state()
        items = []
        for item in raw["items"][-MAX_ITEMS:]:
            if not isinstance(item, dict) or not isinstance(item.get("title"), str):
                continue
            note_val = item.get("note")
            status_val = item.get("status")
            updated_val = item.get("updatedAt")
            items.append({
                "id": str(item.get("id") or ""),
                "title": item["title"][:MAX_TITLE_LEN],
                "note": note_val[:MAX_NOTE_LEN] if isinstance(note_val, str) else "",
                "status": "done" if status_val == "done" else "open",
                "updatedAt": updated_val if isinstance(updated_val, str) else None,
            })
        next_seq = raw.get("nextSeq")
        if not isinstance(next_seq, int) or isinstance(next_seq, bool) or next_seq <= 0:
            next_seq = len(items) + 1
        updated_at = raw.get("updatedAt")
        return {
            "version": 1,
            "nextSeq": next_seq,
            "updatedAt": updated_at if isinstance(updated_at, str) else None,
            "items": items,
        }
    except Exception:
        return default_state()


def save_state(state):
    os.makedirs(DATA_DIR, mode=0o700, exist_ok=True)
    if os.path.islink(DATA_DIR):
        raise RuntimeError("Data directory must not be a symlink")
    try:
        os.chmod(DATA_DIR, 0o700)
    except OSError:
        pass
    if os.path.islink(STATE_FILE):
        raise RuntimeError("Refusing symlink state file")
    fd, tmp_path = tempfile.mkstemp(prefix=".state.", suffix=".tmp", dir=DATA_DIR)
    try:
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(state, fh, ensure_ascii=False, indent=2)
            fh.write("\\n")
        os.replace(tmp_path, STATE_FILE)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def filter_items(items, filter_text):
    needle = str(filter_text or "").strip().lower()
    if not needle:
        return items
    return [
        item for item in items
        if needle in item["title"].lower()
        or needle in item["note"].lower()
        or needle in item["status"].lower()
    ]


def build_state_payload(state, filter_text=""):
    flt = str(filter_text or "").strip()
    items = filter_items(state["items"], flt)
    return {
        "pluginName": APP_CONFIG["name"],
        "title": APP_CONFIG["title"],
        "statusUri": APP_CONFIG["statusUri"],
        "stateFile": os.path.basename(STATE_FILE),
        "filter": flt,
        "updatedAt": state["updatedAt"],
        "count": len(items),
        "totalCount": len(state["items"]),
        "items": items,
    }


ITEM_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
ASSETS_DIR = os.path.normpath(os.path.join(BASE_DIR, "..", "assets"))


def escape_md_cell(value):
    return re.sub(r"[\\x00-\\x1f\\x7f\\r\\n]+", " ", str(value or "")).replace("|", "\\\\|").strip()


def build_status_markdown(state):
    lines = [
        "# " + APP_CONFIG["title"] + " Status Summary",
        "",
        "- Plugin: \`" + APP_CONFIG["name"] + "\`",
        "- Updated: " + (state["updatedAt"] or "never"),
        "- Saved items: " + str(len(state["items"])),
        "",
    ]
    if not state["items"]:
        lines.append("No items saved yet.")
    else:
        lines.append("| ID | Status | Title | Note |")
        lines.append("| --- | --- | --- | --- |")
        for item in state["items"]:
            lines.append(
                "| "
                + escape_md_cell(item["id"])
                + " | "
                + escape_md_cell(item["status"])
                + " | "
                + escape_md_cell(item["title"])
                + " | "
                + escape_md_cell(item["note"])
                + " |"
            )
    return "\\n".join(lines) + "\\n"


def read_app_html():
    override = os.environ.get(APP_CONFIG["htmlEnvVar"], "").strip()
    html_path = os.path.abspath(override) if override else DEFAULT_HTML_PATH
    if os.path.islink(html_path) or not os.path.isfile(html_path):
        raise RuntimeError("App HTML asset must be a regular non-symlink file: " + html_path)
    real_html = os.path.realpath(html_path)
    real_assets = os.path.realpath(ASSETS_DIR)
    if override and os.environ.get("AGENT_DELIVERY_ALLOW_EXTERNAL_HTML") != "1":
        if os.path.commonpath([real_assets, real_html]) != real_assets:
            raise RuntimeError("HTML override must reside inside plugin assets/ directory: " + html_path)
    with open(real_html, "r", encoding="utf-8") as fh:
        return fh.read()


def get_tools_list():
    return [
        {
            "name": APP_CONFIG["openToolName"],
            "title": APP_CONFIG["title"],
            "description": "Open the " + APP_CONFIG["title"] + " MCP App panel. All arguments are optional; empty {} returns the default state view.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filter": {
                        "type": "string",
                        "description": "Optional substring filter applied to saved items.",
                    },
                },
                "additionalProperties": False,
            },
            "_meta": {
                "ui": {
                    "resourceUri": APP_CONFIG["appUri"],
                },
                "com.google.antigravity/ui": {
                    "entrypoints": APP_CONFIG["entrypoints"],
                },
            },
        },
        {
            "name": "app_refresh_state",
            "title": "Refresh " + APP_CONFIG["title"] + " State",
            "description": "App-only tool that reloads persisted state from PLUGIN_DATA.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filter": {
                        "type": "string",
                        "description": "Optional substring filter applied to saved items.",
                    },
                },
                "additionalProperties": False,
            },
            "_meta": {
                "ui": {
                    "visibility": ["app"],
                },
            },
        },
        {
            "name": "app_save_item",
            "title": "Save " + APP_CONFIG["title"] + " Item",
            "description": "App-only tool that eagerly persists an item to PLUGIN_DATA.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "Optional existing item ID to update.",
                    },
                    "title": {
                        "type": "string",
                        "description": "Item title (required).",
                    },
                    "note": {
                        "type": "string",
                        "description": "Optional note text.",
                    },
                    "status": {
                        "type": "string",
                        "enum": ["open", "done"],
                        "description": "Optional item status.",
                    },
                },
                "required": ["title"],
                "additionalProperties": False,
            },
            "_meta": {
                "ui": {
                    "visibility": ["app"],
                },
            },
        },
    ]


def get_resources_list():
    return [
        {
            "uri": APP_CONFIG["appUri"],
            "name": APP_CONFIG["title"] + " App",
            "description": "Self-contained SEP-1865 MCP App UI for " + APP_CONFIG["title"] + ".",
            "mimeType": APP_MIME,
            "_meta": {
                "ui": {
                    "prefersBorder": False,
                    "csp": {"connectDomains": [], "resourceDomains": []},
                },
            },
        },
        {
            "uri": APP_CONFIG["statusUri"],
            "name": APP_CONFIG["title"] + " Status Summary",
            "description": "Read-only dynamic Markdown summary of persisted state.",
            "mimeType": STATUS_MIME,
        },
    ]


def send_json(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\\n")
    sys.stdout.flush()


def send_result(req_id, result):
    send_json({"jsonrpc": "2.0", "id": req_id, "result": result})


def send_error(req_id, code, message, data=None):
    err = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    send_json({"jsonrpc": "2.0", "id": req_id, "error": err})


def utc_now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def handle_tool_call(req_id, params):
    tool_name = params.get("name") if isinstance(params.get("name"), str) else ""
    args = params.get("arguments")
    if not isinstance(args, dict):
        args = {}

    if tool_name == APP_CONFIG["openToolName"]:
        state = load_state()
        payload = build_state_payload(state, args.get("filter", ""))
        summary_text = (
            APP_CONFIG["title"]
            + " ready ("
            + str(payload["count"])
            + "/"
            + str(payload["totalCount"])
            + " items)."
        )
        send_result(req_id, {
            "content": [{"type": "text", "text": summary_text}],
            "structuredContent": payload,
        })
        return

    if tool_name == "app_refresh_state":
        state = load_state()
        payload = build_state_payload(state, args.get("filter", ""))
        send_result(req_id, {
            "content": [{"type": "text", "text": "Loaded " + str(payload["count"]) + " item(s)."}],
            "structuredContent": payload,
        })
        return

    if tool_name == "app_save_item":
        raw_title = args.get("title")
        item_title = raw_title.strip()[:MAX_TITLE_LEN] if isinstance(raw_title, str) else ""
        if not item_title:
            send_result(req_id, {
                "isError": True,
                "content": [{"type": "text", "text": 'Parameter "title" must be a non-empty string.'}],
            })
            return
        note = args.get("note")[:MAX_NOTE_LEN] if isinstance(args.get("note"), str) else ""
        status = "done" if args.get("status") == "done" else "open"
        requested_id = args.get("id").strip() if isinstance(args.get("id"), str) else ""
        if requested_id and not ITEM_ID_RE.match(requested_id):
            send_result(req_id, {
                "isError": True,
                "content": [{"type": "text", "text": 'Parameter "id" must match ^[A-Za-z0-9._-]{1,64}$.'}],
            })
            return

        state = load_state()
        now = utc_now_iso()
        saved = None
        if requested_id:
            for existing in state["items"]:
                if existing["id"] == requested_id:
                    existing["title"] = item_title
                    existing["note"] = note
                    existing["status"] = status
                    existing["updatedAt"] = now
                    saved = existing
                    break
        if saved is None:
            new_id = requested_id or ("item-" + str(state["nextSeq"]))
            state["nextSeq"] += 1
            saved = {
                "id": new_id,
                "title": item_title,
                "note": note,
                "status": status,
                "updatedAt": now,
            }
            state["items"].append(saved)
            if len(state["items"]) > MAX_ITEMS:
                state["items"] = state["items"][-MAX_ITEMS:]
        state["updatedAt"] = now
        save_state(state)

        payload = build_state_payload(state)
        payload["saved"] = saved
        send_result(req_id, {
            "content": [{"type": "text", "text": "Saved item " + saved["id"] + ": " + saved["title"]}],
            "structuredContent": payload,
        })
        return

    send_error(req_id, -32602, "Unknown tool: " + tool_name)


def handle_message(raw_line):
    line = raw_line.strip()
    if not line:
        return
    try:
        msg = json.loads(line)
    except ValueError:
        send_error(None, -32700, "Parse error")
        return

    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
        req_id = msg.get("id") if isinstance(msg, dict) and "id" in msg else None
        send_error(req_id, -32600, "Invalid Request")
        return

    has_id = "id" in msg
    method = msg.get("method")
    if not isinstance(method, str) or not method:
        if has_id:
            send_error(msg["id"], -32600, "Invalid Request")
        return

    if not has_id:
        return

    req_id = msg["id"]
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

    try:
        if method == "initialize":
            proto = params.get("protocolVersion")
            if not isinstance(proto, str) or not proto.strip():
                proto = DEFAULT_PROTOCOL_VERSION
            send_result(req_id, {
                "protocolVersion": proto.strip(),
                "capabilities": {
                    "tools": {"listChanged": False},
                    "resources": {"subscribe": False, "listChanged": False},
                },
                "serverInfo": {
                    "name": APP_CONFIG["name"],
                    "version": APP_CONFIG["version"],
                },
            })
            return

        if method == "ping":
            send_result(req_id, {})
            return

        if method == "tools/list":
            send_result(req_id, {"tools": get_tools_list()})
            return

        if method == "tools/call":
            handle_tool_call(req_id, params)
            return

        if method == "resources/list":
            send_result(req_id, {"resources": get_resources_list()})
            return

        if method == "resources/read":
            uri = params.get("uri") if isinstance(params.get("uri"), str) else ""
            if uri == APP_CONFIG["appUri"]:
                html = read_app_html()
                send_result(req_id, {
                    "contents": [
                        {
                            "uri": APP_CONFIG["appUri"],
                            "mimeType": APP_MIME,
                            "text": html,
                            "_meta": {"ui": {"prefersBorder": False, "csp": {"connectDomains": [], "resourceDomains": []}}},
                        }
                    ]
                })
                return
            if uri == APP_CONFIG["statusUri"]:
                state = load_state()
                send_result(req_id, {
                    "contents": [
                        {
                            "uri": APP_CONFIG["statusUri"],
                            "mimeType": STATUS_MIME,
                            "text": build_status_markdown(state),
                        }
                    ]
                })
                return
            send_error(req_id, -32002, "Resource not found: " + uri)
            return

        send_error(req_id, -32601, "Method not found: " + method)
    except Exception as exc:
        send_error(req_id, -32603, str(exc))


def main():
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    for line in sys.stdin:
        handle_message(line)


if __name__ == "__main__":
    main()
`
}

function buildAppHtml({ name, title, version, statusUri }) {
  const safeTitleHtml = escapeHtml(title)
  const safeNameHtml = escapeHtml(name)
  const appConfigLiteral = safeJsonForScript({ name, title, version, statusUri })

  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none';">
  <title>${safeTitleHtml}</title>
  <style>
    :root {
      color-scheme: light dark;
      --color-background-primary: #ffffff;
      --color-background-secondary: #f4f5f7;
      --color-background-tertiary: #e9ecf0;
      --color-text-primary: #181a1f;
      --color-text-secondary: #525866;
      --color-text-success: #1a7f37;
      --color-text-danger: #cf222e;
      --color-border-primary: #d0d7de;
      --color-border-secondary: #e2e6eb;
      --color-ring-primary: #0969da;
      --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }

    :root[data-theme="dark"] {
      --color-background-primary: #0d1117;
      --color-background-secondary: #161b22;
      --color-background-tertiary: #21262d;
      --color-text-primary: #e6edf3;
      --color-text-secondary: #9da7b3;
      --color-text-success: #3fb950;
      --color-text-danger: #f85149;
      --color-border-primary: #30363d;
      --color-border-secondary: #21262d;
      --color-ring-primary: #58a6ff;
    }

    * {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--color-background-primary, #ffffff);
      color: var(--color-text-primary, #181a1f);
      font-family: var(--font-sans, system-ui, sans-serif);
      font-size: 13px;
      line-height: 1.45;
    }

    .app {
      display: flex;
      flex-direction: column;
      min-height: 100vh;
      max-width: 960px;
      margin: 0 auto;
      padding: 14px;
      gap: 12px;
    }

    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--color-border-primary, #d0d7de);
    }

    .title-group h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 650;
    }

    .subtitle {
      color: var(--color-text-secondary, #525866);
      font-size: 12px;
    }

    .badge {
      border: 1px solid var(--color-border-primary, #d0d7de);
      background: var(--color-background-secondary, #f4f5f7);
      border-radius: 999px;
      padding: 2px 10px;
      font-size: 11px;
      color: var(--color-text-secondary, #525866);
    }

    .panel {
      background: var(--color-background-secondary, #f4f5f7);
      border: 1px solid var(--color-border-primary, #d0d7de);
      border-radius: 10px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    input[type="text"] {
      flex: 1 1 160px;
      min-width: 0;
      padding: 7px 10px;
      border-radius: 7px;
      border: 1px solid var(--color-border-primary, #d0d7de);
      background: var(--color-background-primary, #ffffff);
      color: var(--color-text-primary, #181a1f);
      font: inherit;
    }

    input[type="text"]:focus-visible,
    button:focus-visible {
      outline: 2px solid var(--color-ring-primary, #0969da);
      outline-offset: 1px;
    }

    button {
      cursor: pointer;
      padding: 7px 12px;
      border-radius: 7px;
      border: 1px solid var(--color-border-primary, #d0d7de);
      background: var(--color-background-primary, #ffffff);
      color: var(--color-text-primary, #181a1f);
      font: inherit;
      font-weight: 500;
      white-space: nowrap;
    }

    button.primary {
      background: var(--color-ring-primary, #0969da);
      border-color: var(--color-ring-primary, #0969da);
      color: #ffffff;
    }

    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .items-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .item-card {
      background: var(--color-background-primary, #ffffff);
      border: 1px solid var(--color-border-secondary, #e2e6eb);
      border-radius: 8px;
      padding: 8px 10px;
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 10px;
    }

    .item-title {
      font-weight: 600;
    }

    .item-note {
      color: var(--color-text-secondary, #525866);
      font-size: 12px;
      margin-top: 2px;
    }

    .empty {
      color: var(--color-text-secondary, #525866);
      font-style: italic;
      padding: 6px 0;
    }

    .actions-bar {
      margin-top: auto;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      padding-top: 10px;
      border-top: 1px solid var(--color-border-primary, #d0d7de);
    }

    .status {
      font-size: 12px;
      color: var(--color-text-secondary, #525866);
      min-height: 18px;
    }

    .status.ok {
      color: var(--color-text-success, #1a7f37);
    }

    .status.err {
      color: var(--color-text-danger, #cf222e);
    }
  </style>
</head>
<body>
  <main class="app">
    <header>
      <div class="title-group">
        <h1>${safeTitleHtml}</h1>
        <div class="subtitle">SEP-1865 MCP App &middot; ${safeNameHtml} &middot; Server-persisted state</div>
      </div>
      <span id="conn-badge" class="badge">Connecting...</span>
    </header>

    <section class="panel" aria-label="State editor">
      <div class="row">
        <input id="item-title" type="text" placeholder="Item title (saved eagerly via app_save_item)">
        <input id="item-note" type="text" placeholder="Optional note">
        <button id="btn-save" type="button" class="primary">Save Item</button>
        <button id="btn-refresh" type="button">Refresh</button>
      </div>
      <ul id="items-list" class="items-list"></ul>
    </section>

    <section class="panel" aria-label="Host actions">
      <div class="row">
        <input id="file-uri" type="text" value="file:///workspace/README.md" aria-label="Workspace file URI">
        <button id="btn-open-file" type="button">Open File in Side Pane</button>
      </div>
      <div id="status-line" class="status" role="status" aria-live="polite"></div>
    </section>

    <footer class="actions-bar">
      <button id="btn-attach-context" type="button">Attach Status Pill</button>
      <button id="btn-spawn-chat" type="button">New Background Conversation</button>
    </footer>
  </main>

  <script>
    (() => {
      // Zero-external-dependency SEP-1865 postMessage JSON-RPC 2.0 client.
      // State is persisted strictly through server app-only tools (no browser storage).
      const APP_CONFIG = ${appConfigLiteral};
      const PROTOCOL_VERSION = '2025-11-25';

      const els = {
        badge: document.getElementById('conn-badge'),
        itemTitle: document.getElementById('item-title'),
        itemNote: document.getElementById('item-note'),
        btnSave: document.getElementById('btn-save'),
        btnRefresh: document.getElementById('btn-refresh'),
        itemsList: document.getElementById('items-list'),
        fileUri: document.getElementById('file-uri'),
        btnOpenFile: document.getElementById('btn-open-file'),
        btnAttachContext: document.getElementById('btn-attach-context'),
        btnSpawnChat: document.getElementById('btn-spawn-chat'),
        statusLine: document.getElementById('status-line'),
      };

      let nextId = 1;
      const pending = new Map();
      const ALLOWED_CSS_VAR_RE = /^--(?:color-(?:background|text|border|ring|accent|surface|shadow)(?:-(?:primary|secondary|tertiary|inverse|success|warning|danger|info|hover|active|muted|subtle))?|font-(?:sans|mono|family|size)(?:-(?:xs|sm|md|lg|base|mono|sans))?|radius-(?:sm|md|lg|xl|full))$/;
      const UNSAFE_CSS_VALUE_RE = /(?:url|image-set|expression|var)\\s*\\(|@import|javascript:|\\/\\*|[;{}<>\\\\]/i;
      const SAFE_CSS_VALUE_RE = /^[#().,%+\\-\\sA-Za-z0-9_]{1,120}$/;
      let hostOrigin = null;
      let initRequestId = null;
      let queuedNotifications = [];
      const sessionNonce = (window.crypto && typeof window.crypto.getRandomValues === 'function')
        ? Array.from(window.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
        : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));

      let hostCapabilities = {};
      let currentState = { items: [], filter: '' };
      let connected = false;

      function isSafeCssValue(raw) {
        const s = String(raw ?? '').trim();
        if (!s || UNSAFE_CSS_VALUE_RE.test(s)) return false;
        return SAFE_CSS_VALUE_RE.test(s);
      }

      function isValidFileUri(uri) {
        if (typeof uri !== 'string' || !uri.trim() || /[\\x00-\\x1f\\x7f]/.test(uri)) return false;
        try {
          return new URL(uri.trim()).protocol === 'file:';
        } catch {
          return false;
        }
      }

      function setStatus(text, tone) {
        els.statusLine.textContent = text;
        els.statusLine.className = tone ? 'status ' + tone : 'status';
      }

      function applyHostContext(ctx) {
        if (!ctx || typeof ctx !== 'object') return;
        if (ctx.theme === 'dark' || ctx.theme === 'light') {
          document.documentElement.setAttribute('data-theme', ctx.theme);
        }
        const vars = ctx.styles && ctx.styles.variables;
        if (vars && typeof vars === 'object') {
          for (const [key, value] of Object.entries(vars)) {
            if (ALLOWED_CSS_VAR_RE.test(key) && typeof value === 'string' && isSafeCssValue(value)) {
              document.documentElement.style.setProperty(key, value.trim());
            }
          }
        }
      }

      function updateCapabilityButtons() {
        const hasTools = !connected || Boolean(hostCapabilities.serverTools);
        const hasContext = Boolean(hostCapabilities.updateModelContext);
        const hasMessage = Boolean(hostCapabilities.message);

        els.btnSave.disabled = !connected || !hasTools;
        els.btnRefresh.disabled = !connected || !hasTools;
        els.btnAttachContext.disabled = !connected || !hasContext;
        els.btnSpawnChat.disabled = !connected || !hasMessage;
        els.btnAttachContext.title = hasContext
          ? 'Attach zero-preload resource_link pill to the next message'
          : 'Unavailable on this host surface (for example global view)';
        els.btnSpawnChat.title = hasMessage
          ? 'Start a new background conversation in the same project'
          : 'Unavailable on this host surface (for example global view)';
      }

      function renderItems(payload) {
        if (payload && typeof payload === 'object') {
          currentState = {
            ...currentState,
            ...payload,
            items: Array.isArray(payload.items) ? payload.items : [],
          };
        }
        els.itemsList.textContent = '';
        if (currentState.items.length === 0) {
          const empty = document.createElement('li');
          empty.className = 'empty';
          empty.textContent = 'No items saved yet. Add one above to persist in PLUGIN_DATA.';
          els.itemsList.appendChild(empty);
          return;
        }
        for (const item of currentState.items) {
          const li = document.createElement('li');
          li.className = 'item-card';

          const body = document.createElement('div');
          const title = document.createElement('div');
          title.className = 'item-title';
          title.textContent = item.title || '(untitled)';
          body.appendChild(title);

          if (item.note) {
            const note = document.createElement('div');
            note.className = 'item-note';
            note.textContent = item.note;
            body.appendChild(note);
          }

          const right = document.createElement('div');
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.textContent = item.status === 'done' ? 'Done' : 'Open';
          toggle.addEventListener('click', () => {
            saveItem({
              id: item.id,
              title: item.title,
              note: item.note || '',
              status: item.status === 'done' ? 'open' : 'done',
            });
          });
          right.appendChild(toggle);

          li.appendChild(body);
          li.appendChild(right);
          els.itemsList.appendChild(li);
        }
      }

      function postToHost(message) {
        if (!window.parent || window.parent === window) return;
        const targetOrigin = hostOrigin && hostOrigin !== 'null' ? hostOrigin : '*';
        window.parent.postMessage(message, targetOrigin);
      }

      function sendNotification(method, params) {
        postToHost({ jsonrpc: '2.0', method, params: params || {} });
      }

      function sendRequest(method, params, timeoutMs = 15000) {
        const id = nextId;
        nextId += 1;
        if (method === 'ui/initialize') {
          initRequestId = id;
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(method + ' request timed out'));
          }, timeoutMs);
          pending.set(id, { resolve, reject, timer });
          postToHost({ jsonrpc: '2.0', id, method, params: params || {} });
        });
      }

      function reportSize() {
        const root = document.documentElement;
        const height = Math.ceil(document.body ? document.body.scrollHeight : root.scrollHeight);
        const width = Math.ceil(root.clientWidth || window.innerWidth || 0);
        if (connected && height > 0) {
          sendNotification('ui/notifications/size-changed', { width, height });
        }
      }

      async function callServerTool(name, args) {
        const result = await sendRequest('tools/call', { name, arguments: args || {} });
        if (result && result.isError) {
          const msg = result.content && result.content[0] && result.content[0].text;
          throw new Error(msg || ('Tool error: ' + name));
        }
        return result;
      }

      async function refreshState() {
        try {
          setStatus('Refreshing persisted state...', '');
          const res = await callServerTool('app_refresh_state', {
            filter: currentState.filter || '',
          });
          if (res && res.structuredContent) {
            renderItems(res.structuredContent);
          }
          setStatus('State synced from PLUGIN_DATA.', 'ok');
        } catch (err) {
          setStatus('Refresh failed: ' + (err && err.message ? err.message : String(err)), 'err');
        }
      }

      async function saveItem(payload) {
        const title = String(payload.title || '').trim();
        if (!title) {
          setStatus('Enter an item title before saving.', 'err');
          return;
        }
        try {
          setStatus('Saving to PLUGIN_DATA...', '');
          const res = await callServerTool('app_save_item', {
            ...(payload.id ? { id: payload.id } : {}),
            title,
            note: payload.note || '',
            status: payload.status === 'done' ? 'done' : 'open',
          });
          if (res && res.structuredContent) {
            renderItems(res.structuredContent);
          }
          if (!payload.id) {
            els.itemTitle.value = '';
            els.itemNote.value = '';
          }
          setStatus('Saved eagerly to server storage.', 'ok');
        } catch (err) {
          setStatus('Save failed: ' + (err && err.message ? err.message : String(err)), 'err');
        }
      }

      async function attachStatusPill() {
        try {
          await sendRequest('ui/update-model-context', {
            content: [
              {
                type: 'resource_link',
                uri: APP_CONFIG.statusUri,
                name: APP_CONFIG.name + '-status-summary',
                title: APP_CONFIG.title + ' Status',
                mimeType: 'text/markdown',
              },
            ],
          });
          setStatus('Attached zero-preload resource_link pill to your next message.', 'ok');
        } catch (err) {
          setStatus('Attach context failed: ' + (err && err.message ? err.message : String(err)), 'err');
        }
      }

      async function openFileInAuxPane() {
        const uri = els.fileUri.value.trim();
        if (!isValidFileUri(uri)) {
          setStatus('Enter a valid file:// URI first.', 'err');
          return;
        }
        try {
          const res = await sendRequest('com.google.antigravity/toggle-aux-pane', {
            tabType: 'fileView',
            uri,
          });
          if (res && res.isError) {
            setStatus('Side pane unavailable for this URI or surface; open the file directly instead.', 'err');
            return;
          }
          setStatus('Opened file in side pane.', 'ok');
        } catch (err) {
          if (err && err.code === -32601) {
            setStatus('Host does not support com.google.antigravity/toggle-aux-pane (-32601).', 'err');
            return;
          }
          setStatus('Open file failed: ' + (err && err.message ? err.message : String(err)), 'err');
        }
      }

      async function spawnBackgroundConversation() {
        try {
          const text = 'Review the current ' + APP_CONFIG.title + ' state from ' + APP_CONFIG.statusUri + ' (' + currentState.items.length + ' items saved).';
          const res = await sendRequest('ui/message', {
            role: 'user',
            content: [{ type: 'text', text }],
            _meta: {
              'com.google.antigravity/message': { target: 'new' },
            },
          });
          const convId = res && res._meta && res._meta['com.google.antigravity/message']
            ? res._meta['com.google.antigravity/message'].conversationId
            : '';
          setStatus(
            convId
              ? ('Started background conversation: ' + convId)
              : 'Started background conversation.',
            'ok',
          );
        } catch (err) {
          setStatus('New conversation failed: ' + (err && err.message ? err.message : String(err)), 'err');
        }
      }

      function handleHostNotification(method, params) {
        if (method === 'ui/notifications/tool-input') {
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          if (typeof args.filter === 'string') currentState.filter = args.filter;
          setStatus('Loading tool output...', '');
        } else if (method === 'ui/notifications/tool-result') {
          if (params.structuredContent) {
            renderItems(params.structuredContent);
          }
          setStatus('Synced from tool result.', 'ok');
          reportSize();
        } else if (method === 'ui/notifications/tool-cancelled') {
          setStatus('Tool call was cancelled.', 'err');
        } else if (method === 'ui/notifications/host-context-changed') {
          applyHostContext(params);
        }
      }

      // Register message listener BEFORE sending ui/initialize so no notification is missed.
      window.addEventListener('message', (event) => {
        if (!window.parent || window.parent === window || event.source !== window.parent) return;
        const msg = event.data;
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
        if (hostOrigin !== null && event.origin !== hostOrigin) return;

        if (Object.prototype.hasOwnProperty.call(msg, 'id') && !msg.method) {
          const entry = pending.get(msg.id);
          if (!entry) return;
          if (msg.id === initRequestId && !msg.error) {
            const echoNonce = msg.result && msg.result._meta && msg.result._meta.handshakeNonce;
            if (event.origin === 'null' && echoNonce !== undefined && echoNonce !== sessionNonce) {
              return;
            }
            if (event.origin && event.origin !== 'null') {
              hostOrigin = event.origin;
            }
          }
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const err = new Error(msg.error.message || 'JSON-RPC error');
            err.code = msg.error.code;
            entry.reject(err);
          } else {
            entry.resolve(msg.result);
          }
          return;
        }

        if (!connected) {
          if (msg.method && msg.method.startsWith('ui/notifications/') && queuedNotifications.length < 16) {
            const safeParams = msg.params && typeof msg.params === 'object' ? msg.params : {};
            queuedNotifications.push({ origin: event.origin, method: msg.method, params: safeParams });
          }
          return;
        }

        if (msg.method === 'ping' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
          postToHost({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }

        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
        handleHostNotification(msg.method, params);
      });

      els.btnSave.addEventListener('click', () => {
        saveItem({
          title: els.itemTitle.value,
          note: els.itemNote.value,
          status: 'open',
        });
      });
      els.itemTitle.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          saveItem({
            title: els.itemTitle.value,
            note: els.itemNote.value,
            status: 'open',
          });
        }
      });
      els.btnRefresh.addEventListener('click', refreshState);
      els.btnAttachContext.addEventListener('click', attachStatusPill);
      els.btnOpenFile.addEventListener('click', openFileInAuxPane);
      els.btnSpawnChat.addEventListener('click', spawnBackgroundConversation);

      renderItems(currentState);
      updateCapabilityButtons();

      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => reportSize());
        ro.observe(document.body);
      }

      async function init() {
        try {
          const result = await sendRequest('ui/initialize', {
            protocolVersion: PROTOCOL_VERSION,
            appInfo: { name: APP_CONFIG.name, version: APP_CONFIG.version },
            appCapabilities: {},
            _meta: { handshakeNonce: sessionNonce },
          });
          connected = true;
          hostCapabilities = (result && result.hostCapabilities) || {};
          applyHostContext(result && result.hostContext);
          sendNotification('ui/notifications/initialized', {});
          const pendingNotes = queuedNotifications.splice(0, queuedNotifications.length);
          for (const note of pendingNotes) {
            if (hostOrigin === null || note.origin === hostOrigin) {
              handleHostNotification(note.method, note.params);
            }
          }
          els.badge.textContent = 'Connected';
          updateCapabilityButtons();
          reportSize();
        } catch (err) {
          connected = false;
          queuedNotifications = [];
          els.badge.textContent = 'Disconnected';
          setStatus('Handshake failed: ' + (err && err.message ? err.message : String(err)), 'err');
          updateCapabilityButtons();
        }
      }

      init();
    })();
  </script>
</body>
</html>
`
}

function planPluginArtifacts({ name, title, description, version, runtime, entrypoints }) {
  const snakeName = toSnakeCase(name)
  const openToolName = `open_${snakeName}`
  const appUri = `ui://${name}/app.html`
  const statusUri = `${name}://status/summary`
  const htmlEnvVar = `${toEnvPrefix(name)}_APP_HTML`
  const entrypointConfigs = buildEntrypointConfigs(entrypoints, title)

  const serverArtifact = runtime === 'python'
    ? {
        relPath: 'bin/server.py',
        kind: 'server',
        mode: 0o755,
        content: buildPythonServer({
          name,
          title,
          version,
          openToolName,
          appUri,
          statusUri,
          htmlEnvVar,
          entrypointConfigs,
        }),
      }
    : {
        relPath: 'bin/server.mjs',
        kind: 'server',
        mode: 0o755,
        content: buildNodeServer({
          name,
          title,
          version,
          openToolName,
          appUri,
          statusUri,
          htmlEnvVar,
          entrypointConfigs,
        }),
      }

  return {
    metadata: {
      openToolName,
      appUri,
      statusUri,
      htmlEnvVar,
    },
    artifacts: [
      {
        relPath: 'plugin.json',
        kind: 'manifest',
        content: buildPluginJson({ name, title, description, version }),
      },
      {
        relPath: 'mcp_config.json',
        kind: 'mcp_config',
        content: buildMcpConfigJson({ name, runtime }),
      },
      serverArtifact,
      {
        relPath: 'assets/app.html',
        kind: 'ui',
        content: buildAppHtml({ name, title, version, statusUri }),
      },
    ],
  }
}

/**
 * Scaffold a zero-dependency SEP-1865 Antigravity MCP App plugin bundle.
 * Defaults to safe dry-run preview unless `apply: true` is passed (and `dryRun` is not true).
 *
 * @param {string} [targetDir=process.cwd()]
 * @param {{
 *   name?: string,
 *   title?: string,
 *   description?: string,
 *   version?: string,
 *   runtime?: 'node' | 'python',
 *   entrypoints?: string | string[],
 *   dryRun?: boolean,
 *   apply?: boolean,
 *   force?: boolean,
 * }} [options]
 */
export function scaffoldMcpAppPlugin(targetDir = process.cwd(), options = {}) {
  const absTarget = path.resolve(String(targetDir || process.cwd()))
  const { realRoot } = resolveTargetRoot(absTarget)
  const name = resolvePluginName(options.name, absTarget)
  const title = resolveDisplayTitle(options.title, name)
  const description = resolveDescription(options.description, title)
  const version = resolveVersion(options.version)
  const runtime = resolveRuntime(options.runtime)
  const entrypoints = resolveEntrypoints(options.entrypoints)
  const force = Boolean(options.force)
  const dryRun = options.dryRun === true ? true : options.apply === true ? false : true

  const { metadata, artifacts } = planPluginArtifacts({
    name,
    title,
    description,
    version,
    runtime,
    entrypoints,
  })

  const files = []
  const summary = {
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    total: artifacts.length,
  }

  // Phase 1: preflight every artifact (symlink containment + ancestor writability) using realRoot.
  const planned = []
  for (const artifact of artifacts) {
    const fullPath = path.join(realRoot, artifact.relPath)
    const info = assertSafeTargetFile(fullPath, realRoot, artifact.relPath)
    const exists = info.kind === 'file' || info.kind === 'symlink_file'

    let action = 'create'
    let reason = null
    let modeDrift = false

    if (exists) {
      const existingLf = normalizeLf(readFileSync(fullPath, 'utf8'))
      if (artifact.mode && process.platform !== 'win32') {
        try {
          const curMode = statSync(fullPath).mode & 0o777
          if (curMode !== artifact.mode) {
            modeDrift = true
          }
        } catch {
          modeDrift = false
        }
      }
      if (existingLf === artifact.content) {
        action = modeDrift ? 'update' : 'unchanged'
      } else if (!force) {
        action = 'skipped'
        reason = 'exists'
      } else {
        action = 'update'
      }
    }

    if ((action === 'create' || action === 'update') && !dryRun) {
      let cursor = path.dirname(fullPath)
      while (cursor !== path.dirname(cursor) && !existsSync(cursor)) {
        cursor = path.dirname(cursor)
      }
      accessSync(cursor, fsConstants.W_OK | fsConstants.X_OK)
      if (exists) {
        accessSync(fullPath, fsConstants.W_OK)
      }
    }

    planned.push({ artifact, fullPath, action, exists, reason, modeDrift })
  }

  // Phase 2: apply writes with best-effort rollback on failure.
  const createdFiles = []
  const createdDirs = []
  try {
    for (const item of planned) {
      const { artifact, fullPath, action, exists, reason } = item
      if ((action === 'create' || action === 'update') && !dryRun) {
        const dirsToMake = []
        let cursor = path.dirname(fullPath)
        while (!existsSync(cursor) && cursor !== path.dirname(cursor)) {
          dirsToMake.push(cursor)
          cursor = path.dirname(cursor)
        }
        for (let i = dirsToMake.length - 1; i >= 0; i -= 1) {
          mkdirSync(dirsToMake[i])
          createdDirs.push(dirsToMake[i])
        }
        writeFileSync(fullPath, artifact.content, 'utf8')
        if (!exists) createdFiles.push(fullPath)
        if (artifact.mode) {
          try {
            chmodSync(fullPath, artifact.mode)
          } catch {
            // Ignore chmod errors on filesystems that do not support POSIX modes.
          }
        }
      }

      const bucket = action === 'create' ? 'created' : action === 'update' ? 'updated' : action
      summary[bucket] += 1

      const record = {
        path: artifact.relPath,
        kind: artifact.kind,
        action: dryRun && (action === 'create' || action === 'update') ? `would_${action}` : action,
        bytes: Buffer.byteLength(artifact.content, 'utf8'),
        lines: artifact.content.replace(/\n$/, '').split('\n').length,
      }
      if (reason) record.reason = reason
      files.push(record)
    }
  } catch (err) {
    for (let i = createdFiles.length - 1; i >= 0; i -= 1) {
      try { unlinkSync(createdFiles[i]) } catch { /* rollback */ }
    }
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      try { rmdirSync(createdDirs[i]) } catch { /* rollback */ }
    }
    throw err
  }

  return {
    schemaVersion: MCP_APP_SCHEMA_VERSION,
    ok: true,
    exitCode: 0,
    targetDir: absTarget,
    name,
    title,
    description,
    version,
    runtime,
    entrypoints,
    openToolName: metadata.openToolName,
    appUri: metadata.appUri,
    statusUri: metadata.statusUri,
    htmlEnvVar: metadata.htmlEnvVar,
    dryRun,
    force,
    summary,
    files,
  }
}

export function formatMcpAppReport(report) {
  const mode = report.dryRun ? 'DRY-RUN' : 'APPLIED'
  const lines = [
    `antigravity-mcp-app: ${mode} (name=${report.name}, runtime=${report.runtime}, entrypoints=${report.entrypoints.join(',')})`,
  ]
  for (const file of report.files || []) {
    const suffix = file.reason ? ` (${file.reason})` : ''
    lines.push(`  [${file.action}] ${file.path} (${file.lines}L / ${file.bytes}B)${suffix}`)
  }
  const s = report.summary || { created: 0, updated: 0, unchanged: 0, skipped: 0 }
  lines.push(`summary: created=${s.created}, updated=${s.updated}, unchanged=${s.unchanged}, skipped=${s.skipped}`)
  return lines.join('\n')
}

function parseCliArgs(argv) {
  let targetDir = process.cwd()
  let targetSet = false
  let name
  let title
  let description
  let version
  let runtime = 'node'
  let entrypoints
  let dryRunFlag = false
  let applyFlag = false
  let force = false
  let jsonMode = false
  let help = false

  const readValue = (idx, flag) => {
    const val = argv[idx + 1]
    if (val === undefined || val.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return val
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--name') {
      name = readValue(i, '--name')
      i += 1
    } else if (arg.startsWith('--name=')) {
      name = arg.slice('--name='.length)
    } else if (arg === '--title') {
      title = readValue(i, '--title')
      i += 1
    } else if (arg.startsWith('--title=')) {
      title = arg.slice('--title='.length)
    } else if (arg === '--description') {
      description = readValue(i, '--description')
      i += 1
    } else if (arg.startsWith('--description=')) {
      description = arg.slice('--description='.length)
    } else if (arg === '--version') {
      version = readValue(i, '--version')
      i += 1
    } else if (arg.startsWith('--version=')) {
      version = arg.slice('--version='.length)
    } else if (arg === '--runtime') {
      runtime = readValue(i, '--runtime')
      i += 1
    } else if (arg.startsWith('--runtime=')) {
      runtime = arg.slice('--runtime='.length)
    } else if (arg === '--entrypoints') {
      entrypoints = readValue(i, '--entrypoints')
      i += 1
    } else if (arg.startsWith('--entrypoints=')) {
      entrypoints = arg.slice('--entrypoints='.length)
    } else if (arg === '--dry-run') {
      dryRunFlag = true
    } else if (arg === '--apply') {
      applyFlag = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else if (!targetSet) {
      targetDir = arg
      targetSet = true
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`)
    }
  }

  if (dryRunFlag && applyFlag) {
    throw new Error('Cannot combine --dry-run and --apply')
  }

  return {
    targetDir,
    name,
    title,
    description,
    version,
    runtime,
    entrypoints,
    dryRun: dryRunFlag ? true : !applyFlag,
    apply: applyFlag && !dryRunFlag,
    force,
    jsonMode,
    help,
  }
}

function main() {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(sanitizeErrorText(err.message))
    process.exitCode = 1
    return
  }

  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/antigravity-mcp-app.mjs [targetDir] [options]',
        '  --name <kebab-name>         Lowercase kebab-case plugin name (defaults to directory basename)',
        '  --title <Display Title>     Human-readable plugin/panel title',
        '  --runtime <node|python>     Stdio MCP server runtime (default: node)',
        '  --entrypoints <list>        Comma-separated entrypoints: aux_pane,global (default: aux_pane,global)',
        '  --dry-run                   Safe preview mode (default)',
        '  --apply                     Write plugin files to targetDir',
        '  --force                     Allow overwriting existing files',
        '  --json                      Output machine-readable JSON',
      ].join('\n'),
    )
    return
  }

  try {
    const report = scaffoldMcpAppPlugin(opts.targetDir, {
      name: opts.name,
      title: opts.title,
      description: opts.description,
      version: opts.version,
      runtime: opts.runtime,
      entrypoints: opts.entrypoints,
      dryRun: opts.dryRun,
      apply: opts.apply,
      force: opts.force,
    })
    if (opts.jsonMode) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      console.log(formatMcpAppReport(report))
    }
    process.exitCode = report.exitCode
  } catch (err) {
    const safeMsg = sanitizeErrorText(err.message)
    if (opts.jsonMode) {
      process.stdout.write(`${JSON.stringify({ schemaVersion: MCP_APP_SCHEMA_VERSION, ok: false, exitCode: 1, error: safeMsg }, null, 2)}\n`)
    } else {
      console.error(safeMsg)
    }
    process.exitCode = 1
  }
}

function isDirectMain() {
  if (!process.argv[1]) return false
  try {
    const lhs = realpathSync(process.argv[1])
    const rhs = realpathSync(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? lhs.toLowerCase() === rhs.toLowerCase() : lhs === rhs
  } catch {
    return false
  }
}

if (isDirectMain()) {
  main()
}
