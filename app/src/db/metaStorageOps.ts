import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AccountDb } from "./accountDb.js";
import { safeAccountDbRelativePath } from "./helpers.js";
import type { DbHealthInfo, User } from "./types.js";

export function moveFileCrossDevice(src: string, dst: string): void {
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EXDEV") {
      fs.copyFileSync(src, dst);
      fs.unlinkSync(src);
      return;
    }
    throw err;
  }
}

export interface MetaStorageContext {
  dataDir: string;
  metaDbPath: string;
  metaStmt: (sql: string) => StatementSync;
  accountPool: Map<string, AccountDb>;
  ignoredOrphanFiles: Map<string, number>;
  getKV: (key: string) => string;
  setKV: (key: string, value: string) => void;
  getAccountStorageDir: (wxid: string) => string;
  hasCustomAccountStorageDir: (wxid: string) => boolean;
  getAccountMediaCacheDir: (wxid: string, defaultMediaCacheDir?: string) => string;
  getAccountDbPath: (wxid: string) => string;
  resolveDbLocationForDir: (
    wxid: string,
    targetDir: string
  ) => { absPath: string; storedDbFile: string };
  findAccountDb: (wxid: string) => AccountDb | undefined;
  closeAccountDbHandle: (wxid: string) => void;
  beginDbMove?: (wxid: string) => void;
  endDbMove?: (wxid: string) => void;
  listUsers: () => User[];
}

function validateTargetDirPath(ctx: MetaStorageContext, rawNextDir: string): string {
  const trimmed = rawNextDir.trim();
  const resolvedDir = trimmed ? path.resolve(trimmed) : "";
  if (resolvedDir && (resolvedDir === "/" || resolvedDir === path.resolve(ctx.metaDbPath))) {
    throw new Error("目标存储目录不合法，请选择专用子目录");
  }
  return resolvedDir;
}

function prepareStorageMigrationPlan(
  ctx: MetaStorageContext,
  wxid: string,
  resolvedDir: string,
  defaultMediaCacheDir?: string
) {
  const oldCustomDir = ctx.hasCustomAccountStorageDir(wxid) ? ctx.getAccountStorageDir(wxid) : "";
  const oldDbPath = ctx.getAccountDbPath(wxid);
  const oldMediaCacheDir = ctx.getAccountMediaCacheDir(wxid, defaultMediaCacheDir);
  const oldDb = ctx.findAccountDb(wxid);
  const uniqueRefUrls = Array.from(
    new Set((oldDb?.collectReferencedMediaUrls() ?? []).filter(Boolean))
  );

  const globalBackupPath = ctx.getKV("backup_path").trim();
  const effectiveNextDir = resolvedDir || (globalBackupPath ? path.resolve(globalBackupPath) : "");
  const { absPath: nextDbPath, storedDbFile } = ctx.resolveDbLocationForDir(wxid, effectiveNextDir);
  const oldMediaBase = oldCustomDir ? path.resolve(oldCustomDir) : path.resolve(ctx.dataDir);
  const nextMediaBase = effectiveNextDir
    ? path.resolve(effectiveNextDir)
    : path.resolve(ctx.dataDir);

  return {
    oldCustomDir,
    oldDbPath,
    oldMediaCacheDir,
    oldDb,
    uniqueRefUrls,
    effectiveNextDir,
    nextDbPath,
    storedDbFile,
    oldMediaBase,
    nextMediaBase,
  };
}

function resolveWeChatMediaMovePair(
  rawUrl: string,
  oldMediaBase: string,
  nextMediaBase: string
): { src: string; dst: string } | null {
  let decoded = rawUrl;
  try {
    decoded = decodeURIComponent(rawUrl);
  } catch {
    // keep original
  }
  if (!decoded.startsWith("/WeChatFiles/")) return null;
  const rel = decoded.slice(1);
  const src = path.resolve(oldMediaBase, rel);
  const dst = path.resolve(nextMediaBase, rel);
  if (!src.startsWith(oldMediaBase + path.sep)) return null;
  if (!dst.startsWith(nextMediaBase + path.sep)) return null;
  return { src, dst };
}

function updateMediaRootAfterMigration(
  ctx: MetaStorageContext,
  wxid: string,
  oldMediaBase: string,
  nextMediaBase: string
): void {
  const currentMediaRoot = ctx.getKV(`media_root:${wxid}`).trim();
  if (!currentMediaRoot || path.resolve(currentMediaRoot) === oldMediaBase) {
    ctx.setKV(`media_root:${wxid}`, nextMediaBase);
  }
}

function collectUniqueMediaHashes(refUrls: string[]): string[] {
  return Array.from(
    new Set(refUrls.filter(Boolean).map((u) => crypto.createHash("sha256").update(u).digest("hex")))
  );
}

export function migrateAccountStorageImpl(
  ctx: MetaStorageContext,
  wxid: string,
  rawNextDir: string,
  defaultMediaCacheDir?: string
): { path: string; dbPath: string; mediaCacheDir: string; migrated: boolean } {
  const resolvedDir = validateTargetDirPath(ctx, rawNextDir);
  if (resolvedDir) {
    if (fs.existsSync(resolvedDir)) {
      const st = fs.statSync(resolvedDir);
      if (!st.isDirectory()) {
        throw new Error("目标路径已存在且不是目录");
      }
    } else {
      fs.mkdirSync(resolvedDir, { recursive: true });
    }
    fs.accessSync(resolvedDir, fs.constants.W_OK);
  }

  const {
    oldCustomDir,
    oldDbPath,
    oldMediaCacheDir,
    oldDb,
    uniqueRefUrls,
    nextDbPath,
    storedDbFile,
    oldMediaBase,
    nextMediaBase,
  } = prepareStorageMigrationPlan(ctx, wxid, resolvedDir, defaultMediaCacheDir);

  let movedDb = false;
  ctx.beginDbMove?.(wxid);
  try {
    if (path.resolve(oldDbPath) !== path.resolve(nextDbPath)) {
      if (oldDb) {
        oldDb.checkpointWal("TRUNCATE");
      }
      ctx.closeAccountDbHandle(wxid);

      if (fs.existsSync(oldDbPath)) {
        fs.mkdirSync(path.dirname(nextDbPath), { recursive: true });
        if (!fs.existsSync(nextDbPath)) {
          moveFileCrossDevice(oldDbPath, nextDbPath);
          movedDb = true;
        }
        for (const suffix of ["-wal", "-shm"]) {
          const oldSide = `${oldDbPath}${suffix}`;
          if (fs.existsSync(oldSide)) {
            try {
              fs.unlinkSync(oldSide);
            } catch {
              // ignore stale wal/shm cleanup
            }
          }
        }
      }
    }

    ctx.metaStmt("UPDATE accounts SET db_file = ? WHERE wxid = ?").run(storedDbFile, wxid);
    ctx.setKV(`user_path:${wxid}`, resolvedDir);
    ctx.setKV(`backup_path:${wxid}`, resolvedDir);
  } finally {
    ctx.endDbMove?.(wxid);
  }

  const nextMediaCacheDir = ctx.getAccountMediaCacheDir(wxid, defaultMediaCacheDir);
  const moveOldMediaCache =
    Boolean(oldCustomDir) &&
    (!defaultMediaCacheDir || path.resolve(oldMediaCacheDir) !== path.resolve(defaultMediaCacheDir));
  if (
    oldMediaCacheDir &&
    nextMediaCacheDir &&
    path.resolve(oldMediaCacheDir) !== path.resolve(nextMediaCacheDir) &&
    uniqueRefUrls.length > 0 &&
    fs.existsSync(oldMediaCacheDir)
  ) {
    fs.mkdirSync(nextMediaCacheDir, { recursive: true });
    for (const hash of collectUniqueMediaHashes(uniqueRefUrls)) {
      for (const ext of [".bin", ".json"]) {
        const src = path.join(oldMediaCacheDir, `${hash}${ext}`);
        const dst = path.join(nextMediaCacheDir, `${hash}${ext}`);
        if (!fs.existsSync(src)) continue;
        try {
          if (!fs.existsSync(dst)) {
            if (moveOldMediaCache) {
              moveFileCrossDevice(src, dst);
            } else {
              fs.copyFileSync(src, dst);
            }
          } else if (moveOldMediaCache) {
            const srcStat = fs.statSync(src);
            const dstStat = fs.statSync(dst);
            if (srcStat.isFile() && dstStat.isFile() && srcStat.size === dstStat.size) {
              fs.unlinkSync(src);
            }
          }
        } catch {
          // ignore individual media cache migrate failure
        }
      }
    }
  }

  if (oldMediaBase !== nextMediaBase && uniqueRefUrls.length > 0) {
    for (const rawUrl of uniqueRefUrls) {
      const pair = resolveWeChatMediaMovePair(rawUrl, oldMediaBase, nextMediaBase);
      if (!pair || !fs.existsSync(pair.src)) continue;
      try {
        if (!fs.existsSync(pair.dst)) {
          fs.mkdirSync(path.dirname(pair.dst), { recursive: true });
          moveFileCrossDevice(pair.src, pair.dst);
        } else {
          const srcStat = fs.statSync(pair.src);
          const dstStat = fs.statSync(pair.dst);
          if (srcStat.isFile() && dstStat.isFile() && srcStat.size === dstStat.size) {
            fs.unlinkSync(pair.src);
          }
        }
      } catch {
        // ignore attachment move failure
      }
    }

    const oldWeChatFilesRoot = path.join(oldMediaBase, "WeChatFiles");
    const pruneEmptyDirs = (dirPath: string): void => {
      if (path.resolve(dirPath) === oldMediaBase) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          pruneEmptyDirs(path.join(dirPath, entry.name));
        }
      }
      try {
        if (fs.readdirSync(dirPath).length === 0) {
          fs.rmdirSync(dirPath);
        }
      } catch {
        // ignore prune failure
      }
    };
    if (fs.existsSync(oldWeChatFilesRoot)) {
      pruneEmptyDirs(oldWeChatFilesRoot);
    }
  }

  updateMediaRootAfterMigration(ctx, wxid, oldMediaBase, nextMediaBase);

  return {
    path: resolvedDir,
    dbPath: nextDbPath,
    mediaCacheDir: nextMediaCacheDir,
    migrated: movedDb,
  };
}

async function moveFileCrossDeviceAsync(src: string, dst: string): Promise<void> {
  try {
    await fs.promises.rename(src, dst);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EXDEV") {
      await fs.promises.copyFile(src, dst);
      await fs.promises.unlink(src);
      return;
    }
    throw err;
  }
}

async function pathExistsAsync(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

async function pruneEmptyDirsAsync(dirPath: string, stopAt: string): Promise<void> {
  if (path.resolve(dirPath) === stopAt) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await pruneEmptyDirsAsync(path.join(dirPath, entry.name), stopAt);
    }
  }
  try {
    const remaining = await fs.promises.readdir(dirPath);
    if (remaining.length === 0) {
      await fs.promises.rmdir(dirPath);
    }
  } catch {
    // ignore prune failure
  }
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      if (item !== undefined) {
        await worker(item);
      }
    }
  });
  await Promise.all(runners);
}

/**
 * 异步版账号存储目录迁移，避免跨卷搬迁 GB 级媒体与数据库文件阻塞 Node.js 主事件循环。
 */
export async function migrateAccountStorageAsyncImpl(
  ctx: MetaStorageContext,
  wxid: string,
  rawNextDir: string,
  defaultMediaCacheDir?: string
): Promise<{ path: string; dbPath: string; mediaCacheDir: string; migrated: boolean }> {
  const resolvedDir = validateTargetDirPath(ctx, rawNextDir);
  if (resolvedDir) {
    if (await pathExistsAsync(resolvedDir)) {
      const st = await fs.promises.stat(resolvedDir);
      if (!st.isDirectory()) {
        throw new Error("目标路径已存在且不是目录");
      }
    } else {
      await fs.promises.mkdir(resolvedDir, { recursive: true });
    }
    await fs.promises.access(resolvedDir, fs.constants.W_OK);
  }

  const {
    oldCustomDir,
    oldDbPath,
    oldMediaCacheDir,
    oldDb,
    uniqueRefUrls,
    nextDbPath,
    storedDbFile,
    oldMediaBase,
    nextMediaBase,
  } = prepareStorageMigrationPlan(ctx, wxid, resolvedDir, defaultMediaCacheDir);

  let movedDb = false;
  ctx.beginDbMove?.(wxid);
  try {
    if (path.resolve(oldDbPath) !== path.resolve(nextDbPath)) {
      if (oldDb) {
        oldDb.checkpointWal("TRUNCATE");
      }
      ctx.closeAccountDbHandle(wxid);

      if (await pathExistsAsync(oldDbPath)) {
        await fs.promises.mkdir(path.dirname(nextDbPath), { recursive: true });
        if (!(await pathExistsAsync(nextDbPath))) {
          await moveFileCrossDeviceAsync(oldDbPath, nextDbPath);
          movedDb = true;
        }
        for (const suffix of ["-wal", "-shm"]) {
          const oldSide = `${oldDbPath}${suffix}`;
          if (await pathExistsAsync(oldSide)) {
            await fs.promises.unlink(oldSide).catch(() => undefined);
          }
        }
      }
    }

    ctx.metaStmt("UPDATE accounts SET db_file = ? WHERE wxid = ?").run(storedDbFile, wxid);
    ctx.setKV(`user_path:${wxid}`, resolvedDir);
    ctx.setKV(`backup_path:${wxid}`, resolvedDir);
  } finally {
    ctx.endDbMove?.(wxid);
  }

  const nextMediaCacheDir = ctx.getAccountMediaCacheDir(wxid, defaultMediaCacheDir);
  const moveOldMediaCache =
    Boolean(oldCustomDir) &&
    (!defaultMediaCacheDir || path.resolve(oldMediaCacheDir) !== path.resolve(defaultMediaCacheDir));
  if (
    oldMediaCacheDir &&
    nextMediaCacheDir &&
    path.resolve(oldMediaCacheDir) !== path.resolve(nextMediaCacheDir) &&
    uniqueRefUrls.length > 0 &&
    (await pathExistsAsync(oldMediaCacheDir))
  ) {
    await fs.promises.mkdir(nextMediaCacheDir, { recursive: true });
    const uniqueHashes = collectUniqueMediaHashes(uniqueRefUrls);
    await runWithConcurrency(uniqueHashes, 8, async (hash) => {
      for (const ext of [".bin", ".json"]) {
        const src = path.join(oldMediaCacheDir, `${hash}${ext}`);
        const dst = path.join(nextMediaCacheDir, `${hash}${ext}`);
        if (!(await pathExistsAsync(src))) continue;
        try {
          if (!(await pathExistsAsync(dst))) {
            if (moveOldMediaCache) {
              await moveFileCrossDeviceAsync(src, dst);
            } else {
              await fs.promises.copyFile(src, dst);
            }
          } else if (moveOldMediaCache) {
            const [srcStat, dstStat] = await Promise.all([
              fs.promises.stat(src),
              fs.promises.stat(dst),
            ]);
            if (srcStat.isFile() && dstStat.isFile() && srcStat.size === dstStat.size) {
              await fs.promises.unlink(src);
            }
          }
        } catch {
          // ignore individual media cache migrate failure
        }
      }
    });
  }

  if (oldMediaBase !== nextMediaBase && uniqueRefUrls.length > 0) {
    const mkdirPromises = new Map<string, Promise<void>>();
    const ensureDirOnceAsync = (dirPath: string): Promise<void> => {
      const resolved = path.resolve(dirPath);
      let pending = mkdirPromises.get(resolved);
      if (!pending) {
        pending = fs.promises.mkdir(resolved, { recursive: true }).then(() => undefined);
        mkdirPromises.set(resolved, pending);
      }
      return pending;
    };

    await runWithConcurrency(uniqueRefUrls, 8, async (rawUrl) => {
      const pair = resolveWeChatMediaMovePair(rawUrl, oldMediaBase, nextMediaBase);
      if (!pair || !(await pathExistsAsync(pair.src))) return;
      try {
        if (!(await pathExistsAsync(pair.dst))) {
          await ensureDirOnceAsync(path.dirname(pair.dst));
          await moveFileCrossDeviceAsync(pair.src, pair.dst);
        } else {
          const [srcStat, dstStat] = await Promise.all([
            fs.promises.stat(pair.src),
            fs.promises.stat(pair.dst),
          ]);
          if (srcStat.isFile() && dstStat.isFile() && srcStat.size === dstStat.size) {
            await fs.promises.unlink(pair.src);
          }
        }
      } catch {
        // ignore attachment move failure
      }
    });

    const oldWeChatFilesRoot = path.join(oldMediaBase, "WeChatFiles");
    if (await pathExistsAsync(oldWeChatFilesRoot)) {
      await pruneEmptyDirsAsync(oldWeChatFilesRoot, oldMediaBase);
    }
  }

  updateMediaRootAfterMigration(ctx, wxid, oldMediaBase, nextMediaBase);

  return {
    path: resolvedDir,
    dbPath: nextDbPath,
    mediaCacheDir: nextMediaCacheDir,
    migrated: movedDb,
  };
}

export function syncOrphanAccountDbsImpl(
  ctx: Pick<MetaStorageContext, "dataDir" | "metaStmt" | "ignoredOrphanFiles">
): void {
  const accountsDir = path.join(ctx.dataDir, "accounts");
  if (!fs.existsSync(accountsDir)) return;
  const registeredRows = ctx.metaStmt("SELECT wxid, db_file FROM accounts").all() as Array<{
    wxid: string;
    db_file: string;
  }>;
  const knownFiles = new Set(registeredRows.map((r) => path.resolve(ctx.dataDir, r.db_file)));

  let files: string[];
  try {
    files = fs.readdirSync(accountsDir);
  } catch {
    return;
  }

  for (const name of files) {
    if (!name.endsWith(".db")) continue;
    const absPath = path.resolve(accountsDir, name);
    if (knownFiles.has(absPath)) continue;
    let fileMtimeMs = 0;
    try {
      fileMtimeMs = fs.statSync(absPath).mtimeMs;
    } catch {
      continue;
    }
    if (ctx.ignoredOrphanFiles.get(absPath) === fileMtimeMs) continue;
    try {
      const probe = new DatabaseSync(absPath, { readOnly: true });
      try {
        const tableRows = probe
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>;
        const tables = new Set(tableRows.map((r) => r.name));
        if (!tables.has("sessions") || !tables.has("messages")) {
          ctx.ignoredOrphanFiles.set(absPath, fileMtimeMs);
          continue;
        }

        const meta = new Map<string, string>();
        if (tables.has("account_meta")) {
          for (const r of probe.prepare("SELECT k, v FROM account_meta").all() as Array<{
            k: string;
            v: string;
          }>) {
            meta.set(r.k, r.v);
          }
        }
        let wxid = (meta.get("account_wxid") || meta.get("wxid") || "").trim();
        if (!wxid) {
          const guess = probe
            .prepare(`
              SELECT sub.speak AS wxid, COUNT(*) AS cnt
              FROM (
                SELECT m.speak
                FROM messages m
                INNER JOIN sessions s ON s.wxid = m.sess_wxid
                WHERE s.isgroup = 0 AND m.speak != '' AND m.speak != 'system' AND m.speak != m.sess_wxid
                LIMIT 2000
              ) sub
              GROUP BY sub.speak
              ORDER BY cnt DESC
              LIMIT 1
            `)
            .get() as { wxid?: string } | undefined;
          wxid = (guess?.wxid || "").trim();
        }
        if (!wxid) {
          ctx.ignoredOrphanFiles.set(absPath, fileMtimeMs);
          continue;
        }

        const stats = probe
          .prepare(
            "SELECT MAX(last_msg_time) AS max_t, COALESCE(SUM(size_bytes), 0) AS total_sz FROM sessions"
          )
          .get() as { max_t: number | null; total_sz: number };
        const nickname = (meta.get("account_nickname") || "").trim() || wxid;
        const alias = (meta.get("account_alias") || "").trim();
        const head = (meta.get("account_head") || "").trim();
        const lastTime = Number(meta.get("last_time") || stats.max_t || 0) || 0;
        const lastSize = Number(meta.get("last_size") || stats.total_sz || 0) || 0;

        const expectedRel = safeAccountDbRelativePath(wxid);
        const expectedAbs = path.resolve(ctx.dataDir, expectedRel);
        if (absPath !== expectedAbs && !fs.existsSync(expectedAbs)) {
          fs.renameSync(absPath, expectedAbs);
        }

        ctx.metaStmt(`
          INSERT OR IGNORE INTO accounts (wxid, nickname, alias, head, status, last_backup_time, last_backup_size, db_file, created_at)
          VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)
        `).run(
          wxid,
          nickname,
          alias,
          head,
          lastTime,
          lastSize,
          fs.existsSync(expectedAbs) ? expectedRel : path.relative(ctx.dataDir, absPath),
          new Date().toISOString()
        );
        ctx.ignoredOrphanFiles.delete(absPath);
        knownFiles.add(absPath);
      } finally {
        probe.close();
      }
    } catch {
      ctx.ignoredOrphanFiles.set(absPath, fileMtimeMs);
    }
  }
}

export function getHealthStatsImpl(
  ctx: Pick<
    MetaStorageContext,
    "dataDir" | "metaDbPath" | "accountPool" | "getAccountDbPath" | "findAccountDb" | "listUsers"
  >,
  mediaCacheDir?: string,
  knownMediaCacheBytes?: number
): DbHealthInfo {
  const metaStat = fs.existsSync(ctx.metaDbPath) ? fs.statSync(ctx.metaDbPath).size : 0;
  const users = ctx.listUsers();
  const seenFiles = new Set<string>();
  const accountDbs: DbHealthInfo["account_dbs"] = [];

  const checkAccount = (wxid: string) => {
    const dbPath = ctx.getAccountDbPath(wxid);
    if (seenFiles.has(dbPath) || !fs.existsSync(dbPath)) return;
    seenFiles.add(dbPath);
    const dbBytes = fs.statSync(dbPath).size;
    const walPath = `${dbPath}-wal`;
    const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    const db = ctx.findAccountDb(wxid);
    const summary = db?.getSummary();
    const rel = path.relative(ctx.dataDir, dbPath);
    const displayDbFile =
      !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : dbPath;
    accountDbs.push({
      wxid,
      db_file: displayDbFile,
      db_bytes: dbBytes,
      wal_bytes: walBytes,
      messages: summary?.messages_count ?? 0,
      sessions: summary?.sessions_count ?? 0,
    });
  };

  for (const u of users) checkAccount(u.wxid);
  for (const k of ctx.accountPool.keys()) checkAccount(k);

  let mediaCacheBytes = 0;
  if (knownMediaCacheBytes !== undefined) {
    mediaCacheBytes = knownMediaCacheBytes;
  } else if (mediaCacheDir && fs.existsSync(mediaCacheDir)) {
    try {
      for (const f of fs.readdirSync(mediaCacheDir)) {
        const p = path.join(mediaCacheDir, f);
        const st = fs.statSync(p);
        if (st.isFile()) mediaCacheBytes += st.size;
      }
    } catch {
      // ignore
    }
  }

  return {
    engine: "sqlite-wal-fts5",
    meta_db_bytes: metaStat,
    open_account_dbs: ctx.accountPool.size,
    account_dbs: accountDbs,
    media_cache_bytes: mediaCacheBytes,
  };
}
