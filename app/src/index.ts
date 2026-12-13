import { buildServer } from "./api/server.js";
import { isAutoProtocolDisabled, loadConfig, probeAutoProtocolUrl } from "./core/config.js";
import { appLogStore, maskSensitiveLogText } from "./core/logger.js";
import { assertSupportedNodeRuntime } from "./core/runtime.js";
import { SqliteStore } from "./db/sqliteStore.js";

function formatSafeError(err: unknown): string {
  const raw = err instanceof Error ? err.stack || err.message : String(err);
  return maskSensitiveLogText(raw);
}

async function main(): Promise<void> {
  assertSupportedNodeRuntime();
  const cfg = loadConfig();
  if (!cfg.protocolUrl && !isAutoProtocolDisabled()) {
    const detected = await probeAutoProtocolUrl();
    if (detected) {
      cfg.protocolUrl = detected;
      appLogStore.info("app", `已自动探测并连接微信协议网关: ${detected}`);
    }
  }
  const store = SqliteStore.open(cfg.dataDir);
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
