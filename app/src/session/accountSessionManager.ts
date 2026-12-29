import { appLogStore, loginLogId } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { AppEventBus } from "../events/eventBus.js";
import type { AccountConnState, LoginQrState } from "../shared/constants.js";
import { BridgeUnavailableError } from "../transport/resilientHttpClient.js";
import type { RemoteAccountDescriptor, WeChatTransportDriver } from "../transport/types.js";

const LOGIN_SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_LOGIN_SESSIONS = 64;
const MIN_QR_REFRESH_COOLDOWN_MS = 30_000;
const ACCOUNT_SYNC_THROTTLE_MS = 15_000;
const RAW_LIST_MAX_AGE_MS = 30_000;

export class LoginSessionMissingError extends Error {
  constructor() {
    super("登录会话不存在或已过期，请重新获取二维码");
  }
}

interface RawAccountList {
  requestedAt: number;
  users: RemoteAccountDescriptor[];
}

export interface LoginSessionSnapshot {
  sessionId: string;
  targetWxid?: string;
  deviceName?: string;
  state: LoginQrState;
  qrData: string;
  qrChanged?: boolean;
  accountOnline?: boolean;
  expiresAt: number;
  nextRefreshAt?: number;
  message: string;
  account?: {
    wxid: string;
    nickname: string;
    alias?: string;
    head: string;
  };
  createdAt: number;
  updatedAt: number;
}

/**
 * 账号连接与扫码生命周期状态机：
 * 负责新账号接入、掉线感知/标记、断线重登与安全退出，驱动事件总线实时通知前端。
 */
export class AccountSessionManager {
  private readonly store: SqliteStore;
  private readonly driver: WeChatTransportDriver;
  private readonly events: AppEventBus;
  private readonly loginSessions = new Map<string, LoginSessionSnapshot>();
  private readonly activeQrByTarget = new Map<string, string>();
  private readonly cooldownUntilByTarget = new Map<string, number>();
  private readonly inFlightQrByTarget = new Map<string, Promise<LoginSessionSnapshot>>();
  private readonly deletedWxids = new Set<string>();
  private readonly manualLoggedOutWxids = new Set<string>();
  private logoutEpoch = 0;
  private readonly connStates = new Map<
    string,
    { state: AccountConnState; reason?: string; checkedAt: number }
  >();
  private inFlightSync: Promise<RemoteAccountDescriptor[] | undefined> | null = null;
  private syncVersion = 0;
  private lastAccountSyncAt = 0;
  private lastRemoteAccounts: RemoteAccountDescriptor[] = [];
  private onRemoteAccounts?: (accounts: RemoteAccountDescriptor[]) => void;

  setRemoteAccountsObserver(observer: (accounts: RemoteAccountDescriptor[]) => void): void {
    this.onRemoteAccounts = observer;
  }

  constructor(store: SqliteStore, driver: WeChatTransportDriver, events: AppEventBus) {
    this.store = store;
    this.driver = driver;
    this.events = events;
    for (const u of this.store.listUsers()) {
      const manuallyLoggedOut = this.store.getKV(`manual_logout:${u.wxid}`) === "1";
      if (manuallyLoggedOut) {
        this.manualLoggedOutWxids.add(u.wxid);
        for (const aliasId of this.store.getRemoteAliasesForCanonical(u.wxid)) {
          if (aliasId) this.manualLoggedOutWxids.add(aliasId);
        }
        if (u.status !== 0) {
          try {
            this.store.setUserStatus(u.wxid, 0);
          } catch {
            // ignore disk-full SQLITE_FULL during startup reconciliation
          }
        }
      }
      this.connStates.set(u.wxid, {
        state: !manuallyLoggedOut && u.status ? "online" : "offline",
        checkedAt: 0,
      });
    }
  }

  private collectIdentityGroup(wxid: string): string[] {
    const clean = wxid.trim();
    if (!clean) return [];
    const ids = new Set<string>([clean]);
    try {
      const canonical = this.store.resolveCanonicalWxid(clean);
      if (canonical) {
        ids.add(canonical);
        for (const aliasId of this.store.getRemoteAliasesForCanonical(canonical)) {
          if (aliasId) ids.add(aliasId);
        }
      }
    } catch {
      // ignore lookup errors
    }
    return [...ids];
  }

  private isManuallyLoggedOut(wxid: string): boolean {
    const group = this.collectIdentityGroup(wxid);
    for (const id of group) {
      if (this.manualLoggedOutWxids.has(id)) return true;
    }
    for (const id of group) {
      try {
        if (this.store.getKV(`manual_logout:${id}`) === "1") {
          for (const g of group) this.manualLoggedOutWxids.add(g);
          return true;
        }
      } catch {
        // ignore kv read errors
      }
    }
    return false;
  }

  private setManuallyLoggedOut(wxid: string, loggedOut: boolean): void {
    const group = this.collectIdentityGroup(wxid);
    if (group.length === 0) return;
    for (const id of group) {
      if (loggedOut) {
        this.manualLoggedOutWxids.add(id);
      } else {
        this.manualLoggedOutWxids.delete(id);
      }
    }
    for (const id of group) {
      try {
        if (loggedOut) {
          this.store.setKV(`manual_logout:${id}`, "1");
        } else if (this.store.getKV(`manual_logout:${id}`)) {
          this.store.setKV(`manual_logout:${id}`, "");
        }
      } catch {
        appLogStore.warn("app", "持久化退出登录状态失败，已在内存层锁定离线状态");
      }
    }
  }

  getDriverName(): string {
    return this.driver.driverName;
  }

  isDriverConfigured(): boolean {
    return this.driver.isConfigured();
  }

  async isDriverAvailable(): Promise<boolean> {
    return this.driver.isAvailable();
  }

  async getCaptchaStatus() {
    if (!this.driver.getCaptchaStatus) {
      return { available: false, running: false, viewerWsPath: "/api/wx/captcha/ws" };
    }
    return this.driver.getCaptchaStatus();
  }

  async stopCaptcha(sessionId?: string, opts?: { aborted?: boolean }): Promise<void> {
    await this.driver.stopCaptcha?.(sessionId, opts);
  }

  private discardSession(id: string): void {
    this.clearActiveQrForSession(id);
    this.loginSessions.delete(id);
    this.driver.discardQrSession?.(id);
  }

  private pruneExpiredSessions(now = Date.now()): void {
    for (const [id, sess] of this.loginSessions) {
      if (now - sess.updatedAt > LOGIN_SESSION_TTL_MS && !this.polls.has(id)) {
        this.discardSession(id);
      }
    }
    while (this.loginSessions.size > MAX_LOGIN_SESSIONS) {
      const oldestKey = [...this.loginSessions.keys()].find((id) => !this.polls.has(id));
      if (!oldestKey) break;
      this.discardSession(oldestKey);
    }
  }

  private clearActiveQrForSession(sessionId: string): void {
    for (const [k, sid] of this.activeQrByTarget) {
      if (sid === sessionId) {
        this.activeQrByTarget.delete(k);
      }
    }
  }

  private clearQrSessionsForTarget(wxid?: string): void {
    const targetKeys = wxid ? [wxid, ""] : [""];
    for (const key of targetKeys) {
      const sid = this.activeQrByTarget.get(key);
      if (sid) {
        this.discardSession(sid);
        this.activeQrByTarget.delete(key);
      }
      this.cooldownUntilByTarget.delete(key);
    }
    if (wxid) {
      for (const [sid, sess] of this.loginSessions) {
        if (!sess.targetWxid || sess.targetWxid === wxid || sess.account?.wxid === wxid) {
          this.discardSession(sid);
        }
      }
    }
  }

  private isDeleted(wxid: string): boolean {
    return this.collectIdentityGroup(wxid).some((id) =>
      this.deletedWxids.has(id) || this.store.getKV(`deleted_account:${id}`) === "1"
    );
  }

  private invalidateAccountRequests(): void {
    this.logoutEpoch++;
    this.syncVersion++;
    this.inFlightSync = null;
    this.inFlightQrByTarget.clear();
    this.lastAccountSyncAt = 0;
    this.lastRemoteAccounts = [];
  }

  private checkLoginEpoch(epoch: number): void {
    if (epoch !== this.logoutEpoch) throw new LoginSessionMissingError();
  }

  /** 原始快照只供本轮请求使用。失败不等于成功返回空列表，禁止复用上次成功结果。 */
  private async readRawAccounts(): Promise<RawAccountList | undefined> {
    if (!this.driver.listRemoteAccounts) return undefined;
    const requestedAt = Date.now();
    try {
      const users = await this.driver.listRemoteAccounts();
      if (!Array.isArray(users) || Date.now() - requestedAt > RAW_LIST_MAX_AGE_MS ||
          users.some((u) => !u?.wxid?.trim() || !Number.isFinite(u.status))) return undefined;
      return { requestedAt, users };
    } catch {
      appLogStore.warn("app", "读取协议账号列表失败");
      return undefined;
    }
  }

  private async resolveOnlineAccount(target: string | undefined, epoch: number) {
    if (!target) return undefined;
    const raw = await this.readRawAccounts();
    this.checkLoginEpoch(epoch);
    if (!raw || Date.now() - raw.requestedAt > RAW_LIST_MAX_AGE_MS) return undefined;
    const online = raw.users.filter((u) => u.status === 1);
    const ids = this.collectIdentityGroup(target);
    const matches = online.filter((u) => ids.includes(u.wxid));
    const match = matches.length === 1 ? matches[0] : undefined;
    if (!match || this.isDeleted(match.wxid)) return undefined;
    const wxid = this.store.resolveCanonicalWxid(match.wxid);
    const user = this.store.getUser(wxid);
    return {
      wxid,
      nickname: match.nickname || user?.nickname || wxid,
      alias: match.alias ?? user?.alias,
      head: match.head || user?.head || "",
    };
  }

  private acceptOnlineAccount(acc: NonNullable<LoginSessionSnapshot["account"]>): string {
    const isRelogin = Boolean(this.store.getUser(acc.wxid));
    this.store.upsertAccountProfile({ ...acc, status: 1 });
    for (const id of this.collectIdentityGroup(acc.wxid)) {
      this.deletedWxids.delete(id);
      if (this.store.getKV(`deleted_account:${id}`)) this.store.setKV(`deleted_account:${id}`, "");
    }
    this.setManuallyLoggedOut(acc.wxid, false);
    this.syncVersion++;
    this.inFlightSync = null;
    this.lastAccountSyncAt = Date.now();
    this.connStates.set(acc.wxid, { state: "online", checkedAt: Date.now() });
    appLogStore.info("app", isRelogin ? "账号重登成功" : "新账号接入成功");
    this.events.emit({
      type: "account_changed", wxid: acc.wxid,
      reason: isRelogin ? "relogin" : "onboarded", status: 1,
    });
    return isRelogin ? "已重新连接账号" : "扫码接入成功";
  }

  async syncAccountsWithDriver(opts?: {
    force?: boolean;
    blocking?: boolean;
    respectRecentDisconnect?: boolean;
  }): Promise<RemoteAccountDescriptor[] | undefined> {
    if (!this.driver.isConfigured() || !this.driver.listRemoteAccounts) return undefined;
    if (this.inFlightSync) {
      return this.inFlightSync;
    }
    const now = Date.now();
    const hasLocalUsers = this.store.listUsers().length > 0;
    if (!opts?.force && !opts?.blocking && hasLocalUsers) {
      if (now - this.lastAccountSyncAt < ACCOUNT_SYNC_THROTTLE_MS) {
        return this.lastRemoteAccounts;
      }
      // 本地已有账号时采用后台非阻塞同步（SWR），避免首页/列表每次等待协议端往返，同时保留掉线冷却保护
      void this.syncAccountsWithDriver({
        blocking: true,
        respectRecentDisconnect: true,
      }).catch(() => undefined);
      return this.lastRemoteAccounts;
    }

    const respectDisconnect = opts?.respectRecentDisconnect ?? !opts?.force;

    const version = this.syncVersion;
    const run = async (): Promise<RemoteAccountDescriptor[] | undefined> => {
      const raw = await this.readRawAccounts();
      if (!raw || this.syncVersion !== version) return undefined;
      const remoteUsers = raw.users.filter((u) => !this.isDeleted(u.wxid));
      this.lastAccountSyncAt = Date.now();
      const localUsers = this.store.listUsers();
      const localByWxid = new Map(localUsers.map((u) => [u.wxid, u]));
      const remoteWxids = new Set<string>();

      for (const ru of remoteUsers) {
        const wxid = ru.wxid.trim();
        if (!wxid) continue;
        remoteWxids.add(wxid);
        const manuallyLoggedOut = this.isManuallyLoggedOut(wxid);
        const isOnline = !manuallyLoggedOut && Number(ru.status) === 1;
        const nextDbStatus = isOnline ? 1 : 0;
        const prevLocal = localByWxid.get(wxid);
        const prevEntry = this.connStates.get(wxid);
        const prevConn = prevEntry?.state;
        const recentlyMarkedDisconnected =
          respectDisconnect &&
          prevConn === "reauth_required" &&
          Date.now() - (prevEntry?.checkedAt ?? 0) < 15_000;
        if (recentlyMarkedDisconnected) {
          continue;
        }
        const nextConn: AccountConnState = manuallyLoggedOut
          ? "offline"
          : isOnline
          ? "online"
          : prevConn === "online" || prevConn === "reauth_required" || prevLocal?.status === 1
          ? "reauth_required"
          : "offline";

        this.connStates.set(wxid, {
          state: nextConn,
          reason:
            nextConn === "reauth_required"
              ? "协议端连接已断开，请扫码重登"
              : manuallyLoggedOut
              ? "用户主动退出登录"
              : undefined,
          checkedAt: Date.now(),
        });

        const profileChanged =
          !prevLocal ||
          prevLocal.status !== nextDbStatus ||
          (ru.nickname && ru.nickname !== prevLocal.nickname) ||
          (ru.alias !== undefined && ru.alias !== (prevLocal.alias ?? "")) ||
          (ru.head && ru.head !== prevLocal.head);

        if (profileChanged) {
          try {
            this.store.upsertAccountProfile({
              wxid,
              nickname: ru.nickname,
              alias: ru.alias,
              head: ru.head,
              status: nextDbStatus,
            });
          } catch {
            appLogStore.warn("app", "更新账号本地状态失败");
          }
          if (!prevLocal) {
            appLogStore.info("app", "从协议端自动同步账号");
          } else if (!isOnline && (prevLocal.status === 1 || prevConn === "online")) {
            appLogStore.warn("app", "账号已掉线，请扫码重登");
          }
          this.events.emit({
            type: "account_changed",
            wxid,
            reason: !prevLocal ? "onboarded" : isOnline ? "online" : "disconnected",
            status: nextDbStatus,
          });
        }
      }

      for (const lu of localUsers) {
        if (!remoteWxids.has(lu.wxid) && lu.status === 1) {
          try {
            this.store.setUserStatus(lu.wxid, 0);
          } catch {
            // ignore disk-full error
          }
          this.connStates.set(lu.wxid, {
            state: "offline",
            reason: "协议端已退出登录",
            checkedAt: Date.now(),
          });
          this.events.emit({
            type: "account_changed",
            wxid: lu.wxid,
            reason: "disconnected",
            status: 0,
          });
        }
      }

      const sanitizedRemote = remoteUsers.map((ru) =>
        this.isManuallyLoggedOut(ru.wxid) ? { ...ru, status: 0 } : ru
      );
      this.lastRemoteAccounts = sanitizedRemote;
      this.onRemoteAccounts?.(sanitizedRemote);
      return sanitizedRemote;
    };

    const task = run().finally(() => {
      if (this.inFlightSync === task) this.inFlightSync = null;
    });
    this.inFlightSync = task;
    return task;
  }

  async startQrLogin(
    wxidHint?: string,
    deviceName?: string,
    opts?: { force?: boolean }
  ): Promise<LoginSessionSnapshot> {
    this.pruneExpiredSessions();
    const targetWxid = wxidHint?.trim() || undefined;
    const cleanDeviceName = deviceName?.trim() || undefined;
    const targetKey = targetWxid || "";
    const now = Date.now();

    if (!this.driver.isConfigured()) {
      throw new BridgeUnavailableError();
    }

    const cooldownUntil = this.cooldownUntilByTarget.get(targetKey) ?? 0;

    const logStart = (source: "cache_hit" | "inflight" | "upstream", sessionId?: string) =>
      appLogStore.info("app", `POST /api/wx/login source=${source} force=${Boolean(opts?.force)} session_id=${sessionId ? loginLogId(sessionId) : "failed"}`);

    const existingInFlight = this.inFlightQrByTarget.get(targetKey);
    if (existingInFlight) {
      try {
        const snapshot = await existingInFlight;
        logStart("inflight", snapshot.sessionId);
        return snapshot;
      } catch (err) {
        logStart("inflight");
        throw err;
      }
    }

    // 优先复用尚未过期且仍处于扫码等待状态的二维码，避免开关弹窗或冷却期内重复请求微信接口触发 1104 限流
    const cachedSid = this.activeQrByTarget.get(targetKey);
    if (cachedSid) {
      const cached = this.loginSessions.get(cachedSid);
      if (
        cached &&
        this.driver.hasQrSession?.(cachedSid) !== false &&
        now - cached.createdAt < LOGIN_SESSION_TTL_MS &&
        ((cached.state === "qr_ready" && cached.qrData && cached.expiresAt - now > 5000) ||
          (cached.state === "scanned" || cached.state === "confirming" || cached.state === "lan_verify")) &&
        (!opts?.force || now < cooldownUntil)
      ) {
        cached.qrChanged = false;
        cached.nextRefreshAt = Math.max(cached.nextRefreshAt ?? 0, cooldownUntil);
        logStart("cache_hit", cached.sessionId);
        return cached;
      }
      this.discardSession(cachedSid);
    }

    const epoch = this.logoutEpoch;
    const acquireTask = (async (): Promise<LoginSessionSnapshot> => {
      const prevTargetConn = targetWxid ? this.connStates.get(targetWxid)?.state : undefined;
      const forceFreshQr = Boolean(
        targetWxid
          ? this.isDeleted(targetWxid) || this.isManuallyLoggedOut(targetWxid) || prevTargetConn === "reauth_required" || this.store.getUser(targetWxid)?.status === 0
          : this.manualLoggedOutWxids.size > 0
      );
      const res = await this.driver.startQrLogin(targetWxid, cleanDeviceName, {
        forceFreshQr,
      });

      if (epoch !== this.logoutEpoch) {
        this.driver.discardQrSession?.(res.sessionId);
        throw new LoginSessionMissingError();
      }
      const previous = this.loginSessions.get(res.sessionId);
      if (previous && (previous.targetWxid !== targetWxid || this.polls.has(res.sessionId))) {
        throw new LoginSessionMissingError();
      }
      let state = res.state;
      let immediateAccount: LoginSessionSnapshot["account"];
      if (state === "already_online" || state === "confirmed") {
        immediateAccount = await this.resolveOnlineAccount(targetWxid, epoch);
        this.checkLoginEpoch(epoch);
        if (immediateAccount) this.acceptOnlineAccount(immediateAccount);
        else state = "confirming";
      }

      const issuedAt = Date.now();
      const nextRefreshAt = issuedAt + MIN_QR_REFRESH_COOLDOWN_MS;
      this.cooldownUntilByTarget.set(targetKey, nextRefreshAt);

      const snapshot: LoginSessionSnapshot = {
        sessionId: res.sessionId,
        targetWxid,
        deviceName: cleanDeviceName,
        state,
        qrData: res.qrData,
        qrChanged: true,
        expiresAt: res.expiresAt,
        nextRefreshAt,
        message:
          immediateAccount
            ? "账号已在线，正在接入..."
            : state === "confirming"
            ? "正在等待手机确认或协议端完成登录…"
            : state === "cancelled"
            ? "登录未完成或已取消，请重新扫码"
            : state === "scanned" ? "已扫码，请在手机微信上点击确认登录"
            : state === "captcha_required" ? "请在下方实时投屏画面中完成安全验证"
            : state === "lan_verify" ? "请在手机微信上完成局域网验证"
            : state === "timeout" || state === "expired" ? "登录已超时，请刷新二维码"
            : state === "error" ? "登录失败，请重新获取二维码"
            : targetWxid
            ? "请使用手机微信扫码确认重新登录"
            : "请使用手机微信扫描二维码接入账号",
        ...(immediateAccount ? { account: immediateAccount } : {}),
        createdAt: issuedAt,
        updatedAt: issuedAt,
      };
      this.loginSessions.set(snapshot.sessionId, snapshot);
      this.pruneExpiredSessions();
      if (immediateAccount) this.driver.discardQrSession?.(snapshot.sessionId);
      if ((snapshot.state === "qr_ready" && snapshot.qrData) ||
          ["scanned", "confirming", "lan_verify"].includes(res.state)) {
        this.activeQrByTarget.set(targetKey, snapshot.sessionId);
      }

      this.events.emit({
        type: "login_progress",
        session_id: snapshot.sessionId,
        state: snapshot.state,
        wxid: targetWxid,
        message: snapshot.message,
      });
      return snapshot;
    })();

    this.inFlightQrByTarget.set(targetKey, acquireTask);
    try {
      const snapshot = await acquireTask;
      logStart("upstream", snapshot.sessionId);
      return snapshot;
    } catch (err) {
      logStart("upstream");
      throw err;
    } finally {
      if (this.inFlightQrByTarget.get(targetKey) === acquireTask) {
        this.inFlightQrByTarget.delete(targetKey);
      }
    }
  }

  private readonly polls = new Map<string, Promise<LoginSessionSnapshot>>();

  pollQrLogin(sessionId: string, targetHint?: string): Promise<LoginSessionSnapshot> {
    if (targetHint && this.loginSessions.get(sessionId)?.targetWxid !== targetHint) {
      return Promise.reject(new LoginSessionMissingError());
    }
    const pending = this.polls.get(sessionId);
    if (pending) return pending;
    const task = this.pollQrLoginInner(sessionId).finally(() => this.polls.delete(sessionId));
    this.polls.set(sessionId, task);
    return task;
  }

  private async pollQrLoginInner(sessionId: string): Promise<LoginSessionSnapshot> {
    const existing = this.loginSessions.get(sessionId);
    if (!existing) {
      throw new LoginSessionMissingError();
    }

    if (
      existing.state === "confirmed" ||
      existing.state === "cancelled" ||
      existing.state === "expired" ||
      existing.state === "timeout" ||
      existing.state === "error" ||
      existing.state === "already_online"
    ) {
      existing.qrChanged = false;
      return existing;
    }

    if (existing.state === "qr_ready" && ((existing.expiresAt > 0 && Date.now() >= existing.expiresAt) ||
        Date.now() - existing.createdAt >= LOGIN_SESSION_TTL_MS)) {
      this.driver.discardQrSession?.(sessionId);
      this.clearActiveQrForSession(existing.sessionId);
      existing.state = "expired";
      existing.qrChanged = false;
      existing.message = "二维码已过期，请刷新重新扫码";
      existing.updatedAt = Date.now();
      return existing;
    }

    const epoch = this.logoutEpoch;
    const wasCaptcha = existing.state === "captcha_required";
    const polled = await this.driver.pollQrLogin(sessionId);
    this.checkLoginEpoch(epoch);
    if (this.loginSessions.get(sessionId) !== existing) throw new LoginSessionMissingError();
    const reported = polled.account?.wxid;
    if (polled.targetMismatch || (reported && (
      (existing.targetWxid && !this.collectIdentityGroup(existing.targetWxid).includes(reported)) ||
      (this.isDeleted(reported) && (polled.state !== "confirmed" || polled.accountOnline !== true || !polled.verifiedScan))
    ))) {
      this.clearActiveQrForSession(sessionId);
      this.driver.discardQrSession?.(sessionId);
      existing.state = "error";
      existing.account = undefined;
      existing.accountOnline = undefined;
      existing.message = "账号与登录目标不匹配，请重新扫码";
      existing.qrChanged = false;
      return existing;
    }
    if (wasCaptcha && polled.state !== "captcha_required") {
      // 安全验证通过或状态流转后主动停止协议端投屏进程，避免继续挂起 Chromium
      void this.driver.stopCaptcha?.(sessionId, { aborted: false }).catch(() => undefined);
    }
    // 等待列表期间不发布半完成的成功状态，删除、登出或替换会话后丢弃迟到响应。
    const success = polled.state === "confirmed" || polled.state === "already_online";
    const verified = success && !reported && !polled.awaitingIdentity
      ? await this.resolveOnlineAccount(existing.targetWxid, epoch) : undefined;
    this.checkLoginEpoch(epoch);
    if (this.loginSessions.get(sessionId) !== existing) throw new LoginSessionMissingError();
    existing.state = polled.state;
    if (!["qr_ready", "scanned", "confirming", "lan_verify"].includes(polled.state)) {
      this.clearActiveQrForSession(existing.sessionId);
    }
    existing.updatedAt = Date.now();
    existing.qrChanged = Boolean(polled.qrData && polled.qrData !== existing.qrData);
    if (polled.qrData) existing.qrData = polled.qrData;
    if (polled.expiresAt) {
      existing.expiresAt = existing.qrChanged || !existing.expiresAt
        ? polled.expiresAt : Math.min(existing.expiresAt, polled.expiresAt);
    }
    const cleanPolledMsg =
      polled.message && polled.message.trim().toLowerCase() !== "ok"
        ? polled.message.trim()
        : "";
    if (cleanPolledMsg) {
      existing.message = cleanPolledMsg;
    }

    existing.accountOnline = polled.account ? polled.accountOnline : undefined;
    if ((polled.state === "confirmed" || polled.state === "already_online") &&
        existing.accountOnline !== false) {
      const acc = polled.account?.wxid
        ? { ...polled.account, wxid: this.store.resolveCanonicalWxid(polled.account.wxid) }
        : verified;
      this.checkLoginEpoch(epoch);
      if (acc?.wxid) {
        existing.message = this.acceptOnlineAccount(acc);
        existing.account = acc;
        existing.accountOnline = true;
      } else {
        // 协议端刚确认但账号列表尚未落盘，退回 confirming 等下一次轮询重试，避免前端误判成功并丢号
        existing.state = "confirming";
        existing.message = "登录已确认，正在同步账号信息...";
      }
    } else if (polled.account?.wxid && polled.accountOnline === false) {
      const acc = { ...polled.account, wxid: this.store.resolveCanonicalWxid(polled.account.wxid) };
      existing.account = acc;
      // 17 将匿名扫码转成定向重登，原匿名缓存不能继续分发该账号的二维码。
      if (existing.targetWxid !== acc.wxid) this.clearActiveQrForSession(sessionId);
      existing.targetWxid = acc.wxid;
      const linked = polled.state === "confirmed" || polled.state === "already_online";
      if (linked) existing.message = "已关联离线账号，请从账号列表重新登录";
      if (linked || !this.store.getUser(acc.wxid)) {
        this.syncVersion++;
        this.inFlightSync = null;
        this.store.upsertAccountProfile({
          wxid: acc.wxid,
          nickname: acc.nickname,
          alias: acc.alias,
          head: acc.head,
          status: 0,
        });
        this.connStates.set(acc.wxid, {
          state: "reauth_required",
          checkedAt: Date.now(),
        });
        appLogStore.info("app", "从协议端自动关联离线账号");
        this.events.emit({
          type: "account_changed",
          wxid: acc.wxid,
          reason: "onboarded",
          status: 0,
        });
      }
    } else if (polled.state === "qr_ready") {
      existing.message =
        cleanPolledMsg ||
        (existing.targetWxid
          ? "请使用手机微信扫码确认重新登录"
          : "请使用手机微信扫描二维码接入账号");
    } else if (polled.state === "scanned") {
      existing.message = cleanPolledMsg || "已扫码，请在手机微信上点击确认登录";
    } else if (polled.state === "cancelled") {
      existing.message = cleanPolledMsg || "登录未完成或已取消，请重新扫码";
    } else if (polled.state === "expired") {
      existing.message = cleanPolledMsg || "二维码已过期，请刷新重试";
    } else if (polled.state === "timeout") {
      existing.message = cleanPolledMsg || "登录超时，请刷新二维码重试";
    } else if (polled.state === "captcha_required") {
      existing.message = cleanPolledMsg || "请在下方实时投屏画面中完成滑块安全验证";
    } else if (polled.state === "confirming") {
      existing.message = cleanPolledMsg || "正在等待手机确认或协议端完成登录…";
    } else if (polled.state === "error") {
      existing.message = cleanPolledMsg || "登录失败，请重新获取二维码";
    } else if (polled.state === "lan_verify") {
      existing.message = cleanPolledMsg || "请在手机微信上点击「开始验证」完成局域网确认";
    }

    this.events.emit({
      type: "login_progress",
      session_id: existing.sessionId,
      state: existing.state,
      wxid: existing.account?.wxid ?? existing.targetWxid,
      message: existing.message,
    });
    return existing;
  }

  getCachedConnectionState(wxid: string): { state: AccountConnState; reason?: string } {
    if (this.isManuallyLoggedOut(wxid)) {
      return { state: "offline", reason: "用户主动退出登录" };
    }
    const cached = this.connStates.get(wxid);
    if (cached) return { state: cached.state, reason: cached.reason };
    const u = this.store.getUser(wxid);
    return { state: u?.status ? "online" : "offline" };
  }

  async refreshAccountConnection(wxid: string): Promise<{ state: AccountConnState; reason?: string }> {
    const user = this.store.getUser(wxid);
    if (!user) return { state: "offline", reason: "账号不存在" };
    if (this.isManuallyLoggedOut(wxid)) {
      if (user.status !== 0) {
        try {
          this.store.setUserStatus(wxid, 0);
        } catch {
          // ignore disk-full error
        }
      }
      const state: AccountConnState = "offline";
      this.connStates.set(wxid, { state, reason: "用户主动退出登录", checkedAt: Date.now() });
      return { state, reason: "用户主动退出登录" };
    }
    if (!this.driver.isConfigured()) {
      const state: AccountConnState = "offline";
      return { state, reason: "未连接接入驱动" };
    }
    const epoch = this.logoutEpoch;
    try {
      const next = await this.driver.getAccountConnection(wxid);
      if (epoch !== this.logoutEpoch) return this.getCachedConnectionState(wxid);
      if (this.isManuallyLoggedOut(wxid)) {
        const state: AccountConnState = "offline";
        this.connStates.set(wxid, { state, reason: "用户主动退出登录", checkedAt: Date.now() });
        return { state, reason: "用户主动退出登录" };
      }
      const prev = this.connStates.get(wxid)?.state;
      this.connStates.set(wxid, {
        state: next.state,
        reason: next.reason,
        checkedAt: Date.now(),
      });
      const dbStatus = next.state === "online" ? 1 : 0;
      if (user.status !== dbStatus || prev !== next.state) {
        try {
          this.store.setUserStatus(wxid, dbStatus);
        } catch {
          // ignore disk-full error
        }
        if (next.state !== "online" && prev === "online") {
          appLogStore.warn("app", "账号已掉线，请扫码重登");
        }
        this.events.emit({
          type: "account_changed",
          wxid,
          reason: next.state === "online" ? "online" : "disconnected",
          status: dbStatus,
        });
      }
      return next;
    } catch (err) {
      if (err instanceof BridgeUnavailableError) {
        return this.getCachedConnectionState(wxid);
      }
      throw err;
    }
  }

  markDisconnected(wxid: string, reason = "连接已断开，请重新扫码登录"): boolean {
    const user = this.store.getUser(wxid);
    if (!user) return false;
    try {
      this.store.setUserStatus(wxid, 0);
    } catch {
      // ignore disk-full error
    }
    this.connStates.set(wxid, {
      state: "reauth_required",
      reason,
      checkedAt: Date.now(),
    });
    appLogStore.warn("app", "账号已掉线");
    this.events.emit({
      type: "account_changed",
      wxid,
      reason: "disconnected",
      status: 0,
    });
    return true;
  }

  async deleteRemoteAccount(wxid: string): Promise<void> {
    if (!this.driver.isConfigured() || !this.driver.deleteAccount || !wxid) return;
    await this.driver.deleteAccount(wxid);
  }

  clearAccountRuntimeState(wxid: string): void {
    if (!wxid) return;
    this.clearQrSessionsForTarget(wxid);
    this.connStates.delete(wxid);
    this.setManuallyLoggedOut(wxid, false);
  }

  markAccountDeleted(wxid: string): void {
    if (!wxid) return;
    this.invalidateAccountRequests();
    // 路由清理映射前持久化整组 ID，协议端的旧在线记录不能恢复已删除的账号。
    for (const id of this.collectIdentityGroup(wxid)) {
      this.store.setKV(`deleted_account:${id}`, "1");
      this.deletedWxids.add(id);
      this.clearAccountRuntimeState(id);
    }
    this.events.emit({
      type: "account_changed",
      wxid,
      reason: "deleted",
      status: 0,
    });
  }

  emitAccountChanged(wxid: string, reason: string, status = 0): void {
    if (!wxid) return;
    this.events.emit({
      type: "account_changed",
      wxid,
      reason,
      status,
    });
  }

  async logout(wxid: string): Promise<boolean> {
    const canonicalWxid = this.store.resolveCanonicalWxid(wxid) || wxid;
    const user = this.store.getUser(canonicalWxid) ?? this.store.getUser(wxid);
    if (!user) return false;
    const targetWxid = user.wxid;
    this.invalidateAccountRequests();
    this.setManuallyLoggedOut(targetWxid, true);
    for (const id of this.collectIdentityGroup(targetWxid)) {
      this.clearQrSessionsForTarget(id);
      this.connStates.set(id, {
        state: "offline",
        reason: "用户主动退出登录",
        checkedAt: Date.now(),
      });
    }
    try {
      this.store.setUserStatus(targetWxid, 0);
    } catch {
      appLogStore.warn("app", "落盘退出状态失败，内存离线锁已生效");
    }
    appLogStore.info("app", "账号已退出登录（本地备份数据保留）");
    this.events.emit({
      type: "account_changed",
      wxid: targetWxid,
      reason: "logged_out",
      status: 0,
    });
    if (this.driver.isConfigured()) {
      try {
        await this.driver.logout(targetWxid);
      } catch {
        appLogStore.warn("app", "通知驱动退出账号失败，已切回本地离线状态");
      }
    }
    return true;
  }
}
