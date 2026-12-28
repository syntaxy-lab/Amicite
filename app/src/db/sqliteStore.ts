import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { readCookieSecretEnv } from "../core/config.js";
import { SQLITE_BUSY_TIMEOUT_MS } from "../shared/constants.js";
import { AccountDb, checkpointDatabase } from "./accountDb.js";
import {
  hashPasswordAsync,
  safeAccountDbRelativePath,
  verifyPasswordHashAsync,
  withTransaction,
} from "./helpers.js";
import {
  clearAccountAliasesImpl,
  findCanonicalByAliasImpl,
  getRemoteAliasesForCanonicalImpl,
  linkAccountAliasImpl,
  type MetaAccountReconcileContext,
  mergeAccountIntoImpl,
  reconcileDuplicateAccountsByAliasImpl,
  resolveAccountIdentityImpl,
  resolveCanonicalWxidImpl,
  upsertAccountProfileImpl,
} from "./metaAccountReconciler.js";
import {
  getHealthStatsImpl,
  type MetaStorageContext,
  migrateAccountStorageAsyncImpl,
  syncOrphanAccountDbsImpl,
} from "./metaStorageOps.js";
import type { DbHealthInfo, User } from "./types.js";
import { OldPasswordError } from "./types.js";

const DEFAULT_MAX_OPEN_ACCOUNTS = 8;

/**
 * 生产级双层 SQLite 存储引擎：
 * - meta.db：全局配置、scrypt 访问密码哈希、账号索引、Cookie 密钥
 * - accounts/<hash>.db：按账号物理分库（SQLite WAL + FTS5 + 预聚合统计），LRU 句柄池管理
 */
export class SqliteStore {
  readonly dataDir: string;
  readonly metaDbPath: string;
  private readonly metaDb: DatabaseSync;
  private readonly metaStmts = new Map<string, StatementSync>();
  private readonly accountPool = new Map<string, AccountDb>();
  private readonly ignoredOrphanFiles = new Map<string, number>();
  private readonly migratingAccounts = new Set<string>();
  private readonly migratingDbAccounts = new Set<string>();
  private readonly maxOpenAccounts: number;
  private lastOrphanSyncAt = 0;

  private constructor(dataDir: string, maxOpenAccounts = DEFAULT_MAX_OPEN_ACCOUNTS) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, "accounts"), { recursive: true });
    this.metaDbPath = path.join(this.dataDir, "meta.db");
    this.maxOpenAccounts = maxOpenAccounts;

    this.metaDb = new DatabaseSync(this.metaDbPath, { timeout: SQLITE_BUSY_TIMEOUT_MS });
    this.metaDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
    `);
    this.initMetaSchema();
    this.syncOrphanAccountDbs();
  }

  static open(dir: string, opts?: { maxOpenAccounts?: number }): SqliteStore {
    return new SqliteStore(dir, opts?.maxOpenAccounts ?? DEFAULT_MAX_OPEN_ACCOUNTS);
  }

  private metaStmt(sql: string): StatementSync {
    let s = this.metaStmts.get(sql);
    if (!s) {
      s = this.metaDb.prepare(sql);
      this.metaStmts.set(sql, s);
    }
    return s;
  }

  private initMetaSchema(): void {
    this.metaDb.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS account_passwords (
        wxid TEXT PRIMARY KEY,
        pwd_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS accounts (
        wxid TEXT PRIMARY KEY,
        nickname TEXT NOT NULL DEFAULT '',
        alias TEXT NOT NULL DEFAULT '',
        head TEXT NOT NULL DEFAULT '',
        status INTEGER NOT NULL DEFAULT 0,
        last_backup_time INTEGER NOT NULL DEFAULT 0,
        last_backup_size INTEGER NOT NULL DEFAULT 0,
        db_file TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stars_index (
        account_wxid TEXT NOT NULL,
        sess_wxid TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        PRIMARY KEY (account_wxid, sess_wxid, msg_id)
      );

      CREATE TABLE IF NOT EXISTS account_aliases (
        alias_wxid TEXT PRIMARY KEY,
        canonical_wxid TEXT NOT NULL,
        alias_name TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
    `);
  }

  private getStorageCtx(): MetaStorageContext {
    return {
      dataDir: this.dataDir,
      metaDbPath: this.metaDbPath,
      metaStmt: (sql) => this.metaStmt(sql),
      accountPool: this.accountPool,
      ignoredOrphanFiles: this.ignoredOrphanFiles,
      getKV: (key) => this.getKV(key),
      setKV: (key, value) => this.setKV(key, value),
      getAccountStorageDir: (wxid) => this.getAccountStorageDir(wxid),
      hasCustomAccountStorageDir: (wxid) => this.hasCustomAccountStorageDir(wxid),
      getAccountMediaCacheDir: (wxid, def) => this.getAccountMediaCacheDir(wxid, def),
      getAccountDbPath: (wxid) => this.getAccountDbPath(wxid),
      resolveDbLocationForDir: (wxid, dir) => this.resolveDbLocationForDir(wxid, dir),
      findAccountDb: (wxid) => this.findAccountDb(wxid),
      closeAccountDbHandle: (wxid) => this.closeAccountDbHandle(wxid),
      beginDbMove: (wxid) => {
        this.migratingDbAccounts.add(wxid);
      },
      endDbMove: (wxid) => {
        this.migratingDbAccounts.delete(wxid);
      },
      listUsers: () => this.listUsers(),
    };
  }

  private getReconcileCtx(): MetaAccountReconcileContext {
    return {
      metaStmt: (sql) => this.metaStmt(sql),
      findAccountDb: (wxid) => this.findAccountDb(wxid),
      openAccountDb: (wxid) => this.openAccountDb(wxid),
      leaseAccountDb: (wxid, db) => this.leaseAccountDb(wxid, db),
      closeAccountDbHandle: (wxid) => this.closeAccountDbHandle(wxid),
      getAccountDbPath: (wxid) => this.getAccountDbPath(wxid),
      getAccountStorageDir: (wxid) => this.getAccountStorageDir(wxid),
      resolveDbLocationForDir: (wxid, dir) => this.resolveDbLocationForDir(wxid, dir),
      hasPassword: (wxid) => this.hasPassword(wxid),
      deletePassword: (wxid) => this.deletePassword(wxid),
      getKV: (key) => this.getKV(key),
      setKV: (key, value) => this.setKV(key, value),
      getUser: (wxid) => this.getUser(wxid),
      deleteUser: (wxid) => this.deleteUser(wxid),
      deleteBackup: (wxid) => this.deleteBackup(wxid),
      clearAccountStars: (wxid) => this.clearAccountStars(wxid),
    };
  }

  getAccountStorageDir(wxid: string): string {
    const userScoped = wxid ? this.getKV(`user_path:${wxid}`).trim() : "";
    const legacyBackup = wxid && !userScoped ? this.getKV(`backup_path:${wxid}`).trim() : "";
    const globalPath = this.getKV("backup_path").trim();
    const raw = userScoped || legacyBackup || globalPath;
    return raw ? path.resolve(raw) : "";
  }

  hasCustomAccountStorageDir(wxid: string): boolean {
    if (!wxid) return false;
    return Boolean(
      this.getKV(`user_path:${wxid}`).trim() || this.getKV(`backup_path:${wxid}`).trim()
    );
  }

  getAccountMediaCacheDir(wxid: string, defaultMediaCacheDir?: string): string {
    const customDir = this.getAccountStorageDir(wxid);
    if (customDir) {
      return path.join(customDir, "media_cache");
    }
    return defaultMediaCacheDir ? path.resolve(defaultMediaCacheDir) : "";
  }

  getAllConfiguredStorageDirs(): string[] {
    const rows = this.metaStmt(
      "SELECT v FROM kv WHERE (k LIKE 'user_path:%' OR k LIKE 'backup_path:%' OR k LIKE 'media_root:%' OR k = 'backup_path') AND v != ''"
    ).all() as Array<{ v: string }>;
    const dirs = new Set<string>();
    for (const r of rows) {
      const trimmed = r.v.trim();
      if (trimmed) dirs.add(path.resolve(trimmed));
    }
    return [...dirs];
  }

  resolveDbLocationForDir(
    wxid: string,
    targetDir: string
  ): { absPath: string; storedDbFile: string } {
    const defaultRel = safeAccountDbRelativePath(wxid);
    if (!targetDir) {
      return {
        absPath: path.resolve(this.dataDir, defaultRel),
        storedDbFile: defaultRel,
      };
    }
    const resolvedDir = path.resolve(targetDir);
    const absPath = path.join(resolvedDir, path.basename(defaultRel));
    return {
      absPath,
      storedDbFile: absPath,
    };
  }

  getAccountDbPath(wxid: string): string {
    const row = this.metaStmt("SELECT db_file FROM accounts WHERE wxid = ?").get(wxid) as
      | { db_file: string }
      | undefined;
    if (row?.db_file) {
      return path.resolve(this.dataDir, row.db_file);
    }
    return this.resolveDbLocationForDir(wxid, this.getAccountStorageDir(wxid)).absPath;
  }

  async migrateAccountStorageAsync(
    wxid: string,
    rawNextDir: string,
    defaultMediaCacheDir?: string
  ): Promise<{ path: string; dbPath: string; mediaCacheDir: string; migrated: boolean }> {
    if (this.accountDbBusy(wxid)) {
      throw new Error("账号存储目录正在迁移中，请稍后再试");
    }
    this.migratingAccounts.add(wxid);
    try {
      return await migrateAccountStorageAsyncImpl(
        this.getStorageCtx(),
        wxid,
        rawNextDir,
        defaultMediaCacheDir
      );
    } finally {
      this.migratingAccounts.delete(wxid);
    }
  }

  findAccountDb(wxid: string): AccountDb | undefined {
    if (this.migratingDbAccounts.has(wxid)) {
      return undefined;
    }
    const existing = this.accountPool.get(wxid);
    if (existing) {
      this.touchAccountHandle(wxid, existing);
      return existing;
    }
    const dbPath = this.getAccountDbPath(wxid);
    if (!fs.existsSync(dbPath)) {
      return undefined;
    }
    return this.openNewAccountHandle(wxid, dbPath);
  }

  openAccountDb(wxid: string): AccountDb {
    if (this.migratingDbAccounts.has(wxid)) {
      throw new Error("账号存储目录正在迁移中，请稍后再试");
    }
    const existing = this.accountPool.get(wxid);
    if (existing) {
      this.touchAccountHandle(wxid, existing);
      return existing;
    }
    return this.openNewAccountHandle(wxid, this.getAccountDbPath(wxid));
  }

  private touchAccountHandle(wxid: string, handle: AccountDb): void {
    this.accountPool.delete(wxid);
    this.accountPool.set(wxid, handle);
    handle.lastUsedAt = Date.now();
  }

  private readStarsIndexByAccount(wxid: string): Record<string, string[]> {
    const rows = this.metaStmt(
      "SELECT sess_wxid, msg_id FROM stars_index WHERE account_wxid = ?"
    ).all(wxid) as Array<{ sess_wxid: string; msg_id: string }>;
    const grouped: Record<string, string[]> = {};
    for (const r of rows) {
      (grouped[r.sess_wxid] ??= []).push(r.msg_id);
    }
    return grouped;
  }

  private syncStarsIndexFromAccountDb(wxid: string, accDb: AccountDb): void {
    if (!wxid) return;
    const grouped = accDb.getAllStarredBySession();
    const deleteAll = this.metaStmt("DELETE FROM stars_index WHERE account_wxid = ?");
    const insertOne = this.metaStmt(
      "INSERT OR IGNORE INTO stars_index (account_wxid, sess_wxid, msg_id) VALUES (?, ?, ?)"
    );
    withTransaction(this.metaDb, () => {
      deleteAll.run(wxid);
      for (const [sessWxid, msgIds] of Object.entries(grouped)) {
        if (!sessWxid) continue;
        for (const msgId of msgIds) {
          if (msgId) insertOne.run(wxid, sessWxid, msgId);
        }
      }
    });
  }

  private openNewAccountHandle(wxid: string, dbPath: string): AccountDb {
    this.trimAccountPool(this.maxOpenAccounts - 1);
    const accDb = new AccountDb(dbPath);
    this.accountPool.set(wxid, accDb);
    const profile = this.getUser(wxid);
    if (profile) {
      accDb.setMetaEntries({
        account_wxid: profile.wxid,
        ...(profile.nickname ? { account_nickname: profile.nickname } : {}),
        ...(profile.alias !== undefined ? { account_alias: profile.alias } : {}),
        ...(profile.head !== undefined ? { account_head: profile.head } : {}),
      });
    } else {
      accDb.setMetaEntries({ account_wxid: wxid });
    }
    accDb.reconcileStarsWithIndex(this.readStarsIndexByAccount(wxid));
    this.syncStarsIndexFromAccountDb(wxid, accDb);
    return accDb;
  }

  private readonly leases = new Map<string, number>();

  // A leased handle may span awaits. Temporarily exceed the LRU limit if all are busy.
  leaseAccountDb(wxid: string, db: AccountDb) {
    if (this.accountPool.get(wxid) !== db) throw new Error("账号数据库句柄已失效");
    this.leases.set(wxid, (this.leases.get(wxid) ?? 0) + 1);
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      const refs = this.leases.get(wxid)! - 1;
      if (refs) this.leases.set(wxid, refs);
      else this.leases.delete(wxid);
      this.trimAccountPool(this.maxOpenAccounts);
    };
    return { db, release, [Symbol.dispose]: release };
  }

  private trimAccountPool(limit: number): void {
    for (const id of this.accountPool.keys()) {
      if (this.accountPool.size <= limit) break;
      if (!this.leases.has(id)) this.closeAccountDbHandle(id);
    }
  }

  closeAccountDbHandle(wxid: string): void {
    if (this.leases.has(wxid)) throw new Error("账号数据库使用中，请稍后再试");
    const open = this.accountPool.get(wxid);
    if (open) {
      this.accountPool.delete(wxid);
      open.close();
    }
  }

  getCookieSecret(): string {
    const envSecret = readCookieSecretEnv();
    if (envSecret && envSecret.length >= 16) return envSecret;

    const existing = this.getKV("__cookie_secret__");
    if (existing) return existing;

    const generated = crypto.randomBytes(32).toString("hex");
    this.setKV("__cookie_secret__", generated);
    return generated;
  }

  hasPassword(wxid: string): boolean {
    if (!wxid) return false;
    const row = this.metaStmt(
      "SELECT 1 AS ok FROM account_passwords WHERE wxid = ? LIMIT 1"
    ).get(wxid);
    return Boolean(row);
  }

  async verifyPasswordAsync(wxid: string, password: string): Promise<boolean> {
    if (!wxid || !password) return false;
    const row = this.metaStmt("SELECT pwd_hash FROM account_passwords WHERE wxid = ?").get(wxid) as
      | { pwd_hash: string }
      | undefined;
    if (!row) return false;
    return verifyPasswordHashAsync(password, row.pwd_hash);
  }

  async setPasswordAsync(wxid: string, oldPassword: string, newPassword: string): Promise<void> {
    if (!wxid) return;
    if (this.hasPassword(wxid) && !(await this.verifyPasswordAsync(wxid, oldPassword))) {
      throw new OldPasswordError();
    }
    if (newPassword === "") {
      this.metaStmt("DELETE FROM account_passwords WHERE wxid = ?").run(wxid);
    } else {
      const hashed = await hashPasswordAsync(newPassword);
      this.metaStmt(
        "INSERT OR REPLACE INTO account_passwords (wxid, pwd_hash, updated_at) VALUES (?, ?, ?)"
      ).run(wxid, hashed, Math.floor(Date.now() / 1000));
    }
  }

  deletePassword(wxid: string): void {
    if (!wxid) return;
    this.metaStmt("DELETE FROM account_passwords WHERE wxid = ?").run(wxid);
  }

  getKV(key: string): string {
    const row = this.metaStmt("SELECT v FROM kv WHERE k = ?").get(key) as { v: string } | undefined;
    return row?.v ?? "";
  }

  setKV(key: string, value: string): void {
    this.metaStmt("INSERT OR REPLACE INTO kv (k, v, updated_at) VALUES (?, ?, ?)").run(
      key,
      value,
      Math.floor(Date.now() / 1000)
    );
  }

  syncOrphanAccountDbs(opts?: { minIntervalMs?: number }): void {
    const minIntervalMs = Math.max(0, opts?.minIntervalMs ?? 0);
    const now = Date.now();
    if (minIntervalMs > 0 && this.lastOrphanSyncAt > 0 && now - this.lastOrphanSyncAt < minIntervalMs) {
      return;
    }
    this.lastOrphanSyncAt = now;
    syncOrphanAccountDbsImpl({
      dataDir: this.dataDir,
      metaStmt: (sql) => this.metaStmt(sql),
      ignoredOrphanFiles: this.ignoredOrphanFiles,
    });
  }

  listUsers(): User[] {
    const rows = this.metaStmt(
      "SELECT wxid, nickname, alias, head, status, created_at FROM accounts ORDER BY created_at ASC"
    ).all() as Array<{
      wxid: string;
      nickname: string;
      alias: string;
      head: string;
      status: number;
      created_at: string;
    }>;
    return rows.map((r) => ({
      wxid: r.wxid,
      nickname: r.nickname,
      alias: r.alias || undefined,
      head: r.head,
      status: Number(r.status),
      created_at: r.created_at,
    }));
  }

  resolveCanonicalWxid(wxid: string): string {
    return resolveCanonicalWxidImpl(this.getReconcileCtx(), wxid);
  }

  resolveAccountIdentity(
    idOrDirName: string,
    aliasHint?: string,
    opts?: { linkOrMerge?: boolean }
  ): string {
    return resolveAccountIdentityImpl(this.getReconcileCtx(), idOrDirName, aliasHint, opts);
  }

  getRemoteAliasesForCanonical(canonicalWxid: string): string[] {
    return getRemoteAliasesForCanonicalImpl(this.getReconcileCtx(), canonicalWxid);
  }

  linkAccountAlias(aliasWxid: string, canonicalWxid: string, aliasName = ""): void {
    linkAccountAliasImpl(this.getReconcileCtx(), aliasWxid, canonicalWxid, aliasName);
  }

  clearAccountAliases(wxid: string): void {
    clearAccountAliasesImpl(this.getReconcileCtx(), wxid);
  }

  findCanonicalByAlias(alias: string): User | undefined {
    return findCanonicalByAliasImpl(this.getReconcileCtx(), alias);
  }

  mergeAccountInto(sourceWxid: string, targetWxid: string): boolean {
    return mergeAccountIntoImpl(this.getReconcileCtx(), sourceWxid, targetWxid);
  }

  reconcileDuplicateAccountsByAlias(): Array<{
    sourceWxid: string;
    canonicalWxid: string;
    alias: string;
  }> {
    return reconcileDuplicateAccountsByAliasImpl(this.getReconcileCtx());
  }

  upsertAccountProfile(user: {
    wxid: string;
    nickname?: string;
    alias?: string;
    head?: string;
    status?: number;
  }): string {
    return upsertAccountProfileImpl(this.getReconcileCtx(), user);
  }

  updateAccountBackupStats(wxid: string, lastTime: number, lastSize: number): void {
    if (!wxid) return;
    this.metaStmt(
      "UPDATE accounts SET last_backup_time = ?, last_backup_size = ? WHERE wxid = ?"
    ).run(Number(lastTime || 0), Number(lastSize || 0), wxid);
  }

  restoreStarsForAccount(wxid: string, stars: Record<string, string[]>): void {
    if (!wxid) return;
    const insertStar = this.metaStmt(
      "INSERT OR IGNORE INTO stars_index (account_wxid, sess_wxid, msg_id) VALUES (?, ?, ?)"
    );
    const entries = Object.entries(stars).filter(
      ([sessWxid, msgIds]) => Boolean(sessWxid) && Array.isArray(msgIds) && msgIds.length > 0
    );
    if (entries.length === 0) return;

    withTransaction(this.metaDb, () => {
      for (const [sessWxid, msgIds] of entries) {
        for (const msgId of msgIds) {
          if (!msgId) continue;
          insertStar.run(wxid, sessWxid, msgId);
        }
      }
    });

    const accDb = this.findAccountDb(wxid);
    if (accDb) {
      accDb.restoreStarsBatch(stars);
      this.syncStarsIndexFromAccountDb(wxid, accDb);
    }
  }

  reconcileAccountStars(wxid: string): number {
    if (!wxid) return 0;
    const accDb = this.findAccountDb(wxid);
    if (!accDb) return 0;
    const added = accDb.reconcileStarsWithIndex(this.readStarsIndexByAccount(wxid));
    this.syncStarsIndexFromAccountDb(wxid, accDb);
    return added;
  }

  setUserStatus(wxid: string, status: number): boolean {
    const res = this.metaStmt("UPDATE accounts SET status = ? WHERE wxid = ?").run(status, wxid);
    return Number(res.changes) > 0;
  }

  deleteUser(wxid: string): boolean {
    const res = this.metaStmt("DELETE FROM accounts WHERE wxid = ?").run(wxid);
    return Number(res.changes) > 0;
  }

  getUser(wxid: string): User | undefined {
    const r = this.metaStmt(
      "SELECT wxid, nickname, alias, head, status, created_at FROM accounts WHERE wxid = ?"
    ).get(wxid) as
      | {
          wxid: string;
          nickname: string;
          alias: string;
          head: string;
          status: number;
          created_at: string;
        }
      | undefined;
    if (!r) return undefined;
    return {
      wxid: r.wxid,
      nickname: r.nickname,
      alias: r.alias || undefined,
      head: r.head,
      status: Number(r.status),
      created_at: r.created_at,
    };
  }

  accountDbBusy(wxid: string): boolean {
    return this.migratingAccounts.has(wxid) || this.leases.has(wxid);
  }

  async replaceAccountDb(wxid: string, staged: string, target: string): Promise<void> {
    if (this.accountDbBusy(wxid) || this.getAccountDbPath(wxid) !== target) {
      throw new Error("账号数据库使用中或路径已变更，请稍后再试");
    }
    const old = this.findAccountDb(wxid);
    if (old && !old.checkpointWal("TRUNCATE")) throw new Error("原库 WAL 正忙，已取消替换");
    this.closeAccountDbHandle(wxid);
    this.migratingAccounts.add(wxid);
    this.migratingDbAccounts.add(wxid);
    try {
      if (old) {
        await fs.promises.copyFile(target, staged + ".bak", fs.constants.COPYFILE_FICLONE);
        await fs.promises.rename(staged + ".bak", target + ".bak");
      }
      for (const suffix of ["-wal", "-shm"]) {
        await fs.promises.rm(target + suffix, { force: true });
      }
      await fs.promises.rename(staged, target);
    } finally {
      this.migratingDbAccounts.delete(wxid);
      this.migratingAccounts.delete(wxid);
    }
  }

  deleteBackup(wxid: string): boolean {
    const dbPath = this.getAccountDbPath(wxid);
    if (this.migratingDbAccounts.has(wxid)) throw new Error("账号数据库正在切换");
    const existed = fs.existsSync(dbPath);
    this.closeAccountDbHandle(wxid);
    for (const suffix of ["", "-wal", "-shm", ".bak"]) {
      const f = `${dbPath}${suffix}`;
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
    return existed;
  }

  getStarredCountsByAccount(wxid: string): Map<string, number> {
    const db = this.findAccountDb(wxid);
    if (db) {
      return db.getStarredCountsBySession();
    }
    const rows = this.metaStmt(
      "SELECT sess_wxid, COUNT(*) AS cnt FROM stars_index WHERE account_wxid = ? GROUP BY sess_wxid"
    ).all(wxid) as Array<{ sess_wxid: string; cnt: number }>;
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.sess_wxid, Number(r.cnt ?? 0));
    }
    return map;
  }

  getAllStarredByAccount(wxid: string): Record<string, string[]> {
    const db = this.findAccountDb(wxid);
    if (db) {
      return db.getAllStarredBySession();
    }
    return this.readStarsIndexByAccount(wxid);
  }

  getStarredSet(wxid: string, sessWxid: string): Set<string> {
    const db = this.findAccountDb(wxid);
    if (db) {
      return db.getStarredSet(sessWxid);
    }
    const rows = this.metaStmt(
      "SELECT msg_id FROM stars_index WHERE account_wxid = ? AND sess_wxid = ?"
    ).all(wxid, sessWxid) as Array<{ msg_id: string }>;
    return new Set(rows.map((r) => r.msg_id));
  }

  toggleStar(wxid: string, sessWxid: string, msgId: string): boolean {
    const db = this.findAccountDb(wxid);
    if (db) {
      const starred = db.toggleMessageStar(sessWxid, msgId);
      if (starred) {
        this.metaStmt(
          "INSERT OR IGNORE INTO stars_index (account_wxid, sess_wxid, msg_id) VALUES (?, ?, ?)"
        ).run(wxid, sessWxid, msgId);
      } else {
        this.metaStmt(
          "DELETE FROM stars_index WHERE account_wxid = ? AND sess_wxid = ? AND msg_id = ?"
        ).run(wxid, sessWxid, msgId);
      }
      return starred;
    }
    const exists = this.metaStmt(
      "SELECT 1 FROM stars_index WHERE account_wxid = ? AND sess_wxid = ? AND msg_id = ?"
    ).get(wxid, sessWxid, msgId);
    if (exists) {
      this.metaStmt(
        "DELETE FROM stars_index WHERE account_wxid = ? AND sess_wxid = ? AND msg_id = ?"
      ).run(wxid, sessWxid, msgId);
      return false;
    }
    this.metaStmt(
      "INSERT OR IGNORE INTO stars_index (account_wxid, sess_wxid, msg_id) VALUES (?, ?, ?)"
    ).run(wxid, sessWxid, msgId);
    return true;
  }

  removeStar(wxid: string, sessWxid: string, msgId: string): void {
    this.metaStmt(
      "DELETE FROM stars_index WHERE account_wxid = ? AND sess_wxid = ? AND msg_id = ?"
    ).run(wxid, sessWxid, msgId);
    const db = this.findAccountDb(wxid);
    if (db) {
      db.setMessageStarred(sessWxid, msgId, false);
    }
  }

  clearSessionStars(wxid: string, sessWxid: string): void {
    this.metaStmt(
      "DELETE FROM stars_index WHERE account_wxid = ? AND sess_wxid = ?"
    ).run(wxid, sessWxid);
    const db = this.findAccountDb(wxid);
    if (db) {
      db.clearSessionStars(sessWxid);
    }
  }

  clearAccountStars(wxid: string): void {
    this.metaStmt("DELETE FROM stars_index WHERE account_wxid = ?").run(wxid);
    const db = this.findAccountDb(wxid);
    if (db) {
      db.clearAllStars();
    }
  }

  getHealthStats(mediaCacheDir?: string, knownMediaCacheBytes?: number): DbHealthInfo {
    return getHealthStatsImpl(this.getStorageCtx(), mediaCacheDir, knownMediaCacheBytes);
  }

  close(): void {
    // 租约防的是运行期 LRU 淘汰；最终关机时强制关闭，避免备份收尾的
    // 异步租约未排空就抛错，导致 meta 库未 checkpoint、进程异常退出。
    this.leases.clear();
    this.migratingAccounts.clear();
    for (const db of this.accountPool.values()) {
      db.close();
    }
    this.accountPool.clear();
    this.metaStmts.clear();
    try {
      checkpointDatabase(this.metaDb, "PASSIVE");
    } finally {
      this.metaDb.close();
    }
  }
}
