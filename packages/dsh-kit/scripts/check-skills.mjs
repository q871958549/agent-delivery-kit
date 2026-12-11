#!/usr/bin/env node
/**
 * Validate the DSH skill sources in this kit.
 *
 * Default (template mode):
 *  - every skills/<name>/SKILL.md has YAML front matter with non-empty name + description
 *  - front matter name matches the directory name
 *  - only whitelisted {{PLACEHOLDER}} tokens appear
 *
 * Installed mode (`node scripts/check-skills.mjs --installed <dir>`):
 *  - same checks, but NO placeholder token is allowed (paths must be rendered)
 *
 * Zero dependencies (Node 18+).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SKILLS_DIR = path.join(here, '..', 'skills');

const REQUIRED_KEYS = ['name', 'description'];
const KNOWN_PLACEHOLDERS = new Set([
  'REPO_ROOT',
  'GOVERNANCE_ROOT',
  'RESOURCE_STATE_ROOT',
  'TOOLS_ROOT',
  'PLATFORM_NAME',
  'GITEA_TOKEN_FILE',
]);

export function parseFrontMatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) return null;
  const out = {};
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

export function validateSkill(name, text, { installed = false } = {}) {
  const errors = [];
  const fm = parseFrontMatter(text);
  if (!fm) {
    errors.push('missing YAML front matter');
    return errors;
  }
  for (const key of REQUIRED_KEYS) {
    if (!fm[key]) errors.push('front matter missing non-empty "' + key + '"');
  }
  if (fm.name && fm.name !== name) {
    errors.push('front matter name "' + fm.name + '" does not match directory "' + name + '"');
  }
  const tokens = [...new Set((text.match(/\{\{([A-Z0-9_]+)\}\}/g) || []))];
  const unknown = tokens.filter((t) => !KNOWN_PLACEHOLDERS.has(t.replace(/[{}]/g, '')));
  if (unknown.length) errors.push('unknown placeholders: ' + unknown.join(', '));
  if (installed && tokens.length) errors.push('unresolved placeholders in installed copy: ' + tokens.join(', '));
  return errors;
}

export function checkSkillsDir(skillsDir, { installed = false, log = console.log, error = console.error } = {}) {
  if (!fs.existsSync(skillsDir)) {
    error('skills directory not found: ' + skillsDir);
    return 1;
  }
  const dirs = fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  let failed = 0;
  for (const name of dirs) {
    const file = path.join(skillsDir, name, 'SKILL.md');
    if (!fs.existsSync(file)) {
      error('FAIL ' + name + ': SKILL.md missing');
      failed++;
      continue;
    }
    const errors = validateSkill(name, fs.readFileSync(file, 'utf8'), { installed });
    if (errors.length) {
      error('FAIL ' + name + ': ' + errors.join('; '));
      failed++;
    } else {
      log('OK   ' + name);
    }
  }
  if (!dirs.length) {
    error('no skills found');
    failed++;
  }
  return failed ? 1 : 0;
}

function main() {
  const args = process.argv.slice(2);
  const installedIdx = args.indexOf('--installed');
  const installedDir = installedIdx >= 0 ? args[installedIdx + 1] : '';
  if (installedDir) {
    process.exit(checkSkillsDir(path.resolve(installedDir), { installed: true }));
  }
  process.exit(checkSkillsDir(DEFAULT_SKILLS_DIR));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
