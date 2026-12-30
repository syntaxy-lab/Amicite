# `amicite-protocol` — 兰言 100% 开源原生协议与解密传输引擎

零第三方依赖纯 Go 标准库实现的开源协议控制面、官方 Linux 微信 4.x 无头多账号沙箱、`SQLCipher 4` 内存寻钥解密引擎、纯 Go 无 CGO `SQLite 3` B-Tree 读取器、RFC 6455 WebSocket 实时交互投屏与 `BakChat v3.5` 局域网流式传输引擎（静态编译单二进制 `~5.5–6.0 MB`，原生支持 `darwin/arm64`、`linux/amd64`、`linux/arm64`）。彻底告别闭源微备份（`WxBackup`）的第三方云端 `svc` 依赖与多账号收费配额墙。

## 五大核心模块

1. **无锁 `:20365` 控制面与 RFC 6455 交互投屏网关 (`internal/gateway`)**
   - `atomic.Pointer` 写时复制内存快照，`/api/wx/list` 恒定 **`< 0.5 ms`** 返回。
   - 内置 **二维码后台预热缓存池**（`?prewarm=1` 与空闲自动预热）及 **墓碑标记 + 异步串行清理协程**（秒删账号不卡顿）。
   - 纯 Go 标准库实现 `/viewer/ws` 与 `/api/wx/captcha/ws` WebSocket 实时 JPEG 投屏及 `xdotool` 鼠标拖拽/键盘事件转发。

2. **官方 Linux 微信 4.x 无限制多账号无头沙箱 (`internal/xwechat`)**
   - 按账号隔离独立 `HOME` 槽位（`/data/xwechat/slots/<slot>`）与独立 `Xvfb` 虚拟显示，**零配额限制、零第三方云端服务器、100% 腾讯官方真实客户端签名（零封号风险）**，支持多微信号同时在线与日常新消息实时自动同步。
   - 纯 Go 标准库实现 `X11 XWD -> PNG / JPEG` 帧缓冲直转与二维码裁剪，无需捆绑数百 MB 的无头 Chrome 或 ImageMagick。

3. **纯开源 `SQLCipher 4` 进程内存寻钥与页级解密引擎 (`internal/sqlcipher4`)**
   - 无需任何硬编码版本偏移量：直接基于各分片数据库首页 `16B Salt` 与 `HMAC-SHA512` 数学校验，从容器内 `wechat` 进程堆内存（`/proc/<pid>/mem`）毫秒级提取并缓存多库 `32B` 原始 AES-256 密钥，页级流式解密 `contact.db` 与 `message_*.db`，并内置 `.dat` 异或图片 O(1) 自动识别还原。

4. **纯 Go 零 CGO `SQLite 3` B-Tree 读取器 (`internal/sqlite3read`)**
   - 纯标准库直接解析 SQLite 3 内部页（`0x05`）、叶子页（`0x0d`）、跨页溢出链（Overflow Pages）以及 `SQLCipher 4` 的 `80B` 页尾预留区几何结构，零外部进程开销将解密后的 `contact`、`Name2Id`、`Msg_<md5>` 与 `MSG` 表直通输出至 `/api/msg/sess_list` 与 `/api/msg/sess_chat`。

5. **`BakChat v3.5` 局域网高速流式传输引擎 (`internal/wire` + `internal/bakchat`)**
   - 原生实现 `24011/UDP` 发现、`:8011` TCP 双向 `AES-128-CBC` 帧鉴权、`Zlib + Protobuf` 消息批次流式解包与 `wxen` 媒体自动剥壳，省去先写 `.xb` 再二次扫描导入的双倍磁盘 IO。

## 测试与多架构构建

```bash
go vet ./...
go test -v -race ./...
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o bin/amicite-protocol-darwin-arm64 ./cmd/amicite-protocol
CGO_ENABLED=0 GOOS=linux  GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/amicite-protocol-linux-amd64  ./cmd/amicite-protocol
CGO_ENABLED=0 GOOS=linux  GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o bin/amicite-protocol-linux-arm64  ./cmd/amicite-protocol
```
