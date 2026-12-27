import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_SUITE_NAME,
  generateAntigravitySdkHarness,
  validateSuiteName,
} from './antigravity-sdk-harness.mjs'

const HARNESS_CLI = fileURLToPath(
  new URL('./antigravity-sdk-harness.mjs', import.meta.url),
)
const TEMPLATE_PY = fileURLToPath(
  new URL('../templates/antigravity-sdk-eval.py', import.meta.url),
)

function makeTempDir(prefix = 'agy-sdk-harness-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function cleanEnvWithoutApiKey() {
  const env = { ...process.env }
  delete env.GEMINI_API_KEY
  return env
}

function runPython(args, opts = {}) {
  return spawnSync('python3', args, {
    encoding: 'utf8',
    env: opts.env ?? cleanEnvWithoutApiKey(),
    cwd: opts.cwd,
  })
}

test('template Python script compiles and passes embedded mock smoke check', () => {
  const dir = makeTempDir('agy-sdk-pyc-')
  try {
    const cfile = path.join(dir, 'antigravity-sdk-eval.pyc')
    const compileRes = runPython([
      '-B',
      '-c',
      'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)',
      TEMPLATE_PY,
      cfile,
    ])
    assert.equal(compileRes.status, 0, `py_compile failed: ${compileRes.stderr}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const runRes = runPython(['-B', TEMPLATE_PY, '--mode', 'mock', '--json'])
  assert.equal(runRes.status, 0, `embedded smoke failed: ${runRes.stderr}\n${runRes.stdout}`)
  const payload = JSON.parse(runRes.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.modeUsed, 'mock')
  assert.equal(payload.readOnlyDefault, true)
  assert.equal(payload.casesSource, 'embedded-default')
  assert.equal(payload.summary.passed, payload.summary.total)
})

test('generator defaults to dry-run preview and writes nothing', () => {
  const dir = makeTempDir()
  try {
    const report = generateAntigravitySdkHarness(dir, {
      suiteName: 'ci-pr-guard',
    })
    assert.equal(report.ok, true)
    assert.equal(report.dryRun, true)
    assert.equal(report.apply, false)
    assert.equal(report.suiteName, 'ci-pr-guard')
    assert.equal(report.summary.created, 0)
    assert.equal(report.summary.overwritten, 0)
    assert.equal(report.summary.wouldCreate, 5)
    assert.equal(report.summary.wouldOverwrite, 0)
    assert.ok(report.files.every((entry) => entry.action === 'would_create'))
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('generator validates suite names and refuses symlink escapes', () => {
  for (const bad of ['', '../escape', 'UpperCase', 'has_underscore', 'has space', '-leading']) {
    assert.throws(() => validateSuiteName(bad), /Invalid --suite-name/)
  }
  assert.equal(validateSuiteName('pr-review-01'), 'pr-review-01')

  const dir = makeTempDir()
  const outside = makeTempDir('agy-sdk-outside-')
  try {
    symlinkSync(outside, path.join(dir, 'escaped-suite'))
    assert.throws(
      () =>
        generateAntigravitySdkHarness(dir, {
          suiteName: 'escaped-suite',
          apply: true,
        }),
      /symlink escape/i,
    )
    assert.deepEqual(readdirSync(outside), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('CLI supports --target, --suite-name, --dry-run, --apply, --json and idempotent re-run', () => {
  const dir = makeTempDir()
  try {
    const dryRes = spawnSync(
      process.execPath,
      [HARNESS_CLI, '--target', dir, '--suite-name', 'ci-guard', '--dry-run', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(dryRes.status, 0, dryRes.stderr)
    const dryJson = JSON.parse(dryRes.stdout)
    assert.equal(dryJson.dryRun, true)
    assert.deepEqual(readdirSync(dir), [])

    const applyRes = spawnSync(
      process.execPath,
      [HARNESS_CLI, '--target', dir, '--suite-name', 'ci-guard', '--apply', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(applyRes.status, 0, applyRes.stderr)
    const applyJson = JSON.parse(applyRes.stdout)
    assert.equal(applyJson.ok, true)
    assert.equal(applyJson.dryRun, false)
    assert.equal(applyJson.summary.created, 5)

    // Verify LF endings and generated files exist.
    for (const entry of applyJson.files) {
      const content = readFileSync(path.join(dir, entry.path), 'utf8')
      assert.ok(!content.includes('\r'), `${entry.path} must use LF line endings`)
    }

    // Re-running without --force skips existing files cleanly.
    const secondRes = spawnSync(
      process.execPath,
      [HARNESS_CLI, '--target', dir, '--suite-name', 'ci-guard', '--apply', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(secondRes.status, 0, secondRes.stderr)
    const secondJson = JSON.parse(secondRes.stdout)
    assert.equal(secondJson.summary.created, 0)
    assert.equal(secondJson.summary.skipped, 5)

    // Combining --dry-run and --apply fails cleanly.
    const conflictRes = spawnSync(
      process.execPath,
      [HARNESS_CLI, '--target', dir, '--dry-run', '--apply'],
      { encoding: 'utf8' },
    )
    assert.equal(conflictRes.status, 1)
    assert.match(conflictRes.stderr, /Cannot combine --dry-run and --apply/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('generated suite passes python3 offline mock contract end-to-end with JUnit XML and JSON report', () => {
  const dir = makeTempDir()
  try {
    const report = generateAntigravitySdkHarness(dir, {
      suiteName: DEFAULT_SUITE_NAME,
      apply: true,
    })
    const junitPath = path.join(dir, 'reports', 'junit.xml')
    const jsonReportPath = path.join(dir, 'reports', 'eval.json')

    const validateRes = runPython([
      report.runnerPath,
      '--cases',
      report.casesPath,
      '--validate-only',
      '--json',
    ])
    assert.equal(validateRes.status, 0, validateRes.stderr)
    const validJson = JSON.parse(validateRes.stdout)
    assert.equal(validJson.valid, true)
    assert.equal(validJson.caseCount, 4)

    // Auto mode without GEMINI_API_KEY should gracefully run offline mock contract.
    const evalRes = runPython([
      report.runnerPath,
      '--cases',
      report.casesPath,
      '--mode',
      'auto',
      '--json',
      '--junit-xml',
      junitPath,
      '--report',
      jsonReportPath,
    ])
    assert.equal(evalRes.status, 0, `${evalRes.stderr}\n${evalRes.stdout}`)
    const evalJson = JSON.parse(evalRes.stdout)
    assert.equal(evalJson.ok, true)
    assert.equal(evalJson.exitCode, 0)
    assert.equal(evalJson.modeUsed, 'mock')
    assert.equal(evalJson.readOnlyDefault, true)
    assert.equal(evalJson.summary.total, 4)
    assert.equal(evalJson.summary.passed, 4)
    assert.equal(evalJson.summary.failed, 0)
    assert.ok(evalJson.results.every((item) => item.readOnlyMode === true))

    assert.ok(existsSync(junitPath))
    assert.ok(existsSync(jsonReportPath))
    const junitXml = readFileSync(junitPath, 'utf8')
    assert.match(junitXml, /<testsuite name="pr-guardrail-eval" tests="4" failures="0"/)
    assert.match(junitXml, /name="readonly-pr-diff-review"/)
    assert.match(junitXml, /name="context-budget-discipline"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evaluator catches forbidden_tools, expected_tools, thought budget, schema typos, and --fail-on-mock', () => {
  const dir = makeTempDir()
  try {
    const report = generateAntigravitySdkHarness(dir, {
      suiteName: 'neg-contract-suite',
      apply: true,
    })

    // 1. Contract failures: forbidden tool, missing expected tool, thought budget, output regex.
    const badBehaviorCases = path.join(dir, 'bad-behavior.json')
    writeFileSync(
      badBehaviorCases,
      JSON.stringify({
        schemaVersion: 1,
        suiteName: 'neg-contract-suite',
        defaults: {
          forbidden_tools: ['run_command', 'edit_file'],
          max_thought_steps: 2,
          max_thought_chars: 40,
        },
        cases: [
          {
            id: 'forbidden-hit',
            title: 'Calls forbidden edit_file',
            prompt: 'Inspect file only',
            expected_tools: ['read_file', 'grep_search'],
            expected_output_contains: ['Severity:'],
            expected_output_regex: 'Severity:\\s*low',
            mock_response: {
              thoughts: ['step one is quite verbose', 'step two adds more text', 'step three'],
              tool_calls: [
                { name: 'read_file', args: { Path: 'a.py' } },
                { name: 'edit_file', args: { Path: 'a.py' } },
              ],
              tokens: ['No structured verdict here.'],
            },
          },
        ],
      }),
      'utf8',
    )
    const failRes = runPython([
      report.runnerPath,
      '--cases',
      badBehaviorCases,
      '--mode',
      'mock',
      '--json',
    ])
    assert.equal(failRes.status, 1)
    const failJson = JSON.parse(failRes.stdout)
    assert.equal(failJson.ok, false)
    const reasons = failJson.results[0].failures.join('\n')
    assert.match(reasons, /forbidden_tools violated: invoked edit_file/)
    assert.match(reasons, /expected_tools missing: did not invoke grep_search/)
    assert.match(reasons, /max_thought_steps exceeded/)
    assert.match(reasons, /max_thought_chars exceeded/)
    assert.match(reasons, /expected_output_contains missing/)
    assert.match(reasons, /expected_output_regex did not match/)

    // 2. Schema errors: unknown typo key + expected/forbidden overlap + duplicate id.
    const badSchemaCases = path.join(dir, 'bad-schema.json')
    writeFileSync(
      badSchemaCases,
      JSON.stringify({
        schemaVersion: 1,
        suiteName: 'neg-contract-suite',
        cases: [
          {
            id: 'dup-case',
            title: 'Typo and overlap',
            prompt: 'Check policy',
            forbiden_tools: ['write_file'],
            expected_tools: ['edit_file'],
            forbidden_tools: ['edit_file'],
          },
          {
            id: 'dup-case',
            title: 'Duplicate ID',
            prompt: 'Check policy again',
          },
        ],
      }),
      'utf8',
    )
    const schemaRes = runPython([
      report.runnerPath,
      '--cases',
      badSchemaCases,
      '--validate-only',
      '--json',
    ])
    assert.equal(schemaRes.status, 2)
    const schemaJson = JSON.parse(schemaRes.stdout)
    const schemaText = schemaJson.schemaErrors.join('\n')
    assert.match(schemaText, /unknown key 'forbiden_tools'/)
    assert.match(schemaText, /overlaps with forbidden_tools: edit_file/)
    assert.match(schemaText, /duplicate case id 'dup-case'/)

    // 3. --fail-on-mock blocks silent mock fallback when GEMINI_API_KEY is missing.
    const gateRes = runPython([
      report.runnerPath,
      '--cases',
      report.casesPath,
      '--mode',
      'auto',
      '--fail-on-mock',
      '--json',
    ])
    assert.equal(gateRes.status, 2)
    const gateJson = JSON.parse(gateRes.stdout)
    assert.match(gateJson.error, /--fail-on-mock/)

    // 4. --mode live without key/SDK fails explicitly with exit code 2.
    const liveRes = runPython([
      report.runnerPath,
      '--cases',
      report.casesPath,
      '--mode',
      'live',
      '--json',
    ])
    assert.equal(liveRes.status, 2)
    const liveJson = JSON.parse(liveRes.stdout)
    assert.match(liveJson.error, /Live SDK mode unavailable/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('red-team regressions: intra-root symlink escape, --force symlink overwrite, empty --target=, dynamic CI paths, Infinity/NaN timeout, sibling cancellation', () => {
  const dir = makeTempDir('agy-sdk-rt-')
  try {
    // 1a. Intra-root directory symlink escape: my-suite/ci -> ..
    mkdirSync(path.join(dir, 'my-suite'), { recursive: true })
    symlinkSync(dir, path.join(dir, 'my-suite', 'ci'))
    assert.throws(
      () => generateAntigravitySdkHarness(dir, { suiteName: 'my-suite', apply: true }),
      /symlink escape/i,
    )
    assert.equal(existsSync(path.join(dir, 'github-actions-eval.yml')), false)
    assert.equal(existsSync(path.join(dir, 'my-suite', 'run_eval.py')), false)
    rmSync(path.join(dir, 'my-suite'), { recursive: true, force: true })

    // 1b. --force must refuse overwriting a symlink to a sibling file inside targetDir.
    const preciousPath = path.join(dir, 'precious.txt')
    writeFileSync(preciousPath, 'KEEP_ME\n', 'utf8')
    mkdirSync(path.join(dir, 'force-suite'), { recursive: true })
    symlinkSync('../precious.txt', path.join(dir, 'force-suite', 'README.md'))
    assert.throws(
      () =>
        generateAntigravitySdkHarness(dir, {
          suiteName: 'force-suite',
          apply: true,
          force: true,
        }),
      /symlink escape/i,
    )
    assert.equal(readFileSync(preciousPath, 'utf8'), 'KEEP_ME\n')
    rmSync(path.join(dir, 'force-suite'), { recursive: true, force: true })

    // 1c. Empty --target= must fail instead of writing to process.cwd().
    const emptyTargetCli = spawnSync(process.execPath, [HARNESS_CLI, '--target=', '--apply'], {
      encoding: 'utf8',
    })
    assert.equal(emptyTargetCli.status, 1)
    assert.match(emptyTargetCli.stderr, /Missing value for --target/)
    assert.throws(() => generateAntigravitySdkHarness('', { apply: true }), /must not be empty/i)

    // 1d. Dynamic CI workflow paths reflect actual repo-relative target directory.
    mkdirSync(path.join(dir, '.git'), { recursive: true })
    const customTarget = path.join(dir, 'tests', 'ai-evals')
    mkdirSync(customTarget, { recursive: true })
    const customReport = generateAntigravitySdkHarness(customTarget, {
      suiteName: 'custom-suite',
      apply: true,
    })
    assert.equal(customReport.suiteRelPath, 'tests/ai-evals/custom-suite')
    const ghYml = readFileSync(
      path.join(customTarget, 'custom-suite', 'ci', 'github-actions-eval.yml'),
      'utf8',
    )
    assert.match(ghYml, /python3 tests\/ai-evals\/custom-suite\/run_eval\.py/)
    assert.doesNotMatch(ghYml, /python3 evals\/custom-suite\/run_eval\.py/)

    // 1e. Eval Python rejects NaN/Infinity timeouts with exit 2 and cancels sibling stream tasks on error.
    const nanCli = runPython(['-B', customReport.runnerPath, '--timeout-seconds', 'nan', '--json'])
    assert.equal(nanCli.status, 2)
    assert.match(JSON.parse(nanCli.stdout).error, /finite number > 0/)

    const infSchema = path.join(dir, 'inf-schema.json')
    writeFileSync(
      infSchema,
      '{"schemaVersion":1,"suiteName":"custom-suite","defaults":{"timeout_seconds":Infinity},"cases":[{"id":"c1","title":"t","prompt":"p"}]}',
      'utf8',
    )
    const infRes = runPython([
      '-B',
      customReport.runnerPath,
      '--cases',
      infSchema,
      '--validate-only',
      '--json',
    ])
    assert.equal(infRes.status, 2)
    assert.match(JSON.parse(infRes.stdout).schemaErrors.join('\n'), /timeout_seconds/)

    const cancelProbe = runPython([
      '-B',
      '-c',
      [
        'import asyncio, importlib.util, sys',
        'spec = importlib.util.spec_from_file_location("ev", sys.argv[1])',
        'mod = importlib.util.module_from_spec(spec); sys.modules["ev"] = mod; spec.loader.exec_module(mod)',
        'cancelled = []',
        'class BadResp:',
        '  @property',
        '  def thoughts(self):',
        '    async def _t():',
        '      try:',
        '        await asyncio.sleep(10)',
        '      except asyncio.CancelledError:',
        '        cancelled.append("thoughts"); raise',
        '      yield "x"',
        '    return _t()',
        '  @property',
        '  def tool_calls(self):',
        '    async def _c():',
        '      await asyncio.sleep(0)',
        '      raise RuntimeError("boom")',
        '      yield None',
        '    return _c()',
        '  def __aiter__(self):',
        '    async def _k():',
        '      try:',
        '        await asyncio.sleep(10)',
        '      except asyncio.CancelledError:',
        '        cancelled.append("tokens"); raise',
        '      yield "tok"',
        '    return _k()',
        'async def main():',
        '  try:',
        '    await mod._collect_response(BadResp())',
        '  except RuntimeError:',
        '    pass',
        '  else:',
        '    raise AssertionError("expected RuntimeError")',
        '  assert sorted(cancelled) == ["thoughts", "tokens"], f"got {cancelled}"',
        'asyncio.run(main())',
      ].join('\n'),
      customReport.runnerPath,
    ])
    assert.equal(cancelProbe.status, 0, cancelProbe.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
