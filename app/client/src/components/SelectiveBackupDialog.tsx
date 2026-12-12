import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Loader2,
  MessageSquareText,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Square,
  UploadCloud,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { api, formatBytes, formatEta, isAccountOnline } from "@/lib/api";
import { TASK_STATUS } from "@/lib/constants";
import type {
  BackupProgressState,
  SelectableBackupSession,
  WxAccount,
} from "@/types/amicite";

interface SelectiveBackupDialogProps {
  open: boolean;
  account: WxAccount | null;
  onOpenChange: (open: boolean) => void;
  onBackupCompleted: () => Promise<void> | void;
  onOpenChat: (account: WxAccount) => void;
}

const PHONE_STEPS = [
  "打开手机微信，依次进入「我 → 设置 → 聊天 → 聊天记录迁移与备份 → 备份到电脑」（部分版本显示为「迁移到电脑」）。",
  "在手机端选择「选择聊天备份」（勾选所需联系人或群聊）或「全部备份」，并确认开始向本机传输。",
  "传输完成后，系统将自动基于本地历史水印完成增量去重入库与全文索引，无需手动切换备份模式。",
];

export function SelectiveBackupDialog({
  open,
  account,
  onOpenChange,
  onBackupCompleted,
  onOpenChat,
}: SelectiveBackupDialogProps) {
  const [loading, setLoading] = useState(false);
  const [sessions, setSessions] = useState<SelectableBackupSession[]>([]);
  const [progress, setProgress] = useState<BackupProgressState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [forceAbortConfirmOpen, setForceAbortConfirmOpen] = useState(false);

  const loadSessionsAndStatus = useCallback(async () => {
    if (!account) return;
    setLoading(true);
    try {
      const stRes = await api.getBackupStatus(account.wxid, { includeSessions: true });
      const list = stRes.sessions ?? [];
      setSessions(list);
      if (stRes.status === TASK_STATUS.RUNNING) {
        setProgress({
          wxid: account.wxid,
          status: stRes.status,
          stage: stRes.stage || "waiting_phone",
          remote_phase: stRes.remote_phase,
          proc: stRes.proc ?? stRes.backup_proc ?? 0,
          stage_fetch_proc: stRes.stage_fetch_proc ?? 0,
          stage_sync_proc: stRes.stage_sync_proc ?? 0,
          stage_index_proc: stRes.stage_index_proc ?? 0,
          msg: stRes.msg || stRes.backup_msg || "正在执行备份...",
          session_count: stRes.session_count ?? list.length,
          sessions_done: stRes.sessions_done ?? 0,
          message_count: stRes.message_count ?? 0,
          added_messages: stRes.added_messages ?? 0,
          size_bytes: stRes.size_bytes ?? 0,
          speed_bps: stRes.speed_bps ?? 0,
          eta_ms: stRes.eta_ms ?? 0,
          updated_at: stRes.updated_at ?? 0,
        });
      } else {
        setProgress(null);
      }
    } catch {
      toast.error("获取备份状态失败");
    } finally {
      setLoading(false);
    }
  }, [account]);

  useEffect(() => {
    if (!open || !account) return;
    void loadSessionsAndStatus();
  }, [open, account, loadSessionsAndStatus]);

  useEffect(() => {
    if (!open || !account) return;
    if (account.backup_status !== TASK_STATUS.RUNNING) return;
    if (progress?.status === TASK_STATUS.RUNNING) return;
    setProgress({
      wxid: account.wxid,
      status: TASK_STATUS.RUNNING,
      stage: account.backup_stage || "fetching",
      proc: account.backup_proc ?? 0,
      stage_fetch_proc: account.stage_fetch_proc ?? 0,
      stage_sync_proc: account.stage_sync_proc ?? 0,
      stage_index_proc: account.stage_index_proc ?? 0,
      msg: account.backup_msg || "正在同步手机端聊天记录...",
      session_count: account.backup_sessions_count ?? 0,
      sessions_done: 0,
      message_count: account.backup_messages_count ?? 0,
      added_messages: 0,
      size_bytes: account.last_size ?? 0,
      speed_bps: account.speed_bps ?? 0,
      eta_ms: account.eta_ms ?? 0,
      updated_at: account.last_time ?? 0,
    });
  }, [
    open,
    account,
    progress?.status,
  ]);

  const isRunning = progress?.status === TASK_STATUS.RUNNING;
  const isDone = progress?.status === TASK_STATUS.COMPLETED;
  const isParsingOrFinalizing =
    isRunning &&
    progress?.stage === "fetching" &&
    (progress.remote_phase === "parsing" || progress.remote_phase === "finalizing");

  useEffect(() => {
    if (!open || !isParsingOrFinalizing) {
      setForceAbortConfirmOpen(false);
    }
  }, [open, isParsingOrFinalizing]);

  useEffect(() => {
    if (!open || !account || !isRunning) return;
    let cancelled = false;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const st = await api.getBackupStatus(account.wxid);
        if (cancelled) return;
        const nextStatus = st.status ?? TASK_STATUS.IDLE;
        setProgress({
          wxid: account.wxid,
          status: nextStatus,
          stage: st.stage || "syncing",
          remote_phase: st.remote_phase,
          proc: st.proc ?? st.backup_proc ?? 0,
          stage_fetch_proc: st.stage_fetch_proc ?? 0,
          stage_sync_proc: st.stage_sync_proc ?? 0,
          stage_index_proc: st.stage_index_proc ?? 0,
          msg: st.msg || st.backup_msg || "",
          session_count: st.session_count ?? 0,
          sessions_done: st.sessions_done ?? 0,
          message_count: st.message_count ?? 0,
          added_messages: st.added_messages ?? 0,
          size_bytes: st.size_bytes ?? 0,
          speed_bps: st.speed_bps ?? 0,
          eta_ms: st.eta_ms ?? 0,
          updated_at: st.updated_at ?? 0,
        });
        if (nextStatus === TASK_STATUS.COMPLETED) {
          toast.success(st.msg || "备份任务已完成");
          await onBackupCompleted();
          return;
        }
        if (nextStatus === TASK_STATUS.CANCELLED || nextStatus === TASK_STATUS.ERROR) {
          await onBackupCompleted();
          return;
        }
      } catch {
        // ignore transient polling error
      }
      if (!cancelled) {
        timer = window.setTimeout(poll, 700);
      }
    };

    timer = window.setTimeout(poll, 500);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [open, account, isRunning, onBackupCompleted]);

  const pendingRemoteCount = useMemo(
    () => sessions.filter((s) => s.remote_total > s.backed_up_count).length,
    [sessions]
  );

  if (!account) return null;

  const isOnline = isAccountOnline(account);
  const totalPct = Math.round((progress?.proc ?? 0) * 100);

  const handleStartBackup = async (syncExistingOnly = false) => {
    setSubmitting(true);
    try {
      const res = await api.startBackup({
        w: account.wxid,
        syncExistingOnly,
      });
      if (res.code !== 1) {
        toast.error(res.msg || "发起备份失败");
        return;
      }
      if (res.state) {
        setProgress(res.state);
        if (res.state.status === TASK_STATUS.COMPLETED) {
          toast.success(res.state.msg || "本地归档核验完成");
          await onBackupCompleted();
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发起备份失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelBackup = async (opts?: { abortRemote?: boolean }) => {
    setCancelling(true);
    try {
      const res = await api.cancelBackup(account.wxid, opts);
      if (res.state) setProgress(res.state);
      toast.info(res.msg || "已停止备份等待，已完成会话断点已保存");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "停止备份请求失败");
    } finally {
      setCancelling(false);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-[600px] max-h-[88vh] flex flex-col">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UploadCloud className="size-4 text-primary" />
              选择备份 · {account.nickname || account.wxid}
            </DialogTitle>
            <DialogDescription>
              {isOnline
                ? "增量与去重同步将由系统自动执行，只需在手机微信设置中选择「选择聊天备份」或「全部备份」。"
                : "账号当前处于离线状态，可执行本地归档一致性核验，或扫码重登后从手机备份新消息。"}
            </DialogDescription>
          </DialogHeader>

          {progress ? (
            <div className="space-y-4 py-2">
              {isRunning && progress.stage === "waiting_phone" && (
                <Alert variant="info">
                  <Smartphone className="size-4" />
                  <AlertTitle>等待手机端发起传输</AlertTitle>
                  <AlertDescription className="text-xs leading-relaxed">
                    请打开手机微信「我 → 设置 → 聊天 → 聊天记录迁移与备份 → 备份到电脑」，
                    选择 <strong>「选择聊天备份」</strong> 或 <strong>「全部备份」</strong> 并确认。
                  </AlertDescription>
                </Alert>
              )}

              {isParsingOrFinalizing && (
                <Alert variant="warning">
                  <AlertTriangle className="size-4" />
                  <AlertTitle>协议端正在后台解密整理数据</AlertTitle>
                  <AlertDescription className="text-xs leading-relaxed">
                    手机端传输已完成，协议端正在后台解密整理数据。直接点击「后台继续」关闭弹窗即可，切勿强制中断或重启服务，否则已上传数据将作废。
                  </AlertDescription>
                </Alert>
              )}

            <div className="rounded-xl border bg-muted/25 p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold truncate">{progress.msg}</p>
                  <p className="text-xs text-muted-foreground mt-0.5 tabular-nums">
                    {progress.stage === "waiting_phone"
                      ? "保持手机与电脑处于同一局域网，手机确认后将自动开始接收"
                      : progress.stage === "fetching"
                      ? progress.session_count > 0
                        ? `正在接收/解析手机迁移数据（${progress.sessions_done}/${progress.session_count}），完成后将自动写入本地库`
                        : "正在接收并解析手机端迁移数据，完成后将自动写入本地库"
                      : `已处理 ${progress.sessions_done}/${progress.session_count} 会话 · 累计 ${progress.message_count.toLocaleString()} 条消息${
                          progress.added_messages > 0
                            ? `（本次新增 ${progress.added_messages.toLocaleString()} 条）`
                            : ""
                        }`}
                  </p>
                </div>
                <div className="text-right shrink-0 tabular-nums">
                  <p className="text-lg font-bold text-primary">{totalPct}%</p>
                  {(progress.speed_bps > 0 || progress.eta_ms > 0) && (
                    <p className="text-[11px] text-muted-foreground">
                      {progress.speed_bps > 0 ? `${formatBytes(progress.speed_bps)}/s` : ""}
                      {progress.eta_ms > 0 ? ` · ${formatEta(progress.eta_ms)}` : ""}
                    </p>
                  )}
                </div>
              </div>

              <Progress value={totalPct} />

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {[
                  { label: "阶段 1 · 手机传输与解析", val: progress.stage_fetch_proc },
                  { label: "阶段 2 · 自动增量入库", val: progress.stage_sync_proc },
                  { label: "阶段 3 · 全文索引", val: progress.stage_index_proc },
                ].map((st) => {
                  const pct = Math.round((st.val ?? 0) * 100);
                  return (
                    <div
                      key={st.label}
                      className="rounded-lg border bg-background px-3 py-2 space-y-1"
                    >
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-muted-foreground">{st.label}</span>
                        <span className="font-semibold tabular-nums">{pct}%</span>
                      </div>
                      <Progress value={pct} className="h-1.5" />
                    </div>
                  );
                })}
              </div>
            </div>

            {progress.status === TASK_STATUS.ERROR && (
              <Alert variant="destructive">
                <AlertTitle>备份未完成</AlertTitle>
                <AlertDescription className="text-xs">{progress.msg}</AlertDescription>
              </Alert>
            )}
            {progress.status === TASK_STATUS.CANCELLED && (
              <Alert variant="warning">
                <AlertTitle>备份已停止</AlertTitle>
                <AlertDescription className="text-xs">{progress.msg}</AlertDescription>
              </Alert>
            )}
            {isDone && (
              <Alert variant="success">
                <CheckCircle2 className="size-4" />
                <AlertTitle>备份已完成</AlertTitle>
                <AlertDescription className="text-xs">
                  共归档 {progress.message_count.toLocaleString()} 条消息，增量断点与全文索引已自动更新。
                </AlertDescription>
              </Alert>
            )}
          </div>
        ) : loading ? (
          <div className="flex h-44 items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            正在检测账号传输状态...
          </div>
        ) : (
          <div className="space-y-4 py-1">
            {isOnline ? (
              <Alert variant="info">
                <Smartphone className="size-4" />
                <AlertTitle>请在手机微信选择「聊天备份」或「全部备份」</AlertTitle>
                <AlertDescription className="mt-2 space-y-2 text-xs">
                  <ol className="space-y-2">
                    {PHONE_STEPS.map((step, idx) => (
                      <li key={step} className="flex items-start gap-2.5">
                        <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[10px] font-semibold text-primary tabular-nums">
                          {idx + 1}
                        </span>
                        <span className="leading-relaxed text-foreground/90">{step}</span>
                      </li>
                    ))}
                  </ol>
                </AlertDescription>
              </Alert>
            ) : (
              <Alert>
                <Database className="size-4" />
                <AlertTitle>当前处于离线浏览模式</AlertTitle>
                <AlertDescription className="text-xs">
                  如需同步手机微信中的新消息，请先在首页点击「扫码重登」；当前可直接执行本地存档核验与索引优化。
                </AlertDescription>
              </Alert>
            )}

            <div className="rounded-xl border bg-muted/20 p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 text-muted-foreground">
                <ShieldCheck className="size-4 text-primary shrink-0" />
                <span>
                  本地已归档{" "}
                  <strong className="text-foreground tabular-nums">
                    {(account.backup_sessions_count ?? 0).toLocaleString()}
                  </strong>{" "}
                  个会话 /{" "}
                  <strong className="text-foreground tabular-nums">
                    {(account.backup_messages_count ?? 0).toLocaleString()}
                  </strong>{" "}
                  条消息
                </span>
              </div>
              <Badge variant="secondary" className="text-[11px]">
                自动增量去重
              </Badge>
            </div>

            {isOnline && pendingRemoteCount > 0 && (
              <Alert variant="success">
                <RefreshCw className="size-4" />
                <AlertTitle>检测到协议端已有待入库数据</AlertTitle>
                <AlertDescription className="text-xs flex flex-wrap items-center justify-between gap-2 mt-1">
                  <span>
                    协议容器内共有 {sessions.length} 个会话记录，其中 {pendingRemoteCount}{" "}
                    个包含尚未写入本地数据库的新消息。
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={submitting}
                    onClick={() => void handleStartBackup(true)}
                  >
                    立即同步已有记录
                  </Button>
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between border-t pt-3">
          {isRunning ? (
            isParsingOrFinalizing ? (
              <>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  后台继续
                </Button>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    disabled={cancelling}
                    onClick={() => void handleCancelBackup({ abortRemote: false })}
                  >
                    仅停止前端等待
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={cancelling}
                    onClick={() => setForceAbortConfirmOpen(true)}
                  >
                    <Square className="size-3.5" />
                    强制中止整理
                  </Button>
                </div>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  后台继续
                </Button>
                <Button
                  variant="destructive"
                  disabled={cancelling}
                  onClick={() => void handleCancelBackup()}
                >
                  <Square className="size-3.5" />
                  停止备份
                </Button>
              </>
            )
          ) : isDone ? (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                关闭
              </Button>
              <Button
                onClick={() => {
                  onOpenChange(false);
                  onOpenChat(account);
                }}
              >
                <MessageSquareText className="size-4" />
                浏览聊天记录
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button
                disabled={submitting || loading}
                onClick={() => void handleStartBackup(false)}
              >
                {submitting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <UploadCloud className="size-4" />
                )}
                {isOnline ? "开始等待手机备份" : "开始本地归档核验"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <AlertDialog open={forceAbortConfirmOpen} onOpenChange={setForceAbortConfirmOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>确认强制中止后台整理？</AlertDialogTitle>
          <AlertDialogDescription>
            手机端聊天数据已传输至协议端，当前正在后台解密整理中。强制中止整理将丢弃已上传但尚未完成整理的数据，下次需要重新从手机端传输。建议改为「后台继续」或「仅停止前端等待」。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>继续等待整理</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              setForceAbortConfirmOpen(false);
              void handleCancelBackup({ abortRemote: true });
            }}
          >
            确认强制中止
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
}
