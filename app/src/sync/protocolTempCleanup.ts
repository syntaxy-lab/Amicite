import fs from "node:fs";
import path from "node:path";

export interface OrphanChunkCleanupResult {
  deletedFiles: number;
  freedBytes: number;
  readonlyBlocked: boolean;
  cleanedDirs: string[];
  skippedRecentDirs: number;
}

export interface OrphanChunkCleanupOptions {
  /**
   * Minimum age (in milliseconds) since the newest modification in a transfer folder
   * (or sibling `.xb` database) before encrypted temp chunks can be treated as orphaned.
   * Defaults to 6 hours so active or recently completed large migrations are never touched.
   */
  minAgeMs?: number;
  nowMs?: number;
  /**
   * Optional per-account safety predicate. When provided and returning false,
   * the account directory is skipped and `skippedRecentDirs` is incremented.
   */
  isAccountSafeToClean?: (
    accountDirName: string,
    accountDirPath: string
  ) => boolean | Promise<boolean>;
  /**
   * Optional allow-list of account directory basenames (`wxid` / aliases) to inspect.
   * When omitted, all account folders under `localMediaDir` are scanned.
   */
  onlyAccountNames?: Iterable<string>;
  /**
   * Skip checking sibling `.xb` file mtime when the caller already verified that `.xb`
   * has no unsynced messages and no backup/parse session is active.
   */
  ignoreXbMtime?: boolean;
}

export const DEFAULT_ORPHAN_CHUNK_MIN_AGE_MS = 6 * 60 * 60 * 1000;

export const ENCRYPTED_TEMP_FILE_RE =
  /^(?:Backup\.db(?:-(?:shm|wal|journal))?|BAK_\d+(?:_.*)?|.*\.(?:tmp|temp|part|enc_tmp))$/i;
export const TRANSFER_BUCKET_NAMES = ["MigrationFiles", "BackupFiles"] as const;
const CONTAINER_NAMES = TRANSFER_BUCKET_NAMES;

export function formatFreedBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function isReadOnlyOrPermError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EROFS" || code === "EACCES" || code === "EPERM";
}

export async function collectWeChatAccountDirs(localMediaDir: string): Promise<string[]> {
  const out: string[] = [];
  const candidates = [
    path.join(localMediaDir, "data", "WeChatFiles"),
    path.join(localMediaDir, "WeChatFiles"),
  ];
  for (const base of candidates) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        out.push(path.join(base, entry.name));
      }
    }
  }
  return out;
}

export async function accountHasRecentXbActivity(
  accountDir: string,
  minAgeMs: number,
  nowMs: number
): Promise<boolean> {
  if (minAgeMs <= 0) return false;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(accountDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".xb") && !lower.endsWith(".xb-wal") && !lower.endsWith(".xb-shm")) {
      continue;
    }
    try {
      const st = await fs.promises.stat(path.join(accountDir, entry.name));
      if (nowMs - st.mtimeMs < minAgeMs) {
        return true;
      }
    } catch {
      // ignore concurrent unlink
    }
  }
  return false;
}

async function inspectTransferSubtree(
  dirPath: string,
  depth = 0
): Promise<{ hasEncryptedTemp: boolean; newestMtimeMs: number }> {
  if (depth > 4) {
    return { hasEncryptedTemp: false, newestMtimeMs: 0 };
  }
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { hasEncryptedTemp: false, newestMtimeMs: 0 };
  }
  let hasEncryptedTemp = false;
  let newestMtimeMs = 0;
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      try {
        const st = await fs.promises.stat(full);
        if (st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs;
      } catch {
        // ignore stat errors
      }
      const sub = await inspectTransferSubtree(full, depth + 1);
      if (sub.hasEncryptedTemp) hasEncryptedTemp = true;
      if (sub.newestMtimeMs > newestMtimeMs) newestMtimeMs = sub.newestMtimeMs;
      continue;
    }
    if (entry.isFile()) {
      if (ENCRYPTED_TEMP_FILE_RE.test(entry.name)) {
        hasEncryptedTemp = true;
      }
      try {
        const st = await fs.promises.stat(full);
        if (st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs;
      } catch {
        // ignore stat errors
      }
    }
  }
  return { hasEncryptedTemp, newestMtimeMs };
}

async function unlinkEncryptedTempFile(
  filePath: string,
  result: OrphanChunkCleanupResult,
  minAgeMs: number,
  nowMs: number
): Promise<boolean> {
  let size = 0;
  try {
    const st = await fs.promises.stat(filePath);
    if (minAgeMs > 0 && nowMs - st.mtimeMs < minAgeMs) {
      return false;
    }
    size = st.size;
  } catch {
    // ignore stat errors
  }
  try {
    await fs.promises.unlink(filePath);
    result.deletedFiles += 1;
    result.freedBytes += size;
    return true;
  } catch (err) {
    if (isReadOnlyOrPermError(err)) result.readonlyBlocked = true;
    return false;
  }
}

async function cleanTempDirRecursive(
  dirPath: string,
  result: OrphanChunkCleanupResult,
  minAgeMs: number,
  nowMs: number,
  depth = 0
): Promise<boolean> {
  if (depth > 3) return false;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if (isReadOnlyOrPermError(err)) result.readonlyBlocked = true;
    return false;
  }

  let keptAny = false;
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      // Never delete parsed media directories
      if (entry.name === "media") {
        keptAny = true;
        continue;
      }
      const subEmptied = await cleanTempDirRecursive(full, result, minAgeMs, nowMs, depth + 1);
      if (subEmptied) {
        try {
          await fs.promises.rmdir(full);
          result.cleanedDirs.push(full);
        } catch (err) {
          if (isReadOnlyOrPermError(err)) result.readonlyBlocked = true;
          keptAny = true;
        }
      } else {
        keptAny = true;
      }
      continue;
    }

    if (entry.isFile() && ENCRYPTED_TEMP_FILE_RE.test(entry.name)) {
      const removed = await unlinkEncryptedTempFile(full, result, minAgeMs, nowMs);
      if (!removed) keptAny = true;
    } else {
      keptAny = true;
    }
  }

  return !keptAny;
}

/**
 * Asynchronously clean up stale orphaned WeChat encrypted transfer blobs (`Backup.db*`, `BAK_*`)
 * under `<localMediaDir>/[data/]WeChatFiles/<account>/{MigrationFiles,BackupFiles}`
 * while strictly preserving parsed `.xb` databases, `media/` folders, and any recently active
 * transfer folders within `minAgeMs` (default 6 hours).
 */
export async function cleanupOrphanedEncryptedChunks(
  localMediaDir: string,
  opts?: OrphanChunkCleanupOptions
): Promise<OrphanChunkCleanupResult> {
  const result: OrphanChunkCleanupResult = {
    deletedFiles: 0,
    freedBytes: 0,
    readonlyBlocked: false,
    cleanedDirs: [],
    skippedRecentDirs: 0,
  };
  if (!localMediaDir || !localMediaDir.trim()) return result;

  const minAgeMs = Math.max(0, opts?.minAgeMs ?? DEFAULT_ORPHAN_CHUNK_MIN_AGE_MS);
  const nowMs = opts?.nowMs ?? Date.now();

  const resolved = path.resolve(localMediaDir);
  try {
    await fs.promises.access(resolved);
  } catch {
    return result;
  }

  const accountDirs = await collectWeChatAccountDirs(resolved);
  const onlyNames = opts?.onlyAccountNames
    ? new Set(Array.from(opts.onlyAccountNames, (n) => n.trim()).filter(Boolean))
    : null;
  for (const accountDir of accountDirs) {
    if (onlyNames && !onlyNames.has(path.basename(accountDir))) {
      continue;
    }
    if (opts?.isAccountSafeToClean) {
      let safe: boolean;
      try {
        safe = await opts.isAccountSafeToClean(path.basename(accountDir), accountDir);
      } catch {
        safe = false;
      }
      if (!safe) {
        result.skippedRecentDirs += 1;
        continue;
      }
    }
    if (!opts?.ignoreXbMtime && (await accountHasRecentXbActivity(accountDir, minAgeMs, nowMs))) {
      result.skippedRecentDirs += 1;
      continue;
    }
    for (const container of CONTAINER_NAMES) {
      const containerDir = path.join(accountDir, container);
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(containerDir, { withFileTypes: true });
      } catch (err) {
        if (isReadOnlyOrPermError(err)) result.readonlyBlocked = true;
        continue;
      }
      for (const entry of entries) {
        const full = path.join(containerDir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "media") continue;
          if (minAgeMs > 0) {
            const inspected = await inspectTransferSubtree(full, 1);
            if (!inspected.hasEncryptedTemp) continue;
            if (inspected.newestMtimeMs > 0 && nowMs - inspected.newestMtimeMs < minAgeMs) {
              result.skippedRecentDirs += 1;
              continue;
            }
          }
          const emptied = await cleanTempDirRecursive(full, result, minAgeMs, nowMs, 1);
          if (emptied) {
            try {
              await fs.promises.rmdir(full);
              result.cleanedDirs.push(full);
            } catch (err) {
              if (isReadOnlyOrPermError(err)) result.readonlyBlocked = true;
            }
          }
        } else if (entry.isFile() && ENCRYPTED_TEMP_FILE_RE.test(entry.name)) {
          await unlinkEncryptedTempFile(full, result, minAgeMs, nowMs);
        }
      }
    }
  }

  return result;
}
