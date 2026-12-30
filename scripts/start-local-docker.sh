#!/usr/bin/env bash
set -euo pipefail
export PATH="/Applications/Docker.app/Contents/Resources/bin:$HOME/.orbstack/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/usr/bin:/bin:$PATH"

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

if ! command -v docker >/dev/null 2>&1; then
  echo "❌ 未检测到 docker 命令，请先启动 Docker Desktop 或 OrbStack。" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "❌ Docker 守护进程尚未就绪，请先打开 Docker Desktop 或 OrbStack 后重试。" >&2
  exit 1
fi

echo "[1/5] 停止残留容器与旧监听进程..."
docker rm -f amicite amicite-local amicite-app amicite-protocol 2>/dev/null || true

for port in 20385 20386 20387 20388 20365 20367; do
  pids="$(lsof -nP -iTCP:${port} -sTCP:LISTEN -t 2>/dev/null || true)"
  if [ -n "$pids" ]; then
    kill -TERM $pids 2>/dev/null || true
  fi
done

if [ "${RESET_DATA:-0}" = "1" ]; then
  echo "[2/5] RESET_DATA=1：清空本地数据目录 (deploy/data 与 protocol-bridge/data)..."
  rm -rf "$REPO_ROOT/deploy/data" "$REPO_ROOT/protocol-bridge/data"
else
  echo "[2/5] 准备独立数据目录与设备指纹目录 (protocol-bridge/data/dbs)..."
fi
mkdir -p "$REPO_ROOT/deploy/data" \
         "$REPO_ROOT/protocol-bridge/data/shares" \
         "$REPO_ROOT/protocol-bridge/data/dbs" \
         "$REPO_ROOT/protocol-bridge/data/log2"

if [ ! -f "$REPO_ROOT/app/dist/index.js" ]; then
  (cd "$REPO_ROOT/app" && npm run build)
fi
if [ ! -f "$REPO_ROOT/app/web/index.html" ]; then
  (cd "$REPO_ROOT/app/client" && npm run build)
fi

check_allinone_base() {
  local img="$1"
  docker image inspect "$img" >/dev/null 2>&1 || return 1
  docker run --rm --platform linux/amd64 --entrypoint /bin/sh "$img" -c \
    "test -x /var/apps/WxBackup/var/WxBackup && test -x /usr/local/bin/node && test -x /init" >/dev/null 2>&1
}

BASE_ALLINONE=""
if [ "${REBUILD_BASE:-0}" != "1" ]; then
  for cand in \
    "amicite-allinone:local" \
    "ghcr.io/syntaxy-lab/amicite-allinone:latest" \
    "ghcr.1ms.run/syntaxy-lab/amicite-allinone:latest" \
    "ghcr.io/syntaxy-lab/amicite-allinone:1.1.38" \
    "ghcr.1ms.run/syntaxy-lab/amicite-allinone:1.1.38"; do
    if check_allinone_base "$cand"; then
      BASE_ALLINONE="$cand"
      break
    fi
  done

  if [ -z "$BASE_ALLINONE" ]; then
    echo "[3/5] 正在拉取预构建的独立协议单容器底座镜像..."
    for pull_cand in \
      "ghcr.io/syntaxy-lab/amicite-allinone:latest" \
      "ghcr.1ms.run/syntaxy-lab/amicite-allinone:latest"; do
      if docker pull --platform linux/amd64 "$pull_cand" && check_allinone_base "$pull_cand"; then
        BASE_ALLINONE="$pull_cand"
        break
      fi
    done
  fi
fi

if [ -n "$BASE_ALLINONE" ]; then
  echo "[3/5] 基于 ${BASE_ALLINONE} 秒级组装最新 Go 监督引擎 (:20367) 与守护配置..."
  docker build \
    --platform linux/amd64 \
    --build-arg "BASE_IMG=${BASE_ALLINONE}" \
    -t amicite-allinone:local \
    -f - "$REPO_ROOT" <<'EOF'
ARG BASE_IMG=ghcr.io/syntaxy-lab/amicite-allinone:latest
FROM ${BASE_IMG}
COPY amicite-protocol/bin/amicite-protocol-linux-amd64 /usr/local/bin/amicite-protocol
COPY deploy/allinone/rootfs/ /
ENV AMICITE_ALLINONE=1 \
    WX_ADDR=:20385 \
    WX_PROTOCOL_URL=http://127.0.0.1:20367 \
    AMICITE_PROTO_ADDR=:20367 \
    AMICITE_PROTO_MODE=auto \
    AMICITE_PROTO_DATA=/data/protocol \
    AMICITE_PROTOCOL_RESTART_FILE=/run/amicite/protocol-restart.request
RUN set -eux; \
    if [ -f /var/apps/WxBackup/var/chrome-linux.zip ] && [ ! -x /var/apps/WxBackup/var/chrome-linux/chrome ] && command -v unzip >/dev/null 2>&1; then \
      unzip -oq /var/apps/WxBackup/var/chrome-linux.zip -d /var/apps/WxBackup/var || true; \
    fi; \
    if [ -f /var/apps/WxBackup/var/chrome-linux/chrome ]; then \
      chmod +x /var/apps/WxBackup/var/chrome-linux/chrome; \
    fi; \
    chmod +x /usr/local/bin/amicite-protocol /etc/cont-init.d/* /etc/s6-overlay/s6-rc.d/*/run /etc/s6-overlay/s6-rc.d/*/finish /usr/local/bin/amicite-finish; \
    mkdir -p /data /data/protocol /run/amicite /var/apps/WxBackup/var/dbs /var/apps/WxBackup/shares /var/apps/WxBackup/var/log2; \
    rm -f /var/apps/WxBackup/var/svc.txt; \
    chown -R node:node /opt/amicite /data /run/amicite
EXPOSE 20385 20365 20367 8015 8011 9014 24011/udp
EOF
else
  echo "[3/5] 完整构建合体单容器镜像 (Go 监督网关 + 独立微信协议底座)..."
  source "$REPO_ROOT/scripts/version.sh"

  PROTO_IMG="${PROTOCOL_IMAGE:-}"
  if [ -z "$PROTO_IMG" ]; then
    DEFAULT_GHCR="ghcr.io/syntaxy-lab/amicite-protocol@sha256:cca2616ae8e0e91e7b5d45bd53f9048516f4783e1ebcc4ca2168e1335570f4e1"
    MIRROR_GHCR="ghcr.1ms.run/syntaxy-lab/amicite-protocol@sha256:cca2616ae8e0e91e7b5d45bd53f9048516f4783e1ebcc4ca2168e1335570f4e1"
    if docker pull --platform linux/amd64 "$DEFAULT_GHCR" >/dev/null 2>&1; then
      PROTO_IMG="$DEFAULT_GHCR"
    else
      docker pull --platform linux/amd64 "$MIRROR_GHCR"
      PROTO_IMG="$MIRROR_GHCR"
    fi
  fi

  docker build \
    --platform linux/amd64 \
    --build-arg "PROTOCOL_IMAGE=${PROTO_IMG}" \
    --build-arg "APT_MIRROR=${APT_MIRROR:-mirrors.aliyun.com}" \
    --build-arg "APP_VERSION=${APP_VERSION}" \
    --build-arg "VCS_REF=${GIT_SHA}" \
    --build-arg "BUILD_DATE=${BUILD_DATE}" \
    -f "$REPO_ROOT/deploy/allinone/Dockerfile" \
    -t amicite-allinone:local \
    "$REPO_ROOT"
fi

echo "[4/5] 启动独立容器 amicite (-> http://127.0.0.1:20385)..."
HOST_NAME="${WX_DEVICE_NAME:-Amicite NAS}"
CLEAN_HOSTNAME="$(printf '%s' "$HOST_NAME" | tr -cd 'a-zA-Z0-9-' | sed 's/^-*//;s/-*$//' | cut -c1-48)"
[ -n "$CLEAN_HOSTNAME" ] || CLEAN_HOSTNAME="amicite-nas"

HOST_OS="$(uname -s)"
LAN_IP="${BACKUP_IP:-$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || (hostname -I 2>/dev/null | awk '{print $1}') || true)}"

NET_ARGS=()
if [ "$HOST_OS" = "Linux" ]; then
  NET_ARGS+=(--network host)
else
  NET_ARGS+=(-p 20385:20385 -p 127.0.0.1:20367:20367 -p 127.0.0.1:20365:20365)
  for bp in 8015 8011 9014; do
    if ! lsof -nP -iTCP:${bp} -sTCP:LISTEN -t >/dev/null 2>&1; then
      NET_ARGS+=(-p "${bp}:${bp}")
    else
      echo "    提示：当前宿主机 TCP ${bp} 端口已被其他进程占用，容器先跳过映射 ${bp}（网页扫码与过风控不受影响）"
    fi
  done
  if ! lsof -nP -iUDP:8011 -t >/dev/null 2>&1; then
    NET_ARGS+=(-p 8011:8011/udp)
  fi
  if ! lsof -nP -iUDP:24011 -t >/dev/null 2>&1; then
    NET_ARGS+=(-p 24011:24011/udp)
  fi
fi

ENV_ARGS=(
  -e WX_DEVICE_NAME="$HOST_NAME"
  -e DEVICE_NAME="$HOST_NAME"
)
if [ -n "$LAN_IP" ]; then
  ENV_ARGS+=(-e backUpIp="$LAN_IP" -e BACKUP_IP="$LAN_IP")
fi

docker create \
  --platform linux/amd64 \
  --name amicite \
  --hostname "$CLEAN_HOSTNAME" \
  --shm-size=512m \
  --dns 223.5.5.5 \
  --dns 119.29.29.29 \
  --dns 8.8.8.8 \
  "${NET_ARGS[@]}" \
  "${ENV_ARGS[@]}" \
  -v "$REPO_ROOT/deploy/data:/data" \
  -v "$REPO_ROOT/protocol-bridge/data/dbs:/var/apps/WxBackup/var/dbs" \
  -v "$REPO_ROOT/protocol-bridge/data/shares:/var/apps/WxBackup/shares" \
  -v "$REPO_ROOT/protocol-bridge/data/log2:/var/apps/WxBackup/var/log2" \
  --restart unless-stopped \
  amicite-allinone:local >/dev/null

if [ -n "$BASE_ALLINONE" ]; then
  docker cp "$REPO_ROOT/app/dist/." amicite:/opt/amicite/dist/
  docker cp "$REPO_ROOT/app/web/." amicite:/opt/amicite/web/
fi

docker start amicite >/dev/null

if [ -n "$BASE_ALLINONE" ]; then
  docker exec amicite chown -R node:node /opt/amicite/dist /opt/amicite/web 2>/dev/null || true
fi

echo "[5/5] 等待容器内 Go 协议监督网关 (:20367) + 独立微信协议内核 (:20365) 就绪..."
READY=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:20385/healthz" >/dev/null 2>&1 && \
     curl -fsS "http://127.0.0.1:20367/healthz" >/dev/null 2>&1 && \
     curl -fsS "http://127.0.0.1:20365/api/wx/list" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 1
done

if [ "$READY" != "1" ]; then
  echo "❌ 容器启动超时，最近日志如下：" >&2
  docker logs --tail 60 amicite >&2 || true
  exit 1
fi

PROTO_HEALTH="$(curl -fsS http://127.0.0.1:20367/healthz)"
APP_HEALTH="$(curl -fsS http://127.0.0.1:20385/healthz)"
echo ""
echo "✅ Go 协议监督网关状态: ${PROTO_HEALTH}"
echo "✅ 兰言主服务端状态:    ${APP_HEALTH}"
case "$PROTO_HEALTH" in
  *go-wxbackup-mac-supervisor*)
    echo "🚀 兰言独立容器服务已启动 -> http://127.0.0.1:20385 (独立设备名: ${HOST_NAME})"
    ;;
  *)
    echo "❌ 警告：signer 未处于 go-wxbackup-mac-supervisor，请检查容器日志: docker logs amicite" >&2
    docker logs --tail 40 amicite >&2 || true
    exit 1
    ;;
esac
