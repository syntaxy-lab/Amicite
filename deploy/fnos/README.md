# 飞牛 fnOS 专用部署与 FPK 安装指南

本目录为 **飞牛 fnOS NAS** 专用适配方案，提供两种开箱即用的方式，均与飞牛存储空间、用户目录和局域网网卡完整对接：

- **方式一：`.fpk` 应用包手动安装（推荐，贴合飞牛应用中心生态）**
- **方式二：独立 Docker Compose 部署**

---

## 安装前必看（避免「暂无法导出」与端口冲突）

如果飞牛上安装并运行着原生应用「**微备份**」，它会长期占用宿主机的 `8015` 和 `20365` 端口，导致手机微信发起备份时直接报错「**暂无法导出**」或协议网关启动失败。

1. 如果你需要迁移原「微备份」的旧数据，**先保留磁盘上的旧数据文件夹不要删**；
2. 打开飞牛「**应用中心**」，**停用或卸载原生「微备份」**，释放 `8015` 和 `20365` 端口；
3. 再安装启动本应用，然后在兰言「导入备份 → 微备份目录迁移」中直接选中原目录导入即可。

---

## 方式一：通过 `.fpk` 应用包安装（支持图形向导与桌面图标）

### 1. 本项目 FPK 包集成的飞牛原生能力

`deploy/fnos/fpk/` 按照飞牛官方 `fnpack` 规范编写，包含以下能力：

- **独立持久化目录与安全升级/重装**（`wizard_data_dir` + `wizard/upgrade` + `wizard/uninstall`）：
  - 默认将聊天记录数据库（`data`）与协议数据（`protocol-data`）存放在独立持久化目录 `/vol1/1000/Amicite`（可在向导中自定义）；
  - 重新上传、覆盖升级或卸载重装 `.fpk` 时，**只要保持 `wizard_data_dir` 不变，所有聊天记录与账号配置均完整保留**（卸载向导默认选择保留全部数据，且绝不会删除 `wizard_data_dir`）；
  - 若此前使用 **Docker Compose**（例如 `/vol1/1000/Docker/Amicite`），安装 `.fpk` 时直接在 `wizard_data_dir` 填写原目录即可直接接管，无需手动搬迁；
  - 若从旧版 **v1.1.17 `.fpk`**（数据存放在 `/var/apps/amicite/shares/amicite/data`）升级或重装，新容器首次启动时会自动将该旧库无覆盖迁入 `wizard_data_dir/data`（写入 `.legacy_fpk_migrated` 标记避免重复迁移）。
- **应用中心托管目录**（`config/resource`）：系统会在所选存储空间下注册 `/var/apps/amicite/shares/amicite`（作为应用托管共享目录及旧版 v1.1.17 自动迁移只读挂载源）。
- **图形化安装/升级向导**（`wizard/install`、`wizard/upgrade`）：安装或升级时可直接在向导表单配置：
  - **宿主机用户根目录**（默认 `/vol1/1000`）：自动同路径挂入容器（`/vol1/1000:/vol1/1000`），方便在兰言目录选择器直接点选你的用户文件夹；
  - **兰言持久化数据目录**（默认 `/vol1/1000/Amicite`）：存放 `data` 与 `protocol-data` 的宿主机目录；
  - **网页访问端口**（默认 `20385`）、**设备名称**（默认 `FNOS`）、**镜像仓库前缀**（默认使用国内加速源 `ghcr.1ms.run/syntaxy-lab`，可切换 `ghcr.nju.edu.cn/syntaxy-lab` 或官方 `ghcr.io/syntaxy-lab`）及可选局域网广播 IP。
- **飞牛桌面入口与 Web 跳转**（`app/ui/config` + `ICON.PNG` / `ICON_256.PNG`）：安装后桌面自动生成「Amicite · 兰言」图标，点击即可打开网页界面。
- **生命周期与状态联动**（`cmd/main` + `manifest`）：支持在飞牛应用中心直接启动、停用、升级、卸载，并实时检测单容器 `amicite`（protocol + app 合并，内置看门狗自愈）运行状态，兼容旧双容器 `amicite-app` + `amicite-protocol`。

### 2. 下载或打包 `.fpk`

推荐直接前往 [GitHub Releases](https://github.com/syntaxy-lab/Amicite/releases) 下载对应版本的 `amicite.fpk`；如需自行本地打包，可在项目根目录执行：

```bash
make fnos-fpk
# 或 ./scripts/build-fpk.sh
```

脚本会自动获取官方 `fnpack` 工具并直接打包输出到仓库根目录 `./amicite.fpk`。

然后在飞牛桌面打开 **应用中心 → 左下角「手动安装」→ 选择存储空间 →「从电脑上传」** 选中 `amicite.fpk`，按安装向导确认用户目录后即可完成安装。

*(注：本地打包默认使用 `--nosign` 调试包；如需上架飞牛官方商店签名，可传入 `FNOS_CERT` 与 `FNOS_KEY` 环境变量。)*

---

## 方式二：通过飞牛 Docker Compose 部署

如果不想使用 `.fpk`，也可以直接在飞牛 **Docker → Compose → 新增项目** 中粘贴单容器版 [docker-compose.allinone.yml](docker-compose.allinone.yml) 启动（推荐，protocol + app 同容器、看门狗自愈）。旧双容器版为 [docker-compose.yml](docker-compose.yml)，数据目录一致可互换回滚；迁移或回滚前先停用旧 Compose 项目（等效 `docker compose down`，不要删除数据目录），再启动新项目：

- 数据默认存放于 `/vol1/1000/Amicite/`（可通过 `FNOS_AMICITE_DIR` 修改）；
- 默认将 `/vol1/1000` 同路径挂载进容器（可通过 `FNOS_USER_DIR` 修改）；
- 默认已配置国内 GHCR 加速源 `ghcr.1ms.run/syntaxy-lab`（可通过 `IMAGE_REGISTRY` 切换为 `ghcr.nju.edu.cn/syntaxy-lab` 或官方 `ghcr.io/syntaxy-lab`）；
- 使用 `network_mode: host`，手机微信在同一局域网即可直接连接备份。

### 可选环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `FNOS_USER_DIR` | `/vol1/1000` | 宿主机用户根目录（同路径挂入容器并在目录选择器中作为快捷入口展示） |
| `FNOS_AMICITE_DIR` | `/vol1/1000/Amicite` | 兰言主程序与协议网关持久化数据目录 |
| `WX_PORT` | `20385` | 网页访问端口 |
| `WX_DEVICE_NAME` | `FNOS` | 微信手机端看到的设备名称 |
| `IMAGE_REGISTRY` | `ghcr.1ms.run/syntaxy-lab` | 镜像仓库前缀，可改为 `ghcr.nju.edu.cn/syntaxy-lab` 或 `ghcr.io/syntaxy-lab` |

> **从旧目录 `/vol1/1000/Docker/Amicite` 迁移**：
> 请先停止旧容器与正在进行的备份任务，将旧目录里的 `data` 和 `protocol-data` 移动到 `/vol1/1000/Amicite/` 后再启动（或在 Compose 中设置 `FNOS_AMICITE_DIR=/vol1/1000/Docker/Amicite` 继续沿用原目录）。
