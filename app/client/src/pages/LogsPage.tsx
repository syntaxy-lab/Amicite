import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Copy,
  Info,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { api, ApiHttpError } from "@/lib/api";
import { copyTextWithToast } from "@/lib/browser";
import { ACCOUNT_UNLOCKED_EVENT } from "@/lib/constants";
import { getErrorMessage } from "@/lib/utils";
import type { AppLogEntry, AppLogsResponse } from "@/types/amicite";

function formatLogTime(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const msec = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${msec}`;
}

function LevelBadge({ level }: { level: AppLogEntry["level"] }) {
  if (level === "error") {
    return (
      <Badge variant="destructive" className="px-1.5 py-0 text-[10px] font-mono">
        ERROR
      </Badge>
    );
  }
  if (level === "warn") {
    return (
      <Badge variant="warning" className="px-1.5 py-0 text-[10px] font-mono">
        WARN
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-mono">
      INFO
    </Badge>
  );
}

function SourceBadge({ source }: { source: AppLogEntry["source"] }) {
  const labels: Record<AppLogEntry["source"], string> = {
    backup: "备份归档",
    api: "接口请求",
    app: "应用",
  };
  return (
    <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
      {labels[source] ?? source}
    </Badge>
  );
}

const LOG_POLL_INTERVAL_MS = 2000;
const LOG_REQUEST_TIMEOUT_MS = 12_000;

export function LogsPage() {
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [authBlocked, setAuthBlocked] = useState(false);

  const [levelFilter, setLevelFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [appData, setAppData] = useState<AppLogsResponse | null>(null);

  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const fetchAppLogs = useCallback(
    async (opts?: { force?: boolean }) => {
      if (!opts?.force && inFlightRef.current) {
        return;
      }
      if (opts?.force) {
        abortRef.current?.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightRef.current = true;
      const seq = ++reqSeqRef.current;

      const timeoutId = window.setTimeout(() => {
        controller.abort(new DOMException("请求运行日志超时", "TimeoutError"));
      }, LOG_REQUEST_TIMEOUT_MS);

      try {
        const res = await api.getAppLogs(
          {
            level: levelFilter,
            source: sourceFilter,
            q: debouncedQuery || undefined,
            limit: 250,
          },
          controller.signal
        );
        if (seq !== reqSeqRef.current) return;
        setAppData(res);
        setFetchError(null);
        setAuthBlocked(false);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        const errName = err instanceof Error ? err.name : "";
        const reason = controller.signal.reason;
        const isTimeout =
          errName === "TimeoutError" ||
          (reason instanceof Error && reason.name === "TimeoutError");
        if (errName === "AbortError" && !isTimeout) {
          return;
        }
        const isUnauthorized = err instanceof ApiHttpError && err.status === 401;
        setAuthBlocked(isUnauthorized);
        setFetchError(
          isTimeout
            ? "获取运行日志超时，后台可能正在处理大批量数据"
            : isUnauthorized
            ? err.message || "需要输入访问密码解锁后查看运行日志"
            : getErrorMessage(err, "获取运行日志失败")
        );
      } finally {
        window.clearTimeout(timeoutId);
        if (abortRef.current === controller) {
          abortRef.current = null;
          inFlightRef.current = false;
        }
        if (seq === reqSeqRef.current) {
          setInitialLoading(false);
        }
      }
    },
    [levelFilter, sourceFilter, debouncedQuery]
  );

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      await fetchAppLogs({ force: true });
    } finally {
      setLoading(false);
    }
  }, [fetchAppLogs]);

  useEffect(() => {
    void fetchAppLogs({ force: true });
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [fetchAppLogs]);

  useEffect(() => {
    if (!autoRefresh || authBlocked) return;
    const timer = window.setInterval(() => {
      if (document.hidden || inFlightRef.current) return;
      void fetchAppLogs();
    }, LOG_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [autoRefresh, authBlocked, fetchAppLogs]);

  useEffect(() => {
    const onAccountUnlocked = () => {
      setAuthBlocked(false);
      setFetchError(null);
      void fetchAppLogs({ force: true });
    };
    window.addEventListener(ACCOUNT_UNLOCKED_EVENT, onAccountUnlocked);
    return () => window.removeEventListener(ACCOUNT_UNLOCKED_EVENT, onAccountUnlocked);
  }, [fetchAppLogs]);

  const handleClearAppLogs = async () => {
    try {
      await api.clearAppLogs();
      toast.success("已清空业务运行日志");
      await fetchAppLogs({ force: true });
    } catch {
      toast.error("清空日志失败");
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    if (!text) {
      toast.info("当前没有可复制的日志内容");
      return;
    }
    await copyTextWithToast(text, `已复制${label}`);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <h1 className="text-2xl font-bold tracking-tight">运行日志</h1>

        <div className="flex flex-wrap items-center gap-3">
          <Label
            htmlFor="logs-auto-refresh"
            className="rounded-lg border bg-card px-3 py-1.5 text-xs cursor-pointer"
          >
            <Switch
              id="logs-auto-refresh"
              checked={autoRefresh}
              onCheckedChange={setAutoRefresh}
              aria-label="自动刷新日志"
            />
            <span>自动刷新 (2s)</span>
          </Label>

          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshAll()}
            disabled={loading}
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            立即刷新
          </Button>
        </div>
      </div>

      <Card className="gap-4 py-5">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Info className="size-4 text-primary" />
            业务与接口日志
          </CardTitle>
          <CardDescription>
            展示本地服务启动、备份导入导出与接口请求记录
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 flex-1">
              <div className="relative w-full sm:w-60">
                <Label htmlFor="logs-app-query" className="sr-only">
                  筛选日志关键字
                </Label>
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
                <Input
                  id="logs-app-query"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="筛选日志关键字..."
                  className="h-8 pl-8 text-xs"
                />
              </div>

              <Label htmlFor="logs-app-level" className="sr-only">
                日志级别筛选
              </Label>
              <Select value={levelFilter} onValueChange={setLevelFilter}>
                <SelectTrigger id="logs-app-level" aria-label="日志级别" size="sm" className="w-28">
                  <SelectValue placeholder="级别" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部级别</SelectItem>
                  <SelectItem value="info">INFO</SelectItem>
                  <SelectItem value="warn">WARN</SelectItem>
                  <SelectItem value="error">ERROR</SelectItem>
                </SelectContent>
              </Select>

              <Label htmlFor="logs-app-source" className="sr-only">
                日志来源筛选
              </Label>
              <Select value={sourceFilter} onValueChange={setSourceFilter}>
                <SelectTrigger id="logs-app-source" aria-label="日志来源" size="sm" className="w-32">
                  <SelectValue placeholder="来源" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部来源</SelectItem>
                  <SelectItem value="backup">备份归档</SelectItem>
                  <SelectItem value="api">接口请求</SelectItem>
                  <SelectItem value="app">应用</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void handleCopyText(
                    (appData?.logs ?? [])
                      .map(
                        (l) =>
                          `${formatLogTime(l.ts)} [${l.level.toUpperCase()}] [${l.source}] ${l.message}${l.detail ? ` — ${l.detail}` : ""}`
                      )
                      .join("\n"),
                    "业务日志"
                  )
                }
              >
                <Copy className="size-3.5" />
                复制
              </Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="outline" size="sm">
                    <Trash2 className="size-3.5" />
                    清空
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>确认清空业务运行日志？</AlertDialogTitle>
                    <AlertDialogDescription>
                      清空后将移除当前记录的业务与接口运行日志，此操作不可撤销。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      onClick={() => void handleClearAppLogs()}
                    >
                      确认清空
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </div>

          {fetchError && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>{authBlocked ? "需要验证访问密码" : "日志加载异常"}</AlertTitle>
              <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-2">
                <span>{fetchError}</span>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void refreshAll()}
                  disabled={loading}
                >
                  重试
                </Button>
              </AlertDescription>
            </Alert>
          )}

          <ScrollArea className="h-[520px] rounded-lg border bg-muted/20 p-2 font-mono text-xs">
            {appData === null && initialLoading ? (
              <Empty className="h-80 p-6 font-sans">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Loader2 className="size-4 animate-spin text-primary" />
                  </EmptyMedia>
                  <EmptyDescription className="text-xs">正在加载运行日志...</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (appData?.logs ?? []).length === 0 ? (
              <Empty className="h-80 p-6 font-sans">
                <EmptyHeader>
                  <EmptyDescription className="text-xs">
                    {fetchError && appData === null
                      ? "无法获取日志记录，请点击重试或稍后再试"
                      : "暂无匹配的日志记录"}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="space-y-1">
                {appData!.logs.map((entry) => (
                  <div
                    key={entry.id}
                    className="flex flex-col sm:flex-row sm:items-start gap-1.5 rounded-md px-2.5 py-1.5 hover:bg-muted/60"
                  >
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[11px] text-muted-foreground tabular-nums">
                        {formatLogTime(entry.ts)}
                      </span>
                      <LevelBadge level={entry.level} />
                      <SourceBadge source={entry.source} />
                    </div>
                    <div className="min-w-0 flex-1 break-all">
                      <span className="font-sans text-xs font-medium text-foreground">
                        {entry.message}
                      </span>
                      {entry.detail && (
                        <span className="font-sans text-xs text-muted-foreground ml-1.5">
                          {entry.detail}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </ScrollArea>
        </CardContent>
      </Card>
    </div>
  );
}
