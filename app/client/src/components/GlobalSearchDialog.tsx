import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Eye,
  Loader2,
  MessageSquare,
  Search,
  Star,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { RichMessageText } from "@/components/RichMessageText";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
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
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api, formatUnixTime } from "@/lib/api";
import type { CalendarDateFilter } from "@/lib/calendar";
import { MSG_TYPE } from "@/lib/constants";
import { useDownwardScrollLoad } from "@/lib/useDownwardScrollLoad";
import {
  getErrorMessage,
  getMessageSenderName,
  isGroupSession,
  isOfficialSession,
  isScrollNearBottom,
  mergeUniqueByKey,
} from "@/lib/utils";
import type { ChatMessage, ChatSession, SessionDateCount } from "@/types/amicite";
import { ChatDatePicker } from "@/components/chat/ChatDatePicker";

interface GlobalSearchDialogProps {
  open: boolean;
  wxid: string;
  sessions: ChatSession[];
  initialQuery?: string;
  initialDateRange?: CalendarDateFilter | null;
  hideDatePicker?: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectResult: (sessionWxid: string, messageId: string) => void;
  onPreviewFile?: (msg: ChatMessage) => void;
}

const CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "text", label: "文本" },
  { id: "image", label: "图片" },
  { id: "file", label: "文件" },
  { id: "voice", label: "语音" },
  { id: "link", label: "链接" },
  { id: "location", label: "位置" },
  { id: "starred", label: "已收藏" },
];

export function GlobalSearchDialog({
  open,
  wxid,
  sessions,
  initialQuery = "",
  initialDateRange = null,
  hideDatePicker = false,
  onOpenChange,
  onSelectResult,
  onPreviewFile,
}: GlobalSearchDialogProps) {
  const [query, setQuery] = useState(initialQuery);
  const [category, setCategory] = useState("all");
  const [sessFilter, setSessFilter] = useState("all");
  const [dateRange, setDateRange] = useState<CalendarDateFilter | null>(initialDateRange);
  const [availableDates, setAvailableDates] = useState<SessionDateCount[]>([]);
  const [loadingDates, setLoadingDates] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [results, setResults] = useState<ChatMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const reqSeqRef = useRef(0);
  const [resultsViewportEl, setResultsViewportEl] = useState<HTMLDivElement | null>(null);
  const [resultsSentinelEl, setResultsSentinelEl] = useState<HTMLDivElement | null>(null);
  const SEARCH_PAGE_SIZE = 50;
  const trimmedQuery = query.trim();
  const hasSearchCriteria = Boolean(
    trimmedQuery || category !== "all" || sessFilter !== "all" || dateRange
  );

  useEffect(() => {
    if (open) {
      setQuery(initialQuery);
      setCategory("all");
      setSessFilter("all");
      setDateRange(initialDateRange ?? null);
    }
  }, [open, initialQuery, initialDateRange]);

  useEffect(() => {
    if (!open || !wxid || hideDatePicker) {
      setLoadingDates(false);
      return;
    }
    let active = true;
    setLoadingDates(true);
    void api
      .getSessChat(wxid, sessFilter === "all" ? "" : sessFilter, 1, 0, {
        include: ["dates"],
      })
      .then((res) => {
        if (active) setAvailableDates(res.dates ?? []);
      })
      .catch(() => {
        if (active) setAvailableDates([]);
      })
      .finally(() => {
        if (active) setLoadingDates(false);
      });
    return () => {
      active = false;
    };
  }, [open, wxid, sessFilter, hideDatePicker]);

  useEffect(() => {
    if (!open || !wxid) return;
    if (!hasSearchCriteria) {
      reqSeqRef.current += 1;
      setLoading(false);
      setLoadingMore(false);
      setResults([]);
      setTotal(0);
      setPage(1);
      return;
    }
    const controller = new AbortController();
    const seq = ++reqSeqRef.current;

    const t = window.setTimeout(async () => {
      setLoading(true);
      setLoadingMore(false);
      setPage(1);
      try {
        const res = await api.searchMessages(wxid, {
          q: trimmedQuery || undefined,
          category: category === "all" ? undefined : category,
          sess: sessFilter === "all" ? undefined : sessFilter,
          dateStart: dateRange?.start,
          dateEnd: dateRange?.end,
          page: 1,
          size: SEARCH_PAGE_SIZE,
          signal: controller.signal,
        });
        if (reqSeqRef.current === seq) {
          setResults(res.chats ?? []);
          setTotal(res.total ?? 0);
        }
      } catch {
        if (!controller.signal.aborted && reqSeqRef.current === seq) {
          setResults([]);
          setTotal(0);
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setLoading(false);
        }
      }
    }, 150);

    return () => {
      controller.abort();
      window.clearTimeout(t);
    };
  }, [open, wxid, hasSearchCriteria, trimmedQuery, category, sessFilter, dateRange]);

  const loadMoreResults = useCallback(async () => {
    if (
      !open ||
      !wxid ||
      !hasSearchCriteria ||
      loading ||
      loadingMore ||
      results.length >= total
    ) {
      return;
    }
    const seq = reqSeqRef.current;
    const nextPage = page + 1;
    setLoadingMore(true);
    try {
      const res = await api.searchMessages(wxid, {
        q: trimmedQuery || undefined,
        category: category === "all" ? undefined : category,
        sess: sessFilter === "all" ? undefined : sessFilter,
        dateStart: dateRange?.start,
        dateEnd: dateRange?.end,
        page: nextPage,
        size: SEARCH_PAGE_SIZE,
      });
      if (reqSeqRef.current !== seq) return;
      const more = res.chats ?? [];
      setResults((prev) =>
        mergeUniqueByKey(prev, more, (item) => `${item.session_wxid}::${item.id}`)
      );
      setTotal(res.total ?? total);
      setPage(nextPage);
    } catch (err) {
      if (reqSeqRef.current === seq) {
        toast.error(getErrorMessage(err, "加载更多搜索结果失败"));
      }
    } finally {
      if (reqSeqRef.current === seq) {
        setLoadingMore(false);
      }
    }
  }, [
    open,
    wxid,
    hasSearchCriteria,
    loading,
    loadingMore,
    results.length,
    total,
    page,
    trimmedQuery,
    category,
    sessFilter,
    dateRange,
  ]);

  useDownwardScrollLoad({
    viewportEl: resultsViewportEl,
    sentinelEl: resultsSentinelEl,
    enabled: open && hasSearchCriteria && !loading && !loadingMore && results.length < total,
    thresholdPx: 200,
    recheckKey: `${results.length}:${loadingMore}`,
    onLoadMore: () => void loadMoreResults(),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[700px] p-0 overflow-hidden gap-0">
        <div className="px-5 pt-5 pb-3.5 border-b space-y-3 bg-card">
          <DialogHeader>
            <DialogTitle className="text-base flex items-center gap-2">
              <Search className="size-4 text-primary" />
              全局搜索
            </DialogTitle>
            <DialogDescription className="sr-only">
              跨会话全文检索已备份聊天记录
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-wrap gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Label htmlFor="global-search-input" className="sr-only">
                搜索所有已备份聊天记录
              </Label>
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
              <Input
                id="global-search-input"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入关键词搜索所有已备份聊天记录..."
                className="pl-9 pr-9 bg-muted/35"
              />
              {query && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="清空搜索"
                      onClick={() => setQuery("")}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>清空搜索</TooltipContent>
                </Tooltip>
              )}
            </div>

            <Label htmlFor="global-search-session" className="sr-only">
              限定会话
            </Label>
            <Select value={sessFilter} onValueChange={setSessFilter}>
              <SelectTrigger
                id="global-search-session"
                aria-label="限定会话"
                className="h-9 w-[180px] text-xs bg-background shrink-0"
              >
                <SelectValue placeholder="全部会话" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all" className="text-xs">
                  全部会话
                </SelectItem>
                {sessions
                  .filter((s) => !isOfficialSession(s))
                  .map((s) => (
                    <SelectItem key={s.wxid} value={s.wxid} className="text-xs">
                      {s.remark || s.nickname || s.wxid}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>

            {!hideDatePicker ? (
              <ChatDatePicker
                sessionDates={availableDates}
                value={dateRange}
                onChange={setDateRange}
                loading={loadingDates}
                showLabel
                align="end"
                triggerClassName="h-9"
              />
            ) : (
              dateRange && (
                <Badge variant="outline" className="h-9 px-3 text-xs tabular-nums shrink-0">
                  {dateRange.start.slice(0, 4)} 年
                </Badge>
              )
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={1}
              value={category}
              onValueChange={(v) => {
                if (v) setCategory(v);
              }}
              className="flex-wrap"
            >
              {CATEGORIES.map((c) => (
                <ToggleGroupItem
                  key={c.id}
                  value={c.id}
                  className="h-7 px-2.5 text-xs data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:border-primary"
                >
                  {c.id === "starred" && <Star className="size-3" />}
                  {c.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            {hasSearchCriteria && (
              <span className="text-[11px] text-muted-foreground tabular-nums">
                共 {total} 条匹配
              </span>
            )}
          </div>
        </div>

        <ScrollArea
          viewportRef={setResultsViewportEl}
          className="h-[380px] p-3"
          onViewportScroll={(e) => {
            if (isScrollNearBottom(e.currentTarget, 180)) {
              void loadMoreResults();
            }
          }}
        >
          {!hasSearchCriteria ? (
            <Empty className="h-64 p-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Search className="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">输入关键词开始搜索</EmptyTitle>
                <EmptyDescription className="text-xs">
                  支持按关键词、会话、日期或消息类型筛选已备份聊天记录
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : loading ? (
            <div className="flex h-64 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              正在检索备份记录...
            </div>
          ) : results.length === 0 ? (
            <Empty className="h-64 p-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <MessageSquare className="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">无匹配消息</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="space-y-1.5">
              {results.map((m) => {
                const sender = getMessageSenderName(m);
                const canPreview = Boolean(
                  onPreviewFile &&
                    m.msg_type === MSG_TYPE.APP &&
                    m.sub_type === "file" &&
                    m.session_wxid
                );
                return (
                  <div
                    key={`${m.session_wxid}-${m.id}`}
                    className="group flex w-full items-center gap-2 rounded-xl border bg-card p-3 transition-all hover:border-primary/40 hover:bg-accent/40"
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        if (!m.session_wxid) return;
                        onOpenChange(false);
                        onSelectResult(m.session_wxid, String(m.id));
                      }}
                      className="h-auto min-w-0 flex-1 items-start justify-between gap-3 p-0 text-left font-normal whitespace-normal hover:bg-transparent dark:hover:bg-transparent"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                            {isGroupSession({ wxid: m.session_wxid, isgroup: m.session_isgroup }) && <Users className="size-2.5" />}
                            {m.session_name || m.session_wxid}
                          </Badge>
                          <span className="font-medium text-foreground/85">{sender}</span>
                          <span className="text-[11px] text-muted-foreground tabular-nums">
                            {formatUnixTime(m.create_time)}
                          </span>
                          {m.starred && (
                            <Star className="size-3 fill-warning text-warning" />
                          )}
                        </div>
                        <p className="text-xs text-foreground leading-relaxed line-clamp-2">
                          <RichMessageText text={m.content} highlightQuery={query} compact />
                        </p>
                        {m.voice_text && (
                          <p className="text-[11px] text-muted-foreground line-clamp-1">
                            转文字：
                            <RichMessageText text={m.voice_text} highlightQuery={query} compact />
                          </p>
                        )}
                      </div>
                      <ArrowRight className="size-4 shrink-0 text-muted-foreground/50 group-hover:text-primary mt-1 transition-transform group-hover:translate-x-0.5" />
                    </Button>
                    {canPreview && onPreviewFile && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        className="shrink-0"
                        onClick={() => {
                          onOpenChange(false);
                          onPreviewFile(m);
                        }}
                      >
                        <Eye className="size-3" />
                        预览
                      </Button>
                    )}
                  </div>
                );
              })}
              {results.length < total ? (
                <div
                  ref={setResultsSentinelEl}
                  className="flex items-center justify-center gap-2 py-2.5 text-xs text-muted-foreground"
                >
                  {loadingMore ? (
                    <>
                      <Loader2 className="size-3.5 animate-spin text-primary" />
                      正在加载更多匹配消息...
                    </>
                  ) : (
                    <span>向下滚动加载更多匹配消息</span>
                  )}
                </div>
              ) : (
                results.length > 0 && (
                  <div className="py-2 text-center text-[11px] text-muted-foreground/70 tabular-nums">
                    已加载全部 {total} 条匹配消息
                  </div>
                )
              )}
            </div>
          )}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
