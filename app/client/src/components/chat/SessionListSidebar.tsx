import { useEffect, useRef, useState } from "react";
import {
  FileArchive,
  Loader2,
  MessageSquare,
  Pin,
  Search,
  SlidersHorizontal,
  UploadCloud,
  Users,
  X,
} from "lucide-react";
import { RichMessageText } from "@/components/RichMessageText";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api, formatDateOnly } from "@/lib/api";
import {
  getMessageSenderName,
  isGroupSession,
  isScrollNearBottom,
  isWecomContact,
} from "@/lib/utils";
import type { ChatMessage, ChatSession } from "@/types/amicite";
import type { SessionSortOrder, SessionTypeFilter } from "./chatTypes";

interface SessionListSidebarProps {
  accountWxid?: string;
  activeSess: ChatSession | null;
  allSessionsCount: number;
  filteredSessionsCount: number;
  visibleSessions: ChatSession[];
  sessionsLoaded: boolean;
  loading: boolean;
  sessionSearch: string;
  onSessionSearchChange: (value: string) => void;
  sessionType: SessionTypeFilter;
  onSessionTypeChange: (value: SessionTypeFilter) => void;
  sessionSort: SessionSortOrder;
  onSessionSortChange: (value: SessionSortOrder) => void;
  hasMoreSessions: boolean;
  onLoadMoreSessions: () => void;
  onSelectSession: (sess: ChatSession) => void;
  onJumpToMessage?: (sessionWxid: string, messageId?: string) => void;
  onOpenGlobalSearch?: (query?: string) => void;
  onResetFilters: () => void;
  onRequestBackup?: () => void;
  onRequestImport?: () => void;
  isBackingUp?: boolean;
  backupMsg?: string;
  backupProc?: number;
  setSessionsViewportEl: (node: HTMLDivElement | null) => void;
  setSessionsSentinelEl: (node: HTMLDivElement | null) => void;
}

export function SessionListSidebar({
  accountWxid,
  activeSess,
  allSessionsCount,
  filteredSessionsCount,
  visibleSessions,
  sessionsLoaded,
  loading,
  sessionSearch,
  onSessionSearchChange,
  sessionType,
  onSessionTypeChange,
  sessionSort,
  onSessionSortChange,
  hasMoreSessions,
  onLoadMoreSessions,
  onSelectSession,
  onJumpToMessage,
  onOpenGlobalSearch,
  onResetFilters,
  onRequestBackup,
  onRequestImport,
  isBackingUp = false,
  backupMsg,
  backupProc,
  setSessionsViewportEl,
  setSessionsSentinelEl,
}: SessionListSidebarProps) {
  const trimmedQuery = sessionSearch.trim();
  const [msgResults, setMsgResults] = useState<ChatMessage[]>([]);
  const [msgTotal, setMsgTotal] = useState(0);
  const [searchingMsgs, setSearchingMsgs] = useState(false);
  const msgReqSeqRef = useRef(0);

  useEffect(() => {
    if (!accountWxid || !trimmedQuery) {
      msgReqSeqRef.current += 1;
      setSearchingMsgs(false);
      setMsgResults([]);
      setMsgTotal(0);
      return;
    }

    const controller = new AbortController();
    const seq = ++msgReqSeqRef.current;
    setSearchingMsgs(true);

    const timer = window.setTimeout(async () => {
      try {
        const res = await api.searchMessages(accountWxid, {
          q: trimmedQuery,
          page: 1,
          size: 20,
          signal: controller.signal,
        });
        if (msgReqSeqRef.current === seq) {
          setMsgResults(res.chats ?? []);
          setMsgTotal(res.total ?? 0);
        }
      } catch {
        if (!controller.signal.aborted && msgReqSeqRef.current === seq) {
          setMsgResults([]);
          setMsgTotal(0);
        }
      } finally {
        if (msgReqSeqRef.current === seq) {
          setSearchingMsgs(false);
        }
      }
    }, 200);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [accountWxid, trimmedQuery]);

  const showUnifiedMessageSearch = Boolean(accountWxid && trimmedQuery);
  const hasAnyMatches =
    filteredSessionsCount > 0 ||
    (showUnifiedMessageSearch && (searchingMsgs || msgResults.length > 0));

  return (
    <div
      className={`flex flex-col min-h-0 min-w-0 overflow-clip md:border-r bg-card ${
        activeSess ? "hidden md:flex" : "flex"
      }`}
    >
      <div className="p-3 border-b space-y-2">
        <div className="relative">
          <Label htmlFor="session-list-search" className="sr-only">
            搜索会话或全部聊天记录
          </Label>
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
          <Input
            id="session-list-search"
            value={sessionSearch}
            onChange={(e) => onSessionSearchChange(e.target.value)}
            placeholder="搜索会话或全部聊天记录..."
            className={`h-8 pl-8 text-xs bg-muted/40 ${
              sessionSearch && onOpenGlobalSearch
                ? "pr-14"
                : sessionSearch || onOpenGlobalSearch
                ? "pr-8"
                : "pr-3"
            }`}
          />
          <div className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
            {sessionSearch && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => onSessionSearchChange("")}
                    className="text-muted-foreground hover:text-foreground"
                    aria-label="清空搜索"
                  >
                    <X className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>清空搜索</TooltipContent>
              </Tooltip>
            )}
            {onOpenGlobalSearch && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => onOpenGlobalSearch(trimmedQuery)}
                    className="text-muted-foreground hover:text-foreground"
                    aria-label="高级全文搜索"
                  >
                    <SlidersHorizontal className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>按类型/日期高级搜索 (⌘K)</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="session-type-filter" className="sr-only">
            会话筛选
          </Label>
          <Select
            value={sessionType}
            onValueChange={(v) => onSessionTypeChange(v as SessionTypeFilter)}
          >
            <SelectTrigger
              id="session-type-filter"
              aria-label="会话筛选"
              size="sm"
              className="flex-1 bg-background"
            >
              <SelectValue placeholder="个人与群聊" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">
                个人与群聊
              </SelectItem>
              <SelectItem value="dm" className="text-xs">
                单聊
              </SelectItem>
              <SelectItem value="group" className="text-xs">
                群聊
              </SelectItem>
              <SelectItem value="official" className="text-xs">
                公众号
              </SelectItem>
              <SelectItem value="starred" className="text-xs">
                收藏
              </SelectItem>
            </SelectContent>
          </Select>

          <Label htmlFor="session-sort-select" className="sr-only">
            会话排序
          </Label>
          <Select
            value={sessionSort}
            onValueChange={(v) => onSessionSortChange(v as SessionSortOrder)}
          >
            <SelectTrigger
              id="session-sort-select"
              aria-label="会话排序"
              size="sm"
              className="flex-1 bg-background"
            >
              <SelectValue placeholder="排序" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="recent" className="text-xs">
                最新
              </SelectItem>
              <SelectItem value="count" className="text-xs">
                条数
              </SelectItem>
              <SelectItem value="name" className="text-xs">
                名称
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <ScrollArea
        viewportRef={setSessionsViewportEl}
        className="flex-1 min-w-0 p-2"
        onViewportScroll={(e) => {
          if (hasMoreSessions && isScrollNearBottom(e.currentTarget, 220)) {
            onLoadMoreSessions();
          }
        }}
      >
        {!sessionsLoaded || (loading && allSessionsCount === 0) ? (
          <div className="space-y-2 p-1">
            <div className="flex items-center gap-2 px-2 py-1 text-[11px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin text-primary" />
              <span>正在加载会话列表...</span>
            </div>
            {Array.from({ length: 7 }).map((_, idx) => (
              <div key={idx} className="flex items-center gap-2.5 rounded-xl p-2.5">
                <Skeleton className="size-9 rounded-lg shrink-0" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Skeleton className="h-3 w-24" />
                    <Skeleton className="h-2.5 w-8" />
                  </div>
                  <Skeleton className="h-2.5 w-36" />
                </div>
              </div>
            ))}
          </div>
        ) : allSessionsCount === 0 ? (
          <Empty className="h-80 p-5">
            <EmptyHeader>
              <EmptyMedia
                variant="icon"
                className="size-12 rounded-2xl bg-primary/10 text-primary"
              >
                {isBackingUp ? (
                  <Loader2 className="size-6 animate-spin" />
                ) : (
                  <MessageSquare className="size-6" />
                )}
              </EmptyMedia>
              <EmptyTitle className="text-sm">
                {isBackingUp ? "正在从手机同步聊天记录" : "暂无会话"}
              </EmptyTitle>
              {isBackingUp && (
                <EmptyDescription className="text-xs leading-relaxed">
                  {backupMsg || "正在接收并解析手机端迁移数据"}（
                  {Math.max(0, Math.min(100, Math.round((backupProc ?? 0) * 100)))}%）
                </EmptyDescription>
              )}
            </EmptyHeader>
            {isBackingUp && (
              <Progress
                value={Math.max(0, Math.min(100, Math.round((backupProc ?? 0) * 100)))}
                className="w-full max-w-[180px] h-1.5"
              />
            )}
            {(onRequestBackup || onRequestImport) && (
              <EmptyContent className="flex-row flex-wrap justify-center gap-2">
                {onRequestBackup && (
                  <Button size="sm" onClick={onRequestBackup}>
                    <UploadCloud className="size-3.5" />
                    {isBackingUp ? "查看备份进度" : "选择备份"}
                  </Button>
                )}
                {!isBackingUp && onRequestImport && (
                  <Button size="sm" variant={onRequestBackup ? "outline" : "default"} onClick={onRequestImport}>
                    <FileArchive className="size-3.5" />
                    导入离线备份
                  </Button>
                )}
              </EmptyContent>
            )}
          </Empty>
        ) : !hasAnyMatches ? (
          <Empty className="h-64 p-4">
            <EmptyHeader>
              <EmptyTitle className="text-xs">
                {trimmedQuery ? "未找到匹配会话或记录" : "未找到匹配会话"}
              </EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={onResetFilters}>
                重置筛选
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="space-y-1">
            {showUnifiedMessageSearch && filteredSessionsCount > 0 && (
              <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-muted-foreground">
                相关会话 ({filteredSessionsCount})
              </div>
            )}
            {visibleSessions.map((s) => {
              const active = activeSess?.wxid === s.wxid;
              const name = s.remark || s.nickname || s.wxid;
              return (
                <button
                  key={s.wxid}
                  type="button"
                  onClick={() => onSelectSession(s)}
                  className={`flex w-full min-w-0 overflow-hidden items-center gap-2.5 rounded-xl p-2.5 text-left transition-all cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    active
                      ? "bg-accent text-accent-foreground shadow-2xs"
                      : "hover:bg-muted/60"
                  }`}
                >
                  <div className="relative shrink-0">
                    <Avatar className="size-9 rounded-lg border">
                      <AvatarImage src={s.small_head} />
                      <AvatarFallback className="rounded-lg text-xs font-semibold">
                        {name.slice(0, 1)}
                      </AvatarFallback>
                    </Avatar>
                    {isGroupSession(s) && (
                      <span className="absolute -bottom-1 -right-1 flex size-4 items-center justify-center rounded-full bg-card border text-muted-foreground">
                        <Users className="size-2.5" />
                      </span>
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <p className="truncate text-xs font-semibold flex items-center gap-1">
                        {s.pinned && (
                          <Pin className="size-2.5 text-primary shrink-0" />
                        )}
                        <span className="truncate">{name}</span>
                        {isWecomContact(s) && (
                          <Badge
                            variant="info"
                            className="h-4 px-1 text-[9px] font-medium shrink-0"
                          >
                            企微
                          </Badge>
                        )}
                      </p>
                      <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
                        {s.end_time ? formatDateOnly(s.end_time).slice(5) : ""}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <p className="truncate text-[11px] text-muted-foreground">
                        {s.display_content ? (
                          <RichMessageText text={s.display_content} compact />
                        ) : (
                          `${s.total ?? 0} 条消息`
                        )}
                      </p>
                      <span className="rounded-full bg-muted px-1.5 py-0 text-[10px] text-muted-foreground tabular-nums shrink-0">
                        {s.total ?? 0}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}
            {hasMoreSessions ? (
              <div ref={setSessionsSentinelEl} className="py-2 flex justify-center">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={onLoadMoreSessions}
                  className="rounded-full text-[11px] text-muted-foreground hover:text-foreground"
                >
                  向下滚动加载更多会话 ({visibleSessions.length}/{filteredSessionsCount})
                </Button>
              </div>
            ) : (
              filteredSessionsCount > 40 && (
                <div className="py-2 text-center text-[11px] text-muted-foreground/70 tabular-nums">
                  已加载全部 {filteredSessionsCount} 个会话
                </div>
              )
            )}

            {showUnifiedMessageSearch && (
              <div className="pt-2 mt-2 border-t space-y-1">
                <div className="flex items-center justify-between gap-2 px-2 py-0.5">
                  <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <span>聊天记录</span>
                    {searchingMsgs ? (
                      <Loader2 className="size-3 animate-spin text-primary" />
                    ) : (
                      <span className="tabular-nums">({msgTotal})</span>
                    )}
                  </span>
                  {onOpenGlobalSearch && msgTotal > msgResults.length && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => onOpenGlobalSearch(trimmedQuery)}
                      className="h-5 px-1.5 text-[10px] text-primary hover:text-primary"
                    >
                      查看全部
                    </Button>
                  )}
                </div>

                {!searchingMsgs && msgResults.length === 0 ? (
                  <p className="px-2 py-2 text-[11px] text-muted-foreground">
                    暂无匹配的全文消息
                  </p>
                ) : (
                  msgResults.map((m) => {
                    const sender = getMessageSenderName(m);
                    const sessionLabel = m.session_name || m.session_wxid || "会话";
                    return (
                      <button
                        key={`${m.session_wxid}-${m.id}`}
                        type="button"
                        onClick={() => {
                          if (m.session_wxid) {
                            onJumpToMessage?.(m.session_wxid, String(m.id));
                          }
                        }}
                        className="flex w-full min-w-0 flex-col gap-0.5 rounded-xl p-2 text-left transition-all hover:bg-muted/60 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="truncate text-[11px] font-semibold text-foreground">
                            {sessionLabel}
                          </span>
                          <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
                            {formatDateOnly(m.create_time).slice(5)}
                          </span>
                        </div>
                        <p className="truncate text-[11px] text-muted-foreground">
                          <span className="text-foreground/75">{sender}：</span>
                          <RichMessageText
                            text={m.content || m.voice_text || ""}
                            highlightQuery={trimmedQuery}
                            compact
                          />
                        </p>
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
