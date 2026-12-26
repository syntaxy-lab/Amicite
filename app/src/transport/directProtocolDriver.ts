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

const MAX_PROTOCOL_SESSIONS = 64;
const PROTOCOL_SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_LOCAL_FREQ_SETTLE_MS = 3200;
const DEFAULT_PROTOCOL_RESET_COOLDOWN_MS = 90_000;
const DEFAULT_UNKNOWN_QR_STATUS_TIMEOUT_MS = 90_000;
const MAX_QR_RESTARTS_ON_STATUS_17 = 2;

export interface DirectProtocolDriverOptions {
  localFreqSettleMs?: number;
  protocolResetCooldownMs?: number;
  unknownQrStatusTimeoutMs?: number;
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
  private readonly customResetProtocol?: () => Promise<boolean>;
  private canResetProtocol?: () => boolean | Promise<boolean>;
  private lastProtocolResetAt = 0;
  private resetInFlight: Promise<boolean> | null = null;

  constructor(protocolUrl: string, opts: DirectProtocolDriverOptions = {}) {
    this.http = new ResilientHttpClient(protocolUrl);
    this.driverName = this.http.isConfigured() ? "direct-protocol" : "unconfigured";
    this.localFreqSettleMs = opts.localFreqSettleMs ?? DEFAULT_LOCAL_FREQ_SETTLE_MS;
    this.protocolResetCooldownMs =
      opts.protocolResetCooldownMs ?? DEFAULT_PROTOCOL_RESET_COOLDOWN_MS;
    this.unknownQrStatusTimeoutMs =
      opts.unknownQrStatusTimeoutMs ?? DEFAULT_UNKNOWN_QR_STATUS_TIMEOUT_MS;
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
      if (cid) {
        await this.http
          .requestJson(`/api/wx/swipvalid_err?cid=${encodeURIComponent(cid)}`, {
            method: "GET",
            timeoutMs: 4000,
          })
          .catch(() => null);
      }
    }
  }

  private pruneQrSessions(now = Date.now()): void {
    for (const [id, meta] of this.sessions) {
      if (now - (meta.createdAt ?? meta.updatedAt) > PROTOCOL_SESSION_TTL_MS) {
        this.sessions.delete(id);
      }
    }
    while (this.sessions.size >= MAX_PROTOCOL_SESSIONS) {
      const oldest = this.sessions.keys().next().value as string | undefined;
      if (!oldest) break;
      this.sessions.delete(oldest);
    }
  }

  /** 看门狗/1104 共用的协议重置入口（单容器走 s6 子进程重启，双容器走容器重启） */
  async resetProtocol(): Promise<boolean> {
    if (this.canResetProtocol && !(await this.canResetProtocol())) return false;
    return this.resetProtocolAndAwaitReady();
  }

  async isAvailable(): Promise<boolean> {
    if (!this.isConfigured()) return false;
    try {
      await this.http.requestJson<ProtocolListResponse>("/api/wx/list", {
        method: "GET",
        timeoutMs: 4000,
      });
      return true;
    } catch (err) {
      // 与登录前预检统一：任意 4xx 说明协议进程在应答，视为存活；
      // 只有连接失败/超时/5xx（BridgeUnavailableError）才判定不可用，
      // 避免看门狗把业务层 4xx 误判为挂起而反复重启。
      return err instanceof BridgeClientError;
    }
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
      timeoutMs: 25_000,
      ...(headerDeviceName ? { headers: { "X-Trim-Username": headerDeviceName } } : {}),
    });
  }

  /**
   * 并发调用（看门狗与 1104 自愈可能同时触发）复用同一 in-flight Promise，
   * 避免双重启互相打断、重复写重启请求文件。
   */
  private resetProtocolAndAwaitReady(): Promise<boolean> {
    if (this.resetInFlight) return this.resetInFlight;
    const inFlight = this.doResetProtocolAndAwaitReady().finally(() => {
      if (this.resetInFlight === inFlight) this.resetInFlight = null;
    });
    this.resetInFlight = inFlight;
    return inFlight;
  }

  private async doResetProtocolAndAwaitReady(): Promise<boolean> {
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
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await this.isAvailable()) return true;
      await new Promise((r) => setTimeout(r, 350));
    }
    return true;
  }

  async startQrLogin(
    wxidHint?: string,
    deviceName?: string,
    opts?: { forceFreshQr?: boolean }
  ): Promise<QrLoginStartResult> {
    const cleanHint = wxidHint?.trim() || "";
    const cleanDeviceName = deviceName?.trim() || "";
    const headerDeviceName = cleanDeviceName ? toHeaderSafeDeviceName(cleanDeviceName) : "";
    const forceFreshQr = Boolean(opts?.forceFreshQr);

    // 登录前快速预检：协议端不可达时立即报错，避免等满 25s 登录超时才提示“网关尚未就绪”。
    // 任意 HTTP 响应（含 4xx）都说明协议进程在应答，只有连接失败/超时才判定不可用。
    if (this.isConfigured()) {
      try {
        await this.http.requestJson<ProtocolListResponse>("/api/wx/list", {
          method: "GET",
          timeoutMs: 4000,
        });
      } catch (err) {
        if (err instanceof BridgeUnavailableError) {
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

    // 仅当协议端内存中仍残留旧在线态（未返回二维码且 status=1/10）时，才主动执行一次远端登出并在 3.2s 频控窗口后拉取全新二维码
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
            const listData = await this.http.requestJson<ProtocolListResponse>("/api/wx/list", {
              method: "GET",
              timeoutMs: 3000,
            });
            if (
              Array.isArray(listData?.users) &&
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
            // best-effort check; ignore errors
          }
        }
        if (allowReset) {
          this.lastProtocolResetAt = Date.now();
          appLogStore.info(
            "app",
            "检测到协议网关本地二维码频控锁 (1104)，正在自动重置协议进程以释放内存限流计数..."
          );
          const resetOk = await this.resetProtocolAndAwaitReady();
          if (resetOk) {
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
    const cid = String(data.cid ?? now);
    const sessionId = `proto_${cid}`;
    const expiresSec = Number(data.qr_expired || 240);
    const rawStatus = Number(data.status);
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

    this.sessions.set(sessionId, {
      cid,
      wxidHint: cleanHint,
      statusWxid: effectiveHint,
      deviceName: cleanDeviceName || undefined,
      updatedAt: now,
      createdAt: now,
      lastState: state,
      lastRawStatus: data.status === undefined || data.status === null || data.status === "" ? "missing" : String(data.status),
      unknownStatusSince:
        !issuedFreshQr && !isKnownProtocolQrStatus(data.status) ? now : undefined,
      restartCount: 0,
      forceFreshQr: forceFreshQr && !issuedFreshQr,
    });

    return {
      sessionId,
      qrData: String(data.qr || ""),
      expiresAt: now + expiresSec * 1000,
      state,
    };
  }

  async listRemoteAccounts(): Promise<RemoteAccountDescriptor[]> {
    if (!this.isConfigured()) return [];
    const listRes = await this.http.requestJson<ProtocolListResponse>("/api/wx/list", {
      method: "GET",
      timeoutMs: 15_000,
    });
    const users = Array.isArray(listRes.users)
      ? listRes.users.map((u) => stripCommercialFields(u) as ProtocolUserRaw)
      : [];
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
    const identityMismatch = Boolean(directWxid && hintWxid && directWxid !== hintWxid);
    if (!identityMismatch && directWxid && data.nickname && data.head) {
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

    const retryDelays = opts?.retryOnEmpty ? [150, 300] : [];
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      const listRes = await this.http
        .requestJson<ProtocolListResponse>("/api/wx/list", { method: "GET", timeoutMs: 6000 })
        .catch(() => ({ users: [] as ProtocolUserRaw[] }));
      const users = Array.isArray(listRes.users)
        ? listRes.users.map((u) => stripCommercialFields(u) as ProtocolUserRaw)
        : [];
      const onlineUsers = users.filter((u) => Number(u.status) === 1 && u.wxid);
      const hintUser = hintWxid ? users.find((u) => u.wxid === hintWxid) : undefined;
      const directUser = directWxid ? users.find((u) => u.wxid === directWxid) : undefined;

      if (identityMismatch) {
        // hint 与协议端回传不一致时绝不拼凑身份。唯一例外是列表能证明两者
        // 是同一账号的两个 ID（共享非空 alias），此时以协议端 directWxid 为准。
        const sharedAlias = String(data.alias || directUser?.alias || "").trim();
        const sameAccountByAlias = Boolean(
          sharedAlias && hintUser?.alias && String(hintUser.alias).trim() === sharedAlias
        );
        if (!sameAccountByAlias) {
          if (attempt < retryDelays.length) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            continue;
          }
          return { account: undefined, online: false };
        }
      }

      // 有明确目标账号（hint 或协议端回传 wxid）时只认 wxid 精确匹配：
      // 昵称可能重名，onlineUsers[0] 兜底会在多账号时把第一个在线账号
      // 顶替成本次登录结果。无明确目标时昵称也必须唯一，且只允许单账号兜底。
      const hasExplicitTarget = Boolean(hintWxid || directWxid);
      const nicknameMatches =
        !hasExplicitTarget && data.nickname
          ? users.filter((u) => u.nickname === data.nickname)
          : [];
      const matched =
        directUser ||
        hintUser ||
        (nicknameMatches.length === 1 ? nicknameMatches[0] : undefined) ||
        (!hasExplicitTarget
          ? onlineUsers.length === 1
            ? onlineUsers[0]
            : users.length === 1
            ? users[0]
            : undefined
          : undefined);

      // directWxid 是协议端明确回传的账号，可信；hint 只是本地期望，
      // 协议端列表里找不到时不能凭 hint 捏造一个已确认账号。
      const resolvedWxid = String(directWxid || matched?.wxid || "");
      if (resolvedWxid && (matched || !opts?.retryOnEmpty || attempt === retryDelays.length)) {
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
        };
      }
      if (attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      }
    }
    return { account: undefined, online: false };
  }

  async pollQrLogin(sessionId: string): Promise<QrLoginPollResult> {
    const meta = this.sessions.get(sessionId);
    if (!meta) {
      return { state: "expired", message: "会话已过期，请刷新二维码" };
    }
    const now = Date.now();
    // 会话寿命按绝对创建时间计算：poll 只刷新 updatedAt 做 LRU 排序，
    // 不能让 confirming/未知状态靠持续轮询无限续命。
    if (now - (meta.createdAt ?? meta.updatedAt) > PROTOCOL_SESSION_TTL_MS) {
      this.sessions.delete(sessionId);
      return { state: "expired", message: "会话已过期，请刷新二维码" };
    }

    this.sessions.delete(sessionId);
    meta.updatedAt = now;
    this.sessions.set(sessionId, meta);

    const queryWxid = meta.statusWxid !== undefined ? meta.statusWxid : meta.wxidHint;
    const sp = new URLSearchParams({
      cid: meta.cid,
      ...(queryWxid ? { w: queryWxid } : {}),
    });
    const data = await this.http.requestJson<ProtocolStatusResponse>(
      `/api/wx/status?${sp.toString()}`,
      { method: "GET", timeoutMs: 12_000 }
    );
    const rawStatusText =
      data.status === undefined || data.status === null || data.status === ""
        ? "missing"
        : String(data.status);
    const rawNum = Number(data.status);
    const knownStatus = isKnownProtocolQrStatus(data.status);
    let state: LoginQrState = mapProtocolQrState(data.status);
    // 按原始状态码变化记录，而不是语义 state：12(confirming)->99(未知,confirming)
    // 这类序列正是定位 14/15/17 前置状态所需的证据，不能被去重吞掉。
    if (meta.lastRawStatus !== rawStatusText) {
      appLogStore.info(
        "app",
        `扫码登录状态变化 cid=${meta.cid} raw_status=${rawStatusText} state=${state}` +
          (meta.wxidHint ? ` target=${meta.wxidHint}` : "")
      );
      if (!knownStatus) {
        appLogStore.warn(
          "app",
          `扫码登录收到未知协议状态码 cid=${meta.cid} raw_status=${rawStatusText}，已按 confirming 继续等待` +
            (meta.wxidHint ? ` target=${meta.wxidHint}` : "")
        );
      }
    }
    meta.lastRawStatus = rawStatusText;
    if (!knownStatus) {
      // 未知/缺失/0 状态只允许短暂等待协议端恢复；正常 confirming(12) 是已知码，
      // 不受此超时影响。超时转 error 并带原始码，避免前端无限轮询死等。
      meta.unknownStatusSince ??= now;
      if (now - meta.unknownStatusSince > this.unknownQrStatusTimeoutMs) {
        this.sessions.delete(sessionId);
        return {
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
    let account: QrLoginPollResult["account"];
    let accountOnline: boolean | undefined;
    let fallbackMsg: string | undefined;

    if (rawNum === 17) {
      const resolved = await this.resolveProtocolAccount(meta, data);
      account = resolved.account;
      accountOnline = resolved.online;
      if (!account?.wxid && meta.wxidHint) {
        // 协议端说账号已存在但列表里解析不到（别名未绑定等），
        // 仍可用明确的目标账号定向重登，而不是报错让用户手动重试。
        account = { wxid: meta.wxidHint, nickname: meta.wxidHint, head: "" };
        accountOnline = false;
      }
      if (account?.wxid && resolved.online && !meta.forceFreshQr) {
        state = "already_online";
        fallbackMsg = "该微信号已在协议端在线，已自动接入本地账号列表";
        this.sessions.delete(sessionId);
      } else if (account?.wxid && (meta.restartCount ?? 0) >= MAX_QR_RESTARTS_ON_STATUS_17) {
        // 状态 17 反复出现说明定向重登没有被协议端接受（如别名未绑定），
        // 继续请求登录接口只会触发 1104 频控。封顶后转 error 让用户从账号列表重试。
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
            // 保留原会话的绝对创建时间与重启计数，避免每次重启都重置寿命/上限。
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
            message:
              restarted.state === "scanned"
                ? "已在协议端关联该账号，请在手机微信点击确认登录"
                : restarted.state === "already_online"
                ? "账号已在线，正在接入..."
                : "已在协议端关联该账号，请扫描重登二维码完成登录",
          };
        } catch (err) {
          state = "error";
          fallbackMsg =
            err instanceof Error && err.message
              ? `${err.message}（已在本地同步该账号，可稍后直接点击重新登录）`
              : "已在本地同步该账号，请从账号列表点击重新登录";
          this.sessions.delete(sessionId);
        }
      } else {
        state = "error";
        fallbackMsg = "该微信号已在协议端存在，请从账号列表中点击重新登录";
        this.sessions.delete(sessionId);
      }
    } else if (rawNum === 15) {
      fallbackMsg = "请使用匹配的微信账号扫码登录";
    } else if (rawNum === 18) {
      fallbackMsg = "当前微信客户端版本过低，请升级手机微信后重试";
    } else if (state === "confirmed" || state === "already_online") {
      const resolved = await this.resolveProtocolAccount(meta, data, { retryOnEmpty: true });
      account = resolved.account;
      accountOnline = resolved.online;
      if (account?.wxid) {
        this.sessions.delete(sessionId);
      }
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
      message: rawMsg,
      accountOnline,
      account,
    };
  }

  async getAccountConnection(wxid: string): Promise<{ state: AccountConnState; reason?: string }> {
    const listRes = await this.http.requestJson<ProtocolListResponse>("/api/wx/list", {
      method: "GET",
      timeoutMs: 15_000,
    });
    const users = Array.isArray(listRes.users) ? listRes.users : [];
    const u = users.find((item) => item.wxid === wxid);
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
  }

  async deleteAccount(wxid: string): Promise<void> {
    if (!this.isConfigured() || !wxid) return;
    await this.http.requestJson(`/api/wx/del?w=${encodeURIComponent(wxid)}`, {
      method: "GET",
      timeoutMs: 15_000,
    });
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
