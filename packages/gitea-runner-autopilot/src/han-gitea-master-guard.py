#!/usr/bin/env python3
"""
Gitea master 合并后全量兜底守护脚本（全量 107 类 Slow 后端测试 + 8 线 PG18 实库契约）。

防误报纪律：
  - 严格区分「Broker 协议层未放行（未收到 [broker] ACCEPTED: 或 rc in (75, 124, 126)）」与「真实测试失败」：
      * 未进入 supervisor 执行测试（如队列满 429、排队超时 504、主干推进 superseded、Broker 尚未就绪）一律视作
        deferred，不写 Gitea failure Commit Status，不发虚假「全量测试失败」critical 告警，等待下轮自动重试；
      * 仅当确认收到 [broker] ACCEPTED: 且 supervisor 真实返回非 0 才判定主干红灯、回写 failure 并触发跃迁告警；
      * 恢复绿灯时自动发送配对 resolved 消警通知。
"""
from __future__ import annotations

import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import ssl
import sys
import time
import urllib.parse
import urllib.request

try:
    import fcntl
except ImportError:  # Windows 单测兼容
    fcntl = None  # type: ignore[assignment]

GITEA_BASE_URL = os.environ.get("GITEA_BASE_URL", "https://git.example.com").rstrip("/")
GITEA_REPO = os.environ.get("GITEA_REPO", "acme/demo-platform").strip()
GITEA_TOKEN_FILE = os.environ.get("GITEA_TOKEN_FILE", "/opt/han-gitea/secrets/ops-admin-token")
BROKER_SOCK = os.environ.get("HAN_P0_BROKER_SOCKET", "/run/han-p0-broker-prod/broker.sock")
ALERT_WEBHOOK_FILE = os.environ.get("ALERT_WEBHOOK_FILE", "/home/ci-runner/.config/ci-egress/alert-url")
STATE_DIR = Path(os.environ.get("MASTER_GUARD_STATE_DIR", "/var/lib/han-gitea/master-guard"))
STATUS_CONTEXT = os.environ.get("MASTER_GUARD_CONTEXT", "han-master-full-guard / slow-and-pg18")
INSTANCE_NAME = os.environ.get("INSTANCE_NAME", "han-gitea-prod-master-guard")
REPEAT_ALERT_INTERVAL_SECONDS = int(os.environ.get("MASTER_GUARD_REPEAT_ALERT_SECONDS", "14400"))
MAX_FAILED_LOG_ARCHIVES = int(os.environ.get("MASTER_GUARD_MAX_FAILED_LOGS", "10"))
INTERRUPT_WARN_THRESHOLD = int(os.environ.get("MASTER_GUARD_INTERRUPT_WARN_THRESHOLD", "3"))
_STREAM_INTERRUPTED_MARKER = "[broker] STREAM_INTERRUPTED: broker stream ended without HAN_BROKER_EXIT"

_SHA40_RE = re.compile(r"^[0-9a-fA-F]{40}$")
_MASTER_FULL_SHA_RE = re.compile(r"^master_full_sha=([0-9a-fA-F]{40})$")
_STAGE_HEADER_RE = re.compile(r"^\[supervisor\]\s*==>\s*(.+)$")
_STAGE_SHORT_RE = re.compile(r"^(Stage\s+\d+(?:\.\d+)?)\b", re.IGNORECASE)
_DUAL_TRACK_HEADER_RE = re.compile(r"^Dual-Track\s+Parallel\s+Pipelines:", re.IGNORECASE)
_STAGE5_CONTAINER_RE = re.compile(r"STAGE\s+5\s+CONTAINER:\s*(\S+)\s*\(exit=(\d+)\)")
_FAIL_FAST_RE = re.compile(r"FAIL-FAST:\s*(backend|frontend)\s+pipeline\s+failed\s*\(exit=(\d+)\)", re.IGNORECASE)
_FAILED_TEST_RE = re.compile(
    r"^\s*Failed\s+([A-Za-z0-9_.\u4e00-\u9fff<>`,+()-]+(?:\([^)]*\))?)\s*(?:\[[^\]]+\])?\s*$"
)
_FAILED_STAT_RE = re.compile(r"^\s*Failed!\s*-\s*Failed:\s*\d+.*$")
_UNITTEST_FAILED_STAT_RE = re.compile(r"^\s*FAILED\s+\((?:failures|errors)=.+\)\s*$")
_EXPLICIT_ERROR_RES = (
    re.compile(r"^han-p0-supervisor:\s+(.+)$"),
    re.compile(r"^(?:FAIL|ERROR):\s+(.+)$"),
    re.compile(r"^ERROR:\s+(.+)$"),
    re.compile(r"^FAIL\s+(.+)$"),
    re.compile(r"^not ok \d+\s+-\s+(.+)$"),
    re.compile(r".*?\b(error\s+CS\d+:\s*.+)$"),
    re.compile(r"^(fatal:\s+.+)$"),
    re.compile(r"^(subprocess\.CalledProcessError:\s+.+)$"),
    re.compile(r"^((?:RuntimeError|PermissionError|FileNotFoundError|OSError):\s+.+)$"),
)
_ERROR_MESSAGE_RE = re.compile(r"^\s*Error Message:\s*(.*)$")


def extract_tested_sha(log_text: str, fallback_sha: str) -> str:
    """从守护日志提取实际被测提交 SHA（支持 master_full 自动追新场景）。"""
    matched = ""
    for raw_line in log_text.splitlines():
        m = _MASTER_FULL_SHA_RE.match(raw_line.strip())
        if m:
            matched = m.group(1).lower()
    return matched or fallback_sha.strip().lower()


def _is_noise_line(line: str) -> bool:
    s = line.strip()
    if not s:
        return True
    if len(s) >= 3 and set(s).issubset({"=", "-", "*", "^", "~"}):
        return True
    if s == "To add an exception for this directory, call:":
        return True
    if s.startswith("git config --global --add safe.directory "):
        return True
    if s == "Traceback (most recent call last):":
        return True
    if s.startswith('File "') and ", line " in s:
        return True
    if "VSTEST_ARTIFACTS_DIRECTORY environment variable was not found" in s:
        return True
    if "falling back to a user-private temporary" in s:
        return True
    if "outdated Microsoft.NET.Test.Sdk package reference" in s:
        return True
    if "Acquiring an exclusive lock for migration application" in s:
        return True
    if s.startswith("[broker] "):
        return True
    return False


def _normalize_fingerprint_text(text: str) -> str:
    s = re.sub(r"/tmp/han-p0-sup-[^/\s'\"]+", "/tmp/han-p0-sup-<run>", text.strip())
    s = re.sub(r"\b[0-9a-fA-F]{12,40}\b", "<sha>", s)
    s = re.sub(r"\b(?:pid|pgid)=\d+\b", "<pid>", s, flags=re.IGNORECASE)
    s = re.sub(r"\b\d+(?:\.\d+)?\s*(?:ms|s)\b", "<dur>", s)
    s = re.sub(r"\s+", " ", s)
    return s[:120]


def extract_failure_details(log_text: str) -> tuple[str, str]:
    """从完整守护日志中过滤已知噪音并提取失败阶段、精准摘要与去重指纹。"""
    stage_label = "未知阶段"
    stage_key = "unknown"
    failed_tests: list[str] = []
    seen_tests: set[str] = set()
    failed_stats: list[str] = []
    error_lines: list[str] = []
    last_valid_line = ""
    expect_error_msg_next = False

    for raw_line in log_text.splitlines():
        line = raw_line.rstrip("\r\n")
        stripped = line.strip()

        m_stage = _STAGE_HEADER_RE.match(stripped)
        if m_stage:
            raw_stage = m_stage.group(1).strip()
            if _DUAL_TRACK_HEADER_RE.match(raw_stage):
                stage_label = "Dual-Track"
                stage_key = "Dual-Track"
            else:
                m_short = _STAGE_SHORT_RE.match(raw_stage)
                stage_label = m_short.group(1) if m_short else raw_stage[:40]
                stage_key = stage_label
            expect_error_msg_next = False
            continue

        m_ctr = _STAGE5_CONTAINER_RE.search(stripped)
        if m_ctr:
            ctr_name, ctr_exit = m_ctr.group(1), int(m_ctr.group(2))
            if ctr_exit != 0:
                stage_key = f"Stage 5/{ctr_name}"
                stage_label = f"{stage_key}(exit={ctr_exit})"
            expect_error_msg_next = False
            continue

        m_ff = _FAIL_FAST_RE.search(stripped)
        if m_ff:
            track, ff_exit = m_ff.group(1).lower(), int(m_ff.group(2))
            if stage_key in ("Dual-Track", "unknown"):
                stage_key = f"Dual-Track/{track}"
                stage_label = f"{stage_key}(exit={ff_exit})"
            expect_error_msg_next = False
            continue

        if _is_noise_line(line):
            continue

        last_valid_line = stripped

        if expect_error_msg_next:
            expect_error_msg_next = False
            error_lines.append(stripped)
            continue

        m_err_hdr = _ERROR_MESSAGE_RE.match(line)
        if m_err_hdr:
            inline_msg = m_err_hdr.group(1).strip()
            if inline_msg:
                error_lines.append(inline_msg)
            else:
                expect_error_msg_next = True
            continue

        if _FAILED_STAT_RE.match(line) or _UNITTEST_FAILED_STAT_RE.match(line):
            failed_stats.append(stripped)
            continue

        if not stripped.startswith("Failed executing DbCommand") and not stripped.startswith("Failed to "):
            m_test = _FAILED_TEST_RE.match(line)
            if m_test:
                test_name = m_test.group(1).strip()
                if test_name not in seen_tests:
                    seen_tests.add(test_name)
                    failed_tests.append(test_name)
                continue

        for pat in _EXPLICIT_ERROR_RES:
            m_err = pat.match(stripped)
            if m_err:
                error_lines.append(m_err.group(1).strip())
                break

    if failed_tests:
        preview = ", ".join(failed_tests[:3])
        if len(failed_tests) > 3:
            preview = f"{preview} 等{len(failed_tests)}项"
        stat_suffix = f" | {failed_stats[-1]}" if failed_stats else ""
        summary = f"[{stage_label}] 失败用例({len(failed_tests)}): {preview}{stat_suffix}"[:220]
        fingerprint = f"{stage_key}|tests:{','.join(sorted(seen_tests)[:5])}"
        return summary, fingerprint

    if error_lines or failed_stats:
        err_detail = error_lines[-1] if error_lines else failed_stats[-1]
        if error_lines and failed_stats and failed_stats[-1] not in err_detail:
            combined = f"{err_detail} | {failed_stats[-1]}"
        else:
            combined = err_detail
        summary = f"[{stage_label}] {combined}"[:220]
        fingerprint = f"{stage_key}|err:{_normalize_fingerprint_text(err_detail)}"[:160]
        return summary, fingerprint

    if last_valid_line:
        summary = f"[{stage_label}] {last_valid_line}"[:220]
        fingerprint = f"{stage_key}|tail:{_normalize_fingerprint_text(last_valid_line)}"[:160]
        return summary, fingerprint

    return "详见失败归档日志", f"{stage_key}|unknown"


def archive_failed_log(
    log_file: Path,
    state_dir: Path,
    tested_sha: str,
    now_ts: int | None = None,
    max_keep: int = MAX_FAILED_LOG_ARCHIVES,
) -> Path | None:
    """持久化保留失败日志归档，原子更新 last-failed.log 并按数量滚动清理旧归档。"""
    if not log_file.is_file():
        return None
    ts = int(time.time()) if now_ts is None else int(now_ts)
    ts_str = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(ts))
    failed_dir = state_dir / "failed"
    failed_dir.mkdir(parents=True, exist_ok=True)
    archive_path = failed_dir / f"{ts_str}-{tested_sha[:12]}.log"
    content = log_file.read_bytes()
    archive_path.write_bytes(content)

    last_failed = state_dir / "last-failed.log"
    tmp_last_failed = state_dir / f".last-failed.{os.getpid()}.tmp"
    tmp_last_failed.write_bytes(content)
    os.replace(tmp_last_failed, last_failed)

    archives = sorted(failed_dir.glob("*.log"), key=lambda p: p.name, reverse=True)
    keep_count = max(0, max_keep)
    for stale in archives[keep_count:]:
        try:
            stale.unlink()
        except OSError:
            pass
    return archive_path


def should_send_failure_alert(
    prev: dict,
    tested_sha: str,
    current_master_sha: str,
    failure_key: str,
    now_ts: int,
    repeat_interval: int = REPEAT_ALERT_INTERVAL_SECONDS,
) -> tuple[bool, str]:
    """判定失败告警是否应发送：抑制过时主干快照告警，并对同根因连续红灯做冷却去重。"""
    cur_sha = (current_master_sha or "").strip().lower()
    if _SHA40_RE.match(cur_sha) and cur_sha != tested_sha.strip().lower():
        return False, "superseded_by_newer_master"

    alert_active = bool(prev.get("alert_active", prev.get("status") == "fail"))
    if not alert_active:
        return True, "first_failure"

    if prev.get("failure_key") != failure_key:
        return True, "new_failure_fingerprint"

    last_alert_at = int(prev.get("last_alert_at") or prev.get("at") or 0)
    if now_ts - last_alert_at >= repeat_interval:
        return True, "repeat_cooldown_elapsed"

    return False, "same_failure_within_cooldown"


def is_stream_interrupt_tail(tail: str) -> bool:
    """判定尾日志是否属于 Broker 重启/断流而非代码测试失败。"""
    return (
        "broker stream ended without HAN_BROKER_EXIT" in tail
        or "[broker] STREAM_INTERRUPTED:" in tail
        or "[broker] REJECT 503:" in tail
    )


def is_signal_terminated_tail(rc: int, tail: str) -> bool:
    """判定进程是否被外部信号（SIGTERM/SIGKILL/needrestart）强杀中止，而非代码测试失败。"""
    if "Failed!" in tail or "失败用例(" in tail or "error CS" in tail:
        return False
    if rc in (137, 143):
        return True
    for raw_line in tail.splitlines():
        if raw_line.strip() in ("Terminated", "Killed"):
            return True
    return False


def should_send_interrupt_warning(
    consecutive_count: int,
    threshold: int = INTERRUPT_WARN_THRESHOLD,
) -> bool:
    """连续断流达到阈值（或阈值整倍数）时触发独立 warning，避免瞬断静默掩盖基础设施异常。"""
    effective = max(1, int(threshold))
    return consecutive_count >= effective and consecutive_count % effective == 0


def _is_control_plane_infra_failure(summary: str) -> bool:
    """判定失败摘要是否属于控制面宿主机/流水线执行异常，而非真实业务或契约测试失败。"""
    if (
        "subprocess.CalledProcessError:" in summary
        or "dubious ownership" in summary
        or "han-p0-supervisor:" in summary
    ):
        return True
    return (
        summary.startswith("[Dual-Track")
        and "失败用例(" not in summary
        and "Failed!" not in summary
        and "error CS" not in summary
    )


def format_failure_alert_description(
    tested_sha: str,
    rc: int,
    elapsed: int,
    summary: str,
    archive_display: str,
) -> str:
    """按实际失败阶段构造精准告警正文，避免前置或控制面异常误报成 107 类 Slow/PG18 失败。"""
    sha_short = tested_sha[:12]
    if summary.startswith(("[Stage 0]", "[Stage 0.5]", "[Stage 1]")):
        prefix = f"主干提交 {sha_short} 守护在前置阶段失败（rc={rc}, 耗时 {elapsed}s）。"
    elif _is_control_plane_infra_failure(summary):
        prefix = f"主干提交 {sha_short} 守护因控制面流水线异常中止（rc={rc}, 耗时 {elapsed}s）。"
    else:
        prefix = f"主干提交 {sha_short} 全量 107 类 Slow 后端测试或 8 线 PG18 实库契约失败（rc={rc}, 耗时 {elapsed}s）。"
    return f"{prefix}失败摘要：{summary}；归档日志：{archive_display}"


def classify_broker_outcome(rc: int, accepted: bool, tail: str) -> str:
    """
    判定 Broker 返回结果类型：
      - 'passed'   : 已放行进入 supervisor 且 rc == 0
      - 'deferred' : 未放行、控制面重启/断流（缺 HAN_BROKER_EXIT / REJECT 503）或主干推进竞态 → 严禁误报测试失败
      - 'failed'   : 已放行进入 supervisor 且测试真实失败（rc != 0）
    """
    if accepted and rc == 0:
        return "passed"
    if not accepted:
        return "deferred"
    if is_stream_interrupt_tail(tail) or is_signal_terminated_tail(rc, tail):
        return "deferred"
    if "master_full 目标非最新 origin/master" in tail:
        return "deferred"
    if rc in (75, 124, 126) and (
        "[broker] REJECT" in tail
        or "master head mismatch" in tail
        or "superseded" in tail
        or "no matching open PR" in tail
    ):
        return "deferred"
    return "failed"


def _read_secret(path: str) -> str:
    return Path(path).read_text(encoding="utf-8").strip()


def _gitea_request(method: str, path: str, body: dict | None = None) -> dict:
    tok = _read_secret(GITEA_TOKEN_FILE)
    url = f"{GITEA_BASE_URL}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Authorization": f"token {tok}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    ctx = ssl.create_default_context()
    with urllib.request.urlopen(req, context=ctx, timeout=20) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else {}


def _post_commit_status(sha: str, state: str, description: str) -> None:
    try:
        _gitea_request(
            "POST",
            f"/api/v1/repos/{GITEA_REPO}/statuses/{sha}",
            {
                "state": state,
                "context": STATUS_CONTEXT,
                "description": description[:140],
            },
        )
    except Exception as exc:
        print(f"[master-guard] WARN: 回写 Gitea Commit Status 失败: {exc}", file=sys.stderr, flush=True)


def _is_plaintext_non_loopback_ip_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        return False
    if parsed.scheme.lower() != "http":
        return False
    host = parsed.hostname
    if not host:
        return False
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return not ip.is_loopback


def _send_alert(
    status: str,
    summary: str,
    description: str,
    *,
    alertname: str = "GiteaMasterFullGuardFailed",
    severity: str = "critical",
) -> None:
    if not ALERT_WEBHOOK_FILE or not Path(ALERT_WEBHOOK_FILE).is_file():
        return
    webhook = _read_secret(ALERT_WEBHOOK_FILE)
    if not webhook:
        return
    if _is_plaintext_non_loopback_ip_url(webhook):
        print(
            "[master-guard] WARN: 检测到明文 HTTP 裸 IP 告警地址；请改用 HTTPS 域名入口或本机回环地址（127.0.0.1），避免裸 IP 端口退役后静默丢告警",
            file=sys.stderr,
            flush=True,
        )
    payload = json.dumps(
        {
            "status": status,
            "alerts": [
                {
                    "status": status,
                    "labels": {
                        "alertname": alertname,
                        "severity": severity,
                        "instance": INSTANCE_NAME,
                    },
                    "annotations": {
                        "summary": summary,
                        "description": description,
                    },
                }
            ],
        },
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(webhook, data=payload, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15):
            pass
    except Exception as exc:
        print(f"[master-guard] WARN: 告警 webhook 投递失败: {exc}", file=sys.stderr, flush=True)


def _run_via_broker(sha: str, log_path: Path) -> tuple[int, bool, str]:
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(BROKER_SOCK)
    payload = json.dumps({"repo": GITEA_REPO, "base_sha": sha, "head_sha": sha, "mode": "master_full"}) + "\n"
    sock.sendall(payload.encode("utf-8"))

    buf = ""
    exit_code = 1
    got_exit = False
    accepted = False
    tail_lines: list[str] = []
    with log_path.open("w", encoding="utf-8") as lf:
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            text = chunk.decode("utf-8", "replace")
            buf += text
            while "\n" in buf:
                line, buf = buf.split("\n", 1)
                if line.startswith("[broker] ACCEPTED:"):
                    accepted = True
                if line.startswith("HAN_BROKER_EXIT="):
                    try:
                        exit_code = int(line.split("=", 1)[1].strip())
                        got_exit = True
                    except ValueError:
                        exit_code = 1
                else:
                    lf.write(line + "\n")
                    lf.flush()
                    tail_lines.append(line)
                    if len(tail_lines) > 25:
                        tail_lines.pop(0)
        if buf.strip():
            tail = buf.strip()
            if tail.startswith("[broker] ACCEPTED:"):
                accepted = True
            if tail.startswith("HAN_BROKER_EXIT="):
                try:
                    exit_code = int(tail.split("=", 1)[1].strip())
                    got_exit = True
                except ValueError:
                    exit_code = 1
            else:
                lf.write(tail + "\n")
                tail_lines.append(tail)
    sock.close()
    if not got_exit:
        try:
            with log_path.open("a", encoding="utf-8") as lf:
                lf.write(f"\n{_STREAM_INTERRUPTED_MARKER}\n")
        except OSError:
            pass
        return 1, accepted, "broker stream ended without HAN_BROKER_EXIT"
    return exit_code, accepted, "\n".join(tail_lines[-8:])


def _get_live_master_sha(fallback: str = "") -> str:
    try:
        branch = _gitea_request("GET", f"/api/v1/repos/{GITEA_REPO}/branches/master")
        cand = str((branch.get("commit") or {}).get("id") or "").strip().lower()
        if _SHA40_RE.match(cand):
            return cand
    except Exception as exc:
        if fallback:
            print(f"[master-guard] WARN: 查询最新 master SHA 失败，回退 {fallback[:12]}: {exc}", file=sys.stderr, flush=True)
        else:
            raise
    return fallback


def _atomic_write_json(path: Path, data: dict) -> None:
    tmp_path = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp_path, path)


def main() -> int:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    lock_file = STATE_DIR / "guard.lock"
    state_file = STATE_DIR / "state.json"
    log_file = STATE_DIR / "last-run.log"

    lf = lock_file.open("w", encoding="utf-8")
    if fcntl is not None:
        try:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("[master-guard] another guard run is active; exiting.", flush=True)
            return 0

    prev: dict = {"last_sha": "", "status": "ok", "alert_active": False, "failure_key": ""}
    if state_file.is_file():
        try:
            prev = json.loads(state_file.read_text(encoding="utf-8"))
        except Exception:
            pass

    live_sha = _get_live_master_sha()
    if not _SHA40_RE.match(live_sha):
        print(f"[master-guard] ERROR: invalid master sha: {live_sha}", file=sys.stderr)
        return 1

    if prev.get("last_sha") == live_sha and prev.get("status") in ("ok", "fail"):
        print(f"[master-guard] master {live_sha[:12]} already checked (status={prev.get('status')}); skip.", flush=True)
        return 0

    if not Path(BROKER_SOCK).exists():
        print(f"[master-guard] broker socket missing: {BROKER_SOCK}; retry next cycle.", flush=True)
        return 0

    t0 = time.monotonic()
    print(f"[master-guard] triggering low-priority master_full check for {live_sha[:12]}...", flush=True)
    _post_commit_status(live_sha, "pending", f"Queued low-priority full Slow + PG18 on {live_sha[:12]}")

    rc, accepted, tail = _run_via_broker(live_sha, log_file)
    elapsed = int(time.monotonic() - t0)
    outcome = classify_broker_outcome(rc, accepted, tail)

    if outcome == "deferred":
        last_line = tail.splitlines()[-1] if tail else f"rc={rc}"
        print(f"[master-guard] deferred (not accepted or stream interrupted, rc={rc}, {elapsed}s): {last_line}", flush=True)
        if is_stream_interrupt_tail(tail) or is_signal_terminated_tail(rc, tail):
            now_ts = int(time.time())
            consecutive = int(prev.get("consecutive_stream_interrupts") or 0) + 1
            next_state = dict(prev)
            next_state["consecutive_stream_interrupts"] = consecutive
            next_state["last_interrupt_at"] = now_ts
            _atomic_write_json(state_file, next_state)
            if should_send_interrupt_warning(consecutive):
                _send_alert(
                    "firing",
                    f"Gitea master 守护控制面/Broker 连续中断 ({live_sha[:12]})",
                    f"主干守护校验 {live_sha[:12]} 时连续 {consecutive} 次遇到连接中断、信号强杀或 503 重启排空"
                    f"（耗时 {elapsed}s，非主干代码测试失败）。将在下轮自动重试；建议核查 han-gitea-p0-broker-prod.service 与宿主机日志。",
                    alertname="GiteaMasterGuardBrokerInterrupted",
                    severity="warning",
                )
        return 0

    log_text = log_file.read_text(encoding="utf-8", errors="replace") if log_file.is_file() else tail
    tested_sha = extract_tested_sha(log_text, live_sha)

    if outcome == "passed":
        now_ts = int(time.time())
        _post_commit_status(tested_sha, "success", f"Full Slow + PG18 passed in {elapsed}s")
        was_alert_active = bool(prev.get("alert_active", prev.get("status") == "fail"))
        _atomic_write_json(
            state_file,
            {
                "last_sha": tested_sha,
                "status": "ok",
                "elapsed": elapsed,
                "at": now_ts,
                "alert_active": False,
                "failure_key": "",
                "consecutive_stream_interrupts": 0,
            },
        )
        print(f"[master-guard] PASSED {tested_sha[:12]} in {elapsed}s", flush=True)
        if was_alert_active:
            _send_alert(
                "resolved",
                "Gitea master 全量 Slow+PG18 守护已恢复绿灯",
                f"主干提交 {tested_sha[:12]} 已通过全量 107 类 Slow 后端测试与 8 线 PG18 契约（耗时 {elapsed}s）。",
            )
        return 0

    now_ts = int(time.time())
    archive_path = archive_failed_log(log_file, STATE_DIR, tested_sha, now_ts=now_ts)
    summary, failure_key = extract_failure_details(log_text)
    current_master_sha = _get_live_master_sha(fallback=tested_sha)
    _post_commit_status(tested_sha, "failure", f"Full Slow + PG18 failed (rc={rc}, {elapsed}s)")
    send_alert, reason = should_send_failure_alert(prev, tested_sha, current_master_sha, failure_key, now_ts)

    print(f"[master-guard] FAILED {tested_sha[:12]} rc={rc} in {elapsed}s ({reason})", file=sys.stderr, flush=True)
    archive_display = str(archive_path) if archive_path else str(STATE_DIR / "last-failed.log")
    if send_alert:
        _send_alert(
            "firing",
            f"Gitea master 全量守护失败 ({tested_sha[:12]})",
            format_failure_alert_description(tested_sha, rc, elapsed, summary, archive_display),
        )
        _atomic_write_json(
            state_file,
            {
                "last_sha": tested_sha,
                "status": "fail",
                "rc": rc,
                "elapsed": elapsed,
                "at": now_ts,
                "alert_active": True,
                "failure_key": failure_key,
                "last_alert_at": now_ts,
                "last_failed_log": archive_display,
                "consecutive_stream_interrupts": 0,
            },
        )
    else:
        print(
            f"[master-guard] suppressed alert for {tested_sha[:12]} (reason={reason}, key={failure_key})",
            flush=True,
        )
        _atomic_write_json(
            state_file,
            {
                "last_sha": tested_sha,
                "status": "fail",
                "rc": rc,
                "elapsed": elapsed,
                "at": now_ts,
                "alert_active": bool(prev.get("alert_active", prev.get("status") == "fail")),
                "failure_key": str(prev.get("failure_key") or ""),
                "last_alert_at": int(prev.get("last_alert_at") or 0),
                "last_failed_log": archive_display,
                "consecutive_stream_interrupts": 0,
            },
        )
    return rc


if __name__ == "__main__":
    sys.exit(main())
