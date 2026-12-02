#!/usr/bin/env bash
# .15 CI 宿主机每日低峰 Docker & BuildKit 安全清理脚本（Wave 10C-3）
#
# 安全不变式：
#   1) flock 非阻塞排他锁防重入，避免与前/后台定时清理互撞；
#   2) 绝不停止或删除运行中容器及其引用的镜像；
#   3) 对预建/业务/运行时基座（runtime-base）镜像仓库按创建时间降序各自保留最新 5 个 tag，清理更早历史 tag；
#   4) 仅清理 48h 前退出的容器与 dangling 镜像，仅清理 64 位纯十六进制匿名 dangling volumes（严禁删命名卷）；
#   5) 仅在当前无活跃 han-release-prebuilder.py 进程时执行 BuildKit 缓存封顶裁剪（--keep-storage 40GB）。
set -Eeuo pipefail

export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:${PATH}}"

readonly LOCK_FILE='/run/lock/han-ci15-docker-gc.lock'
readonly KEEP_PER_REPO="${HAN_DOCKER_GC_KEEP_PER_REPO:-5}"
readonly PRUNE_UNTIL="${HAN_DOCKER_GC_UNTIL:-48h}"
readonly BUILDKIT_KEEP_STORAGE="${HAN_DOCKER_GC_BUILDKIT_KEEP:-40GB}"
readonly BUILDX_BUILDER="${HAN_BUILDX_BUILDER:-han-release-ci15}"

if [[ -n "${HAN_DOCKER_GC_REPOS:-}" ]]; then
  TARGET_REPOS=()
  IFS=',' read -r -a _han_gc_raw_repos <<<"${HAN_DOCKER_GC_REPOS}"
  for _repo in "${_han_gc_raw_repos[@]}"; do
    _repo="${_repo#"${_repo%%[![:space:]]*}"}"
    _repo="${_repo%"${_repo##*[![:space:]]}"}"
    [[ -n "$_repo" ]] && TARGET_REPOS+=("$_repo")
  done
  readonly -a TARGET_REPOS
else
  readonly -a TARGET_REPOS=(
    '127.0.0.1:5000/acme/web'
    '127.0.0.1:5000/acme/api'
    '127.0.0.1:5000/acme/api-runtime-base'
    'localhost:5000/acme/web'
    'localhost:5000/acme/api'
    'localhost:5000/acme/api-runtime-base'
    'han-web'
    'han-api'
    'acme-api-runtime-base'
    'han-dbmigrator'
    'han-caddy'
  )
fi

mkdir -p "$(dirname -- "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[han-ci15-docker-gc] another GC instance is already running, skipping."
  exit 0
fi

report_state() {
  local phase="$1"
  local img_count dangling_vol_count root_df
  img_count="$(docker images -q | wc -l | tr -d ' ')"
  dangling_vol_count="$(docker volume ls -q -f dangling=true | wc -l | tr -d ' ')"
  root_df="$(df -h / | awk 'NR==2 {printf "%s used / %s avail (%s)", $3, $4, $5}')"
  echo "[han-ci15-docker-gc] phase=${phase} disk='${root_df}' images=${img_count} dangling_volumes=${dangling_vol_count}"
}

report_state "before"

# 收集运行中容器正在使用的镜像 ID（规范化 sha256:... 或短 ID）
declare -A IN_USE_IMAGE_IDS=()
while IFS= read -r cid; do
  [[ -n "$cid" ]] || continue
  img_id="$(docker inspect -f '{{.Image}}' "$cid" 2>/dev/null || true)"
  if [[ -n "$img_id" ]]; then
    IN_USE_IMAGE_IDS["$img_id"]=1
  fi
done < <(docker ps -q)

# 对目标镜像仓按创建时间降序保留最新 N 个非 <none> tag，其余安全移除
for repo in "${TARGET_REPOS[@]}"; do
  mapfile -t repo_entries < <(
    docker images "$repo" --format '{{.CreatedAt}}|{{.Repository}}:{{.Tag}}|{{.ID}}' \
      | awk -F'|' '$2 !~ /:<none>$/ {print $1 "|" $2 "|" $3}' \
      | sort -r
  )
  kept=0
  for entry in "${repo_entries[@]}"; do
    ref="${entry#*|}"
    img_short_id="${ref#*|}"
    ref="${ref%%|*}"
    [[ -n "$ref" ]] || continue
    if (( kept < KEEP_PER_REPO )); then
      kept=$((kept + 1))
      continue
    fi
    full_id="$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null || true)"
    if [[ -n "$full_id" && -n "${IN_USE_IMAGE_IDS[$full_id]:-}" ]]; then
      echo "[han-ci15-docker-gc] keep in-use image tag: ${ref}"
      continue
    fi
    if [[ -n "$img_short_id" && -n "${IN_USE_IMAGE_IDS[$img_short_id]:-}" ]]; then
      echo "[han-ci15-docker-gc] keep in-use image short-id: ${ref}"
      continue
    fi
    echo "[han-ci15-docker-gc] removing stale tag: ${ref}"
    docker rmi "$ref" >/dev/null 2>&1 || true
  done
done

echo "[han-ci15-docker-gc] pruning exited containers older than ${PRUNE_UNTIL}..."
docker container prune -f --filter "until=${PRUNE_UNTIL}" || true

echo "[han-ci15-docker-gc] pruning dangling images older than ${PRUNE_UNTIL}..."
docker image prune -f --filter "until=${PRUNE_UNTIL}" || true

# 仅清理未被引用的 64 位十六进制匿名 dangling volumes，绝不触碰任何命名卷
mapfile -t anon_vols < <(
  docker volume ls -q -f dangling=true \
    | grep -E '^[0-9a-f]{64}$' || true
)
if (( ${#anon_vols[@]} > 0 )); then
  echo "[han-ci15-docker-gc] removing ${#anon_vols[@]} anonymous dangling volume(s)..."
  for v in "${anon_vols[@]}"; do
    docker volume rm "$v" >/dev/null 2>&1 || true
  done
else
  echo "[han-ci15-docker-gc] no anonymous dangling volumes to remove."
fi

# 仅在当前无活跃 han-release-prebuilder.py 进程时修剪 BuildKit 缓存
if pgrep -f '[h]an-release-prebuilder\.py' >/dev/null 2>&1; then
  echo "[han-ci15-docker-gc] han-release-prebuilder.py is active; skipping buildkit prune."
else
  echo "[han-ci15-docker-gc] pruning docker builder cache (keep=${BUILDKIT_KEEP_STORAGE})..."
  docker builder prune -f --keep-storage "$BUILDKIT_KEEP_STORAGE" || true
  if docker buildx inspect "$BUILDX_BUILDER" >/dev/null 2>&1; then
    echo "[han-ci15-docker-gc] pruning buildx builder '${BUILDX_BUILDER}' (keep=${BUILDKIT_KEEP_STORAGE})..."
    docker buildx --builder "$BUILDX_BUILDER" prune -f --keep-storage "$BUILDKIT_KEEP_STORAGE" || true
  fi
fi

report_state "after"
