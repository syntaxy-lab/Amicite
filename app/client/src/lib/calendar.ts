import {
  formatYmd,
  getDaysInMonth,
  getMondayWeekday,
  getTodayBjtYmd,
  localDateToYmd,
  parseYmd,
  shiftYearMonth,
  shiftYmd,
  ymdToLocalDate,
} from "@shared/dateGrid";
import type { SessionDateCount } from "@/types/amicite";

export {
  formatYmd,
  getDaysInMonth,
  getMondayWeekday,
  getTodayBjtYmd,
  localDateToYmd,
  parseYmd,
  shiftYearMonth,
  shiftYmd,
  ymdToLocalDate,
};

export interface CalendarDateFilter {
  start: string;
  end: string;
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
