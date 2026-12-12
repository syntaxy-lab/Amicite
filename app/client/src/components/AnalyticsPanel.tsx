import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  BarChart3,
  Download,
  FileArchive,
  Flame,
  HardDrive,
  Loader2,
  RefreshCw,
  Send,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { AnalyticsRankAndKeywords } from "@/components/analytics/AnalyticsRankAndKeywords";
import { buildAnalyticsMarkdownReport } from "@/components/analytics/analyticsReport";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, formatBytes } from "@/lib/api";
import { triggerFileDownload } from "@/lib/browser";
import type { CalendarDateFilter } from "@/lib/calendar";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type {
  AnalyticsTopSession,
  WxAccount,
  YearlyReportDetail,
  YearlyStatsSummary,
} from "@/types/amicite";

const loadAnalyticsChartsSection = () =>
  import("@/components/analytics/AnalyticsChartsSection");
const AnalyticsChartsSection = lazyWithRetry(() =>
  loadAnalyticsChartsSection().then((m) => ({ default: m.AnalyticsChartsSection }))
);

const loadYearlyReportSection = () =>
  import("@/components/analytics/YearlyReportSection");
const YearlyReportSection = lazyWithRetry(() =>
  loadYearlyReportSection().then((m) => ({ default: m.YearlyReportSection }))
);

interface AnalyticsPanelProps {
  account: WxAccount;
  refreshSignal?: number;
  onOpenSession?: (session: AnalyticsTopSession, dateRange?: CalendarDateFilter | null) => void;
  onSearchKeyword?: (keyword: string, dateRange?: CalendarDateFilter | null) => void;
  onRequestImport?: () => void;
}

function ChartsGridSkeleton() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
      <Card className="lg:col-span-8 gap-4 py-5">
        <CardHeader>
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-3 w-48" />
          <CardAction>
            <div className="flex items-center gap-3">
              <Skeleton className="h-3 w-12" />
              <Skeleton className="h-3 w-14" />
            </div>
          </CardAction>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-[260px] w-full rounded-lg" />
        </CardContent>
      </Card>
      <Card className="lg:col-span-4 gap-4 py-5">
        <CardHeader>
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-3 w-32" />
        </CardHeader>
        <CardContent className="flex-1 flex flex-col items-center justify-between gap-4">
          <Skeleton className="mx-auto size-40 rounded-full" />
          <div className="w-full space-y-2">
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-5/6" />
            <Skeleton className="h-3 w-4/5" />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export function AnalyticsPanel({
  account,
  refreshSignal = 0,
  onOpenSession,
  onSearchKeyword,
  onRequestImport,
}: AnalyticsPanelProps) {
  const [year, setYear] = useState<string>("all");
  const [scope, setScope] = useState<"all" | "dm" | "group">("all");
  const [stats, setStats] = useState<YearlyStatsSummary | null>(null);
  const [years, setYears] = useState<string[]>([]);
  const [yearlyInfo, setYearlyInfo] = useState<YearlyReportDetail | null>(null);
  const [yearlyLoading, setYearlyLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [reportRefreshTick, setReportRefreshTick] = useState(0);
  const statsCacheRef = useRef<Map<string, YearlyStatsSummary>>(new Map());
  const yearlyCacheRef = useRef<Map<string, YearlyReportDetail | null>>(new Map());
  const yearsLoadedForWxidRef = useRef<string>("");
  const reqSeqRef = useRef(0);
  const prevWxidRef = useRef(account.wxid);
  const prevRefreshSignalRef = useRef(refreshSignal);
  const effectiveReportYear = year !== "all" ? year : years[0] ?? "";

  const loadAnalytics = useCallback(
    async (forceRefresh = false) => {
      const wxidChanged = prevWxidRef.current !== account.wxid;
      const signalChanged = prevRefreshSignalRef.current !== refreshSignal;
      if (wxidChanged || signalChanged || forceRefresh) {
        prevWxidRef.current = account.wxid;
        prevRefreshSignalRef.current = refreshSignal;
        statsCacheRef.current.clear();
        yearlyCacheRef.current.clear();
        yearsLoadedForWxidRef.current = "";
        if (wxidChanged) {
          setStats(null);
          setYearlyInfo(null);
        }
      }

      const cacheKey = `${year}::${scope}`;
      const cached = !forceRefresh ? statsCacheRef.current.get(cacheKey) : undefined;
      if (cached && yearsLoadedForWxidRef.current === account.wxid) {
        setStats(cached);
        setLoading(false);
        return;
      }

      const seq = ++reqSeqRef.current;
      const needYears = forceRefresh || yearsLoadedForWxidRef.current !== account.wxid;
      setLoading(true);
      try {
        const statRes = await api.getAnalytics(account.wxid, {
          year,
          scope,
          refresh: forceRefresh,
          includeYears: needYears,
        });
        if (reqSeqRef.current !== seq) return;
        statsCacheRef.current.set(cacheKey, statRes);
        setStats(statRes);
        if (needYears) {
          yearsLoadedForWxidRef.current = account.wxid;
          const yList = statRes.years ?? statRes.available_years ?? [];
          setYears(yList);
          if (yList.length === 0) {
            setYearlyInfo(null);
          }
        }
        if (forceRefresh) {
          setReportRefreshTick((n) => n + 1);
          toast.success("统计数据已刷新");
        }
      } catch {
        if (reqSeqRef.current === seq) {
          toast.error("加载数据分析失败");
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [account.wxid, year, scope, refreshSignal]
  );

  useEffect(() => {
    setYear("all");
    setScope("all");
    setYears([]);
    setYearlyInfo(null);
  }, [account.wxid]);

  useEffect(() => {
    void loadAnalytics(false);
  }, [loadAnalytics]);

  useEffect(() => {
    if (!effectiveReportYear) {
      setYearlyInfo(null);
      setYearlyLoading(false);
      return;
    }
    const yCacheKey = `${effectiveReportYear}::${scope}`;
    if (yearlyCacheRef.current.has(yCacheKey)) {
      setYearlyInfo(yearlyCacheRef.current.get(yCacheKey) ?? null);
      setYearlyLoading(false);
      return;
    }
    let active = true;
    setYearlyLoading(true);
    void api
      .getAnalytics(account.wxid, {
        includeYearly: true,
        reportYear: effectiveReportYear,
        scope,
        stats: false,
      })
      .then((res) => {
        if (!active) return;
        const info = res.info;
        const normalized = info && info.year ? info : null;
        yearlyCacheRef.current.set(yCacheKey, normalized);
        setYearlyInfo(normalized);
      })
      .catch(() => {
        if (active) setYearlyInfo(null);
      })
      .finally(() => {
        if (active) setYearlyLoading(false);
      });
    return () => {
      active = false;
    };
  }, [account.wxid, effectiveReportYear, scope, refreshSignal, reportRefreshTick]);

  const handleExportReport = () => {
    if (!stats || (stats.message_count ?? 0) === 0) {
      toast.warning("暂无可导出的分析数据");
      return;
    }
    const markdown = buildAnalyticsMarkdownReport(
      account.nickname || account.wxid,
      year,
      scope,
      stats
    );
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    triggerFileDownload(blob, `amicite_analytics_${account.wxid}_${year}.md`);
    toast.success("已导出 Markdown 分析报告");
  };

  const totalMessages = stats?.message_count ?? 0;
  const sendCount = stats?.send_count ?? 0;
  const receiveCount = stats?.receive_count ?? 0;
  const hasDirectionMsgs = sendCount + receiveCount > 0;
  const sendPct = hasDirectionMsgs
    ? Math.round((sendCount / (sendCount + receiveCount)) * 100)
    : 0;
  const recvPct = hasDirectionMsgs ? 100 - sendPct : 0;

  const filterBar = (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Tabs
          value={scope}
          onValueChange={(v) => setScope(v as "all" | "dm" | "group")}
        >
          <TabsList className="h-8 p-0.5">
            <TabsTrigger value="all" className="h-7 px-2.5 text-xs">
              全部会话
            </TabsTrigger>
            <TabsTrigger value="dm" className="h-7 px-2.5 text-xs">
              仅单聊
            </TabsTrigger>
            <TabsTrigger value="group" className="h-7 px-2.5 text-xs">
              仅群聊
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={1.5}
          value={year}
          onValueChange={(v) => {
            if (v) setYear(v);
          }}
        >
          <ToggleGroupItem
            value="all"
            className="h-8 px-3 text-xs data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:border-primary"
          >
            全部年份
          </ToggleGroupItem>
          {years.map((y) => (
            <ToggleGroupItem
              key={y}
              value={y}
              className="h-8 px-3 text-xs tabular-nums data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:border-primary"
            >
              {y}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void loadAnalytics(true)}
          disabled={loading}
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          重新统计
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={handleExportReport}
          disabled={!stats || totalMessages === 0}
        >
          <Download className="size-3.5" />
          导出报告
        </Button>
      </div>
    </div>
  );

  if (loading && !stats) {
    return (
      <div className="space-y-4">
        {filterBar}
        <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin text-primary" />
          <span>正在生成数据分析与年度统计...</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {[0, 1, 2, 3].map((idx) => (
            <Card key={idx} className="gap-2 py-4">
              <CardHeader>
                <Skeleton className="h-3.5 w-20" />
                <CardAction>
                  <Skeleton className="size-7 rounded-lg" />
                </CardAction>
              </CardHeader>
              <CardContent className="space-y-2">
                <Skeleton className="h-7 w-24" />
                <Skeleton className="h-3 w-full" />
              </CardContent>
            </Card>
          ))}
        </div>
        <ChartsGridSkeleton />
      </div>
    );
  }

  if (!loading && totalMessages === 0 && year === "all" && scope === "all") {
    return (
      <Card className="py-0">
        <Empty className="py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-14 rounded-2xl bg-primary/10 text-primary">
              <BarChart3 className="size-7" />
            </EmptyMedia>
            <EmptyTitle className="text-base">暂无聊天数据</EmptyTitle>
          </EmptyHeader>
          {onRequestImport && (
            <EmptyContent>
              <Button size="sm" onClick={onRequestImport}>
                <FileArchive className="size-4" />
                导入离线备份包
              </Button>
            </EmptyContent>
          )}
        </Empty>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {filterBar}

      <div className={loading ? "space-y-4 opacity-65 transition-opacity" : "space-y-4 transition-opacity"}>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <Card className="gap-2 py-4">
            <CardHeader>
              <CardDescription className="text-xs font-medium">总消息数</CardDescription>
              <CardAction>
                <div className="flex size-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <Send className="size-3.5" />
                </div>
              </CardAction>
            </CardHeader>
            <CardContent className="space-y-2">
              <p className="text-2xl font-bold tabular-nums">{totalMessages.toLocaleString()}</p>
              <div className="space-y-1">
                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="bg-[var(--chart-1)] transition-all"
                    style={{ width: `${sendPct}%` }}
                  />
                  <div
                    className="bg-[var(--chart-2)] transition-all"
                    style={{ width: `${recvPct}%` }}
                  />
                </div>
                <div className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
                  <span>我发出 {sendCount} ({sendPct}%)</span>
                  <span>收到 {receiveCount}</span>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card className="gap-2 py-4">
            <CardHeader>
              <CardDescription className="text-xs font-medium">会话与通讯录</CardDescription>
              <CardAction>
                <div className="flex size-7 items-center justify-center rounded-lg bg-info/10 text-info">
                  <Users className="size-3.5" />
                </div>
              </CardAction>
            </CardHeader>
            <CardContent className="space-y-2">
              <p className="text-2xl font-bold tabular-nums">
                {stats?.session_count ?? 0}
                <span className="text-xs font-normal text-muted-foreground ml-1.5">活跃会话</span>
              </p>
              <div className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
                <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                  好友 {stats?.friend_count ?? 0}
                </Badge>
                <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                  群聊 {stats?.group_count ?? 0}
                </Badge>
                {(stats?.wecom_count ?? 0) > 0 && (
                  <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                    企微 {stats?.wecom_count}
                  </Badge>
                )}
                {(stats?.official_count ?? 0) > 0 && (
                  <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                    公众号 {stats?.official_count}
                  </Badge>
                )}
              </div>
            </CardContent>
          </Card>

          <Card className="gap-2 py-4">
            <CardHeader>
              <CardDescription className="text-xs font-medium">活跃天数与频率</CardDescription>
              <CardAction>
                <div className="flex size-7 items-center justify-center rounded-lg bg-warning/10 text-warning">
                  <Flame className="size-3.5" />
                </div>
              </CardAction>
            </CardHeader>
            <CardContent className="space-y-1.5">
              <p className="text-2xl font-bold tabular-nums">
                {stats?.active_days ?? 0}
                <span className="text-xs font-normal text-muted-foreground ml-1.5">天有发言</span>
              </p>
              <p className="text-[11px] text-muted-foreground tabular-nums">
                日均发出 <strong className="text-foreground">{stats?.avg_daily_messages ?? 0}</strong> 条 · 最长连续{" "}
                <strong className="text-foreground">{stats?.longest_streak_days ?? 0}</strong> 天
              </p>
            </CardContent>
          </Card>

          <Card className="gap-2 py-4">
            <CardHeader>
              <CardDescription className="text-xs font-medium">我发出的媒体与字数</CardDescription>
              <CardAction>
                <div className="flex size-7 items-center justify-center rounded-lg bg-[var(--chart-4)]/12 text-[var(--chart-4)]">
                  <HardDrive className="size-3.5" />
                </div>
              </CardAction>
            </CardHeader>
            <CardContent className="space-y-1.5">
              <p className="text-2xl font-bold tabular-nums">
                {formatBytes(stats?.total_media_bytes)}
              </p>
              <p className="text-[11px] text-muted-foreground tabular-nums">
                累计发出文字 <strong className="text-foreground">{(stats?.total_chars ?? 0).toLocaleString()}</strong> 字
              </p>
            </CardContent>
          </Card>
        </div>

        <Suspense fallback={<ChartsGridSkeleton />}>
          <AnalyticsChartsSection stats={stats} />
        </Suspense>

        <AnalyticsRankAndKeywords
          scope={scope}
          topSessions={stats?.top_sessions}
          topKeywords={stats?.top_keywords}
          onOpenSession={(session) =>
            onOpenSession?.(
              session,
              year !== "all" ? { start: `${year}-01-01`, end: `${year}-12-31` } : null
            )
          }
          onSearchKeyword={(kw) =>
            onSearchKeyword?.(
              kw,
              year !== "all" ? { start: `${year}-01-01`, end: `${year}-12-31` } : null
            )
          }
        />

        <Suspense
          fallback={
            <Card className="gap-4 py-5">
              <CardHeader>
                <Skeleton className="h-4 w-32" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-36 w-full rounded-xl" />
              </CardContent>
            </Card>
          }
        >
          <YearlyReportSection
            selectedReportYear={effectiveReportYear}
            yearlyInfo={yearlyInfo && yearlyInfo.year === effectiveReportYear ? yearlyInfo : null}
            scope={scope}
            loading={yearlyLoading}
          />
        </Suspense>
      </div>
    </div>
  );
}
