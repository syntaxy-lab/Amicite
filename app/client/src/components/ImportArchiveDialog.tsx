import {
  FileArchive,
  FolderSearch,
  HardDriveDownload,
  Loader2,
  Square,
  Upload,
} from "lucide-react";
import { FolderPickerDialog } from "@/components/FolderPickerDialog";
import { ArchiveUploadTab } from "@/components/import/ArchiveUploadTab";
import { useImportArchiveState } from "@/components/import/useImportArchiveState";
import { WxBackupMigrateTab } from "@/components/import/WxBackupMigrateTab";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ImportArchiveResult, WxAccount } from "@/types/amicite";

interface ImportArchiveDialogProps {
  open: boolean;
  accounts?: WxAccount[];
  initialFolderPath?: string;
  autoScanOnOpen?: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (result?: ImportArchiveResult) => Promise<void> | void;
}

export function ImportArchiveDialog({
  open,
  accounts = [],
  initialFolderPath,
  autoScanOnOpen = false,
  onOpenChange,
  onImported,
}: ImportArchiveDialogProps) {
  const s = useImportArchiveState({
    open,
    accounts,
    initialFolderPath,
    autoScanOnOpen,
    onOpenChange,
    onImported,
  });

  return (
    <>
      <Dialog open={open} onOpenChange={s.handleOpenChange}>
        <DialogContent className="sm:max-w-[580px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <HardDriveDownload className="size-4 text-primary" />
              导入历史备份数据
            </DialogTitle>
            <DialogDescription>
              支持免密钥直读 <span className="font-medium text-foreground">iPhone 访达本地未加密备份</span>、扫描原「微备份」文件夹自动迁移，或导入兰言{" "}
              <span className="font-mono text-foreground">.tar.gz</span> /{" "}
              <span className="font-mono text-foreground">.db</span> 归档文件。
            </DialogDescription>
          </DialogHeader>

          <Tabs
            value={s.activeTab}
            onValueChange={(v) => s.setActiveTab(v === "archive" ? "archive" : "wxbackup")}
            className="space-y-3"
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger
                value="wxbackup"
                disabled={s.uploading || s.isArchiveServerRunning || s.migrating}
              >
                <FolderSearch className="size-3.5" />
                iPhone 备份 / 微备份目录
              </TabsTrigger>
              <TabsTrigger
                value="archive"
                disabled={
                  s.uploading ||
                  s.isArchiveServerRunning ||
                  s.migrating ||
                  s.hasRunningWxBackup
                }
              >
                <FileArchive className="size-3.5" />
                兰言迁移包 / .db
              </TabsTrigger>
            </TabsList>

            <TabsContent value="wxbackup" className="space-y-3.5">
              <WxBackupMigrateTab
                inLiveWxBackupView={s.inLiveWxBackupView}
                trackedRows={s.trackedRows}
                cancellingWxids={s.cancellingWxids}
                allWxBackupFinished={s.allWxBackupFinished}
                wxBackupErrorRows={s.wxBackupErrorRows}
                wxBackupCancelledRows={s.wxBackupCancelledRows}
                wxBackupCompletedRows={s.wxBackupCompletedRows}
                folderPath={s.folderPath}
                isBusy={s.isBusy}
                migrating={s.migrating}
                scanning={s.scanning}
                scanError={s.scanError}
                scanHints={s.scanHints}
                scannedPath={s.scannedPath}
                scannedAccounts={s.scannedAccounts}
                selectedWxids={s.selectedWxids}
                mediaMode={s.mediaMode}
                migrateError={s.migrateError}
                migrateResult={s.migrateResult}
                redundantSourceDirs={s.redundantSourceDirs}
                checkingRedundantSources={s.checkingRedundantSources}
                autoPromptCleanupNonce={s.autoPromptCleanupNonce}
                onFolderPathChange={s.setFolderPath}
                onOpenFolderPicker={() => s.setFolderPickerOpen(true)}
                onScanFolder={(overridePath) => void s.handleScanFolder(overridePath)}
                onToggleWxid={s.toggleWxid}
                onMediaModeChange={s.setMediaMode}
                onCancelWxBackup={(wxids) => void s.handleCancelWxBackup(wxids)}
                onRedundantSourcesCleaned={s.handleRedundantSourcesCleaned}
              />
            </TabsContent>

            <TabsContent value="archive" className="space-y-4">
              <ArchiveUploadTab
                selectedFile={s.selectedFile}
                dragOver={s.dragOver}
                isRawDbFile={s.isRawDbFile}
                wxidOverride={s.wxidOverride}
                nicknameOverride={s.nicknameOverride}
                uploading={s.uploading}
                uploadPct={s.uploadPct}
                isArchiveServerRunning={s.isArchiveServerRunning}
                archiveJob={s.archiveJob}
                errorMsg={s.errorMsg}
                result={s.result}
                onDragOverChange={s.setDragOver}
                onPickFile={s.handlePickFile}
                onWxidOverrideChange={s.setWxidOverride}
                onNicknameOverrideChange={s.setNicknameOverride}
              />
            </TabsContent>
          </Tabs>

          <DialogFooter className="gap-2 sm:justify-between">
            {s.activeTab === "wxbackup" && s.hasRunningWxBackup ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className="text-destructive border-destructive/30 hover:bg-destructive/10 hover:text-destructive"
                  disabled={Object.keys(s.cancellingWxids).length > 0}
                  onClick={() => void s.handleCancelWxBackup()}
                >
                  {Object.keys(s.cancellingWxids).length > 0 ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Square className="size-4" />
                  )}
                  取消迁移
                </Button>
                <Button type="button" onClick={s.handleBackgroundContinue}>
                  转入后台继续
                </Button>
              </>
            ) : s.activeTab === "archive" && s.isArchiveServerRunning ? (
              <>
                <div />
                <Button type="button" onClick={s.handleBackgroundContinue}>
                  转入后台继续
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="outline"
                  disabled={s.uploading || s.migrating}
                  onClick={() => s.handleOpenChange(false)}
                >
                  {(
                    s.activeTab === "wxbackup"
                      ? s.migrateResult || s.allWxBackupFinished
                      : s.result
                  )
                    ? "完成"
                    : "关闭"}
                </Button>

                {s.activeTab === "wxbackup" && !s.migrateResult && !s.inLiveWxBackupView && (
                  <Button
                    disabled={s.migrating || s.scanning || s.selectedWxids.length === 0}
                    onClick={() => void s.handleStartWxBackupMigrate()}
                  >
                    {s.migrating ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        提交任务中...
                      </>
                    ) : (
                      <>
                        <HardDriveDownload className="size-4" />
                        开始迁移导入
                      </>
                    )}
                  </Button>
                )}

                {s.activeTab === "archive" && !s.result && !s.isArchiveServerRunning && (
                  <Button
                    disabled={s.uploading || !s.selectedFile}
                    onClick={() => void s.handleStartArchiveImport()}
                  >
                    {s.uploading ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        上传中...
                      </>
                    ) : (
                      <>
                        <Upload className="size-4" />
                        开始导入
                      </>
                    )}
                  </Button>
                )}
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <FolderPickerDialog
        open={s.folderPickerOpen}
        initialPath={s.folderPath || "~"}
        title="选择 iPhone 访达备份目录或微备份目录"
        description="可选择 Mac 默认 iPhone 本地备份目录 (MobileSync/Backup) 或原微备份 WeChatFiles 目录"
        onOpenChange={s.setFolderPickerOpen}
        onSelect={(picked) => {
          s.setFolderPath(picked);
          void s.handleScanFolder(picked);
        }}
      />
    </>
  );
}
