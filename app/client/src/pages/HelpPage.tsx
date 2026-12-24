import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpCircle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Sparkles,
  Terminal,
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
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { api, ApiHttpError } from "@/lib/api";
import {
  BRAND_LOGO_PATH,
  BRAND_NAME,
} from "@/lib/constants";
import {
  getReleaseNotesForVersion,
  normalizeReleaseVersion,
  type ReleaseChangeKind,
  type ReleaseNoteEntry,
} from "@/lib/releaseNotes";
import { getErrorMessage } from "@/lib/utils";
import type {
  AppUpdateCheckResponse,
  AppUpdateStatusResponse,
  AppVersionResponse,
} from "@/types/amicite";

interface HelpPageProps {
  versionInfo: AppVersionResponse | null;
}

const CHANGE_KIND_META: Record<
  ReleaseChangeKind,
  { label: string; variant: "default" | "secondary" | "outline" }
> = {
  feat: { label: "新增", variant: "default" },
  improve: { label: "优化", variant: "secondary" },
  fix: { label: "修复", variant: "outline" },
};

function formatBuildDate(val: string | undefined): string {
  if (!val || val === "unknown") return "";
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return val;
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTime(ts?: number): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatElapsedDuration(startedAtMs?: number, nowMs = Date.now()): string {
  if (!startedAtMs || startedAtMs <= 0) return "";
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  const secs = String(totalSec % 60).padStart(2, "0");
  return hrs > 0
    ? `已耗时 ${String(hrs).padStart(2, "0")}:${mins}:${secs}`
    : `已耗时 ${mins}:${secs}`;
}

function ReleaseChangeList({ entry }: { entry: ReleaseNoteEntry }) {
  return (
    <ul className="space-y-2 text-sm">
      {entry.changes.map((item, idx) => {
        const meta = CHANGE_KIND_META[item.kind];
        return (
          <li key={`${entry.version}-${idx}`} className="flex items-start gap-2.5 leading-relaxed">
            <Badge
              variant={meta.variant}
              className="mt-0.5 shrink-0 px-1.5 py-0 text-[10px] font-medium"
            >
              {meta.label}
            </Badge>
            <span className="text-foreground/90">{item.text}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function HelpPage({ versionInfo }: HelpPageProps) {
  const [checking, setChecking] = useState(false);
  const [checkInfo, setCheckInfo] = useState<AppUpdateCheckResponse | null>(null);
  const [updateState, setUpdateState] = useState<AppUpdateStatusResponse | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [waitingReconnect, setWaitingReconnect] = useState(false);
  const [cancellingUpdate, setCancellingUpdate] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const handleCheck = useCallback(async (silent = false) => {
    setChecking(true);
    try {
      const res = await api.checkForUpdates();
      setCheckInfo(res);
      if (!silent) {
        if (res.check_error) {
          toast.error(`检查更新失败：${res.check_error}`);
        } else if (res.has_update) {
          toast.success("发现可用新版本，可点击「立即更新」");
        } else {
          toast.success("当前已是最新版本");
        }
      }
    } catch (err) {
      if (!silent) {
        toast.error(`检查更新失败：${getErrorMessage(err, "网络请求异常")}`);
      }
    } finally {
      setChecking(false);
    }
  }, []);

  const startHealthReconnectPoll = useCallback(() => {
    stopPolling();
    setWaitingReconnect(true);
    pollTimerRef.current = window.setInterval(() => {
      void fetch("/healthz", { cache: "no-store" })
        .then((res) => {
          if (res.ok) {
            stopPolling();
            toast.success(`${BRAND_NAME} 已更新并重启完成，即将刷新页面`);
            window.setTimeout(() => {
              window.location.reload();
            }, 600);
          }
        })
        .catch(() => {
          // 服务重启期间连接断开属正常现象，继续等待恢复
        });
    }, 1500);
  }, [stopPolling]);

  const startStatusPolling = useCallback(() => {
    stopPolling();
    pollTimerRef.current = window.setInterval(() => {
      void api
        .getUpdateStatus()
        .then((st) => {
          setUpdateState(st);
          if (st.phase === "restarting" || st.phase === "done") {
            startHealthReconnectPoll();
          } else if (st.phase === "error") {
            stopPolling();
            toast.error(st.error || st.message || "更新失败");
          } else if (st.phase === "idle") {
            stopPolling();
          }
        })
        .catch(() => {
          startHealthReconnectPoll();
        });
    }, 1000);
  }, [startHealthReconnectPoll, stopPolling]);

  useEffect(() => {
    void handleCheck(true);
    void api
      .getUpdateStatus()
      .then((st) => {
        if (
          (st.phase as string) === "checking" ||
          st.phase === "pulling" ||
          st.phase === "recreating" ||
          st.phase === "restarting"
        ) {
          setUpdateState(st);
          startStatusPolling();
        }
      })
      .catch(() => {
        // ignore
      });
    return () => stopPolling();
  }, [handleCheck, startStatusPolling, stopPolling]);

  const handleApplyUpdate = async () => {
    setConfirmOpen(false);
    try {
      const res = await api.applyUpdate();
      if (res.blocked || res.code !== 1) {
        toast.warning(res.msg || "当前存在进行中的任务，暂不可应用更新");
        return;
      }
      setUpdateState(res);
      startStatusPolling();
    } catch (err) {
      const msg = getErrorMessage(err, "请求异常");
      const errObj = err as { status?: number; blocked?: boolean } | null;
      if (
        (err instanceof ApiHttpError && (err.status === 409 || err.blocked)) ||
        errObj?.status === 409 ||
        errObj?.blocked === true
      ) {
        toast.warning(msg);
        return;
      }
      toast.error(`启动更新失败：${msg}`);
    }
  };

  const handleCancelUpdate = async () => {
    setCancellingUpdate(true);
    try {
      const res = await api.cancelUpdate();
      stopPolling();
      setWaitingReconnect(false);
      const nextState: AppUpdateStatusResponse = res.state
        ? { ...res, ...res.state }
        : res;
      setUpdateState({
        ...nextState,
        phase: nextState.phase ?? "idle",
        progress: nextState.progress ?? 0,
        message: nextState.message || "已取消更新",
      });
      toast.info(nextState.message || "已取消更新");
    } catch (err) {
      toast.error(`取消更新失败：${getErrorMessage(err, "请求异常")}`);
    } finally {
      setCancellingUpdate(false);
    }
  };

  const updatePhase = updateState?.phase as string | undefined;
  const isUpdating =
    waitingReconnect ||
    updatePhase === "checking" ||
    updatePhase === "pulling" ||
    updatePhase === "recreating" ||
    updatePhase === "restarting";
  const canCancelUpdate =
    !waitingReconnect && (updatePhase === "checking" || updatePhase === "pulling");

  useEffect(() => {
    if (!isUpdating || !updateState?.started_at) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isUpdating, updateState?.started_at]);

  const elapsedText = isUpdating
    ? formatElapsedDuration(updateState?.started_at, nowMs)
    : "";
  const displayVersion = checkInfo?.current.version || versionInfo?.version || "";
  const normalizedDisplayVersion = normalizeReleaseVersion(displayVersion);
  const { current: currentNotes, exactMatch } = useMemo(
    () => getReleaseNotesForVersion(displayVersion),
    [displayVersion]
  );
  const remoteVersion = normalizeReleaseVersion(checkInfo?.remote?.version);
  const remoteBuildDate = formatBuildDate(checkInfo?.remote?.build_date);

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold tracking-tight">版本与帮助</h1>

      <Card className="py-5">
        <CardContent className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <img
              src={BRAND_LOGO_PATH}
              alt={BRAND_NAME}
              draggable={false}
              className="size-12 shrink-0 rounded-xl shadow-xs pointer-events-none"
            />
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold">{BRAND_NAME}</h2>
              {displayVersion && (
                <Badge variant="secondary" className="font-mono">
                  v{normalizedDisplayVersion || displayVersion}
                </Badge>
              )}
              {checkInfo && !checkInfo.check_error && (
                <Badge variant={checkInfo.has_update ? "default" : "outline"}>
                  {checkInfo.has_update ? "发现新版本" : "已是最新"}
                </Badge>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={checking || isUpdating}
              onClick={() => void handleCheck(false)}
            >
              {checking ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <RefreshCw className="size-4" />
              )}
              检查更新
            </Button>
            {checkInfo?.has_update && (
              <Button
                size="sm"
                disabled={isUpdating || !checkInfo.supported}
                onClick={() => setConfirmOpen(true)}
              >
                {isUpdating ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <ArrowUpCircle className="size-4" />
                )}
                立即更新
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Sparkles className="size-4 text-primary" />
            本地更新内容
          </CardTitle>
          {checkInfo?.checked_at || (checkInfo?.resolved_registry && !checkInfo.check_error) ? (
            <CardAction className="flex flex-wrap items-center justify-end gap-2">
              {checkInfo?.resolved_registry && !checkInfo.check_error && (
                <Badge
                  variant="outline"
                  className="font-mono text-[11px] font-normal text-muted-foreground tabular-nums"
                >
                  {checkInfo.resolved_registry === "ghcr.io"
                    ? `直连源 ${checkInfo.resolved_registry}`
                    : `加速源 ${checkInfo.resolved_registry}`}
                  {typeof checkInfo.registry_latency_ms === "number"
                    ? ` · ${Math.round(checkInfo.registry_latency_ms)}ms`
                    : ""}
                </Badge>
              )}
              {checkInfo?.checked_at ? (
                <span className="text-xs text-muted-foreground">
                  上次检查 {formatTime(checkInfo.checked_at)}
                </span>
              ) : null}
            </CardAction>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-4">
          {isUpdating && (
            <div className="space-y-2.5 rounded-lg border border-border bg-muted/40 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
                <span className="flex items-center gap-2 min-w-0">
                  <Loader2 className="size-4 animate-spin text-primary shrink-0" />
                  <span className="break-words">
                    {waitingReconnect
                      ? "正在重启兰言服务，等待页面自动恢复..."
                      : updateState?.message || "正在应用更新..."}
                  </span>
                </span>
                <div className="flex items-center gap-2.5 shrink-0">
                  {elapsedText && (
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {elapsedText}
                    </span>
                  )}
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {waitingReconnect ? 95 : (updateState?.progress ?? 0)}%
                  </span>
                  {canCancelUpdate && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={cancellingUpdate}
                      onClick={() => void handleCancelUpdate()}
                    >
                      {cancellingUpdate && <Loader2 className="size-3 animate-spin" />}
                      取消更新
                    </Button>
                  )}
                </div>
              </div>
              <Progress value={waitingReconnect ? 95 : (updateState?.progress ?? 10)} />
            </div>
          )}

          {updateState?.phase === "error" && !isUpdating && (
            <Alert variant="destructive">
              <AlertTitle>更新失败</AlertTitle>
              <AlertDescription>{updateState.error || updateState.message}</AlertDescription>
            </Alert>
          )}

          {checkInfo?.check_error && (
            <Alert variant="warning">
              <AlertTitle>暂未检测到在线更新状态</AlertTitle>
              <AlertDescription>
                当前暂无法检测新版本，以下为本地已安装版本的更新说明。
              </AlertDescription>
            </Alert>
          )}

          {checkInfo && !checkInfo.supported && (
            <Alert>
              <Terminal className="size-4" />
              <AlertTitle>当前环境未挂载容器升级权限，请使用宿主机命令升级</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>
                  {checkInfo.unsupported_reason ||
                    "当前本地数据与更新日志可正常查阅；请在宿主机部署目录执行以下命令同步拉取完整镜像并重建容器："}
                </p>
                <div className="rounded-md border border-border bg-muted/60 px-3 py-2 font-mono text-xs text-foreground select-all">
                  docker compose pull && docker compose up -d
                </div>
              </AlertDescription>
            </Alert>
          )}

          {checkInfo && !checkInfo.check_error && checkInfo.has_update && (
            <Alert>
              <ArrowUpCircle className="size-4 text-primary" />
              <AlertTitle>
                发现新版本{remoteVersion ? ` v${remoteVersion}` : ""}
                {checkInfo.update_method === "bundle" ? "（应用层热更新）" : ""}
              </AlertTitle>
              <AlertDescription>
                {!checkInfo.supported
                  ? remoteBuildDate
                    ? `新版本构建于 ${remoteBuildDate}，请在宿主机执行上方 docker compose 命令完成升级，本地备份数据与设置不会丢失。`
                    : "请在宿主机执行上方 docker compose 命令升级到最新构建，本地备份数据与设置不会丢失。"
                  : remoteBuildDate
                  ? `新版本构建于 ${remoteBuildDate}，点击右上角「立即更新」即可平滑升级，本地备份数据与设置不会丢失。`
                  : "点击右上角「立即更新」即可平滑升级到最新构建，本地备份数据与设置不会丢失。"}
              </AlertDescription>
            </Alert>
          )}

          {checkInfo && !checkInfo.check_error && !checkInfo.has_update && (
            <Alert variant="success">
              <CheckCircle2 className="size-4" />
              <AlertTitle>当前已是最新版本</AlertTitle>
              <AlertDescription>
                本地运行版本与最新构建一致，无需更新。
              </AlertDescription>
            </Alert>
          )}

          <div className="rounded-xl border border-border bg-muted/20 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-semibold">
                  v{exactMatch ? currentNotes.version : normalizedDisplayVersion || currentNotes.version}
                </span>
                <Badge variant="secondary" className="text-[11px]">
                  当前本地版本
                </Badge>
              </div>
              <span className="text-xs text-muted-foreground tabular-nums">
                {currentNotes.date}
              </span>
            </div>
            <p className="text-sm font-medium text-foreground">{currentNotes.summary}</p>
            <Separator />
            <ReleaseChangeList entry={currentNotes} />
          </div>
        </CardContent>
      </Card>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认更新 {BRAND_NAME}？</AlertDialogTitle>
            <AlertDialogDescription>
              {checkInfo?.update_method === "bundle"
                ? `${BRAND_NAME} 将应用已启用验签的应用层热更新包并平滑重启服务（仅更新 Web 与后端应用层，不包含底层系统依赖与协议桥接容器）。更新期间页面会短暂断开，本地备份数据与设置不会丢失。`
                : `${BRAND_NAME} 将自动拉取完整新镜像并平滑重建容器（约需 5～15 秒）。更新期间页面会短暂断开，完成后将自动刷新恢复，本地备份数据与设置不会丢失。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleApplyUpdate()}>
              立即更新
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
