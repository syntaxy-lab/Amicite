import { appLogStore } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { StoredMessage } from "../db/types.js";
import type { AppEventBus } from "../events/eventBus.js";
import type { AccountSessionManager } from "../session/accountSessionManager.js";
import type { TaskStatusCode } from "../shared/constants.js";
import type { WeChatTransportDriver } from "../transport/types.js";
import { EmaThroughputEstimator } from "./emaEstimator.js";

export interface RestoreReadinessDto {
  bridge_configured: boolean;
  account_online: boolean;
  local_sessions_count: number;
  local_messages_count: number;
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

interface ActiveRestoreJob {
  controller: AbortController;
  state: RestoreProgressState;
  cleared?: boolean;
}

const RESTORE_BATCH_SIZE = 250;

/**
 * 聊天记录回传手机协调器：
 * 流式遍历本地 SQLite 会话消息，按固定分片大小推送至手机端，恒定内存占用 + EMA 速率预估。
 */
export class RestoreCoordinator {
  private readonly store: SqliteStore;
  private readonly driver: WeChatTransportDriver;
  private readonly sessions: AccountSessionManager;
  private readonly events: AppEventBus;
  private readonly states = new Map<string, RestoreProgressState>();
  private readonly activeJobs = new Map<string, ActiveRestoreJob>();

  constructor(
    store: SqliteStore,
    driver: WeChatTransportDriver,
    sessions: AccountSessionManager,
    events: AppEventBus
  ) {
    this.store = store;
    this.driver = driver;
    this.sessions = sessions;
    this.events = events;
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

  getReadiness(wxid: string): RestoreReadinessDto {
    const db = this.store.findAccountDb(wxid);
    const summary = db?.getSummary();
    const conn = this.sessions.getCachedConnectionState(wxid);
    return {
      bridge_configured: this.driver.isConfigured(),
      account_online: conn.state === "online",
      local_sessions_count: summary?.sessions_count ?? 0,
      local_messages_count: summary?.messages_count ?? 0,
    };
  }

  async refreshReadiness(wxid: string): Promise<RestoreReadinessDto> {
    if (this.driver.isConfigured()) {
      await this.sessions.refreshAccountConnection(wxid).catch(() => undefined);
    }
    return this.getReadiness(wxid);
  }

  listRestorableSessions(wxid: string) {
    const db = this.store.findAccountDb(wxid);
    if (!db) return [];
    const { sess } = db.querySessionList({ page: 1, size: 2000, sort: "recent" });
    return sess.filter((s) => s.total > 0);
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

    const db = this.store.findAccountDb(wxid);
    if (!db) {
      throw new Error("当前账号暂无本地存档数据，请先完成备份或导入迁移包");
    }

    const allSessions = this.listRestorableSessions(wxid);
    const selectedSet =
      Array.isArray(sessionIds) && sessionIds.length > 0 ? new Set(sessionIds) : null;
    const targets = selectedSet ? allSessions.filter((s) => selectedSet.has(s.wxid)) : allSessions;

    if (targets.length === 0) {
      throw new Error("未找到可传回手机的会话消息");
    }

    const totalMessages = targets.reduce((sum, s) => sum + s.total, 0);
    const controller = new AbortController();
    const state: RestoreProgressState = {
      wxid,
      restore_status: 1,
      restore_msg: `准备回传 ${targets.length} 个会话（共 ${totalMessages} 条消息）...`,
      restore_proc: 0.01,
      restore_speed: 0,
      restore_remain_ms: 0,
      sent_messages: 0,
      total_messages: totalMessages,
      updated_at: Math.floor(Date.now() / 1000),
    };
    const jobEntry: ActiveRestoreJob = { controller, state };
    this.activeJobs.set(wxid, jobEntry);
    this.emitProgress(state);

    void this.runRestorePipeline(wxid, targets, totalMessages, controller, state, jobEntry);
    return state;
  }

  private async runRestorePipeline(
    wxid: string,
    targets: ReturnType<RestoreCoordinator["listRestorableSessions"]>,
    totalMessages: number,
    controller: AbortController,
    state: RestoreProgressState,
    jobEntry: ActiveRestoreJob
  ): Promise<void> {
    const db = this.store.findAccountDb(wxid);
    if (!db) {
      this.activeJobs.delete(wxid);
      return;
    }
    const ema = new EmaThroughputEstimator(0.3);
    let sentMsgs = 0;
    let bytesSent = 0;

    try {
      for (let i = 0; i < targets.length; i += 1) {
        const s = targets[i];
        if (!s) continue;
        let batch: StoredMessage[] = [];

        const flush = async () => {
          if (batch.length === 0) return;
          if (controller.signal.aborted) throw new DOMException("Restore cancelled", "AbortError");
          const currentBatchLen = batch.length;
          const res = await this.driver.pushRestoreBatch(
            wxid,
            { wxid: s.wxid, nickname: s.remark || s.nickname, isgroup: s.isgroup },
            batch,
            controller.signal
          );
          if (!Number.isFinite(res.accepted) || res.accepted <= 0) {
            throw new Error(
              `协议端未能确认接收会话「${s.remark || s.nickname}」的回传消息分片 (${currentBatchLen} 条)`
            );
          }
          sentMsgs += res.accepted;
          bytesSent += res.bytesSent;
          batch = [];

          const perf = ema.sample(sentMsgs, bytesSent, Math.max(0, totalMessages - sentMsgs));
          state.sent_messages = sentMsgs;
          state.restore_proc = totalMessages > 0 ? Math.min(0.99, sentMsgs / totalMessages) : 0.9;
          state.restore_speed = perf.bytesPerSec;
          state.restore_remain_ms = perf.etaMs;
          state.restore_msg = `正在回传「${s.remark || s.nickname}」(${i + 1}/${targets.length})`;
          state.updated_at = Math.floor(Date.now() / 1000);
          this.emitProgress(state);
        };

        for (const msg of db.iterateExportSessionMessages(s.wxid, { order: "asc" })) {
          batch.push(msg);
          if (batch.length >= RESTORE_BATCH_SIZE) {
            await flush();
          }
        }
        await flush();
      }

      state.restore_status = 2;
      state.restore_proc = 1;
      state.restore_remain_ms = 0;
      state.sent_messages = sentMsgs;
      state.restore_msg = `回传完成，共发送 ${sentMsgs} 条消息至手机端`;
      state.updated_at = Math.floor(Date.now() / 1000);
      this.emitProgress(state);
      appLogStore.info("backup", `账号 ${wxid} 聊天记录回传完成`, state.restore_msg);
    } catch (err) {
      if (jobEntry.cleared) return;
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      state.restore_status = isAbort ? 3 : 4;
      state.restore_remain_ms = 0;
      state.restore_msg = isAbort
        ? "已取消回传手机"
        : err instanceof Error
        ? err.message
        : "回传手机失败";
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
    const running = this.activeJobs.get(wxid);
    if (running) {
      running.cleared = true;
      running.controller.abort();
      this.activeJobs.delete(wxid);
    }
    this.states.delete(wxid);
  }

  cancelRestore(wxid: string): RestoreProgressState {
    const running = this.activeJobs.get(wxid);
    if (running) {
      running.controller.abort();
      return running.state;
    }
    const next: RestoreProgressState = {
      ...this.getStatus(wxid),
      restore_status: 3,
      restore_msg: "已取消回传",
      restore_remain_ms: 0,
      updated_at: Math.floor(Date.now() / 1000),
    };
    this.emitProgress(next);
    return next;
  }
}
