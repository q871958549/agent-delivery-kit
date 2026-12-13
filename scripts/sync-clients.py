"""Local, opt-in client setup. Preview before applying. Python 3.11+, stdlib only."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import tomllib

ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "mcp/agent-delivery-mcp.mjs"
ENTRY = {"command": "node", "args": [str(SERVER)]}
NAME = "agent-delivery"
ALIASES = {k: k + "Tokens" for k in ("readFloodMedium", "readFloodHigh", "cmdDump", "cmdBurst")}


def dump(obj):
    return json.dumps(obj, indent=2, ensure_ascii=False) + "\n"


def normalize(config, profile, report):
    defaults = json.loads((ROOT / "packages/antigravity-kit/config/local.env.example.json").read_text())
    invalid = sorted(set(config) - defaults.keys())
    if invalid:
        report["unknownKeys"].extend(invalid)
    if "profile" not in config and profile:
        config["profile"] = profile
    if config.get("profile") not in ("personal", "enterprise"):
        raise ValueError("missing or invalid profile, select --profile personal or enterprise")
    thresholds = config.get("contextThresholds", {})
    for old, new in ALIASES.items():
        if old in thresholds:
            if new in thresholds and thresholds[old] != thresholds[new]:
                raise ValueError(f"conflicting thresholds: {old}, {new}")
            thresholds[new] = thresholds.pop(old)
            report["migrations"].append(old)
    known = defaults["contextThresholds"]
    for key, value in thresholds.items():
        if key not in known:
            report["unknownKeys"].append("contextThresholds." + key)
        elif type(value) is not int or value < 1:
            raise ValueError(f"invalid threshold: {key}")
    report["thresholds"] = {k: thresholds.get(k, v) for k, v in known.items()}
    report["profile"] = config["profile"]


def check_entry(entry, target):
    if (entry.get("args") != ENTRY["args"] or entry.get("command") != "node"
            or entry.get("enabled") is False or entry.get("disabled") is True):
        raise ValueError(f"{target} already has a different or disabled server, left unchanged")


def install(cfg, old, report):
    if cfg.suffix == ".toml":
        parsed = tomllib.loads(old)
        servers = parsed.get("mcp_servers", {})
        if NAME in servers:
            check_entry(servers[NAME], "Codex")
            return old
        extra = '[mcp_servers."agent-delivery"]\ncommand = "node"\nargs = ' + json.dumps(ENTRY["args"], ensure_ascii=False)
        result = old.rstrip("\n") + ("\n\n" if old else "") + extra + "\n"
        check_entry(tomllib.loads(result)["mcp_servers"][NAME], "Codex")
        return result
    parsed = json.loads(old) if old else {}
    if cfg.name == "mcp_config.json":
        servers = parsed.setdefault("mcpServers", {})
        if NAME in servers:
            check_entry(servers[NAME], "Antigravity")
            return old
        servers[NAME] = ENTRY
    else:
        before = dump(parsed)
        normalize(parsed, report.pop("requestedProfile"), report)
        if old and before == dump(parsed):
            return old
    return dump(parsed)


def replace(path, expected, new):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink() or (path.read_bytes() if path.exists() else None) != expected:
        raise ValueError(f"file changed or symlink: {path.name}")
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        temp = Path(file.name)
        file.write(new)
        file.flush()
        os.fsync(file.fileno())
    try:
        if (path.read_bytes() if path.exists() else None) != expected:
            raise ValueError(f"concurrent edit: {path.name}")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def probe(repo):
    """Exercise the bundled read-only server, never a command from user config."""
    requests = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05",
         "capabilities": {}, "clientInfo": {"name": "kit-check", "version": "1"}}},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/list"},
        {"id": 3, "method": "tools/call", "params": {"name": "check_agent_context_budget",
         "arguments": {"repoRoot": str(repo.resolve())}}}
    ]
    raw = "".join(json.dumps({"jsonrpc": "2.0", **r}) + "\n" for r in requests)
    proc = subprocess.run(["node", str(SERVER)], input=raw, capture_output=True,
                          text=True, timeout=15, check=True)
    replies = {r["id"]: r["result"] for r in map(json.loads, proc.stdout.splitlines()) if "result" in r}
    tools = {t["name"] for t in replies[2]["tools"]}
    if not replies[1].get("serverInfo") or "check_agent_context_budget" not in tools or replies[3].get("isError"):
        raise ValueError("server probe failed")
    budget = json.loads(replies[3]["content"][0]["text"])
    if "headroom" not in budget:
        raise ValueError("invalid budget result")
    return {"tools": len(tools), "budgetCall": "ok"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="write after preflight, otherwise check")
    parser.add_argument("--skills", action="store_true", help="install portable workflows into native skill directories")
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--home", type=Path)
    parser.add_argument("--repo", type=Path, default=ROOT)
    parser.add_argument("--profile", choices=("personal", "enterprise"), help="fill missing profile only")
    parser.add_argument("--client", choices=("both", "codex", "antigravity"), default="both")
    args = parser.parse_args()
    home = (args.home or Path.home()).resolve()
    codex = home / ".codex" if args.home else Path(os.getenv("CODEX_HOME") or home / ".codex")
    plugin = home / ".gemini/config/plugins/antigravity-kit"
    report = {"migrations": [], "unknownKeys": [], "changes": []}
    files = {}
    if not SERVER.is_file():
        raise ValueError("missing bundled MCP server")
    if args.client != "codex":
        if not (plugin / "plugin.json").is_file():
            raise ValueError("install packages/antigravity-kit first")
        files["antigravity"] = plugin / "mcp_config.json"
        files["config"] = home / ".config/antigravity-kit/local.env.json"
        report["requestedProfile"] = args.profile
    if args.client != "antigravity":
        files["codex"] = codex / "config.toml"
    if args.skills:
        for skill in sorted((ROOT / "packages/agent-skills").glob("*/SKILL.md")):
            if args.client != "codex":
                files["antigravity/" + skill.parent.name] = home / ".gemini/config/skills" / skill.parent.name / skill.name
            if args.client != "antigravity":
                files["codex/" + skill.parent.name] = home / ".agents/skills" / skill.parent.name / skill.name
    changes = []
    for name, path in files.items():
        if path.is_symlink():
            raise ValueError(f"refusing symlink: {path.name}")
        original = path.read_bytes() if path.exists() else None
        if path.name == "SKILL.md":
            new = (ROOT / "packages/agent-skills" / path.parent.name / path.name).read_bytes()
            if original is not None and original != new and b"<!-- managed by agent-delivery-kit -->" not in original:
                raise ValueError(f"unmanaged skill: {path.parent.name}")
        else:
            new = install(path, (original or b"").decode("utf-8"), report).encode("utf-8")
        if new != original:
            report["changes"].append(name)
            changes.append((path, original, new))
    if args.probe:
        report["probe"] = probe(args.repo)
    if args.apply and changes and not report["unknownKeys"]:
        written = []
        try:
            for path, old, new in changes:
                if old is not None:
                    backup = path.with_name(path.name + f".before-clients-{time.time_ns()}")
                    replace(backup, None, old)
                replace(path, old, new)
                written.append((path, old, new))
        except Exception:
            for path, old, new in reversed(written):
                if old is not None:
                    replace(path, new, old)
                elif path.read_bytes() == new:
                    path.unlink()
            raise
    drift = bool(report["unknownKeys"]) or (bool(changes) and not args.apply)
    report["status"] = "drifted" if drift else ("applied" if changes else "aligned")
    print(dump(report), end="")
    return 2 if drift else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, AttributeError, TypeError, subprocess.SubprocessError) as exc:
        print(f"client setup failed: {exc}", file=sys.stderr)
        sys.exit(1)
