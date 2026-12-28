import fs from "node:fs";
import path from "node:path";
import type { StatementSync } from "node:sqlite";
import type { AccountDb } from "./accountDb.js";
import { moveFileCrossDevice } from "./metaStorageOps.js";
import type { StoredMessage, User } from "./types.js";

function normalizeAliasKey(alias?: string): string {
  return (alias ?? "").trim().toLowerCase();
}

function avatarQualityRank(url?: string): number {
  const s = (url ?? "").trim();
  if (!s) return -1;
  if (/^https?:\/\//i.test(s)) return 3;
  if (s.startsWith("/WeChatFiles/") || s.startsWith("/api/")) return 2;
  return 1;
}

export function pickBetterAvatarUrl(next?: string, current?: string): string {
  const a = (next ?? "").trim();
  const b = (current ?? "").trim();
  if (!a) return b;
  if (!b) return a;
  return avatarQualityRank(a) >= avatarQualityRank(b) ? a : b;
}

export interface MetaAccountReconcileContext {
  metaStmt: (sql: string) => StatementSync;
  findAccountDb: (wxid: string) => AccountDb | undefined;
  openAccountDb: (wxid: string) => AccountDb;
  leaseAccountDb: (wxid: string, db: AccountDb) => Disposable & { release(): void };
  closeAccountDbHandle: (wxid: string) => void;
  getAccountDbPath: (wxid: string) => string;
  getAccountStorageDir: (wxid: string) => string;
  resolveDbLocationForDir: (
    wxid: string,
    targetDir: string
  ) => { absPath: string; storedDbFile: string };
  hasPassword: (wxid: string) => boolean;
  deletePassword: (wxid: string) => void;
  getKV: (key: string) => string;
  setKV: (key: string, value: string) => void;
  getUser: (wxid: string) => User | undefined;
  deleteUser: (wxid: string) => boolean;
  deleteBackup: (wxid: string) => boolean;
  clearAccountStars: (wxid: string) => void;
}

export function resolveCanonicalWxidImpl(
  ctx: Pick<MetaAccountReconcileContext, "metaStmt">,
  wxid: string
): string {
  let cur = (wxid || "").trim();
  if (!cur) return "";
  const visited = new Set<string>([cur]);
  for (let i = 0; i < 5; i += 1) {
    const row = ctx
      .metaStmt("SELECT canonical_wxid FROM account_aliases WHERE alias_wxid = ? LIMIT 1")
      .get(cur) as { canonical_wxid?: string } | undefined;
    const next = (row?.canonical_wxid || "").trim();
    if (!next || visited.has(next)) break;
    visited.add(next);
    cur = next;
  }
  return cur;
}

export function getRemoteAliasesForCanonicalImpl(
  ctx: Pick<MetaAccountReconcileContext, "metaStmt">,
  canonicalWxid: string
): string[] {
  const clean = (canonicalWxid || "").trim();
  if (!clean) return [];
  const rows = ctx
    .metaStmt(
      "SELECT alias_wxid FROM account_aliases WHERE canonical_wxid = ? ORDER BY updated_at DESC"
    )
    .all(clean) as Array<{ alias_wxid: string }>;
  return rows.map((r) => r.alias_wxid).filter(Boolean);
}

export function linkAccountAliasImpl(
  ctx: Pick<MetaAccountReconcileContext, "metaStmt">,
  aliasWxid: string,
  canonicalWxid: string,
  aliasName = ""
): void {
  const alias = (aliasWxid || "").trim();
  const canonical = resolveCanonicalWxidImpl(ctx, canonicalWxid);
  if (!alias || !canonical || alias === canonical) return;
  const nowSec = Math.floor(Date.now() / 1000);
  ctx.metaStmt(`
    INSERT INTO account_aliases (alias_wxid, canonical_wxid, alias_name, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(alias_wxid) DO UPDATE SET
      canonical_wxid = excluded.canonical_wxid,
      alias_name = CASE WHEN excluded.alias_name != '' THEN excluded.alias_name ELSE account_aliases.alias_name END,
      updated_at = excluded.updated_at
  `).run(alias, canonical, aliasName.trim(), nowSec);
  ctx
    .metaStmt(
      "UPDATE account_aliases SET canonical_wxid = ?, updated_at = ? WHERE canonical_wxid = ?"
    )
    .run(canonical, nowSec, alias);
}

export function clearAccountAliasesImpl(
  ctx: Pick<MetaAccountReconcileContext, "metaStmt">,
  wxid: string
): void {
  const clean = (wxid || "").trim();
  if (!clean) return;
  ctx
    .metaStmt("DELETE FROM account_aliases WHERE alias_wxid = ? OR canonical_wxid = ?")
    .run(clean, clean);
}

export function findCanonicalByAliasImpl(
  ctx: Pick<MetaAccountReconcileContext, "metaStmt" | "findAccountDb" | "hasPassword">,
  alias: string
): User | undefined {
  const norm = normalizeAliasKey(alias);
  if (!norm) return undefined;
  const rows = ctx
    .metaStmt(
      "SELECT wxid, nickname, alias, head, status, last_backup_time, last_backup_size, created_at FROM accounts WHERE LOWER(TRIM(alias)) = ? ORDER BY last_backup_size DESC, last_backup_time DESC, created_at ASC"
    )
    .all(norm) as Array<{
    wxid: string;
    nickname: string;
    alias: string;
    head: string;
    status: number;
    last_backup_time: number;
    last_backup_size: number;
    created_at: string;
  }>;
  const [best] = rows;
  if (!best || rows.length !== 1) return undefined;
  return {
    wxid: best.wxid,
    nickname: best.nickname,
    alias: best.alias || undefined,
    head: best.head,
    status: Number(best.status),
    created_at: best.created_at,
  };
}

/** 写入、导入及协议同步只信任已有的 wxid 映射。目录名查询保留唯一别名只读兼容。 */
export function resolveAccountIdentityImpl(
  ctx: MetaAccountReconcileContext,
  idOrDirName: string,
  aliasHint?: string,
  opts?: { linkOrMerge?: boolean }
): string {
  const id = (idOrDirName || "").trim();
  const canonical = resolveCanonicalWxidImpl(ctx, id);
  if (!id || canonical !== id || aliasHint !== undefined || opts?.linkOrMerge || ctx.getUser(id)) {
    return canonical;
  }
  return findCanonicalByAliasImpl(ctx, id)?.wxid ?? id;
}

export function mergeAccountIntoImpl(
  ctx: MetaAccountReconcileContext,
  sourceWxid: string,
  targetWxid: string
): boolean {
  const src = (sourceWxid || "").trim();
  const dst = resolveCanonicalWxidImpl(ctx, targetWxid);
  if (!src || !dst || src === dst) return false;
  const dstUser = ctx.getUser(dst);
  if (!dstUser) return false;
  const srcUser = ctx.getUser(src);

  // 1. Merge SQLite AccountDb (messages, sessions, members, history, watermarks)
  const srcDb = ctx.findAccountDb(src);
  const srcSummary = srcDb?.getSummary();
  const srcHasData = Boolean(
    srcDb && ((srcSummary?.messages_count ?? 0) > 0 || (srcSummary?.sessions_count ?? 0) > 0)
  );
  if (srcHasData && srcDb) {
    using sourceLease = ctx.leaseAccountDb(src, srcDb);
    const dstDb = ctx.findAccountDb(dst);
    const dstSummary = dstDb?.getSummary();
    const dstHasData = Boolean(
      dstDb && ((dstSummary?.messages_count ?? 0) > 0 || (dstSummary?.sessions_count ?? 0) > 0)
    );
    if (!dstHasData) {
      if (!srcDb.checkpointWal("TRUNCATE")) throw new Error("数据库 WAL 正忙，已取消迁移");
      const srcDbPath = ctx.getAccountDbPath(src);
      const dstDbPath = ctx.getAccountDbPath(dst);
      sourceLease.release();
      ctx.closeAccountDbHandle(src);
      ctx.closeAccountDbHandle(dst);
      if (fs.existsSync(srcDbPath)) {
        fs.mkdirSync(path.dirname(dstDbPath), { recursive: true });
        moveFileCrossDevice(srcDbPath, dstDbPath);
      }
      ctx.deleteBackup(src);
      const movedDb = ctx.openAccountDb(dst);
      movedDb.reassignMessageSpeaker(src, dst);
      movedDb.setMetaEntries({ account_wxid: dst });
    } else if (dstDb) {
      const srcSessions = srcDb.exportRawSessionsForMerge();
      if (srcSessions.length > 0) {
        dstDb.upsertSessions(srcSessions);
      }
      for (const s of srcSessions) {
        if (s.isgroup) {
          const members = srcDb.queryGroupMembers(s.wxid);
          if (members.length > 0) {
            dstDb.upsertGroupMembers(s.wxid, members);
          }
        }
        const batch: StoredMessage[] = [];
        for (const msg of srcDb.iterateExportSessionMessages(s.wxid, { order: "asc" })) {
          batch.push(msg.speak === src ? { ...msg, speak: dst } : msg);
          if (batch.length >= 2000) {
            dstDb.upsertMessagesBatch(dst, s.wxid, batch.splice(0, batch.length));
          }
        }
        if (batch.length > 0) {
          dstDb.upsertMessagesBatch(dst, s.wxid, batch);
        }
      }
      for (const hist of srcDb.getBackupHistory(100)) {
        dstDb.addBackupHistory(hist);
      }
      for (const [sessWxid, wm] of srcDb.getAllSyncWatermarks().entries()) {
        dstDb.upsertSyncWatermark({ sess_wxid: sessWxid, ...wm });
      }
      dstDb.checkpointWal("PASSIVE");
      sourceLease.release();
      ctx.deleteBackup(src);
    }
  } else {
    ctx.deleteBackup(src);
  }

  // 2. Merge stars_index
  ctx.metaStmt(`
    INSERT OR IGNORE INTO stars_index (account_wxid, sess_wxid, msg_id)
    SELECT ?, sess_wxid, msg_id FROM stars_index WHERE account_wxid = ?
  `).run(dst, src);
  ctx.clearAccountStars(src);

  // 3. Merge password if target lacks one
  if (!ctx.hasPassword(dst) && ctx.hasPassword(src)) {
    const pwdRow = ctx
      .metaStmt("SELECT pwd_hash, updated_at FROM account_passwords WHERE wxid = ?")
      .get(src) as { pwd_hash: string; updated_at: number } | undefined;
    if (pwdRow?.pwd_hash) {
      ctx
        .metaStmt(
          "INSERT OR REPLACE INTO account_passwords (wxid, pwd_hash, updated_at) VALUES (?, ?, ?)"
        )
        .run(dst, pwdRow.pwd_hash, pwdRow.updated_at);
    }
  }
  ctx.deletePassword(src);

  // 4. Merge KV metadata (converge legacy backup_path:<wxid> into single user_path:<wxid>)
  const srcMediaRoot = ctx.getKV(`media_root:${src}`);
  if (srcMediaRoot) {
    if (!ctx.getKV(`media_root:${dst}`)) {
      ctx.setKV(`media_root:${dst}`, srcMediaRoot);
    }
    ctx.metaStmt("DELETE FROM kv WHERE k = ?").run(`media_root:${src}`);
  }
  const srcStoragePath = ctx.getKV(`user_path:${src}`) || ctx.getKV(`backup_path:${src}`);
  if (srcStoragePath) {
    if (!ctx.getKV(`user_path:${dst}`)) {
      ctx.setKV(`user_path:${dst}`, srcStoragePath);
    }
    ctx.metaStmt("DELETE FROM kv WHERE k = ?").run(`user_path:${src}`);
    ctx.metaStmt("DELETE FROM kv WHERE k = ?").run(`backup_path:${src}`);
  }
  ctx.metaStmt("DELETE FROM kv WHERE k = ?").run(`backup_path:${dst}`);
  ctx.metaStmt("DELETE FROM kv WHERE k = ?").run(`last_sync_at:${src}`);

  // 5. Merge profile stats, avatar, status & link alias
  const srcMetaRow = ctx
    .metaStmt("SELECT last_backup_time, last_backup_size FROM accounts WHERE wxid = ?")
    .get(src) as { last_backup_time?: number; last_backup_size?: number } | undefined;
  const dstMetaRow = ctx
    .metaStmt("SELECT last_backup_time, last_backup_size FROM accounts WHERE wxid = ?")
    .get(dst) as { last_backup_time?: number; last_backup_size?: number } | undefined;

  const mergedNickname =
    (dstUser.nickname && dstUser.nickname !== dst ? dstUser.nickname : srcUser?.nickname) ||
    dstUser.nickname ||
    dst;
  const mergedAlias = (dstUser.alias || srcUser?.alias || "").trim();
  const mergedHead = pickBetterAvatarUrl(srcUser?.head, dstUser.head);
  const mergedStatus = dstUser.status === 1 || srcUser?.status === 1 ? 1 : 0;
  const mergedTime = Math.max(
    Number(dstMetaRow?.last_backup_time ?? 0),
    Number(srcMetaRow?.last_backup_time ?? 0)
  );
  const mergedSize = Math.max(
    Number(dstMetaRow?.last_backup_size ?? 0),
    Number(srcMetaRow?.last_backup_size ?? 0)
  );

  ctx.metaStmt(`
    UPDATE accounts
    SET nickname = ?, alias = ?, head = ?, status = ?, last_backup_time = ?, last_backup_size = ?
    WHERE wxid = ?
  `).run(mergedNickname, mergedAlias, mergedHead, mergedStatus, mergedTime, mergedSize, dst);

  const existingDstDb = ctx.findAccountDb(dst);
  if (existingDstDb) {
    existingDstDb.setMetaEntries({
      account_wxid: dst,
      account_nickname: mergedNickname,
      account_alias: mergedAlias,
      account_head: mergedHead,
    });
  }

  linkAccountAliasImpl(ctx, src, dst, mergedAlias);
  ctx.deleteUser(src);
  return true;
}

/** 兼容旧调用方。微信号可更改和复用，不能据此建立映射或删除分库。 */
export function reconcileDuplicateAccountsByAliasImpl(
  _ctx: MetaAccountReconcileContext
): Array<{ sourceWxid: string; canonicalWxid: string; alias: string }> {
  return [];
}

export function upsertAccountProfileImpl(
  ctx: MetaAccountReconcileContext,
  user: {
    wxid: string;
    nickname?: string;
    alias?: string;
    head?: string;
    status?: number;
  }
): string {
  if (!user.wxid) return "";
  const targetWxid = resolveCanonicalWxidImpl(ctx, user.wxid);
  const incomingAlias = (user.alias ?? "").trim();
  const existingUser = ctx.getUser(targetWxid);
  const effectiveHead = pickBetterAvatarUrl(user.head, existingUser?.head);
  ctx.metaStmt(`
    INSERT INTO accounts (wxid, nickname, alias, head, status, db_file, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(wxid) DO UPDATE SET
      nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE accounts.nickname END,
      alias = CASE WHEN excluded.alias != '' THEN excluded.alias ELSE accounts.alias END,
      head = CASE WHEN excluded.head != '' THEN excluded.head ELSE accounts.head END,
      status = excluded.status
  `).run(
    targetWxid,
    user.nickname ?? "",
    incomingAlias,
    effectiveHead,
    Number(user.status ?? 0),
    ctx.resolveDbLocationForDir(targetWxid, ctx.getAccountStorageDir(targetWxid)).storedDbFile,
    new Date().toISOString()
  );
  const existingDb = ctx.findAccountDb(targetWxid);
  if (existingDb) {
    existingDb.setMetaEntries({
      account_wxid: targetWxid,
      ...(user.nickname ? { account_nickname: user.nickname } : {}),
      ...(incomingAlias ? { account_alias: incomingAlias } : {}),
      ...(effectiveHead ? { account_head: effectiveHead } : {}),
    });
  }
  return targetWxid;
}
