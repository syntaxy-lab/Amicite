import { randomUUID } from "node:crypto";
import { appLogStore } from "../core/logger.js";
import { restartProtocolContainerIfPresent } from "../docker/dockerEngineClient.js";
import type { AccountConnState, LoginQrState } from "../shared/constants.js";
import {
  isKnownProtocolQrStatus,
  mapProtocolBackupPhase,
  mapProtocolQrState,
  normalizeProgressRatio,
  stripCommercialFields,
  toHeaderSafeDeviceName,
  type ProtocolListResponse,
  type ProtocolLoginResponse,
  type ProtocolQrMeta,
  type ProtocolStatusResponse,
  type ProtocolUserRaw,
} from "./protocolNormalizers.js";
import {
  abortProtocolRemoteBackup,
  abortProtocolRemoteRestore,
  configureProtocolAccountKey,
  listProtocolRemoteSessions,
  pollProtocolRemoteBackup,
  pollProtocolRemoteRestore,
  prepareProtocolRemoteBackup,
  startProtocolRemoteRestore,
  streamProtocolSessionMessages,
} from "./protocolStreamAndBackup.js";
import {
  BridgeClientError,
  BridgeRateLimitError,
  BridgeUnavailableError,
  ResilientHttpClient,
} from "./resilientHttpClient.js";
import type {
  CaptchaStatusResult,
  QrLoginPollResult,
  QrLoginStartResult,
  RemoteAccountDescriptor,
  RemoteBackupPrepareResult,
  RemoteBackupStatus,
  RemoteRestoreStatus,
  RemoteSessionDescriptor,
  StreamMessagesChunk,
  SyncMessageCursor,
  WeChatTransportDriver,
} from "./types.js";

export {
  isAfterCursor,
  mapProtocolBackupPhase,
  mapProtocolQrState,
  mapProtocolRestorePhase,
  normalizeProtocolMessage,
  normalizeProtocolSession,
  stripCommercialFields,
} from "./protocolNormalizers.js";

function validAccountList(list: ProtocolListResponse): list is ProtocolListResponse & {
  users: ProtocolUserRaw[];
} {
  return (
    list?.code === 1 &&
    Array.isArray(list.users) &&
    list.users.every(
      (u) =>
        typeof u?.wxid === "string" &&
        u.wxid.trim() &&
        (typeof u.status === "number" || typeof u.status === "string") &&
        String(u.status).trim() &&
        Number.isFinite(Number(u.status))
    )
  );
}

const MAX_PROTOCOL_SESSIONS = 64;
const PROTOCOL_SESSION_TTL_MS = 10 * 60 * 1000;
const WARM_BASELINE_MAX_AGE_MS = 8_000;
const DEFAULT_LOCAL_FREQ_SETTLE_MS = 3200;
const DEFAULT_PROTOCOL_RESET_COOLDOWN_MS = 90_000;
const DEFAULT_UNKNOWN_QR_STATUS_TIMEOUT_MS = 90_000;
const MAX_QR_RESTARTS_ON_STATUS_17 = 2;
/** 慢 NAS 上 /api/wx/list 正常响应就要 3-6s，探活超时必须远大于此，否则看门狗误杀慢进程 */
export const DEFAULT_PROTOCOL_PROBE_TIMEOUT_MS = 15_000;
export const DEFAULT_PROTOCOL_LOGIN_TIMEOUT_MS = 60_000;
export const DEFAULT_QR_CANCELLED_GRACE_MS = 180_000;

const QUOTA_REJECTED_MESSAGE =
  "底层协议网关触发多账号试用配额限制（status=-1），微信登录握手已被网关终止；请配置本地授权加速回环或检查协议网关授权状态后重试";

export interface DirectProtocolDriverOptions {
  localFreqSettleMs?: number;
  protocolResetCooldownMs?: number;
  unknownQrStatusTimeoutMs?: number;
  probeTimeoutMs?: number;
  loginTimeoutMs?: number;
  qrCancelledGraceMs?: number;
  resetProtocolProcess?: () => Promise<boolean>;
  canResetProtocol?: () => boolean | Promise<boolean>;
}

/**
 * 单体直连协议驱动（零中转 HTTP 跳数）：
 * 直接对接底层协议容器（WX_PROTOCOL_URL），并采用有界会话表、O(P)/O(Δ) 流式分页与单页前瞻预取。
 */
export class DirectProtocolDriver implements WeChatTransportDriver {
  readonly driverName: string;
  private readonly http: ResilientHttpClient;
  private readonly sessions = new Map<string, ProtocolQrMeta>();
  private readonly localFreqSettleMs: number;
  private readonly protocolResetCooldownMs: number;
  private readonly unknownQrStatusTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly loginTimeoutMs: number;
  private readonly qrCancelledGraceMs: number;
  private readonly customResetProtocol?: () => Promise<boolean>;
  private canResetProtocol?: () => boolean | Promise<boolean>;
  private lastProtocolResetAt = 0;
  /** 正在发起登录（预检+login 接口，最长数十秒）的计数，期间看门狗同样让行 */
  private pendingLoginStarts = 0;
  private resetInFlight: Promise<boolean> | null = null;

  constructor(protocolUrl: string, opts: DirectProtocolDriverOptions = {}) {
    this.http = new ResilientHttpClient(protocolUrl);
    this.driverName = this.http.isConfigured() ? "direct-protocol" : "unconfigured";
    this.localFreqSettleMs = opts.localFreqSettleMs ?? DEFAULT_LOCAL_FREQ_SETTLE_MS;
    this.protocolResetCooldownMs =
      opts.protocolResetCooldownMs ?? DEFAULT_PROTOCOL_RESET_COOLDOWN_MS;
    this.unknownQrStatusTimeoutMs =
      opts.unknownQrStatusTimeoutMs ?? DEFAULT_UNKNOWN_QR_STATUS_TIMEOUT_MS;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROTOCOL_PROBE_TIMEOUT_MS;
    this.loginTimeoutMs = opts.loginTimeoutMs ?? DEFAULT_PROTOCOL_LOGIN_TIMEOUT_MS;
    this.qrCancelledGraceMs = opts.qrCancelledGraceMs ?? DEFAULT_QR_CANCELLED_GRACE_MS;
    this.customResetProtocol = opts.resetProtocolProcess;
    this.canResetProtocol = opts.canResetProtocol;
  }

  setProtocolResetGuard(guard: () => boolean | Promise<boolean>): void {
    this.canResetProtocol = guard;
  }

  isConfigured(): boolean {
    return this.http.isConfigured();
  }

  getProtocolBaseUrl(): string {
    return this.http.baseUrl;
  }

  async getCaptchaStatus(): Promise<CaptchaStatusResult> {
    if (!this.isConfigured()) {
      return { available: false, running: false, viewerWsPath: "/api/wx/captcha/ws" };
    }
    const data = await this.http
      .requestJson<{ code?: number; running?: boolean; viewerWS?: string }>(
        "/api/capture/status",
        { method: "GET", timeoutMs: 4000 }
      )
      .catch(() => null);
    return {
      available: Boolean(data),
      running: Boolean(data?.running),
      viewerWsPath: "/api/wx/captcha/ws",
    };
  }

  async stopCaptcha(sessionId?: string, opts?: { aborted?: boolean }): Promise<void> {
    if (!this.isConfigured()) return;
    await this.http
      .requestJson("/api/capture/stop", { method: "GET", timeoutMs: 4000 })
      .catch(() => null);
    if (opts?.aborted !== false && sessionId) {
      const meta = this.sessions.get(sessionId);
      const cid =
        meta?.cid || (sessionId.startsWith("proto_") ? sessionId.slice(6) : "");
      if (cid && cid !== "0") {
        await this.http
          .requestJson(`/api/wx/swipvalid_err?cid=${encodeURIComponent(cid)}`, {
            method: "GET",
            timeoutMs: 4000,
          })
          .catch(() => null);
      }
    }
  }

  hasQrSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  discardQrSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private pruneQrSessions(now = Date.now()): void {
    for (const [id, meta] of this.sessions) {
      if (now - meta.updatedAt > PROTOCOL_SESSION_TTL_MS && !this.polls.has(id)) {
        this.sessions.delete(id);
      }
    }
    while (this.sessions.size >= MAX_PROTOCOL_SESSIONS) {
      const oldest = [...this.sessions.keys()].find((id) => !this.polls.has(id));
      if (!oldest) break;
      this.sessions.delete(oldest);
    }
  }

  /** 看门狗/1104 共用的协议重置入口（单容器走 s6 子进程重启，双容器走容器重启） */
  async resetProtocol(): Promise<boolean> {
    if (this.canResetProtocol && !(await this.canResetProtocol())) return false;
    if (this.hasActiveQrLogin()) return false;
    return this.resetProtocolAndAwaitReady();
  }

  private listPending?: Promise<ProtocolListResponse>;
  private listCache?: { value: ProtocolListResponse; until: number };
  private lastValidList?: { value: ProtocolListResponse; at: number };

  private readList(cached = false): Promise<ProtocolListResponse> {
    if (this.listPending) return this.listPending;
    if (cached && this.listCache && this.listCache.until > Date.now()) {
      return Promise.resolve(this.listCache.value);
    }
    this.listCache = undefined;
    const request = this.http
      .requestJson<ProtocolListResponse>("/api/wx/list", {
        method: "GET",
        timeoutMs: this.probeTimeoutMs,
      })
      .then((value) => {
        if (this.listPending === request) {
          if (validAccountList(value)) {
            const now = Date.now();
            this.listCache = { value, until: now + 1000 };
            this.lastValidList = { value, at: now };
          } else {
            this.lastValidList = undefined;
          }
        }
        return value;
      })
      .catch((err) => {
        if (this.listPending === request) {
          this.lastValidList = undefined;
        }
        throw err;
      })
      .finally(() => {
        if (this.listPending === request) this.listPending = undefined;
      });
    this.listPending = request;
    return request;
  }

  private invalidateList(): void {
    this.listCache = undefined;
    this.lastValidList = undefined;
    this.listPending = undefined;
  }

  private extractBaselineFromList(list: ProtocolListResponse) {
    if (!validAccountList(list)) return undefined;
    return {
      baselineWxids: list.users.map((u) => String(u.wxid)),
      baselineOnlineWxids: list.users
        .filter((u) => Number(u.status) === 1)
        .map((u) => String(u.wxid)),
    };
  }

  private async readBaseline(allowWarmSnapshot = false) {
    if (
      allowWarmSnapshot &&
      this.lastValidList &&
      Date.now() - this.lastValidList.at <= WARM_BASELINE_MAX_AGE_MS
    ) {
      return this.extractBaselineFromList(this.lastValidList.value);
    }
    const list = await this.readList();
    return this.extractBaselineFromList(list);
  }

  async isAvailable(timeoutMs: number = this.probeTimeoutMs): Promise<boolean> {
    if (!this.isConfigured()) return false;
    try {
      if (timeoutMs === this.probeTimeoutMs) await this.readList(true);
      else await this.http.requestJson("/api/wx/list", { method: "GET", timeoutMs });
      return true;
    } catch (err) {
      return err instanceof BridgeClientError;
    }
  }

  hasActiveQrLogin(now: number = Date.now()): boolean {
    if (this.pendingLoginStarts > 0) return true;
    for (const meta of this.sessions.values()) {
      if (now - (meta.createdAt ?? meta.updatedAt) > PROTOCOL_SESSION_TTL_MS) continue;
      if (now - meta.updatedAt > 90_000) continue;
      const state = meta.lastState;
      if (
        state === "qr_ready" ||
        state === "scanned" ||
        state === "confirming" ||
        state === "captcha_required" ||
        state === "lan_verify"
      ) {
        return true;
      }
    }
    return false;
  }

  private async requestLoginEndpoint(
    hint: string,
    cleanDeviceName: string,
    headerDeviceName: string
  ): Promise<ProtocolLoginResponse> {
    const sp = new URLSearchParams();
    if (hint) sp.set("w", hint);
    if (cleanDeviceName) sp.set("device_name", cleanDeviceName);
    const query = sp.size > 0 ? `?${sp.toString()}` : "";
    return this.http.requestJson<ProtocolLoginResponse>(`/api/wx/login${query}`, {
      method: "GET",
      timeoutMs: this.loginTimeoutMs,
      ...(headerDeviceName ? { headers: { "X-Trim-Username": headerDeviceName } } : {}),
    });
  }

  private resetProtocolAndAwaitReady(): Promise<boolean> {
    if (this.resetInFlight) return this.resetInFlight;
    const inFlight = this.doResetProtocolAndAwaitReady().finally(() => {
      if (this.resetInFlight === inFlight) this.resetInFlight = null;
    });
    this.resetInFlight = inFlight;
    return inFlight;
  }

  private async doResetProtocolAndAwaitReady(): Promise<boolean> {
    this.invalidateList();
    if (this.customResetProtocol) {
      return this.customResetProtocol();
    }
    let restarted = await restartProtocolContainerIfPresent();
    if (!restarted && this.isConfigured()) {
      await this.http
        .requestJson("/api/app/restart", { method: "GET", timeoutMs: 25_000 })
        .then(() => {
          restarted = true;
        })
        .catch(() => null);
    }
    if (!restarted) return false;
    await new Promise((r) => setTimeout(r, 900));
    const deadline = Date.now() + Math.max(20_000, this.probeTimeoutMs * 2);
    while (Date.now() < deadline) {
      if (await this.isAvailable(Math.min(this.probeTimeoutMs, 10_000))) return true;
      await new Promise((r) => setTimeout(r, 350));
    }
    return true;
  }

  async startQrLogin(
    wxidHint?: string,
    deviceName?: string,
    opts?: { forceFreshQr?: boolean }
  ): Promise<QrLoginStartResult> {
    this.pendingLoginStarts += 1;
    try {
      return await this.startQrLoginInner(wxidHint, deviceName, opts);
    } finally {
      this.pendingLoginStarts -= 1;
    }
  }

  private async startQrLoginInner(
    wxidHint?: string,
    deviceName?: string,
    opts?: { forceFreshQr?: boolean }
  ): Promise<QrLoginStartResult> {
    const cleanHint = wxidHint?.trim() || "";
    const cleanDeviceName = deviceName?.trim() || "";
    const headerDeviceName = cleanDeviceName ? toHeaderSafeDeviceName(cleanDeviceName) : "";
    const forceFreshQr = Boolean(opts?.forceFreshQr);

    // 若后台观察器 8 秒内刚拿到过合法账号列表，直接复用该热基线并发起登录（立省 3~6s 串行 list 等待）；
    // 冷启动或刚登出时则走 probeTimeoutMs 同步探活并记录基线。
    let baseline;
    if (this.isConfigured()) {
      try {
        baseline = await this.readBaseline(true);
      } catch (err) {
        if (err instanceof BridgeUnavailableError && err.reason !== "invalid_json") {
          throw new BridgeUnavailableError(
            "微信协议网关尚未就绪（协议服务无响应，单容器模式下看门狗会自动重启，请稍后重试；飞牛用户请确认原生「微备份」已停用、20365 端口未被占用）",
            err.reason
          );
        }
      }
    }

    let effectiveHint = cleanHint;
    let data = await this.requestLoginEndpoint(effectiveHint, cleanDeviceName, headerDeviceName);

    if (
      forceFreshQr &&
      effectiveHint &&
      data.code === 1 &&
      !data.qr &&
      (Number(data.status) === 1 || Number(data.status) === 10)
    ) {
      await this.http
        .requestJson(`/api/wx/logout?w=${encodeURIComponent(effectiveHint)}`, {
          method: "GET",
          timeoutMs: 6000,
        })
        .catch(() => null);
      if (this.localFreqSettleMs > 0) {
        await new Promise((r) => setTimeout(r, this.localFreqSettleMs));
      }
      this.invalidateList();
      baseline = await this.readBaseline(false).catch(() => undefined);
      effectiveHint = "";
      data = await this.requestLoginEndpoint("", cleanDeviceName, headerDeviceName);
    }

    if (data.code === 1104 && !(Number(data.freq_qr_time || 0) > 0)) {
      if (
        data.code === 1104 &&
        !(Number(data.freq_qr_time || 0) > 0) &&
        Date.now() - this.lastProtocolResetAt >= this.protocolResetCooldownMs
      ) {
        let allowReset = true;
        if (this.canResetProtocol && !(await this.canResetProtocol())) {
          allowReset = false;
          appLogStore.warn(
            "app",
            "检测到备份或协议解密整理任务正在进行，已跳过 1104 协议容器自动重启以保护进行中的上传数据"
          );
        }
        if (allowReset && this.isConfigured()) {
          try {
            const listData = await this.readList();
            if (
              !validAccountList(listData) ||
              listData.users.some(
                (u) => u.backup_status == null || !Number.isFinite(Number(u.backup_status))
              )
            ) {
              throw new Error("无效账号列表");
            }
            if (
              listData.users.some((u) => {
                const phase = mapProtocolBackupPhase(u.backup_status);
                return (
                  phase === "transferring" || phase === "parsing" || phase === "finalizing"
                );
              })
            ) {
              allowReset = false;
              appLogStore.warn(
                "app",
                "协议网关仍有账号处于传输/解密整理阶段，已跳过 1104 自动重启"
              );
            }
          } catch {
            allowReset = false;
            appLogStore.warn("app", "无法核实协议备份状态，已跳过 1104 自动重启");
          }
        }
        if (allowReset) {
          appLogStore.info(
            "app",
            "检测到协议网关本地二维码频控锁 (1104)，正在自动重置协议进程以释放内存限流计数..."
          );
          const resetOk = await this.resetProtocolAndAwaitReady();
          if (resetOk) {
            this.lastProtocolResetAt = Date.now();
            effectiveHint = "";
            data = await this.requestLoginEndpoint("", cleanDeviceName, headerDeviceName);
          } else {
            // 重启未成功时仅短退避 10s，避免把用户锁死在 90s 冷却 + 180s 倒计时里
            this.lastProtocolResetAt =
              Date.now() - Math.max(0, this.protocolResetCooldownMs - 10_000);
          }
        }
      }
    }

    if (data.code !== 1) {
      if (data.code === 1104) {
        const freqMin = Number(data.freq_qr_time || 0);
        const hasUpstreamFreq = Number.isFinite(freqMin) && freqMin > 0;
        const retryAfterSec = hasUpstreamFreq
          ? Math.max(30, Math.round(freqMin * 60))
          : 15;
        const msg = hasUpstreamFreq
          ? `获取二维码过于频繁，请 ${retryAfterSec} 秒后再试`
          : `协议端二维码请求冷却中，请 ${retryAfterSec} 秒后点击刷新重试`;
        throw new BridgeRateLimitError(msg, retryAfterSec);
      }
      const errMsg = data.msg || "获取二维码失败";
      throw new BridgeClientError(errMsg, 400);
    }

    const now = Date.now();
    this.pruneQrSessions(now);
    const rawCid = data.cid === undefined || data.cid === null ? "" : String(data.cid).trim();
    const rawStatus =
      data.status === undefined || data.status === null || data.status === ""
        ? Number.NaN
        : Number(data.status);
    if (!data.qr && rawStatus === -2) {
      throw new BridgeClientError("暂不支持当前账号扫码登录", 400);
    }
    if (!data.qr && rawStatus === -1) {
      throw new BridgeClientError(QUOTA_REJECTED_MESSAGE, 400);
    }

    const issuedFreshQr = Boolean(data.qr);
    const isPushLogin = !issuedFreshQr && rawStatus === 2;
    const directOnlineWxid = typeof data.wxid === "string" ? data.wxid.trim() : "";
    const isImmediateOnline = Boolean(
      !issuedFreshQr && (effectiveHint || directOnlineWxid) && (rawStatus === 1 || rawStatus === 10)
    );

    if (
      !issuedFreshQr &&
      !isPushLogin &&
      !isImmediateOnline &&
      (rawStatus === 0 || Number.isNaN(rawStatus))
    ) {
      const detail =
        data.msg && data.msg.trim().toLowerCase() !== "ok"
          ? data.msg.trim()
          : "协议网关未能从微信服务器获取登录二维码，请检查容器外网连通性后重试";
      throw new BridgeUnavailableError(detail, "empty_qr");
    }

    const cid = rawCid && rawCid !== "0" ? rawCid : "";
    const preferredSessionId = cid ? `proto_${cid}` : "";
    const sessionId =
      preferredSessionId && !this.sessions.has(preferredSessionId)
        ? preferredSessionId
        : `qr_${randomUUID()}`;
    const expiresSec = Number(data.qr_expired || 240);
    const state: LoginQrState = issuedFreshQr
      ? "qr_ready"
      : isPushLogin
      ? "scanned"
      : isImmediateOnline
      ? "already_online"
      : mapProtocolQrState(data.status);

    this.invalidateList();
    this.sessions.set(sessionId, {
      cid,
      wxidHint: cleanHint,
      statusWxid: effectiveHint,
      deviceName: cleanDeviceName || undefined,
      pushLogin: isPushLogin,
      updatedAt: now,
      createdAt: now,
      lastState: state,
      lastRawStatus:
        data.status === undefined || data.status === null || data.status === ""
          ? "missing"
          : String(data.status),
      unknownStatusSince:
        !issuedFreshQr && !isPushLogin && !isKnownProtocolQrStatus(data.status) ? now : undefined,
      restartCount: 0,
      forceFreshQr: forceFreshQr && !issuedFreshQr,
      ...baseline,
      sawScannedOrConfirming:
        state === "scanned" || (state === "confirming" && isKnownProtocolQrStatus(data.status)),
      sawConfirming: state === "confirming" && isKnownProtocolQrStatus(data.status),
      forceFreshQrRequested: forceFreshQr,
    });

    const customStartMsg =
      data.msg && String(data.msg).trim().toLowerCase() !== "ok" ? String(data.msg).trim() : undefined;
    return {
      sessionId,
      qrData: String(data.qr || ""),
      expiresAt: now + (Number.isFinite(expiresSec) && expiresSec > 0 ? expiresSec : 240) * 1000,
      state,
      ...(isPushLogin ? { pushLogin: true } : {}),
      ...(customStartMsg ? { message: customStartMsg } : {}),
    };
  }

  async listRemoteAccounts(): Promise<RemoteAccountDescriptor[]> {
    if (!this.isConfigured()) return [];
    const listRes = await this.readList(true);
    if (!validAccountList(listRes)) {
      throw new BridgeUnavailableError("协议账号列表无效", "invalid_response");
    }
    const users = listRes.users.map((u) => stripCommercialFields(u) as ProtocolUserRaw);
    const out: RemoteAccountDescriptor[] = [];
    for (const u of users) {
      const wxid = String(u.wxid || "").trim();
      if (!wxid) continue;
      const haveChat = typeof u.have_chat === "boolean" ? u.have_chat : undefined;
      const transferMode = u.transfer_mode ? String(u.transfer_mode) : undefined;
      const backup: RemoteBackupStatus = {
        phase: mapProtocolBackupPhase(u.backup_status),
        proc: normalizeProgressRatio(u.backup_proc),
        proc1: normalizeProgressRatio(u.proc1),
        proc2: normalizeProgressRatio(u.proc2),
        proc3: normalizeProgressRatio(u.proc3),
        speedBps: Math.max(0, Number(u.speed || 0) || 0),
        etaMs: Math.max(0, Number(u.remaining_time || 0) || 0),
        transferredCount: Math.max(0, Number(u.index || 0) || 0),
        totalCount: Math.max(0, Number(u.total || 0) || 0),
        msg: typeof u.backup_msg === "string" ? u.backup_msg.trim() : "",
        transferMode,
        haveChat,
        rawStatus:
          u.backup_status === undefined || u.backup_status === null || u.backup_status === ""
            ? undefined
            : Number.isFinite(Number(u.backup_status))
            ? Number(u.backup_status)
            : undefined,
        rawCode:
          u.code === undefined || u.code === null || u.code === ""
            ? undefined
            : Number.isFinite(Number(u.code))
            ? Number(u.code)
            : undefined,
      };
      out.push({
        wxid,
        nickname: String(u.nickname || wxid),
        alias: u.alias ? String(u.alias) : undefined,
        head: String(u.head || ""),
        status: Number(u.status) === 1 ? 1 : 0,
        have_chat: haveChat,
        transfer_mode: transferMode,
        last_time: Math.max(0, Number(u.last_time || 0) || 0),
        last_size: Math.max(0, Number(u.last_size || 0) || 0),
        backup,
      });
    }
    return out;
  }

  private async resolveProtocolAccount(
    meta: ProtocolQrMeta,
    data: ProtocolStatusResponse,
    opts?: { retryOnEmpty?: boolean }
  ): Promise<{ account?: QrLoginPollResult["account"]; online: boolean }> {
    const directWxid = String(data.wxid || data.w || "");
    const hintWxid = String(meta.wxidHint || "");
    if (directWxid && (!hintWxid || directWxid === hintWxid) && data.nickname && data.head) {
      return {
        account: {
          wxid: directWxid,
          nickname: String(data.nickname),
          alias: data.alias ? String(data.alias) : undefined,
          head: String(data.head || ""),
        },
        online: true,
      };
    }
    if (directWxid && hintWxid && directWxid !== hintWxid) {
      return { account: undefined, online: false };
    }

    const matchFromList = (
      listRes: ProtocolListResponse,
      requireNewlyOnlineWhenUntargeted: boolean
    ): { account?: QrLoginPollResult["account"]; online: boolean; matched: boolean } => {
      const users = (listRes.users ?? []).map((u) => stripCommercialFields(u) as ProtocolUserRaw);
      const onlineUsers = users.filter((u) => Number(u.status) === 1 && u.wxid);
      const hintUser = hintWxid ? users.find((u) => u.wxid === hintWxid) : undefined;
      const directUser = directWxid ? users.find((u) => u.wxid === directWxid) : undefined;

      const hasExplicitTarget = Boolean(hintWxid || directWxid);
      const nicknameMatches =
        !hasExplicitTarget && data.nickname
          ? users.filter((u) => u.nickname === data.nickname)
          : [];
      let untargetedCandidate: ProtocolUserRaw | undefined;
      if (!hasExplicitTarget) {
        if (requireNewlyOnlineWhenUntargeted && meta.baselineOnlineWxids) {
          const prevSet = new Set(meta.baselineOnlineWxids);
          const freshOnline = onlineUsers.filter((u) => !prevSet.has(String(u.wxid)));
          if (freshOnline.length === 1) {
            untargetedCandidate = freshOnline[0];
          }
        } else {
          untargetedCandidate =
            onlineUsers.length === 1
              ? onlineUsers[0]
              : users.length === 1
              ? users[0]
              : undefined;
        }
      }
      const matched =
        directUser ||
        hintUser ||
        (nicknameMatches.length === 1 ? nicknameMatches[0] : undefined) ||
        untargetedCandidate;

      const resolvedWxid = String(directWxid || matched?.wxid || "");
      if (!resolvedWxid) {
        return { account: undefined, online: false, matched: false };
      }
      return {
        account: {
          wxid: resolvedWxid,
          nickname: String(data.nickname || matched?.nickname || resolvedWxid),
          alias: data.alias
            ? String(data.alias)
            : matched?.alias
            ? String(matched.alias)
            : undefined,
          head: String(data.head || matched?.head || ""),
        },
        online: Number(matched?.status) === 1,
        matched: Boolean(matched),
      };
    };

    if (
      this.lastValidList &&
      Date.now() - this.lastValidList.at <= 2_500 &&
      validAccountList(this.lastValidList.value)
    ) {
      const warmResolved = matchFromList(this.lastValidList.value, true);
      if (warmResolved.matched && warmResolved.online && warmResolved.account?.wxid) {
        return { account: warmResolved.account, online: true };
      }
    }

    const retryDelays = opts?.retryOnEmpty ? [150, 300] : [];
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      const listRes = await this.readList();
      if (!validAccountList(listRes)) {
        throw new BridgeUnavailableError("协议账号列表无效", "invalid_response");
      }
      const resolved = matchFromList(
        listRes,
        Boolean(meta.baselineOnlineWxids && meta.baselineOnlineWxids.length > 0)
      );
      if (
        resolved.account?.wxid &&
        (resolved.matched || !opts?.retryOnEmpty || attempt === retryDelays.length)
      ) {
        return { account: resolved.account, online: resolved.online };
      }
      if (attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      }
    }
    return { account: undefined, online: false };
  }

  private matchClaimFromList(
    meta: ProtocolQrMeta,
    data: ProtocolStatusResponse,
    list: ProtocolListResponse & { users: ProtocolUserRaw[] },
    opts?: { onlineOnly?: boolean; silentOnMiss?: boolean }
  ): QrLoginPollResult | undefined {
    const logCid = meta.cid || "push";
    const fail = (reason: string) => {
      if (!opts?.silentOnMiss) {
        appLogStore.warn("app", `扫码登录认领失败 cid=${logCid} reason=${reason}`);
      }
      return undefined;
    };
    const users = list.users.map((u) => stripCommercialFields(u) as ProtocolUserRaw);
    const online = users.filter((u) => Number(u.status) === 1);
    const eligible = meta.sawScannedOrConfirming || meta.sawReadyBeforeCancel;
    const baseline = meta.baselineWxids && new Set(meta.baselineWxids);
    const isNewOffline = (u: ProtocolUserRaw) =>
      !opts?.onlineOnly &&
      eligible &&
      baseline &&
      !baseline.has(String(u.wxid)) &&
      Number(u.status) !== 1;
    const hint = meta.wxidHint;
    const direct = String(data.wxid || data.w || "");
    let matched: ProtocolUserRaw | undefined;
    if (hint || direct) {
      const target = users.find((u) => u.wxid === (hint || direct));
      const alias = String(target?.alias || data.alias || "").trim();
      const conflict = hint && direct && hint !== direct;
      const candidates = users.filter(
        (u) =>
          (!conflict && u === target) ||
          (alias && (!conflict || u.wxid === direct) && String(u.alias || "").trim() === alias)
      );
      const active = candidates.filter((u) => Number(u.status) === 1);
      if (target && !conflict && active.includes(target)) matched = target;
      else if (active.length === 1) matched = active[0];
      else if (!active.length && !opts?.onlineOnly) {
        const offline = candidates.filter(isNewOffline);
        if (offline.length === 1) matched = offline[0];
      }
      if (
        !matched ||
        (meta.forceFreshQrRequested &&
          (!meta.baselineOnlineWxids || meta.baselineOnlineWxids.includes(String(matched.wxid))))
      ) {
        return fail(
          `target_status status=${target?.status ?? "missing"} baseline=${meta.baselineWxids ? "known" : "missing"}`
        );
      }
    } else {
      if (!eligible) return fail("no_scan");
      if (
        [...this.sessions.values()].some(
          (other) =>
            other !== meta &&
            !other.wxidHint &&
            Date.now() - other.updatedAt <= 90_000 &&
            Date.now() - (other.createdAt ?? other.updatedAt) < PROTOCOL_SESSION_TTL_MS &&
            (other.lastState === "qr_ready" ||
              other.lastState === "scanned" ||
              other.lastState === "confirming")
        )
      ) {
        return fail("concurrent_login");
      }
      if (!meta.baselineOnlineWxids) {
        if (!meta.sawConfirming || online.length !== 1) {
          return fail(`baseline_missing online=${online.length}`);
        }
        matched = online[0];
      } else {
        const previouslyOnline = new Set(meta.baselineOnlineWxids);
        const fresh = online.filter((u) => !previouslyOnline.has(String(u.wxid)));
        const offline = users.filter(isNewOffline);
        if (fresh.length === 1) matched = fresh[0];
        else if (!fresh.length && !opts?.onlineOnly && offline.length === 1) matched = offline[0];
        else return fail(`new_online count=${fresh.length} new_offline=${offline.length}`);
      }
    }
    if (!matched?.wxid) return fail("missing_wxid");
    const accountOnline = Number(matched.status) === 1;
    if (opts?.onlineOnly && !accountOnline) return undefined;
    appLogStore.info(
      "app",
      `扫码登录认领成功 cid=${logCid} wxid=${matched.wxid} status=${matched.status}`
    );
    return {
      state: eligible || !accountOnline ? "confirmed" : "already_online",
      accountOnline,
      ...(meta.pushLogin ? { pushLogin: true } : {}),
      message: accountOnline
        ? "登录已确认，账号已同步上线"
        : "已关联离线账号，请从账号列表重新登录",
      account: {
        wxid: String(matched.wxid),
        nickname: String(matched.nickname || matched.wxid),
        alias: matched.alias ? String(matched.alias) : undefined,
        head: String(matched.head || ""),
      },
    };
  }

  private async claimAccount(
    meta: ProtocolQrMeta,
    data: ProtocolStatusResponse
  ): Promise<QrLoginPollResult | undefined> {
    const logCid = meta.cid || "push";
    let list;
    try {
      list = await this.readList();
    } catch (err) {
      appLogStore.warn(
        "app",
        `扫码登录认领失败 cid=${logCid} reason=${
          err instanceof BridgeUnavailableError && err.reason === "timeout"
            ? "list_timeout"
            : "list_failed"
        }`
      );
      return undefined;
    }
    if (!validAccountList(list)) {
      appLogStore.warn("app", `扫码登录认领失败 cid=${logCid} reason=list_failed invalid_response`);
      return undefined;
    }
    return this.matchClaimFromList(meta, data, list);
  }

  private readonly polls = new Map<string, Promise<QrLoginPollResult>>();

  pollQrLogin(sessionId: string): Promise<QrLoginPollResult> {
    const pending = this.polls.get(sessionId);
    if (pending) return pending;
    const task = this.pollQrLoginInner(sessionId).finally(() => this.polls.delete(sessionId));
    this.polls.set(sessionId, task);
    return task;
  }

  private async pollQrLoginInner(sessionId: string): Promise<QrLoginPollResult> {
    const meta = this.sessions.get(sessionId);
    if (!meta) {
      return { state: "expired", message: "会话已过期，请刷新二维码" };
    }
    const now = Date.now();
    if (now - (meta.createdAt ?? meta.updatedAt) >= PROTOCOL_SESSION_TTL_MS) {
      const claimed = await this.claimAccount(meta, {});
      this.sessions.delete(sessionId);
      return claimed ?? { state: "expired", message: "会话已过期，请刷新二维码" };
    }

    this.sessions.delete(sessionId);
    meta.updatedAt = now;
    this.sessions.set(sessionId, meta);

    const queryWxid = meta.statusWxid !== undefined ? meta.statusWxid : meta.wxidHint;
    const sp = new URLSearchParams({
      cid: meta.pushLogin ? "" : meta.cid,
      ...(queryWxid ? { w: queryWxid } : {}),
    });
    const data = await this.http.requestJson<ProtocolStatusResponse>(
      `/api/wx/status?${sp.toString()}`,
      { method: "GET", timeoutMs: this.probeTimeoutMs }
    );
    const hasMissingStatus =
      data.status === undefined || data.status === null || data.status === "";
    const rawStatusText = hasMissingStatus ? "missing" : String(data.status);
    const rawNum = hasMissingStatus ? Number.NaN : Number(data.status);
    const knownStatus = !hasMissingStatus && isKnownProtocolQrStatus(data.status);

    const isPushWaiting = !data.qr && rawNum === 2 && Boolean(meta.pushLogin || queryWxid);
    if (isPushWaiting) {
      meta.pushLogin = true;
    }

    let state: LoginQrState = isPushWaiting ? "scanned" : mapProtocolQrState(data.status);

    if (meta.lastRawStatus !== rawStatusText) {
      appLogStore.info(
        "app",
        `扫码登录状态变化 cid=${meta.cid || "push"} raw_status=${rawStatusText} state=${state}` +
          (meta.wxidHint ? ` target=${meta.wxidHint}` : "")
      );
      if (!knownStatus) {
        appLogStore.warn(
          "app",
          `扫码登录收到未知协议状态码 cid=${meta.cid || "push"} raw_status=${rawStatusText}` +
            (meta.wxidHint ? ` target=${meta.wxidHint}` : "")
        );
      }
    }
    if (rawNum !== 13 && rawNum !== 14) {
      meta.cancelledGraceSince = undefined;
      meta.sawReadyBeforeCancel = false;
    } else if (rawNum === 14 && meta.lastRawStatus === "10" && !meta.sawScannedOrConfirming) {
      meta.sawReadyBeforeCancel = true;
    }
    meta.lastRawStatus = rawStatusText;

    if (!knownStatus) {
      meta.unknownStatusSince ??= now;
      if (now - meta.unknownStatusSince > this.unknownQrStatusTimeoutMs) {
        const claimed = await this.claimAccount(meta, data);
        this.sessions.delete(sessionId);
        return (
          claimed ?? {
            state: "error",
            message:
              `协议端返回未知登录状态（raw_status=${rawStatusText}），等待超时，` +
              "请从账号列表点击重新登录",
          }
        );
      }
      // 尚未扫码前若收到瞬态 status=0/空值，保持当前二维码展示而不跳变为“正在确认登录结果”
      state =
        rawNum === 0 && !data.qr && meta.lastState === "qr_ready" && !meta.sawScannedOrConfirming
          ? "qr_ready"
          : "confirming";
    } else {
      meta.unknownStatusSince = undefined;
    }

    if (knownStatus && (state === "scanned" || state === "confirming")) {
      meta.sawScannedOrConfirming = true;
      if (state === "confirming") meta.sawConfirming = true;
    }

    let account: QrLoginPollResult["account"];
    let accountOnline: boolean | undefined;
    let fallbackMsg: string | undefined;

    if (isPushWaiting) {
      fallbackMsg = "已向手机微信发送登录确认通知，请在手机端点击确认登录";
    }

    const reportedWxid = String(data.wxid || data.w || "").trim();
    if (
      meta.wxidHint &&
      reportedWxid &&
      reportedWxid !== meta.wxidHint &&
      rawNum === 17
    ) {
      this.sessions.delete(sessionId);
      return { state: "error", targetMismatch: true, message: "账号与登录目标不匹配，请重新扫码" };
    }

    if (rawNum === -1) {
      // WxBackup 在免费配额耗尽时写入 `<cid>:expire` 并返回 status=-1；
      // 先尝试一次账号列表认领（防止协议侧其实已上线），未认领到则立即明确报错，绝不空转等待 180s。
      const claimed = await this.claimAccount(meta, data);
      this.sessions.delete(sessionId);
      if (claimed) {
        return claimed;
      }
      return {
        state: "error",
        ...(meta.pushLogin ? { pushLogin: true } : {}),
        message: QUOTA_REJECTED_MESSAGE,
      };
    }

    if (rawNum === 17) {
      const resolved = await this.resolveProtocolAccount(meta, data);
      account = resolved.account;
      accountOnline = resolved.online;
      if (!account?.wxid && meta.wxidHint) {
        account = { wxid: meta.wxidHint, nickname: meta.wxidHint, head: "" };
        accountOnline = false;
      }
      if (account?.wxid && resolved.online && !meta.forceFreshQr) {
        state = "already_online";
        fallbackMsg = "该微信号已在协议端在线，已自动接入本地账号列表";
        this.sessions.delete(sessionId);
      } else if (account?.wxid && (meta.restartCount ?? 0) >= MAX_QR_RESTARTS_ON_STATUS_17) {
        state = "error";
        fallbackMsg =
          "该微信号已在协议端存在，但多次定向重登未被接受，请从账号列表点击重新登录";
        this.sessions.delete(sessionId);
      } else if (account?.wxid) {
        try {
          const restarted = await this.startQrLogin(account.wxid, meta.deviceName);
          const nextMeta = this.sessions.get(restarted.sessionId);
          if (restarted.sessionId !== sessionId) {
            this.sessions.delete(restarted.sessionId);
          }
          if (restarted.state === "already_online") {
            this.sessions.delete(sessionId);
          } else if (nextMeta) {
            nextMeta.createdAt = meta.createdAt ?? meta.updatedAt;
            nextMeta.restartCount = (meta.restartCount ?? 0) + 1;
            nextMeta.lastRawStatus = meta.lastRawStatus;
            this.sessions.set(sessionId, nextMeta);
          }
          return {
            state: restarted.state,
            qrData: restarted.qrData || undefined,
            expiresAt: restarted.expiresAt,
            account,
            accountOnline: restarted.state === "already_online",
            ...(restarted.pushLogin ? { pushLogin: true } : {}),
            message:
              restarted.state === "scanned"
                ? "已在协议端关联该账号，请在手机微信点击确认登录"
                : restarted.state === "already_online"
                ? "账号已在线，正在接入..."
                : "已在协议端关联该账号，请扫描重登二维码完成登录",
          };
        } catch (err) {
          state = "error";
          appLogStore.warn(
            "app",
            "协议定向重登失败",
            err instanceof Error ? err.message : undefined
          );
          fallbackMsg = "已在本地同步该账号，请从账号列表点击重新登录";
          this.sessions.delete(sessionId);
        }
      } else {
        state = "error";
        fallbackMsg = "该微信号已在协议端存在，请从账号列表中点击重新登录";
        this.sessions.delete(sessionId);
      }
    } else if (rawNum === 14 || rawNum === 13) {
      const claimed = await this.claimAccount(meta, data);
      if (claimed) {
        this.sessions.delete(sessionId);
        return claimed;
      }
      if (meta.sawScannedOrConfirming || meta.sawReadyBeforeCancel) {
        meta.cancelledGraceSince ??= now;
        const graceMs =
          meta.sawConfirming || meta.sawReadyBeforeCancel
            ? this.qrCancelledGraceMs
            : Math.min(this.qrCancelledGraceMs, 15_000);
        if (now - meta.cancelledGraceSince < graceMs) {
          state = "confirming";
          fallbackMsg = "正在确认登录结果，等待协议端同步账号...";
        } else {
          state = rawNum === 14 ? "cancelled" : "timeout";
          this.sessions.delete(sessionId);
        }
      } else {
        this.sessions.delete(sessionId);
      }
    } else if (rawNum === 15) {
      fallbackMsg = "请使用匹配的微信账号扫码登录";
      this.sessions.delete(sessionId);
    } else if (rawNum === 18) {
      fallbackMsg = "当前微信客户端版本过低，请升级手机微信后重试";
      this.sessions.delete(sessionId);
    } else if (state === "confirmed" || state === "already_online") {
      const resolved = await this.resolveProtocolAccount(meta, data, { retryOnEmpty: true });
      account = resolved.account;
      accountOnline = resolved.online;
      if (account?.wxid) {
        this.invalidateList();
        this.sessions.delete(sessionId);
      }
    } else if (state === "confirming" && meta.cancelledGraceSince === undefined) {
      meta.confirmingSince ??= now;
      if (
        now - meta.confirmingSince >= 1_500 &&
        (Boolean(meta.wxidHint) || Array.isArray(meta.baselineOnlineWxids)) &&
        this.lastValidList &&
        now - this.lastValidList.at <= 3_000 &&
        validAccountList(this.lastValidList.value)
      ) {
        const earlyClaimed = this.matchClaimFromList(meta, data, this.lastValidList.value, {
          onlineOnly: true,
          silentOnMiss: true,
        });
        if (earlyClaimed && earlyClaimed.accountOnline && earlyClaimed.account?.wxid) {
          this.invalidateList();
          this.sessions.delete(sessionId);
          return earlyClaimed;
        }
      }
      if (
        now - meta.confirmingSince >= 1_500 &&
        !this.listPending &&
        now - (meta.lastConfirmingProbeAt ?? 0) >= 2_400
      ) {
        meta.lastConfirmingProbeAt = now;
        void this.readList().catch(() => undefined);
      }
    }

    if (state !== "confirming") {
      meta.confirmingSince = undefined;
    }

    meta.lastState = state;

    const rawMsg =
      (data.err && String(data.err).trim()) ||
      (data.msg && String(data.msg).trim().toLowerCase() !== "ok"
        ? String(data.msg).trim()
        : "") ||
      fallbackMsg;

    return {
      state,
      qrData: data.qr ? String(data.qr) : undefined,
      expiresAt: data.qr_expired ? Date.now() + Number(data.qr_expired) * 1000 : undefined,
      message:
        state === "confirming" && meta.cancelledGraceSince !== undefined ? fallbackMsg : rawMsg,
      accountOnline,
      ...(meta.pushLogin ? { pushLogin: true } : {}),
      account,
    };
  }

  async getAccountConnection(wxid: string): Promise<{ state: AccountConnState; reason?: string }> {
    const listRes = await this.readList(true);
    if (!validAccountList(listRes)) {
      throw new BridgeUnavailableError("协议账号列表无效", "invalid_response");
    }
    const u = listRes.users.find((item) => item.wxid === wxid);
    return {
      state: u && Number(u.status) === 1 ? "online" : "offline",
    };
  }

  async logout(wxid: string): Promise<void> {
    if (!this.isConfigured() || !wxid) return;
    const data = await this.http.requestJson<{ code?: number; msg?: string }>(
      `/api/wx/logout?w=${encodeURIComponent(wxid)}`,
      {
        method: "GET",
        timeoutMs: 8000,
      }
    );
    if (
      data.code !== undefined &&
      data.code !== 1 &&
      data.code !== 1102 &&
      data.code !== 1103
    ) {
      throw new BridgeClientError(data.msg || `协议端退出登录失败 (${data.code})`, 400);
    }
    this.invalidateList();
  }

  async deleteAccount(wxid: string): Promise<void> {
    if (!this.isConfigured() || !wxid) return;
    await this.http.requestJson(`/api/wx/del?w=${encodeURIComponent(wxid)}`, {
      method: "GET",
      timeoutMs: 15_000,
    });
    this.invalidateList();
  }

  async pollRemoteBackup(wxid: string, signal?: AbortSignal): Promise<RemoteBackupStatus> {
    return pollProtocolRemoteBackup(this.http, wxid, signal);
  }

  async prepareRemoteBackup(
    wxid: string,
    signal?: AbortSignal
  ): Promise<RemoteBackupPrepareResult> {
    return prepareProtocolRemoteBackup(this.http, wxid, signal);
  }

  async abortRemoteBackup(wxid: string): Promise<void> {
    return abortProtocolRemoteBackup(this.http, wxid);
  }

  async configureAccountKey(
    wxid: string,
    opts: { passphrase?: string; rawKey?: string }
  ): Promise<{ verifiedDbs: number }> {
    const res = await configureProtocolAccountKey(this.http, wxid, opts);
    this.invalidateList();
    return res;
  }

  async listRemoteSessions(wxid: string): Promise<RemoteSessionDescriptor[]> {
    return listProtocolRemoteSessions(this.http, wxid);
  }

  async *streamSessionMessages(
    wxid: string,
    sessWxid: string,
    cursor: SyncMessageCursor,
    signal?: AbortSignal
  ): AsyncGenerator<StreamMessagesChunk> {
    yield* streamProtocolSessionMessages(this.http, wxid, sessWxid, cursor, signal);
  }

  async startRemoteRestore(
    wxid: string,
    sessionIds: string[],
    signal?: AbortSignal
  ): Promise<RemoteRestoreStatus> {
    return startProtocolRemoteRestore(this.http, wxid, sessionIds, signal);
  }

  async pollRemoteRestore(wxid: string, signal?: AbortSignal): Promise<RemoteRestoreStatus> {
    return pollProtocolRemoteRestore(this.http, wxid, signal);
  }

  async abortRemoteRestore(wxid: string): Promise<void> {
    return abortProtocolRemoteRestore(this.http, wxid);
  }
}
