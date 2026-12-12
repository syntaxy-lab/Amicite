#!/bin/bash
set -e
cd "$(dirname "$0")"
REPO_ROOT="$(cd .. && pwd)"

PORT="${1:-${WX_PORT:-20385}}"

detect_lan_ip() {
  if [ -n "${BACKUP_IP:-}" ]; then
    printf '%s' "$BACKUP_IP"
    return
  fi
  if command -v route >/dev/null 2>&1 && command -v ipconfig >/dev/null 2>&1; then
    local iface
    iface="$(route -n get default 2>/dev/null | awk '/interface:/{print $2}' | head -n1 || true)"
    if [ -n "$iface" ]; then
      local ip
      ip="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"
      if [ -n "$ip" ]; then
        printf '%s' "$ip"
        return
      fi
    fi
    for iface in en0 en1 en2 en3 en4 en5; do
      local ip
      ip="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"
      if [ -n "$ip" ]; then
        printf '%s' "$ip"
        return
      fi
    done
  fi
  if command -v ip >/dev/null 2>&1; then
    local ip
    ip="$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}' || true)"
    if [ -n "$ip" ]; then
      printf '%s' "$ip"
      return
    fi
  fi
  hostname -I 2>/dev/null | awk '{print $1}' || true
}

mkdir -p "$REPO_ROOT/deploy/data" "$REPO_ROOT/protocol-bridge/data/dbs" "$REPO_ROOT/protocol-bridge/data/shares" "$REPO_ROOT/protocol-bridge/data/log2"

BACKUP_IP="$(detect_lan_ip)"
HOST_DEVICE_NAME="${WX_DEVICE_NAME:-$(scutil --get ComputerName 2>/dev/null || scutil --get LocalHostName 2>/dev/null || hostname -s 2>/dev/null || hostname 2>/dev/null || true)}"
RAW_HOSTNAME="$(scutil --get LocalHostName 2>/dev/null || hostname -s 2>/dev/null || hostname 2>/dev/null || echo amicite-host)"
PROTOCOL_HOSTNAME="${PROTOCOL_HOSTNAME:-$(printf '%s' "$RAW_HOSTNAME" | tr -cd 'a-zA-Z0-9.-' | sed 's/^[.-]*//;s/[.-]*$//' | cut -c1-63)}"
[ -n "$PROTOCOL_HOSTNAME" ] || PROTOCOL_HOSTNAME="amicite-host"

# 清理可能残留的旧容器，确保切换为同网络一体化编排
docker rm -f amicite-app amicite-protocol >/dev/null 2>&1 || true

WX_PORT="$PORT" \
BACKUP_IP="$BACKUP_IP" \
PROTOCOL_HOSTNAME="$PROTOCOL_HOSTNAME" \
WX_DEVICE_NAME="$HOST_DEVICE_NAME" \
docker compose -f "$REPO_ROOT/deploy/local/docker-compose.yml" up -d

echo "[run] Amicite 已启动 -> http://127.0.0.1:$PORT (内置网关已自动连通, 局域网 IP: ${BACKUP_IP:-auto}, 设备名: ${HOST_DEVICE_NAME:-auto})"
