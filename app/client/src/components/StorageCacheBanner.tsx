import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, FolderSearch, HardDrive, Loader2, RefreshCw, Sparkles } from "lucide-react";
import { toast } from "sonner";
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
import { API_CODE } from "@/lib/constants";
import { getErrorMessage } from "@/lib/utils";
import type { StorageTempCacheReport } from "@/types/amicite";

const BANNER_RECLAIMABLE_THRESHOLD_BYTES = 64 * 1024 * 1024;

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
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [includeMediaCache, setIncludeMediaCache] = useState(false);
  const [readonlyBlocked, setReadonlyBlocked] = useState(false);

  const loadStats = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const res = await api.getTempCacheStats(force ? { force: true } : undefined);
      if (res.code === API_CODE.OK) {
        setReport(res);
      }
    } catch {
      // ignore transient poll failure
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStats();
  }, [loadStats, refreshSignal]);

  const handleCleanup = async () => {
    setCleaning(true);
    try {
      const res = await api.cleanupTempCache({
        includeMediaCache: variant === "card" ? includeMediaCache : false,
      });
      if (res.code !== API_CODE.OK) {
        toast.error(res.msg || "清理传输缓存失败");
        return;
      }
      setReport(res);
      setReadonlyBlocked(Boolean(res.readonly_blocked));
      if (res.readonly_blocked && res.deleted_files === 0) {
        toast.warning(
          "部分应用暂存受只读挂载或权限限制，未能清理；迁移目录文件保持不变"
        );
      } else {
        toast.success(
          res.deleted_files > 0 || res.actual_disk_freed_bytes > 0
            ? `已清理 ${res.deleted_files} 项应用暂存，实测释放空间 ${formatBytes(res.actual_disk_freed_bytes)}`
            : "当前没有可清理的应用暂存"
        );
      }
      await onCleaned?.();
    } catch (err) {
      toast.error(getErrorMessage(err, "清理传输缓存请求失败"));
    } finally {
      setCleaning(false);
    }
  };

  if (!report) {
    return null;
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
  const detectedDirs = report.detected_dirs ?? [];
  const primaryDetectedDir = detectedDirs[0]?.path;

  if (variant === "banner") {
    const shouldShow =
      report.disk_low_space ||
      migrationReviewBytes >= BANNER_RECLAIMABLE_THRESHOLD_BYTES ||
      readonlyBlocked;
    if (!shouldShow) {
      return null;
    }

    return (
      <Alert variant={report.disk_low_space ? "destructive" : "warning"}>
        <AlertTriangle className="size-4" />
        <AlertTitle className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {report.disk_low_space
              ? `存储空间告急（仅剩 ${formatBytes(diskFree)} 可用）`
              : migrationReviewBytes > 0
                ? `检测到 ${formatBytes(migrationReviewBytes)} 待核验迁移数据`
                : `检测到 ${formatBytes(report.reclaimable_bytes)} 可清理应用暂存`}
          </span>
          <Button
            type="button"
            size="xs"
            variant={report.disk_low_space ? "destructive" : "default"}
            disabled={!onReviewMigration}
            onClick={() => onReviewMigration?.(primaryDetectedDir)}
          >
            <FolderSearch className="size-3.5" />
            扫描微备份目录
          </Button>
        </AlertTitle>
        <AlertDescription className="mt-1 space-y-1.5 text-xs leading-relaxed">
          <p>
            {migrationReviewBytes > 0
              ? `共发现 ${totalTempFiles} 个待核验迁移文件（加密分片 ${formatBytes(
                  report.encrypted_temp_bytes
                )}，未入库残留 ${formatBytes(
                  report.aborted_unreferenced_bytes
                )}）。这些文件可能仍是待导入内容，清理前请先扫描并确认归档结果。${
                  report.reclaimable_bytes > 0
                    ? `另有 ${formatBytes(report.reclaimable_bytes)} 应用暂存可在系统设置中清理。`
                    : ""
                }`
              : report.disk_low_space
                ? "存储空间不足。先检查迁移目录是否还有待导入内容，再清理应用更新暂存。"
                : `发现 ${formatBytes(report.reclaimable_bytes)} 应用暂存，可在系统设置中清理。`}
          </p>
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
    );
  }

  return (
    <Card className="gap-4 py-5">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Sparkles className="size-4 text-primary" />
          存储空间与传输缓存清理
        </CardTitle>
        <CardDescription>
          迁移分片和附件先列为待核验内容；清理只处理应用更新暂存及可选的应用媒体缓存。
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
            <p className="text-[11px] text-muted-foreground">协议加密分片 (BAK_*，保留)</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums">
              {formatBytes(report.encrypted_temp_bytes)}
            </p>
          </div>
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">未核验迁移附件（保留）</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums">
              {formatBytes(report.aborted_unreferenced_bytes + report.update_staging_bytes)}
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

        <div className="flex items-center gap-2 pt-0.5">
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
          应用暂存可回收{" "}
          <strong className="text-foreground">
            {formatBytes(
              report.reclaimable_bytes + (includeMediaCache ? report.media_cache_bytes : 0)
            )}
          </strong>
        </span>

        <Button
          type="button"
          size="sm"
          disabled={cleaning}
          onClick={() => void handleCleanup()}
        >
          {cleaning ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Sparkles className="size-3.5" />
          )}
          {cleaning ? "正在清理应用暂存..." : "清理应用暂存与媒体缓存"}
        </Button>
      </CardFooter>
    </Card>
  );
}
