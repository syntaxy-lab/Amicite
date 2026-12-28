import { AccountDb } from "../db/accountDb.js";
import { importBudget } from "./importLimits.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, pipeline as streamPipeline } from "node:stream";
import zlib from "node:zlib";
import type { AppConfig } from "../core/config.js";
import { inferAccountProfileFromDb } from "../db/accountDbInspector.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import { isCacheableMediaPath } from "../media/mediaServer.js";
import {
  DEFAULT_MAX_TAR_UNPACK_BYTES,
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

async function pathExistsAsync(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

export { inferAccountProfileFromDb };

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
  using _lease = store.leaseAccountDb(wxid, db);
  const summary = db.getSummary();
  const includeMedia = opts.includeMedia !== false;

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "amicite-pack-"));
  const snapshotPath = path.join(tmpDir, "account.db");

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    void fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    await db.createVacuumSnapshotAsync(snapshotPath, {
      account_wxid: wxid,
      ...(user?.nickname ? { account_nickname: user.nickname } : {}),
      ...(user?.alias ? { account_alias: user.alias } : {}),
      ...(user?.head ? { account_head: user.head } : {}),
      ...(summary.last_time > 0 ? { last_time: String(summary.last_time) } : {}),
      ...(summary.last_size > 0 ? { last_size: String(summary.last_size) } : {}),
    });

    const entries: Array<{
      archivePath: string;
      sourcePath?: string;
      buffer?: Buffer;
      sizeBytes: number;
      mtimeSec: number;
    }> = [];
    const nowSec = Math.floor(Date.now() / 1000);
    const snapStat = await fs.promises.stat(snapshotPath);
    entries.push({
      archivePath: "account.db",
      sourcePath: snapshotPath,
      sizeBytes: snapStat.size,
      mtimeSec: Math.floor(snapStat.mtimeMs / 1000),
    });

    let mediaFileCount = 0;
    const effectiveMediaCacheDir = store.getAccountMediaCacheDir(wxid, cfg.mediaCacheDir);
    if (includeMedia && effectiveMediaCacheDir && (await pathExistsAsync(effectiveMediaCacheDir))) {
      const seenKeys = new Set<string>();
      for (const chunk of db.iterateReferencedMediaUrlChunks(10_000)) {
        for (const u of chunk) {
          if (!isCacheableMediaPath(u)) continue;
          const hash = crypto.createHash("sha256").update(u).digest("hex");
          if (seenKeys.has(hash)) continue;
          seenKeys.add(hash);

          const binAbs = path.join(effectiveMediaCacheDir, `${hash}.bin`);
          const jsonAbs = path.join(effectiveMediaCacheDir, `${hash}.json`);
          const binStat = await fs.promises.stat(binAbs).catch(() => null);
          if (binStat && binStat.isFile()) {
            entries.push({
              archivePath: `media_cache/${hash}.bin`,
              sourcePath: binAbs,
              sizeBytes: binStat.size,
              mtimeSec: Math.floor(binStat.mtimeMs / 1000),
            });
            mediaFileCount += 1;
            const jsonStat = await fs.promises.stat(jsonAbs).catch(() => null);
            if (jsonStat && jsonStat.isFile()) {
              entries.push({
                archivePath: `media_cache/${hash}.json`,
                sourcePath: jsonAbs,
                sizeBytes: jsonStat.size,
                mtimeSec: Math.floor(jsonStat.mtimeMs / 1000),
              });
            }
            if (mediaFileCount >= MAX_MEDIA_CACHE_EXPORT_FILES) break;
          }
        }
        if (mediaFileCount >= MAX_MEDIA_CACHE_EXPORT_FILES) break;
        await yieldArchiveEventLoop();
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
      sizeBytes: manifestBuf.length,
      mtimeSec: nowSec,
    });

    async function* generateTarStream(): AsyncGenerator<Buffer> {
      try {
        for (const item of entries) {
          const size = item.sizeBytes;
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
    const outStream = streamPipeline(tarStream, gzip, () => {
      cleanup();
    });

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

async function readHeaderBytesAsync(filePath: string, length: number): Promise<Buffer> {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const hdr = Buffer.alloc(length);
    const { bytesRead } = await fh.read(hdr, 0, length, 0);
    return hdr.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function isGzipFileAsync(filePath: string): Promise<boolean> {
  const hdr = await readHeaderBytesAsync(filePath, 2);
  return hdr.length === 2 && hdr[0] === 0x1f && hdr[1] === 0x8b;
}

async function isSqliteFileAsync(filePath: string): Promise<boolean> {
  const hdr = await readHeaderBytesAsync(filePath, SQLITE_HEADER.length);
  return hdr.length === SQLITE_HEADER.length && hdr.equals(SQLITE_HEADER);
}

export async function isArchiveHeaderValidAsync(filePath: string): Promise<boolean> {
  try {
    return (await isGzipFileAsync(filePath)) || (await isSqliteFileAsync(filePath));
  } catch {
    return false;
  }
}



async function yieldArchiveEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function countFilesRecursiveAsync(dirPath: string): Promise<number> {
  if (!(await pathExistsAsync(dirPath))) return 0;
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
  if (!(await pathExistsAsync(srcDir))) return 0;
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
        if (overwrite || !(await pathExistsAsync(dst))) {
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
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "amicite-import-"));
  try {
    let manifest: ArchiveManifest | null = null;
    let sourceDbPath = "";
    let mediaDir = "";
    let mediaBytes = 0;

    if (await isGzipFileAsync(uploadedFilePath)) {
      opts.onProgress?.({
        phase: "unpacking",
        proc: 0.05,
        msg: "正在流式解压迁移包...",
      });
      await unpackTarArchiveToDir(uploadedFilePath, workDir, {
        maxTotalBytes: Math.min(DEFAULT_MAX_TAR_UNPACK_BYTES, await importBudget(workDir)),
        onMediaEntry: (size) => { mediaBytes += size; },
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
      if (await pathExistsAsync(manifestPath)) {
        const rawManifest = await fs.promises.readFile(manifestPath, "utf8");
        const parsed = JSON.parse(rawManifest) as Partial<ArchiveManifest>;
        if (parsed.format === "amicite-archive" && parsed.account?.wxid) {
          manifest = parsed as ArchiveManifest;
        }
      }
      sourceDbPath = path.join(workDir, "account.db");
      if (!(await pathExistsAsync(sourceDbPath))) {
        const fallbackDb = listFilesRecursive(workDir).find((f) => f.rel.endsWith(".db"));
        if (!fallbackDb) {
          throw new Error("迁移包中未找到有效的账号数据库（account.db）");
        }
        sourceDbPath = fallbackDb.abs;
      }
      mediaDir = path.join(workDir, "media_cache");
    } else if (await isSqliteFileAsync(uploadedFilePath)) {
      opts.onProgress?.({
        phase: "validating",
        proc: 0.25,
        msg: "正在校验 SQLite 数据库完整性...",
      });
      sourceDbPath = uploadedFilePath;
    } else {
      throw new Error("不支持的文件格式：请上传兰言迁移包（.tar.gz）或账号数据库（.db）");
    }

    if (!(await isSqliteFileAsync(sourceDbPath))) {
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

    const targetDbPath = store.getAccountDbPath(wxid);
    const dir = path.dirname(targetDbPath);
    await fs.promises.mkdir(dir, { recursive: true });
    const oldSize = (await fs.promises.stat(targetDbPath).catch((err) => {
      if (err.code !== "ENOENT") throw err;
      return null;
    }))?.size ?? 0;
    const dbBytes = (await fs.promises.stat(sourceDbPath)).size + oldSize;
    const targetMediaCacheDir = store.getAccountMediaCacheDir(wxid, cfg.mediaCacheDir);
    let sharedBytes = 0;
    if (mediaBytes && targetMediaCacheDir) {
      await fs.promises.mkdir(targetMediaCacheDir, { recursive: true });
      if ((await fs.promises.stat(targetMediaCacheDir)).dev !== (await fs.promises.stat(workDir)).dev) {
        await importBudget(targetMediaCacheDir, mediaBytes);
        if ((await fs.promises.stat(targetMediaCacheDir)).dev === (await fs.promises.stat(dir)).dev) {
          sharedBytes = mediaBytes;
        }
      }
    }
    await importBudget(dir, dbBytes + sharedBytes);
    const staging = await fs.promises.mkdtemp(path.join(dir, ".amicite-stage-"));
    const staged = path.join(staging, "account");
    try {
      await fs.promises.copyFile(sourceDbPath, staged, fs.constants.COPYFILE_FICLONE);
      const candidate = new AccountDb(staged);
      try {
        candidate.setMetaEntries({
          account_wxid: wxid, account_nickname: nickname, account_alias: alias, account_head: head,
        });
        if (manifest?.stars) candidate.restoreStarsBatch(manifest.stars);
        candidate.getSummary();
        if (!candidate.checkpointWal("TRUNCATE")) throw new Error("导入库 WAL 正忙");
      } finally {
        candidate.close();
      }
      inferAccountProfileFromDb(staged, wxid);
      await store.replaceAccountDb(wxid, staged, targetDbPath);
    } catch (err) {
      await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    const cleanup = fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    store.upsertAccountProfile({ wxid, nickname, alias, head, status: 0 });
    const openedDb = store.openAccountDb(wxid);
    using _lease = store.leaseAccountDb(wxid, openedDb);
    await cleanup;
    const finalSummary = openedDb.getSummary();
    store.updateAccountBackupStats(
      wxid,
      manifest?.account.last_backup_time ?? (finalSummary.last_time || Math.floor(Date.now() / 1000)),
      manifest?.account.last_backup_size ?? finalSummary.last_size
    );

    let mediaFilesRestored = 0;
    if (mediaDir && (await pathExistsAsync(mediaDir)) && targetMediaCacheDir) {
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
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
