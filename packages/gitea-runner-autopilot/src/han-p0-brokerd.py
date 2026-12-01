#!/usr/bin/env python3
"""
Root-owned Unix Socket Broker for Gitea P0 Three-Control-Plane Supervisor (v3).

核心安全边界（零降级）+ 吞吐根治能力：
  1) 仓库白名单 + 40 位小写十六进制 SHA 校验；
  2) 独立向 Gitea API 查验指向 master 的 open PR：
     - 按 head_sha 精准验真，动态采用 Gitea 最新的 live_base_sha，彻底消除「排队期间主干推进导致出队 409 活锁」；
     - 直接从 Gitea API 读取受控高优标签（priority/urgent, hotfix, p0-business, urgent），防客户端伪造；
  3) 多执行槽（HAN_BROKER_MAX_CONCURRENT，默认 1、多核推荐 3）+ 三级优先级有界队列：
     - priority 0：紧急业务 PR（受控标签直查 Gitea API）优先出槽；
     - priority 1：普通 PR（严格 FIFO）；
     - priority 2：master_full 主干全量兜底（仅允许 SO_PEERCRED UID=0 本地 root 触发，永不抢占 PR）；
  4) 同 PR 新提交入队时自动驱逐等待队列里的旧 head_sha，避免作废提交空占 Runner；
  5) 等待期间流式心跳保活 + MSG_PEEK 实时探测客户端断连自动退队；
  6) 出队后二次向 Gitea API 验真：若 PR 已关闭或 head_sha 已过期则 0 秒拦截 409，若仅 master 推进则动态追新 live_base_sha 继续验证；
  7) 独立进程组调用 root-owned han-p0-supervisor 流式回传日志，客户端断连立即 SIGTERM 整组清场。
"""
from dataclasses import dataclass
import json
import os
import re
import select
import signal
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.request

SOCK_DIR = os.environ.get("HAN_BROKER_SOCK_DIR", "/run/han-p0-broker")
SOCK_PATH = os.path.join(SOCK_DIR, "broker.sock")
GITEA_API_BASE = os.environ.get("HAN_BROKER_GITEA_BASE", "").rstrip("/")
GITEA_CACERT = os.environ.get("HAN_BROKER_CACERT", "")
TOKEN_FILE = os.environ.get("HAN_BROKER_TOKEN_FILE", "")
SUPERVISOR_BIN = os.environ.get("HAN_BROKER_SUPERVISOR", "/opt/han-gitea/supervisor/han-p0-supervisor")
ALLOWED_REPOS = {
    r.strip()
    for r in os.environ.get("HAN_BROKER_ALLOWED_REPOS", "acme/demo-platform").split(",")
    if r.strip()
}
URGENT_LABELS = {
    l.strip().lower()
    for l in os.environ.get("HAN_BROKER_URGENT_LABELS", "priority/urgent,hotfix,p0-business,urgent").split(",")
    if l.strip()
}
SHA_RE = re.compile(r"^[0-9a-f]{40}$")

PRIORITY_URGENT = 0
PRIORITY_NORMAL = 1
PRIORITY_BACKGROUND = 2


def _parse_clamped_int(name: str, default: int, min_val: int, max_val: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return max(min_val, min(max_val, value))


def _parse_clamped_float(name: str, default: float, min_val: float, max_val: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return max(min_val, min(max_val, value))


DEFAULT_MAX_CONCURRENT = _parse_clamped_int("HAN_BROKER_MAX_CONCURRENT", 1, 1, 6)
DEFAULT_MAX_QUEUE = _parse_clamped_int("HAN_BROKER_MAX_QUEUE", 16, 0, 64)
DEFAULT_MAX_WAIT_SECONDS = _parse_clamped_float("HAN_BROKER_MAX_WAIT_SECONDS", 5400.0, 1.0, 7200.0)
DEFAULT_HEARTBEAT_SECONDS = _parse_clamped_float("HAN_BROKER_HEARTBEAT_SECONDS", 30.0, 1.0, 300.0)
DEFAULT_DRAIN_TIMEOUT_SECONDS = _parse_clamped_float("HAN_BROKER_DRAIN_TIMEOUT_SECONDS", 60.0, 0.1, 1800.0)

_ACTIVE_CONNS_LOCK = threading.Lock()
_ACTIVE_CLIENT_CONNS: set[socket.socket] = set()


@dataclass
class VerifyResult:
    ok: bool
    msg: str
    effective_base_sha: str = ""
    pr_number: int | None = None
    priority: int = PRIORITY_NORMAL
    mode: str = "pr"


@dataclass
class QueueTicket:
    ticket_id: int
    repo: str
    base_sha: str
    head_sha: str
    enqueued_at: float
    priority: int = PRIORITY_NORMAL
    pr_number: int | None = None
    mode: str = "pr"
    cancelled: bool = False
    superseded: bool = False
    draining: bool = False


def _normalize_verify_result(raw, fallback_base_sha: str, mode: str = "pr") -> VerifyResult:
    if isinstance(raw, VerifyResult):
        eff = raw.effective_base_sha or fallback_base_sha
        return VerifyResult(
            ok=bool(raw.ok),
            msg=str(raw.msg),
            effective_base_sha=eff,
            pr_number=raw.pr_number,
            priority=int(raw.priority),
            mode=raw.mode or mode,
        )
    ok, msg = raw
    return VerifyResult(
        ok=bool(ok),
        msg=str(msg),
        effective_base_sha=fallback_base_sha,
        pr_number=None,
        priority=PRIORITY_BACKGROUND if mode == "master_full" else PRIORITY_NORMAL,
        mode=mode,
    )


def get_peer_uid(conn: socket.socket) -> int | None:
    """Linux Unix Socket 通过 SO_PEERCRED 读取对端真实 UID；不支持平台返回 None。"""
    if not hasattr(socket, "SO_PEERCRED"):
        return None
    try:
        creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        _pid, uid, _gid = struct.unpack("3i", creds)
        return int(uid)
    except OSError:
        return None


def is_client_disconnected(conn: socket.socket) -> bool:
    """非阻塞探测客户端是否已断开（客户端发完首行 JSON 后不会再发送数据，只等待回包）。"""
    try:
        fileno = conn.fileno()
    except (AttributeError, OSError, ValueError):
        return False
    if fileno < 0:
        return True
    try:
        readable, _, errored = select.select([conn], [], [conn], 0.0)
    except (OSError, ValueError):
        return True
    if errored:
        return True
    if not readable:
        return False
    try:
        peek = conn.recv(1, socket.MSG_PEEK)
        return peek == b""
    except BlockingIOError:
        return False
    except (ConnectionResetError, BrokenPipeError, OSError):
        return True


def _safe_send(conn: socket.socket, text: str) -> bool:
    try:
        conn.sendall(text.encode("utf-8"))
        return True
    except (BrokenPipeError, ConnectionResetError, OSError):
        return False


class VerificationQueue:
    """可配置多执行槽 + 三级优先级有界队列 + 同 PR 旧提交自动驱逐。"""

    def __init__(
        self,
        max_queue: int = DEFAULT_MAX_QUEUE,
        max_wait_seconds: float = DEFAULT_MAX_WAIT_SECONDS,
        heartbeat_seconds: float = DEFAULT_HEARTBEAT_SECONDS,
        poll_interval_seconds: float = 0.5,
        max_concurrent: int = DEFAULT_MAX_CONCURRENT,
    ) -> None:
        self.max_concurrent = max(1, int(max_concurrent))
        self.max_queue = max(0, int(max_queue))
        self.max_wait_seconds = max(0.05, float(max_wait_seconds))
        self.heartbeat_seconds = max(0.02, float(heartbeat_seconds))
        self.poll_interval_seconds = max(0.01, min(float(poll_interval_seconds), self.heartbeat_seconds))
        self._cond = threading.Condition()
        self._active_slots: dict[int, QueueTicket] = {}
        self._waiters: list[QueueTicket] = []
        self._next_id = 1
        self._draining = False

    def is_draining(self) -> bool:
        with self._cond:
            return self._draining

    def begin_drain(self) -> int:
        """进入优雅排空：停止接收后续任务、唤醒并退队全部等待者，返回当前在途执行槽数。"""
        with self._cond:
            self._draining = True
            for w in self._waiters:
                w.draining = True
            self._waiters = []
            self._cond.notify_all()
            return len(self._active_slots)

    def wait_until_drained(self, timeout_seconds: float) -> bool:
        """等待所有在途执行槽自然退出；排空返回 True，超时返回 False。"""
        deadline = time.monotonic() + max(0.0, float(timeout_seconds))
        with self._cond:
            while self._active_slots:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._cond.wait(timeout=min(0.5, remaining))
            return True

    def active_count(self) -> int:
        with self._cond:
            return len(self._active_slots)

    def snapshot(self) -> tuple[QueueTicket | None, int]:
        with self._cond:
            first_active = next(iter(self._active_slots.values()), None)
            return first_active, len(self._waiters)

    def _has_active_background_locked(self) -> bool:
        return any(t.mode == "master_full" for t in self._active_slots.values())

    def _background_can_enter_locked(self) -> bool:
        if self._has_active_background_locked():
            return False
        if self.max_concurrent >= 2:
            # 多槽位下至少保留 1 个快速通道给 PR 门禁，禁止 master_full 占满最后一槽
            return len(self._active_slots) < (self.max_concurrent - 1)
        return len(self._active_slots) < self.max_concurrent

    def _can_acquire_now_locked(self, priority: int, mode: str) -> bool:
        if len(self._active_slots) >= self.max_concurrent:
            return False
        if mode == "master_full" and not self._background_can_enter_locked():
            return False
        if not self._waiters:
            return True
        # 只有比所有当前等待者优先级更高时才可直通
        return priority < self._waiters[0].priority

    def _evict_superseded_waiters_locked(self, repo: str, pr_number: int | None, head_sha: str, mode: str) -> int:
        evicted = 0
        kept: list[QueueTicket] = []
        for w in self._waiters:
            same_pr = pr_number is not None and w.repo == repo and w.pr_number == pr_number and w.head_sha != head_sha
            same_bg = mode == "master_full" and w.mode == "master_full" and w.repo == repo and w.head_sha != head_sha
            if same_pr or same_bg:
                w.superseded = True
                evicted += 1
            else:
                kept.append(w)
        if evicted:
            self._waiters = kept
            self._cond.notify_all()
        return evicted

    def _insert_waiter_locked(self, ticket: QueueTicket) -> int:
        idx = len(self._waiters)
        for i, existing in enumerate(self._waiters):
            if ticket.priority < existing.priority:
                idx = i
                break
        self._waiters.insert(idx, ticket)
        return idx + 1

    def try_enter(
        self,
        repo: str,
        base_sha: str,
        head_sha: str,
        *,
        priority: int = PRIORITY_NORMAL,
        pr_number: int | None = None,
        mode: str = "pr",
    ) -> tuple[QueueTicket | None, bool, int]:
        """
        尝试立即获取空执行槽，或进入有界优先级队列。
        返回 (ticket, acquired_immediately, queue_position_or_len)。
        """
        with self._cond:
            if self._draining:
                return None, False, -1
            self._evict_superseded_waiters_locked(repo, pr_number, head_sha, mode)

            if self._can_acquire_now_locked(priority, mode):
                ticket = QueueTicket(
                    self._next_id,
                    repo,
                    base_sha,
                    head_sha,
                    time.monotonic(),
                    priority=priority,
                    pr_number=pr_number,
                    mode=mode,
                )
                self._next_id += 1
                self._active_slots[ticket.ticket_id] = ticket
                return ticket, True, 0

            if len(self._waiters) >= self.max_queue:
                return None, False, len(self._waiters)

            ticket = QueueTicket(
                self._next_id,
                repo,
                base_sha,
                head_sha,
                time.monotonic(),
                priority=priority,
                pr_number=pr_number,
                mode=mode,
            )
            self._next_id += 1
            pos = self._insert_waiter_locked(ticket)
            return ticket, False, pos

    def _remove_waiter_locked(self, ticket: QueueTicket) -> None:
        ticket.cancelled = True
        try:
            self._waiters.remove(ticket)
        except ValueError:
            pass
        self._cond.notify_all()

    def _pick_next_eligible_waiter_locked(self) -> QueueTicket | None:
        if len(self._active_slots) >= self.max_concurrent:
            return None
        bg_allowed = self._background_can_enter_locked()
        for w in self._waiters:
            if w.mode == "master_full" and not bg_allowed:
                continue
            return w
        return None

    def wait_for_turn(self, ticket: QueueTicket, conn: socket.socket) -> tuple[str, float]:
        """
        在队列中等待轮到执行槽；等待期间定期发送心跳并检测断连/超期/被新提交取代。
        返回 (status, waited_seconds)：'acquired' | 'disconnected' | 'timeout' | 'superseded'。
        """
        last_heartbeat = time.monotonic()
        while True:
            now = time.monotonic()
            elapsed = now - ticket.enqueued_at

            if is_client_disconnected(conn):
                with self._cond:
                    if ticket.ticket_id in self._active_slots:
                        return "acquired", elapsed
                    self._remove_waiter_locked(ticket)
                return "disconnected", elapsed

            if elapsed >= self.max_wait_seconds:
                with self._cond:
                    if ticket.ticket_id in self._active_slots:
                        return "acquired", elapsed
                    self._remove_waiter_locked(ticket)
                return "timeout", elapsed

            with self._cond:
                if ticket.draining:
                    return "draining", elapsed
                if ticket.superseded:
                    return "superseded", elapsed
                if ticket.ticket_id in self._active_slots:
                    return "acquired", elapsed
                next_eligible = self._pick_next_eligible_waiter_locked()
                if next_eligible is ticket:
                    self._waiters.remove(ticket)
                    self._active_slots[ticket.ticket_id] = ticket
                    return "acquired", elapsed
                if ticket not in self._waiters:
                    if ticket.draining:
                        return "draining", elapsed
                    return ("superseded" if ticket.superseded else "disconnected"), elapsed

                pos = self._waiters.index(ticket) + 1
                total = len(self._waiters)
                active_cnt = len(self._active_slots)
                first_active = next(iter(self._active_slots.values()), None)
                active_head = first_active.head_sha[:12] if first_active else "none"

                remaining_wait = max(0.01, self.max_wait_seconds - elapsed)
                remaining_hb = max(0.01, self.heartbeat_seconds - (now - last_heartbeat))
                sleep_slice = min(self.poll_interval_seconds, remaining_wait, remaining_hb)
                self._cond.wait(timeout=sleep_slice)

            now_after = time.monotonic()
            if now_after - last_heartbeat >= self.heartbeat_seconds:
                last_heartbeat = now_after
                elapsed_hb = now_after - ticket.enqueued_at
                prio_label = {0: "urgent", 1: "normal", 2: "background"}.get(ticket.priority, str(ticket.priority))
                hb_line = (
                    f"[broker] QUEUED: position={pos}/{total} priority={prio_label} "
                    f"active={active_cnt}/{self.max_concurrent} "
                    f"elapsed={int(elapsed_hb)}s active_head={active_head}\n"
                )
                if not _safe_send(conn, hb_line):
                    with self._cond:
                        if ticket.ticket_id in self._active_slots:
                            self._active_slots.pop(ticket.ticket_id, None)
                            self._cond.notify_all()
                        else:
                            self._remove_waiter_locked(ticket)
                    return "disconnected", elapsed_hb

    def release(self, ticket: QueueTicket) -> None:
        with self._cond:
            if ticket.ticket_id in self._active_slots:
                self._active_slots.pop(ticket.ticket_id, None)
            else:
                try:
                    self._waiters.remove(ticket)
                except ValueError:
                    pass
            self._cond.notify_all()


VERIFICATION_QUEUE = VerificationQueue()


def _extract_label_names(pr: dict) -> list[str]:
    raw_labels = pr.get("labels") or []
    names = []
    for item in raw_labels:
        if isinstance(item, dict) and item.get("name"):
            names.append(str(item["name"]).strip().lower())
        elif isinstance(item, str) and item.strip():
            names.append(item.strip().lower())
    return names


def verify_open_pr(repo: str, base_sha: str, head_sha: str) -> VerifyResult:
    """
    独立向 Gitea API 核验是否存在指向 master 的 open PR 精确匹配 head_sha。
    动态读取 Gitea 当前最新的 live_base_sha（解决排队期间主干推进引发的 409 活锁），
    同时独立读取受控紧急标签决定队列优先级。
    """
    token = open(TOKEN_FILE, "r", encoding="utf-8").read().strip()
    ctx = ssl.create_default_context(cafile=GITEA_CACERT or None)
    url = f"{GITEA_API_BASE}/api/v1/repos/{repo}/pulls?state=open&limit=50"
    req = urllib.request.Request(url, headers={"Authorization": f"token {token}"})
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=15) as resp:
            prs = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        return VerifyResult(False, f"gitea_api_error: {exc}")

    for pr in prs:
        base = pr.get("base") or {}
        head = pr.get("head") or {}
        live_base = str(base.get("sha") or "").strip().lower()
        if base.get("ref") == "master" and head.get("sha") == head_sha and SHA_RE.match(live_base):
            labels = _extract_label_names(pr)
            is_urgent = any(lbl in URGENT_LABELS for lbl in labels)
            prio = PRIORITY_URGENT if is_urgent else PRIORITY_NORMAL
            pr_num = pr.get("number")
            rebased_note = ""
            if live_base != base_sha:
                rebased_note = f" [live_base={live_base[:12]}]"
            urgent_note = " [URGENT]" if is_urgent else ""
            return VerifyResult(
                ok=True,
                msg=f"verified open PR #{pr_num} -> master{urgent_note}{rebased_note}",
                effective_base_sha=live_base,
                pr_number=int(pr_num) if pr_num is not None else None,
                priority=prio,
                mode="pr",
            )
    return VerifyResult(False, "no matching open PR targeting master with exact head_sha")


def verify_master_head(repo: str, head_sha: str) -> VerifyResult:
    """独立向 Gitea API 核验 head_sha 是否正是 master 最新提交。"""
    token = open(TOKEN_FILE, "r", encoding="utf-8").read().strip()
    ctx = ssl.create_default_context(cafile=GITEA_CACERT or None)
    url = f"{GITEA_API_BASE}/api/v1/repos/{repo}/branches/master"
    req = urllib.request.Request(url, headers={"Authorization": f"token {token}"})
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=15) as resp:
            branch = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        return VerifyResult(False, f"gitea_api_error: {exc}", mode="master_full")

    live_master = str((branch.get("commit") or {}).get("id") or "").strip().lower()
    if live_master == head_sha and SHA_RE.match(live_master):
        return VerifyResult(
            ok=True,
            msg=f"verified master head {live_master[:12]} (master_full)",
            effective_base_sha=live_master,
            pr_number=None,
            priority=PRIORITY_BACKGROUND,
            mode="master_full",
        )
    return VerifyResult(
        False,
        f"master head mismatch: requested={head_sha[:12]} live={live_master[:12]}",
        mode="master_full",
    )


def _terminate_process_group(proc: subprocess.Popen) -> None:
    if hasattr(os, "killpg"):
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        except OSError:
            pass
        try:
            proc.wait(timeout=8)
            return
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            return
    try:
        proc.terminate()
    except OSError:
        pass


def run_supervisor_streaming(
    conn: socket.socket,
    repo: str,
    base_sha: str,
    head_sha: str,
    mode: str = "pr",
) -> int:
    repo_url = f"{GITEA_API_BASE}/{repo}.git"
    env = os.environ.copy()
    env["HAN_SUP_TOKEN_FILE"] = TOKEN_FILE
    env["HAN_SUP_MODE"] = mode
    popen_kwargs: dict = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.STDOUT,
        "env": env,
        "bufsize": 0,
    }
    if os.name != "nt":
        popen_kwargs["start_new_session"] = True

    proc = subprocess.Popen([SUPERVISOR_BIN, repo_url, base_sha, head_sha], **popen_kwargs)
    assert proc.stdout is not None
    stdout_fd = proc.stdout.fileno()
    use_select = os.name != "nt"

    try:
        while True:
            if use_select:
                try:
                    readable, _, errored = select.select([stdout_fd, conn], [], [conn], 2.0)
                except (OSError, ValueError):
                    _terminate_process_group(proc)
                    break
                if errored or (conn in readable and is_client_disconnected(conn)):
                    print(
                        f"[brokerd] client disconnected during active supervisor run ({head_sha[:12]}); terminating pgid={proc.pid}",
                        flush=True,
                    )
                    _terminate_process_group(proc)
                    break
                if stdout_fd not in readable:
                    if proc.poll() is not None:
                        rest = os.read(stdout_fd, 4096)
                        if not rest:
                            break
                        try:
                            conn.sendall(rest)
                        except (BrokenPipeError, ConnectionResetError, OSError):
                            break
                    continue
                chunk = os.read(stdout_fd, 4096)
            else:
                chunk = proc.stdout.read(4096)

            if not chunk:
                break
            try:
                conn.sendall(chunk)
            except (BrokenPipeError, ConnectionResetError, OSError):
                _terminate_process_group(proc)
                break
        return proc.wait()
    finally:
        try:
            proc.stdout.close()
        except Exception:
            pass


def _invoke_runner(runner_fn, conn: socket.socket, repo: str, base_sha: str, head_sha: str, mode: str) -> int:
    if mode == "pr":
        return runner_fn(conn, repo, base_sha, head_sha)
    try:
        return runner_fn(conn, repo, base_sha, head_sha, mode=mode)
    except TypeError:
        return runner_fn(conn, repo, base_sha, head_sha)


def handle_client(
    conn: socket.socket,
    *,
    allowed_repos: set[str] | None = None,
    verify_fn=verify_open_pr,
    verify_master_fn=verify_master_head,
    runner_fn=run_supervisor_streaming,
    queue: VerificationQueue | None = None,
    peer_uid_fn=get_peer_uid,
) -> None:
    repos = ALLOWED_REPOS if allowed_repos is None else allowed_repos
    active_queue = VERIFICATION_QUEUE if queue is None else queue
    ticket: QueueTicket | None = None
    try:
        conn.settimeout(10.0)
        data = b""
        while b"\n" not in data and len(data) < 4096:
            chunk = conn.recv(1024)
            if not chunk:
                break
            data += chunk
        conn.settimeout(None)
        line = data.split(b"\n", 1)[0].decode("utf-8", "replace").strip()
        try:
            payload = json.loads(line)
        except Exception:
            _safe_send(conn, "[broker] REJECT 400: invalid json request\nHAN_BROKER_EXIT=2\n")
            return

        repo = str(payload.get("repo", "")).strip()
        base_sha = str(payload.get("base_sha", "")).strip().lower()
        head_sha = str(payload.get("head_sha", "")).strip().lower()
        mode = str(payload.get("mode", "pr") or "pr").strip()

        if mode not in ("pr", "master_full"):
            _safe_send(conn, f"[broker] REJECT 400: unsupported mode: {mode}\nHAN_BROKER_EXIT=2\n")
            return
        if repo not in repos:
            _safe_send(conn, f"[broker] REJECT 403: repo not allowed: {repo}\nHAN_BROKER_EXIT=126\n")
            return
        if not SHA_RE.match(base_sha) or not SHA_RE.match(head_sha):
            _safe_send(conn, "[broker] REJECT 400: invalid base_sha or head_sha\nHAN_BROKER_EXIT=2\n")
            return

        if mode == "master_full":
            peer_uid = peer_uid_fn(conn)
            if peer_uid is not None and peer_uid != 0:
                _safe_send(conn, "[broker] REJECT 403: master_full requires local root peer\nHAN_BROKER_EXIT=126\n")
                return
            vres = _normalize_verify_result(verify_master_fn(repo, head_sha), head_sha, mode="master_full")
        else:
            vres = _normalize_verify_result(verify_fn(repo, base_sha, head_sha), base_sha, mode="pr")

        if not vres.ok:
            _safe_send(conn, f"[broker] REJECT 403: {vres.msg}\nHAN_BROKER_EXIT=126\n")
            return

        effective_base = vres.effective_base_sha or base_sha
        ticket, acquired_now, queue_pos = active_queue.try_enter(
            repo,
            effective_base,
            head_sha,
            priority=vres.priority,
            pr_number=vres.pr_number,
            mode=mode,
        )
        if ticket is None:
            if queue_pos < 0:
                _safe_send(
                    conn,
                    "[broker] REJECT 503: broker shutting down (draining)\n"
                    "HAN_BROKER_EXIT=75\n",
                )
                return
            active_label = (
                f"{active_queue.active_count()}/{active_queue.max_concurrent}"
                if active_queue.max_concurrent > 1
                else str(active_queue.active_count())
            )
            _safe_send(
                conn,
                f"[broker] REJECT 429: verification queue full (active={active_label}, queued={queue_pos}/{active_queue.max_queue})\n"
                "HAN_BROKER_EXIT=75\n",
            )
            return

        waited = False
        if not acquired_now:
            waited = True
            prio_label = {0: "urgent", 1: "normal", 2: "background"}.get(ticket.priority, str(ticket.priority))
            if not _safe_send(
                conn,
                f"[broker] QUEUED: {vres.msg}; position={queue_pos}/{active_queue.max_queue} "
                f"priority={prio_label} max_wait={int(active_queue.max_wait_seconds)}s\n",
            ):
                active_queue.release(ticket)
                ticket = None
                return

            status, waited_sec = active_queue.wait_for_turn(ticket, conn)
            if status == "disconnected":
                ticket = None
                return
            if status == "draining":
                _safe_send(
                    conn,
                    "[broker] REJECT 503: broker shutting down while queued\n"
                    "HAN_BROKER_EXIT=75\n",
                )
                ticket = None
                return
            if status == "superseded":
                _safe_send(
                    conn,
                    f"[broker] REJECT 409: superseded in queue by newer commit for same target\n"
                    "HAN_BROKER_EXIT=126\n",
                )
                ticket = None
                return
            if status == "timeout":
                _safe_send(
                    conn,
                    f"[broker] REJECT 504: verification queue wait timed out after {int(waited_sec)}s\n"
                    "HAN_BROKER_EXIT=124\n",
                )
                ticket = None
                return

            # 出队二次验真：若 PR 关闭或 head_sha 过期则 0 秒拒绝 409；若仅 master 推进则自动追新 live_base_sha！
            if not _safe_send(
                conn,
                f"[broker] DEQUEUED: waited={int(waited_sec)}s; re-verifying against latest master...\n",
            ):
                return
            if mode == "master_full":
                vres2 = _normalize_verify_result(verify_master_fn(repo, head_sha), head_sha, mode="master_full")
            else:
                vres2 = _normalize_verify_result(verify_fn(repo, effective_base, head_sha), effective_base, mode="pr")
            if not vres2.ok:
                _safe_send(
                    conn,
                    f"[broker] REJECT 409: PR became stale or closed while queued ({vres2.msg})\n"
                    "HAN_BROKER_EXIT=126\n",
                )
                return
            vres = vres2
            effective_base = vres.effective_base_sha or effective_base

        act_now = active_queue.active_count()
        _, q_now = active_queue.snapshot()
        print(
            f"[brokerd] START slot={act_now}/{active_queue.max_concurrent} queued={q_now} "
            f"mode={mode} prio={ticket.priority} {vres.msg} ({head_sha[:12]})",
            flush=True,
        )
        with _ACTIVE_CONNS_LOCK:
            _ACTIVE_CLIENT_CONNS.add(conn)
        if not _safe_send(
            conn,
            f"[broker] ACCEPTED: {vres.msg}; waited={str(waited).lower()}; "
            "launching root-owned 3-control-plane supervisor...\n",
        ):
            return

        rc = _invoke_runner(runner_fn, conn, repo, effective_base, head_sha, mode)
        print(
            f"[brokerd] DONE rc={rc} mode={mode} {vres.msg} ({head_sha[:12]})",
            flush=True,
        )
        _safe_send(conn, f"\nHAN_BROKER_EXIT={rc}\n")
    finally:
        with _ACTIVE_CONNS_LOCK:
            _ACTIVE_CLIENT_CONNS.discard(conn)
        if ticket is not None:
            active_queue.release(ticket)
        try:
            conn.close()
        except Exception:
            pass


def main() -> None:
    if hasattr(os, "geteuid") and os.geteuid() != 0:
        sys.exit("han-p0-brokerd must run as root")
    if not GITEA_API_BASE.startswith("https://"):
        sys.exit("HAN_BROKER_GITEA_BASE 必须是受信 HTTPS URL")
    if not TOKEN_FILE or not os.path.isfile(TOKEN_FILE):
        sys.exit("HAN_BROKER_TOKEN_FILE 必须指向受保护的只读令牌文件")

    os.makedirs(SOCK_DIR, mode=0o755, exist_ok=True)
    if os.path.exists(SOCK_PATH):
        os.unlink(SOCK_PATH)

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCK_PATH)
    os.chmod(SOCK_PATH, 0o666)
    srv.listen(32)
    print(
        f"[brokerd] listening on {SOCK_PATH} for {sorted(ALLOWED_REPOS)} "
        f"(max_concurrent={VERIFICATION_QUEUE.max_concurrent}, max_queue={VERIFICATION_QUEUE.max_queue}, "
        f"urgent_labels={sorted(URGENT_LABELS)})",
        flush=True,
    )

    stop_flag = False

    def on_sig(*_args):
        nonlocal stop_flag
        stop_flag = True
        try:
            srv.close()
        except Exception:
            pass

    signal.signal(signal.SIGTERM, on_sig)
    signal.signal(signal.SIGINT, on_sig)

    while not stop_flag:
        try:
            conn, _ = srv.accept()
        except OSError:
            break
        threading.Thread(target=handle_client, args=(conn,), daemon=True).start()

    active_remaining = VERIFICATION_QUEUE.begin_drain()
    if active_remaining > 0:
        print(
            f"[brokerd] shutting down: draining {active_remaining} active slot(s) "
            f"up to {DEFAULT_DRAIN_TIMEOUT_SECONDS}s...",
            flush=True,
        )
        drained = VERIFICATION_QUEUE.wait_until_drained(DEFAULT_DRAIN_TIMEOUT_SECONDS)
        if not drained:
            print("[brokerd] drain timeout exceeded; notifying remaining active clients (503).", flush=True)
            with _ACTIVE_CONNS_LOCK:
                remaining_conns = list(_ACTIVE_CLIENT_CONNS)
            for c in remaining_conns:
                _safe_send(c, "\n[broker] REJECT 503: broker drain timeout shutting down\nHAN_BROKER_EXIT=75\n")

    if os.path.exists(SOCK_PATH):
        try:
            os.unlink(SOCK_PATH)
        except OSError:
            pass


if __name__ == "__main__":
    main()
