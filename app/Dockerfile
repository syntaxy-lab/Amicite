# 业务服务镜像：React (shadcn/ui) + Node.js + TypeScript 多阶段构建
ARG NODE_IMAGE=node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
FROM ${NODE_IMAGE} AS build
ARG NPM_REGISTRY=
WORKDIR /src

# 1. 构建前端
COPY client/package.json client/package-lock.json* ./client/
RUN cd client && if [ -n "$NPM_REGISTRY" ]; then \
      npm ci --registry="$NPM_REGISTRY" --no-audit --no-fund; \
    else \
      npm ci --no-audit --no-fund || npm ci --registry=https://registry.npmmirror.com --no-audit --no-fund; \
    fi
COPY src/shared ./src/shared
COPY client ./client
RUN cd client && npm run build

# 2. 构建后端
COPY package.json package-lock.json* ./
RUN if [ -n "$NPM_REGISTRY" ]; then \
      npm ci --registry="$NPM_REGISTRY" --no-audit --no-fund; \
    else \
      npm ci --no-audit --no-fund || npm ci --registry=https://registry.npmmirror.com --no-audit --no-fund; \
    fi
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM ${NODE_IMAGE}
ARG APP_VERSION=
ARG VCS_REF=dev
ARG BUILD_DATE=unknown
ARG IMAGE_SOURCE=https://github.com/Amicite
LABEL org.opencontainers.image.title="Amicite · 兰言" \
      org.opencontainers.image.description="Self-hosted WeChat backup, search & archive service" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.source="${IMAGE_SOURCE}"

RUN sed -i 's#https://[^/]*/#https://mirrors.aliyun.com/alpine/#g' /etc/apk/repositories && apk add --no-cache ffmpeg su-exec logrotate || (sed -i 's#https://mirrors.aliyun.com/alpine/#https://cdn.alpinelinux.org/#g' /etc/apk/repositories && apk add --no-cache ffmpeg su-exec logrotate)
WORKDIR /opt/amicite
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY --from=build /src/web ./web
COPY protocol-logrotate.conf /etc/amicite-logrotate.conf
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && mkdir -p /data && chown -R node:node /opt/amicite /data
ENV NODE_ENV=production WX_ADDR=:20365 WX_WEB=web WX_DATA=/data \
    AMICITE_VERSION="${APP_VERSION}" AMICITE_VCS_REF="${VCS_REF}" AMICITE_BUILD_DATE="${BUILD_DATE}" AMICITE_IMAGE_SOURCE="${IMAGE_SOURCE}"
EXPOSE 20365
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const a=process.env.WX_ADDR||':20365';const p=a.slice(a.lastIndexOf(':')+1)||'20365';fetch('http://127.0.0.1:'+p+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/entrypoint.sh"]
