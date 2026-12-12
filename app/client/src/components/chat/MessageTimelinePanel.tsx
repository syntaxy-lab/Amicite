import type { RefObject } from "react";
import {
  ArrowDownUp,
  ArrowLeft,
  CheckSquare,
  Copy,
  Download,
  Info,
  Loader2,
  MessageCircle,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Star,
  UserCheck,
  X,
} from "lucide-react";
import { MessageBubble } from "@/components/MessageBubble";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatBytes, formatDateOnly } from "@/lib/api";
import type { CalendarDateFilter } from "@/lib/calendar";
import { isGroupSession } from "@/lib/utils";
import type {
  ChatMessage,
  ChatSession,
  GroupMemberItem,
  SessionDateCount,
} from "@/types/amicite";
import { ChatDatePicker } from "./ChatDatePicker";
import { MSG_CATEGORIES, MSG_PAGE_SIZE } from "./chatTypes";

interface MessageTimelinePanelProps {
  accountWxid: string;
  activeSess: ChatSession | null;
  sessionsLoaded: boolean;
  loading: boolean;
  messages: ChatMessage[];
  msgTotal: number;
  loadingMessages: boolean;
  loadingPrevMsgs: boolean;
  loadingMoreMsgs: boolean;
  hasPrevMsgs: boolean;
  hasMoreMsgs: boolean;
  typeCounts: Record<string, number>;
  msgCategory: string;
  onMsgCategoryChange: (category: string) => void;
  inChatSearchOpen: boolean;
  onToggleInChatSearch: () => void;
  inChatQuery: string;
  onInChatQueryChange: (query: string) => void;
  senderFilter: string;
  onClearSenderFilter: () => void;
  dateRange: CalendarDateFilter | null;
  onDateRangeChange: (next: CalendarDateFilter | null) => void;
  sessionDates: SessionDateCount[];
  loadingSessionDates?: boolean;
  msgOrder: "asc" | "desc";
  onToggleMsgOrder: () => void;
  selectMode: boolean;
  onToggleSelectMode: () => void;
  selectedMsgIds: Set<string>;
  highlightMsgId: string | null;
  groupMembers: GroupMemberItem[];
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  mobileInspectorOpen: boolean;
  onToggleMobileInspector: () => void;
  setMsgViewportEl: (node: HTMLDivElement | null) => void;
  msgTopSentinelRef: RefObject<HTMLDivElement | null>;
  msgBottomSentinelRef: RefObject<HTMLDivElement | null>;
  onBackToSessionList: () => void;
  onOpenExport: (sessIds?: string[], msgIds?: string[]) => void;
  onCopySelectedMessages: () => void;
  onTriggerLoadPrev: () => void;
  onToggleSelectMsg: (msgId: string) => void;
  onToggleStar: (msg: ChatMessage) => void;
  onDeleteMessage: (msg: ChatMessage) => void;
  onOpenMedia: (msg: ChatMessage) => void;
  onInspectMessage: (msg: ChatMessage) => void;
  onLocateInContext?: (msg: ChatMessage) => void;
  onPreviewFile?: (msg: ChatMessage) => void;
  onClearAllFilters: () => void;
}

export function MessageTimelinePanel({
  accountWxid,
  activeSess,
  sessionsLoaded,
  loading,
  messages,
  msgTotal,
  loadingMessages,
  loadingPrevMsgs,
  loadingMoreMsgs,
  hasPrevMsgs,
  hasMoreMsgs,
  typeCounts,
  msgCategory,
  onMsgCategoryChange,
  inChatSearchOpen,
  onToggleInChatSearch,
  inChatQuery,
  onInChatQueryChange,
  senderFilter,
  onClearSenderFilter,
  dateRange,
  onDateRangeChange,
  sessionDates,
  loadingSessionDates = false,
  msgOrder,
  onToggleMsgOrder,
  selectMode,
  onToggleSelectMode,
  selectedMsgIds,
  highlightMsgId,
  groupMembers,
  inspectorOpen,
  onToggleInspector,
  mobileInspectorOpen,
  onToggleMobileInspector,
  setMsgViewportEl,
  msgTopSentinelRef,
  msgBottomSentinelRef,
  onBackToSessionList,
  onOpenExport,
  onCopySelectedMessages,
  onTriggerLoadPrev,
  onToggleSelectMsg,
  onToggleStar,
  onDeleteMessage,
  onOpenMedia,
  onInspectMessage,
  onLocateInContext,
  onPreviewFile,
  onClearAllFilters,
}: MessageTimelinePanelProps) {
  const senderLabel = senderFilter
    ? groupMembers.find((gm) => gm.wxid === senderFilter)?.display_name ||
      groupMembers.find((gm) => gm.wxid === senderFilter)?.nickname ||
      senderFilter
    : "";

  return (
    <div
      className={`flex flex-col min-h-0 min-w-0 overflow-clip bg-muted/20 ${
        activeSess ? "flex" : "hidden md:flex"
      }`}
    >
      {/* 会话头部工具栏 */}
      <div className="border-b bg-card/90 backdrop-blur-xs">
        <div className="flex items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            {activeSess && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="返回会话列表"
                    className="md:hidden -ml-2"
                    onClick={onBackToSessionList}
                  >
                    <ArrowLeft className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>返回会话列表</TooltipContent>
              </Tooltip>
            )}
            {activeSess ? (
              <>
                <Avatar className="size-8 rounded-lg border shrink-0">
                  <AvatarImage src={activeSess.small_head} />
                  <AvatarFallback className="rounded-lg text-xs font-semibold">
                    {(activeSess.remark || activeSess.nickname || "聊").slice(0, 1)}
                  </AvatarFallback>
                </Avatar>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <p className="text-sm font-semibold truncate">
                      {activeSess.remark || activeSess.nickname || activeSess.wxid}
                    </p>
                    {isGroupSession(activeSess) && (
                      <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                        {Math.max(activeSess.member_count ?? 0, groupMembers.length) > 0
                          ? `${Math.max(activeSess.member_count ?? 0, groupMembers.length)}人`
                          : "群聊"}
                      </Badge>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground truncate tabular-nums">
                    共 {activeSess.total ?? messages.length} 条消息
                    {activeSess.size_bytes
                      ? ` · ${formatBytes(activeSess.size_bytes)}`
                      : ""}
                  </p>
                </div>
              </>
            ) : (
              <p className="text-sm font-semibold text-muted-foreground">消息时间线</p>
            )}
          </div>

          {activeSess && (
            <div className="flex items-center gap-1 shrink-0">
              <ChatDatePicker
                sessionDates={sessionDates}
                value={dateRange}
                onChange={onDateRangeChange}
                loading={loadingSessionDates}
                align="end"
              />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant={inChatSearchOpen ? "secondary" : "ghost"}
                    size="icon-sm"
                    aria-label="会话内搜索"
                    aria-pressed={inChatSearchOpen}
                    onClick={onToggleInChatSearch}
                  >
                    <Search className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>会话内搜索</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={
                      msgOrder === "asc" ? "切换为时间倒序" : "切换为时间正序"
                    }
                    onClick={onToggleMsgOrder}
                  >
                    <ArrowDownUp className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {msgOrder === "asc"
                    ? "当前时间正序（最新在底部），点击切换倒序"
                    : "当前时间倒序（最新在顶部），点击切换正序"}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant={selectMode ? "secondary" : "ghost"}
                    size="icon-sm"
                    aria-label="多选消息"
                    aria-pressed={selectMode}
                    onClick={onToggleSelectMode}
                  >
                    <CheckSquare className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>多选消息复制或导出</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="导出当前会话"
                    onClick={() => onOpenExport([activeSess.wxid])}
                  >
                    <Download className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>导出当前会话</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant={mobileInspectorOpen ? "secondary" : "ghost"}
                    size="icon-sm"
                    data-inspector-toggle="mobile"
                    className="xl:hidden"
                    aria-label="会话详情"
                    aria-expanded={mobileInspectorOpen}
                    onClick={onToggleMobileInspector}
                  >
                    <Info className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {mobileInspectorOpen
                    ? "收起会话详情"
                    : "查看会话详情、成员、媒体与日期"}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="hidden xl:inline-flex"
                    aria-label={inspectorOpen ? "收起详情面板" : "展开详情面板"}
                    aria-expanded={inspectorOpen}
                    onClick={onToggleInspector}
                  >
                    {inspectorOpen ? (
                      <PanelRightClose className="size-3.5" />
                    ) : (
                      <PanelRightOpen className="size-3.5" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {inspectorOpen ? "收起详情面板" : "展开详情面板"}
                </TooltipContent>
              </Tooltip>
            </div>
          )}
        </div>

        {/* 内联搜索栏 */}
        {activeSess && inChatSearchOpen && (
          <div className="px-4 pb-2.5 flex items-center gap-2">
            <div className="relative flex-1">
              <Label htmlFor="in-chat-search-input" className="sr-only">
                在当前会话中搜索关键词、文件名或语音转文字
              </Label>
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
              <Input
                id="in-chat-search-input"
                autoFocus
                value={inChatQuery}
                onChange={(e) => onInChatQueryChange(e.target.value)}
                placeholder="在当前会话中搜索关键词、文件名或语音转文字..."
                className="h-8 pl-8 pr-8 text-xs bg-muted/40"
              />
              {inChatQuery && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="清空会话内搜索"
                      onClick={() => onInChatQueryChange("")}
                      className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>清空会话内搜索</TooltipContent>
                </Tooltip>
              )}
            </div>
            <Badge variant="secondary" className="text-[11px] tabular-nums shrink-0">
              命中 {msgTotal} 条
            </Badge>
          </div>
        )}

        {/* 消息分类快捷筛选胶囊 */}
        {activeSess && (
          <div className="px-4 pb-2">
            <ToggleGroup
              type="single"
              size="sm"
              spacing={1.5}
              value={msgCategory}
              onValueChange={(v) => {
                if (v) onMsgCategoryChange(v);
              }}
              className="flex-wrap"
            >
              {MSG_CATEGORIES.map((cat) => {
                const cnt = typeCounts[cat.id] ?? 0;
                if (cat.id !== "all" && cnt === 0) return null;
                return (
                  <ToggleGroupItem
                    key={cat.id}
                    value={cat.id}
                    className="h-6 gap-1 rounded-full bg-muted/70 px-2.5 text-[11px] text-muted-foreground hover:text-foreground data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
                  >
                    {cat.id === "starred" && <Star className="size-2.5" />}
                    <span>{cat.label}</span>
                    <span className="opacity-75 tabular-nums">{cnt}</span>
                  </ToggleGroupItem>
                );
              })}
            </ToggleGroup>
          </div>
        )}

        {/* 激活的发送者过滤标签 */}
        {activeSess && senderFilter && (
          <div className="px-4 pb-2 flex flex-wrap items-center gap-1.5 text-[11px]">
            <Badge variant="outline" className="gap-1 bg-background pr-1">
              <UserCheck className="size-3 text-primary" />
              发送者：{senderLabel}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="清除发送者筛选"
                    onClick={onClearSenderFilter}
                    className="size-4 hover:text-destructive"
                  >
                    <X className="size-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>清除发送者筛选</TooltipContent>
              </Tooltip>
            </Badge>
          </div>
        )}
      </div>

      {/* 消息时间线滚动区 */}
      <ScrollArea viewportRef={setMsgViewportEl} className="flex-1 min-w-0 px-4 py-3">
        {!activeSess ? (
          !sessionsLoaded || loading ? (
            <div className="flex h-96 flex-col items-center justify-center text-center text-muted-foreground gap-2.5 px-4">
              <Loader2 className="size-6 animate-spin text-primary/70" />
              <p className="text-sm font-medium text-foreground/85">
                正在加载会话与消息...
              </p>
            </div>
          ) : (
            <Empty className="h-96 p-4">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <MessageCircle className="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">选择左侧会话开始查阅</EmptyTitle>
              </EmptyHeader>
            </Empty>
          )
        ) : loadingMessages && messages.length === 0 ? (
          <div className="space-y-4 py-4">
            <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin text-primary" />
              <span>正在加载聊天记录...</span>
            </div>
            {Array.from({ length: 6 }).map((_, idx) => {
              const right = idx % 2 === 1;
              return (
                <div
                  key={idx}
                  className={`flex items-start gap-2.5 ${
                    right ? "flex-row-reverse" : ""
                  }`}
                >
                  <Skeleton className="size-8 rounded-lg shrink-0" />
                  <div className="space-y-1.5 max-w-[60%]">
                    <Skeleton className={`h-3 w-16 ${right ? "ml-auto" : ""}`} />
                    <Skeleton className="h-9 w-52 rounded-2xl" />
                  </div>
                </div>
              );
            })}
          </div>
        ) : messages.length === 0 ? (
          <Empty className="h-80 p-4">
            <EmptyHeader>
              <EmptyTitle className="text-sm">
                {msgCategory !== "all" || inChatQuery || senderFilter || dateRange
                  ? "当前筛选条件下暂无消息"
                  : "该会话暂无归档消息"}
              </EmptyTitle>
            </EmptyHeader>
            {(msgCategory !== "all" || inChatQuery || senderFilter || dateRange) && (
              <EmptyContent>
                <Button variant="outline" size="sm" onClick={onClearAllFilters}>
                  清除所有过滤条件
                </Button>
              </EmptyContent>
            )}
          </Empty>
        ) : (
          <div className="space-y-2 pb-4" style={{ overflowAnchor: "none" }}>
            {loadingMessages && (
              <div className="sticky top-0 z-10 flex justify-center py-1">
                <span className="inline-flex items-center gap-1.5 rounded-full border bg-card/95 px-3 py-1 text-[11px] text-muted-foreground shadow-xs backdrop-blur-xs">
                  <Loader2 className="size-3 animate-spin text-primary" />
                  正在更新消息...
                </span>
              </div>
            )}
            {hasPrevMsgs ? (
              <div
                ref={msgTopSentinelRef}
                style={{ overflowAnchor: "none" }}
                className="py-2 flex items-center justify-center min-h-7 text-[11px] text-muted-foreground"
              >
                {loadingPrevMsgs ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border bg-card/85 px-3 py-1 shadow-2xs">
                    <Loader2 className="size-3.5 animate-spin text-primary" />
                    {msgOrder === "desc" ? "正在加载较新消息..." : "正在加载更早消息..."}
                  </span>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={onTriggerLoadPrev}
                    className="rounded-full text-[11px] text-muted-foreground/75 hover:text-foreground"
                  >
                    {msgOrder === "desc" ? "向上滚动加载较新消息" : "向上滚动加载更早消息"}
                  </Button>
                )}
              </div>
            ) : (
              !loadingMessages &&
              msgOrder === "asc" &&
              msgTotal > MSG_PAGE_SIZE && (
                <div className="pt-1 pb-2 flex items-center justify-center text-[11px] text-muted-foreground/70 tabular-nums">
                  已到最早消息 · 共 {msgTotal} 条
                </div>
              )
            )}
            {messages.map((m, idx) => {
              const curDate = formatDateOnly(m.create_time);
              const prevDate =
                idx > 0 ? formatDateOnly(messages[idx - 1].create_time) : "";
              const showDateSep = curDate !== prevDate;
              const isSelf = m.speak === accountWxid;
              return (
                <div key={String(m.id)}>
                  {showDateSep && (
                    <div className="my-3 flex items-center justify-center">
                      <span className="rounded-full border bg-card/90 px-3 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums shadow-2xs">
                        {curDate}
                      </span>
                    </div>
                  )}
                  <MessageBubble
                    message={m}
                    isSelf={isSelf}
                    accountWxid={accountWxid}
                    sessionWxid={activeSess?.wxid}
                    highlightQuery={inChatQuery}
                    highlighted={highlightMsgId === String(m.id)}
                    selectMode={selectMode}
                    selected={selectedMsgIds.has(String(m.id))}
                    onToggleSelect={onToggleSelectMsg}
                    onToggleStar={onToggleStar}
                    onDeleteMessage={onDeleteMessage}
                    onOpenMedia={onOpenMedia}
                    onInspectMessage={onInspectMessage}
                    onLocateInContext={onLocateInContext}
                    onPreviewFile={onPreviewFile}
                  />
                </div>
              );
            })}
            {hasMoreMsgs ? (
              <div
                ref={msgBottomSentinelRef}
                style={{ overflowAnchor: "none" }}
                className="py-3 flex items-center justify-center min-h-8 text-[11px] text-muted-foreground"
              >
                {loadingMoreMsgs ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 className="size-3.5 animate-spin text-primary" />
                    {msgOrder === "asc" ? "正在加载较新消息..." : "正在加载更早消息..."}
                  </span>
                ) : (
                  <span className="h-1 w-full" aria-hidden="true" />
                )}
              </div>
            ) : (
              msgTotal > MSG_PAGE_SIZE && (
                <div className="pt-3 pb-1 flex items-center justify-center text-[11px] text-muted-foreground/70 tabular-nums">
                  {msgOrder === "desc" || !hasPrevMsgs
                    ? `已加载全部 ${msgTotal} 条消息`
                    : "已是最新消息"}
                </div>
              )
            )}
          </div>
        )}
      </ScrollArea>

      {/* 多选浮动底栏 */}
      {selectMode && activeSess && (
        <div className="border-t bg-card px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground tabular-nums">
            已勾选 <strong className="text-foreground">{selectedMsgIds.size}</strong> 条消息
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={selectedMsgIds.size === 0}
              onClick={onCopySelectedMessages}
            >
              <Copy className="size-3.5" />
              复制文本
            </Button>
            <Button
              size="sm"
              disabled={selectedMsgIds.size === 0}
              onClick={() => onOpenExport([activeSess.wxid], [...selectedMsgIds])}
            >
              <Download className="size-3.5" />
              导出所选 ({selectedMsgIds.size})
            </Button>
            <Button size="sm" variant="ghost" onClick={onToggleSelectMode}>
              取消
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
