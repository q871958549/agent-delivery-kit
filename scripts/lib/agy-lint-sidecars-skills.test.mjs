import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_SKILL_MAX_BYTES,
  DEFAULT_SKILL_MAX_DESC_BYTES,
  DEFAULT_SKILL_MAX_LINES,
  DEFAULT_SKILLS_TOTAL_INDEX_BYTES,
  lintSidecarsAndSkills,
  RULES,
  VALID_RESTART_POLICIES,
} from './agy-lint-sidecars-skills.mjs'

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-lint-sidecars-skills-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeJson(baseDir, relPath, value) {
  const fullPath = path.join(baseDir, relPath)
  mkdirSync(path.dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, JSON.stringify(value, null, 2), 'utf8')
  return fullPath
}

function writeText(baseDir, relPath, content) {
  const fullPath = path.join(baseDir, relPath)
  mkdirSync(path.dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content, 'utf8')
  return fullPath
}

function rulesOf(report) {
  return report.findings.map((f) => f.ruleId)
}

function makeValidScheduleSidecar(overrides = {}) {
  return {
    builtin: 'schedule',
    args: [
      'CRON_TZ=America/New_York 0 9 * * *',
      'agentapi',
      'new-conversation',
      '--',
      'Check open pull requests and summarize any failing checks.',
    ],
    restart_policy: 'always',
    display_name: 'Daily PR Check',
    description: 'Runs every day at 9:00 AM America/New_York.',
    agent_permissions: {
      access_grants: [
        'command(gh pr list)',
        'read_file(/var/data/notes)',
        'write_file(/var/data/digests)',
        'mcp(github/list_issues)',
        'read_url(github.com)',
      ],
    },
    ...overrides,
  }
}

function makeValidSkill(bodyLines = 10, description = 'Use this skill when auditing release notes.') {
  const body = Array.from({ length: bodyLines }, (_, i) => `Step ${i + 1}: verify artifact.`).join('\n')
  return `---\nname: release-audit\ndescription: ${description}\n---\n\n${body}\n`
}

test('exports rule metadata and defaults for SC001-SC003 and SK001-SK004', () => {
  assert.deepEqual(VALID_RESTART_POLICIES, ['always', 'on-failure', 'never'])
  assert.equal(DEFAULT_SKILL_MAX_LINES, 200)
  assert.equal(DEFAULT_SKILL_MAX_BYTES, 18 * 1024)
  assert.equal(DEFAULT_SKILL_MAX_DESC_BYTES, 1200)
  assert.equal(DEFAULT_SKILLS_TOTAL_INDEX_BYTES, 16 * 1024)
  for (const [id, severity] of [
    ['SC001', 'error'],
    ['SC002', 'error'],
    ['SC003', 'error'],
    ['SK001', 'error'],
    ['SK002', 'warn'],
    ['SK003', 'warn'],
    ['SK004', 'warn'],
  ]) {
    assert.equal(RULES[id].id, id)
    assert.equal(RULES[id].severity, severity)
  }
})

test('valid sidecars and skills pass cleanly with zero findings', () => {
  withTempDir((dir) => {
    writeJson(dir, 'sidecars/daily-pr/sidecar.json', makeValidScheduleSidecar())
    writeJson(dir, 'sidecars/reuse-pr/sidecar.json', {
      builtin: 'schedule',
      args: [
        'CRON_TZ=UTC 30 8 * * 1-5',
        '--reuse-conversation',
        'agentapi',
        'new-conversation',
        '--model=flash',
        '--',
        'Compare with yesterday and note --reuse-conversation in logs if relevant.',
      ],
      restart_policy: 'always',
      display_name: 'Weekday Digest',
      env: { API_BASE_URL: 'https://example.invalid', camelEnvKeyAllowed: '1' },
    })
    writeJson(dir, 'sidecars/one-shot/sidecar.json', {
      command: '/opt/tools/check.sh',
      restart_policy: 'on-failure',
      display_name: 'One Shot Check',
    })
    writeJson(dir, 'sidecars/manual/sidecar.json', {
      command: '/opt/tools/manual.sh',
      restart_policy: 'never',
      display_name: 'Manual Check',
    })
    writeText(dir, 'skills/release-audit/SKILL.md', makeValidSkill(15))
    writeText(
      dir,
      'skills/folded-desc/SKILL.md',
      [
        '---',
        'name: folded-desc',
        'description: >-',
        '  Use this skill when the user wants to run integration checks',
        '  and collect a compact summary report.',
        'metadata:',
        '  icon: check',
        '---',
        '',
        '# Folded Skill',
        '',
        'Run the checks and verify output.',
      ].join('\n'),
    )
    // Ignored directories should not be scanned.
    writeJson(dir, 'node_modules/pkg/sidecar.json', { displayName: 'Ignored' })
    writeText(dir, 'skills/release-audit/references/SKILL.md', '# Reference snippet without frontmatter\n')

    const report = lintSidecarsAndSkills(dir)
    assert.equal(report.ok, true)
    assert.equal(report.counts.sidecars, 4)
    assert.equal(report.counts.skills, 2)
    assert.equal(report.counts.error, 0)
    assert.equal(report.counts.warn, 0)
    assert.deepEqual(report.findings, [])
  })
})

test('SC001 catches camelCase keys, proto enum restart_policy, unless-stopped, and invalid JSON', () => {
  withTempDir((dir) => {
    writeJson(dir, 'sidecars/camel/sidecar.json', {
      builtin: 'schedule',
      args: ['CRON_TZ=UTC 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Run check'],
      displayName: 'Camel Case Name',
      restartPolicy: 'SIDECAR_RESTART_POLICY_ALWAYS',
      agentPermissions: {
        accessGrants: ['command(gh pr list)'],
      },
    })
    writeJson(dir, 'sidecars/unless/sidecar.json', {
      command: '/opt/tools/daemon.sh',
      restart_policy: 'unless-stopped',
      display_name: 'Daemon',
    })
    writeJson(dir, 'sidecars/proto-other/sidecar.json', {
      command: '/opt/tools/daemon.sh',
      restart_policy: 'always',
      mode: 'SIDECAR_MODE_BACKGROUND',
    })
    writeText(dir, 'sidecars/bad-json/sidecar.json', '{ invalid json')

    const report = lintSidecarsAndSkills(dir)
    assert.equal(report.ok, false)

    const camelFindings = report.findings.filter((f) => f.file === 'sidecars/camel/sidecar.json')
    assert.ok(camelFindings.every((f) => f.ruleId === 'SC001' && f.severity === 'error'))
    for (const expected of ['displayName', 'restartPolicy', 'agentPermissions', 'accessGrants', 'SIDECAR_RESTART_POLICY_ALWAYS']) {
      assert.ok(
        camelFindings.some((f) => f.message.includes(expected)),
        `expected SC001 finding mentioning ${expected}`,
      )
    }

    const unlessFindings = report.findings.filter((f) => f.file === 'sidecars/unless/sidecar.json')
    assert.equal(unlessFindings.length, 1)
    assert.equal(unlessFindings[0].ruleId, 'SC001')
    assert.match(unlessFindings[0].message, /unless-stopped/)

    const protoFindings = report.findings.filter((f) => f.file === 'sidecars/proto-other/sidecar.json')
    assert.equal(protoFindings.length, 1)
    assert.equal(protoFindings[0].ruleId, 'SC001')

    const badJsonFindings = report.findings.filter((f) => f.file === 'sidecars/bad-json/sidecar.json')
    assert.equal(badJsonFindings.length, 1)
    assert.equal(badJsonFindings[0].ruleId, 'SC001')
  })
})

test('SC002 catches malformed schedule args shapes, bad timezones, wrong flag position, and missing separator', () => {
  const cases = [
    ['abbr-tz', ['CRON_TZ=PST 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['offset-tz', ['CRON_TZ=+08:00 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['missing-cron-tz', ['0 9 * * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['tz-instead-of-cron-tz', ['TZ=UTC 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['invalid-iana-zone', ['CRON_TZ=Mars/Olympus 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['four-field-cron', ['CRON_TZ=UTC 0 9 * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['six-field-cron', ['CRON_TZ=UTC 0 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['invalid-minute', ['CRON_TZ=UTC 60 9 * * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['agentapi-at-0', ['agentapi', 'new-conversation', 'CRON_TZ=UTC 0 9 * * *', '--', 'Run']],
    ['cron-flag-at-0', ['--cron', 'CRON_TZ=UTC 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Run']],
    ['missing-separator', ['CRON_TZ=UTC 0 9 * * *', 'agentapi', 'new-conversation', 'Run']],
    ['empty-prompt', ['CRON_TZ=UTC 0 9 * * *', 'agentapi', 'new-conversation', '--', '   ']],
    ['reuse-after-cmd', ['CRON_TZ=UTC 0 9 * * *', 'agentapi', '--reuse-conversation', 'new-conversation', '--', 'Run']],
    ['reuse-after-subcmd', ['CRON_TZ=UTC 0 9 * * *', 'agentapi', 'new-conversation', '--reuse-conversation', '--', 'Run']],
    ['empty-args', []],
  ]

  withTempDir((dir) => {
    for (const [name, args] of cases) {
      writeJson(dir, `sidecars/${name}/sidecar.json`, makeValidScheduleSidecar({ args }))
    }

    const report = lintSidecarsAndSkills(dir)
    assert.equal(report.ok, false)

    for (const [name] of cases) {
      const file = `sidecars/${name}/sidecar.json`
      const hits = report.findings.filter((f) => f.file === file && f.ruleId === 'SC002')
      assert.ok(hits.length >= 1, `expected SC002 for ${name}, got: ${JSON.stringify(report.findings)}`)
      assert.equal(hits[0].severity, 'error')
    }
  })
})

test('SC003 catches forbidden wildcards and invalid wrappers in access_grants (including camelCase container)', () => {
  const forbidden = [
    'command(*)',
    'read_file(*)',
    'read_file(/)',
    'read_file(/*)',
    'write_file(*)',
    'write_file(/)',
    'mcp(*)',
    'mcp(github/*)',
    'read_url(*)',
    'execute_url(*)',
    'read_url(https://*)',
    'allow(*)',
    'allow(command(gh))',
  ]

  withTempDir((dir) => {
    writeJson(
      dir,
      'sidecars/bad-grants/sidecar.json',
      makeValidScheduleSidecar({
        agent_permissions: {
          access_grants: forbidden,
        },
      }),
    )
    writeJson(dir, 'sidecars/camel-grants/sidecar.json', {
      command: '/opt/tools/run.sh',
      restart_policy: 'never',
      agentPermissions: {
        accessGrants: ['allow(*)', 'read_file(/)'],
      },
    })

    const report = lintSidecarsAndSkills(dir)
    assert.equal(report.ok, false)

    const badHits = report.findings.filter((f) => f.file === 'sidecars/bad-grants/sidecar.json' && f.ruleId === 'SC003')
    assert.equal(badHits.length, forbidden.length)
    assert.ok(badHits.every((f) => f.severity === 'error'))

    const camelHits = report.findings.filter((f) => f.file === 'sidecars/camel-grants/sidecar.json')
    assert.ok(camelHits.some((f) => f.ruleId === 'SC001'))
    assert.equal(camelHits.filter((f) => f.ruleId === 'SC003').length, 2)
  })
})

test('SK001 catches missing frontmatter, unclosed frontmatter, missing name/description, and nested metadata false matches', () => {
  withTempDir((dir) => {
    writeText(dir, 'skills/no-fm/SKILL.md', '# Missing frontmatter\n\nBody text.\n')
    writeText(dir, 'skills/unclosed-fm/SKILL.md', '---\nname: unclosed\ndescription: oops\n# Body\n')
    writeText(dir, 'skills/no-name/SKILL.md', '---\ndescription: Has description only\n---\n\nBody.\n')
    writeText(dir, 'skills/no-desc/SKILL.md', '---\nname: no-desc\n---\n\nBody.\n')
    writeText(
      dir,
      'skills/nested-only/SKILL.md',
      '---\nmetadata:\n  name: nested-name\n  description: nested-desc\n---\n\nBody.\n',
    )

    const report = lintSidecarsAndSkills(dir)
    assert.equal(report.ok, false)

    for (const skill of ['no-fm', 'unclosed-fm', 'no-name', 'no-desc']) {
      const hits = report.findings.filter((f) => f.file === `skills/${skill}/SKILL.md` && f.ruleId === 'SK001')
      assert.equal(hits.length, 1, `expected 1 SK001 for ${skill}`)
    }

    const nestedHits = report.findings.filter((f) => f.file === 'skills/nested-only/SKILL.md' && f.ruleId === 'SK001')
    assert.equal(nestedHits.length, 2)
  })
})

test('SK002 warns on >200 lines or >18KB without references/ split and placeholder descriptions', () => {
  withTempDir((dir) => {
    // 200 lines exact -> no warning
    writeText(dir, 'skills/exact-200/SKILL.md', makeValidSkill(200))

    // 201 lines without references/ -> warn
    writeText(dir, 'skills/over-lines/SKILL.md', makeValidSkill(201))

    // 250 lines WITH non-empty references/ -> no warning
    writeText(dir, 'skills/with-refs/SKILL.md', makeValidSkill(250))
    writeText(dir, 'skills/with-refs/references/details.md', '# Detailed guide\n')

    // 210 lines WITH empty references/ -> still warn
    writeText(dir, 'skills/empty-refs/SKILL.md', makeValidSkill(210))
    mkdirSync(path.join(dir, 'skills/empty-refs/references'), { recursive: true })

    // Short lines but > 18 KB UTF-8 bytes without references/ -> warn
    const longBody = 'x'.repeat(DEFAULT_SKILL_MAX_BYTES + 10)
    writeText(
      dir,
      'skills/over-bytes/SKILL.md',
      `---\nname: over-bytes\ndescription: Checks large single-line payload.\n---\n\n${longBody}\n`,
    )

    // Template placeholder description -> warn
    writeText(
      dir,
      'skills/placeholder/SKILL.md',
      makeValidSkill(5, '"Replace with description of the skill and when to use it."'),
    )

    const report = lintSidecarsAndSkills(dir)
    assert.equal(report.ok, true, 'SK002 warnings alone keep ok=true in non-strict mode')
    assert.equal(report.counts.error, 0)
    assert.equal(report.counts.warn, 4)
    assert.deepEqual(
      report.findings.map((f) => [f.file, f.ruleId, f.severity]),
      [
        ['skills/empty-refs/SKILL.md', 'SK002', 'warn'],
        ['skills/over-bytes/SKILL.md', 'SK002', 'warn'],
        ['skills/over-lines/SKILL.md', 'SK002', 'warn'],
        ['skills/placeholder/SKILL.md', 'SK002', 'warn'],
      ],
    )

    const strictReport = lintSidecarsAndSkills(dir, { strict: true })
    assert.equal(strictReport.ok, false)
    assert.deepEqual(rulesOf(strictReport), ['SK002', 'SK002', 'SK002', 'SK002'])
  })
})

test('SK003 warns on verbose skill descriptions exceeding index budget and respects override', () => {
  withTempDir((dir) => {
    const longDesc = 'Use this skill when auditing services. ' + 'A'.repeat(1200)
    writeText(dir, 'skills/verbose/SKILL.md', makeValidSkill(5, longDesc))
    writeText(dir, 'skills/concise/SKILL.md', makeValidSkill(5, 'Concise skill description.'))

    const report = lintSidecarsAndSkills(dir)
    assert.equal(report.ok, true)
    assert.deepEqual(
      report.findings.map((f) => [f.file, f.ruleId, f.severity]),
      [['skills/verbose/SKILL.md', 'SK003', 'warn']],
    )

    const strictReport = lintSidecarsAndSkills(dir, { strict: true })
    assert.equal(strictReport.ok, false)

    const customReport = lintSidecarsAndSkills(dir, { maxSkillDescBytes: 2000 })
    assert.equal(customReport.ok, true)
    assert.equal(customReport.counts.warn, 0)
  })
})

test('SK004 warns when aggregate skill descriptions exceed total index budget', () => {
  withTempDir((dir) => {
    const desc = 'A'.repeat(600)
    for (let i = 0; i < 4; i += 1) {
      writeText(dir, `skills/s-${i}/SKILL.md`, makeValidSkill(5, desc))
    }

    const report = lintSidecarsAndSkills(dir, { maxTotalSkillDescBytes: 1800 })
    assert.equal(report.ok, true)
    assert.deepEqual(
      report.findings.map((f) => [f.file, f.ruleId, f.severity]),
      [['.', 'SK004', 'warn']],
    )

    const okReport = lintSidecarsAndSkills(dir, { maxTotalSkillDescBytes: 3000 })
    assert.equal(okReport.counts.warn, 0)
  })
})

test('missing targetDir reports ok=false with missing flag', () => {
  withTempDir((dir) => {
    const missing = path.join(dir, 'does-not-exist')
    const report = lintSidecarsAndSkills(missing)
    assert.equal(report.ok, false)
    assert.equal(report.missing, true)
    assert.equal(report.counts.sidecars, 0)
    assert.equal(report.counts.skills, 0)
  })
})
