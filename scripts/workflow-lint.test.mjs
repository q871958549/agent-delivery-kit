import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  LIGHTWEIGHT_MODELS,
  lintWorkflowPaths,
  lintWorkflowSource,
  RULES,
  VALID_WORKSPACES,
} from './workflow-lint.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.join(__dirname, 'workflow-lint.mjs')

function makeTempDir(prefix = 'workflow-lint-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function ruleIds(report) {
  return report.findings.map((f) => f.ruleId)
}

function hasRule(report, id) {
  return report.findings.some((f) => f.ruleId === id)
}

test('导出常量与规则表完整覆盖 WF001~WF008', () => {
  assert.deepEqual(VALID_WORKSPACES, ['inherit', 'branch', 'share'])
  assert.deepEqual(LIGHTWEIGHT_MODELS, ['flash_lite', 'flash'])
  for (let i = 1; i <= 8; i += 1) {
    const id = `WF00${i}`
    assert.equal(RULES[id].id, id)
    assert.ok(['error', 'warn', 'info'].includes(RULES[id].severity))
  }
})

test('WF001: 顶层 await 正例通过，语法错误反例被捕获', () => {
  const valid = `
import json
result = await agent("Summarize repo", schema={"type": "string"})
async def helper(item):
    return await agent(f"Check {item}", {"type": "string"})
log(json.dumps(result))
`
  const okReport = lintWorkflowSource(valid, 'ok.py')
  assert.equal(okReport.engine, 'python-ast')
  assert.equal(okReport.syntaxOk, true)
  assert.equal(okReport.ok, true)
  assert.deepEqual(okReport.findings, [])

  const badCases = [
    'await\n',
    'def sync_fn(x):\n    return await agent(x, {"type": "string"})\n',
    'res = await parallel(items, lambda x: await agent(x, {"type": "string"}, model="flash"))\n',
    'return await agent("oops", {"type": "string"})\n',
    'x = await agent("unclosed", {"type": "string"}\n',
  ]
  for (const src of badCases) {
    const r = lintWorkflowSource(src, 'bad.py')
    assert.equal(r.engine, 'python-ast')
    assert.equal(r.syntaxOk, false, `应判定语法失败: ${src}`)
    assert.equal(r.ok, false)
    assert.ok(hasRule(r, 'WF001'), `应命中 WF001: ${src}`)
    assert.equal(r.findings[0].severity, 'error')
  }
})

test('WF002: 相对/本地导入报错，标准库与已安装库放行', () => {
  const valid = `
import json
from pathlib import Path
from installed_workflow_lib import run_check
out = await agent(str(Path(".")), schema={"type": "string"})
log(json.dumps(out), run_check)
`
  const okReport = lintWorkflowSource(valid, 'ok_import.py')
  assert.equal(hasRule(okReport, 'WF002'), false)
  assert.equal(okReport.ok, true)

  const badCases = [
    'from . import helper\n',
    'from .utils import parse\n',
    'from ..shared.tools import run\n',
    'async def f():\n    from .local_mod import x\n    return x\n',
  ]
  for (const src of badCases) {
    const r = lintWorkflowSource(src, 'bad_import.py')
    assert.ok(hasRule(r, 'WF002'), `应命中 WF002: ${src}`)
    assert.equal(r.ok, false)
    assert.equal(r.findings.find((f) => f.ruleId === 'WF002').severity, 'error')
  }
})

test('WF003: 校验 agent() 必填 schema 及持久句柄例外语义', () => {
  const valid = `
r1 = await agent("One-shot positional", {"type": "string"})
r2 = await agent("One-shot keyword", schema={"type": "boolean"})

reviewer = agent("You review code.", role="Reviewer")
bugs = await reviewer("List bugs", {"type": "array", "items": {"type": "string"}})
ok = await reviewer(f"Recheck {bugs}", schema={"type": "boolean"})
del reviewer

typed_reviewer = agent("Standing prompt", schema={"type": "string"})
t1 = await typed_reviewer("Turn 1")
t2 = await typed_reviewer("Turn 2")

dynamic_cfg = {"prompt": "hi", "schema": {"type": "string"}}
r3 = await agent(**dynamic_cfg)
log(r1, r2, ok, t1, t2, r3)
`
  const okReport = lintWorkflowSource(valid, 'ok_schema.py')
  assert.equal(hasRule(okReport, 'WF003'), false)
  assert.deepEqual(okReport.findings, [])

  const badMissing = lintWorkflowSource('res = await agent("Missing schema")\nlog(res)\n', 'missing.py')
  assert.ok(hasRule(badMissing, 'WF003'))
  assert.equal(badMissing.ok, false)

  const badNone = lintWorkflowSource('res = await agent("Explicit None", None)\nlog(res)\n', 'none_pos.py')
  assert.ok(hasRule(badNone, 'WF003'))

  const badKwNone = lintWorkflowSource('res = await agent("Kw None", schema=None)\nlog(res)\n', 'none_kw.py')
  assert.ok(hasRule(badKwNone, 'WF003'))

  const badHandleTurn = `
reviewer = agent("You review.")
b1 = await reviewer("Turn 1", {"type": "string"})
b2 = await reviewer("Turn 2 missing schema")
log(b1, b2)
`
  const badHandleReport = lintWorkflowSource(badHandleTurn, 'handle_missing.py')
  const wf003 = badHandleReport.findings.filter((f) => f.ruleId === 'WF003')
  assert.equal(wf003.length, 1)
  assert.equal(wf003[0].line, 4)

  const badAwaitedHandle = `
a = agent("No schema direct await")
res = await a
log(res)
`
  assert.ok(hasRule(lintWorkflowSource(badAwaitedHandle, 'awaited_no_schema.py'), 'WF003'))
})

test('WF004: 同一持久变量混用 await var 与 var(...) 报错，合法重复用法放行', () => {
  const valid = `
single = agent("Once", {"type": "string"})
r1 = await single
r2 = await single
log(r1, r2, single.conversation_id)

chat = agent("Multi-turn")
c1 = await chat("Turn 1", {"type": "string"})
c2 = await chat("Turn 2", {"type": "string"})
log(c1, c2)

# 变量被重新绑定为新代理实例，不冲突。
reuse = agent("First", {"type": "string"})
x1 = await reuse
reuse = agent("Second")
x2 = await reuse("Follow up", {"type": "string"})
log(x1, x2)
`
  const okReport = lintWorkflowSource(valid, 'ok_wf004.py')
  assert.equal(hasRule(okReport, 'WF004'), false)
  assert.deepEqual(okReport.findings, [])

  const badAwaitThenCall = `
a = agent("Mixed", {"type": "string"})
r1 = await a
r2 = await a("Another turn")
log(r1, r2)
`
  const bad1 = lintWorkflowSource(badAwaitThenCall, 'mixed1.py')
  assert.ok(hasRule(bad1, 'WF004'))
  assert.equal(bad1.ok, false)

  const badCallThenAwait = `
a = agent("Mixed", {"type": "string"})
r1 = await a("Turn 1")
r2 = await a
log(r1, r2)
`
  assert.ok(hasRule(lintWorkflowSource(badCallThenAwait, 'mixed2.py'), 'WF004'))

  const badParallelCallAndAwait = `
a = agent("Mixed", {"type": "string"})
res = await parallel(["x"], lambda item: a(item))
same = await a
log(res, same)
`
  assert.ok(hasRule(lintWorkflowSource(badParallelCallAndAwait, 'mixed3.py'), 'WF004'))
})

test('WF005: workspace 非法字面量报错，合法枚举与动态变量放行', () => {
  const valid = `
ws_var = "branch"
r1 = await agent("a", {"type": "string"}, workspace="inherit")
r2 = await agent("b", {"type": "string"}, workspace="branch")
r3 = await agent("c", {"type": "string"}, workspace="share")
r4 = await agent("d", {"type": "string"}, "Role", "self", "branch")
r5 = await agent("e", {"type": "string"}, workspace=ws_var)
log(r1, r2, r3, r4, r5)
`
  const okReport = lintWorkflowSource(valid, 'ok_ws.py')
  assert.equal(hasRule(okReport, 'WF005'), false)
  assert.deepEqual(okReport.findings, [])

  const badCases = [
    'log(await agent("a", {"type": "string"}, workspace="clone"))\n',
    'log(await agent("a", {"type": "string"}, workspace=""))\n',
    'log(await agent("a", {"type": "string"}, workspace=None))\n',
    'log(await agent("a", {"type": "string"}, workspace=True))\n',
    'log(await agent("a", {"type": "string"}, workspace=123))\n',
    'log(await agent("a", {"type": "string"}, "R", "self", "isolated"))\n',
  ]
  for (const src of badCases) {
    const r = lintWorkflowSource(src, 'bad_ws.py')
    assert.ok(hasRule(r, 'WF005'), `应命中 WF005: ${src}`)
    assert.equal(r.ok, false)
  }
})

test('WF006: 捕获未运行的死 agent() / call_tool()，不误报已消费用例', () => {
  const valid = `
r1 = await agent("Run now", {"type": "string"})
r2 = await call_tool("read_file", Path="README.md")
r3 = await parallel(["a", "b"], lambda x: agent(x, {"type": "string"}, model="flash"))
r4 = await pipeline(["a"], lambda x: agent(x, {"type": "string"}))
def make_agent(x):
    return agent(x, {"type": "string"}, model="flash")
r5 = await parallel(["a"], make_agent)
handle = agent("Keep context")
r6 = await handle("Hi", {"type": "string"})
log(r1, r2, r3, r4, r5, r6)
`
  const okReport = lintWorkflowSource(valid, 'ok_wf006.py')
  assert.equal(hasRule(okReport, 'WF006'), false)
  assert.deepEqual(okReport.findings, [])

  const badCases = [
    'agent("Forgotten await", {"type": "string"})\n',
    'call_tool("read_file", Path="README.md")\n',
    'dead = agent("Never run", {"type": "string"})\nlog(dead)\n',
    'dead_tool = call_tool("run_command", CommandLine="ls")\nprint(dead_tool)\n',
    'reviewer = agent("H")\nreviewer("Lazy turn not awaited", {"type": "string"})\n',
    'a = agent("Only inspected", {"type": "string"})\nlog(a.conversation_id)\ndel a\n',
  ]
  for (const src of badCases) {
    const r = lintWorkflowSource(src, 'bad_wf006.py')
    assert.ok(hasRule(r, 'WF006'), `应命中 WF006: ${src}`)
    assert.equal(r.ok, true, 'WF006 为 warn，非 strict 模式应保持 ok=true')
    assert.equal(r.findings.find((f) => f.ruleId === 'WF006').severity, 'warn')
  }
})

test('WF007: 捕获脚本与提示词中的 ask_question，忽略注释/否定说明/trajectory 过滤', () => {
  const valid = `
# Never call ask_question inside a workflow.
steps = await trajectory(tools=["ask_question"], last=5)
out = await agent("Do not call ask_question; finish directly.", {"type": "string"})
log(steps, out)
`
  const okReport = lintWorkflowSource(valid, 'ok_wf007.py')
  assert.equal(hasRule(okReport, 'WF007'), false)
  assert.deepEqual(okReport.findings, [])

  const badDirect = lintWorkflowSource('ask_question(questions=[])\n', 'bad_direct.py')
  assert.ok(hasRule(badDirect, 'WF007'))

  const badCallTool = lintWorkflowSource('await call_tool("ask_question", questions=[])\n', 'bad_tool.py')
  const wf007Tool = badCallTool.findings.filter((f) => f.ruleId === 'WF007')
  assert.equal(wf007Tool.length, 1, 'call_tool("ask_question") 不应重复报两次')

  const badCallToolKw = lintWorkflowSource('await call_tool(name="ask_question")\n', 'bad_tool_kw.py')
  assert.ok(hasRule(badCallToolKw, 'WF007'))

  const badPrompt = lintWorkflowSource('await agent("Please use ask_question to confirm", {"type": "string"})\n', 'bad_prompt.py')
  assert.ok(hasRule(badPrompt, 'WF007'))

  const badFString = lintWorkflowSource('x = 1\nawait agent(f"Step {x}: call ask_question now", {"type": "string"})\n', 'bad_fstr.py')
  assert.ok(hasRule(badFString, 'WF007'))
})

test('WF008: parallel 扇出未显式指定轻量 model 时预警，合法轻量模型与 items 参数放行', () => {
  const valid = `
tier = "flash"
files = await agent("Discover files", {"type": "array", "items": {"type": "string"}})
r1 = await parallel(files, lambda f: agent(f, {"type": "string"}, model="flash"))
r2 = await parallel(files, lambda f: agent(f, {"type": "string"}, model="flash_lite"))
r3 = await parallel(files, lambda f: agent(f, {"type": "string"}, "Role", "self", "inherit", "flash"))
r4 = await parallel(files, lambda f: agent(f, {"type": "string"}, model=tier))
r5 = await parallel(await agent("Inline list", {"type": "array"}), lambda f: agent(f, {"type": "string"}, model="flash"))
log(r1, r2, r3, r4, r5)
`
  const okReport = lintWorkflowSource(valid, 'ok_wf008.py')
  assert.equal(hasRule(okReport, 'WF008'), false)
  assert.deepEqual(okReport.findings, [])

  const badOmitted = `
files = ["a.py", "b.py"]
res = await parallel(files, lambda f: agent(f, {"type": "string"}))
log(res)
`
  assert.ok(hasRule(lintWorkflowSource(badOmitted, 'wf008_omit.py'), 'WF008'))

  const badInherit = `
res = await parallel(["a"], lambda f: agent(f, {"type": "string"}, model="inherit"))
log(res)
`
  assert.ok(hasRule(lintWorkflowSource(badInherit, 'wf008_inherit.py'), 'WF008'))

  const badPro = `
res = await parallel(["a"], lambda f: agent(f, {"type": "string"}, model="pro"))
log(res)
`
  assert.ok(hasRule(lintWorkflowSource(badPro, 'wf008_pro.py'), 'WF008'))

  const badHelper = `
async def worker(f):
    return await agent(f, {"type": "string"})
res = await parallel(["a", "b"], worker)
log(res)
`
  assert.ok(hasRule(lintWorkflowSource(badHelper, 'wf008_helper.py'), 'WF008'))
})

test('官方文档 SKILL.md 典型示例零 error，且精准仅提示扇出 WF008', () => {
  const persistentReviewerExample = `
reviewer = agent("You review Go code for correctness.", role="Reviewer")
bugs = await reviewer("List the bugs in foo.go.", {"type": "array", "items": {"type": "string"}})
fixes = await parallel(bugs, lambda b: agent(f"Fix: {b}", {"type": "string"}))
ok = await reviewer(f"Fixes made: {fixes}. Are all your bugs fixed?", {"type": "boolean"})
del reviewer
`
  const report = lintWorkflowSource(persistentReviewerExample, 'skill_example.py')
  assert.equal(report.ok, true)
  assert.deepEqual(ruleIds(report), ['WF008'])
})

test('词法回退模式 (forceFallback 与无 python3 PATH) 完整覆盖 WF001~WF008', () => {
  const cases = [
    ['WF001', 'def sync_f():\n    return await agent("x", {"type": "string"})\n'],
    ['WF002', 'from .helper import run\n'],
    ['WF003', 'x = await agent("missing schema")\nlog(x)\n'],
    ['WF004', 'a = agent("p", {"type": "string"})\nawait a\nawait a("t")\n'],
    ['WF005', 'log(await agent("p", {"type": "string"}, workspace="invalid_ws"))\n'],
    ['WF006', 'dead = agent("p", {"type": "string"})\nlog(dead)\n'],
    ['WF007', 'await call_tool("ask_question", questions=[])\n'],
    ['WF008', 'log(await parallel(items, lambda x: agent(x, {"type": "string"})))\n'],
  ]
  for (const [expected, src] of cases) {
    const r = lintWorkflowSource(src, `${expected}.py`, { forceFallback: true })
    assert.equal(r.engine, 'lexical-fallback')
    assert.ok(hasRule(r, expected), `词法回退应命中 ${expected}，实际: ${JSON.stringify(r.findings)}`)
  }

  // 真实空 PATH 触发无 python3 自动回退
  const dir = makeTempDir()
  try {
    const target = path.join(dir, 'wf.py')
    writeFileSync(target, 'from .local import x\n', 'utf8')
    const cli = spawnSync(process.execPath, [CLI_PATH, '--json', target], {
      env: { PATH: '' },
      encoding: 'utf8',
    })
    assert.equal(cli.status, 1)
    const parsed = JSON.parse(cli.stdout)
    assert.equal(parsed.engine, 'lexical-fallback')
    assert.ok(parsed.findings.some((f) => f.ruleId === 'WF002'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lintWorkflowPaths 与 CLI --json / --strict 正确处理目录扫描、退出码与缺失路径', () => {
  const dir = makeTempDir()
  try {
    const sub = path.join(dir, 'workflows')
    const cache = path.join(sub, '__pycache__')
    mkdirSync(cache, { recursive: true })
    writeFileSync(
      path.join(sub, 'clean.py'),
      'res = await parallel(["a"], lambda x: agent(x, {"type": "string"}, model="flash"))\nlog(res)\n',
      'utf8',
    )
    writeFileSync(
      path.join(sub, 'warn_only.py'),
      'res = await parallel(["a"], lambda x: agent(x, {"type": "string"}))\nlog(res)\n',
      'utf8',
    )
    // 噪声目录中的 .py 必须被跳过
    writeFileSync(path.join(cache, 'ignored.py'), 'from .bad import nope\n', 'utf8')

    const nonStrict = lintWorkflowPaths([sub])
    assert.equal(nonStrict.counts.files, 2)
    assert.equal(nonStrict.counts.error, 0)
    assert.equal(nonStrict.counts.warn, 1)
    assert.equal(nonStrict.ok, true)
    assert.equal(nonStrict.exitCode, 0)

    const strict = lintWorkflowPaths([sub], { strict: true })
    assert.equal(strict.ok, false)
    assert.equal(strict.exitCode, 1)

    const cliWarnPass = spawnSync(process.execPath, [CLI_PATH, '--json', path.join(sub, 'warn_only.py')], {
      encoding: 'utf8',
    })
    assert.equal(cliWarnPass.status, 0)
    assert.equal(JSON.parse(cliWarnPass.stdout).ok, true)

    const cliStrictFail = spawnSync(process.execPath, [CLI_PATH, '--strict', '--json', path.join(sub, 'warn_only.py')], {
      encoding: 'utf8',
    })
    assert.equal(cliStrictFail.status, 1)
    assert.equal(JSON.parse(cliStrictFail.stdout).ok, false)

    const cliMissing = spawnSync(process.execPath, [CLI_PATH, '--json', path.join(dir, 'does-not-exist.py')], {
      encoding: 'utf8',
    })
    assert.equal(cliMissing.status, 1)
    assert.equal(JSON.parse(cliMissing.stdout).missing.length, 1)

    const cliBadArgs = spawnSync(process.execPath, [CLI_PATH], { encoding: 'utf8' })
    assert.equal(cliBadArgs.status, 2)

    const cliHuman = spawnSync(process.execPath, [CLI_PATH, path.join(sub, 'warn_only.py')], { encoding: 'utf8' })
    assert.equal(cliHuman.status, 0)
    assert.match(cliHuman.stdout, /WF008/)
    assert.match(cliHuman.stdout, /workflow-lint: PASS/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('红队回归：深层嵌套表达式不触发 RecursionError、大文件限流、悬空非 .py 符号链接忽略与否定冠词放行', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wf-lint-rt-'))
  try {
    // Deep add + lambda + ifexp must not silently fall back or mask WF008
    const maskSrc = [
      `x = ${'1+'.repeat(2000)}1`,
      'async def w(i):',
      '    return await agent(i, {"type": "object"})',
      'await parallel(items=[1], fn=w)',
    ].join('\n')
    const maskReport = lintWorkflowSource(maskSrc, 'mask.py')
    assert.equal(maskReport.engine, 'python-ast')
    assert.ok(maskReport.findings.some((f) => f.ruleId === 'WF008'))

    const lamSrc = `f = ${'lambda a: '.repeat(1200)}a\n`
    assert.equal(lintWorkflowSource(lamSrc, 'lam.py').engine, 'python-ast')

    const ifSrc = `v = ${'1 if True else '.repeat(1200)}0\n`
    assert.equal(lintWorkflowSource(ifSrc, 'if.py').engine, 'python-ast')

    // Large file with 50k violations caps cleanly without ENOBUFS or timeout
    const hugeFile = path.join(dir, 'huge.py')
    writeFileSync(hugeFile, 'agent("p")\n'.repeat(50000), 'utf8')
    const hugeRes = spawnSync(process.execPath, [CLI_PATH, '--json', hugeFile], { encoding: 'utf8', timeout: 15000 })
    assert.ok(hugeRes.stdout.trim().startsWith('{'), hugeRes.stderr)
    const hugeJson = JSON.parse(hugeRes.stdout)
    assert.equal(hugeJson.engine, 'python-ast')
    assert.ok(hugeJson.findings.length <= 505)

    // Lexical fallback scales linearly on 20k lines
    const lexSrc = 'agent("p")\n'.repeat(20000)
    const t0 = Date.now()
    const lexRes = lintWorkflowSource(lexSrc, 'lex.py', { forceFallback: true })
    assert.equal(lexRes.engine, 'lexical-fallback')
    assert.ok(Date.now() - t0 < 5000, 'lexical fallback should finish quickly')

    // Dangling non-.py symlink ignored in directory scan
    const wfDir = path.join(dir, 'wf-dangling')
    mkdirSync(wfDir, { recursive: true })
    writeFileSync(path.join(wfDir, 'ok.py'), 'x = 1\n', 'utf8')
    symlinkSync(path.join(dir, 'does-not-exist'), path.join(wfDir, 'README.md'))
    const dangleReport = lintWorkflowPaths([wfDir])
    assert.equal(dangleReport.ok, true)
    assert.equal(dangleReport.missing.length, 0)

    // Unrelated determiner before ask_question is treated as negated
    const negRes = lintWorkflowSource('PROMPT = "Do not invoke the ask_question tool"\n', 'fp.py')
    assert.equal(negRes.findings.some((f) => f.ruleId === 'WF007'), false)

    // Unreadable subdirectory populates missing without crashing --json (non-root only)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const locked = path.join(wfDir, 'locked')
      mkdirSync(locked)
      chmodSync(locked, 0o000)
      try {
        const lockedReport = lintWorkflowPaths([wfDir])
        assert.ok(lockedReport.missing.some((m) => m.path === locked))
      } finally {
        chmodSync(locked, 0o755)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
