import { resolveDeviceNameInfo } from "../../core/config.js";
import { appLogStore } from "../../core/logger.js";
import { publicErrorMessage, sendProblem } from "../../errors/appError.js";
import { LoginSessionMissingError } from "../../session/accountSessionManager.js";
import { API_CODE } from "../../shared/constants.js";
import { BridgeRateLimitError, BridgeUnavailableError } from "../../transport/resilientHttpClient.js";
import { createBackupAndArchiveRoutes } from "./backupAndArchiveRoutes.js";
import { createPasswordAuthRoutes } from "./passwordAuthRoutes.js";
import {
  extractWxidFromBodyOrQuery,
  readBodyObject,
  type RouteContext,
  type RouteHandler,
} from "./shared.js";

export function createWechatAndAuthRoutes(ctx: RouteContext): Record<string, RouteHandler> {
  const {
    cfg,
    store,
    auth,
    sessionManager,
    backupCoordinator,
    restoreCoordinator,
    toLocalAccountDto,
  } = ctx;

  const refreshIntervalMs = 5000;
  let nextRefreshAt = 0;
  let refreshPending: Promise<unknown> | undefined;

  return {
    "/api/wx/list": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const forceRefresh = q.refresh === "1";
      if (forceRefresh) {
        if (!auth.ensureAdminAccess(req, reply)) return;
        if (!sessionManager.hasPendingRemoteMutations()) {
          if (!refreshPending && Date.now() >= nextRefreshAt) {
            store.syncOrphanAccountDbs({ minIntervalMs: refreshIntervalMs });
            refreshPending = sessionManager.syncAccountsWithDriver({ force: true }).finally(() => {
              nextRefreshAt = Date.now() + refreshIntervalMs;
              refreshPending = undefined;
            });
          }
          await refreshPending;
        }
      } else {
        store.syncOrphanAccountDbs({ minIntervalMs: 30_000 });
        await sessionManager.syncAccountsWithDriver();
      }
      const users = store.listUsers().map((u) => toLocalAccountDto(u, req));
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        bridge_configured: sessionManager.isDriverConfigured(),
        users,
      });
    },

    "/api/wx/login": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const body = readBodyObject(req);
      const wxidHint = (
        typeof body.wxid === "string" ? body.wxid : q.w ?? q.wxid ?? ""
      ).trim();
      if (wxidHint) {
        if (!auth.ensureAccess(req, reply, wxidHint)) return;
      } else if (!auth.ensureAdminAccess(req, reply)) {
        return;
      }
      const explicitDeviceName = (
        typeof body.device_name === "string"
          ? body.device_name
          : typeof body.deviceName === "string"
          ? body.deviceName
          : q.device_name ?? ""
      ).trim();
      const effectiveDeviceName =
        explicitDeviceName ||
        resolveDeviceNameInfo(cfg, () => store.getKV("device_name")).device_name;
      const isPrewarm = Boolean(body.prewarm) || q.prewarm === "1";
      if (isPrewarm) {
        const prewarming = sessionManager.prewarmQrLogin(
          effectiveDeviceName || undefined,
          wxidHint || undefined
        );
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          prewarming,
          device_name: effectiveDeviceName,
        });
      }
      const force = Boolean(body.force) || q.force === "1";
      try {
        const snap = await sessionManager.startQrLogin(
          wxidHint || undefined,
          effectiveDeviceName || undefined,
          { force }
        );
        return reply.send({
          code: API_CODE.OK,
          msg: snap.message,
          session_id: snap.sessionId,
          device_name: snap.deviceName || "",
          qr: snap.qrData,
          expires_at: snap.expiresAt,
          next_refresh_at: snap.nextRefreshAt,
          state: snap.state,
          ...(snap.pushLogin ? { push_login: true } : {}),
          ...(snap.account ? { account: snap.account } : {}),
        });
      } catch (err) {
        if (err instanceof BridgeUnavailableError) {
          return reply.send({
            code: API_CODE.BRIDGE_UNAVAILABLE,
            msg: "微信协议网关暂不可用，请稍后重试",
            bridge_configured: false,
            device_name: effectiveDeviceName,
            state: "error",
          });
        }
        if (err instanceof BridgeRateLimitError) {
          reply.header("Retry-After", String(err.retryAfterSec));
          return sendProblem(reply, {
            status: 429,
            title: "扫码请求过于频繁",
            detail: `扫码请求过于频繁，请等待 ${err.retryAfterSec} 秒后重试`,
            errorCode: "QR_RATE_LIMITED",
            legacyCode: API_CODE.BAD_PARAMS,
            extra: {
              device_name: effectiveDeviceName,
              rate_limited: true,
              retry_after_sec: err.retryAfterSec,
              next_refresh_at: err.cooldownUntil,
              state: "error",
            },
          });
        }
        return sendProblem(reply, {
          status: 502,
          title: "发起扫码登录失败",
          detail: publicErrorMessage(err, "发起扫码登录失败"),
          errorCode: "QR_LOGIN_FAILED",
          legacyCode: API_CODE.BAD_PARAMS,
          extra: {
            device_name: effectiveDeviceName,
            state: "error",
          },
        });
      }
    },

    "/api/wx/status": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const sessionId = (q.session_id || q.cid || "").trim();
      if (!sessionId) {
        return sendProblem(reply, {
          status: 400,
          title: "请求参数错误",
          detail: "缺少登录会话标识 session_id",
          errorCode: "MISSING_SESSION_ID",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      const targetHint = (q.w || q.wxid || "").trim();
      if (targetHint) {
        if (!auth.ensureAccess(req, reply, targetHint)) return;
      } else if (!auth.ensureAdminAccess(req, reply)) {
        return;
      }
      try {
        const snap = await sessionManager.pollQrLogin(sessionId);
        return reply.send({
          code: API_CODE.OK,
          msg: snap.message,
          session_id: snap.sessionId,
          device_name: snap.deviceName || "",
          state: snap.state,
          ...(snap.pushLogin ? { push_login: true } : {}),
          ...(snap.qrChanged ? { qr: snap.qrData } : {}),
          expires_at: snap.expiresAt,
          next_refresh_at: snap.nextRefreshAt,
          account: snap.account,
          account_online: snap.accountOnline,
        });
      } catch (err) {
        const isSessionMissing = err instanceof LoginSessionMissingError;
        return sendProblem(reply, {
          status:
            err instanceof BridgeUnavailableError
              ? 503
              : isSessionMissing
              ? 404
              : 400,
          title: "查询登录状态失败",
          detail: isSessionMissing ? err.message : publicErrorMessage(err, "查询登录状态失败"),
          errorCode: isSessionMissing ? "LOGIN_SESSION_NOT_FOUND" : "QR_POLL_FAILED",
          legacyCode:
            err instanceof BridgeUnavailableError
              ? API_CODE.BRIDGE_UNAVAILABLE
              : API_CODE.BAD_PARAMS,
          extra: {
            session_missing: isSessionMissing,
            state: "error",
          },
        });
      }
    },

    "/api/wx/captcha/status": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      try {
        const st = await sessionManager.getCaptchaStatus();
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          available: st.available,
          running: st.running,
          viewer_ws: st.viewerWsPath,
        });
      } catch {
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          available: false,
          running: false,
          viewer_ws: "/api/wx/captcha/ws",
        });
      }
    },

    "/api/wx/captcha/stop": async (req, reply) => {
      if (!auth.ensureAdminAccess(req, reply)) return;
      const body = readBodyObject(req);
      const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : undefined;
      await sessionManager.stopCaptcha(sessionId);
      return reply.send({ code: API_CODE.OK, msg: "ok" });
    },

    "/api/wx/logout": async (req, reply) => {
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
      const isParsing = backupCoordinator.isAccountParsingOrFinalizing(w);
      if (isParsing && !body.force) {
        return sendProblem(reply, {
          status: 409,
          title: "账号正在解析数据",
          detail: "当前账号正在解密整理已上传的聊天记录，登出将导致已传数据作废，请等待整理完成后再操作",
          errorCode: "LOGOUT_BLOCKED_BY_PARSING",
          legacyCode: API_CODE.BAD_PARAMS,
          extra: { blocked: true },
        });
      }
      const allowAbortRemote = Boolean(body.force) || !isParsing;
      if (backupCoordinator.getStatus(w).status === 1) {
        backupCoordinator.cancelBackup(w, { abortRemote: allowAbortRemote });
      } else if (allowAbortRemote) {
        backupCoordinator.abortRemoteIfAny(w);
      }
      if (restoreCoordinator.getStatus(w).restore_status === 1) {
        restoreCoordinator.cancelRestore(w);
      }
      const ok = await sessionManager.logout(w);
      if (!ok) {
        return sendProblem(reply, {
          status: 404,
          title: "账号不存在",
          detail: "账号不存在",
          errorCode: "ACCOUNT_NOT_FOUND",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      auth.revokeUnlockCookie(req, reply, w);
      const users = store.listUsers().map((u) => toLocalAccountDto(u, req));
      return reply.send({ code: API_CODE.OK, msg: "ok", users });
    },

    "/api/wx/disconnect": async (req, reply) => {
      const body = readBodyObject(req);
      const w = extractWxidFromBodyOrQuery(req, body).trim();
      const reason = typeof body.reason === "string" ? body.reason : undefined;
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
      const ok = sessionManager.markDisconnected(w, reason);
      if (!ok) {
        return sendProblem(reply, {
          status: 404,
          title: "账号不存在",
          detail: "账号不存在",
          errorCode: "ACCOUNT_NOT_FOUND",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      return reply.send({ code: API_CODE.OK, msg: "ok" });
    },

    "/api/wx/del": async (req, reply) => {
      if (!auth.ensureDestructiveAccess(req, reply)) return;
      const q = req.query as Record<string, string | undefined>;
      const body = readBodyObject(req);
      const w = extractWxidFromBodyOrQuery(req, body).trim();

      if (!w) {
        return sendProblem(reply, {
          status: 400,
          title: "请求参数错误",
          detail: "参数错误：缺少账号标识",
          errorCode: "MISSING_ACCOUNT_ID",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }

      const rawScope =
        typeof body.scope === "string"
          ? body.scope
          : typeof q.scope === "string"
          ? q.scope
          : undefined;
      const rawOnlyUser = body.only_user !== undefined ? body.only_user : q.only_user;
      const scope: "all" | "index" =
        rawScope === "index" ||
        rawOnlyUser === "1" ||
        rawOnlyUser === 1 ||
        rawOnlyUser === true
          ? "index"
          : "all";

      const localUser = store.getUser(w);

      const confirmWxid = (
        typeof body.confirm_wxid === "string"
          ? body.confirm_wxid
          : typeof q.confirm_wxid === "string"
          ? q.confirm_wxid
          : ""
      ).trim();
      const validIds = new Set<string>([w]);
      if (localUser?.alias?.trim()) {
        validIds.add(localUser.alias.trim());
      }
      if (!confirmWxid || !validIds.has(confirmWxid)) {
        return sendProblem(reply, {
          status: 400,
          title: "确认信息不匹配",
          detail: "输入的微信号或账号 ID 与当前账号不匹配",
          errorCode: "ACCOUNT_CONFIRM_MISMATCH",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }

      if (store.hasPassword(w)) {
        const password = typeof body.password === "string" ? body.password : "";
        const limit = auth.checkRateLimit(req.ip, w);
        if (!limit.allowed) {
          reply.header("Retry-After", String(limit.retryAfterSec));
          return sendProblem(reply, {
            status: 429,
            title: "密码尝试过于频繁",
            detail: `尝试过于频繁，请 ${limit.retryAfterSec} 秒后再试`,
            errorCode: "RATE_LIMIT_EXCEEDED",
            legacyCode: 429,
          });
        }
        if (!password) {
          return sendProblem(reply, {
            status: 400,
            title: "缺少访问密码",
            detail: "该账号已开启访问密码保护，请输入密码确认",
            errorCode: "PASSWORD_REQUIRED",
            legacyCode: 400,
          });
        }
        if (!(await store.verifyPasswordAsync(w, password))) {
          auth.recordFailure(req.ip, w);
          return sendProblem(reply, {
            status: 403,
            title: "访问密码校验失败",
            detail: "访问密码错误，无法执行删除",
            errorCode: "PASSWORD_INCORRECT",
            legacyCode: 403,
          });
        }
        auth.clearFailures(req.ip, w);
      }

      if (store.accountDbBusy(w)) {
        return reply.code(409).send({ code: 409, msg: "账号数据库使用中，请稍后再试" });
      }
      if (scope === "index") {
        backupCoordinator.clearState(w);
        backupCoordinator.suppressAutoIngest(w);
        restoreCoordinator.clearState(w);
        store.deleteBackup(w);
        store.clearAccountStars(w);
        store.updateAccountBackupStats(w, 0, 0);
        sessionManager.emitAccountChanged(w, "index_cleared", localUser?.status ?? 0);
        appLogStore.info("app", `已清理账号 ${w} 的本地聊天索引库（保留账号）`);
        return reply.send({ code: API_CODE.OK, msg: "ok", scope: "index" });
      }

      backupCoordinator.clearState(w);
      restoreCoordinator.clearState(w);
      sessionManager.markAccountDeleted(w);
      store.deleteBackup(w);
      store.clearAccountStars(w);
      store.deletePassword(w);
      store.deleteUser(w);
      auth.revokeUnlockCookie(req, reply, w);
      sessionManager.enqueueRemoteAccountDelete(w, () => {
        store.clearAccountAliases(w);
      });
      appLogStore.info("app", `已彻底删除账号 ${w} 及全部本地备份数据`);
      return reply.send({ code: API_CODE.OK, msg: "ok", scope: "all" });
    },

    ...createBackupAndArchiveRoutes(ctx),
    ...createPasswordAuthRoutes(ctx),
  };
}
