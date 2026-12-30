# Amicite · 兰言 单容器（all-in-one）镜像：Go amicite-protocol 控制面监督网关 + Mac 微信协议底座 + Node 26 app
# 构建上下文为仓库根目录：docker build --platform linux/amd64 -f deploy/allinone/Dockerfile .
# Go 控制面（:20367）托管并守护底层 Mac 协议内核（:20365 + chrome-linux 滑块验证 + 8015/8011 手机备份通道），
# 提供纯黑白高清二维码增强、无锁 0ms 账号快照、单飞预热与 WebSocket 滑块验证零拷贝隧道。
ARG GO_IMAGE=golang:1.22-bookworm
ARG NODE_IMAGE=node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ARG NODE_RUNTIME_IMAGE=node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ARG PROTOCOL_IMAGE=ghcr.io/syntaxy-lab/amicite-protocol@sha256:cca2616ae8e0e91e7b5d45bd53f9048516f4783e1ebcc4ca2168e1335570f4e1
ARG S6_OVERLAY_VERSION=3.2.3.2

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS proto-build
WORKDIR /proto-src
COPY amicite-protocol/go.mod ./
COPY amicite-protocol/cmd ./cmd
COPY amicite-protocol/internal ./internal
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /out/amicite-protocol ./cmd/amicite-protocol

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ARG NPM_REGISTRY=
WORKDIR /src
COPY app/client/package.json app/client/package-lock.json* ./client/
RUN cd client && if [ -n "$NPM_REGISTRY" ]; then \
      npm ci --registry="$NPM_REGISTRY" --no-audit --no-fund; \
    else \
      npm ci --no-audit --no-fund || npm ci --registry=https://registry.npmmirror.com --no-audit --no-fund; \
    fi
COPY app/src/shared ./src/shared
COPY app/client ./client
RUN cd client && npm run build
COPY app/package.json app/package-lock.json* ./
RUN if [ -n "$NPM_REGISTRY" ]; then \
      npm ci --registry="$NPM_REGISTRY" --no-audit --no-fund; \
    else \
      npm ci --no-audit --no-fund || npm ci --registry=https://registry.npmmirror.com --no-audit --no-fund; \
    fi
COPY app/tsconfig.json ./
COPY app/src ./src
RUN npm run build && npm prune --omit=dev

FROM --platform=linux/amd64 ${NODE_RUNTIME_IMAGE} AS node-runtime

FROM --platform=linux/amd64 ${PROTOCOL_IMAGE}
ARG S6_OVERLAY_VERSION
ARG APT_MIRROR=""
ARG APP_VERSION=
ARG VCS_REF=dev
ARG BUILD_DATE=unknown
ARG IMAGE_SOURCE=https://github.com/syntaxy-lab/Amicite
LABEL org.opencontainers.image.title="Amicite · 兰言 (all-in-one)" \
      org.opencontainers.image.description="Self-hosted WeChat backup, search & archive service (Go protocol supervisor + single container)" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.source="${IMAGE_SOURCE}"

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
      ca-certificates curl xz-utils unzip ffmpeg gosu logrotate \
      libatomic1 libstdc++6 libgcc-s1 \
      fonts-noto-cjk libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 \
      libcairo2 libcups2 libdbus-1-3 libdrm2 libexpat1 libgbm1 libglib2.0-0 \
      libnspr4 libnss3 libpango-1.0-0 libpangocairo-1.0-0 libx11-6 libxcb1 \
      libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2; \
    if [ -f /var/apps/WxBackup/var/chrome-linux.zip ] && [ ! -d /var/apps/WxBackup/var/chrome-linux ]; then \
      unzip -q /var/apps/WxBackup/var/chrome-linux.zip -d /var/apps/WxBackup/var; \
    fi; \
    if [ -f /var/apps/WxBackup/var/chrome-linux/chrome ]; then \
      chmod +x /var/apps/WxBackup/var/chrome-linux/chrome; \
    fi; \
    rm -rf /var/lib/apt/lists/*

COPY --from=node-runtime /usr/local/ /usr/local/
RUN set -eux; \
    if command -v ldd >/dev/null 2>&1; then ldd /usr/local/bin/node; fi; \
    node --version; \
    case "$(node --version)" in v26.*) ;; *) echo "unexpected Node version" >&2; exit 1;; esac

RUN set -eux; \
    curl -fsSL --retry 5 "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz" -o /tmp/s6-noarch.tar.xz; \
    echo "5379750ed30a84bbd2e2dd74847ba6b5bd29cd0b2e3ea2ec58049b57eb2eda12  /tmp/s6-noarch.tar.xz" | sha256sum -c -; \
    tar -C / -Jxpf /tmp/s6-noarch.tar.xz; \
    curl -fsSL --retry 5 "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-x86_64.tar.xz" -o /tmp/s6-x86_64.tar.xz; \
    echo "e6befcc96a437a3831386ecfc51808c5d3e939dc5fe3c02ae9284599e8aa2408  /tmp/s6-x86_64.tar.xz" | sha256sum -c -; \
    tar -C / -Jxpf /tmp/s6-x86_64.tar.xz; \
    rm -f /tmp/s6-noarch.tar.xz /tmp/s6-x86_64.tar.xz; \
    ln -sf "$(command -v gosu)" /usr/local/bin/su-exec; \
    getent group node >/dev/null || groupadd -g 1000 node; \
    id node >/dev/null 2>&1 || useradd -u 1000 -g node -s /usr/sbin/nologin node

COPY --from=proto-build /out/amicite-protocol /usr/local/bin/amicite-protocol
WORKDIR /opt/amicite
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY --from=build /src/web ./web
COPY app/protocol-logrotate.conf /etc/amicite-logrotate.conf
COPY app/entrypoint.sh /entrypoint.sh
COPY deploy/allinone/rootfs/ /
RUN chmod +x /usr/local/bin/amicite-protocol /entrypoint.sh \
    && chmod +x /etc/cont-init.d/* /etc/s6-overlay/s6-rc.d/*/run /etc/s6-overlay/s6-rc.d/*/finish /usr/local/bin/amicite-finish \
    && mkdir -p /data /data/protocol /run/amicite /var/apps/WxBackup/var/dbs /var/apps/WxBackup/shares /var/apps/WxBackup/var/log2 \
    && ln -sfn /var/apps/WxBackup/shares /protocol-shares \
    && chown -R node:node /opt/amicite /data /run/amicite

ENV NODE_ENV=production \
    AMICITE_ALLINONE=1 \
    WX_ADDR=:20385 \
    WX_WEB=web \
    WX_DATA=/data \
    WX_PROTOCOL_URL=http://127.0.0.1:20367 \
    AMICITE_PROTO_ADDR=:20367 \
    AMICITE_PROTO_MODE=auto \
    AMICITE_PROTO_DATA=/data/protocol \
    AMICITE_PROTOCOL_RESTART_FILE=/run/amicite/protocol-restart.request \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    AMICITE_VERSION="${APP_VERSION}" AMICITE_VCS_REF="${VCS_REF}" \
    AMICITE_BUILD_DATE="${BUILD_DATE}" AMICITE_IMAGE_SOURCE="${IMAGE_SOURCE}"
EXPOSE 20385 20365 20367 8015 8011 9014 24011/udp
HEALTHCHECK --interval=30s --timeout=20s --start-period=60s --retries=3 \
  CMD node -e "const a=process.env.WX_ADDR||':20385';const p=a.slice(a.lastIndexOf(':')+1)||'20385';Promise.all([fetch('http://127.0.0.1:'+p+'/healthz'),fetch('http://127.0.0.1:20367/api/wx/list')]).then(rs=>process.exit(rs.every(r=>r.ok)?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/init"]
