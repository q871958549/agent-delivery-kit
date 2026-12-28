#!/usr/bin/env node
// 零第三方依赖的 Antigravity run_workflow Python 脚本静态反模式诊断器。
// 优先使用 python3 ast.PyCF_ALLOW_TOP_LEVEL_AWAIT 精确解析 AST；若环境无 python3 则回退至词法扫描。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const VALID_WORKSPACES = Object.freeze(['inherit', 'branch', 'share'])
export const LIGHTWEIGHT_MODELS = Object.freeze(['flash_lite', 'flash'])

export const RULES = Object.freeze({
  WF001: Object.freeze({
    id: 'WF001',
    severity: 'error',
    title: 'Syntax error with top-level await',
  }),
  WF002: Object.freeze({
    id: 'WF002',
    severity: 'error',
    title: 'Relative or local module import is forbidden',
  }),
  WF003: Object.freeze({
    id: 'WF003',
    severity: 'error',
    title: 'agent() call missing required schema',
  }),
  WF004: Object.freeze({
    id: 'WF004',
    severity: 'error',
    title: 'Persistent agent variable is both awaited and called',
  }),
  WF005: Object.freeze({
    id: 'WF005',
    severity: 'error',
    title: 'Invalid workspace literal',
  }),
  WF006: Object.freeze({
    id: 'WF006',
    severity: 'warn',
    title: 'Unused agent() or call_tool() promise never runs',
  }),
  WF007: Object.freeze({
    id: 'WF007',
    severity: 'warn',
    title: 'ask_question cannot be used inside a workflow',
  }),
  WF008: Object.freeze({
    id: 'WF008',
    severity: 'warn',
    title: 'agent() inside parallel() omits a lightweight model tier',
  }),
})

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.worktrees',
  'dist',
  'build',
])

const NON_CONSUMING_CALLS = new Set(['log', 'print', 'repr', 'str', 'type', 'id', 'len'])
const NEGATION_BEFORE_ASK_RE = /(?:do\s+not|don['’]t|never|avoid|forbid|must\s+not|cannot|can['’]t|禁止|不要|严禁|勿|不可|不能)\s+(?:ever\s+)?(?:(?:call|use|invoke|run|调用|使用)\s+)?(?:(?:the|a|an|this|that|any)\s+)?$/i
const ASK_QUESTION_WORD_RE = /\bask_question\b/g
const MAX_FINDINGS_PER_FILE = 500
const MAX_LEXICAL_PAREN_DEPTH = 200

// Python 3.8+ AST probe: reads source UTF-8 bytes from stdin, writes JSON report to stdout.
const PYTHON_AST_PROBE = String.raw`
import ast
import json
import re
import sys

VALID_WORKSPACES = {"inherit", "branch", "share"}
LIGHTWEIGHT_MODELS = {"flash_lite", "flash"}
NON_CONSUMING = {"log", "print", "repr", "str", "type", "id", "len"}
MAX_FINDINGS = 500
NEGATION_RE = re.compile(
    r"(?:do\s+not|don['’]t|never|avoid|forbid|must\s+not|cannot|can['’]t|禁止|不要|严禁|勿|不可|不能)"
    r"\s+(?:ever\s+)?(?:(?:call|use|invoke|run|调用|使用)\s+)?(?:(?:the|a|an|this|that|any)\s+)?$",
    re.IGNORECASE,
)
ASK_RE = re.compile(r"\bask_question\b")

def pos(node):
    return (getattr(node, "lineno", 1) or 1, (getattr(node, "col_offset", 0) or 0) + 1)

def callee_name(node):
    func = node.func
    if isinstance(func, ast.Name):
        return func.id
    return None

def eval_const_str(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        parts = []
        for v in node.values:
            if isinstance(v, ast.Constant) and isinstance(v.value, str):
                parts.append(v.value)
            else:
                return None
        return "".join(parts)
    return None

def has_dynamic_unpack(call):
    return any(isinstance(a, ast.Starred) for a in call.args) or any(kw.arg is None for kw in call.keywords)

def get_arg(call, index, kw_name):
    for kw in call.keywords:
        if kw.arg == kw_name:
            return kw.value
    if len(call.args) > index and not any(isinstance(a, ast.Starred) for a in call.args[: index + 1]):
        return call.args[index]
    return None

def is_none_literal(node):
    return isinstance(node, ast.Constant) and node.value is None

def check_has_schema(call):
    if has_dynamic_unpack(call):
        return True
    schema_node = get_arg(call, 1, "schema")
    if schema_node is None:
        return False
    return not is_none_literal(schema_node)

def check_workspace(call, emit):
    ws_node = get_arg(call, 4, "workspace")
    if ws_node is None:
        return
    if isinstance(ws_node, ast.Constant):
        val = ws_node.value
        if not (type(val) is str and val in VALID_WORKSPACES):
            line, col = pos(ws_node)
            emit(
                "WF005",
                "error",
                f"workspace 参数传入了非法字面量 {val!r}，仅允许 'inherit'、'branch'、'share'",
                line,
                col,
            )
        return
    joined = eval_const_str(ws_node)
    if joined is not None and joined not in VALID_WORKSPACES:
        line, col = pos(ws_node)
        emit(
            "WF005",
            "error",
            f"workspace 参数传入了非法字面量 {joined!r}，仅允许 'inherit'、'branch'、'share'",
            line,
            col,
        )

def check_lightweight_model(call, emit):
    if has_dynamic_unpack(call):
        return
    model_node = get_arg(call, 5, "model")
    line, col = pos(call)
    if model_node is None:
        emit(
            "WF008",
            "warn",
            "parallel() 扇出内的 agent() 未显式指定轻量 model（建议 'flash' 或 'flash_lite'），避免继承父模型放大配额消耗",
            line,
            col,
        )
        return
    if isinstance(model_node, ast.Constant):
        val = model_node.value
        if not (type(val) is str and val in LIGHTWEIGHT_MODELS):
            emit(
                "WF008",
                "warn",
                f"parallel() 扇出内的 agent() 使用了非轻量 model={val!r}（建议 'flash' 或 'flash_lite'）",
                line,
                col,
            )
        return
    joined = eval_const_str(model_node)
    if joined is not None and joined not in LIGHTWEIGHT_MODELS:
        emit(
            "WF008",
            "warn",
            f"parallel() 扇出内的 agent() 使用了非轻量 model={joined!r}（建议 'flash' 或 'flash_lite'）",
            line,
            col,
        )

def has_non_negated_ask_question(text):
    for m in ASK_RE.finditer(text):
        prefix = text[max(0, m.start() - 48) : m.start()]
        if not NEGATION_RE.search(prefix):
            return True
    return False

def analyze(source, filename):
    if not hasattr(ast, "PyCF_ALLOW_TOP_LEVEL_AWAIT"):
        sys.exit(3)

    findings = []
    dropped_findings = 0

    def emit(rule_id, severity, message, line, col):
        nonlocal dropped_findings
        if len(findings) >= MAX_FINDINGS:
            dropped_findings += 1
            return
        findings.append(
            {
                "ruleId": rule_id,
                "severity": severity,
                "message": message,
                "line": max(1, int(line)),
                "column": max(1, int(col)),
            }
        )

    def finalize_result(syntax_ok):
        if dropped_findings > 0:
            findings.append(
                {
                    "ruleId": "WF000",
                    "severity": "info",
                    "message": f"单文件诊断已达上限 {MAX_FINDINGS} 条，已省略后续 {dropped_findings} 条诊断以避免输出溢出",
                    "line": 1,
                    "column": 1,
                }
            )
        return {
            "syntaxOk": syntax_ok,
            "findings": findings,
            "truncated": dropped_findings > 0,
            "droppedCount": dropped_findings,
        }

    try:
        tree = compile(
            source,
            filename,
            "exec",
            flags=ast.PyCF_ONLY_AST | ast.PyCF_ALLOW_TOP_LEVEL_AWAIT,
        )
        # Second pass without PyCF_ONLY_AST catches semantic syntax errors such as
        # await inside sync def/lambda or return at module top level (no execution).
        compile(
            tree,
            filename,
            "exec",
            flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT,
        )
    except (SyntaxError, ValueError) as exc:
        line = getattr(exc, "lineno", None) or 1
        col = getattr(exc, "offset", None) or 1
        msg = getattr(exc, "msg", None) or str(exc)
        emit("WF001", "error", f"语法错误（启用顶层 await 模式解析失败）：{msg}", line, col)
        return finalize_result(False)
    except RecursionError as exc:
        emit("WF001", "error", f"AST 编译递归超限（{exc}），请拆分过深的嵌套表达式", 1, 1)
        return finalize_result(False)

    # Single-pass AST walk collecting WF002 imports, parallel calls, WF005/WF007 calls, and string nodes.
    func_defs = {}
    parallel_fn_args = []
    skip_ask_str_ids = set()
    str_nodes = []

    def mark_str_nodes(root):
        if root is None:
            return
        stack = [root]
        while stack:
            sub = stack.pop()
            if isinstance(sub, (ast.Constant, ast.JoinedStr)):
                skip_ask_str_ids.add(id(sub))
            for child in ast.iter_child_nodes(sub):
                stack.append(child)

    def walk_iterative(root):
        stack = [root]
        while stack:
            cur = stack.pop()
            yield cur
            children = list(ast.iter_child_nodes(cur))
            if children:
                stack.extend(reversed(children))

    try:
        for node in walk_iterative(tree):
            if isinstance(node, ast.ImportFrom) and (node.level or 0) > 0:
                line, col = pos(node)
                target = "." * node.level + (node.module or "")
                emit(
                    "WF002",
                    "error",
                    f"禁止相对或本地模块导入 'from {target} import ...'（run_workflow 不支持导入本地模块）",
                    line,
                    col,
                )
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                func_defs.setdefault(node.name, []).append(node)
            elif isinstance(node, ast.Call):
                cname = callee_name(node)
                if cname == "parallel":
                    parallel_fn_args.append(get_arg(node, 1, "fn"))
                elif cname == "agent":
                    check_workspace(node, emit)
                elif cname == "trajectory":
                    tools_kw = get_arg(node, 2, "tools")
                    mark_str_nodes(tools_kw)
                elif cname == "ask_question":
                    line, col = pos(node)
                    emit(
                        "WF007",
                        "warn",
                        "检测到调用 ask_question()：工作流内无法向用户提问，需要审批的操作会被直接拒绝",
                        line,
                        col,
                    )
                elif isinstance(node.func, ast.Attribute) and node.func.attr == "ask_question":
                    line, col = pos(node)
                    emit(
                        "WF007",
                        "warn",
                        "检测到调用 ask_question()：工作流内无法向用户提问，需要审批的操作会被直接拒绝",
                        line,
                        col,
                    )
                elif cname == "call_tool":
                    tname_node = get_arg(node, 0, "name")
                    tname = eval_const_str(tname_node) if tname_node is not None else None
                    if tname == "ask_question":
                        line, col = pos(node)
                        emit(
                            "WF007",
                            "warn",
                            "检测到 call_tool('ask_question')：工作流内无法向用户提问，需要审批的操作会被直接拒绝",
                            line,
                            col,
                        )
                        mark_str_nodes(tname_node)
            elif isinstance(node, ast.JoinedStr):
                str_nodes.append(node)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str):
                str_nodes.append(node)

        # Track bindings for WF003, WF004, WF006
        bindings = {}
        next_bid = 1

        def new_binding(kind, call_node, var_name):
            nonlocal next_bid
            bid = next_bid
            next_bid += 1
            line, col = pos(call_node)
            bindings[bid] = {
                "id": bid,
                "kind": kind,  # "agent" | "call_tool"
                "name": var_name,
                "line": line,
                "col": col,
                "has_schema": check_has_schema(call_node) if kind == "agent" else True,
                "direct_awaits": [],
                "calls": [],  # list of (line, col, has_schema)
                "consumed": False,
            }
            return bid

        anon_agents = []
        anon_dead = []

        def resolve_binding(scopes, name):
            for scope in reversed(scopes):
                if name in scope:
                    return scope[name]
            return None

        # WF008: collect agent() calls inside parallel(..., fn) iteratively
        wf008_seen = set()
        visited_parallel_funcs = set()
        parallel_stack = [arg for arg in parallel_fn_args if arg is not None]
        while parallel_stack:
            pnode = parallel_stack.pop()
            if isinstance(pnode, ast.Name):
                for fn_node in func_defs.get(pnode.id, []):
                    fid = id(fn_node)
                    if fid in visited_parallel_funcs:
                        continue
                    visited_parallel_funcs.add(fid)
                    parallel_stack.append(fn_node)
                continue
            for sub in walk_iterative(pnode):
                if isinstance(sub, ast.Call):
                    cname = callee_name(sub)
                    if cname == "agent":
                        key = pos(sub)
                        if key not in wf008_seen:
                            wf008_seen.add(key)
                            check_lightweight_model(sub, emit)
                    elif cname == "parallel":
                        fn_arg = get_arg(sub, 1, "fn")
                        if isinstance(fn_arg, ast.Name):
                            parallel_stack.append(fn_arg)

        # WF007 string literal scan using collected nodes
        for node in str_nodes:
            if id(node) in skip_ask_str_ids:
                continue
            if isinstance(node, ast.JoinedStr):
                parts = []
                for v in node.values:
                    if isinstance(v, ast.Constant) and isinstance(v.value, str):
                        parts.append(v.value)
                        skip_ask_str_ids.add(id(v))
                    else:
                        parts.append(" ")
                combined = "".join(parts)
                if has_non_negated_ask_question(combined):
                    line, col = pos(node)
                    emit(
                        "WF007",
                        "warn",
                        "提示词或字符串中引用了 ask_question：工作流内无法向用户提问",
                        line,
                        col,
                    )
            elif isinstance(node, ast.Constant) and isinstance(node.value, str):
                if has_non_negated_ask_question(node.value):
                    line, col = pos(node)
                    emit(
                        "WF007",
                        "warn",
                        "提示词或字符串中引用了 ask_question：工作流内无法向用户提问",
                        line,
                        col,
                    )

        def mark_targets_shadow(target, scope):
            stack = [target]
            while stack:
                t = stack.pop()
                if isinstance(t, ast.Name):
                    scope[t.id] = None
                elif isinstance(t, (ast.Tuple, ast.List)):
                    stack.extend(t.elts)
                elif isinstance(t, ast.Starred):
                    stack.append(t.value)

        # Iterative scoped flow walk for WF003, WF004, WF006 (safe on arbitrarily deep expressions/blocks)
        work = [("block", tree.body, [{}])]
        while work:
            task = work.pop()
            kind = task[0]

            if kind == "block":
                stmts, scopes = task[1], task[2]
                for stmt in reversed(stmts):
                    work.append(("stmt", stmt, scopes))
                continue

            if kind == "stmt":
                stmt, scopes = task[1], task[2]
                if isinstance(stmt, ast.Assign):
                    if len(stmt.targets) == 1:
                        work.append(("assign", stmt.targets[0], stmt.value, scopes))
                    else:
                        for t in stmt.targets:
                            mark_targets_shadow(t, scopes[-1])
                        work.append(("expr", stmt.value, scopes, True, False, None))
                elif isinstance(stmt, ast.AnnAssign):
                    if stmt.value is not None:
                        work.append(("assign", stmt.target, stmt.value, scopes))
                    else:
                        mark_targets_shadow(stmt.target, scopes[-1])
                elif isinstance(stmt, ast.AugAssign):
                    work.append(("expr", stmt.value, scopes, True, False, None))
                elif isinstance(stmt, ast.Expr):
                    work.append(("expr", stmt.value, scopes, False, False, None))
                elif isinstance(stmt, ast.Return):
                    if stmt.value is not None:
                        work.append(("expr", stmt.value, scopes, True, False, None))
                elif isinstance(stmt, (ast.Yield, ast.YieldFrom)):
                    if stmt.value is not None:
                        work.append(("expr", stmt.value, scopes, True, False, None))
                elif isinstance(stmt, ast.Delete):
                    for t in stmt.targets:
                        if isinstance(t, ast.Name):
                            work.append(("expr", t, scopes, False, False, None))
                elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    scopes[-1][stmt.name] = None
                    fn_scope = {arg.arg: None for arg in stmt.args.posonlyargs + stmt.args.args + stmt.args.kwonlyargs}
                    if stmt.args.vararg:
                        fn_scope[stmt.args.vararg.arg] = None
                    if stmt.args.kwarg:
                        fn_scope[stmt.args.kwarg.arg] = None
                    work.append(("block", stmt.body, scopes + [fn_scope]))
                    for dec in reversed(stmt.decorator_list):
                        work.append(("expr", dec, scopes, True, False, None))
                    for d in reversed(stmt.args.defaults + [d for d in stmt.args.kw_defaults if d is not None]):
                        work.append(("expr", d, scopes, True, False, None))
                elif isinstance(stmt, ast.ClassDef):
                    scopes[-1][stmt.name] = None
                    work.append(("block", stmt.body, scopes + [{}]))
                    for base in reversed(stmt.bases):
                        work.append(("expr", base, scopes, True, False, None))
                    for dec in reversed(stmt.decorator_list):
                        work.append(("expr", dec, scopes, True, False, None))
                elif isinstance(stmt, ast.If):
                    work.append(("block", stmt.orelse, scopes))
                    work.append(("block", stmt.body, scopes))
                    work.append(("expr", stmt.test, scopes, False, False, None))
                elif isinstance(stmt, (ast.For, ast.AsyncFor)):
                    mark_targets_shadow(stmt.target, scopes[-1])
                    work.append(("block", stmt.orelse, scopes))
                    work.append(("block", stmt.body, scopes))
                    work.append(("expr", stmt.iter, scopes, False, False, None))
                elif isinstance(stmt, ast.While):
                    work.append(("block", stmt.orelse, scopes))
                    work.append(("block", stmt.body, scopes))
                    work.append(("expr", stmt.test, scopes, False, False, None))
                elif isinstance(stmt, (ast.With, ast.AsyncWith)):
                    work.append(("block", stmt.body, scopes))
                    for item in reversed(stmt.items):
                        if item.optional_vars is not None:
                            mark_targets_shadow(item.optional_vars, scopes[-1])
                        work.append(("expr", item.context_expr, scopes, True, False, None))
                elif isinstance(stmt, ast.Try) or (hasattr(ast, "TryStar") and isinstance(stmt, ast.TryStar)):
                    work.append(("block", stmt.finalbody, scopes))
                    work.append(("block", stmt.orelse, scopes))
                    for h in reversed(stmt.handlers):
                        if h.name:
                            scopes[-1][h.name] = None
                        work.append(("block", h.body, scopes))
                    work.append(("block", stmt.body, scopes))
                elif isinstance(stmt, ast.Raise):
                    if stmt.cause is not None:
                        work.append(("expr", stmt.cause, scopes, True, False, None))
                    if stmt.exc is not None:
                        work.append(("expr", stmt.exc, scopes, True, False, None))
                elif isinstance(stmt, ast.Assert):
                    if stmt.msg is not None:
                        work.append(("expr", stmt.msg, scopes, False, False, None))
                    work.append(("expr", stmt.test, scopes, False, False, None))
                elif hasattr(ast, "Match") and isinstance(stmt, ast.Match):
                    for case in reversed(stmt.cases):
                        work.append(("block", case.body, scopes))
                        if case.guard is not None:
                            work.append(("expr", case.guard, scopes, False, False, None))
                    work.append(("expr", stmt.subject, scopes, False, False, None))
                continue

            if kind == "assign":
                target, value, scopes = task[1], task[2], task[3]
                if isinstance(target, ast.Name):
                    if isinstance(value, ast.Call):
                        cname = callee_name(value)
                        if cname in ("agent", "call_tool"):
                            bid = new_binding(cname, value, target.id)
                            scopes[-1][target.id] = bid
                            for kw in reversed(value.keywords):
                                work.append(("expr", kw.value, scopes, True, False, None))
                            for a in reversed(value.args):
                                work.append(("expr", a, scopes, True, False, None))
                            continue
                    if isinstance(value, ast.Name):
                        bid = resolve_binding(scopes, value.id)
                        scopes[-1][target.id] = bid
                        continue
                    slot = [None]
                    work.append(("set_target", scopes[-1], target.id, slot))
                    work.append(("expr", value, scopes, False, False, slot))
                else:
                    mark_targets_shadow(target, scopes[-1])
                    work.append(("expr", value, scopes, True, False, None))
                continue

            if kind == "set_target":
                scope, var_name, slot = task[1], task[2], task[3]
                scope[var_name] = slot[0]
                continue

            if kind == "set_if_none":
                dst, src = task[1], task[2]
                if dst[0] is None and src[0] is not None:
                    dst[0] = src[0]
                continue

            if kind == "expr":
                node, scopes, consumed, awaited, out_slot = task[1], task[2], task[3], task[4], task[5]
                if node is None:
                    continue

                if isinstance(node, ast.Await):
                    val = node.value
                    if isinstance(val, ast.Name):
                        bid = resolve_binding(scopes, val.id)
                        if bid is not None:
                            b = bindings[bid]
                            b["direct_awaits"].append(pos(node))
                            b["consumed"] = True
                            continue
                    elif isinstance(val, ast.Call):
                        work.append(("expr", val, scopes, True, True, None))
                        continue
                    work.append(("expr", val, scopes, True, True, None))
                    continue

                if isinstance(node, ast.Call):
                    cname = callee_name(node)
                    is_non_consuming = cname in NON_CONSUMING
                    if isinstance(node.func, ast.Name):
                        bid = resolve_binding(scopes, node.func.id)
                        if bid is not None and bindings[bid]["kind"] == "agent":
                            b = bindings[bid]
                            call_line, call_col = pos(node)
                            b["calls"].append((call_line, call_col, check_has_schema(node)))
                            b["consumed"] = True
                            if not consumed and not awaited:
                                anon_dead.append(("agent_handle", call_line, call_col, node.func.id))
                            for kw in reversed(node.keywords):
                                work.append(("expr", kw.value, scopes, True, False, None))
                            for a in reversed(node.args):
                                work.append(("expr", a, scopes, True, False, None))
                            continue
                    if cname == "agent":
                        line, col = pos(node)
                        if not consumed and not awaited:
                            anon_agents.append((line, col, check_has_schema(node)))
                            anon_dead.append(("agent", line, col, "agent()"))
                        elif consumed:
                            anon_agents.append((line, col, check_has_schema(node)))
                        for kw in reversed(node.keywords):
                            work.append(("expr", kw.value, scopes, True, False, None))
                        for a in reversed(node.args):
                            work.append(("expr", a, scopes, True, False, None))
                        continue
                    if cname == "call_tool":
                        if not consumed and not awaited:
                            line, col = pos(node)
                            anon_dead.append(("call_tool", line, col, "call_tool()"))
                        for kw in reversed(node.keywords):
                            work.append(("expr", kw.value, scopes, True, False, None))
                        for a in reversed(node.args):
                            work.append(("expr", a, scopes, True, False, None))
                        continue
                    arg_consumed = not is_non_consuming
                    for kw in reversed(node.keywords):
                        work.append(("expr", kw.value, scopes, arg_consumed, False, None))
                    for a in reversed(node.args):
                        work.append(("expr", a, scopes, arg_consumed, False, None))
                    work.append(("expr", node.func, scopes, False, False, None))
                    continue

                if isinstance(node, ast.Name):
                    bid = resolve_binding(scopes, node.id)
                    if bid is not None and consumed:
                        bindings[bid]["consumed"] = True
                    if out_slot is not None:
                        out_slot[0] = bid
                    continue

                if isinstance(node, ast.Lambda):
                    inner_scope = {arg.arg: None for arg in node.args.posonlyargs + node.args.args + node.args.kwonlyargs}
                    if node.args.vararg:
                        inner_scope[node.args.vararg.arg] = None
                    if node.args.kwarg:
                        inner_scope[node.args.kwarg.arg] = None
                    work.append(("expr", node.body, scopes + [inner_scope], True, False, None))
                    for d in reversed(node.args.defaults + [d for d in node.args.kw_defaults if d is not None]):
                        work.append(("expr", d, scopes, True, False, None))
                    continue

                if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
                    for el in reversed(node.elts):
                        work.append(("expr", el, scopes, True, False, None))
                    continue

                if isinstance(node, ast.Dict):
                    for v in reversed(node.values):
                        work.append(("expr", v, scopes, True, False, None))
                    for k in reversed(node.keys):
                        if k is not None:
                            work.append(("expr", k, scopes, True, False, None))
                    continue

                if isinstance(node, ast.Attribute):
                    work.append(("expr", node.value, scopes, False, False, None))
                    continue

                if isinstance(node, ast.NamedExpr):
                    slot = [None] if out_slot is None else out_slot
                    if isinstance(node.target, ast.Name):
                        work.append(("set_target", scopes[-1], node.target.id, slot))
                    work.append(("expr", node.value, scopes, consumed, awaited, slot))
                    continue

                if isinstance(node, ast.IfExp):
                    if out_slot is not None:
                        b1_slot = [None]
                        b2_slot = [None]
                        work.append(("set_if_none", out_slot, b2_slot))
                        work.append(("set_if_none", out_slot, b1_slot))
                        work.append(("expr", node.orelse, scopes, consumed, awaited, b2_slot))
                        work.append(("expr", node.body, scopes, consumed, awaited, b1_slot))
                    else:
                        work.append(("expr", node.orelse, scopes, consumed, awaited, None))
                        work.append(("expr", node.body, scopes, consumed, awaited, None))
                    work.append(("expr", node.test, scopes, False, False, None))
                    continue

                if isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp)):
                    comp_scope = {}
                    comp_scopes = scopes + [comp_scope]
                    work.append(("expr", node.elt, comp_scopes, True, False, None))
                    for gen in reversed(node.generators):
                        mark_targets_shadow(gen.target, comp_scope)
                        for if_clause in reversed(gen.ifs):
                            work.append(("expr", if_clause, comp_scopes, False, False, None))
                        work.append(("expr", gen.iter, comp_scopes, False, False, None))
                    continue

                if isinstance(node, ast.DictComp):
                    comp_scope = {}
                    comp_scopes = scopes + [comp_scope]
                    work.append(("expr", node.value, comp_scopes, True, False, None))
                    work.append(("expr", node.key, comp_scopes, True, False, None))
                    for gen in reversed(node.generators):
                        mark_targets_shadow(gen.target, comp_scope)
                        for if_clause in reversed(gen.ifs):
                            work.append(("expr", if_clause, comp_scopes, False, False, None))
                        work.append(("expr", gen.iter, comp_scopes, False, False, None))
                    continue

                if isinstance(node, ast.Starred):
                    work.append(("expr", node.value, scopes, consumed, False, out_slot))
                    continue

                children = list(ast.iter_child_nodes(node))
                for child in reversed(children):
                    work.append(("expr", child, scopes, False, False, None))

        # Emit WF003, WF004, WF006 from collected bindings and anonymous calls
        for line, col, has_schema in anon_agents:
            if not has_schema:
                emit(
                    "WF003",
                    "error",
                    "agent() 调用缺少必填的 schema 参数（无结果结构会导致工作流失败）",
                    line,
                    col,
                )

        for bid in sorted(bindings.keys()):
            b = bindings[bid]
            name = b["name"]
            if b["kind"] == "agent":
                has_direct = len(b["direct_awaits"]) > 0
                has_calls = len(b["calls"]) > 0

                if has_direct and has_calls:
                    dl, dc = b["direct_awaits"][0]
                    cl, cc, _ = b["calls"][0]
                    report_line, report_col = (cl, cc) if (cl, cc) >= (dl, dc) else (dl, dc)
                    emit(
                        "WF004",
                        "error",
                        f"持久代理变量 '{name}' 同时被直接 await（第 {dl} 行）和函数调用 {name}(...)（第 {cl} 行），违反 'An agent is either awaited or called, not both'",
                        report_line,
                        report_col,
                    )

                if not b["has_schema"]:
                    if has_calls and not has_direct:
                        for cl, cc, call_has_schema in b["calls"]:
                            if not call_has_schema:
                                emit(
                                    "WF003",
                                    "error",
                                    f"持久代理 '{name}(...)' 调用缺少必填的 schema 参数（且定义时未提供默认 schema）",
                                    cl,
                                    cc,
                                )
                    else:
                        emit(
                            "WF003",
                            "error",
                            f"agent() 调用（变量 '{name}'）缺少必填的 schema 参数",
                            b["line"],
                            b["col"],
                        )

            if not b["consumed"]:
                kind_label = "agent()" if b["kind"] == "agent" else "call_tool()"
                emit(
                    "WF006",
                    "warn",
                    f"变量 '{name}' 创建了 {kind_label}，但既未 await、也未作为持久句柄调用或传给 parallel/pipeline（死代理，永远不会运行）",
                    b["line"],
                    b["col"],
                )

        for kind, line, col, label in anon_dead:
            if kind == "agent_handle":
                emit(
                    "WF006",
                    "warn",
                    f"持久代理调用 {label}(...) 未被 await 或传给 parallel/pipeline（该轮次不会运行）",
                    line,
                    col,
                )
            else:
                emit(
                    "WF006",
                    "warn",
                    f"创建了 {label} 但未 await 或传给 parallel/pipeline（死代理，永远不会运行）",
                    line,
                    col,
                )
    except RecursionError as exc:
        emit("WF001", "error", f"AST 分析递归超限（{exc}），诊断未完成", 1, 1)
        return finalize_result(False)

    return finalize_result(True)

def main():
    filename = sys.argv[1] if len(sys.argv) > 1 else "<inline>"
    raw = sys.stdin.buffer.read()
    source = raw.decode("utf-8-sig", errors="replace")
    result = analyze(source, filename)
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))

if __name__ == "__main__":
    main()
`

function normalizeSource(source) {
  return String(source ?? '').replace(/^\uFEFF/, '')
}

function finalizeFindings(rawFindings, filePath) {
  const seen = new Set()
  const findings = []
  for (const item of rawFindings) {
    const line = Math.max(1, Number(item.line) || 1)
    const column = Math.max(1, Number(item.column) || 1)
    const key = `${item.ruleId}:${line}:${column}`
    if (seen.has(key)) continue
    seen.add(key)
    findings.push({
      ruleId: item.ruleId,
      severity: item.severity,
      message: item.message,
      line,
      column,
      filePath,
    })
  }
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.ruleId.localeCompare(b.ruleId))
  return findings
}

function countFindings(findings) {
  let error = 0
  let warn = 0
  let info = 0
  for (const f of findings) {
    if (f.severity === 'error') error += 1
    else if (f.severity === 'warn') warn += 1
    else info += 1
  }
  return { error, warn, info, total: findings.length }
}

let cachedProbePath = null

function getPythonAstProbePath() {
  if (cachedProbePath && existsSync(cachedProbePath)) {
    return cachedProbePath
  }
  const hash12 = createHash('sha256').update(PYTHON_AST_PROBE, 'utf8').digest('hex').slice(0, 12)
  const probePath = path.join(os.tmpdir(), `adk-workflow-lint-probe-${hash12}.py`)
  if (!existsSync(probePath)) {
    const tmpPath = `${probePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmpPath, PYTHON_AST_PROBE, 'utf8')
    try {
      renameSync(tmpPath, probePath)
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath)
      } catch {
        // ignore cleanup failure
      }
      if (!existsSync(probePath)) throw err
    }
  }
  cachedProbePath = probePath
  return probePath
}

function runPythonAstProbe(source, filePath, pythonBin = 'python3', allowPythonFallback = false) {
  let probePath
  try {
    probePath = getPythonAstProbePath()
  } catch (err) {
    return {
      ok: false,
      missingPython: false,
      reason: err?.code || 'probe_write_error',
      detail: String(err?.message || err),
    }
  }
  const invoke = (bin) =>
    spawnSync(bin, ['-I', '-B', probePath, filePath], {
      input: source,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10000,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  let res = invoke(pythonBin)
  if (allowPythonFallback && pythonBin === 'python3' && (res.error?.code === 'ENOENT' || res.status === 9009)) {
    res = invoke('python')
  }
  if (res.error) {
    if (res.error.code === 'ENOENT') {
      return { ok: false, missingPython: true, reason: 'ENOENT' }
    }
    return {
      ok: false,
      missingPython: false,
      reason: res.error.code || res.error.message || 'probe_error',
      detail: String(res.error.message || res.error.code || 'unknown error'),
    }
  }
  if (res.status !== 0 || !res.stdout) {
    const stderrFirst = String(res.stderr || '').trim().split(/\r?\n/).slice(-1)[0] || ''
    return {
      ok: false,
      missingPython: false,
      reason: `exit_${res.status ?? 'null'}`,
      detail: stderrFirst || `python AST probe exited with status ${res.status}`,
    }
  }
  try {
    const parsed = JSON.parse(res.stdout)
    if (!parsed || typeof parsed.syntaxOk !== 'boolean' || !Array.isArray(parsed.findings)) {
      return {
        ok: false,
        missingPython: false,
        reason: 'invalid_json',
        detail: 'python AST probe emitted malformed report payload',
      }
    }
    return { ok: true, result: parsed }
  } catch (err) {
    return {
      ok: false,
      missingPython: false,
      reason: 'invalid_json',
      detail: String(err?.message || err),
    }
  }
}

// ---------- Lexical Fallback Scanner (zero Python dependency) ----------

function tokenizePython(source) {
  const tokens = []
  let i = 0
  let line = 1
  let col = 1
  const len = source.length

  const advance = (ch) => {
    i += 1
    if (ch === '\n') {
      line += 1
      col = 1
    } else {
      col += 1
    }
  }

  while (i < len) {
    const ch = source[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') {
      advance(ch)
      continue
    }
    if (ch === '\n') {
      tokens.push({ type: 'NL', value: '\n', line, col, start: i, end: i + 1 })
      advance(ch)
      continue
    }
    if (ch === '\\' && source[i + 1] === '\n') {
      advance('\\')
      advance('\n')
      continue
    }
    if (ch === '#') {
      while (i < len && source[i] !== '\n') advance(source[i])
      continue
    }

    // String prefix + quote
    const strPrefixMatch = /^[rRbBuUfF]{0,2}(?:"""|'''|"|')/.exec(source.slice(i))
    if (strPrefixMatch) {
      const startLine = line
      const startCol = col
      const startIdx = i
      const prefix = strPrefixMatch[0]
      const quote = prefix.endsWith('"""')
        ? '"""'
        : prefix.endsWith("'''")
          ? "'''"
          : prefix.slice(-1)
      const prefixFlags = prefix.slice(0, prefix.length - quote.length).toLowerCase()
      const isRaw = prefixFlags.includes('r')
      for (let k = 0; k < prefix.length; k += 1) advance(source[i])
      let body = ''
      let closed = false
      while (i < len) {
        if (source.startsWith(quote, i)) {
          for (let k = 0; k < quote.length; k += 1) advance(source[i])
          closed = true
          break
        }
        if (!isRaw && source[i] === '\\' && i + 1 < len) {
          body += source[i] + source[i + 1]
          advance(source[i])
          advance(source[i])
          continue
        }
        body += source[i]
        advance(source[i])
      }
      tokens.push({
        type: 'STR',
        value: body,
        raw: source.slice(startIdx, i),
        closed,
        line: startLine,
        col: startCol,
        start: startIdx,
        end: i,
      })
      continue
    }

    if (/[A-Za-z_]/.test(ch)) {
      const startLine = line
      const startCol = col
      const startIdx = i
      let value = ''
      while (i < len && /[A-Za-z0-9_]/.test(source[i])) {
        value += source[i]
        advance(source[i])
      }
      tokens.push({ type: 'NAME', value, line: startLine, col: startCol, start: startIdx, end: i })
      continue
    }

    if (/[0-9]/.test(ch)) {
      const startLine = line
      const startCol = col
      const startIdx = i
      let value = ''
      while (i < len && /[0-9A-Za-z_.]/.test(source[i])) {
        value += source[i]
        advance(source[i])
      }
      tokens.push({ type: 'NUM', value, line: startLine, col: startCol, start: startIdx, end: i })
      continue
    }

    const startLine = line
    const startCol = col
    const startIdx = i
    const three = source.slice(i, i + 3)
    const two = source.slice(i, i + 2)
    if (three === '...') {
      advance('.'); advance('.'); advance('.')
      tokens.push({ type: 'OP', value: '...', line: startLine, col: startCol, start: startIdx, end: i })
      continue
    }
    if (['**', '//', '==', '!=', '<=', '>=', '->', ':=', '+=', '-=', '*=', '/='].includes(two)) {
      advance(source[i]); advance(source[i])
      tokens.push({ type: 'OP', value: two, line: startLine, col: startCol, start: startIdx, end: i })
      continue
    }
    advance(ch)
    tokens.push({ type: 'OP', value: ch, line: startLine, col: startCol, start: startIdx, end: i })
  }

  return tokens
}

function hasNonNegatedAskQuestion(text) {
  ASK_QUESTION_WORD_RE.lastIndex = 0
  let m
  while ((m = ASK_QUESTION_WORD_RE.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, m.index - 48), m.index)
    if (!NEGATION_BEFORE_ASK_RE.test(prefix)) return true
  }
  return false
}

function findMatchingClose(tokens, openIdx) {
  const open = tokens[openIdx].value
  const close = open === '(' ? ')' : open === '[' ? ']' : '}'
  let depth = 0
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].type === 'OP') {
      if (tokens[i].value === open) depth += 1
      else if (tokens[i].value === close) {
        depth -= 1
        if (depth === 0) return i
      }
    }
  }
  return -1
}

function splitCallArgs(tokens, openIdx, closeIdx) {
  const args = []
  let depth = 0
  let cur = []
  for (let i = openIdx + 1; i < closeIdx; i += 1) {
    const tok = tokens[i]
    if (tok.type === 'NL') continue
    if (tok.type === 'OP') {
      if (tok.value === '(' || tok.value === '[' || tok.value === '{') depth += 1
      else if (tok.value === ')' || tok.value === ']' || tok.value === '}') depth -= 1
      else if (tok.value === ',' && depth === 0) {
        if (cur.length > 0) args.push(cur)
        cur = []
        continue
      }
    }
    cur.push(tok)
  }
  if (cur.length > 0) args.push(cur)

  const positional = []
  const keywords = {}
  let hasDynamic = false
  for (const seg of args) {
    if (seg[0]?.type === 'OP' && (seg[0].value === '*' || seg[0].value === '**')) {
      hasDynamic = true
      continue
    }
    if (seg.length >= 2 && seg[0].type === 'NAME' && seg[1].type === 'OP' && seg[1].value === '=') {
      keywords[seg[0].value] = seg.slice(2)
    } else {
      positional.push(seg)
    }
  }
  return { positional, keywords, hasDynamic }
}

function isNoneTokens(seg) {
  return seg && seg.length === 1 && seg[0].type === 'NAME' && seg[0].value === 'None'
}

function singleStrLiteral(seg) {
  if (seg && seg.length === 1 && seg[0].type === 'STR') {
    return seg[0].value
  }
  return undefined
}

function callHasSchemaLexical(parsedArgs) {
  if (parsedArgs.hasDynamic) return true
  if (Object.hasOwn(parsedArgs.keywords, 'schema')) {
    return !isNoneTokens(parsedArgs.keywords.schema)
  }
  if (parsedArgs.positional.length >= 2) {
    return !isNoneTokens(parsedArgs.positional[1])
  }
  return false
}

function lintWorkflowLexicalFallback(source) {
  const findings = []
  const emit = (ruleId, severity, message, line, col) => {
    findings.push({ ruleId, severity, message, line, column: col })
  }

  const tokens = tokenizePython(source)
  let syntaxOk = true

  // Check unclosed strings
  for (const tok of tokens) {
    if (tok.type === 'STR' && !tok.closed) {
      syntaxOk = false
      emit('WF001', 'error', '语法错误：未闭合的字符串字面量', tok.line, tok.col)
    }
  }

  // Check bracket balance
  const stack = []
  const pairs = { ')': '(', ']': '[', '}': '{' }
  for (const tok of tokens) {
    if (tok.type !== 'OP') continue
    if (tok.value === '(' || tok.value === '[' || tok.value === '{') {
      stack.push(tok)
    } else if (pairs[tok.value]) {
      const top = stack.pop()
      if (!top || top.value !== pairs[tok.value]) {
        syntaxOk = false
        emit('WF001', 'error', `语法错误：括号 '${tok.value}' 不匹配`, tok.line, tok.col)
      }
    }
  }
  for (const unclosed of stack) {
    syntaxOk = false
    emit('WF001', 'error', `语法错误：未闭合的 '${unclosed.value}'`, unclosed.line, unclosed.col)
  }

  // Track sync def / lambda await errors (WF001) & bare await
  const sigTokens = tokens.filter((t) => t.type !== 'NL')
  const closeByOpen = new Int32Array(sigTokens.length).fill(-1)
  const parenDepthBefore = new Int32Array(sigTokens.length)
  {
    const matchStack = []
    let depth = 0
    let maxDepth = 0
    for (let i = 0; i < sigTokens.length; i += 1) {
      parenDepthBefore[i] = depth
      const t = sigTokens[i]
      if (t.type !== 'OP') continue
      if (t.value === '(' || t.value === '[' || t.value === '{') {
        matchStack.push(i)
        depth += 1
        if (depth > maxDepth) maxDepth = depth
      } else if (pairs[t.value]) {
        if (matchStack.length > 0 && sigTokens[matchStack[matchStack.length - 1]].value === pairs[t.value]) {
          const openIdx = matchStack.pop()
          closeByOpen[openIdx] = i
        }
        depth = Math.max(0, depth - 1)
      }
    }
    if (maxDepth > MAX_LEXICAL_PAREN_DEPTH) {
      emit(
        'WF001',
        'warn',
        `括号嵌套深度达 ${maxDepth} 层（超过 ${MAX_LEXICAL_PAREN_DEPTH}），建议拆分表达式`,
        1,
        1,
      )
    }
  }
  const fastClose = (openIdx) => (openIdx >= 0 && openIdx < closeByOpen.length ? closeByOpen[openIdx] : -1)
  let inLambdaHeader = false
  let inLambdaBody = false
  let lambdaParenDepth = 0
  let parenDepth = 0
  const defStack = [] // { indent, isAsync }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.type === 'NL') {
      if (inLambdaBody && lambdaParenDepth === parenDepth) {
        inLambdaBody = false
      }
      continue
    }
    const prev = i > 0 ? tokens[i - 1] : null
    if ((!prev || prev.type === 'NL') && tok.type === 'NAME') {
      const indent = tok.col - 1
      while (defStack.length > 0 && indent <= defStack[defStack.length - 1].indent) {
        defStack.pop()
      }
      if (tok.value === 'def') {
        const isAsync = i >= 1 && tokens[i - 1]?.type === 'NAME' && tokens[i - 1].value === 'async'
        defStack.push({ indent, isAsync })
      } else if (tok.value === 'async' && tokens[i + 1]?.type === 'NAME' && tokens[i + 1].value === 'def') {
        defStack.push({ indent, isAsync: true })
        i += 1
        continue
      } else if (tok.value === 'return' && defStack.length === 0) {
        syntaxOk = false
        emit('WF001', 'error', '语法错误：顶层不允许使用 return 语句', tok.line, tok.col)
      }
    }

    if (tok.type === 'OP') {
      if (tok.value === '(' || tok.value === '[' || tok.value === '{') parenDepth += 1
      else if (tok.value === ')' || tok.value === ']' || tok.value === '}') {
        parenDepth = Math.max(0, parenDepth - 1)
        if (inLambdaBody && parenDepth < lambdaParenDepth) inLambdaBody = false
      } else if (tok.value === ':' && inLambdaHeader) {
        inLambdaHeader = false
        inLambdaBody = true
        lambdaParenDepth = parenDepth
      } else if (tok.value === ',' && inLambdaBody && parenDepth === lambdaParenDepth) {
        inLambdaBody = false
      }
    }

    if (tok.type === 'NAME' && tok.value === 'lambda') {
      inLambdaHeader = true
    } else if (tok.type === 'NAME' && tok.value === 'await') {
      const next = tokens[i + 1]
      if (!next || next.type === 'NL' || (next.type === 'OP' && [')', ']', '}', ',', '=', ':'].includes(next.value))) {
        syntaxOk = false
        emit('WF001', 'error', '语法错误：await 后缺少可等待表达式', tok.line, tok.col)
      } else if (inLambdaBody) {
        syntaxOk = false
        emit('WF001', 'error', '语法错误：lambda 内不允许使用 await', tok.line, tok.col)
      } else if (defStack.length > 0 && !defStack[defStack.length - 1].isAsync) {
        syntaxOk = false
        emit('WF001', 'error', '语法错误：同步 def 函数内不允许使用 await', tok.line, tok.col)
      }
    }
  }

  // WF002: from .foo import ...
  for (let i = 0; i < sigTokens.length - 1; i += 1) {
    if (sigTokens[i].type === 'NAME' && sigTokens[i].value === 'from') {
      const next = sigTokens[i + 1]
      if (next.type === 'OP' && (next.value === '.' || next.value === '...')) {
        emit(
          'WF002',
          'error',
          '禁止相对或本地模块导入（run_workflow 不支持导入本地模块）',
          sigTokens[i].line,
          sigTokens[i].col,
        )
      }
    }
  }

  // Index def/async def bodies for WF008 lookup
  const parallelRanges = []
  const skipAskRanges = []

  const getTokenSliceRange = (openIdx, closeIdx) => ({ start: openIdx, end: closeIdx })

  // Track variable bindings (best-effort lexical)
  const bindings = new Map() // name -> { kind, line, col, hasSchema, directAwaits: [], calls: [], consumed: false }
  const callIndices = []

  for (let i = 0; i < sigTokens.length; i += 1) {
    const tok = sigTokens[i]
    const next = sigTokens[i + 1]
    if (tok.type === 'NAME' && next?.type === 'OP' && next.value === '(') {
      const closeIdx = fastClose(i + 1)
      if (closeIdx === -1) continue
      const parsed = splitCallArgs(sigTokens, i + 1, closeIdx)
      callIndices.push({ name: tok.value, idx: i, openIdx: i + 1, closeIdx, tok, parsed })

      const prev = i > 0 ? sigTokens[i - 1] : null
      const prev2 = i > 1 ? sigTokens[i - 2] : null
      const isDef = prev?.type === 'NAME' && prev.value === 'def'
      const isMethod = prev?.type === 'OP' && prev.value === '.'
      const isAwaited = prev?.type === 'NAME' && prev.value === 'await'
      const isAssignedVar =
        !isDef &&
        !isMethod &&
        prev?.type === 'OP' &&
        prev.value === '=' &&
        prev2?.type === 'NAME' &&
        !(i > 2 && sigTokens[i - 3]?.type === 'OP' && sigTokens[i - 3].value === '.')

      if (tok.value === 'ask_question' && !isDef) {
        emit(
          'WF007',
          'warn',
          '检测到调用 ask_question()：工作流内无法向用户提问，需要审批的操作会被直接拒绝',
          tok.line,
          tok.col,
        )
      } else if (tok.value === 'call_tool' && !isDef && !isMethod) {
        const nameSeg = parsed.keywords.name || parsed.positional[0]
        if (singleStrLiteral(nameSeg) === 'ask_question') {
          emit(
            'WF007',
            'warn',
            "检测到 call_tool('ask_question')：工作流内无法向用户提问，需要审批的操作会被直接拒绝",
            tok.line,
            tok.col,
          )
          if (nameSeg?.[0]) skipAskRanges.push(nameSeg[0])
        }
      } else if (tok.value === 'trajectory' && !isDef && !isMethod) {
        const toolsSeg = parsed.keywords.tools
        if (toolsSeg) {
          for (const st of toolsSeg) {
            if (st.type === 'STR') skipAskRanges.push(st)
          }
        }
      } else if (tok.value === 'parallel' && !isDef && !isMethod) {
        // Locate fn argument token range
        let depth = 0
        let argIdx = 0
        let argStart = i + 2
        for (let j = i + 2; j <= closeIdx; j += 1) {
          const jt = sigTokens[j]
          if (jt.type === 'OP' && (jt.value === '(' || jt.value === '[' || jt.value === '{')) depth += 1
          else if (jt.type === 'OP' && (jt.value === ')' || jt.value === ']' || jt.value === '}')) {
            if (depth === 0) {
              if (argIdx === 1) parallelRanges.push(getTokenSliceRange(argStart, j))
              break
            }
            depth -= 1
          } else if (jt.type === 'OP' && jt.value === ',' && depth === 0) {
            if (argIdx === 1) {
              parallelRanges.push(getTokenSliceRange(argStart, j))
              break
            }
            argIdx += 1
            argStart = j + 1
          }
        }
      }

      if (!isDef && !isMethod && (tok.value === 'agent' || tok.value === 'call_tool')) {
        if (tok.value === 'agent') {
          const wsSeg = parsed.keywords.workspace || parsed.positional[4]
          const wsVal = singleStrLiteral(wsSeg)
          if (wsVal !== undefined && !VALID_WORKSPACES.includes(wsVal)) {
            emit(
              'WF005',
              'error',
              `workspace 参数传入了非法字面量 '${wsVal}'，仅允许 'inherit'、'branch'、'share'`,
              wsSeg[0].line,
              wsSeg[0].col,
            )
          } else if (wsSeg && wsSeg.length === 1 && (wsSeg[0].type === 'NUM' || (wsSeg[0].type === 'NAME' && ['None', 'True', 'False'].includes(wsSeg[0].value)))) {
            emit(
              'WF005',
              'error',
              `workspace 参数传入了非法字面量 ${wsSeg[0].value}，仅允许 'inherit'、'branch'、'share'`,
              wsSeg[0].line,
              wsSeg[0].col,
            )
          }
        }

        if (isAssignedVar) {
          bindings.set(prev2.value, {
            kind: tok.value,
            name: prev2.value,
            line: tok.line,
            col: tok.col,
            hasSchema: tok.value === 'agent' ? callHasSchemaLexical(parsed) : true,
            directAwaits: [],
            calls: [],
            consumed: false,
          })
        } else {
          const insideCall = isAwaited || parenDepthBefore[i] > 0 || (prev?.type === 'NAME' && prev.value === 'return') || (prev?.type === 'OP' && prev.value === ':')
          if (tok.value === 'agent' && !callHasSchemaLexical(parsed)) {
            emit('WF003', 'error', 'agent() 调用缺少必填的 schema 参数', tok.line, tok.col)
          }
          if (!insideCall) {
            emit(
              'WF006',
              'warn',
              `创建了 ${tok.value}() 但未 await 或传给 parallel/pipeline（死代理，永远不会运行）`,
              tok.line,
              tok.col,
            )
          }
        }
      }
    }
  }

  // Scan strings for ask_question (WF007)
  const skipTokens = new Set(skipAskRanges)
  for (const tok of sigTokens) {
    if (tok.type === 'STR' && !skipTokens.has(tok) && hasNonNegatedAskQuestion(tok.value)) {
      emit('WF007', 'warn', '提示词或字符串中引用了 ask_question：工作流内无法向用户提问', tok.line, tok.col)
    }
  }

  // Check WF008 for agent() calls inside parallel fn ranges
  const wf008Seen = new Set()
  for (const call of callIndices) {
    if (call.name !== 'agent') continue
    const inParallel = parallelRanges.some((r) => call.idx >= r.start && call.idx < r.end)
    if (!inParallel) continue
    const key = `${call.tok.line}:${call.tok.col}`
    if (wf008Seen.has(key)) continue
    wf008Seen.add(key)
    if (call.parsed.hasDynamic) continue
    const modelSeg = call.parsed.keywords.model || call.parsed.positional[5]
    if (!modelSeg) {
      emit(
        'WF008',
        'warn',
        "parallel() 扇出内的 agent() 未显式指定轻量 model（建议 'flash' 或 'flash_lite'），避免继承父模型放大配额消耗",
        call.tok.line,
        call.tok.col,
      )
    } else {
      const mVal = singleStrLiteral(modelSeg)
      if (mVal !== undefined && !LIGHTWEIGHT_MODELS.includes(mVal)) {
        emit(
          'WF008',
          'warn',
          `parallel() 扇出内的 agent() 使用了非轻量 model='${mVal}'（建议 'flash' 或 'flash_lite'）`,
          call.tok.line,
          call.tok.col,
        )
      }
    }
  }

  // Inspect usages of bound variables for WF003, WF004, WF006
  for (let i = 0; i < sigTokens.length; i += 1) {
    const tok = sigTokens[i]
    if (tok.type !== 'NAME' || !bindings.has(tok.value)) continue
    const b = bindings.get(tok.value)
    const prev = i > 0 ? sigTokens[i - 1] : null
    const next = sigTokens[i + 1]
    // Skip definition LHS
    if (next?.type === 'OP' && next.value === '=' && sigTokens[i + 2]?.type === 'NAME' && sigTokens[i + 2].value === b.kind) {
      continue
    }
    if (prev?.type === 'NAME' && prev.value === 'del') continue
    if (prev?.type === 'OP' && prev.value === '.') continue
    if (next?.type === 'OP' && next.value === '.') continue

    if (prev?.type === 'NAME' && prev.value === 'await' && !(next?.type === 'OP' && next.value === '(')) {
      b.directAwaits.push([tok.line, tok.col])
      b.consumed = true
    } else if (next?.type === 'OP' && next.value === '(') {
      const closeIdx = fastClose(i + 1)
      const parsed = closeIdx !== -1 ? splitCallArgs(sigTokens, i + 1, closeIdx) : { positional: [], keywords: {}, hasDynamic: true }
      b.calls.push([tok.line, tok.col, callHasSchemaLexical(parsed)])
      b.consumed = true
    } else if (isConsumedUsageLexical(sigTokens, i)) {
      b.consumed = true
    }
  }

  for (const b of bindings.values()) {
    if (b.kind === 'agent') {
      const hasDirect = b.directAwaits.length > 0
      const hasCalls = b.calls.length > 0
      if (hasDirect && hasCalls) {
        const [dl] = b.directAwaits[0]
        const [cl, cc] = b.calls[0]
        emit(
          'WF004',
          'error',
          `持久代理变量 '${b.name}' 同时被直接 await（第 ${dl} 行）和函数调用 ${b.name}(...)（第 ${cl} 行），违反 'An agent is either awaited or called, not both'`,
          Math.max(dl, cl),
          dl > cl ? b.directAwaits[0][1] : cc,
        )
      }
      if (!b.hasSchema) {
        if (hasCalls && !hasDirect) {
          for (const [cl, cc, hasSchema] of b.calls) {
            if (!hasSchema) {
              emit(
                'WF003',
                'error',
                `持久代理 '${b.name}(...)' 调用缺少必填的 schema 参数（且定义时未提供默认 schema）`,
                cl,
                cc,
              )
            }
          }
        } else {
          emit('WF003', 'error', `agent() 调用（变量 '${b.name}'）缺少必填的 schema 参数`, b.line, b.col)
        }
      }
    }
    if (!b.consumed) {
      emit(
        'WF006',
        'warn',
        `变量 '${b.name}' 创建了 ${b.kind}()，但既未 await、也未作为持久句柄调用或传给 parallel/pipeline（死代理，永远不会运行）`,
        b.line,
        b.col,
      )
    }
  }

  return { syntaxOk, findings }
}

function parenDepthAt(sigTokens, targetIdx) {
  let depth = 0
  for (let i = 0; i < targetIdx; i += 1) {
    const t = sigTokens[i]
    if (t.type === 'OP') {
      if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1
      else if (t.value === ')' || t.value === ']' || t.value === '}') depth = Math.max(0, depth - 1)
    }
  }
  return depth
}

function isConsumedUsageLexical(sigTokens, idx) {
  // Check enclosing call name; ignore log/print/repr/str/type/id/len.
  let depth = 0
  for (let i = idx - 1; i >= 0; i -= 1) {
    const t = sigTokens[i]
    if (t.type === 'OP') {
      if (t.value === ')' || t.value === ']' || t.value === '}') depth += 1
      else if (t.value === '(') {
        if (depth === 0) {
          const callee = i > 0 ? sigTokens[i - 1] : null
          if (callee?.type === 'NAME' && NON_CONSUMING_CALLS.has(callee.value)) return false
          return true
        }
        depth -= 1
      } else if (t.value === '[' || t.value === '{') {
        if (depth === 0) return true
        depth -= 1
      }
    } else if (t.type === 'NAME' && depth === 0 && t.value === 'return') {
      return true
    }
  }
  return false
}

// ---------- Public API ----------

export function lintWorkflowSource(source, filePath = '<inline>', options = {}) {
  const normalized = normalizeSource(source)
  const useFallback = Boolean(options.forceFallback)
  const hasExplicitPythonBin = Boolean(options.pythonBin)
  const pythonBin = options.pythonBin || 'python3'

  let engine = 'lexical-fallback'
  let raw = null
  if (!useFallback) {
    const probeRes = runPythonAstProbe(normalized, filePath, pythonBin, !hasExplicitPythonBin)
    if (probeRes.ok) {
      engine = 'python-ast'
      raw = probeRes.result
    } else if (!probeRes.missingPython) {
      engine = 'python-ast-error'
      raw = {
        syntaxOk: false,
        findings: [
          {
            ruleId: 'WF001',
            severity: 'error',
            message: `Python AST 探针执行失败（${probeRes.reason}）：${probeRes.detail}；未静默降级以避免漏报`,
            line: 1,
            column: 1,
          },
        ],
      }
    }
  }

  if (!raw) {
    raw = lintWorkflowLexicalFallback(normalized)
  }
  const findings = finalizeFindings(raw.findings, filePath)
  const counts = countFindings(findings)

  return {
    filePath,
    engine,
    syntaxOk: Boolean(raw.syntaxOk),
    findings,
    counts,
    ok: counts.error === 0,
  }
}

function collectPythonFiles(inputPath, outFiles, missing, visitedDirs) {
  let lst
  try {
    lst = lstatSync(inputPath)
  } catch (err) {
    missing.push({ path: inputPath, reason: err?.code || err?.message || 'missing' })
    return
  }

  if (lst.isSymbolicLink()) {
    let real
    try {
      real = realpathSync(inputPath)
      lst = lstatSync(real)
    } catch (err) {
      missing.push({ path: inputPath, reason: err?.code || err?.message || 'dangling_symlink' })
      return
    }
    if (lst.isDirectory()) {
      collectPythonFiles(real, outFiles, missing, visitedDirs)
      return
    }
    if (lst.isFile()) {
      outFiles.push(inputPath)
      return
    }
    return
  }

  if (lst.isFile()) {
    outFiles.push(inputPath)
    return
  }

  if (lst.isDirectory()) {
    let realDir
    try {
      realDir = realpathSync(inputPath)
    } catch (err) {
      missing.push({ path: inputPath, reason: err?.code || err?.message || 'error' })
      return
    }
    if (visitedDirs.has(realDir)) return
    visitedDirs.add(realDir)

    let entries
    try {
      entries = readdirSync(inputPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch (err) {
      missing.push({ path: inputPath, reason: err?.code || err?.message || 'read_error' })
      return
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue
      const child = path.join(inputPath, entry.name)
      if (entry.isDirectory()) {
        collectPythonFiles(child, outFiles, missing, visitedDirs)
      } else if (entry.isFile() && entry.name.endsWith('.py')) {
        outFiles.push(child)
      } else if (entry.isSymbolicLink()) {
        try {
          const st = lstatSync(realpathSync(child))
          if (st.isDirectory() || (st.isFile() && entry.name.endsWith('.py'))) {
            collectPythonFiles(child, outFiles, missing, visitedDirs)
          }
        } catch {
          if (entry.name.endsWith('.py')) {
            missing.push({ path: child, reason: 'dangling_symlink' })
          }
        }
      }
    }
  }
}

export function lintWorkflowPaths(paths, options = {}) {
  const inputList = Array.isArray(paths) ? paths : [paths]
  const strict = Boolean(options.strict)
  const targetFiles = []
  const missing = []
  const visitedDirs = new Set()

  for (const p of inputList) {
    if (!p) continue
    collectPythonFiles(path.resolve(String(p)), targetFiles, missing, visitedDirs)
  }

  const uniqueFiles = [...new Set(targetFiles)]
  const files = []
  const findings = []
  const engines = new Set()
  let totalError = 0
  let totalWarn = 0
  let totalInfo = 0

  for (const filePath of uniqueFiles) {
    let content
    try {
      content = readFileSync(filePath, 'utf8')
    } catch (err) {
      missing.push({ path: filePath, reason: err?.code || err?.message || 'read_error' })
      continue
    }
    const report = lintWorkflowSource(content, filePath, options)
    files.push(report)
    engines.add(report.engine)
    findings.push(...report.findings)
    totalError += report.counts.error
    totalWarn += report.counts.warn
    totalInfo += report.counts.info
  }

  let engine = 'none'
  if (engines.size === 1) engine = [...engines][0]
  else if (engines.size > 1) engine = 'mixed'

  const ok = missing.length === 0 && totalError === 0 && (!strict || totalWarn === 0)
  return {
    files,
    findings,
    missing,
    counts: {
      files: files.length,
      error: totalError,
      warn: totalWarn,
      info: totalInfo,
      total: findings.length,
    },
    engine,
    strict,
    ok,
    exitCode: ok ? 0 : 1,
  }
}

// ---------- CLI ----------

function parseCliArgs(argv) {
  const opts = {
    asJson: false,
    strict: false,
    help: false,
    paths: [],
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      opts.asJson = true
    } else if (arg === '--strict') {
      opts.strict = true
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--') {
      opts.paths.push(...argv.slice(i + 1))
      break
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      opts.paths.push(arg)
    }
  }
  return opts
}

function main() {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err.message)
    process.exitCode = 2
    return
  }

  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/workflow-lint.mjs [--json] [--strict] <file-or-dir...>',
        '  --json    Output machine-readable JSON',
        '  --strict  Treat warnings (WF006-WF008) as failures (exit 1)',
      ].join('\n'),
    )
    return
  }

  if (opts.paths.length === 0) {
    console.error('Error: at least one workflow file or directory path is required')
    process.exitCode = 2
    return
  }

  const report = lintWorkflowPaths(opts.paths, { strict: opts.strict })
  if (opts.asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    for (const m of report.missing) {
      console.error(`${m.path}: [error] 无法读取路径 (${m.reason})`)
    }
    for (const f of report.findings) {
      console.log(`${f.filePath}:${f.line}:${f.column} [${f.severity}] ${f.ruleId} ${f.message}`)
    }
    console.log(
      `workflow-lint: ${report.ok ? 'PASS' : 'FAIL'} (engine=${report.engine}, files=${report.counts.files}, errors=${report.counts.error}, warnings=${report.counts.warn}, info=${report.counts.info}, strict=${report.strict})`,
    )
  }
  process.exitCode = report.exitCode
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
