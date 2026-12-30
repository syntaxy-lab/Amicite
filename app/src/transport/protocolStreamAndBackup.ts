import type { StoredMessage } from "../domain/entities.js";
import {
  extractRawMsgMeta,
  isAfterCursor,
  mapProtocolBackupPhase,
  mapProtocolRestorePhase,
  normalizeProgressRatio,
  normalizeProtocolMessage,
  normalizeProtocolSession,
  PROTOCOL_PAGE_SIZE,
  type ProtocolBackupStatusResponse,
  type ProtocolBackupVersionResponse,
  type ProtocolListResponse,
  type ProtocolRestoreStatusResponse,
  type ProtocolSessChatResponse,
  type ProtocolSessListResponse,
} from "./protocolNormalizers.js";
import {
  BridgeClientError,
  BridgeRateLimitError,
  ProtocolNotLoggedInError,
  type ResilientHttpClient,
} from "./resilientHttpClient.js";
import type {
  RemoteBackupPrepareResult,
  RemoteBackupStatus,
  RemoteRestoreStatus,
  RemoteSessionDescriptor,
  StreamMessagesChunk,
  SyncMessageCursor,
} from "./types.js";

const PORT_OCCUPIED_MSG =
  "备份端口 8015 被占用，请检查飞牛是否同时开启了原生「微备份」或存在重复的协议容器";

function rawBackupStatus(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function isProtocolNotLoggedIn(code?: number): boolean {
  return code === 1102 || code === 1103;
}

export async function pollProtocolRemoteBackup(
  http: ResilientHttpClient,
  wxid: string,
  signal?: AbortSignal
): Promise<RemoteBackupStatus> {
  const data = await http.requestJson<ProtocolBackupStatusResponse>(
    `/api/wx/backup_status?w=${encodeURIComponent(wxid)}`,
    { method: "GET", signal, timeoutMs: 20_000 }
  );
  if (isProtocolNotLoggedIn(data.code)) {
    throw new ProtocolNotLoggedInError(data.msg || "请先扫码登录微信后再进行操作");
  }
  if (data.code === 1104) {
    throw new BridgeRateLimitError(data.msg || "协议端忙，正在自动重试", 2);
  }
  if (data.code === 1118) {
    return {
      phase: "error",
      proc: 0,
      proc1: 0,
      proc2: 0,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: PORT_OCCUPIED_MSG,
      rawStatus: rawBackupStatus(data.backup_status),
      rawCode: data.code,
    };
  }
  if (data.code === 1105) {
    const rawPhase = mapProtocolBackupPhase(data.backup_status);
    return {
      phase:
        rawPhase === "waiting" ||
        rawPhase === "transferring" ||
        rawPhase === "parsing" ||
        rawPhase === "finalizing"
          ? rawPhase
          : "parsing",
      proc: normalizeProgressRatio(data.backup_proc),
      proc1: normalizeProgressRatio(data.proc1),
      proc2: normalizeProgressRatio(data.proc2),
      proc3: normalizeProgressRatio(data.proc3),
      speedBps: Math.max(0, Number(data.speed || 0) || 0),
      etaMs: Math.max(0, Number(data.remaining_time || 0) || 0),
      transferredCount: Math.max(0, Number(data.index || 0) || 0),
      totalCount: Math.max(0, Number(data.total || 0) || 0),
      msg: String(data.backup_msg || data.msg || "协议端正在处理迁移备份数据..."),
      transferMode: data.transfer_mode ? String(data.transfer_mode) : undefined,
      haveChat: typeof data.have_chat === "boolean" ? data.have_chat : undefined,
      rawStatus: rawBackupStatus(data.backup_status),
      rawCode: data.code,
    };
  }
  if (data.code !== undefined && data.code !== 1) {
    return {
      phase: "error",
      proc: 0,
      proc1: 0,
      proc2: 0,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: String(data.backup_msg || data.msg || `协议端返回异常状态 (${data.code})`),
      rawStatus: rawBackupStatus(data.backup_status),
      rawCode: data.code,
    };
  }
  const phase = mapProtocolBackupPhase(data.backup_status);
  const rawMsg = String(data.backup_msg || "").trim();
  const fallbackMsg =
    data.msg && String(data.msg).trim().toLowerCase() !== "ok" ? String(data.msg).trim() : "";
  return {
    phase,
    proc: normalizeProgressRatio(data.backup_proc),
    proc1: normalizeProgressRatio(data.proc1),
    proc2: normalizeProgressRatio(data.proc2),
    proc3: normalizeProgressRatio(data.proc3),
    speedBps: Math.max(0, Number(data.speed || 0) || 0),
    etaMs: Math.max(0, Number(data.remaining_time || 0) || 0),
    transferredCount: Math.max(0, Number(data.index || 0) || 0),
    totalCount: Math.max(0, Number(data.total || 0) || 0),
    msg: rawMsg || fallbackMsg,
    transferMode: data.transfer_mode ? String(data.transfer_mode) : undefined,
    haveChat: typeof data.have_chat === "boolean" ? data.have_chat : undefined,
    rawStatus: rawBackupStatus(data.backup_status),
    rawCode: data.code,
  };
}

export async function prepareProtocolRemoteBackup(
  http: ResilientHttpClient,
  wxid: string,
  signal?: AbortSignal
): Promise<RemoteBackupPrepareResult> {
  const [status, verRes, listRes] = await Promise.all([
    pollProtocolRemoteBackup(http, wxid, signal),
    http
      .requestJson<ProtocolBackupVersionResponse>(
        `/api/wx/backup_version?w=${encodeURIComponent(wxid)}`,
        { method: "GET", signal, timeoutMs: 10_000 }
      )
      .catch(() => null),
    http
      .requestJson<ProtocolListResponse>("/api/wx/list", {
        method: "GET",
        signal,
        timeoutMs: 12_000,
      })
      .catch(() => null),
  ]);

  const matchedUser = Array.isArray(listRes?.users)
    ? listRes.users.find((u) => u.wxid === wxid)
    : undefined;
  const transferMode =
    verRes?.transfer_mode ||
    (matchedUser?.transfer_mode ? String(matchedUser.transfer_mode) : undefined) ||
    status.transferMode;
  const haveChat =
    typeof matchedUser?.have_chat === "boolean" ? matchedUser.have_chat : status.haveChat;

  const enriched: RemoteBackupStatus = {
    ...status,
    transferMode,
    haveChat,
  };

  if (
    enriched.phase === "waiting" ||
    enriched.phase === "transferring" ||
    enriched.phase === "parsing" ||
    enriched.phase === "finalizing"
  ) {
    return {
      triggerMode: "phone_push",
      transferMode,
      status: enriched,
    };
  }

  if (transferMode === "v3.5" || transferMode === "migration") {
    return {
      triggerMode: "phone_push",
      transferMode,
      status: enriched,
    };
  }

  const trig = await http
    .requestJson<{
      code?: number;
      msg?: string;
      backup_msg?: string;
      transfer_mode?: string;
      have_chat?: boolean;
      key_required?: boolean;
    }>(
      `/api/wx/backup?w=${encodeURIComponent(wxid)}`,
      { method: "GET", signal, timeoutMs: 12_000 }
    )
    .catch(() => null);

  if (isProtocolNotLoggedIn(trig?.code)) {
    throw new ProtocolNotLoggedInError(trig?.msg || "请先扫码登录微信后再进行操作");
  }
  if (trig?.code === 1118) {
    throw new BridgeClientError(PORT_OCCUPIED_MSG, 409);
  }

  if (trig && trig.code === 1) {
    const updated = await pollProtocolRemoteBackup(http, wxid, signal).catch(() => enriched);
    const resolvedTransferMode = trig.transfer_mode || transferMode;
    const resolvedHaveChat =
      typeof trig.have_chat === "boolean" ? trig.have_chat : updated.haveChat ?? haveChat;
    const trigMsg =
      typeof trig.backup_msg === "string" && trig.backup_msg.trim()
        ? trig.backup_msg.trim()
        : "";
    return {
      triggerMode: "pc_pull",
      transferMode: resolvedTransferMode,
      keyRequired: trig.key_required === true,
      status: {
        ...updated,
        transferMode: resolvedTransferMode,
        haveChat: resolvedHaveChat,
        ...(trigMsg && (!updated.msg || updated.msg === "未备份") ? { msg: trigMsg } : {}),
      },
    };
  }

  return {
    triggerMode: "phone_push",
    transferMode,
    status: enriched,
  };
}

export async function configureProtocolAccountKey(
  http: ResilientHttpClient,
  wxid: string,
  opts: { passphrase?: string; rawKey?: string }
): Promise<{ verifiedDbs: number }> {
  const cleanWxid = wxid.trim();
  if (!cleanWxid) {
    throw new BridgeClientError("缺少账号标识", 400);
  }
  if (!http.isConfigured()) {
    throw new BridgeClientError("未配置本地协议服务地址 (WX_PROTOCOL_URL)", 503);
  }
  const data = await http.requestJson<{
    code?: number;
    msg?: string;
    verified_dbs?: number;
  }>("/api/wx/db_key", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      wxid: cleanWxid,
      ...(opts.passphrase ? { passphrase: opts.passphrase.trim() } : {}),
      ...(opts.rawKey ? { raw_key: opts.rawKey.trim() } : {}),
    }),
    timeoutMs: 30_000,
  });
  if (!data || data.code !== 1) {
    throw new BridgeClientError(data?.msg || "数据库解密密钥校验未通过", 400);
  }
  return { verifiedDbs: Math.max(0, Number(data.verified_dbs ?? 0) || 0) };
}

export async function abortProtocolRemoteBackup(
  http: ResilientHttpClient,
  wxid: string
): Promise<void> {
  if (!http.isConfigured() || !wxid) return;
  await http
    .requestJson(`/api/wx/backup_break?w=${encodeURIComponent(wxid)}`, {
      method: "GET",
      timeoutMs: 8000,
    })
    .catch(() => null);
}

export async function listProtocolRemoteSessions(
  http: ResilientHttpClient,
  wxid: string
): Promise<RemoteSessionDescriptor[]> {
  const pageSize = 2000;
  const maxPages = 50;
  const seen = new Map<string, RemoteSessionDescriptor>();

  for (let page = 1; page <= maxPages; page += 1) {
    const data = await http.requestJson<ProtocolSessListResponse>(
      `/api/msg/sess_list?w=${encodeURIComponent(wxid)}&page=${page}&size=${pageSize}`,
      { method: "GET", timeoutMs: 30_000 }
    );
    if (isProtocolNotLoggedIn(data.code)) {
      throw new ProtocolNotLoggedInError(data.msg || "请先扫码登录微信后再进行操作");
    }
    if (data.code !== undefined && data.code !== 1) {
      throw new BridgeClientError(data.msg || `获取远端会话列表失败 (${data.code})`, 400);
    }
    const list = Array.isArray(data.sess) ? data.sess : [];
    for (const raw of list) {
      const s = normalizeProtocolSession(raw);
      if (s.wxid) seen.set(s.wxid, s);
    }
    if (list.length < pageSize) break;
    if (typeof data.total === "number" && seen.size >= data.total) break;
  }

  return [...seen.values()];
}

function fetchProtocolMessagePage(
  http: ResilientHttpClient,
  wxid: string,
  sessWxid: string,
  page: number,
  pageSize: number,
  signal?: AbortSignal
): Promise<ProtocolSessChatResponse> {
  const sp = new URLSearchParams({
    w: wxid,
    sess: sessWxid,
    page: String(page),
    size: String(pageSize),
  });
  return http.requestJson<ProtocolSessChatResponse>(`/api/msg/sess_chat?${sp.toString()}`, {
    method: "GET",
    signal,
    timeoutMs: 30_000,
  });
}

function validateProtocolChatPage(data: ProtocolSessChatResponse): Record<string, unknown>[] {
  if (isProtocolNotLoggedIn(data.code)) {
    throw new ProtocolNotLoggedInError(data.msg || "请先扫码登录微信后再进行操作");
  }
  if (data.code !== undefined && data.code !== 1) {
    throw new BridgeClientError(data.msg || `拉取会话消息失败 (${data.code})`, 400);
  }
  return Array.isArray(data.chats) ? data.chats : [];
}

/**
 * 流式增量拉取会话消息：
 * - 升序流支持基于 `knownSyncedCount` 的 O(Δ) 尾部安全跳页（在已存条数前一页锚定并校验首条时间戳 <= afterTime，不满足则自动回退第 1 页，绝不漏消息）
 * - 降序流支持 O(Δ) 早停
 * - 单页前瞻异步预取
 */
export async function* streamProtocolSessionMessages(
  http: ResilientHttpClient,
  wxid: string,
  sessWxid: string,
  cursor: SyncMessageCursor,
  signal?: AbortSignal
): AsyncGenerator<StreamMessagesChunk> {
  const pageSize = Math.max(50, Math.min(2000, cursor.pageSize || PROTOCOL_PAGE_SIZE));
  const batchSize = Math.max(50, cursor.batchSize || 300);
  const { afterTime, afterMsgId, knownSyncedCount = 0 } = cursor;
  let remoteTotal = 0;
  let detectedOrder: "unknown" | "desc" | "asc" = "unknown";
  let buffer: StoredMessage[] = [];
  let yieldedDone = false;

  let page = 1;
  let nextPagePromise: Promise<ProtocolSessChatResponse> | null = null;

  if (
    afterTime > 0 &&
    knownSyncedCount >= pageSize * 2 &&
    !(cursor.remoteTotal !== undefined && cursor.remoteTotal > 0 && knownSyncedCount > cursor.remoteTotal)
  ) {
    const candidatePage = Math.max(1, Math.floor((knownSyncedCount - pageSize) / pageSize) + 1);
    if (candidatePage > 1) {
      if (signal?.aborted) {
        throw new DOMException("Sync aborted", "AbortError");
      }
      const probeData = await fetchProtocolMessagePage(
        http,
        wxid,
        sessWxid,
        candidatePage,
        pageSize,
        signal
      );
      const probeList = validateProtocolChatPage(probeData);
      if (typeof probeData.total === "number" && probeData.total > remoteTotal) {
        remoteTotal = probeData.total;
      }
      if (probeList.length > 0) {
        const firstRaw = probeList[0];
        const lastRaw = probeList[probeList.length - 1];
        const firstMeta = firstRaw ? extractRawMsgMeta(firstRaw) : null;
        const lastMeta = lastRaw ? extractRawMsgMeta(lastRaw) : null;
        if (
          firstMeta &&
          lastMeta &&
          firstMeta.createTime <= lastMeta.createTime &&
          firstMeta.createTime <= afterTime
        ) {
          page = candidatePage;
          detectedOrder = firstMeta.createTime < lastMeta.createTime ? "asc" : "unknown";
          nextPagePromise = Promise.resolve(probeData);
        }
      }
    }
  }

  if (nextPagePromise === null) {
    nextPagePromise = fetchProtocolMessagePage(http, wxid, sessWxid, page, pageSize, signal);
  }

  while (nextPagePromise !== null) {
    if (signal?.aborted) {
      throw new DOMException("Sync aborted", "AbortError");
    }

    const data = await nextPagePromise;
    nextPagePromise = null;

    const rawList = validateProtocolChatPage(data);
    if (typeof data.total === "number" && data.total > remoteTotal) {
      remoteTotal = data.total;
    }
    if (rawList.length === 0) break;

    let pageMinTime = Number.MAX_SAFE_INTEGER;
    let pageMaxTime = 0;
    let firstTime = -1;
    let lastTime = -1;
    let matchedOnPage = 0;

    for (let i = 0; i < rawList.length; i += 1) {
      const raw = rawList[i];
      if (!raw) continue;
      const meta = extractRawMsgMeta(raw);
      if (i === 0) firstTime = meta.createTime;
      lastTime = meta.createTime;
      if (meta.createTime < pageMinTime) pageMinTime = meta.createTime;
      if (meta.createTime > pageMaxTime) pageMaxTime = meta.createTime;

      if (isAfterCursor(meta.createTime, meta.id, afterTime, afterMsgId)) {
        buffer.push(normalizeProtocolMessage(raw, meta, wxid));
        matchedOnPage += 1;
      }
    }

    if (detectedOrder === "unknown" && rawList.length >= 2 && firstTime !== lastTime) {
      detectedOrder = firstTime > lastTime ? "desc" : "asc";
    }

    const reachedEnd = rawList.length < pageSize;
    const canEarlyStop =
      detectedOrder === "desc" &&
      afterTime > 0 &&
      (pageMinTime < afterTime || (matchedOnPage === 0 && pageMaxTime <= afterTime));

    const hasMorePages = !reachedEnd && !canEarlyStop;
    if (hasMorePages) {
      page += 1;
      nextPagePromise = fetchProtocolMessagePage(http, wxid, sessWxid, page, pageSize, signal);
    }

    while (buffer.length >= batchSize) {
      const chunk = buffer.slice(0, batchSize);
      buffer = buffer.slice(batchSize);
      const isDone = !hasMorePages && buffer.length === 0;
      if (isDone) yieldedDone = true;
      yield {
        messages: chunk,
        remoteTotal,
        done: isDone,
      };
    }

    if (!hasMorePages) break;
  }

  if (!yieldedDone) {
    yield {
      messages: buffer,
      remoteTotal,
      done: true,
    };
  }
}

export interface ProtocolRestoreResponse {
  code?: number;
  msg?: string;
  restore_status?: number | string;
  restore_msg?: string;
  restore_proc?: number | string;
}

export async function pollProtocolRemoteRestore(
  http: ResilientHttpClient,
  wxid: string,
  signal?: AbortSignal
): Promise<RemoteRestoreStatus> {
  const cleanWxid = wxid.trim();
  if (!cleanWxid) {
    throw new BridgeClientError("回传手机参数缺失：账号标识为空", 400);
  }
  if (!http.isConfigured()) {
    throw new BridgeClientError("未配置本地协议服务地址 (WX_PROTOCOL_URL)，无法查询传回手机状态", 503);
  }
  const data = await http.requestJson<ProtocolRestoreStatusResponse>(
    `/api/wx/restore_status?w=${encodeURIComponent(cleanWxid)}`,
    { method: "GET", signal, timeoutMs: 20_000 }
  );
  if (isProtocolNotLoggedIn(data?.code)) {
    throw new ProtocolNotLoggedInError(data?.msg || "请先扫码登录微信后再执行回传手机");
  }
  if (data?.code === 1104) {
    throw new BridgeRateLimitError(data?.msg || "协议端回传通道繁忙，正在自动重试", 2);
  }
  if (data?.code === 1118) {
    return {
      phase: "error",
      proc: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: PORT_OCCUPIED_MSG,
    };
  }
  const rawStatus = data?.restore_status ?? data?.backup_status;
  const rawProc = data?.restore_proc ?? data?.backup_proc;
  const rawRestoreMsg = String(data?.restore_msg ?? data?.backup_msg ?? "").trim();
  const fallbackMsg =
    data?.msg && String(data.msg).trim().toLowerCase() !== "ok" ? String(data.msg).trim() : "";

  if (data?.code === 1105) {
    const mapped = mapProtocolRestorePhase(rawStatus);
    return {
      phase: mapped === "waiting" ? "waiting" : "transferring",
      proc: normalizeProgressRatio(rawProc),
      speedBps: Math.max(0, Number(data.speed || 0) || 0),
      etaMs: Math.max(0, Number(data.remaining_time || 0) || 0),
      transferredCount: Math.max(0, Number(data.index || 0) || 0),
      totalCount: Math.max(0, Number(data.total || 0) || 0),
      msg: rawRestoreMsg || fallbackMsg || "正在向手机微信端回传聊天记录...",
    };
  }

  if (data?.code !== undefined && data.code !== 1) {
    return {
      phase: "error",
      proc: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: rawRestoreMsg || fallbackMsg || `协议端返回回传异常状态 (${data.code})`,
    };
  }

  const phase = mapProtocolRestorePhase(rawStatus);
  return {
    phase,
    proc: phase === "completed" ? 1 : normalizeProgressRatio(rawProc),
    speedBps: Math.max(0, Number(data?.speed || 0) || 0),
    etaMs: Math.max(0, Number(data?.remaining_time || 0) || 0),
    transferredCount: Math.max(0, Number(data?.index || 0) || 0),
    totalCount: Math.max(0, Number(data?.total || 0) || 0),
    msg: rawRestoreMsg || fallbackMsg,
  };
}

export async function startProtocolRemoteRestore(
  http: ResilientHttpClient,
  wxid: string,
  sessionIds: string[],
  signal?: AbortSignal
): Promise<RemoteRestoreStatus> {
  if (signal?.aborted) {
    throw new DOMException("Restore aborted", "AbortError");
  }
  const cleanWxid = wxid.trim();
  const cleanSessions = [...new Set(sessionIds.map((s) => s.trim()).filter(Boolean))];
  if (!cleanWxid || cleanSessions.length === 0) {
    throw new BridgeClientError("回传手机参数缺失：账号或选定会话列表为空", 400);
  }
  if (!http.isConfigured()) {
    throw new BridgeClientError("未配置本地协议服务地址 (WX_PROTOCOL_URL)，无法执行传回手机", 503);
  }

  const sp = new URLSearchParams({
    w: cleanWxid,
    sessions: cleanSessions.join(","),
  });
  const data = await http.requestJson<ProtocolRestoreResponse>(
    `/api/wx/restore?${sp.toString()}`,
    {
      method: "GET",
      signal,
      timeoutMs: 15_000,
    }
  );
  if (isProtocolNotLoggedIn(data?.code)) {
    throw new ProtocolNotLoggedInError(data?.msg || "请先扫码登录微信后再执行回传手机");
  }
  if (data?.code === 1104) {
    throw new BridgeRateLimitError(data?.msg || "协议端回传通道繁忙，请稍后重试", 2);
  }
  if (data?.code === 1118) {
    throw new BridgeClientError(PORT_OCCUPIED_MSG, 409);
  }
  if (!data || typeof data.code !== "number" || data.code !== 1) {
    throw new BridgeClientError(
      data?.restore_msg || data?.msg || `协议端拒绝回传请求 (code=${String(data?.code ?? "invalid")})`,
      502
    );
  }

  const polled = await pollProtocolRemoteRestore(http, cleanWxid, signal).catch(() => null);
  if (polled && polled.phase !== "idle") {
    return polled;
  }

  const initialPhase = mapProtocolRestorePhase(data.restore_status);
  return {
    phase: initialPhase !== "idle" ? initialPhase : "waiting",
    proc: initialPhase === "completed" ? 1 : Math.max(0.02, normalizeProgressRatio(data.restore_proc)),
    speedBps: 0,
    etaMs: 0,
    transferredCount: 0,
    totalCount: cleanSessions.length,
    msg:
      String(data.restore_msg || "").trim() ||
      (data.msg && String(data.msg).trim().toLowerCase() !== "ok" ? String(data.msg).trim() : "") ||
      `已在协议端发起 ${cleanSessions.length} 个会话回传，请在手机微信端确认接收`,
  };
}

export async function abortProtocolRemoteRestore(
  http: ResilientHttpClient,
  wxid: string
): Promise<void> {
  const cleanWxid = wxid.trim();
  if (!http.isConfigured() || !cleanWxid) return;
  await http
    .requestJson(`/api/wx/restore_break?w=${encodeURIComponent(cleanWxid)}`, {
      method: "GET",
      timeoutMs: 8000,
    })
    .catch(() => null);
}
