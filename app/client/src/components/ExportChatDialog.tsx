import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Code2,
  Download,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Globe,
  Loader2,
  Search,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useDownwardScrollLoad } from "@/lib/useDownwardScrollLoad";
import {
  filterChatSessions,
  getErrorMessage,
  isGroupSession,
  isOfficialSession,
  isScrollNearBottom,
} from "@/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DatePicker } from "@/components/ui/date-picker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Toggle } from "@/components/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { ymdToLocalDate } from "@/lib/calendar";
import { MSG_TYPE } from "@/lib/constants";
import type {
  ChatSession,
  ExportFormat,
  ExportPreviewResponse,
  WxAccount,
} from "@/types/amicite";

interface ExportChatDialogProps {
  open: boolean;
  account: WxAccount | null;
  initialSessionIds?: string[];
  initialMessageIds?: string[];
  onOpenChange: (open: boolean) => void;
  onRequestImport?: () => void;
}

const FORMAT_CARDS: Array<{
  id: ExportFormat;
  name: string;
  badge?: string;
  desc: string;
  icon: typeof Globe;
}> = [
  {
    id: "html",
    name: "HTML 离线网页",
    badge: "推荐",
    desc: "离线网页，支持搜索",
    icon: Globe,
  },
  {
    id: "txt",
    name: "TXT 纯文本",
    desc: "纯文本日志",
    icon: FileText,
  },
  {
    id: "csv",
    name: "CSV 表格",
    desc: "Excel / Numbers 表格",
    icon: FileSpreadsheet,
  },
  {
    id: "json",
    name: "JSON 结构化",
    desc: "结构化数据",
    icon: Code2,
  },
];

const MSG_TYPE_OPTIONS = [
  { type: MSG_TYPE.TEXT, label: "文本" },
  { type: MSG_TYPE.IMAGE, label: "图片" },
  { type: MSG_TYPE.VOICE, label: "语音" },
  { type: MSG_TYPE.VIDEO, label: "视频" },
  { type: MSG_TYPE.APP, label: "文件/链接/引用" },
  { type: MSG_TYPE.LOCATION, label: "位置" },
  { type: MSG_TYPE.EMOJI, label: "表情" },
];

export function ExportChatDialog({
  open,
  account,
  initialSessionIds,
  initialMessageIds,
  onOpenChange,
  onRequestImport,
}: ExportChatDialogProps) {
  const [loading, setLoading] = useState(false);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [searchKey, setSearchKey] = useState("");
  const [sessionFilter, setSessionFilter] = useState<"all" | "dm" | "group" | "official">("all");
  const [visibleLimit, setVisibleLimit] = useState(60);

  const [format, setFormat] = useState<ExportFormat>("html");
  const [dateStart, setDateStart] = useState("");
  const [dateEnd, setDateEnd] = useState("");
  const [keyword, setKeyword] = useState("");
  const [selectedTypes, setSelectedTypes] = useState<Set<number>>(
    () => new Set(MSG_TYPE_OPTIONS.map((t) => t.type))
  );
  const [includeWxid, setIncludeWxid] = useState(false);
  const [includeSystem, setIncludeSystem] = useState(true);
  const [order, setOrder] = useState<"asc" | "desc">("asc");

  const [preview, setPreview] = useState<ExportPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [exporting, setExporting] = useState(false);

  const loadBackedUpSessions = useCallback(async () => {
    if (!account) return;
    setLoading(true);
    try {
      const res = await api.getSessList(account.wxid, 1, 5000);
      const list = res.sess ?? [];
      setSessions(list);
      const personalIds = list.filter((s) => !isOfficialSession(s)).map((s) => s.wxid);
      if (initialSessionIds && initialSessionIds.length > 0) {
        const valid = initialSessionIds.filter((id) => list.some((s) => s.wxid === id));
        setSelectedIds(new Set(valid.length > 0 ? valid : personalIds));
      } else {
        setSelectedIds(new Set(personalIds));
      }
    } catch {
      toast.error("加载已备份会话失败");
    } finally {
      setLoading(false);
    }
  }, [account, initialSessionIds]);

  useEffect(() => {
    if (open && account) {
      setSearchKey("");
      setSessionFilter("all");
      setVisibleLimit(60);
      setDateStart("");
      setDateEnd("");
      setKeyword("");
      setOrder("asc");
      setSelectedTypes(new Set(MSG_TYPE_OPTIONS.map((t) => t.type)));
      void loadBackedUpSessions();
    }
  }, [open, account, loadBackedUpSessions]);

  const msgTypesPayload = useMemo(() => {
    const arr = [...selectedTypes];
    if (includeSystem) arr.push(MSG_TYPE.SYSTEM);
    return arr;
  }, [selectedTypes, includeSystem]);

  const dateRangeInvalid =
    Boolean(dateStart) && Boolean(dateEnd) && dateStart > dateEnd;

  useEffect(() => {
    if (!open || !account) return;
    if (selectedIds.size === 0 || dateRangeInvalid) {
      setPreviewLoading(false);
      setPreview({ code: 1, msg: "ok", session_count: 0, message_count: 0, sample: [] });
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setPreviewLoading(true);
      try {
        const res = await api.previewExport(
          {
            w: account.wxid,
            sessionIds: [...selectedIds],
            messageIds: initialMessageIds && initialMessageIds.length > 0 ? initialMessageIds : undefined,
            format,
            dateStart: dateStart || undefined,
            dateEnd: dateEnd || undefined,
            msgTypes: msgTypesPayload,
            keyword: keyword.trim() || undefined,
            includeWxid,
            includeSystem,
            order,
          },
          controller.signal
        );
        if (!cancelled) setPreview(res);
      } catch (err) {
        if (!cancelled && !controller.signal.aborted) {
          setPreview(null);
          toast.error(getErrorMessage(err, "导出预览计算失败"));
        }
      } finally {
        if (!cancelled) setPreviewLoading(false);
      }
    }, 180);

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    open,
    account,
    selectedIds,
    initialMessageIds,
    format,
    dateStart,
    dateEnd,
    dateRangeInvalid,
    msgTypesPayload,
    keyword,
    includeWxid,
    includeSystem,
    order,
  ]);

  const filteredSessions = useMemo(
    () => filterChatSessions(sessions, sessionFilter, searchKey),
    [sessions, searchKey, sessionFilter]
  );

  useEffect(() => {
    setVisibleLimit(60);
  }, [searchKey, sessionFilter]);

  const visibleSessions = useMemo(
    () => filteredSessions.slice(0, visibleLimit),
    [filteredSessions, visibleLimit]
  );

  const [sessionsViewportEl, setSessionsViewportEl] = useState<HTMLDivElement | null>(null);
  const [sessionsSentinelEl, setSessionsSentinelEl] = useState<HTMLDivElement | null>(null);

  useDownwardScrollLoad({
    viewportEl: sessionsViewportEl,
    sentinelEl: sessionsSentinelEl,
    enabled: open && visibleLimit < filteredSessions.length,
    thresholdPx: 180,
    recheckKey: visibleSessions.length,
    onLoadMore: () =>
      setVisibleLimit((prev) => Math.min(filteredSessions.length, prev + 60)),
  });

  const toggleSession = (wxid: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(wxid)) next.delete(wxid);
      else next.add(wxid);
      return next;
    });
  };

  const toggleType = (t: number) => {
    setSelectedTypes((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });
  };

  const handleExport = async () => {
    if (!account) return;
    if (selectedIds.size === 0) {
      toast.warning("请至少选择一个已备份的聊天会话");
      return;
    }
    if (preview && preview.message_count === 0) {
      toast.warning("当前筛选条件下没有可导出的消息，请放宽过滤条件");
      return;
    }

    setExporting(true);
    try {
      const result = await api.exportChatRecords({
        w: account.wxid,
        sessionIds: [...selectedIds],
        messageIds: initialMessageIds && initialMessageIds.length > 0 ? initialMessageIds : undefined,
        format,
        dateStart: dateStart || undefined,
        dateEnd: dateEnd || undefined,
        msgTypes: msgTypesPayload,
        keyword: keyword.trim() || undefined,
        includeWxid,
        includeSystem,
        order,
      });
      toast.success(
        `已导出 ${result.sessionCount} 个会话共 ${result.messageCount} 条记录（${result.filename}）`
      );
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "导出聊天记录失败");
    } finally {
      setExporting(false);
    }
  };

  if (!account) return null;

  const isSelectedMessagesMode = Boolean(initialMessageIds && initialMessageIds.length > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[820px] p-0 overflow-hidden gap-0">
        <div className="px-6 pt-5 pb-4 border-b bg-card">
          <DialogHeader>
            <div className="flex items-center gap-3 pr-6">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/12 text-primary">
                <Download className="size-5" />
              </div>
              <DialogTitle className="text-base truncate">
                导出聊天记录
              </DialogTitle>
              <DialogDescription className="sr-only">导出聊天记录</DialogDescription>
            </div>
          </DialogHeader>
        </div>

        <div className="px-6 py-4 space-y-4 max-h-[68svh] overflow-y-auto">
          {loading ? (
            <div className="flex h-48 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              正在读取已备份会话...
            </div>
          ) : sessions.length === 0 ? (
            <Empty className="border bg-muted/30 py-8 md:py-8">
              <EmptyHeader>
                <EmptyTitle className="text-sm">暂无可导出的聊天记录</EmptyTitle>
              </EmptyHeader>
              {onRequestImport && (
                <EmptyContent>
                  <Button
                    size="sm"
                    onClick={() => {
                      onOpenChange(false);
                      onRequestImport();
                    }}
                  >
                    <FileArchive className="size-3.5" />
                    去导入备份
                  </Button>
                </EmptyContent>
              )}
            </Empty>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
              {/* 左栏：选择已备份会话 */}
              <div className="lg:col-span-5 flex flex-col gap-2.5 min-h-0">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold">1. 选择导出会话</p>
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    已选 {selectedIds.size}/{sessions.length}
                  </span>
                </div>

                <div className="relative">
                  <Label htmlFor="export-session-search" className="sr-only">
                    搜索已备份会话
                  </Label>
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
                  <Input
                    id="export-session-search"
                    value={searchKey}
                    onChange={(e) => setSearchKey(e.target.value)}
                    placeholder="搜索已备份会话..."
                    className="h-8 pl-8 pr-8 text-xs bg-muted/35"
                  />
                  {searchKey && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => setSearchKey("")}
                          aria-label="清空搜索"
                          className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        >
                          <X className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>清空搜索</TooltipContent>
                    </Tooltip>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                  <ToggleGroup
                    type="single"
                    size="sm"
                    spacing={1}
                    value={sessionFilter}
                    onValueChange={(v) => {
                      if (v) setSessionFilter(v as "all" | "dm" | "group" | "official");
                    }}
                  >
                    {[
                      { id: "all" as const, label: "个人与群聊" },
                      { id: "dm" as const, label: "单聊" },
                      { id: "group" as const, label: "群聊" },
                      { id: "official" as const, label: "公众号" },
                    ].map((f) => (
                      <ToggleGroupItem
                        key={f.id}
                        value={f.id}
                        className="h-6 px-2 text-[11px] data-[state=on]:bg-primary/15 data-[state=on]:text-primary"
                      >
                        {f.label}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                  {!isSelectedMessagesMode && (
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        className="h-auto p-0"
                        onClick={() =>
                          setSelectedIds((prev) => {
                            const next = new Set(prev);
                            filteredSessions.forEach((s) => next.add(s.wxid));
                            return next;
                          })
                        }
                      >
                        全选当前
                      </Button>
                      <span className="text-muted-foreground/40">|</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-auto px-1 py-0 text-muted-foreground hover:text-foreground"
                        onClick={() => setSelectedIds(new Set())}
                      >
                        清空
                      </Button>
                    </div>
                  )}
                </div>

                <div className="relative flex-1 min-h-[280px] rounded-xl border bg-background overflow-hidden">
                  <div className="h-[280px] lg:absolute lg:inset-0 lg:h-full">
                    <ScrollArea
                      viewportRef={setSessionsViewportEl}
                      className="h-full w-full"
                      onViewportScroll={(e) => {
                        if (
                          visibleLimit < filteredSessions.length &&
                          isScrollNearBottom(e.currentTarget, 180)
                        ) {
                          setVisibleLimit((prev) =>
                            Math.min(filteredSessions.length, prev + 60)
                          );
                        }
                      }}
                    >
                      <div className="divide-y">
                        {visibleSessions.map((s) => {
                          const checked = selectedIds.has(s.wxid);
                          const name = s.remark || s.nickname || s.wxid;
                          const itemId = `export-sess-${s.wxid}`;
                          return (
                            <Label
                              key={s.wxid}
                              htmlFor={itemId}
                              className={`flex w-full items-center gap-2.5 px-3 py-2 text-left font-normal transition-colors ${
                                isSelectedMessagesMode ? "opacity-75 cursor-default" : "cursor-pointer"
                              } ${checked ? "bg-primary/6" : "hover:bg-muted/45"}`}
                            >
                              <Checkbox
                                id={itemId}
                                checked={checked}
                                disabled={isSelectedMessagesMode}
                                onCheckedChange={() => toggleSession(s.wxid)}
                                className="shrink-0"
                              />
                              <Avatar className="size-7 rounded-lg shrink-0 border">
                                <AvatarImage src={s.small_head} />
                                <AvatarFallback className="rounded-lg text-[11px]">
                                  {name.slice(0, 1)}
                                </AvatarFallback>
                              </Avatar>
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1">
                                  <span className="truncate text-xs font-medium">{name}</span>
                                  {isGroupSession(s) && (
                                    <Users className="size-3 text-muted-foreground shrink-0" />
                                  )}
                                </div>
                                <p className="text-[10px] text-muted-foreground tabular-nums">
                                  {s.total ?? 0} 条记录
                                </p>
                              </div>
                            </Label>
                          );
                        })}
                        {visibleLimit < filteredSessions.length ? (
                          <div
                            ref={setSessionsSentinelEl}
                            className="py-2 text-center text-[11px] text-muted-foreground"
                          >
                            向下滚动加载更多会话 ({visibleSessions.length}/{filteredSessions.length})
                          </div>
                        ) : (
                          filteredSessions.length > 0 && (
                            <div className="py-2 text-center text-[11px] text-muted-foreground/70 tabular-nums">
                              已加载全部 {filteredSessions.length} 个会话
                            </div>
                          )
                        )}
                      </div>
                    </ScrollArea>
                  </div>
                </div>
              </div>

              {/* 右栏：导出格式 + 过滤选项 + 实时预览 */}
              <div className="lg:col-span-7 space-y-3.5">
                <div className="space-y-2">
                  <p className="text-xs font-semibold">2. 选择导出格式</p>
                  <RadioGroup
                    value={format}
                    onValueChange={(v) => setFormat(v as ExportFormat)}
                    aria-label="导出格式"
                    className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                  >
                    {FORMAT_CARDS.map((card) => {
                      const Icon = card.icon;
                      const active = format === card.id;
                      const radioId = `export-format-${card.id}`;
                      return (
                        <Label
                          key={card.id}
                          htmlFor={radioId}
                          className={`flex items-start gap-2.5 rounded-xl border p-2.5 text-left font-normal transition-all cursor-pointer ${
                            active
                              ? "border-primary bg-primary/8 shadow-2xs"
                              : "bg-card hover:bg-muted/40"
                          }`}
                        >
                          <RadioGroupItem id={radioId} value={card.id} className="sr-only" />
                          <div
                            className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg ${
                              active
                                ? "bg-primary text-primary-foreground"
                                : "bg-muted text-muted-foreground"
                            }`}
                          >
                            <Icon className="size-3.5" />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-semibold">{card.name}</span>
                              {card.badge && (
                                <Badge variant="success" className="text-[10px] px-1 py-0 h-4">
                                  {card.badge}
                                </Badge>
                              )}
                            </div>
                            <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                              {card.desc}
                            </p>
                          </div>
                        </Label>
                      );
                    })}
                  </RadioGroup>
                </div>

                {/* 范围与过滤 */}
                <div className="rounded-xl border bg-muted/25 p-3 space-y-2.5">
                  <p className="text-xs font-semibold">3. 范围与筛选条件</p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div>
                      <Label htmlFor="export-date-start" className="text-[10px] text-muted-foreground mb-1">开始日期</Label>
                      <DatePicker
                        id="export-date-start"
                        value={dateStart}
                        onChange={setDateStart}
                        placeholder="选择开始日期"
                        className="h-8 text-xs bg-background"
                      />
                    </div>
                    <div>
                      <Label htmlFor="export-date-end" className="text-[10px] text-muted-foreground mb-1">结束日期</Label>
                      <DatePicker
                        id="export-date-end"
                        value={dateEnd}
                        onChange={setDateEnd}
                        defaultMonth={ymdToLocalDate(dateStart)}
                        placeholder="选择结束日期"
                        align="end"
                        className="h-8 text-xs bg-background"
                      />
                    </div>
                    <div>
                      <Label htmlFor="export-keyword" className="text-[10px] text-muted-foreground mb-1">关键词筛选（可选）</Label>
                      <Input
                        id="export-keyword"
                        value={keyword}
                        onChange={(e) => setKeyword(e.target.value)}
                        placeholder="仅导出包含此词..."
                        className="h-8 text-xs bg-background"
                      />
                    </div>
                  </div>
                  {dateRangeInvalid && (
                    <p className="text-[11px] text-destructive">
                      开始日期不能晚于结束日期，请重新调整范围
                    </p>
                  )}

                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {MSG_TYPE_OPTIONS.map((t) => {
                      const active = selectedTypes.has(t.type);
                      return (
                        <Toggle
                          key={t.type}
                          variant="outline"
                          size="sm"
                          pressed={active}
                          onPressedChange={() => toggleType(t.type)}
                          className="h-6 px-2 text-[11px] bg-background data-[state=on]:border-primary/40 data-[state=on]:bg-primary/10 data-[state=on]:text-primary"
                        >
                          {t.label}
                        </Toggle>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1 text-xs">
                    <Label htmlFor="export-include-wxid" className="text-xs font-normal cursor-pointer">
                      <Switch id="export-include-wxid" checked={includeWxid} onCheckedChange={setIncludeWxid} />
                      <span className="text-muted-foreground">附带微信号 ID</span>
                    </Label>
                    <Label htmlFor="export-include-system" className="text-xs font-normal cursor-pointer">
                      <Switch id="export-include-system" checked={includeSystem} onCheckedChange={setIncludeSystem} />
                      <span className="text-muted-foreground">包含系统消息</span>
                    </Label>
                    <Label htmlFor="export-sort-order" className="sr-only">
                      排序方向
                    </Label>
                    <Select
                      value={order}
                      onValueChange={(v) => setOrder(v as "asc" | "desc")}
                    >
                      <SelectTrigger
                        id="export-sort-order"
                        aria-label="排序方向"
                        size="sm"
                        className="w-[170px] bg-background"
                      >
                        <SelectValue placeholder="排序方向" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="asc" className="text-xs">
                          时间正序（旧 → 新）
                        </SelectItem>
                        <SelectItem value="desc" className="text-xs">
                          时间倒序（新 → 旧）
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* 实时导出预览 */}
                <div className="rounded-xl border bg-card p-3 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold">导出预览</span>
                    {previewLoading ? (
                      <span className="text-muted-foreground inline-flex items-center gap-1">
                        <Loader2 className="size-3 animate-spin" />
                        计算中...
                      </span>
                    ) : (
                      <Badge variant="secondary" className="text-[11px] tabular-nums">
                        {preview?.session_count ?? 0} 个会话 · {preview?.message_count ?? 0} 条消息
                      </Badge>
                    )}
                  </div>
                  {preview && preview.sample.length > 0 ? (
                    <div className="space-y-1.5 text-[11px] font-mono bg-muted/40 rounded-lg p-2.5 max-h-28 overflow-y-auto">
                      {preview.sample.map((row, idx) => (
                        <p key={idx} className="truncate text-muted-foreground">
                          <span className="text-foreground/75">[{row.time.slice(5, 16)}]</span>{" "}
                          <span className="text-primary font-medium">{row.sender}</span>:{" "}
                          {row.content}
                        </p>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">
                      暂无匹配消息，请检查会话选择或筛选条件
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="border-t bg-muted/25 px-6 py-3.5 sm:justify-end">
          <div className="flex items-center justify-end gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={exporting}>
              取消
            </Button>
            <Button
              onClick={() => void handleExport()}
              disabled={
                exporting ||
                selectedIds.size === 0 ||
                dateRangeInvalid ||
                (preview?.message_count ?? 0) === 0
              }
            >
              {exporting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  正在生成...
                </>
              ) : (
                <>
                  <Download className="size-4" />
                  立即导出 {format.toUpperCase()}
                </>
              )}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
