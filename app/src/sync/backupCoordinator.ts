import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appLogStore } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import { formatDateYMD, isDefinitePersonalWxid, isGroupWxid } from "../db/helpers.js";
import type { BackupHistoryItem } from "../db/types.js";
import type { AppEventBus } from "../events/eventBus.js";
import type { AccountSessionManager } from "../session/accountSessionManager.js";
import { ProtocolNotLoggedInError } from "../transport/resilientHttpClient.js";
import type {
  RemoteAccountDescriptor,
  RemoteBackupPhase,
  RemoteBackupStatus,
  WeChatTransportDriver,
} from "../transport/types.js";
import {
  applyRemoteTransferStatus,
  type BackupSyncRunnerDeps,
  runLocalOrganize,
  runRemoteSyncPipeline,
} from "./backupSyncRunner.js";
import {
  type ActiveJobEntry,
  type BackupNotice,
  type BackupProgressState,
  type BackupProtectionState,
  type BackupRunRequest,
  type ExternalTaskHandle,
  hasUnsyncedRemoteData,
  type IncrementalBackupAnchor,
  type SelectableSessionDto,
} from "./backupTypes.js";
import { inspectSharedXbSyncState } from "./localXbFastSync.js";
import { invalidateStorageTempCache } from "./storageCacheRelief.js";
import {
  cleanupOrphanedEncryptedChunks,
  DEFAULT_ORPHAN_CHUNK_MIN_AGE_MS,
  formatFreedBytes,
} from "./protocolTempCleanup.js";

export type {
  BackupNotice,
  BackupProgressState,
  BackupProtectionState,
  BackupRunRequest,
  ExternalTaskHandle,
  SelectableSessionDto,
};

/**
 * 增量备份协调器：
 * 1. 单账号互斥单飞锁，避免并发写入冲突
 * 2. 基于会话增量水印 + 有界去重窗口的流式入库，断线/取消后自动续传
 * 3. 三阶段 (会话发现 -> 流式同步 -> WAL/FTS 索引) EMA 平滑进度与实时 SSE 推送
 */
const IDLE_ORPHAN_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

export class BackupCoordinator {
  private readonly store: SqliteStore;
  private readonly driver: WeChatTransportDriver;
  private readonly sessions: AccountSessionManager;
  private readonly events: AppEventBus;
  private readonly localMediaDir: string;
  private readonly waitingPhoneTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly transferStallWarnMs: number;
  private readonly transferPauseTimeoutMs: number;
  private readonly orphanChunkMinAgeMs: number;
  private readonly startupCleanupDelayMs: number;
  private readonly startedAt = Date.now();
  private consecutiveIdleObservations = 0;
  private readonly states = new Map<string, BackupProgressState>();
  private readonly activeJobs = new Map<string, ActiveJobEntry>();
  private readonly lastObservedRemotePhases = new Map<string, RemoteBackupPhase>();
  private readonly lastObservedTransferModes = new Map<string, string>();
  private readonly lastObservedRemoteLastTime = new Map<string, number>();
  private readonly manualCancelCooldownUntil = new Map<string, number>();
  private readonly cancelledRemoteStickiness = new Set<string>();
  private readonly suppressedAutoIngestWxids = new Set<string>();
  private readonly lastCheckedReadyFingerprint = new Map<string, string>();
  private readonly probingReadyWxids = new Set<string>();
  private lastIdleCleanupAt = 0;
  private cleanupInFlight: Promise<{
    freedBytes: number;
    readonlyBlocked: boolean;
    deletedFiles: number;
  }> | null = null;
  private latestNotice: { notice: BackupNotice; createdAt: number } | null = null;

  constructor(
    store: SqliteStore,
    driver: WeChatTransportDriver,
    sessions: AccountSessionManager,
    events: AppEventBus,
    localMediaDir?: string,
    opts?: {
      waitingPhoneTimeoutMs?: number;
      pollIntervalMs?: number;
      transferStallWarnMs?: number;
      transferPauseTimeoutMs?: number;
      orphanChunkMinAgeMs?: number;
      startupCleanupDelayMs?: number;
    }
  ) {
    this.store = store;
    this.driver = driver;
    this.sessions = sessions;
    this.events = events;
    this.localMediaDir = localMediaDir ? path.resolve(localMediaDir) : "";
    this.waitingPhoneTimeoutMs = Math.max(50, opts?.waitingPhoneTimeoutMs ?? 180_000);
    this.pollIntervalMs = Math.max(10, opts?.pollIntervalMs ?? 800);
    this.transferStallWarnMs = Math.max(50, opts?.transferStallWarnMs ?? 90_000);
    this.transferPauseTimeoutMs = Math.max(50, opts?.transferPauseTimeoutMs ?? 15 * 60_000);
    this.orphanChunkMinAgeMs = Math.max(
      0,
      opts?.orphanChunkMinAgeMs ?? DEFAULT_ORPHAN_CHUNK_MIN_AGE_MS
    );
    this.startupCleanupDelayMs = Math.max(0, opts?.startupCleanupDelayMs ?? 60_000);
  }

  recordObservedRemotePhase(wxid: string, phase: RemoteBackupPhase): void {
    const clean = (wxid || "").trim();
    if (!clean) return;
    this.lastObservedRemotePhases.set(clean, phase);
  }

  recordObservedTransferMode(wxid: string, transferMode?: string): void {
    const clean = (wxid || "").trim();
    const mode = (transferMode || "").trim();
    if (!clean || !mode) return;
    this.lastObservedTransferModes.set(clean, mode);
  }

  getTransferMode(wxid: string): string | undefined {
    const clean = (wxid || "").trim();
    if (!clean) return undefined;
    return this.lastObservedTransferModes.get(clean);
  }

  getIncrementalAnchor(wxid: string): IncrementalBackupAnchor {
    const db = this.store.findAccountDb(wxid);
    const wm = db?.getIncrementalWatermarkSummary();
    const latestMsgTime = wm?.latest_msg_time ?? 0;
    const lastBackupTime = wm?.last_backup_time ?? 0;
    const recommendedSinceTime = latestMsgTime || lastBackupTime || 0;
    const transferMode = this.getTransferMode(wxid);
    const protocolLastTime = this.lastObservedRemoteLastTime.get(wxid) ?? 0;
    const isXWeChatPullMode = Boolean(transferMode?.startsWith("xwechat"));
    const isPushOnlyMode = transferMode === "v3.5" || transferMode === "migration";
    const protocolHasCheckpoint =
      isXWeChatPullMode || (protocolLastTime > 0 && !isPushOnlyMode);
    return {
      latest_msg_time: latestMsgTime,
      last_backup_time: lastBackupTime,
      recommended_since_time: recommendedSinceTime,
      ...(recommendedSinceTime > 0
        ? { recommended_start_date: formatDateYMD(recommendedSinceTime) }
        : {}),
      archived_sessions: wm?.archived_sessions ?? 0,
      archived_messages: wm?.archived_messages ?? 0,
      ...(transferMode ? { transfer_mode: transferMode } : {}),
      protocol_last_time: protocolLastTime,
      protocol_has_checkpoint: protocolHasCheckpoint,
    };
  }

  async configureAccountKey(
    wxid: string,
    opts: { passphrase?: string; rawKey?: string }
  ): Promise<{ verifiedDbs: number }> {
    const clean = (wxid || "").trim();
    if (!clean) {
      throw new Error("缺少账号标识");
    }
    if (!this.driver.isConfigured() || !this.driver.configureAccountKey) {
      throw new Error("当前协议驱动不支持本地数据库密钥绑定");
    }
    const res = await this.driver.configureAccountKey(clean, opts);
    this.suppressedAutoIngestWxids.delete(clean);
    this.lastCheckedReadyFingerprint.delete(clean);
    return res;
  }

  isAccountParsingOrFinalizing(wxid: string): boolean {
    const clean = (wxid || "").trim();
    if (!clean) return false;
    const jobPhase = this.activeJobs.get(clean)?.state.remote_phase;
    const observedPhase = this.lastObservedRemotePhases.get(clean);
    return (
      jobPhase === "parsing" ||
      jobPhase === "finalizing" ||
      observedPhase === "parsing" ||
      observedPhase === "finalizing"
    );
  }

  getActiveBackupProtectionState(): BackupProtectionState {
    const activeSet = new Set<string>();
    const parsingSet = new Set<string>();
    let hasTransferring = false;
    let hasParsing = false;
    let hasLocalIngest = false;
    let hasWaiting = false;
    let protectProtocol = false;

    for (const [wxid, job] of this.activeJobs) {
      activeSet.add(wxid);
      const rp = job.state.remote_phase;
      if (rp === "parsing" || rp === "finalizing") {
        parsingSet.add(wxid);
        hasParsing = true;
        protectProtocol = true;
      } else if (rp === "transferring") {
        hasTransferring = true;
        protectProtocol = true;
      } else if (job.state.stage === "fetching" && rp !== "waiting") {
        hasTransferring = true;
        protectProtocol = true;
      } else if (
        job.state.stage === "syncing" ||
        job.state.stage === "indexing" ||
        job.state.stage === "wxbackup_import" ||
        job.state.stage === "archive_import"
      ) {
        hasLocalIngest = true;
      } else if (job.state.stage === "waiting_phone" || rp === "waiting") {
        hasWaiting = true;
      }
    }

    for (const [wxid, phase] of this.lastObservedRemotePhases) {
      if (phase === "transferring" || phase === "parsing" || phase === "finalizing") {
        activeSet.add(wxid);
        protectProtocol = true;
        if (phase === "parsing" || phase === "finalizing") {
          parsingSet.add(wxid);
          hasParsing = true;
        } else {
          hasTransferring = true;
        }
      }
    }

    const activeWxids = [...activeSet];
    const parsingWxids = [...parsingSet];
    const busy = this.activeJobs.size > 0 || protectProtocol;

    let reason = "";
    if (hasParsing) {
      reason = "协议端正在解密整理已上传的聊天记录，请等待整理完成后再操作";
    } else if (hasTransferring) {
      reason = "正在从手机端传输聊天记录，请等待传输与入库完成后再操作";
    } else if (hasLocalIngest) {
      reason = "正在将聊天记录合并入库或写入索引，请等待完成后再操作";
    } else if (hasWaiting || busy) {
      reason = "当前有备份任务正在执行中，请等待或取消后再操作";
    }

    return {
      busy,
      protectProtocol,
      activeWxids,
      parsingWxids,
      reason,
    };
  }

  private getRunnerDeps(): BackupSyncRunnerDeps {
    return {
      store: this.store,
      driver: this.driver,
      sessions: this.sessions,
      events: this.events,
      localMediaDir: this.localMediaDir,
      waitingPhoneTimeoutMs: this.waitingPhoneTimeoutMs,
      pollIntervalMs: this.pollIntervalMs,
      transferStallWarnMs: this.transferStallWarnMs,
      transferPauseTimeoutMs: this.transferPauseTimeoutMs,
      manualCancelCooldownUntil: this.manualCancelCooldownUntil,
      activeJobs: this.activeJobs,
      emitProgress: (state) => this.emitProgress(state),
      emitNotice: (level, title, message) => {
        this.emitNotice(level, title, message);
      },
      onRemotePhaseObserved: (w, phase) => this.recordObservedRemotePhase(w, phase),
      cleanupProtocolEncryptedTempAsync: (context) =>
        this.cleanupProtocolEncryptedTempAsync(context),
      cleanupAccountEncryptedTempOnComplete: (w, entry) =>
        this.cleanupProtocolEncryptedTempAsync("completed_sync", {
          wxid: w,
          minAgeMs: 0,
          ignoreJobEntry: entry,
          suppressNotice: true,
        }),
    };
  }

  getLatestNotice(): BackupNotice | undefined {
    if (!this.latestNotice) return undefined;
    if (Date.now() - this.latestNotice.createdAt > 15 * 60_000) {
      this.latestNotice = null;
      return undefined;
    }
    return this.latestNotice.notice;
  }

  consumeLatestNotice(): BackupNotice | undefined {
    const notice = this.getLatestNotice();
    if (notice) {
      this.latestNotice = null;
    }
    return notice;
  }

  ackNotice(id?: string): boolean {
    if (!this.latestNotice) return false;
    if (!id || this.latestNotice.notice.id === id) {
      this.latestNotice = null;
      return true;
    }
    return false;
  }

  private emitNotice(level: "warning" | "info", title: string, message: string): BackupNotice {
    const notice: BackupNotice = {
      id: `notice_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      level,
      title,
      message,
    };
    this.latestNotice = { notice, createdAt: Date.now() };
    if (level === "info") {
      appLogStore.info("backup", title, message);
    } else {
      appLogStore.warn("backup", title, message);
    }
    this.events.emit({ type: "notice", ...notice });
    return notice;
  }

  tryStartExternalTask(
    wxid: string,
    opts: {
      stage: "wxbackup_import" | "archive_import";
      msg: string;
      sessionCount?: number;
      messageCount?: number;
      sizeBytes?: number;
    }
  ): ExternalTaskHandle | null {
    if (this.activeJobs.has(wxid)) {
      return null;
    }
    const controller = new AbortController();
    const initialState: BackupProgressState = {
      wxid,
      status: 1,
      stage: opts.stage,
      proc: 0.01,
      stage_fetch_proc: 0,
      stage_sync_proc: 0,
      stage_index_proc: 0,
      msg: opts.msg,
      session_count: opts.sessionCount ?? 0,
      sessions_done: 0,
      message_count: opts.messageCount ?? 0,
      added_messages: 0,
      size_bytes: opts.sizeBytes ?? 0,
      speed_bps: 0,
      eta_ms: 0,
      updated_at: Math.floor(Date.now() / 1000),
    };
    const jobEntry: ActiveJobEntry = { controller, state: initialState };
    this.activeJobs.set(wxid, jobEntry);
    this.emitProgress(initialState);
    this.events.emit({ type: "account_changed", wxid, reason: `${opts.stage}_started`, status: 1 });

    const release = () => {
      if (this.activeJobs.get(wxid) === jobEntry) {
        this.activeJobs.delete(wxid);
      }
    };

    return {
      signal: controller.signal,
      update: (patch) => {
        if (jobEntry.cleared || controller.signal.aborted) return;
        const nextProc =
          typeof patch.proc === "number"
            ? Math.max(0.01, Math.min(0.99, patch.proc))
            : jobEntry.state.proc;
        Object.assign(jobEntry.state, patch, {
          wxid,
          status: 1,
          proc: nextProc,
          updated_at: Math.floor(Date.now() / 1000),
        });
        this.emitProgress(jobEntry.state);
      },
      complete: (summary, notice) => {
        release();
        if (jobEntry.cleared) return;
        Object.assign(jobEntry.state, summary, {
          wxid,
          status: 2,
          stage: "completed",
          proc: 1,
          stage_fetch_proc: 1,
          stage_sync_proc: 1,
          stage_index_proc: 1,
          speed_bps: 0,
          eta_ms: 0,
          updated_at: Math.floor(Date.now() / 1000),
        });
        this.emitProgress(jobEntry.state);
        this.events.emit({
          type: "account_changed",
          wxid,
          reason: `${opts.stage}_completed`,
          status: 1,
        });
        if (notice) {
          this.emitNotice("info", notice.title, notice.message);
        }
      },
      fail: (errorMsg, noticeTitle) => {
        release();
        if (jobEntry.cleared) return;
        Object.assign(jobEntry.state, {
          wxid,
          status: 4,
          stage: "error",
          speed_bps: 0,
          eta_ms: 0,
          msg: errorMsg,
          updated_at: Math.floor(Date.now() / 1000),
        });
        this.emitProgress(jobEntry.state);
        this.events.emit({
          type: "account_changed",
          wxid,
          reason: `${opts.stage}_failed`,
          status: 1,
        });
        this.emitNotice("warning", noticeTitle || "微备份迁移未成功", errorMsg);
      },
      release,
    };
  }

  private async cleanupProtocolEncryptedTempAsync(
    context: "idle_startup" | "aborted_transfer" | "completed_sync",
    options?: {
      wxid?: string;
      minAgeMs?: number;
      ignoreJobEntry?: ActiveJobEntry;
      suppressNotice?: boolean;
    }
  ): Promise<{ freedBytes: number; readonlyBlocked: boolean; deletedFiles: number }> {
    if (!this.localMediaDir) {
      return { freedBytes: 0, readonlyBlocked: false, deletedFiles: 0 };
    }
    if (!options?.wxid && this.cleanupInFlight) {
      return this.cleanupInFlight;
    }
    if (this.cleanupInFlight) {
      await this.cleanupInFlight.catch(() => null);
    }

    let onlyAccountNames: Set<string> | undefined;
    if (options?.wxid) {
      onlyAccountNames = new Set<string>([options.wxid]);
      for (const alias of this.store.getRemoteAliasesForCanonical(options.wxid)) {
        if (alias.trim()) onlyAccountNames.add(alias.trim());
      }
      const userAlias = this.store.getUser(options.wxid)?.alias?.trim();
      if (userAlias) onlyAccountNames.add(userAlias);
    }

    const task = (async () => {
      const res = await cleanupOrphanedEncryptedChunks(this.localMediaDir, {
        minAgeMs: options?.minAgeMs ?? this.orphanChunkMinAgeMs,
        onlyAccountNames,
        ignoreXbMtime: Boolean(options?.wxid) || context === "completed_sync",
        isAccountSafeToClean: async (accountDirName, accountDirPath) => {
          const canonicalWxid = this.store.resolveAccountIdentity(accountDirName);
          const idCandidates =
            canonicalWxid && canonicalWxid !== accountDirName
              ? [canonicalWxid, accountDirName]
              : [accountDirName];
          for (const id of idCandidates) {
            const activeJob = this.activeJobs.get(id);
            if (activeJob && activeJob !== options?.ignoreJobEntry) return false;
            const phase = this.lastObservedRemotePhases.get(id);
            if (
              phase === "waiting" ||
              phase === "transferring" ||
              phase === "parsing" ||
              phase === "finalizing"
            ) {
              return false;
            }
          }
          let hasXbFile: boolean;
          try {
            const entries = await fs.promises.readdir(accountDirPath, { withFileTypes: true });
            hasXbFile = entries.some(
              (e) => e.isFile() && e.name.toLowerCase().endsWith(".xb")
            );
          } catch {
            return false;
          }
          if (hasXbFile) {
            const db = this.store.findAccountDb(canonicalWxid);
            if (!db) return false;
            if (db.getSummary().messages_count === 0) return false;
            if (db.getMetaString("xb_fast_in_progress") === "1") return false;
            const xbState = inspectSharedXbSyncState({
              store: this.store,
              localMediaDir: this.localMediaDir,
              wxid: canonicalWxid,
              useCache: true,
            });
            if (xbState.hasUnsyncedChanges) return false;
          }
          return true;
        },
      });
      if (res.deletedFiles > 0) {
        invalidateStorageTempCache();
        const freedText = formatFreedBytes(res.freedBytes);
        appLogStore.info(
          "backup",
          `已自动清理${context === "completed_sync" ? "已完成传输的" : "历史"}加密分片 ${res.deletedFiles} 项（释放 ${freedText}）`
        );
        if (!options?.suppressNotice) {
          const title =
            context === "idle_startup"
              ? `已自动清理历史未完结加密缓存（释放 ${freedText}）`
              : `已自动清理本次未完结加密缓存（释放 ${freedText}）`;
          const message =
            "检测到手机端中途停止留下的未解密传输分片（无法继续整理入库），已自动清理释放磁盘空间；建议在手机微信使用「选择聊天备份」分批传完。";
          this.emitNotice("warning", title, message);
        }
      } else if (res.readonlyBlocked && !options?.suppressNotice) {
        this.emitNotice(
          "warning",
          "检测到未完结加密缓存，但 /protocol-shares 为只读挂载",
          "无法自动清理残留传输分片，请在 Compose 移除 /protocol-shares 的 :ro 后重启，或手动清理 MigrationFiles 临时目录。"
        );
      }
      return res;
    })().finally(() => {
      if (this.cleanupInFlight === task) {
        this.cleanupInFlight = null;
      }
    });
    if (!options?.wxid) {
      this.cleanupInFlight = task;
    }
    return task;
  }

  private emitProgress(state: BackupProgressState): void {
    const prev = this.states.get(state.wxid);
    this.states.set(state.wxid, { ...state });
    if (
      prev &&
      prev.status === state.status &&
      prev.stage === state.stage &&
      prev.remote_phase === state.remote_phase &&
      prev.msg === state.msg &&
      Math.round(prev.proc * 100) === Math.round(state.proc * 100) &&
      Math.round((prev.stage_transfer_proc ?? 0) * 100) ===
        Math.round((state.stage_transfer_proc ?? 0) * 100) &&
      Math.round((prev.stage_parse_proc ?? 0) * 100) ===
        Math.round((state.stage_parse_proc ?? 0) * 100) &&
      Math.round((prev.stage_sync_proc ?? 0) * 100) ===
        Math.round((state.stage_sync_proc ?? 0) * 100) &&
      Math.round((prev.stage_index_proc ?? 0) * 100) ===
        Math.round((state.stage_index_proc ?? 0) * 100) &&
      prev.sessions_done === state.sessions_done &&
      prev.added_messages === state.added_messages &&
      prev.speed_bps === state.speed_bps &&
      prev.eta_ms === state.eta_ms
    ) {
      return;
    }
    this.events.emit({
      type: "backup_progress",
      wxid: state.wxid,
      status: state.status,
      stage: state.stage,
      remote_phase: state.remote_phase,
      proc: state.proc,
      stage_fetch_proc: state.stage_fetch_proc,
      stage_transfer_proc: state.stage_transfer_proc,
      stage_parse_proc: state.stage_parse_proc,
      stage_sync_proc: state.stage_sync_proc,
      stage_index_proc: state.stage_index_proc,
      msg: state.msg,
      session_count: state.session_count,
      sessions_done: state.sessions_done,
      message_count: state.message_count,
      added_messages: state.added_messages,
      size_bytes: state.size_bytes,
      speed_bps: state.speed_bps,
      eta_ms: state.eta_ms,
    });
  }

  getStatus(wxid: string): BackupProgressState {
    const existing = this.states.get(wxid);
    if (existing) return existing;

    const db = this.store.findAccountDb(wxid);
    const summary = db?.getSummary();
    const hasData = (summary?.sessions_count ?? 0) > 0;
    return {
      wxid,
      status: 0,
      stage: hasData ? "completed" : "idle",
      proc: hasData ? 1 : 0,
      stage_fetch_proc: hasData ? 1 : 0,
      stage_sync_proc: hasData ? 1 : 0,
      stage_index_proc: hasData ? 1 : 0,
      msg: hasData ? "本地存档已就绪" : "尚未执行备份",
      session_count: summary?.sessions_count ?? 0,
      sessions_done: summary?.sessions_count ?? 0,
      message_count: summary?.messages_count ?? 0,
      added_messages: 0,
      size_bytes: summary?.last_size ?? 0,
      speed_bps: 0,
      eta_ms: 0,
      updated_at: summary?.last_time ?? 0,
    };
  }

  async listSelectableSessions(wxid: string): Promise<SelectableSessionDto[]> {
    const db = this.store.findAccountDb(wxid);
    const localSessions = db?.querySessionList({ page: 1, size: 2000, sort: "recent" }).sess ?? [];
    const watermarks = db?.getAllSyncWatermarks() ?? new Map();

    const merged = new Map<string, SelectableSessionDto>();
    for (const s of localSessions) {
      const wm = watermarks.get(s.wxid);
      const backedUpLastTime = Math.max(s.end_time || 0, wm?.newest_msg_time || 0);
      merged.set(s.wxid, {
        wxid: s.wxid,
        nickname: s.nickname,
        remark: s.remark,
        small_head: s.small_head,
        alias: s.alias,
        contact_type: s.contact_type,
        isgroup: s.isgroup,
        total: s.total,
        remote_total: s.total,
        raw_remote_total: 0,
        remote_last_time: 0,
        backed_up_last_time: backedUpLastTime,
        has_remote_updates: false,
        unsynced_count: 0,
        size_bytes: s.size_bytes,
        estimated_size: s.size_bytes,
        last_time: s.end_time,
        display_content: s.display_content,
        already_backed_up: s.total > 0,
        backed_up_count: s.total,
        pinned: s.pinned,
      });
    }

    const conn = this.driver.isConfigured()
      ? await this.sessions
          .refreshAccountConnection(wxid)
          .catch(() => this.sessions.getCachedConnectionState(wxid))
      : this.sessions.getCachedConnectionState(wxid);
    if (this.driver.isConfigured() && conn.state === "online") {
      try {
        const remotes = await this.driver.listRemoteSessions(wxid);
        for (const r of remotes) {
          const prev = merged.get(r.wxid);
          const rawRemoteTotal = Number(r.remote_total || 0);
          const remoteLastTime = Number(r.last_time || 0);
          const backedUpCount = prev?.backed_up_count ?? 0;
          const backedUpLastTime = prev?.backed_up_last_time ?? 0;
          const remoteTotal = Math.max(rawRemoteTotal, backedUpCount);
          const hasRemoteUpdates =
            rawRemoteTotal > backedUpCount ||
            (remoteLastTime > 0 && remoteLastTime > backedUpLastTime) ||
            (backedUpCount === 0 && rawRemoteTotal > 0);
          const unsyncedCount =
            rawRemoteTotal > backedUpCount
              ? rawRemoteTotal - backedUpCount
              : remoteLastTime > backedUpLastTime && rawRemoteTotal > 0
              ? rawRemoteTotal
              : 0;
          const preserveLocal =
            Boolean(prev && prev.total > 0) &&
            !isGroupWxid(r.wxid) &&
            !isDefinitePersonalWxid(r.wxid);
          merged.set(r.wxid, {
            wxid: r.wxid,
            nickname: r.nickname || prev?.nickname || r.wxid,
            remark: r.remark ?? prev?.remark,
            small_head: r.small_head ?? prev?.small_head,
            alias: r.alias ?? prev?.alias,
            contact_type: preserveLocal && prev ? prev.contact_type : r.contact_type,
            isgroup: preserveLocal && prev ? prev.isgroup : r.isgroup,
            total: remoteTotal,
            remote_total: remoteTotal,
            raw_remote_total: rawRemoteTotal,
            remote_last_time: remoteLastTime,
            backed_up_last_time: backedUpLastTime,
            has_remote_updates: hasRemoteUpdates,
            unsynced_count: unsyncedCount,
            size_bytes: prev?.size_bytes ?? Number(r.remote_size_bytes || 0),
            estimated_size: Math.max(prev?.size_bytes ?? 0, Number(r.remote_size_bytes || 0)),
            last_time: Math.max(remoteLastTime, prev?.last_time ?? 0),
            display_content: r.display_content || prev?.display_content || "",
            already_backed_up: Boolean(prev && prev.total > 0),
            backed_up_count: backedUpCount,
            pinned: r.pinned ?? prev?.pinned,
          });
        }
      } catch (err) {
        if (err instanceof ProtocolNotLoggedInError) {
          this.sessions.markDisconnected(wxid, err.message);
        }
        appLogStore.warn(
          "backup",
          `拉取账号 ${wxid} 远端会话列表失败，回退至本地已知会话`,
          err instanceof Error ? err.message : undefined
        );
      }
    }

    return [...merged.values()].sort((a, b) => b.last_time - a.last_time);
  }

  async startBackup(req: BackupRunRequest): Promise<{
    started: boolean;
    backup?: BackupHistoryItem;
    state: BackupProgressState;
  }> {
    const { wxid } = req;
    this.suppressedAutoIngestWxids.delete(wxid);
    this.manualCancelCooldownUntil.delete(wxid);
    this.cancelledRemoteStickiness.delete(wxid);
    const running = this.activeJobs.get(wxid);
    if (running) {
      return { started: false, state: running.state };
    }

    const mode =
      req.mode ?? (req.sessionIds && req.sessionIds.length > 0 ? "selective" : "incremental");
    const conn = this.driver.isConfigured()
      ? await this.sessions
          .refreshAccountConnection(wxid)
          .catch(() => this.sessions.getCachedConnectionState(wxid))
      : this.sessions.getCachedConnectionState(wxid);
    const useRemoteBridge = this.driver.isConfigured() && conn.state === "online";

    if (!useRemoteBridge) {
      return runLocalOrganize(this.getRunnerDeps(), req, mode);
    }

    const isXWeChatPullMode = Boolean(this.getTransferMode(wxid)?.startsWith("xwechat"));
    const initialStage: BackupProgressState["stage"] =
      !req.syncExistingOnly && this.driver.prepareRemoteBackup && !isXWeChatPullMode
        ? "waiting_phone"
        : "fetching";
    const initialMsg =
      initialStage === "waiting_phone"
        ? "等待手机端发起备份：请在手机微信「我 → 设置 → 聊天 → 聊天记录迁移与备份 → 备份到电脑」中选择「全部备份」或「选择聊天备份」"
        : isXWeChatPullMode && !req.syncExistingOnly
        ? "正在触发容器内微信增量扫描与实时 WAL 日志合并..."
        : "正在获取待同步会话列表...";

    const controller = new AbortController();
    const initialState: BackupProgressState = {
      wxid,
      status: 1,
      stage: initialStage,
      proc: 0.02,
      stage_fetch_proc: initialStage === "waiting_phone" ? 0.02 : 0.1,
      stage_sync_proc: 0,
      stage_index_proc: 0,
      msg: initialMsg,
      session_count: req.sessionIds?.length ?? 0,
      sessions_done: 0,
      message_count: 0,
      added_messages: 0,
      size_bytes: 0,
      speed_bps: 0,
      eta_ms: 0,
      updated_at: Math.floor(Date.now() / 1000),
    };
    const jobEntry: ActiveJobEntry = { controller, state: initialState };
    this.activeJobs.set(wxid, jobEntry);
    this.emitProgress(initialState);

    void runRemoteSyncPipeline(
      this.getRunnerDeps(),
      req,
      mode,
      controller,
      initialState,
      jobEntry
    );
    return { started: true, state: initialState };
  }

  private attachToActiveRemoteBackup(wxid: string, remote: RemoteBackupStatus): void {
    if (this.activeJobs.has(wxid)) return;
    const controller = new AbortController();
    const initialState: BackupProgressState = {
      wxid,
      status: 1,
      stage: remote.phase === "waiting" ? "waiting_phone" : "fetching",
      proc: 0.05,
      stage_fetch_proc: 0.05,
      stage_sync_proc: 0,
      stage_index_proc: 0,
      msg: remote.msg || "检测到手机端正在导出聊天记录，正在同步进度...",
      session_count: remote.totalCount || 0,
      sessions_done: remote.transferredCount || 0,
      message_count: 0,
      added_messages: 0,
      size_bytes: 0,
      speed_bps: remote.speedBps || 0,
      eta_ms: remote.etaMs || 0,
      updated_at: Math.floor(Date.now() / 1000),
    };
    applyRemoteTransferStatus(initialState, remote, true);
    const jobEntry: ActiveJobEntry = { controller, state: initialState };
    this.activeJobs.set(wxid, jobEntry);
    this.emitProgress(initialState);
    appLogStore.info(
      "backup",
      `检测到账号 ${wxid} 手机端发起备份，已自动接管进度监听`,
      initialState.msg
    );
    void runRemoteSyncPipeline(
      this.getRunnerDeps(),
      { wxid, mode: "incremental" },
      "incremental",
      controller,
      initialState,
      jobEntry,
      remote.phase
    );
  }

  private async probeAndAutoIngestReadyRemote(wxid: string): Promise<void> {
    try {
      if (this.activeJobs.has(wxid) || this.suppressedAutoIngestWxids.has(wxid)) return;
      const xbState = inspectSharedXbSyncState({
        store: this.store,
        localMediaDir: this.localMediaDir,
        wxid,
        useCache: false,
      });
      const remotes = await this.driver.listRemoteSessions(wxid).catch((err) => {
        if (xbState.hasUnsyncedChanges) return [];
        throw err;
      });
      const db = this.store.findAccountDb(wxid);
      const watermarks = db?.getAllSyncWatermarks() ?? new Map();
      const hasRemoteUnsynced = remotes.length > 0 && hasUnsyncedRemoteData(remotes, watermarks);
      if (!xbState.hasUnsyncedChanges && !hasRemoteUnsynced) return;
      if (this.activeJobs.has(wxid) || this.suppressedAutoIngestWxids.has(wxid)) return;
      appLogStore.info(
        "backup",
        xbState.hasUnsyncedChanges
          ? `检测到账号 ${wxid} 共享 .xb 数据库有 ${xbState.totalMessages} 条待合并消息（远程会话 ${remotes.length} 个），自动触发增量入库`
          : `检测到账号 ${wxid} 协议端已有 ${remotes.length} 个待入库会话，自动触发增量入库`
      );
      await this.startBackup({ wxid, mode: "incremental", syncExistingOnly: true });
    } catch {
      this.lastCheckedReadyFingerprint.delete(wxid);
    } finally {
      this.probingReadyWxids.delete(wxid);
    }
  }

  observeRemoteAccounts(remoteAccounts: RemoteAccountDescriptor[]): void {
    const hasAuthoritativeRemoteList =
      !this.driver.isConfigured() || remoteAccounts.length > 0;
    const hasAnyActiveRemote = remoteAccounts.some((ru) => {
      const p = ru.backup?.phase;
      return p === "waiting" || p === "transferring" || p === "parsing" || p === "finalizing";
    });
    if (hasAuthoritativeRemoteList && this.activeJobs.size === 0 && !hasAnyActiveRemote) {
      this.consecutiveIdleObservations += 1;
    } else {
      this.consecutiveIdleObservations = 0;
    }
    const now = Date.now();
    if (
      this.consecutiveIdleObservations >= 2 &&
      now - this.startedAt >= this.startupCleanupDelayMs &&
      (this.lastIdleCleanupAt === 0 || now - this.lastIdleCleanupAt >= IDLE_ORPHAN_CLEANUP_INTERVAL_MS)
    ) {
      this.lastIdleCleanupAt = now;
      void this.cleanupProtocolEncryptedTempAsync("idle_startup");
    }
    for (const ru of remoteAccounts) {
      const wxid = ru.wxid?.trim();
      if (!wxid) continue;
      const remote = ru.backup;
      const phase = remote?.phase ?? "idle";
      this.recordObservedRemotePhase(wxid, phase);
      this.recordObservedTransferMode(wxid, ru.transfer_mode || remote?.transferMode);
      if (typeof ru.last_time === "number" && Number.isFinite(ru.last_time)) {
        this.lastObservedRemoteLastTime.set(wxid, ru.last_time);
      }
      if (Number(ru.status) !== 1) continue;
      if (this.activeJobs.has(wxid)) continue;
      if (!this.store.getUser(wxid)) continue;

      const isActiveRemotePhase =
        phase === "waiting" ||
        phase === "transferring" ||
        phase === "parsing" ||
        phase === "finalizing";

      if (!isActiveRemotePhase) {
        this.cancelledRemoteStickiness.delete(wxid);
      }
      if ((this.manualCancelCooldownUntil.get(wxid) ?? 0) > now) continue;

      if (isActiveRemotePhase) {
        if (this.cancelledRemoteStickiness.has(wxid)) {
          continue;
        }
        this.suppressedAutoIngestWxids.delete(wxid);
        this.lastCheckedReadyFingerprint.delete(wxid);
        if (remote) {
          this.attachToActiveRemoteBackup(wxid, remote);
        }
        continue;
      }

      if (phase === "ready" || ru.have_chat === true) {
        if (this.suppressedAutoIngestWxids.has(wxid)) continue;
        const summary = this.store.findAccountDb(wxid)?.getSummary();
        const xbState =
          phase !== "ready" &&
          ru.have_chat === true &&
          (summary?.sessions_count ?? 0) > 0 &&
          (ru.last_time ?? 0) <= (summary?.last_time ?? 0)
            ? inspectSharedXbSyncState({
                store: this.store,
                localMediaDir: this.localMediaDir,
                wxid,
              })
            : null;
        const shouldProbe =
          phase === "ready" ||
          (ru.have_chat === true &&
            ((summary?.sessions_count ?? 0) === 0 ||
              (ru.last_time ?? 0) > (summary?.last_time ?? 0) ||
              Boolean(xbState?.hasUnsyncedChanges)));
        if (!shouldProbe) continue;

        const fp = `${phase}:${ru.last_time ?? 0}:${ru.last_size ?? 0}:${ru.have_chat ? 1 : 0}:${remote?.totalCount ?? 0}:${remote?.proc ?? 0}:${xbState?.fingerprint ?? ""}`;
        if (this.lastCheckedReadyFingerprint.get(wxid) === fp || this.probingReadyWxids.has(wxid)) {
          continue;
        }
        this.lastCheckedReadyFingerprint.set(wxid, fp);
        this.probingReadyWxids.add(wxid);
        void this.probeAndAutoIngestReadyRemote(wxid);
      }
    }
  }

  suppressAutoIngest(wxid: string): void {
    if (!wxid) return;
    this.suppressedAutoIngestWxids.add(wxid);
  }

  abortRemoteIfAny(wxid: string): void {
    if (!wxid) return;
    void this.driver.abortRemoteBackup?.(wxid).catch(() => null);
  }

  cancelBackup(wxid: string, opts?: { abortRemote?: boolean }): BackupProgressState {
    const isProtectedParsing = this.isAccountParsingOrFinalizing(wxid);
    const shouldAbortRemote = opts?.abortRemote === true || !isProtectedParsing;
    const nonDestructiveMsg =
      "已停止前端监控，协议端仍在后台继续解密整理（已传数据未丢弃，整理完成后将自动入库）";
    this.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
    if (shouldAbortRemote) {
      this.cancelledRemoteStickiness.add(wxid);
      this.lastObservedRemotePhases.delete(wxid);
      this.abortRemoteIfAny(wxid);
    } else {
      this.cancelledRemoteStickiness.delete(wxid);
      this.suppressedAutoIngestWxids.delete(wxid);
    }
    const running = this.activeJobs.get(wxid);
    if (running) {
      running.abortRemoteOnCancel = shouldAbortRemote;
      if (!shouldAbortRemote) {
        running.cancelMsg = nonDestructiveMsg;
      }
      running.controller.abort();
      if (!shouldAbortRemote) {
        return {
          ...running.state,
          status: 3,
          stage: "cancelled",
          msg: nonDestructiveMsg,
          eta_ms: 0,
          updated_at: Math.floor(Date.now() / 1000),
        };
      }
      return running.state;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const state: BackupProgressState = {
      ...this.getStatus(wxid),
      status: 3,
      stage: "cancelled",
      msg: shouldAbortRemote ? "备份任务已取消" : nonDestructiveMsg,
      eta_ms: 0,
      updated_at: nowSec,
    };
    this.emitProgress(state);
    return state;
  }

  clearState(wxid: string): void {
    this.abortRemoteIfAny(wxid);
    const running = this.activeJobs.get(wxid);
    if (running) {
      running.cleared = true;
      running.controller.abort();
      this.activeJobs.delete(wxid);
    }
    this.states.delete(wxid);
    this.manualCancelCooldownUntil.delete(wxid);
    this.cancelledRemoteStickiness.delete(wxid);
    this.lastObservedRemotePhases.delete(wxid);
    this.lastObservedTransferModes.delete(wxid);
    this.lastCheckedReadyFingerprint.delete(wxid);
    this.probingReadyWxids.delete(wxid);
    this.suppressedAutoIngestWxids.delete(wxid);
  }

  getBackupHistory(wxid: string): BackupHistoryItem[] {
    return this.store.findAccountDb(wxid)?.getBackupHistory(30) ?? [];
  }
}
