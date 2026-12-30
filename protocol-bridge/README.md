# NAS 独立 Go 协议监督控制面与微信协议网关 (`protocol-bridge/` & `amicite-protocol/`)

本目录定义兰言在 **飞牛 fnOS / 群晖 / Unraid / Linux Docker NAS** 上运行的**完全独立**微信备份协议网关（与用户个人电脑本机安装的微信客户端 100% 物理隔离、互不共用任何本机文件），由 **纯 Go 编写的 `amicite-protocol` 监督控制面（`:20367`）** 与 **容器内独立 Mac 微信 3.8 协议扫码及备份底座（`:20365`）** 串联协同：

1. **`amicite-protocol` Go 监督控制面（`internal/wxsupervisor` + `internal/gateway`，零 CGO 静态编译）**：
   - 托管并看门狗守护容器内独立的微信协议内核（自动崩溃拉起、进程组级 `SIGTERM`/`SIGKILL` 优雅回收、`/api/app/restart` 在线热重置）。
   - **纯黑白像素级二维码增强（`EnhanceQRDataURI`）**：对协议内核输出的原始二维码自动执行边界检测裁切、二值化去灰雾（纯黑 `#000000` + 纯白 `#FFFFFF` 静区）与整数倍最近邻无损放大，彻底解决扫码偏灰模糊问题。
   - **零拷贝 WebSocket 滑块验证隧道（`/api/wx/captcha/ws` → `/viewer/ws`）**：基于底层 TCP `http.Hijacker` 双向流透传容器内无头 Chromium 实时画面与鼠标拖动事件，任何家庭成员或用户在浏览器网页内即可直接拖动滑块通过新设备安全验证。
   - **无锁 `< 1ms` 账号快照、单飞二维码预热与墓碑秒删队列**：彻底消除慢盘 NAS 上 `/api/wx/list` 阻塞与看门狗误判。
   - **离线 ECDH 自签名保护**：当未配置外部 `WX_SVC_UPSTREAM_URLS` 时自动清理残留 `svc.txt`，确保容器内置 `wx/core` 离线 ECDH 握手永久独立运行，零外部云端依赖。
2. **容器内独立虚拟 Mac 微信 3.8 协议底座（`linux/amd64`）**：
   - 在 NAS 容器内模拟一台完全独立的虚拟桌面设备（默认设备名 `FNOS` / `Amicite NAS`），配合持久化挂载的 `protocol-data/dbs`（或 `protocol-bridge/data/dbs`）保存独立设备指纹，首次过滑块验证后免重复验证。
   - 原生开放 NAS 局域网 `8015` / `8011` / `9014` TCP 与 `24011` UDP 通道，完整支持手机微信「设置 → 通用 → 聊天记录迁移与备份 → 备份与恢复」向 NAS 发起无线增量备份与传回手机。
