import type { SQLInputValue, StatementSync } from "node:sqlite";
import { CONTACT_TYPE, MSG_TYPE } from "../shared/constants.js";
import { computeLongestStreak, extractKeywordsFromTexts } from "./analyticsKeywords.js";
import { isOfficialAccountSession, isWecomWxid, officialSessionSql } from "./helpers.js";
import type { MediaCategory } from "./types.js";

export type StatementResolver = (sql: string) => StatementSync;

const ANALYTICS_CACHE_SCHEMA = "v6";

const CAT_LABELS: Record<MediaCategory, string> = {
  text: "文本消息",
  image: "图片",
  voice: "语音",
  video: "视频",
  file: "文件",
  link: "链接/文章",
  location: "位置",
  other: "表情/其他",
};

export function buildStatsWhere(
  yearFilter: number | null,
  scope: "all" | "dm" | "group",
  opts: { sentOnly?: boolean; excludeOfficialInAll?: boolean } = {}
): { whereSql: string; params: SQLInputValue[] } {
  const where: string[] = [opts.sentOnly ? "d.sent_count > 0" : "d.total_count > 0"];
  const params: SQLInputValue[] = [];
  if (yearFilter !== null && Number.isFinite(yearFilter)) {
    where.push("d.year = ?");
    params.push(yearFilter);
  }
  if (scope === "dm") {
    where.push(`s.isgroup = 0 AND NOT ${officialSessionSql("s.")}`);
  } else if (scope === "group") {
    where.push("s.isgroup = 1");
  } else if (opts.excludeOfficialInAll) {
    where.push(`NOT ${officialSessionSql("s.")}`);
  }
  return { whereSql: `WHERE ${where.join(" AND ")}`, params };
}

export function queryAvailableYears(stmt: StatementResolver): string[] {
  const rows = stmt("SELECT DISTINCT year FROM daily_stats WHERE total_count > 0 ORDER BY year DESC").all() as Array<{
    year: number;
  }>;
  return rows.map((r) => String(r.year));
}

function queryAnalyticsSessions(stmt: StatementResolver, whereSql: string, params: SQLInputValue[]) {
  const sessRows = stmt(`
    SELECT s.wxid,
           COALESCE(NULLIF(s.remark, ''), NULLIF(s.nickname, ''), s.wxid) AS name,
           s.small_head, s.alias, s.isgroup, s.contact_type, s.gender, s.last_msg_time,
           SUM(d.total_count) AS total,
           SUM(d.sent_count) AS sent,
           SUM(d.received_count) AS received,
           MAX(d.max_time) AS active_last_time
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${whereSql}
    GROUP BY s.wxid
    ORDER BY sent DESC, total DESC, active_last_time DESC
  `).all(...params) as Array<{
    wxid: string;
    name: string;
    small_head: string;
    alias: string;
    isgroup: number;
    contact_type: number;
    gender: number;
    last_msg_time: number;
    total: number;
    sent: number;
    received: number;
    active_last_time: number;
  }>;

  let friendCount = 0;
  let groupCount = 0;
  let officialCount = 0;
  let wecomCount = 0;
  let maleFriendCount = 0;
  let femaleFriendCount = 0;

  const allSessionStats = sessRows.map((r) => {
    const isGroup = Boolean(r.isgroup);
    const contactType = Number(r.contact_type);
    const isOfficial = isOfficialAccountSession(r);
    if (contactType === CONTACT_TYPE.FRIEND && !isGroup && !isOfficial) {
      friendCount += 1;
    }
    if (isGroup) {
      groupCount += 1;
    }
    if (isOfficial) {
      officialCount += 1;
    }
    if (!isGroup && (contactType === CONTACT_TYPE.WECOM || isWecomWxid(r.wxid) || isWecomWxid(r.alias))) {
      wecomCount += 1;
    }
    if (!isGroup && !isOfficial && contactType === CONTACT_TYPE.FRIEND) {
      const g = Number(r.gender);
      if (g === 1) maleFriendCount += 1;
      else if (g === 2) femaleFriendCount += 1;
    }
    return {
      wxid: r.wxid,
      name: r.name,
      ...(r.small_head ? { small_head: r.small_head } : {}),
      alias: r.alias,
      isgroup: isGroup,
      contact_type: contactType,
      total: Number(r.total),
      sent: Number(r.sent),
      received: Number(r.received),
      last_time: Number(r.active_last_time || r.last_msg_time),
    };
  });

  return {
    allSessionStats,
    counts: {
      friend_count: friendCount,
      group_count: groupCount,
      official_count: officialCount,
      wecom_count: wecomCount,
      male_friend_count: maleFriendCount,
      female_friend_count: femaleFriendCount,
    },
  };
}

function queryAnalyticsTotals(
  stmt: StatementResolver,
  whereSql: string,
  params: SQLInputValue[],
  excludeOfficialSent: boolean
) {
  const sentFilterExpr = excludeOfficialSent
    ? `d.sent_count > 0 AND NOT ${officialSessionSql("s.")}`
    : "d.sent_count > 0";
  const overview = stmt(`
    SELECT COALESCE(SUM(d.total_count), 0) AS total_msgs,
           COALESCE(SUM(CASE WHEN ${sentFilterExpr} THEN d.sent_count ELSE 0 END), 0) AS send_count,
           COALESCE(SUM(d.received_count), 0) AS receive_count,
           COALESCE(MIN(NULLIF(d.min_time, 0)), 0) AS first_msg_time,
           COALESCE(MAX(d.max_time), 0) AS last_msg_time,
           COALESCE(SUM(CASE WHEN ${sentFilterExpr} THEN d.sent_char_count ELSE 0 END), 0) AS total_chars,
           COALESCE(SUM(CASE WHEN ${sentFilterExpr} THEN d.sent_media_bytes ELSE 0 END), 0) AS total_media_bytes
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${whereSql}
  `).get(...params) as {
    total_msgs: number;
    send_count: number;
    receive_count: number;
    first_msg_time: number;
    last_msg_time: number;
    total_chars: number;
    total_media_bytes: number;
  };
  return {
    total_msgs: Number(overview?.total_msgs ?? 0),
    send_count: Number(overview?.send_count ?? 0),
    receive_count: Number(overview?.receive_count ?? 0),
    first_msg_time: Number(overview?.first_msg_time ?? 0),
    last_msg_time: Number(overview?.last_msg_time ?? 0),
    total_chars: Number(overview?.total_chars ?? 0),
    total_media_bytes: Number(overview?.total_media_bytes ?? 0),
  };
}

function queryAnalyticsTypeBreakdown(
  stmt: StatementResolver,
  sentWhereSql: string,
  sentParams: SQLInputValue[],
  sendCount: number
) {
  const catRows = stmt(`
    SELECT d.category, SUM(d.sent_count) AS cnt
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${sentWhereSql}
    GROUP BY d.category
    ORDER BY cnt DESC
  `).all(...sentParams) as Array<{ category: string; cnt: number }>;

  const msgTypeBreakdown = catRows.map((r) => {
    const cat = (r.category in CAT_LABELS ? r.category : "other") as MediaCategory;
    const count = Number(r.cnt);
    return {
      key: cat,
      label: CAT_LABELS[cat],
      count,
      ratio: sendCount > 0 ? Number((count / sendCount).toFixed(4)) : 0,
    };
  });

  const msgTypeRows = stmt(`
    SELECT d.msg_type, SUM(d.sent_count) AS cnt
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${sentWhereSql}
    GROUP BY d.msg_type
  `).all(...sentParams) as Array<{ msg_type: number; cnt: number }>;
  const legacyTypeMap: Record<string, number> = {};
  for (const r of msgTypeRows) {
    legacyTypeMap[String(r.msg_type)] = Number(r.cnt);
  }
  return { msgTypeBreakdown, legacyTypeMap };
}

function queryAnalyticsMonthlyTrend(stmt: StatementResolver, whereSql: string, params: SQLInputValue[]) {
  const monthRows = stmt(`
    SELECT d.ym AS month, SUM(d.total_count) AS total, SUM(d.sent_count) AS sent, SUM(d.received_count) AS received
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${whereSql}
    GROUP BY d.ym
    ORDER BY d.ym ASC
  `).all(...params) as Array<{ month: string; total: number; sent: number; received: number }>;
  return monthRows.map((r) => ({
    month: r.month,
    total: Number(r.total),
    sent: Number(r.sent),
    received: Number(r.received),
  }));
}

function queryAnalyticsActivity(stmt: StatementResolver, sentWhereSql: string, sentParams: SQLInputValue[]) {
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));
  const hourRows = stmt(`
    SELECT d.hour, SUM(d.sent_count) AS cnt
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${sentWhereSql}
    GROUP BY d.hour
  `).all(...sentParams) as Array<{ hour: number; cnt: number }>;
  for (const r of hourRows) {
    const h = Number(r.hour);
    const slot = hourly[h];
    if (h >= 0 && h < 24 && slot) slot.count = Number(r.cnt);
  }
  let peakHour = 0;
  for (const h of hourly) {
    if (h.count > (hourly[peakHour]?.count ?? -1)) peakHour = h.hour;
  }

  const wdLabels = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  const weekdayCounts = [0, 0, 0, 0, 0, 0, 0];
  const wdRows = stmt(`
    SELECT d.weekday, SUM(d.sent_count) AS cnt
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${sentWhereSql}
    GROUP BY d.weekday
  `).all(...sentParams) as Array<{ weekday: number; cnt: number }>;
  for (const r of wdRows) {
    const idx = Number(r.weekday) - 1;
    if (idx >= 0 && idx < 7) weekdayCounts[idx] = Number(r.cnt);
  }
  return { hourly, peakHour, weekdayCounts, wdLabels };
}

function computeActivitySummary(
  stmt: StatementResolver,
  sentWhereSql: string,
  sentParams: SQLInputValue[],
  sendCount: number,
  peakHour: number
) {
  const dateRows = stmt(`
    SELECT DISTINCT d.ymd
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${sentWhereSql}
    ORDER BY d.ymd ASC
  `).all(...sentParams) as Array<{ ymd: string }>;
  const sortedDates = dateRows.map((r) => r.ymd);
  const activeDays = sortedDates.length;
  const avgDaily = activeDays > 0 ? Number((sendCount / activeDays).toFixed(1)) : 0;
  const longestStreak = computeLongestStreak(sortedDates);

  let personaTag = sendCount > 0 ? "均衡互动型" : "暂无数据";
  if (sendCount > 0) {
    if (peakHour >= 21 || peakHour <= 2) personaTag = "深夜灵感型";
    else if (peakHour >= 6 && peakHour <= 10) personaTag = "早起高效型";
    else if (peakHour >= 11 && peakHour <= 17) personaTag = "职场专注型";
    else personaTag = "晚间社交型";
  }
  return { activeDays, avgDaily, longestStreak, personaTag };
}

function queryAnalyticsTopKeywords(
  stmt: StatementResolver,
  yearFilter: number | null,
  scope: "all" | "dm" | "group"
) {
  const kwWhere: string[] = [
    "m.is_sent = 1",
    `(m.msg_type = ${MSG_TYPE.TEXT} OR (m.msg_type = ${MSG_TYPE.APP} AND m.sub_type = 'quote'))`,
    "length(m.content) > 0",
  ];
  const kwParams: SQLInputValue[] = [];
  if (yearFilter !== null && Number.isFinite(yearFilter)) {
    kwWhere.push("m.year = ?");
    kwParams.push(yearFilter);
  }
  if (scope === "dm") {
    kwWhere.push(`s.isgroup = 0 AND NOT ${officialSessionSql("s.")}`);
  } else if (scope === "group") {
    kwWhere.push("s.isgroup = 1");
  } else {
    kwWhere.push(`NOT ${officialSessionSql("s.")}`);
  }
  const textIter = stmt(`
    SELECT m.content
    FROM messages m
    INNER JOIN sessions s ON s.wxid = m.sess_wxid
    WHERE ${kwWhere.join(" AND ")}
    ORDER BY m.create_time DESC
    LIMIT 20000
  `).iterate(...kwParams) as IterableIterator<{ content: string }>;

  return extractKeywordsFromTexts(
    (function* () {
      for (const row of textIter) yield row.content;
    })(),
    18
  );
}

function computeAnalyticsFromStats(
  stmt: StatementResolver,
  yearFilter: number | null,
  scope: "all" | "dm" | "group",
  availableYears: string[]
) {
  const { whereSql, params } = buildStatsWhere(yearFilter, scope);
  const { whereSql: sentWhereSql, params: sentParams } = buildStatsWhere(yearFilter, scope, {
    sentOnly: true,
    excludeOfficialInAll: true,
  });

  const { allSessionStats, counts } = queryAnalyticsSessions(stmt, whereSql, params);
  const totalsRow = queryAnalyticsTotals(stmt, whereSql, params, scope === "all");
  const totalMsgs = Number(totalsRow?.total_msgs ?? 0);
  const sendCount = Number(totalsRow?.send_count ?? 0);
  const { msgTypeBreakdown, legacyTypeMap } = queryAnalyticsTypeBreakdown(
    stmt,
    sentWhereSql,
    sentParams,
    sendCount
  );
  const monthlyTrend = queryAnalyticsMonthlyTrend(stmt, whereSql, params);
  const { hourly, peakHour, weekdayCounts, wdLabels } = queryAnalyticsActivity(
    stmt,
    sentWhereSql,
    sentParams
  );
  const { activeDays, avgDaily, longestStreak, personaTag } = computeActivitySummary(
    stmt,
    sentWhereSql,
    sentParams,
    sendCount,
    peakHour
  );
  const topKeywords = queryAnalyticsTopKeywords(stmt, yearFilter, scope);

  const eligibleSessions = allSessionStats.filter(
    (s) => !isOfficialAccountSession(s) && s.sent > 0
  );
  const topSessionMap = new Map<string, (typeof eligibleSessions)[number]>();
  for (const list of [
    eligibleSessions.slice(0, 10),
    eligibleSessions.filter((s) => !s.isgroup).slice(0, 10),
    eligibleSessions.filter((s) => s.isgroup).slice(0, 10),
  ]) {
    for (const item of list) {
      topSessionMap.set(item.wxid, item);
    }
  }
  const topSessions = [...topSessionMap.values()].sort(
    (a, b) => b.sent - a.sent || b.total - a.total || b.last_time - a.last_time
  );

  return {
    analytics: {
      session_count: allSessionStats.length,
      message_count: totalMsgs,
      ...counts,
      send_count: sendCount,
      receive_count: Number(totalsRow?.receive_count ?? 0),
      active_days: activeDays,
      avg_daily_messages: avgDaily,
      longest_streak_days: longestStreak,
      total_media_bytes: Number(totalsRow?.total_media_bytes ?? 0),
      total_chars: Number(totalsRow?.total_chars ?? 0),
      first_msg_time: totalMsgs > 0 ? Number(totalsRow?.first_msg_time ?? 0) : 0,
      last_msg_time: totalMsgs > 0 ? Number(totalsRow?.last_msg_time ?? 0) : 0,
      msg_type_count: JSON.stringify(legacyTypeMap),
      msg_type_breakdown: msgTypeBreakdown,
      monthly_trend: monthlyTrend,
      hourly_distribution: hourly,
      peak_hour: peakHour,
      persona_tag: personaTag,
      weekday_distribution: wdLabels.map((label, idx) => ({
        weekday: idx + 1,
        label,
        count: weekdayCounts[idx],
      })),
      top_sessions: topSessions,
      top_keywords: topKeywords,
      available_years: availableYears,
    },
    allSessionStats,
  };
}

export type AnalyticsQueryResult = ReturnType<typeof computeAnalyticsFromStats>;

export function queryAccountAnalytics(
  stmt: StatementResolver,
  dataVersion: number,
  opts: { year?: string; scope?: "all" | "dm" | "group"; refresh?: boolean } = {}
): AnalyticsQueryResult {
  const scope = opts.scope ?? "all";
  const yearFilter = opts.year && opts.year !== "all" ? Number(opts.year) : null;
  const availableYears = queryAvailableYears(stmt);
  const cacheKey = `analytics:${ANALYTICS_CACHE_SCHEMA}:${yearFilter ?? "all"}:${scope}`;

  if (opts.refresh) {
    stmt("DELETE FROM analytics_cache").run();
  } else {
    const cached = stmt(
      "SELECT data_version, payload_json FROM analytics_cache WHERE cache_key = ?"
    ).get(cacheKey) as { data_version: number; payload_json: string } | undefined;
    if (cached && Number(cached.data_version) === dataVersion) {
      try {
        return JSON.parse(cached.payload_json) as AnalyticsQueryResult;
      } catch {
        // cache parse failed, recompute
      }
    }
  }

  const result = computeAnalyticsFromStats(stmt, yearFilter, scope, availableYears);
  stmt(
    "INSERT OR REPLACE INTO analytics_cache (cache_key, data_version, payload_json, updated_at) VALUES (?, ?, ?, ?)"
  ).run(cacheKey, dataVersion, JSON.stringify(result), Math.floor(Date.now() / 1000));
  return result;
}
