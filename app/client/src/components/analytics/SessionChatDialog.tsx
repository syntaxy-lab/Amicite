import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDownUp,
  ExternalLink,
  Loader2,
  MessageSquare,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { MessageBubble } from "@/components/MessageBubble";
import { ChatDatePicker } from "@/components/chat/ChatDatePicker";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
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
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api, formatDateOnly } from "@/lib/api";
import { isSingleDateFilter, type CalendarDateFilter } from "@/lib/calendar";
import { isGroupSession, mergeUniqueByKey } from "@/lib/utils";
import type {
  AnalyticsTopSession,
  ChatMessage,
  SessionDateCount,
} from "@/types/amicite";

const DIALOG_PAGE_SIZE = 60;
const SCROLL_THRESHOLD_PX = 160;

export interface SessionChatDialogTarget {
  wxid: string;
  name: string;
  small_head?: string;
  isgroup?: boolean;
  total?: number;
  sent?: number;
  received?: number;
}

export function topSessionToDialogTarget(s: AnalyticsTopSession): SessionChatDialogTarget {
  return {
    wxid: s.wxid,
    name: s.name,
    small_head: s.small_head,
    isgroup: isGroupSession(s),
    total: s.total,
    sent: s.sent,
    received: s.received,
  };
}

interface SessionChatDialogProps {
  open: boolean;
  accountWxid: string;
  session: SessionChatDialogTarget | null;
  initialDateRange?: CalendarDateFilter | null;
  initialLocateMsgId?: string | null;
  onOpenChange: (open: boolean) => void;
  onToggleStar?: (msg: ChatMessage) => Promise<boolean | undefined>;
  externalStarUpdate?: { sessWxid: string; msgId: string; starred: boolean; seq: number } | null;
  externalDeleteUpdate?: { sessWxid: string; msgId: string; seq: number } | null;
  onOpenMedia?: (msg: ChatMessage, sourceList: ChatMessage[]) => void;
  onInspectMessage?: (msg: ChatMessage) => void;
  onPreviewFile?: (msg: ChatMessage) => void;
  onJumpToChatTab?: (sessWxid: string, msgId?: string) => void;
}

export function SessionChatDialog({
  open,
  accountWxid,
  session,
  initialDateRange = null,
  initialLocateMsgId = null,
  onOpenChange,
  onToggleStar,
  externalStarUpdate = null,
  externalDeleteUpdate = null,
  onOpenMedia,
  onInspectMessage,
  onPreviewFile,
  onJumpToChatTab,
}: SessionChatDialogProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [startPage, setStartPage] = useState(1);
  const [endPage, setEndPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [loadingPrev, setLoadingPrev] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [order, setOrder] = useState<"asc" | "desc">("asc");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [dateRange, setDateRange] = useState<CalendarDateFilter | null>(initialDateRange);
  const [sessionDates, setSessionDates] = useState<SessionDateCount[]>([]);
  const [loadingDates, setLoadingDates] = useState(false);
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(initialLocateMsgId);
  const [locateNonce, setLocateNonce] = useState(0);
  const [syncedOpenKey, setSyncedOpenKey] = useState("");

  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const totalRef = useRef(0);
  const startPageRef = useRef(1);
  const endPageRef = useRef(1);
  const loadingRef = useRef(false);
  const loadingPrevRef = useRef(false);
  const loadingMoreRef = useRef(false);
  const reqSeqRef = useRef(0);
  const datesLoadedForSessRef = useRef("");
  const pendingLocateIdRef = useRef<string | null>(null);
  const pendingScrollBottomRef = useRef(false);
  const pendingScrollTopRef = useRef(false);
  const scrollAnchorRef = useRef<{ id: string; relTop: number } | null>(null);
  const prevOpenSessKeyRef = useRef("");

  const sessWxid = session?.wxid ?? "";
  const currentOpenKey =
    open && sessWxid
      ? `${sessWxid}::${initialLocateMsgId ?? ""}::${initialDateRange?.start ?? ""}..${initialDateRange?.end ?? ""}`
      : "";

  const setViewportNode = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node;
    setViewportEl(node);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query.trim());
    }, 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!open || !sessWxid) {
      prevOpenSessKeyRef.current = "";
      setSyncedOpenKey("");
      return;
    }
    if (prevOpenSessKeyRef.current === currentOpenKey) return;
    prevOpenSessKeyRef.current = currentOpenKey;

    setMessages([]);
    messagesRef.current = [];
    setTotal(0);
    totalRef.current = 0;
    setStartPage(1);
    startPageRef.current = 1;
    setEndPage(1);
    endPageRef.current = 1;
    setOrder("asc");
    setSearchOpen(false);
    setQuery("");
    setDebouncedQuery("");
    setDateRange(initialDateRange ?? null);
    setSessionDates([]);
    datesLoadedForSessRef.current = "";
    pendingLocateIdRef.current = initialLocateMsgId ?? null;
    setHighlightMsgId(initialLocateMsgId ?? null);
    setSyncedOpenKey(currentOpenKey);
  }, [open, sessWxid, currentOpenKey, initialDateRange, initialLocateMsgId]);

  const attachSess = useCallback(
    (msg: ChatMessage): ChatMessage =>
      msg.session_wxid ? msg : { ...msg, session_wxid: sessWxid },
    [sessWxid]
  );

  const captureScrollAnchor = useCallback(
    (prevList: ChatMessage[]): { id: string; relTop: number } | null => {
      const vp = viewportRef.current;
      if (!vp || prevList.length === 0) return null;
      const vpTop = vp.getBoundingClientRect().top;
      for (const m of prevList) {
        const el = document.getElementById(`sess-dlg-msg-${m.id}`);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (rect.bottom >= vpTop) {
          return { id: String(m.id), relTop: rect.top - vpTop };
        }
      }
      return null;
    },
    []
  );

  const loadPage = useCallback(
    async (
      page: number,
      mode: "replace" | "prepend" | "append",
      cursorOpts?: { time: number; rowid: number; direction: "before" | "after" },
      explicitLocateId?: string | null
    ) => {
      if (!accountWxid || !sessWxid) return;
      const seq = mode === "replace" ? ++reqSeqRef.current : reqSeqRef.current;
      const locateId = explicitLocateId?.trim() || undefined;
      const needDates = mode === "replace" && datesLoadedForSessRef.current !== sessWxid;

      if (mode === "replace") {
        loadingRef.current = true;
        loadingPrevRef.current = false;
        loadingMoreRef.current = false;
        setLoading(true);
        setLoadingPrev(false);
        setLoadingMore(false);
        if (needDates) setLoadingDates(true);
      } else if (mode === "prepend") {
        loadingPrevRef.current = true;
        setLoadingPrev(true);
      } else {
        loadingMoreRef.current = true;
        setLoadingMore(true);
      }

      const useTail = mode === "replace" && !locateId && order === "asc";
      try {
        const res = await api.getSessChat(accountWxid, sessWxid, page, DIALOG_PAGE_SIZE, {
          q: debouncedQuery || undefined,
          date: dateRange && isSingleDateFilter(dateRange) ? dateRange.start : undefined,
          dateStart: dateRange && !isSingleDateFilter(dateRange) ? dateRange.start : undefined,
          dateEnd: dateRange && !isSingleDateFilter(dateRange) ? dateRange.end : undefined,
          order,
          locateId,
          tail: useTail || undefined,
          cursorTime: cursorOpts?.time,
          cursorRowid: cursorOpts?.rowid,
          direction: cursorOpts?.direction,
          include: needDates ? ["dates"] : undefined,
        });
        if (reqSeqRef.current !== seq) return;

        const nextList = (res.chats ?? []).map(attachSess);
        const resolvedPage = res.page ?? page;
        const nextStart = res.start_page ?? resolvedPage;
        const nextEnd = res.end_page ?? resolvedPage;
        const nextTotal = res.total ?? nextList.length;

        if (res.dates) {
          datesLoadedForSessRef.current = sessWxid;
          setSessionDates(res.dates);
        }

        totalRef.current = nextTotal;
        setTotal(nextTotal);

        if (mode === "prepend") {
          const prev = messagesRef.current;
          const seen = new Set(prev.map((m) => String(m.id)));
          const prefix = nextList.filter((item) => !seen.has(String(item.id)));
          const merged = [...prefix, ...prev];
          if (prefix.length > 0) {
            scrollAnchorRef.current = captureScrollAnchor(prev);
          }
          const resolvedStart =
            nextList.length === 0 || (cursorOpts && nextList.length < DIALOG_PAGE_SIZE)
              ? 1
              : resolvedPage;
          startPageRef.current = resolvedStart;
          setStartPage(resolvedStart);
          messagesRef.current = merged;
          setMessages(merged);
        } else if (mode === "append") {
          const prev = messagesRef.current;
          const merged = mergeUniqueByKey(prev, nextList, (m) => String(m.id));
          const resolvedEnd =
            nextList.length === 0 || (cursorOpts && nextList.length < DIALOG_PAGE_SIZE)
              ? Math.max(resolvedPage, Math.ceil(nextTotal / DIALOG_PAGE_SIZE))
              : resolvedPage;
          endPageRef.current = resolvedEnd;
          setEndPage(resolvedEnd);
          messagesRef.current = merged;
          setMessages(merged);
        } else {
          scrollAnchorRef.current = null;
          pendingScrollBottomRef.current = !locateId && useTail;
          pendingScrollTopRef.current = !locateId && !useTail;
          startPageRef.current = nextStart;
          endPageRef.current = nextEnd;
          messagesRef.current = nextList;
          setStartPage(nextStart);
          setEndPage(nextEnd);
          setMessages(nextList);
          if (locateId) {
            if (res.located || nextList.some((m) => String(m.id) === locateId)) {
              setHighlightMsgId(locateId);
              requestAnimationFrame(() => {
                document
                  .getElementById(`sess-dlg-msg-${locateId}`)
                  ?.scrollIntoView({ block: "center" });
              });
            } else {
              toast.info("未在该会话筛选范围中找到该消息");
            }
          }
        }
      } catch {
        if (reqSeqRef.current === seq) {
          toast.error("加载聊天记录失败");
        }
      } finally {
        if (reqSeqRef.current === seq) {
          if (mode === "replace") {
            loadingRef.current = false;
            setLoading(false);
            setLoadingDates(false);
          } else if (mode === "prepend") {
            loadingPrevRef.current = false;
            setLoadingPrev(false);
          } else {
            loadingMoreRef.current = false;
            setLoadingMore(false);
          }
        }
      }
    },
    [accountWxid, sessWxid, debouncedQuery, dateRange, order, attachSess, captureScrollAnchor]
  );

  useEffect(() => {
    if (!open || !accountWxid || !sessWxid || syncedOpenKey !== currentOpenKey) return;
    const locateId = pendingLocateIdRef.current;
    pendingLocateIdRef.current = null;
    void loadPage(1, "replace", undefined, locateId);
  }, [open, accountWxid, sessWxid, syncedOpenKey, currentOpenKey, debouncedQuery, dateRange, order, locateNonce, loadPage]);

  useLayoutEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    if (pendingScrollBottomRef.current) {
      pendingScrollBottomRef.current = false;
      pendingScrollTopRef.current = false;
      scrollAnchorRef.current = null;
      vp.scrollTop = vp.scrollHeight;
      requestAnimationFrame(() => {
        if (viewportRef.current === vp) vp.scrollTop = vp.scrollHeight;
      });
      return;
    }
    if (pendingScrollTopRef.current) {
      pendingScrollTopRef.current = false;
      scrollAnchorRef.current = null;
      vp.scrollTop = 0;
      return;
    }
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    scrollAnchorRef.current = null;
    const el = document.getElementById(`sess-dlg-msg-${anchor.id}`);
    if (!el) return;
    const nextRelTop = el.getBoundingClientRect().top - vp.getBoundingClientRect().top;
    const delta = nextRelTop - anchor.relTop;
    if (Math.abs(delta) > 0.5) {
      vp.scrollTop += delta;
    }
  }, [messages]);

  const totalPages = Math.max(1, Math.ceil(total / DIALOG_PAGE_SIZE));
  const hasPrev = startPage > 1;
  const hasMore = messages.length > 0 && endPage < totalPages;

  const triggerLoadPrev = useCallback(() => {
    if (loadingRef.current || loadingPrevRef.current || loadingMoreRef.current) return;
    if (startPageRef.current <= 1) return;
    const first = messagesRef.current[0];
    const cursor =
      first && typeof first.rowid === "number"
        ? {
            time: first.create_time,
            rowid: first.rowid,
            direction: (order === "desc" ? "after" : "before") as "before" | "after",
          }
        : undefined;
    void loadPage(startPageRef.current - 1, "prepend", cursor);
  }, [loadPage, order]);

  const triggerLoadMore = useCallback(() => {
    if (loadingRef.current || loadingPrevRef.current || loadingMoreRef.current) return;
    const pages = Math.max(1, Math.ceil(totalRef.current / DIALOG_PAGE_SIZE));
    if (messagesRef.current.length === 0 || endPageRef.current >= pages) return;
    const last = messagesRef.current[messagesRef.current.length - 1];
    const cursor =
      last && typeof last.rowid === "number"
        ? {
            time: last.create_time,
            rowid: last.rowid,
            direction: (order === "desc" ? "before" : "after") as "before" | "after",
          }
        : undefined;
    void loadPage(endPageRef.current + 1, "append", cursor);
  }, [loadPage, order]);

  useEffect(() => {
    if (!open || !viewportEl || messages.length === 0) return;
    let lastScrollTop = viewportEl.scrollTop;
    const onScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = viewportEl;
      const distBottom = scrollHeight - scrollTop - clientHeight;
      const scrollingUp = scrollTop < lastScrollTop;
      lastScrollTop = scrollTop;
      if (hasPrev && scrollTop <= SCROLL_THRESHOLD_PX && (scrollingUp || !hasMore || scrollTop <= distBottom)) {
        triggerLoadPrev();
      } else if (hasMore && distBottom <= SCROLL_THRESHOLD_PX) {
        triggerLoadMore();
      }
    };
    viewportEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      viewportEl.removeEventListener("scroll", onScroll);
    };
  }, [open, viewportEl, messages.length, hasPrev, hasMore, triggerLoadPrev, triggerLoadMore]);

  useEffect(() => {
    if (!externalStarUpdate || externalStarUpdate.sessWxid !== sessWxid) return;
    setMessages((prev) =>
      prev.map((item) =>
        String(item.id) === String(externalStarUpdate.msgId)
          ? { ...item, starred: externalStarUpdate.starred }
          : item
      )
    );
  }, [externalStarUpdate, sessWxid]);

  useEffect(() => {
    if (!externalDeleteUpdate || externalDeleteUpdate.sessWxid !== sessWxid) return;
    setMessages((prev) => {
      const next = prev.filter(
        (item) => String(item.id) !== String(externalDeleteUpdate.msgId)
      );
      if (next.length !== prev.length) {
        messagesRef.current = next;
        const nextTotal = Math.max(0, totalRef.current - 1);
        totalRef.current = nextTotal;
        setTotal(nextTotal);
      }
      return next;
    });
  }, [externalDeleteUpdate, sessWxid]);

  const handleStarClick = async (msg: ChatMessage) => {
    const wrapped = attachSess(msg);
    if (onToggleStar) {
      const nextStarred = await onToggleStar(wrapped);
      if (typeof nextStarred === "boolean") {
        setMessages((prev) =>
          prev.map((item) =>
            String(item.id) === String(msg.id) ? { ...item, starred: nextStarred } : item
          )
        );
      }
      return;
    }
    try {
      const res = await api.toggleStarMessage(accountWxid, sessWxid, String(msg.id));
      if (res.code === 1) {
        setMessages((prev) =>
          prev.map((item) =>
            String(item.id) === String(msg.id) ? { ...item, starred: res.starred } : item
          )
        );
        toast.success(res.starred ? "已收藏该消息" : "已取消收藏");
      }
    } catch {
      toast.error("操作收藏失败");
    }
  };

  const handleLocateInContext = (msg: ChatMessage) => {
    pendingLocateIdRef.current = String(msg.id);
    setQuery("");
    setDebouncedQuery("");
    setSearchOpen(false);
    setDateRange(null);
    setLocateNonce((n) => n + 1);
  };

  if (!session) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
        className="sm:max-w-[780px] h-[82vh] max-h-[760px] p-0 gap-0 flex flex-col overflow-hidden"
      >
        <DialogHeader className="px-5 pt-4 pb-3 border-b bg-card shrink-0 space-y-2.5">
          <div className="flex items-center justify-between gap-3 pr-8">
            <div className="flex items-center gap-2.5 min-w-0">
              <Avatar className="size-9 rounded-lg border shrink-0">
                <AvatarImage src={session.small_head} />
                <AvatarFallback className="rounded-lg text-xs font-semibold">
                  {session.name.slice(0, 1)}
                </AvatarFallback>
              </Avatar>
              <div className="min-w-0">
                <DialogTitle className="text-base flex items-center gap-1.5 truncate">
                  <span className="truncate">{session.name}</span>
                  {isGroupSession(session) && (
                    <Badge variant="outline" className="text-[10px] px-1.5 py-0 shrink-0">
                      群聊
                    </Badge>
                  )}
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground tabular-nums">
                  {loading && total === 0
                    ? "正在加载聊天记录..."
                    : `当前筛选共 ${total.toLocaleString()} 条消息${
                        session.sent !== undefined && session.received !== undefined
                          ? ` · 统计期发 ${session.sent} / 收 ${session.received}`
                          : ""
                      }`}
                </DialogDescription>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <ChatDatePicker
                sessionDates={sessionDates}
                value={dateRange}
                onChange={(next) => {
                  setHighlightMsgId(null);
                  setDateRange(next);
                }}
                loading={loadingDates}
                align="end"
              />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant={searchOpen ? "secondary" : "ghost"}
                    size="icon-sm"
                    aria-label="在对话中搜索"
                    aria-pressed={searchOpen}
                    onClick={() => {
                      setSearchOpen((v) => {
                        if (v) {
                          setQuery("");
                          setDebouncedQuery("");
                        }
                        return !v;
                      });
                    }}
                  >
                    <Search className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>在对话中搜索</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={order === "asc" ? "切换为最新消息优先" : "切换为时间正序"}
                    onClick={() => {
                      setHighlightMsgId(null);
                      setOrder((o) => (o === "asc" ? "desc" : "asc"));
                    }}
                  >
                    <ArrowDownUp className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {order === "asc" ? "当前：正序（点击切换倒序）" : "当前：倒序（点击切换正序）"}
                </TooltipContent>
              </Tooltip>
              {onJumpToChatTab && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      className="ml-1 hidden sm:inline-flex gap-1"
                      onClick={() => {
                        onOpenChange(false);
                        onJumpToChatTab(sessWxid, highlightMsgId ?? undefined);
                      }}
                    >
                      <ExternalLink className="size-3" />
                      工作台打开
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>前往聊天记录主页面查看完整会话</TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>

          {searchOpen && (
            <div className="relative">
              <Label htmlFor="session-chat-dialog-search" className="sr-only">
                搜索该会话聊天记录
              </Label>
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
              <Input
                id="session-chat-dialog-search"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`搜索与 ${session.name} 的聊天记录...`}
                className="h-8 pl-8 pr-8 text-xs bg-muted/35"
              />
              {query && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="清空搜索"
                  onClick={() => setQuery("")}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" />
                </Button>
              )}
            </div>
          )}
        </DialogHeader>

        <ScrollArea
          viewportRef={setViewportNode}
          className="flex-1 min-h-0 bg-muted/20 px-4 py-3"
        >
          {loading && messages.length === 0 ? (
            <div className="flex h-64 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              <span>正在加载聊天记录...</span>
            </div>
          ) : messages.length === 0 ? (
            <Empty className="h-64 p-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <MessageSquare className="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">
                  {debouncedQuery || dateRange ? "当前筛选条件下暂无消息" : "暂无聊天记录"}
                </EmptyTitle>
              </EmptyHeader>
              {(debouncedQuery || dateRange) && (
                <EmptyContent>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setQuery("");
                      setDebouncedQuery("");
                      setDateRange(null);
                    }}
                  >
                    查看全部时间记录
                  </Button>
                </EmptyContent>
              )}
            </Empty>
          ) : (
            <div className="space-y-2 pb-2" style={{ overflowAnchor: "none" }}>
              {loading && (
                <div className="sticky top-0 z-10 flex justify-center py-1">
                  <span className="inline-flex items-center gap-1.5 rounded-full border bg-card/95 px-3 py-1 text-[11px] text-muted-foreground shadow-xs">
                    <Loader2 className="size-3 animate-spin text-primary" />
                    正在更新消息...
                  </span>
                </div>
              )}

              {hasPrev && (
                <div className="py-1.5 flex justify-center">
                  {loadingPrev ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full border bg-card px-3 py-1 text-[11px] text-muted-foreground">
                      <Loader2 className="size-3 animate-spin text-primary" />
                      {order === "desc" ? "正在加载较新消息..." : "正在加载更早消息..."}
                    </span>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={triggerLoadPrev}
                      className="rounded-full text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      {order === "desc" ? "点击或上滑加载较新消息" : "点击或上滑加载更早消息"}
                    </Button>
                  )}
                </div>
              )}

              {messages.map((m, idx) => {
                const curDate = formatDateOnly(m.create_time);
                const prevDate = idx > 0 ? formatDateOnly(messages[idx - 1].create_time) : "";
                const showDateSep = curDate !== prevDate;
                return (
                  <div key={String(m.id)} id={`sess-dlg-msg-${m.id}`}>
                    {showDateSep && (
                      <div className="my-3 flex items-center justify-center">
                        <span className="rounded-full border bg-card/90 px-3 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums shadow-2xs">
                          {curDate}
                        </span>
                      </div>
                    )}
                    <MessageBubble
                      message={m}
                      isSelf={m.speak === accountWxid}
                      accountWxid={accountWxid}
                      sessionWxid={sessWxid}
                      highlightQuery={debouncedQuery}
                      highlighted={highlightMsgId === String(m.id)}
                      onToggleStar={() => void handleStarClick(m)}
                      onOpenMedia={
                        onOpenMedia
                          ? (target) => onOpenMedia(attachSess(target), messages.map(attachSess))
                          : undefined
                      }
                      onInspectMessage={
                        onInspectMessage ? (target) => onInspectMessage(attachSess(target)) : undefined
                      }
                      onPreviewFile={
                        onPreviewFile ? (target) => onPreviewFile(attachSess(target)) : undefined
                      }
                      onLocateInContext={
                        debouncedQuery || dateRange ? handleLocateInContext : undefined
                      }
                    />
                  </div>
                );
              })}

              {hasMore && (
                <div className="py-1.5 flex justify-center">
                  {loadingMore ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full border bg-card px-3 py-1 text-[11px] text-muted-foreground">
                      <Loader2 className="size-3 animate-spin text-primary" />
                      {order === "asc" ? "正在加载较新消息..." : "正在加载更早消息..."}
                    </span>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={triggerLoadMore}
                      className="rounded-full text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      {order === "asc" ? "点击或下滑加载较新消息" : "点击或下滑加载更早消息"}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
