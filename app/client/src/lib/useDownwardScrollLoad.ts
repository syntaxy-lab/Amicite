import { useEffect, useRef } from "react";
import { isScrollNearBottom } from "@/lib/utils";

interface UseDownwardScrollLoadOptions {
  viewportEl: HTMLDivElement | null;
  sentinelEl?: HTMLDivElement | null;
  enabled: boolean;
  onLoadMore: () => void;
  thresholdPx?: number;
  recheckKey?: unknown;
}

/**
 * Bind downward dynamic scroll loading (passive scroll + root-scoped IntersectionObserver)
 * to a scrollable container viewport so long lists expand automatically while scrolling down.
 */
export function useDownwardScrollLoad({
  viewportEl,
  sentinelEl = null,
  enabled,
  onLoadMore,
  thresholdPx = 220,
  recheckKey,
}: UseDownwardScrollLoadOptions): void {
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;

  useEffect(() => {
    if (!viewportEl || !enabled) return;

    const triggerIfNearBottom = () => {
      if (viewportEl.clientHeight <= 0 || viewportEl.scrollHeight <= 0) return;
      if (isScrollNearBottom(viewportEl, thresholdPx)) {
        onLoadMoreRef.current();
      }
    };

    viewportEl.addEventListener("scroll", triggerIfNearBottom, { passive: true });

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined" && sentinelEl) {
      observer = new IntersectionObserver(
        (entries) => {
          if (viewportEl.clientHeight <= 0 || viewportEl.scrollHeight <= 0) return;
          if (entries.some((entry) => entry.isIntersecting)) {
            onLoadMoreRef.current();
          }
        },
        {
          root: viewportEl,
          rootMargin: `${thresholdPx}px 0px`,
          threshold: 0,
        }
      );
      observer.observe(sentinelEl);
    }

    const settleRaf = requestAnimationFrame(triggerIfNearBottom);
    return () => {
      cancelAnimationFrame(settleRaf);
      viewportEl.removeEventListener("scroll", triggerIfNearBottom);
      observer?.disconnect();
    };
  }, [viewportEl, sentinelEl, enabled, thresholdPx, recheckKey]);
}
