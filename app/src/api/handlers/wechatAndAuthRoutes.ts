import { resolveDeviceNameInfo } from "../../config.js";
import { API_CODE } from "../../constants.js";
import { sendProblem } from "../../errors/appError.js";
import { appLogStore } from "../../logger.js";
import { BridgeUnavailableError } from "../../transport/httpBridgeDriver.js";
import { BridgeRateLimitError } from "../../transport/resilientHttpClient.js";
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

  return {
    "/api/wx/list": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      await sessionManager.syncAccountsWithDriver({
        force: q.refresh === "1",
      });
      const users = store.listUsers().map((u) => toLocalAccountDto(u));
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
          ...(snap.account ? { account: snap.account } : {}),
        });
      } catch (err) {
        if (err instanceof BridgeUnavailableError) {
          return reply.send({
            code: API_CODE.BRIDGE_UNAVAILABLE,
            msg: err.message,
            bridge_configured: false,
            device_name: effectiveDeviceName,
            state: "error",
          });
        }
        if (err instanceof BridgeRateLimitError) {
          return reply.send({
            code: API_CODE.BAD_PARAMS,
            msg: err.message,
            device_name: effectiveDeviceName,
            rate_limited: true,
            retry_after_sec: err.retryAfterSec,
            next_refresh_at: err.cooldownUntil,
            state: "error",
          });
        }
        return reply.send({
          code: API_CODE.BAD_PARAMS,
          msg: err instanceof Error ? err.message : "发起扫码登录失败",
          device_name: effectiveDeviceName,
          state: "error",
        });
      }
    },

    "/api/wx/status": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const sessionId = (q.session_id || q.cid || "").trim();
      if (!sessionId) {
        return reply.send({ code: API_CODE.BAD_PARAMS, msg: "缺少登录会话标识 session_id" });
      }
      try {
        const snap = await sessionManager.pollQrLogin(sessionId);
        return reply.send({
          code: API_CODE.OK,
          msg: snap.message,
          session_id: snap.sessionId,
          device_name: snap.deviceName || "",
          state: snap.state,
          ...(snap.qrChanged ? { qr: snap.qrData } : {}),
          expires_at: snap.expiresAt,
          next_refresh_at: snap.nextRefreshAt,
          account: snap.account,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "查询登录状态失败";
        return reply.send({
          code:
            err instanceof BridgeUnavailableError
              ? API_CODE.BRIDGE_UNAVAILABLE
              : API_CODE.BAD_PARAMS,
          msg,
          session_missing: msg.includes("登录会话不存在"),
          state: "error",
        });
      }
    },

    "/api/wx/captcha/status": async (_req, reply) => {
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
      const body = readBodyObject(req);
      const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : undefined;
      await sessionManager.stopCaptcha(sessionId);
      return reply.send({ code: API_CODE.OK, msg: "ok" });
    },

    "/api/wx/logout": async (req, reply) => {
      const body = readBodyObject(req);
      const w = extractWxidFromBodyOrQuery(req, body).trim();
      if (!w) {
        return reply.send({ code: API_CODE.BAD_PARAMS, msg: "缺少账号标识" });
      }
      if (!auth.ensureAccess(req, reply, w)) return;
      const isParsing = backupCoordinator.isAccountParsingOrFinalizing(w);
      if (isParsing && !body.force) {
        return reply.code(409).send({
          code: API_CODE.BAD_PARAMS,
          msg: "当前账号正在解密整理已上传的聊天记录，登出将导致已传数据作废，请等待整理完成后再操作",
          blocked: true,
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
        return reply.send({ code: API_CODE.BAD_PARAMS, msg: "账号不存在" });
      }
      auth.revokeUnlockCookie(req, reply, w);
      const users = store.listUsers().map((u) => toLocalAccountDto(u));
      return reply.send({ code: API_CODE.OK, msg: "ok", users });
    },

    "/api/wx/disconnect": async (req, reply) => {
      const body = readBodyObject(req);
      const w = extractWxidFromBodyOrQuery(req, body).trim();
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      if (!w) {
        return reply.send({ code: API_CODE.BAD_PARAMS, msg: "缺少账号标识" });
      }
      if (!auth.ensureAccess(req, reply, w)) return;
      const ok = sessionManager.markDisconnected(w, reason);
      if (!ok) {
        return reply.send({ code: API_CODE.BAD_PARAMS, msg: "账号不存在" });
      }
      return reply.send({ code: API_CODE.OK, msg: "ok" });
    },

    "/api/wx/del": async (req, reply) => {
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
        if (!store.verifyPassword(w, password)) {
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
      store.deleteBackup(w);
      store.clearAccountStars(w);
      store.deletePassword(w);
      store.deleteUser(w);
      sessionManager.markAccountDeleted(w);
      auth.revokeUnlockCookie(req, reply, w);
      await sessionManager.deleteRemoteAccount(w).catch((err) => {
        appLogStore.warn(
          "app",
          `通知协议端清理账号 ${w} 失败，本地账号与备份已移除`,
          err instanceof Error ? err.message : undefined
        );
      });
      store.clearAccountAliases(w);
      appLogStore.info("app", `已彻底删除账号 ${w} 及全部本地备份数据`);
      return reply.send({ code: API_CODE.OK, msg: "ok", scope: "all" });
    },

    ...createBackupAndArchiveRoutes(ctx),
    ...createPasswordAuthRoutes(ctx),
  };
}
