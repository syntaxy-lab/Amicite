import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { SessionChatDialogTarget } from "@/components/analytics/SessionChatDialog";
import {
  MSG_PAGE_SIZE,
  type DeleteConfirmTarget,
} from "@/components/chat/chatTypes";
import type { useChatMessages } from "@/components/chat/hooks/useChatMessages";
import type { useChatSessions } from "@/components/chat/hooks/useChatSessions";
import type { useSelection } from "@/components/chat/hooks/useSelection";
import type { useSessionInspector } from "@/components/chat/hooks/useSessionInspector";
import { api } from "@/lib/api";
import type { CalendarDateFilter } from "@/lib/calendar";
import { isVisualMediaMsgType } from "@/lib/constants";
import type { ChatSubTab } from "@/lib/router";
import { isGroupSession, isOfficialSession } from "@/lib/utils";
import { stopVoicePlayback } from "@/lib/voicePlayer";
import type { ChatMessage } from "@/types/amicite";

interface UseChatWorkbenchDialogsOptions {
  accountWxid: string;
  isActivePage: boolean;
  sessions: ReturnType<typeof useChatSessions>;
  timeline: ReturnType<typeof useChatMessages>;
  inspector: ReturnType<typeof useSessionInspector>;
  selection: ReturnType<typeof useSelection>;
  updateTab: (next: ChatSubTab) => void;
  onSessionChange?: (sessionWxid?: string) => void;
  onDataChanged?: () => Promise<void> | void;
  bumpLocalRefresh: () => void;
}

export function useChatWorkbenchDialogs({
  accountWxid,
  isActivePage,
  sessions,
  timeline,
  inspector,
  selection,
  updateTab,
  onSessionChange,
  onDataChanged,
  bumpLocalRefresh,
}: UseChatWorkbenchDialogsOptions) {
  const onSessionChangeRef = useRef(onSessionChange);
  onSessionChangeRef.current = onSessionChange;

  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [globalSearchInitQuery, setGlobalSearchInitQuery] = useState("");
  const [globalSearchInitDateRange, setGlobalSearchInitDateRange] =
    useState<CalendarDateFilter | null>(null);
  const [globalSearchHideDatePicker, setGlobalSearchHideDatePicker] = useState(false);
  const [globalSearchFromAnalytics, setGlobalSearchFromAnalytics] = useState(false);
  const [analyticsSessionDialog, setAnalyticsSessionDialog] = useState<{
    open: boolean;
    session: SessionChatDialogTarget | null;
    dateRange: CalendarDateFilter | null;
    locateMsgId: string | null;
  }>({ open: false, session: null, dateRange: null, locateMsgId: null });
  const [starSyncState, setStarSyncState] = useState<{
    sessWxid: string;
    msgId: string;
    starred: boolean;
    seq: number;
  } | null>(null);
  const [deleteSyncState, setDeleteSyncState] = useState<{
    sessWxid: string;
    msgId: string;
    seq: number;
  } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportInitSessions, setExportInitSessions] = useState<string[] | undefined>(
    undefined
  );
  const [exportInitMsgIds, setExportInitMsgIds] = useState<string[] | undefined>(
    undefined
  );
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    items: ChatMessage[];
    index: number;
  }>({ open: false, items: [], index: 0 });
  const [inspectMessage, setInspectMessage] = useState<ChatMessage | null>(null);
  const [previewFileMessage, setPreviewFileMessage] = useState<ChatMessage | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmTarget | null>(null);
  const [deletingTarget, setDeletingTarget] = useState(false);

  useEffect(() => {
    if (!isActivePage) {
      stopVoicePlayback();
      setGlobalSearchOpen(false);
      setAnalyticsSessionDialog((prev) => (prev.open ? { ...prev, open: false } : prev));
      setExportOpen(false);
      setLightboxState((prev) => (prev.open ? { ...prev, open: false } : prev));
      setInspectMessage(null);
      setPreviewFileMessage(null);
      setDeleteConfirm(null);
    }
  }, [isActivePage]);

  const openCleanGlobalSearch = useCallback((query?: string) => {
    setGlobalSearchInitQuery(typeof query === "string" ? query : "");
    setGlobalSearchInitDateRange(null);
    setGlobalSearchHideDatePicker(false);
    setGlobalSearchFromAnalytics(false);
    setGlobalSearchOpen(true);
  }, []);

  const openAnalyticsKeywordSearch = useCallback(
    (kw: string, range?: CalendarDateFilter | null) => {
      setGlobalSearchInitQuery(kw);
      setGlobalSearchInitDateRange(range ?? null);
      setGlobalSearchHideDatePicker(Boolean(range));
      setGlobalSearchFromAnalytics(true);
      setGlobalSearchOpen(true);
    },
    []
  );

  useEffect(() => {
    if (!isActivePage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openCleanGlobalSearch();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActivePage, openCleanGlobalSearch]);

  const jumpToSessionAndMessage = useCallback(
    async (sessionWxid: string, messageId?: string) => {
      let found = sessions.allSessions.find((s) => s.wxid === sessionWxid);
      if (!found) {
        const res = await api.getSessList(accountWxid, 1, 1000, {
          sort: sessions.sessionSort,
        });
        const list = res.sess ?? [];
        sessions.setAllSessions(list);
        found = list.find((s) => s.wxid === sessionWxid);
      }
      if (found) {
        setAnalyticsSessionDialog((prev) =>
          prev.open ? { ...prev, open: false } : prev
        );
        updateTab("messages");
        timeline.resetMessageFilters(true);
        inspector.setMediaCategory("all");
        selection.clearSelection();
        const nextType = isOfficialSession(found) ? "official" : "all";
        if (sessions.sessionType !== nextType) {
          sessions.setSessionType(nextType);
        }
        sessions.setSessionSearch("");
        if (!isGroupSession(found) && inspector.inspectorTab === "members") {
          inspector.setInspectorTab("overview");
        }
        if (messageId) {
          timeline.scheduleLocateMessage(found.wxid, String(messageId));
        }
        sessions.setActiveSess(found);
        onSessionChangeRef.current?.(found.wxid);
      } else {
        toast.info("未在已备份会话中找到该对话");
      }
    },
    [accountWxid, sessions, timeline, inspector, selection, updateTab]
  );

  const handleToggleStar = async (msg: ChatMessage): Promise<boolean | undefined> => {
    const targetSessWxid = msg.session_wxid || sessions.activeSessWxid;
    if (!targetSessWxid) return undefined;
    try {
      const res = await api.toggleStarMessage(
        accountWxid,
        targetSessWxid,
        String(msg.id)
      );
      if (res.code === 1) {
        const updateStar = (list: ChatMessage[]) =>
          list.map((m) =>
            String(m.id) === String(msg.id) &&
            (!m.session_wxid || m.session_wxid === targetSessWxid)
              ? { ...m, starred: res.starred }
              : m
          );
        timeline.setMessages(updateStar);
        inspector.setSessionMediaItems(updateStar);
        setInspectMessage((prev) =>
          prev && String(prev.id) === String(msg.id)
            ? { ...prev, starred: res.starred }
            : prev
        );
        setStarSyncState((prev) => ({
          sessWxid: targetSessWxid,
          msgId: String(msg.id),
          starred: Boolean(res.starred),
          seq: (prev?.seq ?? 0) + 1,
        }));
        if (targetSessWxid === sessions.activeSessWxid) {
          timeline.setTypeCounts((prev) => ({
            ...prev,
            starred: Math.max(0, (prev.starred ?? 0) + (res.starred ? 1 : -1)),
          }));
        }
        toast.success(res.starred ? "已收藏该消息" : "已取消收藏");
        void sessions.loadSessions();
        return Boolean(res.starred);
      }
    } catch {
      toast.error("操作收藏失败");
    }
    return undefined;
  };

  const handleConfirmDelete = async () => {
    if (!deleteConfirm) return;
    setDeletingTarget(true);
    try {
      if (deleteConfirm.kind === "message") {
        const msg = deleteConfirm.message;
        const targetSessWxid = msg.session_wxid || sessions.activeSessWxid;
        if (!targetSessWxid) return;
        const res = await api.deleteArchiveTarget(
          accountWxid,
          targetSessWxid,
          String(msg.id)
        );
        if (res.code === 1) {
          toast.success("已删除该条归档消息");
          setDeleteConfirm(null);
          setInspectMessage((prev) =>
            prev && String(prev.id) === String(msg.id) ? null : prev
          );
          setDeleteSyncState((prev) => ({
            sessWxid: targetSessWxid,
            msgId: String(msg.id),
            seq: (prev?.seq ?? 0) + 1,
          }));
          bumpLocalRefresh();
          const remainingTotal = Math.max(0, timeline.msgTotal - 1);
          const maxValidPage = Math.max(1, Math.ceil(remainingTotal / MSG_PAGE_SIZE));
          const reloadPage =
            targetSessWxid === sessions.activeSessWxid
              ? Math.min(timeline.msgStartPage, maxValidPage)
              : timeline.msgStartPage;
          await Promise.all([
            timeline.loadMessages(
              reloadPage,
              "replace",
              undefined,
              timeline.msgOrder === "asc" &&
                !timeline.dateRange &&
                timeline.msgEndPage >= maxValidPage,
              undefined,
              true
            ),
            inspector.loadSessionInspectorData(true),
            sessions.loadSessions(),
          ]);
          await onDataChanged?.();
        } else {
          toast.error(res.msg || "删除消息失败");
        }
      } else {
        const sess = deleteConfirm.session;
        const name = sess.remark || sess.nickname || sess.wxid;
        const res = await api.deleteArchiveTarget(accountWxid, sess.wxid);
        if (res.code === 1) {
          toast.success(`已删除「${name}」的本地归档`);
          setDeleteConfirm(null);
          setInspectMessage(null);
          inspector.setMobileInspectorOpen(false);
          sessions.setActiveSess((prev) => (prev?.wxid === sess.wxid ? null : prev));
          bumpLocalRefresh();
          await sessions.loadSessions();
          await onDataChanged?.();
        } else {
          toast.error(res.msg || "删除会话失败");
        }
      }
    } catch {
      toast.error(
        deleteConfirm.kind === "message" ? "删除消息请求失败" : "删除会话请求失败"
      );
    } finally {
      setDeletingTarget(false);
    }
  };

  const openLightboxForMessage = useCallback(
    (msg: ChatMessage, sourceList: ChatMessage[]) => {
      const mediaOnly = sourceList.filter((m) => isVisualMediaMsgType(m.msg_type));
      const idx = mediaOnly.findIndex((m) => String(m.id) === String(msg.id));
      if (idx === -1) {
        if (isVisualMediaMsgType(msg.msg_type)) {
          setLightboxState({ open: true, items: [msg], index: 0 });
        }
        return;
      }
      setLightboxState({ open: true, items: mediaOnly, index: idx });
    },
    []
  );

  const handleToggleStarRef = useRef<(msg: ChatMessage) => Promise<boolean | undefined>>(
    async () => undefined
  );
  handleToggleStarRef.current = handleToggleStar;

  const handleToggleStarStable = useCallback((msg: ChatMessage) => {
    void handleToggleStarRef.current(msg);
  }, []);

  const handleToggleStarAsyncStable = useCallback(
    (msg: ChatMessage) => handleToggleStarRef.current(msg),
    []
  );

  const handleDeleteMessageStable = useCallback((msg: ChatMessage) => {
    setDeleteConfirm({ kind: "message", message: msg });
  }, []);

  const handleOpenTimelineMedia = useCallback(
    (msg: ChatMessage) => {
      openLightboxForMessage(msg, timeline.messagesRef.current);
    },
    [openLightboxForMessage, timeline.messagesRef]
  );

  const handleInspectMsgStable = useCallback((msg: ChatMessage) => {
    setInspectMessage(msg);
  }, []);

  const handlePreviewFileStable = useCallback((msg: ChatMessage) => {
    setPreviewFileMessage(msg);
  }, []);

  const openExportDialog = useCallback((sessIds?: string[], msgIds?: string[]) => {
    setExportInitSessions(sessIds);
    setExportInitMsgIds(msgIds);
    setExportOpen(true);
  }, []);

  return {
    globalSearchOpen,
    setGlobalSearchOpen,
    globalSearchInitQuery,
    globalSearchInitDateRange,
    globalSearchHideDatePicker,
    globalSearchFromAnalytics,
    openCleanGlobalSearch,
    openAnalyticsKeywordSearch,
    analyticsSessionDialog,
    setAnalyticsSessionDialog,
    starSyncState,
    deleteSyncState,
    exportOpen,
    setExportOpen,
    exportInitSessions,
    exportInitMsgIds,
    openExportDialog,
    lightboxState,
    setLightboxState,
    inspectMessage,
    setInspectMessage,
    previewFileMessage,
    setPreviewFileMessage,
    deleteConfirm,
    setDeleteConfirm,
    deletingTarget,
    jumpToSessionAndMessage,
    handleToggleStar,
    handleToggleStarStable,
    handleToggleStarAsyncStable,
    handleConfirmDelete,
    handleDeleteMessageStable,
    openLightboxForMessage,
    handleOpenTimelineMedia,
    handleInspectMsgStable,
    handlePreviewFileStable,
  };
}
