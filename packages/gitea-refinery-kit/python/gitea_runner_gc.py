#!/usr/bin/env python3
"""CI15 Gitea 离线 Ephemeral 僵尸 Runner 安全自动垃圾回收器。

4 重防误杀安全不变式（缺一不可）：
  1) 仅清理 `ephemeral is True` 的临时运行器（绝不动常驻 Runner）；
  2) 仅清理 `status == "offline"` 的离线运行器；
  3) 仅清理 `busy is False` 的非繁忙运行器；
  4) 默认仅清理从名称时间戳 `-YYYYMMDDHHMMSS-` 解析出存在时长 >= min_age_seconds（默认 600s）
     的陈旧僵尸运行器（缺时间戳默认跳过防误伤正在重启中的运行器）。
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import socket
import ssl
import sys
from typing import Any, Callable
import urllib.parse

RUNNER_TS_RE = re.compile(r"-(\d{14})-\d+$")
CONTROL_PLANE_MANAGED_FILES = (
    "han-p0-supervisor",
    "han-p0-brokerd.py",
    "han-gitea-master-guard.py",
    "han-release-prebuilder.py",
    "check-gitea-push-mirror-health.sh",
    "han-ci15-runner-gc.py",
    "han-ci15-docker-gc.sh",
)
CONTROL_PLANE_EXTRA_SOURCES = (
    ("check-ef-migration-history.sh", ("scripts", "ci", "check-ef-migration-history.sh")),
)
CONTROL_PLANE_EXTRA_REPO_FILES = CONTROL_PLANE_EXTRA_SOURCES


def _normalized_lf_sha256(path: Path) -> str | None:
    if not path.is_file() or path.is_symlink():
        return None
    data = path.read_bytes().replace(b"\r\n", b"\n")
    return hashlib.sha256(data).hexdigest()


def evaluate_control_plane_drift(
    current_dir: str | Path,
    repo_dir: str | Path,
) -> dict[str, Any] | None:
    repo_raw = str(repo_dir or "").strip()
    if not repo_raw:
        return None
    repo_root = Path(repo_raw)
    src_dir = repo_root / "scripts" / "ops" / "gitea-control-plane"
    cur_dir = Path(current_dir)
    drifted: list[dict[str, str | None]] = []
    checked_count = 0
    for name in CONTROL_PLANE_MANAGED_FILES:
        checked_count += 1
        src_sha = _normalized_lf_sha256(src_dir / name)
        cur_sha = _normalized_lf_sha256(cur_dir / name)
        if src_sha is None or cur_sha is None or src_sha != cur_sha:
            drifted.append({
                "file": name,
                "source_sha256": src_sha,
                "current_sha256": cur_sha,
            })
    for name, rel_parts in CONTROL_PLANE_EXTRA_SOURCES:
        checked_count += 1
        src_candidate = src_dir / name
        if not src_candidate.is_file():
            src_candidate = repo_root.joinpath(*rel_parts)
        src_sha = _normalized_lf_sha256(src_candidate)
        cur_sha = _normalized_lf_sha256(cur_dir / name)
        if src_sha is None or cur_sha is None or src_sha != cur_sha:
            drifted.append({
                "file": name,
                "source_sha256": src_sha,
                "current_sha256": cur_sha,
            })
    return {
        "current_dir": str(cur_dir),
        "source_dir": str(src_dir),
        "checked_files": checked_count,
        "drifted_files": len(drifted),
        "drifted": drifted,
    }


def evaluate_control_plane_preflight(current_dir: str | Path) -> dict[str, Any]:
    cur_dir = Path(current_dir)
    expected_names = (*CONTROL_PLANE_MANAGED_FILES, *(name for name, _ in CONTROL_PLANE_EXTRA_SOURCES))
    missing: list[str] = []
    invalid: list[str] = []
    for name in expected_names:
        p = cur_dir / name
        if p.is_symlink():
            invalid.append(name)
            continue
        if not p.is_file():
            missing.append(name)
            continue
        try:
            if b"\r" in p.read_bytes():
                invalid.append(name)
        except OSError:
            invalid.append(name)
    return {
        "current_dir": str(cur_dir),
        "checked_files": len(expected_names),
        "ok": len(missing) == 0 and len(invalid) == 0,
        "missing": missing,
        "invalid": invalid,
    }


def parse_runner_age_seconds(name: str, now_utc: datetime) -> float | None:
    m = RUNNER_TS_RE.search(str(name or "").strip())
    if not m:
        return None
    try:
        created = datetime.strptime(m.group(1), "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return max(0.0, (now_utc - created).total_seconds())


class GiteaApiClient:
    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        resolve_ip: str = "",
        timeout: int = 15,
    ) -> None:
        parsed = urllib.parse.urlparse(base_url.rstrip("/"))
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError(f"非法的 Gitea URL: {base_url}")
        self.scheme = parsed.scheme
        self.hostname = parsed.hostname or ""
        self.port = parsed.port or (443 if parsed.scheme == "https" else 80)
        self.netloc = parsed.netloc
        self.token = token
        self.resolve_ip = resolve_ip.strip()
        self.timeout = timeout

    def _request(self, method: str, path: str) -> tuple[int, Any]:
        connect_host = self.resolve_ip or self.hostname
        if self.scheme == "https":
            ctx = ssl.create_default_context()
            conn: http.client.HTTPConnection = http.client.HTTPSConnection(
                connect_host,
                self.port,
                timeout=self.timeout,
                context=ctx,
            )
            # 当使用 resolve_ip 本地回环直连时，手动指定 TLS SNI 仍走真实域名或通过自定义 socket 保持证书校验
            if self.resolve_ip and self.resolve_ip != self.hostname:
                raw_sock = socket.create_connection((self.resolve_ip, self.port), timeout=self.timeout)
                conn.sock = ctx.wrap_socket(raw_sock, server_hostname=self.hostname)
        else:
            conn = http.client.HTTPConnection(connect_host, self.port, timeout=self.timeout)

        try:
            headers = {
                "Host": self.netloc,
                "Authorization": f"token {self.token}",
                "Accept": "application/json",
            }
            conn.request(method, path, headers=headers)
            resp = conn.getresponse()
            body = resp.read().decode("utf-8", errors="replace")
            if resp.status >= 400:
                raise RuntimeError(f"Gitea API {method} {path} 失败: HTTP {resp.status} {body[:200]}")
            parsed = json.loads(body) if body.strip() else None
            return resp.status, parsed
        finally:
            conn.close()

    def list_org_runners(self, org: str) -> list[dict[str, Any]]:
        safe_org = urllib.parse.quote(org.strip(), safe="")
        runners: list[dict[str, Any]] = []
        page = 1
        while page <= 20:
            _, data = self._request("GET", f"/api/v1/orgs/{safe_org}/actions/runners?limit=100&page={page}")
            batch = (data or {}).get("runners") or []
            if not batch:
                break
            runners.extend(batch)
            if len(batch) < 100:
                break
            page += 1
        return runners

    def delete_org_runner(self, org: str, runner_id: int) -> None:
        safe_org = urllib.parse.quote(org.strip(), safe="")
        self._request("DELETE", f"/api/v1/orgs/{safe_org}/actions/runners/{runner_id}")


def evaluate_and_prune_runners(
    runners: list[dict[str, Any]],
    *,
    delete_fn: Callable[[int], None],
    min_age_seconds: int = 600,
    include_unnamed: bool = False,
    dry_run: bool = False,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    now = now_utc or datetime.now(timezone.utc)
    online_count = 0
    offline_total = 0
    deleted: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []

    for item in runners:
        rid = item.get("id")
        name = str(item.get("name") or "")
        status = str(item.get("status") or "").lower()
        ephemeral = bool(item.get("ephemeral") is True)
        busy = bool(item.get("busy") is True)

        if status == "online":
            online_count += 1
            continue
        if status != "offline":
            skipped.append({"id": rid, "name": name, "reason": f"status_{status or 'unknown'}"})
            continue

        offline_total += 1
        if not ephemeral:
            skipped.append({"id": rid, "name": name, "reason": "not_ephemeral"})
            continue
        if busy:
            skipped.append({"id": rid, "name": name, "reason": "still_busy"})
            continue

        age_sec = parse_runner_age_seconds(name, now)
        if age_sec is None:
            if not include_unnamed:
                skipped.append({"id": rid, "name": name, "reason": "missing_timestamp_in_name"})
                continue
        elif age_sec < min_age_seconds:
            skipped.append({"id": rid, "name": name, "reason": f"within_grace_period({int(age_sec)}s<{min_age_seconds}s)"})
            continue

        if not isinstance(rid, int) or rid <= 0:
            skipped.append({"id": rid, "name": name, "reason": "invalid_id"})
            continue

        if not dry_run:
            delete_fn(rid)
        deleted.append({
            "id": rid,
            "name": name,
            "age_seconds": None if age_sec is None else int(age_sec),
            "dry_run": dry_run,
        })

    return {
        "timestamp_utc": now.isoformat(),
        "dry_run": dry_run,
        "scanned": len(runners),
        "online": online_count,
        "offline_total": offline_total,
        "deleted_count": len(deleted),
        "deleted": deleted,
        "skipped": skipped,
    }


def write_runner_prom_metrics(
    prom_path: str | Path,
    summary: dict[str, Any],
    *,
    trivy_db_path: str | Path | None = None,
) -> None:
    target = Path(prom_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    ts_str = str(summary.get("timestamp_utc") or "")
    try:
        epoch_sec = int(datetime.fromisoformat(ts_str).timestamp())
    except ValueError:
        epoch_sec = int(datetime.now(timezone.utc).timestamp())
    lines = [
        "# HELP han_ci_runners_gc_last_run_timestamp_seconds Unix timestamp of last Runner GC run.",
        "# TYPE han_ci_runners_gc_last_run_timestamp_seconds gauge",
        f"han_ci_runners_gc_last_run_timestamp_seconds {epoch_sec}",
        "# HELP han_ci_runners_scanned Total Gitea org runners scanned.",
        "# TYPE han_ci_runners_scanned gauge",
        f"han_ci_runners_scanned {int(summary.get('scanned') or 0)}",
        "# HELP han_ci_runners_online Online Gitea org runners.",
        "# TYPE han_ci_runners_online gauge",
        f"han_ci_runners_online {int(summary.get('online') or 0)}",
        "# HELP han_ci_runners_offline_total Offline Gitea org runners observed before GC.",
        "# TYPE han_ci_runners_offline_total gauge",
        f"han_ci_runners_offline_total {int(summary.get('offline_total') or 0)}",
        "# HELP han_ci_runners_gc_deleted_last_cycle Offline ephemeral zombie runners deleted in last GC cycle.",
        "# TYPE han_ci_runners_gc_deleted_last_cycle gauge",
        f"han_ci_runners_gc_deleted_last_cycle {int(summary.get('deleted_count') or 0)}",
    ]
    if trivy_db_path:
        try:
            db_path = Path(trivy_db_path)
            if db_path.is_file():
                st = db_path.stat()
                lines.extend([
                    "# HELP han_ci_trivy_db_mtime_seconds Unix mtime of CI15 shared offline Trivy vulnerability DB.",
                    "# TYPE han_ci_trivy_db_mtime_seconds gauge",
                    f"han_ci_trivy_db_mtime_seconds {int(st.st_mtime)}",
                    "# HELP han_ci_trivy_db_size_bytes Size in bytes of CI15 shared offline Trivy vulnerability DB.",
                    "# TYPE han_ci_trivy_db_size_bytes gauge",
                    f"han_ci_trivy_db_size_bytes {int(st.st_size)}",
                ])
        except OSError:
            pass
    drift = summary.get("control_plane_drift")
    if isinstance(drift, dict):
        lines.extend([
            "# HELP han_ci_control_plane_checked_files Number of CI15 managed control-plane files checked for drift.",
            "# TYPE han_ci_control_plane_checked_files gauge",
            f"han_ci_control_plane_checked_files {int(drift.get('checked_files') or 0)}",
            "# HELP han_ci_control_plane_drifted_files Number of CI15 managed control-plane files drifting from master.",
            "# TYPE han_ci_control_plane_drifted_files gauge",
            f"han_ci_control_plane_drifted_files {int(drift.get('drifted_files') or 0)}",
        ])
    preflight = summary.get("control_plane_preflight")
    if isinstance(preflight, dict):
        preflight_val = 1 if preflight.get("ok") else 0
        lines.extend([
            "# HELP han_ci_control_plane_preflight_ok 1 when CI15 current control-plane release passes local 8-file existence/non-symlink/LF preflight, else 0.",
            "# TYPE han_ci_control_plane_preflight_ok gauge",
            f"han_ci_control_plane_preflight_ok {preflight_val}",
        ])
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    os.replace(tmp, target)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="安全清理 Gitea 离线 Ephemeral 僵尸 Runner")
    parser.add_argument("--base-url", default=os.environ.get("GITEA_INSTANCE", "https://git.example.com"))
    parser.add_argument("--org", default=os.environ.get("GITEA_ORG", "ACME"))
    parser.add_argument("--token-file", default=os.environ.get("ADMIN_TOKEN_FILE", "/opt/han-gitea/secrets/ops-admin-token"))
    parser.add_argument("--resolve-ip", default=os.environ.get("GITEA_RESOLVE_IP", "127.0.0.1"))
    parser.add_argument("--min-age-seconds", type=int, default=int(os.environ.get("HAN_RUNNER_GC_MIN_AGE_SECONDS", "600")))
    parser.add_argument("--prom-file", default=os.environ.get("HAN_RUNNER_GC_PROM_FILE", ""))
    parser.add_argument(
        "--trivy-db-path",
        default=os.environ.get("HAN_TRIVY_DB_PATH", "/opt/han-gitea/cache/trivy-cache/db/trivy.db"),
    )
    parser.add_argument(
        "--control-plane-current-dir",
        default=os.environ.get("HAN_CONTROL_PLANE_CURRENT_DIR", "/opt/han-gitea/current"),
    )
    parser.add_argument(
        "--control-plane-repo-dir",
        default=os.environ.get("HAN_CONTROL_PLANE_REPO_DIR", ""),
    )
    parser.add_argument("--include-unnamed", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    token = Path(args.token_file).read_text(encoding="utf-8").strip()
    if not token:
        print(f"han-ci15-runner-gc: 空的 token 文件: {args.token_file}", file=sys.stderr)
        return 1

    client = GiteaApiClient(args.base_url, token, resolve_ip=args.resolve_ip)
    runners = client.list_org_runners(args.org)
    summary = evaluate_and_prune_runners(
        runners,
        delete_fn=lambda rid: client.delete_org_runner(args.org, rid),
        min_age_seconds=max(0, args.min_age_seconds),
        include_unnamed=args.include_unnamed,
        dry_run=args.dry_run,
    )

    drift = evaluate_control_plane_drift(args.control_plane_current_dir, args.control_plane_repo_dir)
    if drift is not None:
        summary["control_plane_drift"] = drift
    if args.control_plane_current_dir and (args.control_plane_repo_dir or Path(args.control_plane_current_dir).exists()):
        summary["control_plane_preflight"] = evaluate_control_plane_preflight(args.control_plane_current_dir)

    if args.prom_file:
        write_runner_prom_metrics(args.prom_file, summary, trivy_db_path=args.trivy_db_path)

    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        print(
            f"[han-ci15-runner-gc] scanned={summary['scanned']} online={summary['online']} "
            f"offline={summary['offline_total']} deleted={summary['deleted_count']} "
            f"skipped={len(summary['skipped'])} dry_run={summary['dry_run']}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
