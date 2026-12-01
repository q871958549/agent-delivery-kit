#!/usr/bin/env python3
"""han-p0-brokerd.py 有界 FIFO 排队、断连退队、二次验真与安全边界零外网单测。"""
import importlib.util
import json
from pathlib import Path
import socket
import threading
import time
import unittest


def load_broker_module():
    module_path = Path(__file__).with_name("han-p0-brokerd.py")
    spec = importlib.util.spec_from_file_location("han_p0_brokerd", module_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


BROKER = load_broker_module()
REPO = "acme/demo-platform"
BASE_A = "a" * 40
HEAD_1 = "1" * 40
HEAD_2 = "2" * 40
HEAD_3 = "3" * 40


def _read_all(sock: socket.socket, timeout: float = 5.0) -> str:
    sock.settimeout(timeout)
    chunks = []
    while True:
        try:
            data = sock.recv(4096)
        except socket.timeout:
            break
        if not data:
            break
        chunks.append(data)
    return b"".join(chunks).decode("utf-8", "replace")


def _send_request(
    payload_text: str,
    *,
    queue,
    verify_fn,
    runner_fn,
    allowed_repos=None,
) -> tuple[socket.socket, threading.Thread]:
    client_sock, server_sock = socket.socketpair()
    thread = threading.Thread(
        target=BROKER.handle_client,
        args=(server_sock,),
        kwargs={
            "allowed_repos": allowed_repos if allowed_repos is not None else {REPO},
            "verify_fn": verify_fn,
            "runner_fn": runner_fn,
            "queue": queue,
        },
        daemon=True,
    )
    thread.start()
    client_sock.sendall(payload_text.encode("utf-8"))
    return client_sock, thread


class HanP0BrokerdQueueTests(unittest.TestCase):
    def test_security_rejections_before_queue(self):
        queue = BROKER.VerificationQueue(max_queue=2)
        runner_called = []

        def fake_verify(_repo, _base, _head):
            return False, "no matching open PR"

        def fake_runner(_conn, _repo, _base, head):
            runner_called.append(head)
            return 0

        cases = [
            ("not-json\n", "REJECT 400", "HAN_BROKER_EXIT=2"),
            (
                json.dumps({"repo": "OTHER/Repo", "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
                "REJECT 403",
                "HAN_BROKER_EXIT=126",
            ),
            (
                json.dumps({"repo": REPO, "base_sha": "short", "head_sha": HEAD_1}) + "\n",
                "REJECT 400",
                "HAN_BROKER_EXIT=2",
            ),
            (
                json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
                "REJECT 403",
                "HAN_BROKER_EXIT=126",
            ),
        ]

        for payload, expected_reject, expected_exit in cases:
            client, thread = _send_request(
                payload,
                queue=queue,
                verify_fn=fake_verify,
                runner_fn=fake_runner,
            )
            try:
                output = _read_all(client)
            finally:
                client.close()
                thread.join(timeout=3)
            self.assertIn(expected_reject, output)
            self.assertIn(expected_exit, output)

        self.assertEqual(runner_called, [])
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_fifo_queue_serializes_concurrent_prs_with_heartbeat(self):
        queue = BROKER.VerificationQueue(
            max_queue=4,
            max_wait_seconds=10.0,
            heartbeat_seconds=0.04,
            poll_interval_seconds=0.01,
        )
        run_order: list[str] = []
        pr1_started = threading.Event()
        release_pr1 = threading.Event()
        pr2_queued = threading.Event()

        def fake_verify(_repo, _base, head):
            return True, f"verified head={head[:6]}"

        def fake_runner(conn, _repo, _base, head):
            run_order.append(head)
            conn.sendall(f"running {head[:6]}\n".encode("utf-8"))
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        # 确保 PR #2 先进入队列，再送 PR #3 验证严格 FIFO
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            _, qlen = queue.snapshot()
            if qlen == 1:
                pr2_queued.set()
                break
            time.sleep(0.01)
        self.assertTrue(pr2_queued.is_set())

        c3, t3 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_3}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        # 等待至少一次心跳周期再放行 PR #1
        time.sleep(0.12)
        release_pr1.set()

        out1 = _read_all(c1)
        out2 = _read_all(c2)
        out3 = _read_all(c3)
        for sock, th in ((c1, t1), (c2, t2), (c3, t3)):
            sock.close()
            th.join(timeout=3.0)

        self.assertEqual(run_order, [HEAD_1, HEAD_2, HEAD_3])
        self.assertIn("waited=false", out1)
        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertIn("[broker] QUEUED:", out2)
        self.assertIn("position=1/4", out2)
        self.assertIn("[broker] DEQUEUED:", out2)
        self.assertIn("waited=true", out2)
        self.assertIn("HAN_BROKER_EXIT=0", out2)
        self.assertIn("[broker] QUEUED:", out3)
        self.assertIn("HAN_BROKER_EXIT=0", out3)
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_queue_full_returns_429_exit_75(self):
        queue = BROKER.VerificationQueue(
            max_queue=1,
            max_wait_seconds=5.0,
            heartbeat_seconds=0.5,
            poll_interval_seconds=0.01,
        )
        pr1_started = threading.Event()
        release_pr1 = threading.Event()

        def fake_verify(_repo, _base, head):
            return True, f"verified {head[:6]}"

        def fake_runner(_conn, _repo, _base, head):
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)
        self.assertEqual(queue.snapshot()[1], 1)

        c3, t3 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_3}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        out3 = _read_all(c3)
        c3.close()
        t3.join(timeout=3.0)

        release_pr1.set()
        out1 = _read_all(c1)
        out2 = _read_all(c2)
        for sock, th in ((c1, t1), (c2, t2)):
            sock.close()
            th.join(timeout=3.0)

        self.assertIn("REJECT 429: verification queue full (active=1, queued=1/1)", out3)
        self.assertIn("HAN_BROKER_EXIT=75", out3)
        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertIn("HAN_BROKER_EXIT=0", out2)
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_disconnected_waiter_is_evicted_and_never_runs_supervisor(self):
        queue = BROKER.VerificationQueue(
            max_queue=4,
            max_wait_seconds=5.0,
            heartbeat_seconds=0.05,
            poll_interval_seconds=0.01,
        )
        pr1_started = threading.Event()
        release_pr1 = threading.Event()
        executed: list[str] = []

        def fake_verify(_repo, _base, head):
            return True, f"verified {head[:6]}"

        def fake_runner(_conn, _repo, _base, head):
            executed.append(head)
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)
        self.assertEqual(queue.snapshot()[1], 1)

        # 模拟 Gitea cancel-in-progress 断开 PR #2 连接
        c2.close()
        t2.join(timeout=3.0)
        self.assertFalse(t2.is_alive())
        self.assertEqual(queue.snapshot()[1], 0)

        c3, t3 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_3}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)

        release_pr1.set()
        out1 = _read_all(c1)
        out3 = _read_all(c3)
        for sock, th in ((c1, t1), (c3, t3)):
            sock.close()
            th.join(timeout=3.0)

        self.assertEqual(executed, [HEAD_1, HEAD_3])
        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertIn("HAN_BROKER_EXIT=0", out3)
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_stale_pr_after_queue_wait_rejected_before_supervisor(self):
        queue = BROKER.VerificationQueue(
            max_queue=4,
            max_wait_seconds=5.0,
            heartbeat_seconds=0.5,
            poll_interval_seconds=0.01,
        )
        pr1_started = threading.Event()
        release_pr1 = threading.Event()
        pr2_still_valid = {"ok": True}
        executed: list[str] = []

        def fake_verify(_repo, _base, head):
            if head == HEAD_2 and not pr2_still_valid["ok"]:
                return False, "base_sha outdated after PR #1 merged"
            return True, f"verified {head[:6]}"

        def fake_runner(_conn, _repo, _base, head):
            executed.append(head)
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)

        # 模拟排队期间 PR #1 合入导致 PR #2 基线过时
        pr2_still_valid["ok"] = False
        release_pr1.set()

        out1 = _read_all(c1)
        out2 = _read_all(c2)
        for sock, th in ((c1, t1), (c2, t2)):
            sock.close()
            th.join(timeout=3.0)

        self.assertEqual(executed, [HEAD_1])
        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertIn("[broker] DEQUEUED:", out2)
        self.assertIn("REJECT 409: PR became stale or closed while queued", out2)
        self.assertIn("HAN_BROKER_EXIT=126", out2)
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_queue_wait_timeout_returns_504_exit_124(self):
        queue = BROKER.VerificationQueue(
            max_queue=2,
            max_wait_seconds=0.12,
            heartbeat_seconds=0.5,
            poll_interval_seconds=0.01,
        )
        pr1_started = threading.Event()
        release_pr1 = threading.Event()

        def fake_verify(_repo, _base, head):
            return True, f"verified {head[:6]}"

        def fake_runner(_conn, _repo, _base, head):
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        out2 = _read_all(c2)
        c2.close()
        t2.join(timeout=3.0)

        release_pr1.set()
        out1 = _read_all(c1)
        c1.close()
        t1.join(timeout=3.0)

        self.assertIn("REJECT 504: verification queue wait timed out", out2)
        self.assertIn("HAN_BROKER_EXIT=124", out2)
        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_max_queue_zero_preserves_legacy_immediate_429(self):
        queue = BROKER.VerificationQueue(max_queue=0)
        pr1_started = threading.Event()
        release_pr1 = threading.Event()

        def fake_verify(_repo, _base, head):
            return True, f"verified {head[:6]}"

        def fake_runner(_conn, _repo, _base, head):
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        out2 = _read_all(c2)
        c2.close()
        t2.join(timeout=3.0)

        release_pr1.set()
        out1 = _read_all(c1)
        c1.close()
        t1.join(timeout=3.0)

        self.assertIn("REJECT 429: verification queue full (active=1, queued=0/0)", out2)
        self.assertIn("HAN_BROKER_EXIT=75", out2)
        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_active_runner_exception_still_releases_slot_for_next_waiter(self):
        queue = BROKER.VerificationQueue(
            max_queue=2,
            max_wait_seconds=5.0,
            heartbeat_seconds=0.5,
            poll_interval_seconds=0.01,
        )
        pr1_started = threading.Event()
        release_pr1 = threading.Event()
        executed: list[str] = []

        def fake_verify(_repo, _base, head):
            return True, f"verified {head[:6]}"

        def fake_runner(_conn, _repo, _base, head):
            executed.append(head)
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
                return 143
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)

        release_pr1.set()
        out1 = _read_all(c1)
        out2 = _read_all(c2)
        for sock, th in ((c1, t1), (c2, t2)):
            sock.close()
            th.join(timeout=3.0)

        self.assertEqual(executed, [HEAD_1, HEAD_2])
        self.assertIn("HAN_BROKER_EXIT=143", out1)
        self.assertIn("HAN_BROKER_EXIT=0", out2)
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_multi_concurrent_slots_parallel_and_fifo_overflow(self):
        queue = BROKER.VerificationQueue(
            max_concurrent=3,
            max_queue=1,
            max_wait_seconds=5.0,
            heartbeat_seconds=0.05,
            poll_interval_seconds=0.02,
        )
        running = 0
        peak_running = 0
        lock = threading.Lock()
        all_three_started = threading.Event()
        release_all = threading.Event()
        started_heads = []

        def fake_verify(_repo, _base, head):
            return True, f"verified {head[:6]}"

        def fake_runner(_conn, _repo, _base, head):
            nonlocal running, peak_running
            with lock:
                running += 1
                peak_running = max(peak_running, running)
                started_heads.append(head)
                if running == 3:
                    all_three_started.set()
            release_all.wait(timeout=5.0)
            with lock:
                running -= 1
            return 0

        heads = [f"{i}" * 40 for i in range(1, 6)]
        active_clients = [
            _send_request(
                json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": h}) + "\n",
                queue=queue,
                verify_fn=fake_verify,
                runner_fn=fake_runner,
            )
            for h in heads[:3]
        ]
        self.assertTrue(all_three_started.wait(timeout=3.0))
        self.assertEqual(peak_running, 3)
        self.assertEqual(queue.active_count(), 3)

        # 第 4 路进入 FIFO 队列，第 5 路超过 max_queue=1 被 429 拒绝
        c4, t4 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": heads[3]}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)

        c5, t5 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": heads[4]}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        out5 = _read_all(c5)
        c5.close()
        t5.join(timeout=3.0)
        self.assertIn("REJECT 429", out5)
        self.assertIn("active=3/3", out5)
        self.assertIn("HAN_BROKER_EXIT=75", out5)

        release_all.set()
        outputs = []
        for sock, th in active_clients + [(c4, t4)]:
            outputs.append(_read_all(sock))
            sock.close()
            th.join(timeout=3.0)

        for out in outputs:
            self.assertIn("HAN_BROKER_EXIT=0", out)
        self.assertIn("QUEUED:", outputs[3])
        self.assertIn("DEQUEUED:", outputs[3])
        self.assertIn(heads[3], started_heads)
        self.assertNotIn(heads[4], started_heads)
        self.assertEqual(queue.active_count(), 0)
        self.assertEqual(queue.snapshot(), (None, 0))

    def test_live_base_rebase_eliminates_409_livelock_after_master_advances(self):
        """排队期间 master 推进，PR head 未变时应动态追新 live_base_sha 而非 409 清零。"""
        queue = BROKER.VerificationQueue(max_queue=4, max_wait_seconds=5.0, heartbeat_seconds=0.5, poll_interval_seconds=0.01)
        pr1_started = threading.Event()
        release_pr1 = threading.Event()
        live_base = {"sha": BASE_A}
        observed_calls: list[tuple[str, str]] = []

        def fake_verify(_repo, _base, head):
            return BROKER.VerifyResult(
                ok=True,
                msg=f"verified open PR -> master [live_base={live_base['sha'][:12]}]",
                effective_base_sha=live_base["sha"],
                pr_number=1 if head == HEAD_1 else 2,
                priority=BROKER.PRIORITY_NORMAL,
            )

        def fake_runner(_conn, _repo, base, head):
            observed_calls.append((base, head))
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)

        # 模拟排队期间 PR #1 合入推进了 master 到新 SHA
        new_master = "b" * 40
        live_base["sha"] = new_master
        release_pr1.set()

        out1 = _read_all(c1)
        out2 = _read_all(c2)
        for sock, th in ((c1, t1), (c2, t2)):
            sock.close()
            th.join(timeout=3.0)

        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertIn("HAN_BROKER_EXIT=0", out2)
        self.assertNotIn("REJECT 409", out2)
        self.assertEqual(observed_calls, [(BASE_A, HEAD_1), (new_master, HEAD_2)])

    def test_urgent_priority_pr_preempts_normal_and_background_waiters(self):
        """受控紧急标签 PR 排在普通 PR 与 master_full 前面优先出槽。"""
        queue = BROKER.VerificationQueue(max_queue=6, max_wait_seconds=5.0, heartbeat_seconds=0.5, poll_interval_seconds=0.01)
        pr1_started = threading.Event()
        release_pr1 = threading.Event()
        run_order: list[str] = []

        def fake_verify(_repo, base, head):
            if head == HEAD_3:
                return BROKER.VerifyResult(True, "verified urgent PR #8", base, pr_number=8, priority=BROKER.PRIORITY_URGENT)
            return BROKER.VerifyResult(True, f"verified normal {head[:6]}", base, pr_number=1 if head == HEAD_1 else 2, priority=BROKER.PRIORITY_NORMAL)

        def fake_master_verify(_repo, head):
            return BROKER.VerifyResult(True, "verified master", head, priority=BROKER.PRIORITY_BACKGROUND, mode="master_full")

        def fake_runner(_conn, _repo, _base, head, mode="pr"):
            run_order.append(f"{mode}:{head[:4]}")
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        # 先入队 background master_full，再入队 normal PR #2，最后入队 urgent PR #8
        bg_sha = "f" * 40
        client_bg, server_bg = socket.socketpair()
        t_bg = threading.Thread(
            target=BROKER.handle_client,
            args=(server_bg,),
            kwargs={
                "allowed_repos": {REPO},
                "verify_fn": fake_verify,
                "verify_master_fn": fake_master_verify,
                "runner_fn": fake_runner,
                "queue": queue,
                "peer_uid_fn": lambda _c: 0,
            },
            daemon=True,
        )
        t_bg.start()
        client_bg.sendall((json.dumps({"repo": REPO, "base_sha": bg_sha, "head_sha": bg_sha, "mode": "master_full"}) + "\n").encode("utf-8"))
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        while time.monotonic() < deadline and queue.snapshot()[1] < 2:
            time.sleep(0.01)

        c3, t3 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_3}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        while time.monotonic() < deadline and queue.snapshot()[1] < 3:
            time.sleep(0.01)

        release_pr1.set()
        for sock, th in ((c1, t1), (c2, t2), (c3, t3), (client_bg, t_bg)):
            out = _read_all(sock)
            self.assertIn("HAN_BROKER_EXIT=0", out)
            sock.close()
            th.join(timeout=3.0)

        self.assertEqual(run_order, ["pr:1111", "pr:3333", "pr:2222", "master_full:ffff"])

    def test_newer_commit_for_same_pr_evicts_queued_older_commit(self):
        """同一 PR 在排队期间推送新提交时，旧提交立刻被驱逐让出队列。"""
        queue = BROKER.VerificationQueue(max_queue=4, max_wait_seconds=5.0, heartbeat_seconds=0.5, poll_interval_seconds=0.01)
        pr1_started = threading.Event()
        release_pr1 = threading.Event()
        executed: list[str] = []

        def fake_verify(_repo, base, head):
            pr_num = 1 if head == HEAD_1 else 15
            return BROKER.VerifyResult(True, f"verified PR #{pr_num}", base, pr_number=pr_num)

        def fake_runner(_conn, _repo, _base, head):
            executed.append(head)
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        # PR #15 旧提交 HEAD_2 先入队
        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)

        # PR #15 新提交 HEAD_3 入队，立刻驱逐队列中的 HEAD_2
        c3, t3 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_3}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        out2 = _read_all(c2)
        c2.close()
        t2.join(timeout=3.0)
        self.assertIn("superseded in queue", out2)
        self.assertIn("HAN_BROKER_EXIT=126", out2)

        release_pr1.set()
        out1 = _read_all(c1)
        out3 = _read_all(c3)
        for sock, th in ((c1, t1), (c3, t3)):
            sock.close()
            th.join(timeout=3.0)

        self.assertEqual(executed, [HEAD_1, HEAD_3])
        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertIn("HAN_BROKER_EXIT=0", out3)

    def test_master_full_rejects_non_root_peer_uid(self):
        """非 root 对端进程禁止发起 master_full 请求，防止不受信容器滥用全量算力。"""
        queue = BROKER.VerificationQueue(max_queue=2)
        called = []

        client_sock, server_sock = socket.socketpair()
        th = threading.Thread(
            target=BROKER.handle_client,
            args=(server_sock,),
            kwargs={
                "allowed_repos": {REPO},
                "verify_master_fn": lambda _r, h: BROKER.VerifyResult(True, "ok", h, mode="master_full"),
                "runner_fn": lambda *_a, **_kw: (called.append(1) or 0),
                "queue": queue,
                "peer_uid_fn": lambda _c: 1002,
            },
            daemon=True,
        )
        th.start()
        client_sock.sendall((json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": BASE_A, "mode": "master_full"}) + "\n").encode("utf-8"))
        out = _read_all(client_sock)
        client_sock.close()
        th.join(timeout=3.0)

        self.assertIn("REJECT 403: master_full requires local root peer", out)
        self.assertIn("HAN_BROKER_EXIT=126", out)
        self.assertEqual(called, [])

    def test_silent_supervisor_terminated_immediately_on_client_disconnect(self):
        """Stage 5 静默期间客户端断连（cancel-in-progress），Broker 须秒级杀掉子进程组防僵尸空烧。"""
        import os
        import tempfile

        if os.name == "nt":
            self.skipTest("POSIX select on pipe+socket 仅在 Linux 控制面运行")

        with tempfile.NamedTemporaryFile("w", delete=False) as tf:
            tf.write("#!/bin/sh\nsleep 30\n")
            fake_sup = tf.name
        os.chmod(fake_sup, 0o700)
        old_sup = BROKER.SUPERVISOR_BIN
        BROKER.SUPERVISOR_BIN = fake_sup
        try:
            client_sock, server_sock = socket.socketpair()
            t0 = time.monotonic()
            rc_holder = []

            def run():
                rc_holder.append(BROKER.run_supervisor_streaming(server_sock, REPO, BASE_A, HEAD_1))

            th = threading.Thread(target=run, daemon=True)
            th.start()
            time.sleep(0.15)
            client_sock.close()
            th.join(timeout=5.0)
            elapsed = time.monotonic() - t0
            server_sock.close()

            self.assertFalse(th.is_alive())
            self.assertLess(elapsed, 4.0)
            self.assertEqual(len(rc_holder), 1)
            self.assertNotEqual(rc_holder[0], 0)
        finally:
            BROKER.SUPERVISOR_BIN = old_sup
            Path(fake_sup).unlink(missing_ok=True)

    def test_master_full_reserves_last_slot_for_pr_when_multi_concurrent(self):
        """多执行槽下 master_full 不得占满最后一个 PR 槽位，随后到达的 PR 仍可直通运行。"""
        queue = BROKER.VerificationQueue(max_concurrent=3, max_queue=4, max_wait_seconds=5.0, heartbeat_seconds=0.5, poll_interval_seconds=0.01)
        pr1_started = threading.Event()
        pr2_started = threading.Event()
        pr3_started = threading.Event()
        bg_started = threading.Event()
        release_prs = threading.Event()
        run_order: list[str] = []

        def fake_verify(_repo, base, head):
            pr_num = {HEAD_1: 1, HEAD_2: 2, HEAD_3: 3}.get(head, 99)
            return BROKER.VerifyResult(True, f"verified PR #{pr_num}", base, pr_number=pr_num)

        def fake_master_verify(_repo, head):
            return BROKER.VerifyResult(True, "ok", head, priority=BROKER.PRIORITY_BACKGROUND, mode="master_full")

        def fake_runner(_conn, _repo, _base, head, mode="pr"):
            run_order.append(f"{mode}:{head[:4]}")
            if head == HEAD_1:
                pr1_started.set()
                release_prs.wait(timeout=5.0)
            elif head == HEAD_2:
                pr2_started.set()
                release_prs.wait(timeout=5.0)
            elif head == HEAD_3:
                pr3_started.set()
                release_prs.wait(timeout=5.0)
            else:
                bg_started.set()
            return 0

        c1, t1 = _send_request(json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n", queue=queue, verify_fn=fake_verify, runner_fn=fake_runner)
        c2, t2 = _send_request(json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n", queue=queue, verify_fn=fake_verify, runner_fn=fake_runner)
        self.assertTrue(pr1_started.wait(timeout=3.0))
        self.assertTrue(pr2_started.wait(timeout=3.0))

        # 已有 2/3 槽占用，此时 master_full 不得抢占第 3 槽
        bg_sha = "f" * 40
        client_bg, server_bg = socket.socketpair()
        t_bg = threading.Thread(
            target=BROKER.handle_client,
            args=(server_bg,),
            kwargs={
                "allowed_repos": {REPO},
                "verify_fn": fake_verify,
                "verify_master_fn": fake_master_verify,
                "runner_fn": fake_runner,
                "queue": queue,
                "peer_uid_fn": lambda _c: 0,
            },
            daemon=True,
        )
        t_bg.start()
        client_bg.sendall((json.dumps({"repo": REPO, "base_sha": bg_sha, "head_sha": bg_sha, "mode": "master_full"}) + "\n").encode("utf-8"))
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)
        self.assertFalse(bg_started.is_set())

        # 第 3 个 PR 到达时应绕过排队的 master_full 直接进入第 3 槽
        c3, t3 = _send_request(json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_3}) + "\n", queue=queue, verify_fn=fake_verify, runner_fn=fake_runner)
        self.assertTrue(pr3_started.wait(timeout=3.0))
        self.assertFalse(bg_started.is_set())

        release_prs.set()
        for sock, th in ((c1, t1), (c2, t2), (c3, t3), (client_bg, t_bg)):
            out = _read_all(sock)
            self.assertIn("HAN_BROKER_EXIT=0", out)
            sock.close()
            th.join(timeout=3.0)
        self.assertTrue(bg_started.is_set())
        self.assertEqual(run_order[-1], "master_full:ffff")

    def test_graceful_drain_finishes_active_rejects_waiters_and_new_requests(self):
        """停机排空期间：在途执行槽正常跑完拿 exit=0，排队中及新请求立即收到 503 + exit=75。"""
        queue = BROKER.VerificationQueue(
            max_concurrent=1,
            max_queue=4,
            max_wait_seconds=10.0,
            heartbeat_seconds=0.5,
            poll_interval_seconds=0.01,
        )
        pr1_started = threading.Event()
        release_pr1 = threading.Event()

        def fake_verify(_repo, base, head):
            return BROKER.VerifyResult(True, f"verified {head[:6]}", base, pr_number=1)

        def fake_runner(_conn, _repo, _base, head):
            if head == HEAD_1:
                pr1_started.set()
                release_pr1.wait(timeout=5.0)
            return 0

        c1, t1 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_1}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        self.assertTrue(pr1_started.wait(timeout=3.0))

        c2, t2 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_2}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and queue.snapshot()[1] < 1:
            time.sleep(0.01)
        self.assertEqual(queue.snapshot()[1], 1)

        active_cnt = queue.begin_drain()
        self.assertEqual(active_cnt, 1)
        self.assertTrue(queue.is_draining())

        # 排空中新到的请求应立刻收到 503
        c3, t3 = _send_request(
            json.dumps({"repo": REPO, "base_sha": BASE_A, "head_sha": HEAD_3}) + "\n",
            queue=queue,
            verify_fn=fake_verify,
            runner_fn=fake_runner,
        )
        out2 = _read_all(c2)
        out3 = _read_all(c3)
        c2.close()
        c3.close()
        t2.join(timeout=3.0)
        t3.join(timeout=3.0)
        self.assertIn("REJECT 503", out2)
        self.assertIn("HAN_BROKER_EXIT=75", out2)
        self.assertIn("REJECT 503", out3)
        self.assertIn("HAN_BROKER_EXIT=75", out3)

        # 在途 PR #1 尚未释放时，短超时 wait_until_drained 返回 False
        self.assertFalse(queue.wait_until_drained(0.05))

        # 放行 PR #1 后应完整结束并通知排空完成
        release_pr1.set()
        self.assertTrue(queue.wait_until_drained(3.0))
        out1 = _read_all(c1)
        c1.close()
        t1.join(timeout=3.0)
        self.assertIn("HAN_BROKER_EXIT=0", out1)
        self.assertEqual(queue.active_count(), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
