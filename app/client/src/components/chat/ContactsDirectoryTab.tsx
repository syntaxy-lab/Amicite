import {
  Building2,
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
  MessageSquare,
  Rss,
  Search,
  UserCheck,
  Users,
  X,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatUnixTime } from "@/lib/api";
import {
  CONTACT_INDEX_LETTERS,
  getContactDisplayName,
  type ContactCategoryKey,
} from "@/lib/contactIndex";
import { isGroupSession, isOfficialSession, isScrollNearBottom, isWecomContact } from "@/lib/utils";
import type { ContactItem } from "@/types/amicite";
import type { ContactCategorySection } from "./chatTypes";

interface ContactsDirectoryTabProps {
  contacts: ContactItem[];
  filteredContactsCount: number;
  loadingContacts: boolean;
  contactsLoaded: boolean;
  contactQuery: string;
  onContactQueryChange: (query: string) => void;
  visibleContactSections: {
    sections: ContactCategorySection[];
    hasMore: boolean;
  };
  expandedContactGroup: ContactCategoryKey | null;
  onToggleCategoryCollapse: (key: ContactCategoryKey, open: boolean) => void;
  selectedContact: ContactItem | null;
  onSelectContact: (contact: ContactItem) => void;
  availableContactLetters: Set<string>;
  activeContactLetter: string | null;
  onJumpToLetter: (letter: string) => void;
  onLoadMoreContacts: () => void;
  setContactsViewportRef: (node: HTMLDivElement | null) => void;
  setContactsSentinelEl: (node: HTMLDivElement | null) => void;
  onViewChat: (wxid: string) => void;
  onExportChat: (wxid: string) => void;
}

export function ContactsDirectoryTab({
  contacts,
  filteredContactsCount,
  loadingContacts,
  contactsLoaded,
  contactQuery,
  onContactQueryChange,
  visibleContactSections,
  expandedContactGroup,
  onToggleCategoryCollapse,
  selectedContact,
  onSelectContact,
  availableContactLetters,
  activeContactLetter,
  onJumpToLetter,
  onLoadMoreContacts,
  setContactsViewportRef,
  setContactsSentinelEl,
  onViewChat,
  onExportChat,
}: ContactsDirectoryTabProps) {
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="py-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2">
            <CardTitle className="text-base">通讯录</CardTitle>
            {loadingContacts && contacts.length > 0 && (
              <Loader2 className="size-3.5 animate-spin text-primary" />
            )}
          </div>
          {contacts.length > 0 && (
            <div className="relative w-full sm:w-72">
              <Label htmlFor="contact-directory-search" className="sr-only">
                筛选备注、昵称、企业或微信号
              </Label>
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
              <Input
                id="contact-directory-search"
                value={contactQuery}
                onChange={(e) => onContactQueryChange(e.target.value)}
                placeholder="筛选备注、昵称、企业或微信号..."
                className="pl-8 pr-8 h-8 text-xs"
              />
              {contactQuery && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="清空通讯录搜索"
                      onClick={() => onContactQueryChange("")}
                      className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>清空通讯录搜索</TooltipContent>
                </Tooltip>
              )}
            </div>
          )}
        </div>
      </CardHeader>
      <Separator />
      <CardContent className="py-4">
        {contacts.length === 0 && (loadingContacts || !contactsLoaded) ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin text-primary" />
              <span>正在加载通讯录...</span>
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              <div className="lg:col-span-8 flex gap-2.5 min-w-0 items-stretch">
                <div className="flex-1 min-w-0 h-[calc(100dvh-19rem)] min-h-[380px] max-h-[680px] rounded-xl border bg-background/60 overflow-hidden">
                  <div className="flex items-center justify-between bg-muted/80 px-3.5 py-2 border-b">
                    <Skeleton className="h-3.5 w-20" />
                    <Skeleton className="h-4 w-12 rounded-md" />
                  </div>
                  <div className="px-3.5 py-1.5 border-b bg-muted/40 flex items-center justify-between">
                    <Skeleton className="h-3 w-4" />
                    <Skeleton className="h-2.5 w-6" />
                  </div>
                  <div className="divide-y">
                    {Array.from({ length: 7 }).map((_, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <Skeleton className="size-9 rounded-lg shrink-0" />
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <Skeleton className="h-3.5 w-28" />
                            <Skeleton className="h-3 w-40" />
                          </div>
                        </div>
                        <Skeleton className="h-4 w-12 rounded-md shrink-0" />
                      </div>
                    ))}
                  </div>
                </div>
                <div className="hidden sm:flex w-7 shrink-0 flex-col items-center justify-between py-2 rounded-xl border bg-muted/20 h-[calc(100dvh-19rem)] min-h-[380px] max-h-[680px]">
                  {Array.from({ length: 14 }).map((_, idx) => (
                    <Skeleton key={idx} className="h-2.5 w-3 rounded-xs" />
                  ))}
                </div>
              </div>

              <div className="lg:col-span-4">
                <div className="rounded-2xl border bg-muted/25 p-5 space-y-4">
                  <div className="flex items-center gap-3">
                    <Skeleton className="size-14 rounded-2xl shrink-0" />
                    <div className="min-w-0 flex-1 space-y-2">
                      <Skeleton className="h-4 w-28" />
                      <Skeleton className="h-3 w-36" />
                    </div>
                  </div>
                  <div className="space-y-2.5 rounded-xl border bg-card p-3">
                    <div className="flex justify-between">
                      <Skeleton className="h-3 w-10" />
                      <Skeleton className="h-3 w-16" />
                    </div>
                    <div className="flex justify-between">
                      <Skeleton className="h-3 w-12" />
                      <Skeleton className="h-3 w-20" />
                    </div>
                  </div>
                  <Skeleton className="h-9 w-full rounded-md" />
                </div>
              </div>
            </div>
          </div>
        ) : filteredContactsCount === 0 ? (
          <Empty className="py-16">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Users className="size-5 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle className="text-sm">
                {contacts.length === 0 ? "暂无通讯录数据" : "未找到匹配的联系人"}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-8 flex gap-2.5 min-w-0 items-stretch">
              <ScrollArea
                viewportRef={setContactsViewportRef}
                onViewportScroll={(e) => {
                  if (
                    visibleContactSections.hasMore &&
                    isScrollNearBottom(e.currentTarget, 240)
                  ) {
                    onLoadMoreContacts();
                  }
                }}
                className="flex-1 min-w-0 h-[calc(100dvh-19rem)] min-h-[380px] max-h-[680px] rounded-xl border bg-background/60"
              >
                {visibleContactSections.sections.map((section) => {
                  const isCollapsed = expandedContactGroup !== section.key;
                  const CategoryIcon =
                    section.key === "wecom"
                      ? Building2
                      : section.key === "group"
                      ? Users
                      : section.key === "official"
                      ? Rss
                      : UserCheck;
                  return (
                    <Collapsible
                      key={section.key}
                      open={!isCollapsed}
                      onOpenChange={(open) => onToggleCategoryCollapse(section.key, open)}
                      data-contact-section={section.key}
                      className="border-b last:border-b-0"
                    >
                      <CollapsibleTrigger asChild>
                        <button
                          type="button"
                          data-contact-sticky-header="true"
                          className="sticky top-0 z-20 flex w-full items-center justify-between gap-2 bg-muted/95 backdrop-blur-xs px-3.5 py-2 text-left border-b cursor-pointer hover:bg-muted outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring transition-colors"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            {isCollapsed ? (
                              <ChevronRight className="size-3.5 text-muted-foreground shrink-0" />
                            ) : (
                              <ChevronDown className="size-3.5 text-muted-foreground shrink-0" />
                            )}
                            <CategoryIcon className="size-3.5 text-primary shrink-0" />
                            <span className="text-xs font-semibold tracking-tight">
                              {section.label}
                            </span>
                          </div>
                          <Badge variant="secondary" className="text-[10px] tabular-nums">
                            {section.total} {section.unit}
                          </Badge>
                        </button>
                      </CollapsibleTrigger>

                      <CollapsibleContent>
                        {section.letterGroups.map((lg) => (
                          <div key={`${section.key}-${lg.letter}`}>
                            <div
                              data-contact-letter={lg.letter}
                              className={`px-3.5 py-1.5 border-b text-xs font-semibold flex items-center justify-between transition-colors ${
                                activeContactLetter === lg.letter
                                  ? "bg-primary/10 text-primary"
                                  : "bg-muted/45 text-foreground/80"
                              }`}
                            >
                              <span>{lg.letter}</span>
                              <span className="text-[10px] font-normal text-muted-foreground tabular-nums">
                                {lg.items.length}
                              </span>
                            </div>
                            <div className="divide-y">
                              {lg.items.map((c) => {
                                const active = selectedContact?.wxid === c.wxid;
                                const name = getContactDisplayName(c);
                                const wecom = isWecomContact(c);
                                const idLabel = c.alias
                                  ? `微信号：${c.alias}`
                                  : isGroupSession(c)
                                  ? `群ID：${c.wxid}`
                                  : `ID：${c.wxid}`;
                                const subtitle =
                                  c.remark && c.remark !== c.nickname
                                    ? `昵称：${c.nickname} · ${idLabel}`
                                    : idLabel;
                                return (
                                  <button
                                    key={c.wxid}
                                    type="button"
                                    onClick={() => onSelectContact(c)}
                                    className={`flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                                      active
                                        ? "bg-accent text-accent-foreground"
                                        : "hover:bg-muted/40"
                                    }`}
                                  >
                                    <Avatar className="size-9 rounded-lg border shrink-0">
                                      <AvatarImage src={c.small_head} />
                                      <AvatarFallback className="rounded-lg text-xs font-semibold">
                                        {name.slice(0, 1)}
                                      </AvatarFallback>
                                    </Avatar>
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center justify-between gap-2">
                                        <div className="flex items-center gap-1.5 min-w-0">
                                          <p className="truncate text-sm font-medium">{name}</p>
                                          {wecom && (
                                            <>
                                              <Badge
                                                variant="info"
                                                className="h-4 px-1.5 text-[10px] font-medium shrink-0"
                                              >
                                                企微
                                              </Badge>
                                              {c.company && (
                                                <span className="truncate text-xs text-info font-medium">
                                                  @{c.company}
                                                </span>
                                              )}
                                            </>
                                          )}
                                        </div>
                                        {(c.total ?? 0) > 0 && (
                                          <Badge
                                            variant="secondary"
                                            className="text-[10px] tabular-nums shrink-0"
                                          >
                                            {c.total} 条
                                          </Badge>
                                        )}
                                      </div>
                                      <p className="truncate text-[11px] text-muted-foreground font-mono mt-0.5">
                                        {subtitle}
                                      </p>
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                        {visibleContactSections.hasMore ? (
                          <div
                            ref={setContactsSentinelEl}
                            className="py-2.5 flex justify-center text-xs text-muted-foreground"
                          >
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={onLoadMoreContacts}
                              className="rounded-full text-xs text-muted-foreground hover:text-foreground"
                            >
                              向下滚动加载更多联系人
                            </Button>
                          </div>
                        ) : (
                          section.total > 0 && (
                            <div className="py-2.5 text-center text-[11px] text-muted-foreground/70 tabular-nums">
                              已加载全部 {section.total} {section.unit}
                            </div>
                          )
                        )}
                      </CollapsibleContent>
                    </Collapsible>
                  );
                })}
              </ScrollArea>

              {/* 右侧 A-Z 字母索引条 */}
              <div
                aria-label="字母索引"
                className="hidden sm:flex w-7 shrink-0 flex-col items-center justify-between py-1.5 rounded-xl border bg-muted/20 h-[calc(100svh-19rem)] min-h-[440px] max-h-[680px] select-none"
              >
                {CONTACT_INDEX_LETTERS.map((letter) => {
                  const enabled = availableContactLetters.has(letter);
                  return (
                    <Tooltip key={letter}>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={!enabled}
                          aria-label={`跳转到字母 ${letter}`}
                          onClick={() => onJumpToLetter(letter)}
                          className={`h-4 w-5 rounded text-[10px] font-semibold ${
                            enabled
                              ? "text-foreground/85 hover:bg-primary hover:text-primary-foreground"
                              : "text-muted-foreground/30"
                          }`}
                        >
                          {letter}
                        </Button>
                      </TooltipTrigger>
                      {enabled && <TooltipContent side="left">跳转到 {letter}</TooltipContent>}
                    </Tooltip>
                  );
                })}
              </div>
            </div>

            {/* 联系人详情侧栏 */}
            <div className="lg:col-span-4">
              {selectedContact ? (
                <div className="rounded-2xl border bg-muted/25 p-5 space-y-4 sticky top-20">
                  <div className="flex items-center gap-3">
                    <Avatar className="size-14 rounded-2xl border">
                      <AvatarImage src={selectedContact.small_head} />
                      <AvatarFallback className="rounded-2xl text-lg font-semibold bg-primary/10 text-primary">
                        {(selectedContact.remark || selectedContact.nickname || "友").slice(
                          0,
                          1
                        )}
                      </AvatarFallback>
                    </Avatar>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-base font-semibold truncate">
                          {selectedContact.remark || selectedContact.nickname}
                        </p>
                        {isWecomContact(selectedContact) && (
                          <Badge
                            variant="info"
                            className="h-4 px-1.5 text-[10px] font-medium shrink-0"
                          >
                            企微
                          </Badge>
                        )}
                      </div>
                      {selectedContact.remark &&
                        selectedContact.remark !== selectedContact.nickname && (
                          <p className="text-xs text-muted-foreground truncate">
                            昵称：{selectedContact.nickname}
                          </p>
                        )}
                      <p className="text-xs text-muted-foreground font-mono break-all">
                        {selectedContact.alias
                          ? `微信号：${selectedContact.alias}`
                          : isGroupSession(selectedContact)
                          ? `群ID：${selectedContact.wxid}`
                          : `ID：${selectedContact.wxid}`}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2 rounded-xl border bg-card p-3 text-xs">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground shrink-0">分类</span>
                      <span className="font-medium">
                        {isGroupSession(selectedContact)
                          ? "群聊"
                          : isOfficialSession(selectedContact)
                          ? "公众号"
                          : isWecomContact(selectedContact)
                          ? "企业微信"
                          : "联系人"}
                      </span>
                    </div>
                    {isWecomContact(selectedContact) && (
                      <div className="flex justify-between gap-2">
                        <span className="text-muted-foreground shrink-0">所属企业</span>
                        <span className="font-medium text-info truncate">
                          {selectedContact.company || "企业微信外部联系人"}
                        </span>
                      </div>
                    )}
                    {selectedContact.region && (
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">地区</span>
                        <span className="font-medium">{selectedContact.region}</span>
                      </div>
                    )}
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">已备份消息</span>
                      <span className="font-semibold tabular-nums">
                        {selectedContact.total ?? 0} 条
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">最近互动</span>
                      <span className="tabular-nums">
                        {selectedContact.last_time
                          ? formatUnixTime(selectedContact.last_time)
                          : "暂无"}
                      </span>
                    </div>
                    {selectedContact.signature && (
                      <div className="pt-1.5 border-t">
                        <p className="text-muted-foreground mb-0.5">个性签名 / 简介</p>
                        <p className="text-foreground leading-relaxed">
                          {selectedContact.signature}
                        </p>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col gap-2">
                    <Button
                      size="sm"
                      className="w-full"
                      onClick={() => onViewChat(selectedContact.wxid)}
                    >
                      <MessageSquare className="size-3.5" />
                      查看与 TA 的聊天记录
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full"
                      onClick={() => onExportChat(selectedContact.wxid)}
                    >
                      <Download className="size-3.5" />
                      导出该会话记录
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
