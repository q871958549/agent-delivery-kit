import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SKILLS_ROOT = path.dirname(fileURLToPath(import.meta.url));
const EXPECTED_SKILLS = [
  'agy-context-hygiene',
  'agy-lifecycle-hooks',
  'agy-workflow-orchestration',
];

const MAX_SKILL_BYTES = 16_384;
const MAX_SKILL_LINES = 85;

const REQUIRED_KEYWORDS = {
  'agy-workflow-orchestration': [
    'run_workflow',
    'parallel',
    'pipeline',
    'phase',
    'trajectory',
    'ast.PyCF_ALLOW_TOP_LEVEL_AWAIT',
    'flash',
    'branch',
    'pre-pr-tri-review.py',
    'pr-conflict-triage.py',
    'ci-failure-diagnose.py',
  ],
  'agy-lifecycle-hooks': [
    'SessionStart',
    'PreToolUse',
    'PostToolUse',
    'PreInvocation',
    'PostInvocation',
    'Stop',
    'continuationActive',
    'invocationNum',
    'overwrite',
    'overwriteResult',
    'user_markdown',
    'fail-open',
  ],
  'agy-context-hygiene': [
    '24,000',
    '20,000',
    'defaultRulesBudget',
    '.agents/skills.json',
    'inherits',
    '.antigravityignore',
  ],
};

// Keep forbidden substrings split so this test file itself passes scans cleanly.
const FORBIDDEN_SNIPPETS = [
  '建议执行' + ' /compact',
  '建议执行' + ' `/compact`',
  '建议顺手执行' + ' /compact',
];

const CREDENTIAL_RE = new RegExp(
  [
    'ghp_[A-Za-z0-9]{20,}',
    'github_pat_[A-Za-z0-9_]{20,}',
    'sk-[A-Za-z0-9]{20,}',
    'glpat-[A-Za-z0-9_-]{20,}',
    'xox[baprs]-[A-Za-z0-9-]{10,}',
    'AKIA[0-9A-Z]{16}',
    '-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',
  ].join('|'),
);

const RFC1918_RE = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/;
const HOME_PATH_RE =
  /(?:[A-Za-z]:[\\/]Users[\\/](?!(?:developer|dev|example|user|yourname|runneradmin|Public)\b)[A-Za-z0-9._-]+|\/home\/(?!(?:developer|dev|example|user|runner|ci-runner|ubuntu)\b)[a-z0-9._-]+\/)/;
const PLACEHOLDER_RE = /\{\{[A-Z0-9_]+\}\}/;

function parseFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, 'missing YAML frontmatter fenced by --- lines');
  const raw = match[1];
  const lines = raw.split('\n');
  const fields = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#')) {
      i += 1;
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    assert.ok(kv, `unsupported frontmatter line: ${line}`);
    const key = kv[1];
    const value = kv[2].trim();
    if (value === '>-' || value === '>' || value === '|-' || value === '|') {
      const folded = [];
      i += 1;
      while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i] === '')) {
        folded.push(lines[i].trim());
        i += 1;
      }
      fields[key] = folded.filter(Boolean).join(value.startsWith('|') ? '\n' : ' ');
      continue;
    }
    fields[key] = value.replace(/^(['"])(.*)\1$/, '$2');
    i += 1;
  }
  return fields;
}

function collectMarkdownFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      found.push(full);
    }
  }
  return found.sort();
}

function stripCode(markdown) {
  return markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
}

test('skills directory contains the exact expected skill packages with SKILL.md', () => {
  const dirs = fs
    .readdirSync(SKILLS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(dirs, EXPECTED_SKILLS);
  for (const skill of dirs) {
    const skillMd = path.join(SKILLS_ROOT, skill, 'SKILL.md');
    assert.ok(fs.existsSync(skillMd), `missing ${skill}/SKILL.md`);
  }
});

test('SKILL.md frontmatter, LF, byte/line budgets, and contract keywords pass', () => {
  for (const skill of EXPECTED_SKILLS) {
    const skillMd = path.join(SKILLS_ROOT, skill, 'SKILL.md');
    const buf = fs.readFileSync(skillMd);
    const text = buf.toString('utf8');

    assert.ok(!text.includes('\r'), `${skill}/SKILL.md must use LF line endings`);
    assert.ok(
      buf.length <= MAX_SKILL_BYTES,
      `${skill}/SKILL.md exceeds ${MAX_SKILL_BYTES} bytes (got ${buf.length})`,
    );

    const lineCount = text.replace(/\n$/, '').split('\n').length;
    assert.ok(
      lineCount <= MAX_SKILL_LINES,
      `${skill}/SKILL.md exceeds ${MAX_SKILL_LINES} lines (got ${lineCount})`,
    );

    const fm = parseFrontmatter(text);
    assert.equal(fm.name, skill, `frontmatter name must match dir ${skill}`);
    assert.match(fm.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.equal(typeof fm.description, 'string');
    assert.ok(
      fm.description.length >= 40 && fm.description.length <= 600,
      `${skill} description length out of range: ${fm.description.length}`,
    );

    for (const kw of REQUIRED_KEYWORDS[skill]) {
      assert.ok(text.includes(kw), `${skill}/SKILL.md missing required keyword: ${kw}`);
    }
  }
});

test('all skill markdown files are sanitized, LF-only, and have valid internal links', () => {
  const mdFiles = collectMarkdownFiles(SKILLS_ROOT);
  assert.ok(mdFiles.length >= 5, `expected SKILL.md plus references, got ${mdFiles.length}`);

  for (const filePath of mdFiles) {
    const rel = path.relative(SKILLS_ROOT, filePath).replace(/\\/g, '/');
    const skillName = rel.split('/')[0];
    const skillDir = path.resolve(SKILLS_ROOT, skillName);
    const text = fs.readFileSync(filePath, 'utf8');

    assert.ok(!text.includes('\r'), `${rel} contains CR line ending`);
    assert.ok(!CREDENTIAL_RE.test(text), `${rel} matched credential/private-key pattern`);
    assert.ok(!RFC1918_RE.test(text), `${rel} matched private RFC1918 IPv4 address`);
    assert.ok(!HOME_PATH_RE.test(text), `${rel} matched non-allowlisted user home path`);
    assert.ok(!PLACEHOLDER_RE.test(text), `${rel} contains unresolved template placeholder`);

    for (const snippet of FORBIDDEN_SNIPPETS) {
      assert.ok(!text.includes(snippet), `${rel} contains forbidden snippet: ${snippet}`);
    }

    const prose = stripCode(text);
    const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g;
    for (const match of prose.matchAll(linkRe)) {
      const target = match[1].trim();
      if (!target || /^(?:https?:|mailto:|file:|~\/|\/)/.test(target)) continue;
      const resolved = path.resolve(path.dirname(filePath), target);
      const insideSkill =
        resolved === skillDir || resolved.startsWith(skillDir + path.sep);
      assert.ok(
        insideSkill,
        `${rel} links outside skill directory (breaks after install): ${target}`,
      );
      assert.ok(fs.existsSync(resolved), `${rel} has broken relative link: ${target}`);
    }
  }
});
