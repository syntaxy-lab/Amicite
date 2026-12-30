import fs from "node:fs";
import path from "node:path";
import { resolveDeviceNameInfo, type AppConfig } from "../../core/config.js";
import { appLogStore } from "../../core/logger.js";
import { publicErrorMessage, sendProblem } from "../../errors/appError.js";
import { API_CODE } from "../../shared/constants.js";
import { DEFAULT_ORPHAN_CHUNK_MIN_AGE_MS } from "../../sync/protocolTempCleanup.js";
import {
  executeDeepTempCacheCleanup,
  inspectStorageTempCache,
} from "../../sync/storageCacheRelief.js";
import { SelfUpdateManager, type RegistryCredentials } from "../../update/selfUpdate.js";
import {
  extractAccountWxid,
  extractWxidFromBodyOrQuery,
  expandUserTilde,
  isDisallowedStoragePathAsync,
  parseBoundedIntParam,
  readBodyObject,
  resolveEffectiveAllowedStorageRoots,
  type RouteContext,
  type RouteHandler,
} from "./shared.js";

async function detectBrowseRootsAsync(
  cfg: AppConfig,
  metaDbPath?: string,
  extraConfiguredDirs: string[] = []
): Promise<string[]> {
  const allowedRoots = resolveEffectiveAllowedStorageRoots(cfg, extraConfiguredDirs);
  const candidates = [
    ...(cfg.hostRoots ?? []),
    ...allowedRoots,
    path.join(cfg.dataDir, "accounts"),
    cfg.dataDir,
    ...(cfg.localMediaDir ? [cfg.localMediaDir] : []),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    if (
      await isDisallowedStoragePathAsync(resolved, cfg, {
        metaDbPath,
        extraConfiguredDirs,
      })
    ) {
      continue;
    }
    try {
      const st = await fs.promises.stat(resolved);
      if (st.isDirectory()) {
        seen.add(resolved);
        out.push(resolved);
      }
    } catch {
      // ignore unavailable candidate
    }
  }
  return out;
}

function mapLiveAccountLogItem(u: Record<string, unknown>) {
  return {
    wxid: typeof u.wxid === "string" ? u.wxid : "",
    nickname: typeof u.nickname === "string" ? u.nickname : "",
    head: typeof u.head === "string" ? u.head : "",
    status: Number(u.status ?? 0) || 0,
    conn_state: typeof u.conn_state === "string" ? u.conn_state : "offline",
    backup_status: Number(u.backup_status ?? 0) || 0,
    backup_stage: typeof u.backup_stage === "string" ? u.backup_stage : "idle",
    remote_phase: typeof u.remote_phase === "string" ? u.remote_phase : undefined,
    backup_msg: typeof u.backup_msg === "string" ? u.backup_msg : "",
    backup_proc: Number(u.backup_proc ?? 0) || 0,
    stage_fetch_proc: Number(u.stage_fetch_proc ?? 0) || 0,
    stage_transfer_proc: Number(u.stage_transfer_proc ?? 0) || 0,
    stage_parse_proc: Number(u.stage_parse_proc ?? 0) || 0,
    stage_sync_proc: Number(u.stage_sync_proc ?? 0) || 0,
    stage_index_proc: Number(u.stage_index_proc ?? 0) || 0,
    speed_bps: Number(u.speed_bps ?? 0) || 0,
    last_size: Number(u.last_size ?? 0) || 0,
    restore_status: Number(u.restore_status ?? 0) || 0,
    restore_msg: typeof u.restore_msg === "string" ? u.restore_msg : "",
    restore_proc: Number(u.restore_proc ?? 0) || 0,
  };
}

export function createAppRoutes(
  ctx: RouteContext,
  sseClients: Set<{ close: () => void }> = new Set()
): Record<string, RouteHandler> {
  const {
    cfg,
    store,
    auth,
    mediaServer,
    eventBus,
    sessionManager,
    backupCoordinator,
    restoreCoordinator,
    toLocalAccountDto,
  } = ctx;
  const getSavedRegistryAuth = (): RegistryCredentials | null => {
    const raw = store.getKV("registry_auth_json");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<RegistryCredentials>;
      if (parsed.username && parsed.password) {
        return { username: parsed.username, password: parsed.password };
      }
    } catch {
      // ignore invalid json
    }
    return null;
  };
  const selfUpdateManager = new SelfUpdateManager(
    cfg.version,
    cfg.dataDir,
    getSavedRegistryAuth,
    {
      onRestartRequested: ctx.onRestartRequested,
      canStartUpdate: () => {
        const protection = backupCoordinator.getActiveBackupProtectionState();
        if (protection.busy) {
          return {
            allowed: false,
            reason: protection.reason || "当前有备份或整理任务进行中，暂不支持更新",
          };
        }
        const restoring = store
          .listUsers()
          .some((u) => restoreCoordinator.getStatus(u.wxid).restore_status === 1);
        if (restoring) {
          return {
            allowed: false,
            reason: "当前有回传恢复任务正在执行中，请等待完成后再更新",
          };
        }
        return { allowed: true };
      },
    }
  );

  const collectActiveUploadState = () => {
    const activeUploadWxids = new Set<string>();
    const activeWxBackupImportWxids = new Set<string>();
    const protection = backupCoordinator.getActiveBackupProtectionState();
    for (const wxid of protection.activeWxids) {
      activeUploadWxids.add(wxid);
      for (const alias of store.getRemoteAliasesForCanonical(wxid)) {
        activeUploadWxids.add(alias);
      }
    }
    for (const u of store.listUsers()) {
      const st = backupCoordinator.getStatus(u.wxid);
      if (st.status === 1) {
        activeUploadWxids.add(u.wxid);
        for (const alias of store.getRemoteAliasesForCanonical(u.wxid)) {
          activeUploadWxids.add(alias);
        }
        if (st.stage === "wxbackup_import") {
          activeWxBackupImportWxids.add(u.wxid);
        }
      }
    }
    return { activeUploadWxids, activeWxBackupImportWxids, protection };
  };

  return {
    "/api/events/stream": async (req, reply) => {
      const cookieHeader = req.headers.cookie;
      if (sseClients.size >= 64) {
        return reply.code(429).header("Retry-After", "25").send({ code: 429, msg: "事件连接已满" });
      }
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      raw.write(
        `data: ${JSON.stringify({
          type: "connected",
          bridge_configured: sessionManager.isDriverConfigured(),
        })}\n\n`
      );

      const unsubscribe = eventBus.subscribe((evt) => {
        if (!auth.canReceiveEvent(cookieHeader, evt)) {
          return;
        }
        try {
          raw.write(`data: ${JSON.stringify(evt)}\n\n`);
        } catch {
          // ignore closed socket writes
        }
      });

      const heartbeat = setInterval(() => {
        try {
          raw.write(": keepalive\n\n");
        } catch {
          // ignore
        }
      }, 25_000);

      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        sseClients.delete(clientHandle);
        if (!raw.writableEnded) {
          try {
            raw.end();
          } catch {
            // ignore
          }
        }
      };

      const clientHandle = { close: cleanup };
      sseClients.add(clientHandle);
      raw.once("close", cleanup);
      raw.once("error", cleanup);
    },

    "/api/app/bootstrap": async (req, reply) => {
      let syncTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        sessionManager.syncAccountsWithDriver().catch(() => undefined),
        new Promise<void>((resolve) => {
          syncTimer = setTimeout(resolve, 150);
          syncTimer.unref?.();
        }),
      ]).finally(() => {
        if (syncTimer) clearTimeout(syncTimer);
      });
      const users = store.listUsers().map((u) => toLocalAccountDto(u, req));
      const device = resolveDeviceNameInfo(cfg, () => store.getKV("device_name"));
      const hasAdmin = auth.hasAdminAccess(req);
      const notice = hasAdmin ? backupCoordinator.consumeLatestNotice() : undefined;
      if (hasAdmin) {
        const { activeUploadWxids } = collectActiveUploadState();
        void inspectStorageTempCache({
          cfg,
          store,
          mediaServer,
          activeUploadWxids,
          backgroundFirstScan: true,
        }).catch(() => null);
      }
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        version: cfg.version,
        device,
        bridge_configured: sessionManager.isDriverConfigured(),
        admin_protected: auth.hasAdminPassword(),
        ...(notice ? { notice } : {}),
        users,
      });
    },

    "/api/app/notice/ack": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      const body = readBodyObject(req);
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const cleared = backupCoordinator.ackNotice(id || undefined);
      return reply.send({ code: API_CODE.OK, msg: "ok", cleared });
    },

    "/api/app/device_name": async (req, reply) => {
      if (req.method === "POST") {
        if (!auth.ensureAdminAccess(req, reply)) return;
        const body = readBodyObject(req);
        const nextCustom =
          typeof body.device_name === "string" ? body.device_name.trim().slice(0, 64) : "";
        store.setKV("device_name", nextCustom);
      }
      const info = resolveDeviceNameInfo(cfg, () => store.getKV("device_name"));
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        ...info,
      });
    },

    "/api/app/update/check": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      const result = await selfUpdateManager.checkForUpdates();
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        ...result,
      });
    },

    "/api/app/update/status": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        ...selfUpdateManager.getStatus(),
      });
    },

    "/api/app/update/apply": async (req, reply) => {
      if (req.method !== "POST") {
        return sendProblem(reply, {
          status: 405,
          title: "请求方法不支持",
          detail: "Method Not Allowed",
          errorCode: "METHOD_NOT_ALLOWED",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      if (!auth.ensureAdminAccess(req, reply)) return;
      const { started, blocked, reason, state } = await selfUpdateManager.startUpdate();
      if (blocked) {
        return sendProblem(reply, {
          status: 409,
          title: "更新操作受阻",
          detail: reason || "当前有备份或整理任务进行中，暂不支持更新",
          errorCode: "UPDATE_BLOCKED_BY_TASK",
          legacyCode: API_CODE.BAD_PARAMS,
          extra: { blocked: true, ...state },
        });
      }
      if (!started && state.phase === "error") {
        return sendProblem(reply, {
          status: 400,
          title: "无法启动更新",
          detail: state.error || state.message || "无法启动更新",
          errorCode: "UPDATE_START_FAILED",
          legacyCode: API_CODE.BAD_PARAMS,
          extra: { ...state },
        });
      }
      return reply.send({
        code: API_CODE.OK,
        msg: started ? "已开始更新" : "更新任务正在进行中",
        ...state,
      });
    },

    "/api/app/update/cancel": async (req, reply) => {
      if (req.method !== "POST") {
        return sendProblem(reply, {
          status: 405,
          title: "请求方法不支持",
          detail: "Method Not Allowed",
          errorCode: "METHOD_NOT_ALLOWED",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      if (!auth.ensureAdminAccess(req, reply)) return;
      const { cancelled, state } = selfUpdateManager.cancelUpdate();
      return reply.send({
        code: API_CODE.OK,
        msg: cancelled ? "已取消更新" : "当前无正在进行的更新",
        cancelled,
        state,
        ...state,
      });
    },

    "/api/app/health": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        time: Math.floor(Date.now() / 1000),
        ...store.getHealthStats(cfg.mediaCacheDir, mediaServer.getCacheBytes()),
      });
    },

    "/api/app/logs": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      if (req.method === "DELETE" || req.method === "POST") {
        appLogStore.clear();
        appLogStore.info("app", "已清空运行日志缓冲区");
        return reply.send({ code: API_CODE.OK, msg: "ok" });
      }
      const q = req.query as Record<string, string | undefined>;
      const liveAccounts = store.listUsers().map((u) => toLocalAccountDto(u, req));
      const logs = appLogStore.query({
        level: q.level,
        source: q.source,
        q: q.q,
        limit: parseBoundedIntParam(q.limit, 200, 1, 1000),
      });

      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        logs,
        live: {
          bridgeConfigured: sessionManager.isDriverConfigured(),
          driverName: sessionManager.getDriverName(),
          accounts: liveAccounts.map(mapLiveAccountLogItem),
        },
      });
    },

    "/api/app/folders": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      const q = req.query as Record<string, string | undefined>;
      const extraConfiguredDirs = store.getAllConfiguredStorageDirs();

      if (req.method === "POST") {
        const body = readBodyObject(req);
        const parent = path.resolve(
          (
            typeof body.p === "string"
              ? body.p
              : typeof body.path === "string"
              ? body.path
              : q.p || ""
          ).trim() || cfg.dataDir
        );
        if (
          await isDisallowedStoragePathAsync(parent, cfg, {
            metaDbPath: store.metaDbPath,
            extraConfiguredDirs,
          })
        ) {
          return sendProblem(reply, {
            status: 403,
            title: "目录访问受限",
            detail: "禁止在白名单根目录外或程序内部目录下创建文件夹",
            errorCode: "FORBIDDEN_SYSTEM_PATH",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
        const name = (
          typeof body.name === "string" ? body.name : typeof body.n === "string" ? body.n : q.n || ""
        ).trim();
        if (
          !name ||
          name === "." ||
          name === ".." ||
          name.includes("/") ||
          name.includes("\\") ||
          name.includes("\0") ||
          name.startsWith("app_update")
        ) {
          return sendProblem(reply, {
            status: 400,
            title: "目录名称不合法",
            detail: "目录名称不合法",
            errorCode: "INVALID_DIRECTORY_NAME",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
        const created = path.join(parent, name);
        if (
          await isDisallowedStoragePathAsync(created, cfg, {
            metaDbPath: store.metaDbPath,
            extraConfiguredDirs,
          })
        ) {
          return sendProblem(reply, {
            status: 403,
            title: "目录访问受限",
            detail: "禁止创建白名单根目录外或程序内部敏感目录",
            errorCode: "FORBIDDEN_SYSTEM_PATH",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
        try {
          await fs.promises.mkdir(created, { recursive: false });
          return reply.send({ code: API_CODE.OK, msg: "ok", path: created });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          const safeMsg =
            code === "EEXIST"
              ? "同名文件夹已存在"
              : code === "EACCES" || code === "EPERM"
              ? "当前目录无写入权限"
              : "创建目录失败";
          return sendProblem(reply, {
            status: code === "EEXIST" ? 409 : code === "EACCES" || code === "EPERM" ? 403 : 400,
            title: "创建目录失败",
            detail: safeMsg,
            errorCode: "CREATE_DIRECTORY_FAILED",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
      }

      const roots = await detectBrowseRootsAsync(cfg, store.metaDbPath, extraConfiguredDirs);
      const rawTarget = (q.p || q.path || "").trim();
      if (rawTarget === "/") {
        const folds: Record<string, string> = {};
        for (const r of roots) {
          folds[r] = r;
        }
        return reply.send({ code: API_CODE.OK, msg: "ok", path: "/", folds, roots });
      }

      const target = path.resolve(expandUserTilde(rawTarget) || cfg.dataDir);
      if (
        await isDisallowedStoragePathAsync(target, cfg, {
          metaDbPath: store.metaDbPath,
          extraConfiguredDirs,
        })
      ) {
        return sendProblem(reply, {
          status: 403,
          title: "目录访问受限",
          detail: "禁止浏览白名单根目录外的宿主机目录或程序内部目录",
          errorCode: "FORBIDDEN_SYSTEM_PATH",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      try {
        const stat = await fs.promises.stat(target);
        if (!stat.isDirectory()) {
          return sendProblem(reply, {
            status: 400,
            title: "目标路径不是目录",
            detail: "目标路径不是目录",
            errorCode: "NOT_A_DIRECTORY",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
        const entries = await fs.promises.readdir(target, { withFileTypes: true });
        const folds: Record<string, string> = {};
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          const childPath = path.join(target, entry.name);
          if (!entry.isDirectory()) {
            if (!entry.isSymbolicLink()) continue;
            try {
              const linkedStat = await fs.promises.stat(childPath);
              if (!linkedStat.isDirectory()) continue;
            } catch {
              continue;
            }
          }
          if (
            await isDisallowedStoragePathAsync(childPath, cfg, {
              metaDbPath: store.metaDbPath,
              extraConfiguredDirs,
            })
          ) {
            continue;
          }
          folds[childPath] = entry.name;
        }
        let disk: Record<string, { free?: number; total?: number }> | undefined;
        try {
          const fsStat = await fs.promises.statfs(target);
          disk = {
            [target]: {
              free: Number(fsStat.bavail) * Number(fsStat.bsize),
              total: Number(fsStat.blocks) * Number(fsStat.bsize),
            },
          };
        } catch {
          // statfs unsupported on current platform
        }
        return reply.send({ code: API_CODE.OK, msg: "ok", path: target, folds, roots, disk });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        const safeMsg =
          code === "ENOENT"
            ? "目标目录不存在"
            : code === "EACCES" || code === "EPERM"
            ? "目标目录无读取权限"
            : "读取目录失败";
        return sendProblem(reply, {
          status: code === "ENOENT" ? 404 : code === "EACCES" || code === "EPERM" ? 403 : 400,
          title: "读取目录失败",
          detail: safeMsg,
          errorCode: "READ_DIRECTORY_FAILED",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
    },

    "/api/app/storage_path": async (req, reply) => {
      const extraConfiguredDirs = store.getAllConfiguredStorageDirs();
      if (req.method === "POST") {
        const q = req.query as Record<string, string | undefined>;
        const body = readBodyObject(req);
        const w = extractWxidFromBodyOrQuery(req, body).trim();
        if (!auth.ensureDestructiveAccess(req, reply)) return;
        const nextPath =
          typeof body.path === "string"
            ? body.path
            : typeof body.p === "string"
            ? body.p
            : q.path ?? q.p ?? "";

        const trimmed = nextPath.trim();
        if (
          trimmed &&
          (await isDisallowedStoragePathAsync(trimmed, cfg, {
            metaDbPath: store.metaDbPath,
            extraConfiguredDirs,
          }))
        ) {
          return sendProblem(reply, {
            status: 403,
            title: "目录访问受限",
            detail: "目标存储目录不合法，仅允许选择已挂载白名单存储目录下的专用子目录",
            errorCode: "FORBIDDEN_SYSTEM_PATH",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }

        if (w) {
          if (
            backupCoordinator.getStatus(w).status === 1 ||
            restoreCoordinator.getStatus(w).restore_status === 1
          ) {
            return sendProblem(reply, {
              status: 409,
              title: "账号任务进行中",
              detail: "当前账号正在执行备份或传回任务，请完成后再修改存储目录",
              errorCode: "STORAGE_MIGRATION_BUSY",
              legacyCode: API_CODE.BAD_PARAMS,
            });
          }
          try {
            const migrated = await store.migrateAccountStorageAsync(w, nextPath, cfg.mediaCacheDir);
            mediaServer.setExtraStorageDirs(store.getAllConfiguredStorageDirs());
            return reply.send({
              code: API_CODE.OK,
              msg: "ok",
              path: migrated.path,
              effective_dir: migrated.path || path.join(store.dataDir, "accounts"),
              effective_db_path: migrated.dbPath,
              effective_media_cache_dir: migrated.mediaCacheDir,
              is_custom: Boolean(migrated.path),
              migrated: migrated.migrated,
            });
          } catch (err) {
            return sendProblem(reply, {
              status: 400,
              title: "设置账号存储目录失败",
              detail: publicErrorMessage(err, "设置账号存储目录失败"),
              errorCode: "STORAGE_MIGRATION_FAILED",
              legacyCode: API_CODE.BAD_PARAMS,
            });
          }
        }

        const resolved = trimmed ? path.resolve(trimmed) : "";
        if (resolved) {
          if (resolved === "/" || resolved === path.resolve(store.metaDbPath)) {
            return sendProblem(reply, {
              status: 400,
              title: "目标存储目录不合法",
              detail: "目标存储目录不合法",
              errorCode: "INVALID_STORAGE_PATH",
              legacyCode: API_CODE.BAD_PARAMS,
            });
          }
          try {
            let exists = false;
            try {
              const st = await fs.promises.stat(resolved);
              exists = true;
              if (!st.isDirectory()) {
                return sendProblem(reply, {
                  status: 400,
                  title: "目标路径不是目录",
                  detail: "目标路径已存在且不是目录",
                  errorCode: "NOT_A_DIRECTORY",
                  legacyCode: API_CODE.BAD_PARAMS,
                });
              }
            } catch {
              exists = false;
            }
            if (!exists) {
              await fs.promises.mkdir(resolved, { recursive: true });
            }
            await fs.promises.access(resolved, fs.constants.W_OK);
          } catch {
            return sendProblem(reply, {
              status: 403,
              title: "目录无写入权限",
              detail: "目标目录不可访问或无写入权限",
              errorCode: "DIRECTORY_NOT_WRITABLE",
              legacyCode: API_CODE.BAD_PARAMS,
            });
          }
        }
        store.setKV("backup_path", resolved);
        mediaServer.setExtraStorageDirs(store.getAllConfiguredStorageDirs());
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          path: resolved,
          effective_dir: resolved || path.join(store.dataDir, "accounts"),
          effective_db_path: "",
          effective_media_cache_dir: resolved
            ? path.join(resolved, "media_cache")
            : cfg.mediaCacheDir || "",
          is_custom: Boolean(resolved),
          migrated: false,
        });
      }

      const w = extractAccountWxid(req).trim();
      if (w) {
        if (!auth.ensureAccess(req, reply, w)) return;
        const userScoped = store.getKV(`user_path:${w}`).trim() || store.getKV(`backup_path:${w}`).trim();
        const effectiveDir = store.getAccountStorageDir(w);
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          path: userScoped || store.getKV("backup_path").trim(),
          effective_dir: effectiveDir || path.join(store.dataDir, "accounts"),
          effective_db_path: store.getAccountDbPath(w),
          effective_media_cache_dir: store.getAccountMediaCacheDir(w, cfg.mediaCacheDir),
          is_custom: store.hasCustomAccountStorageDir(w),
        });
      }
      if (!auth.ensureAdminAccess(req, reply)) return;
      const globalPath = store.getKV("backup_path").trim();
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        path: globalPath || store.getKV("path"),
        effective_dir: globalPath || path.join(store.dataDir, "accounts"),
        effective_db_path: "",
        effective_media_cache_dir: globalPath
          ? path.join(path.resolve(globalPath), "media_cache")
          : cfg.mediaCacheDir || "",
        is_custom: Boolean(globalPath),
      });
    },

    "/api/app/storage/temp_cache": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      const q = req.query as Record<string, string | undefined>;
      const force = q.force === "1" || q.force === "true";
      const bridgeConfigured = sessionManager.isDriverConfigured();
      if (bridgeConfigured && (req.method === "POST" || force)) {
        let syncTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          sessionManager
            .syncAccountsWithDriver({ blocking: true, respectRecentDisconnect: true })
            .catch(() => undefined),
          new Promise<void>((resolve) => {
            syncTimer = setTimeout(resolve, 2500);
            syncTimer.unref?.();
          }),
        ]).finally(() => {
          if (syncTimer) clearTimeout(syncTimer);
        });
      }
      // 常规 GET 轮询绝不同步探测协议网关 /api/wx/list：既消除每次 3~15s 串行阻塞，
      // 又避免网关抖动造成 minEncryptedAgeMs 缓存键跳变引发顶部横幅反复闪烁；
      // 仅在 POST 执行真实物理删除时以 2.5s 有界超时探活兜底离线孤儿分片账龄保护。
      const bridgeReachable =
        req.method === "POST"
          ? bridgeConfigured && ctx.driver
            ? await ctx.driver.isAvailable(2500).catch(() => false)
            : false
          : true;
      const fallbackMinEncryptedAgeMs =
        req.method === "POST" && bridgeConfigured && !bridgeReachable
          ? DEFAULT_ORPHAN_CHUNK_MIN_AGE_MS
          : 0;
      const { activeUploadWxids, activeWxBackupImportWxids, protection } = collectActiveUploadState();

      if (req.method === "POST") {
        const body = readBodyObject(req);
        const includeMediaCache = Boolean(body.include_media_cache);
        const includeEncryptedTemp =
          body.include_encrypted_temp === undefined ? true : Boolean(body.include_encrypted_temp);
        const includeUnreferencedMigration = Boolean(body.include_unreferenced_migration);
        const includeImportedDirs = Boolean(body.include_imported_dirs);
        const cleanupImportedDirs = Array.isArray(body.cleanup_imported_dirs)
          ? body.cleanup_imported_dirs.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          : undefined;
        const redundantOnlyCleanup =
          Boolean(cleanupImportedDirs && cleanupImportedDirs.length > 0) &&
          !includeMediaCache &&
          !includeEncryptedTemp &&
          !includeUnreferencedMigration;

        const activeTaskUser = store.listUsers().find(
          (u) => backupCoordinator.getStatus(u.wxid).status === 1
        );
        if (redundantOnlyCleanup) {
          if (activeWxBackupImportWxids.size > 0) {
            return sendProblem(reply, {
              status: 409,
              title: "微备份目录正在导入中",
              detail: "微备份目录正在导入中，请等待导入完成后再清理原目录",
              errorCode: "CLEANUP_BUSY",
              legacyCode: API_CODE.BAD_PARAMS,
            });
          }
        } else if (activeTaskUser || protection.busy) {
          return sendProblem(reply, {
            status: 409,
            title: "备份或迁移任务正在执行",
            detail: protection.reason || "当前有备份或迁移任务正在执行，请等待完成后再清理缓存",
            errorCode: "CLEANUP_BUSY",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
        const cleaned = await executeDeepTempCacheCleanup({
          cfg,
          store,
          mediaServer,
          includeMediaCache,
          includeEncryptedTemp,
          includeUnreferencedMigration,
          includeImportedDirs,
          cleanupImportedDirs,
          activeUploadWxids,
          activeWxBackupImportWxids,
          minEncryptedAgeMs: fallbackMinEncryptedAgeMs,
        });
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          ...cleaned,
        });
      }

      const report = await inspectStorageTempCache({
        cfg,
        store,
        mediaServer,
        force,
        // 非 force 的轮询不阻塞等首次全量扫描（慢 NAS 实测可达数分钟）
        backgroundFirstScan: !force,
        activeUploadWxids,
        activeWxBackupImportWxids,
        minEncryptedAgeMs: fallbackMinEncryptedAgeMs,
      });
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        ...report,
      });
    },
  };
}
