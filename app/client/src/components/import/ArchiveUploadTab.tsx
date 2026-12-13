import { useRef } from "react";
import { AlertCircle, Check, CheckCircle2, Loader2, Upload } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/lib/api";
import type {
  ArchiveImportJob,
  ArchiveImportPhase,
  ImportArchiveResult,
} from "@/types/amicite";

const ARCHIVE_STAGE_STEPS: Array<{
  key: string;
  label: string;
  phases: ArchiveImportPhase[];
}> = [
  { key: "unpacking", label: "解压迁移包", phases: ["unpacking"] },
  { key: "validating", label: "校验数据库", phases: ["validating"] },
  { key: "restoring_db", label: "恢复账号数据", phases: ["restoring_db"] },
  { key: "restoring_media", label: "恢复媒体缓存", phases: ["restoring_media"] },
  { key: "completed", label: "完成", phases: ["finalizing", "completed"] },
];

function getArchivePhaseLabel(phase: ArchiveImportPhase): string {
  switch (phase) {
    case "unpacking":
      return "解压迁移包";
    case "validating":
      return "校验数据库";
    case "restoring_db":
      return "恢复账号数据";
    case "restoring_media":
      return "恢复媒体缓存";
    case "finalizing":
      return "收尾完成";
    case "completed":
      return "完成";
    case "error":
      return "导入失败";
  }
}

function getArchiveStageIndex(phase: ArchiveImportPhase): number {
  const idx = ARCHIVE_STAGE_STEPS.findIndex((step) => step.phases.includes(phase));
  return idx >= 0 ? idx : 0;
}

interface ArchiveUploadTabProps {
  selectedFile: File | null;
  dragOver: boolean;
  isRawDbFile: boolean;
  wxidOverride: string;
  nicknameOverride: string;
  uploading: boolean;
  uploadPct: number;
  isArchiveServerRunning: boolean;
  archiveJob: ArchiveImportJob | null;
  errorMsg: string;
  result: ImportArchiveResult | null;
  onDragOverChange: (dragOver: boolean) => void;
  onPickFile: (file: File | undefined) => void;
  onWxidOverrideChange: (value: string) => void;
  onNicknameOverrideChange: (value: string) => void;
}

export function ArchiveUploadTab({
  selectedFile,
  dragOver,
  isRawDbFile,
  wxidOverride,
  nicknameOverride,
  uploading,
  uploadPct,
  isArchiveServerRunning,
  archiveJob,
  errorMsg,
  result,
  onDragOverChange,
  onPickFile,
  onWxidOverrideChange,
  onNicknameOverrideChange,
}: ArchiveUploadTabProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const archiveStageIndex = archiveJob ? getArchiveStageIndex(archiveJob.phase) : 0;
  const archiveServerPct = archiveJob
    ? Math.max(0, Math.min(100, Math.round((archiveJob.proc ?? 0) * 100)))
    : 0;

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".tar.gz,.tgz,.gz,.db,.sqlite"
        className="hidden"
        onChange={(e) => {
          onPickFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />

      <div
        role="button"
        tabIndex={0}
        onClick={() => !uploading && !isArchiveServerRunning && inputRef.current?.click()}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && !uploading && !isArchiveServerRunning) {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!uploading && !isArchiveServerRunning) onDragOverChange(true);
        }}
        onDragLeave={() => onDragOverChange(false)}
        onDrop={(e) => {
          e.preventDefault();
          onDragOverChange(false);
          if (!uploading && !isArchiveServerRunning) {
            onPickFile(e.dataTransfer.files?.[0]);
          }
        }}
        className={`flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center transition-colors ${
          dragOver
            ? "border-primary bg-primary/5"
            : "border-border bg-muted/20 hover:bg-muted/40"
        } ${
          uploading || isArchiveServerRunning
            ? "pointer-events-none opacity-60"
            : "cursor-pointer"
        }`}
      >
        <div className="flex size-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Upload className="size-5" />
        </div>
        {selectedFile ? (
          <>
            <p className="text-sm font-medium text-foreground break-all">
              {selectedFile.name}
            </p>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary" className="tabular-nums">
                {formatBytes(selectedFile.size)}
              </Badge>
              <span>{isRawDbFile ? "单库文件 (.db)" : "完整迁移包 (.tar.gz)"}</span>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm font-medium text-foreground">
              点击选择或拖拽备份文件到此处
            </p>
            <p className="text-xs text-muted-foreground">
              支持 <span className="font-mono">.tar.gz</span> 迁移包或{" "}
              <span className="font-mono">.db</span> 聊天数据库文件
            </p>
          </>
        )}
      </div>

      {isRawDbFile && !result && !isArchiveServerRunning && (
        <div className="rounded-xl border bg-muted/20 p-3.5 space-y-3">
          <p className="text-xs text-muted-foreground">
            导入原始 <span className="font-mono">.db</span>{" "}
            时会自动识别账号元信息与历史消息中的微信号；如原库缺失元信息，可手动补充：
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="import-wxid" className="text-xs">
                账号 wxid（可选）
              </Label>
              <Input
                id="import-wxid"
                value={wxidOverride}
                onChange={(e) => onWxidOverrideChange(e.target.value)}
                placeholder="自动识别"
                className="font-mono text-xs"
                disabled={uploading || isArchiveServerRunning}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="import-nickname" className="text-xs">
                显示昵称（可选）
              </Label>
              <Input
                id="import-nickname"
                value={nicknameOverride}
                onChange={(e) => onNicknameOverrideChange(e.target.value)}
                placeholder="自动识别"
                className="text-xs"
                disabled={uploading || isArchiveServerRunning}
              />
            </div>
          </div>
        </div>
      )}

      {uploading && (
        <div className="rounded-xl border bg-primary/5 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-medium text-primary">
              <Loader2 className="size-3.5 animate-spin" />
              阶段 1 / 2 · 正在上传文件...
            </span>
            <span className="tabular-nums font-semibold text-primary">{uploadPct}%</span>
          </div>
          <Progress value={uploadPct} />
        </div>
      )}

      {!uploading && archiveJob && archiveJob.status === "running" && (
        <div className="rounded-xl border bg-primary/5 p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-1.5 font-medium text-primary min-w-0">
              <Loader2 className="size-3.5 animate-spin shrink-0" />
              <span className="truncate">
                阶段 2 / 2 · {getArchivePhaseLabel(archiveJob.phase)}
              </span>
            </span>
            <span className="tabular-nums font-semibold text-primary shrink-0">
              {archiveServerPct}%
            </span>
          </div>

          <Progress value={archiveServerPct} />

          <p className="text-xs text-muted-foreground">{archiveJob.msg}</p>

          <div className="grid grid-cols-5 gap-1.5">
            {ARCHIVE_STAGE_STEPS.map((step, idx) => {
              const isDone = idx < archiveStageIndex;
              const isActive = idx === archiveStageIndex;
              return (
                <div
                  key={step.key}
                  className={`flex items-center justify-center gap-1 rounded-md border px-1.5 py-1 text-[10px] font-medium transition-colors ${
                    isActive
                      ? "border-primary/40 bg-primary/10 text-primary"
                      : isDone
                      ? "border-border bg-muted text-foreground"
                      : "border-border bg-background/60 text-muted-foreground"
                  }`}
                >
                  {isDone && <Check className="size-2.5 shrink-0 text-primary" />}
                  <span className="truncate">{step.label}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {errorMsg && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>导入未成功</AlertTitle>
          <AlertDescription>{errorMsg}</AlertDescription>
        </Alert>
      )}

      {result && (
        <Alert variant="success">
          <CheckCircle2 className="size-4" />
          <AlertTitle>导入完成，可直接浏览与导出</AlertTitle>
          <AlertDescription className="space-y-1">
            <p>
              账号：
              <strong className="text-foreground">{result.nickname || result.wxid}</strong>
              <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                ({result.wxid})
              </span>
            </p>
            <p className="tabular-nums text-xs">
              已同步 {result.sessions_count.toLocaleString()} 个会话、
              {result.messages_count.toLocaleString()} 条消息
              {result.media_files_restored > 0
                ? `、${result.media_files_restored.toLocaleString()} 个缓存媒体文件`
                : ""}
            </p>
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}
