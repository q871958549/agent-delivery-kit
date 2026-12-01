"""Independent unit tests for python/gitea_runner_gc.py."""

from __future__ import annotations

from datetime import datetime, timezone
import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest


def load_module():
    target = Path(__file__).with_name("gitea_runner_gc.py")
    spec = importlib.util.spec_from_file_location("gitea_runner_gc", target)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["gitea_runner_gc"] = mod
    spec.loader.exec_module(mod)
    return mod


class GiteaRunnerGcTests(unittest.TestCase):
    def test_prunes_only_aged_offline_idle_ephemeral_runners(self) -> None:
        mod = load_module()
        now = datetime(2026, 12, 1, 12, 0, 0, tzinfo=timezone.utc)
        deleted_ids: list[int] = []
        runners = [
            {"id": 1, "name": "ci-20261201100000-1", "status": "offline", "ephemeral": True, "busy": False},
            {"id": 2, "name": "ci-20261201115500-2", "status": "offline", "ephemeral": True, "busy": False},
            {"id": 3, "name": "ci-20261201100000-3", "status": "offline", "ephemeral": False, "busy": False},
            {"id": 4, "name": "ci-20261201100000-4", "status": "online", "ephemeral": True, "busy": False},
            {"id": 5, "name": "ci-20261201100000-5", "status": "offline", "ephemeral": True, "busy": True},
        ]
        summary = mod.evaluate_and_prune_runners(
            runners,
            delete_fn=lambda rid: deleted_ids.append(rid),
            min_age_seconds=600,
            now_utc=now,
        )
        self.assertEqual(deleted_ids, [1])
        self.assertEqual(summary["deleted_count"], 1)
        self.assertEqual(summary["scanned"], 5)

    def test_writes_atomic_prometheus_textfile(self) -> None:
        mod = load_module()
        with tempfile.TemporaryDirectory() as tmp:
            prom_path = Path(tmp) / "runners.prom"
            summary = {
                "timestamp_utc": "2026-12-01T12:00:00+00:00",
                "scanned": 5,
                "online": 1,
                "offline_total": 4,
                "deleted_count": 1,
            }
            mod.write_runner_prom_metrics(prom_path, summary)
            txt = prom_path.read_text(encoding="utf-8")
            self.assertNotIn("\r", txt)
            self.assertIn("han_ci_runners_scanned 5\n", txt)
            self.assertIn("han_ci_runners_gc_deleted_last_cycle 1\n", txt)


if __name__ == "__main__":
    unittest.main()
