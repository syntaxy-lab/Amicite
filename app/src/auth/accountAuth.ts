import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { readAdminPasswordEnv } from "../core/config.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import { sendProblem } from "../errors/appError.js";
import type { AppEventPayload } from "../events/eventBus.js";

const COOKIE_NAME = "amicite_session";
export const ADMIN_SCOPE_KEY = "__admin__";
const SESSION_TTL_SEC = 24 * 3600;
const RATE_WINDOW_MS = 60_000;
const MAX_FAILURES_IN_WINDOW = 5;
const ACCOUNT_RATE_WINDOW_MS = 5 * 60_000;
const MAX_ACCOUNT_FAILURES_IN_WINDOW = 15;

const MAX_TRACKED_FAILURE_KEYS = 4096;

interface SessionPayload {
  v: 1;
  unlocked: Record<string, number>;
}

const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseCookies(header: string | undefined): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key || RESERVED_OBJECT_KEYS.has(key)) continue;
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export class AccountAuthManager {
  private readonly secret: string;
  private readonly store: SqliteStore;
  private readonly configuredAdminPassword: string;
  private readonly failures = new Map<string, number[]>();

  constructor(store: SqliteStore, adminPassword?: string) {
    this.store = store;
    this.secret = store.getCookieSecret();
    this.configuredAdminPassword = (adminPassword ?? "").trim();
  }

  private getEffectiveAdminPassword(): string {
    return this.configuredAdminPassword || readAdminPasswordEnv();
  }

  hasAdminPassword(): boolean {
    return this.getEffectiveAdminPassword().length > 0;
  }

  verifyAdminPassword(candidate: string): boolean {
    const adminPwd = this.getEffectiveAdminPassword();
    if (!adminPwd || !candidate) return false;
    const a = crypto.createHash("sha256").update(candidate, "utf8").digest();
    const b = crypto.createHash("sha256").update(adminPwd, "utf8").digest();
    return crypto.timingSafeEqual(a, b);
  }

  private sign(encodedPayload: string): string {
    return crypto
      .createHmac("sha256", this.secret)
      .update(encodedPayload)
      .digest("base64url");
  }

  private verifyToken(token: string): SessionPayload | null {
    const dot = token.indexOf(".");
    if (dot <= 0) return null;
    const payloadB64 = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = this.sign(payloadB64);

    const a = Buffer.from(sig, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    try {
      const json = Buffer.from(payloadB64, "base64url").toString("utf8");
      const parsed = JSON.parse(json) as Partial<SessionPayload>;
      if (parsed.v !== 1 || !parsed.unlocked || typeof parsed.unlocked !== "object") {
        return null;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const validMap = Object.create(null) as Record<string, number>;
      for (const [wxid, exp] of Object.entries(parsed.unlocked)) {
        if (
          !RESERVED_OBJECT_KEYS.has(wxid) &&
          typeof exp === "number" &&
          Number.isFinite(exp) &&
          exp > nowSec
        ) {
          validMap[wxid] = exp;
        }
      }
      return { v: 1, unlocked: validMap };
    } catch {
      return null;
    }
  }

  private encodeSession(payload: SessionPayload): string {
    const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = this.sign(b64);
    return `${b64}.${sig}`;
  }

  getUnlockedMapFromCookieHeader(cookieHeader: string | undefined): Record<string, number> {
    const cookies = parseCookies(cookieHeader);
    const raw = cookies[COOKIE_NAME];
    if (!raw) return Object.create(null) as Record<string, number>;
    return this.verifyToken(raw)?.unlocked ?? (Object.create(null) as Record<string, number>);
  }

  hasValidSessionCookie(cookieHeader: string | undefined): boolean {
    const cookies = parseCookies(cookieHeader);
    const raw = cookies[COOKIE_NAME];
    if (!raw) return false;
    return this.verifyToken(raw) !== null;
  }

  getUnlockedMap(req: FastifyRequest): Record<string, number> {
    return this.getUnlockedMapFromCookieHeader(req.headers.cookie);
  }

  isUnlockedInMap(unlockedMap: Record<string, number>, wxid: string): boolean {
    if (!wxid || RESERVED_OBJECT_KEYS.has(wxid)) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    if ((unlockedMap[ADMIN_SCOPE_KEY] ?? 0) > nowSec) return true;
    if (wxid === ADMIN_SCOPE_KEY) {
      return !this.hasAdminPassword();
    }
    if (!this.store.hasPassword(wxid)) return true;
    const exp = unlockedMap[wxid] ?? 0;
    return exp > nowSec;
  }

  isUnlocked(req: FastifyRequest, wxid: string): boolean {
    return this.isUnlockedInMap(this.getUnlockedMap(req), wxid);
  }

  grantUnlockCookie(
    req: FastifyRequest,
    reply: FastifyReply,
    wxid: string,
    extraScopes: string[] = []
  ): void {
    if (!wxid || RESERVED_OBJECT_KEYS.has(wxid)) return;
    const unlocked = this.getUnlockedMap(req);
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
    unlocked[wxid] = exp;
    for (const scope of extraScopes) {
      if (scope && !RESERVED_OBJECT_KEYS.has(scope)) {
        unlocked[scope] = exp;
      }
    }
    const token = this.encodeSession({ v: 1, unlocked });
    reply.header(
      "Set-Cookie",
      `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}`
    );
  }

  revokeUnlockCookie(req: FastifyRequest, reply: FastifyReply, wxid: string): void {
    const unlocked = this.getUnlockedMap(req);
    delete unlocked[wxid];
    const token = this.encodeSession({ v: 1, unlocked });
    reply.header(
      "Set-Cookie",
      `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}`
    );
  }

  private pruneFailureEntries(now: number): void {
    for (const [key, list] of this.failures.entries()) {
      const windowMs = key.startsWith("__acct__::") ? ACCOUNT_RATE_WINDOW_MS : RATE_WINDOW_MS;
      const active = list.filter((ts) => now - ts < windowMs);
      if (active.length === 0) {
        this.failures.delete(key);
      } else if (active.length !== list.length) {
        this.failures.set(key, active);
      }
    }
    while (this.failures.size >= MAX_TRACKED_FAILURE_KEYS) {
      const oldestKey = this.failures.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.failures.delete(oldestKey);
    }
  }

  checkRateLimit(ip: string, wxid: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const scopeKey = wxid || ADMIN_SCOPE_KEY;
    const ipKey = `${ip}::${scopeKey}`;
    const ipList = (this.failures.get(ipKey) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
    if (ipList.length > 0) this.failures.set(ipKey, ipList);
    else this.failures.delete(ipKey);
    if (ipList.length >= MAX_FAILURES_IN_WINDOW) {
      const oldest = ipList[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000));
      return { allowed: false, retryAfterSec };
    }

    const acctKey = `__acct__::${scopeKey}`;
    const acctList = (this.failures.get(acctKey) ?? []).filter(
      (ts) => now - ts < ACCOUNT_RATE_WINDOW_MS
    );
    if (acctList.length > 0) this.failures.set(acctKey, acctList);
    else this.failures.delete(acctKey);
    if (acctList.length >= MAX_ACCOUNT_FAILURES_IN_WINDOW) {
      const oldest = acctList[0] ?? now;
      const retryAfterSec = Math.max(
        1,
        Math.ceil((ACCOUNT_RATE_WINDOW_MS - (now - oldest)) / 1000)
      );
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(ip: string, wxid: string): void {
    const now = Date.now();
    const scopeKey = wxid || ADMIN_SCOPE_KEY;
    if (this.failures.size >= MAX_TRACKED_FAILURE_KEYS) {
      this.pruneFailureEntries(now);
    }
    const ipKey = `${ip}::${scopeKey}`;
    const ipList = (this.failures.get(ipKey) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
    ipList.push(now);
    this.failures.set(ipKey, ipList);

    const acctKey = `__acct__::${scopeKey}`;
    const acctList = (this.failures.get(acctKey) ?? []).filter(
      (ts) => now - ts < ACCOUNT_RATE_WINDOW_MS
    );
    acctList.push(now);
    this.failures.set(acctKey, acctList);
  }

  clearFailures(ip: string, wxid: string): void {
    const scopeKey = wxid || ADMIN_SCOPE_KEY;
    this.failures.delete(`${ip}::${scopeKey}`);
    this.failures.delete(`__acct__::${scopeKey}`);
  }

  private evaluateAdminAccess(
    unlockedMap: Record<string, number>
  ): { allowed: boolean; missingWxid?: string } {
    const nowSec = Math.floor(Date.now() / 1000);
    if ((unlockedMap[ADMIN_SCOPE_KEY] ?? 0) > nowSec) {
      return { allowed: true };
    }
    const lockedUsers = this.store.listUsers().filter((u) => this.store.hasPassword(u.wxid));
    if (this.hasAdminPassword()) {
      if (lockedUsers.length > 0 && lockedUsers.every((u) => (unlockedMap[u.wxid] ?? 0) > nowSec)) {
        return { allowed: true };
      }
      const firstMissing = lockedUsers.find((u) => (unlockedMap[u.wxid] ?? 0) <= nowSec);
      return {
        allowed: false,
        missingWxid: firstMissing?.wxid ?? ADMIN_SCOPE_KEY,
      };
    }
    if (lockedUsers.length === 0) {
      return { allowed: true };
    }
    // P0-02 fix: require ALL password-protected accounts to be unlocked when no dedicated WX_ADMIN_PASSWORD is set
    const firstLockedMissing = lockedUsers.find((u) => (unlockedMap[u.wxid] ?? 0) <= nowSec);
    if (!firstLockedMissing) {
      return { allowed: true };
    }
    return { allowed: false, missingWxid: firstLockedMissing.wxid };
  }

  hasAdminAccess(req: FastifyRequest): boolean {
    return this.evaluateAdminAccess(this.getUnlockedMap(req)).allowed;
  }

  hasAdminAccessFromCookieHeader(cookieHeader: string | undefined): boolean {
    return this.evaluateAdminAccess(this.getUnlockedMapFromCookieHeader(cookieHeader)).allowed;
  }

  /**
   * Filter SSE broadcast events per connection cookie so locked account activity, messages,
   * and system notices are never leaked to unauthorized clients.
   */
  canReceiveEvent(cookieHeader: string | undefined, evt: AppEventPayload): boolean {
    const unlockedMap = this.getUnlockedMapFromCookieHeader(cookieHeader);
    if (evt.type === "notice") {
      return this.evaluateAdminAccess(unlockedMap).allowed;
    }
    const targetWxid = "wxid" in evt && typeof evt.wxid === "string" ? evt.wxid.trim() : "";
    if (targetWxid) {
      return this.isUnlockedInMap(unlockedMap, targetWxid);
    }
    return this.evaluateAdminAccess(unlockedMap).allowed;
  }

  ensureAccess(req: FastifyRequest, reply: FastifyReply, wxid: string): boolean {
    if (!wxid) return true;
    if (this.isUnlocked(req, wxid)) return true;
    void sendProblem(reply, {
      status: 401,
      title: "账号访问受限",
      detail:
        wxid === ADMIN_SCOPE_KEY
          ? "系统已开启管理员访问口令保护，请先完成验证"
          : "账号已开启访问密码保护，请先解锁",
      errorCode:
        wxid === ADMIN_SCOPE_KEY ? "ADMIN_PASSWORD_REQUIRED" : "ACCOUNT_PASSWORD_REQUIRED",
      legacyCode: 401,
      extra: {
        need_pwd: true,
        wxid,
      },
    });
    return false;
  }

  /** 配置独立管理口令后，破坏性操作不再接受账号解锁作为替代。 */
  ensureDestructiveAccess(req: FastifyRequest, reply: FastifyReply): boolean {
    return this.hasAdminPassword()
      ? this.ensureAccess(req, reply, ADMIN_SCOPE_KEY)
      : this.ensureAdminAccess(req, reply);
  }

  /**
   * 系统级高敏管理路由门禁：
   * - 若配置了 WX_ADMIN_PASSWORD，要求已通过管理员口令验证（或已解锁全部受保护账号）；
   * - 若未配置独立管理员口令且存在设密账号，必须已解锁**全部**受保护账号，阻断单账号越权接管宿主机目录与全局设置。
   */
  ensureAdminAccess(req: FastifyRequest, reply: FastifyReply): boolean {
    const check = this.evaluateAdminAccess(this.getUnlockedMap(req));
    if (check.allowed) return true;
    return this.ensureAccess(req, reply, check.missingWxid ?? ADMIN_SCOPE_KEY);
  }
}
