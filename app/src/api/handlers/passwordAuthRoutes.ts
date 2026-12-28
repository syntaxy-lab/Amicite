import { ADMIN_SCOPE_KEY } from "../../auth/accountAuth.js";
import { ArchiveAccountLockedError } from "../../backup/archiveImportCoordinator.js";
import { OldPasswordError } from "../../db/types.js";
import { sendProblem } from "../../errors/appError.js";
import {
  API_CODE,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from "../../shared/constants.js";
import {
  extractAccountWxid,
  extractWxidFromBodyOrQuery,
  readBodyObject,
  type RouteContext,
  type RouteHandler,
} from "./shared.js";

export { ArchiveAccountLockedError as AccountLockedError };

export function extractStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter((s) => s.length > 0);
}

export function createPasswordAuthRoutes(ctx: RouteContext): Record<string, RouteHandler> {
  const { store, auth } = ctx;

  const handlePassword: RouteHandler = async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const body = req.method === "POST" ? readBodyObject(req) : {};
    const w = (
      req.method === "POST"
        ? extractWxidFromBodyOrQuery(req, body)
        : extractAccountWxid(req)
    ).trim();
    const pathname = req.url.split("?")[0];

    const action =
      typeof body.action === "string"
        ? body.action
        : pathname === "/api/pwd/valid" || q.pwd !== undefined || typeof body.pwd === "string"
        ? "valid"
        : typeof body.pwd2 === "string" || q.pwd2 !== undefined
        ? "set"
        : "have";

    const checkHasPwd = (target: string) =>
      target === ADMIN_SCOPE_KEY ? auth.hasAdminPassword() : store.hasPassword(target);

    if (req.method === "GET") {
      if (
        action !== "have" ||
        q.pwd !== undefined ||
        q.pwd1 !== undefined ||
        q.pwd2 !== undefined
      ) {
        return sendProblem(reply, {
          status: 405,
          title: "请求方法不支持",
          detail: "请使用 POST 请求在请求体中提交密码，禁止通过 URL 参数传递明文密码",
          errorCode: "METHOD_NOT_ALLOWED",
          legacyCode: 405,
        });
      }
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        time: 0,
        isok: checkHasPwd(w),
      });
    }

    if (action === "have") {
      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        time: 0,
        isok: checkHasPwd(w),
      });
    }

    if (action === "valid") {
      const pwd = typeof body.pwd === "string" ? body.pwd : q.pwd ?? "";
      const rateScope = w || ADMIN_SCOPE_KEY;
      const limit = auth.checkRateLimit(req.ip, rateScope);
      if (!limit.allowed) {
        reply.header("Retry-After", String(limit.retryAfterSec));
        return sendProblem(reply, {
          status: 429,
          title: "密码尝试过于频繁",
          detail: `尝试过于频繁，请 ${limit.retryAfterSec} 秒后再试`,
          errorCode: "RATE_LIMIT_EXCEEDED",
          legacyCode: 429,
          extra: { time: 0, isok: false },
        });
      }

      if (w === ADMIN_SCOPE_KEY || (!w && auth.hasAdminPassword())) {
        const adminOk = auth.verifyAdminPassword(pwd);
        if (adminOk) {
          auth.clearFailures(req.ip, rateScope);
          auth.grantUnlockCookie(req, reply, ADMIN_SCOPE_KEY);
        } else {
          auth.recordFailure(req.ip, rateScope);
        }
        return reply.send({ code: API_CODE.OK, msg: "ok", time: 0, isok: adminOk });
      }

      const ok = await store.verifyPasswordAsync(w, pwd);
      const adminAlsoMatched =
        !ok && store.hasPassword(w) && auth.hasAdminPassword() && auth.verifyAdminPassword(pwd);
      if (ok || adminAlsoMatched) {
        auth.clearFailures(req.ip, rateScope);
        if (adminAlsoMatched) {
          auth.grantUnlockCookie(req, reply, ADMIN_SCOPE_KEY, w ? [w] : []);
        } else if (w) {
          auth.grantUnlockCookie(req, reply, w);
        }
      } else {
        auth.recordFailure(req.ip, rateScope);
      }
      return reply.send({ code: API_CODE.OK, msg: "ok", time: 0, isok: ok || adminAlsoMatched });
    }

    if (action !== "set") {
      return sendProblem(reply, {
        status: 400,
        title: "不支持的密码操作",
        detail: "密码操作类型仅支持 have、valid 或 set",
        errorCode: "INVALID_PASSWORD_ACTION",
        legacyCode: API_CODE.BAD_PARAMS,
        extra: { time: 0, isok: false },
      });
    }

    const hasNewPwdParam = typeof body.pwd2 === "string" || typeof q.pwd2 === "string";
    if (!hasNewPwdParam) {
      return sendProblem(reply, {
        status: 400,
        title: "缺少新密码参数",
        detail: "修改密码时必须显式传入新密码字段 pwd2（传空字符串可关闭密码保护）",
        errorCode: "MISSING_NEW_PASSWORD",
        legacyCode: API_CODE.BAD_PARAMS,
        extra: { time: 0, isok: false },
      });
    }
    const oldPwd = typeof body.pwd1 === "string" ? body.pwd1 : q.pwd1 ?? "";
    const newPwd = typeof body.pwd2 === "string" ? body.pwd2 : q.pwd2 ?? "";
    if (!w || w === ADMIN_SCOPE_KEY) {
      return sendProblem(reply, {
        status: 400,
        title: "请求参数错误",
        detail: "缺少有效的微信号账号标识",
        errorCode: "MISSING_ACCOUNT_ID",
        legacyCode: API_CODE.BAD_PARAMS,
        extra: { time: 0, isok: false },
      });
    }
    if (
      newPwd !== "" &&
      (newPwd.length < PASSWORD_MIN_LENGTH || newPwd.length > PASSWORD_MAX_LENGTH)
    ) {
      return sendProblem(reply, {
        status: 400,
        title: "密码长度不合规范",
        detail: `访问密码长度需为 ${PASSWORD_MIN_LENGTH} 至 ${PASSWORD_MAX_LENGTH} 位字符`,
        errorCode: "INVALID_PASSWORD_LENGTH",
        legacyCode: API_CODE.BAD_PARAMS,
        extra: { time: 0, isok: false },
      });
    }
    const hadPassword = store.hasPassword(w);
    if (!hadPassword && !auth.ensureAdminAccess(req, reply)) return;
    if (!store.getUser(w)) {
      return sendProblem(reply, {
        status: 404, title: "账号不存在", detail: "请先接入账号",
        errorCode: "ACCOUNT_NOT_FOUND", legacyCode: API_CODE.BAD_PARAMS,
      });
    }
    if (hadPassword) {
      const limit = auth.checkRateLimit(req.ip, w);
      if (!limit.allowed) {
        reply.header("Retry-After", String(limit.retryAfterSec));
        return sendProblem(reply, {
          status: 429,
          title: "密码尝试过于频繁",
          detail: `尝试过于频繁，请 ${limit.retryAfterSec} 秒后再试`,
          errorCode: "RATE_LIMIT_EXCEEDED",
          legacyCode: 429,
          extra: { time: 0, isok: false },
        });
      }
    }
    try {
      await store.setPasswordAsync(w, oldPwd, newPwd);
      auth.clearFailures(req.ip, w);
      if (newPwd === "") auth.revokeUnlockCookie(req, reply, w);
      else auth.grantUnlockCookie(req, reply, w);
      return reply.send({ code: API_CODE.OK, msg: "ok", time: 0, isok: true });
    } catch (err) {
      if (err instanceof OldPasswordError) {
        auth.recordFailure(req.ip, w);
        return reply.send({ code: API_CODE.OK, msg: "ok", time: 0, isok: false });
      }
      throw err;
    }
  };

  return {
    "/api/pwd": handlePassword,
    "/api/pwd/valid": handlePassword,
  };
}
