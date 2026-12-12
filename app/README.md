# 业务服务 app（Node.js 26 Active LTS + TypeScript）

Amicite · 兰言核心业务服务：Fastify HTTP API + Web UI 托管 + SQLite（WAL + FTS5）本地存储。

## 运行时要求

- **仅支持 Node.js `>= 26` Active LTS**（推荐 `>= 26.14.0`，安全补丁最低基线 `v26.13.1`），启动入口会执行运行时检查并拒绝旧版 Node.js。
- 零第三方数据库依赖：SQLite（`node:sqlite`）及媒体流服务均基于 Node.js 26 原生内置能力实现。

## 本地开发与验证

```bash
npm install
npm run dev         # 热重载监听 :20365（自动探测本地网关与默认目录）
npm run typecheck   # TypeScript 类型检查
npm run build       # 编译产物至 dist/
npm test            # 运行全部单元测试
```

默认数据目录、媒体缓存目录及本地协议网关地址均由系统自动探测决策，无需额外手工配置环境变量即可启动。
