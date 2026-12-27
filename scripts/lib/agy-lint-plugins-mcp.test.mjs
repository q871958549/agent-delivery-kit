import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  ALLOWED_PLUGIN_TOP_LEVEL_KEYS,
  lintPluginAndMcp,
  parseJsonc,
} from './agy-lint-plugins-mcp.mjs'

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-lint-plugins-mcp-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeText(baseDir, relPath, content) {
  const full = path.join(baseDir, relPath)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
  return full
}

function writeJson(baseDir, relPath, obj) {
  return writeText(baseDir, relPath, `${JSON.stringify(obj, null, 2)}\n`)
}

test('parseJsonc parses BOM, line/block comments, trailing commas, and keeps strings intact', () => {
  const input = `\uFEFF{
  // line comment
  "name": "demo-plugin", /* inline comment */
  "homepage": "https://example.com/docs//keep",
  "description": "keep /* literal */ and ,} inside string",
  "suggestedPrompts": [
    "one",
    "two", // trailing comment
  ],
}`
  const parsed = parseJsonc(input)
  assert.equal(parsed.name, 'demo-plugin')
  assert.equal(parsed.homepage, 'https://example.com/docs//keep')
  assert.equal(parsed.description, 'keep /* literal */ and ,} inside string')
  assert.deepEqual(parsed.suggestedPrompts, ['one', 'two'])
})

test('parseJsonc rejects malformed double comma and unterminated block comment', () => {
  assert.throws(() => parseJsonc('{"a": [1,,2]}'), SyntaxError)
  assert.throws(() => parseJsonc('{"a": 1 /* unclosed'), SyntaxError)
})

test('valid plugin, mcp_config, skills.json, and plugins.json produce zero findings', () => {
  withTempDir((root) => {
    writeText(
      root,
      'plugins/alpha/plugin.json',
      `{
        // All official top-level keys from plugin/SKILL.md L297-336
        "name": "alpha-kit",
        "description": "Demo plugin for testing",
        "logo": "assets/logo.svg",
        "suggestedPrompts": ["Run check", "Explain diff", "Draft note",],
        "displayName": "Alpha Kit",
        "version": "1.2.3",
        "author": { "name": "Example Team", "url": "https://example.com" },
        "homepage": "https://example.com/alpha",
        "repository": { "type": "git", "url": "https://example.com/alpha.git" },
        "disabled": false,
      }`,
    )
    writeText(root, 'plugins/alpha/assets/logo.svg', '<svg></svg>')
    writeJson(root, 'plugins/alpha/hooks.json', { hooks: {} })
    writeJson(root, 'plugins/alpha/mcp_config.json', {
      mcpServers: {
        'alpha-stdio': { command: 'node', args: ['server.js'] },
        'alpha-remote': { url: 'https://example.com/mcp' },
        'alpha-legacy-key': { serverUrl: 'https://example.com/v2/mcp' },
        'alpha-sse-bridge': { command: 'npx', args: ['-y', 'mcp-remote', 'https://example.com/sse'] },
      },
    })
    writeJson(root, '.agents/skills.json', {
      inherits: [
        {
          path: '/shared/skills.json',
          include_only: ['/team/allowed-skill'],
          exclude: ['/team/deprecated-skill'],
        },
      ],
      entries: [
        {
          path: 'skills',
          include_only: ['my-skill', 'nested/v1.0-helper'],
          exclude: ['experimental-skill'],
        },
      ],
    })

    const report = lintPluginAndMcp(root)
    assert.equal(report.ok, true)
    assert.equal(report.exitCode, 0)
    assert.deepEqual(report.findings, [])
    assert.equal(report.scanned.plugins, 1)
    assert.equal(report.scanned.mcpConfigs, 1)
    assert.equal(report.scanned.jsonConfigs, 1)
  })
})

test('PL001 flags unknown top-level keys including non-official keywords even with JSONC syntax', () => {
  withTempDir((root) => {
    assert.equal(ALLOWED_PLUGIN_TOP_LEVEL_KEYS.includes('keywords'), false)
    assert.equal(ALLOWED_PLUGIN_TOP_LEVEL_KEYS.length, 10)

    writeText(
      root,
      'plugins/bad/plugin.json',
      `{
  // comment above name
  "name": "bad-plugin",
  "keywords": ["demo"],
  "customExtra": true,
}`,
    )

    const report = lintPluginAndMcp(root)
    const pl001 = report.findings.filter((f) => f.ruleId === 'PL001')
    assert.equal(report.ok, false)
    assert.equal(pl001.length, 2)
    assert.ok(pl001.every((f) => f.severity === 'error'))
    assert.equal(pl001[0].line, 4)
    assert.match(pl001[0].message, /"keywords"/)
    assert.equal(pl001[1].line, 5)
    assert.match(pl001[1].message, /"customExtra"/)
  })
})

test('PL001 reports invalid JSONC syntax without throwing', () => {
  withTempDir((root) => {
    writeText(root, 'plugins/broken/plugin.json', '{ "name": "broken" /* missing close')
    const report = lintPluginAndMcp(root)
    assert.equal(report.ok, false)
    assert.equal(report.counts.error, 1)
    assert.equal(report.findings[0].ruleId, 'PL001')
    assert.match(report.findings[0].message, /Invalid JSONC/)
  })
})

test('PL002 flags hooks/hooks.json without root hooks.json for native plugins only', () => {
  withTempDir((root) => {
    // Native plugin with plugin.json -> error
    writeJson(root, 'plugins/native-a/plugin.json', { name: 'native-a' })
    writeJson(root, 'plugins/native-a/hooks/hooks.json', {})

    // Native plugin with .antigravity-plugin/plugin.json -> error
    writeJson(root, 'plugins/native-b/.antigravity-plugin/plugin.json', { name: 'native-b' })
    writeJson(root, 'plugins/native-b/hooks/hooks.json', {})

    // Native plugin with both root hooks.json and hooks/hooks.json -> ok
    writeJson(root, 'plugins/native-ok/plugin.json', { name: 'native-ok' })
    writeJson(root, 'plugins/native-ok/hooks.json', {})
    writeJson(root, 'plugins/native-ok/hooks/hooks.json', {})

    // Pure Claude Code extension (.claude-plugin/plugin.json) -> NOT native, staged on install -> no PL002
    writeJson(root, 'plugins/claude-ext/.claude-plugin/plugin.json', { name: 'claude-ext' })
    writeJson(root, 'plugins/claude-ext/hooks/hooks.json', {})

    // Pure Gemini CLI extension (gemini-extension.json) -> NOT native -> no PL002
    writeJson(root, 'plugins/gemini-ext/gemini-extension.json', { name: 'gemini-ext' })
    writeJson(root, 'plugins/gemini-ext/hooks/hooks.json', {})

    const report = lintPluginAndMcp(root)
    const pl002 = report.findings.filter((f) => f.ruleId === 'PL002')
    assert.equal(pl002.length, 2)
    assert.ok(pl002.every((f) => f.severity === 'error'))
    assert.deepEqual(
      pl002.map((f) => f.file).sort(),
      ['plugins/native-a/hooks/hooks.json', 'plugins/native-b/hooks/hooks.json'],
    )
  })
})

test('PL003 warns on invalid logo values and suggestedPrompts exceeding 3 non-empty items', () => {
  withTempDir((root) => {
    writeJson(root, 'plugins/url-logo/plugin.json', {
      name: 'url-logo',
      logo: 'https://example.com/logo.png',
    })
    writeJson(root, 'plugins/abs-logo/plugin.json', {
      name: 'abs-logo',
      logo: '/opt/assets/logo.png',
    })
    writeJson(root, 'plugins/ext-logo/plugin.json', {
      name: 'ext-logo',
      logo: 'assets/logo.gif',
    })
    writeText(root, 'plugins/ext-logo/assets/logo.gif', 'GIF89a')

    writeJson(root, 'plugins/missing-logo/plugin.json', {
      name: 'missing-logo',
      logo: 'assets/missing.png',
    })
    writeJson(root, 'plugins/escape-logo/plugin.json', {
      name: 'escape-logo',
      logo: '../outside.png',
    })
    writeJson(root, 'plugins/many-prompts/plugin.json', {
      name: 'many-prompts',
      suggestedPrompts: ['p1', '', 'p2', 'p3', 'p4'],
    })
    // 3 non-empty + 1 empty string should NOT warn because empty strings are skipped.
    writeJson(root, 'plugins/ok-prompts/plugin.json', {
      name: 'ok-prompts',
      suggestedPrompts: ['p1', '', 'p2', 'p3'],
    })

    const report = lintPluginAndMcp(root)
    assert.equal(report.ok, true)
    assert.equal(report.counts.error, 0)
    const pl003 = report.findings.filter((f) => f.ruleId === 'PL003')
    assert.equal(pl003.length, 6)
    assert.ok(pl003.every((f) => f.severity === 'warn'))
    assert.ok(pl003.some((f) => f.file.includes('url-logo') && /URLs/.test(f.message)))
    assert.ok(pl003.some((f) => f.file.includes('abs-logo') && /absolute/.test(f.message)))
    assert.ok(pl003.some((f) => f.file.includes('ext-logo') && /unsupported extension/.test(f.message)))
    assert.ok(pl003.some((f) => f.file.includes('missing-logo') && /missing file/.test(f.message)))
    assert.ok(pl003.some((f) => f.file.includes('escape-logo') && /escapes/.test(f.message)))
    assert.ok(pl003.some((f) => f.file.includes('many-prompts') && /4 non-empty prompts/.test(f.message)))

    const strictReport = lintPluginAndMcp(root, { strict: true })
    assert.equal(strictReport.ok, false)
    assert.equal(strictReport.exitCode, 1)
  })
})

test('PL004 detects global plugin name collisions including implicit directory-name fallback', () => {
  withTempDir((root) => {
    // Explicit name colliding with implicit directory name
    writeJson(root, 'group-a/custom-dir/plugin.json', { name: 'shared-tool' })
    writeJson(root, 'group-b/shared-tool/plugin.json', {})
    // Single plugin with both root plugin.json and .antigravity-plugin/plugin.json must not self-collide
    writeJson(root, 'group-c/dual-marker/plugin.json', { name: 'dual-marker' })
    writeJson(root, 'group-c/dual-marker/.antigravity-plugin/plugin.json', { name: 'dual-marker' })

    const report = lintPluginAndMcp(root)
    const pl004 = report.findings.filter((f) => f.ruleId === 'PL004')
    assert.equal(report.ok, false)
    assert.equal(pl004.length, 1)
    assert.equal(pl004[0].severity, 'error')
    assert.equal(pl004[0].file, 'group-b/shared-tool/plugin.json')
    assert.match(pl004[0].message, /"shared-tool"/)
    assert.match(pl004[0].message, /group-a\/custom-dir/)
  })
})

test('MC001 catches missing transport and legacy /sse endpoints without flagging /mcp or bridges', () => {
  withTempDir((root) => {
    writeJson(root, 'mcp_config.json', {
      mcpServers: {
        'no-transport': { env: { FOO: 'bar' } },
        'empty-command': { command: '   ' },
        'legacy-sse': { url: 'https://example.com/api/sse?token=abc' },
        'legacy-sse-server-url': { serverUrl: 'https://example.com/sse/' },
        'valid-streamable': { url: 'https://example.com/mcp' },
        'valid-assets-name': { url: 'https://example.com/assess/mcp' },
        'valid-stdio': { command: 'mcp-remote', args: ['https://example.com/sse'] },
      },
    })

    const report = lintPluginAndMcp(root)
    const mc001 = report.findings.filter((f) => f.ruleId === 'MC001')
    assert.equal(report.ok, false)
    assert.equal(mc001.length, 4)
    assert.ok(mc001.every((f) => f.severity === 'error'))
    assert.ok(mc001.some((f) => f.message.includes('"no-transport"')))
    assert.ok(mc001.some((f) => f.message.includes('"empty-command"')))
    assert.ok(mc001.some((f) => f.message.includes('"legacy-sse"') && /\/mcp/.test(f.message) && /mcp-remote/.test(f.message)))
    assert.ok(mc001.some((f) => f.message.includes('"legacy-sse-server-url"')))
  })
})

test('JS001 catches wildcards, regex metachars, and invalid entries[].include_only paths', () => {
  withTempDir((root) => {
    writeJson(root, '.agents/skills.json', {
      inherits: [
        {
          path: '/shared/skills.json',
          include_only: ['/team/valid-prefix', 'team/*'],
          exclude: ['/team/valid-exclude', 'exp?'],
        },
      ],
      entries: [
        {
          path: 'skills',
          include_only: ['/bad-leading', 'sub/../escape', 'skill-[0-9]+', 'ok-skill'],
          exclude: ['draft-(old)'],
        },
      ],
    })
    writeJson(root, '.agents/plugins.json', {
      entries: [
        {
          path: 'plugins',
          include_only: ['pkg-*'],
        },
      ],
    })

    const report = lintPluginAndMcp(root)
    const js001 = report.findings.filter((f) => f.ruleId === 'JS001')
    assert.equal(report.ok, false)
    assert.equal(js001.length, 7)

    const errors = js001.filter((f) => f.severity === 'error')
    const warns = js001.filter((f) => f.severity === 'warn')
    assert.equal(errors.length, 5)
    assert.equal(warns.length, 2)

    assert.ok(errors.some((f) => f.message.includes('"team/*"')))
    assert.ok(errors.some((f) => f.message.includes('"exp?"')))
    assert.ok(errors.some((f) => f.message.includes('"/bad-leading"')))
    assert.ok(errors.some((f) => f.message.includes('"sub/../escape"')))
    assert.ok(errors.some((f) => f.file === '.agents/plugins.json' && f.message.includes('"pkg-*"')))
    assert.ok(warns.some((f) => f.message.includes('"skill-[0-9]+"')))
    assert.ok(warns.some((f) => f.message.includes('"draft-(old)"')))
  })
})
