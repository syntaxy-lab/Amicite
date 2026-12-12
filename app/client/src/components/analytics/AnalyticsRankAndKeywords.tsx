import { useMemo, useState } from "react";
import { Award, Hash } from "lucide-react";
import { RichMessageText } from "@/components/RichMessageText";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { isGroupSession, isOfficialSession } from "@/lib/utils";
import { findWeChatEmojiByToken } from "@/lib/wechatEmoji";
import type { AnalyticsTopSession, YearlyStatsSummary } from "@/types/amicite";

interface AnalyticsRankAndKeywordsProps {
  scope: "all" | "dm" | "group";
  topSessions?: YearlyStatsSummary["top_sessions"];
  topKeywords?: YearlyStatsSummary["top_keywords"];
  onOpenSession?: (session: AnalyticsTopSession) => void;
  onSearchKeyword?: (keyword: string) => void;
}

/** Displays Top 3 interactive sessions leaderboard and extracted frequent keywords. */
export function AnalyticsRankAndKeywords({
  scope,
  topSessions,
  topKeywords,
  onOpenSession,
  onSearchKeyword,
}: AnalyticsRankAndKeywordsProps) {
  const [rankTab, setRankTab] = useState<"all" | "dm" | "group">("all");
  const effectiveRankTab = scope === "all" ? rankTab : "all";

  const rankedSessions = useMemo(() => {
    const all = (topSessions ?? []).filter((s) => s.sent > 0);
    if (effectiveRankTab === "dm") return all.filter((s) => !isGroupSession(s) && !isOfficialSession(s)).slice(0, 3);
    if (effectiveRankTab === "group") return all.filter((s) => isGroupSession(s)).slice(0, 3);
    return all.filter((s) => !isOfficialSession(s)).slice(0, 3);
  }, [topSessions, effectiveRankTab]);

  const maxRankSent = useMemo(
    () => Math.max(1, ...rankedSessions.map((s) => s.sent)),
    [rankedSessions]
  );

  const maxKeywordCount = useMemo(
    () => Math.max(1, ...(topKeywords ?? []).map((k) => k.count)),
    [topKeywords]
  );

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
      <Card className="lg:col-span-7 gap-4 py-5">
        <CardHeader>
          <CardTitle className="text-sm flex items-center gap-2">
            <Award className="size-4 text-primary" />
            高频互动榜 Top 3
          </CardTitle>
          <CardDescription className="text-xs">按我发出的消息数排序</CardDescription>
          {scope === "all" && (
            <CardAction>
              <Tabs
                value={rankTab}
                onValueChange={(v) => setRankTab(v as "all" | "dm" | "group")}
              >
                <TabsList className="h-7 p-0.5">
                  <TabsTrigger value="all" className="h-6 px-2 text-[11px]">
                    总榜
                  </TabsTrigger>
                  <TabsTrigger value="dm" className="h-6 px-2 text-[11px]">
                    单聊
                  </TabsTrigger>
                  <TabsTrigger value="group" className="h-6 px-2 text-[11px]">
                    群聊
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </CardAction>
          )}
        </CardHeader>
        <CardContent className="space-y-2">
          {rankedSessions.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">暂无排行数据</p>
          ) : (
            rankedSessions.map((s, idx) => {
              const widthPct = Math.max(8, Math.round((s.sent / maxRankSent) * 100));
              return (
                <button
                  key={s.wxid}
                  type="button"
                  onClick={() => onOpenSession?.(s)}
                  className="flex w-full items-center gap-3 rounded-xl border bg-background/60 p-2.5 text-left transition-colors hover:bg-accent/50 outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
                >
                  <span
                    className={`flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-bold tabular-nums ${
                      idx === 0
                        ? "bg-warning/15 text-warning"
                        : idx === 1
                        ? "bg-secondary text-secondary-foreground"
                        : idx === 2
                        ? "bg-[var(--chart-3)]/15 text-[var(--chart-3)]"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {idx + 1}
                  </span>
                  <Avatar className="size-8 rounded-lg shrink-0 border">
                    <AvatarImage src={s.small_head} />
                    <AvatarFallback className="rounded-lg text-xs">
                      {s.name.slice(0, 1)}
                    </AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="truncate text-xs font-semibold">{s.name}</span>
                        {isGroupSession(s) && (
                          <Badge variant="outline" className="text-[10px] px-1 py-0 h-4">
                            群聊
                          </Badge>
                        )}
                      </div>
                      <span className="text-xs font-semibold tabular-nums shrink-0">
                        我发 {s.sent} 条
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 h-1.5 rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full rounded-full bg-[var(--chart-1)]"
                          style={{ width: `${widthPct}%` }}
                        />
                      </div>
                      <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
                        发 {s.sent} / 收 {s.received} · 共 {s.total}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </CardContent>
      </Card>

      <Card className="lg:col-span-5 gap-4 py-5">
        <CardHeader>
          <CardTitle className="text-sm flex items-center gap-2">
            <Hash className="size-4 text-primary" />
            高频热词
          </CardTitle>
          <CardDescription className="text-xs">提取自我发出的文本消息</CardDescription>
        </CardHeader>
        <CardContent>
          {(topKeywords ?? []).length === 0 ? (
            <p className="py-10 text-center text-xs text-muted-foreground">
              暂无足够的文本消息以提取关键词
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {(topKeywords ?? []).map((item, idx) => {
                const weight = item.count / maxKeywordCount;
                const sizeCls =
                  weight > 0.75
                    ? "text-sm font-semibold px-3 py-1 bg-primary/14 text-primary border-primary/30"
                    : weight > 0.45
                    ? "text-xs font-medium px-2.5 py-1 bg-secondary text-secondary-foreground border-border"
                    : "text-xs px-2.5 py-1 bg-muted/60 text-muted-foreground border-border";
                const emojiEntry = findWeChatEmojiByToken(item.word);
                const labelText = emojiEntry ? `[${emojiEntry.code}]` : item.word;
                return (
                  <Badge
                    key={`${item.word}-${idx}`}
                    asChild
                    variant="outline"
                    className={`rounded-full outline-none transition-all hover:scale-105 hover:border-primary/50 cursor-pointer ${sizeCls}`}
                  >
                    <button
                      type="button"
                      title={emojiEntry ? `表情 ${emojiEntry.code} · 出现 ${item.count} 次` : `${item.word} · 出现 ${item.count} 次`}
                      aria-label={emojiEntry ? `搜索表情 ${emojiEntry.code}（${item.count} 次）` : `搜索关键词 ${item.word}（${item.count} 次）`}
                      onClick={() => onSearchKeyword?.(emojiEntry ? `[${emojiEntry.code}]` : item.word)}
                    >
                      {emojiEntry ? (
                        <span className="inline-flex items-center leading-none">
                          <RichMessageText text={labelText} compact />
                        </span>
                      ) : (
                        <span>{item.word}</span>
                      )}
                      <span className="text-[10px] opacity-70 tabular-nums">{item.count}</span>
                    </button>
                  </Badge>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
