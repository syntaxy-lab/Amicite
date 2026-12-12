import { memo, useMemo, useState, type ReactNode } from "react";
import {
  countStandaloneWeChatEmojis,
  findWeChatEmojiByToken,
  parseWeChatText,
  type WeChatEmojiEntry,
} from "@/lib/wechatEmoji";

interface InlineEmojiProps {
  emoji: WeChatEmojiEntry;
  raw: string;
  sizeClass: string;
  pixelSize: number;
}

function InlineWeChatEmoji({ emoji, raw, sizeClass, pixelSize }: InlineEmojiProps) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return <span>{raw}</span>;
  }

  return (
    <img
      src={emoji.src}
      alt={raw}
      title={raw}
      width={pixelSize}
      height={pixelSize}
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
      className={`inline-block select-text object-contain ${sizeClass}`}
    />
  );
}

interface TextRange {
  start: number;
  end: number;
}

function findMatchRanges(text: string, query?: string): TextRange[] {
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

function renderTextWithRanges(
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

export interface RichMessageTextProps {
  text: string;
  highlightQuery?: string;
  /** Compact sizing for session previews, search rows, quotes, etc. */
  compact?: boolean;
  /** Enlarge standalone 1-3 emoji bubbles (like single `[苦涩]` messages). */
  enlargeStandalone?: boolean;
}

export const RichMessageText = memo(function RichMessageText({
  text,
  highlightQuery,
  compact = false,
  enlargeStandalone = false,
}: RichMessageTextProps) {
  const segments = useMemo(() => parseWeChatText(text), [text]);
  const ranges = useMemo(
    () => findMatchRanges(text, highlightQuery),
    [text, highlightQuery]
  );
  const highlightEmoji = useMemo(
    () => (highlightQuery ? findWeChatEmojiByToken(highlightQuery) : null),
    [highlightQuery]
  );

  if (!text) return null;

  const standaloneCount =
    enlargeStandalone && !compact ? countStandaloneWeChatEmojis(segments) : 0;
  const isStandaloneLarge = standaloneCount >= 1 && standaloneCount <= 3;

  const sizeClass = isStandaloneLarge
    ? "size-7 align-middle"
    : compact
    ? "size-[1.2em] align-[-0.2em] mx-[1px]"
    : "size-[1.35em] align-[-0.25em] mx-[1px]";
  const pixelSize = isStandaloneLarge ? 28 : compact ? 16 : 20;

  const rendered = segments.map((seg, idx) => {
    if (seg.type === "text") {
      if (isStandaloneLarge && !seg.text.trim()) {
        return null;
      }
      return (
        <span key={`t-${idx}`}>
          {renderTextWithRanges(seg.text, seg.start, ranges, `t-${idx}`)}
        </span>
      );
    }

    const isHighlighted =
      (highlightEmoji !== null && seg.emoji.id === highlightEmoji.id) ||
      ranges.some((r) => r.start < seg.end && r.end > seg.start);
    const emojiEl = (
      <InlineWeChatEmoji
        key={`e-${idx}-${seg.emoji.id}`}
        emoji={seg.emoji}
        raw={seg.raw}
        sizeClass={sizeClass}
        pixelSize={pixelSize}
      />
    );

    if (isHighlighted) {
      return (
        <mark
          key={`em-${idx}`}
          className="inline-flex items-center rounded bg-highlight/55 dark:bg-highlight/40 px-0.5 align-middle"
        >
          {emojiEl}
        </mark>
      );
    }
    return emojiEl;
  });

  if (isStandaloneLarge) {
    return (
      <span className="inline-flex items-center gap-1 py-0.5 align-middle">
        {rendered}
      </span>
    );
  }

  return <>{rendered}</>;
});
