#!/usr/bin/env bash
# 正式生产 Gitea Runner v6.0.0 --ephemeral 循环守护脚本（单 job 生命周期，跑完自动注销；空闲停机/异常退出自注销防离线僵尸）
set -Eeuo pipefail

ONCE=0
SLOT=1
while (($# > 0)); do
  case "$1" in
    --once) ONCE=1; shift ;;
    --slot) SLOT="${2:?missing slot}"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

readonly GITEA_INSTANCE="${GITEA_INSTANCE:-https://git.example.com}"
readonly GITEA_ORG="${GITEA_ORG:-ACME}"
readonly GITEA_RESOLVE="${GITEA_RESOLVE:-git.example.com:3443:127.0.0.1}"
readonly ADMIN_TOKEN_FILE="${ADMIN_TOKEN_FILE:-/opt/han-gitea/secrets/ops-admin-token}"
readonly RUNNER_BIN="${RUNNER_BIN:-/opt/han-gitea/bin/gitea-runner-6.0.0-linux-amd64}"
readonly BASE_CONFIG="${BASE_CONFIG:-/opt/han-gitea/runner-ephemeral/config.yaml}"
readonly JOB_LABEL="${JOB_LABEL:-han-p0-ephemeral:docker://han-gitea/p0-job:latest}"

STOP_REQUESTED=0
CURRENT_DAEMON_PID=""

on_signal() {
  STOP_REQUESTED=1
  if [[ -n "${CURRENT_DAEMON_PID:-}" ]] && kill -0 "$CURRENT_DAEMON_PID" 2>/dev/null; then
    kill -TERM "$CURRENT_DAEMON_PID" 2>/dev/null || true
  fi
}
trap on_signal INT TERM

deregister_self_if_idle() {
  local runner_name="$1"
  [[ -n "$runner_name" && -f "$ADMIN_TOKEN_FILE" ]] || return 0

  local admin_token target_id
  admin_token="$(tr -d '\r\n' < "$ADMIN_TOKEN_FILE")"
  [[ -n "$admin_token" ]] || return 0

  local attempt
  for attempt in 1 2 3; do
    target_id="$(
      curl -fsS --max-time 10 \
        --resolve "$GITEA_RESOLVE" \
        -K <(printf 'header = "Authorization: token %s"\n' "$admin_token") \
        "${GITEA_INSTANCE}/api/v1/orgs/${GITEA_ORG}/actions/runners?limit=200" \
        | python3 -c "
import json, sys
target = sys.argv[1]
data = json.load(sys.stdin)
for item in (data.get('runners') or []):
    if item.get('name') == target:
        if item.get('ephemeral') is True and not item.get('busy'):
            print(item.get('id', ''))
        elif item.get('busy'):
            print('BUSY')
        break
" "$runner_name" 2>/dev/null || true
    )"

    if [[ -z "$target_id" ]]; then
      return 0
    fi
    if [[ "$target_id" == "BUSY" ]]; then
      if [[ "$STOP_REQUESTED" -eq 1 && "$attempt" -lt 3 ]]; then
        sleep 1
        continue
      fi
      return 0
    fi

    if curl -fsS --max-time 10 \
      --resolve "$GITEA_RESOLVE" \
      -K <(printf 'header = "Authorization: token %s"\n' "$admin_token") \
      -X DELETE "${GITEA_INSTANCE}/api/v1/orgs/${GITEA_ORG}/actions/runners/${target_id}" >/dev/null 2>&1; then
      echo "[prod-eph-s${SLOT}] deregistered idle ephemeral runner ${runner_name} (id=${target_id})"
    fi
    return 0
  done
}

run_one_cycle() {
  local work_dir reg_token rname cfg_file admin_token daemon_rc
  work_dir="$(mktemp -d "/tmp/han-gitea-prod-eph-s${SLOT}-XXXXXX")"
  rname=""
  CURRENT_DAEMON_PID=""

  cleanup_cycle() {
    deregister_self_if_idle "${rname:-}" || true
    rm -rf -- "$work_dir"
  }
  trap cleanup_cycle RETURN

  admin_token="$(tr -d '\r\n' < "$ADMIN_TOKEN_FILE")"
  reg_token="$(
    curl -fsS --max-time 15 \
      --resolve "$GITEA_RESOLVE" \
      -K <(printf 'header = "Authorization: token %s"\n' "$admin_token") \
      -X POST "${GITEA_INSTANCE}/api/v1/orgs/${GITEA_ORG}/actions/runners/registration-token" \
      | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])"
  )"
  [[ -n "$reg_token" ]] || { echo "[prod-eph-s${SLOT}] failed to get registration token" >&2; return 1; }

  rname="han-prod-p0-s${SLOT}-$(date +%Y%m%d%H%M%S)-$$"
  cfg_file="${work_dir}/config.yaml"
  sed "s|^  file: .*|  file: ${work_dir}/.runner|" "$BASE_CONFIG" > "$cfg_file"

  echo "[prod-eph-s${SLOT}] registering ephemeral runner ${rname}..."
  if ! "$RUNNER_BIN" register \
    --ephemeral \
    --no-interactive \
    --config "$cfg_file" \
    --instance "$GITEA_INSTANCE" \
    --token "$reg_token" \
    --name "$rname" \
    --labels "$JOB_LABEL"; then
    rname=""
    return 1
  fi

  echo "[prod-eph-s${SLOT}] waiting for 1 job then self-destructing..."
  "$RUNNER_BIN" daemon --config "$cfg_file" &
  CURRENT_DAEMON_PID=$!
  daemon_rc=0
  wait "$CURRENT_DAEMON_PID" || daemon_rc=$?
  CURRENT_DAEMON_PID=""
  if [[ "$daemon_rc" -ne 0 && "$STOP_REQUESTED" -eq 0 ]]; then
    return "$daemon_rc"
  fi
  echo "[prod-eph-s${SLOT}] ephemeral cycle ${rname} exited cleanly."
}

while [[ "$STOP_REQUESTED" -eq 0 ]]; do
  if ! run_one_cycle; then
    if [[ "$STOP_REQUESTED" -eq 1 ]]; then
      break
    fi
    echo "[prod-eph-s${SLOT}] cycle error, backoff 5s..." >&2
    [[ "$ONCE" -eq 1 ]] && exit 1
    sleep 5
    continue
  fi
  [[ "$ONCE" -eq 1 ]] && break
  sleep 2
done
