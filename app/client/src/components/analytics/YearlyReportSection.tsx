import { Calendar, Flame, Loader2, MessagesSquare, Moon } from "lucide-react";
import { Bar, BarChart, XAxis } from "recharts";
import { RichMessageText } from "@/components/RichMessageText";
import { yearlyMonthlyChartConfig } from "@/components/analytics/analyticsReport";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import type { YearlyReportDetail } from "@/types/amicite";

interface YearlyReportSectionProps {
  selectedReportYear: string;
  yearlyInfo: YearlyReportDetail | null;
  scope?: "all" | "dm" | "group";
  loading?: boolean;
}

/** Annual memory summary card and 12-month cadence bar chart synced to top filter. */
export function YearlyReportSection({
  selectedReportYear,
  yearlyInfo,
  scope = "all",
  loading = false,
}: YearlyReportSectionProps) {
  return (
    <Card className="gap-4 overflow-hidden border-primary/20 py-0 pb-6">
      <CardHeader className="bg-gradient-to-r from-primary/10 via-primary/5 to-transparent pt-5 pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Calendar className="size-4 text-primary" />
          年度聊天报告
        </CardTitle>
        {selectedReportYear && (
          <CardAction>
            <Badge variant="outline" className="tabular-nums">
              {selectedReportYear} 年度
            </Badge>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        {loading && !yearlyInfo ? (
          <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            <span>正在加载 {selectedReportYear} 年度报告...</span>
          </div>
        ) : !yearlyInfo ? (
          <Empty className="border bg-muted/35 p-6 md:p-6">
            <EmptyHeader>
              <EmptyTitle className="text-sm text-muted-foreground">暂无年度数据</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className={loading ? "space-y-4 opacity-65 transition-opacity" : "space-y-4 transition-opacity"}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">{yearlyInfo.year} 年度记忆画像</span>
                {(yearlyInfo.summary_tags ?? []).map((tag) => (
                  <Badge key={tag} variant="success" className="text-[11px]">
                    {tag}
                  </Badge>
                ))}
              </div>
              <span className="text-xs text-muted-foreground tabular-nums">
                我发出 {yearlyInfo.sent_messages} 条 · 总消息 {yearlyInfo.total_messages} 条 ·{" "}
                {yearlyInfo.active_days} 个活跃日
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="rounded-xl border bg-muted/25 p-3.5 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Flame className="size-3.5 text-warning" />
                  年度最热闹的一天
                </div>
                <p className="text-base font-bold tabular-nums">
                  {yearlyInfo.busiest_day?.date || "暂无"}
                </p>
                <p className="text-xs text-muted-foreground">
                  当日我发出{" "}
                  <strong className="text-foreground">{yearlyInfo.busiest_day?.count ?? 0}</strong>{" "}
                  条消息
                </p>
              </div>

              <div className="rounded-xl border bg-muted/25 p-3.5 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Moon className="size-3.5 text-[var(--chart-4)]" />
                  年度最晚深夜对话
                </div>
                {yearlyInfo.latest_night_msg ? (
                  <>
                    <p className="text-base font-bold tabular-nums">
                      {yearlyInfo.latest_night_msg.clock}{" "}
                      <span className="text-xs font-normal text-muted-foreground">
                        · {yearlyInfo.latest_night_msg.session_name}
                      </span>
                    </p>
                    {yearlyInfo.latest_night_msg.content && (
                      <p className="text-xs text-muted-foreground truncate">
                        “<RichMessageText text={yearlyInfo.latest_night_msg.content} compact />”
                      </p>
                    )}
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">暂无深夜记录</p>
                )}
              </div>

              <div className="rounded-xl border bg-muted/25 p-3.5 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <MessagesSquare className="size-3.5 text-primary" />
                  {scope === "dm"
                    ? "年度最佳搭档"
                    : scope === "group"
                    ? "年度最热群聊"
                    : "年度最佳搭档 & 最热群聊"}
                </div>
                <div className="space-y-1 text-xs">
                  {scope !== "group" && (
                    <p className="truncate">
                      挚友：
                      <strong className="text-foreground">
                        {yearlyInfo.top_friend
                          ? `${yearlyInfo.top_friend.name} (我发 ${yearlyInfo.top_friend.sent} 条)`
                          : "暂无"}
                      </strong>
                    </p>
                  )}
                  {scope !== "dm" && (
                    <p className="truncate">
                      群聊：
                      <strong className="text-foreground">
                        {yearlyInfo.top_group
                          ? `${yearlyInfo.top_group.name} (我发 ${yearlyInfo.top_group.sent} 条)`
                          : "暂无"}
                      </strong>
                    </p>
                  )}
                </div>
              </div>
            </div>

            {yearlyInfo.monthly_counts && yearlyInfo.monthly_counts.length > 0 && (
              <div className="rounded-xl border bg-card p-3 space-y-2">
                <p className="text-xs font-medium text-muted-foreground">
                  {yearlyInfo.year} 年各月发言节奏
                </p>
                <ChartContainer
                  config={yearlyMonthlyChartConfig}
                  className="h-[115px] w-full aspect-auto"
                >
                  <BarChart
                    accessibilityLayer
                    data={yearlyInfo.monthly_counts}
                    margin={{ top: 8, right: 8, left: 8, bottom: 0 }}
                  >
                    <XAxis
                      dataKey="month"
                      tickLine={false}
                      axisLine={false}
                      tickMargin={4}
                      interval={0}
                      padding={{ left: 6, right: 6 }}
                    />
                    <ChartTooltip cursor={false} content={<ChartTooltipContent />} />
                    <Bar
                      dataKey="count"
                      fill="var(--color-count)"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={28}
                      animationDuration={260}
                    />
                  </BarChart>
                </ChartContainer>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
