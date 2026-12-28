import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { SQLITE_BUSY_TIMEOUT_MS } from "../shared/constants.js";
import { getWeChatEmojiSearchVariants } from "../shared/wechatEmojiCatalog.js";
import { queryAccountAnalytics, queryAccountYearlyInfo } from "./accountAnalytics.js";
import {
  collectUnmirroredMediaUrlsRepo,
  getAllSyncWatermarksRepo,
  getMaxMessageRowidRepo,
  getSyncWatermarkRepo,
  rebuildDailyStatsForSessionsRepo,
  repairMessagesMetadataBatchRepo,
  sessionNeedsMetadataRepairRepo,
  syncWatermarksFromStoredSessionsRepo,
  upsertGroupMembersRepo,
  upsertMessagesBatchRepo,
  upsertMessagesMultiSessionBatchRepo,
  upsertSyncWatermarkRepo,
} from "./accountIngestRepo.js";
import {
  addBackupHistoryRepo,
  clearAllStarsRepo,
  clearSessionStarsRepo,
  deleteMessageRepo,
  deleteSessionRepo,
  findFileMessageMetaRepo,
  findSessionForRestoreRepo,
  findVoiceMetaRepo,
  getAllStarredBySessionRepo,
  getBackupHistoryRepo,
  getStarredCountsBySessionRepo,
  getStarredSetRepo,
  listVoiceCandidatesRepo,
  reconcileStarsWithIndexRepo,
  restoreStarsBatchRepo,
  setMessageStarredRepo,
  toggleMessageStarRepo,
  updateMessageMediaUrlRepo,
} from "./accountMaintenanceRepo.js";
import {
  countExportMessagesRepo,
  getContactsCountRepo,
  getIncrementalWatermarkSummaryRepo,
  getSessionRowRepo,
  getSummaryRepo,
  hasStoredGroupMembersRepo,
  iterateExportSessionMessagesRepo,
  queryAvailableYearsRepo,
  queryFriendsRepo,
  queryGroupMembersRepo,
  queryMediaGalleryRepo,
  queryMessagesRepo,
  querySessionDatesRepo,
  querySessionListRepo,
  searchGlobalRepo,
  summarizeFilteredBackupRepo,
  type IncrementalWatermarkSummary,
} from "./accountQueryRepo.js";
import type { AccountRepoContext, SessionRowSummary } from "./accountRepoContext.js";
import {
  initAccountDbSchema,
  MSG_AFTER_INSERT_TRIGGER_SQL,
  reconcileSessionTypesInDb,
} from "./accountSchema.js";
import {
  buildFtsTrigramQuery,
  definitePersonalWxidSql,
  groupWxidSql,
  hydrateMessageRow,
  normalizeSessionClassification,
  wecomAliasSql,
  withTransaction,
  type RawMessageRow,
} from "./helpers.js";
import type {
  BackupHistoryItem,
  FileMessageMeta,
  StoredGroupMember,
  StoredMessage,
  UpsertSessionInput,
} from "./types.js";

export type { UpsertSessionInput };

const WORKER_VACUUM_SCRIPT = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
try {
  const { sourceDbPath, snapshotPath, metaEntries, busyTimeoutMs } = workerData;
  if (typeof snapshotPath !== "string" || snapshotPath.includes("\\0")) {
    throw new Error("Invalid snapshot path");
  }
  const srcDb = new DatabaseSync(sourceDbPath, { timeout: busyTimeoutMs });
  try {
    const escaped = snapshotPath.replace(/'/g, "''");
    srcDb.exec("VACUUM INTO '" + escaped + "'");
  } finally {
    srcDb.close();
  }
  if (metaEntries && typeof metaEntries === "object") {
    const snapDb = new DatabaseSync(snapshotPath, { timeout: busyTimeoutMs });
    try {
      const setMeta = snapDb.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES (?, ?)");
      for (const [k, v] of Object.entries(metaEntries)) {
        if (typeof v === "string") {
          setMeta.run(k, v);
        }
      }
    } finally {
      snapDb.close();
    }
  }
  parentPort.postMessage({ ok: true });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
}
`;

function buildKeywordSearchClause(
  rawKeyword: string,
  extraLikeExprs: string[]
): { useFts: boolean; clause: string; params: SQLInputValue[] } {
  const emojiVariants = getWeChatEmojiSearchVariants(rawKeyword);
  if (emojiVariants && emojiVariants.length > 0) {
    const ftsParts = emojiVariants.map((v) => buildFtsTrigramQuery(v)).filter(Boolean);
    if (ftsParts.length === emojiVariants.length && ftsParts.length > 0) {
      const matchExpr = ftsParts.map((p) => (p.includes(" ") ? `(${p})` : p)).join(" OR ");
      return { useFts: true, clause: "messages_fts MATCH ?", params: [matchExpr] };
    }
    const likeParams: SQLInputValue[] = [];
    const likeClauses = emojiVariants.map((v) => {
      const pat = `%${v.toLowerCase()}%`;
      likeParams.push(pat, pat);
      return "(LOWER(m.content) LIKE ? OR LOWER(m.search_text) LIKE ?)";
    });
    return { useFts: false, clause: `(${likeClauses.join(" OR ")})`, params: likeParams };
  }
  const ftsQ = buildFtsTrigramQuery(rawKeyword);
  if (ftsQ) {
    return { useFts: true, clause: "messages_fts MATCH ?", params: [ftsQ] };
  }
  const like = `%${rawKeyword.toLowerCase()}%`;
  const likeTargets = [
    "(LOWER(m.content) LIKE ? AND m.content NOT LIKE '%<msg%' AND m.content NOT LIKE '%<?xml%')",
    "LOWER(m.search_text) LIKE ?",
    "LOWER(m.file_name) LIKE ?",
    ...extraLikeExprs.map((expr) => `LOWER(${expr}) LIKE ?`),
  ];
  return {
    useFts: false,
    clause: `(${likeTargets.join(" OR ")})`,
    params: likeTargets.map(() => like),
  };
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { errcode?: unknown; code?: unknown; errstr?: unknown; message?: unknown };
  // SQLite primary result code 5 === SQLITE_BUSY (including extended codes 5 | (n << 8))
  if (typeof e.errcode === "number" && (e.errcode & 0xff) === 5) return true;
  if (e.code === "SQLITE_BUSY") return true;
  const msg = `${typeof e.errstr === "string" ? e.errstr : ""} ${typeof e.message === "string" ? e.message : ""}`;
  return /database is locked|SQLITE_BUSY/i.test(msg);
}

export function checkpointDatabase(db: DatabaseSync, mode: "PASSIVE" | "TRUNCATE"): boolean {
  try {
    const row = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get();
    if (row && !row.busy && Number(row.checkpointed) >= Number(row.log)) return true;
  } catch (err) {
    if (!isSqliteBusyError(err)) throw err;
  }
  // A passive retry can relieve pressure, but does not guarantee a safe file move.
  if (mode === "TRUNCATE") checkpointDatabase(db, "PASSIVE");
  return false;
}

const ACTIVE_SESSION_SQL =
  "(msg_count > 0 OR gateway_total > 0 OR last_msg_time > 0 OR last_msg_content != '')";

const ENRICHED_SPEAK_SELECT_SQL = `
  COALESCE(NULLIF(m.speak_name, ''), NULLIF(gm.nickname, ''), NULLIF(sp.nickname, ''), '') AS speak_name,
  COALESCE(NULLIF(m.speak_display, ''), NULLIF(gm.display_name, ''), '') AS speak_display,
  COALESCE(NULLIF(m.speak_head, ''), NULLIF(gm.head, ''), NULLIF(sp.small_head, ''), '') AS speak_head,
  COALESCE(NULLIF(sp.remark, ''), '') AS resolved_speak_remark
`;

const ENRICHED_SPEAK_JOIN_SQL = `
  LEFT JOIN group_members gm ON gm.sess_wxid = m.sess_wxid AND gm.wxid = m.speak
  LEFT JOIN sessions sp ON sp.wxid = m.speak
`;

interface AccountSelfProfile {
  wxid: string;
  nickname: string;
  head: string;
}

type EnrichedRawMessageRow = RawMessageRow & { resolved_speak_remark?: string };

function hydrateEnrichedMessageRow(
  row: EnrichedRawMessageRow,
  selfProfile: AccountSelfProfile
): StoredMessage {
  const msg = hydrateMessageRow(row);
  if (!msg.speak_remark && row.resolved_speak_remark) {
    msg.speak_remark = row.resolved_speak_remark;
  }
  if (selfProfile.wxid && msg.speak === selfProfile.wxid) {
    if (!msg.speak_name && selfProfile.nickname) {
      msg.speak_name = selfProfile.nickname;
    }
    if (!msg.speak_head && selfProfile.head) {
      msg.speak_head = selfProfile.head;
    }
  }
  return msg;
}

export class AccountDb {
  readonly filePath: string;
  /** @internal Test-only inspection handle; production callers outside src/db/ are blocked by arch:check */
  readonly db: DatabaseSync;
  private readonly stmts = new Map<string, StatementSync>();
  private bulkIngestDepth = 0;
  private bulkIngestDirty = false;
  private bulkIngestStartRowid = 0;
  private bulkFtsFlushedUpToRowid = 0;
  private bulkHasLegacyShortIds: boolean | null = null;
  private bulkHasCanonicalIds: boolean | null = null;
  lastUsedAt = Date.now();

  constructor(filePath: string, opts?: { queryWorker?: boolean }) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const isNew = !fs.existsSync(filePath);
    this.db = new DatabaseSync(filePath, { timeout: SQLITE_BUSY_TIMEOUT_MS });
    if (opts?.queryWorker) return;
    try {
      if (isNew) {
        this.db.exec("PRAGMA page_size = 8192;");
      }
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA cache_size = -65536;
        PRAGMA mmap_size = 536870912;
        PRAGMA temp_store = MEMORY;
        PRAGMA wal_autocheckpoint = 2000;
        PRAGMA journal_size_limit = 67108864;
        PRAGMA foreign_keys = ON;
      `);
      this.initSchema();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    this.lastUsedAt = Date.now();
    return s;
  }

  private initSchema(): void {
    initAccountDbSchema(this.db);
  }

  getDataVersion(): number {
    const row = this.stmt("SELECT v FROM account_meta WHERE k = 'data_version'").get() as
      | { v: string }
      | undefined;
    return row ? Number(row.v) || 1 : 1;
  }

  private bumpDataVersion(): number {
    const next = this.getDataVersion() + 1;
    this.stmt("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('data_version', ?)").run(
      String(next)
    );
    return next;
  }

  beginBulkIngest(): void {
    if (this.bulkIngestDepth === 0) {
      this.bulkIngestDirty = false;
      this.bulkIngestStartRowid = this.getMaxMessageRowid();
      this.bulkFtsFlushedUpToRowid = this.bulkIngestStartRowid;
      this.bulkHasLegacyShortIds = Boolean(
        this.stmt(
          "SELECT 1 AS hit FROM messages WHERE length(msg_id) <= 9 AND msg_id GLOB '[0-9]*' LIMIT 1"
        ).get()
      );
      this.bulkHasCanonicalIds = Boolean(
        this.stmt(
          "SELECT 1 AS hit FROM messages WHERE length(msg_id) >= 10 OR msg_id LIKE 'h_%' LIMIT 1"
        ).get()
      );
      this.db.exec("DROP TRIGGER IF EXISTS trg_msg_ai;");
    }
    this.bulkIngestDepth += 1;
  }

  getBulkIngestStartRowid(): number {
    return this.bulkIngestStartRowid;
  }

  getBulkFtsFlushedUpToRowid(): number {
    return this.bulkFtsFlushedUpToRowid;
  }

  /**
   * 增量刷新指定 rowid 区间 `(fromRowid, toRowid]` 的 FTS5 索引（带幂等边界保护）。
   */
  flushBulkFtsRange(fromRowid: number, toRowid: number): number {
    const effectiveFrom = Math.max(fromRowid, this.bulkFtsFlushedUpToRowid);
    if (toRowid <= effectiveFrom) return 0;
    let indexed = 0;
    withTransaction(this.db, () => {
      const res = this.stmt(`
        INSERT INTO messages_fts(rowid, search_text, speak_name)
        SELECT rowid, search_text, speak_name
        FROM messages
        WHERE rowid > ? AND rowid <= ? AND length(search_text) > 0
      `).run(effectiveFrom, toRowid);
      indexed = Number(res.changes ?? 0);
    });
    if (toRowid > this.bulkFtsFlushedUpToRowid) {
      this.bulkFtsFlushedUpToRowid = toRowid;
    }
    return indexed;
  }

  /**
   * 分片异步构建大批量导入期间延迟写入的 FTS5 索引，块间让出事件循环以避免阻塞 HTTP 响应。
   */
  async flushBulkFtsChunked(
    opts: {
      chunkSize?: number;
      signal?: AbortSignal;
      onProgress?: (info: { processedRows: number; totalRows: number; indexedRows: number }) => void;
    } = {}
  ): Promise<number> {
    const chunkSize = Math.max(1000, Math.min(50_000, Math.floor(opts.chunkSize ?? 15_000)));
    const startFrom = this.bulkFtsFlushedUpToRowid;
    const maxRowid = this.getMaxMessageRowid();
    const totalRows = Math.max(0, maxRowid - startFrom);
    if (totalRows <= 0) return 0;

    let cursor = startFrom;
    let indexedRows = 0;
    while (cursor < maxRowid) {
      if (opts.signal?.aborted) {
        throw new DOMException("迁移任务已取消", "AbortError");
      }
      const nextCursor = Math.min(maxRowid, cursor + chunkSize);
      indexedRows += this.flushBulkFtsRange(cursor, nextCursor);
      cursor = nextCursor;
      opts.onProgress?.({
        processedRows: cursor - startFrom,
        totalRows,
        indexedRows,
      });
      if (cursor < maxRowid) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    return indexedRows;
  }

  endBulkIngest(): void {
    if (this.bulkIngestDepth <= 0) return;
    this.bulkIngestDepth -= 1;
    if (this.bulkIngestDepth === 0) {
      try {
        const maxRowid = this.getMaxMessageRowid();
        if (maxRowid > this.bulkFtsFlushedUpToRowid) {
          let cursor = this.bulkFtsFlushedUpToRowid;
          const chunk = 15_000;
          while (cursor < maxRowid) {
            const next = Math.min(maxRowid, cursor + chunk);
            this.flushBulkFtsRange(cursor, next);
            cursor = next;
          }
        }
      } finally {
        try {
          this.db.exec(MSG_AFTER_INSERT_TRIGGER_SQL);
        } finally {
          this.bulkIngestStartRowid = 0;
          this.bulkFtsFlushedUpToRowid = 0;
          this.bulkHasLegacyShortIds = null;
          this.bulkHasCanonicalIds = null;
          if (this.bulkIngestDirty) {
            this.bulkIngestDirty = false;
            this.bumpDataVersion();
          }
        }
      }
    }
  }

  getMetaString(key: string): string {
    const row = this.stmt("SELECT v FROM account_meta WHERE k = ?").get(key) as
      | { v: string }
      | undefined;
    return row?.v ?? "";
  }

  setMetaString(key: string, val: string): void {
    this.stmt("INSERT OR REPLACE INTO account_meta (k, v) VALUES (?, ?)").run(key, val);
  }

  getMetaNumber(key: string): number {
    const raw = this.getMetaString(key);
    return raw ? Number(raw) || 0 : 0;
  }

  setMetaNumber(key: string, val: number): void {
    this.setMetaString(key, String(val));
  }

  setMetaEntries(entries: Record<string, string | undefined>): void {
    const stmt = this.stmt("INSERT OR REPLACE INTO account_meta (k, v) VALUES (?, ?)");
    withTransaction(this.db, () => {
      for (const [k, v] of Object.entries(entries)) {
        if (v !== undefined) {
          stmt.run(k, v);
        }
      }
    });
  }

  getAccountSelfProfile(): AccountSelfProfile {
    const rows = this.stmt(
      "SELECT k, v FROM account_meta WHERE k IN ('account_wxid', 'account_nickname', 'account_head')"
    ).all() as Array<{ k: string; v: string }>;
    const profile: AccountSelfProfile = { wxid: "", nickname: "", head: "" };
    for (const r of rows) {
      if (r.k === "account_wxid") profile.wxid = r.v;
      else if (r.k === "account_nickname") profile.nickname = r.v;
      else if (r.k === "account_head") profile.head = r.v;
    }
    return profile;
  }

  /** Reassign sender wxid when merging an aliased account into its canonical wxid. */
  reassignMessageSpeaker(fromWxid: string, toWxid: string): number {
    if (!fromWxid || !toWxid || fromWxid === toWxid) return 0;
    const res = this.stmt("UPDATE messages SET speak = ?, is_sent = 1 WHERE speak = ?").run(
      toWxid,
      fromWxid
    );
    const changed = Number(res.changes ?? 0);
    if (changed > 0) {
      this.bumpDataVersion();
    }
    return changed;
  }

  /** Export raw session directory rows for lossless cross-account merge. */
  exportRawSessionsForMerge(): UpsertSessionInput[] {
    const rows = this.stmt(
      "SELECT wxid, nickname, remark, small_head, alias, contact_type, isgroup, isquit, gender, region, signature, company, pinned, gateway_total, member_count FROM sessions"
    ).all() as Array<{
      wxid: string;
      nickname: string;
      remark: string;
      small_head: string;
      alias: string;
      contact_type: number;
      isgroup: number;
      isquit: number;
      gender: number;
      region: string;
      signature: string;
      company: string;
      pinned: number;
      gateway_total: number;
      member_count: number;
    }>;
    return rows.map((s) => ({
      wxid: s.wxid,
      nickname: s.nickname,
      remark: s.remark || undefined,
      small_head: s.small_head || undefined,
      alias: s.alias || undefined,
      contact_type: Number(s.contact_type ?? 1),
      isgroup: Boolean(s.isgroup),
      isquit: Boolean(s.isquit),
      gender: Number(s.gender ?? 0),
      region: s.region || undefined,
      signature: s.signature || undefined,
      company: s.company || undefined,
      pinned: Boolean(s.pinned),
      gateway_total: Number(s.gateway_total ?? 0),
      gateway_member_count: Number(s.member_count ?? 0),
    }));
  }

  /**
   * Offload `VACUUM INTO` snapshot creation to a dedicated worker thread so large multi-GB
   * account databases never stall the Fastify HTTP event loop.
   */
  async createVacuumSnapshotAsync(
    snapshotPath: string,
    metaEntries?: Record<string, string | undefined>
  ): Promise<void> {
    if (!snapshotPath || snapshotPath.includes("\0")) {
      throw new Error("Invalid snapshot path");
    }
    this.checkpointWal("PASSIVE");
    await new Promise<void>((resolve, reject) => {
      const worker = new Worker(WORKER_VACUUM_SCRIPT, {
        eval: true,
        workerData: {
          sourceDbPath: this.filePath,
          snapshotPath,
          metaEntries,
          busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
        },
      });
      let settled = false;
      worker.on("message", (msg: { ok?: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        if (msg?.ok) resolve();
        else reject(new Error(msg?.error || "VACUUM snapshot failed"));
      });
      worker.on("error", (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      worker.on("exit", (code) => {
        if (settled) return;
        settled = true;
        if (code === 0) resolve();
        else reject(new Error(`VACUUM worker exited with code ${code}`));
      });
    });
  }

  collectReferencedMediaUrls(): string[] {
    const rows = this.db
      .prepare(`
        SELECT DISTINCT url FROM (
          SELECT media_url AS url FROM messages WHERE media_url != ''
          UNION
          SELECT thumb_url AS url FROM messages WHERE thumb_url != ''
          UNION
          SELECT speak_head AS url FROM messages WHERE speak_head != ''
          UNION
          SELECT small_head AS url FROM sessions WHERE small_head != ''
          UNION
          SELECT head AS url FROM group_members WHERE head != ''
        )
      `)
      .all() as Array<{ url: string }>;
    return rows.map((r) => r.url).filter(Boolean);
  }

  /**
   * 按 rowid 分块单遍扫描提取本地媒体/头像路径，便于异步调用方在分块间让出事件循环，避免大库全表 UNION 阻塞请求。
   */
  *iterateReferencedMediaUrlChunks(chunkSize = 10_000): Generator<string[]> {
    const safeLimit = Math.max(500, Math.min(50_000, Math.floor(chunkSize)));
    const msgStmt = this.db.prepare(`
      SELECT rowid, media_url, thumb_url, speak_head
      FROM messages
      WHERE rowid > ?
      ORDER BY rowid ASC
      LIMIT ?
    `);
    let lastRowid = 0;
    while (true) {
      const rows = msgStmt.all(lastRowid, safeLimit) as Array<{
        rowid: number | bigint;
        media_url: string;
        thumb_url: string;
        speak_head: string;
      }>;
      if (rows.length === 0) break;
      const batch: string[] = [];
      for (const r of rows) {
        if (r.media_url) batch.push(r.media_url);
        if (r.thumb_url) batch.push(r.thumb_url);
        if (r.speak_head) batch.push(r.speak_head);
      }
      lastRowid = Number(rows[rows.length - 1]!.rowid);
      if (batch.length > 0) {
        yield batch;
      }
      if (rows.length < safeLimit) break;
    }

    const sessRows = this.db
      .prepare("SELECT small_head FROM sessions WHERE small_head != ''")
      .all() as Array<{ small_head: string }>;
    if (sessRows.length > 0) {
      yield sessRows.map((r) => r.small_head);
    }

    const gmRows = this.db
      .prepare("SELECT head FROM group_members WHERE head != ''")
      .all() as Array<{ head: string }>;
    if (gmRows.length > 0) {
      yield gmRows.map((r) => r.head);
    }
  }

  collectUnmirroredMediaUrls(
    afterRowid: number,
    limit = 2000
  ): { urls: string[]; maxRowid: number } {
    return collectUnmirroredMediaUrlsRepo(this.getRepoContext(), afterRowid, limit);
  }

  getMaxMessageRowid(): number {
    return getMaxMessageRowidRepo(this.getRepoContext());
  }

  countMissingEmojiUrls(): number {
    const row = this.stmt(
      "SELECT COUNT(*) AS c FROM messages WHERE msg_type = 47 AND media_url = ''"
    ).get() as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }

  backfillEmojiMediaUrls(
    updates: Array<{ sessWxid: string; msgId: string; legacyId?: string; mediaUrl: string }>
  ): number {
    if (updates.length === 0) return 0;
    const updStmt = this.stmt(
      "UPDATE messages SET media_url = ? WHERE sess_wxid = ? AND msg_id = ? AND msg_type = 47 AND media_url = ''"
    );
    let updated = 0;
    withTransaction(this.db, () => {
      for (const item of updates) {
        if (!item.sessWxid || !item.mediaUrl) continue;
        let changed = 0;
        if (item.msgId) {
          changed += Number(updStmt.run(item.mediaUrl, item.sessWxid, item.msgId).changes);
        }
        if (changed === 0 && item.legacyId && item.legacyId !== item.msgId) {
          changed += Number(updStmt.run(item.mediaUrl, item.sessWxid, item.legacyId).changes);
        }
        updated += changed;
      }
      if (updated > 0) {
        this.bumpDataVersion();
      }
    });
    return updated;
  }

  upsertSessions(items: UpsertSessionInput[]): void {
    if (items.length === 0) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const groupWxidExpr = groupWxidSql("excluded.");
    const definiteNonGroupExpr = `(${definitePersonalWxidSql("excluded.")} OR ${wecomAliasSql("excluded.")})`;
    const placeholderNickSql = (nickCol: string, wxidCol: string) =>
      `(${nickCol} = '' OR ${nickCol} = ${wxidCol}` +
      ` OR ${nickCol} = ('微信群聊 (' || replace(${wxidCol}, '@chatroom', '') || ')')` +
      ` OR ${nickCol} = ('企微群聊 (' || replace(${wxidCol}, '@im.chatroom', '') || ')')` +
      ` OR (length(${nickCol}) >= 16 AND ${nickCol} NOT GLOB '*[^0-9a-fA-F]*'))`;
    const insertSess = this.stmt(`
      INSERT INTO sessions (
        wxid, nickname, remark, small_head, alias, contact_type, isgroup, isquit,
        gender, region, signature, company, pinned, member_count, gateway_total, msg_count,
        size_bytes, first_msg_time, last_msg_time, last_msg_content, last_msg_type, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wxid) DO UPDATE SET
        nickname = CASE
          WHEN excluded.nickname = '' THEN sessions.nickname
          WHEN ${placeholderNickSql("excluded.nickname", "excluded.wxid")}
            THEN CASE
              WHEN sessions.nickname = '' OR (sessions.nickname = sessions.wxid AND excluded.nickname != excluded.wxid)
              THEN excluded.nickname
              ELSE sessions.nickname
            END
          ELSE excluded.nickname
        END,
        remark = CASE WHEN excluded.remark != '' THEN excluded.remark ELSE sessions.remark END,
        small_head = CASE WHEN excluded.small_head != '' THEN excluded.small_head ELSE sessions.small_head END,
        alias = CASE WHEN excluded.alias != '' THEN excluded.alias ELSE sessions.alias END,
        contact_type = CASE
          WHEN ${groupWxidExpr} OR excluded.isgroup = 1
               OR (sessions.isgroup = 1 AND NOT ${definiteNonGroupExpr} AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.sess_wxid = sessions.wxid))
            THEN CASE
              WHEN excluded.contact_type IN (2, 10) THEN excluded.contact_type
              WHEN sessions.contact_type IN (2, 10) THEN sessions.contact_type
              ELSE 2
            END
          ELSE excluded.contact_type
        END,
        isgroup = CASE
          WHEN ${groupWxidExpr} THEN 1
          WHEN ${definiteNonGroupExpr} THEN 0
          WHEN excluded.isgroup = 1 THEN 1
          WHEN sessions.isgroup = 1 AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.sess_wxid = sessions.wxid) THEN 1
          ELSE 0
        END,
        isquit = CASE WHEN (${groupWxidExpr} OR excluded.isgroup = 1) THEN excluded.isquit ELSE 0 END,
        gender = COALESCE(NULLIF(excluded.gender, 0), sessions.gender),
        region = CASE WHEN excluded.region != '' THEN excluded.region ELSE sessions.region END,
        signature = CASE WHEN excluded.signature != '' THEN excluded.signature ELSE sessions.signature END,
        company = CASE WHEN excluded.company != '' THEN excluded.company ELSE sessions.company END,
        pinned = excluded.pinned,
        member_count = CASE
          WHEN ${groupWxidExpr} OR excluded.isgroup = 1 THEN MAX(sessions.member_count, excluded.member_count)
          WHEN ${definiteNonGroupExpr} THEN 2
          WHEN excluded.member_count > 0 THEN excluded.member_count
          ELSE sessions.member_count
        END,
        gateway_total = CASE WHEN excluded.gateway_total > 0 THEN excluded.gateway_total ELSE sessions.gateway_total END,
        size_bytes = CASE WHEN excluded.size_bytes > sessions.size_bytes AND sessions.msg_count = 0 THEN excluded.size_bytes ELSE sessions.size_bytes END,
        first_msg_time = CASE WHEN sessions.first_msg_time = 0 OR (excluded.first_msg_time > 0 AND excluded.first_msg_time < sessions.first_msg_time) THEN excluded.first_msg_time ELSE sessions.first_msg_time END,
        last_msg_time = CASE WHEN excluded.last_msg_time > sessions.last_msg_time THEN excluded.last_msg_time ELSE sessions.last_msg_time END,
        last_msg_content = CASE WHEN excluded.last_msg_time >= sessions.last_msg_time AND excluded.last_msg_content != '' THEN excluded.last_msg_content ELSE sessions.last_msg_content END,
        last_msg_type = CASE WHEN excluded.last_msg_time >= sessions.last_msg_time THEN excluded.last_msg_type ELSE sessions.last_msg_type END,
        updated_at = excluded.updated_at
    `);

    const upsertMembers = this.stmt(`
      INSERT INTO group_members (sess_wxid, wxid, nickname, display_name, head, role, message_count)
      VALUES (?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(sess_wxid, wxid) DO UPDATE SET
        nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE group_members.nickname END,
        display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE group_members.display_name END,
        head = CASE WHEN excluded.head != '' THEN excluded.head ELSE group_members.head END,
        role = excluded.role
    `);

    withTransaction(this.db, () => {
      for (const s of items) {
        if (!s.wxid) continue;
        const classified = normalizeSessionClassification({
          wxid: s.wxid,
          isgroup: s.isgroup,
          contact_type: s.contact_type,
          isquit: s.isquit,
          alias: s.alias,
          company: s.company,
          gender: s.gender,
          hasGroupMeta: Array.isArray(s.members) && s.members.length > 0,
        });
        insertSess.run(
          s.wxid,
          s.nickname ?? "",
          s.remark ?? "",
          s.small_head ?? "",
          s.alias ?? "",
          classified.contact_type,
          classified.isgroup ? 1 : 0,
          classified.isquit ? 1 : 0,
          s.gender ?? 0,
          s.region ?? "",
          s.signature ?? "",
          s.company ?? "",
          s.pinned ? 1 : 0,
          s.gateway_member_count ?? s.members?.length ?? (classified.isgroup ? 0 : 2),
          s.gateway_total ?? 0,
          s.gateway_size_bytes ?? 0,
          s.gateway_first_time ?? 0,
          s.gateway_last_time ?? 0,
          s.gateway_display_content ?? "",
          s.gateway_last_msg_type ?? 1,
          nowSec
        );
        if (classified.isgroup && Array.isArray(s.members) && s.members.length > 0) {
          for (const gm of s.members) {
            if (!gm.wxid) continue;
            upsertMembers.run(
              s.wxid,
              gm.wxid,
              gm.nickname ?? "",
              gm.display_name ?? "",
              gm.head ?? "",
              gm.role ?? "member"
            );
          }
        }
      }
    });
  }

  reconcileSessionTypes(): number {
    return reconcileSessionTypesInDb(this.db);
  }

  upsertGroupMembers(
    sessWxid: string,
    members: Array<StoredGroupMember & { message_count?: number }>
  ): void {
    upsertGroupMembersRepo(this.getRepoContext(), sessWxid, members);
  }

  /**
   * 批量写入消息（增量去重 + 同步维护 daily_stats 与 sessions 冗余统计）。
   * 对 >= 100 条的大批量在单事务内暂时摘除 trg_msg_ai 并一次整批写入 FTS5，消除逐行 trigram 分段合并开销。
   * 返回实际新增插入条数。
   */
  upsertMessagesBatch(
    accountWxid: string,
    sessWxid: string,
    messages: StoredMessage[],
    opts: {
      replaceStars?: boolean;
      repairMediaAndMeta?: boolean | "media_only";
      repairGarbledContent?: boolean;
    } = {}
  ): number {
    return upsertMessagesBatchRepo(this.getRepoContext(), accountWxid, sessWxid, messages, opts);
  }

  /**
   * 跨会话单事务批量写入消息，避免逐会话小事务带来的 WAL/fsync 写放大。
   */
  upsertMessagesMultiSessionBatch(
    accountWxid: string,
    bySession: Map<string, StoredMessage[]> | Iterable<[string, StoredMessage[]]>,
    opts: {
      replaceStars?: boolean;
      repairMediaAndMeta?: boolean | "media_only";
      repairGarbledContent?: boolean;
    } = {}
  ): number {
    return upsertMessagesMultiSessionBatchRepo(this.getRepoContext(), accountWxid, bySession, opts);
  }

  sessionNeedsMetadataRepair(sessWxid: string): boolean {
    return sessionNeedsMetadataRepairRepo(this.getRepoContext(), sessWxid);
  }

  repairMessagesMetadataBatch(sessWxid: string, messages: StoredMessage[]): number {
    return repairMessagesMetadataBatchRepo(this.getRepoContext(), sessWxid, messages);
  }

  rebuildDailyStatsForSessions(sessionWxids: Iterable<string>): void {
    rebuildDailyStatsForSessionsRepo(this.getRepoContext(), sessionWxids);
  }

  syncGatewayTotalToStoredCount(sessWxid: string): void {
    this.stmt("UPDATE sessions SET gateway_total = msg_count WHERE wxid = ?").run(sessWxid);
  }

  getContactsCount(): number {
    return getContactsCountRepo(this.getRepoContext());
  }

  getSummary(): {
    sessions_count: number;
    messages_count: number;
    last_time: number;
    last_size: number;
  } {
    return getSummaryRepo(this.getRepoContext());
  }

  getIncrementalWatermarkSummary(): IncrementalWatermarkSummary {
    return getIncrementalWatermarkSummaryRepo(this.getRepoContext());
  }

  findSessionForRestore(hint: {
    talker: string;
    isgroup: boolean;
    startTime: number;
    endTime: number;
    nickName?: string;
  }): {
    wxid: string;
    nickname: string;
    remark: string;
    small_head: string;
    total: number;
    size_bytes: number;
    isgroup: boolean;
  } | null {
    return findSessionForRestoreRepo(this.getRepoContext(), hint);
  }

  querySessionList(opts: {
    page?: number;
    size?: number;
    type?: string;
    q?: string;
    sort?: string;
  } = {}) {
    return querySessionListRepo(this.getRepoContext(), opts);
  }

  getSessionRow(sessWxid: string): SessionRowSummary | undefined {
    return getSessionRowRepo(this.getRepoContext(), sessWxid);
  }

  queryMessages(
    sessWxid: string,
    opts: {
      page?: number;
      size?: number;
      msgType?: number | string;
      category?: string;
      q?: string;
      sender?: string;
      date?: string;
      dateStart?: string;
      dateEnd?: string;
      starred?: boolean;
      order?: "asc" | "desc";
      locateId?: string;
      tail?: boolean;
      cursorTime?: number;
      cursorRowid?: number;
      direction?: "before" | "after";
    } = {}
  ) {
    return queryMessagesRepo(this.getRepoContext(), sessWxid, opts);
  }

  searchGlobal(opts: {
    q?: string;
    sess?: string;
    category?: string;
    dateStart?: string;
    dateEnd?: string;
    page?: number;
    size?: number;
  } = {}) {
    return searchGlobalRepo(this.getRepoContext(), opts);
  }

  queryMediaGallery(opts: {
    category?: string;
    sess?: string;
    q?: string;
    page?: number;
    size?: number;
  } = {}) {
    return queryMediaGalleryRepo(this.getRepoContext(), opts);
  }

  querySessionDates(sessWxid?: string): Array<{ date: string; count: number }> {
    return querySessionDatesRepo(this.getRepoContext(), sessWxid);
  }

  hasStoredGroupMembers(sessWxid: string): boolean {
    return hasStoredGroupMembersRepo(this.getRepoContext(), sessWxid);
  }

  queryGroupMembers(sessWxid: string): Array<StoredGroupMember & { message_count: number }> {
    return queryGroupMembersRepo(this.getRepoContext(), sessWxid);
  }

  queryFriends(opts: { type?: number; page?: number; size?: number; q?: string } = {}) {
    return queryFriendsRepo(this.getRepoContext(), opts);
  }

  toggleMessageStar(sessWxid: string, msgId: string): boolean {
    return toggleMessageStarRepo(this.getRepoContext(), sessWxid, msgId);
  }

  setMessageStarred(sessWxid: string, msgId: string, starred: boolean): boolean {
    return setMessageStarredRepo(this.getRepoContext(), sessWxid, msgId, starred);
  }

  clearSessionStars(sessWxid: string): void {
    clearSessionStarsRepo(this.getRepoContext(), sessWxid);
  }

  clearAllStars(): void {
    clearAllStarsRepo(this.getRepoContext());
  }

  reconcileStarsWithIndex(stars: Record<string, string[]>): number {
    return reconcileStarsWithIndexRepo(this.getRepoContext(), stars);
  }

  /**
   * 单事务批量恢复星标消息并重算相关会话的 starred_count，替代逐条写入带来的 2N 次 WAL 提交。
   */
  restoreStarsBatch(stars: Record<string, string[]>): number {
    return restoreStarsBatchRepo(this.getRepoContext(), stars);
  }

  getAllStarredBySession(): Record<string, string[]> {
    return getAllStarredBySessionRepo(this.getRepoContext());
  }

  getStarredCountsBySession(): Map<string, number> {
    return getStarredCountsBySessionRepo(this.getRepoContext());
  }

  getStarredSet(sessWxid: string): Set<string> {
    return getStarredSetRepo(this.getRepoContext(), sessWxid);
  }

  /**
   * 按消息 ID 或 new_msg_ids 查询语音消息的缓存播放地址与源路径参数。
   */
  findVoiceMeta(
    sessWxid: string,
    msgIdOrNewIds: string
  ): { id: string; media_url?: string; voice_src?: string; new_msg_ids?: string } | null {
    return findVoiceMetaRepo(this.getRepoContext(), sessWxid, msgIdOrNewIds);
  }

  /**
   * 列出尚未完成 MP3 转码或可预热缓存的语音消息（msg_type=34）。
   */
  listVoiceCandidates(
    sessWxid?: string,
    limit = 500
  ): Array<{
    sess_wxid: string;
    msg_id: string;
    media_url: string;
    voice_src?: string;
    new_msg_ids?: string;
  }> {
    return listVoiceCandidatesRepo(this.getRepoContext(), sessWxid, limit);
  }

  /**
   * 按会话与消息 ID 查询文件附件消息的完整元数据与缓存媒体地址。
   */
  findFileMessageMeta(sessWxid: string, msgId: string): FileMessageMeta | null {
    return findFileMessageMetaRepo(this.getRepoContext(), sessWxid, msgId);
  }

  /**
   * 持久化缓存的语音文件路径，避免重复解析。
   */
  updateMessageMediaUrl(sessWxid: string, msgIdOrNewIds: string, mediaUrl: string): boolean {
    return updateMessageMediaUrlRepo(this.getRepoContext(), sessWxid, msgIdOrNewIds, mediaUrl);
  }

  deleteMessage(sessWxid: string, msgId: string): boolean {
    return deleteMessageRepo(this.getRepoContext(), sessWxid, msgId);
  }

  deleteSession(sessWxid: string): boolean {
    return deleteSessionRepo(this.getRepoContext(), sessWxid);
  }

  queryAvailableYears(): string[] {
    return queryAvailableYearsRepo(this.getRepoContext());
  }

  queryAnalytics(opts: { year?: string; scope?: "all" | "dm" | "group"; refresh?: boolean } = {}) {
    return queryAccountAnalytics((sql) => this.stmt(sql), this.getDataVersion(), opts);
  }

  queryYearlyInfo(year: string, scope: "all" | "dm" | "group" = "all") {
    return queryAccountYearlyInfo((sql) => this.stmt(sql), this.getDataVersion(), year, scope);
  }

  /**
   * 导出数据流式迭代（按会话分批流式读取，不将百万级消息全部堆进内存）。
   */
  countExportMessages(opts: {
    sessionIds?: string[];
    messageIds?: string[];
    dateStart?: string;
    dateEnd?: string;
    msgTypes?: number[];
    keyword?: string;
    includeSystem?: boolean;
  }) {
    return countExportMessagesRepo(this.getRepoContext(), opts);
  }

  iterateExportSessionMessages(
    sessWxid: string,
    opts: {
      messageIds?: string[];
      dateStart?: string;
      dateEnd?: string;
      msgTypes?: number[];
      keyword?: string;
      includeSystem?: boolean;
      order?: "asc" | "desc";
    }
  ): IterableIterator<StoredMessage> {
    return iterateExportSessionMessagesRepo(this.getRepoContext(), sessWxid, opts);
  }

  addBackupHistory(item: BackupHistoryItem): void {
    addBackupHistoryRepo(this.getRepoContext(), item);
  }

  getBackupHistory(limit = 30): BackupHistoryItem[] {
    return getBackupHistoryRepo(this.getRepoContext(), limit);
  }

  /**
   * 单次 SQL 聚合统计选择性备份命中的会话与消息数量，避免把消息全量水合为 JS 对象。
   */
  summarizeFilteredBackup(opts: {
    sessionIds?: string[];
    mediaTypes?: string[];
    dateStart?: string;
    dateEnd?: string;
  }): { sessionIds: string[]; totalMessages: number } {
    return summarizeFilteredBackupRepo(this.getRepoContext(), opts);
  }

  hasMessage(sessWxid: string, msgId: string): boolean {
    const row = this.stmt(
      "SELECT 1 AS hit FROM messages WHERE sess_wxid = ? AND msg_id = ? LIMIT 1"
    ).get(sessWxid, msgId);
    return Boolean(row);
  }

  hasMessageAtTime(sessWxid: string, createTime: number): boolean {
    const row = this.stmt(
      "SELECT 1 AS hit FROM messages WHERE sess_wxid = ? AND create_time = ? LIMIT 1"
    ).get(sessWxid, createTime);
    return Boolean(row);
  }

  getSyncWatermark(sessWxid: string) {
    return getSyncWatermarkRepo(this.getRepoContext(), sessWxid);
  }

  getAllSyncWatermarks() {
    return getAllSyncWatermarksRepo(this.getRepoContext());
  }

  upsertSyncWatermark(w: {
    sess_wxid: string;
    newest_msg_id: string;
    newest_msg_time: number;
    synced_count: number;
    status: string;
    last_error?: string;
  }): void {
    upsertSyncWatermarkRepo(this.getRepoContext(), w);
  }

  syncWatermarksFromStoredSessions(sessionWxids?: Iterable<string>): void {
    syncWatermarksFromStoredSessionsRepo(this.getRepoContext(), sessionWxids);
  }

  private getRepoContext(): AccountRepoContext {
    return {
      db: this.db,
      stmt: (sql) => this.stmt(sql),
      createRowHydrator: () => {
        const selfProfile = this.getAccountSelfProfile();
        return (row) => hydrateEnrichedMessageRow(row as EnrichedRawMessageRow, selfProfile);
      },
      bumpDataVersion: () => this.bumpDataVersion(),
      isBulkIngestActive: () => this.bulkIngestDepth > 0,
      markBulkIngestDirty: () => {
        this.bulkIngestDirty = true;
      },
      hasBulkLegacyShortIds: () => this.bulkHasLegacyShortIds ?? true,
      hasBulkCanonicalIds: () => this.bulkHasCanonicalIds ?? true,
      markBulkLegacyShortIdSeen: () => {
        this.bulkHasLegacyShortIds = true;
      },
      markBulkCanonicalIdSeen: () => {
        this.bulkHasCanonicalIds = true;
      },
      getMetaNumber: (key) => this.getMetaNumber(key),
      setMetaNumber: (key, val) => this.setMetaNumber(key, val),
      buildKeywordSearchClause,
      safeParseStringArray,
      activeSessionSql: ACTIVE_SESSION_SQL,
      enrichedSpeakSelectSql: ENRICHED_SPEAK_SELECT_SQL,
      enrichedSpeakJoinSql: ENRICHED_SPEAK_JOIN_SQL,
    };
  }

  optimizeFts(): void {
    this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize');");
  }

  checkpointWal(mode: "PASSIVE" | "TRUNCATE" = "PASSIVE"): boolean {
    return checkpointDatabase(this.db, mode);
  }

  close(): void {
    this.stmts.clear();
    try {
      this.checkpointWal("PASSIVE");
    } finally {
      this.db.close();
    }
  }
}
