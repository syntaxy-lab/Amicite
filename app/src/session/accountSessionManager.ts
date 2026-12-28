import { appLogStore } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { AppEventBus } from "../events/eventBus.js";
import type { AccountConnState, LoginQrState } from "../shared/constants.js";
import { BridgeUnavailableError } from "../transport/resilientHttpClient.js";
import type { RemoteAccountDescriptor, WeChatTransportDriver } from "../transport/types.js";

const LOGIN_SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_LOGIN_SESSIONS = 64;
const MIN_QR_REFRESH_COOLDOWN_MS = 30_000;
const ACCOUNT_SYNC_THROTTLE_MS = 15_000;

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
  private inFlightSync: Promise<RemoteAccountDescriptor[]> | null = null;
  private lastAccountSyncAt = 0;
  private lastRemoteAccounts: RemoteAccountDescriptor[] = [];
  /** 同步得到的协议端原始账号状态（未经手动退出等本地策略改写），供重登确认校验。 */
  private lastRemoteAccountsRaw: RemoteAccountDescriptor[] = [];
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
      } catch (err) {
        appLogStore.warn(
          "app",
          `持久化退出登录状态失败 (${id})，已在内存层锁定离线状态`,
          err instanceof Error ? err.message : undefined
        );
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

  private pruneExpiredSessions(now = Date.now()): void {
    for (const [id, sess] of this.loginSessions) {
      if (now - sess.updatedAt > LOGIN_SESSION_TTL_MS) {
        this.loginSessions.delete(id);
      }
    }
    while (this.loginSessions.size >= MAX_LOGIN_SESSIONS) {
      const oldestKey = this.loginSessions.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.loginSessions.delete(oldestKey);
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
    const targetKeys = wxid ? [wxid, "__new__"] : ["__new__"];
    for (const key of targetKeys) {
      const sid = this.activeQrByTarget.get(key);
      if (sid) {
        this.loginSessions.delete(sid);
        this.activeQrByTarget.delete(key);
      }
      this.cooldownUntilByTarget.delete(key);
    }
    if (wxid) {
      for (const [sid, sess] of this.loginSessions) {
        if (sess.targetWxid === wxid || sess.account?.wxid === wxid) {
          this.loginSessions.delete(sid);
        }
      }
    }
  }

  async syncAccountsWithDriver(opts?: {
    force?: boolean;
    blocking?: boolean;
    respectRecentDisconnect?: boolean;
  }): Promise<RemoteAccountDescriptor[]> {
    if (!this.driver.isConfigured() || !this.driver.listRemoteAccounts) return [];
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

    const epochAtStart = this.logoutEpoch;
    const run = async (): Promise<RemoteAccountDescriptor[]> => {
      let remoteUsers: RemoteAccountDescriptor[];
      try {
        remoteUsers = await this.driver.listRemoteAccounts!();
      } catch {
        return [];
      }
      this.lastRemoteAccounts = remoteUsers;
      this.lastRemoteAccountsRaw = remoteUsers;
      this.lastAccountSyncAt = Date.now();
      const localUsers = this.store.listUsers();
      const localByWxid = new Map(localUsers.map((u) => [u.wxid, u]));
      const remoteWxids = new Set<string>();

      for (const ru of remoteUsers) {
        const wxid = ru.wxid.trim();
        if (!wxid) continue;
        if (this.deletedWxids.has(wxid)) {
          if (Number(ru.status) === 1) {
            this.deletedWxids.delete(wxid);
          } else {
            continue;
          }
        }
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
          } catch (err) {
            appLogStore.warn(
              "app",
              `更新账号本地状态失败 (${wxid})`,
              err instanceof Error ? err.message : undefined
            );
          }
          if (!prevLocal) {
            appLogStore.info("app", `从协议端自动同步账号：${ru.nickname || wxid} (${wxid})`);
          } else if (!isOnline && (prevLocal.status === 1 || prevConn === "online")) {
            appLogStore.warn("app", `账号 ${ru.nickname || wxid} 已掉线，请扫码重登`);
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

      if (this.logoutEpoch !== epochAtStart) {
        for (const id of this.manualLoggedOutWxids) {
          this.connStates.set(id, {
            state: "offline",
            reason: "用户主动退出登录",
            checkedAt: Date.now(),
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

    this.inFlightSync = run().finally(() => {
      this.inFlightSync = null;
    });
    return this.inFlightSync;
  }

  async startQrLogin(
    wxidHint?: string,
    deviceName?: string,
    opts?: { force?: boolean }
  ): Promise<LoginSessionSnapshot> {
    this.pruneExpiredSessions();
    const targetWxid = wxidHint?.trim() || undefined;
    if (targetWxid) {
      this.deletedWxids.delete(targetWxid);
    }
    const cleanDeviceName = deviceName?.trim() || undefined;
    const targetKey = targetWxid || "__new__";
    const now = Date.now();

    if (!this.driver.isConfigured()) {
      throw new BridgeUnavailableError();
    }

    const cooldownUntil = this.cooldownUntilByTarget.get(targetKey) ?? 0;

    // 优先复用尚未过期且仍处于扫码等待状态的二维码，避免开关弹窗或冷却期内重复请求微信接口触发 1104 限流
    const cachedSid = this.activeQrByTarget.get(targetKey);
    if (cachedSid) {
      const cached = this.loginSessions.get(cachedSid);
      if (
        cached &&
        cached.state === "qr_ready" &&
        cached.qrData &&
        cached.expiresAt - now > 5000 &&
        (!opts?.force || now < cooldownUntil)
      ) {
        cached.qrChanged = false;
        cached.nextRefreshAt = Math.max(cached.nextRefreshAt ?? 0, cooldownUntil);
        return cached;
      }
      if (!cached || cached.state !== "qr_ready" || cached.expiresAt - now <= 5000) {
        this.activeQrByTarget.delete(targetKey);
      }
    }

    const existingInFlight = this.inFlightQrByTarget.get(targetKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const acquireTask = (async (): Promise<LoginSessionSnapshot> => {
      const prevTargetConn = targetWxid ? this.connStates.get(targetWxid)?.state : undefined;
      const forceFreshQr = Boolean(
        targetWxid
          ? this.isManuallyLoggedOut(targetWxid) || prevTargetConn === "reauth_required"
          : this.manualLoggedOutWxids.size > 0
      );
      const res = await this.driver.startQrLogin(targetWxid, cleanDeviceName, {
        forceFreshQr,
      });

      let immediateAccount: LoginSessionSnapshot["account"];
      if (res.state === "already_online" || res.state === "confirmed") {
        if (targetWxid) {
          this.setManuallyLoggedOut(targetWxid, false);
        }
        await this.syncAccountsWithDriver({ force: true });
        if (targetWxid) {
          const u = this.store.getUser(targetWxid);
          if (u) {
            try {
              this.store.setUserStatus(u.wxid, 1);
            } catch {
              // ignore disk-full error
            }
            this.connStates.set(u.wxid, { state: "online", checkedAt: Date.now() });
            immediateAccount = {
              wxid: u.wxid,
              nickname: u.nickname,
              alias: u.alias,
              head: u.head,
            };
            this.events.emit({
              type: "account_changed",
              wxid: u.wxid,
              reason: "relogin",
              status: 1,
            });
          }
        } else {
          const onlineUsers = this.store.listUsers().filter((u) => u.status === 1);
          const single = onlineUsers.length === 1 ? onlineUsers[0] : undefined;
          if (single) {
            immediateAccount = {
              wxid: single.wxid,
              nickname: single.nickname,
              alias: single.alias,
              head: single.head,
            };
          }
        }
      }

      const issuedAt = Date.now();
      const nextRefreshAt = issuedAt + MIN_QR_REFRESH_COOLDOWN_MS;
      this.cooldownUntilByTarget.set(targetKey, nextRefreshAt);

      const snapshot: LoginSessionSnapshot = {
        sessionId: res.sessionId,
        targetWxid,
        deviceName: cleanDeviceName,
        state: res.state,
        qrData: res.qrData,
        qrChanged: true,
        expiresAt: res.expiresAt,
        nextRefreshAt,
        message:
          res.state === "already_online" || res.state === "confirmed"
            ? "账号已在线，正在接入..."
            : targetWxid
            ? "请使用手机微信扫码确认重新登录"
            : "请使用手机微信扫描二维码接入账号",
        ...(immediateAccount ? { account: immediateAccount } : {}),
        updatedAt: issuedAt,
      };
      this.loginSessions.set(snapshot.sessionId, snapshot);
      if (snapshot.state === "qr_ready" && snapshot.qrData) {
        this.activeQrByTarget.set(targetKey, snapshot.sessionId);
      }

      appLogStore.info(
        "app",
        targetWxid ? `发起账号 ${targetWxid} 重登二维码会话` : "发起新增微信号扫码接入会话"
      );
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
      return await acquireTask;
    } finally {
      if (this.inFlightQrByTarget.get(targetKey) === acquireTask) {
        this.inFlightQrByTarget.delete(targetKey);
      }
    }
  }

  private readonly polls = new Map<string, Promise<LoginSessionSnapshot>>();

  pollQrLogin(sessionId: string): Promise<LoginSessionSnapshot> {
    const pending = this.polls.get(sessionId);
    if (pending) return pending;
    const task = this.pollQrLoginInner(sessionId).finally(() => this.polls.delete(sessionId));
    this.polls.set(sessionId, task);
    return task;
  }

  private async pollQrLoginInner(sessionId: string): Promise<LoginSessionSnapshot> {
    const existing = this.loginSessions.get(sessionId);
    if (!existing) {
      throw new Error("登录会话不存在或已过期，请重新获取二维码");
    }

    if (
      existing.state === "confirmed" ||
      existing.state === "cancelled" ||
      existing.state === "already_online"
    ) {
      existing.qrChanged = false;
      return existing;
    }

    if (existing.expiresAt > 0 && Date.now() > existing.expiresAt && existing.state === "qr_ready") {
      this.clearActiveQrForSession(existing.sessionId);
      existing.state = "expired";
      existing.qrChanged = false;
      existing.message = "二维码已过期，请刷新重新扫码";
      existing.updatedAt = Date.now();
      return existing;
    }

    const wasCaptcha = existing.state === "captcha_required";
    const polled = await this.driver.pollQrLogin(sessionId);
    if (wasCaptcha && polled.state !== "captcha_required") {
      // 安全验证通过或状态流转后主动停止协议端投屏进程，避免继续挂起 Chromium
      void this.driver.stopCaptcha?.(sessionId, { aborted: false }).catch(() => undefined);
    }
    existing.state = polled.state;
    if (polled.state !== "qr_ready") {
      this.clearActiveQrForSession(existing.sessionId);
    }
    existing.updatedAt = Date.now();
    existing.qrChanged = Boolean(polled.qrData && polled.qrData !== existing.qrData);
    if (polled.qrData) existing.qrData = polled.qrData;
    if (polled.expiresAt) existing.expiresAt = polled.expiresAt;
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
      let acc = polled.account;
      if (!acc?.wxid) {
        const remoteAccounts = await this.syncAccountsWithDriver({ force: true });
        // 不能凭本地已有目标账号就顶替确认结果：通用二维码被别的账号扫时，
        // 协议端确认但不回 wxid，目标账号本地存在并不代表它已上线。
        // 必须以同步后的协议端原始列表为准，目标身份组任一 ID status=1 才算重登成功；
        // 否则保持 confirming 等待。无目标时也只允许协议端恰好一个在线账号兜底。
        const rawRemote =
          this.lastRemoteAccountsRaw.length > 0 ? this.lastRemoteAccountsRaw : remoteAccounts;
        const onlineRemote = rawRemote.filter((u) => Number(u.status) === 1 && u.wxid);
        let fallbackRemote: RemoteAccountDescriptor | undefined;
        if (existing.targetWxid) {
          const identityGroup = new Set(this.collectIdentityGroup(existing.targetWxid));
          fallbackRemote = onlineRemote.find((u) => identityGroup.has(u.wxid));
        } else if (onlineRemote.length === 1) {
          fallbackRemote = onlineRemote[0];
        }
        if (fallbackRemote) {
          const localUser =
            this.store.getUser(fallbackRemote.wxid) ??
            (existing.targetWxid ? this.store.getUser(existing.targetWxid) : undefined);
          acc = {
            wxid: localUser?.wxid ?? fallbackRemote.wxid,
            nickname: fallbackRemote.nickname || localUser?.nickname || fallbackRemote.wxid,
            alias: fallbackRemote.alias ?? localUser?.alias,
            head: fallbackRemote.head || localUser?.head || "",
          };
        }
      }

      if (acc?.wxid) {
        this.deletedWxids.delete(acc.wxid);
        this.setManuallyLoggedOut(acc.wxid, false);
        if (existing.targetWxid) {
          this.setManuallyLoggedOut(existing.targetWxid, false);
        }
        const isRelogin = Boolean(this.store.getUser(acc.wxid));
        this.store.upsertAccountProfile({
          wxid: acc.wxid,
          nickname: acc.nickname,
          alias: acc.alias,
          head: acc.head,
          status: 1,
        });
        existing.account = acc;
        existing.message = isRelogin ? "已重新连接账号" : "扫码接入成功";
        this.lastAccountSyncAt = Date.now();
        this.connStates.set(acc.wxid, {
          state: "online",
          checkedAt: Date.now(),
        });
        appLogStore.info(
          "app",
          `${isRelogin ? "账号重登成功" : "新账号接入成功"}：${acc.nickname || acc.wxid} (${acc.wxid})`
        );
        this.events.emit({
          type: "account_changed",
          wxid: acc.wxid,
          reason: isRelogin ? "relogin" : "onboarded",
          status: 1,
        });
      } else {
        // 协议端刚确认但账号列表尚未落盘，退回 confirming 等下一次轮询重试，避免前端误判成功并丢号
        existing.state = "confirming";
        existing.message = "登录已确认，正在同步账号信息...";
      }
    } else if (polled.account?.wxid && polled.accountOnline === false) {
      const acc = polled.account;
      existing.account = acc;
      existing.targetWxid = acc.wxid;
      const linked = polled.state === "confirmed" || polled.state === "already_online";
      if (linked) existing.message = "已关联离线账号，请从账号列表重新登录";
      if (linked || !this.store.getUser(acc.wxid)) {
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
        appLogStore.info(
          "app",
          `从协议端自动关联离线账号：${acc.nickname || acc.wxid} (${acc.wxid})`
        );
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
      existing.message = cleanPolledMsg || "已在手机端取消登录";
    } else if (polled.state === "expired") {
      existing.message = cleanPolledMsg || "二维码已过期，请刷新重试";
    } else if (polled.state === "timeout") {
      existing.message = cleanPolledMsg || "登录超时，请刷新二维码重试";
    } else if (polled.state === "captcha_required") {
      existing.message = cleanPolledMsg || "请在下方实时投屏画面中完成滑块安全验证";
    } else if (polled.state === "confirming") {
      existing.message = cleanPolledMsg || "安全验证已通过，正在完成登录...";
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
    try {
      const next = await this.driver.getAccountConnection(wxid);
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
          appLogStore.warn("app", `账号 ${user.nickname || wxid} 已掉线，请扫码重登`, next.reason);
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
    appLogStore.warn("app", `账号 ${user.nickname || wxid} 已掉线`, reason);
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
    this.clearAccountRuntimeState(wxid);
    this.deletedWxids.add(wxid);
    this.lastRemoteAccounts = this.lastRemoteAccounts.filter((u) => u.wxid !== wxid);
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
    this.logoutEpoch += 1;
    this.setManuallyLoggedOut(targetWxid, true);
    for (const id of this.collectIdentityGroup(targetWxid)) {
      this.connStates.set(id, {
        state: "offline",
        reason: "用户主动退出登录",
        checkedAt: Date.now(),
      });
    }
    this.lastRemoteAccounts = this.lastRemoteAccounts.map((ru) =>
      this.isManuallyLoggedOut(ru.wxid) ? { ...ru, status: 0 } : ru
    );
    if (this.driver.isConfigured()) {
      try {
        await this.driver.logout(targetWxid);
      } catch (err) {
        appLogStore.warn(
          "app",
          `通知驱动退出账号 ${targetWxid} 失败，已切回本地离线状态`,
          err instanceof Error ? err.message : undefined
        );
      }
    }
    this.clearQrSessionsForTarget(targetWxid);
    try {
      this.store.setUserStatus(targetWxid, 0);
    } catch (err) {
      appLogStore.warn(
        "app",
        `落盘退出状态失败 (${targetWxid})，内存离线锁已生效`,
        err instanceof Error ? err.message : undefined
      );
    }
    appLogStore.info("app", `账号 ${user.nickname || targetWxid} 已退出登录（本地备份数据保留）`);
    this.events.emit({
      type: "account_changed",
      wxid: targetWxid,
      reason: "logged_out",
      status: 0,
    });
    return true;
  }
}
