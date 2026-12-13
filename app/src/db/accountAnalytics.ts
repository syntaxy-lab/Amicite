import { BJT_OFFSET_SECONDS, MSG_TYPE } from "../shared/constants.js";
import {
  buildStatsWhere,
  queryAccountAnalytics,
  queryAvailableYears,
  type AnalyticsQueryResult,
  type StatementResolver,
} from "./analyticsSummaryQueries.js";
import { isOfficialAccountSession, officialSessionSql } from "./helpers.js";

export {
  computeLongestStreak,
  extractKeywordsFromTexts,
  sanitizeChatTextForKeywords,
} from "./analyticsKeywords.js";
export {
  queryAccountAnalytics,
  type AnalyticsQueryResult,
  type StatementResolver,
};

export function queryAccountYearlyInfo(
  stmt: StatementResolver,
  dataVersion: number,
  year: string,
  scope: "all" | "dm" | "group" = "all"
) {
  const years = queryAvailableYears(stmt);
  const targetYear = year || years[0] || "";
  if (!targetYear) return null;
  const yearNum = Number(targetYear);
  if (!Number.isFinite(yearNum)) return null;

  const { analytics, allSessionStats } = queryAccountAnalytics(stmt, dataVersion, {
    year: targetYear,
    scope,
  });
  if (analytics.message_count === 0) return null;

  const { whereSql: busiestWhereSql, params: busiestParams } = buildStatsWhere(yearNum, scope, {
    sentOnly: true,
    excludeOfficialInAll: true,
  });
  const busiestRow = stmt(`
    SELECT d.ymd AS date, SUM(d.sent_count) AS count
    FROM daily_stats d
    INNER JOIN sessions s ON s.wxid = d.sess_wxid
    ${busiestWhereSql}
    GROUP BY d.ymd
    ORDER BY count DESC, d.ymd DESC
    LIMIT 1
  `).get(...busiestParams) as { date: string; count: number } | undefined;

  const nightScopeClause =
    scope === "dm"
      ? `s.isgroup = 0 AND NOT ${officialSessionSql("s.")}`
      : scope === "group"
      ? "s.isgroup = 1"
      : `NOT ${officialSessionSql("s.")}`;
  const nightRow = stmt(`
    SELECT m.create_time, m.hour, m.msg_type, m.content,
           COALESCE(NULLIF(s.remark, ''), NULLIF(s.nickname, ''), m.sess_wxid) AS session_name
    FROM messages m
    INNER JOIN sessions s ON s.wxid = m.sess_wxid
    WHERE m.year = ?
      AND m.is_sent = 1
      AND ${nightScopeClause}
      AND m.msg_type NOT IN (${MSG_TYPE.SYSTEM}, ${MSG_TYPE.RECALL_SYS})
      AND length(trim(m.content)) > 0
      AND m.content NOT LIKE '<?xml%'
      AND m.content NOT LIKE '<msg%'
      AND m.content NOT LIKE '<sysmsg%'
      AND m.content NOT LIKE '<appmsg%'
      AND (m.hour >= 21 OR m.hour < 5)
    ORDER BY ((CASE WHEN m.hour < 5 THEN m.hour + 24 ELSE m.hour END) * 60 + (((m.create_time + ${BJT_OFFSET_SECONDS}) % 3600) / 60)) DESC,
             CASE WHEN m.msg_type = ${MSG_TYPE.TEXT} THEN 0 ELSE 1 END ASC,
             m.create_time DESC
    LIMIT 1
  `).get(yearNum) as
    | { create_time: number; hour: number; msg_type: number; content: string; session_name: string }
    | undefined;

  let latestNightMsg: {
    time: number;
    clock: string;
    session_name: string;
    content: string;
  } | null = null;
  if (nightRow) {
    const d = new Date((Number(nightRow.create_time) + BJT_OFFSET_SECONDS) * 1000);
    const minute = d.getUTCMinutes();
    latestNightMsg = {
      time: Number(nightRow.create_time),
      clock: `${String(nightRow.hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
      session_name: nightRow.session_name,
      content: nightRow.content.slice(0, 80),
    };
  }

  let topFriend: (typeof allSessionStats)[number] | null = null;
  let topGroup: (typeof allSessionStats)[number] | null = null;
  let activeGroupCount = 0;
  for (const s of allSessionStats) {
    if (s.sent <= 0) continue;
    if (s.isgroup) {
      activeGroupCount += 1;
      if (!topGroup) topGroup = s;
    } else if (!topFriend && !isOfficialAccountSession(s)) {
      topFriend = s;
    }
  }
  const sentByMonth = new Map<string, number>();
  for (const m of analytics.monthly_trend) {
    sentByMonth.set(m.month, m.sent);
  }
  const monthlyCounts = Array.from({ length: 12 }, (_, idx) => {
    const monthKey = `${targetYear}-${String(idx + 1).padStart(2, "0")}`;
    return { month: `${idx + 1}月`, count: sentByMonth.get(monthKey) ?? 0 };
  });
  const summaryTags: string[] = [analytics.persona_tag];
  if (analytics.send_count > 0) {
    summaryTags.push(analytics.send_count > analytics.receive_count ? "主动表达派" : "耐心倾听者");
  }
  if (analytics.total_media_bytes > 5_000_000) summaryTags.push("影像收藏家");
  if (activeGroupCount >= 2) summaryTags.push("社群活跃达人");

  return {
    year: targetYear,
    total_messages: analytics.message_count,
    sent_messages: analytics.send_count,
    received_messages: analytics.receive_count,
    active_days: analytics.active_days,
    longest_streak_days: analytics.longest_streak_days,
    total_chars: analytics.total_chars,
    total_media_bytes: analytics.total_media_bytes,
    busiest_day: busiestRow
      ? { date: busiestRow.date, count: Number(busiestRow.count) }
      : { date: "", count: 0 },
    latest_night_msg: latestNightMsg,
    top_friend: topFriend,
    top_group: topGroup,
    top_keywords: analytics.top_keywords.slice(0, 10),
    monthly_counts: monthlyCounts,
    msg_type_breakdown: analytics.msg_type_breakdown,
    summary_tags: summaryTags,
  };
}
