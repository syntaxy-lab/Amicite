# 内置协议网关 (`protocol-bridge/`)

本目录保存微信协议网关镜像定义（`Dockerfile`）及网关持久化数据目录（`data/`）。

正常部署时**无需单独进入本目录手动启停**：在仓库根目录执行 `make run` 或 `docker compose up -d` 时，网关会随主服务一起自动启动并自动连通。
