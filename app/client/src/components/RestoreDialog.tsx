import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileArchive,
  Loader2,
  LogIn,
  RotateCcw,
  Search,
  Square,
  UploadCloud,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { api, extractRestoreReadiness, formatBytes, formatEta } from "@/lib/api";
import { API_CODE, TASK_STATUS } from "@/lib/constants";
import { isGroupSession } from "@/lib/utils";
import type {
  ChatSession,
  RestoreReadinessResponse,
  RestoreStatusResponse,
  WxAccount,
} from "@/types/amicite";

interface RestoreDialogProps {
  open: boolean;
  account: WxAccount | null;
  onOpenChange: (open: boolean) => void;
  onRestoreCompleted: () => Promise<void> | void;
  onRequestLogin: (account: WxAccount) => void;
  onRequestBackup: (account: WxAccount) => void;
  onRequestImport: () => void;
}

export function RestoreDialog({
  open,
  account,
  onOpenChange,
  onRestoreCompleted,
  onRequestLogin,
  onRequestBackup,
  onRequestImport,
}: RestoreDialogProps) {
  const [loading, setLoading] = useState(false);
  const [readiness, setReadiness] = useState<RestoreReadinessResponse | null>(null);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [searchKey, setSearchKey] = useState("");
  const [status, setStatus] = useState<RestoreStatusResponse | null>(null);
  const [starting, setStarting] = useState(false);

  const loadData = useCallback(async () => {
    if (!account) return;
    setLoading(true);
    try {
      const st = await api.getRestoreStatus(account.wxid, {
        includeReadiness: true,
        includeSessions: true,
      });
      setReadiness(extractRestoreReadiness(st));
      const list = st.sessions ?? [];
      setSessions(list);
      setSelectedIds(new Set(list.map((s) => s.wxid)));
      setStatus(st.restore_status > 0 ? st : null);
    } catch {
      toast.error("加载传回手机状态失败");
    } finally {
      setLoading(false);
    }
  }, [account]);

  useEffect(() => {
    if (!open || !account) return;
    setSearchKey("");
    void loadData();
  }, [open, account, loadData]);

  const isRunning = status?.restore_status === TASK_STATUS.RUNNING;
  const isDone = status?.restore_status === TASK_STATUS.COMPLETED;

  useEffect(() => {
    if (!open || !account || !isRunning) return;
    let cancelled = false;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const st = await api.getRestoreStatus(account.wxid);
        if (cancelled) return;
        setStatus(st);
        if (st.restore_status === TASK_STATUS.COMPLETED) {
          toast.success(st.restore_msg || "已成功传回手机");
          await onRestoreCompleted();
          return;
        }
        if (
          st.restore_status === TASK_STATUS.CANCELLED ||
          st.restore_status === TASK_STATUS.ERROR
        ) {
          await onRestoreCompleted();
          return;
        }
      } catch {
        // ignore transient poll failure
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
  }, [open, account, isRunning, onRestoreCompleted]);

  const filteredSessions = useMemo(() => {
    const q = searchKey.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) =>
      `${s.remark || ""} ${s.nickname || ""} ${s.wxid}`.toLowerCase().includes(q)
    );
  }, [sessions, searchKey]);

  if (!account) return null;

  const pct = Math.round((status?.restore_proc ?? 0) * 100);
  const canStart =
    Boolean(readiness?.bridge_configured) &&
    Boolean(readiness?.account_online) &&
    readiness?.remote_data_ready !== false &&
    selectedIds.size > 0;

  const handleStart = async () => {
    if (!canStart) return;
    setStarting(true);
    try {
      const res = await api.startRestore(account.wxid, [...selectedIds]);
      if (res.code !== API_CODE.OK) {
        toast.error(res.msg || "发起回传失败");
        return;
      }
      setStatus(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发起回传失败");
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async () => {
    try {
      const res = await api.cancelRestore(account.wxid);
      setStatus(res);
      toast.info("正在取消传回手机");
    } catch {
      toast.error("取消失败");
    }
  };

  const toggleId = (wxid: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(wxid);
      else next.delete(wxid);
      return next;
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[600px] max-h-[86vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw className="size-4 text-primary" />
            传回手机 · {account.nickname || account.wxid}
          </DialogTitle>
          <DialogDescription>
            通过本地协议网关将选定会话历史记录传回手机微信端（需手机微信在线确认接收）。
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex h-48 items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            正在检查协议网关存档与连接状态...
          </div>
        ) : status ? (
          <div className="space-y-4 py-2">
            <div className="rounded-xl border bg-muted/25 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold truncate">{status.restore_msg}</p>
                  <p className="text-xs text-muted-foreground mt-0.5 tabular-nums">
                    进度估算 {status.sent_messages.toLocaleString()} /{" "}
                    {status.total_messages.toLocaleString()} 条消息
                  </p>
                </div>
                <div className="text-right shrink-0 tabular-nums">
                  <p className="text-lg font-bold text-primary">{pct}%</p>
                  {(status.restore_speed > 0 || status.restore_remain_ms > 0) && (
                    <p className="text-[11px] text-muted-foreground">
                      {status.restore_speed > 0 ? `${formatBytes(status.restore_speed)}/s` : ""}
                      {status.restore_remain_ms > 0
                        ? ` · ${formatEta(status.restore_remain_ms)}`
                        : ""}
                    </p>
                  )}
                </div>
              </div>
              <Progress value={pct} />
            </div>

            {isDone && (
              <Alert variant="success">
                <CheckCircle2 className="size-4" />
                <AlertTitle>回传已完成</AlertTitle>
                <AlertDescription className="text-xs">{status.restore_msg}</AlertDescription>
              </Alert>
            )}
            {status.restore_status === TASK_STATUS.ERROR && (
              <Alert variant="destructive">
                <AlertCircle className="size-4" />
                <AlertTitle>回传中断</AlertTitle>
                <AlertDescription className="text-xs">{status.restore_msg}</AlertDescription>
              </Alert>
            )}
          </div>
        ) : (
          <div className="space-y-3 flex-1 min-h-0 flex flex-col">
            {readiness && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-muted/25 px-3.5 py-2.5 text-xs">
                <span className="tabular-nums text-muted-foreground">
                  {readiness.account_online && readiness.remote_sessions_count !== undefined ? (
                    <>
                      协议端可回传{" "}
                      <strong className="text-foreground">
                        {readiness.remote_sessions_count.toLocaleString()}
                      </strong>{" "}
                      个会话 · 本地已归档{" "}
                      <strong className="text-foreground">
                        {readiness.local_messages_count.toLocaleString()}
                      </strong>{" "}
                      条消息
                    </>
                  ) : (
                    <>
                      本地已归档{" "}
                      <strong className="text-foreground">
                        {readiness.local_sessions_count.toLocaleString()}
                      </strong>{" "}
                      个会话 ·{" "}
                      <strong className="text-foreground">
                        {readiness.local_messages_count.toLocaleString()}
                      </strong>{" "}
                      条消息
                    </>
                  )}
                </span>
                <div className="flex items-center gap-1.5">
                  <Badge variant={readiness.bridge_configured ? "success" : "warning"}>
                    {readiness.bridge_configured ? "驱动已连接" : "驱动未连接"}
                  </Badge>
                  <Badge variant={readiness.account_online ? "success" : "secondary"}>
                    {readiness.account_online ? "账号在线" : "账号已离线"}
                  </Badge>
                </div>
              </div>
            )}

            {readiness && !readiness.bridge_configured && (
              <Alert variant="warning">
                <AlertCircle className="size-4" />
                <AlertTitle>需要连接本地微信接入驱动</AlertTitle>
                <AlertDescription className="text-xs">
                  未检测到 <span className="font-mono">WX_PROTOCOL_URL</span>{" "}
                  协议网关服务，暂时无法向手机端推送聊天记录。
                </AlertDescription>
              </Alert>
            )}

            {readiness && readiness.bridge_configured && !readiness.account_online && (
              <Alert variant="warning" className="flex items-center justify-between gap-2">
                <div>
                  <AlertTitle>当前账号已离线</AlertTitle>
                  <AlertDescription className="text-xs">
                    请先扫码重新登录后，再校验协议端可回传会话并传回手机。
                  </AlertDescription>
                </div>
                <Button size="xs" onClick={() => onRequestLogin(account)}>
                  <LogIn className="size-3.5" />
                  立即扫码重登
                </Button>
              </Alert>
            )}

            {readiness &&
              readiness.bridge_configured &&
              readiness.account_online &&
              readiness.remote_data_ready === false && (
                <Alert variant="warning">
                  <AlertCircle className="size-4" />
                  <AlertTitle>协议网关侧暂无微备份原库（.xb）</AlertTitle>
                  <AlertDescription className="text-xs">
                    {readiness.unavailable_reason ||
                      "当前账号为离线导入归档或已清理协议端原备份目录，暂无法直接推回手机微信；可在工作台使用「导出记录」导出 HTML / CSV / JSON 离线存档。"}
                  </AlertDescription>
                </Alert>
              )}

            {sessions.length === 0 ? (
              <Empty className="border bg-muted/20 py-8">
                <EmptyHeader>
                  <EmptyTitle className="text-sm">当前账号暂无可传回的本地会话</EmptyTitle>
                </EmptyHeader>
                <EmptyContent className="flex-row gap-2">
                  <Button size="sm" onClick={() => onRequestBackup(account)}>
                    <UploadCloud className="size-3.5" />
                    去选择备份
                  </Button>
                  <Button size="sm" variant="outline" onClick={onRequestImport}>
                    <FileArchive className="size-3.5" />
                    导入备份包
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="relative flex-1 min-w-[200px]">
                    <Label htmlFor="restore-session-search" className="sr-only">
                      搜索要传回手机的会话
                    </Label>
                    <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
                    <Input
                      id="restore-session-search"
                      value={searchKey}
                      onChange={(e) => setSearchKey(e.target.value)}
                      placeholder="搜索会话或备注名..."
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setSelectedIds(new Set(sessions.map((s) => s.wxid)))}
                    >
                      全选
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setSelectedIds(new Set())}
                    >
                      清空
                    </Button>
                    <Badge variant="secondary" className="tabular-nums text-[11px]">
                      已选 {selectedIds.size}/{sessions.length}
                    </Badge>
                  </div>
                </div>

                <ScrollArea className="h-[240px] rounded-xl border bg-muted/15 p-2">
                  <div className="space-y-1">
                    {filteredSessions.map((s) => {
                      const checked = selectedIds.has(s.wxid);
                      const name = s.remark || s.nickname || s.wxid;
                      const inputId = `res-sess-${s.wxid}`;
                      return (
                        <Label
                          key={s.wxid}
                          htmlFor={inputId}
                          className="flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 cursor-pointer hover:bg-muted/60"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <Checkbox
                              id={inputId}
                              checked={checked}
                              onCheckedChange={(v) => toggleId(s.wxid, Boolean(v))}
                            />
                            <Avatar className="size-7 rounded-lg border shrink-0">
                              <AvatarImage src={s.small_head} />
                              <AvatarFallback className="rounded-lg text-[10px]">
                                {isGroupSession(s) ? <Users className="size-3.5" /> : name.slice(0, 1)}
                              </AvatarFallback>
                            </Avatar>
                            <span className="text-xs font-medium truncate">{name}</span>
                          </div>
                          <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
                            {s.total} 条
                          </span>
                        </Label>
                      );
                    })}
                  </div>
                </ScrollArea>
              </>
            )}
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between border-t pt-3">
          {isRunning ? (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                后台继续
              </Button>
              <Button variant="destructive" onClick={() => void handleCancel()}>
                <Square className="size-3.5" />
                取消传回
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                关闭
              </Button>
              {!status && (
                <Button disabled={!canStart || starting} onClick={() => void handleStart()}>
                  {starting ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <RotateCcw className="size-4" />
                  )}
                  开始传回手机 ({selectedIds.size})
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
