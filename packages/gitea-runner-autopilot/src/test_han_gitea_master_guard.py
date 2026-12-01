#!/usr/bin/env python3
"""han-gitea-master-guard.py 误报拦截、摘要提取、日志归档与告警去重单测。"""
import importlib.util
from pathlib import Path
import tempfile
import unittest


def load_guard_module():
    p = Path(__file__).with_name("han-gitea-master-guard.py")
    spec = importlib.util.spec_from_file_location("han_gitea_master_guard", p)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


GUARD = load_guard_module()


class HanGiteaMasterGuardTests(unittest.TestCase):
    def test_broker_reject_before_accept_is_deferred_never_false_critical(self):
        self.assertEqual(
            GUARD.classify_broker_outcome(
                126,
                False,
                "[broker] REJECT 403: no matching open PR targeting master with exact (base_sha, head_sha)",
            ),
            "deferred",
        )
        self.assertEqual(
            GUARD.classify_broker_outcome(75, False, "[broker] REJECT 429: verification queue full"),
            "deferred",
        )
        self.assertEqual(
            GUARD.classify_broker_outcome(124, False, "[broker] REJECT 504: verification queue wait timed out"),
            "deferred",
        )

    def test_accepted_zero_exit_is_passed(self):
        self.assertEqual(GUARD.classify_broker_outcome(0, True, "[supervisor] ALL STAGES PASSED"), "passed")

    def test_accepted_nonzero_exit_is_real_failure(self):
        self.assertEqual(GUARD.classify_broker_outcome(1, True, "Failed: 1 test failed"), "failed")

    def test_master_advanced_race_condition_is_deferred_never_false_critical(self):
        self.assertEqual(
            GUARD.classify_broker_outcome(
                1,
                True,
                "han-p0-supervisor: master_full 目标非最新 origin/master: head=ff690b11 origin/master=3f089a8b",
            ),
            "deferred",
        )

    def test_extract_failure_details_ignores_vstest_noise_and_keeps_failed_test(self):
        log_text = "\n".join(
            [
                "[supervisor] ==> Stage 5: 并行测试与契约",
                "================ STAGE 5 CONTAINER: backend (exit=1) ================",
                "  Failed AcmePlatform.Identity.ItRolePermissionDataSeedContributorTests.ItRole_Should_Have_Core_Permissions [450 ms]",
                "  Error Message:",
                "   Shouldly.ShouldAssertException : grantedNames should contain SopMorningRead",
                "Failed!  - Failed:     1, Passed:  1020, Skipped:     0, Total:  1021, Duration: 18 m - AcmePlatform.EntityFrameworkCore.Tests.dll (net10.0)",
                "VSTEST_ARTIFACTS_DIRECTORY environment variable was not found, falling back to a user-private temporary",
                "directory. This is most likely caused by an outdated Microsoft.NET.Test.Sdk package reference in the test project.",
            ]
        )
        summary, fingerprint = GUARD.extract_failure_details(log_text)
        self.assertIn("Stage 5/backend(exit=1)", summary)
        self.assertIn("ItRole_Should_Have_Core_Permissions", summary)
        self.assertIn("Failed!  - Failed:     1", summary)
        self.assertNotIn("VSTEST_ARTIFACTS_DIRECTORY", summary)
        self.assertNotIn("Microsoft.NET.Test.Sdk", summary)
        self.assertEqual(
            fingerprint,
            "Stage 5/backend|tests:AcmePlatform.Identity.ItRolePermissionDataSeedContributorTests.ItRole_Should_Have_Core_Permissions",
        )

    def test_extract_failure_details_ignores_ef_dbcommand_noise_in_stage3(self):
        log_text = "\n".join(
            [
                "[supervisor] ==> Stage 3: 受限迁移执行",
                "Failed executing DbCommand (67ms) [Parameters=[], CommandType='Text', CommandTimeout='120']",
                "SELECT 1 FROM \"__EFMigrationsHistory\"",
                "han-p0-supervisor: Stage 3 migration failed on PG18",
            ]
        )
        summary, fingerprint = GUARD.extract_failure_details(log_text)
        self.assertEqual(summary, "[Stage 3] Stage 3 migration failed on PG18")
        self.assertNotIn("DbCommand", summary)
        self.assertNotIn("tests:", fingerprint)
        self.assertIn("Stage 3|err:", fingerprint)

    def test_extract_tested_sha_parses_master_full_sha_with_fallback(self):
        sha1 = "a" * 40
        sha2 = "b" * 40
        log_text = f"[supervisor] ==> Stage 0\nmaster_full_sha={sha1.upper()}\n"
        self.assertEqual(GUARD.extract_tested_sha(log_text, sha2), sha1)
        self.assertEqual(GUARD.extract_tested_sha("no sha line here", sha2), sha2)

    def test_archive_failed_log_writes_last_failed_and_rotates_old_archives(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            log_file = state_dir / "last-run.log"
            sha = "1234567890abcdef" + "0" * 24

            for idx in range(4):
                log_file.write_text(f"run-{idx}\n", encoding="utf-8")
                archived = GUARD.archive_failed_log(
                    log_file,
                    state_dir,
                    sha,
                    now_ts=1700000000 + idx * 60,
                    max_keep=2,
                )
                self.assertIsNotNone(archived)

            failed_files = sorted((state_dir / "failed").glob("*.log"))
            self.assertEqual(len(failed_files), 2)
            self.assertEqual((state_dir / "last-failed.log").read_text(encoding="utf-8"), "run-3\n")
            self.assertEqual(failed_files[-1].read_text(encoding="utf-8"), "run-3\n")

    def test_should_send_failure_alert_branches(self):
        sha_old = "a" * 40
        sha_new = "b" * 40
        fp1 = "Stage 5/backend|tests:TestA"
        fp2 = "Stage 5/backend|tests:TestB"
        now = 1700020000

        # 1. 过期快照抑制
        self.assertEqual(
            GUARD.should_send_failure_alert({}, sha_old, sha_new, fp1, now),
            (False, "superseded_by_newer_master"),
        )
        # 2. 首次转红立刻发送（兼容无 alert_active 字段的旧状态）
        self.assertEqual(
            GUARD.should_send_failure_alert({"status": "ok"}, sha_old, sha_old, fp1, now),
            (True, "first_failure"),
        )
        self.assertEqual(
            GUARD.should_send_failure_alert({}, sha_old, sha_old, fp1, now),
            (True, "first_failure"),
        )
        # 3. 连续红灯同指纹 4 小时内抑制
        prev_active = {
            "status": "fail",
            "alert_active": True,
            "failure_key": fp1,
            "last_alert_at": now - 600,
        }
        self.assertEqual(
            GUARD.should_send_failure_alert(prev_active, sha_old, sha_old, fp1, now),
            (False, "same_failure_within_cooldown"),
        )
        # 4. 连续红灯出现新失败指纹立刻发送
        self.assertEqual(
            GUARD.should_send_failure_alert(prev_active, sha_old, sha_old, fp2, now),
            (True, "new_failure_fingerprint"),
        )
        # 5. 连续红灯同指纹超过 4 小时冷却期再次提醒
        prev_expired = {
            "status": "fail",
            "alert_active": True,
            "failure_key": fp1,
            "last_alert_at": now - GUARD.REPEAT_ALERT_INTERVAL_SECONDS,
        }
        self.assertEqual(
            GUARD.should_send_failure_alert(prev_expired, sha_old, sha_old, fp1, now),
            (True, "repeat_cooldown_elapsed"),
        )
        # 6. 兼容旧版 state.json（无 alert_active，有 status=fail，视为活跃且指纹变更触发告警）
        legacy_fail = {"status": "fail", "at": now - 300}
        self.assertEqual(
            GUARD.should_send_failure_alert(legacy_fail, sha_old, sha_old, fp1, now),
            (True, "new_failure_fingerprint"),
        )

    def test_stream_interrupt_and_503_are_deferred_even_when_accepted(self):
        """已放行但 Broker 重启/断流或返回 503 时必须判定为 deferred，绝不误报测试失败。"""
        self.assertEqual(
            GUARD.classify_broker_outcome(1, True, "broker stream ended without HAN_BROKER_EXIT"),
            "deferred",
        )
        self.assertEqual(
            GUARD.classify_broker_outcome(
                1,
                True,
                "test_retention_gc_keeps_current_and_previous ...\n[broker] STREAM_INTERRUPTED: broker stream ended without HAN_BROKER_EXIT",
            ),
            "deferred",
        )
        self.assertEqual(
            GUARD.classify_broker_outcome(
                75,
                True,
                "[broker] REJECT 503: broker drain timeout shutting down",
            ),
            "deferred",
        )
        self.assertTrue(GUARD.is_stream_interrupt_tail("broker stream ended without HAN_BROKER_EXIT"))
        self.assertTrue(GUARD.is_stream_interrupt_tail("[broker] REJECT 503: broker shutting down"))
        self.assertFalse(GUARD.is_stream_interrupt_tail("Failed: 1 test failed"))

    def test_extract_failure_details_captures_python_unittest_failures(self):
        log_text = "\n".join(
            [
                "[supervisor] ==> Stage 0.5: 全员必跑仓内轻量静态、脚本守卫与 gitleaks 防泄漏扫描",
                "--- guard: unittest gitea-control-plane ---",
                "test_alpha (test_demo.DemoTests.test_alpha) ... ok",
                "test_beta (test_demo.DemoTests.test_beta) ... FAIL",
                "======================================================================",
                "FAIL: test_beta (test_demo.DemoTests.test_beta)",
                "----------------------------------------------------------------------",
                "AssertionError: 1 != 2",
                "----------------------------------------------------------------------",
                "Ran 2 tests in 0.123s",
                "FAILED (failures=1)",
            ]
        )
        summary, fingerprint = GUARD.extract_failure_details(log_text)
        self.assertIn("Stage 0.5", summary)
        self.assertIn("test_beta (test_demo.DemoTests.test_beta)", summary)
        self.assertIn("FAILED (failures=1)", summary)
        self.assertIn("Stage 0.5|err:test_beta", fingerprint)

    def test_format_failure_alert_description_distinguishes_early_stages(self):
        early_desc = GUARD.format_failure_alert_description(
            "3592d2b3873a" + "0" * 28,
            1,
            16,
            "[Stage 0.5] test_beta (test_demo.DemoTests.test_beta)",
            "/var/lib/han-gitea/master-guard/failed/x.log",
        )
        self.assertIn("前置阶段失败", early_desc)
        self.assertNotIn("107 类 Slow", early_desc)

        late_desc = GUARD.format_failure_alert_description(
            "3592d2b3873a" + "0" * 28,
            1,
            420,
            "[Stage 5/backend(exit=1)] 失败用例(1): TestA",
            "/var/lib/han-gitea/master-guard/failed/y.log",
        )
        self.assertIn("全量 107 类 Slow 后端测试或 8 线 PG18 实库契约失败", late_desc)

    def test_should_send_interrupt_warning_threshold(self):
        self.assertFalse(GUARD.should_send_interrupt_warning(1, threshold=3))
        self.assertFalse(GUARD.should_send_interrupt_warning(2, threshold=3))
        self.assertTrue(GUARD.should_send_interrupt_warning(3, threshold=3))
        self.assertFalse(GUARD.should_send_interrupt_warning(4, threshold=3))
        self.assertTrue(GUARD.should_send_interrupt_warning(6, threshold=3))

    def test_extract_failure_details_dual_track_dubious_ownership_and_dedup(self):
        def make_log(sup_dir: str) -> str:
            return "\n".join(
                [
                    "[supervisor] ==> Dual-Track Parallel Pipelines: backend=1(pg18=1,full_slow=1) | frontend=0(vitest=full,next_build=0) [fail_fast=enabled]",
                    "================ FAIL-FAST: backend pipeline failed (exit=1), aborting peer pipeline ================",
                    f"fatal: detected dubious ownership in repository at '/tmp/{sup_dir}/repo'",
                    "To add an exception for this directory, call:",
                    "",
                    f"\tgit config --global --add safe.directory /tmp/{sup_dir}/repo",
                    "Traceback (most recent call last):",
                    '  File "<stdin>", line 4, in <module>',
                    '  File "/usr/lib/python3.12/subprocess.py", line 466, in check_output',
                    "    return run(*popenargs, stdout=PIPE, timeout=timeout, check=True,",
                    "           ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^",
                    '  File "/usr/lib/python3.12/subprocess.py", line 571, in run',
                    "    raise CalledProcessError(retcode, process.args,",
                    f"subprocess.CalledProcessError: Command '['git', '-C', '/tmp/{sup_dir}/repo', 'ls-files', '-z']' returned non-zero exit status 128.",
                ]
            )

        summary1, fp1 = GUARD.extract_failure_details(make_log("han-p0-sup-20261128074002-4098163-C2oPro"))
        summary2, fp2 = GUARD.extract_failure_details(make_log("han-p0-sup-20261128080015-4112990-X9zAbc"))

        self.assertTrue(summary1.startswith("[Dual-Track/backend(exit=1)]"), summary1)
        self.assertIn("subprocess.CalledProcessError:", summary1)
        self.assertEqual(fp1, fp2)
        self.assertTrue(fp1.startswith("Dual-Track/backend|err:"), fp1)
        self.assertIn("/tmp/han-p0-sup-<run>", fp1)

        sha = "f6d2cf62a00e" + "0" * 28
        prev = {"alert_active": True, "failure_key": fp1, "last_alert_at": 1000}
        send_again, reason = GUARD.should_send_failure_alert(
            prev, sha, sha, fp2, now_ts=1000 + 1200, repeat_interval=14400
        )
        self.assertFalse(send_again)
        self.assertEqual(reason, "same_failure_within_cooldown")

    def test_format_failure_alert_description_distinguishes_control_plane_infra_vs_tests(self):
        sha = "f6d2cf62a00e" + "0" * 28
        infra_desc = GUARD.format_failure_alert_description(
            sha,
            1,
            66,
            "[Dual-Track/backend(exit=1)] subprocess.CalledProcessError: Command '['git', '-C', '/tmp/han-p0-sup-x/repo', 'ls-files', '-z']' returned non-zero exit status 128.",
            "/var/lib/han-gitea/master-guard/failed/a.log",
        )
        self.assertIn("控制面流水线异常中止", infra_desc)
        self.assertNotIn("107 类 Slow", infra_desc)

        test_desc = GUARD.format_failure_alert_description(
            sha,
            1,
            420,
            "[Dual-Track/backend(exit=1)] 失败用例(2): TestAlpha, TestBeta | Failed! - Failed: 2",
            "/var/lib/han-gitea/master-guard/failed/b.log",
        )
        self.assertIn("全量 107 类 Slow 后端测试或 8 线 PG18 实库契约失败", test_desc)
        self.assertNotIn("控制面流水线异常中止", test_desc)

    def test_signal_terminated_dual_track_is_deferred_never_false_critical(self):
        real_tail = "\n".join(
            [
                "lightweight_guards=passed (199s)",
                "[supervisor] ==> Dual-Track Parallel Pipelines: backend=1(pg18=1,full_slow=1) | frontend=0(vitest=full,next_build=0) [fail_fast=enabled]",
                "Terminated",
            ]
        )
        self.assertTrue(GUARD.is_signal_terminated_tail(1, real_tail))
        self.assertEqual(GUARD.classify_broker_outcome(1, True, real_tail), "deferred")
        self.assertTrue(GUARD.is_signal_terminated_tail(143, "some log line"))
        self.assertEqual(GUARD.classify_broker_outcome(143, True, "some log line"), "deferred")
        self.assertTrue(GUARD.is_signal_terminated_tail(137, "some log line"))
        self.assertEqual(GUARD.classify_broker_outcome(137, True, "some log line"), "deferred")
        self.assertTrue(GUARD.is_signal_terminated_tail(1, "Killed"))
        self.assertEqual(GUARD.classify_broker_outcome(1, True, "Killed"), "deferred")

    def test_real_test_failure_with_terminated_word_is_still_failed(self):
        for tail in (
            "Failed!  - Failed:     1, Passed: 2166, Total: 2167\nTerminated",
            "[Stage 4] 失败用例(1): DemoTests.SampleCase\nTerminated",
            "Program.cs(10,5): error CS1002: ; expected\nTerminated",
        ):
            self.assertFalse(GUARD.is_signal_terminated_tail(1, tail), tail)
            self.assertEqual(GUARD.classify_broker_outcome(1, True, tail), "failed", tail)


if __name__ == "__main__":
    unittest.main(verbosity=2)
