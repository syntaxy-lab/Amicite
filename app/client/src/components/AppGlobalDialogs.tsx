import { useEffect, useState } from "react";
import { DeleteAccountDialog } from "@/components/DeleteAccountDialog";
import { ImportArchiveDialog } from "@/components/ImportArchiveDialog";
import { LoginDialog } from "@/components/LoginDialog";
import { PasswordDialog } from "@/components/PasswordDialog";
import { RedundantDirsCleanupDialog } from "@/components/RedundantDirsCleanupDialog";
import { RestoreDialog } from "@/components/RestoreDialog";
import { SelectiveBackupDialog } from "@/components/SelectiveBackupDialog";
import { api } from "@/lib/api";
import { API_CODE, WXBACKUP_IMPORT_COMPLETED_EVENT } from "@/lib/constants";
import type {
  LoginModalTarget,
  PasswordDialogState,
  RedundantImportedDir,
  WxAccount,
} from "@/types/amicite";

interface AppGlobalDialogsProps {
  accounts: WxAccount[];
  deviceName: string;
  loginOpen: boolean;
  loginTarget: LoginModalTarget | null;
  pwdDialog: PasswordDialogState;
  resolvedBackupTarget: WxAccount | null;
  restoreTarget: WxAccount | null;
  importDialogOpen: boolean;
  importDialogPath?: string;
  importDialogAutoScan?: boolean;
  resolvedDeleteTarget: WxAccount | null;
  onLoginOpenChange: (open: boolean) => void;
  onDeviceNameChange: (next: string) => void;
  onOpenImportDialog: () => void;
  onImportDialogOpenChange: (open: boolean) => void;
  onPasswordOpenChange: (open: boolean) => void;
  onPasswordVerified: () => void;
  onClearBackupTarget: () => void;
  onClearRestoreTarget: () => void;
  onClearDeleteTarget: () => void;
  onFetchAccounts: (opts?: { silent?: boolean; forceRefresh?: boolean }) => Promise<void>;
  onBumpChatRefresh: () => void;
  onOpenChat: (acc: WxAccount) => void;
  onReloginAccount: (acc: WxAccount) => void;
  onRequestBackup: (acc: WxAccount) => void;
  onAccountDeleted: (payload: { wxid: string; scope: "index" | "all" }) => Promise<void>;
}

export function AppGlobalDialogs({
  accounts,
  deviceName,
  loginOpen,
  loginTarget,
  pwdDialog,
  resolvedBackupTarget,
  restoreTarget,
  importDialogOpen,
  importDialogPath,
  importDialogAutoScan,
  resolvedDeleteTarget,
  onLoginOpenChange,
  onDeviceNameChange,
  onOpenImportDialog,
  onImportDialogOpenChange,
  onPasswordOpenChange,
  onPasswordVerified,
  onClearBackupTarget,
  onClearRestoreTarget,
  onClearDeleteTarget,
  onFetchAccounts,
  onBumpChatRefresh,
  onOpenChat,
  onReloginAccount,
  onRequestBackup,
  onAccountDeleted,
}: AppGlobalDialogsProps) {
  const [pendingPostImportDirs, setPendingPostImportDirs] = useState<RedundantImportedDir[]>([]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    const handleBackgroundImportDone = (ev: Event) => {
      if (importDialogOpen) return;
      const detailWxid = (ev as CustomEvent<{ wxid?: string }>).detail?.wxid?.trim() || "";
      void api
        .getTempCacheStats({ force: true })
        .then((res) => {
          if (cancelled || res.code !== API_CODE.OK) return;
          const importedDirs = (res.redundant_imported_dirs ?? []).filter(
            (d) => d.kind === "imported_wxbackup"
          );
          if (importedDirs.length === 0) return;
          const matched = detailWxid
            ? importedDirs.filter((d) => d.wxid === detailWxid || d.raw_wxid === detailWxid)
            : importedDirs;
          setPendingPostImportDirs(matched.length > 0 ? matched : importedDirs);
        })
        .catch(() => undefined);
    };
    window.addEventListener(WXBACKUP_IMPORT_COMPLETED_EVENT, handleBackgroundImportDone);
    return () => {
      cancelled = true;
      window.removeEventListener(WXBACKUP_IMPORT_COMPLETED_EVENT, handleBackgroundImportDone);
    };
  }, [importDialogOpen]);

  return (
    <>
      <LoginDialog
        open={loginOpen}
        target={loginTarget}
        deviceName={deviceName}
        onOpenChange={onLoginOpenChange}
        onSuccess={onFetchAccounts}
        onDeviceNameChange={onDeviceNameChange}
        onRequestImport={onOpenImportDialog}
      />

      <PasswordDialog
        open={pwdDialog.open}
        wxid={pwdDialog.account?.wxid ?? ""}
        nickname={pwdDialog.account?.nickname}
        onOpenChange={onPasswordOpenChange}
        onVerified={onPasswordVerified}
      />

      {resolvedBackupTarget && (
        <SelectiveBackupDialog
          open={Boolean(resolvedBackupTarget)}
          account={resolvedBackupTarget}
          onOpenChange={(open) => {
            if (!open) onClearBackupTarget();
          }}
          onBackupCompleted={async () => {
            await onFetchAccounts({ forceRefresh: true });
            onBumpChatRefresh();
          }}
          onOpenChat={(acc) => {
            onClearBackupTarget();
            onOpenChat(acc);
          }}
        />
      )}

      {restoreTarget && (
        <RestoreDialog
          open={Boolean(restoreTarget)}
          account={accounts.find((a) => a.wxid === restoreTarget.wxid) ?? restoreTarget}
          onOpenChange={(open) => {
            if (!open) onClearRestoreTarget();
          }}
          onRestoreCompleted={onFetchAccounts}
          onRequestLogin={(acc) => {
            onClearRestoreTarget();
            onReloginAccount(acc);
          }}
          onRequestBackup={(acc) => {
            onClearRestoreTarget();
            onRequestBackup(acc);
          }}
          onRequestImport={() => {
            onClearRestoreTarget();
            onOpenImportDialog();
          }}
        />
      )}

      <ImportArchiveDialog
        open={importDialogOpen}
        accounts={accounts}
        initialFolderPath={importDialogPath}
        autoScanOnOpen={importDialogAutoScan}
        onOpenChange={onImportDialogOpenChange}
        onImported={async () => {
          await onFetchAccounts({ silent: true });
          onBumpChatRefresh();
        }}
      />

      <DeleteAccountDialog
        open={Boolean(resolvedDeleteTarget)}
        account={resolvedDeleteTarget}
        onOpenChange={(open) => {
          if (!open) onClearDeleteTarget();
        }}
        onDeleted={onAccountDeleted}
      />

      <RedundantDirsCleanupDialog
        open={pendingPostImportDirs.length > 0}
        dirs={pendingPostImportDirs}
        onOpenChange={(open) => {
          if (!open) setPendingPostImportDirs([]);
        }}
        onCompleted={async () => {
          setPendingPostImportDirs([]);
          await onFetchAccounts({ silent: true });
          onBumpChatRefresh();
        }}
      />
    </>
  );
}
