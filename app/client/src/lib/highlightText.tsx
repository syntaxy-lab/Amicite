import type { ReactNode } from "react";

export interface TextRange {
  start: number;
  end: number;
}

export function findMatchRanges(text: string, query?: string): TextRange[] {
  const q = (query ?? "").trim();
  if (!q) return [];
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const ranges: TextRange[] = [];
  let start = 0;
  let idx = lowerText.indexOf(lowerQ, start);
  while (idx !== -1) {
    ranges.push({ start: idx, end: idx + q.length });
    start = idx + q.length;
    idx = lowerText.indexOf(lowerQ, start);
  }
  return ranges;
}

export function renderTextWithRanges(
  text: string,
  offset: number,
  ranges: TextRange[],
  keyPrefix: string
): ReactNode {
  if (ranges.length === 0) return text;

  const segEnd = offset + text.length;
  const parts: ReactNode[] = [];
  let cursor = offset;
  let partIdx = 0;

  for (const r of ranges) {
    if (r.end <= cursor) continue;
    if (r.start >= segEnd) break;

    const hlStart = Math.max(r.start, cursor);
    const hlEnd = Math.min(r.end, segEnd);

    if (hlStart > cursor) {
      parts.push(text.slice(cursor - offset, hlStart - offset));
    }
    if (hlEnd > hlStart) {
      parts.push(
        <mark
          key={`${keyPrefix}-m-${partIdx++}`}
          className="rounded bg-highlight/55 dark:bg-highlight/40 px-0.5 text-foreground"
        >
          {text.slice(hlStart - offset, hlEnd - offset)}
        </mark>
      );
    }
    cursor = hlEnd;
  }

  if (cursor < segEnd) {
    parts.push(text.slice(cursor - offset));
  }

  return parts.length === 1 ? parts[0] : parts;
}

export function renderHighlightedText(text: string, query?: string): ReactNode {
  const ranges = findMatchRanges(text, query);
  if (ranges.length === 0) return text;
  return renderTextWithRanges(text, 0, ranges, "hl");
}
