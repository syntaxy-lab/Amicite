import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  SessionSortOrder,
  SessionTypeFilter,
} from "@/components/chat/chatTypes";
import { api } from "@/lib/api";
import type { ChatSubTab } from "@/lib/router";
import { useDownwardScrollLoad } from "@/lib/useDownwardScrollLoad";
import { filterChatSessions, isOfficialSession } from "@/lib/utils";
import type { ChatSession } from "@/types/amicite";

interface UseChatSessionsOptions {
  accountWxid: string;
  initialBackupSessionsCount?: number;
  initialSessionWxid?: string;
  isActivePage: boolean;
  tab: ChatSubTab;
  onSessionChange?: (sessionWxid?: string) => void;
}

export function useChatSessions({
  accountWxid,
  initialBackupSessionsCount = 0,
  initialSessionWxid,
  isActivePage,
  tab,
  onSessionChange,
}: UseChatSessionsOptions) {
  const [allSessions, setAllSessions] = useState<ChatSession[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState<number>(initialBackupSessionsCount);
  const [sessionSearch, setSessionSearch] = useState("");
  const [sessionType, setSessionType] = useState<SessionTypeFilter>("all");
  const [sessionSort, setSessionSort] = useState<SessionSortOrder>("recent");
  const [activeSess, setActiveSess] = useState<ChatSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessionRenderLimit, setSessionRenderLimit] = useState(40);
  const [sessionsViewportEl, setSessionsViewportEl] = useState<HTMLDivElement | null>(null);
  const [sessionsSentinelEl, setSessionsSentinelEl] = useState<HTMLDivElement | null>(null);

  const sessReqSeqRef = useRef(0);
  const activeSessRef = useRef<ChatSession | null>(null);
  activeSessRef.current = activeSess;
  const activeSessWxid = activeSess?.wxid ?? "";
  const activeSessWxidRef = useRef(activeSessWxid);
  activeSessWxidRef.current = activeSessWxid;

  const isActivePageRef = useRef(isActivePage);
  isActivePageRef.current = isActivePage;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const initialSessionWxidRef = useRef(initialSessionWxid);
  initialSessionWxidRef.current = initialSessionWxid;
  const onSessionChangeRef = useRef(onSessionChange);
  onSessionChangeRef.current = onSessionChange;

  const resolveActiveSession = useCallback((list: ChatSession[]) => {
    const prev = activeSessRef.current;
    const targetUrlSess = initialSessionWxidRef.current;
    let nextSess: ChatSession | null = null;
    if (prev) {
      nextSess = list.find((s) => s.wxid === prev.wxid) ?? null;
    }
    if (!nextSess && targetUrlSess) {
      nextSess = list.find((s) => s.wxid === targetUrlSess) ?? null;
      if (nextSess && isOfficialSession(nextSess)) {
        setSessionType("official");
      }
    }
    if (!nextSess && list.length > 0) {
      nextSess = list.find((s) => !isOfficialSession(s)) ?? list[0] ?? null;
    }
    setActiveSess((cur) =>
      cur &&
      nextSess &&
      cur.wxid === nextSess.wxid &&
      cur.total === nextSess.total &&
      cur.end_time === nextSess.end_time &&
      cur.isgroup === nextSess.isgroup &&
      cur.contact_type === nextSess.contact_type
        ? cur
        : nextSess
    );
    if (
      isActivePageRef.current &&
      tabRef.current === "messages" &&
      nextSess?.wxid !== targetUrlSess
    ) {
      onSessionChangeRef.current?.(nextSess?.wxid);
    }
  }, []);

  const loadSessions = useCallback(async () => {
    const seq = ++sessReqSeqRef.current;
    setLoading(true);
    try {
      const firstRes = await api.getSessList(accountWxid, 1, 60, {
        sort: sessionSort,
      });
      if (sessReqSeqRef.current !== seq) return;
      const firstList = firstRes.sess ?? [];
      setSessionsTotal(firstRes.total ?? firstList.length);
      setAllSessions(firstList);
      setSessionsLoaded(true);

      const targetUrlSess = initialSessionWxidRef.current;
      const needFullForUrl =
        Boolean(targetUrlSess) &&
        !activeSessRef.current &&
        !firstList.some((s) => s.wxid === targetUrlSess) &&
        (firstRes.total ?? firstList.length) > firstList.length;

      if (!needFullForUrl) {
        resolveActiveSession(firstList);
      }

      if ((firstRes.total ?? firstList.length) > firstList.length) {
        const pageSize = 500;
        const maxPages = 20;
        const fetchFull = async () => {
          try {
            const byWxid = new Map<string, ChatSession>();
            let reportedTotal = firstRes.total ?? firstList.length;
            for (let page = 1; page <= maxPages; page += 1) {
              const pageRes = await api.getSessList(accountWxid, page, pageSize, {
                sort: sessionSort,
              });
              if (sessReqSeqRef.current !== seq) return;
              const batch = pageRes.sess ?? [];
              reportedTotal = Math.max(reportedTotal, pageRes.total ?? 0);
              for (const item of batch) {
                byWxid.set(item.wxid, item);
              }
              if (batch.length < pageSize || byWxid.size >= reportedTotal) break;
            }
            const fullList = [...byWxid.values()];
            setSessionsTotal(Math.max(reportedTotal, fullList.length));
            setAllSessions(fullList);
            resolveActiveSession(fullList);
          } catch {
            // ignore deferred full-list errors
          }
        };
        if (needFullForUrl) {
          await fetchFull();
        } else {
          window.setTimeout(() => {
            if (sessReqSeqRef.current === seq) {
              void fetchFull();
            }
          }, 900);
        }
      }
    } catch {
      if (sessReqSeqRef.current === seq) {
        setSessionsLoaded(true);
        toast.error("加载会话列表失败");
      }
    } finally {
      if (sessReqSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [accountWxid, sessionSort, resolveActiveSession]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  const filteredSessions = useMemo(
    () =>
      filterChatSessions(allSessions, sessionType, sessionSearch, {
        matchDisplayContent: true,
      }),
    [allSessions, sessionType, sessionSearch]
  );

  useEffect(() => {
    setSessionRenderLimit(40);
  }, [sessionSearch, sessionType, sessionSort]);

  const visibleSessions = useMemo(
    () => filteredSessions.slice(0, sessionRenderLimit),
    [filteredSessions, sessionRenderLimit]
  );

  const loadMoreSessions = useCallback(() => {
    setSessionRenderLimit((prev) => Math.min(filteredSessions.length, prev + 60));
  }, [filteredSessions.length]);

  useDownwardScrollLoad({
    viewportEl: sessionsViewportEl,
    sentinelEl: sessionsSentinelEl,
    enabled: tab === "messages" && sessionRenderLimit < filteredSessions.length,
    thresholdPx: 240,
    recheckKey: visibleSessions.length,
    onLoadMore: loadMoreSessions,
  });

  const totalBackedMessages = useMemo(
    () => allSessions.reduce((sum, s) => sum + (s.total ?? 0), 0),
    [allSessions]
  );

  const updateSessionMemberCount = useCallback((sessWxid: string, nextMemberCount: number) => {
    setActiveSess((prev) =>
      prev && prev.wxid === sessWxid && nextMemberCount > (prev.member_count ?? 0)
        ? { ...prev, member_count: nextMemberCount }
        : prev
    );
    setAllSessions((prev) =>
      prev.map((s) =>
        s.wxid === sessWxid && nextMemberCount > (s.member_count ?? 0)
          ? { ...s, member_count: nextMemberCount }
          : s
      )
    );
  }, []);

  return {
    allSessions,
    setAllSessions,
    sessionsTotal,
    sessionSearch,
    setSessionSearch,
    sessionType,
    setSessionType,
    sessionSort,
    setSessionSort,
    activeSess,
    setActiveSess,
    activeSessWxid,
    activeSessWxidRef,
    loading,
    sessionsLoaded,
    filteredSessions,
    visibleSessions,
    hasMoreSessions: sessionRenderLimit < filteredSessions.length,
    loadMoreSessions,
    totalBackedMessages,
    loadSessions,
    updateSessionMemberCount,
    setSessionsViewportEl,
    setSessionsSentinelEl,
  };
}
