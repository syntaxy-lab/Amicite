import { useCallback, useEffect, useRef, useState } from "react";
import type {
  InspectorMediaCategory,
  InspectorTab,
} from "@/components/chat/chatTypes";
import { api } from "@/lib/api";
import type { ChatSubTab } from "@/lib/router";
import { useDownwardScrollLoad } from "@/lib/useDownwardScrollLoad";
import { isGroupSession, mergeUniqueByKey } from "@/lib/utils";
import type {
  ChatMessage,
  ChatSession,
  GroupMemberItem,
} from "@/types/amicite";

const INSPECTOR_MEDIA_PAGE_SIZE = 60;

interface UseSessionInspectorOptions {
  accountWxid: string;
  activeSess: ChatSession | null;
  activeSessWxid: string;
  tab: ChatSubTab;
  isActivePage: boolean;
}

export function useSessionInspector({
  accountWxid,
  activeSess,
  activeSessWxid,
  tab,
  isActivePage,
}: UseSessionInspectorOptions) {
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [groupMembers, setGroupMembers] = useState<GroupMemberItem[]>([]);
  const [memberRenderLimit, setMemberRenderLimit] = useState(60);
  const [desktopInspectorViewportEl, setDesktopInspectorViewportEl] =
    useState<HTMLDivElement | null>(null);
  const [mobileInspectorViewportEl, setMobileInspectorViewportEl] =
    useState<HTMLDivElement | null>(null);
  const [inspectorSentinelEl, setInspectorSentinelEl] = useState<HTMLDivElement | null>(null);
  const [sessionMediaItems, setSessionMediaItems] = useState<ChatMessage[]>([]);
  const [mediaCategory, setMediaCategory] = useState<InspectorMediaCategory>("all");
  const [mediaCounts, setMediaCounts] = useState<Record<string, number>>({});
  const [mediaPage, setMediaPage] = useState(1);
  const [mediaTotal, setMediaTotal] = useState(0);
  const [loadingMoreMedia, setLoadingMoreMedia] = useState(false);
  const [loadingInspector, setLoadingInspector] = useState(false);

  const inspectorReqSeqRef = useRef(0);
  const loadedMembersSessRef = useRef("");
  const loadedMediaSessRef = useRef("");
  const activeSessIsGroup = Boolean(activeSess && isGroupSession(activeSess));

  useEffect(() => {
    if (activeSess && !activeSessIsGroup && inspectorTab === "members") {
      setInspectorTab("overview");
    }
  }, [activeSess, activeSessIsGroup, inspectorTab]);

  useEffect(() => {
    if (!isActivePage) {
      setMobileInspectorOpen(false);
    }
  }, [isActivePage]);

  useEffect(() => {
    if (!activeSess || tab !== "messages") {
      setMobileInspectorOpen(false);
    }
  }, [activeSess, tab]);

  useEffect(() => {
    if (!mobileInspectorOpen || typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 1280px)");
    const closeIfDesktop = () => {
      if (mq.matches) setMobileInspectorOpen(false);
    };
    closeIfDesktop();
    mq.addEventListener("change", closeIfDesktop);
    return () => mq.removeEventListener("change", closeIfDesktop);
  }, [mobileInspectorOpen]);

  const acceptGroupMembersFromTimeline = useCallback(
    (sessWxid: string, members: GroupMemberItem[]) => {
      loadedMembersSessRef.current = sessWxid;
      setGroupMembers(members);
    },
    []
  );

  const invalidateInspectorCaches = useCallback(() => {
    loadedMembersSessRef.current = "";
    loadedMediaSessRef.current = "";
  }, []);

  const loadSessionInspectorData = useCallback(
    async (forceReset = false) => {
      const seq = ++inspectorReqSeqRef.current;
      if (!activeSessWxid) {
        loadedMembersSessRef.current = "";
        loadedMediaSessRef.current = "";
        setGroupMembers([]);
        setMemberRenderLimit(60);
        setSessionMediaItems([]);
        setMediaCounts({});
        setMediaPage(1);
        setMediaTotal(0);
        setLoadingInspector(false);
        return;
      }

      const prevMediaSess = loadedMediaSessRef.current.split(":")[0] ?? "";
      const switchedSession =
        forceReset ||
        (loadedMembersSessRef.current !== activeSessWxid &&
          prevMediaSess !== activeSessWxid);

      if (switchedSession) {
        loadedMembersSessRef.current = "";
        loadedMediaSessRef.current = "";
        setGroupMembers([]);
        setMemberRenderLimit(60);
        setSessionMediaItems([]);
        setMediaCounts({});
        setMediaPage(1);
        setMediaTotal(0);
        setLoadingMoreMedia(false);
      }

      const drawerVisible = inspectorOpen || mobileInspectorOpen;
      if (!drawerVisible) {
        setLoadingInspector(false);
        return;
      }

      const mediaKey = `${activeSessWxid}:${mediaCategory}`;
      const needMembers =
        inspectorTab === "members" &&
        activeSessIsGroup &&
        loadedMembersSessRef.current !== activeSessWxid;
      const needMedia =
        inspectorTab === "media" && loadedMediaSessRef.current !== mediaKey;

      if (!needMembers && !needMedia) {
        setLoadingInspector(false);
        return;
      }

      if (needMedia && !switchedSession) {
        setSessionMediaItems([]);
        setMediaPage(1);
        setMediaTotal(0);
        setLoadingMoreMedia(false);
      }

      setLoadingInspector(true);
      try {
        const [membersRes, mediaRes] = await Promise.all([
          needMembers
            ? api.getSessChat(accountWxid, activeSessWxid, 1, 0, { include: ["members"] })
            : Promise.resolve(null),
          needMedia
            ? api.getMediaGallery(accountWxid, {
                sess: activeSessWxid,
                category: mediaCategory,
                page: 1,
                size: INSPECTOR_MEDIA_PAGE_SIZE,
              })
            : Promise.resolve(null),
        ]);
        if (inspectorReqSeqRef.current !== seq) return;
        if (membersRes) {
          loadedMembersSessRef.current = activeSessWxid;
          setGroupMembers(membersRes.members ?? []);
        }
        if (mediaRes) {
          loadedMediaSessRef.current = mediaKey;
          setSessionMediaItems(mediaRes.items ?? []);
          setMediaTotal(mediaRes.total ?? (mediaRes.items?.length ?? 0));
          setMediaCounts(mediaRes.counts ?? {});
        }
      } catch {
        // ignore
      } finally {
        if (inspectorReqSeqRef.current === seq) {
          setLoadingInspector(false);
        }
      }
    },
    [
      accountWxid,
      activeSessWxid,
      activeSessIsGroup,
      inspectorOpen,
      mobileInspectorOpen,
      inspectorTab,
      mediaCategory,
    ]
  );

  useEffect(() => {
    void loadSessionInspectorData();
  }, [loadSessionInspectorData]);

  const loadMoreInspectorMedia = useCallback(async () => {
    if (
      !activeSessWxid ||
      loadingInspector ||
      loadingMoreMedia ||
      sessionMediaItems.length >= mediaTotal
    ) {
      return;
    }
    const seq = inspectorReqSeqRef.current;
    const nextPage = mediaPage + 1;
    setLoadingMoreMedia(true);
    try {
      const res = await api.getMediaGallery(accountWxid, {
        sess: activeSessWxid,
        category: mediaCategory,
        page: nextPage,
        size: INSPECTOR_MEDIA_PAGE_SIZE,
      });
      if (inspectorReqSeqRef.current !== seq) return;
      const more = res.items ?? [];
      setSessionMediaItems((prev) => mergeUniqueByKey(prev, more, (m) => String(m.id)));
      setMediaTotal(res.total ?? mediaTotal);
      setMediaPage(nextPage);
    } catch {
      // ignore
    } finally {
      if (inspectorReqSeqRef.current === seq) {
        setLoadingMoreMedia(false);
      }
    }
  }, [
    accountWxid,
    activeSessWxid,
    mediaCategory,
    loadingInspector,
    loadingMoreMedia,
    sessionMediaItems.length,
    mediaTotal,
    mediaPage,
  ]);

  const handleInspectorLoadMore = useCallback(() => {
    if (inspectorTab === "media") {
      void loadMoreInspectorMedia();
    } else if (inspectorTab === "members" && memberRenderLimit < groupMembers.length) {
      setMemberRenderLimit((prev) => Math.min(groupMembers.length, prev + 60));
    }
  }, [
    inspectorTab,
    loadMoreInspectorMedia,
    memberRenderLimit,
    groupMembers.length,
  ]);

  const inspectorHasMore =
    inspectorTab === "media"
      ? sessionMediaItems.length < mediaTotal
      : inspectorTab === "members"
      ? memberRenderLimit < groupMembers.length
      : false;

  useDownwardScrollLoad({
    viewportEl: mobileInspectorOpen
      ? mobileInspectorViewportEl
      : desktopInspectorViewportEl,
    sentinelEl: inspectorSentinelEl,
    enabled:
      tab === "messages" &&
      Boolean(activeSessWxid) &&
      (mobileInspectorOpen || inspectorOpen) &&
      inspectorHasMore,
    thresholdPx: 200,
    recheckKey: `${inspectorTab}:${mediaCategory}:${sessionMediaItems.length}:${memberRenderLimit}:${loadingMoreMedia}`,
    onLoadMore: handleInspectorLoadMore,
  });

  const shouldPrefetchMembersWithMessages = useCallback(
    (forceDates: boolean) =>
      (inspectorOpen || mobileInspectorOpen) &&
      inspectorTab === "members" &&
      activeSessIsGroup &&
      (forceDates || loadedMembersSessRef.current !== activeSessWxid),
    [
      inspectorOpen,
      mobileInspectorOpen,
      inspectorTab,
      activeSessIsGroup,
      activeSessWxid,
    ]
  );

  return {
    inspectorOpen,
    setInspectorOpen,
    mobileInspectorOpen,
    setMobileInspectorOpen,
    inspectorTab,
    setInspectorTab,
    groupMembers,
    memberRenderLimit,
    sessionMediaItems,
    setSessionMediaItems,
    mediaCategory,
    setMediaCategory,
    mediaCounts,
    loadingMoreMedia,
    loadingInspector,
    inspectorHasMore,
    setDesktopInspectorViewportEl,
    setMobileInspectorViewportEl,
    setInspectorSentinelEl,
    acceptGroupMembersFromTimeline,
    invalidateInspectorCaches,
    shouldPrefetchMembersWithMessages,
    loadSessionInspectorData,
    handleInspectorLoadMore,
  };
}
