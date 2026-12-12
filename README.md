<div align="center">

<img src="app/client/public/logo.svg" width="132" height="132" alt="Amicite · 兰言 — 私有化微信聊天记录备份与归档工具 Logo" />

<h1>Amicite · 兰言</h1>

<p><b>把微信聊天记录安稳保存在自己的电脑或 NAS 上 · 私有化微信备份、全文检索、年度报告与多格式导出</b></p>
<p><sub>Self-hosted WeChat chat history backup, full-text search, annual report & multi-format export for Docker & NAS (fnOS / Synology / Linux)</sub></p>

<p>
  <a href="https://github.com/syntaxy-lab/Amicite/releases"><img src="https://img.shields.io/github/v/release/syntaxy-lab/Amicite?style=flat-square&label=Release" alt="GitHub Release" /></a>
  <a href="https://github.com/syntaxy-lab/Amicite/pkgs/container/amicite-app"><img src="https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker multi-arch amd64/arm64" /></a>
  <a href="deploy/fnos/README.md"><img src="https://img.shields.io/badge/fnOS-.fpk%20%2F%20Compose-10b981?style=flat-square" alt="飞牛 fnOS NAS FPK" /></a>
  <img src="https://img.shields.io/badge/Stack-Node.js%2026%20%7C%20TypeScript%20%7C%20React%2019%20%7C%20SQLite-339933?style=flat-square" alt="Node.js TypeScript React SQLite" />
</p>

<p>
  <a href="#它能做什么">功能特性</a> ·
  <a href="#快速部署通用-docker-compose--nas-专用方案">快速部署</a> ·
  <a href="#产品使用指南">使用指南</a> ·
  <a href="deploy/fnos/README.md">飞牛 fnOS 指南</a> ·
  <a href="#english-overview">English Overview</a>
</p>

</div>

> **为什么叫「Amicite · 兰言」？**
> 英文名 **Amicite** 来自拉丁词根 *Amici*（挚友）；中文名「**兰言**」出自《周易》“同心之言，其臭（xiù）如兰”，意思是知己好友之间交心的谈话。这是一个开源自托管（Self-hosted）的微信聊天记录备份与本地归档工具，帮你把日常的聊天文字、语音、图片、视频和文件，老老实实保存在自己的电脑或 NAS 设备里。

---

## 它能做什么

| 功能 | 说明 |
| :--- | :--- |
| **查看和搜索聊天** | 支持微信单聊、群聊、企业微信和公众号消息浏览，内置 SQLite 全文索引，可按星标、联系人、日期快速筛选，也能直接搜关键词并跳转到当时的上下文 |
| **看图、听语音、看视频** | 把聊天里的图片、视频、SILK 语音（自动转码播放）、文件和链接按时间线整理在一起，支持直接在线预览文档、压缩包和视频，不用一张张翻 |
| **年度报告与统计** | 自动生成微信年度聊天报告，统计每天聊了多少、最常聊的人、连续聊天天数和常用热词，也支持按年份切换回顾 |
| **导出与换机迁移** | 支持将微信聊天记录导出为离线网页（HTML）、TXT、CSV 或 JSON；换电脑或 NAS 时，也能打包成 `.tar.gz` 一键搬家；也支持直接导入原「微备份（WeBackup）」`.xb` 数据目录 |
| **扫码备份与传回手机** | 内置微信协议网关，局域网打开网页即可扫码增量备份（遇到安全验证会弹出滑块交互），也支持将记录恢复传回手机微信 |
| **本地存储与密码保护** | 所有数据完全私有化保存在本地磁盘/NAS，支持为单个微信账号设 6–64 位访问密码，没密码时聊天记录和图片/视频都打不开，输错多次会自动锁定一会 |

---

## 快速部署（通用 Docker Compose / NAS 专用方案）

### 1. 通用环境（Linux / 群晖 Synology / 威联通 QNAP / 绿联 / 极空间 / Unraid / Portainer）

主程序与内置微信协议网关已在根目录 [docker-compose.yml](docker-compose.yml) 中配置为 `network_mode: host` 零配置互通方案。**无需编译构建、无需新建 `.env`** —— 执行一条命令即可直通宿主机局域网网卡并拉起服务：

```bash
docker compose up -d
```

启动后浏览器打开 `http://<你的设备IP>:20385`（本机访问 `http://127.0.0.1:20385`）即可直接扫码使用。

> - 默认从 GitHub Container Registry（`ghcr.io/syntaxy-lab`）直接拉取多架构镜像，无需手动编译。
> - 如需切换为其他自建镜像仓库，启动时覆盖环境变量即可：
>   ```bash
>   IMAGE_REGISTRY=ghcr.io/<你的GitHub用户名> docker compose up -d
>   ```

### 2. 飞牛 fnOS NAS 专用部署（FPK 应用包 / 独立 Compose）

飞牛专用配置已单独存放在 [deploy/fnos/](deploy/fnos/README.md)，提供两种开箱方式（均支持宿主机用户目录 `/vol1/1000` 同路径直通挂载，无需换算路径）：

- **方式一：`.fpk` 应用包手动安装（推荐）**
  1. 前往 [GitHub Releases](https://github.com/syntaxy-lab/Amicite/releases) 下载最新版本的 `amicite.fpk`（或在仓库根目录执行 `make fnos-fpk` 本地打包生成）；
  2. 在飞牛「应用中心 → 手动安装 → 从电脑上传」选中该 `.fpk` 文件；
  3. 安装向导内可直接配置用户根目录（默认 `/vol1/1000`）、访问端口和设备名称，安装后会在飞牛桌面生成应用图标，并由飞牛存储空间统一托管数据与启停状态。
- **方式二：飞牛 Docker Compose 项目**
  - 直接将 [deploy/fnos/docker-compose.yml](deploy/fnos/docker-compose.yml) 粘贴到飞牛「Docker → Compose → 新增项目」即可启动。

> **飞牛部署前必看**：如果你此前在飞牛安装并开启了原生应用「**微备份**」，请**先停用或卸载原生「微备份」**（释放 `8015` 和 `20365` 端口），否则手机微信发起备份时连到未登录会话的旧服务会报错「**暂无法导出**」并导致兰言等待超时。如需保留原「微备份」旧数据，保留其磁盘目录，装好兰言后在界面直接导入即可。

---

## 产品使用指南

### 1. 手机扫码登录与增量备份

1. 打开兰言网页右上角「**+ 新增微信号**」，使用手机微信扫码并确认登录（如遇安全滑块，页面会自动弹出交互窗口供你滑动完成）。
2. 确保手机与部署兰言的电脑/NAS 处于**同一局域网 Wi-Fi**，且手机微信已开启「本地网络」权限。
3. 点击账号卡片上的「**备份**」（或在手机微信「我 → 设置 → 聊天 → 聊天记录迁移与备份 → 备份到电脑」中选择全部/部分聊天），兰言会自动接管并实时展示下载、入库与全文索引进度。
4. 之后每次备份都会按增量水印自动去重入库，不会重复保存旧消息。

### 2. 浏览选择宿主机 / 用户目录（导入旧数据 & 自定义存储位置）

- 在「**导入备份 → 微备份目录迁移**」或「**系统设置 → 存储目录**」中点击「**浏览**」即可打开目录选择器：
  - 顶部**快捷入口**会自动列出容器内可见的常用目录与已挂载的宿主机目录（例如飞牛挂载的 `/vol1/1000`、`/data/accounts`、`/data`、`/protocol-shares` 及根目录 `/`）。
  - 可直接点击进入 `/` 根目录与宿主机挂载目录，不受系统目录过滤阻拦（仅程序自身内部目录如静态资源与热更新目录会被保护跳过）。

### 3. 更改目录与导入迁移时的数据拷贝规则

不同场景下的数据处理方式如下，操作前可按需选择：

| 操作场景 | 是否自动拷贝/移动数据 | 说明 |
| :--- | :--- | :--- |
| **「系统设置 → 存储目录」选中具体账号后修改路径** | **是（自动迁移）** | 自动把该账号 `.db` 主库移动到新目录（跨分区时自动复制后删除旧库），把 `media_cache` 中被引用的缓存复制到新目录；若此前已是自定义目录，还会自动移动被引用的 `/WeChatFiles/...` 附件。建议在非备份/恢复时段执行，超大库跨分区耗时较长。 |
| **「系统设置 → 存储目录」未选账号修改全局默认目录** | **否** | 仅保存后续新接入账号的默认落盘目录，不会搬迁已经存在的账号数据库。 |
| **「导入备份 → 微备份目录迁移」（复制模式，默认）** | **是（只读复制）** | 读取原「微备份」`.xb` 数据库写入兰言库，并将原目录 `BackupFiles/`、`MigrationFiles/` 下的图片/语音/视频/文件复制到兰言当前账号目录，**原目录保持不变**。 |
| **「导入备份 → 微备份目录迁移」（原地引用模式）** | **否（零拷贝）** | 仅把消息与通讯录写入兰言 `.db`，媒体附件继续直接从原目录读取（适合 200GB+ 大容量 NAS 原地挂载；需保持原目录挂载长期有效）。 |

### 4. 查看、导出、传回手机与安全锁

- **浏览与检索**：点击账号进入聊天界面，支持按会话、联系人、日期、关键词全文检索及媒体图库/文档压缩包在线预览。
- **导出聊天与迁移包**：支持单会话或批量导出为 HTML / TXT / CSV / JSON；在「系统设置」或账号卡片可导出 `.tar.gz` 完整迁移包用于跨设备搬家。
- **传回手机**：点击「传回手机」，勾选需要恢复的会话后按手机端提示确认接收即可。
- **密码保护**：在「系统设置」为单个账号设置 6–64 位访问口令；开启后需输入口令解锁才能查看消息和附件。

---

## 版本更新

### 1. 应用内一键更新（推荐）

打开网页右上角「**版本与帮助**」→ 点击「**检查更新**」→ 有新版本时点击「**立即更新**」：
- 如果挂载了 `/var/run/docker.sock`，会自动拉取新镜像并保留现有挂载与网络配置重建容器；
- 如果环境未挂载或无法访问 `/var/run/docker.sock`，会自动回退为容器内应用热更新，无需额外配置。

### 2. 发布新版本镜像

- **GitHub Actions 自动构建（推荐）**：已配置 [.github/workflows/docker-publish.yml](.github/workflows/docker-publish.yml)，推送代码到 `main` 分支或推送 `v*` 标签后会自动派生版本号，构建推送 `linux/amd64` 与 `linux/arm64` 多架构镜像至 `ghcr.io/syntaxy-lab/amicite-app`；推送 `v*` 标签（或在 Release 页面新建对应标签发布）时还会自动打包 `amicite.fpk` 并附带上传至对应的 [GitHub Releases](https://github.com/syntaxy-lab/Amicite/releases)。
- **手动推包（可选）**：
  ```bash
  make publish
  ```

---

## 可选环境变量（通用部署一般无需设置）

通用 [docker-compose.yml](docker-compose.yml) 默认开箱即用：使用 `network_mode: host` 直接感知宿主机局域网 IP（避免桥接网段导致手机微信无法回连），数据自动保存在 `deploy/data/`（容器内 `/data`），媒体自动读取 `protocol-bridge/data/shares`（容器内 `/protocol-shares`），网关默认监听 `127.0.0.1:20365`。

仅在需要覆盖默认行为时才需传入以下变量（可直接命令行传参，或按需放在同级 `.env` 文件中）：

| 变量 | 默认值 | 何时需要修改 |
| :--- | :--- | :--- |
| `WX_PORT` | `20385` | 需要更换网页访问端口时（例如 `WX_PORT=8080 docker compose up -d`） |
| `IMAGE_REGISTRY` | `ghcr.io/syntaxy-lab` | 改用其他镜像仓库或私有镜像源时 |
| `IMAGE_TAG` / `PROTOCOL_IMAGE_TAG` | `latest` | 需要固定某个版本标签时 |
| `BACKUP_IP` | 自动识别 | 仅当多网卡或跨网段导致手机无法发起备份连接时，填宿主机局域网 IP |
| `WX_DEVICE_NAME` | 自动识别 | 需要自定义展示给微信手机端的设备名称时 |
| `WX_HOST_ROOTS` | 自动探测 | 自定义在目录选择器「快捷入口」优先显示的宿主机挂载路径（逗号分隔） |

---

## 目录说明

```text
Amicite/
├── amicite.fpk                     飞牛 fnOS 安装包最终产物（make fnos-fpk 生成到根目录）
├── docker-compose.yml              通用直接部署编排（开箱即用，network_mode: host）
├── Makefile                        常用命令入口（run / stop / build / test / fnos-fpk / publish）
├── AGENTS.md                       前端界面组件与开发规范
├── app/                            主程序（Node.js 26 + TypeScript + React）
│   ├── src/                        后端源码
│   ├── client/                     前端源码（React + Vite + Tailwind + shadcn/ui）
│   ├── web/                        打包好的前端静态资源
│   └── test/                       自动化测试套件
├── protocol-bridge/                内置微信协议网关镜像定义与网关持久化目录
├── scripts/                        构建、运行、发布、FPK 打包与版本号脚本
│   ├── build.sh / run.sh / publish.sh
│   ├── build-fpk.sh / bump-version.sh / version.sh
└── deploy/                         各环境与 NAS 平台部署配置
    ├── local/
    │   └── docker-compose.yml      本地源码构建调试编排（bridge 模式）
    └── fnos/                       飞牛 fnOS 专用部署配置与 FPK 应用包工程
        ├── docker-compose.yml      飞牛专用 Compose（用户目录同路径挂载）
        ├── fpk/                    符合 fnpack 规范的 FPK 源码目录
        └── README.md               飞牛部署与 FPK 安装说明
```

---

## 本地源码开发与构建

```bash
# 1. 安装依赖（需要 Node.js >= 26）
cd app && npm install && cd client && npm install && cd ../..

# 2. 修改前端后打包到 app/web/
make build-client

# 3. 运行前后端类型检查与单元测试
make test

# 4. 打包飞牛 fnOS 安装包（直接输出到根目录 ./amicite.fpk）
make fnos-fpk

# 5. 启动本地开发模式（监听 :20365，会自动探测本机 :20390 网关）
cd app && npm run dev

# 6. 修改源码后如需在本地重新打包容器镜像并启动验证
make run
```

---

## English Overview

**Amicite (兰言)** is a self-hosted **WeChat chat history backup, full-text search, annual report, and local archive** web application built with Node.js 26, TypeScript, React 19, and SQLite.

### Key Features

- **Chat Browser & Full-Text Search**: Browse 1-on-1 chats, group chats, WeCom (Enterprise WeChat), and Official Accounts; filter by starred chats or date ranges and jump directly to message context.
- **Media Gallery & SILK Voice Playback**: Organize and preview photos, videos, SILK voice messages, documents, archives, and shared links in one place.
- **Annual Chat Report & Analytics**: Yearly messaging trends, top contacts, longest streaks, and keyword statistics.
- **Multi-Format Export & Migration**: Export conversations to standalone **HTML, TXT, CSV, or JSON**, create full `.tar.gz` migration bundles, or import legacy **WeBackup (微备份)** `.xb` directories (copy or zero-copy in-place reference).
- **QR Code Incremental Backup & Restore**: Built-in protocol bridge over LAN for incremental WeChat backup and restoring selected chats back to your phone.
- **Privacy & Account Password Lock**: 100% local storage on your own PC or NAS with optional per-account password protection and brute-force lockout.

### Quick Start (Docker Compose)

Multi-arch images (`linux/amd64`, `linux/arm64`) are published on GitHub Container Registry (`ghcr.io/syntaxy-lab`):

```bash
docker compose up -d
```

Open `http://<your-device-ip>:20385` (or `http://127.0.0.1:20385` locally) to scan and start backing up. For **fnOS (飞牛 NAS)** `.fpk` packages or Compose setup, see [deploy/fnos/README.md](deploy/fnos/README.md) or download from [GitHub Releases](https://github.com/syntaxy-lab/Amicite/releases).
