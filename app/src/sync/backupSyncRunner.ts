import type { AccountDb } from "../db/accountDb.js";
import crypto from "node:crypto";
import { appLogStore } from "../core/logger.js";
import { estimateMessageSize, parseDateEnd, parseDateStart } from "../db/helpers.js";
import type { BackupHistoryItem } from "../db/types.js";
import { ProtocolNotLoggedInError } from "../transport/resilientHttpClient.js";
import type {
  RemoteBackupStatus,
  RemoteSessionDescriptor,
} from "../transport/types.js";
import type {
  ActiveJobEntry,
  BackupProgressState,
  BackupRunRequest,
} from "./backupTypes.js";
import { BoundedDedupeWindow, EmaThroughputEstimator } from "./emaEstimator.js";
import { trySyncFromSharedXb } from "./localXbFastSync.js";
import {
  applyRemoteTransferStatus,
  type BackupSyncRunnerDeps,
  mirrorAccountAttachmentsAsync,
  waitForRemoteTransferIfNeeded,
} from "./remoteTransferMonitor.js";

export { applyRemoteTransferStatus, type BackupSyncRunnerDeps };

const SYNC_HTTP_PAGE_SIZE = 1000;
const SYNC_INGEST_BATCH_SIZE = 250;

export async function maintainBackupIndexes(db: AccountDb, wxid: string, nowSec: number) {
  if (nowSec - db.getMetaNumber("last_fts_optimize") >= 86400) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    db.optimizeFts();
    db.setMetaNumber("last_fts_optimize", nowSec);
  }
  if (nowSec - db.getMetaNumber("last_wal_truncate") >= 3600) {
    if (db.checkpointWal("TRUNCATE")) db.setMetaNumber("last_wal_truncate", nowSec);
    else appLogStore.warn("backup", `账号 ${wxid} WAL 正忙，留待下次备份重试`);
  } else {
    db.checkpointWal("PASSIVE");
  }
}

export async function runLocalOrganize(
  deps: Pick<BackupSyncRunnerDeps, "store" | "emitProgress">,
  req: BackupRunRequest,
  mode: "full" | "incremental" | "selective"
): Promise<{ started: true; backup: BackupHistoryItem; state: BackupProgressState }> {
  const db = deps.store.openAccountDb(req.wxid);
  const { sessionIds: backedSessionIds, totalMessages: matchedCount } =
    db.summarizeFilteredBackup({
      sessionIds: req.sessionIds,
      mediaTypes: req.mediaTypes,
      dateStart: req.dateStart,
      dateEnd: req.dateEnd,
    });

  const preSummary = db.getSummary();
  const nowSec = Math.floor(Date.now() / 1000);
  const effectiveLastTime = preSummary.last_time || nowSec;
  db.setMetaNumber("last_time", effectiveLastTime);
  db.setMetaNumber("last_size", preSummary.last_size);
  const summary = db.getSummary();
  const historyItem: BackupHistoryItem = {
    id: `bak_${crypto.randomBytes(4).toString("hex")}`,
    time: nowSec,
    mode,
    session_ids: backedSessionIds,
    session_count: backedSessionIds.length,
    message_count: matchedCount,
    added_messages: 0,
    size_bytes: summary.last_size,
    media_types: Array.isArray(req.mediaTypes)
      ? req.mediaTypes
      : ["text", "image", "video", "voice", "file", "link", "location", "other"],
    date_start: req.dateStart || undefined,
    date_end: req.dateEnd || undefined,
    status: "completed",
  };

  db.addBackupHistory(historyItem);
  deps.store.updateAccountBackupStats(req.wxid, effectiveLastTime, summary.last_size);

  const state: BackupProgressState = {
    wxid: req.wxid,
    status: 2,
    stage: "completed",
    proc: 1,
    stage_fetch_proc: 1,
    stage_transfer_proc: 1,
    stage_parse_proc: 1,
    stage_sync_proc: 1,
    stage_index_proc: 1,
    msg: `已完成 ${backedSessionIds.length} 个本地会话归档核验`,
    session_count: backedSessionIds.length,
    sessions_done: backedSessionIds.length,
    message_count: matchedCount,
    added_messages: 0,
    size_bytes: summary.last_size,
    speed_bps: 0,
    eta_ms: 0,
    updated_at: nowSec,
  };
  deps.emitProgress(state);
  return { started: true, backup: historyItem, state };
}

export async function runRemoteSyncPipeline(
  deps: BackupSyncRunnerDeps,
  req: BackupRunRequest,
  mode: "full" | "incremental" | "selective",
  controller: AbortController,
  state: BackupProgressState,
  jobEntry: ActiveJobEntry,
  seedPhase?: RemoteBackupStatus["phase"]
): Promise<void> {
  const { wxid } = req;
  const db = deps.store.openAccountDb(wxid);
  using _lease = deps.store.leaseAccountDb(wxid, db);
  const ema = new EmaThroughputEstimator(0.3);
  const dedupe = new BoundedDedupeWindow(8192);

  try {
    const preRunSummary = db.getSummary();
    const initialWatermarks = db.getAllSyncWatermarks();
    const { usedPhoneTransfer, endedEarly, endedReason } = await waitForRemoteTransferIfNeeded(
      deps,
      wxid,
      req,
      controller,
      state,
      initialWatermarks,
      seedPhase,
      jobEntry
    );

    const filterSet =
      Array.isArray(req.sessionIds) && req.sessionIds.length > 0 ? new Set(req.sessionIds) : null;
    const minTimeSec = req.dateStart ? parseDateStart(req.dateStart) : null;
    const maxTimeSec = req.dateEnd ? parseDateEnd(req.dateEnd) : null;
    const hasDateFilter = minTimeSec !== null || maxTimeSec !== null;
    const syncBaseProc = usedPhoneTransfer ? 0.72 : 0.1;
    const syncSpanProc = usedPhoneTransfer ? 0.2 : 0.78;

    let totalSyncedInRun = 0;
    let totalAddedInRun = 0;
    let totalAddedBytesInRun = 0;
    let totalStreamedBytesInRun = 0;
    const backedSessionIdsSet = new Set<string>();
    const newlyReferencedMediaUrls = new Set<string>();

    // 阶段 1A：若挂载了共享目录 /protocol-shares 且存在对应账号 .xb 数据库，优先执行本地 SQLite B-tree 直连无损合并
    const xbFastResult = await trySyncFromSharedXb({
      store: deps.store,
      accountDb: db,
      localMediaDir: deps.localMediaDir,
      wxid,
      mode,
      filterSet,
      minTimeSec,
      maxTimeSec,
      signal: controller.signal,
      onProgress: ({
        processedMessages,
        totalMessages,
        addedMessages,
        addedBytes,
        sessionsCount,
      }) => {
        const ratio =
          totalMessages > 0 ? Math.min(0.95, processedMessages / totalMessages) : 0.5;
        const perf = ema.sample(
          processedMessages,
          addedBytes,
          Math.max(0, totalMessages - processedMessages)
        );
        state.stage = "syncing";
        state.stage_fetch_proc = 1;
        state.stage_transfer_proc = 1;
        state.stage_parse_proc = 1;
        state.stage_sync_proc = ratio;
        state.proc = syncBaseProc + ratio * syncSpanProc;
        state.session_count = sessionsCount;
        state.sessions_done = Math.floor(sessionsCount * ratio);
        state.message_count = processedMessages;
        state.added_messages = addedMessages;
        state.size_bytes = addedBytes;
        state.speed_bps = perf.bytesPerSec;
        state.eta_ms = perf.etaMs;
        state.msg = `正在高速合并迁移数据库 (${processedMessages.toLocaleString()} / ${totalMessages.toLocaleString()} 条，新增 ${addedMessages.toLocaleString()} 条)`;
        state.updated_at = Math.floor(Date.now() / 1000);
        deps.emitProgress(state);
      },
    });

    if (xbFastResult.matched) {
      totalSyncedInRun += xbFastResult.processedMessages;
      totalAddedInRun += xbFastResult.addedMessages;
      totalAddedBytesInRun += xbFastResult.addedBytes;
      totalStreamedBytesInRun += xbFastResult.addedBytes;
      for (const sid of xbFastResult.touchedSessionIds) {
        backedSessionIdsSet.add(sid);
      }
      for (const u of xbFastResult.referencedMediaUrls) {
        newlyReferencedMediaUrls.add(u);
      }
    }

    // 阶段 1B：读取协议端实时会话列表与增量水位（必须在 upsertSessions 更新会话网关时间前快照本地已存计数与时间戳！）
    let remotes: RemoteSessionDescriptor[] = [];
    try {
      remotes = await deps.driver.listRemoteSessions(wxid);
    } catch (listErr) {
      if (!xbFastResult.matched || listErr instanceof ProtocolNotLoggedInError) {
        throw listErr;
      }
      appLogStore.warn(
        "backup",
        `账号 ${wxid} 已通过本地 .xb 完成高速合并，跳过协议会话列表二次校验`,
        listErr instanceof Error ? listErr.message : undefined
      );
    }
    if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");

    const targets: RemoteSessionDescriptor[] = filterSet
      ? remotes.filter((r) => filterSet.has(r.wxid))
      : remotes;

    // 在 upsertSessions 覆盖 sessions.last_msg_time 前，先快照每个会话真实落库的 msg_count 与 last_msg_time
    const preSyncSessionStats = new Map<string, { msgCount: number; lastMsgTime: number }>();
    for (const [index, t] of targets.entries()) {
      if (index && index % 250 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const row = db.getSessionRow(t.wxid);
      if (row) {
        preSyncSessionStats.set(t.wxid, {
          msgCount: row.msg_count,
          lastMsgTime: row.last_msg_time,
        });
      }
    }

    for (let i = 0; i < targets.length; i += 250) {
      if (i) await new Promise<void>((resolve) => setImmediate(resolve));
      db.upsertSessions(
        targets.slice(i, i + 250).map((r) => ({
          ...r,
          gateway_total: r.remote_total,
          gateway_size_bytes: r.remote_size_bytes,
          gateway_last_time: r.last_time,
          gateway_display_content: r.display_content,
        }))
      );
    }

    const watermarks = db.getAllSyncWatermarks();
    const xbSessionSet = new Set(xbFastResult.xbSessionIds);
    const estimatedTotalMsgs =
      totalSyncedInRun +
      targets.reduce((acc, t) => {
        const storedCnt = preSyncSessionStats.get(t.wxid)?.msgCount ?? 0;
        const delta = Math.max(0, (t.remote_total || 0) - storedCnt);
        return acc + (mode === "full" ? Math.max(1, t.remote_total || 1) : delta);
      }, 0);

    state.stage = "syncing";
    state.stage_fetch_proc = 1;
    state.stage_transfer_proc = 1;
    state.stage_parse_proc = 1;
    state.proc = Math.max(state.proc, syncBaseProc);
    state.session_count = Math.max(targets.length, backedSessionIdsSet.size);
    state.sessions_done = 0;
    if (!xbFastResult.matched) {
      state.msg =
        targets.length > 0
          ? `发现 ${targets.length} 个会话，正在自动执行无损合并同步...`
          : "协议端暂无新增会话记录";
    }
    state.updated_at = Math.floor(Date.now() / 1000);
    deps.emitProgress(state);

    // 阶段 2：在单次批量触发器作用域内，按会话执行 O(Δ) 尾部同步 + 历史回填无损合并
    db.beginBulkIngest();
    try {
      for (let idx = 0; idx < targets.length; idx += 1) {
        if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
        if (idx && idx % 250 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        const target = targets[idx];
        if (!target) continue;

        const preSess = preSyncSessionStats.get(target.wxid);
        const storedCount = preSess?.msgCount ?? 0;
        const storedLastTime = preSess?.lastMsgTime ?? 0;
        const wm = mode === "full" ? undefined : watermarks.get(target.wxid);
        const initialWatermarkTime =
          mode === "full"
            ? 0
            : wm && wm.newest_msg_time > 0
            ? wm.newest_msg_time
            : storedLastTime;
        const initialWatermarkId = mode === "full" ? "" : (wm?.newest_msg_id ?? "");
        const remoteTotal = target.remote_total || 0;
        const remoteLastTime = target.last_time || 0;
        const xbCoveredSession = xbFastResult.matched && xbSessionSet.has(target.wxid);

        // 会话无新增且无历史缺口（或已在本轮 .xb 直连中合并完毕）：零 HTTP 请求直接跳过
        if (
          mode !== "full" &&
          !hasDateFilter &&
          storedCount > 0 &&
          ((remoteTotal > 0 && remoteTotal <= storedCount) ||
            (xbFastResult.matched && (remoteTotal === 0 || xbCoveredSession))) &&
          (remoteLastTime === 0 || remoteLastTime <= initialWatermarkTime)
        ) {
          db.syncGatewayTotalToStoredCount(target.wxid);
          if (!wm || wm.synced_count < storedCount) {
            db.upsertSyncWatermark({
              sess_wxid: target.wxid,
              newest_msg_id: initialWatermarkId,
              newest_msg_time: initialWatermarkTime,
              synced_count: storedCount,
              status: "done",
            });
          }
          backedSessionIdsSet.add(target.wxid);
          continue;
        }

        let newestTime = initialWatermarkTime;
        let newestId = initialWatermarkId;
        let sessionSynced = Math.max(wm?.synced_count ?? 0, storedCount);

        const consumeStreamPass = async (
          passAfterTime: number,
          passAfterId: string,
          knownCount: number
        ): Promise<{ duplicatesSkippedInPass: number }> => {
          let prevBatchMaxTime = passAfterTime;
          let streamAscending = true;
          let duplicatesSkippedInPass = 0;

          for await (const chunk of deps.driver.streamSessionMessages(
            wxid,
            target.wxid,
            {
              afterTime: passAfterTime,
              afterMsgId: passAfterId,
              batchSize: SYNC_INGEST_BATCH_SIZE,
              pageSize: SYNC_HTTP_PAGE_SIZE,
              knownSyncedCount: knownCount,
              remoteTotal,
            },
            controller.signal
          )) {
            if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
            await new Promise<void>((resolve) => setImmediate(resolve));
            const uniqueBatch = chunk.messages.filter((m) => {
              if (
                (minTimeSec !== null && m.create_time < minTimeSec) ||
                (maxTimeSec !== null && m.create_time > maxTimeSec)
              ) {
                return false;
              }
              const accepted = dedupe.tryAccept(`${passAfterTime}:${target.wxid}:${m.id}`);
              if (!accepted) duplicatesSkippedInPass += 1;
              return accepted;
            });

            if (uniqueBatch.length > 0) {
              const added = db.upsertMessagesBatch(wxid, target.wxid, uniqueBatch, {
                repairMediaAndMeta: mode === "full" ? true : "media_only",
              });
              duplicatesSkippedInPass += uniqueBatch.length - added;
              totalAddedInRun += added;
              totalSyncedInRun += uniqueBatch.length;
              sessionSynced += added;

              let batchMinTime = Number.MAX_SAFE_INTEGER;
              let batchMaxTime = 0;
              for (const m of uniqueBatch) {
                const estBytes = estimateMessageSize(m);
                totalStreamedBytesInRun += estBytes;
                if (added > 0) {
                  if (m.media_url?.startsWith("/WeChatFiles/")) {
                    newlyReferencedMediaUrls.add(m.media_url);
                  }
                  if (m.thumb_url?.startsWith("/WeChatFiles/")) {
                    newlyReferencedMediaUrls.add(m.thumb_url);
                  }
                }
                if (m.create_time < batchMinTime) batchMinTime = m.create_time;
                if (m.create_time > batchMaxTime) batchMaxTime = m.create_time;
                if (
                  m.create_time > newestTime ||
                  (m.create_time === newestTime && m.id > newestId)
                ) {
                  newestTime = m.create_time;
                  newestId = m.id;
                }
              }
              if (added > 0) {
                const avgBytes = totalStreamedBytesInRun / Math.max(1, totalSyncedInRun);
                totalAddedBytesInRun += Math.round(avgBytes * added);
              }

              const firstMsg = uniqueBatch[0];
              const lastMsg = uniqueBatch[uniqueBatch.length - 1];
              if (
                batchMinTime < prevBatchMaxTime ||
                (firstMsg && lastMsg && firstMsg.create_time > lastMsg.create_time)
              ) {
                streamAscending = false;
              }
              if (batchMaxTime > prevBatchMaxTime) {
                prevBatchMaxTime = batchMaxTime;
              }

              // 仅在严格升序流或本会话已拉取完成且无日期截断时推进水位线；降序流中途取消时保留起始水位，防止漏掉更早历史
              if (!hasDateFilter) {
                const commitWatermarkTime =
                  streamAscending || chunk.done ? newestTime : initialWatermarkTime;
                const commitWatermarkId =
                  streamAscending || chunk.done ? newestId : initialWatermarkId;

                db.upsertSyncWatermark({
                  sess_wxid: target.wxid,
                  newest_msg_id: commitWatermarkId,
                  newest_msg_time: commitWatermarkTime,
                  synced_count: sessionSynced,
                  status: "syncing",
                });
              }
            }

            const syncRatio =
              estimatedTotalMsgs > 0
                ? Math.min(0.99, totalSyncedInRun / estimatedTotalMsgs)
                : (idx + 0.5) / Math.max(1, targets.length);
            const perf = ema.sample(
              totalSyncedInRun,
              totalStreamedBytesInRun,
              Math.max(0, estimatedTotalMsgs - totalSyncedInRun)
            );
            state.stage_sync_proc = Math.max(state.stage_sync_proc, syncRatio);
            state.proc = Math.max(state.proc, syncBaseProc + syncRatio * syncSpanProc);
            state.sessions_done = idx;
            state.message_count = totalSyncedInRun;
            state.added_messages = totalAddedInRun;
            state.size_bytes = totalStreamedBytesInRun;
            state.speed_bps = perf.bytesPerSec;
            state.eta_ms = perf.etaMs;
            state.msg = `正在同步「${target.remark || target.nickname}」(${idx + 1}/${targets.length})`;
            state.updated_at = Math.floor(Date.now() / 1000);
            deps.emitProgress(state);
          }

          return { duplicatesSkippedInPass };
        };

        const backfillDoneKey = `backfill_checked_total:${target.wxid}`;
        const prevBackfillCheckedTotal = db.getMetaNumber(backfillDoneKey);

        // 若远端总条数大于本地已存条数，但最新时间并未推进（且未对该 remoteTotal 做过历史回填核验），直接全量去重合并
        const needsDirectHistoricalMerge =
          mode === "full" ||
          (!hasDateFilter &&
            remoteTotal > storedCount &&
            remoteTotal !== prevBackfillCheckedTotal &&
            initialWatermarkTime > 0 &&
            remoteLastTime > 0 &&
            remoteLastTime <= initialWatermarkTime);

        if (needsDirectHistoricalMerge) {
          await consumeStreamPass(0, "", 0);
          if (!hasDateFilter && remoteTotal > 0) {
            db.setMetaNumber(backfillDoneKey, remoteTotal);
          }
        } else {
          const effectiveAfterTime =
            minTimeSec !== null && minTimeSec > initialWatermarkTime
              ? Math.max(0, minTimeSec - 1)
              : initialWatermarkTime;
          const effectiveAfterId =
            effectiveAfterTime === initialWatermarkTime ? initialWatermarkId : "";
          const { duplicatesSkippedInPass } = await consumeStreamPass(
            effectiveAfterTime,
            effectiveAfterId,
            storedCount
          );
          const countAfterTail = db.getSessionRow(target.wxid)?.msg_count ?? sessionSynced;
          // 尾部同步后若远端总条数仍多于（本地落库条数 + 已知重复条数），说明同时包含更早历史回填消息 -> 自动补跑全会话去重合并
          if (
            !hasDateFilter &&
            initialWatermarkTime > 0 &&
            remoteTotal > countAfterTail + duplicatesSkippedInPass &&
            remoteTotal !== prevBackfillCheckedTotal
          ) {
            await consumeStreamPass(0, "", 0);
            db.setMetaNumber(backfillDoneKey, remoteTotal);
          }
        }

        const finalStoredCount = db.getSessionRow(target.wxid)?.msg_count ?? sessionSynced;
        db.syncGatewayTotalToStoredCount(target.wxid);
        if (!hasDateFilter) {
          db.upsertSyncWatermark({
            sess_wxid: target.wxid,
            newest_msg_id: newestId,
            newest_msg_time: newestTime,
            synced_count: Math.max(sessionSynced, finalStoredCount),
            status: "done",
          });
        }
        backedSessionIdsSet.add(target.wxid);
      }
    } finally {
      try {
        await db.flushBulkFtsChunked({ chunkSize: 1000 });
      } finally {
        db.endBulkIngest();
      }
    }

    // 阶段 3：异步增量附件镜像 + FTS5 索引优化 + WAL 检查点
    state.stage = "indexing";
    state.stage_sync_proc = 1;
    state.stage_index_proc = 0.5;
    state.proc = 0.94;
    state.sessions_done = state.session_count;
    state.msg = "正在优化全文搜索索引并写入检查点...";
    state.updated_at = Math.floor(Date.now() / 1000);
    deps.emitProgress(state);

    const customStorageDir = deps.store.getAccountStorageDir(wxid);
    if (customStorageDir) {
      let mirrorCursor = db.getMetaNumber("media_mirror_max_rowid");
      while (true) {
        if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
        const { urls, maxRowid: nextMaxRowid } = db.collectUnmirroredMediaUrls(mirrorCursor, 2000);
        const batchUrls =
          newlyReferencedMediaUrls.size > 0
            ? [...new Set([...newlyReferencedMediaUrls, ...urls])]
            : urls;
        newlyReferencedMediaUrls.clear();
        if (batchUrls.length > 0) {
          await mirrorAccountAttachmentsAsync({
            localMediaDir: deps.localMediaDir,
            candidateUrls: batchUrls,
            customDir: customStorageDir,
            signal: controller.signal,
            onProgress: (copied, total) => {
              state.msg = `正在异步同步新增附件 (${copied.toLocaleString()} / ${total.toLocaleString()})...`;
              state.updated_at = Math.floor(Date.now() / 1000);
              deps.emitProgress(state);
            },
          });
        }
        if (nextMaxRowid > mirrorCursor) {
          mirrorCursor = nextMaxRowid;
          db.setMetaNumber("media_mirror_max_rowid", nextMaxRowid);
        }
        if (urls.length === 0) {
          break;
        }
      }
    }
    db.reconcileSessionTypes();
    const nowSec = Math.floor(Date.now() / 1000);
    await maintainBackupIndexes(db, wxid, nowSec);
    const postSummary = db.getSummary();
    const nextLastSize = Math.max(
      preRunSummary.last_size + totalAddedBytesInRun,
      postSummary.last_size,
      xbFastResult.estimatedSizeBytes
    );
    db.setMetaNumber("last_time", nowSec);
    db.setMetaNumber("last_size", nextLastSize);
    const summary = db.getSummary();
    const backedSessionIds = [...backedSessionIdsSet];

    const historyItem: BackupHistoryItem = {
      id: `bak_${crypto.randomBytes(4).toString("hex")}`,
      time: nowSec,
      mode,
      session_ids: backedSessionIds,
      session_count: backedSessionIds.length,
      message_count: summary.messages_count,
      added_messages: totalAddedInRun,
      size_bytes: summary.last_size,
      media_types: ["text", "image", "video", "voice", "file", "link", "location", "other"],
      date_start: req.dateStart || undefined,
      date_end: req.dateEnd || undefined,
      status: "completed",
    };
    db.addBackupHistory(historyItem);
    deps.store.updateAccountBackupStats(wxid, nowSec, summary.last_size);

    if (usedPhoneTransfer || xbFastResult.matched) {
      await deps.cleanupAccountEncryptedTempOnComplete?.(wxid, jobEntry).catch(() => null);
    }

    state.status = 2;
    state.stage = "completed";
    state.stage_transfer_proc = 1;
    state.stage_parse_proc = 1;
    state.stage_sync_proc = 1;
    state.stage_index_proc = 1;
    state.proc = 1;
    state.message_count = summary.messages_count;
    state.size_bytes = summary.last_size;
    state.eta_ms = 0;
    if (endedEarly === "error") {
      const reasonSuffix = endedReason ? `（${endedReason}）` : "";
      state.msg = `协议端因「${endedReason || "异常"}」提前中止，已抢救合并已解析的 ${totalAddedInRun} 条新消息（累计 ${summary.messages_count} 条）`;
      deps.emitNotice?.(
        "warning",
        "协议端提前中止，已完成部分数据抢救入库",
        `协议端在解析阶段提前中止${reasonSuffix}，已抢救合并 ${totalAddedInRun} 条新消息（累计 ${summary.messages_count} 条）。建议释放宿主机存储空间后按需增量补传剩余记录。`
      );
    } else if (endedEarly) {
      state.msg = `手机端提前结束传输，已合并已接收的 ${totalAddedInRun} 条新消息（累计 ${summary.messages_count} 条）`;
    } else {
      state.msg = `备份完成：新增 ${totalAddedInRun} 条，累计 ${summary.messages_count} 条`;
    }
    state.updated_at = nowSec;
    deps.emitProgress(state);

    appLogStore.info("backup", `账号 ${wxid} 备份完成`, state.msg);
    deps.events.emit({ type: "account_changed", wxid, reason: "backup_completed", status: 1 });
  } catch (err) {
    if (jobEntry.cleared) {
      return;
    }
    if (err instanceof ProtocolNotLoggedInError) {
      deps.sessions.markDisconnected(wxid, err.message);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    state.status = isAbort ? 3 : 4;
    state.stage = isAbort ? "cancelled" : "error";
    state.eta_ms = 0;
    if (isAbort) {
      if (jobEntry.cancelMsg) {
        state.msg = jobEntry.cancelMsg;
      } else {
        const customAbortMsg =
          err instanceof Error &&
          err.message &&
          err.message !== "Cancelled" &&
          err.message !== "手机端已取消备份"
            ? err.message
            : "备份已取消（已完成会话断点已保存，下次可继续增量同步）";
        state.msg = customAbortMsg;
      }
    } else {
      state.msg = err instanceof Error ? err.message : "备份失败";
    }
    state.updated_at = nowSec;
    deps.emitProgress(state);
    appLogStore.warn("backup", `账号 ${wxid} 备份${isAbort ? "已取消" : "失败"}`, state.msg);
  } finally {
    if (deps.activeJobs.get(wxid) === jobEntry) {
      deps.activeJobs.delete(wxid);
    }
  }
}
