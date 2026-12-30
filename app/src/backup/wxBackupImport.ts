import fs from "node:fs";
import { importBudget } from "./importLimits.js";
import { importIosBackupAccount } from "./iosBackupIngest.js";
import path from "node:path";
import type { AppConfig } from "../core/config.js";
import { appLogStore } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { MediaServer } from "../media/mediaServer.js";
import { ingestOpenedXbDatabase } from "../sync/localXbFastSync.js";
import {
  invalidateStorageTempCache,
  recordImportedWxBackupSource,
} from "../sync/storageCacheRelief.js";
import {
  copyWxBackupAccountMedia,
  throwIfImportAborted,
  yieldToEventLoop,
} from "../xb-parser/xbMediaCopy.js";
import { loadXbContactsAndGroups } from "../xb-parser/xbMetadataLoader.js";
import { parseWxBackupChatRow } from "../xb-parser/xbRowParser.js";
import {
  ensureWxBackupAccountShell,
  openWxBackupDbReadOnly,
  prepareWxBackupTargets,
  resolveWxBackupTargetWxid,
  scanWxBackupFolder,
} from "../xb-parser/xbScanner.js";
import {
  BATCH_CHUNK_SIZE,
  DEFAULT_XB_XOR_KEY,
  decodeWxBackupHex,
  detectXbXorKey,
  normalizeWxBackupMediaUrl,
  normalizeWxBackupTimestamp,
  type WxBackupFriendRecord,
  type WxBackupGroupMemberRecord,
  type WxBackupImportAccountResult,
  type WxBackupImportProgress,
  type WxBackupImportResult,
  type WxBackupRawChatRow,
  type WxBackupScanAccount,
  type WxBackupScanResult,
} from "../xb-parser/xbTypes.js";

export {
  DEFAULT_XB_XOR_KEY,
  decodeWxBackupHex,
  detectXbXorKey,
  ensureWxBackupAccountShell,
  normalizeWxBackupMediaUrl,
  normalizeWxBackupTimestamp,
  openWxBackupDbReadOnly,
  parseWxBackupChatRow,
  prepareWxBackupTargets,
  resolveWxBackupTargetWxid,
  scanWxBackupFolder,
  type WxBackupFriendRecord,
  type WxBackupGroupMemberRecord,
  type WxBackupImportAccountResult,
  type WxBackupImportProgress,
  type WxBackupImportResult,
  type WxBackupRawChatRow,
  type WxBackupScanAccount,
  type WxBackupScanResult,
};

/**
 * 执行微备份目录离线迁移：识别账号，复用单一权威 `ingestOpenedXbDatabase` 入库引擎
 * 写入通讯录/群成员/全量消息/FTS5 索引/表情 CDN 与 `xb_fast_*` 水印，
 * 并按 `copy`（复制媒体到兰言目录）或 `reference`（零拷贝原地挂载）方式整理附件资源。
 */
export async function importWxBackupFolder(
  cfg: AppConfig,
  store: SqliteStore,
  mediaServer: MediaServer,
  opts: {
    folderPath: string;
    wxids?: string[];
    mediaMode?: "copy" | "reference";
    authorizeAccount?: (wxid: string) => void;
    prepared?: { folderPath: string; targets: WxBackupScanAccount[] };
    signal?: AbortSignal;
    onProgress?: (progress: WxBackupImportProgress) => void;
  }
): Promise<WxBackupImportResult> {
  const prepared =
    opts.prepared ??
    prepareWxBackupTargets(store, {
      folderPath: opts.folderPath,
      wxids: opts.wxids,
      authorizeAccount: opts.authorizeAccount,
    });
  const { folderPath: resolvedFolderPath, targets } = prepared;

  const mediaMode: "copy" | "reference" = opts.mediaMode === "reference" ? "reference" : "copy";
  const importedAccounts: WxBackupImportAccountResult[] = [];
  let totalAddedMessages = 0;
  let totalMediaCopied = 0;

  for (const target of targets) {
    throwIfImportAborted(opts.signal);
    if (target.source_kind === "ios_backup") {
      const iosRes = await importIosBackupAccount({
        cfg,
        store,
        target,
        mediaMode,
        signal: opts.signal,
        onProgress: opts.onProgress,
      });
      totalAddedMessages += iosRes.added_messages;
      totalMediaCopied += iosRes.media_files_copied;
      importedAccounts.push(iosRes);
      continue;
    }
    const totalMessagesEstimate = Math.max(target.messages_count || 0, 0);
    const totalSessionsEstimate = Math.max(target.sessions_count || 0, 0);
    const msgPhaseEnd = mediaMode === "copy" ? 0.45 : 0.78;
    const indexPhaseEnd = mediaMode === "copy" ? 0.6 : 0.95;
    let destWxid = resolveWxBackupTargetWxid(store, target.wxid, target.alias);

    opts.onProgress?.({
      wxid: destWxid,
      phase: "preparing",
      proc: 0.02,
      msg: "微备份迁移：正在读取通讯录与会话列表...",
      sessionsTotal: totalSessionsEstimate,
      sessionsDone: 0,
      messagesTotal: totalMessagesEstimate,
      messagesProcessed: 0,
      addedMessages: 0,
      mediaFilesTotal: 0,
      mediaFilesCopied: 0,
      speedBps: 0,
      etaMs: 0,
    });
    await yieldToEventLoop();

    const { db: xbDb, close } = openWxBackupDbReadOnly(target.xb_path);
    try {
      const metadata = loadXbContactsAndGroups(xbDb);

      const selfFriend = metadata.friendsMap.get(target.wxid);
      const nickname = (selfFriend?.nickname || target.nickname || target.wxid).trim();
      const alias = (selfFriend?.alias || target.alias || "").trim();
      const head =
        normalizeWxBackupMediaUrl(selfFriend?.small_head, target.wxid) ||
        (selfFriend?.small_head || target.head || "").trim();

      destWxid = resolveWxBackupTargetWxid(store, target.wxid, alias);
      const dbDir = path.dirname(store.getAccountDbPath(destWxid));
      await fs.promises.mkdir(dbDir, { recursive: true });
      const xbBytes = (await fs.promises.stat(target.xb_path)).size;
      await importBudget(dbDir, mediaMode === "copy" ? Math.max(xbBytes, target.estimated_size_bytes) : xbBytes);
      if (destWxid !== target.wxid) {
        store.linkAccountAlias(target.wxid, destWxid, alias);
      }
      const existingStatus = store.getUser(destWxid)?.status ?? 0;
      destWxid =
        store.upsertAccountProfile({
          wxid: destWxid,
          nickname,
          alias,
          head,
          status: existingStatus,
        }) || destWxid;

      const accountDb = store.openAccountDb(destWxid);
      using _lease = store.leaseAccountDb(destWxid, accountDb);
      accountDb.setMetaEntries({
        account_wxid: destWxid,
        account_nickname: nickname,
        account_alias: alias,
        account_head: head,
      });

      const msgPhaseStartAt = Date.now();
      let lastMsgProgressAt = 0;
      let indexStartAt = Date.now();

      opts.onProgress?.({
        wxid: destWxid,
        phase: "messages",
        proc: 0.05,
        msg:
          totalMessagesEstimate > 0
            ? `微备份迁移：正在写入消息数据 (0 / ${totalMessagesEstimate.toLocaleString()} 条)`
            : "微备份迁移：正在写入消息数据...",
        sessionsTotal: totalSessionsEstimate,
        sessionsDone: totalSessionsEstimate,
        messagesTotal: totalMessagesEstimate,
        messagesProcessed: 0,
        addedMessages: 0,
        mediaFilesTotal: 0,
        mediaFilesCopied: 0,
        speedBps: 0,
        etaMs: 0,
      });

      const ingested = await ingestOpenedXbDatabase({
        xbDb,
        xbPath: target.xb_path,
        targetWxid: target.wxid,
        canonicalWxid: destWxid,
        accountDb,
        mode: "full",
        preloadedMetadata: metadata,
        includeDirectoryOnlyFriends: true,
        chunkSize: BATCH_CHUNK_SIZE,
        signal: opts.signal,
        onMessageProgress: ({
          processedMessages,
          totalMessages,
          addedMessages,
          processedBytes,
          sessionsCount,
        }) => {
          const now = Date.now();
          const effectiveTotal = Math.max(totalMessagesEstimate, totalMessages, processedMessages);
          const sessionsActual = Math.max(totalSessionsEstimate, sessionsCount);
          if (now - lastMsgProgressAt < 250 && processedMessages < effectiveTotal) {
            return;
          }
          lastMsgProgressAt = now;
          const elapsedMs = Math.max(1, now - msgPhaseStartAt);
          const msgsPerSec = Math.round((processedMessages * 1000) / elapsedMs);
          const speedBps =
            processedBytes > 0 ? Math.round((processedBytes * 1000) / elapsedMs) : 0;
          const etaMs =
            effectiveTotal > processedMessages && processedMessages > 0
              ? Math.max(
                  0,
                  Math.round(
                    ((effectiveTotal - processedMessages) / processedMessages) * elapsedMs
                  )
                )
              : 0;
          const ratio =
            effectiveTotal > 0 ? Math.min(1, processedMessages / effectiveTotal) : 0.5;
          const proc = 0.05 + ratio * (msgPhaseEnd - 0.05);
          opts.onProgress?.({
            wxid: destWxid,
            phase: "messages",
            proc,
            msg:
              effectiveTotal > 0
                ? `微备份迁移：正在写入消息数据 (${Math.min(processedMessages, effectiveTotal).toLocaleString()} / ${effectiveTotal.toLocaleString()} 条 · ${msgsPerSec.toLocaleString()} 条/秒)`
                : `微备份迁移：正在写入消息数据 (${processedMessages.toLocaleString()} 条 · ${msgsPerSec.toLocaleString()} 条/秒)`,
            sessionsTotal: sessionsActual,
            sessionsDone: sessionsActual,
            messagesTotal: effectiveTotal,
            messagesProcessed: processedMessages,
            addedMessages,
            mediaFilesTotal: 0,
            mediaFilesCopied: 0,
            speedBps,
            etaMs,
          });
        },
        onIndexingStart: (pendingFtsRows, sessionsCount, processedMessages, addedMessages) => {
          indexStartAt = Date.now();
          const sessionsActual = Math.max(totalSessionsEstimate, sessionsCount);
          appLogStore.info(
            "backup",
            `微备份迁移 [${destWxid}] 消息写入完成 (${processedMessages.toLocaleString()} 条，新增 ${addedMessages.toLocaleString()} 条)，开始分片构建全文索引`
          );
          opts.onProgress?.({
            wxid: destWxid,
            phase: "indexing",
            proc: msgPhaseEnd,
            msg: `微备份迁移：正在构建全文搜索索引 (0 / ${pendingFtsRows.toLocaleString()} 条)`,
            sessionsTotal: sessionsActual,
            sessionsDone: sessionsActual,
            messagesTotal: Math.max(totalMessagesEstimate, processedMessages),
            messagesProcessed: processedMessages,
            addedMessages,
            mediaFilesTotal: 0,
            mediaFilesCopied: 0,
            speedBps: 0,
            etaMs: 0,
          });
        },
        onIndexingProgress: ({
          processedRows,
          totalRows,
          sessionsCount,
          processedMessages,
          addedMessages,
        }) => {
          const sessionsActual = Math.max(totalSessionsEstimate, sessionsCount);
          const ratio = totalRows > 0 ? Math.min(1, processedRows / totalRows) : 1;
          const proc = msgPhaseEnd + ratio * (indexPhaseEnd - msgPhaseEnd);
          const elapsedMs = Math.max(1, Date.now() - indexStartAt);
          const etaMs =
            totalRows > processedRows && processedRows > 0
              ? Math.max(
                  0,
                  Math.round(((totalRows - processedRows) / processedRows) * elapsedMs)
                )
              : 0;
          opts.onProgress?.({
            wxid: destWxid,
            phase: "indexing",
            proc,
            msg: `微备份迁移：正在构建全文搜索索引 (${processedRows.toLocaleString()} / ${totalRows.toLocaleString()} 条)`,
            sessionsTotal: sessionsActual,
            sessionsDone: sessionsActual,
            messagesTotal: Math.max(totalMessagesEstimate, processedMessages),
            messagesProcessed: processedMessages,
            addedMessages,
            mediaFilesTotal: 0,
            mediaFilesCopied: 0,
            speedBps: 0,
            etaMs,
          });
        },
      });

      const sessionsCountActual = Math.max(totalSessionsEstimate, ingested.sessionsCount);
      const messagesProcessed = ingested.processedMessages;
      const accountAdded = ingested.addedMessages;

      let mediaCopied = 0;
      let effectiveMediaRoot = target.media_root_dir;
      if (mediaMode === "copy") {
        const targetStorageDir = store.getAccountStorageDir(destWxid) || cfg.dataDir;
        effectiveMediaRoot = path.resolve(targetStorageDir);
        appLogStore.info("backup", `微备份迁移 [${destWxid}] 开始扫描并整理离线媒体文件`);
        opts.onProgress?.({
          wxid: destWxid,
          phase: "media",
          proc: indexPhaseEnd,
          msg: "微备份迁移：正在扫描离线媒体文件...",
          sessionsTotal: sessionsCountActual,
          sessionsDone: sessionsCountActual,
          messagesTotal: Math.max(totalMessagesEstimate, messagesProcessed),
          messagesProcessed,
          addedMessages: accountAdded,
          mediaFilesTotal: 0,
          mediaFilesCopied: 0,
          speedBps: 0,
          etaMs: 0,
        });
        mediaCopied = await copyWxBackupAccountMedia(
          target.account_dir,
          target.wxid,
          effectiveMediaRoot,
          {
            signal: opts.signal,
            onScanProgress: ({ discoveredFiles, discoveredBytes }) => {
              const mb = (discoveredBytes / (1024 * 1024)).toFixed(1);
              opts.onProgress?.({
                wxid: destWxid,
                phase: "media",
                proc: indexPhaseEnd,
                msg: `微备份迁移：正在扫描离线媒体文件 (已发现 ${discoveredFiles.toLocaleString()} 个 · ${mb} MB)...`,
                sessionsTotal: sessionsCountActual,
                sessionsDone: sessionsCountActual,
                messagesTotal: Math.max(totalMessagesEstimate, messagesProcessed),
                messagesProcessed,
                addedMessages: accountAdded,
                mediaFilesTotal: discoveredFiles,
                mediaFilesCopied: 0,
                speedBps: 0,
                etaMs: 0,
              });
            },
            onProgress: ({
              copiedFiles,
              totalFiles,
              copiedBytes,
              totalBytes,
              speedBps,
              etaMs,
            }) => {
              const byteRatio =
                totalBytes > 0
                  ? Math.min(1, copiedBytes / totalBytes)
                  : totalFiles > 0
                  ? Math.min(1, copiedFiles / totalFiles)
                  : 1;
              const proc = indexPhaseEnd + byteRatio * (0.96 - indexPhaseEnd);
              opts.onProgress?.({
                wxid: destWxid,
                phase: "media",
                proc,
                msg: `微备份迁移：正在整理媒体文件 (${copiedFiles.toLocaleString()} / ${totalFiles.toLocaleString()})`,
                sessionsTotal: sessionsCountActual,
                sessionsDone: sessionsCountActual,
                messagesTotal: Math.max(totalMessagesEstimate, messagesProcessed),
                messagesProcessed,
                addedMessages: accountAdded,
                mediaFilesTotal: totalFiles,
                mediaFilesCopied: copiedFiles,
                speedBps,
                etaMs,
              });
            },
          }
        );
      }
      store.setKV(`media_root:${destWxid}`, effectiveMediaRoot);
      store.setKV(`wxbackup_media_mode:${destWxid}`, mediaMode);
      recordImportedWxBackupSource(store, {
        sourceDir: target.account_dir,
        xbPath: target.xb_path,
        wxid: destWxid,
        rawWxid: target.wxid,
        mediaMode,
        targetMediaRoot: effectiveMediaRoot,
      });

      appLogStore.info("backup", `微备份迁移 [${destWxid}] 正在写入归档元数据与检查点`);
      opts.onProgress?.({
        wxid: destWxid,
        phase: "finalizing",
        proc: 0.98,
        msg: "微备份迁移：正在写入归档元数据与检查点...",
        sessionsTotal: sessionsCountActual,
        sessionsDone: sessionsCountActual,
        messagesTotal: Math.max(totalMessagesEstimate, messagesProcessed),
        messagesProcessed,
        addedMessages: accountAdded,
        mediaFilesTotal: mediaCopied,
        mediaFilesCopied: mediaCopied,
        speedBps: 0,
        etaMs: 0,
      });

      const summary = accountDb.getSummary();
      const lastTime =
        summary.last_time || target.last_msg_time || Math.floor(Date.now() / 1000);
      const lastSize = Math.max(summary.last_size, target.estimated_size_bytes);

      accountDb.setMetaEntries({
        account_wxid: destWxid,
        account_nickname: nickname,
        account_alias: alias,
        account_head: head,
        last_time: String(lastTime),
        last_size: String(lastSize),
      });
      accountDb.addBackupHistory({
        id: `wxbackup_${Date.now()}_${destWxid.slice(0, 8)}`,
        time: Math.floor(Date.now() / 1000),
        mode: "full",
        session_ids: ingested.xbSessionIds,
        session_count: summary.sessions_count,
        message_count: summary.messages_count,
        added_messages: accountAdded,
        size_bytes: lastSize,
        media_types: ["text", "image", "video", "voice", "file"],
        status: "completed",
      });
      accountDb.syncWatermarksFromStoredSessions();
      accountDb.checkpointWal("PASSIVE");

      store.updateAccountBackupStats(destWxid, lastTime, lastSize);

      totalAddedMessages += accountAdded;
      totalMediaCopied += mediaCopied;
      importedAccounts.push({
        wxid: destWxid,
        nickname,
        ...(alias ? { alias } : {}),
        sessions_count: summary.sessions_count,
        messages_count: summary.messages_count,
        added_messages: accountAdded,
        media_files_copied: mediaCopied,
        media_mode: mediaMode,
        media_root_dir: effectiveMediaRoot,
      });
    } finally {
      close();
    }
  }

  mediaServer.setExtraStorageDirs(store.getAllConfiguredStorageDirs());
  invalidateStorageTempCache(cfg, store);

  return {
    folder_path: resolvedFolderPath,
    media_mode: mediaMode,
    accounts: importedAccounts,
    total_added_messages: totalAddedMessages,
    total_media_files_copied: totalMediaCopied,
  };
}
