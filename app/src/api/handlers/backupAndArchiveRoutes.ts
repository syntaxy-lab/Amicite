import { importBudget, ImportSpaceError, limitUpload, tryReserveImport } from "../../backup/importLimits.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  exportAccountArchivePackage,
  importAccountArchiveFile,
  isArchiveHeaderValidAsync,
} from "../../backup/archivePackage.js";
import {
  ensureWxBackupAccountShell,
  importWxBackupFolder,
  prepareWxBackupTargets,
  resolveWxBackupTargetWxid,
  scanWxBackupFolder,
} from "../../backup/wxBackupImport.js";
import { appLogStore } from "../../core/logger.js";
import { publicErrorMessage, sendProblem } from "../../errors/appError.js";
import { API_CODE } from "../../shared/constants.js";
import { BridgeUnavailableError } from "../../transport/resilientHttpClient.js";
import { AccountLockedError, extractStringArray } from "./passwordAuthRoutes.js";
import {
  extractWxidFromBodyOrQuery,
  isDisallowedStoragePathAsync,
  parseCsvList,
  readBodyObject,
  requireAuthorizedWxid,
  type RouteContext,
  type RouteHandler,
} from "./shared.js";

export function createBackupAndArchiveRoutes(ctx: RouteContext): Record<string, RouteHandler> {
  const {
    cfg,
    store,
    auth,
    mediaServer,
    archiveImportCoordinator,
    sessionManager,
    backupCoordinator,
    restoreCoordinator,
  } = ctx;

  const handleBackupQuery: RouteHandler = async (req, reply) => {
    const w = requireAuthorizedWxid(req, reply, auth);
    if (!w) return;
    const q = req.query as Record<string, string | undefined>;
    const includes = new Set(parseCsvList(q.include) ?? []);
    if (backupCoordinator.getStatus(w).status !== 1) {
      await sessionManager.syncAccountsWithDriver({
        blocking: true,
        respectRecentDisconnect: true,
      });
    }
    const st = backupCoordinator.getStatus(w);
    const incrementalAnchor = backupCoordinator.getIncrementalAnchor(w);
    const sessions = includes.has("sessions")
      ? await backupCoordinator.listSelectableSessions(w)
      : undefined;
    const history = includes.has("history")
      ? backupCoordinator.getBackupHistory(w)
      : undefined;

    return reply.send({
      code: API_CODE.OK,
      ...st,
      backup_status: st.status,
      backup_msg: st.msg,
      backup_proc: st.proc,
      incremental_anchor: incrementalAnchor,
      ...(incrementalAnchor.transfer_mode
        ? { transfer_mode: incrementalAnchor.transfer_mode }
        : {}),
      ...(sessions !== undefined ? { total: sessions.length, sessions } : {}),
      ...(history !== undefined ? { history } : {}),
    });
  };

  const handleBackupAction: RouteHandler = async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const body = readBodyObject(req);
    const w = extractWxidFromBodyOrQuery(req, body).trim();
    if (!w) {
      return sendProblem(reply, {
        status: 400,
        title: "请求参数错误",
        detail: "参数错误：缺少账号标识",
        errorCode: "BAD_PARAMS",
        legacyCode: API_CODE.BAD_PARAMS,
      });
    }
    if (!auth.ensureAccess(req, reply, w)) return;

    if (body.action === "cancel" || q.action === "cancel") {
      const state = backupCoordinator.cancelBackup(w, {
        abortRemote: Boolean(body.abortRemote) || q.abort_remote === "1",
      });
      return reply.send({ code: API_CODE.OK, msg: state.msg, state });
    }

    if (body.action === "set_db_key" || q.action === "set_db_key") {
      const passphrase =
        typeof body.passphrase === "string" ? body.passphrase.trim() : "";
      const rawKey =
        typeof body.rawKey === "string"
          ? body.rawKey.trim()
          : typeof body.raw_key === "string"
          ? body.raw_key.trim()
          : "";
      if (!passphrase && !rawKey) {
        return sendProblem(reply, {
          status: 400,
          title: "缺少解密密钥",
          detail: "请输入 64 位十六进制数据库解密密钥（passphrase 或 raw_key）",
          errorCode: "MISSING_DB_KEY",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      try {
        const res = await backupCoordinator.configureAccountKey(w, {
          ...(passphrase ? { passphrase } : {}),
          ...(rawKey ? { rawKey } : {}),
        });
        await sessionManager
          .syncAccountsWithDriver({ blocking: true })
          .catch(() => undefined);
        appLogStore.info(
          "backup",
          `账号 ${w} 已绑定数据库解密密钥（成功校验 ${res.verifiedDbs} 个分片库）`
        );
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          verified_dbs: res.verifiedDbs,
        });
      } catch (err) {
        return sendProblem(reply, {
          status: 400,
          title: "配置数据库解密密钥失败",
          detail: publicErrorMessage(err, "密钥 HMAC-SHA512 校验未通过"),
          errorCode: "INVALID_DB_KEY",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
    }

    const hasExplicitSessionIds = Array.isArray(body.sessionIds) || q.sessions !== undefined;
    const rawSessionIds = Array.isArray(body.sessionIds)
      ? extractStringArray(body.sessionIds)
      : parseCsvList(q.sessions);
    const rawMediaTypes = Array.isArray(body.mediaTypes)
      ? extractStringArray(body.mediaTypes)
      : parseCsvList(q.media);

    const modeRaw = (typeof body.mode === "string" ? body.mode : q.mode) as
      | "full"
      | "incremental"
      | "selective"
      | undefined;
    const mode =
      modeRaw === "full" || modeRaw === "incremental" || modeRaw === "selective"
        ? modeRaw
        : hasExplicitSessionIds
        ? "selective"
        : "incremental";

    const dateStart = typeof body.dateStart === "string" ? body.dateStart : q.date_start;
    const dateEnd = typeof body.dateEnd === "string" ? body.dateEnd : q.date_end;

    if (dateStart && dateEnd && dateStart > dateEnd) {
      return sendProblem(reply, {
        status: 400,
        title: "日期范围不合法",
        detail: "开始日期不能晚于结束日期",
        errorCode: "INVALID_DATE_RANGE",
        legacyCode: API_CODE.BAD_PARAMS,
      });
    }
    if (
      (mode === "selective" || hasExplicitSessionIds) &&
      (!rawSessionIds || rawSessionIds.length === 0)
    ) {
      return sendProblem(reply, {
        status: 400,
        title: "未选择备份会话",
        detail: "请至少选择一个会话进行备份",
        errorCode: "EMPTY_SESSION_SELECTION",
        legacyCode: API_CODE.BAD_PARAMS,
      });
    }

    const syncExistingOnly =
      Boolean(body.syncExistingOnly) || q.sync_existing === "1" || q.syncExistingOnly === "1";

    const result = await backupCoordinator.startBackup({
      wxid: w,
      sessionIds: rawSessionIds,
      mode,
      mediaTypes: rawMediaTypes,
      dateStart,
      dateEnd,
      syncExistingOnly,
    });

    return reply.send({
      code: API_CODE.OK,
      msg: result.state.msg || "ok",
      started: result.started,
      backup: result.backup,
      state: result.state,
    });
  };

  const handleRestoreQuery: RouteHandler = async (req, reply) => {
    const w = requireAuthorizedWxid(req, reply, auth);
    if (!w) return;
    const q = req.query as Record<string, string | undefined>;
    const includes = new Set(parseCsvList(q.include) ?? []);
    const pathname = req.url.split("?")[0];
    const includeReadiness =
      includes.has("readiness") || pathname === "/api/wx/restore_readiness";
    const includeSessions = includes.has("sessions");

    const st = restoreCoordinator.getStatus(w);
    const readiness = includeReadiness ? await restoreCoordinator.refreshReadiness(w) : undefined;
    const sessions = includeSessions
      ? await restoreCoordinator.listRestorableSessions(w)
      : undefined;

    return reply.send({
      code: API_CODE.OK,
      msg: "ok",
      ...st,
      ...(readiness ?? {}),
      ...(sessions !== undefined ? { total: sessions.length, sessions } : {}),
    });
  };

  const handleRestoreAction: RouteHandler = async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const body = readBodyObject(req);
    const w = extractWxidFromBodyOrQuery(req, body).trim();
    if (!w) {
      return sendProblem(reply, {
        status: 400,
        title: "请求参数错误",
        detail: "缺少账号标识",
        errorCode: "MISSING_ACCOUNT_ID",
        legacyCode: API_CODE.BAD_PARAMS,
      });
    }
    if (!auth.ensureAccess(req, reply, w)) return;

    if (body.action === "cancel" || q.action === "cancel") {
      const state = restoreCoordinator.cancelRestore(w);
      return reply.send({ code: API_CODE.OK, msg: state.restore_msg, ...state });
    }

    const sessionIds = Array.isArray(body.sessions)
      ? extractStringArray(body.sessions)
      : Array.isArray(body.sessionIds)
      ? extractStringArray(body.sessionIds)
      : parseCsvList(q.sessions);

    try {
      const state = await restoreCoordinator.startRestore(w, sessionIds);
      return reply.send({ code: API_CODE.OK, msg: state.restore_msg, ...state });
    } catch (err) {
      const isBridgeUnavailable = err instanceof BridgeUnavailableError;
      return sendProblem(reply, {
        status: isBridgeUnavailable ? 503 : 400,
        title: "发起回传失败",
        detail: publicErrorMessage(err, "发起回传失败"),
        errorCode: isBridgeUnavailable ? "BRIDGE_UNAVAILABLE" : "RESTORE_START_FAILED",
        legacyCode: isBridgeUnavailable ? API_CODE.BRIDGE_UNAVAILABLE : API_CODE.BAD_PARAMS,
      });
    }
  };

  return {
    "/api/wx/backup": async (req, reply) =>
      req.method === "POST" ? handleBackupAction(req, reply) : handleBackupQuery(req, reply),
    "/api/wx/backup_status": handleBackupQuery,

    "/api/wx/restore": async (req, reply) =>
      req.method === "POST" ? handleRestoreAction(req, reply) : handleRestoreQuery(req, reply),
    "/api/wx/restore_status": handleRestoreQuery,
    "/api/wx/restore_readiness": handleRestoreQuery,

    "/api/backup/export_package": async (req, reply) => {
      const w = requireAuthorizedWxid(req, reply, auth, { statusCode: 400 });
      if (!w) return;
      const q = req.query as Record<string, string | undefined>;
      if (q.check === "1" || q.check === "true") {
        if (!store.findAccountDb(w)) {
          return sendProblem(reply, {
            status: 400,
            title: "导出迁移包失败",
            detail: "该账号暂无本地备份数据库，无法导出迁移包",
            errorCode: "ARCHIVE_EXPORT_FAILED",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
        return reply.send({ code: API_CODE.OK, msg: "ok", ready: true });
      }
      const includeMedia = q.include_media !== "0";
      try {
        const pkg = await exportAccountArchivePackage(cfg, store, w, {
          includeMedia,
        });
        const encodedName = encodeURIComponent(pkg.filename);
        return reply
          .header("Content-Type", "application/gzip")
          .header(
            "Content-Disposition",
            `attachment; filename="amicite_migration.tar.gz"; filename*=UTF-8''${encodedName}`
          )
          .send(pkg.stream);
      } catch (err) {
        return sendProblem(reply, {
          status: 400,
          title: "导出迁移包失败",
          detail: publicErrorMessage(err, "导出迁移包失败"),
          errorCode: "ARCHIVE_EXPORT_FAILED",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
    },

    "/api/backup/import_package": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const overrideWxid = (q.wxid || q.w || "").trim() || undefined;
      // P0-04 fix: authenticate BEFORE creating temp files or streaming multi-GB request body to disk!
      if (!auth.ensureDestructiveAccess(req, reply)) {
        req.raw.resume();
        return;
      }

      const overrideNickname = (q.nickname || "").trim() || undefined;
      const runAsync = q.async === "1" || q.async === "true";
      using slot = tryReserveImport();
      if (!slot) {
        req.raw.resume();
        return reply.code(429).send({ code: 429, msg: "已有导入任务，请稍后再试" });
      }
      const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "amicite-upload-"));
      const uploadPath = path.join(tmpDir, "upload.bin");
      let jobId: string;
      // Fastify 可在 reply.send 后立即处理下一次上传，先完成清理并归还名额。
      const finishUpload = async () => {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        slot.release();
      };
      try {
        const bodyStream =
          req.body && typeof (req.body as NodeJS.ReadableStream).pipe === "function"
            ? (req.body as NodeJS.ReadableStream)
            : req.raw;
        const budget = await importBudget(tmpDir, Number(req.headers["content-length"] ?? 0));
        await pipeline(bodyStream, limitUpload(budget), fs.createWriteStream(uploadPath));
        const st = await fs.promises.stat(uploadPath);
        if (st.size <= 0) {
          await finishUpload();
          return sendProblem(reply, {
            status: 400,
            title: "上传文件为空",
            detail: "上传文件为空",
            errorCode: "EMPTY_UPLOAD_FILE",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }

        if (!runAsync) {
          const imported = await importAccountArchiveFile(cfg, store, uploadPath, {
            overrideWxid,
            overrideNickname,
            authorizeAccount: (targetWxid) => {
              if (store.hasPassword(targetWxid) && !auth.isUnlocked(req, targetWxid)) {
                throw new AccountLockedError(targetWxid);
              }
            },
          });
          appLogStore.info(
            "backup",
            `已导入备份账号 ${imported.nickname} (${imported.wxid}) · ${imported.sessions_count} 会话 · ${imported.messages_count} 条消息`
          );
          await finishUpload();
          return reply.send({ code: API_CODE.OK, msg: "ok", imported });
        }

        if (!(await isArchiveHeaderValidAsync(uploadPath))) {
          await finishUpload();
          return sendProblem(reply, {
            status: 400,
            title: "导入备份文件失败",
            detail: "不支持的文件格式：请上传兰言迁移包（.tar.gz）或账号数据库（.db）",
            errorCode: "ARCHIVE_IMPORT_FAILED",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }

        const job = archiveImportCoordinator.startAsyncImportJob({
          uploadPath,
          tmpDir,
          overrideWxid,
          overrideNickname,
          unlockedMap: auth.getUnlockedMap(req),
          onFinished: slot.release,
        });
        slot.handOff();
        jobId = job.job_id;
      } catch (err) {
        await finishUpload();
        if (err instanceof ImportSpaceError) return reply.code(507).send({ code: 507, msg: err.message });
        if (err instanceof AccountLockedError) {
          auth.ensureAccess(req, reply, err.wxid);
          return;
        }
        return sendProblem(reply, {
          status: 400,
          title: "导入备份文件失败",
          detail: publicErrorMessage(err, "导入备份文件失败"),
          errorCode: "ARCHIVE_IMPORT_FAILED",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      return reply.send({ code: API_CODE.OK, msg: "ok", started: true, job_id: jobId });
    },

    "/api/backup/import_job": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const jobId = (q.id || q.job_id || "").trim();
      const job = archiveImportCoordinator.getJob(jobId);
      if (!job) {
        if (!auth.ensureAdminAccess(req, reply)) return;
        return sendProblem(reply, {
          status: 404,
          title: "导入任务不存在",
          detail: "未找到对应的迁移包导入任务，可能已过期或服务已重启",
          errorCode: "ARCHIVE_IMPORT_JOB_NOT_FOUND",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      if (job.wxid) {
        if (!auth.ensureAccess(req, reply, job.wxid)) return;
      } else if (!auth.ensureAdminAccess(req, reply)) {
        return;
      }
      return reply.send({ code: API_CODE.OK, msg: "ok", job });
    },

    "/api/backup/wxbackup/scan": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      const body = readBodyObject(req);
      const q = req.query as Record<string, string | undefined>;
      const folderPath = (
        typeof body.path === "string"
          ? body.path
          : typeof body.folder_path === "string"
          ? body.folder_path
          : q.path || ""
      ).trim();

      if (
        folderPath &&
        (await isDisallowedStoragePathAsync(folderPath, cfg, {
          metaDbPath: store.metaDbPath,
          extraConfiguredDirs: store.getAllConfiguredStorageDirs(),
        }))
      ) {
        return sendProblem(reply, {
          status: 403,
          title: "目录访问受限",
          detail: "禁止扫描白名单根目录外的系统目录或程序内部目录",
          errorCode: "FORBIDDEN_SYSTEM_PATH",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }

      try {
        const result = scanWxBackupFolder(folderPath, store);
        return reply.send({ code: API_CODE.OK, msg: "ok", ...result });
      } catch (err) {
        return sendProblem(reply, {
          status: 400,
          title: "扫描微备份目录失败",
          detail: publicErrorMessage(err, "扫描微备份目录失败"),
          errorCode: "WXBACKUP_SCAN_FAILED",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
    },

    "/api/backup/wxbackup/import": async (req, reply) => {
      if (!auth.ensureDestructiveAccess(req, reply)) return;
      const body = readBodyObject(req);
      const folderPath = (
        typeof body.path === "string"
          ? body.path
          : typeof body.folder_path === "string"
          ? body.folder_path
          : ""
      ).trim();
      const wxids = extractStringArray(body.wxids);
      using slot = tryReserveImport();
      if (!slot) return reply.code(429).send({ code: 429, msg: "已有导入任务，请稍后再试" });
      const mediaMode = body.media_mode === "reference" ? "reference" : "copy";
      const runAsync = body.async === true || body.background === true;

      if (
        folderPath &&
        (await isDisallowedStoragePathAsync(folderPath, cfg, {
          metaDbPath: store.metaDbPath,
          extraConfiguredDirs: store.getAllConfiguredStorageDirs(),
        }))
      ) {
        return sendProblem(reply, {
          status: 403,
          title: "目录访问受限",
          detail: "禁止从白名单根目录外的系统目录或程序内部目录导入数据",
          errorCode: "FORBIDDEN_SYSTEM_PATH",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }

      const authorizeAccount = (targetWxid: string) => {
        if (store.hasPassword(targetWxid) && !auth.isUnlocked(req, targetWxid)) {
          throw new AccountLockedError(targetWxid);
        }
      };

      if (!runAsync) {
        try {
          const result = await importWxBackupFolder(cfg, store, mediaServer, {
            folderPath,
            wxids,
            mediaMode,
            authorizeAccount,
          });
          for (const acc of result.accounts) {
            appLogStore.info(
              "backup",
              `已从微备份目录迁移账号 ${acc.nickname} (${acc.wxid}) · ${acc.sessions_count} 会话 · 新增 ${acc.added_messages} 条消息 · 复制 ${acc.media_files_copied} 个媒体文件`
            );
          }
          return reply.send({ code: API_CODE.OK, msg: "ok", ...result });
        } catch (err) {
          if (err instanceof ImportSpaceError) return reply.code(507).send({ code: 507, msg: err.message });
          if (err instanceof AccountLockedError) {
            auth.ensureAccess(req, reply, err.wxid);
            return;
          }
          return sendProblem(reply, {
            status: 400,
            title: "迁移微备份数据失败",
            detail: publicErrorMessage(err, "迁移微备份数据失败"),
            errorCode: "WXBACKUP_IMPORT_FAILED",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
      }

      let prepared: ReturnType<typeof prepareWxBackupTargets>;
      try {
        prepared = prepareWxBackupTargets(store, {
          folderPath,
          wxids,
          authorizeAccount,
        });
      } catch (err) {
        if (err instanceof ImportSpaceError) return reply.code(507).send({ code: 507, msg: err.message });
        if (err instanceof AccountLockedError) {
          auth.ensureAccess(req, reply, err.wxid);
          return;
        }
        return sendProblem(reply, {
          status: 400,
          title: "迁移微备份数据失败",
          detail: publicErrorMessage(err, "迁移微备份数据失败"),
          errorCode: "WXBACKUP_IMPORT_FAILED",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }

      for (const target of prepared.targets) {
        const destWxid = resolveWxBackupTargetWxid(store, target.wxid, target.alias);
        if (backupCoordinator.getStatus(destWxid).status === 1) {
          return sendProblem(reply, {
            status: 409,
            title: "任务正在执行中",
            detail: `账号 ${target.nickname || destWxid} 当前已有备份或迁移任务在执行，请等待完成后再试`,
            errorCode: "TASK_ALREADY_RUNNING",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
      }

      const handles = new Map<
        string,
        NonNullable<ReturnType<typeof backupCoordinator.tryStartExternalTask>>
      >();
      const targetDestBySource = new Map<string, string>();
      for (const target of prepared.targets) {
        const destWxid = ensureWxBackupAccountShell(store, target);
        targetDestBySource.set(target.wxid, destWxid);
        const handle = backupCoordinator.tryStartExternalTask(destWxid, {
          stage: "wxbackup_import",
          msg: "微备份迁移：正在准备任务队列...",
          sessionCount: target.sessions_count,
          messageCount: target.messages_count,
          sizeBytes: target.estimated_size_bytes,
        });
        if (!handle) {
          for (const acquired of handles.values()) {
            acquired.fail("迁移任务启动冲突，请重试");
          }
          return sendProblem(reply, {
            status: 409,
            title: "任务正在执行中",
            detail: `账号 ${target.nickname || destWxid} 当前已有备份或迁移任务在执行，请等待完成后再试`,
            errorCode: "TASK_ALREADY_RUNNING",
            legacyCode: API_CODE.BAD_PARAMS,
          });
        }
        handles.set(destWxid, handle);
        appLogStore.info(
          "backup",
          `开始微备份目录迁移：${target.nickname || destWxid} (${destWxid})`,
          target.messages_count > 0
            ? `预计 ${target.messages_count.toLocaleString()} 条消息 · 媒体模式: ${mediaMode}`
            : `媒体模式: ${mediaMode}`
        );
      }

      void (async () => {
        for (const target of prepared.targets) {
          const destWxid = targetDestBySource.get(target.wxid) ?? target.wxid;
          const handle = handles.get(destWxid)!;
          try {
            const singleResult = await importWxBackupFolder(cfg, store, mediaServer, {
              folderPath: prepared.folderPath,
              mediaMode,
              prepared: { folderPath: prepared.folderPath, targets: [target] },
              signal: handle.signal,
              onProgress: (p) => {
                handle.update({
                  proc: p.proc,
                  msg: p.msg,
                  session_count: p.sessionsTotal,
                  sessions_done: p.sessionsDone,
                  message_count: p.messagesTotal,
                  added_messages: p.addedMessages,
                  speed_bps: p.speedBps,
                  eta_ms: p.etaMs,
                });
              },
            });
            const acc = singleResult.accounts[0];
            if (acc) {
              const mediaDesc =
                acc.media_files_copied > 0
                  ? `，复制 ${acc.media_files_copied.toLocaleString()} 个媒体文件`
                  : acc.media_mode === "reference"
                  ? "，已原地挂载媒体"
                  : "";
              const summaryText = `已从微备份目录迁移 ${acc.nickname} (${acc.wxid})：共 ${acc.sessions_count.toLocaleString()} 会话、新增 ${acc.added_messages.toLocaleString()} 条消息${mediaDesc}`;
              handle.complete(
                {
                  session_count: acc.sessions_count,
                  sessions_done: acc.sessions_count,
                  message_count: acc.messages_count,
                  added_messages: acc.added_messages,
                  msg: "微备份数据迁移完成",
                },
                {
                  title: `微备份迁移完成 · ${acc.nickname}`,
                  message: summaryText,
                }
              );
            } else {
              handle.complete({ msg: "微备份数据迁移完成" });
            }
          } catch (err) {
            const isAbort = err instanceof Error && err.name === "AbortError";
            if (!isAbort) {
              handle.fail(
                publicErrorMessage(err, "微备份数据迁移失败"),
                `微备份迁移失败 · ${target.nickname || target.wxid}`
              );
            } else {
              handle.release();
            }
          }
        }
      })().finally(slot.release);
      slot.handOff();

      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        started: true,
        async: true,
        folder_path: prepared.folderPath,
        media_mode: mediaMode,
        targets: prepared.targets.map((t) => ({
          wxid: targetDestBySource.get(t.wxid) ?? t.wxid,
          nickname: t.nickname,
          messages_count: t.messages_count,
        })),
      });
    },
  };
}
