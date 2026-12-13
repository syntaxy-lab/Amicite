import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { SqliteStore } from "../db/sqliteStore.js";
import { sendProblem } from "../errors/appError.js";

const COOKIE_NAME = "amicite_session";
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
  private readonly failures = new Map<string, number[]>();

  constructor(store: SqliteStore) {
    this.store = store;
    this.secret = store.getCookieSecret();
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

  getUnlockedMap(req: FastifyRequest): Record<string, number> {
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[COOKIE_NAME];
    if (!raw) return Object.create(null) as Record<string, number>;
    return this.verifyToken(raw)?.unlocked ?? (Object.create(null) as Record<string, number>);
  }

  isUnlocked(req: FastifyRequest, wxid: string): boolean {
    if (!wxid || RESERVED_OBJECT_KEYS.has(wxid)) return true;
    if (!this.store.hasPassword(wxid)) return true;
    const map = this.getUnlockedMap(req);
    const exp = map[wxid] ?? 0;
    return exp > Math.floor(Date.now() / 1000);
  }

  grantUnlockCookie(req: FastifyRequest, reply: FastifyReply, wxid: string): void {
    if (!wxid || RESERVED_OBJECT_KEYS.has(wxid)) return;
    const unlocked = this.getUnlockedMap(req);
    unlocked[wxid] = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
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
    const ipKey = `${ip}::${wxid}`;
    const ipList = (this.failures.get(ipKey) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
    if (ipList.length > 0) this.failures.set(ipKey, ipList);
    else this.failures.delete(ipKey);
    if (ipList.length >= MAX_FAILURES_IN_WINDOW) {
      const oldest = ipList[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000));
      return { allowed: false, retryAfterSec };
    }

    const acctKey = `__acct__::${wxid}`;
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
    if (this.failures.size >= MAX_TRACKED_FAILURE_KEYS) {
      this.pruneFailureEntries(now);
    }
    const ipKey = `${ip}::${wxid}`;
    const ipList = (this.failures.get(ipKey) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
    ipList.push(now);
    this.failures.set(ipKey, ipList);

    const acctKey = `__acct__::${wxid}`;
    const acctList = (this.failures.get(acctKey) ?? []).filter(
      (ts) => now - ts < ACCOUNT_RATE_WINDOW_MS
    );
    acctList.push(now);
    this.failures.set(acctKey, acctList);
  }

  clearFailures(ip: string, wxid: string): void {
    this.failures.delete(`${ip}::${wxid}`);
    this.failures.delete(`__acct__::${wxid}`);
  }

  ensureAccess(req: FastifyRequest, reply: FastifyReply, wxid: string): boolean {
    if (!wxid) return true;
    if (this.isUnlocked(req, wxid)) return true;
    void sendProblem(reply, {
      status: 401,
      title: "账号访问受限",
      detail: "账号已开启访问密码保护，请先解锁",
      errorCode: "ACCOUNT_PASSWORD_REQUIRED",
      legacyCode: 401,
      extra: {
        need_pwd: true,
        wxid,
      },
    });
    return false;
  }

  /**
   * 系统级高敏管理路由门禁：若系统内存在已设密账号，要求当前会话至少已解锁任一受保护账号。
   */
  ensureAdminAccess(req: FastifyRequest, reply: FastifyReply): boolean {
    const lockedUsers = this.store.listUsers().filter((u) => this.store.hasPassword(u.wxid));
    if (lockedUsers.length === 0) return true;
    if (lockedUsers.some((u) => this.isUnlocked(req, u.wxid))) return true;
    const firstLocked = lockedUsers[0];
    return firstLocked ? this.ensureAccess(req, reply, firstLocked.wxid) : true;
  }
}
