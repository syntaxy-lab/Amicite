import { useState } from "react";
import {
  ArrowLeft,
  Download,
  Loader2,
  LogIn,
  LogOut,
  RefreshCw,
  RotateCcw,
  UploadCloud,
} from "lucide-react";
import { LogoutConfirmDialog } from "@/components/LogoutConfirmDialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { SegmentedBackupProgress } from "@/components/SegmentedBackupProgress";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatBytes, formatEta, isAccountOnline } from "@/lib/api";
import { TASK_STATUS } from "@/lib/constants";
import type { WxAccount } from "@/types/amicite";

interface ChatWorkbenchHeaderProps {
  account: WxAccount;
  sessionsLoaded: boolean;
  loading: boolean;
  allSessionsCount: number;
  sessionsTotal: number;
  totalBackedMessages: number;
  activeTabRefreshing: boolean;
  onBack: () => void;
  onRequestLogin?: (account: WxAccount) => void;
  onRequestLogout?: (account: WxAccount) => Promise<void> | void;
  onRequestBackup?: (account: WxAccount) => void;
  onRequestRestore?: (account: WxAccount) => void;
  onOpenExport: () => void;
  onRefresh: () => void;
}

export function ChatWorkbenchHeader({
  account,
  sessionsLoaded,
  loading,
  allSessionsCount,
  sessionsTotal,
  totalBackedMessages,
  activeTabRefreshing,
  onBack,
  onRequestLogin,
  onRequestLogout,
  onRequestBackup,
  onRequestRestore,
  onOpenExport,
  onRefresh,
}: ChatWorkbenchHeaderProps) {
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const online = isAccountOnline(account);
  const needsRelogin = account.conn_state === "reauth_required";
  const isBackingUp = account.backup_status === TASK_STATUS.RUNNING;
  const backupPct = Math.max(0, Math.min(100, Math.round((account.backup_proc ?? 0) * 100)));
  const backupStageLabel =
    account.backup_stage === "waiting_phone"
      ? "等待手机确认"
      : account.backup_stage === "fetching"
      ? "手机传输与解析"
      : account.backup_stage === "syncing"
      ? "写入本地库"
      : account.backup_stage === "indexing"
      ? "建立全文索引"
      : "同步中";

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-card px-4 py-3 shadow-2xs shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <Button variant="outline" size="sm" onClick={onBack} className="shrink-0">
            <ArrowLeft className="size-4" />
            <span className="hidden sm:inline">账号列表</span>
          </Button>
          <Separator orientation="vertical" className="h-6 hidden sm:block" />
          <div className="flex items-center gap-2.5 min-w-0">
            <Avatar className="size-9 rounded-xl border shrink-0">
              <AvatarImage src={account.head} />
              <AvatarFallback className="rounded-xl text-sm font-semibold bg-primary/10 text-primary">
                {(account.nickname || "微").slice(0, 1)}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <p className="text-sm font-semibold leading-none truncate">
                  {account.nickname || account.wxid}
                </p>
                <Badge
                  variant={isAccountOnline(account) ? "success" : "secondary"}
                  className="text-[10px] px-1.5 py-0"
                >
                  {isAccountOnline(account) ? "在线" : "离线查阅"}
                </Badge>
              </div>
              <p className="text-[11px] text-muted-foreground mt-1 tabular-nums">
                {!sessionsLoaded && loading ? (
                  account.backup_sessions_count ? (
                    <>
                      已归档 {account.backup_sessions_count} 个会话 ·{" "}
                      {(account.backup_messages_count ?? 0).toLocaleString()} 条消息 · 正在加载...
                    </>
                  ) : (
                    "正在加载会话列表..."
                  )
                ) : (
                  <>
                    已归档 {Math.max(allSessionsCount, sessionsTotal)} 个会话 ·{" "}
                    {totalBackedMessages.toLocaleString()} 条消息
                  </>
                )}
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!online && onRequestLogin && (
            <Button
              size="sm"
              onClick={() => onRequestLogin(account)}
            >
              <LogIn className="size-3.5" />
              {needsRelogin ? "扫码重登" : "扫码登录"}
            </Button>
          )}

          {online && onRequestLogout && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setLogoutConfirmOpen(true)}
            >
              <LogOut className="size-3.5" />
              退出登录
            </Button>
          )}

          {onRequestBackup && (
            <Button
              variant={isBackingUp ? "default" : "outline"}
              size="sm"
              onClick={() => onRequestBackup(account)}
            >
              {isBackingUp ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <UploadCloud className="size-3.5 text-primary" />
              )}
              {isBackingUp ? `备份中 ${backupPct}%` : "选择备份"}
            </Button>
          )}

          {onRequestRestore && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onRequestRestore(account)}
            >
              <RotateCcw className="size-3.5" />
              传回手机
            </Button>
          )}

          <Button variant="secondary" size="sm" onClick={onOpenExport}>
            <Download className="size-3.5" />
            导出记录
          </Button>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                onClick={onRefresh}
                disabled={activeTabRefreshing}
                aria-label="刷新数据"
              >
                <RefreshCw className={`size-3.5 ${activeTabRefreshing ? "animate-spin" : ""}`} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>刷新当前页面数据</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {isBackingUp && (
        <div className="rounded-xl border border-primary/25 bg-primary/5 px-4 py-2.5 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="size-3.5 animate-spin text-primary shrink-0" />
              <span className="text-xs font-medium text-foreground truncate">
                {account.backup_msg || "正在同步手机端聊天记录..."}
              </span>
              <Badge variant="secondary" className="text-[10px] px-1.5 py-0 shrink-0">
                {backupStageLabel}
              </Badge>
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              {((account.speed_bps ?? 0) > 0 || (account.eta_ms ?? 0) > 0) && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {(account.speed_bps ?? 0) > 0 ? `${formatBytes(account.speed_bps)}/s` : ""}
                  {(account.speed_bps ?? 0) > 0 && (account.eta_ms ?? 0) > 0 ? " · " : ""}
                  {(account.eta_ms ?? 0) > 0 ? formatEta(account.eta_ms) : ""}
                </span>
              )}
              {onRequestBackup && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => onRequestBackup(account)}
                >
                  查看详情
                </Button>
              )}
            </div>
          </div>
          <SegmentedBackupProgress
            compact
            className="mt-2"
            progress={{
              stage: account.backup_stage,
              remote_phase: account.remote_phase,
              stage_fetch_proc: account.stage_fetch_proc,
              stage_transfer_proc: account.stage_transfer_proc,
              stage_parse_proc: account.stage_parse_proc,
              stage_sync_proc: account.stage_sync_proc,
              stage_index_proc: account.stage_index_proc,
            }}
          />
        </div>
      )}

      {onRequestLogout && (
        <LogoutConfirmDialog
          account={logoutConfirmOpen ? account : null}
          onOpenChange={setLogoutConfirmOpen}
          onConfirmLogout={onRequestLogout}
        />
      )}
    </>
  );
}
