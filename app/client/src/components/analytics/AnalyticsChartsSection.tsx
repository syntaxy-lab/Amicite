import { useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Label as RechartsLabel,
  LabelList,
  Pie,
  PieChart,
  XAxis,
  YAxis,
} from "recharts";
import {
  Activity,
  Clock,
  MessageSquare,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import {
  DONUT_COLORS,
  hourlyChartConfig,
  monthlyChartConfig,
  weekdayChartConfig,
} from "@/components/analytics/analyticsReport";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { formatUnixTime } from "@/lib/api";
import type { YearlyStatsSummary } from "@/types/amicite";

interface AnalyticsChartsSectionProps {
  stats: YearlyStatsSummary | null;
}

export function AnalyticsChartsSection({ stats }: AnalyticsChartsSectionProps) {
  const monthlyChartData = useMemo(
    () =>
      (stats?.monthly_trend ?? []).map((m) => ({
        ...m,
        shortMonth: m.month.slice(2),
      })),
    [stats?.monthly_trend]
  );

  const hourlyChartData = useMemo(
    () =>
      (stats?.hourly_distribution ?? []).map((h) => ({
        ...h,
        shortHour: String(h.hour).padStart(2, "0"),
        rangeLabel: `${String(h.hour).padStart(2, "0")}:00 – ${String(
          (h.hour + 1) % 24
        ).padStart(2, "0")}:00`,
      })),
    [stats?.hourly_distribution]
  );

  const weekdayData = stats?.weekday_distribution ?? [];

  const { donutChartData, donutChartConfig, donutTotal } = useMemo(() => {
    const breakdown = stats?.msg_type_breakdown ?? [];
    const total = breakdown.reduce((sum, item) => sum + item.count, 0);
    const config: ChartConfig = {};
    const data = breakdown.map((item, idx) => {
      const safeKey = `type_${idx}`;
      const color = DONUT_COLORS[idx % DONUT_COLORS.length];
      config[safeKey] = {
        label: item.label,
        color,
      };
      return {
        ...item,
        typeKey: safeKey,
        color,
        fill: `var(--color-${safeKey})`,
      };
    });
    return {
      donutChartData: total > 0 ? data : [],
      donutChartConfig: config,
      donutTotal: total,
    };
  }, [stats?.msg_type_breakdown]);

  return (
    <>
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        <Card className="lg:col-span-8 gap-4 py-5">
          <CardHeader>
            <CardTitle className="text-sm flex items-center gap-2">
              <TrendingUp className="size-4 text-primary" />
              消息时间趋势（按月）
            </CardTitle>
            <CardDescription className="text-xs">
              {stats?.first_msg_time
                ? `覆盖 ${formatUnixTime(stats.first_msg_time).slice(0, 10)} 至 ${formatUnixTime(stats.last_msg_time).slice(0, 10)}`
                : "按月统计发出与接收消息量"}
            </CardDescription>
            <CardAction>
              <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2.5 rounded-[2px] bg-[var(--chart-1)]" />
                  我发送
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2.5 rounded-[2px] bg-[var(--chart-2)]" />
                  对方发送
                </span>
              </div>
            </CardAction>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col">
            {monthlyChartData.length === 0 ? (
              <div className="flex-1 min-h-[260px] flex items-center justify-center text-xs text-muted-foreground">
                当前筛选范围暂无趋势数据
              </div>
            ) : (
              <ChartContainer
                config={monthlyChartConfig}
                className="flex-1 min-h-[260px] w-full aspect-auto"
              >
                <BarChart
                  accessibilityLayer
                  data={monthlyChartData}
                  margin={{ top: 12, right: 12, left: 0, bottom: 4 }}
                >
                  <CartesianGrid vertical={false} />
                  <XAxis
                    dataKey="shortMonth"
                    tickLine={false}
                    tickMargin={8}
                    axisLine={false}
                    padding={{ left: 8, right: 8 }}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    tickMargin={6}
                    width={48}
                    tickFormatter={(v: number) =>
                      v >= 1000
                        ? `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k`
                        : String(v)
                    }
                  />
                  <ChartTooltip
                    content={
                      <ChartTooltipContent
                        indicator="dot"
                        labelFormatter={(_, payload) =>
                          String(payload?.[0]?.payload?.month ?? "")
                        }
                      />
                    }
                  />
                  <Bar
                    dataKey="sent"
                    stackId="messages"
                    fill="var(--color-sent)"
                    radius={[0, 0, 4, 4]}
                    maxBarSize={36}
                    animationDuration={260}
                  />
                  <Bar
                    dataKey="received"
                    stackId="messages"
                    fill="var(--color-received)"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={36}
                    animationDuration={260}
                  />
                </BarChart>
              </ChartContainer>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-4 gap-4 py-5">
          <CardHeader>
            <CardTitle className="text-sm flex items-center gap-2">
              <MessageSquare className="size-4 text-primary" />
              消息类型占比
            </CardTitle>
            <CardDescription className="text-xs">按我发出的消息统计</CardDescription>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col items-center justify-between gap-3">
            {donutChartData.length === 0 ? (
              <div className="h-[220px] flex items-center justify-center text-xs text-muted-foreground">
                暂无我发出的消息类型数据
              </div>
            ) : (
              <>
                <ChartContainer
                  config={donutChartConfig}
                  className="mx-auto aspect-square max-h-[180px] w-full"
                >
                  <PieChart>
                    <ChartTooltip
                      cursor={false}
                      content={<ChartTooltipContent hideLabel />}
                    />
                    <Pie
                      data={donutChartData}
                      dataKey="count"
                      nameKey="typeKey"
                      innerRadius={52}
                      outerRadius={76}
                      strokeWidth={3}
                      animationDuration={260}
                    >
                      <RechartsLabel
                        content={({ viewBox }) => {
                          if (viewBox && "cx" in viewBox && "cy" in viewBox) {
                            return (
                              <text
                                x={viewBox.cx}
                                y={viewBox.cy}
                                textAnchor="middle"
                                dominantBaseline="middle"
                              >
                                <tspan
                                  x={viewBox.cx}
                                  y={viewBox.cy}
                                  className="fill-foreground text-xl font-bold tabular-nums"
                                >
                                  {donutTotal.toLocaleString()}
                                </tspan>
                                <tspan
                                  x={viewBox.cx}
                                  y={(viewBox.cy || 0) + 18}
                                  className="fill-muted-foreground text-[11px]"
                                >
                                  我发出
                                </tspan>
                              </text>
                            );
                          }
                          return null;
                        }}
                      />
                    </Pie>
                  </PieChart>
                </ChartContainer>
                <div className="w-full space-y-1.5">
                  {donutChartData.map((seg) => {
                    const pct =
                      donutTotal > 0 ? Math.round((seg.count / donutTotal) * 100) : 0;
                    return (
                      <div key={seg.key} className="flex items-center justify-between text-xs">
                        <span className="flex items-center gap-2 min-w-0">
                          <span
                            className="size-2.5 rounded-xs shrink-0"
                            style={{ backgroundColor: seg.color }}
                          />
                          <span className="truncate">{seg.label}</span>
                        </span>
                        <span className="tabular-nums text-muted-foreground shrink-0">
                          <strong className="text-foreground">{seg.count}</strong> ·{" "}
                          {pct}%
                        </span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        <Card className="lg:col-span-8 gap-4 py-5">
          <CardHeader>
            <CardTitle className="text-sm flex items-center gap-2">
              <Clock className="size-4 text-primary" />
              24 小时聊天活跃分布
            </CardTitle>
            <CardDescription className="text-xs">
              按我发出的消息统计 · 峰值活跃时段：{String(stats?.peak_hour ?? 0).padStart(2, "0")}:00 –{" "}
              {String(((stats?.peak_hour ?? 0) + 1) % 24).padStart(2, "0")}:00
            </CardDescription>
            <CardAction>
              <Badge variant="success" className="gap-1 text-xs">
                <Sparkles className="size-3" />
                {stats?.persona_tag ?? "均衡互动型"}
              </Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between space-y-1.5">
            <ChartContainer
              config={hourlyChartConfig}
              className="flex-1 min-h-[205px] w-full aspect-auto"
            >
              <BarChart
                accessibilityLayer
                data={hourlyChartData}
                margin={{ top: 8, right: 10, left: 10, bottom: 0 }}
              >
                <CartesianGrid vertical={false} />
                <XAxis
                  dataKey="shortHour"
                  tickLine={false}
                  axisLine={false}
                  tickMargin={6}
                  padding={{ left: 6, right: 6 }}
                  ticks={["00", "03", "06", "09", "12", "15", "18", "21", "23"]}
                />
                <ChartTooltip
                  cursor={false}
                  content={
                    <ChartTooltipContent
                      labelFormatter={(_, payload) =>
                        String(payload?.[0]?.payload?.rangeLabel ?? "")
                      }
                    />
                  }
                />
                <Bar dataKey="count" radius={[4, 4, 0, 0]} maxBarSize={24} animationDuration={260}>
                  {hourlyChartData.map((entry) => {
                    const isPeak = entry.hour === stats?.peak_hour && entry.count > 0;
                    return (
                      <Cell
                        key={entry.hour}
                        fill={
                          isPeak
                            ? "var(--chart-1)"
                            : entry.count > 0
                            ? "color-mix(in oklab, var(--chart-1) 42%, transparent)"
                            : "var(--muted)"
                        }
                      />
                    );
                  })}
                </Bar>
              </BarChart>
            </ChartContainer>
            <div className="flex items-center justify-between text-[11px] text-muted-foreground px-1">
              <span>凌晨 · 00:00</span>
              <span>悬停柱条查看各时段消息量</span>
              <span>深夜 · 23:00</span>
            </div>
          </CardContent>
        </Card>

        <Card className="lg:col-span-4 gap-4 py-5">
          <CardHeader>
            <CardTitle className="text-sm flex items-center gap-2">
              <Activity className="size-4 text-primary" />
              星期活跃习惯
            </CardTitle>
            <CardDescription className="text-xs">按我发出的消息统计</CardDescription>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col">
            <ChartContainer
              config={weekdayChartConfig}
              className="flex-1 min-h-[220px] w-full aspect-auto"
            >
              <BarChart
                accessibilityLayer
                data={weekdayData}
                layout="vertical"
                margin={{ left: 12, right: 56, top: 4, bottom: 4 }}
              >
                <CartesianGrid horizontal={false} />
                <YAxis
                  dataKey="label"
                  type="category"
                  tickLine={false}
                  tickMargin={8}
                  axisLine={false}
                  width={40}
                />
                <XAxis dataKey="count" type="number" hide />
                <ChartTooltip
                  cursor={false}
                  content={<ChartTooltipContent hideLabel />}
                />
                <Bar dataKey="count" radius={4} barSize={16} animationDuration={260}>
                  {weekdayData.map((w) => (
                    <Cell
                      key={w.weekday}
                      fill={w.weekday >= 6 ? "var(--chart-3)" : "var(--chart-1)"}
                    />
                  ))}
                  <LabelList
                    dataKey="count"
                    position="right"
                    offset={8}
                    fill="var(--muted-foreground)"
                    style={{ fill: "var(--muted-foreground)" }}
                    className="text-[11px] tabular-nums"
                  />
                </Bar>
              </BarChart>
            </ChartContainer>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
