import type { SQLInputValue } from "node:sqlite";
import type { AccountRepoContext, SessionRowSummary } from "./accountRepoContext.js";
import { isDefinitePersonalWxid, isWecomWxid, officialSessionSql } from "./helpers.js";
import type { StoredGroupMember } from "./types.js";

/** Return total stored session/contact rows for the account. */
export function getContactsCountRepo(ctx: AccountRepoContext): number {
  const row = ctx.stmt("SELECT COUNT(*) AS cnt FROM sessions").get() as { cnt: number };
  return Number(row?.cnt ?? 0);
}

export interface IncrementalWatermarkSummary {
  latest_msg_time: number;
  last_backup_time: number;
  archived_sessions: number;
  archived_messages: number;
}

/** Compute high-level session/message/storage summary metrics for the account. */
export function getSummaryRepo(ctx: AccountRepoContext): {
  sessions_count: number;
  messages_count: number;
  last_time: number;
  last_size: number;
} {
  const sessRow = ctx.stmt(`
    SELECT
      COALESCE(SUM(CASE WHEN ${ctx.activeSessionSql} THEN 1 ELSE 0 END), 0) AS cnt,
      COALESCE(SUM(MAX(msg_count, gateway_total)), 0) AS msgs,
      COALESCE(SUM(size_bytes), 0) AS sz
    FROM sessions
  `).get() as { cnt: number; msgs: number; sz: number };
  const lastTime = ctx.getMetaNumber("last_time");
  const lastSize = ctx.getMetaNumber("last_size");
  return {
    sessions_count: Number(sessRow?.cnt ?? 0),
    messages_count: Number(sessRow?.msgs ?? 0),
    last_time: lastTime,
    last_size: lastSize || Number(sessRow?.sz ?? 0),
  };
}

/** Compute true newest archived message timestamp and counts for incremental phone backup guidance. */
export function getIncrementalWatermarkSummaryRepo(
  ctx: AccountRepoContext
): IncrementalWatermarkSummary {
  const row = ctx.stmt(`
    SELECT
      COALESCE(SUM(CASE WHEN ${ctx.activeSessionSql} AND msg_count > 0 THEN 1 ELSE 0 END), 0) AS archived_sessions,
      COALESCE(SUM(msg_count), 0) AS archived_messages,
      COALESCE(MAX(CASE WHEN msg_count > 0 THEN last_msg_time ELSE 0 END), 0) AS max_sess_time
    FROM sessions
  `).get() as {
    archived_sessions: number;
    archived_messages: number;
    max_sess_time: number;
  };
  const cursorRow = ctx.stmt(`
    SELECT COALESCE(MAX(newest_msg_time), 0) AS max_cursor_time
    FROM sync_cursors
  `).get() as { max_cursor_time: number };
  const latestMsgTime = Math.max(
    Number(row?.max_sess_time ?? 0),
    Number(cursorRow?.max_cursor_time ?? 0)
  );
  return {
    latest_msg_time: latestMsgTime,
    last_backup_time: ctx.getMetaNumber("last_time"),
    archived_sessions: Number(row?.archived_sessions ?? 0),
    archived_messages: Number(row?.archived_messages ?? 0),
  };
}

/** Query paginated session list with type filtering, search, and sorting. */
export function querySessionListRepo(
  ctx: AccountRepoContext,
  opts: {
    page?: number;
    size?: number;
    type?: string;
    q?: string;
    sort?: string;
  } = {}
) {
  const where: string[] = [ctx.activeSessionSql];
  const params: SQLInputValue[] = [];

  if (opts.type === "dm") {
    where.push(`isgroup = 0 AND NOT ${officialSessionSql()}`);
  } else if (opts.type === "group") {
    where.push("isgroup = 1");
  } else if (opts.type === "official") {
    where.push(officialSessionSql());
  } else if (opts.type === "personal") {
    where.push(`NOT ${officialSessionSql()}`);
  } else if (opts.type === "starred") {
    where.push("starred_count > 0");
  }

  const q = (opts.q ?? "").trim().toLowerCase();
  if (q) {
    const like = `%${q}%`;
    where.push(
      "(LOWER(nickname) LIKE ? OR LOWER(remark) LIKE ? OR LOWER(wxid) LIKE ? OR LOWER(last_msg_content) LIKE ?)"
    );
    params.push(like, like, like, like);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const totalRow = ctx.stmt(`SELECT COUNT(*) AS cnt FROM sessions ${whereSql}`).get(...params) as {
    cnt: number;
  };
  const total = Number(totalRow?.cnt ?? 0);

  let orderSql = "pinned DESC, last_msg_time DESC, wxid ASC";
  if (opts.sort === "count") {
    orderSql = "MAX(msg_count, gateway_total) DESC, last_msg_time DESC";
  } else if (opts.sort === "name") {
    orderSql = "LOWER(COALESCE(NULLIF(remark, ''), nickname, wxid)) ASC";
  }

  const page = Math.max(1, opts.page ?? 1);
  const size = Math.max(1, Math.min(5000, opts.size ?? 50));
  const offset = (page - 1) * size;

  const rows = ctx.stmt(`
    SELECT s.wxid, s.nickname, s.remark, s.small_head, s.alias, s.contact_type, s.isgroup, s.isquit,
           s.gender, s.region, s.signature, s.company, s.pinned,
           CASE WHEN s.isgroup = 1 THEN MAX(s.member_count, COALESCE(gm_counts.gm_cnt, 0)) ELSE s.member_count END AS member_count,
           MAX(s.msg_count, s.gateway_total) AS effective_total,
           s.size_bytes, s.first_msg_time, s.last_msg_time, s.last_msg_content, s.last_msg_type, s.starred_count
    FROM sessions s
    LEFT JOIN (
      SELECT sess_wxid, COUNT(*) AS gm_cnt
      FROM group_members
      GROUP BY sess_wxid
    ) gm_counts ON gm_counts.sess_wxid = s.wxid
    ${whereSql}
    ORDER BY ${orderSql}
    LIMIT ? OFFSET ?
  `).all(...params, size, offset) as Array<{
    wxid: string;
    nickname: string;
    remark: string;
    small_head: string;
    alias: string;
    contact_type: number;
    isgroup: number;
    isquit: number;
    gender: number;
    region: string;
    signature: string;
    company: string;
    pinned: number;
    member_count: number;
    effective_total: number;
    size_bytes: number;
    first_msg_time: number;
    last_msg_time: number;
    last_msg_content: string;
    last_msg_type: number;
    starred_count: number;
  }>;

  const sess = rows.map((r) => ({
    wxid: r.wxid,
    nickname: r.nickname || r.wxid,
    remark: r.remark || undefined,
    small_head: r.small_head || undefined,
    alias: r.alias || undefined,
    end_time: Number(r.last_msg_time),
    start_time: Number(r.first_msg_time),
    display_content: r.last_msg_content,
    last_msg_type: Number(r.last_msg_type),
    contact_type: Number(r.contact_type),
    total: Number(r.effective_total),
    isgroup: Boolean(r.isgroup),
    pinned: Boolean(r.pinned),
    member_count: Number(r.member_count),
    size_bytes: Number(r.size_bytes),
    starred_count: Number(r.starred_count),
    region: r.region || undefined,
    signature: r.signature || undefined,
    company: r.company || undefined,
  }));

  return { total, sess };
}

/** Fetch a single stored session row by wxid. */
export function getSessionRowRepo(
  ctx: AccountRepoContext,
  sessWxid: string
): SessionRowSummary | undefined {
  return ctx.stmt(`
    SELECT wxid, nickname, remark, small_head, alias, contact_type, isgroup, isquit, gender, region, signature, pinned,
           CASE WHEN isgroup = 1 THEN MAX(member_count, (SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid)) ELSE member_count END AS member_count,
           msg_count, gateway_total, size_bytes, first_msg_time, last_msg_time, last_msg_content, last_msg_type, starred_count
    FROM sessions WHERE wxid = ?
  `).get(sessWxid) as SessionRowSummary | undefined;
}

/** Query active dates and daily message counts (overall or for a single session). */
export function querySessionDatesRepo(
  ctx: AccountRepoContext,
  sessWxid?: string
): Array<{ date: string; count: number }> {
  const rows = sessWxid
    ? (ctx
        .stmt(
          "SELECT ymd AS date, SUM(total_count) AS count FROM daily_stats WHERE sess_wxid = ? AND total_count > 0 GROUP BY ymd ORDER BY ymd DESC"
        )
        .all(sessWxid) as Array<{ date: string; count: number }>)
    : (ctx
        .stmt(
          "SELECT ymd AS date, SUM(total_count) AS count FROM daily_stats WHERE total_count > 0 GROUP BY ymd ORDER BY ymd DESC"
        )
        .all() as Array<{ date: string; count: number }>);
  return rows.map((r) => ({ date: r.date, count: Number(r.count) }));
}

/** Check whether stored group member metadata exists for a group session. */
export function hasStoredGroupMembersRepo(
  ctx: AccountRepoContext,
  sessWxid: string
): boolean {
  const row = ctx
    .stmt("SELECT 1 AS x FROM group_members WHERE sess_wxid = ? LIMIT 1")
    .get(sessWxid);
  return Boolean(row);
}

/** Query stored group members enriched with live message counts from stored messages. */
export function queryGroupMembersRepo(
  ctx: AccountRepoContext,
  sessWxid: string
): Array<StoredGroupMember & { message_count: number }> {
  if (!sessWxid || isDefinitePersonalWxid(sessWxid)) return [];
  const sessRow = ctx
    .stmt("SELECT isgroup, alias FROM sessions WHERE wxid = ?")
    .get(sessWxid) as { isgroup: number; alias: string } | undefined;
  if (sessRow && (Number(sessRow.isgroup) === 0 || isWecomWxid(sessRow.alias))) {
    return [];
  }

  const storedMembers = ctx
    .stmt(
      "SELECT wxid, nickname, display_name, head, role, message_count FROM group_members WHERE sess_wxid = ?"
    )
    .all(sessWxid) as Array<{
    wxid: string;
    nickname: string;
    display_name: string;
    head: string;
    role: string;
    message_count: number;
  }>;

  const msgCounts = ctx.stmt(`
    SELECT speak AS wxid, COUNT(*) AS cnt,
           MAX(COALESCE(NULLIF(speak_display, ''), NULLIF(speak_name, ''), speak)) AS best_name,
           MAX(speak_head) AS best_head
    FROM messages
    WHERE sess_wxid = ? AND speak != '' AND speak != 'system'
    GROUP BY speak
  `).all(sessWxid) as Array<{
    wxid: string;
    cnt: number;
    best_name: string;
    best_head: string;
  }>;

  const countMap = new Map<string, { cnt: number; name: string; head: string }>();
  for (const r of msgCounts) {
    countMap.set(r.wxid, { cnt: Number(r.cnt), name: r.best_name, head: r.best_head });
  }

  const result = storedMembers.map((m) => {
    const live = countMap.get(m.wxid);
    return {
      wxid: m.wxid,
      nickname: m.nickname || live?.name || m.wxid,
      display_name: m.display_name || undefined,
      head: m.head || live?.head || undefined,
      role: (m.role === "owner" || m.role === "admin"
        ? m.role
        : "member") as StoredGroupMember["role"],
      message_count: live?.cnt ?? Number(m.message_count ?? 0),
    };
  });

  if (result.length === 0) {
    for (const r of msgCounts) {
      result.push({
        wxid: r.wxid,
        nickname: r.best_name || r.wxid,
        display_name: undefined,
        head: r.best_head || undefined,
        role: "member",
        message_count: Number(r.cnt),
      });
    }
  }

  result.sort((a, b) => b.message_count - a.message_count);
  return result;
}

/** Query paginated contacts directory with contact_type filtering and search. */
export function queryFriendsRepo(
  ctx: AccountRepoContext,
  opts: { type?: number; page?: number; size?: number; q?: string } = {}
) {
  const type = opts.type ?? 1;
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (type === 0) {
    // 全部分组模式：返回全部联系人/企微/群聊/公众号，由前端按类别和 A-Z 分组展示
  } else if (type === 1) {
    where.push(`contact_type = 1 AND isgroup = 0 AND NOT ${officialSessionSql()}`);
  } else if (type === 2) {
    where.push("isgroup = 1");
  } else if (type === 3) {
    where.push(officialSessionSql());
  } else {
    where.push("contact_type = ?");
    params.push(type);
  }
  const q = (opts.q ?? "").trim().toLowerCase();
  if (q) {
    const like = `%${q}%`;
    where.push(
      "(LOWER(nickname) LIKE ? OR LOWER(remark) LIKE ? OR LOWER(alias) LIKE ? OR LOWER(company) LIKE ? OR LOWER(wxid) LIKE ?)"
    );
    params.push(like, like, like, like, like);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const totalRow = ctx.stmt(`SELECT COUNT(*) AS cnt FROM sessions ${whereSql}`).get(...params) as {
    cnt: number;
  };
  const total = Number(totalRow?.cnt ?? 0);

  const page = Math.max(1, opts.page ?? 1);
  const size = Math.max(1, Math.min(5000, opts.size ?? 500));
  const offset = (page - 1) * size;

  const rows = ctx.stmt(`
    SELECT s.wxid, s.nickname, s.remark, s.small_head, s.alias, s.contact_type, s.isgroup, s.gender, s.region, s.signature, s.company,
           MAX(s.msg_count, s.gateway_total) AS total, s.first_msg_time, s.last_msg_time,
           CASE WHEN s.isgroup = 1 THEN MAX(s.member_count, COALESCE(gm_counts.gm_cnt, 0)) ELSE s.member_count END AS member_count
    FROM sessions s
    LEFT JOIN (
      SELECT sess_wxid, COUNT(*) AS gm_cnt
      FROM group_members
      GROUP BY sess_wxid
    ) gm_counts ON gm_counts.sess_wxid = s.wxid
    ${whereSql}
    ORDER BY total DESC, LOWER(COALESCE(NULLIF(s.remark, ''), s.nickname, s.wxid)) ASC
    LIMIT ? OFFSET ?
  `).all(...params, size, offset) as Array<{
    wxid: string;
    nickname: string;
    remark: string;
    small_head: string;
    alias: string;
    contact_type: number;
    isgroup: number;
    gender: number;
    region: string;
    signature: string;
    company: string;
    total: number;
    first_msg_time: number;
    last_msg_time: number;
    member_count: number;
  }>;

  const friends = rows.map((r) => ({
    wxid: r.wxid,
    nickname: r.nickname || r.wxid,
    remark: r.remark || undefined,
    small_head: r.small_head || undefined,
    alias: r.alias || undefined,
    contact_type: Number(r.contact_type),
    isgroup: Boolean(r.isgroup),
    gender: Number(r.gender),
    region: r.region,
    signature: r.signature,
    company: r.company || undefined,
    total: Number(r.total),
    first_time: Number(r.first_msg_time),
    last_time: Number(r.last_msg_time),
    member_count: Number(r.member_count),
  }));

  return { total, friends };
}

/** Return sorted list of distinct calendar years present in daily_stats. */
export function queryAvailableYearsRepo(ctx: AccountRepoContext): string[] {
  const rows = ctx
    .stmt("SELECT DISTINCT year FROM daily_stats WHERE total_count > 0 ORDER BY year DESC")
    .all() as Array<{ year: number }>;
  return rows.map((r) => String(r.year));
}
