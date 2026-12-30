# Amicite · 兰言 双容器协议网关镜像：Go amicite-protocol 监督控制面 (:20367) + Mac 微信协议扫码 & 滑块验证底座 (:20365)
# 构建上下文为仓库根目录：docker build --platform linux/amd64 -f protocol-bridge/Dockerfile .
ARG GO_IMAGE=golang:1.22-bookworm
ARG PROTOCOL_IMAGE=ghcr.io/syntaxy-lab/amicite-protocol@sha256:cca2616ae8e0e91e7b5d45bd53f9048516f4783e1ebcc4ca2168e1335570f4e1

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS build
WORKDIR /src
COPY amicite-protocol/go.mod ./
COPY amicite-protocol/cmd ./cmd
COPY amicite-protocol/internal ./internal
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /out/amicite-protocol ./cmd/amicite-protocol

FROM --platform=linux/amd64 ${PROTOCOL_IMAGE}
ARG APT_MIRROR=""
USER root

RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    if [ -n "${APT_MIRROR}" ]; then \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://deb.debian.org|https://${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
      if [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://deb.debian.org|https://${APT_MIRROR}|g; s|http://security.debian.org|https://${APT_MIRROR}|g" /etc/apt/sources.list; \
      fi; \
    fi; \
    apt-get -o Acquire::Retries=5 update; \
    apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      ca-certificates fonts-noto-cjk libasound2 libatk-bridge2.0-0 libatk1.0-0 \
      libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libexpat1 libgbm1 \
      libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libpangocairo-1.0-0 \
      libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
      libxkbcommon0 libxrandr2 unzip; \
    if [ -f /var/apps/WxBackup/var/chrome-linux.zip ] && [ ! -d /var/apps/WxBackup/var/chrome-linux ]; then \
      unzip -q /var/apps/WxBackup/var/chrome-linux.zip -d /var/apps/WxBackup/var; \
    fi; \
    if [ -f /var/apps/WxBackup/var/chrome-linux/chrome ]; then \
      chmod +x /var/apps/WxBackup/var/chrome-linux/chrome; \
    fi; \
    mkdir -p /data /var/apps/WxBackup/var/dbs /var/apps/WxBackup/shares /var/apps/WxBackup/var/log2; \
    rm -rf /var/lib/apt/lists/*

COPY --from=build /out/amicite-protocol /usr/local/bin/amicite-protocol
RUN chmod +x /usr/local/bin/amicite-protocol

WORKDIR /var/apps/WxBackup/var
ENV AMICITE_PROTO_ADDR=":20367" \
    AMICITE_PROTO_MODE="auto" \
    AMICITE_PROTO_DATA="/data"
EXPOSE 20367 20365 8015 8011 9014 24011/udp
ENTRYPOINT ["/usr/local/bin/amicite-protocol"]
