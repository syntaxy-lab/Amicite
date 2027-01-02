# 100% Open-Source Multi-Arch Protocol Engine (linux/amd64 + linux/arm64)
# Replaces the legacy closed-source paywalled WxBackup binary with:
#   1. Go native amicite-protocol daemon (lock-free :20365 control plane + BakChat v3.5 + SQLCipher 4 decryptor)
#   2. Optional Official Universal Linux WeChat 4.x client in isolated Xvfb slots (pass --build-arg WECHAT_DEB_URL=...)
FROM --platform=$BUILDPLATFORM golang:1.22-bookworm AS build
ARG TARGETOS=linux
ARG TARGETARCH=amd64
WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/amicite-protocol ./cmd/amicite-protocol

FROM debian:bookworm-slim
ARG WECHAT_DEB_URL=""

RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl dbus-x11 xvfb x11-apps xdotool fonts-noto-cjk \
      gdb python3 libcap2-bin \
      libglib2.0-0 libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
      libasound2 libpango-1.0-0 libcairo2 libxss1 libxcb-icccm4 libxcb-image0 \
      libxcb-keysyms1 libxcb-randr0 libxcb-render-util0 libxcb-shape0 \
      libxcb-xfixes0 libxcb-xinerama0 libxcb-xkb1 libxkbcommon-x11-0; \
    if [ -n "${WECHAT_DEB_URL}" ]; then \
      curl -fsSL "${WECHAT_DEB_URL}" -o /tmp/wechat.deb; \
      apt-get install -y --no-install-recommends /tmp/wechat.deb || (dpkg -i /tmp/wechat.deb || apt-get install -f -y --no-install-recommends); \
      rm -f /tmp/wechat.deb; \
    fi; \
    useradd -m -u 1000 -s /bin/sh amicite; \
    mkdir -p /data; \
    chown -R amicite:amicite /data; \
    rm -rf /var/lib/apt/lists/*

COPY wcdb-auto-capture.py /usr/local/bin/wcdb-auto-capture.py
RUN chmod 0755 /usr/local/bin/wcdb-auto-capture.py
COPY --from=build /out/amicite-protocol /usr/local/bin/amicite-protocol
RUN setcap cap_sys_ptrace=ep /usr/bin/gdb && setcap cap_sys_ptrace=ep /usr/local/bin/amicite-protocol
USER amicite
WORKDIR /data
ENV AMICITE_PROTO_ADDR=":20365" \
    AMICITE_PROTO_MODE="auto" \
    AMICITE_PROTO_DATA="/data" \
    AMICITE_PREWARM_QR="1"
EXPOSE 20365 8011 24011/udp
ENTRYPOINT ["/usr/local/bin/amicite-protocol"]
