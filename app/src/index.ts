import { buildServer } from "./api/server.js";
import { isAutoProtocolDisabled, loadConfig, probeAutoProtocolUrl } from "./core/config.js";
import { appLogStore, maskSensitiveLogText } from "./core/logger.js";
import { assertSupportedNodeRuntime } from "./core/runtime.js";
import { SqliteStore } from "./db/sqliteStore.js";
import { startWxSvcLoopbackServer } from "./transport/wxSvcLoopback.js";

function formatSafeError(err: unknown): string {
  const raw = err instanceof Error ? err.stack || err.message : String(err);
  return maskSensitiveLogText(raw);
}

async function main(): Promise<void> {
  assertSupportedNodeRuntime();
  const cfg = loadConfig();
  const svcLoopback = await startWxSvcLoopbackServer({
    addr: cfg.wxSvcLoopbackAddr,
    protocolVarDir: cfg.wxProtocolVarDir,
    upstreamOrigins: cfg.wxSvcUpstreamOrigins,
  });
  if (svcLoopback) {
    appLogStore.info(
      "app",
      `协议本地回环服务已就绪 (${svcLoopback.listenAddr}${svcLoopback.svcFileSynced ? ", svc.txt 已同步" : ""})`
    );
  }
  if (!cfg.protocolUrl && !isAutoProtocolDisabled()) {
    // 单容器模式 protocol 可能比 app 晚就绪：持续重试探测（最长 60s），
    // 而不是探测一次失败就永久进入本地归档模式。
    const deadline = Date.now() + (cfg.allInOne ? 60_000 : 0);
    let detected = await probeAutoProtocolUrl();
    while (!detected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      detected = await probeAutoProtocolUrl();
    }
    if (detected) {
      cfg.protocolUrl = detected;
      appLogStore.info("app", `已自动探测并连接微信协议网关: ${detected}`);
    } else if (cfg.allInOne) {
      appLogStore.warn(
        "app",
        "单容器模式下 60s 内未探测到协议网关，先以本地归档模式启动；请检查 protocol 日志与 20365 端口占用（飞牛原生「微备份」）"
      );
    }
  }
  const store = SqliteStore.open(cfg.dataDir);
  // 未设管理员口令且无账号密码时不强制拦截（避免现有局域网用户升级后进不去），
  // 但每次启动醒目警告：host 网络下局域网内任何人可查看聊天记录，切勿公网暴露。
  if (!cfg.adminPassword && !store.listUsers().some((u) => store.hasPassword(u.wxid))) {
    const warning =
      "安全警告：未设置 WX_ADMIN_PASSWORD 且无账号访问密码，局域网内任何人打开页面即可查看聊天记录。" +
      "强烈建议设置管理员口令或为账号设置访问密码，切勿将网页端口转发/反代到公网。";
    appLogStore.warn("app", warning);
    console.warn(`[amicite] WARNING: ${warning}`);
  }
  let shuttingDown = false;
  let appRef: Awaited<ReturnType<typeof buildServer>> | null = null;

  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    appLogStore.info("app", `收到信号 ${signal}，开始优雅停机`);
    console.log(`[amicite] shutting down (${signal}, code=${exitCode})`);
    try {
      if (appRef) {
        await appRef.close();
      }
      if (svcLoopback) {
        await svcLoopback.close();
      }
      store.close();
      process.exit(exitCode);
    } catch (err) {
      const detail = formatSafeError(err);
      appLogStore.error("app", "优雅停机异常", detail);
      console.error("[amicite] shutdown error:", detail);
      process.exit(exitCode !== 0 ? exitCode : 1);
    }
  };

  const app = await buildServer(cfg, store, {
    onRestartRequested: (exitCode) => {
      void shutdown("SELF_UPDATE", exitCode);
    },
  });
  appRef = app;

  await app.listen({ host: cfg.host, port: cfg.port });
  console.log(
    `[amicite] version=${cfg.version} listening on ${cfg.addr} web=${cfg.webDir} data=${cfg.dataDir}`
  );

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    const detail = formatSafeError(reason);
    appLogStore.error("app", "未捕获 Promise 拒绝 (unhandledRejection)", detail);
    console.error("[amicite] unhandledRejection:", detail);
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    const detail = formatSafeError(err);
    appLogStore.error("app", "未捕获进程异常 (uncaughtException)", detail);
    console.error("[amicite] uncaughtException:", detail);
    process.exit(1);
  });
}

main().catch((err) => {
  const detail = formatSafeError(err);
  appLogStore.error("app", "服务启动致命异常", detail);
  console.error("[amicite] fatal:", detail);
  process.exit(1);
});
