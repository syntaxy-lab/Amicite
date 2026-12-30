import fs from "node:fs";
import path from "node:path";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import fastifyStatic from "@fastify/static";
import { AccountAuthManager } from "../auth/accountAuth.js";
import { ArchiveImportCoordinator } from "../backup/archiveImportCoordinator.js";
import { BackupService } from "../backup/service.js";
import { resolveRequestId, runWithRequestContext } from "../context/requestContext.js";
import type { AppConfig } from "../core/config.js";
import { appLogStore, maskSensitiveLogText } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import { AppError, sendProblem } from "../errors/appError.js";
import { AppEventBus } from "../events/eventBus.js";
import { MediaServer } from "../media/mediaServer.js";
import { AccountSessionManager } from "../session/accountSessionManager.js";
import { API_CODE } from "../shared/constants.js";
import { BackupCoordinator } from "../sync/backupCoordinator.js";
import { backfillMissingEmojiUrlsFromSharedXb } from "../sync/localXbFastSync.js";
import { RestoreCoordinator } from "../sync/restoreCoordinator.js";
import { createAliasedTransportDriver } from "../transport/aliasedTransportDriver.js";
import { createTransportDriver } from "../transport/createDriver.js";
import { ProtocolWatchdog } from "../transport/protocolWatchdog.js";
import type { WeChatTransportDriver } from "../transport/types.js";
import { createAppRoutes } from "./handlers/appRoutes.js";
import { createMessageAndAnalyticsRoutes } from "./handlers/messageRoutes.js";
import {
  buildLocalAccountDto,
  type RouteContext,
  type RouteHandler,
} from "./handlers/shared.js";
import { createWechatAndAuthRoutes } from "./handlers/wechatAndAuthRoutes.js";
import { ROUTES } from "./routes.js";
import { attachCaptchaWsUpgradeProxy, isTrustedRequestOrigin } from "./wsUpgradeProxy.js";

export { isTrustedRequestOrigin };

const QUIET_POLL_PATHS = new Set([
  "/api/wx/list",
  "/api/wx/status",
  "/api/wx/backup",
  "/api/wx/backup_status",
  "/api/wx/restore",
  "/api/wx/restore_status",
  "/api/app/logs",
]);

const LOCAL_MEDIA_PREFIXES = ["/WeChatFiles/", "/en/", "/all/"];
const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function shouldEmitAccessLog(pathname: string, statusCode: number, elapsedMs: number): boolean {
  return !QUIET_POLL_PATHS.has(pathname) || statusCode >= 400 || elapsedMs > 100;
}

function registerAccessLogging(app: FastifyInstance): void {
  app.addHook("onResponse", (req, reply, done) => {
    const pathname = req.url.split("?")[0] ?? req.url;
    if (shouldEmitAccessLog(pathname, reply.statusCode, reply.elapsedTime)) {
      const ms = reply.elapsedTime.toFixed(2);
      console.log(
        `[api] ${req.method.padEnd(6)} ${pathname.padEnd(32)} ${reply.statusCode} ${ms}ms`
      );
      if (pathname.startsWith("/api/")) {
        const level =
          reply.statusCode >= 500
            ? "error"
            : reply.statusCode >= 400 || reply.elapsedTime > 1500
            ? "warn"
            : "info";
        appLogStore.add(
          level,
          "api",
          `${req.method} ${pathname} → ${reply.statusCode} (${ms}ms)`
        );
      }
    }
    done();
  });
}

const STATIC_ASSET_EXT_RE =
  /\.(js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|json)$/i;

async function serveStaticAsset(
  req: FastifyRequest,
  reply: FastifyReply,
  webDir: string
): Promise<unknown> {
  const rawPath = req.url.split("?")[0] ?? "/";
  let clean = path.posix.normalize(`/${rawPath}`).replace(/^\/+/, "");
  if (!clean || clean === ".") {
    clean = "index.html";
  }

  const webRoot = path.resolve(webDir);
  const fullPath = path.resolve(webDir, clean);
  if (fullPath === webRoot || fullPath.startsWith(webRoot + path.sep)) {
    try {
      const st = await fs.promises.stat(fullPath);
      if (st.isFile()) {
        if (clean.startsWith("assets/") || clean.startsWith("wechat-emojis/")) {
          reply.header("Cache-Control", "public, max-age=31536000, immutable");
        } else if (clean === "index.html") {
          reply.header("Cache-Control", "no-cache");
        }
        return reply.sendFile(clean);
      }
    } catch {
      // Missing file: static assets return 404; SPA routes fall back to index.html
    }
  }

  if (
    clean.startsWith("assets/") ||
    clean.startsWith("wechat-emojis/") ||
    STATIC_ASSET_EXT_RE.test(clean)
  ) {
    return reply.code(404).send("Not Found");
  }

  try {
    await fs.promises.access(path.join(webRoot, "index.html"));
    reply.header("Cache-Control", "no-cache");
    return reply.sendFile("index.html");
  } catch {
    return reply.code(404).send("Not Found");
  }
}

export interface BuildServerOptions {
  enableAccessLog?: boolean;
  transportDriver?: WeChatTransportDriver;
  remoteWatcherIntervalMs?: number;
  onRestartRequested?: (exitCode: number) => void;
}

export async function buildServer(
  cfg: AppConfig,
  store: SqliteStore,
  options: BuildServerOptions = {}
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  let isShuttingDown = false;
  app.addContentTypeParser(
    "application/octet-stream",
    (_req, payload, done) => {
      done(null, payload);
    }
  );

  app.addHook("onRequest", (req, reply, done) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    const pathname = req.url.split("?")[0] ?? req.url;
    reply.header("X-Request-Id", requestId);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "same-origin");
    reply.header("X-Frame-Options", "SAMEORIGIN");
    if (
      STATE_CHANGING_METHODS.has(req.method.toUpperCase()) &&
      !isTrustedRequestOrigin(
        req.headers.origin,
        req.headers.host,
        req.headers["x-forwarded-host"]
      )
    ) {
      runWithRequestContext(
        { requestId, method: req.method, path: pathname, startedAtMs: Date.now() },
        () => {
          void sendProblem(reply, {
            status: 403,
            title: "跨站请求被拒绝",
            detail: "检测到非同源跨站修改请求，已自动拦截",
            errorCode: "CROSS_ORIGIN_FORBIDDEN",
            legacyCode: 403,
          });
          done();
        }
      );
      return;
    }
    runWithRequestContext(
      { requestId, method: req.method, path: pathname, startedAtMs: Date.now() },
      done
    );
  });

  app.setErrorHandler((err, req, reply) => {
    if (reply.sent) return;
    if (err instanceof AppError) {
      if (!err.isOperational) {
        appLogStore.error("api", `${req.method} ${req.url.split("?")[0]} 异常`, err.message);
      }
      return sendProblem(reply, {
        status: err.httpStatus,
        title: err.title,
        detail: err.isOperational ? err.message : "服务内部处理异常",
        errorCode: err.errorCode,
        type: err.type,
        legacyCode: err.legacyCode,
        errors: err.isOperational ? err.errors : undefined,
        extra: err.isOperational ? err.extra : undefined,
      });
    }

    const rawStatus =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? ((err as { statusCode: number }).statusCode)
        : 500;
    if (rawStatus >= 400 && rawStatus < 500) {
      return sendProblem(reply, {
        status: rawStatus,
        title: "请求参数或报文格式错误",
        detail: "请求报文语法或字段格式不合法，请检查后重试",
        errorCode: "BAD_REQUEST",
        legacyCode: API_CODE.BAD_PARAMS,
      });
    }

    const internalMessage = maskSensitiveLogText(
      err instanceof Error ? err.message : String(err)
    );
    const safeStack = maskSensitiveLogText(
      err instanceof Error ? err.stack || err.message : String(err)
    );
    console.error("[amicite] unhandled route error:", safeStack);
    appLogStore.error("api", `${req.method} ${req.url.split("?")[0]} 内部错误`, internalMessage);
    return sendProblem(reply, {
      status: 500,
      title: "服务内部处理异常",
      detail: "服务端处理请求时发生未预期异常，请携带 X-Request-Id 查看运行日志",
      errorCode: "INTERNAL_SERVER_ERROR",
      legacyCode: 500,
    });
  });

  const auth = new AccountAuthManager(store, cfg.adminPassword);
  const mediaServer = new MediaServer(
    cfg.localMediaDir ?? "",
    cfg.mediaCacheDir ?? "",
    cfg.mediaCacheMaxMb ?? 2048
  );
  mediaServer.setExtraStorageDirs(store.getAllConfiguredStorageDirs());
  const backupService = new BackupService(cfg, store);
  const eventBus = new AppEventBus();
  const archiveImportCoordinator = new ArchiveImportCoordinator(cfg, store, eventBus);
  const rawDriver = options.transportDriver ?? createTransportDriver(cfg);
  const driver = createAliasedTransportDriver(rawDriver, store);
  const protocolBase = driver.getProtocolBaseUrl?.() || cfg.protocolUrl || "";
  if (protocolBase) {
    mediaServer.setUpstreamBaseUrl(protocolBase);
  }
  const sessionManager = new AccountSessionManager(store, driver, eventBus);
  const backupCoordinator = new BackupCoordinator(
    store,
    driver,
    sessionManager,
    eventBus,
    cfg.localMediaDir
  );
  // 重启 protocol 前的统一让行条件：备份保护中、或用户正在扫码/确认登录时
  // 都不得重启——重启会杀掉登录会话，出现“手机已确认、网页报取消”。
  const canResetProtocol = () =>
    !backupCoordinator.getActiveBackupProtectionState().protectProtocol &&
    !(driver.hasActiveQrLogin?.() ?? false);
  driver.setProtocolResetGuard?.(canResetProtocol);
  // 单容器模式看门狗：protocol 挂起时自动重启子进程（备份/登录期间暂缓）
  const protocolWatchdog =
    cfg.allInOne && driver.isConfigured() && driver.resetProtocol
      ? new ProtocolWatchdog({
          hasActiveQrLogin: () => driver.hasActiveQrLogin?.() ?? false,
          isAvailable: () => driver.isAvailable(),
          canReset: canResetProtocol,
          failureThreshold: cfg.watchdogFailureThreshold,
          resetProtocol: () => driver.resetProtocol!(),
        })
      : null;
  protocolWatchdog?.start();
  const restoreCoordinator = new RestoreCoordinator(store, driver, sessionManager, eventBus);
  sessionManager.setRemoteAccountsObserver((remoteUsers) => {
    backupCoordinator.observeRemoteAccounts(remoteUsers);
  });
  const sseClients = new Set<{ close: () => void }>();
  const wsSockets = new Set<import("node:stream").Duplex>();
  let remoteWatcherTimer: ReturnType<typeof setTimeout> | null = null;
  const hasCustomWatcherInterval = options.remoteWatcherIntervalMs !== undefined;
  const watcherIntervalMs = options.remoteWatcherIntervalMs ?? 2500;
  const idleWatcherIntervalMs = hasCustomWatcherInterval ? watcherIntervalMs : 12_000;
  if (
    driver.isConfigured() &&
    typeof driver.listRemoteAccounts === "function" &&
    watcherIntervalMs > 0
  ) {
    // 自适应调度：备份/回传活跃期或新登录 30s 窗口内保持 2.5s 快速采样，常态空闲期降频至 12s；
    // 扫码登录或后台异步删号/登出进行中直接让行，彻底消除与协议网关内部锁的争用。
    const computeNextInterval = (elapsedMs: number): number => {
      const isBusy =
        backupCoordinator.getActiveBackupProtectionState().busy ||
        restoreCoordinator.hasActiveRestore() ||
        sessionManager.isInFastWatchWindow();
      const baseMs = isBusy ? watcherIntervalMs : idleWatcherIntervalMs;
      return Math.min(30_000, Math.max(baseMs, elapsedMs));
    };
    const scheduleWatcher = (delayMs: number) => {
      if (isShuttingDown) return;
      remoteWatcherTimer = setTimeout(() => {
        void runWatcher();
      }, delayMs);
      remoteWatcherTimer.unref?.();
    };
    const runWatcher = async (): Promise<void> => {
      if (isShuttingDown) return;
      if (driver.hasActiveQrLogin?.() || sessionManager.hasPendingRemoteMutations()) {
        scheduleWatcher(Math.max(watcherIntervalMs, 4000));
        return;
      }
      const startedAt = Date.now();
      await sessionManager
        .syncAccountsWithDriver({ blocking: true, respectRecentDisconnect: true })
        .catch(() => undefined);
      const elapsed = Date.now() - startedAt;
      scheduleWatcher(computeNextInterval(elapsed));
    };
    scheduleWatcher(watcherIntervalMs);
  }

  app.addHook("preClose", () => {
    isShuttingDown = true;
    protocolWatchdog?.stop();
    if (remoteWatcherTimer) {
      clearTimeout(remoteWatcherTimer);
      remoteWatcherTimer = null;
    }
    for (const c of [...sseClients]) {
      c.close();
    }
    sseClients.clear();
    for (const sock of [...wsSockets]) {
      if (!sock.destroyed) sock.destroy();
    }
    wsSockets.clear();
    app.server.closeIdleConnections?.();
  });

  app.addHook("onClose", (_instance, done) => {
    if (remoteWatcherTimer) {
      clearInterval(remoteWatcherTimer);
      remoteWatcherTimer = null;
    }
    for (const c of [...sseClients]) {
      c.close();
    }
    sseClients.clear();
    for (const sock of [...wsSockets]) {
      if (!sock.destroyed) sock.destroy();
    }
    wsSockets.clear();
    done();
  });

  console.log(
    driver.isConfigured()
      ? `[amicite] 已启用本地接入驱动 (${driver.driverName})`
      : "[amicite] 本地归档模式已启动（未配置 WX_PROTOCOL_URL，实时扫码需接入驱动）"
  );
  appLogStore.info("app", "业务服务已启动");

  if (cfg.localMediaDir) {
    setImmediate(() => {
      if (isShuttingDown || backupCoordinator.getActiveBackupProtectionState().busy) return;
      try {
        for (const u of store.listUsers()) {
          if (isShuttingDown || backupCoordinator.getActiveBackupProtectionState().busy) break;
          const accDb = store.findAccountDb(u.wxid);
          if (!accDb) continue;
          const healed = backfillMissingEmojiUrlsFromSharedXb({
            store,
            accountDb: accDb,
            localMediaDir: cfg.localMediaDir!,
            wxid: u.wxid,
          });
          if (healed > 0) {
            appLogStore.info(
              "app",
              `已自动补全账号 ${u.wxid} 的 ${healed} 条动画表情链接`
            );
          }
        }
      } catch {
        // ignore startup emoji backfill errors
      }
    });
  }

  await app.register(fastifyStatic, {
    root: cfg.webDir,
    serve: false,
    cacheControl: false,
  });

  if (options.enableAccessLog !== false) {
    registerAccessLogging(app);
  }

  const ctx: RouteContext = {
    cfg,
    store,
    auth,
    driver,
    backupService,
    archiveImportCoordinator,
    mediaServer,
    eventBus,
    sessionManager,
    backupCoordinator,
    restoreCoordinator,
    hasActiveUiClients: () => sseClients.size > 0,
    onRestartRequested: options.onRestartRequested,
    toLocalAccountDto: (u, req) =>
      buildLocalAccountDto(
        store,
        backupService,
        u,
        sessionManager,
        backupCoordinator,
        restoreCoordinator,
        req ? auth.isUnlocked(req, u.wxid) : true
      ),
  };

  const implementedHandlers: Record<string, RouteHandler> = {
    ...createAppRoutes(ctx, sseClients),
    ...createWechatAndAuthRoutes(ctx),
    ...createMessageAndAnalyticsRoutes(ctx),
  };

  const exactRoutes = new Map<string, Map<string, RouteHandler>>();
  const prefixRoutes: Array<{ prefix: string; method: string }> = [];

  for (const r of ROUTES) {
    if (r.path.endsWith("/*")) {
      prefixRoutes.push({ prefix: r.path.slice(0, -1), method: r.method });
      continue;
    }
    const handler = implementedHandlers[r.path];
    if (!handler) continue;
    let methodMap = exactRoutes.get(r.path);
    if (!methodMap) {
      methodMap = new Map();
      exactRoutes.set(r.path, methodMap);
    }
    methodMap.set(r.method, handler);
  }

  const handleMediaRequest = async (req: FastifyRequest, reply: FastifyReply) => {
    const pathname = req.url.split("?")[0] ?? req.url;
    const q = req.query as Record<string, string | undefined>;
    const queryWxid = String(q.w || q.wxid || "").trim();
    if (queryWxid && !auth.ensureAccess(req, reply, queryWxid)) {
      return reply;
    }

    if (!queryWxid) {
      let scopedWxid = "";
      if (pathname.startsWith("/WeChatFiles/") || /^\/[^/]+\/(?:BackupFiles|MigrationFiles)\//.test(pathname)) {
        let decoded = pathname;
        try {
          decoded = decodeURIComponent(pathname);
        } catch {
          // keep raw pathname
        }
        const parts = decoded.split("/").filter(Boolean);
        const candidate = parts[0] === "WeChatFiles" ? (parts[1] ?? "") : (parts[0] ?? "");
        const resolvedCandidate = store.resolveAccountIdentity(candidate);
        if (resolvedCandidate && store.hasPassword(resolvedCandidate)) {
          scopedWxid = resolvedCandidate;
        } else if (candidate && store.hasPassword(candidate)) {
          scopedWxid = candidate;
        }
      }

      if (scopedWxid) {
        if (!auth.ensureAccess(req, reply, scopedWxid)) {
          return reply;
        }
      } else if (!auth.ensureAdminAccess(req, reply)) {
        return reply;
      }
    }

    if (await mediaServer.tryServeLocalFile(req, reply, pathname)) return reply;
    if (await mediaServer.tryServeCachedMedia(req, reply)) return reply;
    if (await mediaServer.tryProxyAndCacheMedia(req, reply)) return reply;
    return reply.code(404).send("Not Found");
  };

  app.get("/healthz", async (_req, reply) =>
    reply.send({
      status: "ok",
      version: cfg.version,
      uptime_sec: Math.floor(process.uptime()),
    })
  );

  app.get("/readyz", async (_req, reply) => {
    if (isShuttingDown) {
      reply.header("Retry-After", "5");
      return sendProblem(reply, {
        status: 503,
        title: "服务正在优雅退出",
        detail: "服务正在关闭中，暂不接收新流量",
        errorCode: "SERVICE_SHUTTING_DOWN",
        legacyCode: 503,
      });
    }
    try {
      store.listUsers();
      return reply.send({ status: "ready", version: cfg.version });
    } catch {
      reply.header("Retry-After", "5");
      return sendProblem(reply, {
        status: 503,
        title: "存储未就绪",
        detail: "本地存储引擎暂不可用",
        errorCode: "STORAGE_UNAVAILABLE",
        legacyCode: 503,
      });
    }
  });

  app.post(
    "/api/backup/import_package",
    { bodyLimit: 4 * 1024 * 1024 * 1024 },
    async (req, reply) => {
      const h = implementedHandlers["/api/backup/import_package"];
      return h
        ? h(req, reply)
        : sendProblem(reply, {
            status: 404,
            title: "接口不存在",
            detail: "请求的导入接口未注册",
            errorCode: "API_NOT_FOUND",
            legacyCode: 404,
          });
    }
  );

  app.all("/*", async (req, reply) => {
    const pathname = req.url.split("?")[0] ?? "/";
    const methodMap = exactRoutes.get(pathname);
    if (methodMap) {
      const handler = methodMap.get(req.method);
      if (!handler) {
        return sendProblem(reply, {
          status: 405,
          title: "请求方法不支持",
          detail: `不支持使用 ${req.method} 访问 ${pathname}`,
          errorCode: "METHOD_NOT_ALLOWED",
          legacyCode: 405,
        });
      }
      return handler(req, reply);
    }

    if (pathname.startsWith("/api/")) {
      return sendProblem(reply, {
        status: 404,
        title: "接口不存在",
        detail: "请求的 API 接口路径不存在",
        errorCode: "API_NOT_FOUND",
        legacyCode: 404,
      });
    }

    for (const p of prefixRoutes) {
      if (pathname.startsWith(p.prefix)) {
        if (req.method !== p.method) {
          return sendProblem(reply, {
            status: 405,
            title: "请求方法不支持",
            detail: `不支持使用 ${req.method} 访问 ${pathname}`,
            errorCode: "METHOD_NOT_ALLOWED",
            legacyCode: 405,
          });
        }
        if (LOCAL_MEDIA_PREFIXES.some((mp) => pathname.startsWith(mp))) {
          return handleMediaRequest(req, reply);
        }
        return serveStaticAsset(req, reply, cfg.webDir);
      }
    }

    if (req.method === "GET" && /^\/[^/]+\/(?:BackupFiles|MigrationFiles)\//.test(pathname)) {
      return handleMediaRequest(req, reply);
    }

    return serveStaticAsset(req, reply, cfg.webDir);
  });

  if (protocolBase) {
    attachCaptchaWsUpgradeProxy({
      server: app.server,
      protocolWsBase: protocolBase,
      auth,
      wsSockets,
    });
  }

  return app;
}
