import fs from "node:fs";
import path from "node:path";
import { linkOrCopyFile, yieldToEventLoop } from "../backup/wxBackupMediaCopy.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { AppEventBus } from "../events/eventBus.js";
import type { AccountSessionManager } from "../session/accountSessionManager.js";
import { ProtocolNotLoggedInError } from "../transport/resilientHttpClient.js";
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

export { linkOrCopyFile };

const MAX_TRANSIENT_POLL_ERRORS = 12;

export interface BackupSyncRunnerDeps {
  store: SqliteStore;
  driver: WeChatTransportDriver;
  sessions: AccountSessionManager;
  events: AppEventBus;
  localMediaDir: string;
  waitingPhoneTimeoutMs: number;
  pollIntervalMs: number;
  manualCancelCooldownUntil: Map<string, number>;
  activeJobs: Map<string, ActiveJobEntry>;
  emitProgress: (state: BackupProgressState) => void;
  onRemotePhaseObserved?: (wxid: string, phase: RemoteBackupPhase) => void;
  cleanupProtocolEncryptedTempAsync: (
    context: "idle_startup" | "aborted_transfer"
  ) => Promise<unknown>;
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
    const transferRatio = Math.max(
      0.04,
      Math.min(
        0.99,
        remote.proc1 > 0
          ? remote.proc1
          : remote.proc > 0
          ? remote.proc
          : countRatio > 0
          ? countRatio
          : 0.08
      )
    );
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
      remote.proc > 0
        ? remote.proc
        : remote.proc2 > 0 || remote.proc3 > 0
        ? remote.proc2 * 0.75 + remote.proc3 * 0.25
        : countRatio > 0
        ? countRatio
        : phase === "finalizing"
        ? 0.85
        : 0.15;
    const parseRatio = Math.max(0.05, Math.min(0.99, rawParseRatio));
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

  const prep = await deps.driver.prepareRemoteBackup(wxid, controller.signal);
  const initialPhase = prep.status.phase;
  deps.onRemotePhaseObserved?.(wxid, prep.status.phase);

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
      state.proc = 0.72;
      state.msg = `检测到协议端已有 ${preRemotes.length} 个会话待同步，正在自动增量拉取...`;
      state.updated_at = Math.floor(Date.now() / 1000);
      deps.emitProgress(state);
      return { usedPhoneTransfer: true };
    }
  }

  const applyPhoneStatus = (remote: RemoteBackupStatus) => {
    applyRemoteTransferStatus(state, remote, seenActivePhase);
    deps.emitProgress(state);
  };

  applyPhoneStatus(prep.status);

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
      state.proc = 0.72;
      state.speed_bps = 0;
      state.eta_ms = 0;
      state.msg = "手机端数据解析完成，正在自动执行无损合并入库...";
      state.updated_at = Math.floor(Date.now() / 1000);
      deps.emitProgress(state);
      return { usedPhoneTransfer: true };
    }

    if (seenTransferWork && lastPoll.phase === "idle") {
      const preRemotes = await deps.driver.listRemoteSessions(wxid).catch(() => []);
      if (lastPoll.haveChat || preRemotes.length > 0) {
        state.stage = "fetching";
        state.stage_fetch_proc = 1;
        state.proc = 0.72;
        state.speed_bps = 0;
        state.eta_ms = 0;
        state.msg = "手机端数据解析完成，正在自动执行无损合并入库...";
        state.updated_at = Math.floor(Date.now() / 1000);
        deps.emitProgress(state);
        return { usedPhoneTransfer: true };
      }
    }

    if (seenActivePhase && (lastPoll.phase === "cancelled" || lastPoll.phase === "error")) {
      const preRemotes = await deps.driver.listRemoteSessions(wxid).catch(() => []);
      const hasPartialData =
        preRemotes.length > 0 &&
        (seenTransferWork || hasUnsyncedRemoteData(preRemotes, existingWatermarks));
      if (hasPartialData) {
        deps.manualCancelCooldownUntil.set(wxid, Date.now() + 15_000);
        state.stage = "fetching";
        state.stage_fetch_proc = 1;
        state.proc = 0.72;
        state.speed_bps = 0;
        state.eta_ms = 0;
        state.msg = `手机端提前结束传输，正在合并已解析的 ${preRemotes.length} 个会话记录...`;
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
      throw new Error(lastPoll.msg || "手机端传输失败，请重试");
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

    applyPhoneStatus(lastPoll);
  }
}
