import { randomUUID } from "node:crypto";
import { appLogStore, loginLogId } from "../core/logger.js";
import { restartProtocolContainerIfPresent } from "../docker/dockerEngineClient.js";
import type { AccountConnState, LoginQrState } from "../shared/constants.js";
import {
  isKnownProtocolQrStatus,
  protocolQrNumber,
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
  return list?.code === 1 && Array.isArray(list.users) &&
    new Set(list.users.map((u) => u?.wxid)).size === list.users.length && list.users.every((u) =>
    typeof u?.wxid === "string" && u.wxid.trim() && u.wxid.trim() === u.wxid &&
    (typeof u.status === "number" || typeof u.status === "string") &&
    String(u.status).trim() && Number.isFinite(Number(u.status))
  );
}

function loginDiagnostics(data: ProtocolStatusResponse) {
  // 自由文本、cid 乃至错误正文都可能携带未出现在本次响应字段中的账号。
  const clean = (value: unknown) => value == null || value === "" ? "-"
    : typeof value === "number" || value === "ok" ? String(value) : loginLogId(value);
  return `code=${clean(data.code)} err=${clean(data.err)} msg=${clean(data.msg)}`;
}

function qrLifetime(value: unknown): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, PROTOCOL_SESSION_TTL_MS) : 240_000;
}

const MAX_PROTOCOL_SESSIONS = 64;
const PROTOCOL_SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_LOCAL_FREQ_SETTLE_MS = 3200;
const DEFAULT_PROTOCOL_RESET_COOLDOWN_MS = 90_000;
const DEFAULT_UNKNOWN_QR_STATUS_TIMEOUT_MS = 90_000;
const MAX_QR_RESTARTS_ON_STATUS_17 = 2;
/** 慢 NAS 上 /api/wx/list 正常响应就要 3-6s，探活超时必须远大于此，否则看门狗误杀慢进程 */
export const DEFAULT_PROTOCOL_PROBE_TIMEOUT_MS = 15_000;
export const DEFAULT_PROTOCOL_LOGIN_TIMEOUT_MS = 60_000;
export const DEFAULT_QR_CANCELLED_GRACE_MS = 180_000;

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
    this.qrCancelledGraceMs = Math.min(opts.qrCancelledGraceMs ?? DEFAULT_QR_CANCELLED_GRACE_MS, DEFAULT_QR_CANCELLED_GRACE_MS);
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

  private captureProbe?: { until: number; result: Promise<CaptchaStatusResult> };

  getCaptchaStatus(): Promise<CaptchaStatusResult> {
    if (this.captureProbe && this.captureProbe.until > Date.now()) return this.captureProbe.result;
    const result = this.readCapture();
    this.captureProbe = { until: Date.now() + 4000, result };
    return result;
  }

  private async readCapture(): Promise<CaptchaStatusResult> {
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
      available: typeof data?.running === "boolean" && (data.code == null || data.code === 1),
      running: data?.running === true && (data.code == null || data.code === 1),
      viewerWsPath: "/api/wx/captcha/ws",
    };
  }

  private legacyCaptchaCid(sessionId: string): string | undefined {
    // 旧版直接暴露数字 cid。已有或正在创建本地会话时，禁止绕过本地 ID 停止投屏。
    if (this.sessions.size || this.pendingLoginStarts) return undefined;
    return /^proto_([0-9]+)$/.exec(sessionId)?.[1];
  }

  async stopCaptcha(sessionId?: string, opts?: { aborted?: boolean }): Promise<void> {
    if (!this.isConfigured()) return;
    const abortId = opts?.aborted !== false ? sessionId : undefined;
    const meta = abortId ? this.sessions.get(abortId) : undefined;
    const legacyCid = abortId && !meta ? this.legacyCaptchaCid(abortId) : undefined;
    if (abortId && !meta && !legacyCid) return;
    if ([...this.sessions].some(([id, other]) =>
      id !== sessionId && other.lastState === "captcha_required" && Date.now() - other.updatedAt < 90_000
    )) return;
    this.captureProbe = undefined;
    await this.http
      .requestJson("/api/capture/stop", { method: "GET", timeoutMs: 4000 })
      .catch(() => null);
    if (!abortId) return;
    // 等待投屏停止期间，会话可能被替换，或有新登录开始。
    if (meta ? this.sessions.get(abortId) !== meta : !this.legacyCaptchaCid(abortId)) return;
    const cid = meta?.cid ?? legacyCid;
    if (cid) {
      await this.http
        .requestJson(`/api/wx/swipvalid_err?cid=${encodeURIComponent(cid)}`, {
          method: "GET",
          timeoutMs: 4000,
        })
        .catch(() => null);
    }
  }

  hasQrSession(id: string): boolean {
    return this.sessions.has(id);
  }

  discardQrSession(id: string): void {
    const meta = this.sessions.get(id);
    if (meta) {
      for (const [reason, entry] of meta.claimFailures ?? []) {
        if (entry.count) appLogStore.warn("app",
          `扫码登录认领汇总 cid=${loginLogId(meta.cid)} reason=${reason} attempts=${entry.count}`);
      }
      this.sessions.delete(id);
    }
  }

  private pruneQrSessions(now = Date.now()): void {
    for (const [id, meta] of this.sessions) {
      // 活跃会话的绝对 TTL 交给 poll 处理，避免新登录抢先清掉最后一次认领机会。
      if (now - meta.updatedAt > PROTOCOL_SESSION_TTL_MS && !this.polls.has(id)) {
        this.discardQrSession(id);
      }
    }
    while (this.sessions.size >= MAX_PROTOCOL_SESSIONS) {
      const oldest = [...this.sessions.keys()].find((id) => !this.polls.has(id));
      if (!oldest) break;
      this.discardQrSession(oldest);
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

  // 在途列表可能早于本轮状态变化。等待其结束后再读，多个等待者共享下一次请求。
  private async freshList(): Promise<ProtocolListResponse> {
    if (this.listPending) await this.listPending.catch(() => undefined);
    return this.readList();
  }

  // 普通读取短暂复用成功结果。
  private readList(cached = false): Promise<ProtocolListResponse> {
    if (this.listPending) return this.listPending;
    if (cached && this.listCache && this.listCache.until > Date.now()) {
      return Promise.resolve(this.listCache.value);
    }
    this.listCache = undefined;
    const request = this.http.requestJson<ProtocolListResponse>("/api/wx/list", {
      method: "GET", timeoutMs: this.probeTimeoutMs,
    }).then((value) => {
      if (this.listPending === request && validAccountList(value)) {
        this.listCache = { value, until: Date.now() + 1000 };
      }
      return value;
    }).finally(() => {
      if (this.listPending === request) this.listPending = undefined;
    });
    this.listPending = request;
    return request;
  }

  private invalidateList(): void {
    this.listCache = undefined;
    this.listPending = undefined;
  }

  private async readBaseline() {
    const list = await this.freshList();
    if (!validAccountList(list)) return undefined;
    const baselineAliases = new Map<string, string>();
    for (const user of list.users) {
      const alias = String(user.alias || "").trim();
      if (alias) baselineAliases.set(alias, baselineAliases.has(alias) ? "" : String(user.wxid));
    }
    return {
      baselineAliases,
      baselineWxids: list.users.map((u) => String(u.wxid)),
      baselineOnlineWxids: list.users.filter((u) => Number(u.status) === 1).map((u) => String(u.wxid)),
    };
  }

  async isAvailable(timeoutMs: number = this.probeTimeoutMs): Promise<boolean> {
    if (!this.isConfigured()) return false;
    try {
      if (timeoutMs === this.probeTimeoutMs) await this.readList(true);
      else await this.http.requestJson("/api/wx/list", { method: "GET", timeoutMs });
      return true;
    } catch (err) {
      // 与登录前预检统一：任意 4xx 说明协议进程在应答，视为存活；
      // 只有连接失败/超时/5xx（BridgeUnavailableError）才判定不可用，
      // 避免看门狗把业务层 4xx 误判为挂起而反复重启。
      return err instanceof BridgeClientError;
    }
  }

  /**
   * 是否有用户正在扫码/确认的登录会话。看门狗与 1104 自愈重启 protocol
   * 会直接杀掉登录会话（手机已确认、网页却报取消），重启前必须让行。
   * 只看最近 90s 内被轮询过的未终态会话，放弃轮询的会话不会长期堵住看门狗。
   */
  hasActiveQrLogin(now: number = Date.now()): boolean {
    return this.pendingLoginStarts > 0 || this.hasActiveSession(now);
  }

  private hasActiveSession(now = Date.now()): boolean {
    if (this.polls.size) return true;
    for (const meta of this.sessions.values()) {
      if (now - (meta.createdAt ?? meta.updatedAt) > PROTOCOL_SESSION_TTL_MS) continue;
      if (meta.cancelledGraceSince != null && (meta.sawConfirming || meta.sawReadyBeforeCancel) &&
          now - meta.cancelledGraceSince < this.qrCancelledGraceMs) return true;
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
    const response = await this.http.requestJson<ProtocolLoginResponse>(`/api/wx/login${query}`, {
      method: "GET",
      timeoutMs: this.loginTimeoutMs,
      ...(headerDeviceName ? { headers: { "X-Trim-Username": headerDeviceName } } : {}),
    });
    appLogStore.info("app", `扫码登录协议响应 cid=${loginLogId(response.cid ?? response.session_id)} ${loginDiagnostics(response)}`);
    if ((response.wxid && response.w && response.wxid !== response.w) ||
        (hint && (response.wxid || response.w) && (response.wxid || response.w) !== hint)) {
      throw new BridgeClientError("账号与登录目标不匹配，请重新扫码");
    }
    return response;
  }

  /**
   * 并发调用（看门狗与 1104 自愈可能同时触发）复用同一 in-flight Promise，
   * 避免双重启互相打断、重复写重启请求文件。
   */
  private resetProtocolAndAwaitReady(): Promise<boolean> {
    if (this.resetInFlight) return this.resetInFlight;
    const inFlight = this.doResetProtocolAndAwaitReady().then((ok) => {
      if (ok) {
        for (const id of this.sessions.keys()) this.discardQrSession(id);
        this.captureProbe = undefined;
        this.invalidateList();
      }
      return ok;
    }).finally(() => {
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
        .requestJson("/api/app/restart", { method: "GET", timeoutMs: 4000 })
        .then(() => {
          restarted = true;
        })
        .catch(() => null);
    }
    if (!restarted) return false;
    await new Promise((r) => setTimeout(r, 900));
    const deadline = Date.now() + Math.max(20_000, this.probeTimeoutMs * 2);
    while (Date.now() < deadline) {
      // 慢 NAS 上 list 正常 3-6s，探活超时不能比正常响应还短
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
      if (this.resetInFlight) await this.resetInFlight;
      return await this.startQrLoginInner(wxidHint, deviceName, opts);
    } finally {
      this.pendingLoginStarts -= 1;
    }
  }

  private async startQrLoginInner(
    wxidHint?: string,
    deviceName?: string,
    opts?: { forceFreshQr?: boolean },
    restarting?: ProtocolQrMeta
  ): Promise<QrLoginStartResult> {
    const cleanHint = wxidHint?.trim() || "";
    const cleanDeviceName = deviceName?.trim() || "";
    const headerDeviceName = cleanDeviceName ? toHeaderSafeDeviceName(cleanDeviceName) : "";
    const forceFreshQr = Boolean(opts?.forceFreshQr);

    // 登录前预检：协议端不可达时报错，避免等满登录超时才提示“网关尚未就绪”。
    // 任意 HTTP 响应（含 4xx）都说明协议进程在应答，只有连接失败/超时才判定不可用。
    // 超时须给足：慢 NAS 上 list 正常就要 3-6s，4s 预检会把活进程误判为未就绪。
    // 顺带记录已在线账号基线，扫码确认后若协议端回 cancelled，可据此认领新上线账号。
    let baseline: Awaited<ReturnType<DirectProtocolDriver["readBaseline"]>>;
    if (this.isConfigured()) {
      try {
        baseline = await this.readBaseline();
      } catch (err) {
        if (err instanceof BridgeUnavailableError && err.reason !== "invalid_json") {
          throw new BridgeUnavailableError(
            "微信协议网关尚未就绪（协议服务无响应，单容器模式下看门狗会自动重启，请稍后重试；飞牛用户请确认原生「微备份」已停用、20365 端口未被占用）",
            err.reason
          );
        }
        // BridgeClientError 等说明协议端有应答，继续走登录流程
      }
    }

    let effectiveHint = cleanHint;
    let data = await this.requestLoginEndpoint(effectiveHint, cleanDeviceName, headerDeviceName);

    const checkAlias = (alias?: string) => {
      if (alias && cleanHint && baseline?.baselineAliases.has(alias.trim()) &&
          baseline.baselineAliases.get(alias.trim()) !== cleanHint) {
        throw new BridgeClientError("账号与登录目标不匹配，请重新扫码");
      }
    };
    checkAlias(data.alias);

    // 仅当协议端内存中仍残留旧在线态（未返回二维码且 status=1/10）时，才主动执行一次远端登出并在 3.2s 频控窗口后拉取全新二维码
    if (
      forceFreshQr &&
      effectiveHint &&
      data.code === 1 &&
      !data.qr &&
      (protocolQrNumber(data.status) === 1 || protocolQrNumber(data.status) === 10)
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
      baseline = await this.readBaseline().catch(() => undefined);
      effectiveHint = "";
      data = await this.requestLoginEndpoint("", cleanDeviceName, headerDeviceName);
    }

    // 自愈恢复：当协议端返回无 freq_qr_time 的本地内存级 1104（如 CheckFreq 3s 间隔锁、指定 wxid PushLogin 限流或进程内滑动窗口计数满）
    if (data.code === 1104 && !(Number(data.freq_qr_time || 0) > 0)) {
      if (effectiveHint) {
        if (this.localFreqSettleMs > 0) {
          await new Promise((r) => setTimeout(r, this.localFreqSettleMs));
        }
        effectiveHint = "";
        data = await this.requestLoginEndpoint("", cleanDeviceName, headerDeviceName);
      }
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
            const listData = await this.freshList();
            if (!validAccountList(listData) || listData.users.some((u) =>
              u.backup_status == null || !Number.isFinite(Number(u.backup_status))
            )) {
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
        if (allowReset && this.canResetProtocol) allowReset = await this.canResetProtocol();
        if (allowReset && this.pendingLoginStarts === 1 && !this.hasActiveSession()) {
          this.lastProtocolResetAt = Date.now();
          appLogStore.info(
            "app",
            "检测到协议网关本地二维码频控锁 (1104)，正在自动重置协议进程以释放内存限流计数..."
          );
          const resetOk = await this.resetProtocolAndAwaitReady();
          if (resetOk) {
            baseline = await this.readBaseline().catch(() => undefined);
            effectiveHint = "";
            data = await this.requestLoginEndpoint("", cleanDeviceName, headerDeviceName);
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
          : 180;
        const msg = hasUpstreamFreq
          ? `获取二维码过于频繁，请 ${retryAfterSec} 秒后再试`
          : "微信服务端安全频控生效中，请等待 3 分钟冷却结束后再获取二维码（期间请勿反复点击，以免延长限制时间）";
        throw new BridgeRateLimitError(msg, retryAfterSec);
      }
      const errMsg = data.msg || "获取二维码失败";
      throw new BridgeClientError(errMsg, 400);
    }

    const now = Date.now();
    this.pruneQrSessions(now);
    const cid = String(data.cid ?? data.session_id ?? "").trim();
    const sessionId = `proto_${randomUUID()}`;
    const rawStatus = protocolQrNumber(data.status);
    const reportedWxid = (data.wxid || data.w || "").trim();
    if (cleanHint && reportedWxid && cleanHint !== reportedWxid) {
      throw new BridgeClientError("账号与登录目标不匹配，请重新扫码");
    }
    if (!data.qr && rawStatus === -2) {
      throw new BridgeClientError("暂不支持当前账号扫码登录", 400);
    }
    const issuedFreshQr = Boolean(data.qr);
    const state: LoginQrState = issuedFreshQr
      ? "qr_ready"
      : rawStatus === 2
      ? "scanned"
      : effectiveHint && (rawStatus === 1 || rawStatus === 10)
      ? "already_online"
      : mapProtocolQrState(data.status);

    checkAlias(data.alias);
    if (!effectiveHint && cleanHint && state === "confirmed" && reportedWxid !== cleanHint) {
      throw new BridgeClientError("无法核验登录目标，请重新扫码");
    }
    if (!cid && state !== "already_online" && state !== "confirmed") {
      throw new BridgeClientError("协议未返回登录会话标识，请重新扫码");
    }
    // cid 是上游路由，不能让两个会话共享同一条未知归属的状态流。
    let concurrentLogin = this.pendingLoginStarts > 1;
    for (const [id, other] of this.sessions) {
      if (other === restarting) continue;
      if (cid && other.cid === cid) {
        other.invalidated = true;
        this.discardQrSession(id);
        if (other.wxidHint !== cleanHint || this.polls.has(id)) {
          throw new BridgeClientError("协议重复使用登录标识，请重新扫码");
        }
      } else if (now - (other.createdAt ?? other.updatedAt) < PROTOCOL_SESSION_TTL_MS &&
          !["cancelled", "timeout", "error", "expired"].includes(other.lastState ?? "")) {
        other.concurrentLogin = concurrentLogin = true;
      }
    }
    // 登录可能已改变在线状态，后续列表不可复用登录前快照。
    this.invalidateList();
    appLogStore.info("app", `扫码登录基线 cid=${loginLogId(cid)} session_id=${loginLogId(sessionId)} baseline_total=${baseline?.baselineWxids.length ?? "unknown"} baseline_online=${baseline?.baselineOnlineWxids.length ?? "unknown"}`);
    this.sessions.set(sessionId, {
      cid,
      wxidHint: cleanHint,
      reportedWxid,
      reportedAlias: data.alias?.trim(),
      concurrentLogin,
      statusWxid: effectiveHint,
      deviceName: cleanDeviceName || undefined,
      updatedAt: now,
      createdAt: now,
      lastState: state === "already_online" || state === "confirmed" ? "confirming" : state,
      lastRawStatus: data.status === undefined || data.status === null || data.status === "" ? "missing" : String(data.status),
      unknownStatusSince:
        !issuedFreshQr && !isKnownProtocolQrStatus(data.status) ? now : undefined,
      restartCount: 0,
      forceFreshQr,
      ...baseline,
      sawScannedOrConfirming: state === "scanned" || state === "captcha_required" || state === "lan_verify" || (state === "confirming" && isKnownProtocolQrStatus(data.status)),
      sawConfirming: state === "confirming" && isKnownProtocolQrStatus(data.status),
    });

    return {
      sessionId,
      qrData: String(data.qr || ""),
      expiresAt: now + qrLifetime(data.qr_expired),
      state,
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
    opts: { confirmed: boolean }
  ): Promise<{ account?: QrLoginPollResult["account"]; online: boolean; mismatch?: boolean }> {
    const alias = meta.reportedAlias;
    const proven = alias && meta.baselineAliases?.get(alias);
    const id = meta.reportedWxid || meta.wxidHint || proven;
    if (!id) return { online: false };
    // 1104/强刷可能已退回无目标二维码，不用原 hint 冒充本次扫码身份。
    const untargeted = meta.wxidHint && !meta.statusWxid && !meta.reportedWxid && proven !== id;
    if (untargeted && (!opts.confirmed || !meta.sawScannedOrConfirming || !meta.baselineOnlineWxids ||
        meta.baselineOnlineWxids.includes(id) || meta.concurrentLogin)) return { online: false };
    const list = await this.freshList();
    if (!validAccountList(list)) {
      throw new BridgeUnavailableError("协议账号列表无效", "invalid_response");
    }
    const matched = list.users.find((u) => u.wxid === id);
    if (alias && ((proven !== undefined && proven !== id) ||
        (matched && (matched.alias !== alias || list.users.filter((u) => u.alias === alias).length !== 1)))) {
      return { online: false, mismatch: true };
    }
    // 状态 1 但列表尚未同步时交给下一轮，避免一次 poll 连续请求三次慢列表。
    if (untargeted && Number(matched?.status) !== 1) return { online: false };
    if (opts.confirmed && !meta.statusIdentity && meta.forceFreshQr &&
        (!meta.baselineOnlineWxids || meta.baselineOnlineWxids.includes(id))) return { online: false };
    if (!matched && (opts.confirmed || !meta.reportedWxid)) return { online: false };
    return {
      account: {
        wxid: id,
        nickname: String(data.nickname || matched?.nickname || id),
        alias: alias || matched?.alias,
        head: String(data.head || matched?.head || ""),
      },
      online: Number(matched?.status) === 1,
    };
  }

  private graceMs(meta: ProtocolQrMeta): number {
    return meta.sawConfirming || meta.sawReadyBeforeCancel
      ? this.qrCancelledGraceMs : Math.min(this.qrCancelledGraceMs, 15_000);
  }

  private async claimAccount(
    meta: ProtocolQrMeta
  ): Promise<QrLoginPollResult | undefined> {
    let counts = "total=unknown online=unknown";
    const fail = (reason: string) => {
      const failures = meta.claimFailures ??= new Map();
      const key = reason.split(" ")[0];
      const now = Date.now();
      const entry = failures.get(key);
      if (entry) {
        entry.count++;
        if (now - entry.at < 30_000) return undefined;
      }
      failures.set(key, { at: now, count: 0 });
      appLogStore.warn("app", `扫码登录认领失败 cid=${loginLogId(meta.cid)} reason=${reason} ${counts} attempts=${entry?.count ?? 1}`);
      return undefined;
    };
    let list;
    try {
      list = await this.freshList();
    } catch (err) {
      return fail(err instanceof BridgeUnavailableError && err.reason === "timeout"
        ? "list_timeout" : "list_failed");
    }
    if (!validAccountList(list)) {
      return fail("list_failed invalid_response");
    }
    const users = list.users.map((u) => stripCommercialFields(u) as ProtocolUserRaw);
    const online = users.filter((u) => Number(u.status) === 1);
    counts = `total=${users.length} online=${online.length}`;
    const eligible = meta.sawScannedOrConfirming || meta.sawReadyBeforeCancel;
    const baseline = meta.baselineWxids && new Set(meta.baselineWxids);
    const isNewOffline = (u: ProtocolUserRaw) =>
      eligible && baseline && !baseline.has(String(u.wxid)) && Number(u.status) !== 1;
    if (!baseline || !meta.baselineOnlineWxids) return fail("baseline_missing");
    if (meta.statusFailed) return fail("status_failed");
    if (meta.identityConflict) return fail("identity_conflict");
    if (!eligible) return fail("no_scan");
    const alias = meta.reportedAlias;
    const aliasTarget = alias && meta.baselineAliases?.get(alias);
    const targetId = meta.wxidHint || meta.reportedWxid || aliasTarget;
    let matched: ProtocolUserRaw | undefined;
    if (targetId) {
      const targets = users.filter((u) => u.wxid === targetId);
      const target = targets[0];
      if (targets.length > 1 || (alias && aliasTarget === "") || (aliasTarget && aliasTarget !== targetId) ||
          (alias &&
            (target?.alias !== alias || users.filter((u) => u.alias === alias).length !== 1))) {
        return fail("identity_conflict");
      }
      // 基线已在线时，只接受本会话观察到同一目标离线后再次上线。
      if (Number(target?.status) === 0) meta.observedOffline = targetId;
      const changed = !meta.baselineOnlineWxids.includes(targetId) || meta.observedOffline === targetId;
      if (!target || (!isNewOffline(target) && !(Number(target.status) === 1 && changed))) {
        return fail(`target_status status=${target?.status ?? "missing"} changed=${changed}`);
      }
      matched = target;
    } else {
      if (alias) return fail("unproven_alias");
      if (meta.concurrentLogin || this.pendingLoginStarts) return fail("concurrent_login");
      const previous = new Set(meta.baselineOnlineWxids);
      const fresh = online.filter((u) => !previous.has(String(u.wxid)));
      if (fresh.some((u) => baseline.has(String(u.wxid)))) return fail("baseline_identity_missing");
      const offline = users.filter(isNewOffline);
      if (fresh.length === 1 && !offline.length) matched = fresh[0];
      else if (!fresh.length && offline.length === 1) matched = offline[0];
      else return fail(`new_online count=${fresh.length} new_offline=${offline.length}`);
    }
    if (meta.cancelledGraceSince != null && Date.now() - meta.cancelledGraceSince >= this.graceMs(meta)) {
      return fail("grace_expired");
    }
    if (!matched?.wxid) return fail("missing_wxid");
    const accountOnline = Number(matched.status) === 1;
    appLogStore.info("app", `扫码登录认领成功 cid=${loginLogId(meta.cid)} status=${matched.status}`);
    return {
      state: "confirmed",
      accountOnline,
      verifiedScan: Boolean(meta.statusIdentity && meta.sawScannedOrConfirming),
      message: accountOnline ? "登录已确认，账号已同步上线" : "已关联离线账号，请从账号列表重新登录",
      account: {
        wxid: String(matched.wxid),
        nickname: String(matched.nickname || matched.wxid),
        alias: matched.alias ? String(matched.alias) : undefined,
        head: String(matched.head || ""),
      },
    };
  }

  private readonly polls = new Map<string, Promise<QrLoginPollResult>>();

  pollQrLogin(sessionId: string): Promise<QrLoginPollResult> {
    const pending = this.polls.get(sessionId);
    if (pending) return pending;
    const meta = this.sessions.get(sessionId);
    const task = this.pollQrLoginInner(sessionId).then((result): QrLoginPollResult =>
      meta?.invalidated ? { state: "expired", message: "登录会话已失效，请重新扫码" } : result
    ).finally(() => this.polls.delete(sessionId));
    this.polls.set(sessionId, task);
    return task;
  }

  private async pollQrLoginInner(sessionId: string): Promise<QrLoginPollResult> {
    if (this.resetInFlight) await this.resetInFlight;
    const meta = this.sessions.get(sessionId);
    if (!meta) {
      return { state: "expired", message: "会话已过期，请刷新二维码" };
    }
    const now = Date.now();
    if (meta.cancelledGraceSince != null && now - meta.cancelledGraceSince >= this.graceMs(meta)) {
      this.discardQrSession(sessionId);
      return { state: meta.lastRawStatus === "14" ? "cancelled" : "timeout" };
    }
    // 会话寿命按绝对创建时间计算：poll 只刷新 updatedAt 做 LRU 排序，
    // 不能让 confirming/未知状态靠持续轮询无限续命。
    const age = now - (meta.createdAt ?? meta.updatedAt);
    if (age >= PROTOCOL_SESSION_TTL_MS) {
      // 只给临界点的一次迟到轮询收尾，休眠很久的旧页面不得认领日后新增的账号。
      const claimed = age <= PROTOCOL_SESSION_TTL_MS + this.probeTimeoutMs
        ? await this.claimAccount(meta) : undefined;
      this.discardQrSession(sessionId);
      return claimed ?? { state: "expired", message: "会话已过期，请刷新二维码" };
    }

    this.sessions.delete(sessionId);
    meta.updatedAt = now;
    this.sessions.set(sessionId, meta);

    if (!meta.cid) {
      this.discardQrSession(sessionId);
      return { state: "expired", message: "无法核验在线账号，请重新扫码" };
    }
    const queryWxid = meta.statusWxid !== undefined ? meta.statusWxid : meta.wxidHint;
    const sp = new URLSearchParams({
      cid: meta.cid,
      ...(queryWxid ? { w: queryWxid } : {}),
    });
    const data = await this.http.requestJson<ProtocolStatusResponse>(
      `/api/wx/status?${sp.toString()}`,
      { method: "GET", timeoutMs: this.probeTimeoutMs }
    );
    if (this.sessions.get(sessionId) !== meta) return { state: "expired" };
    if (!data || (data.code != null && data.code !== 1 && protocolQrNumber(data.status) === 1)) {
      throw new BridgeUnavailableError("协议登录状态无效", "invalid_response");
    }
    const rawNum = protocolQrNumber(data.status);
    const rawStatusText = Number.isSafeInteger(rawNum) ? String(rawNum) : "missing";
    meta.statusFailed = data.code != null && data.code !== 1;
    const knownStatus = isKnownProtocolQrStatus(data.status);
    let state: LoginQrState = mapProtocolQrState(data.status);
    // 按原始状态码变化记录，而不是语义 state：12(confirming)->99(未知,confirming)
    // 这类序列正是定位 14/15/17 前置状态所需的证据，不能被去重吞掉。
    const diagnostics = loginDiagnostics(data);
    if (meta.lastRawStatus !== rawStatusText || meta.lastDiagnostics !== diagnostics) {
      meta.lastDiagnostics = diagnostics;
      appLogStore.info(
        "app",
        `扫码登录状态变化 cid=${loginLogId(meta.cid)} raw_status=${rawStatusText} state=${state} ${diagnostics}`
      );
      if (!knownStatus) {
        appLogStore.warn(
          "app",
          `扫码登录收到未知协议状态码 cid=${loginLogId(meta.cid)} raw_status=${rawStatusText}，已按 confirming 继续等待`
        );
      }
    }
    if (state === "qr_ready" && meta.sawScannedOrConfirming) {
      meta.statusIdentity = false;
      meta.reportedWxid = meta.reportedAlias = undefined;
      meta.sawScannedOrConfirming = meta.sawConfirming = false;
      meta.observedOffline = undefined;
    }
    if (rawNum !== 13 && rawNum !== 14) {
      meta.cancelledGraceSince = undefined;
      meta.sawReadyBeforeCancel = false;
    } else if (rawNum === 14 && meta.lastRawStatus === "10" && !meta.sawScannedOrConfirming) {
      // 慢轮询可能漏掉 11/-1。允许差值认领，但不视为明确确认。
      meta.sawReadyBeforeCancel = true;
    }
    meta.lastRawStatus = rawStatusText;
    const reportedWxid = String(data.wxid || data.w || "").trim();
    if (reportedWxid) {
      if ((data.wxid && data.w && data.wxid !== data.w) ||
          (meta.wxidHint && meta.wxidHint !== reportedWxid) ||
          (meta.reportedWxid && meta.reportedWxid !== reportedWxid)) meta.identityConflict = true;
      meta.reportedWxid = reportedWxid;
      if (!meta.statusFailed && data.wxid && (state === "scanned" || (knownStatus && state === "confirming") ||
          state === "confirmed")) meta.statusIdentity = true;
    }
    const alias = String(data.alias || "").trim();
    if (alias) {
      if (meta.reportedAlias && meta.reportedAlias !== alias) meta.identityConflict = true;
      meta.reportedAlias = alias;
    }

    if (!knownStatus) {
      // 未知/缺失/0 状态只允许短暂等待协议端恢复；正常 confirming(12) 是已知码，
      // 不受此超时影响。超时转 error 并带原始码，避免前端无限轮询死等。
      meta.unknownStatusSince ??= now;
      if (now - meta.unknownStatusSince >= this.unknownQrStatusTimeoutMs) {
        const claimed = await this.claimAccount(meta);
        this.discardQrSession(sessionId);
        return claimed ?? {
          state: "error",
          message:
            `协议端返回未知登录状态（raw_status=${rawStatusText}），等待超时，` +
            "请从账号列表点击重新登录",
        };
      }
      state = "confirming";
    } else {
      meta.unknownStatusSince = undefined;
    }
    if (!meta.statusFailed && knownStatus && (state === "scanned" || state === "confirming" || state === "captcha_required" || state === "lan_verify")) {
      meta.sawScannedOrConfirming = true;
      if (state === "confirming") meta.sawConfirming = true;
    }
    let account: QrLoginPollResult["account"];
    let accountOnline: boolean | undefined;
    let fallbackMsg: string | undefined;

    if (meta.identityConflict &&
        (rawNum === 17 || state === "confirmed" || state === "already_online")) {
      this.discardQrSession(sessionId);
      return { state, targetMismatch: true, message: "账号与登录目标不匹配，请重新扫码" };
    }

    if (rawNum === 17 && meta.statusFailed) {
      this.discardQrSession(sessionId);
      return { state: "error", message: "协议端未能确认账号，请重新扫码" };
    }
    if (rawNum === 17 || state === "confirmed" || state === "already_online") {
      const resolved = await this.resolveProtocolAccount(meta, data, { confirmed: rawNum !== 17 });
      if (resolved.mismatch) {
        this.discardQrSession(sessionId);
        return { state: "error", targetMismatch: true, message: "账号与登录目标不匹配，请重新扫码" };
      }
      account = resolved.account;
      accountOnline = resolved.online;
    }
    if (rawNum === 17) {
      if (!account?.wxid && meta.wxidHint && meta.statusWxid) {
        // 协议端说账号已存在但列表里解析不到（别名未绑定等），
        // 仍可用明确的目标账号定向重登，而不是报错让用户手动重试。
        account = { wxid: meta.wxidHint, nickname: meta.wxidHint, head: "" };
        accountOnline = false;
      }
      const changed = account && meta.baselineOnlineWxids && !meta.baselineOnlineWxids.includes(account.wxid);
      if (account?.wxid && accountOnline &&
          (!meta.forceFreshQr || (changed && meta.sawScannedOrConfirming))) {
        state = "already_online";
        fallbackMsg = "该微信号已在协议端在线，已自动接入本地账号列表";
        this.discardQrSession(sessionId);
      } else if (account?.wxid && (meta.restartCount ?? 0) >= MAX_QR_RESTARTS_ON_STATUS_17) {
        // 状态 17 反复出现说明定向重登没有被协议端接受（如别名未绑定），
        // 继续请求登录接口只会触发 1104 频控。封顶后转 error 让用户从账号列表重试。
        state = "error";
        fallbackMsg =
          "该微信号已在协议端存在，但多次定向重登未被接受，请从账号列表点击重新登录";
        this.discardQrSession(sessionId);
      } else if (account?.wxid) {
        try {
          if (this.sessions.get(sessionId) !== meta) return { state: "expired" };
          const restarted = await this.startQrLoginInner(account.wxid, meta.deviceName, {
            forceFreshQr: meta.forceFreshQr,
          }, meta);
          const nextMeta = this.sessions.get(restarted.sessionId);
          if (restarted.sessionId !== sessionId) {
            this.sessions.delete(restarted.sessionId);
          }
          if (this.sessions.get(sessionId) !== meta) return { state: "expired" };
          if (restarted.state === "already_online" || restarted.state === "confirmed") {
            const verified = await this.freshList();
            if (!validAccountList(verified) ||
                !verified.users.some((u) => u.wxid === account?.wxid && Number(u.status) === 1)) {
              throw new BridgeClientError("账号尚未上线");
            }
            this.discardQrSession(sessionId);
          } else if (nextMeta) {
            // 保留原会话的绝对创建时间与重启计数，避免每次重启都重置寿命/上限。
            nextMeta.createdAt = meta.createdAt ?? meta.updatedAt;
            nextMeta.restartCount = (meta.restartCount ?? 0) + 1;
            this.discardQrSession(sessionId);
            this.sessions.set(sessionId, nextMeta);
          }
          return {
            state: restarted.state,
            qrData: restarted.qrData || undefined,
            expiresAt: restarted.expiresAt,
            account,
            accountOnline: restarted.state === "already_online" || restarted.state === "confirmed",
            message:
              restarted.state === "scanned"
                ? "已在协议端关联该账号，请在手机微信点击确认登录"
                : restarted.state === "already_online"
                ? "账号已在线，正在接入..."
                : "已在协议端关联该账号，请扫描重登二维码完成登录",
          };
        } catch (err) {
          state = "error";
          appLogStore.warn("app", "协议定向重登失败", err instanceof Error ? loginDiagnostics({ err: err.message }) : undefined);
          fallbackMsg = "已在本地同步该账号，请从账号列表点击重新登录";
          this.discardQrSession(sessionId);
        }
      } else {
        state = "error";
        fallbackMsg = "该微信号已在协议端存在，请从账号列表中点击重新登录";
        this.discardQrSession(sessionId);
      }
    } else if (rawNum === 14 || rawNum === 13) {
      if (meta.sawScannedOrConfirming || meta.sawReadyBeforeCancel) meta.cancelledGraceSince ??= now;
      const claimed = await this.claimAccount(meta);
      if (claimed) {
        this.discardQrSession(sessionId);
        return claimed;
      }
      if (meta.cancelledGraceSince != null) {
        if (Date.now() - meta.cancelledGraceSince < this.graceMs(meta)) {
          state = "confirming";
          fallbackMsg = "正在确认登录结果，等待协议端同步账号...";
        } else {
          state = rawNum === 14 ? "cancelled" : "timeout";
          this.discardQrSession(sessionId);
        }
      } else {
        this.discardQrSession(sessionId);
      }
    } else if (rawNum === 15) {
      this.discardQrSession(sessionId);
      fallbackMsg = "请使用匹配的微信账号扫码登录";
    } else if (rawNum === 18) {
      this.discardQrSession(sessionId);
      fallbackMsg = "当前微信客户端版本过低，请升级手机微信后重试";
    } else if (state === "confirmed" || state === "already_online") {
      if (account?.wxid) {
        this.invalidateList();
        this.discardQrSession(sessionId);
      }
    }

    // 投屏端点可能很慢。后台探测，下一轮读取结果，不阻塞主状态请求。
    // capture/status 没有 cid。会话重叠时只信任各自 status 明示的 16。
    if (!meta.concurrentLogin && state === "confirming" && (rawNum === -1 || rawNum === 12)) {
      if (!meta.capturePending && now >= (meta.captureCheckAt ?? 0)) {
        meta.capturePending = true;
        meta.captureCheckAt = now + 10_000;
        void this.getCaptchaStatus().then((capture) => {
          if (this.sessions.get(sessionId) !== meta || meta.concurrentLogin) return;
          if (capture.available) {
            if (capture.running && !meta.captureRunning) {
              appLogStore.info("app", `扫码登录需安全验证 cid=${loginLogId(meta.cid)} capture_running=true`);
            }
            meta.captureRunning = capture.running;
          }
        }).catch(() => undefined).finally(() => { meta.capturePending = false; });
      }
      if (meta.captureRunning) {
        state = "captcha_required";
        fallbackMsg = "请在下方实时投屏画面中完成安全验证";
      }
    } else {
      meta.captureRunning = state === "captcha_required";
    }
    meta.lastState = (state === "confirmed" || state === "already_online") && !account ? "confirming" : state;

    const rawMsg =
      (data.err && String(data.err).trim()) ||
      (data.msg && String(data.msg).trim().toLowerCase() !== "ok"
        ? String(data.msg).trim()
        : "") ||
      fallbackMsg;

    return {
      state,
      qrData: data.qr ? String(data.qr) : undefined,
      expiresAt: data.qr_expired ? Date.now() + qrLifetime(data.qr_expired) : undefined,
      message: state === "confirming" || state === "cancelled" || (state === "captcha_required" && fallbackMsg)
        ? fallbackMsg : rawMsg,
      accountOnline,
      account,
      awaitingIdentity: state === "confirmed" && !account,
      verifiedScan: state === "confirmed" && Boolean(meta.statusIdentity && meta.sawScannedOrConfirming),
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
