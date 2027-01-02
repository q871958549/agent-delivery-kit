import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_LARGE_OUTPUT_BYTES,
  analyzeTrajectoryFile,
  analyzeTrajectoryStream,
  formatTrajectoryReport,
  sanitizePathForDisplay,
} from './antigravity-trajectory.mjs'

const CLI_PATH = fileURLToPath(new URL('./antigravity-trajectory.mjs', import.meta.url))

function streamFromLines(lines) {
  return Readable.from(lines.map((line) => `${line}\n`))
}

function jsonLines(records) {
  return streamFromLines(records.map((rec) => JSON.stringify(rec)))
}

function makeTempDir(prefix = 'agy-trajectory-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function isoAt(baseMs, offsetSeconds) {
  return new Date(baseMs + offsetSeconds * 1000).toISOString()
}

test('computes weighted KV cache hit % accurately and resists Simpson paradox', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  // Step 0: small cold step (2000 input, 0 cached -> 0% hit)
  // Step 1: huge warm step (5000 input, 95000 cached -> 95% hit)
  // Weighted = 95000 / 102000 = 93.14% (unweighted mean = 47.5%)
  const report = await analyzeTrajectoryStream(
    jsonLines([
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 0),
        model: 'model-alpha',
        input_tokens: 2000,
        cache_read_tokens: 0,
        output_tokens: 200,
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 20),
        model: 'model-alpha',
        input_tokens: 5000,
        cache_read_tokens: 95000,
        output_tokens: 400,
      },
    ]),
  )

  assert.equal(report.ok, true)
  assert.equal(report.summary.totalPromptTokens, 102000)
  assert.equal(report.summary.totalCacheReadTokens, 95000)
  assert.equal(report.summary.totalUncachedInputTokens, 7000)
  assert.equal(report.summary.weightedCacheHitPct, 93.14)
  assert.equal(report.summary.unweightedAvgCacheHitPct, 47.5)
  assert.deepEqual(report.severeIssues, [])
})

test('supports OpenAI-style inclusive prompt_tokens accounting automatically', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const report = await analyzeTrajectoryStream(
    jsonLines([
      {
        step_index: 0,
        type: 'ASSISTANT',
        created_at: isoAt(base, 0),
        model: 'model-beta',
        usage: {
          prompt_tokens: 10000,
          cached_tokens: 8000,
          completion_tokens: 300,
        },
      },
    ]),
  )

  assert.equal(report.summary.totalPromptTokens, 10000)
  assert.equal(report.summary.totalCacheReadTokens, 8000)
  assert.equal(report.summary.totalUncachedInputTokens, 2000)
  assert.equal(report.summary.weightedCacheHitPct, 80)
  assert.ok(report.summary.tokenAccountingModes.includes('inclusive'))
})

test('dimension 1: detects mid-session modelSwitchBusts and ignores missing model on tool rows', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const report = await analyzeTrajectoryStream(
    jsonLines([
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 0),
        model: 'model-alpha',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 150,
      },
      {
        step_index: 1,
        type: 'GENERIC',
        created_at: isoAt(base, 5),
        content: 'Command exited with code 0\nok',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 15),
        model: 'model-alpha',
        input_tokens: 2000,
        cache_read_tokens: 20000,
        output_tokens: 120,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 30),
        model: 'model-beta',
        input_tokens: 24000,
        cache_read_tokens: 0,
        output_tokens: 200,
      },
    ]),
  )

  const ms = report.attribution.modelSwitchBusts
  assert.equal(ms.count, 1)
  assert.equal(ms.confirmedDropCount, 1)
  assert.equal(ms.rebuiltUncachedTokens, 24000)
  assert.equal(ms.samples[0].fromModel, 'model-alpha')
  assert.equal(ms.samples[0].toModel, 'model-beta')
  assert.ok(report.prescriptions.triggers.includes('mid_session_model_switch'))
  assert.equal(report.modelBreakdown.length, 2)
})

test('dimension 1b: separates Orchestrator planner<->executor handoffs from manual model switches', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const report = await analyzeTrajectoryStream(
    jsonLines([
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 0),
        model: 'gemini-4-neon-xhigh',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [{ name: 'exit_plan_mode', args: { plan: 'execute' } }],
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 15),
        model: 'gemini-4-hydrogen-xhigh',
        input_tokens: 18000,
        cache_read_tokens: 2000,
        output_tokens: 100,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 30),
        model: 'gemini-4-neon-xhigh',
        input_tokens: 19000,
        cache_read_tokens: 1000,
        output_tokens: 100,
      },
    ]),
  )

  assert.equal(report.attribution.modelSwitchBusts.count, 0)
  assert.equal(report.attribution.orchestratorHandoffBusts.count, 2)
  assert.ok(!report.prescriptions.triggers.includes('mid_session_model_switch'))
  assert.ok(!report.severeIssues.includes('model_switch_bust'))
})

test('disjoint post-compaction line slices are exempt and plan-mode denial emits exit_plan_mode advice', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const report = await analyzeTrajectoryStream(
    jsonLines([
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 0),
        model: 'model-alpha',
        input_tokens: 10000,
        cache_read_tokens: 0,
        tool_calls: [{ name: 'read_file', args: { Path: '/repo/big.js', StartLine: 1, EndLine: 100 } }],
      },
      { step_index: 1, type: 'GENERIC', content: 'slice 1' },
      { step_index: 2, type: 'CHECKPOINT', content: 'compacted' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 10),
        model: 'model-alpha',
        input_tokens: 5000,
        cache_read_tokens: 5000,
        tool_calls: [{ name: 'read_file', args: { Path: '/repo/big.js', StartLine: 101, EndLine: 200 } }],
      },
      { step_index: 4, type: 'GENERIC', content: 'slice 2' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 20),
        model: 'model-alpha',
        input_tokens: 5000,
        cache_read_tokens: 6000,
        tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.js' } }],
      },
      { step_index: 6, type: 'GENERIC', status: 'ERROR', content: 'tool call denied: Plan mode is on' },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 25),
        model: 'model-alpha',
        input_tokens: 5000,
        cache_read_tokens: 6500,
        tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.js' } }],
      },
      { step_index: 8, type: 'GENERIC', status: 'ERROR', content: 'tool call denied: Plan mode is on' },
      {
        step_index: 9,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 30),
        model: 'model-alpha',
        input_tokens: 5000,
        cache_read_tokens: 7000,
        tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.js' } }],
      },
      { step_index: 10, type: 'GENERIC', status: 'ERROR', content: 'tool call denied: Plan mode is on' },
    ]),
  )

  assert.equal(report.attribution.postCompactionDuplicateReads.count, 0)
  assert.ok(report.prescriptions.triggers.includes('plan_mode_denial_retry'))
  assert.ok(
    report.prescriptions.operationalRules.some((r) => r.includes('exit_plan_mode')),
  )
})

test('dimension 2: detects idleTtlBusts at exact 5-minute cliff across intervening USER_INPUT', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const report = await analyzeTrajectoryStream(
    jsonLines([
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 0),
        model: 'model-alpha',
        input_tokens: 30000,
        cache_read_tokens: 0,
        output_tokens: 200,
      },
      // 4m59s gap -> must NOT trigger idle TTL bust
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 299),
        model: 'model-alpha',
        input_tokens: 1000,
        cache_read_tokens: 30000,
        output_tokens: 100,
      },
      // User speaks 5m00s after previous planner turn (total gap to next planner = 300s exact)
      {
        step_index: 2,
        type: 'USER_INPUT',
        created_at: isoAt(base, 598),
        content: 'Continue',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 599),
        model: 'model-alpha',
        input_tokens: 32000,
        cache_read_tokens: 0,
        output_tokens: 250,
      },
      // Reversed timestamp anomaly should not crash or trigger TTL bust
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 100),
        model: 'model-alpha',
        input_tokens: 1000,
        cache_read_tokens: 31000,
        output_tokens: 80,
      },
    ]),
  )

  const idle = report.attribution.idleTtlBusts
  assert.equal(idle.thresholdMs, DEFAULT_IDLE_TTL_MS)
  assert.equal(idle.count, 1)
  assert.equal(idle.coldDropCount, 1)
  assert.equal(idle.rebuiltUncachedTokens, 32000)
  assert.equal(idle.maxGapMs, 300000)
  assert.equal(report.summary.clockAnomalies, 1)
  assert.ok(report.prescriptions.triggers.includes('idle_ttl_cliff'))
})

test('dimension 3: detects postCompactionDuplicateReads across explicit and token-cliff compactions', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const report = await analyzeTrajectoryStream(
    jsonLines([
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 0),
        model: 'model-alpha',
        input_tokens: 60000,
        cache_read_tokens: 0,
        output_tokens: 120,
        tool_calls: [
          { name: 'read_file', args: { Path: '/workspace/src/core.mjs', StartLine: 1, EndLine: 120 } },
          { name: 'read_file', args: { Path: '/workspace/src/helper.mjs' } },
        ],
      },
      {
        step_index: 1,
        type: 'CHECKPOINT',
        created_at: isoAt(base, 30),
        content: 'Context compacted to summary.',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 45),
        model: 'model-alpha',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          // Duplicate of core.mjs (different separator/normalization test)
          { name: 'read_file', args: { Path: '/workspace/src//core.mjs' } },
          // Brand new file -> NOT duplicate
          { name: 'read_file', args: { Path: '/workspace/src/new-file.mjs' } },
        ],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: isoAt(base, 46),
        content: 'x'.repeat(2048),
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 55),
        model: 'model-alpha',
        input_tokens: 55000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          // Second read in SAME post-compaction epoch -> NOT counted as post-compaction dup
          { name: 'read_file', args: { Path: '/workspace/src/core.mjs' } },
        ],
      },
      // Heuristic token-cliff compaction: 55000 -> 18000 (<= 45%) with same model
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 70),
        model: 'model-alpha',
        input_tokens: 18000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          { name: 'read_file', args: { Path: '/workspace/src/helper.mjs' } },
        ],
      },
    ]),
  )

  const dup = report.attribution.postCompactionDuplicateReads
  assert.equal(dup.compactionCount, 2)
  assert.equal(dup.explicitCompactions, 1)
  assert.equal(dup.heuristicTokenCliffCompactions, 1)
  assert.equal(dup.count, 2)
  assert.equal(dup.uniqueFilesReRead, 2)
  assert.equal(dup.estimatedBytesReRead, 2048)
  assert.ok(report.prescriptions.hooksJson.recommended)
  assert.ok(report.prescriptions.hooksJson.config.hooks.PreInvocation)
})

test('dimension 4: measures UTF-8 byte length for >=20KB outputs and enforces 3-step compaction lookahead', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  // Each CJK char is 3 UTF-8 bytes: 7000 chars = 21000 bytes >= 20480, even though .length < 20480!
  const cjkLargeOutput = '中'.repeat(7000)
  assert.ok(cjkLargeOutput.length < DEFAULT_LARGE_OUTPUT_BYTES)
  assert.ok(Buffer.byteLength(cjkLargeOutput, 'utf8') >= DEFAULT_LARGE_OUTPUT_BYTES)

  const report = await analyzeTrajectoryStream(
    jsonLines([
      // Baseline small output followed by 4 non-compacting steps
      { step_index: 0, type: 'GENERIC', created_at: isoAt(base, 0), content: 'ok small' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 5), model: 'm', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 50 },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 6), content: 'ok small 2' },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 10), model: 'm', input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 50 },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 12), model: 'm', input_tokens: 1000, cache_read_tokens: 6000, output_tokens: 50 },
      // Large CJK tool output at step 5 -> compaction at step 8 (+3 exact boundary!) MUST correlate
      { step_index: 5, type: 'GENERIC', created_at: isoAt(base, 15), content: cjkLargeOutput },
      { step_index: 6, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 18), model: 'm', input_tokens: 6000, cache_read_tokens: 7000, output_tokens: 50 },
      { step_index: 7, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 20), model: 'm', input_tokens: 1000, cache_read_tokens: 13000, output_tokens: 50 },
      { step_index: 8, type: 'CHECKPOINT', created_at: isoAt(base, 22), content: 'Context compacted' },
      // Large tool output at step 9 -> compaction at step 13 (+4 outside window!) must NOT correlate
      { step_index: 9, type: 'GENERIC', created_at: isoAt(base, 25), content: `node_modules/pkg/index.js ${'a'.repeat(21000)}` },
      { step_index: 10, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 27), model: 'm', input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 50 },
      { step_index: 11, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 29), model: 'm', input_tokens: 1000, cache_read_tokens: 6000, output_tokens: 50 },
      { step_index: 12, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 31), model: 'm', input_tokens: 1000, cache_read_tokens: 7000, output_tokens: 50 },
      { step_index: 13, type: 'CHECKPOINT', created_at: isoAt(base, 33), content: 'Context compacted' },
      // Large PLANNER_RESPONSE prose must NOT be counted as tool output
      { step_index: 14, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 35), model: 'm', input_tokens: 1000, cache_read_tokens: 8000, output_tokens: 500, content: 'p'.repeat(22000) },
    ]),
  )

  const lg = report.attribution.largeToolOutputs20Kb
  assert.equal(lg.count, 2)
  assert.equal(lg.followedByCompactionInWindow, 1)
  assert.equal(lg.compactionRatePct, 50)
  assert.equal(lg.largeNonToolSteps, 0)
  assert.equal(lg.samples[0].triggeredCompaction, true)
  assert.equal(lg.samples[0].stepsToCompaction, 3)
  assert.equal(lg.samples[1].triggeredCompaction, false)
  assert.ok(report.prescriptions.hooksJson.config.hooks.PreToolUse)
  assert.ok(report.prescriptions.hooksJson.config.hooks.PostToolUse)
  assert.ok(report.prescriptions.antigravityIgnore.patterns.includes('node_modules/'))
})

test('detects self-correction retry spirals across intervening planner turns and ranks Top 5 spikes', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const records = []
  let idx = 0
  // Build 3 consecutive failures separated by PLANNER_RESPONSE turns
  for (let i = 0; i < 3; i += 1) {
    records.push({
      step_index: idx++,
      type: 'PLANNER_RESPONSE',
      created_at: isoAt(base, i * 20),
      model: 'model-alpha',
      input_tokens: 1000 + i * 500,
      cache_read_tokens: 10000 + i * 4000,
      output_tokens: 300,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
    })
    records.push({
      step_index: idx++,
      type: 'GENERIC',
      created_at: isoAt(base, i * 20 + 2),
      content: 'Command exited with code 1\nAssertionError: expected true',
    })
  }
  // Success resets spiral
  records.push({
    step_index: idx++,
    type: 'PLANNER_RESPONSE',
    created_at: isoAt(base, 80),
    model: 'model-alpha',
    input_tokens: 1200,
    cache_read_tokens: 20000,
    output_tokens: 200,
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
  })
  records.push({
    step_index: idx++,
    type: 'GENERIC',
    created_at: isoAt(base, 82),
    content: 'Command exited with code 0\nAll tests passed',
  })
  // Add 3 more planner turns to verify Top 5 cap (total 7 planner turns)
  for (let i = 0; i < 3; i += 1) {
    records.push({
      step_index: idx++,
      type: 'PLANNER_RESPONSE',
      created_at: isoAt(base, 90 + i * 10),
      model: 'model-alpha',
      input_tokens: 2000,
      cache_read_tokens: 30000 + i * 10000,
      output_tokens: 500,
    })
  }

  const report = await analyzeTrajectoryStream(jsonLines(records))
  assert.equal(report.retrySpirals.count, 1)
  assert.equal(report.retrySpirals.maxStreak, 3)
  assert.equal(report.retrySpirals.totalFailureEvents, 3)
  assert.ok(report.retrySpirals.estimatedTokensBurned > 0)
  assert.equal(report.retrySpirals.items[0].toolName, 'run_command')
  assert.equal(report.topTokenSpikes.length, 5)
  assert.ok(
    report.topTokenSpikes[0].totalTokens >= report.topTokenSpikes[1].totalTokens &&
      report.topTokenSpikes[1].totalTokens >= report.topTokenSpikes[4].totalTokens,
  )
  assert.ok(report.prescriptions.hooksJson.config.hooks.Stop)
  assert.equal(report.prescriptions.runWorkflow.recommended, true)
  assert.ok(report.prescriptions.runWorkflow.snippet.includes('await parallel'))
})

test('tolerates BOM, blank lines, truncated JSON, and non-object rows without throwing', async () => {
  const rawLines = [
    '\uFEFF{"step_index":0,"type":"PLANNER_RESPONSE","created_at":"2026-01-10T10:00:00Z","model":"m","input_tokens":1000,"cache_read_tokens":0,"output_tokens":50}',
    '',
    '   ',
    '{truncated json line',
    'null',
    '[1, 2, 3]',
    '"bare string"',
    '42',
    '{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-01-10T10:00:10Z","model":"m","input_tokens":"bad","cache_read_tokens":1000,"output_tokens":-5}',
  ]

  const report = await analyzeTrajectoryStream(streamFromLines(rawLines))
  assert.equal(report.ok, true)
  assert.equal(report.summary.totalLines, 9)
  assert.equal(report.summary.blankLines, 2)
  assert.equal(report.summary.malformedLines, 5)
  assert.equal(report.summary.parsedSteps, 2)
  assert.equal(report.summary.totalPromptTokens, 2000)
  assert.equal(report.summary.totalCacheReadTokens, 1000)
  assert.equal(report.summary.weightedCacheHitPct, 50)
  assert.equal(report.malformedSamples.length, 5)
})

test('maintains bounded low memory (<30MB heap delta) on a ~36MB streaming trajectory', async () => {
  const totalLines = 1200
  const payloadChunk = 'x'.repeat(30 * 1024)
  async function* generateLargeStream() {
    for (let i = 0; i < totalLines; i += 1) {
      if (i % 50 === 0) {
        yield `${JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(1768039200000 + i * 1000).toISOString(),
          model: 'model-alpha',
          input_tokens: 1000,
          cache_read_tokens: 20000,
          output_tokens: 100,
        })}\n`
      } else {
        yield `${JSON.stringify({
          step_index: i,
          type: 'GENERIC',
          created_at: new Date(1768039200000 + i * 1000).toISOString(),
          content: payloadChunk,
        })}\n`
      }
    }
  }

  const heapBefore = process.memoryUsage().heapUsed
  const report = await analyzeTrajectoryStream(Readable.from(generateLargeStream()))
  const heapAfter = process.memoryUsage().heapUsed
  const deltaMb = (heapAfter - heapBefore) / (1024 * 1024)

  assert.equal(report.summary.parsedSteps, totalLines)
  assert.equal(report.attribution.largeToolOutputs20Kb.count, totalLines - totalLines / 50)
  assert.equal(report.attribution.largeToolOutputs20Kb.samples.length, 25)
  assert.ok(deltaMb < 30, `Expected heap delta < 30MB during streaming analysis, got ${deltaMb.toFixed(2)}MB`)
})

test('CLI supports --json, --strict exit codes, text formatting, and path redaction', async () => {
  const dir = makeTempDir()
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  try {
    const cleanFile = path.join(dir, 'clean.jsonl')
    writeFileSync(
      cleanFile,
      [
        JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          created_at: isoAt(base, 0),
          model: 'm',
          input_tokens: 1000,
          cache_read_tokens: 9000,
          output_tokens: 100,
        }),
      ].join('\n') + '\n',
    )

    const dirtyFile = path.join(dir, 'dirty.jsonl')
    writeFileSync(
      dirtyFile,
      [
        JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          created_at: isoAt(base, 0),
          model: 'model-a',
          input_tokens: 10000,
          cache_read_tokens: 0,
          output_tokens: 100,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: isoAt(base, 600),
          model: 'model-b',
          input_tokens: 12000,
          cache_read_tokens: 0,
          output_tokens: 100,
        }),
      ].join('\n') + '\n',
    )

    const helpRes = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' })
    assert.equal(helpRes.status, 0)
    assert.ok(helpRes.stdout.includes('antigravity-trajectory.mjs'))

    const cleanRes = spawnSync(process.execPath, [CLI_PATH, cleanFile, '--strict', '--json'], {
      encoding: 'utf8',
    })
    assert.equal(cleanRes.status, 0, cleanRes.stderr)
    const cleanJson = JSON.parse(cleanRes.stdout)
    assert.equal(cleanJson.summary.weightedCacheHitPct, 90)
    assert.equal(cleanJson.exitCode, 0)

    const dirtyRes = spawnSync(process.execPath, [CLI_PATH, dirtyFile, '--strict', '--json'], {
      encoding: 'utf8',
    })
    assert.equal(dirtyRes.status, 2)
    const dirtyJson = JSON.parse(dirtyRes.stdout)
    assert.ok(dirtyJson.severeIssues.includes('model_switch_bust'))
    assert.ok(dirtyJson.severeIssues.includes('idle_ttl_bust'))

    const textRes = await analyzeTrajectoryFile(dirtyFile)
    const formatted = formatTrajectoryReport(textRes)
    assert.ok(formatted.includes('Weighted KV Cache Hit'))
    assert.ok(formatted.includes('modelSwitchBusts'))

    const syntheticUnixHome = ['', 'home', 'sampleacct', 'project', 'index.mjs'].join('/')
    const redacted = sanitizePathForDisplay(syntheticUnixHome)
    assert.equal(redacted, '<home>/project/index.mjs')

    const missingRes = spawnSync(process.execPath, [CLI_PATH, path.join(dir, 'nope.jsonl')], {
      encoding: 'utf8',
    })
    assert.equal(missingRes.status, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('classifies successful iterative edits on one file as sameTargetChurn, not retrySpirals', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const rows = []
  let step = 0
  for (let i = 0; i < 4; i += 1) {
    rows.push(
      JSON.stringify({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, i * 10),
        model: 'model-a',
        input_tokens: 1000,
        cache_read_tokens: 8000,
        output_tokens: 100,
        tool_calls: [{ name: 'edit_file', args: { Path: '/work/app.mjs' } }],
      }),
    )
    rows.push(
      JSON.stringify({
        step_index: step++,
        type: 'TOOL_RESULT',
        created_at: isoAt(base, i * 10 + 1),
        tool_name: 'edit_file',
        status: 'OK',
        output: 'Made 1 replacement',
      }),
    )
  }
  const report = await analyzeTrajectoryStream(streamFromLines(rows))
  assert.equal(report.retrySpirals.count, 0)
  assert.equal(report.sameTargetChurn.count, 1)
  assert.equal(report.sameTargetChurn.items[0].count, 4)
  assert.equal(report.sameTargetChurn.items[0].toolName, 'edit_file')
})

test('skips CHECKPOINT cumulative rollup tokens when computing turn context and spikes', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const rows = [
    JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: isoAt(base, 0),
      model: 'model-a',
      input_tokens: 2000,
      cache_read_tokens: 38000,
      output_tokens: 200,
    }),
    JSON.stringify({
      step_index: 1,
      type: 'CHECKPOINT',
      created_at: isoAt(base, 10),
      input_tokens: 13167,
      cache_read_tokens: 1530453,
      output_tokens: 11402,
      content: 'Compaction rollup',
    }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: isoAt(base, 20),
      model: 'model-a',
      input_tokens: 1500,
      cache_read_tokens: 28500,
      output_tokens: 150,
    }),
  ]
  const report = await analyzeTrajectoryStream(streamFromLines(rows))
  assert.equal(report.summary.compactionCount, 1)
  assert.equal(report.summary.cacheableSteps, 2)
  assert.equal(report.summary.totalPromptTokens, 70000)
  assert.ok(report.topTokenSpikes.every((s) => s.totalPromptTokens <= 40000))
})

test('tracks resolvedAfter and unresolvedCount for retrySpirals', async () => {
  const base = Date.parse('2026-01-10T10:00:00.000Z')
  const rows = [
    // Spiral 1: 2 failures then pivoted success -> resolvedAfter: true
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 0), tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] }),
    JSON.stringify({ step_index: 1, type: 'TOOL_RESULT', created_at: isoAt(base, 1), tool_name: 'run_command', status: 'ERROR', output: 'exit 1' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 2), tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] }),
    JSON.stringify({ step_index: 3, type: 'TOOL_RESULT', created_at: isoAt(base, 3), tool_name: 'run_command', status: 'ERROR', output: 'exit 1' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 4), tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run fix' } }] }),
    JSON.stringify({ step_index: 5, type: 'TOOL_RESULT', created_at: isoAt(base, 5), tool_name: 'run_command', status: 'OK', output: 'ok' }),
    // Spiral 2: 2 failures left unresolved at EOF -> resolvedAfter: false
    JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 10), tool_calls: [{ name: 'edit_file', args: { Path: '/work/a.mjs' } }] }),
    JSON.stringify({ step_index: 7, type: 'TOOL_RESULT', created_at: isoAt(base, 11), tool_name: 'edit_file', status: 'ERROR', output: 'target not found' }),
    JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', created_at: isoAt(base, 12), tool_calls: [{ name: 'edit_file', args: { Path: '/work/a.mjs' } }] }),
    JSON.stringify({ step_index: 9, type: 'TOOL_RESULT', created_at: isoAt(base, 13), tool_name: 'edit_file', status: 'ERROR', output: 'target not found' }),
  ]
  const report = await analyzeTrajectoryStream(streamFromLines(rows), { retrySpiralThreshold: 2 })
  assert.equal(report.retrySpirals.count, 2)
  assert.equal(report.retrySpirals.unresolvedCount, 1)
  assert.equal(report.retrySpirals.items[0].resolvedAfter, true)
  assert.equal(report.retrySpirals.items[1].resolvedAfter, false)
})
