import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../core/config.js";
import { appLogStore } from "../core/logger.js";
import { estimateMessageSize } from "../db/helpers.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { StoredMessage } from "../db/types.js";
import {
  buildIosSessionInputs,
  loadIosBackupAccountBundles,
  normalizeIosChatRow,
  type IosMediaRef,
  type IosRawChatRow,
} from "../xb-parser/iosBackupParser.js";
import { throwIfImportAborted, yieldToEventLoop } from "../xb-parser/xbMediaCopy.js";
import {
  openWxBackupDbReadOnly,
  resolveWxBackupTargetWxid,
} from "../xb-parser/xbScanner.js";
import {
  BATCH_CHUNK_SIZE,
  type WxBackupImportAccountResult,
  type WxBackupImportProgress,
  type WxBackupScanAccount,
} from "../xb-parser/xbTypes.js";
import { importBudget } from "./importLimits.js";

const HEX32_RE = /^[0-9a-f]{32}$/i;

export async function importIosBackupAccount(opts: {
  cfg: AppConfig;
  store: SqliteStore;
  target: WxBackupScanAccount;
  mediaMode: "copy" | "reference";
  signal?: AbortSignal;
  onProgress?: (progress: WxBackupImportProgress) => void;
}): Promise<WxBackupImportAccountResult> {
  const { cfg, store, target, mediaMode, signal, onProgress } = opts;
  throwIfImportAborted(signal);

  const bundles = loadIosBackupAccountBundles(
    target.xb_path,
    openWxBackupDbReadOnly,
    target.ios_account_hash
  );
  const bundle =
    bundles.find((b) => b.accountHash === target.ios_account_hash) ??
    bundles.find((b) => b.wxid === target.wxid) ??
    bundles[0];
  if (!bundle) {
    throw new Error(`未能在 iPhone 本地备份中找到账号 ${target.wxid} 的微信数据库`);
  }

  let destWxid = resolveWxBackupTargetWxid(store, bundle.wxid, bundle.alias);
  const nickname = (bundle.nickname || target.nickname || destWxid).trim();
  const alias = (bundle.alias || target.alias || "").trim();
  const head = (bundle.head || target.head || "").trim();

  const totalMessagesEstimate = Math.max(target.messages_count || 0, 0);
  const totalSessionsEstimate = Math.max(target.sessions_count || 0, 0);
  const msgPhaseEnd = 0.55;
  const indexPhaseEnd = 0.72;

  onProgress?.({
    wxid: destWxid,
    phase: "preparing",
    proc: 0.02,
    msg: "iPhone 本地备份导入：正在解析通讯录与会话表...",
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

  const dbDir = path.dirname(store.getAccountDbPath(destWxid));
  await fs.promises.mkdir(dbDir, { recursive: true });
  await importBudget(dbDir, Math.max(target.estimated_size_bytes, 16 * 1024 * 1024));

  if (destWxid !== bundle.wxid) {
    store.linkAccountAlias(bundle.wxid, destWxid, alias);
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

  // First pass: resolve talkerMd5 -> sessWxid across all message_*.sqlite shards
  const discoveredTalkers = new Map<string, { isGroup: boolean }>();
  const talkerByMd5 = new Map<string, string>(bundle.wxidByMd5);

  for (const msgDbPath of bundle.messageDbPaths) {
    throwIfImportAborted(signal);
    const { db: msgSql, close } = openWxBackupDbReadOnly(msgDbPath);
    try {
      const tables = msgSql
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'Chat_%'")
        .all() as Array<{ name?: string }>;
      for (const t of tables) {
        const tblName = (t.name || "").trim();
        const md5Part = tblName.slice(5).toLowerCase();
        if (!HEX32_RE.test(md5Part)) continue;
        let sessWxid = talkerByMd5.get(md5Part) || "";
        let inferredGroup = sessWxid.endsWith("@chatroom") || sessWxid.endsWith("@im.chatroom");

        if (!sessWxid) {
          const safeTbl = `"${tblName.replace(/"/g, '""')}"`;
          const sample = msgSql
            .prepare(`SELECT Message, Des FROM ${safeTbl} WHERE Des = 1 AND Message LIKE '%:\n%' LIMIT 1`)
            .get() as { Message?: string } | undefined;
          if (sample?.Message) {
            inferredGroup = true;
          }
          sessWxid = `ios_chat_${md5Part.slice(0, 16)}`;
          talkerByMd5.set(md5Part, sessWxid);
        }
        discoveredTalkers.set(sessWxid, { isGroup: inferredGroup });
      }
    } finally {
      close();
    }
  }

  const sessionInputs = buildIosSessionInputs(bundle, discoveredTalkers);
  for (let i = 0; i < sessionInputs.length; i += 250) {
    throwIfImportAborted(signal);
    if (i > 0) await yieldToEventLoop();
    accountDb.upsertSessions(sessionInputs.slice(i, i + 250));
  }

  const mediaQueue = new Map<string, IosMediaRef>();
  const touchedSessions = new Set<string>();
  let processedMessages = 0;
  let processedBytes = 0;
  let addedMessages = 0;
  const msgPhaseStartAt = Date.now();
  let lastProgressAt = 0;

  accountDb.beginBulkIngest();
  try {
    for (const msgDbPath of bundle.messageDbPaths) {
      throwIfImportAborted(signal);
      const { db: msgSql, close } = openWxBackupDbReadOnly(msgDbPath);
      try {
        const tables = msgSql
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'Chat_%'")
          .all() as Array<{ name?: string }>;

        for (const t of tables) {
          throwIfImportAborted(signal);
          const tblName = (t.name || "").trim();
          const talkerMd5 = tblName.slice(5).toLowerCase();
          if (!HEX32_RE.test(talkerMd5)) continue;
          const sessWxid = talkerByMd5.get(talkerMd5) || `ios_chat_${talkerMd5.slice(0, 16)}`;
          const isGroup = Boolean(
            bundle.contactsByWxid.get(sessWxid)?.isGroup ||
              discoveredTalkers.get(sessWxid)?.isGroup ||
              sessWxid.endsWith("@chatroom")
          );
          const safeTbl = `"${tblName.replace(/"/g, '""')}"`;

          const selectFirst = msgSql.prepare(
            `SELECT rowid AS _rid, MesLocalID, MesSvrID, CreateTime, Message, Type, Des
             FROM ${safeTbl}
             ORDER BY rowid ASC
             LIMIT ?`
          );
          const selectNext = msgSql.prepare(
            `SELECT rowid AS _rid, MesLocalID, MesSvrID, CreateTime, Message, Type, Des
             FROM ${safeTbl}
             WHERE rowid > ?
             ORDER BY rowid ASC
             LIMIT ?`
          );

          let cursorRid: bigint | number | null = null;
          while (true) {
            throwIfImportAborted(signal);
            const rows = (
              cursorRid === null
                ? selectFirst.all(BATCH_CHUNK_SIZE)
                : selectNext.all(cursorRid, BATCH_CHUNK_SIZE)
            ) as unknown as Array<IosRawChatRow & { _rid: bigint | number }>;
            if (rows.length === 0) break;

            const normalizedBatch: StoredMessage[] = [];
            for (const row of rows) {
              cursorRid = row._rid;
              const parsed = normalizeIosChatRow({
                row,
                sessWxid,
                talkerMd5,
                isGroup,
                canonicalWxid: destWxid,
                selfNickname: nickname,
                selfHead: head,
                contactsByWxid: bundle.contactsByWxid,
                mediaByTalkerAndKey: bundle.mediaByTalkerAndKey,
                mediaQueue,
              });
              processedBytes += estimateMessageSize(parsed);
              normalizedBatch.push(parsed);
            }

            if (normalizedBatch.length > 0) {
              touchedSessions.add(sessWxid);
              const added = accountDb.upsertMessagesBatch(destWxid, sessWxid, normalizedBatch, {
                repairMediaAndMeta: true,
              });
              addedMessages += added;
            }
            processedMessages += rows.length;

            const now = Date.now();
            if (now - lastProgressAt >= 250 || processedMessages >= totalMessagesEstimate) {
              lastProgressAt = now;
              const elapsedMs = Math.max(1, now - msgPhaseStartAt);
              const msgsPerSec = Math.round((processedMessages * 1000) / elapsedMs);
              const speedBps = Math.round((processedBytes * 1000) / elapsedMs);
              const effectiveTotal = Math.max(totalMessagesEstimate, processedMessages);
              const ratio = effectiveTotal > 0 ? Math.min(1, processedMessages / effectiveTotal) : 0.5;
              onProgress?.({
                wxid: destWxid,
                phase: "messages",
                proc: 0.05 + ratio * (msgPhaseEnd - 0.05),
                msg: `iPhone 本地备份导入：正在写入消息 (${processedMessages.toLocaleString()} / ${effectiveTotal.toLocaleString()} 条 · ${msgsPerSec.toLocaleString()} 条/秒)`,
                sessionsTotal: Math.max(totalSessionsEstimate, touchedSessions.size),
                sessionsDone: touchedSessions.size,
                messagesTotal: effectiveTotal,
                messagesProcessed: processedMessages,
                addedMessages,
                mediaFilesTotal: mediaQueue.size,
                mediaFilesCopied: 0,
                speedBps,
                etaMs: 0,
              });
            }

            if (rows.length === BATCH_CHUNK_SIZE) {
              await yieldToEventLoop();
            }
          }
        }
      } finally {
        close();
      }
    }

    const pendingFts = Math.max(
      0,
      accountDb.getMaxMessageRowid() - accountDb.getBulkFtsFlushedUpToRowid()
    );
    if (pendingFts > 0) {
      onProgress?.({
        wxid: destWxid,
        phase: "indexing",
        proc: msgPhaseEnd,
        msg: `iPhone 本地备份导入：正在构建全文索引 (0 / ${pendingFts.toLocaleString()} 条)`,
        sessionsTotal: Math.max(totalSessionsEstimate, touchedSessions.size),
        sessionsDone: touchedSessions.size,
        messagesTotal: Math.max(totalMessagesEstimate, processedMessages),
        messagesProcessed: processedMessages,
        addedMessages,
        mediaFilesTotal: mediaQueue.size,
        mediaFilesCopied: 0,
        speedBps: 0,
        etaMs: 0,
      });
      await accountDb.flushBulkFtsChunked({
        chunkSize: 2000,
        signal,
        onProgress: ({ processedRows, totalRows }) => {
          const ratio = totalRows > 0 ? Math.min(1, processedRows / totalRows) : 1;
          onProgress?.({
            wxid: destWxid,
            phase: "indexing",
            proc: msgPhaseEnd + ratio * (indexPhaseEnd - msgPhaseEnd),
            msg: `iPhone 本地备份导入：正在构建全文索引 (${processedRows.toLocaleString()} / ${totalRows.toLocaleString()} 条)`,
            sessionsTotal: Math.max(totalSessionsEstimate, touchedSessions.size),
            sessionsDone: touchedSessions.size,
            messagesTotal: Math.max(totalMessagesEstimate, processedMessages),
            messagesProcessed: processedMessages,
            addedMessages,
            mediaFilesTotal: mediaQueue.size,
            mediaFilesCopied: 0,
            speedBps: 0,
            etaMs: 0,
          });
        },
      });
    }
  } finally {
    try {
      if (accountDb.getMaxMessageRowid() > accountDb.getBulkFtsFlushedUpToRowid()) {
        await accountDb.flushBulkFtsChunked({ chunkSize: 2000 });
      }
    } finally {
      accountDb.endBulkIngest();
    }
    const touched = [...touchedSessions];
    for (let i = 0; i < touched.length; i += 250) {
      if (i > 0) await yieldToEventLoop();
      const slice = touched.slice(i, i + 250);
      for (const id of slice) accountDb.syncGatewayTotalToStoredCount(id);
      accountDb.syncWatermarksFromStoredSessions(slice);
    }
  }

  accountDb.reconcileSessionTypes();

  // Extract referenced hashed iOS backup media files into Amicite storage root
  // (`copy` copies bytes; `reference` creates hardlinks when on same volume and falls back to copy)
  const targetStorageDir = path.resolve(store.getAccountStorageDir(destWxid) || cfg.dataDir);
  let mediaCopied = 0;
  const mediaItems = [...mediaQueue.values()];
  if (mediaItems.length > 0) {
    const mediaStart = Date.now();
    let copiedBytes = 0;
    for (let i = 0; i < mediaItems.length; i += 1) {
      throwIfImportAborted(signal);
      const item = mediaItems[i]!;
      const destAbs = path.join(targetStorageDir, item.destRelPath);
      try {
        if (!fs.existsSync(destAbs)) {
          await fs.promises.mkdir(path.dirname(destAbs), { recursive: true });
          if (mediaMode === "reference") {
            try {
              await fs.promises.link(item.srcAbsPath, destAbs);
            } catch {
              await fs.promises.copyFile(item.srcAbsPath, destAbs);
            }
          } else {
            await fs.promises.copyFile(item.srcAbsPath, destAbs);
          }
        }
        const st = await fs.promises.stat(destAbs);
        copiedBytes += st.size;
        mediaCopied += 1;
      } catch {
        // skip unreadable individual media file
      }
      if (i % 40 === 0 || i === mediaItems.length - 1) {
        const elapsedMs = Math.max(1, Date.now() - mediaStart);
        const speedBps = Math.round((copiedBytes * 1000) / elapsedMs);
        const ratio = (i + 1) / mediaItems.length;
        onProgress?.({
          wxid: destWxid,
          phase: "media",
          proc: indexPhaseEnd + ratio * (0.97 - indexPhaseEnd),
          msg: `iPhone 本地备份导入：正在提取聊天图片/语音/视频 (${(i + 1).toLocaleString()} / ${mediaItems.length.toLocaleString()})`,
          sessionsTotal: Math.max(totalSessionsEstimate, touchedSessions.size),
          sessionsDone: touchedSessions.size,
          messagesTotal: Math.max(totalMessagesEstimate, processedMessages),
          messagesProcessed: processedMessages,
          addedMessages,
          mediaFilesTotal: mediaItems.length,
          mediaFilesCopied: mediaCopied,
          speedBps,
          etaMs: 0,
        });
        await yieldToEventLoop();
      }
    }
  }

  store.setKV(`media_root:${destWxid}`, targetStorageDir);
  store.setKV(`wxbackup_media_mode:${destWxid}`, mediaMode);

  const summary = accountDb.getSummary();
  const lastTime = summary.last_time || target.last_msg_time || Math.floor(Date.now() / 1000);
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
    id: `iosbackup_${Date.now()}_${destWxid.slice(0, 8)}`,
    time: Math.floor(Date.now() / 1000),
    mode: "full",
    session_ids: [...touchedSessions],
    session_count: summary.sessions_count,
    message_count: summary.messages_count,
    added_messages: addedMessages,
    size_bytes: lastSize,
    media_types: ["text", "image", "video", "voice", "file"],
    status: "completed",
  });
  accountDb.syncWatermarksFromStoredSessions();
  accountDb.checkpointWal("PASSIVE");
  store.updateAccountBackupStats(destWxid, lastTime, lastSize);

  appLogStore.info(
    "backup",
    `iPhone 本地备份免密钥导入完成 [${destWxid}]：${summary.sessions_count} 个会话，新增 ${addedMessages} 条消息，提取 ${mediaCopied} 个媒体文件`
  );

  return {
    wxid: destWxid,
    nickname,
    ...(alias ? { alias } : {}),
    sessions_count: summary.sessions_count,
    messages_count: summary.messages_count,
    added_messages: addedMessages,
    media_files_copied: mediaCopied,
    media_mode: mediaMode,
    media_root_dir: targetStorageDir,
  };
}
