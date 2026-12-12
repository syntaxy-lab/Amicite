import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Loader2,
  X,
} from "lucide-react";
import type { DayButton } from "react-day-picker";
import { Button } from "@/components/ui/button";
import { Calendar, CalendarDayButton } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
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
import {
  buildSessionDateLookup,
  buildYearHeatmapGrid,
  computeMonthPresetRange,
  formatDateFilterLabel,
  getHeatmapLevel,
  getTodayBjtYmd,
  isSingleDateFilter,
  localDateToYmd,
  normalizeDateRange,
  parseYmd,
  shiftYearMonth,
  shiftYmd,
  ymdToLocalDate,
  type CalendarDateFilter,
  type HeatmapLevel,
} from "@/lib/calendar";
import { cn } from "@/lib/utils";
import type { SessionDateCount } from "@/types/amicite";

const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"];
const MONTH_LIST = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const HEATMAP_LEVELS: HeatmapLevel[] = [0, 1, 2, 3, 4];

const HEATMAP_TILE_CLASS: Record<HeatmapLevel, string> = {
  0: "bg-muted/50 text-muted-foreground/55",
  1: "bg-primary/15 text-foreground hover:bg-primary/25",
  2: "bg-primary/35 text-foreground hover:bg-primary/45",
  3: "bg-primary/60 text-primary-foreground hover:bg-primary/70",
  4: "bg-primary/85 text-primary-foreground hover:bg-primary/95",
};

const HEATMAP_CELL_CLASS: Record<HeatmapLevel, string> = {
  0: "bg-muted/55",
  1: "bg-primary/20 hover:bg-primary/30",
  2: "bg-primary/40 hover:bg-primary/50",
  3: "bg-primary/65 hover:bg-primary/75",
  4: "bg-primary/90 hover:bg-primary",
};

interface ChatCalendarDayContextValue {
  countByDate: Map<string, number>;
  maxCount: number;
  onHoverYmd: (ymd: string | null) => void;
}

const ChatCalendarDayContext = createContext<ChatCalendarDayContextValue | null>(null);

const MONTH_CALENDAR_CLASSNAMES = {
  root: "w-full p-0",
  months: "w-full",
  month: "flex w-full flex-col gap-1",
  month_caption: "hidden",
  weekdays: "flex gap-1",
  weekday:
    "flex-1 rounded-md py-0.5 text-center text-[10px] font-medium text-muted-foreground select-none",
  week: "mt-1 flex w-full gap-1",
  day: "group/day relative flex-1 p-0 text-center select-none",
  today: "",
  range_start: "",
  range_middle: "",
  range_end: "",
  outside: "",
};

function HeatmapDayButton({
  className,
  day,
  modifiers,
  ...props
}: ComponentProps<typeof DayButton>) {
  const ctx = useContext(ChatCalendarDayContext);
  const ymd = localDateToYmd(day.date);
  const msgCount = ctx?.countByDate.get(ymd) ?? 0;
  const level = getHeatmapLevel(msgCount, ctx?.maxCount ?? 1);
  const isSelectedEndpoint = Boolean(modifiers.selected && !modifiers.range_middle);
  const isRangeMiddle = Boolean(modifiers.range_middle);

  return (
    <CalendarDayButton
      day={day}
      modifiers={modifiers}
      {...props}
      onMouseEnter={(e) => {
        ctx?.onHoverYmd(ymd);
        props.onMouseEnter?.(e);
      }}
      onFocus={(e) => {
        ctx?.onHoverYmd(ymd);
        props.onFocus?.(e);
      }}
      title={
        msgCount > 0
          ? `${ymd} · ${msgCount} 条消息（点击切换查看）`
          : `${ymd} · 暂无消息`
      }
      aria-label={`${ymd}${msgCount > 0 ? `，${msgCount} 条消息` : "，暂无消息"}`}
      className={cn(
        "h-8 w-full min-w-0 rounded-md text-xs tabular-nums transition-all",
        !isSelectedEndpoint && !isRangeMiddle && HEATMAP_TILE_CLASS[level],
        modifiers.outside && "opacity-30",
        modifiers.disabled ? "cursor-default" : "cursor-pointer",
        isRangeMiddle &&
          "rounded-md data-[range-middle=true]:bg-primary/25 data-[range-middle=true]:text-foreground ring-1 ring-primary/50 hover:bg-primary/35",
        isSelectedEndpoint &&
          (level === 0
            ? "bg-primary text-primary-foreground font-semibold ring-2 ring-primary/40 hover:bg-primary/90"
            : "font-semibold ring-2 ring-foreground ring-offset-1 ring-offset-background"),
        modifiers.today && !isSelectedEndpoint && "ring-1 ring-primary/60",
        className
      )}
    />
  );
}

interface ChatDateCalendarProps {
  sessionDates: SessionDateCount[];
  value: CalendarDateFilter | null;
  onChange: (next: CalendarDateFilter | null) => void;
  loading?: boolean;
  /** True when single-day clicks are restricted to dates with messages (when sessionDates is non-empty). */
  requireActiveDayInSingleMode?: boolean;
  onSelectComplete?: () => void;
  defaultView?: "month" | "year";
  compact?: boolean;
}

export function ChatDateCalendar({
  sessionDates,
  value,
  onChange,
  loading = false,
  requireActiveDayInSingleMode = true,
  onSelectComplete,
  defaultView = "month",
  compact = false,
}: ChatDateCalendarProps) {
  const todayYmd = useMemo(() => getTodayBjtYmd(), []);
  const lookup = useMemo(() => buildSessionDateLookup(sessionDates), [sessionDates]);

  const initialAnchor = useMemo(() => {
    return (
      parseYmd(value?.start) ??
      parseYmd(lookup.latestDate) ??
      parseYmd(todayYmd) ?? { year: 2026, month: 1, day: 1 }
    );
  }, [value?.start, lookup.latestDate, todayYmd]);

  const [heatmapView, setHeatmapView] = useState<"month" | "year">(defaultView);
  const [viewYm, setViewYm] = useState<{ year: number; month: number }>({
    year: initialAnchor.year,
    month: initialAnchor.month,
  });
  const [mode, setMode] = useState<"single" | "range">(
    value && !isSingleDateFilter(value) ? "range" : "single"
  );
  const [pendingRangeStart, setPendingRangeStart] = useState<string | null>(null);
  const [hoveredYmd, setHoveredYmd] = useState<string | null>(null);
  const yearScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const anchor =
      parseYmd(value?.start) ??
      parseYmd(lookup.latestDate) ??
      parseYmd(todayYmd);
    if (anchor) {
      setViewYm({ year: anchor.year, month: anchor.month });
    }
  }, [value?.start, lookup.latestDate, todayYmd]);

  useEffect(() => {
    if (value && !isSingleDateFilter(value)) {
      setMode("range");
    }
    setPendingRangeStart(null);
  }, [value]);

  const displayedMonth = useMemo(
    () => new Date(viewYm.year, viewYm.month - 1, 1),
    [viewYm.year, viewYm.month]
  );

  const yearGrid = useMemo(
    () => buildYearHeatmapGrid(viewYm.year),
    [viewYm.year]
  );

  useEffect(() => {
    if (heatmapView !== "year") return;
    const container = yearScrollRef.current;
    if (!container) return;
    // Scroll to the selected date or latest active week column in the viewed year
    const targetYmd =
      (value?.start && parseYmd(value.start)?.year === viewYm.year ? value.start : null) ??
      (lookup.latestDate && parseYmd(lookup.latestDate)?.year === viewYm.year
        ? lookup.latestDate
        : null);
    if (!targetYmd) {
      container.scrollLeft = container.scrollWidth;
      return;
    }
    const targetCol = yearGrid.weeks.findIndex((week) =>
      week.some((cell) => cell?.ymd === targetYmd)
    );
    if (targetCol >= 0) {
      const colPx = targetCol * 13;
      container.scrollLeft = Math.max(0, colPx - container.clientWidth + 48);
    }
  }, [heatmapView, viewYm.year, yearGrid, value?.start, lookup.latestDate]);

  const selectYears = useMemo(
    () =>
      lookup.years.includes(viewYm.year)
        ? lookup.years
        : [...lookup.years, viewYm.year].sort((a, b) => b - a),
    [lookup.years, viewYm.year]
  );

  const hasActiveIndex = lookup.countByDate.size > 0;
  const activePreviewRange = useMemo<CalendarDateFilter | null>(() => {
    if (mode === "range" && pendingRangeStart) {
      return hoveredYmd
        ? normalizeDateRange(pendingRangeStart, hoveredYmd)
        : { start: pendingRangeStart, end: pendingRangeStart };
    }
    return value;
  }, [mode, pendingRangeStart, hoveredYmd, value]);

  const singleSelectedDate = useMemo(
    () => (value && isSingleDateFilter(value) ? ymdToLocalDate(value.start) : undefined),
    [value]
  );

  const rangeSelected = useMemo(() => {
    if (!activePreviewRange) return undefined;
    const from = ymdToLocalDate(activePreviewRange.start);
    const to = ymdToLocalDate(activePreviewRange.end);
    return from ? { from, to } : undefined;
  }, [activePreviewRange]);

  const isDayDisabled = useCallback(
    (date: Date) => {
      if (mode !== "single" || !requireActiveDayInSingleMode || !hasActiveIndex) {
        return false;
      }
      return (lookup.countByDate.get(localDateToYmd(date)) ?? 0) <= 0;
    },
    [mode, requireActiveDayInSingleMode, hasActiveIndex, lookup.countByDate]
  );

  const dayContextValue = useMemo<ChatCalendarDayContextValue>(
    () => ({
      countByDate: lookup.countByDate,
      maxCount: lookup.maxCount,
      onHoverYmd: setHoveredYmd,
    }),
    [lookup.countByDate, lookup.maxCount]
  );

  const handleMonthChange = useCallback((nextMonth: Date) => {
    setViewYm({ year: nextMonth.getFullYear(), month: nextMonth.getMonth() + 1 });
  }, []);

  const handleDayClick = (ymd: string) => {
    const parsed = parseYmd(ymd);
    if (parsed && (parsed.year !== viewYm.year || parsed.month !== viewYm.month)) {
      setViewYm({ year: parsed.year, month: parsed.month });
    }

    if (mode === "single") {
      if (requireActiveDayInSingleMode && hasActiveIndex && !lookup.countByDate.has(ymd)) {
        return;
      }
      if (isSingleDateFilter(value) && value?.start === ymd) {
        onChange(null);
      } else {
        onChange({ start: ymd, end: ymd });
      }
      onSelectComplete?.();
      return;
    }

    if (!pendingRangeStart) {
      setPendingRangeStart(ymd);
      return;
    }

    const nextRange = normalizeDateRange(pendingRangeStart, ymd);
    setPendingRangeStart(null);
    setHoveredYmd(null);
    onChange(nextRange);
    onSelectComplete?.();
  };

  const applyRangeAndClose = (next: CalendarDateFilter) => {
    setPendingRangeStart(null);
    setHoveredYmd(null);
    const parsed = parseYmd(next.start);
    if (parsed) setViewYm({ year: parsed.year, month: parsed.month });
    onChange(next);
    onSelectComplete?.();
  };

  const infoYmd = hoveredYmd || value?.start || lookup.latestDate;
  const infoCount = infoYmd ? lookup.countByDate.get(infoYmd) ?? 0 : 0;
  const yearMsgCount = lookup.countByYear.get(viewYm.year) ?? 0;

  return (
    <div className={cn("space-y-2.5", compact ? "text-xs" : "")}>
      {/* 顶部视图与模式切换 */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={heatmapView}
            onValueChange={(next) => {
              if (next === "month" || next === "year") {
                setHeatmapView(next);
              }
            }}
          >
            <ToggleGroupItem
              value="month"
              className="h-6 px-2 text-[11px] data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:border-primary"
            >
              月历
            </ToggleGroupItem>
            <ToggleGroupItem
              value="year"
              className="h-6 px-2 text-[11px] data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:border-primary"
            >
              全年
            </ToggleGroupItem>
          </ToggleGroup>

          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={mode}
            onValueChange={(next) => {
              if (next === "single" || next === "range") {
                setMode(next);
                setPendingRangeStart(null);
                setHoveredYmd(null);
              }
            }}
          >
            <ToggleGroupItem
              value="single"
              className="h-6 px-2 text-[11px] data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:border-primary"
            >
              按天
            </ToggleGroupItem>
            <ToggleGroupItem
              value="range"
              className="h-6 px-2 text-[11px] data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:border-primary"
            >
              按范围
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        <div className="flex items-center gap-0.5">
          {lookup.latestDate && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 px-1.5 text-[11px] text-primary hover:bg-primary/10"
              onClick={() =>
                applyRangeAndClose({ start: lookup.latestDate!, end: lookup.latestDate! })
              }
            >
              最新
            </Button>
          )}
          {(value || pendingRangeStart) && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-destructive"
              onClick={() => {
                setPendingRangeStart(null);
                setHoveredYmd(null);
                onChange(null);
              }}
            >
              清除
            </Button>
          )}
        </div>
      </div>

      {/* 年 / 月导航 */}
      <div className="flex items-center justify-between gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={heatmapView === "year" ? "上一年" : "上一月"}
          onClick={() =>
            setViewYm((prev) =>
              heatmapView === "year"
                ? { year: prev.year - 1, month: prev.month }
                : shiftYearMonth(prev.year, prev.month, -1)
            )
          }
        >
          <ChevronLeft className="size-3.5" />
        </Button>

        <div className="flex items-center gap-1 min-w-0">
          <Select
            value={String(viewYm.year)}
            onValueChange={(y) =>
              setViewYm((prev) => ({ year: Number(y), month: prev.month }))
            }
          >
            <SelectTrigger
              aria-label="选择年份"
              size="sm"
              className="h-7 px-2 text-xs font-medium border-border/70 bg-background"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {selectYears.map((y) => {
                const yCount = lookup.countByYear.get(y) ?? 0;
                return (
                  <SelectItem key={y} value={String(y)} className="text-xs">
                    <span>{y} 年</span>
                    {yCount > 0 && heatmapView === "year" && (
                      <span className="ml-1 text-[10px] text-primary tabular-nums">
                        · {yCount}
                      </span>
                    )}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>

          {heatmapView === "month" ? (
            <Select
              value={String(viewYm.month)}
              onValueChange={(m) =>
                setViewYm((prev) => ({ year: prev.year, month: Number(m) }))
              }
            >
              <SelectTrigger
                aria-label="选择月份"
                size="sm"
                className="h-7 px-2 text-xs font-medium border-border/70 bg-background"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MONTH_LIST.map((m) => {
                  const ym = `${String(viewYm.year).padStart(4, "0")}-${String(m).padStart(2, "0")}`;
                  const mCount = lookup.countByYm.get(ym) ?? 0;
                  return (
                    <SelectItem key={m} value={String(m)} className="text-xs">
                      <span>{m} 月</span>
                      {mCount > 0 && (
                        <span className="ml-1 text-[10px] text-primary tabular-nums">
                          · {mCount}
                        </span>
                      )}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          ) : (
            <span className="px-1.5 text-[11px] text-muted-foreground tabular-nums truncate">
              {yearMsgCount > 0 ? `${yearMsgCount} 条消息` : "全年暂无消息"}
            </span>
          )}
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={heatmapView === "year" ? "下一年" : "下一月"}
          onClick={() =>
            setViewYm((prev) =>
              heatmapView === "year"
                ? { year: prev.year + 1, month: prev.month }
                : shiftYearMonth(prev.year, prev.month, 1)
            )
          }
        >
          <ChevronRight className="size-3.5" />
        </Button>
      </div>

      {/* 热力图主体 */}
      <div className="relative">
        {heatmapView === "month" ? (
          <ChatCalendarDayContext.Provider value={dayContextValue}>
            <div onMouseLeave={() => setHoveredYmd(null)}>
              {mode === "single" ? (
                <Calendar
                  mode="single"
                  month={displayedMonth}
                  onMonthChange={handleMonthChange}
                  selected={singleSelectedDate}
                  disabled={isDayDisabled}
                  fixedWeeks
                  hideNavigation
                  onSelect={(_next, triggerDate, modifiers) => {
                    if (!modifiers.disabled && triggerDate) {
                      handleDayClick(localDateToYmd(triggerDate));
                    }
                  }}
                  classNames={MONTH_CALENDAR_CLASSNAMES}
                  components={{ DayButton: HeatmapDayButton }}
                />
              ) : (
                <Calendar
                  mode="range"
                  month={displayedMonth}
                  onMonthChange={handleMonthChange}
                  selected={rangeSelected}
                  resetOnSelect
                  fixedWeeks
                  hideNavigation
                  onSelect={(_next, triggerDate, modifiers) => {
                    if (!modifiers.disabled && triggerDate) {
                      handleDayClick(localDateToYmd(triggerDate));
                    }
                  }}
                  classNames={MONTH_CALENDAR_CLASSNAMES}
                  components={{ DayButton: HeatmapDayButton }}
                />
              )}
            </div>
          </ChatCalendarDayContext.Provider>
        ) : (
          <div className="flex gap-1.5" onMouseLeave={() => setHoveredYmd(null)}>
            {/* 星期纵轴 */}
            <div className="flex flex-col pt-4 gap-[3px] text-[9px] leading-[10px] text-muted-foreground select-none shrink-0">
              {WEEKDAY_LABELS.map((wd, idx) => (
                <span key={wd} className="h-[10px] flex items-center justify-center">
                  {idx % 2 === 0 ? wd : ""}
                </span>
              ))}
            </div>

            {/* 年度周网格（支持横向滚动并自动定位到最近活跃周） */}
            <div ref={yearScrollRef} className="min-w-0 flex-1 overflow-x-auto pb-1">
              <div className="inline-block">
                <div
                  className="grid gap-[3px] text-[9px] leading-none text-muted-foreground mb-1 h-3"
                  style={{
                    gridTemplateColumns: `repeat(${yearGrid.weeks.length}, 10px)`,
                  }}
                >
                  {yearGrid.monthLabels.map((m) => (
                    <span
                      key={m.month}
                      style={{ gridColumnStart: m.colIndex + 1 }}
                      className="whitespace-nowrap"
                    >
                      {m.month}月
                    </span>
                  ))}
                </div>

                <div
                  className="grid gap-[3px]"
                  style={{
                    gridTemplateColumns: `repeat(${yearGrid.weeks.length}, 10px)`,
                  }}
                >
                  {yearGrid.weeks.map((week, wIdx) => (
                    <div key={wIdx} className="grid grid-rows-7 gap-[3px]">
                      {week.map((cell, dIdx) => {
                        if (!cell) {
                          return <span key={`empty-${wIdx}-${dIdx}`} className="size-[10px]" />;
                        }
                        const msgCount = lookup.countByDate.get(cell.ymd) ?? 0;
                        const level = getHeatmapLevel(msgCount, lookup.maxCount);
                        const isStart = activePreviewRange?.start === cell.ymd;
                        const isEnd = activePreviewRange?.end === cell.ymd;
                        const isSelectedEndpoint = isStart || isEnd;
                        const isInRange = Boolean(
                          activePreviewRange &&
                            cell.ymd > activePreviewRange.start &&
                            cell.ymd < activePreviewRange.end
                        );
                        const disabled =
                          mode === "single" &&
                          requireActiveDayInSingleMode &&
                          hasActiveIndex &&
                          msgCount <= 0;

                        return (
                          <button
                            key={cell.ymd}
                            type="button"
                            disabled={disabled}
                            onMouseEnter={() => setHoveredYmd(cell.ymd)}
                            onFocus={() => setHoveredYmd(cell.ymd)}
                            onClick={() => handleDayClick(cell.ymd)}
                            title={
                              msgCount > 0
                                ? `${cell.ymd} · ${msgCount} 条消息（点击切换查看）`
                                : `${cell.ymd} · 暂无消息`
                            }
                            aria-label={`${cell.ymd}${msgCount > 0 ? `，${msgCount} 条消息` : "，暂无消息"}`}
                            aria-pressed={isSelectedEndpoint}
                            className={cn(
                              "size-[10px] rounded-[2px] transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                              HEATMAP_CELL_CLASS[level],
                              disabled ? "cursor-default" : "cursor-pointer",
                              isInRange && "ring-1 ring-primary",
                              isSelectedEndpoint &&
                                "ring-[1.5px] ring-foreground ring-offset-1 ring-offset-background"
                            )}
                          />
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {loading && (
          <div className="absolute inset-0 flex items-center justify-center rounded-md bg-popover/70 backdrop-blur-[1px]">
            <Loader2 className="size-4 animate-spin text-primary" />
          </div>
        )}
      </div>

      {/* 快捷范围预设 */}
      {mode === "range" && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-6 px-2 text-[11px]"
            onClick={() => {
              const anchor = lookup.latestDate ?? todayYmd;
              applyRangeAndClose({ start: shiftYmd(anchor, -6), end: anchor });
            }}
          >
            近 7 天
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-6 px-2 text-[11px]"
            onClick={() => {
              const anchor = lookup.latestDate ?? todayYmd;
              applyRangeAndClose({ start: shiftYmd(anchor, -29), end: anchor });
            }}
          >
            近 30 天
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-6 px-2 text-[11px]"
            onClick={() =>
              applyRangeAndClose(computeMonthPresetRange(viewYm.year, viewYm.month))
            }
          >
            查看整月
          </Button>
        </div>
      )}

      {/* 底部热力图图例与状态提示 */}
      <div className="flex items-center justify-between gap-2 border-t pt-2 text-[11px] text-muted-foreground tabular-nums">
        <div className="min-w-0 truncate">
          {mode === "range" && pendingRangeStart ? (
            <span className="text-primary font-medium">
              起点 {pendingRangeStart}，请选终点
            </span>
          ) : infoYmd && hoveredYmd ? (
            <span>
              {infoYmd} · {infoCount > 0 ? `${infoCount} 条` : "无消息"}
            </span>
          ) : value ? (
            <span className="text-foreground font-medium">
              {formatDateFilterLabel(value)}
            </span>
          ) : (
            <span>
              {hasActiveIndex
                ? `共 ${lookup.countByDate.size} 天有记录`
                : "暂无日期索引"}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0" aria-label="热力图图例">
          <span className="text-[10px]">少</span>
          {HEATMAP_LEVELS.map((lvl) => (
            <span
              key={lvl}
              className={cn("size-2.5 rounded-[2px]", HEATMAP_CELL_CLASS[lvl])}
            />
          ))}
          <span className="text-[10px]">多</span>
        </div>
      </div>
    </div>
  );
}

interface ChatDatePickerProps {
  sessionDates: SessionDateCount[];
  value: CalendarDateFilter | null;
  onChange: (next: CalendarDateFilter | null) => void;
  loading?: boolean;
  requireActiveDayInSingleMode?: boolean;
  /** Render a labeled pill trigger instead of compact icon button when inactive. */
  showLabel?: boolean;
  align?: "start" | "center" | "end";
  triggerClassName?: string;
}

export function ChatDatePicker({
  sessionDates,
  value,
  onChange,
  loading = false,
  requireActiveDayInSingleMode = true,
  showLabel = false,
  align = "end",
  triggerClassName,
}: ChatDatePickerProps) {
  const [open, setOpen] = useState(false);
  const label = formatDateFilterLabel(value);
  const hasValue = Boolean(label);

  return (
    <div className="inline-flex items-center gap-0.5">
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              {hasValue || showLabel ? (
                <Button
                  type="button"
                  variant={hasValue ? "secondary" : "outline"}
                  size="sm"
                  aria-label={hasValue ? `按日期查看：${label}` : "按日期选择查看聊天"}
                  aria-expanded={open}
                  className={cn(
                    "h-8 gap-1.5 px-2.5 text-xs tabular-nums",
                    hasValue &&
                      "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15",
                    triggerClassName
                  )}
                >
                  <CalendarIcon className="size-3.5 shrink-0" />
                  <span className="max-w-[165px] truncate hidden sm:inline">
                    {hasValue ? label : "按日期"}
                  </span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="按日期选择查看聊天"
                  aria-expanded={open}
                  className={triggerClassName}
                >
                  <CalendarIcon className="size-3.5" />
                </Button>
              )}
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>
            {hasValue ? `按日期筛选：${label}（点击切换）` : "按日期选择查看聊天"}
          </TooltipContent>
        </Tooltip>

        <PopoverContent align={align} className="w-[310px] p-3">
          <ChatDateCalendar
            sessionDates={sessionDates}
            value={value}
            onChange={onChange}
            loading={loading}
            requireActiveDayInSingleMode={requireActiveDayInSingleMode}
            onSelectComplete={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>

      {hasValue && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="清除日期筛选"
              onClick={() => onChange(null)}
              className="text-muted-foreground hover:text-destructive"
            >
              <X className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>清除日期筛选</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
