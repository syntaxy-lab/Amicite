import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import { appLogStore } from "../logger.js";
import type { MediaServer } from "../media/mediaServer.js";
import { inspectSharedXbSyncState } from "./localXbFastSync.js";

const ENCRYPTED_OR_TEMP_FILE_RE =
  /^(?:Backup\.db(?:-(?:shm|wal|journal))?|BAK_\d+(?:_.*)?|.*\.(?:tmp|temp|part|enc_tmp))$/i;
const BUCKET_NAMES = ["MigrationFiles", "BackupFiles"] as const;
const LOW_DISK_FREE_BYTES = 12 * 1024 * 1024 * 1024;
const LOW_DISK_FREE_RATIO = 0.06;
const LOW_DISK_CACHE_WARN_BYTES = 64 * 1024 * 1024;
const TEMP_CACHE_TTL_MS = 180_000;

export interface StorageDetectedDir {
  path: string;
  encrypted_temp_bytes: number;
  encrypted_temp_files: number;
  aborted_unreferenced_bytes: number;
  aborted_unreferenced_files: number;
  total_bytes: number;
  has_unsynced_xb?: boolean;
}

export interface StorageTempCacheReport {
  disk_free_bytes: number;
  disk_total_bytes: number;
  disk_low_space: boolean;
  active_upload?: boolean;
  has_unsynced_xb?: boolean;
  cleanable_unreferenced_bytes?: number;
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

function buildTempCacheBaseKey(cfg: AppConfig, store: SqliteStore): string {
  return [
    cfg.dataDir ? path.resolve(cfg.dataDir) : "",
    cfg.localMediaDir ? path.resolve(cfg.localMediaDir) : "",
    cfg.mediaCacheDir ? path.resolve(cfg.mediaCacheDir) : "",
    store.metaDbPath ? path.resolve(store.metaDbPath) : "",
  ].join("|");
}

function buildTempCacheKey(
  cfg: AppConfig,
  store: SqliteStore,
  activeUploadSet: Set<string>
): string {
  const base = buildTempCacheBaseKey(cfg, store);
  if (activeUploadSet.size === 0) return base;
  return `${base}|active:${[...activeUploadSet].sort().join(",")}`;
}

export function invalidateStorageTempCache(cfg?: AppConfig, store?: SqliteStore): void {
  if (cfg && store) {
    const baseKey = buildTempCacheBaseKey(cfg, store);
    for (const key of tempCacheReportCache.keys()) {
      if (key === baseKey || key.startsWith(`${baseKey}|`)) {
        tempCacheReportCache.delete(key);
      }
    }
    for (const key of tempCacheInFlight.keys()) {
      if (key === baseKey || key.startsWith(`${baseKey}|`)) {
        tempCacheInFlight.delete(key);
      }
    }
    return;
  }
  tempCacheReportCache.clear();
  tempCacheInFlight.clear();
}

async function yieldToEventLoop(): Promise<void> {
  if (typeof setImmediate === "function") {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const STAT_BATCH_SIZE = 64;
const UNLINK_BATCH_SIZE = 32;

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

async function collectAllReferencedMediaKeysAsync(store: SqliteStore): Promise<Set<string>> {
  const keys = new Set<string>();
  for (const u of store.listUsers()) {
    const db = store.findAccountDb(u.wxid);
    if (!db) continue;
    for (const chunk of db.iterateReferencedMediaUrlChunks(10_000)) {
      for (const url of chunk) {
        if (!url.includes("MigrationFiles") && !url.includes("%")) continue;
        for (const k of normalizeMediaSuffixKeys(url)) {
          keys.add(k);
        }
      }
      await yieldToEventLoop();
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
  encryptedFiles: Array<{ root: string; path: string; size: number }>;
  abortedUnreferencedFiles: Array<{ root: string; path: string; size: number; safeToClean: boolean }>;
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

interface MigrationCandidate {
  path: string;
  size: number;
  keys: [string, string, string];
}

async function scanSubtreeTargets(params: {
  dirPath: string;
  accountDirName: string;
  bucketName: "MigrationFiles" | "BackupFiles";
  relFromBucket: string;
  collectUnreferencedMigrationFiles: boolean;
  encryptedOut: Array<{ path: string; size: number }>;
  migrationCandidatesOut: MigrationCandidate[];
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

  const dirEntries: Array<{ full: string; nextRel: string }> = [];
  const fileEntries: Array<{ name: string; full: string; nextRel: string }> = [];

  for (const entry of entries) {
    const full = path.join(params.dirPath, entry.name);
    const nextRel = params.relFromBucket
      ? `${params.relFromBucket}/${entry.name}`
      : entry.name;

    if (entry.isDirectory()) {
      if (!params.collectUnreferencedMigrationFiles && entry.name === "media") {
        continue;
      }
      dirEntries.push({ full, nextRel });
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
    if (!params.collectUnreferencedMigrationFiles && !ENCRYPTED_OR_TEMP_FILE_RE.test(entry.name)) {
      continue;
    }
    fileEntries.push({ name: entry.name, full, nextRel });
  }

  for (let i = 0; i < fileEntries.length; i += STAT_BATCH_SIZE) {
    const batch = fileEntries.slice(i, i + STAT_BATCH_SIZE);
    const stats = await Promise.all(
      batch.map(async (f) => {
        try {
          return (await fs.promises.stat(f.full)).size;
        } catch {
          return -1;
        }
      })
    );
    for (let j = 0; j < batch.length; j += 1) {
      const size = stats[j] ?? -1;
      if (size < 0) continue;
      const item = batch[j]!;
      if (ENCRYPTED_OR_TEMP_FILE_RE.test(item.name)) {
        params.encryptedOut.push({ path: item.full, size });
      } else if (params.collectUnreferencedMigrationFiles && params.bucketName === "MigrationFiles") {
        const bucketRel = `${params.bucketName}/${item.nextRel}`;
        const accountRel = `${params.accountDirName}/${bucketRel}`;
        const fullWeChatRel = `WeChatFiles/${accountRel}`;
        params.migrationCandidatesOut.push({
          path: item.full,
          size,
          keys: [bucketRel, accountRel, fullWeChatRel],
        });
      }
    }
    counter.walked += batch.length;
    if (counter.walked % 2000 < STAT_BATCH_SIZE) {
      await yieldToEventLoop();
    }
  }

  for (let i = 0; i < dirEntries.length; i += 8) {
    const subBatch = dirEntries.slice(i, i + 8);
    await Promise.all(
      subBatch.map((d) =>
        scanSubtreeTargets({
          ...params,
          dirPath: d.full,
          relFromBucket: d.nextRel,
          depth: depth + 1,
          counter,
        })
      )
    );
  }
}

function resolveAccountCanonicalWxid(store: SqliteStore, accountDirName: string): string {
  const resolved = store.resolveCanonicalWxid(accountDirName);
  if (resolved !== accountDirName || store.getUser(resolved)) {
    return resolved;
  }
  return store.findCanonicalByAlias(accountDirName)?.wxid || resolved;
}

function isAccountDirActiveUpload(
  store: SqliteStore,
  accountDirName: string,
  activeUploadSet: Set<string>
): boolean {
  if (activeUploadSet.size === 0) return false;
  if (activeUploadSet.has(accountDirName)) return true;
  const resolved = resolveAccountCanonicalWxid(store, accountDirName);
  return Boolean(resolved && activeUploadSet.has(resolved));
}

async function scanAllCleanupTargets(
  cfg: AppConfig,
  store: SqliteStore,
  activeUploadSet: Set<string>,
  opts?: { includeUnreferencedCandidates?: boolean }
): Promise<ScannedCleanupTargets> {
  const includeUnreferencedCandidates = opts?.includeUnreferencedCandidates !== false;
  const scannedRoots = await resolveUniqueRoots(cfg, store);
  const encryptedFiles: Array<{ root: string; path: string; size: number }> = [];
  const abortedUnreferencedFiles: Array<{
    root: string;
    path: string;
    size: number;
    safeToClean: boolean;
  }> = [];
  const stagingPaths: Array<{ path: string; size: number; isDir: boolean }> = [];
  const seenFilePaths = new Set<string>();
  const pendingMigrationCandidates: Array<{
    root: string;
    item: MigrationCandidate;
    safeToClean: boolean;
  }> = [];
  const detectedByRoot = new Map<
    string,
    {
      encrypted_temp_bytes: number;
      encrypted_temp_files: number;
      aborted_unreferenced_bytes: number;
      aborted_unreferenced_files: number;
      has_unsynced_xb: boolean;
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
        has_unsynced_xb: false,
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
      // 正在上传/接收/解密/导入或 .xb 尚未合并入库的账号目录属于活跃迁移数据，不视为无用缓存或残留文件
      if (isAccountDirActiveUpload(store, accountDirName, activeUploadSet)) {
        continue;
      }
      const canonicalWxid = resolveAccountCanonicalWxid(store, accountDirName);
      const accountDb = store.findAccountDb(canonicalWxid);
      if (accountDb?.getMetaString("xb_fast_in_progress") === "1") {
        rootAcc.has_unsynced_xb = true;
        continue;
      }
      const xbState = inspectSharedXbSyncState({
        store,
        localMediaDir: root,
        wxid: canonicalWxid,
        useCache: false,
      });
      if (xbState.hasUnsyncedChanges) {
        rootAcc.has_unsynced_xb = true;
        continue;
      }
      const unreferencedSafeToClean =
        (accountDb?.getSummary().messages_count ?? 0) > 0 || !xbState.hasRows;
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
                encryptedFiles.push({ root, path: fullSub, size: st.size });
                rootAcc.encrypted_temp_bytes += st.size;
                rootAcc.encrypted_temp_files += 1;
              }
            } catch {
              // ignore
            }
            continue;
          }
          if (!sub.isDirectory() || sub.name === "media") continue;
          // Unreferenced media is listed for review or opt-in cleanup only.
          const collectUnreferencedMigrationFiles =
            includeUnreferencedCandidates && bucketName === "MigrationFiles";

          const encLocal: Array<{ path: string; size: number }> = [];
          const migrationCandidatesLocal: MigrationCandidate[] = [];
          await scanSubtreeTargets({
            dirPath: fullSub,
            accountDirName,
            bucketName,
            relFromBucket: sub.name,
            collectUnreferencedMigrationFiles,
            encryptedOut: encLocal,
            migrationCandidatesOut: migrationCandidatesLocal,
          });

          for (const item of encLocal) {
            if (!seenFilePaths.has(item.path)) {
              seenFilePaths.add(item.path);
              encryptedFiles.push({ root, ...item });
              rootAcc.encrypted_temp_bytes += item.size;
              rootAcc.encrypted_temp_files += 1;
            }
          }
          for (const item of migrationCandidatesLocal) {
            pendingMigrationCandidates.push({
              root,
              item,
              safeToClean: unreferencedSafeToClean,
            });
          }
        }
      }
    }
  }

  if (pendingMigrationCandidates.length > 0) {
    const referencedKeys = await collectAllReferencedMediaKeysAsync(store);
    for (let i = 0; i < pendingMigrationCandidates.length; i += 1) {
      const { root, item, safeToClean } = pendingMigrationCandidates[i]!;
      if (i > 0 && i % 5000 === 0) {
        await yieldToEventLoop();
      }
      if (seenFilePaths.has(item.path)) continue;
      if (item.keys.some((k) => referencedKeys.has(k))) continue;
      seenFilePaths.add(item.path);
      abortedUnreferencedFiles.push({ root, path: item.path, size: item.size, safeToClean });
      const rootAcc = getRootAcc(root);
      rootAcc.aborted_unreferenced_bytes += item.size;
      rootAcc.aborted_unreferenced_files += 1;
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
    if (totalBytes > 0 || acc.has_unsynced_xb) {
      detectedDirs.push({
        path: rootPath,
        encrypted_temp_bytes: acc.encrypted_temp_bytes,
        encrypted_temp_files: acc.encrypted_temp_files,
        aborted_unreferenced_bytes: acc.aborted_unreferenced_bytes,
        aborted_unreferenced_files: acc.aborted_unreferenced_files,
        total_bytes: totalBytes,
        has_unsynced_xb: acc.has_unsynced_xb,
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
  activeUploadWxids?: Iterable<string>;
}): Promise<StorageTempCacheReport> {
  const { cfg, store, mediaServer } = params;
  const bypassCache = Boolean(params.force || params.forceRefresh);
  const activeUploadSet = new Set<string>();
  if (params.activeUploadWxids) {
    for (const id of params.activeUploadWxids) {
      const clean = id.trim();
      if (clean) activeUploadSet.add(clean);
    }
  }
  const cacheKey = buildTempCacheKey(cfg, store, activeUploadSet);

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
    const targets = await scanAllCleanupTargets(cfg, store, activeUploadSet);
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
    const cleanableUnreferencedBytes = targets.abortedUnreferencedFiles.reduce(
      (acc, f) => acc + (f.safeToClean ? f.size : 0),
      0
    );
    const hasUnsyncedXb = targets.detectedDirs.some((d) => Boolean(d.has_unsynced_xb));
    const updateStagingBytes = targets.stagingPaths.reduce((acc, f) => acc + f.size, 0);
    const mediaCacheBytes = mediaServer?.getCacheBytes() ?? 0;
    // 应用更新暂存与非活跃/已入库账号的协议加密传输分片 (BAK_* / Backup.db*) 均可安全一键清理。
    const reclaimableBytes = updateStagingBytes + encryptedTempBytes;
    // 只有当无用缓存/非活跃残留占用达到阈值时，低剩余空间才触发「存储空间告急」预警；
    // 正在上传中的数据或正常归档数据占满磁盘时，不误报缓存空间告急。
    const uselessCacheBytes =
      updateStagingBytes + mediaCacheBytes + encryptedTempBytes + abortedUnreferencedBytes;
    const rawDiskLowSpace =
      disk.totalBytes > 0 &&
      (disk.freeBytes < LOW_DISK_FREE_BYTES ||
        disk.freeBytes / disk.totalBytes < LOW_DISK_FREE_RATIO);
    const diskLowSpace = rawDiskLowSpace && uselessCacheBytes >= LOW_DISK_CACHE_WARN_BYTES;

    const report: StorageTempCacheReport = {
      disk_free_bytes: disk.freeBytes,
      disk_total_bytes: disk.totalBytes,
      disk_low_space: diskLowSpace,
      active_upload: activeUploadSet.size > 0,
      has_unsynced_xb: hasUnsyncedXb,
      cleanable_unreferenced_bytes: cleanableUnreferencedBytes,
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

async function pruneEmptyMigrationAncestors(dirPaths: Set<string>): Promise<void> {
  const sorted = [...dirPaths].sort((a, b) => b.length - a.length);
  for (const startDir of sorted) {
    let current = startDir;
    while (current) {
      const base = path.basename(current);
      if (
        base === "MigrationFiles" ||
        base === "BackupFiles" ||
        base === "WeChatFiles" ||
        current === path.dirname(current)
      ) {
        break;
      }
      try {
        const entries = await fs.promises.readdir(current);
        if (entries.length > 0) break;
        await fs.promises.rmdir(current);
        current = path.dirname(current);
      } catch {
        break;
      }
    }
  }
}

export async function executeDeepTempCacheCleanup(params: {
  cfg: AppConfig;
  store: SqliteStore;
  mediaServer?: MediaServer;
  includeMediaCache?: boolean;
  includeEncryptedTemp?: boolean;
  includeUnreferencedMigration?: boolean;
  activeUploadWxids?: Iterable<string>;
}): Promise<DeepTempCacheCleanupResult> {
  const { cfg, store, mediaServer } = params;
  const activeUploadSet = new Set<string>();
  if (params.activeUploadWxids) {
    for (const id of params.activeUploadWxids) {
      const clean = id.trim();
      if (clean) activeUploadSet.add(clean);
    }
  }

  const cacheKey = buildTempCacheKey(cfg, store, activeUploadSet);
  const cachedEntry = tempCacheReportCache.get(cacheKey);
  const prevReport = cachedEntry && Date.now() < cachedEntry.expiresAt ? cachedEntry.report : null;

  const targets = await scanAllCleanupTargets(cfg, store, activeUploadSet, {
    includeUnreferencedCandidates: Boolean(params.includeUnreferencedMigration),
  });
  const diskCandidates = [
    ...(cfg.localMediaDir ? [cfg.localMediaDir] : []),
    ...targets.scannedRoots,
    cfg.dataDir,
  ];
  const diskBefore = await readDiskSpace(diskCandidates);

  let deletedFiles = 0;
  let unlinkedBytes = 0;
  let readonlyBlocked = false;
  const touchedDirs = new Set<string>();
  const deletedEncByRoot = new Map<string, { bytes: number; count: number }>();
  const deletedUnrefByRoot = new Map<string, { bytes: number; count: number }>();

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

  const unlinkBatch = async (
    items: Array<{ root: string; path: string; size: number }>,
    byRoot: Map<string, { bytes: number; count: number }>
  ) => {
    for (let i = 0; i < items.length; i += UNLINK_BATCH_SIZE) {
      const batch = items.slice(i, i + UNLINK_BATCH_SIZE);
      await Promise.all(
        batch.map(async (item) => {
          try {
            await fs.promises.unlink(item.path);
            deletedFiles += 1;
            unlinkedBytes += item.size;
            touchedDirs.add(path.dirname(item.path));
            const acc = byRoot.get(item.root) ?? { bytes: 0, count: 0 };
            acc.bytes += item.size;
            acc.count += 1;
            byRoot.set(item.root, acc);
          } catch (err) {
            if (isReadOnlyOrPermError(err)) readonlyBlocked = true;
          }
        })
      );
    }
  };

  if (params.includeEncryptedTemp !== false) {
    await unlinkBatch(targets.encryptedFiles, deletedEncByRoot);
  }

  if (params.includeUnreferencedMigration) {
    const safeTargets = targets.abortedUnreferencedFiles.filter((f) => f.safeToClean);
    await unlinkBatch(safeTargets, deletedUnrefByRoot);
  }

  if (touchedDirs.size > 0) {
    await pruneEmptyMigrationAncestors(touchedDirs);
  }

  if (params.includeMediaCache && mediaServer) {
    const clearedCacheBytes = await mediaServer.clearCache();
    if (clearedCacheBytes > 0) {
      unlinkedBytes += clearedCacheBytes;
      deletedFiles += 1;
    }
  }

  invalidateStorageTempCache(cfg, store);

  let afterReport: StorageTempCacheReport;
  if (prevReport) {
    const diskAfter = await readDiskSpace(diskCandidates);
    const totalEncDeletedBytes = [...deletedEncByRoot.values()].reduce((a, b) => a + b.bytes, 0);
    const totalEncDeletedFiles = [...deletedEncByRoot.values()].reduce((a, b) => a + b.count, 0);
    const totalUnrefDeletedBytes = [...deletedUnrefByRoot.values()].reduce((a, b) => a + b.bytes, 0);
    const totalUnrefDeletedFiles = [...deletedUnrefByRoot.values()].reduce((a, b) => a + b.count, 0);

    const encryptedTempBytes = Math.max(0, prevReport.encrypted_temp_bytes - totalEncDeletedBytes);
    const encryptedTempFiles = Math.max(0, prevReport.encrypted_temp_files - totalEncDeletedFiles);
    const abortedUnreferencedBytes = Math.max(
      0,
      prevReport.aborted_unreferenced_bytes - totalUnrefDeletedBytes
    );
    const abortedUnreferencedFiles = Math.max(
      0,
      prevReport.aborted_unreferenced_files - totalUnrefDeletedFiles
    );
    const updateStagingBytes = 0;
    const mediaCacheBytes = mediaServer?.getCacheBytes() ?? 0;
    const reclaimableBytes = updateStagingBytes + encryptedTempBytes;
    const uselessCacheBytes =
      updateStagingBytes + mediaCacheBytes + encryptedTempBytes + abortedUnreferencedBytes;
    const rawDiskLowSpace =
      diskAfter.totalBytes > 0 &&
      (diskAfter.freeBytes < LOW_DISK_FREE_BYTES ||
        diskAfter.freeBytes / diskAfter.totalBytes < LOW_DISK_FREE_RATIO);

    const nextDetectedDirs: StorageDetectedDir[] = [];
    for (const dir of prevReport.detected_dirs) {
      const encDec = deletedEncByRoot.get(dir.path) ?? { bytes: 0, count: 0 };
      const unrefDec = deletedUnrefByRoot.get(dir.path) ?? { bytes: 0, count: 0 };
      const encBytes = Math.max(0, dir.encrypted_temp_bytes - encDec.bytes);
      const encCount = Math.max(0, dir.encrypted_temp_files - encDec.count);
      const unrefBytes = Math.max(0, dir.aborted_unreferenced_bytes - unrefDec.bytes);
      const unrefCount = Math.max(0, dir.aborted_unreferenced_files - unrefDec.count);
      const totalBytes = encBytes + unrefBytes;
      if (totalBytes > 0 || dir.has_unsynced_xb) {
        nextDetectedDirs.push({
          path: dir.path,
          encrypted_temp_bytes: encBytes,
          encrypted_temp_files: encCount,
          aborted_unreferenced_bytes: unrefBytes,
          aborted_unreferenced_files: unrefCount,
          total_bytes: totalBytes,
          has_unsynced_xb: dir.has_unsynced_xb,
        });
      }
    }
    nextDetectedDirs.sort((a, b) => b.total_bytes - a.total_bytes);

    const nextCleanableUnrefBytes = Math.max(
      0,
      (prevReport.cleanable_unreferenced_bytes ?? 0) - totalUnrefDeletedBytes
    );

    afterReport = {
      disk_free_bytes: diskAfter.freeBytes,
      disk_total_bytes: diskAfter.totalBytes,
      disk_low_space: rawDiskLowSpace && uselessCacheBytes >= LOW_DISK_CACHE_WARN_BYTES,
      active_upload: prevReport.active_upload,
      has_unsynced_xb: prevReport.has_unsynced_xb,
      cleanable_unreferenced_bytes: nextCleanableUnrefBytes,
      encrypted_temp_bytes: encryptedTempBytes,
      encrypted_temp_files: encryptedTempFiles,
      aborted_unreferenced_bytes: abortedUnreferencedBytes,
      aborted_unreferenced_files: abortedUnreferencedFiles,
      update_staging_bytes: updateStagingBytes,
      media_cache_bytes: mediaCacheBytes,
      reclaimable_bytes: reclaimableBytes,
      scanned_roots: prevReport.scanned_roots,
      detected_dirs: nextDetectedDirs,
    };
    tempCacheReportCache.set(cacheKey, {
      report: afterReport,
      expiresAt: Date.now() + TEMP_CACHE_TTL_MS,
    });
  } else {
    afterReport = await inspectStorageTempCache({
      cfg,
      store,
      mediaServer,
      forceRefresh: true,
      activeUploadWxids: activeUploadSet,
    });
  }

  const actualDiskFreedBytes = Math.max(
    0,
    afterReport.disk_free_bytes - diskBefore.freeBytes
  );

  appLogStore.info(
    "backup",
    `执行存储缓存清理：移除 ${deletedFiles} 项（约 ${unlinkedBytes} B，实测磁盘新增可用 ${actualDiskFreedBytes} B）`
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
