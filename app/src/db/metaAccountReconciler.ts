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

function pickCanonicalAccountRow<
  T extends {
    wxid: string;
    last_backup_size?: number;
    last_backup_time?: number;
    created_at?: string;
  }
>(
  ctx: Pick<MetaAccountReconcileContext, "findAccountDb" | "hasPassword">,
  candidates: T[]
): T {
  const scored = candidates.map((c) => {
    const db = ctx.findAccountDb(c.wxid);
    const summary = db?.getSummary();
    const msgCount = summary?.messages_count ?? 0;
    const sessCount = summary?.sessions_count ?? 0;
    const size = Math.max(Number(c.last_backup_size ?? 0), summary?.last_size ?? 0);
    const hasNativeWxid = c.wxid.startsWith("wxid_") ? 1 : 0;
    const hasPwd = ctx.hasPassword(c.wxid) ? 1 : 0;
    return { c, msgCount, sessCount, size, hasNativeWxid, hasPwd };
  });
  scored.sort((a, b) => {
    if (b.msgCount !== a.msgCount) return b.msgCount - a.msgCount;
    if (b.sessCount !== a.sessCount) return b.sessCount - a.sessCount;
    if (b.size !== a.size) return b.size - a.size;
    if (b.hasNativeWxid !== a.hasNativeWxid) return b.hasNativeWxid - a.hasNativeWxid;
    if (b.hasPwd !== a.hasPwd) return b.hasPwd - a.hasPwd;
    return String(a.c.created_at ?? "").localeCompare(String(b.c.created_at ?? ""));
  });
  return scored[0]!.c;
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
  if (rows.length === 0) return undefined;
  const best = pickCanonicalAccountRow(ctx, rows);
  return {
    wxid: best.wxid,
    nickname: best.nickname,
    alias: best.alias || undefined,
    head: best.head,
    status: Number(best.status),
    created_at: best.created_at,
  };
}

/**
 * 统一账号身份归一解析 SSOT：
 * 按 `account_aliases` 映射链 -> 已注册 `accounts.wxid` -> 微信号 `alias` 归并匹配
 * 的单一权威优先级解析 Canonical Wxid；当 `opts.linkOrMerge` 为 true 时同步建立别名链接或合并重复账号。
 */
export function resolveAccountIdentityImpl(
  ctx: MetaAccountReconcileContext,
  idOrDirName: string,
  aliasHint?: string,
  opts?: { linkOrMerge?: boolean }
): string {
  const cleanId = (idOrDirName || "").trim();
  if (!cleanId) return "";

  let canonical = resolveCanonicalWxidImpl(ctx, cleanId);
  const cleanAlias = (aliasHint ?? "").trim();

  if (aliasHint !== undefined) {
    if (opts?.linkOrMerge) {
      if (canonical === cleanId && cleanAlias) {
        const matched = findCanonicalByAliasImpl(ctx, cleanAlias);
        if (matched && matched.wxid !== cleanId) {
          if (ctx.getUser(cleanId)) {
            mergeAccountIntoImpl(ctx, cleanId, matched.wxid);
          } else {
            linkAccountAliasImpl(ctx, cleanId, matched.wxid, cleanAlias);
          }
          canonical = matched.wxid;
        }
      }
      return canonical;
    }
    if (ctx.getUser(canonical)) {
      return canonical;
    }
    if (cleanAlias) {
      const matched = findCanonicalByAliasImpl(ctx, cleanAlias);
      if (matched) return matched.wxid;
    }
    return canonical;
  }

  if (canonical !== cleanId || ctx.getUser(canonical)) {
    return canonical;
  }
  const matched = findCanonicalByAliasImpl(ctx, cleanId);
  if (matched) {
    if (opts?.linkOrMerge && matched.wxid !== cleanId) {
      linkAccountAliasImpl(ctx, cleanId, matched.wxid, matched.alias || cleanId);
    }
    return matched.wxid;
  }
  return canonical;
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
    const dstDb = ctx.findAccountDb(dst);
    const dstSummary = dstDb?.getSummary();
    const dstHasData = Boolean(
      dstDb && ((dstSummary?.messages_count ?? 0) > 0 || (dstSummary?.sessions_count ?? 0) > 0)
    );
    if (!dstHasData) {
      srcDb.checkpointWal("TRUNCATE");
      const srcDbPath = ctx.getAccountDbPath(src);
      const dstDbPath = ctx.getAccountDbPath(dst);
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

export function reconcileDuplicateAccountsByAliasImpl(
  ctx: MetaAccountReconcileContext
): Array<{
  sourceWxid: string;
  canonicalWxid: string;
  alias: string;
}> {
  const rows = ctx
    .metaStmt(
      "SELECT wxid, nickname, alias, head, status, last_backup_time, last_backup_size, created_at FROM accounts WHERE TRIM(alias) != '' ORDER BY created_at ASC"
    )
    .all() as Array<{
    wxid: string;
    nickname: string;
    alias: string;
    head: string;
    status: number;
    last_backup_time: number;
    last_backup_size: number;
    created_at: string;
  }>;

  const byAlias = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = normalizeAliasKey(r.alias);
    if (!key) continue;
    let list = byAlias.get(key);
    if (!list) {
      list = [];
      byAlias.set(key, list);
    }
    list.push(r);
  }

  const merged: Array<{ sourceWxid: string; canonicalWxid: string; alias: string }> = [];
  for (const group of byAlias.values()) {
    if (group.length < 2) continue;
    const canonical = pickCanonicalAccountRow(ctx, group);
    for (const item of group) {
      if (item.wxid === canonical.wxid) continue;
      if (mergeAccountIntoImpl(ctx, item.wxid, canonical.wxid)) {
        merged.push({
          sourceWxid: item.wxid,
          canonicalWxid: canonical.wxid,
          alias: canonical.alias || item.alias,
        });
      }
    }
  }
  return merged;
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
  let targetWxid = resolveCanonicalWxidImpl(ctx, user.wxid);
  const incomingAlias = (user.alias ?? "").trim();
  if (incomingAlias) {
    const sameAliasUser = findCanonicalByAliasImpl(ctx, incomingAlias);
    if (sameAliasUser && sameAliasUser.wxid !== targetWxid) {
      const curUser = ctx.getUser(targetWxid);
      if (!curUser) {
        linkAccountAliasImpl(ctx, user.wxid, sameAliasUser.wxid, incomingAlias);
        targetWxid = sameAliasUser.wxid;
      } else {
        const chosen = pickCanonicalAccountRow(ctx, [curUser, sameAliasUser]);
        if (chosen.wxid === sameAliasUser.wxid) {
          mergeAccountIntoImpl(ctx, targetWxid, sameAliasUser.wxid);
          linkAccountAliasImpl(ctx, user.wxid, sameAliasUser.wxid, incomingAlias);
          targetWxid = sameAliasUser.wxid;
        } else {
          mergeAccountIntoImpl(ctx, sameAliasUser.wxid, targetWxid);
        }
      }
    }
  }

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
