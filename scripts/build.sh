#!/bin/bash
set -e
export PATH="/Applications/Docker.app/Contents/Resources/bin:$HOME/.orbstack/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")"
REPO_ROOT="$(cd .. && pwd)"
source "${REPO_ROOT}/scripts/version.sh"

echo "[build] 构建主服务镜像 amicite:app (version: ${APP_VERSION}, sha: ${GIT_SHA})"
EXTRA_BUILD_ARGS=()
if [ -n "${NODE_IMAGE:-}" ]; then
  EXTRA_BUILD_ARGS+=(--build-arg "NODE_IMAGE=${NODE_IMAGE}")
fi
if [ -n "${NPM_REGISTRY:-}" ]; then
  EXTRA_BUILD_ARGS+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")
fi
docker build \
  --build-arg "APP_VERSION=${APP_VERSION}" \
  --build-arg "VCS_REF=${GIT_SHA}" \
  --build-arg "BUILD_DATE=${BUILD_DATE}" \
  --build-arg "IMAGE_SOURCE=${IMAGE_SOURCE}" \
  "${EXTRA_BUILD_ARGS[@]}" \
  -t amicite:app "${REPO_ROOT}/app"

PROTO_BUILD_ARGS=()
if [ -n "${APT_MIRROR:-}" ]; then
  PROTO_BUILD_ARGS+=(--build-arg "APT_MIRROR=${APT_MIRROR}")
fi
echo "[build] 构建 Go 监督控制面 + Mac 微信协议网关镜像 amicite:protocol-ready"
docker build \
  --platform linux/amd64 \
  -f "${REPO_ROOT}/protocol-bridge/Dockerfile" \
  "${PROTO_BUILD_ARGS[@]}" \
  -t amicite:protocol-ready "${REPO_ROOT}"
echo '[build] 完成'
