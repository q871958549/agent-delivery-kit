#!/usr/bin/env bash
set -euo pipefail

PROFILE="personal"
TARGET_ROOT="${HOME}/.gemini/config"
CONFIG_FILE="${HOME}/.config/antigravity-kit/local.env.json"
INCLUDE_WORKFLOWS="1"
CONFIG_ONLY="0"
DRY_RUN="0"
CHECK_ONLY="0"
FORCE="0"
UPDATE="0"
SKIP_PULL="0"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --profile)
      [ "$#" -ge 2 ] || { echo "Missing value for --profile" >&2; exit 1; }
      PROFILE="$2"
      shift 2
      ;;
    --target-root)
      [ "$#" -ge 2 ] || { echo "Missing value for --target-root" >&2; exit 1; }
      TARGET_ROOT="$2"
      shift 2
      ;;
    --config-file)
      [ "$#" -ge 2 ] || { echo "Missing value for --config-file" >&2; exit 1; }
      CONFIG_FILE="$2"
      shift 2
      ;;
    --config-only)
      CONFIG_ONLY="1"
      shift
      ;;
    --no-workflows)
      INCLUDE_WORKFLOWS="0"
      shift
      ;;
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    --check)
      CHECK_ONLY="1"
      shift
      ;;
    --force)
      FORCE="1"
      shift
      ;;
    --update)
      UPDATE="1"
      shift
      ;;
    --skip-pull)
      SKIP_PULL="1"
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: install.sh [options]
  --profile personal|enterprise   Profile for local.env.json (default: personal)
  --target-root <dir>             Destination Antigravity config root (default: ~/.gemini/config)
  --config-file <path>            Local override JSON path (default: ~/.config/antigravity-kit/local.env.json)
  --config-only                   Initialize/check local.env.json without overwriting existing plugins
  --no-workflows                  Skip copying workflows/*.py templates
  --dry-run                       Preview actions without writing to disk
  --check                         Audit installed files against source SHA256; exits 2 on drift/missing
  --force                         Overwrite drifted files after saving timestamped backups
  --update                        Pull latest origin (ff-only unless --skip-pull), force sync, and re-verify
  --skip-pull                     Skip git fetch/pull when running with --update
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

case "$PROFILE" in
  personal|enterprise) ;;
  *)
    echo "Invalid --profile: $PROFILE (expected personal or enterprise)" >&2
    exit 1
    ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${KIT_ROOT}/../.." && pwd)"
BACKUP_DIR="${TARGET_ROOT}/.antigravity-kit-backups/$(date -u +%Y%m%d-%H%M%S)"

if [ "$UPDATE" = "1" ] && { [ "$CHECK_ONLY" = "1" ] || [ "$DRY_RUN" = "1" ]; }; then
  echo "--update cannot be combined with --check or --dry-run" >&2
  exit 1
fi

KIT_VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "${KIT_ROOT}/package.json")"

did_pull="0"
if [ "$UPDATE" = "1" ]; then
  if [ "$SKIP_PULL" != "1" ] && [ -e "${REPO_ROOT}/.git" ]; then
    if [ -n "$(git -C "${REPO_ROOT}" status --porcelain)" ]; then
      echo "Refusing to auto-pull: working tree in ${REPO_ROOT} has uncommitted changes." >&2
      exit 1
    fi
    git -C "${REPO_ROOT}" fetch origin
    git -C "${REPO_ROOT}" pull --ff-only
    did_pull="1"
  fi
  FORCE="1"
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$1"
  fi
}

status="aligned"
total=0
aligned=0
created=0
updated=0
drifted=0
missing=0
skipped=0

# Ensure or check local override config
config_status="aligned"
if [ ! -f "$CONFIG_FILE" ]; then
  if [ "$CHECK_ONLY" = "1" ]; then
    config_status="missing"
    status="drifted"
  elif [ "$DRY_RUN" = "1" ]; then
    config_status="would_create"
  else
    mkdir -p "$(dirname "$CONFIG_FILE")"
    python3 - "$KIT_ROOT/config/local.env.example.json" "$CONFIG_FILE" "$PROFILE" <<'PY'
import json, sys
from pathlib import Path
src, dst, prof = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
data = json.loads(src.read_text(encoding="utf-8"))
data["profile"] = prof
if prof == "enterprise":
    data["externalOffload"]["enabled"] = True
dst.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
PY
    config_status="created"
  fi
else
  if ! python3 - "$CONFIG_FILE" <<'PY' >/dev/null 2>&1
import json, sys
from pathlib import Path
obj = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert isinstance(obj, dict) and obj.get("profile") in ("personal", "enterprise")
PY
  then
    config_status="drifted"
    if [ "$CHECK_ONLY" = "1" ]; then
      status="drifted"
    fi
  fi
fi

sync_file() {
  local rel="$1"
  local src="$2"
  local dst="$3"
  total=$((total + 1))

  local src_hash dst_hash
  src_hash="$(sha256_file "$src")"
  if [ ! -f "$dst" ]; then
    if [ "$CHECK_ONLY" = "1" ]; then
      missing=$((missing + 1))
      status="drifted"
      echo "  [missing] $rel"
    elif [ "$DRY_RUN" = "1" ]; then
      created=$((created + 1))
    else
      mkdir -p "$(dirname "$dst")"
      cp "$src" "$dst"
      created=$((created + 1))
    fi
    return
  fi

  dst_hash="$(sha256_file "$dst")"
  if [ "$src_hash" = "$dst_hash" ]; then
    aligned=$((aligned + 1))
    return
  fi

  if [ "$CHECK_ONLY" = "1" ]; then
    drifted=$((drifted + 1))
    status="drifted"
    echo "  [drifted] $rel"
  elif [ "$DRY_RUN" = "1" ]; then
    updated=$((updated + 1))
  elif [ "$FORCE" = "1" ]; then
    mkdir -p "$(dirname "${BACKUP_DIR}/${rel}")"
    cp "$dst" "${BACKUP_DIR}/${rel}"
    cp "$src" "$dst"
    updated=$((updated + 1))
  else
    skipped=$((skipped + 1))
    status="drifted"
    echo "  [skipped] $rel (re-run with --force to overwrite)"
  fi
}

verify_pairs=""

track_pair() {
  local rel="$1"
  local src="$2"
  local dst="$3"
  verify_pairs="${verify_pairs}${rel}|${src}|${dst}"$'\n'
}

if [ "$CONFIG_ONLY" != "1" ]; then
  PLUGIN_DST="${TARGET_ROOT}/plugins/antigravity-kit"
  for rel in plugin.json hooks.json hooks/lib/config-loader.cjs; do
    if [ -f "${KIT_ROOT}/${rel}" ]; then
      sync_file "plugins/antigravity-kit/${rel}" "${KIT_ROOT}/${rel}" "${PLUGIN_DST}/${rel}"
      track_pair "plugins/antigravity-kit/${rel}" "${KIT_ROOT}/${rel}" "${PLUGIN_DST}/${rel}"
    fi
  done
  for dir in rules hooks; do
    if [ -d "${KIT_ROOT}/${dir}" ]; then
      for f in "${KIT_ROOT}/${dir}"/*; do
        [ -f "$f" ] || continue
        base="$(basename "$f")"
        sync_file "plugins/antigravity-kit/${dir}/${base}" "$f" "${PLUGIN_DST}/${dir}/${base}"
        track_pair "plugins/antigravity-kit/${dir}/${base}" "$f" "${PLUGIN_DST}/${dir}/${base}"
      done
    fi
  done
  if [ -d "${KIT_ROOT}/skills" ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      rel="${f#"${KIT_ROOT}/skills/"}"
      base="$(basename "$f")"
      case "$base" in
        *.test.js|*.test.mjs|*.test.cjs|*.test.ts|*.spec.js|*.spec.mjs|*.spec.cjs|*.spec.ts) continue ;;
      esac
      sync_file "plugins/antigravity-kit/skills/${rel}" "$f" "${PLUGIN_DST}/skills/${rel}"
      track_pair "plugins/antigravity-kit/skills/${rel}" "$f" "${PLUGIN_DST}/skills/${rel}"
    done < <(find "${KIT_ROOT}/skills" -type f ! -name '.*' | LC_ALL=C sort)
  fi
  if [ "$INCLUDE_WORKFLOWS" = "1" ] && [ -d "${KIT_ROOT}/workflows" ]; then
    for f in "${KIT_ROOT}/workflows"/*; do
      [ -f "$f" ] || continue
      base="$(basename "$f")"
      sync_file "workflows/${base}" "$f" "${TARGET_ROOT}/workflows/${base}"
      track_pair "workflows/${base}" "$f" "${TARGET_ROOT}/workflows/${base}"
    done
  fi
fi

verified_aligned="skipped"
if [ "$UPDATE" = "1" ]; then
  verified_aligned="true"
  if [ ! -f "$CONFIG_FILE" ] || ! python3 - "$CONFIG_FILE" <<'PY' >/dev/null 2>&1
import json, sys
from pathlib import Path
obj = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert isinstance(obj, dict) and obj.get("profile") in ("personal", "enterprise")
PY
  then
    verified_aligned="false"
    status="drifted"
  fi
  while IFS='|' read -r rel src dst; do
    [ -n "$rel" ] || continue
    if [ ! -f "$dst" ] || [ "$(sha256_file "$src")" != "$(sha256_file "$dst")" ]; then
      verified_aligned="false"
      status="drifted"
    fi
  done <<< "$verify_pairs"
fi

echo "antigravity-kit v${KIT_VERSION} | profile=${PROFILE} | status=${status} | target=${TARGET_ROOT}"
echo "  files: total=${total} aligned=${aligned} created=${created} updated=${updated} drifted=${drifted} missing=${missing} skipped=${skipped}"
echo "  config: ${config_status} (${CONFIG_FILE})"
if [ "$UPDATE" = "1" ]; then
  echo "  update: pulled=${did_pull} verifiedAligned=${verified_aligned}"
fi

if { [ "$CHECK_ONLY" = "1" ] || [ "$UPDATE" = "1" ]; } && [ "$status" != "aligned" ]; then
  exit 2
fi
exit 0
