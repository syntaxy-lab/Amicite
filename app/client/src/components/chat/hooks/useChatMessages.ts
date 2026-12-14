import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { MSG_PAGE_SIZE } from "@/components/chat/chatTypes";
import {
  captureMessageScrollAnchor,
  useBidirectionalTimelineScroll,
  type ScrollAnchor,
} from "@/components/chat/hooks/useBidirectionalTimeline";
import { api } from "@/lib/api";
import { isSingleDateFilter, type CalendarDateFilter } from "@/lib/calendar";
import type { ChatSubTab } from "@/lib/router";
import { mergeUniqueByKey } from "@/lib/utils";
import type {
  ChatMessage,
  GroupMemberItem,
  SessionDateCount,
} from "@/types/amicite";

const MAX_DOM_WINDOW_MESSAGES = 250;
const MSG_AUTO_LOAD_ERROR_COOLDOWN_MS = 2500;

interface UseChatMessagesOptions {
  accountWxid: string;
  activeSessWxid: string;
  tab: ChatSubTab;
  isActivePage: boolean;
  shouldIncludeMembers: (forceDates: boolean) => boolean;
  onGroupMembersLoaded: (sessWxid: string, members: GroupMemberItem[]) => void;
  onSessionMemberCountUpdated: (sessWxid: string, count: number) => void;
}

export function useChatMessages({
  accountWxid,
  activeSessWxid,
  tab,
  isActivePage,
  shouldIncludeMembers,
  onGroupMembersLoaded,
  onSessionMemberCountUpdated,
}: UseChatMessagesOptions) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [msgStartPage, setMsgStartPage] = useState(1);
  const [msgEndPage, setMsgEndPage] = useState(1);
  const [msgTotal, setMsgTotal] = useState(0);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingPrevMsgs, setLoadingPrevMsgs] = useState(false);
  const [loadingMoreMsgs, setLoadingMoreMsgs] = useState(false);
  const [typeCounts, setTypeCounts] = useState<Record<string, number>>({});
  const [msgCategory, setMsgCategory] = useState("all");
  const [inChatSearchOpen, setInChatSearchOpen] = useState(false);
  const [inChatQuery, setInChatQuery] = useState("");
  const [senderFilter, setSenderFilter] = useState<string>("");
  const [dateRange, setDateRange] = useState<CalendarDateFilter | null>(null);
  const [msgOrder, setMsgOrder] = useState<"asc" | "desc">("asc");
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);
  const [locateNonce, setLocateNonce] = useState(0);
  const [sessionDates, setSessionDates] = useState<SessionDateCount[]>([]);
  const [msgViewportEl, setMsgViewportEl] = useState<HTMLDivElement | null>(null);

  const shouldIncludeMembersRef = useRef(shouldIncludeMembers);
  shouldIncludeMembersRef.current = shouldIncludeMembers;
  const onGroupMembersLoadedRef = useRef(onGroupMembersLoaded);
  onGroupMembersLoadedRef.current = onGroupMembersLoaded;
  const onSessionMemberCountUpdatedRef = useRef(onSessionMemberCountUpdated);
  onSessionMemberCountUpdatedRef.current = onSessionMemberCountUpdated;

  const pendingLocateRef = useRef<{ sessWxid: string; msgId: string } | null>(null);
  const msgReqSeqRef = useRef(0);
  const prevActiveSessWxidRef = useRef<string>("");
  const msgViewportElRef = useRef<HTMLDivElement | null>(null);
  msgViewportElRef.current = msgViewportEl;
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  const msgStartPageRef = useRef(1);
  msgStartPageRef.current = msgStartPage;
  const msgEndPageRef = useRef(1);
  msgEndPageRef.current = msgEndPage;
  const msgTotalRef = useRef(0);
  msgTotalRef.current = msgTotal;
  const loadingMessagesRef = useRef(false);
  const loadingPrevMsgsRef = useRef(false);
  const loadingMoreMsgsRef = useRef(false);
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const pendingResetScrollTopRef = useRef(false);
  const pendingResetScrollBottomRef = useRef(false);
  const pinBottomCleanupRef = useRef<(() => void) | null>(null);
  const pendingLocateScrollRef = useRef(false);
  const scrolledHighlightIdRef = useRef<string | null>(null);
  const autoLoadCooldownUntilRef = useRef(0);
  const loadedDatesSessRef = useRef("");

  const isTimelineBusy = useCallback(
    () =>
      loadingMessagesRef.current ||
      loadingPrevMsgsRef.current ||
      loadingMoreMsgsRef.current,
    []
  );

  const invalidateDatesCache = useCallback(() => {
    loadedDatesSessRef.current = "";
  }, []);

  const resetMessageFilters = useCallback((closeSearch = false) => {
    setMsgCategory("all");
    setInChatQuery("");
    if (closeSearch) setInChatSearchOpen(false);
    setSenderFilter("");
    setDateRange(null);
  }, []);

  const loadMessages = useCallback(
    async (
      page = 1,
      mode: "replace" | "append" | "prepend" = "replace",
      locateId?: string,
      tail = false,
      cursorOpts?: { time: number; rowid: number; direction: "before" | "after" },
      forceDates = false
    ) => {
      if (!activeSessWxid) {
        messagesRef.current = [];
        msgStartPageRef.current = 1;
        msgEndPageRef.current = 1;
        msgTotalRef.current = 0;
        loadedDatesSessRef.current = "";
        loadingMessagesRef.current = false;
        loadingPrevMsgsRef.current = false;
        loadingMoreMsgsRef.current = false;
        scrollAnchorRef.current = null;
        pendingResetScrollTopRef.current = false;
        pendingResetScrollBottomRef.current = false;
        pendingLocateScrollRef.current = false;
        setMessages([]);
        setSessionDates([]);
        setMsgTotal(0);
        setMsgStartPage(1);
        setMsgEndPage(1);
        setTypeCounts({});
        setLoadingMessages(false);
        setLoadingPrevMsgs(false);
        setLoadingMoreMsgs(false);
        return;
      }
      if ((mode === "append" || mode === "prepend") && isTimelineBusy()) {
        return;
      }

      const seq = mode === "replace" ? ++msgReqSeqRef.current : msgReqSeqRef.current;
      const includeList: Array<"dates" | "members"> = [];
      if (mode === "replace") {
        if (forceDates || loadedDatesSessRef.current !== activeSessWxid) {
          includeList.push("dates");
        }
        if (shouldIncludeMembersRef.current(forceDates)) {
          includeList.push("members");
        }
        pinBottomCleanupRef.current?.();
        pinBottomCleanupRef.current = null;
        loadingMessagesRef.current = true;
        loadingPrevMsgsRef.current = false;
        loadingMoreMsgsRef.current = false;
        pendingLocateScrollRef.current = Boolean(locateId);
        autoLoadCooldownUntilRef.current = 0;
        setLoadingMessages(true);
        setLoadingPrevMsgs(false);
        setLoadingMoreMsgs(false);
      }
      if (mode === "append") {
        loadingMoreMsgsRef.current = true;
        setLoadingMoreMsgs(true);
      }
      if (mode === "prepend") {
        loadingPrevMsgsRef.current = true;
        setLoadingPrevMsgs(true);
      }
      try {
        const res = await api.getSessChat(accountWxid, activeSessWxid, page, MSG_PAGE_SIZE, {
          category: msgCategory === "all" ? undefined : msgCategory,
          q: inChatQuery.trim() || undefined,
          sender: senderFilter || undefined,
          date: dateRange && isSingleDateFilter(dateRange) ? dateRange.start : undefined,
          dateStart: dateRange && !isSingleDateFilter(dateRange) ? dateRange.start : undefined,
          dateEnd: dateRange && !isSingleDateFilter(dateRange) ? dateRange.end : undefined,
          order: msgOrder,
          locateId,
          tail: mode === "replace" && !locateId ? tail : undefined,
          cursorTime: cursorOpts?.time,
          cursorRowid: cursorOpts?.rowid,
          direction: cursorOpts?.direction,
          include: includeList.length > 0 ? includeList : undefined,
        });
        if (msgReqSeqRef.current !== seq) return;
        const nextList = res.chats ?? [];
        const resolvedPage = res.page ?? page;
        const startPage = res.start_page ?? resolvedPage;
        const endPage = res.end_page ?? resolvedPage;

        if (res.dates) {
          loadedDatesSessRef.current = activeSessWxid;
          setSessionDates(res.dates);
        }
        if (res.members) {
          onGroupMembersLoadedRef.current(activeSessWxid, res.members);
        }

        const finalTotal = res.total ?? nextList.length;
        msgTotalRef.current = finalTotal;
        setMsgTotal(finalTotal);
        setTypeCounts(res.type_counts ?? {});
        if (typeof res.member_count === "number" && res.member_count > 0) {
          onSessionMemberCountUpdatedRef.current(activeSessWxid, res.member_count);
        }

        if (mode === "append") {
          const prev = messagesRef.current;
          const merged = mergeUniqueByKey(prev, nextList, (m) => String(m.id));
          const trimmedPages =
            merged.length > MAX_DOM_WINDOW_MESSAGES
              ? Math.floor((merged.length - MAX_DOM_WINDOW_MESSAGES) / MSG_PAGE_SIZE)
              : 0;
          const trimCount = trimmedPages * MSG_PAGE_SIZE;
          const nextMessages = trimCount > 0 ? merged.slice(trimCount) : merged;
          const nextStartPage = msgStartPageRef.current + trimmedPages;
          const nextEndPage =
            nextList.length === 0 || (cursorOpts && nextList.length < MSG_PAGE_SIZE)
              ? Math.max(resolvedPage, Math.ceil(finalTotal / MSG_PAGE_SIZE))
              : resolvedPage;

          if (trimCount > 0) {
            scrollAnchorRef.current = captureMessageScrollAnchor(
              msgViewportElRef.current,
              prev,
              new Set(nextMessages.map((m) => String(m.id)))
            );
          }

          msgStartPageRef.current = nextStartPage;
          msgEndPageRef.current = nextEndPage;
          messagesRef.current = nextMessages;
          setMsgStartPage(nextStartPage);
          setMsgEndPage(nextEndPage);
          setMessages(nextMessages);
        } else if (mode === "prepend") {
          const prev = messagesRef.current;
          const seen = new Set(prev.map((m) => String(m.id)));
          const prefix = nextList.filter((item) => !seen.has(String(item.id)));
          const merged = [...prefix, ...prev];
          const trimmedPages =
            merged.length > MAX_DOM_WINDOW_MESSAGES
              ? Math.floor((merged.length - MAX_DOM_WINDOW_MESSAGES) / MSG_PAGE_SIZE)
              : 0;
          const trimCount = trimmedPages * MSG_PAGE_SIZE;
          const nextMessages =
            trimCount > 0 ? merged.slice(0, merged.length - trimCount) : merged;
          const nextStartPage =
            nextList.length === 0 || (cursorOpts && nextList.length < MSG_PAGE_SIZE)
              ? 1
              : resolvedPage;
          const nextEndPage = Math.max(nextStartPage, msgEndPageRef.current - trimmedPages);

          if (prefix.length > 0) {
            scrollAnchorRef.current = captureMessageScrollAnchor(
              msgViewportElRef.current,
              prev,
              new Set(nextMessages.map((m) => String(m.id)))
            );
          }

          msgStartPageRef.current = nextStartPage;
          msgEndPageRef.current = nextEndPage;
          messagesRef.current = nextMessages;
          setMsgStartPage(nextStartPage);
          setMsgEndPage(nextEndPage);
          setMessages(nextMessages);
        } else {
          scrollAnchorRef.current = null;
          pendingResetScrollBottomRef.current = !locateId && tail;
          pendingResetScrollTopRef.current = !locateId && !tail;
          msgStartPageRef.current = startPage;
          msgEndPageRef.current = endPage;
          messagesRef.current = nextList;
          setMsgStartPage(startPage);
          setMsgEndPage(endPage);
          setMessages(nextList);
          if (locateId) {
            if (res.located || nextList.some((m) => String(m.id) === locateId)) {
              scrolledHighlightIdRef.current = null;
              setHighlightMsgId(locateId);
            } else {
              pendingLocateScrollRef.current = false;
              toast.info("未在当前归档中找到该消息");
            }
          }
        }
      } catch {
        if (msgReqSeqRef.current === seq) {
          if (mode === "replace") {
            pendingLocateScrollRef.current = false;
          } else {
            autoLoadCooldownUntilRef.current = Date.now() + MSG_AUTO_LOAD_ERROR_COOLDOWN_MS;
          }
          toast.error("加载消息记录失败");
        }
      } finally {
        if (msgReqSeqRef.current === seq) {
          if (mode === "replace") {
            loadingMessagesRef.current = false;
            setLoadingMessages(false);
          }
          if (mode === "append") {
            loadingMoreMsgsRef.current = false;
            setLoadingMoreMsgs(false);
          }
          if (mode === "prepend") {
            loadingPrevMsgsRef.current = false;
            setLoadingPrevMsgs(false);
          }
        }
      }
    },
    [
      accountWxid,
      activeSessWxid,
      msgCategory,
      inChatQuery,
      senderFilter,
      dateRange,
      msgOrder,
      isTimelineBusy,
    ]
  );

  useEffect(() => {
    if (prevActiveSessWxidRef.current !== activeSessWxid) {
      prevActiveSessWxidRef.current = activeSessWxid;
      setMessages([]);
      setMsgTotal(0);
      setTypeCounts({});
    }
    const pending = pendingLocateRef.current;
    if (pending && pending.sessWxid === activeSessWxid) {
      pendingLocateRef.current = null;
      void loadMessages(1, "replace", pending.msgId);
    } else {
      const hasDateFilter = Boolean(dateRange?.start || dateRange?.end);
      void loadMessages(1, "replace", undefined, msgOrder === "asc" && !hasDateFilter);
    }
  }, [activeSessWxid, loadMessages, locateNonce, msgOrder, dateRange]);

  const msgTotalPages = Math.max(1, Math.ceil(msgTotal / MSG_PAGE_SIZE));
  const hasPrevMsgs = msgStartPage > 1;
  const hasMoreMsgs = messages.length > 0 && msgEndPage < msgTotalPages;

  const triggerLoadPrev = useCallback(() => {
    if (
      isTimelineBusy() ||
      pendingLocateScrollRef.current ||
      Date.now() < autoLoadCooldownUntilRef.current
    ) {
      return;
    }
    const startPage = msgStartPageRef.current;
    if (startPage <= 1) return;
    const firstMsg = messagesRef.current[0];
    const cursorOpts =
      firstMsg && typeof firstMsg.rowid === "number"
        ? {
            time: firstMsg.create_time,
            rowid: firstMsg.rowid,
            direction: (msgOrder === "desc" ? "after" : "before") as "before" | "after",
          }
        : undefined;
    void loadMessages(startPage - 1, "prepend", undefined, false, cursorOpts);
  }, [isTimelineBusy, loadMessages, msgOrder]);

  const triggerLoadMore = useCallback(() => {
    if (
      isTimelineBusy() ||
      pendingLocateScrollRef.current ||
      Date.now() < autoLoadCooldownUntilRef.current
    ) {
      return;
    }
    const totalPages = Math.max(1, Math.ceil(msgTotalRef.current / MSG_PAGE_SIZE));
    const endPage = msgEndPageRef.current;
    if (messagesRef.current.length === 0 || endPage >= totalPages) return;
    const lastMsg = messagesRef.current[messagesRef.current.length - 1];
    const cursorOpts =
      lastMsg && typeof lastMsg.rowid === "number"
        ? {
            time: lastMsg.create_time,
            rowid: lastMsg.rowid,
            direction: (msgOrder === "desc" ? "before" : "after") as "before" | "after",
          }
        : undefined;
    void loadMessages(endPage + 1, "append", undefined, false, cursorOpts);
  }, [isTimelineBusy, loadMessages, msgOrder]);

  const { msgTopSentinelRef, msgBottomSentinelRef } = useBidirectionalTimelineScroll({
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
  });

  const scheduleLocateMessage = useCallback(
    (sessWxid: string, msgId: string) => {
      pendingLocateRef.current = { sessWxid, msgId };
      resetMessageFilters(true);
      setLocateNonce((n) => n + 1);
    },
    [resetMessageFilters]
  );

  return {
    messages,
    setMessages,
    messagesRef,
    msgStartPage,
    msgEndPage,
    msgTotal,
    loadingMessages,
    loadingPrevMsgs,
    loadingMoreMsgs,
    hasPrevMsgs,
    hasMoreMsgs,
    typeCounts,
    setTypeCounts,
    msgCategory,
    setMsgCategory,
    inChatSearchOpen,
    setInChatSearchOpen,
    inChatQuery,
    setInChatQuery,
    senderFilter,
    setSenderFilter,
    dateRange,
    setDateRange,
    msgOrder,
    setMsgOrder,
    highlightMsgId,
    sessionDates,
    setMsgViewportEl,
    msgTopSentinelRef,
    msgBottomSentinelRef,
    invalidateDatesCache,
    resetMessageFilters,
    scheduleLocateMessage,
    loadMessages,
    triggerLoadPrev,
    triggerLoadMore,
  };
}
