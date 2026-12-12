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
      return "exists";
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

export async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function collectCopyTasksSkippingEncryptedBlobs(
  srcDir: string,
  dstDir: string,
  tasks: MediaCopyTask[],
  signal?: AbortSignal
): Promise<number> {
  if (!fs.existsSync(srcDir)) return 0;
  let totalBytes = 0;
  let walkedEntries = 0;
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
    onProgress?: (info: {
      copiedFiles: number;
      totalFiles: number;
      copiedBytes: number;
      totalBytes: number;
      speedBps: number;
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
        opts?.signal
      );
    }
  }

  if (tasks.length === 0) {
    return 0;
  }

  const madeDirs = new Set<string>();
  let copiedFiles = 0;
  let copiedBytes = 0;
  let lastEmitAt = 0;
  const startedAt = Date.now();

  opts?.onProgress?.({
    copiedFiles: 0,
    totalFiles: tasks.length,
    copiedBytes: 0,
    totalBytes,
    speedBps: 0,
  });

  for (const task of tasks) {
    throwIfImportAborted(opts?.signal);
    const dstDir = path.dirname(task.dst);
    if (!madeDirs.has(dstDir)) {
      await fs.promises.mkdir(dstDir, { recursive: true });
      madeDirs.add(dstDir);
    }
    await linkOrCopyFile(task.src, task.dst);
    copiedFiles += 1;
    copiedBytes += task.size;

    const now = Date.now();
    if (now - lastEmitAt >= 250 || copiedFiles === tasks.length) {
      lastEmitAt = now;
      const elapsedSec = Math.max(0.25, (now - startedAt) / 1000);
      const speedBps = copiedBytes > 0 ? Math.round(copiedBytes / elapsedSec) : 0;
      opts?.onProgress?.({
        copiedFiles,
        totalFiles: tasks.length,
        copiedBytes,
        totalBytes,
        speedBps,
      });
      await yieldToEventLoop();
    }
  }

  return copiedFiles;
}
