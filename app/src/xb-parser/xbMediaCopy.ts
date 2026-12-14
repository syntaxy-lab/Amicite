import fs from "node:fs";
import path from "node:path";

interface MediaCopyTask {
  src: string;
  dst: string;
  size: number;
}

const HARDLINK_FALLBACK_ERRNOS = new Set([
  "EXDEV",
  "EPERM",
  "EACCES",
  "ENOTSUP",
  "ENOSYS",
  "EMLINK",
  "EINVAL",
  "EROFS",
]);

/**
 * 优先在同一文件系统内建立硬链接以避免媒体附件双份占用磁盘；跨盘或权限受限时自动回退到 copyFile。
 */
export async function linkOrCopyFile(
  src: string,
  dst: string
): Promise<"hardlink" | "copy" | "exists"> {
  try {
    await fs.promises.link(src, dst);
    return "hardlink";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST") {
      try {
        const [srcSt, dstSt] = await Promise.all([
          fs.promises.stat(src),
          fs.promises.stat(dst),
        ]);
        if (srcSt.size === dstSt.size) {
          return "exists";
        }
        await fs.promises.unlink(dst);
        return await linkOrCopyFile(src, dst);
      } catch {
        return "exists";
      }
    }
    if (code && HARDLINK_FALLBACK_ERRNOS.has(code)) {
      await fs.promises.copyFile(src, dst);
      return "copy";
    }
    throw err;
  }
}

export function throwIfImportAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("迁移任务已取消", "AbortError");
  }
}

export async function yieldToEventLoop(delayMs = 0): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

const MEDIA_COPY_CONCURRENCY = 6;
const SCAN_PROGRESS_INTERVAL_MS = 300;

export async function collectCopyTasksSkippingEncryptedBlobs(
  srcDir: string,
  dstDir: string,
  tasks: MediaCopyTask[],
  signal?: AbortSignal,
  onScanProgress?: (info: { discoveredFiles: number; discoveredBytes: number }) => void
): Promise<number> {
  if (!fs.existsSync(srcDir)) return 0;
  let totalBytes = 0;
  let walkedEntries = 0;
  let lastScanEmitAt = Date.now();
  const stack: Array<{ src: string; dst: string }> = [{ src: srcDir, dst: dstDir }];

  while (stack.length > 0) {
    throwIfImportAborted(signal);
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.src, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      walkedEntries += 1;
      if (walkedEntries % 100 === 0) {
        throwIfImportAborted(signal);
        const now = Date.now();
        if (onScanProgress && now - lastScanEmitAt >= SCAN_PROGRESS_INTERVAL_MS) {
          lastScanEmitAt = now;
          onScanProgress({
            discoveredFiles: tasks.length,
            discoveredBytes: totalBytes,
          });
        }
        await yieldToEventLoop();
      }
      const srcPath = path.join(current.src, entry.name);
      const dstPath = path.join(current.dst, entry.name);
      if (entry.isDirectory()) {
        stack.push({ src: srcPath, dst: dstPath });
      } else if (entry.isFile()) {
        let srcStat: fs.Stats;
        try {
          srcStat = await fs.promises.stat(srcPath);
        } catch {
          continue;
        }
        try {
          const dstStat = await fs.promises.stat(dstPath);
          if (dstStat.size === srcStat.size) {
            continue;
          }
        } catch {
          // destination missing -> copy
        }
        tasks.push({ src: srcPath, dst: dstPath, size: srcStat.size });
        totalBytes += srcStat.size;
      }
    }
  }
  return totalBytes;
}

/**
 * 异步遍历并复制微备份账号目录中 `BackupFiles/` 和 `MigrationFiles/` 下的 `media/` 子目录，
 * 跳过已存在且体积一致的文件及微信加密大文件（`BAK_0_MEDIA`、`BAK_0_TEXT`、`Backup.db`）。
 */
export async function copyWxBackupAccountMedia(
  accountDir: string,
  wxid: string,
  targetMediaRoot: string,
  opts?: {
    signal?: AbortSignal;
    onScanProgress?: (info: { discoveredFiles: number; discoveredBytes: number }) => void;
    onProgress?: (info: {
      copiedFiles: number;
      totalFiles: number;
      copiedBytes: number;
      totalBytes: number;
      speedBps: number;
      etaMs: number;
    }) => void;
  }
): Promise<number> {
  const destAccountRoot = path.join(targetMediaRoot, "WeChatFiles", wxid);
  const tasks: MediaCopyTask[] = [];
  let totalBytes = 0;

  for (const bucketName of ["BackupFiles", "MigrationFiles"] as const) {
    const bucketDir = path.join(accountDir, bucketName);
    if (!fs.existsSync(bucketDir)) continue;
    let subEntries: fs.Dirent[];
    try {
      subEntries = await fs.promises.readdir(bucketDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subEntries) {
      if (!sub.isDirectory()) continue;
      const srcMediaDir = path.join(bucketDir, sub.name, "media");
      if (!fs.existsSync(srcMediaDir)) continue;
      const dstMediaDir = path.join(destAccountRoot, bucketName, sub.name, "media");
      totalBytes += await collectCopyTasksSkippingEncryptedBlobs(
        srcMediaDir,
        dstMediaDir,
        tasks,
        opts?.signal,
        opts?.onScanProgress
      );
    }
  }

  if (tasks.length === 0) {
    return 0;
  }

  const dirPromises = new Map<string, Promise<void>>();
  const ensureDirOnce = (dirPath: string): Promise<void> => {
    let pending = dirPromises.get(dirPath);
    if (!pending) {
      pending = fs.promises.mkdir(dirPath, { recursive: true }).then(() => undefined);
      dirPromises.set(dirPath, pending);
    }
    return pending;
  };

  let nextIdx = 0;
  let copiedFiles = 0;
  let copiedBytes = 0;
  let lastEmitAt = 0;
  const startedAt = Date.now();

  const computeStats = (now: number) => {
    const elapsedMs = Math.max(1, now - startedAt);
    const speedBps = copiedBytes > 0 ? Math.round((copiedBytes * 1000) / elapsedMs) : 0;
    let etaMs = 0;
    if (copiedFiles < tasks.length) {
      if (totalBytes > 0 && copiedBytes > 0 && speedBps > 0) {
        etaMs = Math.max(0, Math.round(((totalBytes - copiedBytes) / speedBps) * 1000));
      } else if (copiedFiles > 0) {
        etaMs = Math.max(0, Math.round(((tasks.length - copiedFiles) / copiedFiles) * elapsedMs));
      }
    }
    return { speedBps, etaMs };
  };

  opts?.onProgress?.({
    copiedFiles: 0,
    totalFiles: tasks.length,
    copiedBytes: 0,
    totalBytes,
    speedBps: 0,
    etaMs: 0,
  });

  const workerCount = Math.min(MEDIA_COPY_CONCURRENCY, tasks.length);
  const runWorker = async () => {
    while (true) {
      throwIfImportAborted(opts?.signal);
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= tasks.length) break;
      const task = tasks[idx]!;
      await ensureDirOnce(path.dirname(task.dst));
      await linkOrCopyFile(task.src, task.dst);
      copiedFiles += 1;
      copiedBytes += task.size;

      const now = Date.now();
      if (now - lastEmitAt >= 250 || copiedFiles === tasks.length) {
        lastEmitAt = now;
        const { speedBps, etaMs } = computeStats(now);
        opts?.onProgress?.({
          copiedFiles,
          totalFiles: tasks.length,
          copiedBytes,
          totalBytes,
          speedBps,
          etaMs,
        });
      }
      if (copiedFiles % 16 === 0) {
        await yieldToEventLoop();
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  return copiedFiles;
}
