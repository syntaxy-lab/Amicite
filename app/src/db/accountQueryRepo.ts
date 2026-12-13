import type { SQLInputValue } from "node:sqlite";
import { getSessionRowRepo } from "./accountDirectoryQueryRepo.js";
import type { AccountRepoContext } from "./accountRepoContext.js";
import { isGroupWxid, parseDateEnd, parseDateStart, type RawMessageRow } from "./helpers.js";
import type { MediaCategory, StoredMessage } from "./types.js";

export {
  getContactsCountRepo,
  getIncrementalWatermarkSummaryRepo,
  getSessionRowRepo,
  getSummaryRepo,
  hasStoredGroupMembersRepo,
  queryAvailableYearsRepo,
  queryFriendsRepo,
  queryGroupMembersRepo,
  querySessionDatesRepo,
  querySessionListRepo,
  type IncrementalWatermarkSummary,
} from "./accountDirectoryQueryRepo.js";

export {
  countExportMessagesRepo,
  iterateExportSessionMessagesRepo,
  summarizeFilteredBackupRepo,
} from "./accountExportQueryRepo.js";

/** Query paginated/cursor-windowed messages for a session with FTS5, locate, and tail support. */
export function queryMessagesRepo(
  ctx: AccountRepoContext,
  sessWxid: string,
  opts: {
    page?: number;
    size?: number;
    msgType?: number | string;
    category?: string;
    q?: string;
    sender?: string;
    date?: string;
    dateStart?: string;
    dateEnd?: string;
    starred?: boolean;
    order?: "asc" | "desc";
    locateId?: string;
    tail?: boolean;
    cursorTime?: number;
    cursorRowid?: number;
    direction?: "before" | "after";
  } = {}
) {
  const sess = getSessionRowRepo(ctx, sessWxid);
  if (!sess) {
    return {
      total: 0,
      page: 1,
      start_page: 1,
      end_page: 1,
      located: false,
      located_index: -1,
      chats: [] as StoredMessage[],
      name: "",
      remark: "",
      isgroup: isGroupWxid(sessWxid),
      type_counts: {} as Record<string, number>,
    };
  }

  const catRows = ctx.stmt(`
    SELECT category, COUNT(*) AS cnt, SUM(starred) AS starred_cnt
    FROM messages
    WHERE sess_wxid = ?
    GROUP BY category
  `).all(sessWxid) as Array<{ category: string; cnt: number; starred_cnt: number }>;

  const typeCounts: Record<string, number> = {
    all: 0,
    text: 0,
    image: 0,
    video: 0,
    voice: 0,
    file: 0,
    link: 0,
    location: 0,
    starred: 0,
  };
  for (const r of catRows) {
    const cnt = Number(r.cnt ?? 0);
    typeCounts.all = (typeCounts.all ?? 0) + cnt;
    if (r.category in typeCounts) {
      typeCounts[r.category] = (typeCounts[r.category] ?? 0) + cnt;
    }
    typeCounts.starred = (typeCounts.starred ?? 0) + Number(r.starred_cnt ?? 0);
  }

  const where: string[] = ["m.sess_wxid = ?"];
  const params: SQLInputValue[] = [sessWxid];
  let ftsJoinSql = "";
  let hasExtraFilters = false;

  if (opts.category && opts.category !== "all") {
    hasExtraFilters = true;
    if (opts.category === "starred") {
      where.push("m.starred = 1");
    } else {
      where.push("m.category = ?");
      params.push(opts.category);
    }
  }

  if (opts.msgType !== undefined && opts.msgType !== "" && opts.msgType !== 0) {
    const mt = Number(opts.msgType);
    if (Number.isFinite(mt) && mt > 0) {
      hasExtraFilters = true;
      where.push("m.msg_type = ?");
      params.push(mt);
    }
  }

  if (opts.sender && opts.sender.trim()) {
    hasExtraFilters = true;
    where.push("m.speak = ?");
    params.push(opts.sender.trim());
  }

  const singleDate = opts.date?.trim();
  const dateStartTrimmed = opts.dateStart?.trim();
  const dateEndTrimmed = opts.dateEnd?.trim();
  if (singleDate) {
    hasExtraFilters = true;
    where.push("m.ymd = ?");
    params.push(singleDate);
  } else if (
    dateStartTrimmed &&
    dateEndTrimmed &&
    dateStartTrimmed === dateEndTrimmed &&
    /^\d{4}-\d{2}-\d{2}$/.test(dateStartTrimmed)
  ) {
    hasExtraFilters = true;
    where.push("m.ymd = ?");
    params.push(dateStartTrimmed);
  } else {
    const startTs = parseDateStart(dateStartTrimmed);
    if (startTs !== null) {
      hasExtraFilters = true;
      where.push("m.create_time >= ?");
      params.push(startTs);
    }
    const endTs = parseDateEnd(dateEndTrimmed);
    if (endTs !== null) {
      hasExtraFilters = true;
      where.push("m.create_time <= ?");
      params.push(endTs);
    }
  }

  if (opts.starred) {
    hasExtraFilters = true;
    where.push("m.starred = 1");
  }

  const q = (opts.q ?? "").trim();
  if (q) {
    hasExtraFilters = true;
    const kwFilter = ctx.buildKeywordSearchClause(q, []);
    if (kwFilter.useFts) {
      ftsJoinSql = "INNER JOIN messages_fts f ON f.rowid = m.rowid";
    }
    where.push(kwFilter.clause);
    params.push(...kwFilter.params);
  }

  const joinSql = ftsJoinSql
    ? `${ftsJoinSql} LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid ${ctx.enrichedSpeakJoinSql}`
    : `LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid ${ctx.enrichedSpeakJoinSql}`;
  const whereSql = `WHERE ${where.join(" AND ")}`;
  let total = typeCounts.all ?? 0;
  if (hasExtraFilters) {
    const countRow = ctx.stmt(
      `SELECT COUNT(*) AS cnt FROM messages m ${ftsJoinSql} ${whereSql}`
    ).get(...params) as { cnt: number };
    total = Number(countRow?.cnt ?? 0);
  }

  const size = Math.max(1, Math.min(500, opts.size ?? 100));
  const isDesc = opts.order === "desc";
  const totalPages = Math.max(1, Math.ceil(total / size));
  let page = Math.max(1, opts.page ?? 1);
  let startPage = page;
  let endPage = page;
  let located = false;
  let locatedIndex = -1;

  if (opts.locateId && opts.locateId.trim()) {
    const target = ctx.stmt(
      "SELECT rowid, create_time FROM messages WHERE sess_wxid = ? AND msg_id = ?"
    ).get(sessWxid, opts.locateId.trim()) as { rowid: number; create_time: number } | undefined;
    if (target) {
      const cmpSql = isDesc
        ? "(m.create_time > ? OR (m.create_time = ? AND m.rowid > ?))"
        : "(m.create_time < ? OR (m.create_time = ? AND m.rowid < ?))";
      const rankRow = ctx.stmt(
        `SELECT COUNT(*) AS pos FROM messages m ${ftsJoinSql} ${whereSql} AND ${cmpSql}`
      ).get(...params, target.create_time, target.create_time, target.rowid) as { pos: number };
      locatedIndex = Number(rankRow?.pos ?? 0);
      page = Math.floor(locatedIndex / size) + 1;
      const localIdx = locatedIndex % size;
      startPage = localIdx < 10 && page > 1 ? page - 1 : page;
      endPage = size - localIdx <= 10 && page < totalPages ? page + 1 : page;
      located = true;
    }
  } else if (opts.tail && total > 0) {
    page = totalPages;
    const remainder = total % size === 0 ? size : total % size;
    startPage = totalPages > 1 && remainder < size ? totalPages - 1 : totalPages;
    endPage = totalPages;
  } else if (!opts.cursorTime && total > 0 && page > totalPages) {
    page = totalPages;
    startPage = page;
    endPage = page;
  }

  let rows: RawMessageRow[];
  const tailFast =
    Boolean(opts.tail) &&
    !located &&
    total > 0 &&
    (opts.cursorTime === undefined || opts.cursorRowid === undefined);
  if (
    opts.cursorTime !== undefined &&
    opts.cursorRowid !== undefined &&
    (opts.direction === "before" || opts.direction === "after")
  ) {
    const fetchBefore = opts.direction === "before";
    const cursorWhere = fetchBefore
      ? "(m.create_time < ? OR (m.create_time = ? AND m.rowid < ?))"
      : "(m.create_time > ? OR (m.create_time = ? AND m.rowid > ?))";
    const cursorOrder = fetchBefore
      ? "ORDER BY m.create_time DESC, m.rowid DESC"
      : "ORDER BY m.create_time ASC, m.rowid ASC";
    rows = ctx.stmt(`
      SELECT m.rowid, m.sess_wxid, m.msg_id, m.msg_type, m.sub_type, m.category, m.create_time,
             m.speak, ${ctx.enrichedSpeakSelectSql}, m.content,
             m.media_url, m.thumb_url, m.file_name, m.file_size, m.starred, e.extra_json
      FROM messages m
      ${joinSql}
      ${whereSql} AND ${cursorWhere}
      ${cursorOrder}
      LIMIT ?
    `).all(...params, opts.cursorTime, opts.cursorTime, opts.cursorRowid, size) as unknown as RawMessageRow[];
    if (fetchBefore !== isDesc) {
      rows.reverse();
    }
  } else if (tailFast) {
    const remainder = total % size === 0 ? size : total % size;
    const tailLimit = totalPages > 1 && remainder < size ? size + remainder : remainder;
    const revOrderSql = isDesc
      ? "ORDER BY m.create_time ASC, m.rowid ASC"
      : "ORDER BY m.create_time DESC, m.rowid DESC";
    rows = ctx.stmt(`
      SELECT m.rowid, m.sess_wxid, m.msg_id, m.msg_type, m.sub_type, m.category, m.create_time,
             m.speak, ${ctx.enrichedSpeakSelectSql}, m.content,
             m.media_url, m.thumb_url, m.file_name, m.file_size, m.starred, e.extra_json
      FROM messages m
      ${joinSql}
      ${whereSql}
      ${revOrderSql}
      LIMIT ?
    `).all(...params, tailLimit) as unknown as RawMessageRow[];
    rows.reverse();
  } else {
    const offset = (startPage - 1) * size;
    const windowLimit = (endPage - startPage + 1) * size;
    const orderSql = isDesc
      ? "ORDER BY m.create_time DESC, m.rowid DESC"
      : "ORDER BY m.create_time ASC, m.rowid ASC";
    rows = ctx.stmt(`
      SELECT m.rowid, m.sess_wxid, m.msg_id, m.msg_type, m.sub_type, m.category, m.create_time,
             m.speak, ${ctx.enrichedSpeakSelectSql}, m.content,
             m.media_url, m.thumb_url, m.file_name, m.file_size, m.starred, e.extra_json
      FROM messages m
      ${joinSql}
      ${whereSql}
      ${orderSql}
      LIMIT ? OFFSET ?
    `).all(...params, windowLimit, offset) as unknown as RawMessageRow[];
  }

  const hydrateRow = ctx.createRowHydrator();
  const chats = rows.map((r) => hydrateRow(r));
  const firstRow = chats[0];
  const lastRow = chats[chats.length - 1];

  return {
    total,
    page,
    start_page: startPage,
    end_page: endPage,
    located,
    located_index: locatedIndex,
    chats,
    name: sess.nickname || sessWxid,
    remark: sess.remark || "",
    isgroup: Boolean(sess.isgroup),
    member_count: Number(sess.member_count || 0),
    type_counts: typeCounts,
    next_cursor: lastRow ? { time: lastRow.create_time, rowid: lastRow.rowid } : null,
    prev_cursor: firstRow ? { time: firstRow.create_time, rowid: firstRow.rowid } : null,
  };
}

/** Execute cross-session or session-scoped FTS5/like search across stored messages. */
export function searchGlobalRepo(
  ctx: AccountRepoContext,
  opts: {
    q?: string;
    sess?: string;
    category?: string;
    dateStart?: string;
    dateEnd?: string;
    page?: number;
    size?: number;
  } = {}
) {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  let joinSql =
    "LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid LEFT JOIN sessions s ON s.wxid = m.sess_wxid";

  if (opts.sess && opts.sess !== "all") {
    where.push("m.sess_wxid = ?");
    params.push(opts.sess);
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

  if (opts.category && opts.category !== "all") {
    if (opts.category === "starred") {
      where.push("m.starred = 1");
    } else {
      where.push("m.category = ?");
      params.push(opts.category);
    }
  }

  const kw = (opts.q ?? "").trim();
  if (kw) {
    const kwFilter = ctx.buildKeywordSearchClause(kw, [
      "m.speak_display",
      "m.speak_name",
      "COALESCE(NULLIF(s.remark,''), s.nickname, m.sess_wxid)",
    ]);
    if (kwFilter.useFts) {
      joinSql =
        "INNER JOIN messages_fts f ON f.rowid = m.rowid LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid LEFT JOIN sessions s ON s.wxid = m.sess_wxid";
    }
    where.push(kwFilter.clause);
    params.push(...kwFilter.params);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const totalRow = ctx.stmt(
    `SELECT COUNT(*) AS cnt FROM messages m ${joinSql} ${whereSql}`
  ).get(...params) as { cnt: number };
  const total = Number(totalRow?.cnt ?? 0);

  const page = Math.max(1, opts.page ?? 1);
  const size = Math.max(1, Math.min(200, opts.size ?? 50));
  const offset = (page - 1) * size;

  const rows = ctx.stmt(`
    SELECT m.rowid, m.sess_wxid, m.msg_id, m.msg_type, m.sub_type, m.category, m.create_time,
           m.speak, ${ctx.enrichedSpeakSelectSql}, m.content,
           m.media_url, m.thumb_url, m.file_name, m.file_size, m.starred, e.extra_json,
           COALESCE(NULLIF(s.remark, ''), NULLIF(s.nickname, ''), m.sess_wxid) AS session_name,
           COALESCE(s.isgroup, 0) AS session_isgroup
    FROM messages m
    ${joinSql}
    ${ctx.enrichedSpeakJoinSql}
    ${whereSql}
    ORDER BY m.create_time DESC, m.rowid DESC
    LIMIT ? OFFSET ?
  `).all(...params, size, offset) as unknown as Array<
    RawMessageRow & { session_name: string; session_isgroup: number }
  >;

  const hydrateRow = ctx.createRowHydrator();
  const chats = rows.map((r) => ({
    ...hydrateRow(r),
    session_wxid: r.sess_wxid,
    session_name: r.session_name,
    session_isgroup: Boolean(r.session_isgroup),
  }));

  return { total, chats };
}

/** Query aggregated media gallery items and category counts. */
export function queryMediaGalleryRepo(
  ctx: AccountRepoContext,
  opts: {
    category?: string;
    sess?: string;
    q?: string;
    page?: number;
    size?: number;
  } = {}
) {
  const countWhere = ["m.category NOT IN ('text', 'other')"];
  const countParams: SQLInputValue[] = [];
  if (opts.sess && opts.sess !== "all") {
    countWhere.push("m.sess_wxid = ?");
    countParams.push(opts.sess);
  }

  const counts = { all: 0, image: 0, video: 0, file: 0, voice: 0, link: 0, location: 0 };
  const countRows = ctx.stmt(`
    SELECT m.category, COUNT(*) AS cnt
    FROM messages m
    WHERE ${countWhere.join(" AND ")}
    GROUP BY m.category
  `).all(...countParams) as Array<{ category: string; cnt: number }>;

  for (const r of countRows) {
    const cnt = Number(r.cnt ?? 0);
    counts.all += cnt;
    if (r.category in counts) {
      counts[r.category as keyof typeof counts] += cnt;
    }
  }

  const where = ["m.category NOT IN ('text', 'other')"];
  const params: SQLInputValue[] = [];
  let joinSql =
    "LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid LEFT JOIN sessions s ON s.wxid = m.sess_wxid";

  if (opts.sess && opts.sess !== "all") {
    where.push("m.sess_wxid = ?");
    params.push(opts.sess);
  }
  if (opts.category && opts.category !== "all") {
    where.push("m.category = ?");
    params.push(opts.category);
  }

  const kw = (opts.q ?? "").trim();
  if (kw) {
    const kwFilter = ctx.buildKeywordSearchClause(kw, [
      "COALESCE(NULLIF(s.remark,''), s.nickname, m.sess_wxid)",
    ]);
    if (kwFilter.useFts) {
      joinSql =
        "INNER JOIN messages_fts f ON f.rowid = m.rowid LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid LEFT JOIN sessions s ON s.wxid = m.sess_wxid";
    }
    where.push(kwFilter.clause);
    params.push(...kwFilter.params);
  }

  const whereSql = `WHERE ${where.join(" AND ")}`;
  const totalRow = ctx.stmt(
    `SELECT COUNT(*) AS cnt FROM messages m ${joinSql} ${whereSql}`
  ).get(...params) as { cnt: number };
  const total = Number(totalRow?.cnt ?? 0);

  const page = Math.max(1, opts.page ?? 1);
  const size = Math.max(1, Math.min(200, opts.size ?? 80));
  const offset = (page - 1) * size;

  const rows = ctx.stmt(`
    SELECT m.rowid, m.sess_wxid, m.msg_id, m.msg_type, m.sub_type, m.category, m.create_time,
           m.speak, ${ctx.enrichedSpeakSelectSql}, m.content,
           m.media_url, m.thumb_url, m.file_name, m.file_size, m.starred, e.extra_json,
           COALESCE(NULLIF(s.remark, ''), NULLIF(s.nickname, ''), m.sess_wxid) AS session_name
    FROM messages m
    ${joinSql}
    ${ctx.enrichedSpeakJoinSql}
    ${whereSql}
    ORDER BY m.create_time DESC, m.rowid DESC
    LIMIT ? OFFSET ?
  `).all(...params, size, offset) as unknown as Array<RawMessageRow & { session_name: string }>;

  const hydrateRow = ctx.createRowHydrator();
  const items = rows.map((r) => ({
    ...hydrateRow(r),
    category: r.category as MediaCategory,
    session_wxid: r.sess_wxid,
    session_name: r.session_name,
  }));

  return { total, items, counts };
}
