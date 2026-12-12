import type { SessionDateCount } from "@/types/amicite";

export interface CalendarDateFilter {
  start: string;
  end: string;
}

export interface CalendarCell {
  ymd: string;
  year: number;
  month: number;
  day: number;
  inCurrentMonth: boolean;
}

export interface SessionDateLookup {
  countByDate: Map<string, number>;
  countByYm: Map<string, number>;
  countByYear: Map<number, number>;
  years: number[];
  maxCount: number;
  latestDate: string | null;
  earliestDate: string | null;
}

export interface YearHeatmapCell {
  ymd: string;
  month: number;
  day: number;
}

export interface YearHeatmapGrid {
  year: number;
  weeks: Array<Array<YearHeatmapCell | null>>;
  monthLabels: Array<{ month: number; colIndex: number }>;
}

export type HeatmapLevel = 0 | 1 | 2 | 3 | 4;

const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function getDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function ymdToLocalDate(ymd: string | undefined | null): Date | undefined {
  const parsed = parseYmd(ymd);
  if (!parsed) return undefined;
  return new Date(parsed.year, parsed.month - 1, parsed.day);
}

export function localDateToYmd(date: Date | undefined | null): string {
  if (!date || Number.isNaN(date.getTime())) return "";
  return formatYmd(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

export function parseYmd(
  ymd: string | undefined | null
): { year: number; month: number; day: number } | null {
  if (!ymd) return null;
  const match = YMD_RE.exec(ymd.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return null;
  const maxDay = getDaysInMonth(year, month);
  if (day < 1 || day > maxDay) return null;
  return { year, month, day };
}

/**
 * Returns 1 (Monday) through 7 (Sunday) using pure UTC date math (no local TZ drift).
 */
export function getMondayWeekday(year: number, month: number, day: number): number {
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return wd === 0 ? 7 : wd;
}

export function shiftYearMonth(
  year: number,
  month: number,
  deltaMonths: number
): { year: number; month: number } {
  const total = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth };
}

export function getTodayBjtYmd(): string {
  const d = new Date(Date.now() + UTC8_OFFSET_MS);
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function shiftYmd(ymd: string, deltaDays: number): string {
  const parsed = parseYmd(ymd);
  if (!parsed) return ymd;
  const ms = Date.UTC(parsed.year, parsed.month - 1, parsed.day) + deltaDays * DAY_MS;
  const d = new Date(ms);
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/**
 * Builds a stable 6-week (42-cell) Monday-first calendar grid for a given year and month.
 */
export function buildMonthGrid(year: number, month: number): CalendarCell[] {
  const firstWeekday = getMondayWeekday(year, month, 1);
  const leadingDays = firstWeekday - 1;
  const daysInCurr = getDaysInMonth(year, month);
  const prevYm = shiftYearMonth(year, month, -1);
  const daysInPrev = getDaysInMonth(prevYm.year, prevYm.month);
  const nextYm = shiftYearMonth(year, month, 1);

  const cells: CalendarCell[] = [];
  for (let i = leadingDays - 1; i >= 0; i -= 1) {
    const day = daysInPrev - i;
    cells.push({
      ymd: formatYmd(prevYm.year, prevYm.month, day),
      year: prevYm.year,
      month: prevYm.month,
      day,
      inCurrentMonth: false,
    });
  }
  for (let day = 1; day <= daysInCurr; day += 1) {
    cells.push({
      ymd: formatYmd(year, month, day),
      year,
      month,
      day,
      inCurrentMonth: true,
    });
  }
  let nextDay = 1;
  while (cells.length < 42) {
    cells.push({
      ymd: formatYmd(nextYm.year, nextYm.month, nextDay),
      year: nextYm.year,
      month: nextYm.month,
      day: nextDay,
      inCurrentMonth: false,
    });
    nextDay += 1;
  }
  return cells;
}

export function normalizeDateRange(a: string, b: string): CalendarDateFilter {
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}

export function isSingleDateFilter(filter: CalendarDateFilter | null | undefined): boolean {
  return Boolean(filter && filter.start && filter.start === filter.end);
}

export function formatDateFilterLabel(filter: CalendarDateFilter | null | undefined): string {
  if (!filter || !filter.start) return "";
  if (!filter.end || filter.start === filter.end) return filter.start;
  return `${filter.start} ~ ${filter.end}`;
}

export function computeMonthPresetRange(year: number, month: number): CalendarDateFilter {
  return {
    start: formatYmd(year, month, 1),
    end: formatYmd(year, month, getDaysInMonth(year, month)),
  };
}

export function findAdjacentActiveDate(
  dates: SessionDateCount[],
  currentYmd: string,
  direction: "prev" | "next"
): string | null {
  if (!currentYmd || dates.length === 0) return null;
  let best: string | null = null;
  for (const item of dates) {
    if (item.count <= 0) continue;
    if (direction === "prev") {
      if (item.date < currentYmd && (!best || item.date > best)) {
        best = item.date;
      }
    } else if (item.date > currentYmd && (!best || item.date < best)) {
      best = item.date;
    }
  }
  return best;
}

export function getHeatmapLevel(count: number, maxCount: number): HeatmapLevel {
  if (!Number.isFinite(count) || count <= 0) return 0;
  const ratio = count / Math.max(1, maxCount);
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.18) return 2;
  return 1;
}

/**
 * Builds a Monday-first annual heatmap matrix (7 rows × N week columns) for the given year.
 */
export function buildYearHeatmapGrid(year: number): YearHeatmapGrid {
  const firstWd = getMondayWeekday(year, 1, 1);
  const slots: Array<YearHeatmapCell | null> = Array.from(
    { length: firstWd - 1 },
    () => null
  );
  const monthStartSlots = new Map<number, number>();

  for (let month = 1; month <= 12; month += 1) {
    monthStartSlots.set(month, slots.length);
    const days = getDaysInMonth(year, month);
    for (let day = 1; day <= days; day += 1) {
      slots.push({
        ymd: formatYmd(year, month, day),
        month,
        day,
      });
    }
  }

  while (slots.length % 7 !== 0) {
    slots.push(null);
  }

  const weeks: Array<Array<YearHeatmapCell | null>> = [];
  for (let i = 0; i < slots.length; i += 7) {
    weeks.push(slots.slice(i, i + 7));
  }

  const monthLabels: Array<{ month: number; colIndex: number }> = [];
  for (let month = 1; month <= 12; month += 1) {
    const slotIdx = monthStartSlots.get(month) ?? 0;
    const colIndex = Math.floor(slotIdx / 7);
    const prev = monthLabels[monthLabels.length - 1];
    if (!prev || prev.colIndex !== colIndex) {
      monthLabels.push({ month, colIndex });
    }
  }

  return { year, weeks, monthLabels };
}

export function buildSessionDateLookup(dates: SessionDateCount[]): SessionDateLookup {
  const countByDate = new Map<string, number>();
  const countByYm = new Map<string, number>();
  const countByYear = new Map<number, number>();
  const yearSet = new Set<number>();
  let maxCount = 1;
  let latestDate: string | null = null;
  let earliestDate: string | null = null;

  const todayYear = parseYmd(getTodayBjtYmd())?.year ?? new Date().getUTCFullYear();
  yearSet.add(todayYear);

  for (const item of dates) {
    const cnt = Number(item.count ?? 0);
    if (!item.date || cnt <= 0) continue;
    countByDate.set(item.date, (countByDate.get(item.date) ?? 0) + cnt);
    const totalForDay = countByDate.get(item.date) ?? cnt;
    if (totalForDay > maxCount) maxCount = totalForDay;

    const parsed = parseYmd(item.date);
    if (parsed) {
      yearSet.add(parsed.year);
      countByYear.set(parsed.year, (countByYear.get(parsed.year) ?? 0) + cnt);
      const ym = `${String(parsed.year).padStart(4, "0")}-${String(parsed.month).padStart(2, "0")}`;
      countByYm.set(ym, (countByYm.get(ym) ?? 0) + cnt);
    }

    if (!latestDate || item.date > latestDate) latestDate = item.date;
    if (!earliestDate || item.date < earliestDate) earliestDate = item.date;
  }

  const years = [...yearSet].sort((a, b) => b - a);
  return {
    countByDate,
    countByYm,
    countByYear,
    years,
    maxCount,
    latestDate,
    earliestDate,
  };
}
