import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { BarChart3, MessageSquare, Users } from "lucide-react";
import { ChatWorkbenchDialogs } from "@/components/chat/ChatWorkbenchDialogs";
import { ChatWorkbenchHeader } from "@/components/chat/ChatWorkbenchHeader";
import { ContactsDirectoryTab } from "@/components/chat/ContactsDirectoryTab";
import { useChatMessages } from "@/components/chat/hooks/useChatMessages";
import { useChatSessions } from "@/components/chat/hooks/useChatSessions";
import { useChatWorkbenchDialogs } from "@/components/chat/hooks/useChatWorkbenchDialogs";
import { useContactsDirectory } from "@/components/chat/hooks/useContactsDirectory";
import { useSelection } from "@/components/chat/hooks/useSelection";
import { useSessionInspector } from "@/components/chat/hooks/useSessionInspector";
import { MessageTimelinePanel } from "@/components/chat/MessageTimelinePanel";
import { SessionInspectorPanel } from "@/components/chat/SessionInspectorPanel";
import { SessionListSidebar } from "@/components/chat/SessionListSidebar";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TASK_STATUS } from "@/lib/constants";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSubTab } from "@/lib/router";
import { isGroupSession } from "@/lib/utils";
import { stopVoicePlayback, useVoicePlayer } from "@/lib/voicePlayer";
import type { ChatMessage, ChatSession, WxAccount } from "@/types/amicite";

const loadAnalyticsPanel = () => import("@/components/AnalyticsPanel");
const AnalyticsPanel = lazyWithRetry(() =>
  loadAnalyticsPanel().then((m) => ({ default: m.AnalyticsPanel }))
);

interface ChatViewerProps {
  account: WxAccount;
  isActivePage?: boolean;
  activeSubTab?: ChatSubTab;
  onChangeSubTab?: (subTab: ChatSubTab) => void;
  initialSessionWxid?: string;
  onSessionChange?: (sessionWxid?: string) => void;
  onBack: () => void;
  onRequestLogin?: (account: WxAccount) => void;
  onRequestLogout?: (account: WxAccount) => Promise<void> | void;
  onRequestBackup?: (account: WxAccount) => void;
  onRequestRestore?: (account: WxAccount) => void;
  onRequestImport?: () => void;
  onDataChanged?: () => Promise<void> | void;
  refreshSignal?: number;
}

export function ChatViewer({
  account,
  isActivePage = true,
  activeSubTab,
  onChangeSubTab,
  initialSessionWxid,
  onSessionChange,
  onBack,
  onRequestLogin,
  onRequestLogout,
  onRequestBackup,
  onRequestRestore,
  onRequestImport,
  onDataChanged,
  refreshSignal = 0,
}: ChatViewerProps) {
  const [internalTab, setInternalTab] = useState<ChatSubTab>(activeSubTab ?? "messages");
  const tab = activeSubTab ?? internalTab;
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<ChatSubTab>>(
    () => new Set([tab])
  );
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [workbenchCardEl, setWorkbenchCardEl] = useState<HTMLDivElement | null>(null);
  const prevChatRefreshSignalRef = useRef(refreshSignal);
  const onSessionChangeRef = useRef(onSessionChange);
  onSessionChangeRef.current = onSessionChange;

  const updateTab = useCallback(
    (next: ChatSubTab) => {
      setInternalTab(next);
      onChangeSubTab?.(next);
    },
    [onChangeSubTab]
  );

  const bumpLocalRefresh = useCallback(() => {
    setLocalRefreshTick((n) => n + 1);
  }, []);

  const voicePlayer = useVoicePlayer();
  const selection = useSelection();

  const sessions = useChatSessions({
    accountWxid: account.wxid,
    initialBackupSessionsCount: account.backup_sessions_count ?? 0,
    initialSessionWxid,
    isActivePage,
    tab,
    onSessionChange,
  });

  const inspector = useSessionInspector({
    accountWxid: account.wxid,
    activeSess: sessions.activeSess,
    activeSessWxid: sessions.activeSessWxid,
    tab,
    isActivePage,
  });

  const timeline = useChatMessages({
    accountWxid: account.wxid,
    activeSessWxid: sessions.activeSessWxid,
    tab,
    isActivePage,
    shouldIncludeMembers: inspector.shouldPrefetchMembersWithMessages,
    onGroupMembersLoaded: inspector.acceptGroupMembersFromTimeline,
    onSessionMemberCountUpdated: sessions.updateSessionMemberCount,
  });

  const directory = useContactsDirectory({
    accountWxid: account.wxid,
    tab,
    refreshSignal,
  });

  const dialogs = useChatWorkbenchDialogs({
    accountWxid: account.wxid,
    isActivePage,
    sessions,
    timeline,
    inspector,
    selection,
    updateTab,
    onSessionChange,
    onDataChanged,
    bumpLocalRefresh,
  });

  useEffect(() => {
    void loadAnalyticsPanel().catch(() => undefined);
  }, []);

  useEffect(() => {
    setVisitedTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, [tab]);

  useEffect(() => {
    return () => {
      stopVoicePlayback();
    };
  }, [account.wxid]);

  const loadSessionsRef = useRef(sessions.loadSessions);
  loadSessionsRef.current = sessions.loadSessions;
  const loadMessagesRef = useRef(timeline.loadMessages);
  loadMessagesRef.current = timeline.loadMessages;
  const loadInspectorRef = useRef(inspector.loadSessionInspectorData);
  loadInspectorRef.current = inspector.loadSessionInspectorData;
  const invalidateDatesRef = useRef(timeline.invalidateDatesCache);
  invalidateDatesRef.current = timeline.invalidateDatesCache;
  const invalidateInspectorRef = useRef(inspector.invalidateInspectorCaches);
  invalidateInspectorRef.current = inspector.invalidateInspectorCaches;
  const msgOrderRef = useRef(timeline.msgOrder);
  msgOrderRef.current = timeline.msgOrder;
  const dateRangeRef = useRef(timeline.dateRange);
  dateRangeRef.current = timeline.dateRange;

  useEffect(() => {
    if (prevChatRefreshSignalRef.current === refreshSignal) return;
    prevChatRefreshSignalRef.current = refreshSignal;
    invalidateDatesRef.current();
    invalidateInspectorRef.current();
    void loadSessionsRef.current();
    if (sessions.activeSessWxidRef.current) {
      const hasDateFilter = Boolean(
        dateRangeRef.current?.start || dateRangeRef.current?.end
      );
      void loadMessagesRef.current(
        1,
        "replace",
        undefined,
        msgOrderRef.current === "asc" && !hasDateFilter,
        undefined,
        true
      );
      void loadInspectorRef.current(true);
    }
  }, [refreshSignal, sessions.activeSessWxidRef]);

  const handleSelectSession = (sess: ChatSession) => {
    sessions.setActiveSess(sess);
    onSessionChangeRef.current?.(sess.wxid);
    timeline.resetMessageFilters();
    inspector.setMediaCategory("all");
    selection.clearSelection();
    if (!isGroupSession(sess) && inspector.inspectorTab === "members") {
      inspector.setInspectorTab("overview");
    }
  };

  const handleLocateMessageInAllStable = useCallback(
    (msg: ChatMessage) => {
      const targetSessWxid = (msg.session_wxid || sessions.activeSessWxidRef.current).trim();
      if (!targetSessWxid) return;
      timeline.scheduleLocateMessage(targetSessWxid, String(msg.id));
    },
    [sessions.activeSessWxidRef, timeline]
  );

  const refreshActiveTab = () => {
    if (tab === "messages") {
      void sessions.loadSessions();
      void timeline.loadMessages(
        1,
        "replace",
        undefined,
        timeline.msgOrder === "asc" && !timeline.dateRange,
        undefined,
        true
      );
      void inspector.loadSessionInspectorData(true);
    } else if (tab === "addressBook") {
      void directory.loadContacts();
    } else if (tab === "statistics") {
      setLocalRefreshTick((n) => n + 1);
    }
  };

  const activeTabRefreshing =
    tab === "messages"
      ? sessions.loading || timeline.loadingMessages
      : tab === "addressBook"
      ? directory.loadingContacts
      : false;

  const isBackingUp = account.backup_status === TASK_STATUS.RUNNING;

  return (
    <div className="flex flex-1 min-h-0 flex-col gap-3 overflow-clip">
      <ChatWorkbenchHeader
        account={account}
        sessionsLoaded={sessions.sessionsLoaded}
        loading={sessions.loading}
        allSessionsCount={sessions.allSessions.length}
        sessionsTotal={sessions.sessionsTotal}
        totalBackedMessages={sessions.totalBackedMessages}
        activeTabRefreshing={activeTabRefreshing}
        onBack={onBack}
        onRequestLogin={onRequestLogin}
        onRequestLogout={onRequestLogout}
        onRequestBackup={onRequestBackup}
        onRequestRestore={onRequestRestore}
        onOpenExport={() =>
          dialogs.openExportDialog(
            sessions.activeSess ? [sessions.activeSess.wxid] : undefined
          )
        }
        onRefresh={refreshActiveTab}
      />

      <Tabs
        value={tab}
        onValueChange={(v) => updateTab(v as ChatSubTab)}
        className="flex flex-1 min-h-0 flex-col gap-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
          <TabsList className="h-10 p-1">
            <TabsTrigger value="messages" className="gap-1.5 px-3.5">
              <MessageSquare className="size-3.5" />
              聊天记录
            </TabsTrigger>
            <TabsTrigger value="addressBook" className="gap-1.5 px-3.5">
              <Users className="size-3.5" />
              通讯录
            </TabsTrigger>
            <TabsTrigger value="statistics" className="gap-1.5 px-3.5">
              <BarChart3 className="size-3.5" />
              数据分析
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent
          value="messages"
          forceMount
          className="mt-2 flex flex-1 min-h-0 flex-col data-[state=inactive]:hidden"
        >
          <Card
            ref={setWorkbenchCardEl}
            className="relative isolate flex flex-1 min-h-0 flex-col gap-0 overflow-clip border py-0 shadow-xs"
          >
            <div
              className={`grid h-full flex-1 min-h-0 grid-rows-[minmax(0,1fr)] grid-cols-1 md:grid-cols-[260px_minmax(0,1fr)] ${
                inspector.inspectorOpen
                  ? "xl:grid-cols-[260px_minmax(0,1fr)_280px]"
                  : "xl:grid-cols-[260px_minmax(0,1fr)]"
              }`}
            >
              <SessionListSidebar
                accountWxid={account.wxid}
                activeSess={sessions.activeSess}
                allSessionsCount={sessions.allSessions.length}
                filteredSessionsCount={sessions.filteredSessions.length}
                visibleSessions={sessions.visibleSessions}
                sessionsLoaded={sessions.sessionsLoaded}
                loading={sessions.loading}
                sessionSearch={sessions.sessionSearch}
                onSessionSearchChange={sessions.setSessionSearch}
                sessionType={sessions.sessionType}
                onSessionTypeChange={sessions.setSessionType}
                sessionSort={sessions.sessionSort}
                onSessionSortChange={sessions.setSessionSort}
                hasMoreSessions={sessions.hasMoreSessions}
                onLoadMoreSessions={sessions.loadMoreSessions}
                onSelectSession={handleSelectSession}
                onJumpToMessage={dialogs.jumpToSessionAndMessage}
                onOpenGlobalSearch={dialogs.openCleanGlobalSearch}
                onResetFilters={() => {
                  sessions.setSessionSearch("");
                  sessions.setSessionType("all");
                }}
                onRequestBackup={onRequestBackup ? () => onRequestBackup(account) : undefined}
                onRequestImport={onRequestImport}
                isBackingUp={isBackingUp}
                backupMsg={account.backup_msg}
                backupProc={account.backup_proc}
                setSessionsViewportEl={sessions.setSessionsViewportEl}
                setSessionsSentinelEl={sessions.setSessionsSentinelEl}
              />

              <MessageTimelinePanel
                accountWxid={account.wxid}
                activeSess={sessions.activeSess}
                sessionsLoaded={sessions.sessionsLoaded}
                loading={sessions.loading}
                messages={timeline.messages}
                msgTotal={timeline.msgTotal}
                loadingMessages={timeline.loadingMessages}
                loadingPrevMsgs={timeline.loadingPrevMsgs}
                loadingMoreMsgs={timeline.loadingMoreMsgs}
                hasPrevMsgs={timeline.hasPrevMsgs}
                hasMoreMsgs={timeline.hasMoreMsgs}
                typeCounts={timeline.typeCounts}
                msgCategory={timeline.msgCategory}
                onMsgCategoryChange={timeline.setMsgCategory}
                inChatSearchOpen={timeline.inChatSearchOpen}
                onToggleInChatSearch={() => {
                  timeline.setInChatSearchOpen((v) => !v);
                  if (timeline.inChatSearchOpen) timeline.setInChatQuery("");
                }}
                inChatQuery={timeline.inChatQuery}
                onInChatQueryChange={timeline.setInChatQuery}
                senderFilter={timeline.senderFilter}
                onClearSenderFilter={() => timeline.setSenderFilter("")}
                dateRange={timeline.dateRange}
                onDateRangeChange={timeline.setDateRange}
                sessionDates={timeline.sessionDates}
                loadingSessionDates={
                  timeline.loadingMessages && timeline.sessionDates.length === 0
                }
                msgOrder={timeline.msgOrder}
                onToggleMsgOrder={() =>
                  timeline.setMsgOrder((o) => (o === "asc" ? "desc" : "asc"))
                }
                selectMode={selection.selectMode}
                onToggleSelectMode={selection.toggleSelectMode}
                selectedMsgIds={selection.selectedMsgIds}
                highlightMsgId={timeline.highlightMsgId}
                groupMembers={inspector.groupMembers}
                inspectorOpen={inspector.inspectorOpen}
                onToggleInspector={() => inspector.setInspectorOpen((v) => !v)}
                mobileInspectorOpen={inspector.mobileInspectorOpen}
                onToggleMobileInspector={() => inspector.setMobileInspectorOpen((v) => !v)}
                setMsgViewportEl={timeline.setMsgViewportEl}
                msgTopSentinelRef={timeline.msgTopSentinelRef}
                msgBottomSentinelRef={timeline.msgBottomSentinelRef}
                onBackToSessionList={() => {
                  sessions.setActiveSess(null);
                  onSessionChangeRef.current?.(undefined);
                }}
                onOpenExport={dialogs.openExportDialog}
                onCopySelectedMessages={() =>
                  selection.copySelectedMessages(timeline.messages)
                }
                onTriggerLoadPrev={timeline.triggerLoadPrev}
                onToggleSelectMsg={selection.toggleSelectMsg}
                onToggleStar={dialogs.handleToggleStarStable}
                onDeleteMessage={dialogs.handleDeleteMessageStable}
                onOpenMedia={dialogs.handleOpenTimelineMedia}
                onInspectMessage={dialogs.handleInspectMsgStable}
                onLocateInContext={handleLocateMessageInAllStable}
                onPreviewFile={dialogs.handlePreviewFileStable}
                onClearAllFilters={() => timeline.resetMessageFilters()}
              />

              <SessionInspectorPanel
                accountWxid={account.wxid}
                activeSess={sessions.activeSess}
                inspectorOpen={inspector.inspectorOpen}
                mobileInspectorOpen={inspector.mobileInspectorOpen}
                onMobileInspectorOpenChange={inspector.setMobileInspectorOpen}
                drawerContainer={workbenchCardEl}
                inspectorTab={inspector.inspectorTab}
                onInspectorTabChange={inspector.setInspectorTab}
                loadingInspector={inspector.loadingInspector}
                groupMembers={inspector.groupMembers}
                memberRenderLimit={inspector.memberRenderLimit}
                sessionDates={timeline.sessionDates}
                sessionMediaItems={inspector.sessionMediaItems}
                mediaCategory={inspector.mediaCategory}
                onMediaCategoryChange={inspector.setMediaCategory}
                mediaCounts={inspector.mediaCounts}
                loadingMoreMedia={inspector.loadingMoreMedia}
                inspectorHasMore={inspector.inspectorHasMore}
                senderFilter={timeline.senderFilter}
                onToggleSenderFilter={(wxid) =>
                  timeline.setSenderFilter((prev) => (prev === wxid ? "" : wxid))
                }
                dateRange={timeline.dateRange}
                onDateRangeChange={timeline.setDateRange}
                loadingSessionDates={
                  timeline.loadingMessages && timeline.sessionDates.length === 0
                }
                voicePlayer={voicePlayer}
                setDesktopInspectorViewportEl={inspector.setDesktopInspectorViewportEl}
                setMobileInspectorViewportEl={inspector.setMobileInspectorViewportEl}
                setInspectorSentinelEl={inspector.setInspectorSentinelEl}
                onLoadMore={inspector.handleInspectorLoadMore}
                onOpenExport={(sessIds) => dialogs.openExportDialog(sessIds)}
                onRequestDeleteSession={(sess) =>
                  dialogs.setDeleteConfirm({ kind: "session", session: sess })
                }
                onOpenLightbox={dialogs.openLightboxForMessage}
                onJumpToMessage={(sessWxid, msgId) =>
                  void dialogs.jumpToSessionAndMessage(sessWxid, msgId)
                }
                onPreviewFile={dialogs.handlePreviewFileStable}
              />
            </div>
          </Card>
        </TabsContent>

        {visitedTabs.has("addressBook") && (
          <TabsContent
            value="addressBook"
            forceMount
            className="mt-2 -mr-2 pr-2 pb-1 flex flex-1 min-h-0 flex-col overflow-y-auto overscroll-contain data-[state=inactive]:hidden"
          >
            <ContactsDirectoryTab
              contacts={directory.contacts}
              filteredContactsCount={directory.filteredContactsCount}
              loadingContacts={directory.loadingContacts}
              contactsLoaded={directory.contactsLoaded}
              contactQuery={directory.contactQuery}
              onContactQueryChange={directory.setContactQuery}
              visibleContactSections={directory.visibleContactSections}
              expandedContactGroup={directory.activeExpandedContactGroup}
              onToggleCategoryCollapse={directory.handleToggleCategoryCollapse}
              selectedContact={directory.selectedContact}
              onSelectContact={directory.setSelectedContact}
              availableContactLetters={directory.availableContactLetters}
              activeContactLetter={directory.activeContactLetter}
              onJumpToLetter={directory.jumpToContactLetter}
              onLoadMoreContacts={directory.loadMoreContacts}
              setContactsViewportRef={directory.setContactsViewportRef}
              setContactsSentinelEl={directory.setContactsSentinelEl}
              onViewChat={(wxid) => void dialogs.jumpToSessionAndMessage(wxid)}
              onExportChat={(wxid) => dialogs.openExportDialog([wxid])}
            />
          </TabsContent>
        )}

        {visitedTabs.has("statistics") && (
          <TabsContent
            value="statistics"
            forceMount
            className="mt-2 -mr-2 pr-2 pb-2 flex-1 min-h-0 overflow-y-auto overscroll-contain data-[state=inactive]:hidden"
          >
            <Suspense
              fallback={
                <div className="flex h-64 items-center justify-center text-xs text-muted-foreground">
                  正在加载数据分析面板...
                </div>
              }
            >
              <AnalyticsPanel
                account={account}
                refreshSignal={refreshSignal + localRefreshTick}
                onOpenSession={(session, range) => {
                  dialogs.setAnalyticsSessionDialog({
                    open: true,
                    session: {
                      wxid: session.wxid,
                      name: session.name,
                      small_head: session.small_head,
                      isgroup: isGroupSession(session),
                      total: session.total,
                      sent: session.sent,
                      received: session.received,
                    },
                    dateRange: range ?? null,
                    locateMsgId: null,
                  });
                }}
                onSearchKeyword={dialogs.openAnalyticsKeywordSearch}
                onRequestImport={onRequestImport}
              />
            </Suspense>
          </TabsContent>
        )}
      </Tabs>

      <ChatWorkbenchDialogs
        account={account}
        allSessions={sessions.allSessions}
        activeSess={sessions.activeSess}
        activeSessWxid={sessions.activeSessWxid}
        messages={timeline.messages}
        globalSearchOpen={dialogs.globalSearchOpen}
        globalSearchInitQuery={dialogs.globalSearchInitQuery}
        globalSearchInitDateRange={dialogs.globalSearchInitDateRange}
        globalSearchHideDatePicker={dialogs.globalSearchHideDatePicker}
        onGlobalSearchOpenChange={dialogs.setGlobalSearchOpen}
        onGlobalSearchSelectResult={(sessWxid, msgId) => {
          if (dialogs.globalSearchFromAnalytics) {
            const matchedSess = sessions.allSessions.find((s) => s.wxid === sessWxid);
            dialogs.setAnalyticsSessionDialog({
              open: true,
              session: {
                wxid: sessWxid,
                name: matchedSess?.remark || matchedSess?.nickname || sessWxid,
                small_head: matchedSess?.small_head,
                isgroup: matchedSess ? isGroupSession(matchedSess) : undefined,
                total: matchedSess?.total,
              },
              dateRange: null,
              locateMsgId: msgId,
            });
          } else {
            void dialogs.jumpToSessionAndMessage(sessWxid, msgId);
          }
        }}
        analyticsSessionDialog={dialogs.analyticsSessionDialog}
        onAnalyticsSessionDialogOpenChange={(open) =>
          dialogs.setAnalyticsSessionDialog((prev) => ({ ...prev, open }))
        }
        externalStarUpdate={dialogs.starSyncState}
        externalDeleteUpdate={dialogs.deleteSyncState}
        onToggleStarAsync={dialogs.handleToggleStarAsyncStable}
        exportOpen={dialogs.exportOpen}
        exportInitSessions={dialogs.exportInitSessions}
        exportInitMsgIds={dialogs.exportInitMsgIds}
        onExportOpenChange={dialogs.setExportOpen}
        lightboxState={dialogs.lightboxState}
        onLightboxIndexChange={(index) =>
          dialogs.setLightboxState((prev) => ({ ...prev, index }))
        }
        onLightboxOpenChange={(open) =>
          dialogs.setLightboxState((prev) => ({ ...prev, open }))
        }
        previewFileMessage={dialogs.previewFileMessage}
        onClosePreviewFile={() => dialogs.setPreviewFileMessage(null)}
        inspectMessage={dialogs.inspectMessage}
        onInspectMessage={dialogs.setInspectMessage}
        deleteConfirm={dialogs.deleteConfirm}
        deletingTarget={dialogs.deletingTarget}
        onCloseDeleteConfirm={() => dialogs.setDeleteConfirm(null)}
        onConfirmDelete={() => void dialogs.handleConfirmDelete()}
        onJumpToSessionAndMessage={(sessWxid, msgId) =>
          void dialogs.jumpToSessionAndMessage(sessWxid, msgId)
        }
        onPreviewFile={dialogs.handlePreviewFileStable}
        onToggleStar={(msg) => void dialogs.handleToggleStar(msg)}
        onRequestMessageDelete={(msg) => {
          dialogs.setInspectMessage(null);
          dialogs.setDeleteConfirm({ kind: "message", message: msg });
        }}
        onOpenLightboxForMessage={dialogs.openLightboxForMessage}
        onRequestImport={onRequestImport}
      />
    </div>
  );
}
