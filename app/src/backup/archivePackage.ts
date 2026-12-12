import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "../config.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import { isCacheableMediaPath } from "../media/mediaServer.js";
import {
  TAR_BLOCK_SIZE,
  createTarHeader,
  listFilesRecursive,
  readFileChunks,
  unpackTarArchiveToDir,
} from "./tarStream.js";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");
const MAX_MEDIA_CACHE_EXPORT_FILES = 100_000;

export interface ArchiveManifest {
  format: "amicite-archive";
  version: 1;
  exported_at: string;
  account: {
    wxid: string;
    nickname: string;
    alias?: string;
    head?: string;
    last_backup_time?: number;
    last_backup_size?: number;
  };
  stars: Record<string, string[]>;
  backup_path?: string;
  counts: {
    sessions: number;
    messages: number;
    media_files: number;
  };
}

export type ArchiveImportPhase =
  | "unpacking"
  | "validating"
  | "restoring_db"
  | "restoring_media"
  | "finalizing";

export interface ArchiveImportProgress {
  phase: ArchiveImportPhase;
  proc: number;
  msg: string;
  wxid?: string;
  nickname?: string;
}

export interface ImportArchiveResult {
  wxid: string;
  nickname: string;
  alias?: string;
  sessions_count: number;
  messages_count: number;
  media_files_restored: number;
}

export function inferAccountProfileFromDb(
  dbPath: string,
  fallbackWxid?: string
): {
  wxid: string;
  nickname: string;
  alias: string;
  head: string;
  lastBackupTime: number;
  lastBackupSize: number;
  sessionsCount: number;
  messagesCount: number;
} {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tables = new Set(tableRows.map((r) => r.name));
    if (!tables.has("sessions") || !tables.has("messages")) {
      throw new Error("无效的兰言备份数据库：缺少 sessions 或 messages 表");
    }

    const integrity = db.prepare("PRAGMA quick_check(1)").get() as { quick_check?: string } | undefined;
    if (integrity?.quick_check && integrity.quick_check !== "ok") {
      throw new Error(`数据库完整性校验失败: ${integrity.quick_check}`);
    }

    const meta = new Map<string, string>();
    if (tables.has("account_meta")) {
      const metaRows = db.prepare("SELECT k, v FROM account_meta").all() as Array<{ k: string; v: string }>;
      for (const r of metaRows) {
        meta.set(r.k, r.v);
      }
    }

    let wxid = (fallbackWxid || meta.get("account_wxid") || meta.get("wxid") || "").trim();
    if (!wxid) {
      // Fall back to the most frequent non-system sender across sampled single-chat messages
      const guessRow = db
        .prepare(`
          SELECT sub.speak AS wxid, COUNT(*) AS cnt
          FROM (
            SELECT m.speak
            FROM messages m
            INNER JOIN sessions s ON s.wxid = m.sess_wxid
            WHERE s.isgroup = 0
              AND m.speak != ''
              AND m.speak != 'system'
              AND m.speak != m.sess_wxid
            LIMIT 2000
          ) sub
          GROUP BY sub.speak
          ORDER BY cnt DESC
          LIMIT 1
        `)
        .get() as { wxid: string; cnt: number } | undefined;
      wxid = (guessRow?.wxid || "").trim();
    }
    if (!wxid) {
      const anySender = db
        .prepare(`
          SELECT sub.speak AS wxid, COUNT(*) AS cnt
          FROM (
            SELECT m.speak
            FROM messages m
            WHERE m.speak != '' AND m.speak != 'system' AND m.speak != m.sess_wxid
            LIMIT 2000
          ) sub
          GROUP BY sub.speak
          ORDER BY cnt DESC
          LIMIT 1
        `)
        .get() as { wxid: string; cnt: number } | undefined;
      wxid = (anySender?.wxid || "").trim();
    }
    if (!wxid) {
      throw new Error("无法从数据库识别账号 wxid，请在导入时指定账号或使用完整迁移包");
    }

    const statsRow = db
      .prepare(`
        SELECT COUNT(*) AS cnt,
               MAX(last_msg_time) AS max_t,
               COALESCE(SUM(size_bytes), 0) AS total_sz,
               COALESCE(SUM(MAX(msg_count, gateway_total)), 0) AS msg_sum
        FROM sessions
      `)
      .get() as { cnt: number; max_t: number | null; total_sz: number; msg_sum: number };
    const messagesCount =
      Number(statsRow.msg_sum ?? 0) > 0
        ? Number(statsRow.msg_sum)
        : Number((db.prepare("SELECT COUNT(*) AS cnt FROM messages").get() as { cnt: number }).cnt ?? 0);

    let nickname = (meta.get("account_nickname") || "").trim();
    if (!nickname) {
      const selfSpeak = db
        .prepare("SELECT COALESCE(NULLIF(speak_display, ''), speak_name) AS name FROM messages WHERE speak = ? AND speak_name != '' LIMIT 1")
        .get(wxid) as { name?: string } | undefined;
      nickname = (selfSpeak?.name || "").trim() || wxid;
    }

    return {
      wxid,
      nickname,
      alias: (meta.get("account_alias") || "").trim(),
      head: (meta.get("account_head") || "").trim(),
      lastBackupTime: Number(meta.get("last_time") || statsRow.max_t || 0) || 0,
      lastBackupSize: Number(meta.get("last_size") || statsRow.total_sz || 0) || 0,
      sessionsCount: Number(statsRow.cnt ?? 0),
      messagesCount,
    };
  } finally {
    db.close();
  }
}

export async function exportAccountArchivePackage(
  cfg: AppConfig,
  store: SqliteStore,
  wxid: string,
  opts: { includeMedia?: boolean } = {}
): Promise<{
  filename: string;
  stream: Readable;
  cleanup: () => void;
}> {
  const db = store.findAccountDb(wxid);
  if (!db) {
    throw new Error("该账号暂无本地备份数据库，无法导出迁移包");
  }

  const user = store.getUser(wxid);
  const summary = db.getSummary();
  const includeMedia = opts.includeMedia !== false;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-pack-"));
  const snapshotPath = path.join(tmpDir, "account.db");

  const cleanup = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  };

  try {
    db.checkpointWal("PASSIVE");
    // 安全说明：SQLite 的 VACUUM INTO 不支持参数绑定（?）；此处 snapshotPath 只接受上方由
    // fs.mkdtempSync 与固定文件名 "account.db" 组合生成的受控内部路径常量，严禁传入外部输入。
    if (snapshotPath.includes("\0")) {
      throw new Error("Invalid snapshot path");
    }
    const escapedSnap = snapshotPath.replace(/'/g, "''");
    db.db.exec(`VACUUM INTO '${escapedSnap}'`);

    const snapDb = new DatabaseSync(snapshotPath);
    try {
      const setMeta = snapDb.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES (?, ?)");
      setMeta.run("account_wxid", wxid);
      if (user?.nickname) setMeta.run("account_nickname", user.nickname);
      if (user?.alias) setMeta.run("account_alias", user.alias);
      if (user?.head) setMeta.run("account_head", user.head);
      if (summary.last_time > 0) setMeta.run("last_time", String(summary.last_time));
      if (summary.last_size > 0) setMeta.run("last_size", String(summary.last_size));
    } finally {
      snapDb.close();
    }

    const entries: Array<{ archivePath: string; sourcePath?: string; buffer?: Buffer; mtimeSec: number }> = [];
    const nowSec = Math.floor(Date.now() / 1000);
    const snapStat = fs.statSync(snapshotPath);
    entries.push({
      archivePath: "account.db",
      sourcePath: snapshotPath,
      mtimeSec: Math.floor(snapStat.mtimeMs / 1000),
    });

    let mediaFileCount = 0;
    const effectiveMediaCacheDir = store.getAccountMediaCacheDir(wxid, cfg.mediaCacheDir);
    if (includeMedia && effectiveMediaCacheDir && fs.existsSync(effectiveMediaCacheDir)) {
      const urls = db.collectReferencedMediaUrls();
      const seenKeys = new Set<string>();
      for (const u of urls) {
        if (!isCacheableMediaPath(u)) continue;
        const hash = crypto.createHash("sha256").update(u).digest("hex");
        if (seenKeys.has(hash)) continue;
        seenKeys.add(hash);

        const binAbs = path.join(effectiveMediaCacheDir, `${hash}.bin`);
        const jsonAbs = path.join(effectiveMediaCacheDir, `${hash}.json`);
        if (fs.existsSync(binAbs) && fs.statSync(binAbs).isFile()) {
          entries.push({
            archivePath: `media_cache/${hash}.bin`,
            sourcePath: binAbs,
            mtimeSec: Math.floor(fs.statSync(binAbs).mtimeMs / 1000),
          });
          mediaFileCount += 1;
          if (fs.existsSync(jsonAbs) && fs.statSync(jsonAbs).isFile()) {
            entries.push({
              archivePath: `media_cache/${hash}.json`,
              sourcePath: jsonAbs,
              mtimeSec: Math.floor(fs.statSync(jsonAbs).mtimeMs / 1000),
            });
          }
          if (mediaFileCount >= MAX_MEDIA_CACHE_EXPORT_FILES) break;
        }
      }
    }

    const manifest: ArchiveManifest = {
      format: "amicite-archive",
      version: 1,
      exported_at: new Date().toISOString(),
      account: {
        wxid,
        nickname: user?.nickname || wxid,
        alias: user?.alias || undefined,
        head: user?.head || undefined,
        last_backup_time: summary.last_time || undefined,
        last_backup_size: summary.last_size || undefined,
      },
      stars: store.getAllStarredByAccount(wxid),
      backup_path: store.getAccountStorageDir(wxid) || undefined,
      counts: {
        sessions: summary.sessions_count,
        messages: summary.messages_count,
        media_files: mediaFileCount,
      },
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
    entries.unshift({
      archivePath: "manifest.json",
      buffer: manifestBuf,
      mtimeSec: nowSec,
    });

    async function* generateTarStream(): AsyncGenerator<Buffer> {
      try {
        for (const item of entries) {
          const size = item.buffer ? item.buffer.length : fs.statSync(item.sourcePath!).size;
          yield createTarHeader(item.archivePath, size, item.mtimeSec, "0");
          if (item.buffer) {
            yield item.buffer;
          } else if (item.sourcePath) {
            yield* readFileChunks(item.sourcePath);
          }
          const rem = size % TAR_BLOCK_SIZE;
          if (rem > 0) {
            yield Buffer.alloc(TAR_BLOCK_SIZE - rem, 0);
          }
        }
        yield Buffer.alloc(TAR_BLOCK_SIZE * 2, 0);
      } finally {
        cleanup();
      }
    }

    const gzip = zlib.createGzip({ level: 6 });
    const tarStream = Readable.from(generateTarStream());
    tarStream.on("error", (err) => {
      gzip.destroy(err);
    });
    const outStream = tarStream.pipe(gzip);
    const tearDown = () => {
      if (!tarStream.destroyed) {
        tarStream.destroy();
      }
      cleanup();
    };
    outStream.on("error", tearDown);
    outStream.on("close", tearDown);

    const safeName = (user?.nickname || wxid)
      .replace(/[^\w\u4e00-\u9fa5-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 24) || "account";
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    return {
      filename: `amicite_migration_${safeName}_${stamp}.tar.gz`,
      stream: outStream,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function isGzipFile(filePath: string): boolean {
  const fd = fs.openSync(filePath, "r");
  try {
    const hdr = Buffer.alloc(2);
    const read = fs.readSync(fd, hdr, 0, 2, 0);
    return read === 2 && hdr[0] === 0x1f && hdr[1] === 0x8b;
  } finally {
    fs.closeSync(fd);
  }
}

function isSqliteFile(filePath: string): boolean {
  const fd = fs.openSync(filePath, "r");
  try {
    const hdr = Buffer.alloc(SQLITE_HEADER.length);
    const read = fs.readSync(fd, hdr, 0, SQLITE_HEADER.length, 0);
    return read === SQLITE_HEADER.length && hdr.equals(SQLITE_HEADER);
  } finally {
    fs.closeSync(fd);
  }
}

export function isArchiveHeaderValid(filePath: string): boolean {
  try {
    return isGzipFile(filePath) || isSqliteFile(filePath);
  } catch {
    return false;
  }
}

async function yieldArchiveEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function countFilesRecursiveAsync(dirPath: string): Promise<number> {
  if (!fs.existsSync(dirPath)) return 0;
  let count = 0;
  let walked = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      walked += 1;
      if (walked % 200 === 0) {
        await yieldArchiveEventLoop();
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(path.join(cur, entry.name));
      } else if (entry.isFile()) {
        count += 1;
      }
    }
  }
  return count;
}

async function moveOrCopyDirContentsAsync(
  srcDir: string,
  destDir: string,
  overwrite = true,
  onProgress?: (copied: number, total: number) => void
): Promise<number> {
  if (!fs.existsSync(srcDir)) return 0;
  const totalFiles = await countFilesRecursiveAsync(srcDir);
  if (totalFiles === 0) return 0;

  let copied = 0;
  let lastEmitAt = 0;
  const createdDirs = new Set<string>();
  const stack: Array<{ src: string; dst: string }> = [{ src: srcDir, dst: destDir }];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(cur.src, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const src = path.join(cur.src, entry.name);
      const dst = path.join(cur.dst, entry.name);
      if (entry.isDirectory()) {
        if (!createdDirs.has(dst)) {
          await fs.promises.mkdir(dst, { recursive: true });
          createdDirs.add(dst);
        }
        stack.push({ src, dst });
      } else if (entry.isFile()) {
        if (overwrite || !fs.existsSync(dst)) {
          const dstParent = path.dirname(dst);
          if (!createdDirs.has(dstParent)) {
            await fs.promises.mkdir(dstParent, { recursive: true });
            createdDirs.add(dstParent);
          }
          try {
            await fs.promises.rename(src, dst);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "EXDEV") {
              await fs.promises.copyFile(src, dst);
            } else {
              throw err;
            }
          }
          copied += 1;
          const now = Date.now();
          if (now - lastEmitAt >= 200 || copied === totalFiles) {
            lastEmitAt = now;
            onProgress?.(copied, totalFiles);
          }
          if (copied % 16 === 0) {
            await yieldArchiveEventLoop();
          }
        }
      }
    }
  }
  return copied;
}

export async function importAccountArchiveFile(
  cfg: AppConfig,
  store: SqliteStore,
  uploadedFilePath: string,
  opts: {
    overrideWxid?: string;
    overrideNickname?: string;
    authorizeAccount?: (wxid: string) => void;
    onProgress?: (progress: ArchiveImportProgress) => void;
  } = {}
): Promise<ImportArchiveResult> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-import-"));
  try {
    let manifest: ArchiveManifest | null = null;
    let sourceDbPath = "";
    let mediaDir = "";

    if (isGzipFile(uploadedFilePath)) {
      opts.onProgress?.({
        phase: "unpacking",
        proc: 0.05,
        msg: "正在流式解压迁移包...",
      });
      await unpackTarArchiveToDir(uploadedFilePath, workDir, {
        onProgress: ({ bytesRead, totalBytes, extractedFiles }) => {
          const ratio = totalBytes > 0 ? Math.min(1, bytesRead / totalBytes) : 0.5;
          const proc = 0.05 + ratio * 0.5;
          const pct = Math.round(ratio * 100);
          opts.onProgress?.({
            phase: "unpacking",
            proc,
            msg: `正在流式解压迁移包 (${pct}% · 已提取 ${extractedFiles.toLocaleString()} 个文件)...`,
          });
        },
      });
      opts.onProgress?.({
        phase: "validating",
        proc: 0.58,
        msg: "正在校验迁移包结构与数据库完整性...",
      });
      const manifestPath = path.join(workDir, "manifest.json");
      if (fs.existsSync(manifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<ArchiveManifest>;
        if (parsed.format === "amicite-archive" && parsed.account?.wxid) {
          manifest = parsed as ArchiveManifest;
        }
      }
      sourceDbPath = path.join(workDir, "account.db");
      if (!fs.existsSync(sourceDbPath)) {
        const fallbackDb = listFilesRecursive(workDir).find((f) => f.rel.endsWith(".db"));
        if (!fallbackDb) {
          throw new Error("迁移包中未找到有效的账号数据库（account.db）");
        }
        sourceDbPath = fallbackDb.abs;
      }
      mediaDir = path.join(workDir, "media_cache");
    } else if (isSqliteFile(uploadedFilePath)) {
      opts.onProgress?.({
        phase: "validating",
        proc: 0.25,
        msg: "正在校验 SQLite 数据库完整性...",
      });
      sourceDbPath = uploadedFilePath;
    } else {
      throw new Error("不支持的文件格式：请上传兰言迁移包（.tar.gz）或账号数据库（.db）");
    }

    if (!isSqliteFile(sourceDbPath)) {
      throw new Error("数据库文件格式损坏，非标准 SQLite 3 文件");
    }

    const inferred = inferAccountProfileFromDb(
      sourceDbPath,
      opts.overrideWxid || manifest?.account.wxid
    );
    const wxid = (opts.overrideWxid || manifest?.account.wxid || inferred.wxid).trim();
    opts.authorizeAccount?.(wxid);

    const nickname = (
      opts.overrideNickname ||
      manifest?.account.nickname ||
      inferred.nickname ||
      wxid
    ).trim();
    const alias = (manifest?.account.alias ?? inferred.alias ?? "").trim();
    const head = (manifest?.account.head ?? inferred.head ?? "").trim();

    opts.onProgress?.({
      phase: "restoring_db",
      proc: 0.65,
      msg: `正在恢复账号 ${nickname} (${wxid}) 数据库...`,
      wxid,
      nickname,
    });
    await yieldArchiveEventLoop();

    store.closeAccountDbHandle(wxid);
    const targetDbPath = store.getAccountDbPath(wxid);
    fs.mkdirSync(path.dirname(targetDbPath), { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = `${targetDbPath}${suffix}`;
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }

    const resolvedWorkDir = path.resolve(workDir);
    const resolvedSourceDb = path.resolve(sourceDbPath);
    const isFromWorkDir =
      resolvedSourceDb === resolvedWorkDir ||
      resolvedSourceDb.startsWith(resolvedWorkDir + path.sep);

    if (isFromWorkDir) {
      try {
        await fs.promises.rename(sourceDbPath, targetDbPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EXDEV") {
          await fs.promises.copyFile(sourceDbPath, targetDbPath);
        } else {
          throw err;
        }
      }
    } else {
      await fs.promises.copyFile(sourceDbPath, targetDbPath);
    }

    // Register metadata inside meta.db & ensure account DB initializes/migrates cleanly
    store.upsertAccountProfile({
      wxid,
      nickname,
      alias,
      head,
      status: 0,
    });
    const openedDb = store.openAccountDb(wxid);
    openedDb.setMetaEntries({
      account_wxid: wxid,
      account_nickname: nickname,
      account_alias: alias,
      account_head: head,
    });
    if (manifest?.stars && Object.keys(manifest.stars).length > 0) {
      store.restoreStarsForAccount(wxid, manifest.stars);
    }

    const finalSummary = openedDb.getSummary();
    store.updateAccountBackupStats(
      wxid,
      manifest?.account.last_backup_time ?? (finalSummary.last_time || Math.floor(Date.now() / 1000)),
      manifest?.account.last_backup_size ?? finalSummary.last_size
    );

    let mediaFilesRestored = 0;
    const targetMediaCacheDir = store.getAccountMediaCacheDir(wxid, cfg.mediaCacheDir);
    if (mediaDir && fs.existsSync(mediaDir) && targetMediaCacheDir) {
      opts.onProgress?.({
        phase: "restoring_media",
        proc: 0.78,
        msg: "正在恢复媒体缓存文件...",
        wxid,
        nickname,
      });
      await fs.promises.mkdir(targetMediaCacheDir, { recursive: true });
      mediaFilesRestored += await moveOrCopyDirContentsAsync(
        mediaDir,
        targetMediaCacheDir,
        false,
        (copied, total) => {
          const ratio = total > 0 ? Math.min(1, copied / total) : 1;
          const proc = 0.78 + ratio * 0.18;
          opts.onProgress?.({
            phase: "restoring_media",
            proc,
            msg: `正在恢复媒体缓存 (${copied.toLocaleString()} / ${total.toLocaleString()})`,
            wxid,
            nickname,
          });
        }
      );
    }

    opts.onProgress?.({
      phase: "finalizing",
      proc: 0.98,
      msg: "正在完成归档元数据写入...",
      wxid,
      nickname,
    });

    return {
      wxid,
      nickname,
      alias: alias || undefined,
      sessions_count: finalSummary.sessions_count,
      messages_count: finalSummary.messages_count,
      media_files_restored: mediaFilesRestored,
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}
