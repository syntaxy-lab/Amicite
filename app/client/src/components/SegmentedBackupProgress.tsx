import { CheckCircle2 } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";

export interface BackupStageProgressInput {
  stage?: string;
  remote_phase?: string;
  stage_fetch_proc?: number;
  stage_transfer_proc?: number;
  stage_parse_proc?: number;
  stage_sync_proc?: number;
  stage_index_proc?: number;
}

export interface BackupSegmentDescriptor {
  key: "transfer" | "parse" | "ingest";
  label: string;
  shortLabel: string;
  ratio: number;
  pct: number;
  state: "pending" | "active" | "done";
}

function clamp01(val: unknown): number {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num >= 1) return 1;
  return num;
}

/**
 * 将备份流水线拆解为清晰的三段状态：
 * 1. 手机传输（手机端向协议端发送加密分片）
 * 2. 解密整理（协议端解析迁移包并生成 .xb）
 * 3. 合库索引（写入本地 SQLite、硬链接附件并更新全文索引）
 */
export function computeBackupThreeSegments(
  input: BackupStageProgressInput
): {
  segments: [BackupSegmentDescriptor, BackupSegmentDescriptor, BackupSegmentDescriptor];
  activeSegment: BackupSegmentDescriptor;
} {
  const stage = input.stage || "idle";
  const remotePhase = input.remote_phase;

  const isCompleted = stage === "completed";
  const isIngesting = stage === "syncing" || stage === "indexing";
  const isWaitingPhone = stage === "waiting_phone" || remotePhase === "waiting";
  const isParsing = remotePhase === "parsing" || remotePhase === "finalizing";

  let transferRatio = 0;
  if (isCompleted || isIngesting || isParsing || remotePhase === "ready") {
    transferRatio = 1;
  } else if (typeof input.stage_transfer_proc === "number") {
    transferRatio = clamp01(input.stage_transfer_proc);
  } else if (!isWaitingPhone) {
    transferRatio = clamp01((input.stage_fetch_proc ?? 0) / 0.6);
  }

  let parseRatio = 0;
  if (isCompleted || isIngesting || remotePhase === "ready") {
    parseRatio = 1;
  } else if (typeof input.stage_parse_proc === "number") {
    parseRatio = clamp01(input.stage_parse_proc);
  } else if (isParsing) {
    parseRatio = clamp01(((input.stage_fetch_proc ?? 0.6) - 0.6) / 0.39);
  }

  let ingestRatio = 0;
  if (isCompleted) {
    ingestRatio = 1;
  } else if (stage === "indexing") {
    ingestRatio = Math.max(0.95, clamp01(input.stage_index_proc));
  } else if (stage === "syncing") {
    ingestRatio = clamp01(input.stage_sync_proc);
  }

  const transferDone = transferRatio >= 0.999;
  const parseDone = parseRatio >= 0.999;
  const ingestDone = ingestRatio >= 0.999;

  const transferState: BackupSegmentDescriptor["state"] = transferDone
    ? "done"
    : !isIngesting && !isParsing && (stage === "fetching" || stage === "waiting_phone" || transferRatio > 0)
      ? "active"
      : "pending";

  const parseState: BackupSegmentDescriptor["state"] = parseDone
    ? "done"
    : isParsing || (transferDone && !isIngesting && !isCompleted)
      ? "active"
      : "pending";

  const ingestState: BackupSegmentDescriptor["state"] = ingestDone
    ? "done"
    : isIngesting
      ? "active"
      : "pending";

  const segments: [BackupSegmentDescriptor, BackupSegmentDescriptor, BackupSegmentDescriptor] = [
    {
      key: "transfer",
      label: "阶段 1 · 手机传输",
      shortLabel: "1. 手机传输",
      ratio: transferRatio,
      pct: Math.round(transferRatio * 100),
      state: transferState,
    },
    {
      key: "parse",
      label: "阶段 2 · 解密整理",
      shortLabel: "2. 解密整理",
      ratio: parseRatio,
      pct: Math.round(parseRatio * 100),
      state: parseState,
    },
    {
      key: "ingest",
      label: "阶段 3 · 合库索引",
      shortLabel: "3. 合库索引",
      ratio: ingestRatio,
      pct: Math.round(ingestRatio * 100),
      state: ingestState,
    },
  ];

  const activeSegment =
    segments.find((s) => s.state === "active") ??
    (ingestDone ? segments[2] : parseDone ? segments[1] : segments[0]);

  return { segments, activeSegment };
}

interface SegmentedBackupProgressProps {
  progress: BackupStageProgressInput;
  compact?: boolean;
  className?: string;
}

export function SegmentedBackupProgress({
  progress,
  compact = false,
  className,
}: SegmentedBackupProgressProps) {
  const { segments } = computeBackupThreeSegments(progress);

  return (
    <div
      className={cn("grid grid-cols-3 gap-2", compact && "gap-1.5", className)}
      aria-label="三阶段备份进度"
    >
      {segments.map((seg) => (
        <div
          key={seg.key}
          className={cn(
            "rounded-lg border px-2.5 py-1.5 space-y-1 transition-colors",
            seg.state === "active"
              ? "border-primary/40 bg-background"
              : seg.state === "done"
                ? "border-border bg-background/70"
                : "border-border/60 bg-muted/20",
            compact && "px-2 py-1"
          )}
        >
          <div className="flex items-center justify-between gap-1 text-[11px]">
            <span
              className={cn(
                "flex items-center gap-1 truncate",
                seg.state === "active"
                  ? "text-foreground font-semibold"
                  : seg.state === "done"
                    ? "text-primary font-medium"
                    : "text-muted-foreground"
              )}
            >
              {seg.state === "done" && <CheckCircle2 className="size-3 shrink-0" />}
              <span className="truncate">{compact ? seg.shortLabel : seg.label}</span>
            </span>
            <span
              className={cn(
                "tabular-nums shrink-0",
                seg.state === "active"
                  ? "text-primary font-semibold"
                  : seg.state === "done"
                    ? "text-primary font-medium"
                    : "text-muted-foreground"
              )}
            >
              {seg.pct}%
            </span>
          </div>
          <Progress value={seg.pct} className={compact ? "h-1.5" : "h-2"} />
        </div>
      ))}
    </div>
  );
}
