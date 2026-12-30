import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, FolderSearch, HardDrive, Loader2, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { RedundantDirsCleanupDialog } from "@/components/RedundantDirsCleanupDialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { api, formatBytes } from "@/lib/api";
import {
  ACCOUNT_UNLOCKED_EVENT,
  API_CODE,
  STORAGE_CACHE_CLEANED_EVENT,
  WXBACKUP_IMPORT_COMPLETED_EVENT,
} from "@/lib/constants";
import { getErrorMessage } from "@/lib/utils";
import type { RedundantImportedDir, StorageTempCacheReport } from "@/types/amicite";

const BANNER_RECLAIMABLE_THRESHOLD_BYTES = 64 * 1024 * 1024;
const BANNER_MEDIA_CACHE_THRESHOLD_BYTES = 2 * 1024 * 1024 * 1024;

interface StorageCacheBannerProps {
  variant?: "banner" | "card";
  refreshSignal?: number;
  onCleaned?: () => Promise<void> | void;
  onReviewMigration?: (suggestedPath?: string) => void;
}

export function StorageCacheBanner({
  variant = "banner",
  refreshSignal = 0,
  onCleaned,
  onReviewMigration,
}: StorageCacheBannerProps) {
  const [report, setReport] = useState<StorageTempCacheReport | null>(null);
  const [backgroundScanning, setBackgroundScanning] = useState(false);
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [includeMediaCache, setIncludeMediaCache] = useState(false);
  const [includeUnreferencedMigration, setIncludeUnreferencedMigration] = useState(false);
  const [unreferencedUserTouched, setUnreferencedUserTouched] = useState(false);
  const [readonlyBlocked, setReadonlyBlocked] = useState(false);
  const [pendingRedundantDirs, setPendingRedundantDirs] = useState<RedundantImportedDir[] | null>(
    null
  );
  const reqSeqRef = useRef(0);

  const applyReport = useCallback(
    (next: StorageTempCacheReport, nextReadonlyBlocked?: boolean) => {
      if (next.scanning) {
        setBackgroundScanning(true);
        setReport((prev) => (prev && !prev.scanning ? prev : next));
        return;
      }
      setBackgroundScanning(false);
      setReport(next);
      if (nextReadonlyBlocked !== undefined) {
        setReadonlyBlocked(nextReadonlyBlocked);
      }
      if (!unreferencedUserTouched) {
        setIncludeUnreferencedMigration(
          next.has_unsynced_xb === false && (next.cleanable_unreferenced_bytes ?? 0) > 0
        );
      }
    },
    [unreferencedUserTouched]
  );

  const loadStats = useCallback(
    async (force = false) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      try {
        const res = await api.getTempCacheStats(force ? { force: true } : undefined);
        if (seq !== reqSeqRef.current) return;
        if (res.code === API_CODE.OK) {
          applyReport(res);
        }
      } catch {
        // ignore transient poll failure
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [applyReport]
  );

  useEffect(() => {
    void loadStats();
  }, [loadStats, refreshSignal]);

  // 首次或后台全量扫描进行中（慢 NAS 可达数分钟）：已有稳定报告时保持原视图不闪烁，定时静默重拉更新
  useEffect(() => {
    if (!backgroundScanning && !report?.scanning) return;
    const timer = setInterval(() => {
      void loadStats();
    }, 10_000);
    return () => clearInterval(timer);
  }, [backgroundScanning, report?.scanning, loadStats]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUnlocked = () => {
      void loadStats();
    };
    const onRefreshForce = () => {
      void loadStats(true);
    };
    window.addEventListener(ACCOUNT_UNLOCKED_EVENT, onUnlocked);
    window.addEventListener(WXBACKUP_IMPORT_COMPLETED_EVENT, onRefreshForce);
    window.addEventListener(STORAGE_CACHE_CLEANED_EVENT, onRefreshForce);
    return () => {
      window.removeEventListener(ACCOUNT_UNLOCKED_EVENT, onUnlocked);
      window.removeEventListener(WXBACKUP_IMPORT_COMPLETED_EVENT, onRefreshForce);
      window.removeEventListener(STORAGE_CACHE_CLEANED_EVENT, onRefreshForce);
    };
  }, [loadStats]);

  const handleCleanup = async (
    forceIncludeMediaCache?: boolean,
    forceIncludeUnreferenced?: boolean
  ) => {
    setCleaning(true);
    try {
      const res = await api.cleanupTempCache({
        includeMediaCache:
          forceIncludeMediaCache ?? (variant === "card" ? includeMediaCache : false),
        includeEncryptedTemp: true,
        includeUnreferencedMigration:
          forceIncludeUnreferenced ?? (variant === "card" ? includeUnreferencedMigration : false),
      });
      if (res.code !== API_CODE.OK) {
        toast.error(res.msg || "清理传输缓存失败");
        return;
      }
      applyReport(res, Boolean(res.readonly_blocked));
      const freedDisplay =
        res.actual_disk_freed_bytes > 0 ? res.actual_disk_freed_bytes : res.unlinked_bytes;
      if (res.readonly_blocked && res.deleted_files === 0) {
        toast.warning(
          "部分缓存受只读挂载或权限限制未能清理，请检查目录写入权限"
        );
      } else {
        toast.success(
          res.deleted_files > 0 || freedDisplay > 0
            ? `已清理 ${res.deleted_files} 项缓存残留，释放空间 ${formatBytes(freedDisplay)}`
            : "当前没有可清理的缓存或加密残留"
        );
      }
      await onCleaned?.();
    } catch (err) {
      toast.error(getErrorMessage(err, "清理传输缓存请求失败"));
    } finally {
      setCleaning(false);
    }
  };

  if (!report || report.scanning) {
    if (variant !== "card" || (!loading && !report?.scanning)) {
      return null;
    }
    return (
      <Card className="gap-4 py-5">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Sparkles className="size-4 text-primary" />
            存储空间与传输缓存清理
          </CardTitle>
          <CardDescription className="flex items-center gap-2">
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
            正在扫描存储目录与缓存残留，请稍候...
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const diskTotal = report.disk_total_bytes;
  const diskFree = report.disk_free_bytes;
  const diskUsedPct =
    diskTotal > 0
      ? Math.max(0, Math.min(100, Math.round(((diskTotal - diskFree) / diskTotal) * 100)))
      : 0;
  const totalTempFiles =
    report.encrypted_temp_files + report.aborted_unreferenced_files;
  const migrationReviewBytes = report.encrypted_temp_bytes + report.aborted_unreferenced_bytes;
  const appCacheBytes = report.reclaimable_bytes + report.media_cache_bytes;
  const totalCacheBytes = appCacheBytes + migrationReviewBytes;
  const detectedDirs = report.detected_dirs ?? [];
  const redundantDirs = report.redundant_imported_dirs ?? [];
  const redundantBytes = report.redundant_imported_bytes ?? 0;
  const redundantFreeableBytes = report.redundant_disk_freeable_bytes ?? 0;
  const primaryDetectedDir =
    detectedDirs.find((d) => d.has_unsynced_xb)?.path ?? detectedDirs[0]?.path;
  const cleanableUnrefBytes = report.cleanable_unreferenced_bytes ?? 0;
  const hasExplicitXbState = report.has_unsynced_xb !== undefined;
  const hasUnsyncedXb = Boolean(report.has_unsynced_xb);

  const redundantConfirmModal = (
    <RedundantDirsCleanupDialog
      open={Boolean(pendingRedundantDirs && pendingRedundantDirs.length > 0)}
      dirs={pendingRedundantDirs ?? []}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setPendingRedundantDirs(null);
      }}
      onCompleted={async (res) => {
        applyReport(res, Boolean(res.readonly_blocked));
        await onCleaned?.();
      }}
    />
  );

  if (variant === "banner") {
    const hasHighCache =
      migrationReviewBytes >= BANNER_RECLAIMABLE_THRESHOLD_BYTES ||
      report.reclaimable_bytes >= BANNER_RECLAIMABLE_THRESHOLD_BYTES ||
      report.media_cache_bytes >= BANNER_MEDIA_CACHE_THRESHOLD_BYTES ||
      hasUnsyncedXb ||
      redundantDirs.length > 0;
    // 存储空间告急仅在无用缓存确实占用较多时触发；正在上传数据或仅正常数据占满时不误报
    const lowDiskWithCache = report.disk_low_space && totalCacheBytes >= BANNER_RECLAIMABLE_THRESHOLD_BYTES;
    const shouldShow = lowDiskWithCache || hasHighCache || readonlyBlocked;
    if (!shouldShow) {
      return null;
    }

    const showMigrationReviewAction =
      migrationReviewBytes > 0 || detectedDirs.length > 0 || redundantDirs.length > 0;
    const isCritical = lowDiskWithCache;
    const canOneClickCleanInBanner =
      report.reclaimable_bytes > 0 || (hasExplicitXbState && !hasUnsyncedXb && cleanableUnrefBytes > 0);
    const shouldIncludeUnrefOnBannerClean =
      hasExplicitXbState && !hasUnsyncedXb && cleanableUnrefBytes > 0;

    return (
      <>
      <Alert variant={isCritical ? "destructive" : "warning"}>
        <AlertTriangle className="size-4" />
        <AlertTitle className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {isCritical
              ? `存储空间告急（仅剩 ${formatBytes(diskFree)} 可用，缓存占用 ${formatBytes(totalCacheBytes)}）`
              : hasExplicitXbState && hasUnsyncedXb
                ? `检测到未导入微备份数据（目录总计 ${formatBytes(migrationReviewBytes || report.reclaimable_bytes)}）`
                : !hasUnsyncedXb && redundantDirs.length > 0 && migrationReviewBytes < BANNER_RECLAIMABLE_THRESHOLD_BYTES
                  ? `检测到 ${redundantDirs.length} 个已完整导入的原备份 / 冗余目录（共 ${formatBytes(redundantBytes)}）`
                  : hasExplicitXbState && !hasUnsyncedXb && migrationReviewBytes >= BANNER_RECLAIMABLE_THRESHOLD_BYTES
                    ? `检测到 ${formatBytes(migrationReviewBytes)} 已归档迁移残留（数据已入库）`
                    : migrationReviewBytes >= BANNER_RECLAIMABLE_THRESHOLD_BYTES
                      ? `检测到 ${formatBytes(migrationReviewBytes)} 待核验迁移残留`
                      : `检测到 ${formatBytes(appCacheBytes)} 可清理缓存`}
          </span>
          {showMigrationReviewAction ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {hasExplicitXbState && hasUnsyncedXb ? (
                <>
                  <Button
                    type="button"
                    size="xs"
                    variant={isCritical ? "destructive" : "default"}
                    disabled={!onReviewMigration}
                    onClick={() => onReviewMigration?.(primaryDetectedDir)}
                  >
                    <FolderSearch className="size-3.5" />
                    一键导入历史备份
                  </Button>
                  {canOneClickCleanInBanner && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={cleaning || Boolean(report.active_upload)}
                      onClick={() => void handleCleanup(report.media_cache_bytes > 0, false)}
                    >
                      {cleaning ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="size-3.5" />
                      )}
                      {cleaning ? "清理中..." : "一键清理"}
                    </Button>
                  )}
                  {redundantDirs.length > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={cleaning}
                      onClick={() => setPendingRedundantDirs(redundantDirs)}
                    >
                      <Trash2 className="size-3.5" />
                      清理已导入原目录
                    </Button>
                  )}
                </>
              ) : hasExplicitXbState && !hasUnsyncedXb ? (
                <>
                  {redundantDirs.length > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant={isCritical ? "destructive" : "default"}
                      disabled={cleaning}
                      onClick={() => setPendingRedundantDirs(redundantDirs)}
                    >
                      <Trash2 className="size-3.5" />
                      一键清理冗余目录
                    </Button>
                  )}
                  {canOneClickCleanInBanner && (
                    <Button
                      type="button"
                      size="xs"
                      variant={redundantDirs.length > 0 ? "outline" : isCritical ? "destructive" : "default"}
                      disabled={cleaning || Boolean(report.active_upload)}
                      onClick={() =>
                        void handleCleanup(
                          report.media_cache_bytes > 0,
                          shouldIncludeUnrefOnBannerClean
                        )
                      }
                    >
                      {cleaning ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="size-3.5" />
                      )}
                      {cleaning ? "清理中..." : "一键清理残留"}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant={
                      canOneClickCleanInBanner || redundantDirs.length > 0
                        ? "outline"
                        : isCritical
                          ? "destructive"
                          : "default"
                    }
                    disabled={!onReviewMigration}
                    onClick={() => onReviewMigration?.(primaryDetectedDir)}
                  >
                    <FolderSearch className="size-3.5" />
                    导入历史备份
                  </Button>
                </>
              ) : (
                <>
                  {report.reclaimable_bytes > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant={isCritical ? "destructive" : "default"}
                      disabled={cleaning || Boolean(report.active_upload)}
                      onClick={() => void handleCleanup(report.media_cache_bytes > 0)}
                    >
                      {cleaning ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="size-3.5" />
                      )}
                      {cleaning ? "清理中..." : "一键清理"}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant={report.reclaimable_bytes > 0 ? "outline" : isCritical ? "destructive" : "default"}
                    disabled={!onReviewMigration}
                    onClick={() => onReviewMigration?.(primaryDetectedDir)}
                  >
                    <FolderSearch className="size-3.5" />
                    扫描微备份目录
                  </Button>
                </>
              )}
            </div>
          ) : (
            <Button
              type="button"
              size="xs"
              variant={isCritical ? "destructive" : "default"}
              disabled={cleaning || Boolean(report.active_upload)}
              onClick={() => void handleCleanup(report.media_cache_bytes > 0)}
            >
              {cleaning ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Sparkles className="size-3.5" />
              )}
              {report.active_upload ? "任务完成后可清理" : cleaning ? "清理中..." : "清理缓存"}
            </Button>
          )}
        </AlertTitle>
        <AlertDescription className="mt-1 space-y-1.5 text-xs leading-relaxed">
          <p>
            {hasExplicitXbState && hasUnsyncedXb
              ? `发现尚未合并入库的微备份目录（共 ${totalTempFiles} 项相关缓存，加密分片 ${formatBytes(
                  report.encrypted_temp_bytes
                )}，冗余附件 ${formatBytes(
                  report.aborted_unreferenced_bytes
                )}）。点击「一键导入历史备份」即可打开导入弹窗并自动扫描合并。`
              : !hasUnsyncedXb && redundantDirs.length > 0 && migrationReviewBytes === 0
                ? `以下原微备份目录或旧默认路径副本中的消息与媒体已完整归档至兰言独立目录（独立可释放空间约 ${formatBytes(
                    redundantFreeableBytes
                  )}），点击「一键清理冗余目录」即可安全移除。`
                : hasExplicitXbState && !hasUnsyncedXb && migrationReviewBytes > 0
                ? `该目录下共有 ${totalTempFiles} 个已无数据库引用的残留文件（加密分片 ${formatBytes(
                    report.encrypted_temp_bytes
                  )}，冗余附件 ${formatBytes(
                    report.aborted_unreferenced_bytes
                  )}）。对应 .xb 数据已全部归档，可直接点击「一键清理残留」释放空间，不影响已入库消息与媒体。`
                : migrationReviewBytes > 0
                  ? `共发现 ${totalTempFiles} 个待核验迁移文件（加密分片 ${formatBytes(
                      report.encrypted_temp_bytes
                    )}，未入库残留 ${formatBytes(
                      report.aborted_unreferenced_bytes
                    )}）。这些文件可能仍是待导入内容，清理前请先扫描并确认归档结果。${
                      appCacheBytes > 0
                        ? `另有 ${formatBytes(appCacheBytes)} 应用暂存与媒体缓存可在系统设置中清理。`
                        : ""
                    }`
                  : isCritical
                    ? `当前可用空间不足，且检测到 ${formatBytes(appCacheBytes)} 可清理缓存（应用暂存 ${formatBytes(report.reclaimable_bytes)}、媒体缓存 ${formatBytes(report.media_cache_bytes)}）。`
                    : `发现 ${formatBytes(appCacheBytes)} 可清理缓存（应用暂存 ${formatBytes(report.reclaimable_bytes)}、媒体缓存 ${formatBytes(report.media_cache_bytes)}），可在系统设置中清理。`}
          </p>
          {redundantDirs.length > 0 && (
            <div className="space-y-0.5">
              {redundantDirs.map((dir) => (
                <p key={dir.path} className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">
                    {dir.kind === "imported_wxbackup" ? "已导入原目录：" : "旧路径媒体副本："}
                  </span>
                  <code className="font-mono break-all rounded bg-background/60 px-1 py-0.5 text-[11px]">
                    {dir.path}
                  </code>
                  <span className="tabular-nums text-muted-foreground">
                    （目录 {formatBytes(dir.logical_bytes)}，可释放{" "}
                    {formatBytes(dir.disk_freeable_bytes)}）
                  </span>
                </p>
              ))}
            </div>
          )}
          {detectedDirs.length > 0 && (
            <div className="space-y-0.5">
              {detectedDirs.map((dir) => (
                <p key={dir.path} className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">命中目录：</span>
                  <code className="font-mono break-all rounded bg-background/60 px-1 py-0.5 text-[11px]">
                    {dir.path}
                  </code>
                  <span className="tabular-nums text-muted-foreground">
                    （{formatBytes(dir.total_bytes)}）
                  </span>
                </p>
              ))}
            </div>
          )}
          {readonlyBlocked && (
            <p className="font-medium">
              部分应用暂存因只读或权限限制未清理；迁移目录内容仍予保留。
            </p>
          )}
        </AlertDescription>
      </Alert>
      {redundantConfirmModal}
      </>
    );
  }

  return (
    <>
    <Card className="gap-4 py-5">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Sparkles className="size-4 text-primary" />
          存储空间与传输缓存清理
        </CardTitle>
        <CardDescription>
          系统支持自动及一键清理已完成的协议加密分片、应用更新暂存，并可按需清理未入库迁移冗余附件（严格保留 .xb 与已入库媒体）。
        </CardDescription>
        <CardAction className="flex items-center gap-2">
          <Badge variant={report.disk_low_space ? "destructive" : "secondary"}>
            {diskTotal > 0 ? `剩余 ${formatBytes(diskFree)}` : "缓存管理"}
          </Badge>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={loading || cleaning}
            onClick={() => void loadStats(true)}
            aria-label="重新扫描存储缓存"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          </Button>
        </CardAction>
      </CardHeader>

      <CardContent className="space-y-3.5 text-xs">
        {diskTotal > 0 && (
          <div className="space-y-1.5 rounded-xl border bg-muted/25 px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <HardDrive className="size-3.5 text-primary" />
                磁盘容量使用率（{diskUsedPct}%）
              </span>
              <span className="text-muted-foreground tabular-nums">
                可用 {formatBytes(diskFree)} / 共 {formatBytes(diskTotal)}
              </span>
            </div>
            <Progress value={diskUsedPct} className="h-1.5" />
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5">
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">协议加密分片 (BAK_*)</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums">
              {formatBytes(report.encrypted_temp_bytes)}
            </p>
          </div>
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">未入库迁移冗余文件</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums">
              {formatBytes(report.aborted_unreferenced_bytes)}
            </p>
          </div>
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">可清理应用暂存</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums">
              {formatBytes(report.update_staging_bytes)}
            </p>
          </div>
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">本地媒体镜像缓存</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums">
              {formatBytes(report.media_cache_bytes)}
            </p>
          </div>
        </div>

        {redundantDirs.length > 0 && (
          <div className="rounded-lg border bg-muted/20 px-3 py-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] font-medium text-foreground">
                已归档的可清理冗余目录（不影响当前聊天记录与媒体库）
              </p>
              {redundantDirs.length > 1 && (
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  disabled={cleaning}
                  onClick={() => setPendingRedundantDirs(redundantDirs)}
                >
                  <Trash2 className="size-3.5" />
                  一键清理全部 ({redundantDirs.length})
                </Button>
              )}
            </div>
            <div className="space-y-1.5">
              {redundantDirs.map((dir) => (
                <div
                  key={dir.path}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="font-mono text-[11px] break-all text-foreground">
                        {dir.path}
                      </code>
                      <Badge variant="secondary" className="text-[10px]">
                        {dir.kind === "imported_wxbackup" ? "已导入原目录" : "旧路径副本"}
                      </Badge>
                      {dir.all_hardlinked && (
                        <Badge variant="outline" className="text-[10px]">
                          硬链接共享
                        </Badge>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground tabular-nums">
                      {dir.file_count.toLocaleString()} 个文件 · 目录 {formatBytes(dir.logical_bytes)}{" "}
                      · 可释放 {formatBytes(dir.disk_freeable_bytes)}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={cleaning}
                    onClick={() => setPendingRedundantDirs([dir])}
                  >
                    <Trash2 className="size-3.5" />
                    删除原目录
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}

        {detectedDirs.length > 0 && (
          <div className="rounded-lg border bg-muted/20 px-3 py-2.5 space-y-1.5">
            <p className="text-[11px] font-medium text-foreground">
              命中的待核验目录
            </p>
            <div className="space-y-1.5">
              {detectedDirs.map((dir) => (
                <div
                  key={dir.path}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <code className="font-mono text-[11px] break-all text-foreground">
                      {dir.path}
                    </code>
                    <p className="text-[11px] text-muted-foreground tabular-nums">
                      共 {formatBytes(dir.total_bytes)}
                      {dir.encrypted_temp_files > 0
                        ? ` · 加密分片 ${dir.encrypted_temp_files} 项 (${formatBytes(dir.encrypted_temp_bytes)})`
                        : ""}
                      {dir.aborted_unreferenced_files > 0
                        ? ` · 未核验文件 ${dir.aborted_unreferenced_files} 项 (${formatBytes(dir.aborted_unreferenced_bytes)})`
                        : ""}
                    </p>
                  </div>
                  {onReviewMigration && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => onReviewMigration(dir.path)}
                    >
                      <FolderSearch className="size-3.5" />
                      扫描此目录
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="space-y-2 pt-0.5">
          <div className="flex items-center gap-2">
            <Checkbox
              id="cleanup-include-media-cache"
              checked={includeMediaCache}
              onCheckedChange={(checked) => setIncludeMediaCache(checked === true)}
            />
            <Label
              htmlFor="cleanup-include-media-cache"
              className="text-xs text-muted-foreground cursor-pointer font-normal"
            >
              同时清空本地转码与媒体镜像缓存（{formatBytes(report.media_cache_bytes)}，不影响已归档消息）
            </Label>
          </div>
          {report.aborted_unreferenced_bytes > 0 && (
            <div className="flex items-center gap-2">
              <Checkbox
                id="cleanup-include-unreferenced-migration"
                checked={includeUnreferencedMigration}
                onCheckedChange={(checked) => {
                  setUnreferencedUserTouched(true);
                  setIncludeUnreferencedMigration(checked === true);
                }}
              />
              <Label
                htmlFor="cleanup-include-unreferenced-migration"
                className="text-xs text-muted-foreground cursor-pointer font-normal"
              >
                {hasExplicitXbState && !hasUnsyncedXb && cleanableUnrefBytes > 0
                  ? `同时清理已核验无引用的迁移残留文件（${formatBytes(report.aborted_unreferenced_bytes)}，对应 .xb 已入库，严格保留 .xb 与已入库附件）`
                  : `同时清理未入库的迁移目录冗余文件（${formatBytes(report.aborted_unreferenced_bytes)}，严格保留 .xb 与已入库附件）`}
              </Label>
            </div>
          )}
        </div>

        {readonlyBlocked && (
          <Alert variant="warning" className="px-3.5 py-2.5">
            <AlertDescription className="text-xs">
              协议共享卷为只读挂载，请在宿主机或飞牛文件管理中删除{" "}
              <code className="font-mono">MigrationFiles</code> 下的 <code className="font-mono">BAK_*</code>{" "}
              大文件并更新容器挂载权限。
            </AlertDescription>
          </Alert>
        )}
      </CardContent>

      <CardFooter className="flex-wrap justify-between gap-2 border-t [.border-t]:pt-4">
        <span className="text-xs text-muted-foreground tabular-nums">
          可清理回收{" "}
          <strong className="text-foreground">
            {formatBytes(
              report.reclaimable_bytes +
                (includeMediaCache ? report.media_cache_bytes : 0) +
                (includeUnreferencedMigration ? report.aborted_unreferenced_bytes : 0)
            )}
          </strong>
        </span>

        <Button
          type="button"
          size="sm"
          disabled={cleaning || Boolean(report.active_upload)}
          onClick={() => void handleCleanup()}
        >
          {cleaning ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Sparkles className="size-3.5" />
          )}
          {report.active_upload
            ? "传输完成后可清理"
            : cleaning
              ? "正在清理缓存与残留..."
              : "一键清理缓存与加密残留"}
        </Button>
      </CardFooter>
    </Card>
    {redundantConfirmModal}
    </>
  );
}
