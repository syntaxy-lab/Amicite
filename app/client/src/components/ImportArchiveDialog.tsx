import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FileArchive,
  FolderSearch,
  HardDriveDownload,
  Loader2,
  Square,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { FolderPickerDialog } from "@/components/FolderPickerDialog";
import { ArchiveUploadTab } from "@/components/import/ArchiveUploadTab";
import {
  type TargetSnapshot,
  type TrackedWxBackupTarget,
  WxBackupMigrateTab,
} from "@/components/import/WxBackupMigrateTab";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import { ARCHIVE_IMPORT_PROGRESS_EVENT, TASK_STATUS } from "@/lib/constants";
import type {
  ArchiveImportJob,
  ArchiveImportProgressEvent,
  ImportArchiveResult,
  RedundantImportedDir,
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
  const [redundantSourceDirs, setRedundantSourceDirs] = useState<RedundantImportedDir[]>([]);
  const [checkingRedundantSources, setCheckingRedundantSources] = useState(false);
  const notifiedWxBackupCompletionRef = useRef(false);

  const refreshRedundantSourcesForPath = useCallback(async (basePath?: string) => {
    const cleanBase = (basePath ?? "").trim().replace(/\/+$/, "");
    setCheckingRedundantSources(true);
    try {
      const res = await api.getTempCacheStats({ force: true });
      if (res.code === 1 && Array.isArray(res.redundant_imported_dirs)) {
        const matched = res.redundant_imported_dirs.filter((d) => {
          if (!cleanBase) return true;
          const dp = d.path.replace(/\/+$/, "");
          return (
            dp === cleanBase ||
            dp.startsWith(`${cleanBase}/`) ||
            cleanBase.startsWith(`${dp}/`)
          );
        });
        setRedundantSourceDirs(matched);
      }
    } catch {
      // ignore if temp cache check is unavailable in isolated test mocks
    } finally {
      setCheckingRedundantSources(false);
    }
  }, []);

  // ---- Tab 2: 兰言迁移包 / .db ----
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
      if (mediaMode === "copy") {
        void refreshRedundantSourcesForPath((scannedPath || folderPath).trim());
      }
      void Promise.resolve(onImported());
    }
  }, [
    allWxBackupFinished,
    wxBackupErrorRows.length,
    wxBackupCancelledRows.length,
    wxBackupCompletedRows.length,
    mediaMode,
    scannedPath,
    folderPath,
    refreshRedundantSourcesForPath,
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
    setRedundantSourceDirs([]);
    setCheckingRedundantSources(false);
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
        setRedundantSourceDirs([]);
        if (res.accounts.length > 0) {
          toast.success(`已识别 ${res.accounts.length} 个微备份账号`);
          if (res.accounts.some((a) => a.already_exists)) {
            void refreshRedundantSourcesForPath(res.folder_path || target);
          }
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
    [folderPath, refreshRedundantSourcesForPath]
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
    setRedundantSourceDirs([]);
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
      if (mediaMode === "copy") {
        void refreshRedundantSourcesForPath(target);
      }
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
              <WxBackupMigrateTab
                inLiveWxBackupView={inLiveWxBackupView}
                trackedRows={trackedRows}
                cancellingWxids={cancellingWxids}
                allWxBackupFinished={allWxBackupFinished}
                wxBackupErrorRows={wxBackupErrorRows}
                wxBackupCancelledRows={wxBackupCancelledRows}
                wxBackupCompletedRows={wxBackupCompletedRows}
                folderPath={folderPath}
                isBusy={isBusy}
                migrating={migrating}
                scanning={scanning}
                scanError={scanError}
                scanHints={scanHints}
                scannedPath={scannedPath}
                scannedAccounts={scannedAccounts}
                selectedWxids={selectedWxids}
                mediaMode={mediaMode}
                migrateError={migrateError}
                migrateResult={migrateResult}
                redundantSourceDirs={redundantSourceDirs}
                checkingRedundantSources={checkingRedundantSources}
                onFolderPathChange={setFolderPath}
                onOpenFolderPicker={() => setFolderPickerOpen(true)}
                onScanFolder={() => void handleScanFolder()}
                onToggleWxid={toggleWxid}
                onMediaModeChange={setMediaMode}
                onCancelWxBackup={(wxids) => void handleCancelWxBackup(wxids)}
                onRedundantSourcesCleaned={(removedPaths) => {
                  const removedSet = new Set(removedPaths);
                  setRedundantSourceDirs((prev) => prev.filter((d) => !removedSet.has(d.path)));
                  void Promise.resolve(onImported());
                }}
              />
            </TabsContent>

            <TabsContent value="archive" className="space-y-4">
              <ArchiveUploadTab
                selectedFile={selectedFile}
                dragOver={dragOver}
                isRawDbFile={isRawDbFile}
                wxidOverride={wxidOverride}
                nicknameOverride={nicknameOverride}
                uploading={uploading}
                uploadPct={uploadPct}
                isArchiveServerRunning={isArchiveServerRunning}
                archiveJob={archiveJob}
                errorMsg={errorMsg}
                result={result}
                onDragOverChange={setDragOver}
                onPickFile={handlePickFile}
                onWxidOverrideChange={setWxidOverride}
                onNicknameOverrideChange={setNicknameOverride}
              />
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
