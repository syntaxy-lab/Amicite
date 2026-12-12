#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")"
REPO_ROOT="$(cd .. && pwd)"

IMAGE_REGISTRY="${IMAGE_REGISTRY:-ghcr.io/syntaxy-lab}"
IMAGE_TAG="${IMAGE_TAG:-latest}"
TARGET_PLATFORM="${TARGET_PLATFORM:-linux/amd64}"
PUBLISH_PROTOCOL="${PUBLISH_PROTOCOL:-0}"

source "${REPO_ROOT}/scripts/version.sh"

APP_REMOTE_TAG="${IMAGE_REGISTRY}/amicite-app:${IMAGE_TAG}"
APP_SHA_TAG="${IMAGE_REGISTRY}/amicite-app:${GIT_SHA}"
PROTO_REMOTE_TAG="${IMAGE_REGISTRY}/amicite-protocol:${IMAGE_TAG}"
PROTO_SHA_TAG="${IMAGE_REGISTRY}/amicite-protocol:${GIT_SHA}"

echo "[publish] 目标仓库: ${IMAGE_REGISTRY}"
echo "[publish] 目标平台: ${TARGET_PLATFORM}"
echo "[publish] 构建主服务镜像: ${APP_REMOTE_TAG} (version: ${APP_VERSION}, sha: ${GIT_SHA})"

docker build \
  --platform "${TARGET_PLATFORM}" \
  --build-arg "APP_VERSION=${APP_VERSION}" \
  --build-arg "VCS_REF=${GIT_SHA}" \
  --build-arg "BUILD_DATE=${BUILD_DATE}" \
  --build-arg "IMAGE_SOURCE=${IMAGE_SOURCE}" \
  -t amicite:app \
  -t "${APP_REMOTE_TAG}" \
  -t "${APP_SHA_TAG}" \
  "${REPO_ROOT}/app"

push_with_hints() {
  local ref="$1"
  echo "[publish] 推送镜像: ${ref}"
  if ! docker push "${ref}"; then
    local reg_host="${IMAGE_REGISTRY%%/*}"
    echo "" >&2
    echo "[publish] 推送失败: ${ref}" >&2
    echo "[publish] 请先登录目标镜像仓库（例如 GHCR 需具备 write:packages 权限）:" >&2
    echo "  docker login ${reg_host}" >&2
    return 1
  fi
}

push_with_hints "${APP_REMOTE_TAG}"
push_with_hints "${APP_SHA_TAG}"

if [ "${PUBLISH_PROTOCOL}" = "1" ]; then
  if docker image inspect amicite:protocol >/dev/null 2>&1; then
    echo "[publish] 检测到基础协议镜像 amicite:protocol，同步构建内置网关镜像..."
    docker build \
      --platform linux/amd64 \
      -t amicite:protocol-ready \
      "${REPO_ROOT}/protocol-bridge"
  elif ! docker image inspect amicite:protocol-ready >/dev/null 2>&1; then
    echo "[publish] 错误: 本地既无 amicite:protocol 也无 amicite:protocol-ready，无法推送协议网关镜像。" >&2
    exit 1
  fi

  docker tag amicite:protocol-ready "${PROTO_REMOTE_TAG}"
  docker tag amicite:protocol-ready "${PROTO_SHA_TAG}"
  push_with_hints "${PROTO_REMOTE_TAG}"
  push_with_hints "${PROTO_SHA_TAG}"
fi

echo ""
echo "[publish] 全部推送完成！"
echo "  - 主服务镜像: ${APP_REMOTE_TAG}"
echo "  - 版本标签:   ${APP_SHA_TAG}"
if [ "${PUBLISH_PROTOCOL}" = "1" ]; then
  echo "  - 协议网关:   ${PROTO_REMOTE_TAG}"
fi
echo "[publish] 现在可以在部署环境中拉取新镜像或应用内点击「检查更新」。"
