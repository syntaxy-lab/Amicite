import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../core/config.js";
import { appLogStore } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { MediaServer } from "../media/mediaServer.js";
import { inspectSharedXbSyncState, isXbFileSyncedToAccountDb } from "./localXbFastSync.js";
import {
  accountHasRecentXbActivity,
  collectWeChatAccountDirs,
  ENCRYPTED_TEMP_FILE_RE,
  TRANSFER_BUCKET_NAMES,
} from "./protocolTempCleanup.js";

const LOW_DISK_FREE_BYTES = 12 * 1024 * 1024 * 1024;
const LOW_DISK_FREE_RATIO = 0.06;
const LOW_DISK_CACHE_WARN_BYTES = 64 * 1024 * 1024;
// 全量扫描在 NAS 上可达数秒到十余秒，180s TTL 会让分钟级轮询每次都重扫并与备份抢 IO。
// 10 分钟 TTL + 过期后 stale-while-revalidate（先返回旧报告、后台刷新）。
export const TEMP_CACHE_TTL_MS = 600_000;
/** 备份开始前空间预检的保守拦截线：低于此剩余空间大概率在解密阶段耗尽。 */
export const BACKUP_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
/** SWR 后台刷新失败后旧报告的退避续命时长，避免扫完即重扫与备份抢 IO。 */
export const TEMP_CACHE_REFRESH_FAILURE_BACKOFF_MS = 60_000;

export interface StorageDetectedDir {
  path: string;
  encrypted_temp_bytes: number;
  encrypted_temp_files: number;
  aborted_unreferenced_bytes: number;
  aborted_unreferenced_files: number;
  total_bytes: number;
  has_unsynced_xb?: boolean;
}

export interface RedundantImportedDir {
  path: string;
  wxid: string;
  raw_wxid: string;
  kind: "imported_wxbackup" | "stale_default_media";
  logical_bytes: number;
  disk_freeable_bytes: number;
  file_count: number;
  has_xb: boolean;
  has_search_index: boolean;
  all_hardlinked: boolean;
}

export interface StorageTempCacheReport {
  disk_free_bytes: number;
  disk_total_bytes: number;
  disk_low_space: boolean;
  active_upload?: boolean;
  has_unsynced_xb?: boolean;
  cleanable_unreferenced_bytes?: number;
  redundant_imported_bytes?: number;
  redundant_disk_freeable_bytes?: number;
  redundant_imported_dirs?: RedundantImportedDir[];
  encrypted_temp_bytes: number;
  encrypted_temp_files: number;
  aborted_unreferenced_bytes: number;
  aborted_unreferenced_files: number;
  update_staging_bytes: number;
  media_cache_bytes: number;
  reclaimable_bytes: number;
  scanned_roots: string[];
  detected_dirs: StorageDetectedDir[];
  /** 首次全量扫描仍在后台进行，本报告为占位（数值未就绪，前端应稍后重拉） */
  scanning?: boolean;
}

const tempCacheReportCache = new Map<
  string,
  { report: StorageTempCacheReport; expiresAt: number }
>();
const tempCacheInFlight = new Map<string, Promise<StorageTempCacheReport>>();

/**
 * 扫描代际守卫：invalidate / force 刷新 / 清理写回都会递增代际，
 * 旧扫描完成时若代际已变，禁止把过期报告写回缓存（SWR 复活旧报告竞态）。
 */
export class TempCacheGenerationGuard {
  private globalGeneration = 0;
  private readonly generationByKey = new Map<string, number>();

  current(key: string): string {
    return `${this.globalGeneration}:${this.generationByKey.get(key) ?? 0}`;
  }

  bump(key: string): string {
    this.generationByKey.set(key, (this.generationByKey.get(key) ?? 0) + 1);
    return this.current(key);
  }

  bumpMatching(matches: (key: string) => boolean, knownKeys: Iterable<string>): void {
    const keys = new Set<string>([...knownKeys, ...this.generationByKey.keys()]);
    for (const key of keys) {
      if (matches(key)) this.bump(key);
    }
  }

  bumpAll(): void {
    this.globalGeneration += 1;
  }

  isCurrent(key: string, generation: string): boolean {
    return this.current(key) === generation;
  }
}

const tempCacheGenerations = new TempCacheGenerationGuard();

function writeTempCacheReport(cacheKey: string, report: StorageTempCacheReport): void {
  // 写回本身也递增代际：使此前启动、尚未完成的旧扫描全部失效，
  // 避免它们随后覆盖这份更新的报告（如清理后的 afterReport）。
  tempCacheGenerations.bump(cacheKey);
  tempCacheReportCache.set(cacheKey, {
    report,
    expiresAt: Date.now() + TEMP_CACHE_TTL_MS,
  });
}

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
  activeUploadSet: Set<string>,
  minEncryptedAgeMs = 0
): string {
  const base = buildTempCacheBaseKey(cfg, store);
  const parts = [base];
  if (activeUploadSet.size > 0) {
    parts.push(`active:${[...activeUploadSet].sort().join(",")}`);
  }
  if (minEncryptedAgeMs > 0) {
    parts.push(`age:${minEncryptedAgeMs}`);
  }
  return parts.join("|");
}

function findLatestSettledReportForBaseKey(
  baseKey: string
): StorageTempCacheReport | undefined {
  let best: { report: StorageTempCacheReport; expiresAt: number } | undefined;
  for (const [key, entry] of tempCacheReportCache.entries()) {
    if (key !== baseKey && !key.startsWith(`${baseKey}|`)) continue;
    if (entry.report.scanning) continue;
    if (!best || entry.expiresAt > best.expiresAt) {
      best = entry;
    }
  }
  return best?.report;
}

export function invalidateStorageTempCache(cfg?: AppConfig, store?: SqliteStore): void {
  if (cfg && store) {
    const baseKey = buildTempCacheBaseKey(cfg, store);
    const matches = (key: string) => key === baseKey || key.startsWith(`${baseKey}|`);
    // 先递增代际再删登记：正在跑的旧扫描完成时校验代际失败，不会复活旧报告。
    tempCacheGenerations.bumpMatching(matches, [
      ...tempCacheReportCache.keys(),
      ...tempCacheInFlight.keys(),
    ]);
    for (const key of tempCacheReportCache.keys()) {
      if (matches(key)) tempCacheReportCache.delete(key);
    }
    for (const key of tempCacheInFlight.keys()) {
      if (matches(key)) tempCacheInFlight.delete(key);
    }
    return;
  }
  tempCacheGenerations.bumpAll();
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

const STAT_BATCH_SIZE = 16;
const UNLINK_BATCH_SIZE = 32;

export interface DeepTempCacheCleanupResult extends StorageTempCacheReport {
  deleted_files: number;
  unlinked_bytes: number;
  actual_disk_freed_bytes: number;
  protocol_restarted: boolean;
  readonly_blocked: boolean;
  removed_redundant_dirs?: number;
  removed_redundant_logical_bytes?: number;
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

const accountReferencedMediaCache = new WeakMap<
  SqliteStore,
  Map<string, { sig: string; keys: string[] }>
>();

async function collectAllReferencedMediaKeysAsync(store: SqliteStore): Promise<Set<string>> {
  let perStore = accountReferencedMediaCache.get(store);
  if (!perStore) {
    perStore = new Map();
    accountReferencedMediaCache.set(store, perStore);
  }
  const keys = new Set<string>();
  const seenWxids = new Set<string>();
  for (const u of store.listUsers()) {
    seenWxids.add(u.wxid);
    const db = store.findAccountDb(u.wxid);
    if (!db) {
      perStore.delete(u.wxid);
      continue;
    }
    using _lease = store.leaseAccountDb(u.wxid, db);
    const summary = db.getSummary();
    const sig = `${summary.messages_count}:${summary.sessions_count}:${summary.last_time}:${db.getMaxMessageRowid()}`;
    const cached = perStore.get(u.wxid);
    if (cached && cached.sig === sig) {
      for (const k of cached.keys) {
        keys.add(k);
      }
      continue;
    }
    const accountKeys = new Set<string>();
    for (const chunk of db.iterateReferencedMediaUrlChunks(10_000)) {
      for (const url of chunk) {
        if (!url.includes("MigrationFiles") && !url.includes("%")) continue;
        for (const k of normalizeMediaSuffixKeys(url)) {
          accountKeys.add(k);
          keys.add(k);
        }
      }
      await yieldToEventLoop();
    }
    perStore.set(u.wxid, { sig, keys: [...accountKeys] });
  }
  for (const cachedWxid of perStore.keys()) {
    if (!seenWxids.has(cachedWxid)) {
      perStore.delete(cachedWxid);
    }
  }
  return keys;
}

const WXBACKUP_IMPORTED_SOURCES_KV = "wxbackup_imported_sources";

export interface ImportedWxBackupSourceRecord {
  source_dir: string;
  wxid: string;
  raw_wxid: string;
  xb_path: string;
  xb_stamp: string;
  media_mode: "copy";
  target_media_root: string;
  imported_at: number;
}

function readFileStatStampSync(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

function safeRealpathSync(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function loadImportedWxBackupSources(store: SqliteStore): ImportedWxBackupSourceRecord[] {
  const raw = store.getKV(WXBACKUP_IMPORTED_SOURCES_KV).trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ImportedWxBackupSourceRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as ImportedWxBackupSourceRecord).source_dir === "string" &&
        typeof (item as ImportedWxBackupSourceRecord).wxid === "string"
    );
  } catch {
    return [];
  }
}

function saveImportedWxBackupSources(
  store: SqliteStore,
  records: ImportedWxBackupSourceRecord[]
): void {
  store.setKV(WXBACKUP_IMPORTED_SOURCES_KV, JSON.stringify(records.slice(0, 50)));
}

/**
 * 记录已完成迁移的微备份原目录（仅 `copy` 模式写入；若改用 `reference` 模式则清除记录避免误删原地媒体）。
 */
export function recordImportedWxBackupSource(
  store: SqliteStore,
  params: {
    sourceDir: string;
    xbPath: string;
    wxid: string;
    rawWxid: string;
    mediaMode: "copy" | "reference";
    targetMediaRoot: string;
  }
): void {
  const realSourceDir = safeRealpathSync(params.sourceDir);
  const existing = loadImportedWxBackupSources(store).filter(
    (r) => safeRealpathSync(r.source_dir) !== realSourceDir
  );
  if (params.mediaMode !== "copy") {
    saveImportedWxBackupSources(store, existing);
    return;
  }
  const realTargetMedia = safeRealpathSync(
    path.join(params.targetMediaRoot, "WeChatFiles", params.rawWxid)
  );
  if (realSourceDir === realTargetMedia) {
    saveImportedWxBackupSources(store, existing);
    return;
  }
  const xbStamp = `${readFileStatStampSync(params.xbPath)}|${readFileStatStampSync(`${params.xbPath}-wal`)}`;
  existing.unshift({
    source_dir: realSourceDir,
    wxid: params.wxid,
    raw_wxid: params.rawWxid,
    xb_path: params.xbPath,
    xb_stamp: xbStamp,
    media_mode: "copy",
    target_media_root: safeRealpathSync(params.targetMediaRoot),
    imported_at: Date.now(),
  });
  saveImportedWxBackupSources(store, existing);
}

export function unrecordImportedWxBackupSource(store: SqliteStore, dirPath: string): void {
  const realDir = safeRealpathSync(dirPath);
  const existing = loadImportedWxBackupSources(store);
  const filtered = existing.filter((r) => safeRealpathSync(r.source_dir) !== realDir);
  if (filtered.length !== existing.length) {
    saveImportedWxBackupSources(store, filtered);
  }
}

function isProtocolUploadRoot(cfg: AppConfig, resolvedRoot: string): boolean {
  const cleanRoot = resolvedRoot.replace(/\\/g, "/").toLowerCase();
  if (
    cleanRoot === "/protocol-shares" ||
    cleanRoot.endsWith("/protocol-data/shares") ||
    cleanRoot.includes("/protocol-shares/")
  ) {
    return true;
  }
  if (cfg.localMediaDir?.trim()) {
    const realLocal = safeRealpathSync(cfg.localMediaDir);
    if (resolvedRoot === realLocal) {
      return true;
    }
  }
  return false;
}

async function resolveUniqueRoots(cfg: AppConfig, store: SqliteStore): Promise<string[]> {
  const rawCandidates = new Set<string>();
  if (cfg.dataDir) rawCandidates.add(cfg.dataDir);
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
      let key = st.dev || st.ino ? `${st.dev}:${st.ino}` : real;
      if (st.ino) {
        try {
          const fsSt = await fs.promises.statfs(real);
          if (fsSt.blocks > 0 && fsSt.bsize > 0) {
            key = `ino:${st.ino}:fs:${fsSt.blocks}:${fsSt.bsize}`;
          }
        } catch {
          // keep dev:ino fallback
        }
      }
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

const SKIP_DIRECT_ACCOUNT_DIRS = new Set([
  "WeChatFiles",
  "data",
  "accounts",
  "media_cache",
  "app_update",
  "app_update.staging",
  "app_update.tmp",
  "app_update.old",
  "deploy-backups",
  "protocol-data",
]);

async function directoryHasDirectXbFile(dirPath: string): Promise<string | null> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".xb")) {
      return path.join(dirPath, entry.name);
    }
  }
  return null;
}

async function findDirectXbAccountDirsInRoot(root: string): Promise<Array<{ dir: string; xbPath: string }>> {
  const out: Array<{ dir: string; xbPath: string }> = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    if (SKIP_DIRECT_ACCOUNT_DIRS.has(entry.name)) continue;
    const candidateDir = path.join(root, entry.name);
    const xbPath = await directoryHasDirectXbFile(candidateDir);
    if (xbPath) {
      out.push({ dir: candidateDir, xbPath });
    }
  }
  return out;
}

interface ScannedCleanupTargets {
  encryptedFiles: Array<{ root: string; path: string; size: number }>;
  abortedUnreferencedFiles: Array<{ root: string; path: string; size: number; safeToClean: boolean }>;
  stagingPaths: Array<{ path: string; size: number; isDir: boolean }>;
  redundantImportedDirs: RedundantImportedDir[];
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
  minEncryptedAgeMs?: number;
  nowMs?: number;
  depth?: number;
  counter?: { walked: number };
}): Promise<void> {
  const depth = params.depth ?? 0;
  if (depth > 5) return;
  const counter = params.counter ?? { walked: 0 };
  const minEncryptedAgeMs = Math.max(0, params.minEncryptedAgeMs ?? 0);
  const nowMs = params.nowMs ?? Date.now();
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
    if (!params.collectUnreferencedMigrationFiles && !ENCRYPTED_TEMP_FILE_RE.test(entry.name)) {
      continue;
    }
    fileEntries.push({ name: entry.name, full, nextRel });
  }

  for (let i = 0; i < fileEntries.length; i += STAT_BATCH_SIZE) {
    const batch = fileEntries.slice(i, i + STAT_BATCH_SIZE);
    const stats = await Promise.all(
      batch.map(async (f) => {
        try {
          return await fs.promises.stat(f.full);
        } catch {
          return null;
        }
      })
    );
    for (let j = 0; j < batch.length; j += 1) {
      const st = stats[j];
      if (!st) continue;
      const item = batch[j]!;
      if (ENCRYPTED_TEMP_FILE_RE.test(item.name)) {
        if (minEncryptedAgeMs > 0 && nowMs - st.mtimeMs < minEncryptedAgeMs) {
          continue;
        }
        params.encryptedOut.push({ path: item.full, size: st.size });
      } else if (params.collectUnreferencedMigrationFiles && params.bucketName === "MigrationFiles") {
        const bucketRel = `${params.bucketName}/${item.nextRel}`;
        const accountRel = `${params.accountDirName}/${bucketRel}`;
        const fullWeChatRel = `WeChatFiles/${accountRel}`;
        params.migrationCandidatesOut.push({
          path: item.full,
          size: st.size,
          keys: [bucketRel, accountRel, fullWeChatRel],
        });
      }
    }
    counter.walked += batch.length;
    if (counter.walked % 2000 < STAT_BATCH_SIZE) {
      await yieldToEventLoop();
    }
  }

  for (let i = 0; i < dirEntries.length; i += 2) {
    const subBatch = dirEntries.slice(i, i + 2);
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
  return store.resolveAccountIdentity(accountDirName);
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

function buildProtectedTargetAccountDirs(cfg: AppConfig, store: SqliteStore): {
  protectedRoots: Set<string>;
  liveAccountWeChatFilesDirs: Set<string>;
} {
  const protectedRoots = new Set<string>(["/"]);
  if (cfg.dataDir) protectedRoots.add(safeRealpathSync(cfg.dataDir));
  if (cfg.localMediaDir) protectedRoots.add(safeRealpathSync(cfg.localMediaDir));

  const liveAccountWeChatFilesDirs = new Set<string>();
  const users = store.listUsers();
  for (const dir of store.getAllConfiguredStorageDirs()) {
    protectedRoots.add(safeRealpathSync(dir));
  }
  for (const user of users) {
    const baseDir = store.getAccountStorageDir(user.wxid) || cfg.dataDir;
    if (!baseDir) continue;
    const realBase = safeRealpathSync(baseDir);
    protectedRoots.add(realBase);
    protectedRoots.add(safeRealpathSync(path.join(realBase, "WeChatFiles")));

    const candidateNames = new Set<string>([
      user.wxid,
      ...store.getRemoteAliasesForCanonical(user.wxid),
    ]);
    if (user.alias?.trim()) candidateNames.add(user.alias.trim());
    for (const name of candidateNames) {
      liveAccountWeChatFilesDirs.add(safeRealpathSync(path.join(realBase, "WeChatFiles", name)));
    }
  }
  return { protectedRoots, liveAccountWeChatFilesDirs };
}

function resolveUserTargetWeChatFilesDirs(
  cfg: AppConfig,
  store: SqliteStore,
  canonicalWxid: string,
  rawWxid: string
): string[] {
  const baseDir = store.getAccountStorageDir(canonicalWxid) || cfg.dataDir;
  if (!baseDir) return [];
  const names = new Set<string>([rawWxid, canonicalWxid, ...store.getRemoteAliasesForCanonical(canonicalWxid)]);
  const out: string[] = [];
  for (const name of names) {
    if (!name.trim()) continue;
    out.push(path.join(baseDir, "WeChatFiles", name));
  }
  return out;
}

function verifyXbCoverageAgainstDb(
  store: SqliteStore,
  xbPath: string,
  canonicalWxid: string,
  realSourceDir: string
): { synced: boolean; hasRows: boolean } {
  const accountDb = store.findAccountDb(canonicalWxid);
  if (!accountDb) return { synced: false, hasRows: true };
  if (accountDb.getMetaString("xb_fast_in_progress") === "1") {
    return { synced: false, hasRows: true };
  }

  const statStamp = `${readFileStatStampSync(xbPath)}|${readFileStatStampSync(`${xbPath}-wal`)}`;
  if (statStamp.startsWith("missing|")) {
    return { synced: false, hasRows: false };
  }

  // 1. 若有记录显式写入的 copy 迁移凭证且时间戳匹配，或符合 SSOT xb_fast_* 权威水位，直接认为 .xb 已完整导入
  const dirBase = path.basename(realSourceDir);
  const recorded = loadImportedWxBackupSources(store).find(
    (r) =>
      r.wxid === canonicalWxid &&
      r.media_mode === "copy" &&
      r.xb_stamp === statStamp &&
      (safeRealpathSync(r.source_dir) === realSourceDir ||
        (dirBase.length > 0 && path.basename(safeRealpathSync(r.source_dir)) === dirBase))
  );
  if (recorded) {
    return { synced: true, hasRows: accountDb.getSummary().messages_count > 0 };
  }
  const fastSynced = isXbFileSyncedToAccountDb({
    store,
    xbPath,
    canonicalWxid,
    useCache: true,
  });
  return { synced: fastSynced.synced, hasRows: fastSynced.hasRows };
}

async function targetHasMatchingFile(
  targetAccountDirs: string[],
  relFromAccount: string,
  expectedSize: number
): Promise<boolean> {
  for (const base of targetAccountDirs) {
    try {
      const st = await fs.promises.stat(path.join(base, relFromAccount));
      if (st.isFile() && st.size === expectedSize) {
        return true;
      }
    } catch {
      // try next target candidate
    }
  }
  return false;
}

async function isMediaRelReferenced(
  refKeys: Set<string>,
  rawWxid: string,
  canonicalWxid: string,
  relFromAccount: string
): Promise<boolean> {
  const cleanRel = relFromAccount.replace(/\\/g, "/").replace(/^\/+/, "");
  if (refKeys.has(cleanRel)) return true;
  if (rawWxid && (refKeys.has(`${rawWxid}/${cleanRel}`) || refKeys.has(`WeChatFiles/${rawWxid}/${cleanRel}`))) {
    return true;
  }
  if (
    canonicalWxid &&
    (refKeys.has(`${canonicalWxid}/${cleanRel}`) || refKeys.has(`WeChatFiles/${canonicalWxid}/${cleanRel}`))
  ) {
    return true;
  }
  return false;
}

async function evaluateRedundantSourceDir(params: {
  cfg: AppConfig;
  store: SqliteStore;
  dirPath: string;
  kind: "imported_wxbackup" | "stale_default_media";
  xbPath?: string | null;
  protectedRoots: Set<string>;
  liveAccountWeChatFilesDirs: Set<string>;
  getReferencedKeys?: () => Promise<Set<string>>;
}): Promise<{ status: "redundant"; item: RedundantImportedDir } | { status: "unsynced_xb"; wxid: string } | { status: "skip" }> {
  const realDir = safeRealpathSync(params.dirPath);
  if (params.protectedRoots.has(realDir) || params.liveAccountWeChatFilesDirs.has(realDir)) {
    return { status: "skip" };
  }
  for (const liveDir of params.liveAccountWeChatFilesDirs) {
    if (liveDir.startsWith(`${realDir}${path.sep}`)) {
      return { status: "skip" };
    }
  }

  let dirStat: fs.Stats;
  try {
    dirStat = await fs.promises.stat(realDir);
  } catch {
    return { status: "skip" };
  }
  if (!dirStat.isDirectory()) return { status: "skip" };

  const rawDirName = path.basename(realDir);
  const xbPath = params.xbPath ?? (await directoryHasDirectXbFile(realDir));
  const rawWxid = xbPath ? path.basename(xbPath, path.extname(xbPath)) : rawDirName;
  const canonicalWxid = resolveAccountCanonicalWxid(params.store, rawWxid);
  const accountDb = params.store.findAccountDb(canonicalWxid);
  if (!accountDb) {
    return xbPath ? { status: "unsynced_xb", wxid: canonicalWxid } : { status: "skip" };
  }

  // 若用户在最近一次迁移选择了 reference 原地引用，严禁标记原目录可删
  if (params.store.getKV(`wxbackup_media_mode:${canonicalWxid}`).trim() === "reference") {
    return { status: "skip" };
  }

  if (xbPath) {
    const xbCov = verifyXbCoverageAgainstDb(params.store, xbPath, canonicalWxid, realDir);
    if (!xbCov.synced) {
      return { status: "unsynced_xb", wxid: canonicalWxid };
    }
  } else if (accountDb.getSummary().messages_count <= 0) {
    return { status: "skip" };
  }

  const targetAccountDirs = resolveUserTargetWeChatFilesDirs(
    params.cfg,
    params.store,
    canonicalWxid,
    rawWxid
  );
  if (targetAccountDirs.length === 0) return { status: "skip" };

  let logicalBytes = 0;
  let diskFreeableBytes = 0;
  let fileCount = 0;
  let hasXb = Boolean(xbPath);
  let hasSearchIndex = false;
  let mediaFilesChecked = 0;
  let allHardlinked = true;

  const stack: Array<{ abs: string; rel: string; depth: number }> = [
    { abs: realDir, rel: "", depth: 0 },
  ];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.depth > 7) continue;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(cur.abs, { withFileTypes: true });
    } catch {
      continue;
    }

    const fileTasks: Array<{ full: string; rel: string; name: string }> = [];
    for (const entry of entries) {
      const full = path.join(cur.abs, entry.name);
      const rel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (cur.depth === 0 && entry.name === "search.index") {
          hasSearchIndex = true;
        }
        stack.push({ abs: full, rel, depth: cur.depth + 1 });
      } else if (entry.isFile()) {
        if (entry.name.toLowerCase().endsWith(".xb")) hasXb = true;
        fileTasks.push({ full, rel, name: entry.name });
      }
    }

    for (let i = 0; i < fileTasks.length; i += STAT_BATCH_SIZE) {
      const batch = fileTasks.slice(i, i + STAT_BATCH_SIZE);
      const stats = await Promise.all(
        batch.map(async (f) => {
          try {
            return await fs.promises.stat(f.full);
          } catch {
            return null;
          }
        })
      );
      const verifyTargetChecks: Array<{ rel: string; promise: Promise<boolean> }> = [];
      for (let j = 0; j < batch.length; j += 1) {
        const st = stats[j];
        if (!st) continue;
        const item = batch[j]!;
        fileCount += 1;
        logicalBytes += st.size;
        if (st.nlink <= 1) {
          diskFreeableBytes += st.size;
          allHardlinked = false;
        }
        const lower = item.name.toLowerCase();
        const isXbOrSidecar =
          lower.endsWith(".xb") || lower.endsWith(".xb-wal") || lower.endsWith(".xb-shm");
        const isInBucketMedia =
          /^(?:BackupFiles|MigrationFiles)\/[^/]+\/media\//.test(item.rel) &&
          !ENCRYPTED_TEMP_FILE_RE.test(item.name) &&
          !isXbOrSidecar;
        if (isInBucketMedia) {
          mediaFilesChecked += 1;
          verifyTargetChecks.push({
            rel: item.rel,
            promise: targetHasMatchingFile(targetAccountDirs, item.rel, st.size),
          });
        }
      }
      if (verifyTargetChecks.length > 0) {
        const results = await Promise.all(verifyTargetChecks.map((c) => c.promise));
        for (let k = 0; k < results.length; k += 1) {
          if (results[k]) continue;
          const missingRel = verifyTargetChecks[k]!.rel;
          // BackupFiles 与无 .xb 兜底副本严格要求目标文件完整存在；
          // 已完整导入 .xb 的原目录若仅残留未被任何数据库消息引用的 MigrationFiles 碎片，仍允许整体标记清理。
          if (!hasXb || !missingRel.startsWith("MigrationFiles/") || !params.getReferencedKeys) {
            return { status: "skip" };
          }
          const refKeys = await params.getReferencedKeys();
          if (await isMediaRelReferenced(refKeys, rawWxid, canonicalWxid, missingRel)) {
            return { status: "skip" };
          }
        }
      }
      if (fileCount % 512 < STAT_BATCH_SIZE) {
        await yieldToEventLoop();
      }
    }
  }

  if (fileCount === 0) return { status: "skip" };
  if (mediaFilesChecked === 0 && !hasXb && !hasSearchIndex) {
    return { status: "skip" };
  }

  return {
    status: "redundant",
    item: {
      path: realDir,
      wxid: canonicalWxid,
      raw_wxid: rawWxid,
      kind: params.kind,
      logical_bytes: logicalBytes,
      disk_freeable_bytes: diskFreeableBytes,
      file_count: fileCount,
      has_xb: hasXb,
      has_search_index: hasSearchIndex,
      all_hardlinked: mediaFilesChecked > 0 ? allHardlinked : false,
    },
  };
}

// 所有缓存键、强制刷新与清理共用一条扫描队列。失败也释放后续任务。
let scanQueue: Promise<void> | undefined;
function scanAllCleanupTargets(
  ...args: Parameters<typeof scanCleanupTargets>
): Promise<ScannedCleanupTargets> {
  const result = (scanQueue ?? Promise.resolve()).then(() => scanCleanupTargets(...args));
  const done = () => {
    if (scanQueue === tail) scanQueue = undefined;
  };
  const tail = result.then(done, done);
  scanQueue = tail;
  return result;
}

async function scanCleanupTargets(
  cfg: AppConfig,
  store: SqliteStore,
  activeUploadSet: Set<string>,
  opts?: {
    includeUnreferencedCandidates?: boolean;
    activeWxBackupImportWxids?: Set<string>;
    minEncryptedAgeMs?: number;
    nowMs?: number;
  }
): Promise<ScannedCleanupTargets> {
  const includeUnreferencedCandidates = opts?.includeUnreferencedCandidates !== false;
  const minEncryptedAgeMs = Math.max(0, opts?.minEncryptedAgeMs ?? 0);
  const nowMs = opts?.nowMs ?? Date.now();
  const scannedRoots = await resolveUniqueRoots(cfg, store);
  const { protectedRoots, liveAccountWeChatFilesDirs } = buildProtectedTargetAccountDirs(cfg, store);
  const encryptedFiles: Array<{ root: string; path: string; size: number }> = [];
  const abortedUnreferencedFiles: Array<{
    root: string;
    path: string;
    size: number;
    safeToClean: boolean;
  }> = [];
  const stagingPaths: Array<{ path: string; size: number; isDir: boolean }> = [];
  const redundantImportedDirs: RedundantImportedDir[] = [];
  const seenRedundantPaths = new Set<string>();
  const seenFilePaths = new Set<string>();
  const pendingMigrationCandidates: Array<{
    root: string;
    item: MigrationCandidate;
    safeToClean: boolean;
  }> = [];
  let cachedRefKeysPromise: Promise<Set<string>> | null = null;
  const getReferencedKeys = () => {
    if (!cachedRefKeysPromise) {
      cachedRefKeysPromise = collectAllReferencedMediaKeysAsync(store);
    }
    return cachedRefKeysPromise;
  };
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
    const isProtocolRoot = isProtocolUploadRoot(cfg, root);
    // 只要任一账号处于协议接收或解密写库保护期，严格跳过协议共享卷内所有 .xb 打开操作，
    // 杜绝 SQLite WAL 读事务快照锁与 WxBackup 解密写库争用引发 backup_status=223（数据库出错）。
    if (isProtocolRoot && activeUploadSet.size > 0) {
      continue;
    }
    const directXbDirs = await findDirectXbAccountDirsInRoot(root);
    for (const direct of directXbDirs) {
      const directReal = safeRealpathSync(direct.dir);
      const rawDirName = path.basename(directReal);
      const canonicalWxid = resolveAccountCanonicalWxid(store, path.basename(direct.xbPath, ".xb"));
      if (isProtocolRoot && isAccountDirActiveUpload(store, rawDirName, activeUploadSet)) {
        continue;
      }
      if (opts?.activeWxBackupImportWxids?.has(canonicalWxid)) {
        continue;
      }
      const evalRes = await evaluateRedundantSourceDir({
        cfg,
        store,
        dirPath: directReal,
        kind: "imported_wxbackup",
        xbPath: direct.xbPath,
        protectedRoots,
        liveAccountWeChatFilesDirs,
        getReferencedKeys,
      });
      if (evalRes.status === "unsynced_xb") {
        rootAcc.has_unsynced_xb = true;
      } else if (evalRes.status === "redundant" && !seenRedundantPaths.has(evalRes.item.path)) {
        seenRedundantPaths.add(evalRes.item.path);
        redundantImportedDirs.push(evalRes.item);
      }
    }

    const accountDirs = await collectWeChatAccountDirs(root);
    for (const accountDir of accountDirs) {
      const accountDirName = path.basename(accountDir);
      const canonicalWxid = resolveAccountCanonicalWxid(store, accountDirName);
      const realAccountDir = safeRealpathSync(accountDir);
      const isActiveUpload = isAccountDirActiveUpload(store, accountDirName, activeUploadSet);

      if (
        !liveAccountWeChatFilesDirs.has(realAccountDir) &&
        !(isProtocolRoot && isActiveUpload) &&
        !opts?.activeWxBackupImportWxids?.has(canonicalWxid) &&
        !seenRedundantPaths.has(realAccountDir)
      ) {
        const directXb = await directoryHasDirectXbFile(realAccountDir);
        const evalRes = await evaluateRedundantSourceDir({
          cfg,
          store,
          dirPath: realAccountDir,
          kind: directXb ? "imported_wxbackup" : "stale_default_media",
          xbPath: directXb,
          protectedRoots,
          liveAccountWeChatFilesDirs,
          getReferencedKeys,
        });
        if (evalRes.status === "redundant") {
          seenRedundantPaths.add(evalRes.item.path);
          redundantImportedDirs.push(evalRes.item);
        }
      }

      // 正在上传/接收/解密/导入或 .xb 尚未合并入库的账号目录属于活跃迁移数据，不视为无用缓存或残留文件
      if (isActiveUpload || opts?.activeWxBackupImportWxids?.has(canonicalWxid)) {
        continue;
      }
      const accountDb = store.findAccountDb(canonicalWxid);
      if (accountDb?.getMetaString("xb_fast_in_progress") === "1") {
        rootAcc.has_unsynced_xb = true;
        continue;
      }
      const xbState = inspectSharedXbSyncState({
        store,
        localMediaDir: root,
        wxid: canonicalWxid,
        useCache: true,
      });
      if (xbState.hasUnsyncedChanges) {
        const coveredByImport =
          Boolean(xbState.xbPath) &&
          verifyXbCoverageAgainstDb(
            store,
            xbState.xbPath!,
            canonicalWxid,
            safeRealpathSync(path.dirname(xbState.xbPath!))
          ).synced;
        if (!coveredByImport) {
          rootAcc.has_unsynced_xb = true;
          continue;
        }
      }
      if (
        minEncryptedAgeMs > 0 &&
        (await accountHasRecentXbActivity(accountDir, minEncryptedAgeMs, nowMs))
      ) {
        continue;
      }
      const unreferencedSafeToClean =
        (store.findAccountDb(canonicalWxid)?.getSummary().messages_count ?? 0) > 0 || !xbState.hasRows;
      for (const bucketName of TRANSFER_BUCKET_NAMES) {
        const bucketDir = path.join(accountDir, bucketName);
        let subEntries: fs.Dirent[];
        try {
          subEntries = await fs.promises.readdir(bucketDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subEntries) {
          const fullSub = path.join(bucketDir, sub.name);
          if (sub.isFile() && ENCRYPTED_TEMP_FILE_RE.test(sub.name)) {
            try {
              const st = await fs.promises.stat(fullSub);
              if (minEncryptedAgeMs > 0 && nowMs - st.mtimeMs < minEncryptedAgeMs) {
                continue;
              }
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
            minEncryptedAgeMs,
            nowMs,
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
    const referencedKeys = await getReferencedKeys();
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

  // 补充扫描用户历史上通过 wxbackup_import 选择过的自定义外部目录
  for (const rec of loadImportedWxBackupSources(store)) {
    const recReal = safeRealpathSync(rec.source_dir);
    if (seenRedundantPaths.has(recReal)) continue;
    if (opts?.activeWxBackupImportWxids?.has(rec.wxid)) continue;
    const isUnderProtocol = scannedRoots.some(
      (r) =>
        isProtocolUploadRoot(cfg, r) &&
        (recReal === r || recReal.startsWith(`${r}${path.sep}`))
    );
    if (isUnderProtocol && activeUploadSet.size > 0) {
      continue;
    }
    const evalRes = await evaluateRedundantSourceDir({
      cfg,
      store,
      dirPath: recReal,
      kind: "imported_wxbackup",
      xbPath: rec.xb_path,
      protectedRoots,
      liveAccountWeChatFilesDirs,
      getReferencedKeys,
    });
    if (evalRes.status === "redundant" && !seenRedundantPaths.has(evalRes.item.path)) {
      seenRedundantPaths.add(evalRes.item.path);
      redundantImportedDirs.push(evalRes.item);
    }
  }
  redundantImportedDirs.sort((a, b) => b.logical_bytes - a.logical_bytes);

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
    redundantImportedDirs,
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
  activeWxBackupImportWxids?: Iterable<string>;
  minEncryptedAgeMs?: number;
  nowMs?: number;
  /** 无缓存报告时不阻塞等待全量扫描：后台扫描并立即返回 scanning 占位报告 */
  backgroundFirstScan?: boolean;
}): Promise<StorageTempCacheReport> {
  const { cfg, store, mediaServer } = params;
  const minEncryptedAgeMs = Math.max(0, params.minEncryptedAgeMs ?? 0);
  const bypassCache = Boolean(params.force || params.forceRefresh);
  const activeUploadSet = new Set<string>();
  if (params.activeUploadWxids) {
    for (const id of params.activeUploadWxids) {
      const clean = id.trim();
      if (clean) activeUploadSet.add(clean);
    }
  }
  const activeImportSet = new Set<string>();
  if (params.activeWxBackupImportWxids) {
    for (const id of params.activeWxBackupImportWxids) {
      const clean = id.trim();
      if (clean) activeImportSet.add(clean);
    }
  }
  const baseKey = buildTempCacheBaseKey(cfg, store);
  const cacheKey = buildTempCacheKey(cfg, store, activeUploadSet, minEncryptedAgeMs);

  const scanningReport = (): StorageTempCacheReport => ({
    disk_free_bytes: 0,
    disk_total_bytes: 0,
    disk_low_space: false,
    encrypted_temp_bytes: 0,
    encrypted_temp_files: 0,
    aborted_unreferenced_bytes: 0,
    aborted_unreferenced_files: 0,
    update_staging_bytes: 0,
    media_cache_bytes: mediaServer?.getCacheBytes() ?? 0,
    reclaimable_bytes: 0,
    scanned_roots: [],
    detected_dirs: [],
    scanning: true,
  });
  const staleReport = !bypassCache
    ? tempCacheReportCache.get(cacheKey)?.report
    : undefined;
  const settledFallback =
    !bypassCache && !staleReport && params.backgroundFirstScan
      ? findLatestSettledReportForBaseKey(baseKey)
      : undefined;
  const nonBlockingFallback = staleReport
    ? staleReport
    : settledFallback
    ? { ...settledFallback, active_upload: activeUploadSet.size > 0 }
    : undefined;
  // force 刷新先递增代际，使此前启动的后台扫描完成时不得覆盖 force 结果；
  // 普通扫描记录启动代际，invalidate/清理写回后旧扫描不得复活旧报告。
  const scanGeneration = bypassCache
    ? tempCacheGenerations.bump(cacheKey)
    : tempCacheGenerations.current(cacheKey);
  if (!bypassCache) {
    const cached = tempCacheReportCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.report;
    }
    const pending = tempCacheInFlight.get(cacheKey);
    if (pending) {
      // 已有扫描在跑：有旧报告就先返回旧的，不让轮询请求排队等全量扫描。
      return nonBlockingFallback ?? (params.backgroundFirstScan ? scanningReport() : pending);
    }
    if (params.backgroundFirstScan && scanQueue) {
      // 不同缓存键也不堆积后台任务，下一次轮询再尝试。
      return nonBlockingFallback ?? scanningReport();
    }
  }

  const task = (async (): Promise<StorageTempCacheReport> => {
    const targets = await scanAllCleanupTargets(cfg, store, activeUploadSet, {
      activeWxBackupImportWxids: activeImportSet,
      minEncryptedAgeMs,
      nowMs: params.nowMs,
    });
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

    const redundantImportedBytes = targets.redundantImportedDirs.reduce(
      (acc, d) => acc + d.logical_bytes,
      0
    );
    const redundantDiskFreeableBytes = targets.redundantImportedDirs.reduce(
      (acc, d) => acc + d.disk_freeable_bytes,
      0
    );
    const report: StorageTempCacheReport = {
      disk_free_bytes: disk.freeBytes,
      disk_total_bytes: disk.totalBytes,
      disk_low_space: diskLowSpace,
      active_upload: activeUploadSet.size > 0,
      has_unsynced_xb: hasUnsyncedXb,
      cleanable_unreferenced_bytes: cleanableUnreferencedBytes,
      redundant_imported_bytes: redundantImportedBytes,
      redundant_disk_freeable_bytes: redundantDiskFreeableBytes,
      redundant_imported_dirs: targets.redundantImportedDirs,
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
    if (tempCacheGenerations.isCurrent(cacheKey, scanGeneration)) {
      tempCacheReportCache.set(cacheKey, {
        report,
        expiresAt: Date.now() + TEMP_CACHE_TTL_MS,
      });
    }
    return report;
  })().catch((err: unknown) => {
    // SWR 后台刷新失败退避：旧报告续命一小段时间，避免下一次轮询立刻
    // 再启动全量扫描与备份抢 IO。代际已变（已失效/清理）时不写回。
    if (
      staleReport &&
      tempCacheGenerations.isCurrent(cacheKey, scanGeneration) &&
      tempCacheReportCache.get(cacheKey)?.report === staleReport
    ) {
      tempCacheReportCache.set(cacheKey, {
        report: staleReport,
        expiresAt: Date.now() + TEMP_CACHE_REFRESH_FAILURE_BACKOFF_MS,
      });
    }
    throw err;
  }).finally(() => {
    if (tempCacheInFlight.get(cacheKey) === task) {
      tempCacheInFlight.delete(cacheKey);
    }
  });

  if (!bypassCache) {
    tempCacheInFlight.set(cacheKey, task);
    if (staleReport) {
      // stale-while-revalidate：过期报告先返回，刷新在后台完成；
      // 备份进行中前端轮询 temp_cache 时不再同步等待全量扫描抢 IO。
      task.catch(() => undefined);
      return staleReport;
    }
    if (params.backgroundFirstScan) {
      // 首次扫描在慢 NAS/大账号上可达数分钟（实测 480s），同步等待会堵住
      // 页面轮询并与扫码登录抢 IO。后台扫描，若同库已有已就绪报告则平滑返回（不回退至空占位），
      // 否则返回 scanning 占位由前端下一轮轮询获取。
      task.catch((err: unknown) => {
        appLogStore.warn(
          "app",
          `存储缓存后台扫描失败：${err instanceof Error ? err.message : String(err)}`
        );
      });
      return nonBlockingFallback ?? scanningReport();
    }
  }
  return task;
}

export interface BackupDiskSpaceCheck {
  ok: boolean;
  freeBytes: number;
  totalBytes: number;
  message?: string;
}

/** 纯函数：按剩余空间判断是否拦截备份。totalBytes=0 表示查不到，不拦截。 */
export function evaluateBackupDiskSpace(
  freeBytes: number,
  totalBytes: number
): BackupDiskSpaceCheck {
  // 查不到空间、或候选目录落在小容量卷（测试 tmpfs/临时盘）时不拦截：
  // 这类卷本来就不是迁移包的实际落盘位置，误拦会让正常备份无法启动。
  if (totalBytes <= 0 || totalBytes < BACKUP_MIN_FREE_BYTES * 4) {
    return { ok: true, freeBytes, totalBytes };
  }
  if (freeBytes < BACKUP_MIN_FREE_BYTES) {
    const freeGb = (freeBytes / 1024 ** 3).toFixed(1);
    return {
      ok: false,
      freeBytes,
      totalBytes,
      message:
        `磁盘剩余空间仅 ${freeGb} GB，不足以完成迁移包传输与解密` +
        `（建议至少预留 ${(BACKUP_MIN_FREE_BYTES / 1024 ** 3).toFixed(0)} GB），` +
        `请先清理存储空间或删除冗余导入目录后再备份，避免传输数小时后中途失败`,
    };
  }
  return { ok: true, freeBytes, totalBytes };
}

/** 备份开始前空间预检：查候选目录所在文件系统，明显不足时抛错提前拦截。 */
export async function assertDiskSpaceForBackup(
  candidateDirs: string[]
): Promise<BackupDiskSpaceCheck> {
  // 候选目录可能分别承载媒体/迁移包与数据库，任一实际落盘卷空间不足都会
  // 中途失败，因此按不同文件系统逐个检查、全部达标才放行；同一卷只查一次。
  // 查不到空间的目录跳过，不因环境差异误杀备份。
  const checkedDevices = new Set<number>();
  let tightest: BackupDiskSpaceCheck = { ok: true, freeBytes: 0, totalBytes: 0 };
  for (const dir of candidateDirs.filter(Boolean)) {
    let device: number | undefined;
    try {
      device = (await fs.promises.stat(dir)).dev;
    } catch {
      continue;
    }
    if (checkedDevices.has(device)) continue;
    checkedDevices.add(device);
    const one = await readDiskSpace([dir]);
    if (one.totalBytes <= 0) continue;
    const check = evaluateBackupDiskSpace(one.freeBytes, one.totalBytes);
    if (!check.ok && check.message) {
      appLogStore.warn("backup", "备份空间预检未通过", check.message);
      throw new Error(check.message);
    }
    if (tightest.totalBytes === 0 || one.freeBytes < tightest.freeBytes) {
      tightest = check;
    }
  }
  if (tightest.totalBytes > 0 && tightest.freeBytes < LOW_DISK_FREE_BYTES) {
    appLogStore.warn(
      "backup",
      `磁盘剩余空间偏低（${(tightest.freeBytes / 1024 ** 3).toFixed(1)} GB），大型迁移包可能在解密阶段耗尽空间`
    );
  }
  return tightest;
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
  includeImportedDirs?: boolean;
  cleanupImportedDirs?: string[];
  activeUploadWxids?: Iterable<string>;
  activeWxBackupImportWxids?: Iterable<string>;
  minEncryptedAgeMs?: number;
  nowMs?: number;
}): Promise<DeepTempCacheCleanupResult> {
  const { cfg, store, mediaServer } = params;
  const minEncryptedAgeMs = Math.max(0, params.minEncryptedAgeMs ?? 0);
  const activeUploadSet = new Set<string>();
  if (params.activeUploadWxids) {
    for (const id of params.activeUploadWxids) {
      const clean = id.trim();
      if (clean) activeUploadSet.add(clean);
    }
  }
  const activeImportSet = new Set<string>();
  if (params.activeWxBackupImportWxids) {
    for (const id of params.activeWxBackupImportWxids) {
      const clean = id.trim();
      if (clean) activeImportSet.add(clean);
    }
  }

  const cacheKey = buildTempCacheKey(cfg, store, activeUploadSet, minEncryptedAgeMs);
  const cachedEntry = tempCacheReportCache.get(cacheKey);
  const prevReport = cachedEntry && Date.now() < cachedEntry.expiresAt ? cachedEntry.report : null;

  const targets = await scanAllCleanupTargets(cfg, store, activeUploadSet, {
    includeUnreferencedCandidates: Boolean(params.includeUnreferencedMigration),
    activeWxBackupImportWxids: activeImportSet,
    minEncryptedAgeMs,
    nowMs: params.nowMs,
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
  let removedRedundantDirs = 0;
  let removedRedundantLogicalBytes = 0;
  const removedRedundantPaths = new Set<string>();
  const touchedDirs = new Set<string>();
  const deletedEncByRoot = new Map<string, { bytes: number; count: number }>();
  const deletedUnrefByRoot = new Map<string, { bytes: number; count: number }>();

  const runStagingCleanup =
    params.includeEncryptedTemp !== false ||
    Boolean(params.includeMediaCache) ||
    Boolean(params.includeUnreferencedMigration);
  if (runStagingCleanup) {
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

  const requestedRedundantSet =
    params.cleanupImportedDirs && params.cleanupImportedDirs.length > 0
      ? new Set(params.cleanupImportedDirs.map((p) => safeRealpathSync(p.trim())).filter(Boolean))
      : null;
  if (params.includeImportedDirs || (requestedRedundantSet && requestedRedundantSet.size > 0)) {
    const toRemove = targets.redundantImportedDirs.filter(
      (dir) => !requestedRedundantSet || requestedRedundantSet.has(dir.path)
    );
    for (const dir of toRemove) {
      try {
        await fs.promises.rm(dir.path, { recursive: true, force: true });
        unrecordImportedWxBackupSource(store, dir.path);
        deletedFiles += dir.file_count;
        unlinkedBytes += dir.disk_freeable_bytes;
        removedRedundantDirs += 1;
        removedRedundantLogicalBytes += dir.logical_bytes;
        removedRedundantPaths.add(dir.path);
      } catch (err) {
        if (isReadOnlyOrPermError(err)) readonlyBlocked = true;
      }
    }
  }

  invalidateStorageTempCache(cfg, store);

  const totalUnrefDeletedFiles = [...deletedUnrefByRoot.values()].reduce((a, b) => a + b.count, 0);
  const cleanedAllUnreferenced =
    Boolean(params.includeUnreferencedMigration) &&
    totalUnrefDeletedFiles > 0 &&
    totalUnrefDeletedFiles >= (prevReport?.aborted_unreferenced_files ?? 0) &&
    !readonlyBlocked;

  let afterReport: StorageTempCacheReport;
  if (prevReport && !cleanedAllUnreferenced) {
    const diskAfter = await readDiskSpace(diskCandidates);
    const totalEncDeletedBytes = [...deletedEncByRoot.values()].reduce((a, b) => a + b.bytes, 0);
    const totalEncDeletedFiles = [...deletedEncByRoot.values()].reduce((a, b) => a + b.count, 0);
    const totalUnrefDeletedBytes = [...deletedUnrefByRoot.values()].reduce((a, b) => a + b.bytes, 0);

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
    const nextRedundantDirs = (prevReport.redundant_imported_dirs ?? []).filter(
      (d) => !removedRedundantPaths.has(d.path)
    );
    const nextRedundantBytes = nextRedundantDirs.reduce((a, d) => a + d.logical_bytes, 0);
    const nextRedundantFreeableBytes = nextRedundantDirs.reduce(
      (a, d) => a + d.disk_freeable_bytes,
      0
    );

    afterReport = {
      disk_free_bytes: diskAfter.freeBytes,
      disk_total_bytes: diskAfter.totalBytes,
      disk_low_space: rawDiskLowSpace && uselessCacheBytes >= LOW_DISK_CACHE_WARN_BYTES,
      active_upload: prevReport.active_upload,
      has_unsynced_xb: prevReport.has_unsynced_xb,
      cleanable_unreferenced_bytes: nextCleanableUnrefBytes,
      redundant_imported_bytes: nextRedundantBytes,
      redundant_disk_freeable_bytes: nextRedundantFreeableBytes,
      redundant_imported_dirs: nextRedundantDirs,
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
    writeTempCacheReport(cacheKey, afterReport);
  } else {
    afterReport = await inspectStorageTempCache({
      cfg,
      store,
      mediaServer,
      forceRefresh: true,
      activeUploadWxids: activeUploadSet,
      activeWxBackupImportWxids: activeImportSet,
      minEncryptedAgeMs,
      nowMs: params.nowMs,
    });
  }

  const actualDiskFreedBytes = Math.max(
    0,
    afterReport.disk_free_bytes - diskBefore.freeBytes
  );

  appLogStore.info(
    "backup",
    `执行存储缓存清理：移除 ${deletedFiles} 项（约 ${unlinkedBytes} B，实测磁盘新增可用 ${actualDiskFreedBytes} B${
      removedRedundantDirs > 0 ? `，含已导入原备份目录 ${removedRedundantDirs} 个` : ""
    }）`
  );

  return {
    ...afterReport,
    deleted_files: deletedFiles,
    unlinked_bytes: unlinkedBytes,
    actual_disk_freed_bytes: actualDiskFreedBytes,
    protocol_restarted: false,
    readonly_blocked: readonlyBlocked,
    removed_redundant_dirs: removedRedundantDirs,
    removed_redundant_logical_bytes: removedRedundantLogicalBytes,
  };
}
