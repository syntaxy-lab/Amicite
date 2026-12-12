import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  FileArchive,
  FolderOpen,
  FolderSearch,
  HardDriveDownload,
  Loader2,
  Square,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { FolderPickerDialog } from "@/components/FolderPickerDialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ARCHIVE_IMPORT_PROGRESS_EVENT } from "@/hooks/useAppEnvironment";
import { api, formatBytes, formatEta, formatUnixTime } from "@/lib/api";
import { TASK_STATUS } from "@/lib/constants";
import type {
  ArchiveImportJob,
  ArchiveImportPhase,
  ArchiveImportProgressEvent,
  ImportArchiveResult,
  WxAccount,
  WxBackupImportResponse,
  WxBackupScanAccount,
} from "@/types/amicite";

interface ImportArchiveDialogProps {
  open: boolean;
  accounts?: WxAccount[];
  initialFolderPath?: string;
  autoScanOnOpen?: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (result?: ImportArchiveResult) => Promise<void> | void;
}

interface TrackedWxBackupTarget {
  wxid: string;
  nickname: string;
  messages_count: number;
}

interface TargetSnapshot {
  status: number;
  stage: string;
  proc: number;
  msg: string;
  sessions_count: number;
  messages_count: number;
  speed_bps: number;
  eta_ms: number;
  sawRunning: boolean;
}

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

function getWxBackupPhaseLabel(snapshot: TargetSnapshot): string {
  if (snapshot.status === TASK_STATUS.COMPLETED) return "已完成";
  if (snapshot.status === TASK_STATUS.ERROR) return "迁移失败";
  if (snapshot.status === TASK_STATUS.CANCELLED) return "已取消";
  const msg = snapshot.msg || "";
  if (msg.includes("索引") || msg.includes("FTS")) return "重建索引";
  if (msg.includes("媒体") || msg.includes("复制") || msg.includes("扫描")) return "整理媒体";
  if (msg.includes("消息") || msg.includes("会话")) return "导入消息";
  if (msg.includes("准备") || msg.includes("队列")) return "准备队列";
  return "正在迁移";
}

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

export function ImportArchiveDialog({
  open,
  accounts = [],
  initialFolderPath,
  autoScanOnOpen = false,
  onOpenChange,
  onImported,
}: ImportArchiveDialogProps) {
  const [activeTab, setActiveTab] = useState<"wxbackup" | "archive">("wxbackup");

  // ---- Tab 1: 微备份目录迁移 ----
  const [folderPath, setFolderPath] = useState("/protocol-shares");
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scannedPath, setScannedPath] = useState("");
  const [scannedAccounts, setScannedAccounts] = useState<WxBackupScanAccount[]>([]);
  const [selectedWxids, setSelectedWxids] = useState<string[]>([]);
  const [scanHints, setScanHints] = useState<string[]>([]);
  const [scanError, setScanError] = useState("");
  const [mediaMode, setMediaMode] = useState<"copy" | "reference">("copy");
  const [migrating, setMigrating] = useState(false);
  const [migrateError, setMigrateError] = useState("");
  const [migrateResult, setMigrateResult] = useState<WxBackupImportResponse | null>(null);
  const [trackedTargets, setTrackedTargets] = useState<TrackedWxBackupTarget[]>([]);
  const [targetSnapshots, setTargetSnapshots] = useState<Record<string, TargetSnapshot>>({});
  const [cancellingWxids, setCancellingWxids] = useState<Record<string, boolean>>({});
  const notifiedWxBackupCompletionRef = useRef(false);

  // ---- Tab 2: 兰言迁移包 / .db ----
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [wxidOverride, setWxidOverride] = useState("");
  const [nicknameOverride, setNicknameOverride] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [archiveJobId, setArchiveJobId] = useState<string | null>(null);
  const [archiveJob, setArchiveJob] = useState<ArchiveImportJob | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [result, setResult] = useState<ImportArchiveResult | null>(null);
  const handledArchiveJobsRef = useRef<Set<string>>(new Set());
  const prevOpenRef = useRef(open);
  const autoScanTriggeredOnOpenRef = useRef(false);

  const isRawDbFile = Boolean(
    selectedFile && !/\.(tar\.gz|tgz)$/i.test(selectedFile.name)
  );

  const activeWxBackupAccounts = useMemo(
    () =>
      accounts.filter(
        (acc) =>
          acc.backup_status === TASK_STATUS.RUNNING &&
          acc.backup_stage === "wxbackup_import"
      ),
    [accounts]
  );

  // Sync live account updates into tracked target snapshots
  useEffect(() => {
    if (trackedTargets.length === 0) return;
    setTargetSnapshots((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const target of trackedTargets) {
        const acc = accounts.find((a) => a.wxid === target.wxid);
        if (!acc) continue;
        const cur = prev[target.wxid];
        const isLiveWxBackup =
          acc.backup_status === TASK_STATUS.RUNNING &&
          acc.backup_stage === "wxbackup_import";
        const sawRunning = Boolean(cur?.sawRunning) || isLiveWxBackup;
        const isTerminalFromBackend =
          sawRunning ||
          acc.backup_status === TASK_STATUS.ERROR ||
          acc.backup_status === TASK_STATUS.CANCELLED ||
          (acc.backup_status === TASK_STATUS.COMPLETED &&
            acc.backup_msg === "微备份数据迁移完成");

        if (!isLiveWxBackup && !isTerminalFromBackend) {
          continue;
        }

        const nextSnap: TargetSnapshot = {
          status: acc.backup_status ?? TASK_STATUS.RUNNING,
          stage: acc.backup_stage || "wxbackup_import",
          proc:
            acc.backup_status === TASK_STATUS.COMPLETED
              ? 1
              : acc.backup_proc ?? cur?.proc ?? 0,
          msg: acc.backup_msg || cur?.msg || "正在迁移微备份数据...",
          sessions_count: acc.backup_sessions_count ?? cur?.sessions_count ?? 0,
          messages_count:
            acc.backup_messages_count ?? cur?.messages_count ?? target.messages_count ?? 0,
          speed_bps: acc.speed_bps ?? 0,
          eta_ms: acc.eta_ms ?? 0,
          sawRunning,
        };

        if (
          !cur ||
          cur.status !== nextSnap.status ||
          cur.stage !== nextSnap.stage ||
          cur.proc !== nextSnap.proc ||
          cur.msg !== nextSnap.msg ||
          cur.sessions_count !== nextSnap.sessions_count ||
          cur.messages_count !== nextSnap.messages_count ||
          cur.speed_bps !== nextSnap.speed_bps ||
          cur.eta_ms !== nextSnap.eta_ms ||
          cur.sawRunning !== nextSnap.sawRunning
        ) {
          next[target.wxid] = nextSnap;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [accounts, trackedTargets]);

  // Auto-attach to active wxbackup migration when dialog opens
  useEffect(() => {
    if (!open) return;
    if (trackedTargets.length > 0) return;
    if (activeWxBackupAccounts.length === 0) return;

    setActiveTab("wxbackup");
    setMigrateError("");
    setMigrateResult(null);
    notifiedWxBackupCompletionRef.current = false;
    setTrackedTargets(
      activeWxBackupAccounts.map((acc) => ({
        wxid: acc.wxid,
        nickname: acc.nickname || acc.wxid,
        messages_count: acc.backup_messages_count ?? 0,
      }))
    );
    const initial: Record<string, TargetSnapshot> = {};
    for (const acc of activeWxBackupAccounts) {
      initial[acc.wxid] = {
        status: acc.backup_status ?? TASK_STATUS.RUNNING,
        stage: acc.backup_stage || "wxbackup_import",
        proc: acc.backup_proc ?? 0,
        msg: acc.backup_msg || "正在迁移微备份数据...",
        sessions_count: acc.backup_sessions_count ?? 0,
        messages_count: acc.backup_messages_count ?? 0,
        speed_bps: acc.speed_bps ?? 0,
        eta_ms: acc.eta_ms ?? 0,
        sawRunning: true,
      };
    }
    setTargetSnapshots(initial);
  }, [open, activeWxBackupAccounts, trackedTargets.length]);

  const trackedRows = useMemo(
    () =>
      trackedTargets.map((target) => {
        const acc = accounts.find((a) => a.wxid === target.wxid);
        const snap = targetSnapshots[target.wxid] ?? {
          status: TASK_STATUS.RUNNING,
          stage: "wxbackup_import",
          proc: 0.01,
          msg: "正在准备微备份迁移队列...",
          sessions_count: 0,
          messages_count: target.messages_count,
          speed_bps: 0,
          eta_ms: 0,
          sawRunning: false,
        };
        return {
          wxid: target.wxid,
          nickname: acc?.nickname || target.nickname || target.wxid,
          snapshot: snap,
        };
      }),
    [trackedTargets, accounts, targetSnapshots]
  );

  const hasRunningWxBackup =
    trackedRows.length > 0 &&
    trackedRows.some((row) => row.snapshot.status === TASK_STATUS.RUNNING);
  const allWxBackupFinished =
    trackedRows.length > 0 &&
    trackedRows.every((row) => row.snapshot.status !== TASK_STATUS.RUNNING);
  const wxBackupErrorRows = trackedRows.filter(
    (row) => row.snapshot.status === TASK_STATUS.ERROR
  );
  const wxBackupCancelledRows = trackedRows.filter(
    (row) => row.snapshot.status === TASK_STATUS.CANCELLED
  );
  const wxBackupCompletedRows = trackedRows.filter(
    (row) => row.snapshot.status === TASK_STATUS.COMPLETED
  );

  useEffect(() => {
    if (
      allWxBackupFinished &&
      wxBackupErrorRows.length === 0 &&
      wxBackupCancelledRows.length === 0 &&
      wxBackupCompletedRows.length > 0 &&
      !notifiedWxBackupCompletionRef.current
    ) {
      notifiedWxBackupCompletionRef.current = true;
      void Promise.resolve(onImported());
    }
  }, [
    allWxBackupFinished,
    wxBackupErrorRows.length,
    wxBackupCancelledRows.length,
    wxBackupCompletedRows.length,
    onImported,
  ]);

  const isArchiveServerRunning = Boolean(
    archiveJobId && archiveJob?.status === "running"
  );

  // If a background task finished while the dialog was closed, reset stale completed/error views upon reopen
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      if (trackedTargets.length > 0 && !hasRunningWxBackup && activeWxBackupAccounts.length === 0) {
        setTrackedTargets([]);
        setTargetSnapshots({});
        setMigrateResult(null);
        setMigrateError("");
      }
      if (archiveJob && archiveJob.status !== "running") {
        setArchiveJobId(null);
        setArchiveJob(null);
        setSelectedFile(null);
        setUploadPct(0);
        setErrorMsg("");
        setResult(null);
      }
    }
  }, [
    open,
    trackedTargets.length,
    hasRunningWxBackup,
    activeWxBackupAccounts.length,
    archiveJob,
  ]);
  const isBusy = uploading || isArchiveServerRunning || migrating || hasRunningWxBackup || scanning;

  const applyArchiveJobUpdate = useCallback(
    (job: ArchiveImportJob) => {
      setArchiveJob((prev) => {
        if (prev && prev.job_id === job.job_id) {
          if (prev.status === "completed" || prev.status === "error") {
            return prev;
          }
          if (
            job.status === "running" &&
            typeof prev.proc === "number" &&
            typeof job.proc === "number" &&
            job.proc < prev.proc &&
            (job.updated_at ?? 0) <= (prev.updated_at ?? 0)
          ) {
            return prev;
          }
        }
        return job;
      });

      if (job.status === "completed") {
        if (!handledArchiveJobsRef.current.has(job.job_id)) {
          handledArchiveJobsRef.current.add(job.job_id);
          if (job.imported) {
            setResult(job.imported);
            toast.success(`已导入账号 ${job.imported.nickname || job.imported.wxid}`);
            void Promise.resolve(onImported(job.imported));
          } else {
            toast.success(job.msg || "导入完成");
            void Promise.resolve(onImported());
          }
        }
      } else if (job.status === "error") {
        if (!handledArchiveJobsRef.current.has(job.job_id)) {
          handledArchiveJobsRef.current.add(job.job_id);
          const msg = job.error || job.msg || "导入备份失败";
          setErrorMsg(msg);
          toast.error(msg);
        }
      }
    },
    [onImported]
  );

  // Listen to archive_import_progress SSE + 1s fallback poll on /api/backup/import_job
  useEffect(() => {
    if (!archiveJobId || archiveJob?.status !== "running") return;

    let cancelled = false;
    let pollTimer: number | null = null;

    const handleSseProgress = (ev: Event) => {
      const detail = (ev as CustomEvent<ArchiveImportProgressEvent>).detail;
      if (!detail || detail.job_id !== archiveJobId) return;
      applyArchiveJobUpdate(detail);
    };

    window.addEventListener(ARCHIVE_IMPORT_PROGRESS_EVENT, handleSseProgress);

    const pollJob = async () => {
      try {
        const res = await api.getImportJob(archiveJobId);
        if (cancelled) return;
        if (res.code === 1 && res.job) {
          applyArchiveJobUpdate(res.job);
          if (res.job.status === "completed" || res.job.status === "error") {
            return;
          }
        }
      } catch {
        // ignore transient polling error
      }
      if (!cancelled) {
        pollTimer = window.setTimeout(pollJob, 1000);
      }
    };

    pollTimer = window.setTimeout(pollJob, 1000);

    return () => {
      cancelled = true;
      window.removeEventListener(ARCHIVE_IMPORT_PROGRESS_EVENT, handleSseProgress);
      if (pollTimer !== null) window.clearTimeout(pollTimer);
    };
  }, [archiveJobId, archiveJob?.status, applyArchiveJobUpdate]);

  const resetState = () => {
    setActiveTab("wxbackup");
    setFolderPath("/protocol-shares");
    setFolderPickerOpen(false);
    setScanning(false);
    setScannedPath("");
    setScannedAccounts([]);
    setSelectedWxids([]);
    setScanHints([]);
    setScanError("");
    setMediaMode("copy");
    setMigrating(false);
    setMigrateError("");
    setMigrateResult(null);
    setTrackedTargets([]);
    setTargetSnapshots({});
    setCancellingWxids({});
    notifiedWxBackupCompletionRef.current = false;

    setSelectedFile(null);
    setDragOver(false);
    setWxidOverride("");
    setNicknameOverride("");
    setUploading(false);
    setUploadPct(0);
    setArchiveJobId(null);
    setArchiveJob(null);
    setErrorMsg("");
    setResult(null);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if ((uploading || migrating) && !nextOpen) return;
    if (!nextOpen && !hasRunningWxBackup && !isArchiveServerRunning) {
      resetState();
    }
    onOpenChange(nextOpen);
  };

  const handleBackgroundContinue = () => {
    toast.info("已转入后台继续", {
      description: hasRunningWxBackup
        ? "可在「我的账号」卡片查看实时进度，或再次点击进度按钮回来管理。"
        : "服务端正在后台处理迁移包，完成后将自动更新账号列表。",
    });
    onOpenChange(false);
  };

  const handleScanFolder = useCallback(
    async (overridePath?: string) => {
      const target = (overridePath ?? folderPath).trim();
      if (!target) {
        toast.warning("请输入或选择原微备份数据文件夹路径");
        return;
      }
      setScanning(true);
      setScanError("");
      setMigrateError("");
      setMigrateResult(null);
      setScanHints([]);
      try {
        const res = await api.scanWxBackupFolder(target);
        if (res.code !== 1) {
          throw new Error(res.msg || "扫描目录失败");
        }
        setScannedPath(res.folder_path);
        setScannedAccounts(res.accounts);
        setSelectedWxids(res.accounts.map((a) => a.wxid));
        setScanHints(res.hints ?? []);
        if (res.accounts.length > 0) {
          toast.success(`已识别 ${res.accounts.length} 个微备份账号`);
        } else {
          toast.info(res.hints?.[0] || "未发现可迁移的微备份数据库");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "扫描目录失败";
        setScannedAccounts([]);
        setSelectedWxids([]);
        setScanError(msg);
        toast.error(msg);
      } finally {
        setScanning(false);
      }
    },
    [folderPath]
  );

  useEffect(() => {
    if (!open) {
      autoScanTriggeredOnOpenRef.current = false;
      return;
    }
    if (autoScanTriggeredOnOpenRef.current) return;
    autoScanTriggeredOnOpenRef.current = true;
    const clean = (initialFolderPath ?? "").trim();
    if (!clean) return;
    if (hasRunningWxBackup || activeWxBackupAccounts.length > 0 || isArchiveServerRunning) {
      return;
    }
    setActiveTab("wxbackup");
    setFolderPath(clean);
    if (autoScanOnOpen) {
      void handleScanFolder(clean);
    }
  }, [
    open,
    initialFolderPath,
    autoScanOnOpen,
    hasRunningWxBackup,
    activeWxBackupAccounts.length,
    isArchiveServerRunning,
    handleScanFolder,
  ]);

  const toggleWxid = (wxid: string, checked: boolean) => {
    setSelectedWxids((prev) =>
      checked ? (prev.includes(wxid) ? prev : [...prev, wxid]) : prev.filter((id) => id !== wxid)
    );
  };

  const handleStartWxBackupMigrate = async () => {
    const target = (scannedPath || folderPath).trim();
    if (!target) {
      toast.warning("请先选择并扫描微备份目录");
      return;
    }
    if (selectedWxids.length === 0) {
      toast.warning("请至少勾选一个要迁移的账号");
      return;
    }
    setMigrating(true);
    setMigrateError("");
    notifiedWxBackupCompletionRef.current = false;
    try {
      const res = await api.importWxBackupFolder({
        path: target,
        wxids: selectedWxids,
        media_mode: mediaMode,
        async: true,
      });
      if (res.code !== 1) {
        throw new Error(res.msg || "微备份数据迁移失败");
      }
      if (res.started) {
        const targets: TrackedWxBackupTarget[] =
          res.targets && res.targets.length > 0
            ? res.targets.map((t) => ({
                wxid: t.wxid,
                nickname: t.nickname || t.wxid,
                messages_count: t.messages_count ?? 0,
              }))
            : selectedWxids.map((wxid) => {
                const found = scannedAccounts.find((a) => a.wxid === wxid);
                return {
                  wxid,
                  nickname: found?.nickname || wxid,
                  messages_count: found?.messages_count ?? 0,
                };
              });

        const initialSnapshots: Record<string, TargetSnapshot> = {};
        for (const t of targets) {
          initialSnapshots[t.wxid] = {
            status: TASK_STATUS.RUNNING,
            stage: "wxbackup_import",
            proc: 0.01,
            msg: "微备份迁移：正在准备任务队列...",
            sessions_count: 0,
            messages_count: t.messages_count,
            speed_bps: 0,
            eta_ms: 0,
            sawRunning: false,
          };
        }
        setTargetSnapshots(initialSnapshots);
        setTrackedTargets(targets);
        void Promise.resolve(onImported());
        return;
      }
      setMigrateResult(res);
      const migratedAccounts = res.accounts ?? [];
      toast.success(
        `已迁移 ${migratedAccounts.length} 个账号，新增 ${(res.total_added_messages ?? 0).toLocaleString()} 条消息`
      );
      await Promise.resolve(onImported());
    } catch (err) {
      const msg = err instanceof Error ? err.message : "微备份数据迁移失败";
      setMigrateError(msg);
      toast.error(msg);
    } finally {
      setMigrating(false);
    }
  };

  const handleCancelWxBackup = async (targetWxids?: string[]) => {
    const wxidsToCancel =
      targetWxids && targetWxids.length > 0
        ? targetWxids
        : trackedRows
            .filter((row) => row.snapshot.status === TASK_STATUS.RUNNING)
            .map((row) => row.wxid);

    if (wxidsToCancel.length === 0) return;
    setCancellingWxids((prev) => {
      const next = { ...prev };
      for (const id of wxidsToCancel) next[id] = true;
      return next;
    });
    try {
      await Promise.all(
        wxidsToCancel.map(async (wxid) => {
          const res = await api.cancelBackup(wxid);
          setTargetSnapshots((prev) => {
            const cur = prev[wxid];
            if (!cur) return prev;
            return {
              ...prev,
              [wxid]: {
                ...cur,
                status: res.state?.status ?? TASK_STATUS.CANCELLED,
                msg: res.state?.msg || res.msg || "迁移已取消",
                speed_bps: 0,
                eta_ms: 0,
              },
            };
          });
        })
      );
      toast.info("已发送取消迁移请求");
      void Promise.resolve(onImported());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消迁移失败");
    } finally {
      setCancellingWxids((prev) => {
        const next = { ...prev };
        for (const id of wxidsToCancel) delete next[id];
        return next;
      });
    }
  };

  const handlePickFile = (file: File | undefined) => {
    if (!file) return;
    setSelectedFile(file);
    setErrorMsg("");
    setResult(null);
    setUploadPct(0);
    setArchiveJobId(null);
    setArchiveJob(null);
  };

  const handleStartArchiveImport = async () => {
    if (!selectedFile) {
      toast.warning("请先选择要导入的迁移包或 .db 数据库文件");
      return;
    }

    setUploading(true);
    setUploadPct(0);
    setErrorMsg("");
    setResult(null);
    setArchiveJobId(null);
    setArchiveJob(null);
    try {
      const res = await api.importMigrationPackage(selectedFile, {
        wxid: isRawDbFile ? wxidOverride.trim() || undefined : undefined,
        nickname: isRawDbFile ? nicknameOverride.trim() || undefined : undefined,
        async: true,
        onProgress: (pct) => setUploadPct(pct),
      });
      if (res.code !== 1) {
        throw new Error(res.msg || "导入备份失败");
      }
      if (res.started && res.job_id) {
        setUploadPct(100);
        setArchiveJobId(res.job_id);
        setArchiveJob({
          job_id: res.job_id,
          status: "running",
          phase: "unpacking",
          proc: 0.02,
          msg: "文件上传完成，正在服务端解包与校验...",
        });
        return;
      }
      if (!res.imported) {
        throw new Error(res.msg || "导入备份失败");
      }
      setResult(res.imported);
      toast.success(`已导入账号 ${res.imported.nickname || res.imported.wxid}`);
      await Promise.resolve(onImported(res.imported));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "导入失败";
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setUploading(false);
    }
  };

  const inLiveWxBackupView = trackedRows.length > 0 && !migrateResult;
  const archiveStageIndex = archiveJob ? getArchiveStageIndex(archiveJob.phase) : 0;
  const archiveServerPct = archiveJob
    ? Math.max(0, Math.min(100, Math.round((archiveJob.proc ?? 0) * 100)))
    : 0;

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-[580px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <HardDriveDownload className="size-4 text-primary" />
              导入历史备份数据
            </DialogTitle>
            <DialogDescription>
              支持直接扫描原「微备份」文件夹自动解析迁移，或导入兰言导出的{" "}
              <span className="font-mono text-foreground">.tar.gz</span> /{" "}
              <span className="font-mono text-foreground">.db</span> 归档文件。
            </DialogDescription>
          </DialogHeader>

          <Tabs
            value={activeTab}
            onValueChange={(v) => setActiveTab(v === "archive" ? "archive" : "wxbackup")}
            className="space-y-3"
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger
                value="wxbackup"
                disabled={uploading || isArchiveServerRunning || migrating}
              >
                <FolderSearch className="size-3.5" />
                微备份目录迁移
              </TabsTrigger>
              <TabsTrigger
                value="archive"
                disabled={uploading || isArchiveServerRunning || migrating || hasRunningWxBackup}
              >
                <FileArchive className="size-3.5" />
                兰言迁移包 / .db
              </TabsTrigger>
            </TabsList>

            <TabsContent value="wxbackup" className="space-y-3.5">
              {inLiveWxBackupView ? (
                <div className="space-y-3">
                  <ScrollArea className="max-h-72 pr-1">
                    <div className="space-y-2.5">
                      {trackedRows.map((row) => {
                        const { snapshot } = row;
                        const pct = Math.max(
                          0,
                          Math.min(100, Math.round((snapshot.proc ?? 0) * 100))
                        );
                        const isRowRunning = snapshot.status === TASK_STATUS.RUNNING;
                        const isCancellingRow = Boolean(cancellingWxids[row.wxid]);
                        return (
                          <div
                            key={row.wxid}
                            className="rounded-xl border bg-primary/5 p-3.5 space-y-2.5"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-sm font-semibold text-foreground truncate">
                                    {row.nickname}
                                  </span>
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    {row.wxid}
                                  </span>
                                  <Badge
                                    variant={
                                      snapshot.status === TASK_STATUS.ERROR
                                        ? "destructive"
                                        : snapshot.status === TASK_STATUS.COMPLETED
                                        ? "default"
                                        : "secondary"
                                    }
                                    className="text-[10px]"
                                  >
                                    {getWxBackupPhaseLabel(snapshot)}
                                  </Badge>
                                </div>
                                <p className="text-xs text-muted-foreground mt-1 truncate">
                                  {snapshot.msg}
                                </p>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <span className="text-sm font-bold text-primary tabular-nums">
                                  {pct}%
                                </span>
                                {isRowRunning && trackedRows.length > 1 && (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    disabled={isCancellingRow}
                                    aria-label={`取消迁移 ${row.nickname}`}
                                    onClick={() => void handleCancelWxBackup([row.wxid])}
                                  >
                                    {isCancellingRow ? (
                                      <Loader2 className="size-3 animate-spin" />
                                    ) : (
                                      <Square className="size-3" />
                                    )}
                                    取消
                                  </Button>
                                )}
                              </div>
                            </div>

                            <Progress value={pct} />

                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                              <span>
                                {snapshot.sessions_count > 0
                                  ? `${snapshot.sessions_count.toLocaleString()} 个会话 · `
                                  : ""}
                                {snapshot.messages_count.toLocaleString()} 条消息
                              </span>
                              <span>
                                {snapshot.speed_bps > 0
                                  ? `${formatBytes(snapshot.speed_bps)}/s`
                                  : ""}
                                {snapshot.speed_bps > 0 && snapshot.eta_ms > 0 ? " · " : ""}
                                {snapshot.eta_ms > 0 ? formatEta(snapshot.eta_ms) : ""}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </ScrollArea>

                  {allWxBackupFinished &&
                    wxBackupErrorRows.length === 0 &&
                    wxBackupCancelledRows.length === 0 &&
                    wxBackupCompletedRows.length > 0 && (
                      <Alert variant="success">
                        <CheckCircle2 className="size-4" />
                        <AlertTitle>微备份数据迁移完成</AlertTitle>
                        <AlertDescription className="space-y-1">
                          {wxBackupCompletedRows.map((row) => (
                            <p key={row.wxid} className="text-xs tabular-nums">
                              <strong className="text-foreground">{row.nickname}</strong>{" "}
                              <span className="font-mono text-muted-foreground">
                                ({row.wxid})
                              </span>
                              ：共{" "}
                              {row.snapshot.sessions_count.toLocaleString()} 个会话、
                              {row.snapshot.messages_count.toLocaleString()} 条消息
                            </p>
                          ))}
                        </AlertDescription>
                      </Alert>
                    )}

                  {wxBackupErrorRows.length > 0 && (
                    <Alert variant="destructive">
                      <AlertCircle className="size-4" />
                      <AlertTitle>迁移未成功</AlertTitle>
                      <AlertDescription className="space-y-1 text-xs">
                        {wxBackupErrorRows.map((row) => (
                          <p key={row.wxid}>
                            {row.nickname}：{row.snapshot.msg}
                          </p>
                        ))}
                      </AlertDescription>
                    </Alert>
                  )}

                  {allWxBackupFinished &&
                    wxBackupErrorRows.length === 0 &&
                    wxBackupCancelledRows.length > 0 && (
                      <Alert variant="warning">
                        <AlertCircle className="size-4" />
                        <AlertTitle>迁移已取消</AlertTitle>
                        <AlertDescription className="text-xs">
                          已取消当前微备份迁移任务，已完成写入的数据已安全保留。
                        </AlertDescription>
                      </Alert>
                    )}
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="wxbackup-folder-input" className="text-xs">
                      原微备份文件夹路径（支持 shares、WeChatFiles 或单个 wxid 目录）
                    </Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="wxbackup-folder-input"
                        value={folderPath}
                        onChange={(e) => setFolderPath(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !isBusy) {
                            e.preventDefault();
                            void handleScanFolder();
                          }
                        }}
                        placeholder="/protocol-shares 或 /path/to/WeChatFiles"
                        className="font-mono text-xs"
                        disabled={migrating || scanning}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        disabled={migrating || scanning}
                        onClick={() => setFolderPickerOpen(true)}
                      >
                        <FolderOpen className="size-4" />
                        浏览
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={migrating || scanning || !folderPath.trim()}
                        onClick={() => void handleScanFolder()}
                      >
                        {scanning ? (
                          <>
                            <Loader2 className="size-4 animate-spin" />
                            扫描中
                          </>
                        ) : (
                          "扫描识别"
                        )}
                      </Button>
                    </div>
                  </div>

                  {scanError && (
                    <Alert variant="destructive">
                      <AlertCircle className="size-4" />
                      <AlertTitle>扫描失败</AlertTitle>
                      <AlertDescription>{scanError}</AlertDescription>
                    </Alert>
                  )}

                  {scanHints.length > 0 && scannedAccounts.length === 0 && (
                    <Alert>
                      <AlertCircle className="size-4" />
                      <AlertTitle>未检测到可迁移账号</AlertTitle>
                      <AlertDescription className="space-y-1">
                        {scanHints.map((h) => (
                          <p key={h}>{h}</p>
                        ))}
                      </AlertDescription>
                    </Alert>
                  )}

                  {scannedAccounts.length > 0 && !migrateResult && (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>
                          已识别 {scannedAccounts.length} 个账号（已选 {selectedWxids.length} 个）
                        </span>
                        <span className="font-mono truncate max-w-[260px]" title={scannedPath}>
                          {scannedPath}
                        </span>
                      </div>

                      <ScrollArea className="max-h-48 rounded-xl border p-2.5">
                        <div className="space-y-2">
                          {scannedAccounts.map((acc) => {
                            const checked = selectedWxids.includes(acc.wxid);
                            const checkboxId = `wxbackup-acc-${acc.wxid}`;
                            return (
                              <div
                                key={acc.wxid}
                                className="flex items-start gap-2.5 rounded-lg border bg-card p-2.5 transition-colors hover:bg-muted/30"
                              >
                                <Checkbox
                                  id={checkboxId}
                                  checked={checked}
                                  disabled={migrating}
                                  onCheckedChange={(v) => toggleWxid(acc.wxid, v === true)}
                                  className="mt-0.5"
                                />
                                <Label
                                  htmlFor={checkboxId}
                                  className="flex-1 min-w-0 cursor-pointer flex flex-col items-start gap-1 font-normal"
                                >
                                  <div className="flex flex-wrap items-center gap-1.5 w-full">
                                    <span className="text-sm font-medium text-foreground truncate">
                                      {acc.nickname || acc.wxid}
                                    </span>
                                    <span className="font-mono text-[11px] text-muted-foreground">
                                      {acc.wxid}
                                    </span>
                                    {acc.already_exists && (
                                      <Badge variant="secondary" className="text-[10px]">
                                        增量合并（已有 {acc.existing_messages.toLocaleString()} 条）
                                      </Badge>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                                    <span>{acc.sessions_count.toLocaleString()} 个会话</span>
                                    <span>{acc.messages_count.toLocaleString()} 条消息</span>
                                    <span>约 {formatBytes(acc.estimated_size_bytes)}</span>
                                    {(acc.has_backup_media || acc.has_migration_media) && (
                                      <span className="text-primary">含离线媒体文件</span>
                                    )}
                                    {acc.last_msg_time > 0 && (
                                      <span>最新 {formatUnixTime(acc.last_msg_time)}</span>
                                    )}
                                  </div>
                                </Label>
                              </div>
                            );
                          })}
                        </div>
                      </ScrollArea>

                      <div className="rounded-xl border bg-muted/20 p-3 space-y-2">
                        <p className="text-xs font-medium text-foreground">媒体文件整理方式</p>
                        <RadioGroup
                          value={mediaMode}
                          onValueChange={(v) => setMediaMode(v === "reference" ? "reference" : "copy")}
                          disabled={migrating}
                          className="grid gap-2"
                        >
                          <div className="flex items-start gap-2.5">
                            <RadioGroupItem value="copy" id="wxbackup-media-copy" className="mt-0.5" />
                            <Label
                              htmlFor="wxbackup-media-copy"
                              className="cursor-pointer flex flex-col items-start gap-0.5 font-normal"
                            >
                              <span className="text-xs font-medium text-foreground">
                                复制到兰言独立存储目录（推荐）
                              </span>
                              <span className="text-[11px] text-muted-foreground">
                                仅提取聊天图片、语音、视频和文件，自动跳过加密临时块；后续可安全删除原微备份目录
                              </span>
                            </Label>
                          </div>
                          <div className="flex items-start gap-2.5">
                            <RadioGroupItem
                              value="reference"
                              id="wxbackup-media-ref"
                              className="mt-0.5"
                            />
                            <Label
                              htmlFor="wxbackup-media-ref"
                              className="cursor-pointer flex flex-col items-start gap-0.5 font-normal"
                            >
                              <span className="text-xs font-medium text-foreground">
                                原地引用原目录媒体（零拷贝省空间）
                              </span>
                              <span className="text-[11px] text-muted-foreground">
                                仅迁移消息与通讯录到兰言数据库，附件继续直接读取原文件夹（适合大容量 NAS 原地挂载）
                              </span>
                            </Label>
                          </div>
                        </RadioGroup>
                      </div>
                    </div>
                  )}

                  {migrating && (
                    <Alert variant="info">
                      <Loader2 className="size-4 animate-spin" />
                      <AlertTitle>正在提交微备份迁移任务...</AlertTitle>
                      <AlertDescription>
                        正在校验目录与初始化迁移队列，请稍候。
                      </AlertDescription>
                    </Alert>
                  )}

                  {migrateError && (
                    <Alert variant="destructive">
                      <AlertCircle className="size-4" />
                      <AlertTitle>迁移未成功</AlertTitle>
                      <AlertDescription>{migrateError}</AlertDescription>
                    </Alert>
                  )}

                  {migrateResult && (
                    <Alert variant="success">
                      <CheckCircle2 className="size-4" />
                      <AlertTitle>微备份数据迁移完成</AlertTitle>
                      <AlertDescription className="space-y-1.5">
                        {(migrateResult.accounts ?? []).map((acc) => (
                          <div key={acc.wxid} className="text-xs space-y-0.5">
                            <p>
                              账号：<strong className="text-foreground">{acc.nickname}</strong>{" "}
                              <span className="font-mono text-muted-foreground">({acc.wxid})</span>
                            </p>
                            <p className="tabular-nums text-muted-foreground">
                              共 {acc.sessions_count.toLocaleString()} 个会话、
                              {acc.messages_count.toLocaleString()} 条消息（本次新增{" "}
                              {acc.added_messages.toLocaleString()} 条
                              {acc.media_files_copied > 0
                                ? `，复制 ${acc.media_files_copied.toLocaleString()} 个媒体文件`
                                : acc.media_mode === "reference"
                                ? "，已关联原目录媒体"
                                : ""}
                              ）
                            </p>
                          </div>
                        ))}
                      </AlertDescription>
                    </Alert>
                  )}
                </>
              )}
            </TabsContent>

            <TabsContent value="archive" className="space-y-4">
              <input
                ref={inputRef}
                type="file"
                accept=".tar.gz,.tgz,.gz,.db,.sqlite"
                className="hidden"
                onChange={(e) => {
                  handlePickFile(e.target.files?.[0]);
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
                  if (!uploading && !isArchiveServerRunning) setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (!uploading && !isArchiveServerRunning) {
                    handlePickFile(e.dataTransfer.files?.[0]);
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
                        onChange={(e) => setWxidOverride(e.target.value)}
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
                        onChange={(e) => setNicknameOverride(e.target.value)}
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
            </TabsContent>
          </Tabs>

          <DialogFooter className="gap-2 sm:justify-between">
            {activeTab === "wxbackup" && hasRunningWxBackup ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className="text-destructive border-destructive/30 hover:bg-destructive/10 hover:text-destructive"
                  disabled={Object.keys(cancellingWxids).length > 0}
                  onClick={() => void handleCancelWxBackup()}
                >
                  {Object.keys(cancellingWxids).length > 0 ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Square className="size-4" />
                  )}
                  取消迁移
                </Button>
                <Button type="button" onClick={handleBackgroundContinue}>
                  转入后台继续
                </Button>
              </>
            ) : activeTab === "archive" && isArchiveServerRunning ? (
              <>
                <div />
                <Button type="button" onClick={handleBackgroundContinue}>
                  转入后台继续
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="outline"
                  disabled={uploading || migrating}
                  onClick={() => handleOpenChange(false)}
                >
                  {(activeTab === "wxbackup" ? migrateResult || allWxBackupFinished : result)
                    ? "完成"
                    : "关闭"}
                </Button>

                {activeTab === "wxbackup" && !migrateResult && !inLiveWxBackupView && (
                  <Button
                    disabled={migrating || scanning || selectedWxids.length === 0}
                    onClick={() => void handleStartWxBackupMigrate()}
                  >
                    {migrating ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        提交任务中...
                      </>
                    ) : (
                      <>
                        <HardDriveDownload className="size-4" />
                        开始迁移导入
                      </>
                    )}
                  </Button>
                )}

                {activeTab === "archive" && !result && !isArchiveServerRunning && (
                  <Button
                    disabled={uploading || !selectedFile}
                    onClick={() => void handleStartArchiveImport()}
                  >
                    {uploading ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        上传中...
                      </>
                    ) : (
                      <>
                        <Upload className="size-4" />
                        开始导入
                      </>
                    )}
                  </Button>
                )}
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <FolderPickerDialog
        open={folderPickerOpen}
        initialPath={folderPath || "/protocol-shares"}
        title="选择微备份数据目录"
        description="选择原微备份保存的 WeChatFiles 或单个 wxid 账号目录"
        onOpenChange={setFolderPickerOpen}
        onSelect={(picked) => {
          setFolderPath(picked);
          void handleScanFolder(picked);
        }}
      />
    </>
  );
}
