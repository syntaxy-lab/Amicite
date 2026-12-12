#!/bin/bash
set -e
cd "$(dirname "$0")"
REPO_ROOT="$(cd .. && pwd)"
source "${REPO_ROOT}/scripts/version.sh"

echo "[build] 构建主服务镜像 amicite:app (version: ${APP_VERSION}, sha: ${GIT_SHA})"
docker build \
  --build-arg "APP_VERSION=${APP_VERSION}" \
  --build-arg "VCS_REF=${GIT_SHA}" \
  --build-arg "BUILD_DATE=${BUILD_DATE}" \
  --build-arg "IMAGE_SOURCE=${IMAGE_SOURCE}" \
  -t amicite:app "${REPO_ROOT}/app"
if docker image inspect amicite:protocol >/dev/null 2>&1; then
  echo '[build] 检测到基础协议镜像 amicite:protocol，同步构建内置网关镜像 amicite:protocol-ready'
  docker build --platform linux/amd64 -t amicite:protocol-ready "${REPO_ROOT}/protocol-bridge"
fi
echo '[build] 完成'
