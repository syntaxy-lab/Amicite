import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FolderOpen,
  Loader2,
  Square,
  Trash2,
} from "lucide-react";
import { RedundantDirsCleanupDialog } from "@/components/RedundantDirsCleanupDialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import { formatBytes, formatEta, formatUnixTime } from "@/lib/api";
import { TASK_STATUS } from "@/lib/constants";
import type { RedundantImportedDir, WxBackupImportResponse, WxBackupScanAccount } from "@/types/amicite";

export interface TrackedWxBackupTarget {
  wxid: string;
  nickname: string;
  messages_count: number;
}

export interface TargetSnapshot {
  status: number;
  stage: string;
  proc: number;
  msg: string;
  sessions_count: number;
  messages_count: number;
  speed_bps: number;
  eta_ms: number;
  sawRunning: boolean;
}

export interface TrackedWxBackupRow {
  wxid: string;
  nickname: string;
  snapshot: TargetSnapshot;
}

function getWxBackupPhaseLabel(snapshot: TargetSnapshot): string {
  if (snapshot.status === TASK_STATUS.COMPLETED) return "已完成";
  if (snapshot.status === TASK_STATUS.ERROR) return "迁移失败";
  if (snapshot.status === TASK_STATUS.CANCELLED) return "已取消";
  const msg = snapshot.msg || "";
  if (msg.includes("索引") || msg.includes("FTS")) return "重建索引";
  if (msg.includes("媒体") || msg.includes("复制") || msg.includes("扫描")) return "整理媒体";
  if (msg.includes("消息") || msg.includes("会话")) return "导入消息";
  if (msg.includes("准备") || msg.includes("队列")) return "准备队列";
  return "正在迁移";
}

interface WxBackupMigrateTabProps {
  inLiveWxBackupView: boolean;
  trackedRows: TrackedWxBackupRow[];
  cancellingWxids: Record<string, boolean>;
  allWxBackupFinished: boolean;
  wxBackupErrorRows: TrackedWxBackupRow[];
  wxBackupCancelledRows: TrackedWxBackupRow[];
  wxBackupCompletedRows: TrackedWxBackupRow[];
  folderPath: string;
  isBusy: boolean;
  migrating: boolean;
  scanning: boolean;
  scanError: string;
  scanHints: string[];
  scannedPath: string;
  scannedAccounts: WxBackupScanAccount[];
  selectedWxids: string[];
  mediaMode: "copy" | "reference";
  migrateError: string;
  migrateResult: WxBackupImportResponse | null;
  redundantSourceDirs?: RedundantImportedDir[];
  checkingRedundantSources?: boolean;
  autoPromptCleanupNonce?: number;
  onFolderPathChange: (value: string) => void;
  onOpenFolderPicker: () => void;
  onScanFolder: (overridePath?: string) => void;
  onToggleWxid: (wxid: string, checked: boolean) => void;
  onMediaModeChange: (mode: "copy" | "reference") => void;
  onCancelWxBackup: (targetWxids?: string[]) => void;
  onRedundantSourcesCleaned?: (removedPaths: string[]) => void | Promise<void>;
}

export function WxBackupMigrateTab({
  inLiveWxBackupView,
  trackedRows,
  cancellingWxids,
  allWxBackupFinished,
  wxBackupErrorRows,
  wxBackupCancelledRows,
  wxBackupCompletedRows,
  folderPath,
  isBusy,
  migrating,
  scanning,
  scanError,
  scanHints,
  scannedPath,
  scannedAccounts,
  selectedWxids,
  mediaMode,
  migrateError,
  migrateResult,
  redundantSourceDirs = [],
  checkingRedundantSources = false,
  autoPromptCleanupNonce = 0,
  onFolderPathChange,
  onOpenFolderPicker,
  onScanFolder,
  onToggleWxid,
  onMediaModeChange,
  onCancelWxBackup,
  onRedundantSourcesCleaned,
}: WxBackupMigrateTabProps) {
  const [cleanupDialogOpen, setCleanupDialogOpen] = useState(false);

  useEffect(() => {
    if (autoPromptCleanupNonce > 0 && redundantSourceDirs.length > 0) {
      setCleanupDialogOpen(true);
    }
  }, [autoPromptCleanupNonce, redundantSourceDirs.length]);

  const redundantBanner =
    redundantSourceDirs.length > 0 ? (
      <Alert variant="info">
        <Trash2 className="size-4" />
        <AlertTitle className="flex flex-wrap items-center justify-between gap-2">
          <span>已识别可清理的原微备份目录</span>
          <Button
            type="button"
            size="xs"
            variant="destructive"
            onClick={() => setCleanupDialogOpen(true)}
          >
            <Trash2 className="size-3.5" />
            一键删除原备份目录
          </Button>
        </AlertTitle>
        <AlertDescription className="space-y-1 text-xs">
          <p>
            以下原目录中的数据、索引与媒体文件已全部确认归档至兰言独立存储目录，可安全删除：
          </p>
          {redundantSourceDirs.map((dir) => (
            <p key={dir.path} className="flex flex-wrap items-center gap-1.5">
              <code className="font-mono break-all rounded bg-background/60 px-1 py-0.5 text-[11px] text-foreground">
                {dir.path}
              </code>
              <span className="tabular-nums text-muted-foreground">
                （{formatBytes(dir.logical_bytes)}，可释放 {formatBytes(dir.disk_freeable_bytes)}）
              </span>
            </p>
          ))}
        </AlertDescription>
      </Alert>
    ) : checkingRedundantSources ? (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        正在核验原微备份目录是否已可安全删除...
      </p>
    ) : null;

  const redundantDialog = (
    <RedundantDirsCleanupDialog
      open={cleanupDialogOpen && redundantSourceDirs.length > 0}
      dirs={redundantSourceDirs}
      onOpenChange={setCleanupDialogOpen}
      onCompleted={async () => {
        await onRedundantSourcesCleaned?.(redundantSourceDirs.map((d) => d.path));
      }}
    />
  );

  if (inLiveWxBackupView) {
    return (
      <div className="space-y-3">
        <ScrollArea className="max-h-72 pr-1">
          <div className="space-y-2.5">
            {trackedRows.map((row) => {
              const { snapshot } = row;
              const pct = Math.max(
                0,
                Math.min(100, Math.round((snapshot.proc ?? 0) * 100))
              );
              const isRowRunning = snapshot.status === TASK_STATUS.RUNNING;
              const isCancellingRow = Boolean(cancellingWxids[row.wxid]);
              return (
                <div
                  key={row.wxid}
                  className="rounded-xl border bg-primary/5 p-3.5 space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-foreground truncate">
                          {row.nickname}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {row.wxid}
                        </span>
                        <Badge
                          variant={
                            snapshot.status === TASK_STATUS.ERROR
                              ? "destructive"
                              : snapshot.status === TASK_STATUS.COMPLETED
                              ? "default"
                              : "secondary"
                          }
                          className="text-[10px]"
                        >
                          {getWxBackupPhaseLabel(snapshot)}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground mt-1 truncate">
                        {snapshot.msg}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-sm font-bold text-primary tabular-nums">
                        {pct}%
                      </span>
                      {isRowRunning && trackedRows.length > 1 && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={isCancellingRow}
                          aria-label={`取消迁移 ${row.nickname}`}
                          onClick={() => onCancelWxBackup([row.wxid])}
                        >
                          {isCancellingRow ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <Square className="size-3" />
                          )}
                          取消
                        </Button>
                      )}
                    </div>
                  </div>

                  <Progress value={pct} />

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                    <span>
                      {snapshot.sessions_count > 0
                        ? `${snapshot.sessions_count.toLocaleString()} 个会话 · `
                        : ""}
                      {snapshot.messages_count.toLocaleString()} 条消息
                    </span>
                    <span>
                      {snapshot.speed_bps > 0
                        ? `${formatBytes(snapshot.speed_bps)}/s`
                        : ""}
                      {snapshot.speed_bps > 0 && snapshot.eta_ms > 0 ? " · " : ""}
                      {snapshot.eta_ms > 0 ? formatEta(snapshot.eta_ms) : ""}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </ScrollArea>

        {allWxBackupFinished &&
          wxBackupErrorRows.length === 0 &&
          wxBackupCancelledRows.length === 0 &&
          wxBackupCompletedRows.length > 0 && (
            <>
              <Alert variant="success">
                <CheckCircle2 className="size-4" />
                <AlertTitle>微备份数据迁移完成</AlertTitle>
                <AlertDescription className="space-y-1">
                  {wxBackupCompletedRows.map((row) => (
                    <p key={row.wxid} className="text-xs tabular-nums">
                      <strong className="text-foreground">{row.nickname}</strong>{" "}
                      <span className="font-mono text-muted-foreground">
                        ({row.wxid})
                      </span>
                      ：共{" "}
                      {row.snapshot.sessions_count.toLocaleString()} 个会话、
                      {row.snapshot.messages_count.toLocaleString()} 条消息
                    </p>
                  ))}
                </AlertDescription>
              </Alert>
              {redundantBanner}
            </>
          )}

        {wxBackupErrorRows.length > 0 && (
          <Alert variant="destructive">
            <AlertCircle className="size-4" />
            <AlertTitle>迁移未成功</AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              {wxBackupErrorRows.map((row) => (
                <p key={row.wxid}>
                  {row.nickname}：{row.snapshot.msg}
                </p>
              ))}
            </AlertDescription>
          </Alert>
        )}

        {allWxBackupFinished &&
          wxBackupErrorRows.length === 0 &&
          wxBackupCancelledRows.length > 0 && (
            <Alert variant="warning">
              <AlertCircle className="size-4" />
              <AlertTitle>迁移已取消</AlertTitle>
              <AlertDescription className="text-xs">
                已取消当前微备份迁移任务，已完成写入的数据已安全保留。
              </AlertDescription>
            </Alert>
          )}
          {redundantDialog}
      </div>
    );
  }

  return (
    <>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor="wxbackup-folder-input" className="text-xs">
            备份文件夹路径（支持 iPhone 访达本地备份目录 或 原微备份 WeChatFiles）
          </Label>
          <button
            type="button"
            disabled={migrating || scanning}
            onClick={() => {
              const iosDefault = "~/Library/Application Support/MobileSync/Backup";
              onFolderPathChange(iosDefault);
              onScanFolder(iosDefault);
            }}
            className="text-[11px] font-medium text-primary hover:underline disabled:opacity-50"
          >
            一键填入 Mac 默认 iPhone 备份目录
          </button>
        </div>
        <div className="flex items-center gap-2">
          <Input
            id="wxbackup-folder-input"
            value={folderPath}
            onChange={(e) => onFolderPathChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isBusy) {
                e.preventDefault();
                onScanFolder();
              }
            }}
            placeholder="~/Library/Application Support/MobileSync/Backup 或 /path/to/WeChatFiles"
            className="font-mono text-xs"
            disabled={migrating || scanning}
          />
          <Button
            type="button"
            variant="outline"
            disabled={migrating || scanning}
            onClick={onOpenFolderPicker}
          >
            <FolderOpen className="size-4" />
            浏览
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={migrating || scanning || !folderPath.trim()}
            onClick={() => onScanFolder()}
          >
            {scanning ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                扫描中
              </>
            ) : (
              "扫描识别"
            )}
          </Button>
        </div>
      </div>

      {scanError && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>扫描失败</AlertTitle>
          <AlertDescription>{scanError}</AlertDescription>
        </Alert>
      )}

      {scanHints.length > 0 && scannedAccounts.length === 0 && (
        <Alert>
          <AlertCircle className="size-4" />
          <AlertTitle>未检测到可迁移账号</AlertTitle>
          <AlertDescription className="space-y-1">
            {scanHints.map((h) => (
              <p key={h}>{h}</p>
            ))}
          </AlertDescription>
        </Alert>
      )}

      {scannedAccounts.length > 0 && !migrateResult && (
        <div className="space-y-3">
          {redundantBanner}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              已识别 {scannedAccounts.length} 个账号（已选 {selectedWxids.length} 个）
            </span>
            <span className="font-mono truncate max-w-[260px]" title={scannedPath}>
              {scannedPath}
            </span>
          </div>

          <ScrollArea className="max-h-48 rounded-xl border p-2.5">
            <div className="space-y-2">
              {scannedAccounts.map((acc) => {
                const checked = selectedWxids.includes(acc.wxid);
                const checkboxId = `wxbackup-acc-${acc.wxid}`;
                return (
                  <div
                    key={acc.wxid}
                    className="flex items-start gap-2.5 rounded-lg border bg-card p-2.5 transition-colors hover:bg-muted/30"
                  >
                    <Checkbox
                      id={checkboxId}
                      checked={checked}
                      disabled={migrating}
                      onCheckedChange={(v) => onToggleWxid(acc.wxid, v === true)}
                      className="mt-0.5"
                    />
                    <Label
                      htmlFor={checkboxId}
                      className="flex-1 min-w-0 cursor-pointer flex flex-col items-start gap-1 font-normal"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 w-full">
                        <span className="text-sm font-medium text-foreground truncate">
                          {acc.nickname || acc.wxid}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {acc.wxid}
                        </span>
                        {acc.source_kind === "ios_backup" && (
                          <Badge variant="outline" className="text-[10px] border-primary/40 text-primary">
                            iPhone 本地备份 · 免密钥
                          </Badge>
                        )}
                        {acc.already_exists && (
                          <Badge variant="secondary" className="text-[10px]">
                            增量合并（已有 {acc.existing_messages.toLocaleString()} 条）
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                        <span>{acc.sessions_count.toLocaleString()} 个会话</span>
                        <span>{acc.messages_count.toLocaleString()} 条消息</span>
                        <span>约 {formatBytes(acc.estimated_size_bytes)}</span>
                        {(acc.has_backup_media || acc.has_migration_media) && (
                          <span className="text-primary">含离线媒体文件</span>
                        )}
                        {acc.last_msg_time > 0 && (
                          <span>最新 {formatUnixTime(acc.last_msg_time)}</span>
                        )}
                      </div>
                    </Label>
                  </div>
                );
              })}
            </div>
          </ScrollArea>

          <div className="rounded-xl border bg-muted/20 p-3 space-y-2">
            <p className="text-xs font-medium text-foreground">媒体文件整理方式</p>
            <RadioGroup
              value={mediaMode}
              onValueChange={(v) => onMediaModeChange(v === "reference" ? "reference" : "copy")}
              disabled={migrating}
              className="grid gap-2"
            >
              <div className="flex items-start gap-2.5">
                <RadioGroupItem value="copy" id="wxbackup-media-copy" className="mt-0.5" />
                <Label
                  htmlFor="wxbackup-media-copy"
                  className="cursor-pointer flex flex-col items-start gap-0.5 font-normal"
                >
                  <span className="text-xs font-medium text-foreground">
                    复制到兰言独立存储目录（推荐）
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    仅提取聊天图片、语音、视频和文件，自动跳过加密临时块；后续可安全删除原微备份目录
                  </span>
                </Label>
              </div>
              <div className="flex items-start gap-2.5">
                <RadioGroupItem
                  value="reference"
                  id="wxbackup-media-ref"
                  className="mt-0.5"
                />
                <Label
                  htmlFor="wxbackup-media-ref"
                  className="cursor-pointer flex flex-col items-start gap-0.5 font-normal"
                >
                  <span className="text-xs font-medium text-foreground">
                    原地引用原目录媒体（零拷贝省空间）
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    仅迁移消息与通讯录到兰言数据库，附件继续直接读取原文件夹（适合大容量 NAS 原地挂载）
                  </span>
                </Label>
              </div>
            </RadioGroup>
          </div>
        </div>
      )}

      {migrating && (
        <Alert variant="info">
          <Loader2 className="size-4 animate-spin" />
          <AlertTitle>正在提交微备份迁移任务...</AlertTitle>
          <AlertDescription>
            正在校验目录与初始化迁移队列，请稍候。
          </AlertDescription>
        </Alert>
      )}

      {migrateError && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>迁移未成功</AlertTitle>
          <AlertDescription>{migrateError}</AlertDescription>
        </Alert>
      )}

      {migrateResult && (
        <>
          <Alert variant="success">
            <CheckCircle2 className="size-4" />
            <AlertTitle>微备份数据迁移完成</AlertTitle>
            <AlertDescription className="space-y-1.5">
              {(migrateResult.accounts ?? []).map((acc) => (
                <div key={acc.wxid} className="text-xs space-y-0.5">
                  <p>
                    账号：<strong className="text-foreground">{acc.nickname}</strong>{" "}
                    <span className="font-mono text-muted-foreground">({acc.wxid})</span>
                  </p>
                  <p className="tabular-nums text-muted-foreground">
                    共 {acc.sessions_count.toLocaleString()} 个会话、
                    {acc.messages_count.toLocaleString()} 条消息（本次新增{" "}
                    {acc.added_messages.toLocaleString()} 条
                    {acc.media_files_copied > 0
                      ? `，复制 ${acc.media_files_copied.toLocaleString()} 个媒体文件`
                      : acc.media_mode === "reference"
                      ? "，已关联原目录媒体"
                      : ""}
                    ）
                  </p>
                </div>
              ))}
            </AlertDescription>
          </Alert>
          {redundantBanner}
        </>
      )}
      {redundantDialog}
    </>
  );
}
