#!/usr/bin/env bash
# Zero-downtime blue-green cutover skeleton for Docker Compose + Caddy.
set -euo pipefail

DRY_RUN=0
ACTIVE_SLOT_FILE="${ACTIVE_SLOT_FILE:-./active-slot.caddy}"
COMPOSE_FILE="${COMPOSE_FILE:-./docker-compose.bluegreen.example.yml}"
CADDY_CONTAINER="${CADDY_CONTAINER:-caddy}"
APP_PORT="${APP_PORT:-8080}"
HEALTH_PATH="${HEALTH_PATH:-/health/live}"
WAIT_SECONDS="${WAIT_SECONDS:-60}"

while (( $# > 0 )); do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    -h|--help)
      echo "Usage: cutover.sh [--dry-run]"
      exit 0
      ;;
    *)
      echo "cutover.sh: unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

read_active_slot() {
  if [[ -f "$ACTIVE_SLOT_FILE" ]] && grep -q 'app-green' "$ACTIVE_SLOT_FILE"; then
    printf 'green
'
  else
    printf 'blue
'
  fi
}

CURRENT_SLOT="$(read_active_slot)"
if [[ "$CURRENT_SLOT" == "blue" ]]; then
  NEXT_SLOT="green"
else
  NEXT_SLOT="blue"
fi
NEXT_SERVICE="app-${NEXT_SLOT}"
CURRENT_SERVICE="app-${CURRENT_SLOT}"

write_slot_file_atomic() {
  local service_name="$1"
  local target_dir
  target_dir="$(dirname -- "$ACTIVE_SLOT_FILE")"
  mkdir -p "$target_dir"
  local tmp_file
  tmp_file="${ACTIVE_SLOT_FILE}.tmp.$$"
  cat >"$tmp_file" <<EOF
reverse_proxy ${service_name}:${APP_PORT} {
  health_uri ${HEALTH_PATH}
  health_interval 5s
  health_timeout 2s
}
EOF
  mv -f "$tmp_file" "$ACTIVE_SLOT_FILE"
}

if (( DRY_RUN == 1 )); then
  echo "[cutover] dry-run current=${CURRENT_SLOT} next=${NEXT_SLOT} service=${NEXT_SERVICE} slot_file=${ACTIVE_SLOT_FILE}"
  exit 0
fi

echo "[cutover] preflight: warming up ${NEXT_SERVICE} via ${COMPOSE_FILE}"
docker compose -f "$COMPOSE_FILE" up -d --no-deps "$NEXT_SERVICE"

deadline=$(( $(date +%s) + WAIT_SECONDS ))
healthy=0
while (( $(date +%s) <= deadline )); do
  if docker compose -f "$COMPOSE_FILE" exec -T "$NEXT_SERVICE" sh -c "wget -qO- http://127.0.0.1:${APP_PORT}${HEALTH_PATH} >/dev/null"; then
    healthy=1
    break
  fi
  sleep 2
done

if (( healthy == 0 )); then
  echo "[cutover] ${NEXT_SERVICE} failed readiness probe within ${WAIT_SECONDS}s, keeping ${CURRENT_SLOT}." >&2
  exit 1
fi

write_slot_file_atomic "$NEXT_SERVICE"
if ! docker exec "$CADDY_CONTAINER" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
  echo "[cutover] caddy reload failed, rolling back to ${CURRENT_SERVICE}" >&2
  write_slot_file_atomic "$CURRENT_SERVICE"
  docker exec "$CADDY_CONTAINER" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || true
  exit 1
fi

echo "[cutover] switched traffic seamlessly: ${CURRENT_SLOT} -> ${NEXT_SLOT}"
