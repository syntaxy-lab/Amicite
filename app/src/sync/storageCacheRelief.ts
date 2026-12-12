import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import { appLogStore } from "../logger.js";
import type { MediaServer } from "../media/mediaServer.js";

const ENCRYPTED_OR_TEMP_FILE_RE =
  /^(?:Backup\.db(?:-(?:shm|wal|journal))?|BAK_\d+(?:_.*)?|.*\.(?:tmp|temp|part|enc_tmp))$/i;
const BUCKET_NAMES = ["MigrationFiles", "BackupFiles"] as const;
const LOW_DISK_FREE_BYTES = 12 * 1024 * 1024 * 1024;
const LOW_DISK_FREE_RATIO = 0.06;
const TEMP_CACHE_TTL_MS = 180_000;

export interface StorageDetectedDir {
  path: string;
  encrypted_temp_bytes: number;
  encrypted_temp_files: number;
  aborted_unreferenced_bytes: number;
  aborted_unreferenced_files: number;
  total_bytes: number;
}

export interface StorageTempCacheReport {
  disk_free_bytes: number;
  disk_total_bytes: number;
  disk_low_space: boolean;
  encrypted_temp_bytes: number;
  encrypted_temp_files: number;
  aborted_unreferenced_bytes: number;
  aborted_unreferenced_files: number;
  update_staging_bytes: number;
  media_cache_bytes: number;
  reclaimable_bytes: number;
  scanned_roots: string[];
  detected_dirs: StorageDetectedDir[];
}

const tempCacheReportCache = new Map<
  string,
  { report: StorageTempCacheReport; expiresAt: number }
>();
const tempCacheInFlight = new Map<string, Promise<StorageTempCacheReport>>();

function buildTempCacheKey(cfg: AppConfig, store: SqliteStore): string {
  return [
    cfg.dataDir ? path.resolve(cfg.dataDir) : "",
    cfg.localMediaDir ? path.resolve(cfg.localMediaDir) : "",
    cfg.mediaCacheDir ? path.resolve(cfg.mediaCacheDir) : "",
    store.metaDbPath ? path.resolve(store.metaDbPath) : "",
  ].join("|");
}

export function invalidateStorageTempCache(cfg?: AppConfig, store?: SqliteStore): void {
  if (cfg && store) {
    const key = buildTempCacheKey(cfg, store);
    tempCacheReportCache.delete(key);
    tempCacheInFlight.delete(key);
    return;
  }
  tempCacheReportCache.clear();
  tempCacheInFlight.clear();
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export interface StorageTempCacheReport {
  disk_free_bytes: number;
  disk_total_bytes: number;
  disk_low_space: boolean;
  encrypted_temp_bytes: number;
  encrypted_temp_files: number;
  aborted_unreferenced_bytes: number;
  aborted_unreferenced_files: number;
  update_staging_bytes: number;
  media_cache_bytes: number;
  reclaimable_bytes: number;
  scanned_roots: string[];
}

export interface DeepTempCacheCleanupResult extends StorageTempCacheReport {
  deleted_files: number;
  unlinked_bytes: number;
  actual_disk_freed_bytes: number;
  protocol_restarted: boolean;
  readonly_blocked: boolean;
}

function isReadOnlyOrPermError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EROFS" || code === "EACCES" || code === "EPERM";
}

async function readDiskSpace(
  candidates: string[]
): Promise<{ freeBytes: number; totalBytes: number }> {
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      const st = await fs.promises.statfs(dir);
      const totalBytes = Number(st.blocks) * Number(st.bsize);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      if (Number.isFinite(totalBytes) && totalBytes > 0) {
        return {
          freeBytes: Math.max(0, freeBytes),
          totalBytes,
        };
      }
    } catch {
      // try next candidate
    }
  }
  return { freeBytes: 0, totalBytes: 0 };
}

function normalizeMediaSuffixKeys(rawUrl: string): string[] {
  let decoded = rawUrl.trim();
  if (!decoded) return [];
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw string
  }
  const normalized = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  const keys = new Set<string>([normalized]);
  if (normalized.startsWith("WeChatFiles/")) {
    const afterRoot = normalized.slice("WeChatFiles/".length);
    keys.add(afterRoot);
    const slashIdx = afterRoot.indexOf("/");
    if (slashIdx > 0) {
      keys.add(afterRoot.slice(slashIdx + 1));
    }
  } else {
    const slashIdx = normalized.indexOf("/");
    if (slashIdx > 0) {
      const rest = normalized.slice(slashIdx + 1);
      if (rest.startsWith("MigrationFiles/") || rest.startsWith("BackupFiles/")) {
        keys.add(rest);
      }
    }
  }
  return [...keys];
}

function collectAllReferencedMediaKeys(store: SqliteStore): Set<string> {
  const keys = new Set<string>();
  for (const u of store.listUsers()) {
    const db = store.findAccountDb(u.wxid);
    if (!db) continue;
    for (const url of db.collectReferencedMediaUrls()) {
      for (const k of normalizeMediaSuffixKeys(url)) {
        keys.add(k);
      }
    }
  }
  return keys;
}

async function resolveUniqueRoots(cfg: AppConfig, store: SqliteStore): Promise<string[]> {
  const rawCandidates = new Set<string>();
  if (cfg.localMediaDir) rawCandidates.add(cfg.localMediaDir);
  for (const d of store.getAllConfiguredStorageDirs()) {
    rawCandidates.add(d);
  }
  const hostBases = [
    ...(cfg.hostRoots ?? []),
    "/vol1/1000",
    "/var/apps/amicite/shares/amicite",
  ];
  for (const base of hostBases) {
    if (!base) continue;
    rawCandidates.add(path.join(base, "Amicite", "protocol-data", "shares"));
    rawCandidates.add(path.join(base, "Docker", "Amicite", "protocol-data", "shares"));
    rawCandidates.add(path.join(base, "protocol-data", "shares"));
  }

  const byInode = new Map<string, { path: string; writable: boolean }>();
  for (const candidate of rawCandidates) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    try {
      const real = await fs.promises.realpath(trimmed);
      const st = await fs.promises.stat(real);
      if (!st.isDirectory()) continue;
      const writable = await fs.promises
        .access(real, fs.constants.W_OK)
        .then(
          () => true,
          () => false
        );
      const key = st.dev || st.ino ? `${st.dev}:${st.ino}` : real;
      const prev = byInode.get(key);
      if (!prev || (!prev.writable && writable)) {
        byInode.set(key, { path: real, writable });
      }
    } catch {
      // skip non-existent root
    }
  }
  return [...byInode.values()].map((item) => item.path);
}

async function findAccountDirsInRoot(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const base of [
    path.join(root, "data", "WeChatFiles"),
    path.join(root, "WeChatFiles"),
  ]) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(".") && entry.isDirectory()) {
        out.push(path.join(base, entry.name));
      }
    }
  }
  return out;
}

interface ScannedCleanupTargets {
  encryptedFiles: Array<{ path: string; size: number }>;
  abortedUnreferencedFiles: Array<{ path: string; size: number }>;
  stagingPaths: Array<{ path: string; size: number; isDir: boolean }>;
  scannedRoots: string[];
  detectedDirs: StorageDetectedDir[];
}

async function sumDirectoryBytes(
  dirPath: string,
  depth = 0,
  counter = { walked: 0 }
): Promise<number> {
  if (depth > 5) return 0;
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    counter.walked += 1;
    if (counter.walked % 100 === 0) {
      await yieldToEventLoop();
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await sumDirectoryBytes(full, depth + 1, counter);
    } else if (entry.isFile()) {
      try {
        const st = await fs.promises.stat(full);
        total += st.size;
      } catch {
        // ignore
      }
    }
  }
  return total;
}

async function scanSubtreeTargets(params: {
  dirPath: string;
  accountDirName: string;
  bucketName: "MigrationFiles" | "BackupFiles";
  relFromBucket: string;
  collectUnreferencedMigrationFiles: boolean;
  referencedKeys: Set<string>;
  encryptedOut: Array<{ path: string; size: number }>;
  abortedOut: Array<{ path: string; size: number }>;
  depth?: number;
  counter?: { walked: number };
}): Promise<void> {
  const depth = params.depth ?? 0;
  if (depth > 5) return;
  const counter = params.counter ?? { walked: 0 };
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(params.dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    counter.walked += 1;
    if (counter.walked % 100 === 0) {
      await yieldToEventLoop();
    }
    const full = path.join(params.dirPath, entry.name);
    const nextRel = params.relFromBucket
      ? `${params.relFromBucket}/${entry.name}`
      : entry.name;

    if (entry.isDirectory()) {
      await scanSubtreeTargets({
        ...params,
        dirPath: full,
        relFromBucket: nextRel,
        depth: depth + 1,
        counter,
      });
      continue;
    }

    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (
      lower.endsWith(".xb") ||
      lower.endsWith(".xb-wal") ||
      lower.endsWith(".xb-shm")
    ) {
      continue;
    }

    let size = 0;
    try {
      size = (await fs.promises.stat(full)).size;
    } catch {
      continue;
    }

    if (ENCRYPTED_OR_TEMP_FILE_RE.test(entry.name)) {
      params.encryptedOut.push({ path: full, size });
      continue;
    }

    if (params.collectUnreferencedMigrationFiles && params.bucketName === "MigrationFiles") {
      const bucketRel = `${params.bucketName}/${nextRel}`;
      const accountRel = `${params.accountDirName}/${bucketRel}`;
      const fullWeChatRel = `WeChatFiles/${accountRel}`;
      const isReferenced =
        params.referencedKeys.has(bucketRel) ||
        params.referencedKeys.has(accountRel) ||
        params.referencedKeys.has(fullWeChatRel);
      if (!isReferenced) {
        params.abortedOut.push({ path: full, size });
      }
    }
  }
}

async function scanAllCleanupTargets(
  cfg: AppConfig,
  store: SqliteStore
): Promise<ScannedCleanupTargets> {
  const scannedRoots = await resolveUniqueRoots(cfg, store);
  const referencedKeys = collectAllReferencedMediaKeys(store);
  const encryptedFiles: Array<{ path: string; size: number }> = [];
  const abortedUnreferencedFiles: Array<{ path: string; size: number }> = [];
  const stagingPaths: Array<{ path: string; size: number; isDir: boolean }> = [];
  const seenFilePaths = new Set<string>();
  const detectedByRoot = new Map<
    string,
    {
      encrypted_temp_bytes: number;
      encrypted_temp_files: number;
      aborted_unreferenced_bytes: number;
      aborted_unreferenced_files: number;
    }
  >();
  const getRootAcc = (root: string) => {
    let acc = detectedByRoot.get(root);
    if (!acc) {
      acc = {
        encrypted_temp_bytes: 0,
        encrypted_temp_files: 0,
        aborted_unreferenced_bytes: 0,
        aborted_unreferenced_files: 0,
      };
      detectedByRoot.set(root, acc);
    }
    return acc;
  };

  for (const root of scannedRoots) {
    const rootAcc = getRootAcc(root);
    const accountDirs = await findAccountDirsInRoot(root);
    for (const accountDir of accountDirs) {
      const accountDirName = path.basename(accountDir);
      for (const bucketName of BUCKET_NAMES) {
        const bucketDir = path.join(accountDir, bucketName);
        let subEntries: fs.Dirent[];
        try {
          subEntries = await fs.promises.readdir(bucketDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subEntries) {
          const fullSub = path.join(bucketDir, sub.name);
          if (sub.isFile() && ENCRYPTED_OR_TEMP_FILE_RE.test(sub.name)) {
            try {
              const st = await fs.promises.stat(fullSub);
              if (!seenFilePaths.has(fullSub)) {
                seenFilePaths.add(fullSub);
                encryptedFiles.push({ path: fullSub, size: st.size });
                rootAcc.encrypted_temp_bytes += st.size;
                rootAcc.encrypted_temp_files += 1;
              }
            } catch {
              // ignore
            }
            continue;
          }
          if (!sub.isDirectory() || sub.name === "media") continue;
          // Unreferenced media is listed for review only. An absent DB path or an empty `.xb`
          // cannot prove that migration media has been imported, so these files are never deleted.
          const collectUnreferencedMigrationFiles = bucketName === "MigrationFiles";

          const encLocal: Array<{ path: string; size: number }> = [];
          const protectedMigrationLocal: Array<{ path: string; size: number }> = [];
          await scanSubtreeTargets({
            dirPath: fullSub,
            accountDirName,
            bucketName,
            relFromBucket: sub.name,
            collectUnreferencedMigrationFiles,
            referencedKeys,
            encryptedOut: encLocal,
            abortedOut: protectedMigrationLocal,
          });

          for (const item of encLocal) {
            if (!seenFilePaths.has(item.path)) {
              seenFilePaths.add(item.path);
              encryptedFiles.push(item);
              rootAcc.encrypted_temp_bytes += item.size;
              rootAcc.encrypted_temp_files += 1;
            }
          }
          for (const item of protectedMigrationLocal) {
            if (!seenFilePaths.has(item.path)) {
              seenFilePaths.add(item.path);
              abortedUnreferencedFiles.push(item);
              rootAcc.aborted_unreferenced_bytes += item.size;
              rootAcc.aborted_unreferenced_files += 1;
            }
          }
        }
      }
    }
  }

  // Check dataDir update staging and media_cache/*.tmp.*
  if (cfg.dataDir) {
    for (const dirName of ["app_update.staging", "app_update.tmp", "app_update.old"]) {
      const full = path.join(cfg.dataDir, dirName);
      try {
        const st = await fs.promises.stat(full);
        if (st.isDirectory()) {
          const sz = await sumDirectoryBytes(full);
          stagingPaths.push({ path: full, size: sz, isDir: true });
        }
      } catch {
        // ignore
      }
    }
  }
  if (cfg.mediaCacheDir) {
    try {
      const entries = await fs.promises.readdir(cfg.mediaCacheDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.includes(".tmp.")) {
          const full = path.join(cfg.mediaCacheDir, entry.name);
          const st = await fs.promises.stat(full);
          stagingPaths.push({ path: full, size: st.size, isDir: false });
        }
      }
    } catch {
      // ignore
    }
  }

  const detectedDirs: StorageDetectedDir[] = [];
  for (const [rootPath, acc] of detectedByRoot.entries()) {
    const totalBytes = acc.encrypted_temp_bytes + acc.aborted_unreferenced_bytes;
    if (totalBytes > 0) {
      detectedDirs.push({
        path: rootPath,
        encrypted_temp_bytes: acc.encrypted_temp_bytes,
        encrypted_temp_files: acc.encrypted_temp_files,
        aborted_unreferenced_bytes: acc.aborted_unreferenced_bytes,
        aborted_unreferenced_files: acc.aborted_unreferenced_files,
        total_bytes: totalBytes,
      });
    }
  }
  detectedDirs.sort((a, b) => b.total_bytes - a.total_bytes);

  return {
    encryptedFiles,
    abortedUnreferencedFiles,
    stagingPaths,
    scannedRoots,
    detectedDirs,
  };
}

export async function inspectStorageTempCache(params: {
  cfg: AppConfig;
  store: SqliteStore;
  mediaServer?: MediaServer;
  force?: boolean;
  forceRefresh?: boolean;
}): Promise<StorageTempCacheReport> {
  const { cfg, store, mediaServer } = params;
  const bypassCache = Boolean(params.force || params.forceRefresh);
  const cacheKey = buildTempCacheKey(cfg, store);

  if (!bypassCache) {
    const cached = tempCacheReportCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.report;
    }
    const pending = tempCacheInFlight.get(cacheKey);
    if (pending) {
      return pending;
    }
  }

  const task = (async (): Promise<StorageTempCacheReport> => {
    const targets = await scanAllCleanupTargets(cfg, store);
    const disk = await readDiskSpace([
      ...(cfg.localMediaDir ? [cfg.localMediaDir] : []),
      ...targets.scannedRoots,
      cfg.dataDir,
    ]);

    const encryptedTempBytes = targets.encryptedFiles.reduce((acc, f) => acc + f.size, 0);
    const abortedUnreferencedBytes = targets.abortedUnreferencedFiles.reduce(
      (acc, f) => acc + f.size,
      0
    );
    const updateStagingBytes = targets.stagingPaths.reduce((acc, f) => acc + f.size, 0);
    const mediaCacheBytes = mediaServer?.getCacheBytes() ?? 0;
    // Only app-owned staging files are automatically reclaimable. Files in the protocol share,
    // including encrypted chunks and media without a current DB reference, may be pending import.
    const reclaimableBytes = updateStagingBytes;
    const diskLowSpace =
      disk.totalBytes > 0 &&
      (disk.freeBytes < LOW_DISK_FREE_BYTES ||
        disk.freeBytes / disk.totalBytes < LOW_DISK_FREE_RATIO);

    const report: StorageTempCacheReport = {
      disk_free_bytes: disk.freeBytes,
      disk_total_bytes: disk.totalBytes,
      disk_low_space: diskLowSpace,
      encrypted_temp_bytes: encryptedTempBytes,
      encrypted_temp_files: targets.encryptedFiles.length,
      aborted_unreferenced_bytes: abortedUnreferencedBytes,
      aborted_unreferenced_files: targets.abortedUnreferencedFiles.length,
      update_staging_bytes: updateStagingBytes,
      media_cache_bytes: mediaCacheBytes,
      reclaimable_bytes: reclaimableBytes,
      scanned_roots: targets.scannedRoots,
      detected_dirs: targets.detectedDirs,
    };
    tempCacheReportCache.set(cacheKey, {
      report,
      expiresAt: Date.now() + TEMP_CACHE_TTL_MS,
    });
    return report;
  })().finally(() => {
    if (tempCacheInFlight.get(cacheKey) === task) {
      tempCacheInFlight.delete(cacheKey);
    }
  });

  if (!bypassCache) {
    tempCacheInFlight.set(cacheKey, task);
  }
  return task;
}

export async function executeDeepTempCacheCleanup(params: {
  cfg: AppConfig;
  store: SqliteStore;
  mediaServer?: MediaServer;
  includeMediaCache?: boolean;
}): Promise<DeepTempCacheCleanupResult> {
  const { cfg, store, mediaServer } = params;

  const targets = await scanAllCleanupTargets(cfg, store);
  const diskCandidates = [
    ...(cfg.localMediaDir ? [cfg.localMediaDir] : []),
    ...targets.scannedRoots,
    cfg.dataDir,
  ];
  const diskBefore = await readDiskSpace(diskCandidates);

  let deletedFiles = 0;
  let unlinkedBytes = 0;
  let readonlyBlocked = false;

  for (const item of targets.stagingPaths) {
    try {
      if (item.isDir) {
        const entries = await fs.promises.readdir(item.path);
        for (const name of entries) {
          await fs.promises.rm(path.join(item.path, name), { recursive: true, force: true });
        }
        deletedFiles += entries.length;
        unlinkedBytes += item.size;
      } else {
        await fs.promises.unlink(item.path);
        deletedFiles += 1;
        unlinkedBytes += item.size;
      }
    } catch (err) {
      if (isReadOnlyOrPermError(err)) readonlyBlocked = true;
    }
  }

  if (params.includeMediaCache && mediaServer) {
    const clearedCacheBytes = await mediaServer.clearCache();
    if (clearedCacheBytes > 0) {
      unlinkedBytes += clearedCacheBytes;
      deletedFiles += 1;
    }
  }

  invalidateStorageTempCache(cfg, store);
  const afterReport = await inspectStorageTempCache({
    cfg,
    store,
    mediaServer,
    forceRefresh: true,
  });
  const actualDiskFreedBytes = Math.max(
    0,
    afterReport.disk_free_bytes - diskBefore.freeBytes
  );

  appLogStore.info(
    "backup",
    `执行应用暂存清理：移除 ${deletedFiles} 项（实测磁盘新增可用 ${actualDiskFreedBytes} B）；协议共享目录中的迁移数据均予保留`
  );

  return {
    ...afterReport,
    deleted_files: deletedFiles,
    unlinked_bytes: unlinkedBytes,
    actual_disk_freed_bytes: actualDiskFreedBytes,
    protocol_restarted: false,
    readonly_blocked: readonlyBlocked,
  };
}
