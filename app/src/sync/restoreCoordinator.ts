import { appLogStore } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { AppEventBus } from "../events/eventBus.js";
import type { AccountSessionManager } from "../session/accountSessionManager.js";
import type { TaskStatusCode } from "../shared/constants.js";
import {
  BridgeRateLimitError,
  ProtocolNotLoggedInError,
} from "../transport/resilientHttpClient.js";
import type {
  RemoteRestoreStatus,
  RemoteSessionDescriptor,
  WeChatTransportDriver,
} from "../transport/types.js";

export interface RestoreReadinessDto {
  bridge_configured: boolean;
  account_online: boolean;
  remote_data_ready: boolean;
  remote_sessions_count: number;
  local_sessions_count: number;
  local_messages_count: number;
  unavailable_reason?: string;
}

export interface RestoreProgressState {
  wxid: string;
  restore_status: TaskStatusCode; // 0=idle, 1=running, 2=completed, 3=cancelled, 4=error
  restore_msg: string;
  restore_proc: number;
  restore_speed: number;
  restore_remain_ms: number;
  sent_messages: number;
  total_messages: number;
  updated_at: number;
}

export interface RestorableSessionDto {
  wxid: string;
  nickname: string;
  remark?: string;
  small_head?: string;
  alias?: string;
  contact_type: number;
  isgroup: boolean;
  total: number;
  size_bytes: number;
  end_time: number;
  display_content: string;
  pinned?: boolean;
}

interface ActiveRestoreJob {
  controller: AbortController;
  state: RestoreProgressState;
  cleared?: boolean;
}

const REMOTE_SESSIONS_CACHE_TTL_MS = 5_000;

/**
 * 聊天记录回传手机协调器：
 * 真实对接协议网关远端回传状态机（一次性提交选定会话列表、轮询协议网关真实传输进度、支持主动中止），
 * 并在发起前严格核验协议端 `.xb` 会话就绪度，彻底杜绝离线导入空库假就绪与本地切分假推流。
 */
export class RestoreCoordinator {
  private readonly store: SqliteStore;
  private readonly driver: WeChatTransportDriver;
  private readonly sessions: AccountSessionManager;
  private readonly events: AppEventBus;
  private readonly pollIntervalMs: number;
  private readonly waitingPhoneTimeoutMs: number;
  private readonly states = new Map<string, RestoreProgressState>();
  private readonly activeJobs = new Map<string, ActiveRestoreJob>();
  private readonly remoteSessionsCache = new Map<
    string,
    { fetchedAt: number; sessions: RemoteSessionDescriptor[] }
  >();

  constructor(
    store: SqliteStore,
    driver: WeChatTransportDriver,
    sessions: AccountSessionManager,
    events: AppEventBus,
    opts?: {
      pollIntervalMs?: number;
      waitingPhoneTimeoutMs?: number;
    }
  ) {
    this.store = store;
    this.driver = driver;
    this.sessions = sessions;
    this.events = events;
    this.pollIntervalMs = Math.max(20, opts?.pollIntervalMs ?? 800);
    this.waitingPhoneTimeoutMs = Math.max(100, opts?.waitingPhoneTimeoutMs ?? 180_000);
  }

  private emitProgress(state: RestoreProgressState): void {
    this.states.set(state.wxid, { ...state });
    this.events.emit({
      type: "restore_progress",
      wxid: state.wxid,
      status: state.restore_status,
      proc: state.restore_proc,
      msg: state.restore_msg,
    });
  }

  private async fetchOnlineRemoteSessions(
    wxid: string,
    forceRefresh = false
  ): Promise<RemoteSessionDescriptor[]> {
    const cached = this.remoteSessionsCache.get(wxid);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < REMOTE_SESSIONS_CACHE_TTL_MS) {
      return cached.sessions;
    }
    try {
      const list = await this.driver.listRemoteSessions(wxid);
      const nonEmpty = list.filter((s) => Boolean(s.wxid));
      this.remoteSessionsCache.set(wxid, {
        fetchedAt: Date.now(),
        sessions: nonEmpty,
      });
      return nonEmpty;
    } catch (err) {
      if (err instanceof ProtocolNotLoggedInError) {
        this.sessions.markDisconnected(wxid, err.message);
      }
      return [];
    }
  }

  getReadiness(wxid: string): RestoreReadinessDto {
    const db = this.store.findAccountDb(wxid);
    const summary = db?.getSummary();
    const bridgeConfigured = this.driver.isConfigured();
    const conn = this.sessions.getCachedConnectionState(wxid);
    const accountOnline = bridgeConfigured && conn.state === "online";
    const localSessionsCount = summary?.sessions_count ?? 0;
    const localMessagesCount = summary?.messages_count ?? 0;
    const cachedRemote = this.remoteSessionsCache.get(wxid);
    const remoteSessionsCount = accountOnline ? (cachedRemote?.sessions.length ?? 0) : 0;
    const remoteDataReady = accountOnline && remoteSessionsCount > 0;

    let unavailableReason: string | undefined;
    if (!bridgeConfigured) {
      unavailableReason = "未检测到 WX_PROTOCOL_URL 协议网关服务，暂时无法向手机端推送聊天记录。";
    } else if (!accountOnline) {
      unavailableReason = "当前账号已离线，请先扫码重新登录后再传回手机。";
    } else if (!remoteDataReady) {
      unavailableReason =
        localMessagesCount > 0
          ? "当前账号仅在兰言本地存有归档，协议网关侧无微备份原库（.xb），暂不支持直接传回手机；请使用「导出记录」导出离线归档。"
          : "协议网关与本地均暂无可传回手机的聊天记录，请先从手机备份聊天记录。";
    }

    return {
      bridge_configured: bridgeConfigured,
      account_online: accountOnline,
      remote_data_ready: remoteDataReady,
      remote_sessions_count: remoteSessionsCount,
      local_sessions_count: localSessionsCount,
      local_messages_count: localMessagesCount,
      ...(unavailableReason ? { unavailable_reason: unavailableReason } : {}),
    };
  }

  async refreshReadiness(wxid: string): Promise<RestoreReadinessDto> {
    if (this.driver.isConfigured()) {
      const conn = await this.sessions
        .refreshAccountConnection(wxid)
        .catch(() => this.sessions.getCachedConnectionState(wxid));
      if (conn.state === "online") {
        await this.fetchOnlineRemoteSessions(wxid, true);
      } else {
        this.remoteSessionsCache.delete(wxid);
      }
    } else {
      this.remoteSessionsCache.delete(wxid);
    }
    return this.getReadiness(wxid);
  }

  async listRestorableSessions(
    wxid: string,
    opts?: { forceRefresh?: boolean }
  ): Promise<RestorableSessionDto[]> {
    const db = this.store.findAccountDb(wxid);
    const localList = db
      ? db.querySessionList({ page: 1, size: 5000, sort: "recent" }).sess.filter((s) => s.total > 0)
      : [];
    const localByWxid = new Map(localList.map((s) => [s.wxid, s]));

    const conn = this.sessions.getCachedConnectionState(wxid);
    if (!this.driver.isConfigured() || conn.state !== "online") {
      return localList.map((s) => ({
        wxid: s.wxid,
        nickname: s.nickname,
        remark: s.remark,
        small_head: s.small_head,
        alias: s.alias,
        contact_type: s.contact_type,
        isgroup: s.isgroup,
        total: s.total,
        size_bytes: s.size_bytes,
        end_time: s.end_time,
        display_content: s.display_content,
        pinned: s.pinned,
      }));
    }

    const remotes = await this.fetchOnlineRemoteSessions(wxid, Boolean(opts?.forceRefresh));
    const merged: RestorableSessionDto[] = [];
    for (const r of remotes) {
      const local = localByWxid.get(r.wxid);
      const count = Math.max(Number(r.remote_total || 0), local?.total ?? 0);
      if (count <= 0 && !local) continue;
      merged.push({
        wxid: r.wxid,
        nickname: local?.nickname || r.nickname || r.wxid,
        remark: local?.remark ?? r.remark,
        small_head: local?.small_head ?? r.small_head,
        alias: local?.alias ?? r.alias,
        contact_type: local?.contact_type ?? r.contact_type,
        isgroup: local?.isgroup ?? r.isgroup,
        total: Math.max(1, count),
        size_bytes: Math.max(local?.size_bytes ?? 0, Number(r.remote_size_bytes || 0)),
        end_time: Math.max(local?.end_time ?? 0, Number(r.last_time || 0)),
        display_content: local?.display_content || r.display_content || "",
        pinned: local?.pinned ?? r.pinned,
      });
    }
    return merged.sort((a, b) => b.end_time - a.end_time);
  }

  getStatus(wxid: string): RestoreProgressState {
    return (
      this.states.get(wxid) ?? {
        wxid,
        restore_status: 0,
        restore_msg: "待命",
        restore_proc: 0,
        restore_speed: 0,
        restore_remain_ms: 0,
        sent_messages: 0,
        total_messages: 0,
        updated_at: 0,
      }
    );
  }

  async startRestore(wxid: string, sessionIds?: string[]): Promise<RestoreProgressState> {
    const running = this.activeJobs.get(wxid);
    if (running) return running.state;

    if (!this.driver.isConfigured()) {
      throw new Error("未配置本地接入驱动 (WX_PROTOCOL_URL)，无法执行传回手机");
    }
    const conn = await this.sessions
      .refreshAccountConnection(wxid)
      .catch(() => this.sessions.getCachedConnectionState(wxid));
    if (conn.state !== "online") {
      throw new Error("当前账号未在线，请先扫码登录后再传回手机");
    }

    const availableSessions = await this.listRestorableSessions(wxid, { forceRefresh: true });
    if (availableSessions.length === 0) {
      const localCount = this.store.findAccountDb(wxid)?.getSummary().messages_count ?? 0;
      throw new Error(
        localCount > 0
          ? "协议网关侧未找到该账号的微备份原库（.xb），离线导入账号暂不支持直接传回手机，请使用「导出记录」导出离线归档"
          : "未找到可传回手机的会话消息，请先完成备份"
      );
    }

    const selectedSet =
      Array.isArray(sessionIds) && sessionIds.length > 0 ? new Set(sessionIds) : null;
    const targets = selectedSet
      ? availableSessions.filter((s) => selectedSet.has(s.wxid))
      : availableSessions;

    if (targets.length === 0) {
      throw new Error("选定的会话不在协议网关可回传列表中，请刷新列表后重试");
    }

    const targetIds = targets.map((s) => s.wxid);
    const totalMessages = targets.reduce((sum, s) => sum + s.total, 0);
    const controller = new AbortController();

    const initialRemote = await this.driver.startRemoteRestore(wxid, targetIds, controller.signal);

    if (initialRemote.phase === "error") {
      throw new Error(initialRemote.msg || "协议端拒绝了传回手机请求");
    }

    const state: RestoreProgressState = {
      wxid,
      restore_status: initialRemote.phase === "completed" ? 2 : 1,
      restore_msg:
        initialRemote.phase === "completed"
          ? initialRemote.msg || `回传完成，共恢复 ${targets.length} 个会话（${totalMessages} 条消息）`
          : initialRemote.msg ||
            `已向手机发起 ${targets.length} 个会话回传（共 ${totalMessages} 条消息），请在手机微信确认接收...`,
      restore_proc:
        initialRemote.phase === "completed"
          ? 1
          : Math.max(0.02, Math.min(0.99, initialRemote.proc || 0.02)),
      restore_speed: initialRemote.speedBps || 0,
      restore_remain_ms: initialRemote.phase === "completed" ? 0 : initialRemote.etaMs || 0,
      sent_messages:
        initialRemote.phase === "completed"
          ? totalMessages
          : Math.min(totalMessages, Math.round((initialRemote.proc || 0) * totalMessages)),
      total_messages: totalMessages,
      updated_at: Math.floor(Date.now() / 1000),
    };

    if (initialRemote.phase === "completed") {
      this.emitProgress(state);
      appLogStore.info("backup", `账号 ${wxid} 聊天记录回传完成`, state.restore_msg);
      return state;
    }

    const jobEntry: ActiveRestoreJob = { controller, state };
    this.activeJobs.set(wxid, jobEntry);
    this.emitProgress(state);

    void this.monitorRemoteRestore(
      wxid,
      targets.length,
      totalMessages,
      initialRemote,
      controller,
      state,
      jobEntry
    );
    return state;
  }

  private applyRemoteRestoreProgress(
    state: RestoreProgressState,
    remote: RemoteRestoreStatus,
    sessionCount: number,
    totalMessages: number
  ): void {
    const ratioFromCounts =
      remote.totalCount > 0 && remote.transferredCount > 0
        ? Math.min(0.99, remote.transferredCount / remote.totalCount)
        : 0;
    const effectiveProc = Math.max(
      state.restore_proc,
      Math.min(0.99, Math.max(remote.proc || 0, ratioFromCounts))
    );
    state.restore_proc = effectiveProc;
    state.restore_speed = remote.speedBps || 0;
    state.restore_remain_ms = remote.etaMs || 0;
    state.sent_messages = Math.min(
      totalMessages,
      Math.max(state.sent_messages, Math.round(effectiveProc * totalMessages))
    );
    state.restore_msg =
      remote.msg ||
      (remote.phase === "waiting"
        ? `等待手机微信确认接收（共 ${sessionCount} 个会话）...`
        : `正在向手机回传聊天记录（${Math.round(effectiveProc * 100)}%）...`);
    state.updated_at = Math.floor(Date.now() / 1000);
  }

  private async sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new DOMException("Restore cancelled", "AbortError");
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("Restore cancelled", "AbortError"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async monitorRemoteRestore(
    wxid: string,
    sessionCount: number,
    totalMessages: number,
    initialRemote: RemoteRestoreStatus,
    controller: AbortController,
    state: RestoreProgressState,
    jobEntry: ActiveRestoreJob
  ): Promise<void> {
    const startedAt = Date.now();
    let sawTransferring = initialRemote.phase === "transferring";

    try {
      while (!controller.signal.aborted) {
        await this.sleepWithAbort(this.pollIntervalMs, controller.signal);

        let remote: RemoteRestoreStatus;
        try {
          remote = await this.driver.pollRemoteRestore(wxid, controller.signal);
        } catch (pollErr) {
          if (pollErr instanceof BridgeRateLimitError) {
            continue;
          }
          throw pollErr;
        }

        if (remote.phase === "transferring") {
          sawTransferring = true;
          this.applyRemoteRestoreProgress(state, remote, sessionCount, totalMessages);
          this.emitProgress(state);
          continue;
        }

        if (remote.phase === "waiting") {
          if (Date.now() - startedAt > this.waitingPhoneTimeoutMs) {
            void this.driver.abortRemoteRestore?.(wxid).catch(() => null);
            throw new Error("等待手机微信确认接收超时，已自动中止回传任务");
          }
          this.applyRemoteRestoreProgress(state, remote, sessionCount, totalMessages);
          this.emitProgress(state);
          continue;
        }

        if (remote.phase === "completed" || (remote.phase === "idle" && sawTransferring)) {
          state.restore_status = 2;
          state.restore_proc = 1;
          state.restore_speed = 0;
          state.restore_remain_ms = 0;
          state.sent_messages = totalMessages;
          state.restore_msg =
            remote.msg || `回传完成，共恢复 ${sessionCount} 个会话（${totalMessages} 条消息）至手机端`;
          state.updated_at = Math.floor(Date.now() / 1000);
          this.emitProgress(state);
          appLogStore.info("backup", `账号 ${wxid} 聊天记录回传完成`, state.restore_msg);
          return;
        }

        if (remote.phase === "cancelled" || (remote.phase === "idle" && !sawTransferring)) {
          state.restore_status = 3;
          state.restore_speed = 0;
          state.restore_remain_ms = 0;
          state.restore_msg = remote.msg || "手机端已取消或结束回传";
          state.updated_at = Math.floor(Date.now() / 1000);
          this.emitProgress(state);
          appLogStore.warn("backup", `账号 ${wxid} 回传已取消`, state.restore_msg);
          return;
        }

        if (remote.phase === "error") {
          throw new Error(remote.msg || "协议端回传中断");
        }
      }
    } catch (err) {
      if (jobEntry.cleared) return;
      if (err instanceof ProtocolNotLoggedInError) {
        this.sessions.markDisconnected(wxid, err.message);
      }
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      state.restore_status = isAbort ? 3 : 4;
      state.restore_speed = 0;
      state.restore_remain_ms = 0;
      state.restore_msg = isAbort
        ? "已取消传回手机"
        : err instanceof Error
        ? err.message
        : "传回手机失败";
      state.updated_at = Math.floor(Date.now() / 1000);
      this.emitProgress(state);
      appLogStore.warn("backup", `账号 ${wxid} 回传${isAbort ? "取消" : "失败"}`, state.restore_msg);
    } finally {
      if (this.activeJobs.get(wxid) === jobEntry) {
        this.activeJobs.delete(wxid);
      }
    }
  }

  clearState(wxid: string): void {
    void this.driver.abortRemoteRestore?.(wxid).catch(() => null);
    const running = this.activeJobs.get(wxid);
    if (running) {
      running.cleared = true;
      running.controller.abort();
      this.activeJobs.delete(wxid);
    }
    this.states.delete(wxid);
    this.remoteSessionsCache.delete(wxid);
  }

  hasActiveRestore(): boolean {
    return this.activeJobs.size > 0;
  }

  cancelRestore(wxid: string): RestoreProgressState {
    void this.driver.abortRemoteRestore?.(wxid).catch(() => null);
    const running = this.activeJobs.get(wxid);
    if (running) {
      running.controller.abort();
      return {
        ...running.state,
        restore_status: 3,
        restore_speed: 0,
        restore_remain_ms: 0,
        restore_msg: "已取消传回手机",
        updated_at: Math.floor(Date.now() / 1000),
      };
    }
    const next: RestoreProgressState = {
      ...this.getStatus(wxid),
      restore_status: 3,
      restore_speed: 0,
      restore_msg: "已取消传回手机",
      restore_remain_ms: 0,
      updated_at: Math.floor(Date.now() / 1000),
    };
    this.emitProgress(next);
    return next;
  }
}
