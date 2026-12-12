import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqliteStore } from "../db/sqliteStore.js";
import {
  MAX_SCAN_DEPTH,
  normalizeWxBackupMediaUrl,
  normalizeWxBackupTimestamp,
  SKIP_SCAN_DIRS,
  toSafeNumber,
  type WxBackupScanAccount,
  type WxBackupScanResult,
} from "./wxBackupTypes.js";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");

function isSqliteFileHeader(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(SQLITE_HEADER.length);
    const read = fs.readSync(fd, buf, 0, SQLITE_HEADER.length, 0);
    return read === SQLITE_HEADER.length && buf.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function hasNonEmptyWalSidecar(xbPath: string): boolean {
  try {
    const st = fs.statSync(`${xbPath}-wal`);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function pruneStaleXbTempDirs(maxAgeMs = 2 * 60 * 60 * 1000): void {
  try {
    const tmpRoot = os.tmpdir();
    const cutoff = Date.now() - maxAgeMs;
    const entries = fs.readdirSync(tmpRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("amicite-xb-")) continue;
      const fullPath = path.join(tmpRoot, entry.name);
      try {
        const st = fs.statSync(fullPath);
        if (st.mtimeMs < cutoff) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {
        // ignore single stale temp directory cleanup error
      }
    }
  } catch {
    // ignore tmpdir scan error
  }
}

function openProbeAndWrapReadOnly(uriOrPath: string): {
  db: DatabaseSync;
  close: () => void;
} {
  const db = new DatabaseSync(uriOrPath, { readOnly: true, readBigInts: true });
  try {
    // Probe sqlite_master to confirm WAL/readability actually works on this mount
    db.prepare("SELECT name FROM sqlite_master LIMIT 1").get();
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
  return {
    db,
    close: () => {
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * 只读打开 `.xb` 数据库；若因只读挂载（如 `:ro` Docker 卷）导致直接打开失败，
 * 当不存在非空 `-wal` 时优先尝试 `?immutable=1` 零拷贝只读打开；
 * 仅在 `-wal` 有未合并数据时才复制到临时目录并连同 `-wal`/`-shm` 一起只读读取后自动清理。
 */
export function openWxBackupDbReadOnly(xbPath: string): {
  db: DatabaseSync;
  close: () => void;
} {
  try {
    return openProbeAndWrapReadOnly(xbPath);
  } catch {
    if (!hasNonEmptyWalSidecar(xbPath)) {
      try {
        const resolvedPath = path.resolve(xbPath);
        return openProbeAndWrapReadOnly(`file:${encodeURI(resolvedPath)}?immutable=1`);
      } catch {
        // fall back to temp-dir copy below
      }
    }

    pruneStaleXbTempDirs();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-xb-"));
    const baseName = path.basename(xbPath);
    const tmpXb = path.join(tmpDir, baseName);
    try {
      fs.copyFileSync(xbPath, tmpXb);
      for (const suffix of ["-wal", "-shm"]) {
        const srcSide = `${xbPath}${suffix}`;
        if (fs.existsSync(srcSide)) {
          try {
            fs.copyFileSync(srcSide, `${tmpXb}${suffix}`);
          } catch {
            // ignore optional WAL/SHM copy error
          }
        }
      }
      const db = new DatabaseSync(tmpXb, { readOnly: true, readBigInts: true });
      return {
        db,
        close: () => {
          try {
            db.close();
          } finally {
            try {
              fs.rmSync(tmpDir, { recursive: true, force: true });
            } catch {
              // ignore
            }
          }
        },
      };
    } catch (err) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }
}

function resolveMediaRootDir(accountDir: string): string {
  const absAcc = path.resolve(accountDir);
  const parent = path.dirname(absAcc);
  if (path.basename(parent).toLowerCase() === "wechatfiles") {
    return path.dirname(parent);
  }
  return parent;
}

function hasAnyMediaDir(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "media") return true;
      const nestedMedia = path.join(dirPath, entry.name, "media");
      if (fs.existsSync(nestedMedia)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function detectEncryptedBackupHint(rootDir: string, depth = 0): boolean {
  if (depth > 3) return false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && (entry.name === "Backup.db" || entry.name === "BAK_0_TEXT")) {
      return true;
    }
    if (entry.isDirectory() && !SKIP_SCAN_DIRS.has(entry.name)) {
      if (detectEncryptedBackupHint(path.join(rootDir, entry.name), depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function collectCandidateXbFiles(rootDir: string, depth = 0, out: string[] = []): string[] {
  if (depth > MAX_SCAN_DEPTH) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".xb")) {
      out.push(full);
    } else if (
      entry.isDirectory() &&
      !SKIP_SCAN_DIRS.has(entry.name) &&
      entry.name !== "BackupFiles" &&
      entry.name !== "MigrationFiles"
    ) {
      collectCandidateXbFiles(full, depth + 1, out);
    }
  }
  return out;
}

export function resolveWxBackupTargetWxid(
  store: SqliteStore,
  sourceWxid: string,
  alias?: string
): string {
  const canonical = store.resolveCanonicalWxid(sourceWxid);
  if (store.getUser(canonical)) return canonical;
  const cleanAlias = (alias || "").trim();
  if (cleanAlias) {
    const byAlias = store.findCanonicalByAlias(cleanAlias);
    if (byAlias) return byAlias.wxid;
  }
  return canonical;
}

function inspectXbAccount(xbPath: string, store: SqliteStore): WxBackupScanAccount | null {
  if (!isSqliteFileHeader(xbPath)) return null;
  const { db, close } = openWxBackupDbReadOnly(xbPath);
  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tables = new Set(tableRows.map((r) => r.name));
    if (!tables.has("wx_chat")) {
      return null;
    }

    let wxid = "";
    if (tables.has("wx_config")) {
      const cfgRow = db.prepare("SELECT wxid FROM wx_config WHERE wxid != '' LIMIT 1").get() as
        | { wxid?: string }
        | undefined;
      wxid = (cfgRow?.wxid || "").trim();
    }
    if (!wxid) {
      wxid = path.basename(xbPath, path.extname(xbPath)).trim();
    }
    if (!wxid) return null;

    let nickname = wxid;
    let alias = "";
    let head = "";
    let friendsCount = 0;
    if (tables.has("wx_friend")) {
      const fCnt = db.prepare("SELECT COUNT(*) AS c FROM wx_friend").get() as {
        c: number | bigint;
      };
      friendsCount = toSafeNumber(fCnt?.c);
      const selfRow = db
        .prepare("SELECT nickname, alias, small_head FROM wx_friend WHERE friend_id = ? LIMIT 1")
        .get(wxid) as { nickname?: string; alias?: string; small_head?: string } | undefined;
      if (selfRow) {
        nickname = (selfRow.nickname || "").trim() || wxid;
        alias = (selfRow.alias || "").trim();
        head =
          normalizeWxBackupMediaUrl(selfRow.small_head, wxid) || (selfRow.small_head || "").trim();
      }
    }

    let groupsCount = 0;
    if (tables.has("wx_group")) {
      const gCnt = db.prepare("SELECT COUNT(*) AS c FROM wx_group").get() as {
        c: number | bigint;
      };
      groupsCount = toSafeNumber(gCnt?.c);
    }

    const chatStats = db
      .prepare(`
        SELECT
          COUNT(*) AS messages_count,
          COUNT(DISTINCT session) AS sessions_count,
          MIN(create_time) AS min_t,
          MAX(create_time) AS max_t
        FROM wx_chat
      `)
      .get() as {
      messages_count: number | bigint;
      sessions_count: number | bigint;
      min_t: number | bigint | null;
      max_t: number | bigint | null;
    };

    let estimatedSize = fs.statSync(xbPath).size;
    if (tables.has("map")) {
      const infoRow = db
        .prepare("SELECT value FROM map WHERE key = 'backup_info:migration' LIMIT 1")
        .get() as { value?: string } | undefined;
      if (infoRow?.value) {
        try {
          const parsed = JSON.parse(infoRow.value) as { size?: number };
          if (typeof parsed.size === "number" && parsed.size > 0) {
            estimatedSize = Math.max(estimatedSize, parsed.size);
          }
        } catch {
          // ignore malformed map json
        }
      }
    }

    const accountDir = path.dirname(xbPath);
    const mediaRootDir = resolveMediaRootDir(accountDir);
    const hasBackupMedia = hasAnyMediaDir(path.join(accountDir, "BackupFiles"));
    const hasMigrationMedia = hasAnyMediaDir(path.join(accountDir, "MigrationFiles"));

    const resolvedWxid = resolveWxBackupTargetWxid(store, wxid, alias);
    const existingUser = store.getUser(resolvedWxid);
    const existingDb = store.findAccountDb(resolvedWxid);
    const existingSummary = existingDb ? existingDb.getSummary() : null;

    return {
      wxid,
      nickname,
      ...(alias ? { alias } : {}),
      ...(head ? { head } : {}),
      xb_path: xbPath,
      account_dir: accountDir,
      media_root_dir: mediaRootDir,
      sessions_count: toSafeNumber(chatStats.sessions_count),
      friends_count: friendsCount,
      groups_count: groupsCount,
      messages_count: toSafeNumber(chatStats.messages_count),
      first_msg_time: normalizeWxBackupTimestamp(chatStats.min_t),
      last_msg_time: normalizeWxBackupTimestamp(chatStats.max_t),
      estimated_size_bytes: estimatedSize,
      has_backup_media: hasBackupMedia,
      has_migration_media: hasMigrationMedia,
      already_exists: Boolean(existingUser || existingDb),
      existing_messages: existingSummary?.messages_count ?? 0,
    };
  } finally {
    close();
  }
}

/**
 * 扫描微备份文件夹（支持账号子目录、`WeChatFiles/` 目录及上层 `shares/` 目录），
 * 识别所有可迁移账号、消息概览与媒体目录情况。
 */
export function scanWxBackupFolder(folderPath: string, store: SqliteStore): WxBackupScanResult {
  const resolved = path.resolve((folderPath || "").trim());
  if (!folderPath || !folderPath.trim()) {
    throw new Error("请先输入或选择微备份数据目录路径");
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`目录不存在：${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (!st.isDirectory()) {
    throw new Error(`目标路径不是文件夹：${resolved}`);
  }

  const candidateXbs = collectCandidateXbFiles(resolved);
  const byWxid = new Map<string, WxBackupScanAccount>();
  const hints: string[] = [];

  for (const xbPath of candidateXbs) {
    try {
      const inspected = inspectXbAccount(xbPath, store);
      if (!inspected) continue;
      const prev = byWxid.get(inspected.wxid);
      if (!prev || inspected.messages_count > prev.messages_count) {
        byWxid.set(inspected.wxid, inspected);
      }
    } catch (err) {
      hints.push(
        `跳过无法读取的数据库 ${path.basename(xbPath)}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  const accounts = [...byWxid.values()].sort((a, b) => b.messages_count - a.messages_count);
  if (accounts.length === 0) {
    if (detectEncryptedBackupHint(resolved)) {
      hints.push(
        "检测到微信加密传输临时文件（Backup.db / BAK_0_TEXT），但未找到微备份已解析的 <wxid>.xb 数据库，请选择包含 .xb 文件的微备份账号目录或 shares 目录"
      );
    } else {
      hints.push("该目录下未发现有效的微备份数据库（<wxid>.xb）");
    }
  }

  return {
    folder_path: resolved,
    accounts,
    hints,
  };
}

/**
 * 扫描并校验微备份迁移目标与访问权限（可作为异步后台任务启动前的前置快速校验）。
 */
export function prepareWxBackupTargets(
  store: SqliteStore,
  opts: {
    folderPath: string;
    wxids?: string[];
    authorizeAccount?: (wxid: string) => void;
  }
): { folderPath: string; targets: WxBackupScanAccount[] } {
  const scan = scanWxBackupFolder(opts.folderPath, store);
  if (scan.accounts.length === 0) {
    throw new Error(scan.hints[0] || "未在指定目录下找到可导入的微备份账号数据");
  }

  const filterSet =
    Array.isArray(opts.wxids) && opts.wxids.length > 0
      ? new Set(opts.wxids.map((s) => s.trim()).filter(Boolean))
      : null;
  const targets = filterSet
    ? scan.accounts.filter((a) => filterSet.has(a.wxid))
    : scan.accounts;

  if (targets.length === 0) {
    throw new Error("未选中任何有效账号进行迁移");
  }

  for (const target of targets) {
    const resolved = resolveWxBackupTargetWxid(store, target.wxid, target.alias);
    opts.authorizeAccount?.(resolved);
    if (resolved !== target.wxid) {
      opts.authorizeAccount?.(target.wxid);
    }
  }

  return { folderPath: scan.folder_path, targets };
}

/**
 * 为尚未入库的新账号先创建最小账号壳信息，使首页卡片可立即呈现迁移进度。
 */
export function ensureWxBackupAccountShell(
  store: SqliteStore,
  target: WxBackupScanAccount
): string {
  const destWxid = resolveWxBackupTargetWxid(store, target.wxid, target.alias);
  if (destWxid !== target.wxid) {
    store.linkAccountAlias(target.wxid, destWxid, target.alias || "");
    return destWxid;
  }
  if (store.getUser(destWxid)) return destWxid;
  return store.upsertAccountProfile({
    wxid: destWxid,
    nickname: target.nickname || target.wxid,
    alias: target.alias || "",
    head: target.head || "",
    status: 0,
  });
}
