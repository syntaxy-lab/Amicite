import type { SQLInputValue } from "node:sqlite";
import type { AccountRepoContext } from "./accountRepoContext.js";
import { parseDateEnd, parseDateStart, type RawMessageRow } from "./helpers.js";
import type { StoredMessage } from "./types.js";

function buildExportWhere(
  ctx: AccountRepoContext,
  opts: {
    sessionIds?: string[];
    messageIds?: string[];
    dateStart?: string;
    dateEnd?: string;
    msgTypes?: number[];
    keyword?: string;
    includeSystem?: boolean;
  }
): { ftsJoinSql: string; whereSql: string; params: SQLInputValue[] } {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  let ftsJoinSql = "";

  if (Array.isArray(opts.sessionIds)) {
    if (opts.sessionIds.length === 0) {
      where.push("1 = 0");
    } else {
      const ph = opts.sessionIds.map(() => "?").join(",");
      where.push(`m.sess_wxid IN (${ph})`);
      params.push(...opts.sessionIds);
    }
  }
  if (Array.isArray(opts.messageIds) && opts.messageIds.length > 0) {
    const ph = opts.messageIds.map(() => "?").join(",");
    where.push(`m.msg_id IN (${ph})`);
    params.push(...opts.messageIds);
  }
  if (opts.includeSystem === false) {
    where.push("m.msg_type != 10000");
  }
  const startTs = parseDateStart(opts.dateStart);
  if (startTs !== null) {
    where.push("m.create_time >= ?");
    params.push(startTs);
  }
  const endTs = parseDateEnd(opts.dateEnd);
  if (endTs !== null) {
    where.push("m.create_time <= ?");
    params.push(endTs);
  }
  if (Array.isArray(opts.msgTypes)) {
    if (opts.msgTypes.length === 0) {
      where.push("1 = 0");
    } else {
      const ph = opts.msgTypes.map(() => "?").join(",");
      where.push(`m.msg_type IN (${ph})`);
      params.push(...opts.msgTypes);
    }
  }
  const kwRaw = (opts.keyword ?? "").trim();
  if (kwRaw) {
    const kwFilter = ctx.buildKeywordSearchClause(kwRaw, []);
    if (kwFilter.useFts) {
      ftsJoinSql = "INNER JOIN messages_fts f ON f.rowid = m.rowid";
    }
    where.push(kwFilter.clause);
    params.push(...kwFilter.params);
  }

  return {
    ftsJoinSql,
    whereSql: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "",
    params,
  };
}

/** Count matching sessions and messages prior to streaming export. */
export function countExportMessagesRepo(
  ctx: AccountRepoContext,
  opts: {
    sessionIds?: string[];
    messageIds?: string[];
    dateStart?: string;
    dateEnd?: string;
    msgTypes?: number[];
    keyword?: string;
    includeSystem?: boolean;
  }
): {
  sessions: Array<{
    wxid: string;
    name: string;
    nickname: string;
    remark: string;
    isgroup: boolean;
    message_count: number;
  }>;
  totalMessages: number;
} {
  const { ftsJoinSql, whereSql, params } = buildExportWhere(ctx, opts);
  const rows = ctx.stmt(`
    SELECT m.sess_wxid,
           COALESCE(NULLIF(s.remark, ''), NULLIF(s.nickname, ''), m.sess_wxid) AS name,
           COALESCE(s.nickname, m.sess_wxid) AS nickname,
           COALESCE(s.remark, '') AS remark,
           COALESCE(s.isgroup, 0) AS isgroup,
           COUNT(*) AS cnt
    FROM messages m
    ${ftsJoinSql}
    LEFT JOIN sessions s ON s.wxid = m.sess_wxid
    ${whereSql}
    GROUP BY m.sess_wxid
    ORDER BY MAX(m.create_time) DESC
  `).all(...params) as Array<{
    sess_wxid: string;
    name: string;
    nickname: string;
    remark: string;
    isgroup: number;
    cnt: number;
  }>;

  const sessions = rows.map((r) => ({
    wxid: r.sess_wxid,
    name: r.name,
    nickname: r.nickname,
    remark: r.remark,
    isgroup: Boolean(r.isgroup),
    message_count: Number(r.cnt),
  }));
  const totalMessages = sessions.reduce((sum, s) => sum + s.message_count, 0);
  return { sessions, totalMessages };
}

/** Stream hydrated export messages for a single session without materializing full arrays. */
export function* iterateExportSessionMessagesRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  opts: {
    messageIds?: string[];
    dateStart?: string;
    dateEnd?: string;
    msgTypes?: number[];
    keyword?: string;
    includeSystem?: boolean;
    order?: "asc" | "desc";
  }
): IterableIterator<StoredMessage> {
  const { ftsJoinSql, whereSql, params } = buildExportWhere(ctx, {
    ...opts,
    sessionIds: [sessWxid],
  });
  const orderSql =
    opts.order === "desc"
      ? "ORDER BY m.create_time DESC, m.rowid DESC"
      : "ORDER BY m.create_time ASC, m.rowid ASC";
  const hydrateRow = ctx.createRowHydrator();
  // Finish each statement before handing rows to the async stream. Concurrent
  // exports can then reuse the prepared statement without resetting a live cursor.
  const limit = 200;
  const max = ctx.stmt("SELECT MAX(rowid) AS id FROM messages").get()?.id;
  if (max == null) return;
  const comparison = opts.order === "desc" ? "<" : ">";
  let cursor: SQLInputValue[] = [];
  while (true) {
    const seek = cursor.length ? `AND (m.create_time, m.rowid) ${comparison} (?, ?)` : "";
    const rows = ctx.stmt(`
      SELECT m.rowid, m.sess_wxid, m.msg_id, m.msg_type, m.sub_type, m.category, m.create_time,
             m.speak, ${ctx.enrichedSpeakSelectSql}, m.content,
             m.media_url, m.thumb_url, m.file_name, m.file_size, m.starred, e.extra_json
      FROM messages m
      ${ftsJoinSql}
      LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
      ${ctx.enrichedSpeakJoinSql}
      ${whereSql} AND m.rowid <= ? ${seek}
      ${orderSql}
      LIMIT ?
    `).all(...params, max, ...cursor, limit) as unknown as RawMessageRow[];
    for (const row of rows) yield hydrateRow(row);
    const last = rows.at(-1);
    if (rows.length < limit || !last) break;
    cursor = [last.create_time, last.rowid];
  }
}

/**
 * 单次 SQL 聚合统计选择性备份命中的会话与消息数量，避免把消息全量水合为 JS 对象。
 */
export function summarizeFilteredBackupRepo(
  ctx: AccountRepoContext,
  opts: {
    sessionIds?: string[];
    mediaTypes?: string[];
    dateStart?: string;
    dateEnd?: string;
  }
): { sessionIds: string[]; totalMessages: number } {
  const where: string[] = [];
  const params: SQLInputValue[] = [];

  if (Array.isArray(opts.sessionIds)) {
    if (opts.sessionIds.length === 0) {
      return { sessionIds: [], totalMessages: 0 };
    }
    where.push(`sess_wxid IN (${opts.sessionIds.map(() => "?").join(",")})`);
    params.push(...opts.sessionIds);
  }

  const startTs = parseDateStart(opts.dateStart);
  if (startTs !== null) {
    where.push("create_time >= ?");
    params.push(startTs);
  }
  const endTs = parseDateEnd(opts.dateEnd);
  if (endTs !== null) {
    where.push("create_time <= ?");
    params.push(endTs);
  }

  if (Array.isArray(opts.mediaTypes)) {
    const normalized = new Set(opts.mediaTypes.map((m) => m.toLowerCase()));
    if (normalized.size === 0) {
      return { sessionIds: [], totalMessages: 0 };
    }
    const cats = new Set<string>();
    for (const item of normalized) {
      if (item === "text") {
        cats.add("text");
      } else if (
        item === "image" ||
        item === "video" ||
        item === "voice" ||
        item === "file" ||
        item === "link" ||
        item === "location" ||
        item === "other"
      ) {
        cats.add(item);
      }
    }
    if (normalized.has("other")) {
      cats.add("location");
    }
    if (normalized.has("text")) {
      cats.add("other");
    }
    if (cats.size === 0) {
      return { sessionIds: [], totalMessages: 0 };
    }
    const catList = [...cats];
    where.push(`category IN (${catList.map(() => "?").join(",")})`);
    params.push(...catList);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const rows = ctx.stmt(`
    SELECT sess_wxid, COUNT(*) AS cnt
    FROM messages
    ${whereSql}
    GROUP BY sess_wxid
    HAVING cnt > 0
  `).all(...params) as Array<{ sess_wxid: string; cnt: number }>;

  const sessionIds: string[] = [];
  let totalMessages = 0;
  for (const r of rows) {
    sessionIds.push(r.sess_wxid);
    totalMessages += Number(r.cnt);
  }
  return { sessionIds, totalMessages };
}
