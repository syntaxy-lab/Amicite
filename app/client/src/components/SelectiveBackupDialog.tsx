import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  Copy,
  Database,
  HelpCircle,
  History,
  KeyRound,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Square,
  UploadCloud,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { SegmentedBackupProgress } from "@/components/SegmentedBackupProgress";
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
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { DatePicker } from "@/components/ui/date-picker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { api, formatBytes, formatEta, formatUnixTime, isAccountOnline } from "@/lib/api";
import { copyTextWithToast } from "@/lib/browser";
import { TASK_STATUS } from "@/lib/constants";
import type {
  BackupHistoryRecord,
  BackupProgressState,
  IncrementalBackupAnchor,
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

const INITIAL_PHONE_STEPS = [
  "打开手机微信，依次进入「我 → 设置 → 聊天 → 聊天记录迁移与备份 → 备份到电脑」（部分版本显示为「迁移到电脑」）。",
  "在手机端选择「选择聊天备份」（勾选所需联系人或群聊）或「全部备份」，并确认开始向本机传输。",
  "传输完成后，系统将自动基于本地历史水印完成增量去重入库与全文索引。",
];

const XWECHAT_INCREMENTAL_STEPS = [
  "点击下方「立即触发增量备份」，协议引擎将直接扫描容器内 Linux 微信的 SQLCipher 4 分片库与实时 WAL 日志帧，按会话水位线秒级增量去重入库。",
  "若当前登录的是微信 4.1.13+（零驻留密钥保护模式），首次同步前可展开下方「配置数据库解密密钥」填入 64 位十六进制密钥，验证通过后将自动持久化，后续无需重复输入。",
];

function buildIncrementalPhoneSteps(recommendedStartDate?: string): string[] {
  const dateTip = recommendedStartDate
    ? `在「选择聊天记录」界面点开底部「选择时间」，起始日期仅需选择「${recommendedStartDate} 至今」（或只勾选有更新的会话），即可避免每次全量导出历史记录。`
    : "在「选择聊天记录」界面点开底部「选择时间」，仅选择上次备份之后的时间段（或只勾选有更新的会话），即可避免每次全量导出历史记录。";
  return [
    "打开手机微信，依次进入「我 → 设置 → 聊天 → 聊天记录迁移与备份 → 备份到电脑」（部分版本显示为「迁移到电脑」）。",
    dateTip,
    "即使手机端导出包含重叠历史消息，系统也会自动按唯一消息 ID 与增量水印去重入库，不会重复占用空间。",
  ];
}

function getBackupModeLabel(mode: BackupHistoryRecord["mode"]): string {
  if (mode === "full") return "全量核验";
  if (mode === "selective") return "按会话增量";
  return "增量同步";
}

function isSessionPendingSync(session: SelectableBackupSession): boolean {
  return Boolean(session.has_remote_updates) || session.remote_total > session.backed_up_count;
}

function getSessionPendingDelta(session: SelectableBackupSession): number {
  if (typeof session.unsynced_count === "number" && session.unsynced_count > 0) {
    return session.unsynced_count;
  }
  return Math.max(0, session.remote_total - session.backed_up_count);
}

export function SelectiveBackupDialog({
  open,
  account,
  onOpenChange,
  onBackupCompleted,
  onOpenChat,
}: SelectiveBackupDialogProps) {
  const [loading, setLoading] = useState(false);
  const [sessions, setSessions] = useState<SelectableBackupSession[]>([]);
  const [history, setHistory] = useState<BackupHistoryRecord[]>([]);
  const [anchor, setAnchor] = useState<IncrementalBackupAnchor | null>(null);
  const [progress, setProgress] = useState<BackupProgressState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [forceAbortConfirmOpen, setForceAbortConfirmOpen] = useState(false);

  const [sessionFilterOpen, setSessionFilterOpen] = useState(false);
  const [sessionSearch, setSessionSearch] = useState("");
  const [onlyPendingSessions, setOnlyPendingSessions] = useState(true);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());

  const [keyConfigOpen, setKeyConfigOpen] = useState(false);
  const [dbKeyHex, setDbKeyHex] = useState("");
  const [savingDbKey, setSavingDbKey] = useState(false);
  const [lanHelpOpen, setLanHelpOpen] = useState(false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [dateStart, setDateStart] = useState("");
  const [forceFullRepair, setForceFullRepair] = useState(false);

  const loadSessionsAndStatus = useCallback(async () => {
    if (!account) return;
    setLoading(true);
    try {
      const stRes = await api.getBackupStatus(account.wxid, {
        includeSessions: true,
        includeHistory: true,
      });
      const list = stRes.sessions ?? [];
      setSessions(list);
      setHistory(stRes.history ?? []);
      setAnchor(
        stRes.incremental_anchor
          ? {
              ...stRes.incremental_anchor,
              ...(stRes.transfer_mode && !stRes.incremental_anchor.transfer_mode
                ? { transfer_mode: stRes.transfer_mode }
                : {}),
            }
          : stRes.transfer_mode
          ? {
              latest_msg_time: 0,
              last_backup_time: 0,
              recommended_since_time: 0,
              archived_sessions: 0,
              archived_messages: 0,
              transfer_mode: stRes.transfer_mode,
              protocol_has_checkpoint: stRes.transfer_mode.startsWith("xwechat"),
            }
          : null
      );

      const pendingIds = list.filter(isSessionPendingSync).map((s) => s.wxid);
      setSelectedSessionIds(new Set(pendingIds));
      setOnlyPendingSessions(pendingIds.length > 0);

      if (stRes.status === TASK_STATUS.RUNNING) {
        const isXWeChat = Boolean(
          (stRes.transfer_mode || stRes.incremental_anchor?.transfer_mode || "").startsWith(
            "xwechat"
          )
        );
        setProgress({
          wxid: account.wxid,
          status: stRes.status,
          stage: stRes.stage || (isXWeChat ? "fetching" : "waiting_phone"),
          remote_phase: stRes.remote_phase,
          proc: stRes.proc ?? stRes.backup_proc ?? 0,
          stage_fetch_proc: stRes.stage_fetch_proc ?? 0,
          stage_transfer_proc: stRes.stage_transfer_proc,
          stage_parse_proc: stRes.stage_parse_proc,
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
    setSessionFilterOpen(false);
    setKeyConfigOpen(false);
    setLanHelpOpen(false);
    setDbKeyHex("");
    setAdvancedOpen(false);
    setHistoryOpen(false);
    setSessionSearch("");
    setDateStart("");
    setForceFullRepair(false);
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
      remote_phase: account.remote_phase,
      proc: account.backup_proc ?? 0,
      stage_fetch_proc: account.stage_fetch_proc ?? 0,
      stage_transfer_proc: account.stage_transfer_proc,
      stage_parse_proc: account.stage_parse_proc,
      stage_sync_proc: account.stage_sync_proc ?? 0,
      stage_index_proc: account.stage_index_proc ?? 0,
      msg: account.backup_msg || "正在同步聊天记录...",
      session_count: account.backup_sessions_count ?? 0,
      sessions_done: 0,
      message_count: account.backup_messages_count ?? 0,
      added_messages: 0,
      size_bytes: account.last_size ?? 0,
      speed_bps: account.speed_bps ?? 0,
      eta_ms: account.eta_ms ?? 0,
      updated_at: account.last_time ?? 0,
    });
  }, [open, account, progress?.status]);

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
          stage_transfer_proc: st.stage_transfer_proc,
          stage_parse_proc: st.stage_parse_proc,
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

  const pendingSessions = useMemo(
    () => sessions.filter(isSessionPendingSync),
    [sessions]
  );

  const pendingDeltaMessages = useMemo(
    () => pendingSessions.reduce((sum, s) => sum + getSessionPendingDelta(s), 0),
    [pendingSessions]
  );

  const visibleSelectableSessions = useMemo(() => {
    const q = sessionSearch.trim().toLowerCase();
    return sessions.filter((s) => {
      if (onlyPendingSessions && !isSessionPendingSync(s)) return false;
      if (!q) return true;
      return (
        s.nickname.toLowerCase().includes(q) ||
        (s.remark || "").toLowerCase().includes(q) ||
        s.wxid.toLowerCase().includes(q)
      );
    });
  }, [sessions, onlyPendingSessions, sessionSearch]);

  if (!account) return null;

  const isOnline = isAccountOnline(account);
  const isXWeChatMode = Boolean(anchor?.transfer_mode?.startsWith("xwechat"));
  const archivedSessions = anchor?.archived_sessions ?? account.backup_sessions_count ?? 0;
  const archivedMessages = anchor?.archived_messages ?? account.backup_messages_count ?? 0;
  const hasExistingArchive = archivedMessages > 0 || archivedSessions > 0;
  const recommendedSinceTime =
    anchor?.recommended_since_time || anchor?.latest_msg_time || account.last_time || 0;
  const recommendedStartDate = anchor?.recommended_start_date;
  const isPushOnlyProtocol =
    anchor?.transfer_mode === "v3.5" || anchor?.transfer_mode === "migration";
  const missingProtocolCheckpoint =
    !isXWeChatMode &&
    hasExistingArchive &&
    (isPushOnlyProtocol || anchor?.protocol_has_checkpoint === false);
  const phoneSteps = hasExistingArchive
    ? buildIncrementalPhoneSteps(recommendedStartDate)
    : INITIAL_PHONE_STEPS;

  const handleStartBackup = async (opts: {
    syncExistingOnly?: boolean;
    sessionIds?: string[];
  } = {}) => {
    const useSelective = Boolean(opts.sessionIds && opts.sessionIds.length > 0);
    setSubmitting(true);
    try {
      const res = await api.startBackup({
        w: account.wxid,
        syncExistingOnly: Boolean(opts.syncExistingOnly),
        mode: forceFullRepair ? "full" : useSelective ? "selective" : "incremental",
        ...(useSelective ? { sessionIds: opts.sessionIds } : {}),
        ...(dateStart ? { dateStart } : {}),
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

  const handleSaveDbKey = async () => {
    const cleaned = dbKeyHex.trim().replace(/^0x/i, "").replace(/\s+/g, "");
    if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) {
      toast.error("请输入合法的 64 位十六进制密钥（32 字节 Passphrase 或 Raw Key）");
      return;
    }
    setSavingDbKey(true);
    try {
      const res = await api.setAccountDbKey({
        w: account.wxid,
        passphrase: cleaned,
        rawKey: cleaned,
      });
      toast.success(
        `密钥校验通过并已持久化绑定（成功解锁 ${res.verified_dbs ?? 0} 个数据库分片）`
      );
      setDbKeyHex("");
      setKeyConfigOpen(false);
      await loadSessionsAndStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "数据库密钥校验未通过");
    } finally {
      setSavingDbKey(false);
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

  const toggleSessionSelection = (wxid: string, checked: boolean) => {
    setSelectedSessionIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(wxid);
      else next.delete(wxid);
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelectedSessionIds((prev) => {
      const next = new Set(prev);
      for (const s of visibleSelectableSessions) next.add(s.wxid);
      return next;
    });
  };

  const clearSelectedSessions = () => {
    setSelectedSessionIds(new Set());
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-[640px] max-h-[88vh] flex flex-col">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UploadCloud className="size-4 text-primary" />
              增量备份 · {account.nickname || account.wxid}
            </DialogTitle>
            <DialogDescription>
              {isOnline
                ? isXWeChatMode
                  ? "支持一键触发容器内微信 4.x 数据库与实时 WAL 日志增量扫描，按本地水印自动去重入库。"
                  : hasExistingArchive
                  ? "支持基于本地水印自动增量去重；在手机微信选「选择时间」仅传新增日期，无需每次全量导出。"
                  : "首次备份后将建立增量水位线，后续只需在手机微信选择新增时段或会话即可增量入库。"
                : "账号当前处于离线状态，可执行本地归档一致性核验，或扫码重登后增量同步新消息。"}
            </DialogDescription>
          </DialogHeader>

          {progress ? (
            <div className="space-y-4 py-2">
              {isRunning && progress.stage === "waiting_phone" && (
                <Alert variant="info">
                  <Smartphone className="size-4" />
                  <AlertTitle>等待手机端发起传输</AlertTitle>
                  <AlertDescription className="text-xs leading-relaxed">
                    <p>
                      请打开手机微信「我 → 设置 → 聊天 → 聊天记录迁移与备份 → 备份到电脑」，
                      {recommendedStartDate ? (
                        <>
                          选择需要同步的会话并点击底部 <strong>「选择时间」</strong>（建议从{" "}
                          <strong>{recommendedStartDate}</strong> 至今）开始传输。
                        </>
                      ) : (
                        <>
                          选择 <strong>「选择聊天备份」</strong> 或 <strong>「全部备份」</strong> 并确认。
                        </>
                      )}
                    </p>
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
                    <p className="text-sm font-semibold leading-snug break-words">{progress.msg}</p>
                    <p className="text-xs text-muted-foreground mt-0.5 tabular-nums">
                      {progress.stage === "waiting_phone"
                        ? "保持手机与电脑处于同一局域网，手机确认后将自动开始接收"
                        : progress.stage === "fetching"
                        ? isXWeChatMode
                          ? "正在扫描容器内微信数据库与实时 WAL 增量帧，完成后将自动去重写入本地库"
                          : progress.session_count > 0
                          ? `正在接收/解析手机迁移数据（${progress.sessions_done}/${progress.session_count}），完成后将自动写入本地库`
                          : "正在接收并解析手机端迁移数据，完成后将自动写入本地库"
                        : `已处理 ${progress.sessions_done}/${progress.session_count} 会话 · 累计 ${progress.message_count.toLocaleString()} 条消息${
                            progress.added_messages > 0
                              ? `（本次新增 ${progress.added_messages.toLocaleString()} 条）`
                              : ""
                          }`}
                    </p>
                  </div>
                  {(progress.speed_bps > 0 || progress.eta_ms > 0) && (
                    <div className="text-right shrink-0 tabular-nums">
                      <p className="text-xs font-medium text-muted-foreground">
                        {progress.speed_bps > 0 ? `${formatBytes(progress.speed_bps)}/s` : ""}
                        {progress.speed_bps > 0 && progress.eta_ms > 0 ? " · " : ""}
                        {progress.eta_ms > 0 ? formatEta(progress.eta_ms) : ""}
                      </p>
                    </div>
                  )}
                </div>

                <SegmentedBackupProgress progress={progress} />
              </div>

              {progress.status === TASK_STATUS.ERROR && (
                <Alert variant="destructive">
                  <AlertTitle>备份未完成</AlertTitle>
                  <AlertDescription className="space-y-2 text-xs leading-relaxed">
                    <p>{progress.msg}</p>
                    {isXWeChatMode && /加密数据库|解密密钥/.test(progress.msg) && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          setProgress(null);
                          setKeyConfigOpen(true);
                        }}
                      >
                        <KeyRound className="size-3" />
                        返回配置 64 位解密密钥
                      </Button>
                    )}
                  </AlertDescription>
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
                    {progress.added_messages > 0
                      ? `本次增量新增 ${progress.added_messages.toLocaleString()} 条，累计归档 ${progress.message_count.toLocaleString()} 条消息，增量断点与全文索引已更新。`
                      : `共归档 ${progress.message_count.toLocaleString()} 条消息，增量断点与全文索引已自动更新。`}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          ) : loading ? (
            <div className="flex h-44 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              正在检测账号增量水印与传输状态...
            </div>
          ) : (
            <ScrollArea className="max-h-[58vh] pr-2">
              <div className="space-y-3.5 py-1">
                <div className="rounded-xl border bg-muted/20 p-3.5 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-muted-foreground">
                      <ShieldCheck className="size-4 text-primary shrink-0" />
                      <span>
                        本地已归档{" "}
                        <strong className="text-foreground tabular-nums">
                          {archivedSessions.toLocaleString()}
                        </strong>{" "}
                        个会话 /{" "}
                        <strong className="text-foreground tabular-nums">
                          {archivedMessages.toLocaleString()}
                        </strong>{" "}
                        条消息
                      </span>
                    </div>
                    <Badge
                      variant={missingProtocolCheckpoint ? "outline" : "secondary"}
                      className="text-[11px]"
                    >
                      {!hasExistingArchive
                        ? "自动增量去重"
                        : missingProtocolCheckpoint
                          ? "移动端需手选时间"
                          : "增量断点已就绪"}
                    </Badge>
                  </div>

                  {recommendedSinceTime > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-background px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <CalendarClock className="size-3.5 text-primary shrink-0" />
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-foreground truncate">
                            最新已归档时间：{formatUnixTime(recommendedSinceTime)}
                          </p>
                          {recommendedStartDate && !isXWeChatMode && (
                            <p className="text-[11px] text-muted-foreground">
                              手机端「选择时间」起始日期建议选{" "}
                              <strong className="text-foreground tabular-nums">
                                {recommendedStartDate}
                              </strong>{" "}
                              至今
                            </p>
                          )}
                        </div>
                      </div>
                      {recommendedStartDate && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void copyTextWithToast(
                              recommendedStartDate,
                              `已复制建议起始日期 ${recommendedStartDate}`
                            )
                          }
                        >
                          <Copy className="size-3" />
                          复制日期
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {isOnline && missingProtocolCheckpoint && (
                  <Alert variant="warning">
                    <AlertTriangle className="size-4" />
                    <AlertTitle>
                      移动端当前读不到本地归档断点（直接点「全部备份」会从头全量重传）
                    </AlertTitle>
                    <AlertDescription className="mt-1 space-y-1 text-xs leading-relaxed">
                      <p>
                        当前微信协议模式为{" "}
                        <code className="font-mono">{anchor?.transfer_mode || "v3.5"}</code>
                        （且协议容器内暂无可由手机读取的增量基线）：微信手机端无法自动识别兰言已归档的{" "}
                        <strong className="tabular-nums">
                          {archivedMessages.toLocaleString()}
                        </strong>{" "}
                        条历史记录。若直接在手机点击「全部备份」，会重新传输全部{" "}
                        <strong className="tabular-nums">
                          {archivedSessions.toLocaleString()}
                        </strong>{" "}
                        个会话。
                      </p>
                      <p>
                        请务必在手机微信进入<strong>「选择聊天备份」→ 底部「选择时间」</strong>
                        ，手动选择{" "}
                        <strong>{recommendedStartDate || "上次备份日期"} 至今</strong>
                        （或仅勾选有新消息的群/好友）后再点开始。
                      </p>
                    </AlertDescription>
                  </Alert>
                )}

                {isOnline ? (
                  isXWeChatMode ? (
                    <Alert variant="info">
                      <Zap className="size-4" />
                      <AlertTitle>一键触发容器内微信增量同步（含实时 WAL 日志）</AlertTitle>
                      <AlertDescription className="mt-2 space-y-2 text-xs">
                        <ol className="space-y-2">
                          {XWECHAT_INCREMENTAL_STEPS.map((step, idx) => (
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
                    <Alert variant="info">
                      <Smartphone className="size-4" />
                      <AlertTitle>
                        {hasExistingArchive
                          ? "手机微信增量导出指引（免全量重复传输）"
                          : "请在手机微信选择「聊天备份」或「全部备份」"}
                      </AlertTitle>
                      <AlertDescription className="mt-2 space-y-2 text-xs">
                        <ol className="space-y-2">
                          {phoneSteps.map((step, idx) => (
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
                  )
                ) : (
                  <Alert>
                    <Database className="size-4" />
                    <AlertTitle>当前处于离线浏览模式</AlertTitle>
                    <AlertDescription className="text-xs">
                      如需同步新消息，请先在首页点击「扫码重登」；当前可直接执行本地存档核验与索引优化。
                    </AlertDescription>
                  </Alert>
                )}

                {isOnline && pendingSessions.length > 0 && (
                  <Alert variant="success">
                    <RefreshCw className="size-4" />
                    <AlertTitle>检测到协议端已有待入库新数据</AlertTitle>
                    <AlertDescription className="text-xs space-y-2.5 mt-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          协议容器内共有 {sessions.length} 个会话，其中{" "}
                          <strong className="text-foreground tabular-nums">
                            {pendingSessions.length}
                          </strong>{" "}
                          个包含待同步新消息
                          {pendingDeltaMessages > 0
                            ? `（约 ${pendingDeltaMessages.toLocaleString()} 条）`
                            : ""}
                          ，无需重新从手机传输。
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={submitting}
                          onClick={() => void handleStartBackup({ syncExistingOnly: true })}
                        >
                          立即增量同步全部
                        </Button>
                      </div>

                      <Collapsible open={sessionFilterOpen} onOpenChange={setSessionFilterOpen}>
                        <CollapsibleTrigger asChild>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="h-7 px-2 text-xs text-foreground/80"
                          >
                            按会话勾选同步（已选 {selectedSessionIds.size} 个）
                            <ChevronDown
                              className={`size-3.5 transition-transform ${
                                sessionFilterOpen ? "rotate-180" : ""
                              }`}
                            />
                          </Button>
                        </CollapsibleTrigger>
                        <CollapsibleContent className="pt-2 space-y-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="relative flex-1 min-w-[160px]">
                              <Search className="size-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                              <Input
                                value={sessionSearch}
                                onChange={(e) => setSessionSearch(e.target.value)}
                                placeholder="搜索联系人或群聊..."
                                className="h-8 pl-8 text-xs"
                                aria-label="搜索待同步会话"
                              />
                            </div>
                            <div className="flex items-center gap-1.5">
                              <Switch
                                id="backup-only-pending-switch"
                                checked={onlyPendingSessions}
                                onCheckedChange={setOnlyPendingSessions}
                              />
                              <Label htmlFor="backup-only-pending-switch" className="text-xs cursor-pointer">
                                仅看有新消息
                              </Label>
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                            <span>匹配 {visibleSelectableSessions.length} 个会话</span>
                            <div className="flex items-center gap-2">
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                className="h-6 px-2 text-[11px]"
                                onClick={selectAllVisible}
                              >
                                全选当前
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                className="h-6 px-2 text-[11px]"
                                onClick={clearSelectedSessions}
                              >
                                清空
                              </Button>
                            </div>
                          </div>

                          <ScrollArea className="max-h-40 rounded-lg border bg-background p-2">
                            <div className="space-y-1.5">
                              {visibleSelectableSessions.map((sess) => {
                                const cid = `backup-sess-${sess.wxid}`;
                                const checked = selectedSessionIds.has(sess.wxid);
                                const delta = getSessionPendingDelta(sess);
                                const hasUpdates = isSessionPendingSync(sess);
                                return (
                                  <div
                                    key={sess.wxid}
                                    className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-muted/40"
                                  >
                                    <div className="flex items-center gap-2 min-w-0 flex-1">
                                      <Checkbox
                                        id={cid}
                                        checked={checked}
                                        onCheckedChange={(v) =>
                                          toggleSessionSelection(sess.wxid, v === true)
                                        }
                                      />
                                      <Label
                                        htmlFor={cid}
                                        className="text-xs font-normal truncate cursor-pointer flex-1"
                                      >
                                        {sess.remark || sess.nickname || sess.wxid}
                                      </Label>
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                                      {hasUpdates ? (
                                        <Badge variant="default" className="text-[10px]">
                                          {delta > 0 ? `+${delta.toLocaleString()} 条` : "有更新"}
                                        </Badge>
                                      ) : (
                                        <Badge variant="secondary" className="text-[10px]">
                                          已同步
                                        </Badge>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                              {visibleSelectableSessions.length === 0 && (
                                <p className="py-4 text-center text-xs text-muted-foreground">
                                  暂无匹配的会话记录
                                </p>
                              )}
                            </div>
                          </ScrollArea>

                          <div className="flex justify-end">
                            <Button
                              type="button"
                              size="xs"
                              disabled={submitting || selectedSessionIds.size === 0}
                              onClick={() =>
                                void handleStartBackup({
                                  syncExistingOnly: true,
                                  sessionIds: [...selectedSessionIds],
                                })
                              }
                            >
                              同步所选会话 ({selectedSessionIds.size})
                            </Button>
                          </div>
                        </CollapsibleContent>
                      </Collapsible>
                    </AlertDescription>
                  </Alert>
                )}

                {isOnline && isXWeChatMode && (
                  <Collapsible open={keyConfigOpen} onOpenChange={setKeyConfigOpen}>
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-7 px-2 text-xs text-muted-foreground"
                      >
                        <KeyRound className="size-3.5" />
                        配置数据库解密密钥（微信 4.1+ 加密库解锁）
                        <ChevronDown
                          className={`size-3.5 transition-transform ${
                            keyConfigOpen ? "rotate-180" : ""
                          }`}
                        />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="pt-2">
                      <div className="rounded-xl border bg-muted/20 p-3 space-y-2.5 text-xs">
                        <p className="text-[11px] text-muted-foreground leading-relaxed">
                          微信 4.1.13+ 采用零驻留密钥保护机制（进程空闲堆内存中不常驻明文密钥）。填入该账号的{" "}
                          <span className="font-mono text-foreground">64 位十六进制密钥</span>
                          （支持账号级 Passphrase 自动派生全部分片库密钥，或单库 Raw Key），引擎将执行{" "}
                          <span className="font-mono text-foreground">SQLCipher 4 HMAC-SHA512</span>{" "}
                          第 1 页完整性校验并持久化保存至本地密钥库。
                        </p>
                        <div className="flex items-center gap-2">
                          <Input
                            value={dbKeyHex}
                            onChange={(e) => setDbKeyHex(e.target.value)}
                            placeholder="粘贴 64 位十六进制 Passphrase 或 Raw Key..."
                            className="h-8 font-mono text-xs flex-1"
                            aria-label="数据库解密密钥"
                          />
                          <Button
                            type="button"
                            size="sm"
                            className="h-8 shrink-0"
                            disabled={savingDbKey || !dbKeyHex.trim()}
                            onClick={() => void handleSaveDbKey()}
                          >
                            {savingDbKey && <Loader2 className="size-3.5 animate-spin" />}
                            验证并绑定
                          </Button>
                        </div>
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                )}

                {isOnline && (
                  <Collapsible open={lanHelpOpen} onOpenChange={setLanHelpOpen}>
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-7 px-2 text-xs text-muted-foreground"
                      >
                        <HelpCircle className="size-3.5" />
                        手机「导出聊天记录」提示“暂无法连接另一台设备”？
                        <ChevronDown
                          className={`size-3.5 transition-transform ${
                            lanHelpOpen ? "rotate-180" : ""
                          }`}
                        />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="pt-2">
                      <div className="rounded-xl border bg-muted/20 p-3 space-y-2 text-[11px] text-muted-foreground leading-relaxed">
                        <p>
                          <strong className="text-foreground">原因说明：</strong>
                          手机微信「导出聊天记录 / 备份到电脑」需要通过局域网直连桌面微信监听的 TCP{" "}
                          <span className="font-mono text-foreground">8015</span> 端口（以及{" "}
                          <span className="font-mono text-foreground">8011 / 9014 / 24011</span>{" "}
                          辅助端口）。
                        </p>
                        <p>
                          <strong className="text-foreground">1. Linux 服务器 / 飞牛 NAS 部署：</strong>
                          使用官方 <span className="font-mono text-foreground">network_mode: host</span>{" "}
                          启动容器，确保手机与 NAS 连接同一局域网 Wi-Fi、手机系统设置中已允许微信访问「本地网络」，即可直接连接导出。
                        </p>
                        <p>
                          <strong className="text-foreground">2. macOS 本地 Docker Desktop 环境：</strong>
                          macOS 版 Docker 运行在独立轻量虚拟机网桥（<span className="font-mono text-foreground">172.17.x.x</span>）内，容器内微信上报的是虚拟内网地址，Wi-Fi 局域网上的手机无法跨虚拟网桥回连。在 Mac 本地体验时，请直接使用本弹窗的「立即触发增量备份」同步容器内新消息，或通过首页「导入备份」导入历史备份包。
                        </p>
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                )}

                <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
                  <CollapsibleTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="h-7 px-2 text-xs text-muted-foreground"
                    >
                      <SlidersHorizontal className="size-3.5" />
                      同步过滤与核验选项
                      {(dateStart || forceFullRepair) && (
                        <Badge variant="secondary" className="text-[10px] ml-1">
                          已启用
                        </Badge>
                      )}
                      <ChevronDown
                        className={`size-3.5 transition-transform ${
                          advancedOpen ? "rotate-180" : ""
                        }`}
                      />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="pt-2">
                    <div className="rounded-xl border bg-muted/20 p-3 space-y-3 text-xs">
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <Label htmlFor="backup-date-start" className="text-xs">
                            仅导入该日期及之后的新消息（可选）
                          </Label>
                          {recommendedStartDate && !dateStart && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              className="h-6 px-2 text-[11px] text-primary"
                              onClick={() => setDateStart(recommendedStartDate)}
                            >
                              填入 {recommendedStartDate}
                            </Button>
                          )}
                        </div>
                        <DatePicker
                          id="backup-date-start"
                          value={dateStart}
                          onChange={setDateStart}
                          placeholder="不限日期（自动按会话水印增量去重）"
                        />
                        <p className="text-[11px] text-muted-foreground">
                          若手机端仍导出了全量记录，设置此日期可跳过早期消息的解析与合并。
                        </p>
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-1 border-t">
                        <div className="space-y-0.5">
                          <Label htmlFor="backup-force-full-repair" className="text-xs cursor-pointer">
                            强制全量校验媒体与元数据
                          </Label>
                          <p className="text-[11px] text-muted-foreground">
                            仅在发现早期表情/附件缺失时开启；日常备份建议关闭以保持最快增量速度。
                          </p>
                        </div>
                        <Switch
                          id="backup-force-full-repair"
                          checked={forceFullRepair}
                          onCheckedChange={setForceFullRepair}
                        />
                      </div>
                    </div>
                  </CollapsibleContent>
                </Collapsible>

                {history.length > 0 && (
                  <Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-7 px-2 text-xs text-muted-foreground"
                      >
                        <History className="size-3.5" />
                        最近备份记录 ({Math.min(history.length, 5)})
                        <ChevronDown
                          className={`size-3.5 transition-transform ${
                            historyOpen ? "rotate-180" : ""
                          }`}
                        />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="pt-2">
                      <div className="rounded-xl border bg-muted/15 divide-y text-xs">
                        {history.slice(0, 5).map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-2 px-3 py-2"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex items-center gap-1.5">
                                <span className="font-medium tabular-nums">
                                  {formatUnixTime(item.time)}
                                </span>
                                <Badge variant="outline" className="text-[10px]">
                                  {getBackupModeLabel(item.mode)}
                                </Badge>
                              </div>
                              <p className="text-[11px] text-muted-foreground tabular-nums">
                                覆盖 {item.session_count.toLocaleString()} 个会话 · 累计{" "}
                                {item.message_count.toLocaleString()} 条
                                {item.date_start ? ` · ${item.date_start} 起` : ""}
                              </p>
                            </div>
                            <Badge variant="secondary" className="shrink-0 tabular-nums text-[11px]">
                              {item.added_messages > 0
                                ? `+${item.added_messages.toLocaleString()} 条`
                                : "无新增"}
                            </Badge>
                          </div>
                        ))}
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>
            </ScrollArea>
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
                  onClick={() => void handleStartBackup({ syncExistingOnly: false })}
                >
                  {submitting ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <UploadCloud className="size-4" />
                  )}
                  {isOnline
                    ? isXWeChatMode
                      ? "立即触发增量备份"
                      : hasExistingArchive
                      ? "开始等待手机增量备份"
                      : "开始等待手机备份"
                    : "开始本地归档核验"}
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
