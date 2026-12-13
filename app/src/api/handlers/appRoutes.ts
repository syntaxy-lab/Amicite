import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../../config.js";
import { resolveDeviceNameInfo } from "../../config.js";
import { API_CODE } from "../../constants.js";
import { sendProblem } from "../../errors/appError.js";
import { appLogStore } from "../../logger.js";
import {
  executeDeepTempCacheCleanup,
  inspectStorageTempCache,
} from "../../sync/storageCacheRelief.js";
import { SelfUpdateManager, type RegistryCredentials } from "../../update/selfUpdate.js";
import {
  extractAccountWxid,
  extractWxidFromBodyOrQuery,
  isForbiddenSystemPath,
  parseBoundedIntParam,
  readBodyObject,
  type RouteContext,
  type RouteHandler,
} from "./shared.js";

function detectBrowseRoots(cfg: AppConfig, metaDbPath?: string): string[] {
  const home = os.homedir();
  const candidates = [
    ...(cfg.hostRoots ?? []),
    "/vol1/1000",
    "/vol1",
    "/vol2/1000",
    "/vol2",
    "/volume1",
    "/volume2",
    "/shares",
    "/mnt",
    "/host",
    ...(home && home !== "/root" ? [home] : []),
    path.join(cfg.dataDir, "accounts"),
    cfg.dataDir,
    ...(cfg.localMediaDir ? [cfg.localMediaDir] : []),
    "/",
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    if (isForbiddenSystemPath(resolved, cfg, metaDbPath, { allowRoot: true })) continue;
    try {
      if (fs.statSync(resolved).isDirectory()) {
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
  sseClients?: Set<{ close: () => void }>
): Record<string, RouteHandler> {
  const { cfg, store, auth, mediaServer, eventBus, sessionManager, backupCoordinator, restoreCoordinator, toLocalAccountDto } = ctx;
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
        sseClients?.delete(clientHandle);
        if (!raw.writableEnded) {
          try {
            raw.end();
          } catch {
            // ignore
          }
        }
      };

      const clientHandle = { close: cleanup };
      sseClients?.add(clientHandle);
      req.raw.on("close", cleanup);
    },

    "/api/app/bootstrap": async (_req, reply) => {
      await sessionManager.syncAccountsWithDriver();
      const users = store.listUsers().map((u) => toLocalAccountDto(u));
      const device = resolveDeviceNameInfo(cfg, () => store.getKV("device_name"));
      const notice = backupCoordinator.consumeLatestNotice();
      const { activeUploadWxids } = collectActiveUploadState();
      void inspectStorageTempCache({
        cfg,
        store,
        mediaServer,
        activeUploadWxids,
      }).catch(() => null);
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        version: cfg.version,
        device,
        bridge_configured: sessionManager.isDriverConfigured(),
        ...(notice ? { notice } : {}),
        users,
      });
    },

    "/api/app/notice/ack": async (req, reply) => {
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

    "/api/app/update/check": async (_req, reply) => {
      const result = await selfUpdateManager.checkForUpdates();
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        ...result,
      });
    },

    "/api/app/update/status": async (_req, reply) =>
      reply.send({
        code: API_CODE.OK,
        msg: "ok",
        ...selfUpdateManager.getStatus(),
      }),

    "/api/app/update/apply": async (req, reply) => {
      if (req.method !== "POST") {
        return reply.code(405).send({ code: API_CODE.BAD_PARAMS, msg: "Method Not Allowed" });
      }
      if (!auth.ensureAdminAccess(req, reply)) return;
      const { started, blocked, reason, state } = await selfUpdateManager.startUpdate();
      if (blocked) {
        return reply.code(409).send({
          code: API_CODE.BAD_PARAMS,
          msg: reason || "当前有备份或整理任务进行中，暂不支持更新",
          blocked: true,
          ...state,
        });
      }
      if (!started && state.phase === "error") {
        return reply.code(400).send({
          code: API_CODE.BAD_PARAMS,
          msg: state.error || state.message || "无法启动更新",
          ...state,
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
        return reply.code(405).send({ code: API_CODE.BAD_PARAMS, msg: "Method Not Allowed" });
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

    "/api/app/health": async (_req, reply) =>
      reply.send({
        code: API_CODE.OK,
        msg: "ok",
        time: Math.floor(Date.now() / 1000),
        ...store.getHealthStats(cfg.mediaCacheDir, mediaServer.getCacheBytes()),
      }),

    "/api/app/logs": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      if (req.method === "POST") {
        appLogStore.clear();
        appLogStore.info("app", "已清空运行日志缓冲区");
        return reply.send({ code: API_CODE.OK, msg: "ok" });
      }
      const q = req.query as Record<string, string | undefined>;
      const liveAccounts = store.listUsers().map((u) => toLocalAccountDto(u));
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
      if (req.method === "POST") {
        const body = readBodyObject(req);
        const parent = path.resolve(
          (typeof body.p === "string" ? body.p : typeof body.path === "string" ? body.path : q.p || "").trim() ||
            cfg.dataDir
        );
        if (isForbiddenSystemPath(parent, cfg, store.metaDbPath)) {
          return sendProblem(reply, {
            status: 403,
            title: "目录访问受限",
            detail: "禁止在系统敏感目录或程序内部目录下创建文件夹",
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
          return reply.send({ code: API_CODE.BAD_PARAMS, msg: "目录名称不合法" });
        }
        const created = path.join(parent, name);
        if (isForbiddenSystemPath(created, cfg, store.metaDbPath)) {
          return sendProblem(reply, {
            status: 403,
            title: "目录访问受限",
            detail: "禁止创建系统敏感目录或程序内部目录",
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
          return reply.send({
            code: API_CODE.BAD_PARAMS,
            msg: safeMsg,
          });
        }
      }

      const rawTarget = (q.p || q.path || "").trim();
      const target = path.resolve(rawTarget || cfg.dataDir);
      if (isForbiddenSystemPath(target, cfg, store.metaDbPath, { allowRoot: true })) {
        return sendProblem(reply, {
          status: 403,
          title: "目录访问受限",
          detail: "禁止浏览程序内部目录",
          errorCode: "FORBIDDEN_SYSTEM_PATH",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      try {
        const stat = await fs.promises.stat(target);
        if (!stat.isDirectory()) {
          return reply.send({ code: API_CODE.BAD_PARAMS, msg: "目标路径不是目录" });
        }
        const entries = await fs.promises.readdir(target, { withFileTypes: true });
        const folds: Record<string, string> = {};
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          const childPath = path.join(target, entry.name);
          if (!entry.isDirectory()) {
            if (!entry.isSymbolicLink()) continue;
            try {
              if (!fs.statSync(childPath).isDirectory()) continue;
            } catch {
              continue;
            }
          }
          if (isForbiddenSystemPath(childPath, cfg, store.metaDbPath, { allowRoot: true })) continue;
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
        const roots = detectBrowseRoots(cfg, store.metaDbPath);
        return reply.send({ code: API_CODE.OK, msg: "ok", path: target, folds, roots, disk });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        const safeMsg =
          code === "ENOENT"
            ? "目标目录不存在"
            : code === "EACCES" || code === "EPERM"
            ? "目标目录无读取权限"
            : "读取目录失败";
        return reply.send({
          code: API_CODE.BAD_PARAMS,
          msg: safeMsg,
        });
      }
    },

    "/api/app/storage_path": async (req, reply) => {
      if (req.method === "POST") {
        const q = req.query as Record<string, string | undefined>;
        const body = readBodyObject(req);
        const w = extractWxidFromBodyOrQuery(req, body).trim();
        if (w) {
          if (!auth.ensureAccess(req, reply, w)) return;
        } else if (!auth.ensureAdminAccess(req, reply)) {
          return;
        }
        const nextPath =
          typeof body.path === "string"
            ? body.path
            : typeof body.p === "string"
            ? body.p
            : q.path ?? q.p ?? "";

        const trimmed = nextPath.trim();
        if (trimmed && isForbiddenSystemPath(trimmed, cfg, store.metaDbPath)) {
          return sendProblem(reply, {
            status: 403,
            title: "目录访问受限",
            detail: "目标存储目录不合法，禁止选择系统敏感目录或程序内部目录",
            errorCode: "FORBIDDEN_SYSTEM_PATH",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }

        if (w) {
          if (
            backupCoordinator.getStatus(w).status === 1 ||
            restoreCoordinator.getStatus(w).restore_status === 1
          ) {
            return reply.send({
              code: API_CODE.BAD_PARAMS,
              msg: "当前账号正在执行备份或传回任务，请完成后再修改存储目录",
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
            return reply.send({
              code: API_CODE.BAD_PARAMS,
              msg: err instanceof Error ? err.message : "设置账号存储目录失败",
            });
          }
        }

        const resolved = trimmed ? path.resolve(trimmed) : "";
        if (resolved) {
          if (resolved === "/" || resolved === path.resolve(store.metaDbPath)) {
            return reply.send({ code: API_CODE.BAD_PARAMS, msg: "目标存储目录不合法" });
          }
          try {
            let exists = false;
            try {
              const st = await fs.promises.stat(resolved);
              exists = true;
              if (!st.isDirectory()) {
                return reply.send({ code: API_CODE.BAD_PARAMS, msg: "目标路径已存在且不是目录" });
              }
            } catch {
              exists = false;
            }
            if (!exists) {
              await fs.promises.mkdir(resolved, { recursive: true });
            }
            await fs.promises.access(resolved, fs.constants.W_OK);
          } catch {
            return reply.send({
              code: API_CODE.BAD_PARAMS,
              msg: "目标目录不可访问或无写入权限",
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
      if (w && !auth.ensureAccess(req, reply, w)) return;
      if (w) {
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
      const { activeUploadWxids, activeWxBackupImportWxids, protection } = collectActiveUploadState();

      if (req.method === "POST") {
        if (!auth.ensureAdminAccess(req, reply)) return;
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
            return reply.send({
              code: API_CODE.BAD_PARAMS,
              msg: "微备份目录正在导入中，请等待导入完成后再清理原目录",
            });
          }
        } else if (activeTaskUser || protection.busy) {
          return reply.send({
            code: API_CODE.BAD_PARAMS,
            msg: protection.reason || "当前有备份或迁移任务正在执行，请等待完成后再清理缓存",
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
        });
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          ...cleaned,
        });
      }

      const q = req.query as Record<string, string | undefined>;
      const force = q.force === "1" || q.force === "true";
      const report = await inspectStorageTempCache({
        cfg,
        store,
        mediaServer,
        force,
        activeUploadWxids,
        activeWxBackupImportWxids,
      });
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        ...report,
      });
    },
  };
}
