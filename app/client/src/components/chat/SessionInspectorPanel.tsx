import {
  ArrowUpRight,
  Calendar,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Info,
  Link2,
  Loader2,
  MapPin,
  Pause,
  Play,
  Trash2,
  Users,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatBytes, formatDateOnly } from "@/lib/api";
import type { CalendarDateFilter } from "@/lib/calendar";
import { MSG_TYPE, isVisualMediaMsgType } from "@/lib/constants";
import { isGroupSession, isOfficialSession, isScrollNearBottom, isWecomContact } from "@/lib/utils";
import {
  makeVoiceKey,
  toggleVoicePlayback,
  type VoicePlayerState,
} from "@/lib/voicePlayer";
import type {
  ChatMessage,
  ChatSession,
  GroupMemberItem,
  SessionDateCount,
} from "@/types/amicite";
import { ChatDateCalendar } from "./ChatDatePicker";
import {
  INSPECTOR_MEDIA_CATEGORIES,
  type InspectorMediaCategory,
  type InspectorTab,
} from "./chatTypes";

interface SessionInspectorPanelProps {
  accountWxid: string;
  activeSess: ChatSession | null;
  inspectorOpen: boolean;
  mobileInspectorOpen: boolean;
  onMobileInspectorOpenChange: (open: boolean) => void;
  drawerContainer?: HTMLElement | null;
  inspectorTab: InspectorTab;
  onInspectorTabChange: (tab: InspectorTab) => void;
  loadingInspector: boolean;
  groupMembers: GroupMemberItem[];
  memberRenderLimit: number;
  sessionDates: SessionDateCount[];
  sessionMediaItems: ChatMessage[];
  mediaCategory: InspectorMediaCategory;
  onMediaCategoryChange: (cat: InspectorMediaCategory) => void;
  mediaCounts: Record<string, number>;
  loadingMoreMedia: boolean;
  inspectorHasMore: boolean;
  senderFilter: string;
  onToggleSenderFilter: (wxid: string) => void;
  dateRange: CalendarDateFilter | null;
  onDateRangeChange: (next: CalendarDateFilter | null) => void;
  loadingSessionDates?: boolean;
  voicePlayer: VoicePlayerState;
  setDesktopInspectorViewportEl: (node: HTMLDivElement | null) => void;
  setMobileInspectorViewportEl: (node: HTMLDivElement | null) => void;
  setInspectorSentinelEl: (node: HTMLDivElement | null) => void;
  onLoadMore: () => void;
  onOpenExport: (sessIds: string[]) => void;
  onRequestDeleteSession: (sess: ChatSession) => void;
  onOpenLightbox: (msg: ChatMessage, items: ChatMessage[]) => void;
  onJumpToMessage: (sessWxid: string, msgId: string) => void;
  onPreviewFile?: (msg: ChatMessage) => void;
}

interface SessionInspectorBodyProps extends Omit<
  SessionInspectorPanelProps,
  "inspectorOpen" | "mobileInspectorOpen" | "onMobileInspectorOpenChange" | "drawerContainer" | "setDesktopInspectorViewportEl" | "setMobileInspectorViewportEl"
> {
  viewportRef: (node: HTMLDivElement | null) => void;
  onCloseOverlay?: () => void;
}

function SessionInspectorBody({
  accountWxid,
  activeSess,
  inspectorTab,
  onInspectorTabChange,
  loadingInspector,
  groupMembers,
  memberRenderLimit,
  sessionDates,
  sessionMediaItems,
  mediaCategory,
  onMediaCategoryChange,
  mediaCounts,
  loadingMoreMedia,
  inspectorHasMore,
  senderFilter,
  onToggleSenderFilter,
  dateRange,
  onDateRangeChange,
  loadingSessionDates = false,
  voicePlayer,
  viewportRef,
  setInspectorSentinelEl,
  onLoadMore,
  onOpenExport,
  onRequestDeleteSession,
  onOpenLightbox,
  onJumpToMessage,
  onPreviewFile,
  onCloseOverlay,
}: SessionInspectorBodyProps) {
  const activeSessIsGroup = Boolean(activeSess && isGroupSession(activeSess));
  return (
    <>
      <div className="px-3 py-2 border-b bg-muted/20 shrink-0">
        <Tabs
          value={inspectorTab}
          onValueChange={(v) => onInspectorTabChange(v as InspectorTab)}
        >
          <TabsList className="w-full h-8 p-0.5">
            {[
              { id: "overview" as const, label: "概览", icon: Info },
              ...(activeSessIsGroup
                ? [{ id: "members" as const, label: "成员", icon: Users }]
                : []),
              { id: "media" as const, label: "媒体", icon: ImageIcon },
              { id: "dates" as const, label: "日期", icon: Calendar },
            ].map((t) => {
              const Icon = t.icon;
              return (
                <TabsTrigger
                  key={t.id}
                  value={t.id}
                  className="h-7 gap-1 px-1.5 text-[11px] data-[state=active]:text-primary"
                >
                  <Icon className="size-3" />
                  {t.label}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>
      </div>

      <ScrollArea
        viewportRef={viewportRef}
        className="flex-1 min-h-0 min-w-0 p-3.5"
        onViewportScroll={(e) => {
          if (!isScrollNearBottom(e.currentTarget, 160)) return;
          onLoadMore();
        }}
      >
        {!activeSess ? (
          <div className="py-16 text-center text-xs text-muted-foreground">
            选中会话后可查看成员、媒体和日期索引
          </div>
        ) : inspectorTab === "overview" ? (
          <div className="space-y-4 min-w-0">
            <div className="flex flex-col items-center text-center gap-2 pt-1 min-w-0">
              <Avatar className="size-14 rounded-2xl border shadow-xs">
                <AvatarImage src={activeSess.small_head} />
                <AvatarFallback className="rounded-2xl text-lg font-semibold bg-primary/10 text-primary">
                  {(activeSess.remark || activeSess.nickname || "聊").slice(0, 1)}
                </AvatarFallback>
              </Avatar>
              <div className="w-full min-w-0">
                <p className="text-sm font-semibold truncate">
                  {activeSess.remark || activeSess.nickname}
                </p>
                <p className="text-[11px] text-muted-foreground font-mono mt-0.5 break-all">
                  {activeSess.alias || activeSess.wxid}
                </p>
              </div>
              {activeSess.signature && (
                <p className="w-full break-words text-[11px] text-muted-foreground bg-muted/50 rounded-lg px-2.5 py-1.5 leading-relaxed">
                  {activeSess.signature}
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2 text-center">
              <div className="min-w-0 rounded-xl border bg-muted/30 p-2.5">
                <p className="text-[10px] text-muted-foreground">归档消息</p>
                <p className="text-base font-bold tabular-nums mt-0.5 truncate">
                  {activeSess.total ?? 0}
                </p>
              </div>
              <div className="min-w-0 rounded-xl border bg-muted/30 p-2.5">
                <p className="text-[10px] text-muted-foreground">活跃天数</p>
                <p className="text-base font-bold tabular-nums mt-0.5 truncate">
                  {sessionDates.length}
                </p>
              </div>
            </div>

            <div className="space-y-2 rounded-xl border bg-muted/20 p-3 text-xs">
              <div className="flex items-center justify-between gap-2 min-w-0">
                <span className="text-muted-foreground shrink-0">会话类型</span>
                <span className="font-medium truncate text-right">
                  {activeSessIsGroup
                    ? "群聊"
                    : isWecomContact(activeSess)
                    ? activeSess.company
                      ? `企业微信 · ${activeSess.company}`
                      : "企业微信"
                    : isOfficialSession(activeSess)
                    ? "公众号"
                    : "好友单聊"}
                </span>
              </div>
              {activeSess.region && (
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-muted-foreground shrink-0">地区</span>
                  <span className="font-medium truncate text-right">
                    {activeSess.region}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2 min-w-0">
                <span className="text-muted-foreground shrink-0">首条记录</span>
                <span className="font-medium tabular-nums truncate text-right">
                  {activeSess.start_time ? formatDateOnly(activeSess.start_time) : "暂无"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 min-w-0">
                <span className="text-muted-foreground shrink-0">最近消息</span>
                <span className="font-medium tabular-nums truncate text-right">
                  {activeSess.end_time ? formatDateOnly(activeSess.end_time) : "暂无"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 min-w-0">
                <span className="text-muted-foreground shrink-0">占用体积</span>
                <span className="font-medium tabular-nums truncate text-right">
                  {formatBytes(activeSess.size_bytes)}
                </span>
              </div>
            </div>

            <div className="space-y-2">
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={() => {
                  onCloseOverlay?.();
                  onOpenExport([activeSess.wxid]);
                }}
              >
                <Download className="size-3.5" />
                导出本会话记录
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="w-full text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => {
                  onCloseOverlay?.();
                  onRequestDeleteSession(activeSess);
                }}
              >
                <Trash2 className="size-3.5" />
                删除本会话归档
              </Button>
            </div>
          </div>
        ) : inspectorTab === "members" ? (
          <div className="space-y-2">
            <p className="text-[11px] text-muted-foreground">
              点击群成员可筛选只看 TA 的发言
            </p>
            {loadingInspector ? (
              <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin text-primary" />
                正在加载成员信息...
              </div>
            ) : groupMembers.length === 0 ? (
              <p className="py-8 text-center text-xs text-muted-foreground">
                暂无群成员信息
              </p>
            ) : (
              groupMembers.slice(0, memberRenderLimit).map((gm) => {
                const active = senderFilter === gm.wxid;
                const display = gm.display_name || gm.nickname;
                return (
                  <button
                    key={gm.wxid}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      onToggleSenderFilter(gm.wxid);
                      onCloseOverlay?.();
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl border p-2 text-left transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      active
                        ? "border-primary bg-primary/10"
                        : "bg-background/60 hover:bg-muted/50"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Avatar className="size-7 rounded-lg border shrink-0">
                        <AvatarImage src={gm.head} />
                        <AvatarFallback className="rounded-lg text-[11px]">
                          {display.slice(0, 1)}
                        </AvatarFallback>
                      </Avatar>
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium">{display}</p>
                        {gm.role && gm.role !== "member" && (
                          <span className="text-[10px] text-primary">
                            {gm.role === "owner" ? "群主" : "管理员"}
                          </span>
                        )}
                      </div>
                    </div>
                    <Badge variant="secondary" className="text-[10px] tabular-nums shrink-0">
                      {gm.message_count} 条
                    </Badge>
                  </button>
                );
              })
            )}
          </div>
        ) : inspectorTab === "media" ? (
          (() => {
            const visualItems = sessionMediaItems.filter((m) =>
              isVisualMediaMsgType(m.msg_type)
            );
            const otherItems = sessionMediaItems.filter(
              (m) =>
                m.msg_type === MSG_TYPE.APP ||
                m.msg_type === MSG_TYPE.VOICE ||
                m.msg_type === MSG_TYPE.LOCATION
            );
            const hasAnyMediaInSession =
              (mediaCounts.all ?? 0) > 0 ||
              mediaCategory !== "all" ||
              sessionMediaItems.length > 0;
            const activeCategoryLabel =
              INSPECTOR_MEDIA_CATEGORIES.find((c) => c.id === mediaCategory)?.label ?? "该类";

            return (
              <div className="space-y-2.5">
                {hasAnyMediaInSession && (
                  <ToggleGroup
                    type="single"
                    size="sm"
                    spacing={1.5}
                    value={mediaCategory}
                    onValueChange={(v) => {
                      if (v) onMediaCategoryChange(v as InspectorMediaCategory);
                    }}
                    className="flex-wrap"
                  >
                    {INSPECTOR_MEDIA_CATEGORIES.map((cat) => {
                      const cnt = mediaCounts[cat.id] ?? 0;
                      if (cat.id !== "all" && cat.id !== mediaCategory && cnt === 0) {
                        return null;
                      }
                      return (
                        <ToggleGroupItem
                          key={cat.id}
                          value={cat.id}
                          className="h-6 gap-1 rounded-full bg-muted/70 px-2 text-[11px] text-muted-foreground hover:text-foreground data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
                        >
                          <span>{cat.label}</span>
                          {(cnt > 0 || cat.id === "all") && (
                            <span className="opacity-75 tabular-nums">{cnt}</span>
                          )}
                        </ToggleGroupItem>
                      );
                    })}
                  </ToggleGroup>
                )}

                {loadingInspector ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin text-primary" />
                    正在加载媒体与文件...
                  </div>
                ) : sessionMediaItems.length === 0 ? (
                  <p className="py-10 text-center text-xs text-muted-foreground">
                    {mediaCategory === "all"
                      ? "本会话暂无图片、文件或链接"
                      : `本会话暂无${activeCategoryLabel}内容`}
                  </p>
                ) : (
                  <>
                    {visualItems.length > 0 && (
                      <div className="grid grid-cols-2 gap-2">
                        {visualItems.map((m) => {
                          const visualThumb =
                            m.msg_type === MSG_TYPE.VIDEO ? m.thumb_url : m.thumb_url || m.media_url;
                          return (
                            <button
                              key={String(m.id)}
                              type="button"
                              aria-label={
                                m.msg_type === MSG_TYPE.VIDEO
                                  ? `预览视频${m.duration ? `（${m.duration} 秒）` : ""}`
                                  : "预览图片"
                              }
                              onClick={() => {
                                onCloseOverlay?.();
                                onOpenLightbox(m, sessionMediaItems);
                              }}
                              className="group relative aspect-video overflow-hidden rounded-lg border bg-muted cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {visualThumb ? (
                                <img
                                  src={visualThumb}
                                  alt={m.content}
                                  loading="lazy"
                                  decoding="async"
                                  referrerPolicy="no-referrer"
                                  className="size-full object-cover group-hover:scale-105 transition-transform"
                                />
                              ) : (
                                <div className="flex size-full items-center justify-center bg-muted/60">
                                  <Film className="size-6 text-muted-foreground" />
                                </div>
                              )}
                              {m.msg_type === MSG_TYPE.VIDEO && (
                                <span className="absolute bottom-1 right-1 rounded bg-foreground/80 px-1 text-[9px] text-background">
                                  {m.duration ?? 0}s
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {otherItems.length > 0 && (
                      <div className="space-y-1.5">
                        {otherItems.map((m) => {
                      if (m.msg_type === MSG_TYPE.VOICE) {
                        const resolvedSess = (m.session_wxid || activeSess?.wxid || "").trim();
                        const vKey = makeVoiceKey(accountWxid, resolvedSess, m.id);
                        const vActive = voicePlayer.activeKey === vKey;
                        const vLoading = vActive && voicePlayer.status === "loading";
                        const vPlaying = vActive && voicePlayer.status === "playing";
                        return (
                          <div
                            key={String(m.id)}
                            className="flex w-full items-center gap-2 rounded-lg border bg-background/70 p-2 hover:border-primary/40"
                          >
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="icon-sm"
                                  disabled={vLoading}
                                  onClick={() =>
                                    void toggleVoicePlayback({
                                      accountWxid,
                                      sessionWxid: resolvedSess,
                                      message: m,
                                    })
                                  }
                                  aria-label={vPlaying ? "暂停" : "播放语音"}
                                  className="shrink-0 text-primary hover:bg-primary/10"
                                >
                                  {vLoading ? (
                                    <Loader2 className="size-3.5 animate-spin" />
                                  ) : vPlaying ? (
                                    <Pause className="size-3.5 fill-current" />
                                  ) : (
                                    <Play className="size-3.5 fill-current ml-0.5" />
                                  )}
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent>
                                {vPlaying ? "暂停" : "播放语音"}
                              </TooltipContent>
                            </Tooltip>
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => {
                                if (activeSess) {
                                  onJumpToMessage(activeSess.wxid, String(m.id));
                                }
                                onCloseOverlay?.();
                              }}
                              className="h-auto min-w-0 flex-1 flex-col items-start gap-0 px-1.5 py-0.5 text-left font-normal"
                            >
                              <p className="w-full truncate text-[11px] font-medium">
                                {m.voice_text || `语音消息 ${m.duration ?? 0}"`}
                              </p>
                              <p className="text-[10px] text-muted-foreground tabular-nums">
                                {formatDateOnly(m.create_time)}
                                {m.duration ? ` · ${m.duration}"` : ""}
                              </p>
                            </Button>
                          </div>
                        );
                      }
                      if (m.sub_type === "file") {
                        return (
                          <div
                            key={String(m.id)}
                            className="flex w-full items-center gap-1.5 rounded-lg border bg-background/70 p-2 hover:border-primary/40"
                          >
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => {
                                onCloseOverlay?.();
                                if (onPreviewFile) {
                                  onPreviewFile(m);
                                } else if (activeSess) {
                                  onJumpToMessage(activeSess.wxid, String(m.id));
                                }
                              }}
                              className="h-auto min-w-0 flex-1 justify-start gap-2 px-1.5 py-0.5 text-left font-normal"
                            >
                              <FileText className="size-4 text-info shrink-0" />
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-[11px] font-medium">
                                  {m.file_name || m.content}
                                </p>
                                <p className="text-[10px] text-muted-foreground tabular-nums">
                                  {formatDateOnly(m.create_time)}
                                  {m.file_size ? ` · ${formatBytes(m.file_size)}` : ""}
                                </p>
                              </div>
                            </Button>
                            {activeSess && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="定位到聊天位置"
                                    onClick={() => {
                                      onJumpToMessage(activeSess.wxid, String(m.id));
                                      onCloseOverlay?.();
                                    }}
                                    className="shrink-0 text-muted-foreground hover:text-primary"
                                  >
                                    <ArrowUpRight className="size-3.5" />
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent>定位到聊天位置</TooltipContent>
                              </Tooltip>
                            )}
                          </div>
                        );
                      }
                      return (
                        <Button
                          key={String(m.id)}
                          type="button"
                          variant="ghost"
                          onClick={() => {
                            if (activeSess) {
                              onJumpToMessage(activeSess.wxid, String(m.id));
                            }
                            onCloseOverlay?.();
                          }}
                          className="h-auto w-full justify-start gap-2 rounded-lg border bg-background/70 p-2 text-left font-normal hover:border-primary/40"
                        >
                          {m.msg_type === MSG_TYPE.LOCATION ? (
                            <MapPin className="size-4 text-warning shrink-0" />
                          ) : (
                            <Link2 className="size-4 text-primary shrink-0" />
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[11px] font-medium">
                              {m.file_name || m.link_title || m.location_label || m.content}
                            </p>
                            <p className="text-[10px] text-muted-foreground tabular-nums">
                              {formatDateOnly(m.create_time)}
                              {m.file_size ? ` · ${formatBytes(m.file_size)}` : ""}
                            </p>
                          </div>
                        </Button>
                      );
                    })}
                      </div>
                    )}
                    {loadingMoreMedia && (
                      <div className="flex items-center justify-center gap-2 py-2 text-xs text-muted-foreground">
                        <Loader2 className="size-3.5 animate-spin text-primary" />
                        正在加载更多媒体...
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })()
        ) : (
          <div className="space-y-2.5">
            <div className="rounded-xl border bg-background/60 p-2.5">
              <ChatDateCalendar
                sessionDates={sessionDates}
                value={dateRange}
                onChange={onDateRangeChange}
                loading={loadingSessionDates}
                compact
              />
            </div>
            <p className="text-[11px] text-muted-foreground text-center">
              点击热力图格子即可快速切换或取消当天记录
            </p>
          </div>
        )}
        {!loadingInspector && activeSess && inspectorTab !== "overview" && inspectorTab !== "dates" && inspectorHasMore && (
          <div
            ref={setInspectorSentinelEl}
            className="pt-2 pb-1 flex items-center justify-center text-[11px] text-muted-foreground"
          >
            {loadingMoreMedia ? null : (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={onLoadMore}
                className="rounded-full text-[11px] text-muted-foreground hover:text-foreground"
              >
                向下滚动加载更多
              </Button>
            )}
          </div>
        )}
      </ScrollArea>
    </>
  );
}

export function SessionInspectorPanel({
  inspectorOpen,
  mobileInspectorOpen,
  onMobileInspectorOpenChange,
  drawerContainer,
  setDesktopInspectorViewportEl,
  setMobileInspectorViewportEl,
  ...bodyProps
}: SessionInspectorPanelProps) {
  return (
    <>
      {inspectorOpen && (
        <div className="hidden xl:flex flex-col min-h-0 min-w-0 overflow-hidden border-l bg-card">
          <SessionInspectorBody {...bodyProps} viewportRef={setDesktopInspectorViewportEl} />
        </div>
      )}

      <Sheet
        modal={false}
        open={mobileInspectorOpen && Boolean(bodyProps.activeSess) && Boolean(drawerContainer)}
        onOpenChange={onMobileInspectorOpenChange}
      >
        <SheetContent
          side="right"
          container={drawerContainer}
          floating
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onPointerDownOutside={(e) => {
            const target = e.target as Element | null;
            if (
              target?.closest(
                '[data-inspector-toggle="mobile"], [data-slot="select-content"], [data-slot="popover-content"]'
              )
            ) {
              e.preventDefault();
            }
          }}
          onInteractOutside={(e) => {
            const target = e.target as Element | null;
            if (
              target?.closest(
                '[data-inspector-toggle="mobile"], [data-slot="select-content"], [data-slot="popover-content"]'
              )
            ) {
              e.preventDefault();
            }
          }}
          className="w-[min(320px,calc(100%-1rem))] gap-0 overflow-clip p-0 xl:hidden"
        >
          <SheetHeader className="border-b px-4 py-3">
            <SheetTitle className="flex items-center gap-1.5 text-sm">
              <Info className="size-3.5 text-primary shrink-0" />
              会话详情
            </SheetTitle>
            <SheetDescription className="sr-only">
              查看当前会话的概览、群成员、媒体与日期索引
            </SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col">
            <SessionInspectorBody
              {...bodyProps}
              viewportRef={setMobileInspectorViewportEl}
              onCloseOverlay={() => onMobileInspectorOpenChange(false)}
            />
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
