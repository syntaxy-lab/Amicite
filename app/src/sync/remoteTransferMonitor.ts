import fs from "node:fs";
import path from "node:path";
import { appLogStore } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { AppEventBus } from "../events/eventBus.js";
import type { AccountSessionManager } from "../session/accountSessionManager.js";
import { ProtocolNotLoggedInError } from "../transport/resilientHttpClient.js";
import { linkOrCopyFile, yieldToEventLoop } from "../xb-parser/xbMediaCopy.js";
import type {
  RemoteBackupPhase,
  RemoteBackupStatus,
  WeChatTransportDriver,
} from "../transport/types.js";
import {
  type ActiveJobEntry,
  type BackupProgressState,
  type BackupRunRequest,
  hasUnsyncedRemoteData,
  sleepAbortable,
} from "./backupTypes.js";
import { inspectSharedXbSyncState } from "./localXbFastSync.js";
import { assertDiskSpaceForBackup } from "./storageCacheRelief.js";

export { linkOrCopyFile };

const MAX_TRANSIENT_POLL_ERRORS = 12;
const DEFAULT_TRANSFER_STALL_WARN_MS = 90_000;
const DEFAULT_TRANSFER_PAUSE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_PARSE_STALL_WARN_MS = 3 * 60_000;
const DEFAULT_PARSE_STALL_TIMEOUT_MS = 15 * 60_000;

function isExplicitPauseMessage(msg: string): boolean {
  return /暂停/.test(msg);
}

function buildTransferProgressKey(remote: RemoteBackupStatus): string {
  return `${remote.proc1}:${remote.proc}:${remote.transferredCount}`;
}

function buildParseProgressKey(remote: RemoteBackupStatus): string {
  return `${remote.phase}:${remote.proc}:${remote.proc1}:${remote.proc2}:${remote.proc3}:${remote.transferredCount}:${remote.msg}`;
}

/** 备份失败诊断串：协议端 msg 往往只有「数据库出错」这类粗粒度文案，
 * 必须带上原始 backup_status/code 与各阶段进度才能定位失败层级。 */
export function formatRemoteBackupDiagnostics(remote: RemoteBackupStatus): string {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const parts = [
    `phase=${remote.phase}`,
    remote.rawStatus !== undefined ? `backup_status=${remote.rawStatus}` : null,
    remote.rawCode !== undefined ? `code=${remote.rawCode}` : null,
    `proc=${pct(remote.proc)}`,
    `proc1=${pct(remote.proc1)}`,
    `proc2=${pct(remote.proc2)}`,
    `proc3=${pct(remote.proc3)}`,
    remote.totalCount > 0
      ? `sessions=${remote.transferredCount}/${remote.totalCount}`
      : null,
  ].filter(Boolean);
  return parts.join(" ");
}

export interface BackupSyncRunnerDeps {
  store: SqliteStore;
  driver: WeChatTransportDriver;
  sessions: AccountSessionManager;
  events: AppEventBus;
  localMediaDir: string;
  waitingPhoneTimeoutMs: number;
  pollIntervalMs: number;
  transferStallWarnMs?: number;
  transferPauseTimeoutMs?: number;
  parseStallWarnMs?: number;
  parseStallTimeoutMs?: number;
  manualCancelCooldownUntil: Map<string, number>;
  activeJobs: Map<string, ActiveJobEntry>;
  emitProgress: (state: BackupProgressState) => void;
  emitNotice?: (level: "warning" | "info", title: string, message: string) => void;
  onRemotePhaseObserved?: (wxid: string, phase: RemoteBackupPhase) => void;
  cleanupProtocolEncryptedTempAsync: (
    context: "idle_startup" | "aborted_transfer"
  ) => Promise<unknown>;
  cleanupAccountEncryptedTempOnComplete?: (
    wxid: string,
    ignoreJobEntry?: ActiveJobEntry
  ) => Promise<{ freedBytes: number; readonlyBlocked: boolean; deletedFiles: number }>;
}

export function applyRemoteTransferStatus(
  state: BackupProgressState,
  remote: RemoteBackupStatus,
  seenActivePhase: boolean
): void {
  const phase = remote.phase;
  state.remote_phase = phase;
  if (phase === "waiting" || (phase === "idle" && !seenActivePhase)) {
    state.stage = "waiting_phone";
    state.stage_fetch_proc = 0.05;
    state.stage_transfer_proc = 0;
    state.stage_parse_proc = 0;
    state.proc = 0.03;
    state.speed_bps = 0;
    state.eta_ms = 0;
    state.msg =
      phase === "waiting"
        ? "手机正在连接：请在手机微信选择「全部备份」或「选择聊天备份」并确认开始"
        : "请在手机微信「我 → 设置 → 聊天 → 聊天记录迁移与备份 → 备份到电脑」中选择「全部备份」或「选择聊天备份」";
  } else if (phase === "transferring") {
    state.stage = "fetching";
    const countRatio =
      remote.totalCount > 0 ? remote.transferredCount / remote.totalCount : 0;
    const rawTransferRatio =
      remote.proc1 > 0
        ? remote.proc1
        : remote.proc > 0
        ? remote.proc
        : countRatio > 0
        ? countRatio
        : 0;
    const transferRatio = Math.max(0.04, Math.min(0.99, rawTransferRatio || 0.08));
    state.stage_transfer_proc = Math.max(0, Math.min(0.99, rawTransferRatio));
    state.stage_parse_proc = 0;
    state.stage_fetch_proc = Math.max(0.05, Math.min(0.6, transferRatio * 0.6));
    state.proc = 0.05 + transferRatio * 0.43;
    state.speed_bps = remote.speedBps;
    state.eta_ms = remote.etaMs;
    if (remote.totalCount > 0) {
      state.session_count = remote.totalCount;
      state.sessions_done = remote.transferredCount;
    }
    state.msg = remote.msg || "正在从手机接收聊天记录...";
  } else if (phase === "parsing" || phase === "finalizing") {
    state.stage = "fetching";
    const countRatio =
      remote.totalCount > 0 ? remote.transferredCount / remote.totalCount : 0;
    const rawParseRatio =
      phase === "finalizing"
        ? remote.proc3 > 0
          ? Math.max(remote.proc2, 0.9 + remote.proc3 * 0.1)
          : Math.max(remote.proc2, 0.9)
        : remote.proc2 > 0
        ? remote.proc2
        : remote.proc3 > 0
        ? remote.proc3
        : remote.proc > 0 && remote.proc1 >= 0.99
        ? Math.max(0.02, (remote.proc - 0.5 * remote.proc1) / 0.5)
        : remote.proc > 0
        ? remote.proc
        : countRatio > 0
        ? countRatio
        : 0.05;
    const parseRatio = Math.max(0.05, Math.min(0.99, rawParseRatio));
    state.stage_transfer_proc = 1;
    state.stage_parse_proc = parseRatio;
    state.stage_fetch_proc = Math.max(0.62, Math.min(0.99, 0.6 + parseRatio * 0.39));
    state.proc = 0.5 + parseRatio * 0.22;
    state.speed_bps = remote.speedBps;
    state.eta_ms = remote.etaMs;
    if (remote.totalCount > 0) {
      state.session_count = remote.totalCount;
      state.sessions_done = remote.transferredCount;
    }
    if (remote.msg) {
      if (remote.proc === 0 && remote.proc1 >= 0.99) {
        const subPct = Math.round(parseRatio * 100);
        state.msg = `${remote.msg}（手机传输已完成，协议端正在解密大型迁移包 ${subPct}%）`;
      } else {
        state.msg = remote.msg;
      }
    } else {
      state.msg =
        phase === "parsing"
          ? "手机传输已完成，正在解密解析迁移数据包..."
          : "正在整理联系人与会话索引...";
    }
  }
  state.updated_at = Math.floor(Date.now() / 1000);
}

export async function mirrorAccountAttachmentsAsync(opts: {
  localMediaDir: string;
  candidateUrls: Iterable<string>;
  customDir: string;
  signal?: AbortSignal;
  onProgress?: (copied: number, total: number) => void;
}): Promise<number> {
  const { localMediaDir, candidateUrls, customDir, signal, onProgress } = opts;
  if (!localMediaDir || !customDir) return 0;

  const resolvedLocal = path.resolve(localMediaDir);
  const resolvedCustom = path.resolve(customDir);
  const uniqueUrls = [...new Set(candidateUrls)];
  if (uniqueUrls.length === 0) return 0;

  let copied = 0;
  let checked = 0;
  for (const rawUrl of uniqueUrls) {
    if (signal?.aborted) {
      throw new DOMException("Cancelled", "AbortError");
    }
    let decoded = rawUrl;
    try {
      decoded = decodeURIComponent(rawUrl);
    } catch {
      // keep original
    }
    if (!decoded.startsWith("/WeChatFiles/")) continue;
    const rel = decoded.slice(1);
    const dst = path.resolve(resolvedCustom, rel);
    if (!dst.startsWith(resolvedCustom + path.sep)) continue;

    try {
      await fs.promises.access(dst);
      continue;
    } catch {
      // destination does not exist yet
    }

    const srcCandidates = [
      path.resolve(resolvedLocal, "data", rel),
      path.resolve(resolvedLocal, rel),
    ];
    for (const src of srcCandidates) {
      if (!src.startsWith(resolvedLocal + path.sep)) continue;
      try {
        const st = await fs.promises.stat(src);
        if (st.isFile()) {
          await fs.promises.mkdir(path.dirname(dst), { recursive: true });
          const linkMode = await linkOrCopyFile(src, dst);
          if (linkMode !== "exists") {
            copied += 1;
          }
          break;
        }
      } catch {
        // ignore missing or transient attachment mirror errors
      }
    }

    checked += 1;
    if (checked % 40 === 0) {
      onProgress?.(copied, uniqueUrls.length);
      await yieldToEventLoop();
    }
  }
  return copied;
}

export async function waitForRemoteTransferIfNeeded(
  deps: BackupSyncRunnerDeps,
  wxid: string,
  req: BackupRunRequest,
  controller: AbortController,
  state: BackupProgressState,
  existingWatermarks: Map<string, { newest_msg_time: number; synced_count: number }>,
  seedPhase?: RemoteBackupStatus["phase"],
  jobEntry?: ActiveJobEntry
): Promise<{
  usedPhoneTransfer: boolean;
  endedEarly?: "cancelled" | "error";
  endedReason?: string;
}> {
  if (req.syncExistingOnly || !deps.driver.prepareRemoteBackup || !deps.driver.pollRemoteBackup) {
    return { usedPhoneTransfer: false };
  }

  // 空间预检放在触发手机传输之前：剩余空间明显不足时提前拦截，
  // 避免迁移包传输数小时后在协议端解密阶段因空间耗尽失败。
  await assertDiskSpaceForBackup([
    deps.localMediaDir,
    deps.store.metaDbPath ? path.dirname(deps.store.metaDbPath) : "",
  ]);

  const prep = await deps.driver.prepareRemoteBackup(wxid, controller.signal);
  const initialPhase = prep.status.phase;
  deps.onRemotePhaseObserved?.(wxid, prep.status.phase);

  if (prep.keyRequired) {
    throw new Error(
      prep.status.msg ||
        "检测到微信 4.1+ 加密数据库已落盘，请先在备份弹窗中配置 64 位解密密钥（passphrase 或 raw_key）后再触发增量同步"
    );
  }

  if (prep.triggerMode === "pc_pull") {
    if (initialPhase === "error") {
      throw new Error(
        `${prep.status.msg || "容器内微信增量扫描失败"}（${formatRemoteBackupDiagnostics(prep.status)}）`
      );
    }
    if (initialPhase === "idle" || initialPhase === "ready") {
      state.stage = "fetching";
      state.stage_fetch_proc = 1;
      state.stage_transfer_proc = 1;
      state.stage_parse_proc = 1;
      state.proc = 0.72;
      state.msg = prep.status.msg || "容器内微信增量日志扫描完成，正在自动执行无损合并入库...";
      state.updated_at = Math.floor(Date.now() / 1000);
      deps.emitProgress(state);
      return { usedPhoneTransfer: false };
    }
  }

  let seenActivePhase =
    initialPhase === "waiting" ||
    initialPhase === "transferring" ||
    initialPhase === "parsing" ||
    initialPhase === "finalizing" ||
    seedPhase === "waiting" ||
    seedPhase === "transferring" ||
    seedPhase === "parsing" ||
    seedPhase === "finalizing";
  let seenTransferWork =
    initialPhase === "transferring" ||
    initialPhase === "parsing" ||
    initialPhase === "finalizing" ||
    seedPhase === "transferring" ||
    seedPhase === "parsing" ||
    seedPhase === "finalizing";

  // 若协议端此前已收到手机数据且尚未同步进本地库，无需再次苦等手机发起，直接进入增量入库
  if (!seenActivePhase && (initialPhase === "ready" || initialPhase === "idle")) {
    const preRemotes = await deps.driver.listRemoteSessions(wxid).catch(() => []);
    if (preRemotes.length > 0 && hasUnsyncedRemoteData(preRemotes, existingWatermarks)) {
      state.stage = "fetching";
      state.stage_fetch_proc = 1;
      state.stage_transfer_proc = 1;
      state.stage_parse_proc = 1;
      state.proc = 0.72;
      state.msg = `检测到协议端已有 ${preRemotes.length} 个会话待同步，正在自动增量拉取...`;
      state.updated_at = Math.floor(Date.now() / 1000);
      deps.emitProgress(state);
      return { usedPhoneTransfer: true };
    }
  }

  const stallWarnMs = Math.max(50, deps.transferStallWarnMs ?? DEFAULT_TRANSFER_STALL_WARN_MS);
  const pauseTimeoutMs = Math.max(
    50,
    deps.transferPauseTimeoutMs ?? DEFAULT_TRANSFER_PAUSE_TIMEOUT_MS
  );
  const parseStallWarnMs = Math.max(50, deps.parseStallWarnMs ?? DEFAULT_PARSE_STALL_WARN_MS);
  const parseStallTimeoutMs = Math.max(
    parseStallWarnMs,
    deps.parseStallTimeoutMs ?? DEFAULT_PARSE_STALL_TIMEOUT_MS
  );
  let lastTransferProgressKey = buildTransferProgressKey(prep.status);
  let lastTransferAdvanceAt = Date.now();
  let lastParseProgressKey = buildParseProgressKey(prep.status);
  let lastParseAdvanceAt = Date.now();
  let pausedSinceAt: number | null = null;
  let pauseNoticeSent = false;
  let stallNoticeSent = false;
  let parseStallNoticeSent = false;
  let pausedProgressKey = "";
  let activeStallDetail = "";
  let activeParseStallDetail = "";

  const emitTransferWarning = (title: string, message: string) => {
    if (deps.emitNotice) {
      deps.emitNotice("warning", title, message);
    } else {
      appLogStore.warn("backup", title, message);
    }
  };

  const resetTransferWarnings = () => {
    if (pauseNoticeSent || stallNoticeSent || pausedSinceAt !== null) {
      pauseNoticeSent = false;
      stallNoticeSent = false;
      pausedSinceAt = null;
      pausedProgressKey = "";
      activeStallDetail = "";
    }
  };

  const resetParseWarnings = () => {
    if (parseStallNoticeSent) {
      parseStallNoticeSent = false;
      activeParseStallDetail = "";
    }
  };

  const inspectTransferPauseOrStall = (remote: RemoteBackupStatus) => {
    const now = Date.now();
    if (remote.phase === "parsing" || remote.phase === "finalizing") {
      resetTransferWarnings();
      const parseKey = buildParseProgressKey(remote);
      if (parseKey !== lastParseProgressKey) {
        lastParseProgressKey = parseKey;
        lastParseAdvanceAt = now;
        if (parseStallNoticeSent) {
          resetParseWarnings();
          appLogStore.info(
            "backup",
            `账号 ${wxid} 协议端解密整理进度已恢复`,
            `当前阶段 ${remote.phase}，进度 ${(Math.max(remote.proc2, remote.proc3, remote.proc) * 100).toFixed(1)}%`
          );
        }
        return;
      }
      if (!parseStallNoticeSent && now - lastParseAdvanceAt >= parseStallWarnMs) {
        parseStallNoticeSent = true;
        const pct = Math.min(99, Math.round(Math.max(remote.proc2, remote.proc3, remote.proc) * 100));
        const elapsedSec = Math.max(1, Math.round((now - lastParseAdvanceAt) / 1000));
        const elapsedLabel =
          elapsedSec >= 60 ? `${Math.round(elapsedSec / 60)} 分钟` : `${elapsedSec} 秒`;
        activeParseStallDetail = `解密整理已停滞超过 ${elapsedLabel}（当前 ${pct}%），协议端可能仍在建索引或已断开；超时后将自动尝试抢救已解析数据`;
        emitTransferWarning("协议端解密整理疑似停滞", activeParseStallDetail);
      }
      return;
    }

    if (remote.phase !== "transferring") {
      resetTransferWarnings();
      resetParseWarnings();
      lastParseProgressKey = buildParseProgressKey(remote);
      lastParseAdvanceAt = now;
      return;
    }

    resetParseWarnings();
    lastParseProgressKey = buildParseProgressKey(remote);
    lastParseAdvanceAt = now;
    const progressKey = buildTransferProgressKey(remote);
    const progressAdvanced = progressKey !== lastTransferProgressKey || remote.speedBps > 0;
    const explicitPause = isExplicitPauseMessage(remote.msg);

    if (progressAdvanced) {
      lastTransferProgressKey = progressKey;
      lastTransferAdvanceAt = now;
      pausedSinceAt = null;
    }

    if (explicitPause) {
      if (!progressAdvanced && pausedSinceAt === null) {
        pausedSinceAt = now;
      }
      if (!pauseNoticeSent) {
        pauseNoticeSent = true;
        stallNoticeSent = false;
        activeStallDetail = "";
        pausedProgressKey = progressKey;
        emitTransferWarning(
          "手机端聊天迁移已暂停",
          remote.msg || "手机端迁移已暂停，请点亮手机并在微信中点击「继续」恢复传输"
        );
      }
      if (pausedSinceAt !== null && now - pausedSinceAt >= stallWarnMs) {
        const pctText = `${(Math.max(remote.proc1, remote.proc) * 100).toFixed(1)}%`;
        const elapsedMin = Math.max(1, Math.round((now - pausedSinceAt) / 60_000));
        activeStallDetail = `手机端迁移已暂停约 ${elapsedMin} 分钟（当前 ${pctText}）；若手机已无「继续」按钮，请点「查看详情 → 停止备份」结束等待`;
      }
      return;
    }

    pausedSinceAt = null;

    if (pauseNoticeSent && (progressKey !== pausedProgressKey || remote.speedBps > 0)) {
      pauseNoticeSent = false;
      activeStallDetail = "";
      pausedProgressKey = "";
      appLogStore.info(
        "backup",
        `账号 ${wxid} 手机端聊天迁移已恢复传输`,
        `当前传输进度 ${(Math.max(remote.proc1, remote.proc) * 100).toFixed(1)}%`
      );
    }

    if (progressAdvanced) {
      if (stallNoticeSent) {
        stallNoticeSent = false;
        activeStallDetail = "";
        appLogStore.info(
          "backup",
          `账号 ${wxid} 手机端聊天迁移已恢复传输`,
          `当前传输进度 ${(Math.max(remote.proc1, remote.proc) * 100).toFixed(1)}%`
        );
      }
      return;
    }

    if (!stallNoticeSent && now - lastTransferAdvanceAt >= stallWarnMs) {
      stallNoticeSent = true;
      const pctText = `${(Math.max(remote.proc1, remote.proc) * 100).toFixed(1)}%`;
      const elapsedSec = Math.max(1, Math.round((now - lastTransferAdvanceAt) / 1000));
      activeStallDetail = `传输已停滞超过 ${elapsedSec} 秒（当前传输进度 ${pctText}），请检查手机微信是否息屏、退到后台或 Wi-Fi 断开`;
      emitTransferWarning("手机端传输疑似停滞", activeStallDetail);
    }
  };

  const applyPhoneStatus = (remote: RemoteBackupStatus) => {
    applyRemoteTransferStatus(state, remote, seenActivePhase);
    if ((stallNoticeSent || pauseNoticeSent) && remote.phase === "transferring" && activeStallDetail) {
      state.msg = activeStallDetail;
    } else if (
      parseStallNoticeSent &&
      (remote.phase === "parsing" || remote.phase === "finalizing") &&
      activeParseStallDetail
    ) {
      state.msg = activeParseStallDetail;
    }
    deps.emitProgress(state);
  };

  inspectTransferPauseOrStall(prep.status);
  applyPhoneStatus(prep.status);

  const probePartialParsedData = async () => {
    const preRemotes = await deps.driver.listRemoteSessions(wxid).catch(() => []);
    const xbState = inspectSharedXbSyncState({
      store: deps.store,
      localMediaDir: deps.localMediaDir,
      wxid,
      useCache: false,
    });
    const hasPartialRemoteData =
      preRemotes.length > 0 &&
      (seenTransferWork || hasUnsyncedRemoteData(preRemotes, existingWatermarks));
    const hasPartialXbData = xbState.hasUnsyncedChanges;
    return {
      preRemotes,
      xbState,
      hasPartialData: hasPartialRemoteData || hasPartialXbData,
    };
  };

  let lastPoll = prep.status;
  let consecutivePollErrors = 0;
  const waitingStartedAt = Date.now();
  const maybeAbortRemoteOnLocalCancel = async () => {
    const isProtected = lastPoll.phase === "parsing" || lastPoll.phase === "finalizing";
    const allowAbort =
      jobEntry?.abortRemoteOnCancel === true ||
      (jobEntry?.abortRemoteOnCancel !== false && !isProtected);
    if (seenActivePhase && allowAbort) {
      await deps.driver.abortRemoteBackup?.(wxid).catch(() => null);
    }
  };
  while (true) {
    if (controller.signal.aborted) {
      await maybeAbortRemoteOnLocalCancel();
      throw new DOMException("Cancelled", "AbortError");
    }

    if (seenActivePhase && lastPoll.phase === "ready") {
      state.stage = "fetching";
      state.stage_fetch_proc = 1;
      state.stage_transfer_proc = 1;
      state.stage_parse_proc = 1;
      state.proc = 0.72;
      state.speed_bps = 0;
      state.eta_ms = 0;
      state.msg = "手机端数据解析完成，正在自动执行无损合并入库...";
      state.updated_at = Math.floor(Date.now() / 1000);
      deps.emitProgress(state);
      return { usedPhoneTransfer: true };
    }

    if (seenTransferWork && lastPoll.phase === "idle") {
      const { preRemotes, xbState } = await probePartialParsedData();
      if (lastPoll.haveChat || preRemotes.length > 0 || xbState.hasUnsyncedChanges) {
        state.stage = "fetching";
        state.stage_fetch_proc = 1;
        state.stage_transfer_proc = 1;
        state.stage_parse_proc = 1;
        state.proc = 0.72;
        state.speed_bps = 0;
        state.eta_ms = 0;
        state.msg = "手机端数据解析完成，正在自动执行无损合并入库...";
        state.updated_at = Math.floor(Date.now() / 1000);
        deps.emitProgress(state);
        return { usedPhoneTransfer: true };
      }
    }

    if (
      (lastPoll.phase === "parsing" || lastPoll.phase === "finalizing") &&
      Date.now() - lastParseAdvanceAt >= parseStallTimeoutMs
    ) {
      const { preRemotes, xbState, hasPartialData } = await probePartialParsedData();
      if (hasPartialData) {
        deps.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
        state.stage = "fetching";
        state.stage_fetch_proc = 1;
        state.stage_transfer_proc = 1;
        state.stage_parse_proc = 1;
        state.proc = 0.72;
        state.speed_bps = 0;
        state.eta_ms = 0;
        state.msg =
          preRemotes.length > 0
            ? `协议端解密整理长时间无进展，正在自动抢救合并已解析的 ${preRemotes.length} 个会话记录...`
            : `协议端解密整理长时间无进展，正在自动抢救合并已解析的 ${xbState.totalMessages.toLocaleString()} 条消息...`;
        state.updated_at = Math.floor(Date.now() / 1000);
        deps.emitProgress(state);
        return {
          usedPhoneTransfer: true,
          endedEarly: "error",
          endedReason: "协议端解密整理长时间无进展，已自动抢救合并已解析记录",
        };
      }
      deps.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
      appLogStore.error(
        "backup",
        `账号 ${wxid} 协议端解密整理超时无进展`,
        formatRemoteBackupDiagnostics(lastPoll)
      );
      throw new Error(
        `协议端解密整理长时间无进展，已自动结束等待（${formatRemoteBackupDiagnostics(lastPoll)}）；请检查协议容器日志后重试`
      );
    }

    if (
      pausedSinceAt !== null &&
      lastPoll.phase === "transferring" &&
      isExplicitPauseMessage(lastPoll.msg) &&
      Date.now() - pausedSinceAt >= pauseTimeoutMs
    ) {
      const { preRemotes, xbState, hasPartialData } = await probePartialParsedData();
      if (hasPartialData) {
        deps.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
        state.stage = "fetching";
        state.stage_fetch_proc = 1;
        state.stage_transfer_proc = 1;
        state.stage_parse_proc = 1;
        state.proc = 0.72;
        state.speed_bps = 0;
        state.eta_ms = 0;
        state.msg =
          preRemotes.length > 0
            ? `手机端传输长时间暂停，正在自动抢救合并已解析的 ${preRemotes.length} 个会话记录...`
            : `手机端传输长时间暂停，正在自动抢救合并已解析的 ${xbState.totalMessages.toLocaleString()} 条消息...`;
        state.updated_at = Math.floor(Date.now() / 1000);
        deps.emitProgress(state);
        return {
          usedPhoneTransfer: true,
          endedEarly: "cancelled",
          endedReason: "手机端传输长时间处于暂停状态，已合并已解析记录",
        };
      }
      deps.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
      await deps.driver.abortRemoteBackup?.(wxid).catch(() => null);
      void deps.cleanupProtocolEncryptedTempAsync("aborted_transfer");
      throw new DOMException(
        "手机端迁移长时间处于暂停状态且未继续，已自动释放等待；如手机端已结束或退出，请在手机端选择增量时间重新发起",
        "AbortError"
      );
    }

    if (seenActivePhase && (lastPoll.phase === "cancelled" || lastPoll.phase === "error")) {
      const { preRemotes, xbState, hasPartialData } = await probePartialParsedData();
      if (hasPartialData) {
        deps.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
        state.stage = "fetching";
        state.stage_fetch_proc = 1;
        state.stage_transfer_proc = 1;
        state.stage_parse_proc = 1;
        state.proc = 0.72;
        state.speed_bps = 0;
        state.eta_ms = 0;
        if (lastPoll.phase === "error") {
          const reason = lastPoll.msg ? `（${lastPoll.msg}）` : "";
          const scopeDesc = xbState.hasUnsyncedChanges
            ? `已解析的 ${xbState.totalMessages.toLocaleString()} 条消息`
            : `已解析的 ${preRemotes.length} 个会话记录`;
          deps.emitNotice?.(
            "warning",
            "协议端提前中止，正在抢救合并已解析数据",
            `手机端解析过程中途中止${reason}，正在自动抢救合并${scopeDesc}...`
          );
          state.msg = `协议端提前中止${reason}，正在抢救合并${scopeDesc}...`;
        } else {
          state.msg =
            preRemotes.length > 0
              ? `手机端提前结束传输，正在合并已解析的 ${preRemotes.length} 个会话记录...`
              : `手机端提前结束传输，正在合并已解析的 ${xbState.totalMessages.toLocaleString()} 条消息...`;
        }
        state.updated_at = Math.floor(Date.now() / 1000);
        deps.emitProgress(state);
        return {
          usedPhoneTransfer: true,
          endedEarly: lastPoll.phase,
          endedReason: lastPoll.msg,
        };
      }

      deps.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
      if (seenTransferWork && lastPoll.phase === "cancelled") {
        void deps.cleanupProtocolEncryptedTempAsync("aborted_transfer");
        throw new DOMException(
          "手机端在传输阶段提前结束，协议网关尚未解析出可入库的会话记录（近期传输缓存已保留，陈旧残片将在空闲时自动回收；建议分批完成传输）",
          "AbortError"
        );
      }
      if (lastPoll.phase === "cancelled") {
        throw new DOMException("手机端已取消备份", "AbortError");
      }
      appLogStore.error(
        "backup",
        `账号 ${wxid} 协议端备份失败：${lastPoll.msg || "手机端传输失败"}`,
        formatRemoteBackupDiagnostics(lastPoll)
      );
      throw new Error(
        `${lastPoll.msg || "手机端传输失败，请重试"}（${formatRemoteBackupDiagnostics(lastPoll)}）`
      );
    }

    if (!seenTransferWork && Date.now() - waitingStartedAt >= deps.waitingPhoneTimeoutMs) {
      if (seenActivePhase) {
        deps.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
        await deps.driver.abortRemoteBackup?.(wxid).catch(() => null);
      }
      throw new Error(
        "等待手机端连接超时：未收到传输数据。请确认手机与服务端处于同一局域网 Wi-Fi、手机微信已开启「本地网络」权限，且宿主机端口 8011/8015/9014/24011 未被拦截后重试"
      );
    }

    await sleepAbortable(deps.pollIntervalMs, controller.signal).catch(async (err) => {
      await maybeAbortRemoteOnLocalCancel();
      throw err;
    });

    try {
      lastPoll = await deps.driver.pollRemoteBackup(wxid, controller.signal);
      consecutivePollErrors = 0;
      deps.onRemotePhaseObserved?.(wxid, lastPoll.phase);
    } catch (pollErr) {
      if (
        controller.signal.aborted ||
        (pollErr instanceof DOMException && pollErr.name === "AbortError") ||
        pollErr instanceof ProtocolNotLoggedInError
      ) {
        throw pollErr;
      }
      consecutivePollErrors += 1;
      if (consecutivePollErrors >= MAX_TRANSIENT_POLL_ERRORS) {
        throw pollErr;
      }
      continue;
    }

    if (
      lastPoll.phase === "waiting" ||
      lastPoll.phase === "transferring" ||
      lastPoll.phase === "parsing" ||
      lastPoll.phase === "finalizing"
    ) {
      seenActivePhase = true;
      if (lastPoll.phase !== "waiting") {
        seenTransferWork = true;
      }
    } else if (!seenActivePhase && lastPoll.phase === "ready") {
      seenActivePhase = true;
    }

    inspectTransferPauseOrStall(lastPoll);
    applyPhoneStatus(lastPoll);
  }
}
