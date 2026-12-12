import { DeleteAccountDialog } from "@/components/DeleteAccountDialog";
import { ImportArchiveDialog } from "@/components/ImportArchiveDialog";
import { LoginDialog, type LoginModalTarget } from "@/components/LoginDialog";
import { PasswordDialog } from "@/components/PasswordDialog";
import { RestoreDialog } from "@/components/RestoreDialog";
import { SelectiveBackupDialog } from "@/components/SelectiveBackupDialog";
import type { PasswordDialogState } from "@/hooks/useAppController";
import type { WxAccount } from "@/types/amicite";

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
    </>
  );
}
