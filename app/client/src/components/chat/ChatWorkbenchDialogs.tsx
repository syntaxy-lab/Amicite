import { Suspense } from "react";
import type { SessionChatDialogTarget } from "@/components/analytics/SessionChatDialog";
import { DeleteArchiveDialog } from "@/components/chat/DeleteArchiveDialog";
import type { DeleteConfirmTarget } from "@/components/chat/chatTypes";
import { MessageDetailDialog } from "@/components/MessageDetailDialog";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { CalendarDateFilter } from "@/lib/calendar";
import type { ChatMessage, ChatSession, WxAccount } from "@/types/amicite";

const SessionChatDialog = lazyWithRetry(() =>
  import("@/components/analytics/SessionChatDialog").then((m) => ({
    default: m.SessionChatDialog,
  }))
);

const ExportChatDialog = lazyWithRetry(() =>
  import("@/components/ExportChatDialog").then((m) => ({
    default: m.ExportChatDialog,
  }))
);
const GlobalSearchDialog = lazyWithRetry(() =>
  import("@/components/GlobalSearchDialog").then((m) => ({
    default: m.GlobalSearchDialog,
  }))
);
const MediaLightbox = lazyWithRetry(() =>
  import("@/components/MediaLightbox").then((m) => ({ default: m.MediaLightbox }))
);
const FilePreviewDialog = lazyWithRetry(() =>
  import("@/components/FilePreviewDialog").then((m) => ({
    default: m.FilePreviewDialog,
  }))
);

export interface LightboxModalState {
  open: boolean;
  items: ChatMessage[];
  index: number;
}

interface ChatWorkbenchDialogsProps {
  account: WxAccount;
  allSessions: ChatSession[];
  activeSess: ChatSession | null;
  activeSessWxid: string;
  messages: ChatMessage[];
  globalSearchOpen: boolean;
  globalSearchInitQuery: string;
  globalSearchInitDateRange?: CalendarDateFilter | null;
  globalSearchHideDatePicker?: boolean;
  onGlobalSearchOpenChange: (open: boolean) => void;
  onGlobalSearchSelectResult?: (sessWxid: string, msgId: string) => void;
  analyticsSessionDialog: {
    open: boolean;
    session: SessionChatDialogTarget | null;
    dateRange: CalendarDateFilter | null;
    locateMsgId: string | null;
  };
  onAnalyticsSessionDialogOpenChange: (open: boolean) => void;
  externalStarUpdate?: { sessWxid: string; msgId: string; starred: boolean; seq: number } | null;
  externalDeleteUpdate?: { sessWxid: string; msgId: string; seq: number } | null;
  onToggleStarAsync?: (msg: ChatMessage) => Promise<boolean | undefined>;
  exportOpen: boolean;
  exportInitSessions?: string[];
  exportInitMsgIds?: string[];
  onExportOpenChange: (open: boolean) => void;
  lightboxState: LightboxModalState;
  onLightboxIndexChange: (index: number) => void;
  onLightboxOpenChange: (open: boolean) => void;
  previewFileMessage: ChatMessage | null;
  onClosePreviewFile: () => void;
  inspectMessage: ChatMessage | null;
  onInspectMessage: (msg: ChatMessage | null) => void;
  deleteConfirm: DeleteConfirmTarget | null;
  deletingTarget: boolean;
  onCloseDeleteConfirm: () => void;
  onConfirmDelete: () => void;
  onJumpToSessionAndMessage: (sessWxid: string, msgId?: string) => void;
  onPreviewFile: (msg: ChatMessage) => void;
  onToggleStar: (msg: ChatMessage) => void;
  onRequestMessageDelete: (msg: ChatMessage) => void;
  onOpenLightboxForMessage: (msg: ChatMessage, sourceList: ChatMessage[]) => void;
  onRequestImport?: () => void;
}

/** Lazy-loaded modal overlays and detail dialogs hosted inside the ChatViewer workbench. */
export function ChatWorkbenchDialogs({
  account,
  allSessions,
  activeSess,
  activeSessWxid,
  messages,
  globalSearchOpen,
  globalSearchInitQuery,
  globalSearchInitDateRange = null,
  globalSearchHideDatePicker = false,
  onGlobalSearchOpenChange,
  onGlobalSearchSelectResult,
  analyticsSessionDialog,
  onAnalyticsSessionDialogOpenChange,
  externalStarUpdate = null,
  externalDeleteUpdate = null,
  onToggleStarAsync,
  exportOpen,
  exportInitSessions,
  exportInitMsgIds,
  onExportOpenChange,
  lightboxState,
  onLightboxIndexChange,
  onLightboxOpenChange,
  previewFileMessage,
  onClosePreviewFile,
  inspectMessage,
  onInspectMessage,
  deleteConfirm,
  deletingTarget,
  onCloseDeleteConfirm,
  onConfirmDelete,
  onJumpToSessionAndMessage,
  onPreviewFile,
  onToggleStar,
  onRequestMessageDelete,
  onOpenLightboxForMessage,
  onRequestImport,
}: ChatWorkbenchDialogsProps) {
  return (
    <>
      <Suspense fallback={null}>
        {globalSearchOpen && (
          <GlobalSearchDialog
            open={globalSearchOpen}
            wxid={account.wxid}
            sessions={allSessions}
            initialQuery={globalSearchInitQuery}
            initialDateRange={globalSearchInitDateRange}
            hideDatePicker={globalSearchHideDatePicker}
            onOpenChange={onGlobalSearchOpenChange}
            onSelectResult={(sessWxid, msgId) => {
              if (onGlobalSearchSelectResult) {
                onGlobalSearchSelectResult(sessWxid, msgId);
              } else {
                onJumpToSessionAndMessage(sessWxid, msgId);
              }
            }}
            onPreviewFile={onPreviewFile}
          />
        )}

        {analyticsSessionDialog.open && analyticsSessionDialog.session && (
          <SessionChatDialog
            open={analyticsSessionDialog.open}
            accountWxid={account.wxid}
            session={analyticsSessionDialog.session}
            initialDateRange={analyticsSessionDialog.dateRange}
            initialLocateMsgId={analyticsSessionDialog.locateMsgId}
            onOpenChange={onAnalyticsSessionDialogOpenChange}
            onToggleStar={onToggleStarAsync}
            externalStarUpdate={externalStarUpdate}
            externalDeleteUpdate={externalDeleteUpdate}
            onOpenMedia={onOpenLightboxForMessage}
            onInspectMessage={onInspectMessage}
            onPreviewFile={onPreviewFile}
            onJumpToChatTab={onJumpToSessionAndMessage}
          />
        )}

        {exportOpen && (
          <ExportChatDialog
            open={exportOpen}
            account={account}
            initialSessionIds={exportInitSessions}
            initialMessageIds={exportInitMsgIds}
            onOpenChange={onExportOpenChange}
            onRequestImport={onRequestImport}
          />
        )}

        {lightboxState.open && (
          <MediaLightbox
            open={lightboxState.open}
            items={lightboxState.items}
            currentIndex={lightboxState.index}
            accountWxid={account.wxid}
            sessionWxid={lightboxState.items[lightboxState.index]?.session_wxid || activeSess?.wxid}
            onIndexChange={onLightboxIndexChange}
            onOpenChange={onLightboxOpenChange}
            onJumpToMessage={(msg) => {
              const targetSess = msg.session_wxid || activeSessWxid;
              if (targetSess) {
                onJumpToSessionAndMessage(targetSess, String(msg.id));
              }
            }}
          />
        )}

        {previewFileMessage && (
          <FilePreviewDialog
            open={Boolean(previewFileMessage)}
            message={previewFileMessage}
            accountWxid={account.wxid}
            sessionWxid={previewFileMessage.session_wxid ?? activeSess?.wxid}
            onOpenChange={(open) => {
              if (!open) onClosePreviewFile();
            }}
            onInspectMessage={(msg) => onInspectMessage(msg)}
          />
        )}
      </Suspense>

      <MessageDetailDialog
        open={Boolean(inspectMessage)}
        message={inspectMessage}
        accountWxid={account.wxid}
        sessionWxid={inspectMessage?.session_wxid ?? activeSess?.wxid}
        sessionName={
          inspectMessage?.session_name ||
          (inspectMessage?.session_wxid &&
            (allSessions.find((s) => s.wxid === inspectMessage.session_wxid)?.remark ||
              allSessions.find((s) => s.wxid === inspectMessage.session_wxid)?.nickname)) ||
          analyticsSessionDialog.session?.name ||
          activeSess?.remark ||
          activeSess?.nickname ||
          activeSess?.wxid
        }
        isSelf={inspectMessage?.speak === account.wxid}
        onOpenChange={(open) => {
          if (!open) onInspectMessage(null);
        }}
        onToggleStar={onToggleStar}
        onDeleteMessage={onRequestMessageDelete}
        onOpenMedia={(msg) =>
          onOpenLightboxForMessage(msg, messages.length > 0 ? messages : [msg])
        }
        onPreviewFile={onPreviewFile}
      />

      <DeleteArchiveDialog
        target={deleteConfirm}
        deleting={deletingTarget}
        onClose={onCloseDeleteConfirm}
        onConfirm={onConfirmDelete}
      />
    </>
  );
}
