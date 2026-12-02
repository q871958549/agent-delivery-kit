#!/usr/bin/env python3
"""han-ci15-docker-gc.sh 与配套 systemd 单元安全不变式及 LF 行尾回归单测。"""

from pathlib import Path
import shutil
import subprocess
import sys
import unittest

BASE_DIR = Path(__file__).resolve().parent
GC_SCRIPT = BASE_DIR / "han-ci15-docker-gc.sh"
GC_SERVICE = BASE_DIR / "systemd" / "han-ci15-docker-gc.service"
GC_TIMER = BASE_DIR / "systemd" / "han-ci15-docker-gc.timer"


class HanCi15DockerGcTests(unittest.TestCase):
    def test_strict_lf_and_bash_syntax(self):
        for path in (GC_SCRIPT, GC_SERVICE, GC_TIMER):
            self.assertTrue(path.is_file(), f"缺少文件: {path}")
            self.assertNotIn(b"\r", path.read_bytes(), f"{path.name} 必须严格保持 LF")

        bash_bin = None
        if sys.platform != "win32":
            bash_bin = shutil.which("bash")
        else:
            git_bash = Path(r"C:\Program Files\Git\bin\bash.exe")
            if git_bash.is_file():
                bash_bin = str(git_bash)
        if bash_bin:
            proc = subprocess.run([bash_bin, "-n", str(GC_SCRIPT)], capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, f"bash -n 语法失败: {proc.stderr}")

    def test_gc_script_safety_invariants(self):
        text = GC_SCRIPT.read_text(encoding="utf-8")
        self.assertIn("flock -n 9", text)
        self.assertIn("LOCK_FILE='/run/lock/han-ci15-docker-gc.lock'", text)
        self.assertIn("IN_USE_IMAGE_IDS", text)
        self.assertIn("KEEP_PER_REPO=\"${HAN_DOCKER_GC_KEEP_PER_REPO:-5}\"", text)
        self.assertIn("grep -E '^[0-9a-f]{64}$'", text)
        self.assertIn("pgrep -f '[h]an-release-prebuilder\\.py'", text)
        self.assertIn("docker builder prune -f --keep-storage", text)
        for expected_repo in (
            "'127.0.0.1:5000/acme/api-runtime-base'",
            "'localhost:5000/acme/api-runtime-base'",
            "'acme-api-runtime-base'",
        ):
            self.assertIn(expected_repo, text, f"TARGET_REPOS 缺少 runtime-base 保留仓: {expected_repo}")

    def test_systemd_units_schedule_and_exec(self):
        svc = GC_SERVICE.read_text(encoding="utf-8")
        self.assertIn("User=root", svc)
        self.assertIn("Type=oneshot", svc)
        self.assertIn("ExecStart=/opt/han-gitea/scripts/han-ci15-docker-gc.sh", svc)

        tmr = GC_TIMER.read_text(encoding="utf-8")
        self.assertIn("OnCalendar=*-*-* 20:30:00 UTC", tmr)
        self.assertIn("Persistent=true", tmr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
