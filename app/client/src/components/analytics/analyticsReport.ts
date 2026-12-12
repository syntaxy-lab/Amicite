import type { ChartConfig } from "@/components/ui/chart";
import { formatBytes } from "@/lib/api";
import { BRAND_NAME } from "@/lib/constants";
import { isGroupSession } from "@/lib/utils";
import type { YearlyStatsSummary } from "@/types/amicite";

export const DONUT_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--info)",
  "var(--muted-foreground)",
];

export const monthlyChartConfig = {
  sent: {
    label: "我发送",
    color: "var(--chart-1)",
  },
  received: {
    label: "对方发送",
    color: "var(--chart-2)",
  },
} satisfies ChartConfig;

export const hourlyChartConfig = {
  count: {
    label: "消息数",
    color: "var(--chart-1)",
  },
} satisfies ChartConfig;

export const weekdayChartConfig = {
  count: {
    label: "消息数",
    color: "var(--chart-1)",
  },
} satisfies ChartConfig;

export const yearlyMonthlyChartConfig = {
  count: {
    label: "消息数",
    color: "var(--chart-1)",
  },
} satisfies ChartConfig;

/** Build a downloadable Markdown analytics summary for the active filter slice. */
export function buildAnalyticsMarkdownReport(
  accountLabel: string,
  year: string,
  scope: "all" | "dm" | "group",
  stats: YearlyStatsSummary
): string {
  const scopeLabel = scope === "all" ? "全部会话" : scope === "dm" ? "仅单聊" : "仅群聊";
  return [
    `# ${BRAND_NAME} 聊天数据分析报告 — ${accountLabel}`,
    ``,
    `- 筛选维度：年份=${year === "all" ? "全部" : year} · 范围=${scopeLabel}`,
    `- 生成时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
    ``,
    `## 核心概览`,
    `- 总消息数：${stats.message_count ?? 0} 条（我发出 ${stats.send_count ?? 0} / 收到 ${stats.receive_count ?? 0}）`,
    `- 活跃会话：${stats.session_count ?? 0} 个（好友 ${stats.friend_count ?? 0} / 群聊 ${stats.group_count ?? 0}）`,
    `- 我的活跃天数：${stats.active_days ?? 0} 天 · 日均发出 ${stats.avg_daily_messages ?? 0} 条 · 最长连续 ${stats.longest_streak_days ?? 0} 天`,
    `- 我发出的媒体体积：${formatBytes(stats.total_media_bytes)} · 累计发出文字：${stats.total_chars ?? 0} 字`,
    `- 互动画像：${stats.persona_tag ?? "均衡互动型"}（峰值时段 ${String(stats.peak_hour ?? 0).padStart(2, "0")}:00）`,
    ``,
    `## 高频互动榜（按我发出排序）`,
    ...(stats.top_sessions ?? []).slice(0, 10).map(
      (s, idx) =>
        `${idx + 1}. ${s.name}（${isGroupSession(s) ? "群聊" : "单聊"}）：我发 ${s.sent} 条 / 收到 ${s.received} 条（共 ${s.total} 条）`
    ),
    ``,
    `## 高频热词`,
    (stats.top_keywords ?? []).map((k) => `${k.word}(${k.count})`).join("、") || "暂无",
  ].join("\n");
}
