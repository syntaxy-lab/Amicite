import path from "node:path";
import type { AppConfig } from "../core/config.js";
import { appLogStore } from "../core/logger.js";
import {
  estimateMessageSize,
  isDefinitePersonalWxid,
} from "../db/helpers.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { StoredMessage } from "../db/types.js";
import type { MediaServer } from "../media/mediaServer.js";
import {
  invalidateStorageTempCache,
  recordImportedWxBackupSource,
} from "../sync/storageCacheRelief.js";
import {
  copyWxBackupAccountMedia,
  throwIfImportAborted,
  yieldToEventLoop,
} from "../xb-parser/xbMediaCopy.js";
import {
  buildXbGroupMemberList,
  buildXbSessionInputs,
  loadXbContactsAndGroups,
} from "../xb-parser/xbMetadataLoader.js";
import { buildXbEmojiMd5Map, parseWxBackupChatRow } from "../xb-parser/xbRowParser.js";
import {
  ensureWxBackupAccountShell,
  openWxBackupDbReadOnly,
  prepareWxBackupTargets,
  resolveWxBackupTargetWxid,
  scanWxBackupFolder,
} from "../xb-parser/xbScanner.js";
import {
  BATCH_CHUNK_SIZE,
  decodeWxBackupHex,
  normalizeWxBackupMediaUrl,
  normalizeWxBackupTimestamp,
  sqliteCursorValue,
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
  decodeWxBackupHex,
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
 * 执行微备份目录离线迁移：识别账号、写入通讯录/群成员/全量消息与 FTS5 索引，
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
      // 1 & 2. Load friends, groups & group members via shared xbMetadataLoader
      const { friendsMap, groupsMap, groupMembersMap } = loadXbContactsAndGroups(xbDb);

      // 3. Upsert account profile in meta.db & open account DB
      const selfFriend = friendsMap.get(target.wxid);
      const nickname = (selfFriend?.nickname || target.nickname || target.wxid).trim();
      const alias = (selfFriend?.alias || target.alias || "").trim();
      const head =
        normalizeWxBackupMediaUrl(selfFriend?.small_head, target.wxid) ||
        (selfFriend?.small_head || target.head || "").trim();

      destWxid = resolveWxBackupTargetWxid(store, target.wxid, alias);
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
      accountDb.setMetaEntries({
        account_wxid: destWxid,
        account_nickname: nickname,
        account_alias: alias,
        account_head: head,
      });

      // 4. Discover all distinct chat sessions and upsert sessions + group members
      const sessionRows = xbDb
        .prepare("SELECT DISTINCT session FROM wx_chat WHERE session != ''")
        .all() as Array<{ session: string }>;
      const sessionInputs = buildXbSessionInputs({
        distinctChatSessions: sessionRows.map((r) => r.session),
        targetWxid: target.wxid,
        friendsMap,
        groupsMap,
        groupMembersMap,
        includeDirectoryOnlyFriends: true,
      });

      if (sessionInputs.length > 0) {
        accountDb.upsertSessions(sessionInputs);
      }

      for (const [sessWxid, gmMap] of groupMembersMap.entries()) {
        if (isDefinitePersonalWxid(sessWxid)) continue;
        const grp = groupsMap.get(sessWxid);
        accountDb.upsertGroupMembers(sessWxid, buildXbGroupMemberList(gmMap, grp, target.wxid));
      }

      const emojiMd5CdnMap = buildXbEmojiMd5Map(xbDb, target.wxid);

      // 5. Stream wx_chat in bounded chunks ordered by rowid (BigInt-safe for 64-bit IDs)
      let lastRowid: bigint | number | null = null;
      let accountAdded = 0;
      let messagesProcessed = 0;
      let lastMsgProgressAt = 0;
      const sessionsCountActual = Math.max(totalSessionsEstimate, sessionInputs.length);
      const chatColumns = `
        rowid AS _cursor_rowid, id, session, speak, msg_type, content, xml, type, status, create_time,
        msg_source, push_content, new_msgid, msg_seq, mutable_media_id_list, ex
      `;
      const selectFirstChunk = xbDb.prepare(`
        SELECT ${chatColumns}
        FROM wx_chat
        ORDER BY rowid ASC
        LIMIT ?
      `);
      const selectNextChunk = xbDb.prepare(`
        SELECT ${chatColumns}
        FROM wx_chat
        WHERE rowid > ?
        ORDER BY rowid ASC
        LIMIT ?
      `);

      opts.onProgress?.({
        wxid: destWxid,
        phase: "messages",
        proc: 0.05,
        msg:
          totalMessagesEstimate > 0
            ? `微备份迁移：正在写入消息数据 (0 / ${totalMessagesEstimate.toLocaleString()} 条)`
            : "微备份迁移：正在写入消息数据...",
        sessionsTotal: sessionsCountActual,
        sessionsDone: sessionsCountActual,
        messagesTotal: totalMessagesEstimate,
        messagesProcessed: 0,
        addedMessages: 0,
        mediaFilesTotal: 0,
        mediaFilesCopied: 0,
        speedBps: 0,
        etaMs: 0,
      });

      const msgPhaseStartAt = Date.now();
      let processedBytes = 0;

      accountDb.beginBulkIngest();
      try {
        while (true) {
          throwIfImportAborted(opts.signal);
          const rows = (
            lastRowid === null
              ? selectFirstChunk.all(BATCH_CHUNK_SIZE)
              : selectNextChunk.all(lastRowid, BATCH_CHUNK_SIZE)
          ) as unknown as Array<
            WxBackupRawChatRow & { _cursor_rowid: bigint | number | string }
          >;
          if (rows.length === 0) break;

          const bySession = new Map<string, StoredMessage[]>();
          for (const r of rows) {
            const cursor = sqliteCursorValue(r._cursor_rowid);
            if (cursor !== null) {
              lastRowid = cursor;
            }
            const sessWxid = (r.session || "").trim();
            if (!sessWxid) continue;
            const rowForParse: WxBackupRawChatRow =
              r.id === null || r.id === undefined ? { ...r, id: r._cursor_rowid } : r;
            const parsed = parseWxBackupChatRow(
              rowForParse,
              destWxid,
              friendsMap,
              groupMembersMap,
              target.wxid,
              emojiMd5CdnMap
            );
            processedBytes += estimateMessageSize(parsed);
            let list = bySession.get(sessWxid);
            if (!list) {
              list = [];
              bySession.set(sessWxid, list);
            }
            list.push(parsed);
          }

          accountAdded += accountDb.upsertMessagesMultiSessionBatch(destWxid, bySession, {
            repairMediaAndMeta: true,
          });
          messagesProcessed += rows.length;

          const now = Date.now();
          if (now - lastMsgProgressAt >= 250 || rows.length < BATCH_CHUNK_SIZE) {
            lastMsgProgressAt = now;
            const elapsedMs = Math.max(1, now - msgPhaseStartAt);
            const msgsPerSec = Math.round((messagesProcessed * 1000) / elapsedMs);
            const speedBps =
              processedBytes > 0 ? Math.round((processedBytes * 1000) / elapsedMs) : 0;
            const etaMs =
              totalMessagesEstimate > messagesProcessed && messagesProcessed > 0
                ? Math.max(
                    0,
                    Math.round(
                      ((totalMessagesEstimate - messagesProcessed) / messagesProcessed) * elapsedMs
                    )
                  )
                : 0;
            const ratio =
              totalMessagesEstimate > 0
                ? Math.min(1, messagesProcessed / totalMessagesEstimate)
                : 0.5;
            const proc = 0.05 + ratio * (msgPhaseEnd - 0.05);
            opts.onProgress?.({
              wxid: destWxid,
              phase: "messages",
              proc,
              msg:
                totalMessagesEstimate > 0
                  ? `微备份迁移：正在写入消息数据 (${Math.min(messagesProcessed, totalMessagesEstimate).toLocaleString()} / ${totalMessagesEstimate.toLocaleString()} 条 · ${msgsPerSec.toLocaleString()} 条/秒)`
                  : `微备份迁移：正在写入消息数据 (${messagesProcessed.toLocaleString()} 条 · ${msgsPerSec.toLocaleString()} 条/秒)`,
              sessionsTotal: sessionsCountActual,
              sessionsDone: sessionsCountActual,
              messagesTotal: Math.max(totalMessagesEstimate, messagesProcessed),
              messagesProcessed,
              addedMessages: accountAdded,
              mediaFilesTotal: 0,
              mediaFilesCopied: 0,
              speedBps,
              etaMs,
            });
          }

          if (rows.length === BATCH_CHUNK_SIZE) {
            await yieldToEventLoop();
          }
        }

        const pendingFtsRows = Math.max(
          0,
          accountDb.getMaxMessageRowid() - accountDb.getBulkFtsFlushedUpToRowid()
        );
        if (pendingFtsRows > 0) {
          appLogStore.info(
            "backup",
            `微备份迁移 [${destWxid}] 消息写入完成 (${messagesProcessed.toLocaleString()} 条，新增 ${accountAdded.toLocaleString()} 条)，开始分片构建全文索引`
          );
          const indexStartAt = Date.now();
          opts.onProgress?.({
            wxid: destWxid,
            phase: "indexing",
            proc: msgPhaseEnd,
            msg: `微备份迁移：正在构建全文搜索索引 (0 / ${pendingFtsRows.toLocaleString()} 条)`,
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
          await accountDb.flushBulkFtsChunked({
            chunkSize: 15_000,
            signal: opts.signal,
            onProgress: ({ processedRows, totalRows }) => {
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
                sessionsTotal: sessionsCountActual,
                sessionsDone: sessionsCountActual,
                messagesTotal: Math.max(totalMessagesEstimate, messagesProcessed),
                messagesProcessed,
                addedMessages: accountAdded,
                mediaFilesTotal: 0,
                mediaFilesCopied: 0,
                speedBps: 0,
                etaMs,
              });
            },
          });
        }
      } finally {
        accountDb.endBulkIngest();
      }

      // 6. Media files handling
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

      // 7. Finalize metadata, history, and stats
      accountDb.reconcileSessionTypes();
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
        session_ids: sessionRows.map((r) => r.session).filter(Boolean),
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
