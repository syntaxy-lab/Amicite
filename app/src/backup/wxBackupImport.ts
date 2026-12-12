import path from "node:path";
import type { AppConfig } from "../config.js";
import { CONTACT_TYPE } from "../constants.js";
import type { UpsertSessionInput } from "../db/accountDb.js";
import {
  formatSessionDisplayName,
  isDefinitePersonalWxid,
  isGroupWxid,
  normalizeSessionClassification,
} from "../db/helpers.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { StoredGroupMember, StoredMessage } from "../db/types.js";
import type { MediaServer } from "../media/mediaServer.js";
import {
  copyWxBackupAccountMedia,
  throwIfImportAborted,
  yieldToEventLoop,
} from "./wxBackupMediaCopy.js";
import { buildXbEmojiMd5Map, parseWxBackupChatRow } from "./wxBackupRowParser.js";
import {
  ensureWxBackupAccountShell,
  openWxBackupDbReadOnly,
  prepareWxBackupTargets,
  resolveWxBackupTargetWxid,
  scanWxBackupFolder,
} from "./wxBackupScanner.js";
import {
  BATCH_CHUNK_SIZE,
  decodeWxBackupHex,
  normalizeWxBackupMediaUrl,
  normalizeWxBackupTimestamp,
  sqliteCursorValue,
  toSafeNumber,
  type WxBackupFriendRecord,
  type WxBackupGroupMemberRecord,
  type WxBackupImportAccountResult,
  type WxBackupImportProgress,
  type WxBackupImportResult,
  type WxBackupRawChatRow,
  type WxBackupScanAccount,
  type WxBackupScanResult,
} from "./wxBackupTypes.js";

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
    const msgPhaseEnd = mediaMode === "copy" ? 0.55 : 0.95;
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
    });
    await yieldToEventLoop();

    const { db: xbDb, close } = openWxBackupDbReadOnly(target.xb_path);
    try {
      const tableRows = xbDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tables = new Set(tableRows.map((r) => r.name));

      // 1. Load friends
      const friendsMap = new Map<string, WxBackupFriendRecord>();
      if (tables.has("wx_friend")) {
        const friendRows = xbDb
          .prepare(`
            SELECT friend_id, nickname, small_head, remark, contact_type, alias,
                   country, provice, city, sex, status
            FROM wx_friend
          `)
          .all() as unknown as WxBackupFriendRecord[];
        for (const f of friendRows) {
          if (!f.friend_id) continue;
          friendsMap.set(f.friend_id, {
            ...f,
            contact_type: toSafeNumber(f.contact_type),
            sex: toSafeNumber(f.sex),
            status: toSafeNumber(f.status),
          });
        }
      }

      // 2. Load groups & group members
      const groupsMap = new Map<
        string,
        {
          groupid: string;
          nickName: string;
          remark: string;
          memberCount: number;
          smallHeadImgUrl: string;
          chatroomStatus: number;
          chatRoomOwner: string;
        }
      >();
      if (tables.has("wx_group")) {
        const gRows = xbDb
          .prepare(`
            SELECT groupid, nickName, remark, memberCount, smallHeadImgUrl, chatroomStatus, chatRoomOwner
            FROM wx_group
          `)
          .all() as Array<{
          groupid: string;
          nickName: string;
          remark: string;
          memberCount: number | bigint;
          smallHeadImgUrl: string;
          chatroomStatus: number | bigint;
          chatRoomOwner: string;
        }>;
        for (const g of gRows) {
          if (g.groupid) {
            groupsMap.set(g.groupid, {
              ...g,
              memberCount: toSafeNumber(g.memberCount),
              chatroomStatus: toSafeNumber(g.chatroomStatus),
            });
          }
        }
      }

      const groupMembersMap = new Map<string, Map<string, WxBackupGroupMemberRecord>>();
      if (tables.has("wx_group_member")) {
        const gmRows = xbDb
          .prepare(`
            SELECT groupid, member, nickname, displayName, smallHeadImgUrl, status, chatroomMemberFlag
            FROM wx_group_member
          `)
          .all() as unknown as WxBackupGroupMemberRecord[];
        for (const gm of gmRows) {
          if (!gm.groupid || !gm.member) continue;
          let byMember = groupMembersMap.get(gm.groupid);
          if (!byMember) {
            byMember = new Map<string, WxBackupGroupMemberRecord>();
            groupMembersMap.set(gm.groupid, byMember);
          }
          byMember.set(gm.member, {
            ...gm,
            status: toSafeNumber(gm.status),
            chatroomMemberFlag: toSafeNumber(gm.chatroomMemberFlag),
          });
        }
      }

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
      const sessionInputs: UpsertSessionInput[] = [];

      for (const sr of sessionRows) {
        const sessWxid = sr.session.trim();
        if (!sessWxid) continue;
        const grp = groupsMap.get(sessWxid);
        const fr = friendsMap.get(sessWxid);
        const gmMap = groupMembersMap.get(sessWxid);
        const hasGroupMeta = Boolean(grp) || Boolean(gmMap && gmMap.size > 0);
        const classified = normalizeSessionClassification({
          wxid: sessWxid,
          isgroup: !isDefinitePersonalWxid(sessWxid) && (isGroupWxid(sessWxid) || hasGroupMeta),
          contact_type: grp
            ? grp.chatroomStatus === 1
              ? CONTACT_TYPE.QUIT_GROUP
              : CONTACT_TYPE.GROUP
            : fr?.contact_type,
          isquit: Boolean(grp?.chatroomStatus === 1),
          alias: fr?.alias,
          gender: fr?.sex || 0,
          hasGroupMeta,
        });
        const isgroup = classified.isgroup;

        const displayNick = formatSessionDisplayName({
          talker: sessWxid,
          rawNick: isgroup ? grp?.nickName : fr?.nickname,
          matchedNickname: fr?.nickname,
          matchedRemark: isgroup ? grp?.remark : fr?.remark,
          matchedWxid: sessWxid,
          isgroup,
        });

        const members: StoredGroupMember[] | undefined =
          isgroup && gmMap
            ? [...gmMap.values()].map((gm) => ({
              wxid: gm.member,
              nickname: gm.nickname || gm.member,
              display_name: gm.displayName || undefined,
              head:
                normalizeWxBackupMediaUrl(gm.smallHeadImgUrl, target.wxid) ||
                gm.smallHeadImgUrl ||
                undefined,
              role: grp?.chatRoomOwner && grp.chatRoomOwner === gm.member ? "owner" : "member",
            }))
          : undefined;

        const rawHead = isgroup ? grp?.smallHeadImgUrl : fr?.small_head;
        const smallHead = normalizeWxBackupMediaUrl(rawHead, target.wxid) || (rawHead || "").trim();
        const region = [fr?.country, fr?.provice, fr?.city].filter(Boolean).join(" ").trim();

        sessionInputs.push({
          wxid: sessWxid,
          nickname: displayNick,
          remark: (isgroup ? grp?.remark : fr?.remark) || undefined,
          small_head: smallHead || undefined,
          alias: fr?.alias || undefined,
          contact_type: classified.contact_type,
          isgroup,
          isquit: classified.isquit,
          gender: fr?.sex || 0,
          region: region || undefined,
          gateway_member_count: isgroup ? grp?.memberCount || members?.length || 0 : 2,
          members,
        });
      }

      const knownSessionIds = new Set(sessionInputs.map((s) => s.wxid));
      for (const fr of friendsMap.values()) {
        if (fr.friend_id === target.wxid) continue;
        if (knownSessionIds.has(fr.friend_id)) continue;
        knownSessionIds.add(fr.friend_id);
        const grp = groupsMap.get(fr.friend_id);
        const gmMap = groupMembersMap.get(fr.friend_id);
        const hasGroupMeta = Boolean(grp) || Boolean(gmMap && gmMap.size > 0);
        const classified = normalizeSessionClassification({
          wxid: fr.friend_id,
          isgroup:
            !isDefinitePersonalWxid(fr.friend_id) &&
            (isGroupWxid(fr.friend_id) || hasGroupMeta),
          contact_type: grp
            ? grp.chatroomStatus === 1
              ? CONTACT_TYPE.QUIT_GROUP
              : CONTACT_TYPE.GROUP
            : fr.contact_type,
          isquit: Boolean(grp?.chatroomStatus === 1),
          alias: fr.alias,
          gender: fr.sex || 0,
          hasGroupMeta,
        });
        const isgroup = classified.isgroup;
        const region = [fr.country, fr.provice, fr.city].filter(Boolean).join(" ").trim();
        const rawHead = isgroup ? grp?.smallHeadImgUrl || fr.small_head : fr.small_head;
        sessionInputs.push({
          wxid: fr.friend_id,
          nickname: (isgroup ? grp?.nickName : undefined) || fr.nickname || fr.friend_id,
          remark: ((isgroup ? grp?.remark : undefined) || fr.remark) || undefined,
          small_head:
            normalizeWxBackupMediaUrl(rawHead, target.wxid) || rawHead || undefined,
          alias: fr.alias || undefined,
          contact_type: classified.contact_type,
          isgroup,
          isquit: classified.isquit,
          gender: fr.sex || 0,
          region: region || undefined,
          gateway_member_count: isgroup ? grp?.memberCount || gmMap?.size || 0 : 2,
        });
      }

      if (sessionInputs.length > 0) {
        accountDb.upsertSessions(sessionInputs);
      }

      for (const [sessWxid, gmMap] of groupMembersMap.entries()) {
        if (isDefinitePersonalWxid(sessWxid)) continue;
        const grp = groupsMap.get(sessWxid);
        const members: StoredGroupMember[] = [...gmMap.values()].map((gm) => ({
          wxid: gm.member,
          nickname: gm.nickname || gm.member,
          display_name: gm.displayName || undefined,
          head:
            normalizeWxBackupMediaUrl(gm.smallHeadImgUrl, target.wxid) ||
            gm.smallHeadImgUrl ||
            undefined,
          role: grp?.chatRoomOwner && grp.chatRoomOwner === gm.member ? "owner" : "member",
        }));
        accountDb.upsertGroupMembers(sessWxid, members);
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
            ? `微备份迁移：正在解析消息与重建全文索引 (0 / ${totalMessagesEstimate.toLocaleString()} 条)`
            : "微备份迁移：正在解析消息与重建全文索引...",
        sessionsTotal: sessionsCountActual,
        sessionsDone: sessionsCountActual,
        messagesTotal: totalMessagesEstimate,
        messagesProcessed: 0,
        addedMessages: 0,
        mediaFilesTotal: 0,
        mediaFilesCopied: 0,
        speedBps: 0,
      });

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
          let list = bySession.get(sessWxid);
          if (!list) {
            list = [];
            bySession.set(sessWxid, list);
          }
          list.push(parsed);
        }

        for (const [sessWxid, batch] of bySession.entries()) {
          accountAdded += accountDb.upsertMessagesBatch(destWxid, sessWxid, batch, {
            repairMediaAndMeta: true,
          });
        }
        messagesProcessed += rows.length;

        const now = Date.now();
        if (now - lastMsgProgressAt >= 250 || rows.length < BATCH_CHUNK_SIZE) {
          lastMsgProgressAt = now;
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
                ? `微备份迁移：正在解析消息与重建全文索引 (${Math.min(messagesProcessed, totalMessagesEstimate).toLocaleString()} / ${totalMessagesEstimate.toLocaleString()} 条)`
                : `微备份迁移：正在解析消息与重建全文索引 (${messagesProcessed.toLocaleString()} 条)`,
            sessionsTotal: sessionsCountActual,
            sessionsDone: sessionsCountActual,
            messagesTotal: Math.max(totalMessagesEstimate, messagesProcessed),
            messagesProcessed,
            addedMessages: accountAdded,
            mediaFilesTotal: 0,
            mediaFilesCopied: 0,
            speedBps: 0,
          });
        }

        if (rows.length === BATCH_CHUNK_SIZE) {
          await yieldToEventLoop();
        }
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
        opts.onProgress?.({
          wxid: destWxid,
          phase: "media",
          proc: msgPhaseEnd,
          msg: "微备份迁移：正在扫描离线媒体文件...",
          sessionsTotal: sessionsCountActual,
          sessionsDone: sessionsCountActual,
          messagesTotal: Math.max(totalMessagesEstimate, messagesProcessed),
          messagesProcessed,
          addedMessages: accountAdded,
          mediaFilesTotal: 0,
          mediaFilesCopied: 0,
          speedBps: 0,
        });
        mediaCopied = await copyWxBackupAccountMedia(
          target.account_dir,
          target.wxid,
          effectiveMediaRoot,
          {
            signal: opts.signal,
            onProgress: ({ copiedFiles, totalFiles, copiedBytes, totalBytes, speedBps }) => {
              const byteRatio =
                totalBytes > 0
                  ? Math.min(1, copiedBytes / totalBytes)
                  : totalFiles > 0
                  ? Math.min(1, copiedFiles / totalFiles)
                  : 1;
              const proc = msgPhaseEnd + byteRatio * (0.96 - msgPhaseEnd);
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
              });
            },
          }
        );
      }
      store.setKV(`media_root:${destWxid}`, effectiveMediaRoot);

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

  return {
    folder_path: resolvedFolderPath,
    media_mode: mediaMode,
    accounts: importedAccounts,
    total_added_messages: totalAddedMessages,
    total_media_files_copied: totalMediaCopied,
  };
}
