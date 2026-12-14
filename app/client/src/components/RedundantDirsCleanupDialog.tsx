import { useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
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
import { api, formatBytes } from "@/lib/api";
import { API_CODE, STORAGE_CACHE_CLEANED_EVENT } from "@/lib/constants";
import { getErrorMessage } from "@/lib/utils";
import type { RedundantImportedDir, StorageTempCacheCleanupResponse } from "@/types/amicite";

interface RedundantDirsCleanupDialogProps {
  open: boolean;
  dirs: RedundantImportedDir[];
  onOpenChange: (open: boolean) => void;
  onCompleted?: (res: StorageTempCacheCleanupResponse) => void | Promise<void>;
}

/**
 * 删除已验证完整归档的微备份原目录 / 旧路径冗余副本的二次确认对话框。
 */
export function RedundantDirsCleanupDialog({
  open,
  dirs,
  onOpenChange,
  onCompleted,
}: RedundantDirsCleanupDialogProps) {
  const [cleaning, setCleaning] = useState(false);

  const totalLogical = dirs.reduce((sum, d) => sum + d.logical_bytes, 0);
  const totalFreeable = dirs.reduce((sum, d) => sum + d.disk_freeable_bytes, 0);

  const handleConfirm = async () => {
    if (dirs.length === 0) return;
    setCleaning(true);
    try {
      const res = await api.cleanupTempCache({
        includeMediaCache: false,
        includeEncryptedTemp: false,
        includeUnreferencedMigration: false,
        includeImportedDirs: true,
        cleanupImportedDirs: dirs.map((d) => d.path),
      });
      if (res.code !== API_CODE.OK) {
        toast.error(res.msg || "清理已导入原目录失败");
        return;
      }
      const freedDisplay =
        res.actual_disk_freed_bytes > 0 ? res.actual_disk_freed_bytes : res.unlinked_bytes;
      if (res.readonly_blocked && (res.removed_redundant_dirs ?? 0) === 0) {
        toast.warning("目标目录当前为只读挂载或无写入权限，未能删除");
      } else {
        toast.success(
          `已清理 ${res.removed_redundant_dirs ?? dirs.length} 个冗余备份目录（共 ${res.deleted_files.toLocaleString()} 项，实际释放 ${formatBytes(freedDisplay)}）`
        );
      }
      onOpenChange(false);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(STORAGE_CACHE_CLEANED_EVENT));
      }
      await onCompleted?.(res);
    } catch (err) {
      toast.error(getErrorMessage(err, "清理已导入原目录失败"));
    } finally {
      setCleaning(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => (!cleaning ? onOpenChange(next) : undefined)}>
      <AlertDialogContent className="sm:max-w-[500px]">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-destructive">
            <Trash2 className="size-4" />
            确认删除已归档的冗余目录？
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2.5 text-xs leading-relaxed text-muted-foreground">
              <p>
                系统已核验以下目录中的消息、索引与媒体文件均已完整归档到兰言独立存储目录（
                <span className="font-medium text-foreground">不会影响已入库的聊天记录与媒体库</span>
                ）：
              </p>
              <div className="max-h-44 overflow-y-auto space-y-1.5 rounded-lg border bg-muted/30 p-2.5">
                {dirs.map((d) => (
                  <div key={d.path} className="space-y-1 border-b last:border-b-0 pb-1.5 last:pb-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="text-[10px]">
                        {d.kind === "imported_wxbackup" ? "已导入微备份原目录" : "旧默认路径媒体副本"}
                      </Badge>
                      {d.all_hardlinked && (
                        <Badge variant="outline" className="text-[10px]">
                          媒体同盘硬链接共享
                        </Badge>
                      )}
                    </div>
                    <code className="block font-mono text-[11px] break-all text-foreground">
                      {d.path}
                    </code>
                    <p className="tabular-nums text-[11px]">
                      共 {d.file_count.toLocaleString()} 个文件 · 目录逻辑大小{" "}
                      {formatBytes(d.logical_bytes)} · 预计可实际释放空间{" "}
                      {formatBytes(d.disk_freeable_bytes)}
                    </p>
                  </div>
                ))}
              </div>
              <p className="tabular-nums">
                总计逻辑大小 <strong className="text-foreground">{formatBytes(totalLogical)}</strong>
                ，预计可实际释放磁盘空间{" "}
                <strong className="text-foreground">{formatBytes(totalFreeable)}</strong>
                （同盘硬链接文件仅解除冗余目录引用）。
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={cleaning}>取消</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={cleaning || dirs.length === 0}
            onClick={(e) => {
              e.preventDefault();
              void handleConfirm();
            }}
          >
            {cleaning ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            {cleaning ? "正在删除..." : "确认删除冗余目录"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
