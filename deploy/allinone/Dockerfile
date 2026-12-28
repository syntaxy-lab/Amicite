# Amicite · 兰言 单容器（all-in-one）镜像：protocol 网关 + app 同容器
# 构建上下文为仓库根目录：docker build -f deploy/allinone/Dockerfile .
# protocol 为闭源二进制（飞牛微备份服务端 + 内嵌 Chrome，glibc/amd64），
# 故最终镜像以 protocol 镜像为底（Debian），app 以非 root 用户运行，
# 两进程由 s6-overlay 监督，app 内置看门狗自动重启挂起的 protocol。
ARG NODE_IMAGE=node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ARG NODE_RUNTIME_IMAGE=node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ARG PROTOCOL_IMAGE=ghcr.io/syntaxy-lab/amicite-protocol@sha256:cca2616ae8e0e91e7b5d45bd53f9048516f4783e1ebcc4ca2168e1335570f4e1
ARG S6_OVERLAY_VERSION=3.2.3.2

FROM ${NODE_IMAGE} AS build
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

# glibc 版 Node 运行时：从官方 bookworm-slim 镜像复制，避免在 protocol
# 底镜像内直连 nodejs.org 下载/校验/解压 tarball（CI 曾在此步失败）。
FROM ${NODE_RUNTIME_IMAGE} AS node-runtime

FROM ${PROTOCOL_IMAGE}
ARG S6_OVERLAY_VERSION
ARG APP_VERSION=
ARG VCS_REF=dev
ARG BUILD_DATE=unknown
ARG IMAGE_SOURCE=https://github.com/syntaxy-lab/Amicite
LABEL org.opencontainers.image.title="Amicite · 兰言 (all-in-one)" \
      org.opencontainers.image.description="Self-hosted WeChat backup, search & archive service (single container)" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.source="${IMAGE_SOURCE}"

# Node 26（glibc）从官方 bookworm-slim 阶段复制 /usr/local；ffmpeg/gosu
# 与 Node 动态库依赖由 apt 安装，s6-overlay tarball 钉 sha256
# （对应 S6_OVERLAY_VERSION=3.2.3.2 官方 release 的 .sha256，
# 升级版本时必须同步更新下方两个哈希）。
# libatomic1/libstdc++6/libgcc-s1 是 Node 官方二进制的动态库依赖，
# protocol 底镜像不保证自带。
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils ffmpeg gosu logrotate libatomic1 libstdc++6 libgcc-s1; \
    rm -rf /var/lib/apt/lists/*
COPY --from=node-runtime /usr/local/ /usr/local/
RUN set -eux; \
    if command -v ldd >/dev/null 2>&1; then ldd /usr/local/bin/node; fi; \
    node --version; \
    case "$(node --version)" in v26.*) ;; *) echo "unexpected Node version" >&2; exit 1;; esac
RUN set -eux; \
    curl -fsSL "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz" -o /tmp/s6-noarch.tar.xz; \
    echo "5379750ed30a84bbd2e2dd74847ba6b5bd29cd0b2e3ea2ec58049b57eb2eda12  /tmp/s6-noarch.tar.xz" | sha256sum -c -; \
    tar -C / -Jxpf /tmp/s6-noarch.tar.xz; \
    curl -fsSL "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-x86_64.tar.xz" -o /tmp/s6-x86_64.tar.xz; \
    echo "e6befcc96a437a3831386ecfc51808c5d3e939dc5fe3c02ae9284599e8aa2408  /tmp/s6-x86_64.tar.xz" | sha256sum -c -; \
    tar -C / -Jxpf /tmp/s6-x86_64.tar.xz; \
    rm -f /tmp/s6-noarch.tar.xz /tmp/s6-x86_64.tar.xz; \
    ln -sf "$(command -v gosu)" /usr/local/bin/su-exec; \
    getent group node >/dev/null || groupadd -g 1000 node; \
    id node >/dev/null 2>&1 || useradd -u 1000 -g node -s /usr/sbin/nologin node

WORKDIR /opt/amicite
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY --from=build /src/web ./web
COPY app/protocol-logrotate.conf /etc/amicite-logrotate.conf
COPY app/entrypoint.sh /entrypoint.sh
COPY deploy/allinone/rootfs/ /
RUN chmod +x /entrypoint.sh \
    && chmod +x /etc/cont-init.d/* /etc/s6-overlay/s6-rc.d/*/run /etc/s6-overlay/s6-rc.d/*/finish /usr/local/bin/amicite-finish \
    && mkdir -p /data /run/amicite /var/apps/WxBackup/var/dbs /var/apps/WxBackup/shares /var/apps/WxBackup/var/log2 \
    && ln -sfn /var/apps/WxBackup/shares /protocol-shares \
    && chown -R node:node /opt/amicite /data /run/amicite

ENV NODE_ENV=production \
    AMICITE_ALLINONE=1 \
    WX_ADDR=:20385 \
    WX_WEB=web \
    WX_DATA=/data \
    WX_PROTOCOL_URL=http://127.0.0.1:20365 \
    AMICITE_PROTOCOL_RESTART_FILE=/run/amicite/protocol-restart.request \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    AMICITE_VERSION="${APP_VERSION}" AMICITE_VCS_REF="${VCS_REF}" \
    AMICITE_BUILD_DATE="${BUILD_DATE}" AMICITE_IMAGE_SOURCE="${IMAGE_SOURCE}"
EXPOSE 20385 20365 8015 8011 9014 24011/udp
HEALTHCHECK --interval=30s --timeout=20s --start-period=60s --retries=3 \
  CMD node -e "const a=process.env.WX_ADDR||':20385';const p=a.slice(a.lastIndexOf(':')+1)||'20385';Promise.all([fetch('http://127.0.0.1:'+p+'/healthz'),fetch('http://127.0.0.1:20365/api/wx/list')]).then(rs=>process.exit(rs.every(r=>r.ok)?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/init"]
