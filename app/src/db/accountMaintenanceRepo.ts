import path from "node:path";
import { recalculateSessionStarCountRepo } from "./accountIngestRepo.js";
import { getSessionRowRepo } from "./accountQueryRepo.js";
import type { AccountRepoContext } from "./accountRepoContext.js";
import { estimateMessageSize, withTransaction } from "./helpers.js";
import type { BackupHistoryItem, FileMessageMeta } from "./types.js";

function parseVoiceExtra(extraJson?: string | null): { voice_src?: string; new_msg_ids?: string } {
  if (!extraJson) return {};
  try {
    return JSON.parse(extraJson) as { voice_src?: string; new_msg_ids?: string };
  } catch {
    return {};
  }
}

/** Resolve a target session during restore using wxid/alias, message window, or unique nickname. */
export function findSessionForRestoreRepo(
  ctx: AccountRepoContext,
  hint: {
    talker: string;
    isgroup: boolean;
    startTime: number;
    endTime: number;
    nickName?: string;
  }
): {
  wxid: string;
  nickname: string;
  remark: string;
  small_head: string;
  total: number;
  size_bytes: number;
  isgroup: boolean;
} | null {
  type Row = {
    wxid: string;
    nickname: string;
    remark: string;
    small_head: string;
    gateway_total: number;
    msg_count: number;
    size_bytes: number;
    isgroup: number;
  };
  const cols =
    "wxid, nickname, remark, small_head, gateway_total, msg_count, size_bytes, isgroup";
  const toResult = (row: Row) => ({
    wxid: row.wxid,
    nickname: row.nickname,
    remark: row.remark,
    small_head: row.small_head,
    total: Math.max(row.gateway_total || 0, row.msg_count || 0),
    size_bytes: row.size_bytes || 0,
    isgroup: Boolean(row.isgroup),
  });

  const exact = ctx
    .stmt(`SELECT ${cols} FROM sessions WHERE wxid = ? OR alias = ? LIMIT 1`)
    .get(hint.talker, hint.talker) as Row | undefined;
  if (exact) return toResult(exact);

  const isGroupInt = hint.isgroup ? 1 : 0;
  if (hint.startTime > 0 && hint.endTime > 0) {
    const byRange = ctx
      .stmt(`SELECT ${cols} FROM sessions WHERE isgroup = ? AND first_msg_time = ? AND last_msg_time = ? LIMIT 2`)
      .all(isGroupInt, hint.startTime, hint.endTime) as Row[];
    if (byRange.length === 1 && byRange[0]) return toResult(byRange[0]);
  }

  if (hint.endTime > 0) {
    const byEnd = ctx
      .stmt(`SELECT ${cols} FROM sessions WHERE isgroup = ? AND last_msg_time = ? LIMIT 2`)
      .all(isGroupInt, hint.endTime) as Row[];
    if (byEnd.length === 1 && byEnd[0]) return toResult(byEnd[0]);
  }

  if (hint.nickName) {
    const byNick = ctx
      .stmt(`SELECT ${cols} FROM sessions WHERE isgroup = ? AND (remark = ? OR nickname = ?) LIMIT 2`)
      .all(isGroupInt, hint.nickName, hint.nickName) as Row[];
    if (byNick.length === 1 && byNick[0]) return toResult(byNick[0]);
  }

  return null;
}

/** Toggle starred flag on a message and atomically adjust session starred_count. */
export function toggleMessageStarRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  msgId: string
): boolean {
  const row = ctx
    .stmt("SELECT rowid, starred FROM messages WHERE sess_wxid = ? AND msg_id = ?")
    .get(sessWxid, msgId) as { rowid: number; starred: number } | undefined;
  if (!row) return false;
  const next = Number(row.starred) === 1 ? 0 : 1;
  withTransaction(ctx.db, () => {
    ctx.stmt("UPDATE messages SET starred = ? WHERE rowid = ?").run(next, row.rowid);
    ctx
      .stmt("UPDATE sessions SET starred_count = MAX(0, starred_count + ?) WHERE wxid = ?")
      .run(next ? 1 : -1, sessWxid);
  });
  return next === 1;
}

/** Set starred flag on a message and atomically adjust session starred_count. */
export function setMessageStarredRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  msgId: string,
  starred: boolean
): boolean {
  const row = ctx
    .stmt("SELECT rowid, starred FROM messages WHERE sess_wxid = ? AND msg_id = ?")
    .get(sessWxid, msgId) as { rowid: number; starred: number } | undefined;
  if (!row) return false;
  const next = starred ? 1 : 0;
  if (Number(row.starred) === next) return true;
  withTransaction(ctx.db, () => {
    ctx.stmt("UPDATE messages SET starred = ? WHERE rowid = ?").run(next, row.rowid);
    ctx
      .stmt("UPDATE sessions SET starred_count = MAX(0, starred_count + ?) WHERE wxid = ?")
      .run(next ? 1 : -1, sessWxid);
  });
  return true;
}

/** Clear all starred message flags for a single session and reset its starred_count. */
export function clearSessionStarsRepo(ctx: AccountRepoContext, sessWxid: string): void {
  if (!sessWxid) return;
  withTransaction(ctx.db, () => {
    ctx
      .stmt("UPDATE messages SET starred = 0 WHERE sess_wxid = ? AND starred = 1")
      .run(sessWxid);
    ctx.stmt("UPDATE sessions SET starred_count = 0 WHERE wxid = ? AND starred_count != 0").run(sessWxid);
  });
}

/** Clear all starred message flags across the entire account database. */
export function clearAllStarsRepo(ctx: AccountRepoContext): void {
  withTransaction(ctx.db, () => {
    ctx.stmt("UPDATE messages SET starred = 0 WHERE starred = 1").run();
    ctx.stmt("UPDATE sessions SET starred_count = 0 WHERE starred_count != 0").run();
  });
}

/**
 * 以 `AccountDb` (`messages.starred = 1`) 为单一权威事实源（SSOT）执行增量并集对账与计数自愈：
 * - 保留 `AccountDb` 内已有的全部星标（防止裸 `.db` 导入或孤立库挂载时因 `meta.db:stars_index` 为空而误抹除星标）
 * - 将 `stars` 索引中额外记录的星标并集提升至 `messages.starred = 1`
 * - 自动校准任何发生漂移的 `sessions.starred_count`
 */
export function reconcileStarsWithIndexRepo(
  ctx: AccountRepoContext,
  stars: Record<string, string[]>
): number {
  const incomingPairs = new Set<string>();
  const incomingSessions = new Set<string>();
  for (const [sessWxid, msgIds] of Object.entries(stars)) {
    if (!sessWxid || !Array.isArray(msgIds)) continue;
    for (const msgId of msgIds) {
      if (!msgId) continue;
      incomingPairs.add(`${sessWxid}\0${msgId}`);
      incomingSessions.add(sessWxid);
    }
  }

  let needsPromote = false;
  if (incomingPairs.size > 0) {
    const checkUnstarred = ctx.stmt(
      "SELECT 1 AS hit FROM messages WHERE sess_wxid = ? AND msg_id = ? AND starred = 0 LIMIT 1"
    );
    for (const pair of incomingPairs) {
      const sep = pair.indexOf("\0");
      const s = pair.slice(0, sep);
      const m = pair.slice(sep + 1);
      if (checkUnstarred.get(s, m)) {
        needsPromote = true;
        break;
      }
    }
  }

  const countDrift = ctx
    .stmt(
      `SELECT 1 AS hit
       FROM sessions s
       WHERE s.starred_count != (
         SELECT COUNT(*) FROM messages m WHERE m.sess_wxid = s.wxid AND m.starred = 1
       )
       LIMIT 1`
    )
    .get();
  if (!needsPromote && !countDrift) {
    return 0;
  }

  let changed = 0;
  const starStmt = ctx.stmt(
    "UPDATE messages SET starred = 1 WHERE sess_wxid = ? AND msg_id = ? AND starred = 0"
  );
  const touchedSessions = new Set<string>(incomingSessions);

  withTransaction(ctx.db, () => {
    if (needsPromote) {
      for (const pair of incomingPairs) {
        const sep = pair.indexOf("\0");
        const s = pair.slice(0, sep);
        const m = pair.slice(sep + 1);
        const diff = Number(starStmt.run(s, m).changes ?? 0);
        if (diff > 0) {
          changed += diff;
          touchedSessions.add(s);
        }
      }
    }
    if (countDrift) {
      const driftedRows = ctx
        .stmt(
          `SELECT s.wxid
           FROM sessions s
           WHERE s.starred_count != (
             SELECT COUNT(*) FROM messages m WHERE m.sess_wxid = s.wxid AND m.starred = 1
           )`
        )
        .all() as Array<{ wxid: string }>;
      for (const d of driftedRows) {
        touchedSessions.add(d.wxid);
      }
    }
    for (const sessWxid of touchedSessions) {
      recalculateSessionStarCountRepo(ctx, sessWxid);
    }
  });

  return changed;
}

/**
 * 单事务批量恢复星标消息并重算相关会话的 starred_count，替代逐条写入带来的 2N 次 WAL 提交。
 */
export function restoreStarsBatchRepo(
  ctx: AccountRepoContext,
  stars: Record<string, string[]>
): number {
  const entries = Object.entries(stars).filter(
    ([sessWxid, msgIds]) => Boolean(sessWxid) && Array.isArray(msgIds) && msgIds.length > 0
  );
  if (entries.length === 0) return 0;

  const markStarStmt = ctx.stmt(
    "UPDATE messages SET starred = 1 WHERE sess_wxid = ? AND msg_id = ? AND starred = 0"
  );
  let updated = 0;

  withTransaction(ctx.db, () => {
    for (const [sessWxid, msgIds] of entries) {
      let sessChanged = false;
      for (const msgId of msgIds) {
        if (!msgId) continue;
        const res = markStarStmt.run(sessWxid, msgId);
        const changes = Number(res.changes ?? 0);
        if (changes > 0) {
          updated += changes;
          sessChanged = true;
        }
      }
      if (sessChanged) {
        recalculateSessionStarCountRepo(ctx, sessWxid);
      }
    }
  });

  return updated;
}

/** Return all starred message IDs grouped by session directly from authoritative `AccountDb`. */
export function getAllStarredBySessionRepo(ctx: AccountRepoContext): Record<string, string[]> {
  const rows = ctx
    .stmt("SELECT sess_wxid, msg_id FROM messages WHERE starred = 1")
    .all() as Array<{ sess_wxid: string; msg_id: string }>;
  const grouped: Record<string, string[]> = {};
  for (const r of rows) {
    (grouped[r.sess_wxid] ??= []).push(r.msg_id);
  }
  return grouped;
}

/** Return per-session starred message counts directly from authoritative `AccountDb`. */
export function getStarredCountsBySessionRepo(ctx: AccountRepoContext): Map<string, number> {
  const rows = ctx
    .stmt("SELECT sess_wxid, COUNT(*) AS cnt FROM messages WHERE starred = 1 GROUP BY sess_wxid")
    .all() as Array<{ sess_wxid: string; cnt: number }>;
  const map = new Map<string, number>();
  for (const r of rows) {
    map.set(r.sess_wxid, Number(r.cnt ?? 0));
  }
  return map;
}

/** Return the set of starred message IDs for a session. */
export function getStarredSetRepo(ctx: AccountRepoContext, sessWxid: string): Set<string> {
  const rows = ctx
    .stmt("SELECT msg_id FROM messages WHERE sess_wxid = ? AND starred = 1")
    .all(sessWxid) as Array<{ msg_id: string }>;
  return new Set(rows.map((r) => r.msg_id));
}

/**
 * 按消息 ID 或 new_msg_ids 查询语音消息的缓存播放地址与源路径参数。
 */
export function findVoiceMetaRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  msgIdOrNewIds: string
): { id: string; media_url?: string; voice_src?: string; new_msg_ids?: string } | null {
  if (!sessWxid || !msgIdOrNewIds) return null;
  const direct = ctx.stmt(`
    SELECT m.msg_id, m.media_url, e.extra_json
    FROM messages m
    LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
    WHERE m.sess_wxid = ? AND m.msg_id = ?
    LIMIT 1
  `).get(sessWxid, msgIdOrNewIds) as
    | { msg_id: string; media_url: string; extra_json?: string | null }
    | undefined;
  if (direct) {
    const extra = parseVoiceExtra(direct.extra_json);
    return {
      id: direct.msg_id,
      media_url: direct.media_url || undefined,
      voice_src: extra.voice_src,
      new_msg_ids: extra.new_msg_ids,
    };
  }

  const voiceRows = ctx.stmt(`
    SELECT m.msg_id, m.media_url, e.extra_json
    FROM messages m
    LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
    WHERE m.sess_wxid = ? AND m.msg_type = 34
  `).all(sessWxid) as Array<{ msg_id: string; media_url: string; extra_json?: string | null }>;
  for (const r of voiceRows) {
    const extra = parseVoiceExtra(r.extra_json);
    if (extra.new_msg_ids === msgIdOrNewIds) {
      return {
        id: r.msg_id,
        media_url: r.media_url || undefined,
        voice_src: extra.voice_src,
        new_msg_ids: extra.new_msg_ids,
      };
    }
  }
  return null;
}

/**
 * 列出尚未完成 MP3 转码或可预热缓存的语音消息（msg_type=34）。
 */
export function listVoiceCandidatesRepo(
  ctx: AccountRepoContext,
  sessWxid?: string,
  limit = 500
): Array<{
  sess_wxid: string;
  msg_id: string;
  media_url: string;
  voice_src?: string;
  new_msg_ids?: string;
}> {
  const safeLimit = Math.max(1, Math.min(limit, 5000));
  const sql = sessWxid
    ? `
      SELECT m.sess_wxid, m.msg_id, m.media_url, e.extra_json
      FROM messages m
      LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
      WHERE m.sess_wxid = ? AND m.msg_type = 34
      ORDER BY (CASE WHEN m.media_url = '' OR LOWER(m.media_url) LIKE '%.aud%' THEN 0 ELSE 1 END) ASC, m.create_time DESC
      LIMIT ?
    `
    : `
      SELECT m.sess_wxid, m.msg_id, m.media_url, e.extra_json
      FROM messages m
      LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
      WHERE m.msg_type = 34
      ORDER BY (CASE WHEN m.media_url = '' OR LOWER(m.media_url) LIKE '%.aud%' THEN 0 ELSE 1 END) ASC, m.create_time DESC
      LIMIT ?
    `;
  const rows = (sessWxid ? ctx.stmt(sql).all(sessWxid, safeLimit) : ctx.stmt(sql).all(safeLimit)) as Array<{
    sess_wxid: string;
    msg_id: string;
    media_url: string;
    extra_json?: string | null;
  }>;
  return rows.map((r) => {
    const extra = parseVoiceExtra(r.extra_json);
    return {
      sess_wxid: r.sess_wxid,
      msg_id: r.msg_id,
      media_url: r.media_url,
      voice_src: extra.voice_src,
      new_msg_ids: extra.new_msg_ids,
    };
  });
}

/**
 * 按会话与消息 ID 查询文件附件消息的完整元数据与缓存媒体地址。
 */
export function findFileMessageMetaRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  msgId: string
): FileMessageMeta | null {
  if (!sessWxid || !msgId) return null;
  const row = ctx.stmt(`
    SELECT m.msg_id, m.sess_wxid, m.msg_type, m.sub_type, m.create_time,
           m.content, m.media_url, m.thumb_url, m.file_name, m.file_size, e.extra_json
    FROM messages m
    LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
    WHERE m.sess_wxid = ? AND m.msg_id = ?
    LIMIT 1
  `).get(sessWxid, msgId) as
    | {
        msg_id: string;
        sess_wxid: string;
        msg_type: number;
        sub_type: string;
        create_time: number;
        content: string;
        media_url: string;
        thumb_url: string;
        file_name: string;
        file_size: number;
        extra_json?: string | null;
      }
    | undefined;
  if (!row) return null;

  let extraExt = "";
  let duration = 0;
  if (row.extra_json) {
    try {
      const extra = JSON.parse(row.extra_json) as {
        file_ext?: string;
        duration?: number | string;
      };
      if (typeof extra.file_ext === "string") {
        extraExt = extra.file_ext.trim().replace(/^\./, "").toLowerCase();
      }
      const parsedDuration = Number(extra.duration ?? 0);
      if (Number.isFinite(parsedDuration) && parsedDuration > 0) {
        duration = parsedDuration;
      }
    } catch {
      extraExt = "";
    }
  }

  const fileName = row.file_name || row.content || `file_${row.msg_id}`;
  const extFromName = path.extname(fileName).replace(/^\./, "").toLowerCase();
  return {
    id: row.msg_id,
    sess_wxid: row.sess_wxid,
    msg_type: row.msg_type,
    sub_type: row.sub_type || "",
    file_name: fileName,
    file_size: Number(row.file_size || 0),
    file_ext: extraExt || extFromName,
    media_url: row.media_url || "",
    thumb_url: row.thumb_url || "",
    duration,
    create_time: Number(row.create_time || 0),
  };
}

/**
 * 持久化缓存的语音文件路径，避免重复解析。
 */
export function updateMessageMediaUrlRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  msgIdOrNewIds: string,
  mediaUrl: string
): boolean {
  if (!sessWxid || !msgIdOrNewIds || !mediaUrl) return false;
  const found = findVoiceMetaRepo(ctx, sessWxid, msgIdOrNewIds);
  const targetId = found?.id ?? msgIdOrNewIds;
  const res = ctx
    .stmt("UPDATE messages SET media_url = ? WHERE sess_wxid = ? AND msg_id = ?")
    .run(mediaUrl, sessWxid, targetId);
  return Number(res.changes) > 0;
}

/** Delete a single message and roll back daily_stats and session summary counters. */
export function deleteMessageRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  msgId: string
): boolean {
  const row = ctx.stmt(`
    SELECT rowid, msg_type, category, create_time, ymd, hour, is_sent, speak, content, file_size, starred
    FROM messages
    WHERE sess_wxid = ? AND msg_id = ?
  `).get(sessWxid, msgId) as
    | {
        rowid: number;
        msg_type: number;
        category: string;
        create_time: number;
        ymd: string;
        hour: number;
        is_sent: number;
        speak: string;
        content: string;
        file_size: number;
        starred: number;
      }
    | undefined;
  if (!row) return false;

  const estSize = estimateMessageSize({
    content: row.content,
    file_size: row.file_size,
    msg_type: row.msg_type,
  });
  const isReceived = row.is_sent === 0 && row.speak !== "system" ? 1 : 0;
  const chars = row.msg_type === 1 ? row.content.length : 0;
  const mediaBytes = row.msg_type !== 1 && row.msg_type !== 10000 ? estSize : 0;
  const sentChars = row.is_sent ? chars : 0;
  const sentMediaBytes = row.is_sent ? mediaBytes : 0;

  withTransaction(ctx.db, () => {
    ctx.stmt("DELETE FROM messages WHERE rowid = ?").run(row.rowid);
    ctx.stmt(`
      UPDATE daily_stats SET
        total_count = MAX(0, total_count - 1),
        sent_count = MAX(0, sent_count - ?),
        received_count = MAX(0, received_count - ?),
        char_count = MAX(0, char_count - ?),
        media_bytes = MAX(0, media_bytes - ?),
        sent_char_count = MAX(0, sent_char_count - ?),
        sent_media_bytes = MAX(0, sent_media_bytes - ?)
      WHERE sess_wxid = ? AND ymd = ? AND hour = ? AND category = ? AND msg_type = ?
    `).run(
      row.is_sent,
      isReceived,
      chars,
      mediaBytes,
      sentChars,
      sentMediaBytes,
      sessWxid,
      row.ymd,
      row.hour,
      row.category,
      row.msg_type
    );
    ctx.stmt("DELETE FROM daily_stats WHERE sess_wxid = ? AND total_count <= 0").run(sessWxid);

    const summary = ctx.stmt(`
      SELECT COUNT(*) AS cnt,
             COALESCE(MIN(create_time), 0) AS first_t,
             COALESCE(MAX(create_time), 0) AS last_t
      FROM messages WHERE sess_wxid = ?
    `).get(sessWxid) as { cnt: number; first_t: number; last_t: number };
    const latest = ctx
      .stmt("SELECT content, msg_type FROM messages WHERE sess_wxid = ? ORDER BY create_time DESC, rowid DESC LIMIT 1")
      .get(sessWxid) as { content: string; msg_type: number } | undefined;

    ctx.stmt(`
      UPDATE sessions SET
        msg_count = ?,
        gateway_total = CASE WHEN gateway_total > ? THEN ? ELSE gateway_total END,
        size_bytes = MAX(0, size_bytes - ?),
        starred_count = MAX(0, starred_count - ?),
        first_msg_time = ?,
        last_msg_time = ?,
        last_msg_content = ?,
        last_msg_type = ?,
        updated_at = ?
      WHERE wxid = ?
    `).run(
      Number(summary.cnt),
      Number(summary.cnt),
      Number(summary.cnt),
      estSize,
      row.starred ? 1 : 0,
      Number(summary.first_t),
      Number(summary.last_t),
      latest?.content ?? "",
      Number(latest?.msg_type ?? 1),
      Math.floor(Date.now() / 1000),
      sessWxid
    );

    ctx.bumpDataVersion();
  });

  return true;
}

/** Delete an entire session along with its messages, daily_stats, members, and watermarks. */
export function deleteSessionRepo(ctx: AccountRepoContext, sessWxid: string): boolean {
  const exists = getSessionRowRepo(ctx, sessWxid);
  if (!exists) return false;
  withTransaction(ctx.db, () => {
    ctx.stmt("DELETE FROM messages WHERE sess_wxid = ?").run(sessWxid);
    ctx.stmt("DELETE FROM daily_stats WHERE sess_wxid = ?").run(sessWxid);
    ctx.stmt("DELETE FROM group_members WHERE sess_wxid = ?").run(sessWxid);
    ctx.stmt("DELETE FROM sync_cursors WHERE sess_wxid = ?").run(sessWxid);
    ctx.stmt("DELETE FROM sessions WHERE wxid = ?").run(sessWxid);
    ctx.bumpDataVersion();
  });
  return true;
}

/** Record a completed or cancelled backup history entry and update account meta timestamps. */
export function addBackupHistoryRepo(ctx: AccountRepoContext, item: BackupHistoryItem): void {
  ctx.stmt(`
    INSERT OR REPLACE INTO backup_history (
      id, time, mode, session_ids_json, session_count, message_count,
      added_messages, size_bytes, media_types_json, date_start, date_end, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    item.id,
    item.time,
    item.mode,
    JSON.stringify(item.session_ids ?? []),
    item.session_count,
    item.message_count,
    item.added_messages,
    item.size_bytes,
    JSON.stringify(item.media_types ?? []),
    item.date_start ?? null,
    item.date_end ?? null,
    item.status
  );
  ctx.setMetaNumber("last_time", Math.max(ctx.getMetaNumber("last_time"), item.time));
  if (item.size_bytes > 0) {
    ctx.setMetaNumber("last_size", item.size_bytes);
  }
}

/** Read recent backup history items ordered newest first. */
export function getBackupHistoryRepo(ctx: AccountRepoContext, limit = 30): BackupHistoryItem[] {
  const rows = ctx
    .stmt(
      `SELECT id, time, mode, session_ids_json, session_count, message_count,
              added_messages, size_bytes, media_types_json, date_start, date_end, status
       FROM backup_history
       ORDER BY time DESC
       LIMIT ?`
    )
    .all(limit) as Array<{
    id: string;
    time: number;
    mode: "full" | "incremental" | "selective";
    session_ids_json: string;
    session_count: number;
    message_count: number;
    added_messages: number;
    size_bytes: number;
    media_types_json: string;
    date_start: string | null;
    date_end: string | null;
    status: "completed" | "cancelled";
  }>;
  return rows.map((r) => ({
    id: r.id,
    time: Number(r.time),
    mode: r.mode,
    session_ids: ctx.safeParseStringArray(r.session_ids_json),
    session_count: Number(r.session_count),
    message_count: Number(r.message_count),
    added_messages: Number(r.added_messages),
    size_bytes: Number(r.size_bytes),
    media_types: ctx.safeParseStringArray(r.media_types_json),
    ...(r.date_start ? { date_start: r.date_start } : {}),
    ...(r.date_end ? { date_end: r.date_end } : {}),
    status: r.status,
  }));
}
