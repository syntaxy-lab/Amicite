import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { ChatSubTab } from "@/lib/router";
import type { ChatMessage } from "@/types/amicite";

const DEFAULT_MSG_SCROLL_LOAD_THRESHOLD = 800;

export interface ScrollAnchor {
  id: string;
  relTop: number;
}

export function captureMessageScrollAnchor(
  viewport: HTMLDivElement | null,
  current: ChatMessage[],
  keptIds?: Set<string>,
  elementIdPrefix = "msg-"
): ScrollAnchor | null {
  if (!viewport || current.length === 0) return null;
  const viewportTop = viewport.getBoundingClientRect().top;
  let fallback: ScrollAnchor | null = null;
  for (const item of current) {
    const id = String(item.id);
    if (keptIds && !keptIds.has(id)) continue;
    const el = document.getElementById(`${elementIdPrefix}${id}`);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    const relTop = rect.top - viewportTop;
    fallback = { id, relTop };
    if (rect.bottom > viewportTop) {
      return { id, relTop };
    }
  }
  return fallback;
}

interface UseBidirectionalTimelineScrollOptions {
  activeSessWxid: string;
  tab: ChatSubTab;
  isActivePage: boolean;
  messages: ChatMessage[];
  msgViewportEl: HTMLDivElement | null;
  hasPrevMsgs: boolean;
  hasMoreMsgs: boolean;
  loadingMessages: boolean;
  loadingPrevMsgs: boolean;
  loadingMoreMsgs: boolean;
  loadingPrevMsgsRef: MutableRefObject<boolean>;
  loadingMoreMsgsRef: MutableRefObject<boolean>;
  scrollAnchorRef: MutableRefObject<ScrollAnchor | null>;
  pendingResetScrollTopRef: MutableRefObject<boolean>;
  pendingResetScrollBottomRef: MutableRefObject<boolean>;
  pendingLocateScrollRef: MutableRefObject<boolean>;
  pinBottomCleanupRef: MutableRefObject<(() => void) | null>;
  highlightMsgId: string | null;
  setHighlightMsgId: Dispatch<SetStateAction<string | null>>;
  scrolledHighlightIdRef: MutableRefObject<string | null>;
  locateNonce: number;
  triggerLoadPrev: () => void;
  triggerLoadMore: () => void;
  elementIdPrefix?: string;
  scrollThresholdPx?: number;
}

export function useBidirectionalTimelineScroll({
  activeSessWxid,
  tab,
  isActivePage,
  messages,
  msgViewportEl,
  hasPrevMsgs,
  hasMoreMsgs,
  loadingMessages,
  loadingPrevMsgs,
  loadingMoreMsgs,
  loadingPrevMsgsRef,
  loadingMoreMsgsRef,
  scrollAnchorRef,
  pendingResetScrollTopRef,
  pendingResetScrollBottomRef,
  pendingLocateScrollRef,
  pinBottomCleanupRef,
  highlightMsgId,
  setHighlightMsgId,
  scrolledHighlightIdRef,
  locateNonce,
  triggerLoadPrev,
  triggerLoadMore,
  elementIdPrefix = "msg-",
  scrollThresholdPx = DEFAULT_MSG_SCROLL_LOAD_THRESHOLD,
}: UseBidirectionalTimelineScrollOptions) {
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const isActivePageRef = useRef(isActivePage);
  isActivePageRef.current = isActivePage;
  const msgViewportElRef = useRef<HTMLDivElement | null>(null);
  msgViewportElRef.current = msgViewportEl;
  const savedMsgScrollTopRef = useRef(0);
  const wasMsgVisibleRef = useRef(tab === "messages" && isActivePage);
  const msgTopSentinelRef = useRef<HTMLDivElement | null>(null);
  const msgBottomSentinelRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const isNowVisible = tab === "messages" && isActivePage;
    const viewport = msgViewportElRef.current;
    if (isNowVisible && !wasMsgVisibleRef.current && viewport) {
      viewport.scrollTop = savedMsgScrollTopRef.current;
    }
    wasMsgVisibleRef.current = isNowVisible;
  }, [tab, isActivePage]);

  useLayoutEffect(() => {
    const viewport = msgViewportElRef.current;
    if (!viewport) return;
    if (pendingResetScrollBottomRef.current) {
      pendingResetScrollBottomRef.current = false;
      pendingResetScrollTopRef.current = false;
      scrollAnchorRef.current = null;
      pinBottomCleanupRef.current?.();
      pinBottomCleanupRef.current = null;
      viewport.scrollTop = viewport.scrollHeight;

      const contentEl = viewport.firstElementChild ?? viewport;
      let active = true;
      const stopPin = () => {
        if (!active) return;
        active = false;
        ro?.disconnect();
        clearTimeout(timer);
        viewport.removeEventListener("wheel", stopPin);
        viewport.removeEventListener("touchstart", stopPin);
        viewport.removeEventListener("pointerdown", stopPin);
        if (pinBottomCleanupRef.current === stopPin) {
          pinBottomCleanupRef.current = null;
        }
      };
      const syncBottom = () => {
        if (
          !active ||
          msgViewportElRef.current !== viewport ||
          loadingPrevMsgsRef.current ||
          loadingMoreMsgsRef.current
        ) {
          stopPin();
          return;
        }
        viewport.scrollTop = viewport.scrollHeight;
      };
      const ro =
        typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncBottom) : null;
      ro?.observe(contentEl);
      viewport.addEventListener("wheel", stopPin, { passive: true });
      viewport.addEventListener("touchstart", stopPin, { passive: true });
      viewport.addEventListener("pointerdown", stopPin, { passive: true });
      const timer = window.setTimeout(stopPin, 1000);
      pinBottomCleanupRef.current = stopPin;
      requestAnimationFrame(syncBottom);
      return;
    }
    if (pendingResetScrollTopRef.current) {
      pinBottomCleanupRef.current?.();
      pinBottomCleanupRef.current = null;
      pendingResetScrollTopRef.current = false;
      scrollAnchorRef.current = null;
      viewport.scrollTop = 0;
      return;
    }
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    scrollAnchorRef.current = null;
    const el = document.getElementById(`${elementIdPrefix}${anchor.id}`);
    if (!el) return;
    const nextRelTop = el.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    const delta = nextRelTop - anchor.relTop;
    if (Math.abs(delta) > 0.5) {
      viewport.scrollTop += delta;
    }
  }, [
    messages,
    elementIdPrefix,
    loadingMoreMsgsRef,
    loadingPrevMsgsRef,
    pendingResetScrollBottomRef,
    pendingResetScrollTopRef,
    pinBottomCleanupRef,
    scrollAnchorRef,
  ]);

  useEffect(() => {
    if (!msgViewportEl || !activeSessWxid || messages.length === 0) return;

    let lastScrollTop = msgViewportEl.scrollTop;
    const checkScrollEdges = () => {
      if (tabRef.current !== "messages" || !isActivePageRef.current) return;
      const { scrollTop, scrollHeight, clientHeight } = msgViewportEl;
      savedMsgScrollTopRef.current = scrollTop;
      const distBottom = scrollHeight - scrollTop - clientHeight;
      const scrollingUp = scrollTop < lastScrollTop;
      lastScrollTop = scrollTop;
      if (
        hasPrevMsgs &&
        scrollTop <= scrollThresholdPx &&
        (scrollingUp || !hasMoreMsgs || scrollTop <= distBottom)
      ) {
        triggerLoadPrev();
      } else if (hasMoreMsgs && distBottom <= scrollThresholdPx) {
        triggerLoadMore();
      }
    };

    msgViewportEl.addEventListener("scroll", checkScrollEdges, { passive: true });
    const settleRaf = requestAnimationFrame(() => {
      if (!loadingMessages && !loadingPrevMsgs && !loadingMoreMsgs) {
        checkScrollEdges();
      }
    });

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        (entries) => {
          if (tabRef.current !== "messages" || !isActivePageRef.current) return;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            if (entry.target === msgBottomSentinelRef.current && hasMoreMsgs) {
              triggerLoadMore();
            } else if (entry.target === msgTopSentinelRef.current && hasPrevMsgs) {
              triggerLoadPrev();
            }
          }
        },
        {
          root: msgViewportEl,
          rootMargin: `${scrollThresholdPx}px 0px`,
          threshold: 0,
        }
      );
      if (hasPrevMsgs && msgTopSentinelRef.current) {
        observer.observe(msgTopSentinelRef.current);
      }
      if (hasMoreMsgs && msgBottomSentinelRef.current) {
        observer.observe(msgBottomSentinelRef.current);
      }
    }

    return () => {
      cancelAnimationFrame(settleRaf);
      msgViewportEl.removeEventListener("scroll", checkScrollEdges);
      observer?.disconnect();
    };
  }, [
    msgViewportEl,
    activeSessWxid,
    messages.length,
    hasPrevMsgs,
    hasMoreMsgs,
    loadingMessages,
    loadingPrevMsgs,
    loadingMoreMsgs,
    scrollThresholdPx,
    triggerLoadMore,
    triggerLoadPrev,
  ]);

  useEffect(() => {
    if (!highlightMsgId) {
      scrolledHighlightIdRef.current = null;
      pendingLocateScrollRef.current = false;
      return;
    }
    let attempts = 0;
    let timer: number | undefined;
    let settleTimer: number | undefined;
    const tryScroll = () => {
      if (scrolledHighlightIdRef.current === highlightMsgId) return;
      const el = document.getElementById(`${elementIdPrefix}${highlightMsgId}`);
      if (el) {
        scrolledHighlightIdRef.current = highlightMsgId;
        const viewport = msgViewportElRef.current;
        if (viewport) {
          const viewportRect = viewport.getBoundingClientRect();
          const elRect = el.getBoundingClientRect();
          const targetTop =
            viewport.scrollTop +
            (elRect.top - viewportRect.top) -
            Math.max(0, (viewportRect.height - elRect.height) / 2);
          viewport.scrollTo({
            top: Math.max(0, targetTop),
            behavior: "smooth",
          });
        }
        settleTimer = window.setTimeout(() => {
          pendingLocateScrollRef.current = false;
        }, 450);
      } else if (attempts < 12) {
        attempts += 1;
        timer = window.setTimeout(tryScroll, 80);
      } else {
        pendingLocateScrollRef.current = false;
      }
    };
    if (scrolledHighlightIdRef.current !== highlightMsgId) {
      timer = window.setTimeout(tryScroll, 80);
    } else if (pendingLocateScrollRef.current) {
      settleTimer = window.setTimeout(() => {
        pendingLocateScrollRef.current = false;
      }, 450);
    }
    const clear = window.setTimeout(() => setHighlightMsgId(null), 3600);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      if (settleTimer !== undefined) window.clearTimeout(settleTimer);
      window.clearTimeout(clear);
    };
  }, [
    highlightMsgId,
    messages,
    locateNonce,
    elementIdPrefix,
    pendingLocateScrollRef,
    scrolledHighlightIdRef,
    setHighlightMsgId,
  ]);

  const captureCurrentAnchor = useCallback(
    (current: ChatMessage[], keptIds?: Set<string>) =>
      captureMessageScrollAnchor(msgViewportElRef.current, current, keptIds, elementIdPrefix),
    [elementIdPrefix]
  );

  return {
    msgTopSentinelRef,
    msgBottomSentinelRef,
    captureCurrentAnchor,
  };
}
