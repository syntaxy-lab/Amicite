import { CONTACT_TYPE } from "../shared/constants.js";
import type { AccountRepoContext } from "./accountRepoContext.js";
import { MSG_AFTER_INSERT_TRIGGER_SQL } from "./accountSchema.js";
import {
  buildSearchText,
  classifyMessageCategory,
  estimateMessageSize,
  getBjtParts,
  isDefinitePersonalWxid,
  isGroupWxid,
  isWecomWxid,
  serializeExtraFields,
  withTransaction,
} from "./helpers.js";
import type { StoredGroupMember, StoredMessage } from "./types.js";

/** Upsert group member profiles and synchronize session member_count. */
export function upsertGroupMembersRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  members: Array<StoredGroupMember & { message_count?: number }>
): void {
  if (!sessWxid || members.length === 0 || isDefinitePersonalWxid(sessWxid)) return;
  const stmt = ctx.stmt(`
    INSERT INTO group_members (sess_wxid, wxid, nickname, display_name, head, role, message_count)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sess_wxid, wxid) DO UPDATE SET
      nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE group_members.nickname END,
      display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE group_members.display_name END,
      head = CASE WHEN excluded.head != '' THEN excluded.head ELSE group_members.head END,
      role = excluded.role,
      message_count = CASE WHEN excluded.message_count > group_members.message_count THEN excluded.message_count ELSE group_members.message_count END
  `);
  withTransaction(ctx.db, () => {
    for (const m of members) {
      if (!m.wxid) continue;
      stmt.run(
        sessWxid,
        m.wxid,
        m.nickname ?? "",
        m.display_name ?? "",
        m.head ?? "",
        m.role ?? "member",
        m.message_count ?? 0
      );
    }
    ctx.stmt("UPDATE sessions SET member_count = MAX(member_count, ?) WHERE wxid = ?").run(
      members.length,
      sessWxid
    );
  });
}

/**
 * Recalculate starred_count for a session after bulk star updates.
 */
export function recalculateSessionStarCountRepo(
  ctx: AccountRepoContext,
  sessWxid: string
): void {
  const row = ctx
    .stmt("SELECT COUNT(*) AS cnt FROM messages WHERE sess_wxid = ? AND starred = 1")
    .get(sessWxid) as { cnt: number };
  ctx
    .stmt("UPDATE sessions SET starred_count = ? WHERE wxid = ?")
    .run(Number(row?.cnt ?? 0), sessWxid);
}

/**
 * 批量写入消息（增量去重 + 同步维护 daily_stats 与 sessions 冗余统计）。
 * 对 >= 100 条的大批量在单事务内暂时摘除 trg_msg_ai 并一次整批写入 FTS5，消除逐行 trigram 分段合并开销。
 * 返回实际新增插入条数。
 */
function hasValidLocalOrHttpMediaUrl(url: string): boolean {
  return Boolean(
    url && (url.startsWith("/WeChatFiles/") || /^https?:\/\//i.test(url) || url.startsWith("/api/"))
  );
}

export function upsertMessagesBatchRepo(
  ctx: AccountRepoContext,
  accountWxid: string,
  sessWxid: string,
  messages: StoredMessage[],
  opts: {
    replaceStars?: boolean;
    repairMediaAndMeta?: boolean | "media_only";
    repairGarbledContent?: boolean;
  } = {}
): number {
  if (!sessWxid || messages.length === 0) return 0;
  return upsertMessagesMultiSessionBatchRepo(ctx, accountWxid, [[sessWxid, messages]], opts);
}

/**
 * 跨会话单事务批量写入消息：
 * - 在活跃 bulk scope 内跳过逐批次 FTS5 插入（延迟至分片索引阶段统一刷新），且仅在存在历史短 ID 时执行 legacy 回溯查询；
 * - 对非 bulk scope 的 >=100 条大批次仍保留单事务延迟触发器并一次性补齐 FTS5，消除逐行 trigram 合并开销。
 */
export function upsertMessagesMultiSessionBatchRepo(
  ctx: AccountRepoContext,
  accountWxid: string,
  bySession: Map<string, StoredMessage[]> | Iterable<[string, StoredMessage[]]>,
  opts: {
    replaceStars?: boolean;
    repairMediaAndMeta?: boolean | "media_only";
    repairGarbledContent?: boolean;
  } = {}
): number {
  const sessionEntries: Array<[string, StoredMessage[]]> = [];
  let totalIncoming = 0;
  for (const [sessWxid, msgs] of bySession) {
    if (!sessWxid || msgs.length === 0) continue;
    sessionEntries.push([sessWxid, msgs]);
    totalIncoming += msgs.length;
  }
  if (totalIncoming === 0) return 0;

  const ensureSession = ctx.stmt(`
    INSERT OR IGNORE INTO sessions (wxid, nickname, contact_type, isgroup, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  const insertMsg = ctx.stmt(`
    INSERT OR IGNORE INTO messages (
      sess_wxid, msg_id, msg_type, sub_type, category, create_time,
      ymd, ym, year, hour, weekday, is_sent,
      speak, speak_name, speak_display, speak_head,
      content, search_text, media_url, thumb_url, file_name, file_size, starred, has_extra
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertExtra = ctx.stmt(`
    INSERT OR REPLACE INTO messages_extra (msg_rowid, extra_json) VALUES (?, ?)
  `);

  // 兼容早期 .xb 导入使用自增短整数 row.id 作为 msg_id 的历史记录，在新一轮迁移携带真实 64 位 new_msgid 到来时原地对齐主键而不产生重复消息
  const findLegacyRowIdMatch = ctx.stmt(`
    SELECT rowid, msg_id
    FROM messages
    WHERE sess_wxid = ?
      AND create_time = ?
      AND msg_type = ?
      AND speak = ?
      AND content = ?
      AND length(msg_id) <= 9
      AND msg_id GLOB '[0-9]*'
    LIMIT 1
  `);
  const findLegacyRowIdMatchRelaxed = opts.repairGarbledContent
    ? ctx.stmt(`
        SELECT rowid, msg_id
        FROM messages
        WHERE sess_wxid = ?
          AND create_time = ?
          AND msg_type = ?
          AND speak = ?
          AND length(msg_id) <= 9
          AND msg_id GLOB '[0-9]*'
        LIMIT 1
      `)
    : null;
  const findFallbackHashMatchForRepair = opts.repairGarbledContent
    ? ctx.stmt(`
        SELECT rowid, msg_id
        FROM messages
        WHERE sess_wxid = ?
          AND create_time = ?
          AND msg_type = ?
          AND speak = ?
          AND (msg_id LIKE 'h_%' OR msg_id LIKE ?)
          AND msg_id != ?
        LIMIT 1
      `)
    : null;
  const upgradeLegacyMsgId = ctx.stmt(`
    UPDATE OR IGNORE messages SET msg_id = ? WHERE rowid = ?
  `);
  const findCanonicalMsgMatch = ctx.stmt(`
    SELECT rowid, msg_id
    FROM messages
    WHERE sess_wxid = ?
      AND create_time = ?
      AND msg_type = ?
      AND speak = ?
      AND content = ?
      AND (length(msg_id) >= 10 OR msg_id LIKE 'h_%')
    LIMIT 1
  `);

  const enableExistingRepair = Boolean(opts.repairMediaAndMeta || opts.repairGarbledContent);
  const selectExistingForRepair = enableExistingRepair
    ? ctx.stmt(`
        SELECT m.rowid, m.sub_type, m.category, m.content, m.search_text,
               m.speak_name, m.speak_head, m.media_url, m.thumb_url,
               m.file_name, m.file_size, m.has_extra, e.extra_json
        FROM messages m
        LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
        WHERE m.sess_wxid = ? AND m.msg_id = ?
        LIMIT 1
      `)
    : null;

  const updateExistingRepair = enableExistingRepair
    ? ctx.stmt(`
        UPDATE messages
        SET sub_type = ?,
            category = ?,
            content = ?,
            search_text = ?,
            speak_name = ?,
            speak_head = ?,
            media_url = ?,
            thumb_url = ?,
            file_name = ?,
            file_size = ?,
            has_extra = ?
        WHERE rowid = ?
      `)
    : null;

  const refreshSessionLatestPreview = opts.repairGarbledContent
    ? ctx.stmt(`
        UPDATE sessions
        SET last_msg_content = COALESCE(
              (SELECT content FROM messages WHERE sess_wxid = ? ORDER BY create_time DESC, rowid DESC LIMIT 1),
              last_msg_content
            ),
            last_msg_type = COALESCE(
              (SELECT msg_type FROM messages WHERE sess_wxid = ? ORDER BY create_time DESC, rowid DESC LIMIT 1),
              last_msg_type
            ),
            updated_at = ?
        WHERE wxid = ?
      `)
    : null;

  const upsertDaily = ctx.stmt(`
    INSERT INTO daily_stats (
      sess_wxid, ymd, year, ym, hour, weekday, category, msg_type,
      total_count, sent_count, received_count, char_count, media_bytes,
      sent_char_count, sent_media_bytes, min_time, max_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sess_wxid, ymd, hour, category, msg_type) DO UPDATE SET
      total_count = daily_stats.total_count + excluded.total_count,
      sent_count = daily_stats.sent_count + excluded.sent_count,
      received_count = daily_stats.received_count + excluded.received_count,
      char_count = daily_stats.char_count + excluded.char_count,
      media_bytes = daily_stats.media_bytes + excluded.media_bytes,
      sent_char_count = daily_stats.sent_char_count + excluded.sent_char_count,
      sent_media_bytes = daily_stats.sent_media_bytes + excluded.sent_media_bytes,
      min_time = CASE WHEN daily_stats.min_time = 0 OR excluded.min_time < daily_stats.min_time THEN excluded.min_time ELSE daily_stats.min_time END,
      max_time = CASE WHEN excluded.max_time > daily_stats.max_time THEN excluded.max_time ELSE daily_stats.max_time END
  `);

  const upsertStar = ctx.stmt(`
    UPDATE messages SET starred = ? WHERE sess_wxid = ? AND msg_id = ?
  `);

  const updateSessionStats = ctx.stmt(`
    UPDATE sessions SET
      msg_count = msg_count + ?,
      size_bytes = size_bytes + ?,
      starred_count = starred_count + ?,
      first_msg_time = CASE WHEN first_msg_time = 0 OR ? < first_msg_time THEN ? ELSE first_msg_time END,
      last_msg_time = CASE WHEN ? >= last_msg_time THEN ? ELSE last_msg_time END,
      last_msg_content = CASE WHEN ? >= last_msg_time AND ? != '' THEN ? ELSE last_msg_content END,
      last_msg_type = CASE WHEN ? >= last_msg_time THEN ? ELSE last_msg_type END,
      updated_at = ?
    WHERE wxid = ?
  `);

  const inBulkScope = ctx.isBulkIngestActive?.() === true;
  const useInlineBulkFts = !inBulkScope && totalIncoming >= 100;
  let totalInserted = 0;
  let totalRepaired = 0;

  withTransaction(ctx.db, () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let maxRowidBefore = 0;
    if (useInlineBulkFts) {
      const maxRow = ctx.stmt("SELECT COALESCE(MAX(rowid), 0) AS m FROM messages").get() as
        | { m: number }
        | undefined;
      maxRowidBefore = Number(maxRow?.m ?? 0);
      ctx.db.exec("DROP TRIGGER IF EXISTS trg_msg_ai;");
    }

    try {
      for (const [sessWxid, messages] of sessionEntries) {
        const ensureIsGroup = isGroupWxid(sessWxid);
        const ensureContactType = ensureIsGroup
          ? CONTACT_TYPE.GROUP
          : isWecomWxid(sessWxid)
          ? CONTACT_TYPE.WECOM
          : CONTACT_TYPE.FRIEND;
        ensureSession.run(sessWxid, sessWxid, ensureContactType, ensureIsGroup ? 1 : 0, nowSec);

        let sessInserted = 0;
        let sessRepaired = 0;
        let addedSize = 0;
        let addedStarred = 0;
        let minNewTime = Number.MAX_SAFE_INTEGER;
        let maxNewTime = 0;
        let latestContent = "";
        let latestMsgType = 1;

        const dailyBuckets = new Map<
          string,
          {
            ymd: string;
            year: number;
            ym: string;
            hour: number;
            weekday: number;
            category: string;
            msgType: number;
            total: number;
            sent: number;
            received: number;
            chars: number;
            mediaBytes: number;
            sentChars: number;
            sentMediaBytes: number;
            minTime: number;
            maxTime: number;
          }
        >();

        for (const m of messages) {
          const msgId = String(m.id || `${m.create_time}|${m.speak}|${m.msg_type}|${m.content}`);
          let effectiveMsgId = msgId;
          const cat = classifyMessageCategory(m);
          const parts = getBjtParts(m.create_time);
          const isSent = m.speak === accountWxid ? 1 : 0;
          const isReceived = m.speak !== accountWxid && m.speak !== "system" ? 1 : 0;
          const searchText = buildSearchText(m);
          const extraJson = serializeExtraFields(m);
          const starred = m.starred ? 1 : 0;

          const isCanonicalIncoming = /^\d{10,}$/.test(msgId) || /^h_[0-9a-f]{20}$/.test(msgId);
          const isShortNumericIncoming = !isCanonicalIncoming && /^\d{1,9}$/.test(msgId);
          if (isCanonicalIncoming && (!inBulkScope || (ctx.hasBulkLegacyShortIds?.() ?? true))) {
            const legacy = (findLegacyRowIdMatch.get(
              sessWxid,
              m.create_time,
              m.msg_type,
              m.speak ?? "",
              m.content ?? ""
            ) ??
              findLegacyRowIdMatchRelaxed?.get(
                sessWxid,
                m.create_time,
                m.msg_type,
                m.speak ?? ""
              )) as { rowid: number; msg_id: string } | undefined;
            if (legacy && legacy.msg_id !== msgId) {
              upgradeLegacyMsgId.run(msgId, Number(legacy.rowid));
            }
          } else if (
            isShortNumericIncoming &&
            (!inBulkScope || (ctx.hasBulkCanonicalIds?.() ?? true))
          ) {
            const canonical = findCanonicalMsgMatch.get(
              sessWxid,
              m.create_time,
              m.msg_type,
              m.speak ?? "",
              m.content ?? ""
            ) as { rowid: number; msg_id: string } | undefined;
            if (canonical?.msg_id) {
              effectiveMsgId = canonical.msg_id;
            }
          }
          if (findFallbackHashMatchForRepair && effectiveMsgId.startsWith("h_")) {
            const prevFallback = findFallbackHashMatchForRepair.get(
              sessWxid,
              m.create_time,
              m.msg_type,
              m.speak ?? "",
              `${m.create_time}|%`,
              effectiveMsgId
            ) as { rowid: number; msg_id: string } | undefined;
            if (prevFallback && prevFallback.msg_id !== effectiveMsgId) {
              upgradeLegacyMsgId.run(effectiveMsgId, Number(prevFallback.rowid));
            }
          }

          const res = insertMsg.run(
            sessWxid,
            effectiveMsgId,
            m.msg_type,
            m.sub_type ?? "",
            cat,
            m.create_time,
            parts.ymd,
            parts.ym,
            parts.year,
            parts.hour,
            parts.weekday,
            isSent,
            m.speak ?? "",
            m.speak_name ?? "",
            m.speak_display ?? "",
            m.speak_head ?? "",
            m.content ?? "",
            searchText,
            m.media_url ?? "",
            m.thumb_url ?? "",
            m.file_name ?? "",
            m.file_size ?? 0,
            starred,
            extraJson ? 1 : 0
          );

          if (Number(res.changes) > 0) {
            sessInserted += 1;
            if (inBulkScope) {
              if (/^\d{1,9}$/.test(effectiveMsgId)) {
                ctx.markBulkLegacyShortIdSeen?.();
              } else if (
                /^\d{10,}$/.test(effectiveMsgId) ||
                /^h_[0-9a-f]{20}$/.test(effectiveMsgId)
              ) {
                ctx.markBulkCanonicalIdSeen?.();
              }
            }
            if (extraJson) {
              insertExtra.run(Number(res.lastInsertRowid), extraJson);
            }
            const estSize = estimateMessageSize(m);
            addedSize += estSize;
            if (starred) addedStarred += 1;
            if (m.create_time < minNewTime) minNewTime = m.create_time;
            if (m.create_time >= maxNewTime) {
              maxNewTime = m.create_time;
              latestContent = m.content ?? "";
              latestMsgType = m.msg_type;
            }

            const bKey = `${parts.ymd}|${parts.hour}|${cat}|${m.msg_type}`;
            let b = dailyBuckets.get(bKey);
            if (!b) {
              b = {
                ymd: parts.ymd,
                year: parts.year,
                ym: parts.ym,
                hour: parts.hour,
                weekday: parts.weekday,
                category: cat,
                msgType: m.msg_type,
                total: 0,
                sent: 0,
                received: 0,
                chars: 0,
                mediaBytes: 0,
                sentChars: 0,
                sentMediaBytes: 0,
                minTime: m.create_time,
                maxTime: m.create_time,
              };
              dailyBuckets.set(bKey, b);
            }
            b.total += 1;
            b.sent += isSent;
            b.received += isReceived;
            if (m.msg_type === 1) {
              const len = (m.content ?? "").length;
              b.chars += len;
              if (isSent) b.sentChars += len;
            }
            if (m.msg_type !== 1 && m.msg_type !== 10000) {
              b.mediaBytes += estSize;
              if (isSent) b.sentMediaBytes += estSize;
            }
            if (m.create_time < b.minTime) b.minTime = m.create_time;
            if (m.create_time > b.maxTime) b.maxTime = m.create_time;
          } else {
            if (opts.replaceStars && m.starred !== undefined) {
              upsertStar.run(starred, sessWxid, effectiveMsgId);
            }
            if (enableExistingRepair && selectExistingForRepair && updateExistingRepair) {
              const incomingContent = m.content ?? "";
              const incomingMedia = m.media_url ?? "";
              const incomingThumb = m.thumb_url ?? "";
              const incomingSpeakName = m.speak_name ?? "";
              const incomingSpeakHead = m.speak_head ?? "";
              const incomingFileName = m.file_name ?? "";
              const incomingFileSize = m.file_size ?? 0;
              const incomingSubType = m.sub_type ?? "";
              const shouldCheckRepair = opts.repairGarbledContent
                ? true
                : opts.repairMediaAndMeta === "media_only"
                ? Boolean(
                    incomingMedia ||
                      incomingThumb ||
                      incomingFileName ||
                      incomingFileSize > 0
                  )
                : Boolean(
                    incomingMedia ||
                      incomingThumb ||
                      incomingSpeakName ||
                      incomingSpeakHead ||
                      incomingFileName ||
                      incomingFileSize > 0 ||
                      incomingSubType ||
                      extraJson
                  );
              if (shouldCheckRepair) {
                const ex = selectExistingForRepair.get(sessWxid, effectiveMsgId) as
                  | {
                      rowid: number;
                      sub_type: string;
                      category: string;
                      content: string;
                      search_text: string;
                      speak_name: string;
                      speak_head: string;
                      media_url: string;
                      thumb_url: string;
                      file_name: string;
                      file_size: number;
                      has_extra: number;
                      extra_json: string | null;
                    }
                  | undefined;
                if (ex) {
                  const nextContent = opts.repairGarbledContent
                    ? incomingContent
                    : ex.content;
                  const nextSearchText = opts.repairGarbledContent
                    ? searchText
                    : ex.search_text;
                  const nextCategory = opts.repairGarbledContent
                    ? cat
                    : ex.category;
                  const nextMedia =
                    (!hasValidLocalOrHttpMediaUrl(ex.media_url) || opts.repairGarbledContent) &&
                    incomingMedia
                      ? incomingMedia
                      : ex.media_url;
                  const nextThumb =
                    (!hasValidLocalOrHttpMediaUrl(ex.thumb_url) || opts.repairGarbledContent) &&
                    incomingThumb
                      ? incomingThumb
                      : ex.thumb_url;
                  const nextSpeakName =
                    !ex.speak_name && incomingSpeakName ? incomingSpeakName : ex.speak_name;
                  const nextSpeakHead =
                    !hasValidLocalOrHttpMediaUrl(ex.speak_head) && incomingSpeakHead
                      ? incomingSpeakHead
                      : ex.speak_head;
                  const nextFileName =
                    (!ex.file_name || opts.repairGarbledContent) && incomingFileName
                      ? incomingFileName
                      : ex.file_name;
                  const nextFileSize =
                    (ex.file_size <= 0 || opts.repairGarbledContent) && incomingFileSize > 0
                      ? incomingFileSize
                      : ex.file_size;
                  const nextSubType =
                    (!ex.sub_type || opts.repairGarbledContent) && incomingSubType
                      ? incomingSubType
                      : ex.sub_type;

                  let nextExtraJson: string | null = null;
                  if (extraJson) {
                    if (!ex.extra_json || opts.repairGarbledContent) {
                      if (extraJson !== ex.extra_json) {
                        nextExtraJson = extraJson;
                      }
                    } else {
                      try {
                        const prevObj = JSON.parse(ex.extra_json) as Record<string, unknown>;
                        const incObj = JSON.parse(extraJson) as Record<string, unknown>;
                        let extraUpdated = false;
                        for (const [k, v] of Object.entries(incObj)) {
                          if (v === undefined || v === null || v === "") continue;
                          const prevVal = prevObj[k];
                          if (
                            prevVal === undefined ||
                            prevVal === null ||
                            prevVal === "" ||
                            (k === "voice_src" &&
                              typeof prevVal === "string" &&
                              !hasValidLocalOrHttpMediaUrl(prevVal))
                          ) {
                            prevObj[k] = v;
                            extraUpdated = true;
                          }
                        }
                        if (extraUpdated) {
                          nextExtraJson = JSON.stringify(prevObj);
                        }
                      } catch {
                        nextExtraJson = extraJson;
                      }
                    }
                  }
                  const nextHasExtra = nextExtraJson ? 1 : ex.has_extra;
                  if (
                    nextContent !== ex.content ||
                    nextSearchText !== ex.search_text ||
                    nextCategory !== ex.category ||
                    nextMedia !== ex.media_url ||
                    nextThumb !== ex.thumb_url ||
                    nextSpeakName !== ex.speak_name ||
                    nextSpeakHead !== ex.speak_head ||
                    nextFileName !== ex.file_name ||
                    nextFileSize !== ex.file_size ||
                    nextSubType !== ex.sub_type ||
                    nextExtraJson !== null
                  ) {
                    updateExistingRepair.run(
                      nextSubType,
                      nextCategory,
                      nextContent,
                      nextSearchText,
                      nextSpeakName,
                      nextSpeakHead,
                      nextMedia,
                      nextThumb,
                      nextFileName,
                      nextFileSize,
                      nextHasExtra,
                      Number(ex.rowid)
                    );
                    if (nextExtraJson) {
                      insertExtra.run(Number(ex.rowid), nextExtraJson);
                    }
                    sessRepaired += 1;
                  }
                }
              }
            }
          }
        }

        if (sessInserted > 0) {
          for (const b of dailyBuckets.values()) {
            upsertDaily.run(
              sessWxid,
              b.ymd,
              b.year,
              b.ym,
              b.hour,
              b.weekday,
              b.category,
              b.msgType,
              b.total,
              b.sent,
              b.received,
              b.chars,
              b.mediaBytes,
              b.sentChars,
              b.sentMediaBytes,
              b.minTime,
              b.maxTime
            );
          }

          updateSessionStats.run(
            sessInserted,
            addedSize,
            addedStarred,
            minNewTime,
            minNewTime,
            maxNewTime,
            maxNewTime,
            maxNewTime,
            latestContent,
            latestContent,
            maxNewTime,
            latestMsgType,
            nowSec,
            sessWxid
          );
        } else if (opts.replaceStars) {
          recalculateSessionStarCountRepo(ctx, sessWxid);
        }

        if (sessRepaired > 0 && refreshSessionLatestPreview) {
          refreshSessionLatestPreview.run(sessWxid, sessWxid, nowSec, sessWxid);
        }

        totalInserted += sessInserted;
        totalRepaired += sessRepaired;
      }

      if (useInlineBulkFts && totalInserted > 0) {
        ctx.stmt(`
          INSERT INTO messages_fts(rowid, search_text, speak_name)
          SELECT rowid, search_text, speak_name
          FROM messages
          WHERE rowid > ? AND length(search_text) > 0
        `).run(maxRowidBefore);
      }
    } finally {
      if (useInlineBulkFts) {
        ctx.db.exec(MSG_AFTER_INSERT_TRIGGER_SQL);
      }
    }

    if (totalInserted > 0 || totalRepaired > 0) {
      if (inBulkScope && ctx.markBulkIngestDirty) {
        ctx.markBulkIngestDirty();
      } else {
        ctx.bumpDataVersion();
      }
    }
  });

  return totalInserted;
}

/** Check whether a session still has placeholder message metadata needing backfill repair. */
export function sessionNeedsMetadataRepairRepo(
  ctx: AccountRepoContext,
  sessWxid: string
): boolean {
  const doneRow = ctx.stmt("SELECT v FROM account_meta WHERE k = ?").get(
    `repair_v1:${sessWxid}`
  ) as { v: string } | undefined;
  if (doneRow?.v === "1") return false;
  const hit = ctx.stmt(`
    SELECT 1 AS hit
    FROM messages
    WHERE sess_wxid = ?
      AND (
        (msg_type IN (42, 48) AND content = '[消息]')
        OR (msg_type = 49 AND content = '当前版本不支持展示该内容，请升级至最新版本。')
        OR (msg_type NOT IN (10000, 10002) AND speak != '' AND speak_name = '')
      )
    LIMIT 1
  `).get(sessWxid);
  return Boolean(hit);
}

/** Upgrade placeholder message metadata and speaker fields for an existing session batch. */
export function repairMessagesMetadataBatchRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  messages: StoredMessage[]
): number {
  if (!sessWxid || messages.length === 0) return 0;

  const selectExisting = ctx.stmt(`
    SELECT m.rowid, m.msg_type, m.sub_type, m.category, m.speak_name, m.speak_display, m.speak_head, m.content, e.extra_json
    FROM messages m
    LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
    WHERE m.sess_wxid = ? AND m.msg_id = ?
  `);
  const updateMsg = ctx.stmt(`
    UPDATE messages SET
      sub_type = ?,
      category = ?,
      speak_name = ?,
      speak_display = ?,
      speak_head = ?,
      content = ?,
      search_text = ?,
      has_extra = ?
    WHERE rowid = ?
  `);
  const upsertExtra = ctx.stmt(`
    INSERT OR REPLACE INTO messages_extra (msg_rowid, extra_json) VALUES (?, ?)
  `);

  let repaired = 0;
  withTransaction(ctx.db, () => {
    for (const m of messages) {
      const msgId = String(m.id || `${m.create_time}|${m.speak}|${m.msg_type}|${m.content}`);
      const existing = selectExisting.get(sessWxid, msgId) as
        | {
            rowid: number;
            msg_type: number;
            sub_type: string;
            category: string;
            speak_name: string;
            speak_display: string;
            speak_head: string;
            content: string;
            extra_json: string | null;
          }
        | undefined;
      if (!existing) continue;

      const nextSpeakName = existing.speak_name || m.speak_name || "";
      const nextSpeakDisplay = existing.speak_display || m.speak_display || "";
      const nextSpeakHead = existing.speak_head || m.speak_head || "";

      const shouldUpgradeContent =
        ((existing.msg_type === 42 || existing.msg_type === 48) &&
          existing.content === "[消息]" &&
          Boolean(m.content) &&
          m.content !== "[消息]") ||
        (existing.msg_type === 49 &&
          existing.content === "当前版本不支持展示该内容，请升级至最新版本。" &&
          Boolean(m.content) &&
          m.content !== existing.content) ||
        (existing.msg_type === 49 &&
          existing.sub_type === "link" &&
          existing.content.startsWith("#接龙") &&
          m.sub_type !== "link");

      const nextContent = shouldUpgradeContent ? m.content : existing.content;
      const nextSubType = shouldUpgradeContent ? (m.sub_type ?? "") : existing.sub_type;
      const nextCategory = shouldUpgradeContent
        ? classifyMessageCategory({ msg_type: existing.msg_type, sub_type: m.sub_type })
        : existing.category;

      let mergedExtraJson = existing.extra_json ?? "";
      let extraChanged = false;
      const incomingExtra = serializeExtraFields(m);
      if (incomingExtra) {
        let curObj: Record<string, unknown> = {};
        if (existing.extra_json) {
          try {
            curObj = JSON.parse(existing.extra_json) as Record<string, unknown>;
          } catch {
            curObj = {};
          }
        }
        const nextObj = JSON.parse(incomingExtra) as Record<string, unknown>;
        for (const [k, v] of Object.entries(nextObj)) {
          if (v !== undefined && v !== "" && (curObj[k] === undefined || curObj[k] === "" || shouldUpgradeContent)) {
            if (curObj[k] !== v) {
              curObj[k] = v;
              extraChanged = true;
            }
          }
        }
        if (extraChanged) {
          mergedExtraJson = JSON.stringify(curObj);
        }
      }

      const rowChanged =
        nextSpeakName !== existing.speak_name ||
        nextSpeakDisplay !== existing.speak_display ||
        nextSpeakHead !== existing.speak_head ||
        nextContent !== existing.content ||
        nextSubType !== existing.sub_type ||
        nextCategory !== existing.category ||
        extraChanged;

      if (!rowChanged) continue;

      const nextSearchText = buildSearchText({
        ...m,
        content: nextContent,
        sub_type: (nextSubType || undefined) as StoredMessage["sub_type"],
      });
      const hasExtra = mergedExtraJson ? 1 : 0;

      updateMsg.run(
        nextSubType,
        nextCategory,
        nextSpeakName,
        nextSpeakDisplay,
        nextSpeakHead,
        nextContent,
        nextSearchText,
        hasExtra,
        existing.rowid
      );
      if (extraChanged && mergedExtraJson) {
        upsertExtra.run(existing.rowid, mergedExtraJson);
      }
      repaired += 1;
    }

    if (repaired > 0) {
      ctx.bumpDataVersion();
    }
  });

  return repaired;
}

/** Read a single session's incremental sync watermark. */
export function getSyncWatermarkRepo(
  ctx: AccountRepoContext,
  sessWxid: string
): {
  sess_wxid: string;
  newest_msg_id: string;
  newest_msg_time: number;
  synced_count: number;
  status: string;
  last_error: string;
  updated_at: number;
} | undefined {
  return ctx.stmt(`
    SELECT sess_wxid, newest_msg_id, newest_msg_time, synced_count, status, last_error, updated_at
    FROM sync_cursors WHERE sess_wxid = ?
  `).get(sessWxid) as
    | {
        sess_wxid: string;
        newest_msg_id: string;
        newest_msg_time: number;
        synced_count: number;
        status: string;
        last_error: string;
        updated_at: number;
      }
    | undefined;
}

/** Read all session sync watermarks into a lookup map. */
export function getAllSyncWatermarksRepo(
  ctx: AccountRepoContext
): Map<
  string,
  { newest_msg_id: string; newest_msg_time: number; synced_count: number; status: string }
> {
  const rows = ctx
    .stmt("SELECT sess_wxid, newest_msg_id, newest_msg_time, synced_count, status FROM sync_cursors")
    .all() as Array<{
    sess_wxid: string;
    newest_msg_id: string;
    newest_msg_time: number;
    synced_count: number;
    status: string;
  }>;
  const map = new Map<
    string,
    { newest_msg_id: string; newest_msg_time: number; synced_count: number; status: string }
  >();
  for (const r of rows) {
    map.set(r.sess_wxid, {
      newest_msg_id: r.newest_msg_id,
      newest_msg_time: Number(r.newest_msg_time || 0),
      synced_count: Number(r.synced_count || 0),
      status: r.status || "idle",
    });
  }
  return map;
}

/** Insert or update monotonic sync watermark progress for a session. */
export function upsertSyncWatermarkRepo(
  ctx: AccountRepoContext,
  w: {
    sess_wxid: string;
    newest_msg_id: string;
    newest_msg_time: number;
    synced_count: number;
    status: string;
    last_error?: string;
  }
): void {
  const nowSec = Math.floor(Date.now() / 1000);
  ctx.stmt(`
    INSERT INTO sync_cursors (sess_wxid, newest_msg_id, newest_msg_time, synced_count, status, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sess_wxid) DO UPDATE SET
      newest_msg_id = CASE WHEN excluded.newest_msg_id != '' THEN excluded.newest_msg_id ELSE sync_cursors.newest_msg_id END,
      newest_msg_time = MAX(sync_cursors.newest_msg_time, excluded.newest_msg_time),
      synced_count = MAX(sync_cursors.synced_count, excluded.synced_count),
      status = excluded.status,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(
    w.sess_wxid,
    w.newest_msg_id,
    Number(w.newest_msg_time || 0),
    Number(w.synced_count || 0),
    w.status,
    w.last_error ?? "",
    nowSec
  );
}

/**
 * Synchronize incremental sync watermarks (`sync_cursors`) from stored session counts
 * and latest message IDs so offline `.xb` imports and direct shared-volume merges seamlessly
 * align with subsequent protocol incremental syncs.
 */
export function syncWatermarksFromStoredSessionsRepo(
  ctx: AccountRepoContext,
  sessionWxids?: Iterable<string>
): void {
  const nowSec = Math.floor(Date.now() / 1000);
  const selectSess = ctx.stmt(
    "SELECT wxid, msg_count, last_msg_time FROM sessions WHERE wxid = ? AND msg_count > 0"
  );
  const selectAllActive = ctx.stmt(
    "SELECT wxid, msg_count, last_msg_time FROM sessions WHERE msg_count > 0"
  );
  const selectTailMsg = ctx.stmt(
    "SELECT msg_id, create_time FROM messages WHERE sess_wxid = ? ORDER BY create_time DESC, rowid DESC LIMIT 1"
  );
  const upsertCursor = ctx.stmt(`
    INSERT INTO sync_cursors (sess_wxid, newest_msg_id, newest_msg_time, synced_count, status, last_error, updated_at)
    VALUES (?, ?, ?, ?, 'done', '', ?)
    ON CONFLICT(sess_wxid) DO UPDATE SET
      newest_msg_id = CASE
        WHEN excluded.newest_msg_time > sync_cursors.newest_msg_time AND excluded.newest_msg_id != ''
        THEN excluded.newest_msg_id
        WHEN excluded.newest_msg_time = sync_cursors.newest_msg_time AND excluded.newest_msg_id > sync_cursors.newest_msg_id
        THEN excluded.newest_msg_id
        WHEN sync_cursors.newest_msg_id = '' THEN excluded.newest_msg_id
        ELSE sync_cursors.newest_msg_id
      END,
      newest_msg_time = MAX(sync_cursors.newest_msg_time, excluded.newest_msg_time),
      synced_count = MAX(sync_cursors.synced_count, excluded.synced_count),
      status = 'done',
      last_error = '',
      updated_at = excluded.updated_at
  `);

  withTransaction(ctx.db, () => {
    const targets: Array<{ wxid: string; msg_count: number; last_msg_time: number }> = [];
    if (sessionWxids) {
      for (const rawId of sessionWxids) {
        const id = rawId.trim();
        if (!id) continue;
        const row = selectSess.get(id) as
          | { wxid: string; msg_count: number; last_msg_time: number }
          | undefined;
        if (row) targets.push(row);
      }
    } else {
      const rows = selectAllActive.all() as Array<{
        wxid: string;
        msg_count: number;
        last_msg_time: number;
      }>;
      targets.push(...rows);
    }

    for (const row of targets) {
      const tail = selectTailMsg.get(row.wxid) as
        | { msg_id: string; create_time: number }
        | undefined;
      upsertCursor.run(
        row.wxid,
        tail?.msg_id ?? "",
        Math.max(Number(row.last_msg_time || 0), Number(tail?.create_time ?? 0)),
        Number(row.msg_count || 0),
        nowSec
      );
    }
  });
}

/** Return the current maximum SQLite rowid in the messages table (0 if empty). */
export function getMaxMessageRowidRepo(ctx: AccountRepoContext): number {
  const row = ctx.stmt("SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM messages").get() as
    | { max_rowid: number }
    | undefined;
  return Number(row?.max_rowid ?? 0);
}

/**
 * Incrementally collect `/WeChatFiles/...` media/thumb URLs after a message rowid cursor
 * so Stage 3 attachment mirroring can resume across interruptions.
 */
export function collectUnmirroredMediaUrlsRepo(
  ctx: AccountRepoContext,
  afterRowid: number,
  limit = 2000
): { urls: string[]; maxRowid: number } {
  const safeAfter = Math.max(0, Math.floor(Number(afterRowid) || 0));
  const safeLimit = Math.max(1, Math.floor(Number(limit) || 2000));
  const rows = ctx
    .stmt(`
      SELECT rowid, media_url, thumb_url
      FROM messages
      WHERE rowid > ?
        AND (media_url LIKE '/WeChatFiles/%' OR thumb_url LIKE '/WeChatFiles/%')
      ORDER BY rowid ASC
      LIMIT ?
    `)
    .all(safeAfter, safeLimit) as Array<{
    rowid: number;
    media_url: string;
    thumb_url: string;
  }>;

  const urls: string[] = [];
  const seen = new Set<string>();
  let lastMatchedRowid = safeAfter;

  for (const r of rows) {
    const rid = Number(r.rowid ?? 0);
    if (rid > lastMatchedRowid) {
      lastMatchedRowid = rid;
    }
    if (r.media_url && r.media_url.startsWith("/WeChatFiles/") && !seen.has(r.media_url)) {
      seen.add(r.media_url);
      urls.push(r.media_url);
    }
    if (r.thumb_url && r.thumb_url.startsWith("/WeChatFiles/") && !seen.has(r.thumb_url)) {
      seen.add(r.thumb_url);
      urls.push(r.thumb_url);
    }
  }

  const maxRowid =
    rows.length < safeLimit
      ? Math.max(lastMatchedRowid, getMaxMessageRowidRepo(ctx))
      : lastMatchedRowid;

  return { urls, maxRowid };
}

/**
 * 乱码原地自愈后重建指定会话的 `daily_stats` 聚合表，确保数据分析页的字数与消息分类统计与修复后的正文完全一致。
 */
export function rebuildDailyStatsForSessionsRepo(
  ctx: AccountRepoContext,
  sessionWxids: Iterable<string>
): void {
  const uniqueSessions = [...new Set([...sessionWxids].map((s) => s.trim()).filter(Boolean))];
  if (uniqueSessions.length === 0) return;

  const delDaily = ctx.stmt("DELETE FROM daily_stats WHERE sess_wxid = ?");
  const selectMsgs = ctx.stmt(`
    SELECT m.category, m.msg_type, m.create_time, m.is_sent, m.speak, m.content, m.file_size, e.extra_json
    FROM messages m
    LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
    WHERE m.sess_wxid = ?
  `);
  const upsertDaily = ctx.stmt(`
    INSERT INTO daily_stats (
      sess_wxid, ymd, year, ym, hour, weekday, category, msg_type,
      total_count, sent_count, received_count, char_count, media_bytes,
      sent_char_count, sent_media_bytes, min_time, max_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  withTransaction(ctx.db, () => {
    for (const sessWxid of uniqueSessions) {
      delDaily.run(sessWxid);
      const rows = selectMsgs.all(sessWxid) as Array<{
        category: string;
        msg_type: number;
        create_time: number;
        is_sent: number;
        speak: string;
        content: string;
        file_size: number;
        extra_json: string | null;
      }>;
      const buckets = new Map<
        string,
        {
          ymd: string;
          year: number;
          ym: string;
          hour: number;
          weekday: number;
          category: string;
          msgType: number;
          total: number;
          sent: number;
          received: number;
          chars: number;
          mediaBytes: number;
          sentChars: number;
          sentMediaBytes: number;
          minTime: number;
          maxTime: number;
        }
      >();
      for (const r of rows) {
        const createTime = Number(r.create_time);
        const parts = getBjtParts(createTime);
        const msgType = Number(r.msg_type);
        const isSent = Number(r.is_sent) ? 1 : 0;
        const isReceived = !isSent && r.speak !== "system" ? 1 : 0;
        let duration: number | undefined;
        if (r.extra_json) {
          try {
            const parsed = JSON.parse(r.extra_json) as { duration?: unknown };
            if (typeof parsed.duration === "number") duration = parsed.duration;
          } catch {
            // ignore malformed extra_json
          }
        }
        const estSize = estimateMessageSize({
          msg_type: msgType,
          content: r.content ?? "",
          file_size: Number(r.file_size || 0),
          duration,
        });
        const key = `${parts.ymd}|${parts.hour}|${r.category}|${msgType}`;
        let b = buckets.get(key);
        if (!b) {
          b = {
            ymd: parts.ymd,
            year: parts.year,
            ym: parts.ym,
            hour: parts.hour,
            weekday: parts.weekday,
            category: r.category,
            msgType,
            total: 0,
            sent: 0,
            received: 0,
            chars: 0,
            mediaBytes: 0,
            sentChars: 0,
            sentMediaBytes: 0,
            minTime: createTime,
            maxTime: createTime,
          };
          buckets.set(key, b);
        }
        b.total += 1;
        b.sent += isSent;
        b.received += isReceived;
        if (msgType === 1) {
          const len = (r.content ?? "").length;
          b.chars += len;
          if (isSent) b.sentChars += len;
        }
        if (msgType !== 1 && msgType !== 10000) {
          b.mediaBytes += estSize;
          if (isSent) b.sentMediaBytes += estSize;
        }
        if (createTime < b.minTime) b.minTime = createTime;
        if (createTime > b.maxTime) b.maxTime = createTime;
      }
      for (const b of buckets.values()) {
        upsertDaily.run(
          sessWxid,
          b.ymd,
          b.year,
          b.ym,
          b.hour,
          b.weekday,
          b.category,
          b.msgType,
          b.total,
          b.sent,
          b.received,
          b.chars,
          b.mediaBytes,
          b.sentChars,
          b.sentMediaBytes,
          b.minTime,
          b.maxTime
        );
      }
    }
    ctx.db.exec("DELETE FROM analytics_cache");
    ctx.bumpDataVersion();
  });
}
