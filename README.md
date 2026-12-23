<div align="center">

<img src="app/client/public/logo.svg" width="112" height="112" alt="Amicite · 兰言 Logo" />

<h1>Amicite · 兰言</h1>

<p><b>把微信聊天记录安稳保存在自己的电脑或 NAS 上</b></p>
<p><sub>Self-hosted WeChat chat history backup, full-text search, annual report &amp; export</sub></p>

<p>
  <a href="https://github.com/syntaxy-lab/Amicite/pkgs/container/amicite-app"><img src="https://img.shields.io/badge/GHCR-amicite--app-2496ED?style=flat-square&logo=docker&logoColor=white" alt="GHCR amicite-app" /></a>
  <a href="https://github.com/syntaxy-lab/Amicite/pkgs/container/amicite-protocol"><img src="https://img.shields.io/badge/GHCR-amicite--protocol-2496ED?style=flat-square&logo=docker&logoColor=white" alt="GHCR amicite-protocol" /></a>
  <a href="deploy/fnos/README.md"><img src="https://img.shields.io/badge/fnOS-.fpk%20%2F%20Compose-10b981?style=flat-square" alt="飞牛 fnOS" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-blue?style=flat-square" alt="MITNC-1.0" /></a>
</p>

</div>

> **为什么叫「Amicite · 兰言」？**  
> 英文 **Amicite** 来自拉丁词根 *Amici*（挚友），亦是一种天然矿晶；中文「**兰言**」出自《周易》“同心之言，其臭（xiù）如兰”。它帮你把文字、语音、图片、视频和文件，安稳留在自己的设备里。

---

## 核心功能

- **查看与全文检索**：支持单聊、群聊、企业微信和公众号，按联系人、星标、日期快速筛选并定位上下文。
- **多媒体与语音播放**：自动整理图片、视频、文件、链接与语音（内置 SILK 解码与常见格式在线播放），支持文档/压缩包预览。
- **年度报告与统计**：自动统计每日消息量、Top 联系人、连续聊天天数和常用热词。
- **导出与迁移**：支持导出为 HTML / TXT / CSV / JSON 或 `.tar.gz` 搬家包，并支持导入原「微备份（WeBackup）」`.xb` 目录（复制或零拷贝原地引用）。
- **扫码备份与传回手机**：内置微信协议网关，同一局域网打开网页即可扫码增量备份或将记录传回手机。
- **隐私安全**：数据完全保存在本地，可为单个微信账号设置 6–64 位访问密码。

---

## 快速开始（直接拉取即可使用）

镜像已公开托管在 `ghcr.io/syntaxy-lab`，**无需登录、无需自行编译**。

### 方式一：Docker Compose（推荐 · Linux / 群晖 / 威联通 / 绿联 / Portainer）

```bash
curl -fsSL https://raw.githubusercontent.com/syntaxy-lab/Amicite/main/docker-compose.yml -o docker-compose.yml
docker compose up -d
```

> **中国大陆用户加速拉取**：Docker 默认的 `registry-mirrors` 仅对 Docker Hub 生效，不会加速 `ghcr.io`。大陆环境推荐通过 `IMAGE_REGISTRY` 使用国内 GHCR 加速源（若 `raw.githubusercontent.com` 访问受限，可直接保存本仓库 [docker-compose.yml](docker-compose.yml) 后在同目录执行）：
>
> ```bash
> # 写入 .env 持久化加速源（推荐 1ms 源；也可换为 ghcr.nju.edu.cn/syntaxy-lab）
> echo "IMAGE_REGISTRY=ghcr.1ms.run/syntaxy-lab" > .env
> docker compose up -d
> ```

启动后浏览器访问 `http://<你的设备IP>:20385`（本机为 `http://127.0.0.1:20385`）即可扫码使用。

### 方式二：飞牛 fnOS NAS

- **Docker Compose**：在飞牛「Docker → Compose → 新增项目」直接粘贴 [deploy/fnos/docker-compose.yml](deploy/fnos/docker-compose.yml) 启动（默认挂载 `/vol1/1000`）。
- **FPK 应用包**：执行 `make fnos-fpk` 生成 `amicite.fpk` 后，在飞牛「应用中心 → 手动安装」上传安装（详见 [deploy/fnos/README.md](deploy/fnos/README.md)）。

> **飞牛部署前提示**：若此前安装并开启了飞牛原生「**微备份**」，请先停用或卸载以释放 `8015` 和 `20365` 端口；原数据目录可保留，安装兰言后直接在界面导入即可。

---

## 使用与更新

1. **扫码备份**：确保手机与电脑/NAS 在同一局域网 Wi-Fi，打开网页右上角「**+ 新增微信号**」扫码登录后，点「**备份**」即可增量同步。
2. **导入旧目录 / 修改存储目录**：可在「**导入备份 → 微备份目录迁移**」选择复制或原地引用旧目录；在「**系统设置 → 存储目录**」选中账号修改路径时会自动迁移该账号数据库与缓存附件。
3. **检查更新**：在网页右上角「**版本与帮助 → 检查更新**」即可拉取最新镜像或应用内热更新（内置 GHCR 国内加速源自动容灾切换）。

---

## 可选环境变量

默认 [docker-compose.yml](docker-compose.yml) 采用 `network_mode: host` 开箱即用，通常无需修改；需要自定义时可传入以下变量：

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `WX_PORT` | `20385` | 网页访问端口 |
| `BACKUP_IP` | 自动探测 | 多网卡环境下手机连不上时指定宿主机局域网 IP |
| `WX_DEVICE_NAME` | 自动识别 | 手机微信端显示的设备名称 |
| `WX_HOST_ROOTS` | 自动探测 | 目录选择器优先显示的宿主机挂载路径（逗号分隔） |
| `IMAGE_REGISTRY` | `ghcr.io/syntaxy-lab` | 切换镜像仓库前缀（大陆加速可设为 `ghcr.1ms.run/syntaxy-lab` 或 `ghcr.nju.edu.cn/syntaxy-lab`） |
| `IMAGE_MIRROR` | 自动探测 | 应用内检查/拉取更新时优先使用的 GHCR 加速域名（如 `ghcr.1ms.run`），默认按 `ghcr.io` → `ghcr.1ms.run` → `ghcr.nju.edu.cn` 自动容灾；设 `AMICITE_REGISTRY_MIRRORS=none` 可禁用 |

---

<details>
<summary><b>本地源码开发与构建</b></summary>

```bash
# 安装依赖（Node.js >= 26）
cd app && npm install && cd client && npm install && cd ../..

# 构建前端静态资源到 app/web/
make build-client

# 运行类型检查、Lint 与全部前后端测试
make test

# 打包飞牛 fnOS 安装包（输出 ./amicite.fpk）
make fnos-fpk

# 本地启动后端开发模式
cd app && npm run dev
```

</details>

---

## 开源协议

本项目基于 [MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/the-shop/mitnc/blob/main/LICENSE) 发布：在 MIT 许可基础上，排除 Anthropic 及其关联方 / Claude 对本项目的任何使用（含训练、评估、抓取等）。详见 [LICENSE](LICENSE)。
