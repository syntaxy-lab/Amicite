import { useState } from "react";
import {
  FileArchive,
  Laptop,
  Loader2,
  Lock,
  LogIn,
  LogOut,
  MessageSquareText,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  UploadCloud,
} from "lucide-react";
import { AccountAvatarWithStatus } from "@/components/AccountAvatarWithStatus";
import { LogoutConfirmDialog } from "@/components/LogoutConfirmDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { SegmentedBackupProgress } from "@/components/SegmentedBackupProgress";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { StorageCacheBanner } from "@/components/StorageCacheBanner";
import { formatBytes, formatEta, formatUnixTime, isAccountOnline } from "@/lib/api";
import {
  ACCOUNT_COUNT_STORAGE_KEY,
  BRAND_LOGO_PATH,
  BRAND_NAME,
  TASK_STATUS,
} from "@/lib/constants";
import type { WxAccount } from "@/types/amicite";

interface HomePageProps {
  accounts: WxAccount[];
  loading: boolean;
  listReady: boolean;
  deviceName?: string;
  onRefresh: () => Promise<void>;
  onPrewarmLogin?: (wxid?: string) => void;
  onStartAddAccount: () => void;
  onStartBackup: (account: WxAccount) => void;
  onStartRestore: (account: WxAccount) => void;
  onReloginAccount: (account: WxAccount) => void;
  onLogoutAccount: (account: WxAccount) => Promise<void>;
  onStartImport: (suggestedPath?: string) => void;
  onOpenChat: (account: WxAccount) => void;
  onOpenDelete: (account: WxAccount) => void;
}

export function HomePage({
  accounts,
  loading,
  listReady,
  deviceName,
  onRefresh,
  onPrewarmLogin: _onPrewarmLogin,
  onStartAddAccount,
  onStartBackup,
  onStartRestore,
  onReloginAccount,
  onLogoutAccount,
  onStartImport,
  onOpenChat,
  onOpenDelete,
}: HomePageProps) {
  const [logoutTarget, setLogoutTarget] = useState<WxAccount | null>(null);
  const isSingleAccount = accounts.length === 1;
  const skeletonCount = (() => {
    try {
      const saved = Number.parseInt(
        localStorage.getItem(ACCOUNT_COUNT_STORAGE_KEY) || "",
        10
      );
      if (Number.isFinite(saved) && saved >= 2) {
        return Math.min(saved, 4);
      }
    } catch {
      // ignore storage failure
    }
    return 1;
  })();

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-2xl font-bold tracking-tight">我的账号</h1>
          {deviceName && (
            <Badge variant="outline" className="gap-1.5 font-normal text-muted-foreground">
              <Laptop className="size-3" />
              {deviceName}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="icon"
                onClick={() => void onRefresh()}
                disabled={loading}
                aria-label="刷新账号列表"
              >
                <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>刷新</TooltipContent>
          </Tooltip>

          <Button onClick={onStartAddAccount}>
            <Plus className="size-4" />
            新增微信号
          </Button>
        </div>
      </div>

      <StorageCacheBanner
        variant="banner"
        refreshSignal={
          accounts.reduce((sum, acc) => sum + (acc.last_time ?? 0), 0) + accounts.length * 2
        }
        onCleaned={() => onRefresh()}
        onReviewMigration={(dirPath) => onStartImport(dirPath)}
      />

      {!listReady ? (
        <div
          className={
            skeletonCount === 1
              ? "grid grid-cols-1 gap-4"
              : "grid grid-cols-1 lg:grid-cols-2 gap-4"
          }
        >
          {Array.from({ length: skeletonCount }).map((_, idx) => (
            <Card key={idx} className="justify-between gap-4 overflow-hidden py-0 pt-5">
              <CardHeader>
                <div className="flex items-center gap-3.5 min-w-0">
                  <Skeleton className="size-12 rounded-xl shrink-0" />
                  <div className="space-y-2 min-w-0 flex-1">
                    <Skeleton className="h-4 w-28" />
                    <Skeleton className="h-3 w-44" />
                  </div>
                </div>
                <CardAction className="self-center">
                  <Skeleton className="h-8 w-24 rounded-md" />
                </CardAction>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid grid-cols-3 gap-3 rounded-xl bg-muted/50 px-3.5 py-2.5">
                  {[0, 1, 2].map((col) => (
                    <div key={col} className="space-y-1.5">
                      <Skeleton className="h-3 w-12" />
                      <Skeleton className="h-3.5 w-20" />
                    </div>
                  ))}
                </div>
              </CardContent>
              <CardFooter className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-6 py-3 [.border-t]:pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Skeleton className="h-8 w-20" />
                  <Skeleton className="h-8 w-20" />
                  <Skeleton className="h-8 w-20" />
                  <Skeleton className="h-8 w-20" />
                </div>
                <div className="flex items-center gap-1">
                  <Skeleton className="size-8" />
                  <Skeleton className="h-8 w-14" />
                </div>
              </CardFooter>
            </Card>
          ))}
        </div>
      ) : accounts.length === 0 ? (
        <Card id="accountListEmpty" className="py-0">
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyMedia>
                <img
                  src={BRAND_LOGO_PATH}
                  alt={BRAND_NAME}
                  draggable={false}
                  className="size-12 rounded-2xl shadow-xs pointer-events-none"
                />
              </EmptyMedia>
              <EmptyTitle>欢迎使用 {BRAND_NAME}</EmptyTitle>
              <EmptyDescription>
                暂无存档账号，可扫码接入微信号进行增量备份与回传，或导入本地 .tar.gz / .db 备份包
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2.5">
              <Button
                size="lg"
                className="px-6"
                onClick={onStartAddAccount}
              >
                <Plus className="size-4" />
                扫码接入微信号
              </Button>
              <Button size="lg" variant="outline" className="px-6" onClick={() => onStartImport()}>
                <FileArchive className="size-4" />
                导入备份 (.tar.gz / .db)
              </Button>
            </EmptyContent>
          </Empty>
        </Card>
      ) : (
        <div
          className={
            isSingleAccount
              ? "grid grid-cols-1 gap-4"
              : "grid grid-cols-1 lg:grid-cols-2 gap-4"
          }
        >
          {accounts.map((acc) => {
            const displayName = acc.nickname || "微信用户";
            const isOnline = isAccountOnline(acc);
            const needsRelogin = acc.conn_state === "reauth_required";
            const isBackingUp = acc.backup_status === TASK_STATUS.RUNNING;
            const isMigratingWxBackup = isBackingUp && acc.backup_stage === "wxbackup_import";
            const isRestoring = acc.restore_status === TASK_STATUS.RUNNING;
            const showThreeStageProgress = isBackingUp && !isMigratingWxBackup;
            const activePct = Math.round(
              (isBackingUp ? acc.backup_proc ?? 0 : isRestoring ? acc.restore_proc ?? 0 : 0) *
                100
            );

            return (
              <Card
                key={acc.wxid}
                className="justify-between gap-4 overflow-hidden py-0 pt-5"
              >
                <CardHeader>
                  <div className="flex items-center gap-3.5 min-w-0">
                    <AccountAvatarWithStatus
                      src={acc.head}
                      name={displayName}
                      online={isOnline}
                      needsRelogin={needsRelogin}
                      size="lg"
                    />

                    <div className="min-w-0">
                      <CardTitle className="text-base truncate">
                        {displayName}
                      </CardTitle>
                      <p className="text-xs text-muted-foreground font-mono truncate mt-1">
                        {acc.alias ? `微信号：${acc.alias}` : `ID：${acc.wxid}`}
                      </p>
                    </div>
                  </div>

                  <CardAction className="flex flex-wrap items-center justify-end gap-2 self-center">
                    {acc.have_pwd && (
                      <Badge variant="outline" className="gap-1 shrink-0">
                        <Lock className="size-3 text-primary" />
                        密码保护
                      </Badge>
                    )}
                    {!isOnline && (
                      <Button
                        size="sm"
                        onClick={() => onReloginAccount(acc)}
                      >
                        <LogIn className="size-3.5" />
                        {needsRelogin ? "扫码重登" : "扫码登录"}
                      </Button>
                    )}
                  </CardAction>
                </CardHeader>

                <CardContent className="space-y-3">
                  <div className="grid grid-cols-3 gap-3 rounded-xl bg-muted/50 px-3.5 py-2.5">
                    <div>
                      <p className="text-[11px] text-muted-foreground">上次备份</p>
                      <p className="mt-0.5 text-xs font-medium tabular-nums">
                        {acc.last_time ? formatUnixTime(acc.last_time) : "暂未备份"}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] text-muted-foreground">已归档记录</p>
                      <p className="mt-0.5 text-xs font-medium tabular-nums">
                        {acc.backup_sessions_count
                          ? `${acc.backup_sessions_count} 会话 · ${acc.backup_messages_count ?? 0} 条`
                          : acc.have_chat
                          ? "已归档"
                          : "0 会话"}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] text-muted-foreground">数据体积</p>
                      <p className="mt-0.5 text-xs font-medium tabular-nums">
                        {acc.last_size ? formatBytes(acc.last_size) : "0 B"}
                      </p>
                    </div>
                  </div>

                  {(isBackingUp || isRestoring) && (
                    <div className="space-y-2 rounded-xl border bg-primary/5 px-3.5 py-2.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="flex items-center gap-1.5 text-primary font-medium truncate">
                          {(isBackingUp || isRestoring) && (
                            <Loader2 className="size-3.5 animate-spin shrink-0" />
                          )}
                          <span className="truncate">
                            {(isBackingUp ? acc.backup_msg : acc.restore_msg) || "正在处理..."}
                          </span>
                        </span>
                        <span className="text-muted-foreground tabular-nums shrink-0">
                          {isBackingUp && (acc.speed_bps ?? 0) > 0
                            ? `${formatBytes(acc.speed_bps)}/s`
                            : ""}
                          {isBackingUp && (acc.speed_bps ?? 0) > 0 && (acc.eta_ms ?? 0) > 0
                            ? " · "
                            : ""}
                          {isBackingUp && (acc.eta_ms ?? 0) > 0
                            ? formatEta(acc.eta_ms)
                            : ""}
                          {!showThreeStageProgress
                            ? `${(isBackingUp && ((acc.speed_bps ?? 0) > 0 || (acc.eta_ms ?? 0) > 0)) ? " · " : ""}${activePct}%`
                            : ""}
                        </span>
                      </div>
                      {showThreeStageProgress ? (
                        <SegmentedBackupProgress
                          compact
                          progress={{
                            stage: acc.backup_stage,
                            remote_phase: acc.remote_phase,
                            stage_fetch_proc: acc.stage_fetch_proc,
                            stage_transfer_proc: acc.stage_transfer_proc,
                            stage_parse_proc: acc.stage_parse_proc,
                            stage_sync_proc: acc.stage_sync_proc,
                            stage_index_proc: acc.stage_index_proc,
                          }}
                        />
                      ) : (
                        <Progress value={activePct} />
                      )}
                    </div>
                  )}
                </CardContent>

                <CardFooter className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-6 py-3 [.border-t]:pt-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onOpenChat(acc)}
                    >
                      <MessageSquareText className="size-3.5" />
                      聊天记录
                    </Button>

                    {isOnline ? (
                      <Button
                        size="sm"
                        disabled={isMigratingWxBackup}
                        onClick={() => onStartBackup(acc)}
                      >
                        <UploadCloud className="size-3.5" />
                        {isBackingUp && !isMigratingWxBackup ? "备份进度" : "增量备份"}
                      </Button>
                    ) : (
                      acc.have_chat && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={isMigratingWxBackup}
                          onClick={() => onStartBackup(acc)}
                        >
                          <UploadCloud className="size-3.5" />
                          增量备份
                        </Button>
                      )
                    )}

                    <Button
                      variant="outline"
                      size="sm"
                      disabled={isMigratingWxBackup}
                      onClick={() => onStartRestore(acc)}
                    >
                      <RotateCcw className="size-3.5" />
                      {isRestoring ? "回传进度" : "传回手机"}
                    </Button>

                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onStartImport()}
                    >
                      {isMigratingWxBackup ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <FileArchive className="size-3.5" />
                      )}
                      {isMigratingWxBackup ? `迁移中 ${activePct}%` : "导入备份"}
                    </Button>
                  </div>

                  <div className="flex items-center gap-1">
                    {isOnline && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8 text-muted-foreground hover:text-foreground"
                            onClick={() => setLogoutTarget(acc)}
                            aria-label="退出登录"
                          >
                            <LogOut className="size-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>退出登录</TooltipContent>
                      </Tooltip>
                    )}

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive px-2.5"
                          onClick={() => onOpenDelete(acc)}
                        >
                          <Trash2 className="size-3.5" />
                          <span>删除</span>
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>删除账号或本地备份</TooltipContent>
                    </Tooltip>
                  </div>
                </CardFooter>
              </Card>
            );
          })}
        </div>
      )}

      <LogoutConfirmDialog
        account={logoutTarget}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setLogoutTarget(null);
        }}
        onConfirmLogout={onLogoutAccount}
      />
    </div>
  );
}
