import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AccountDb } from "../db/accountDb.js";
import {
  computeDeterministicFallbackMsgId,
  estimateMessageSize,
  isDefinitePersonalWxid,
} from "../db/helpers.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { StoredMessage } from "../db/types.js";
import { throwIfImportAborted, yieldToEventLoop } from "../xb-parser/xbMediaCopy.js";
import {
  buildXbGroupMemberList,
  buildXbSessionInputs,
  loadXbContactsAndGroups,
  type LoadedXbDirectoryMetadata,
} from "../xb-parser/xbMetadataLoader.js";
import {
  buildXbEmojiMd5Map,
  extractWxBackupEmojiInfo,
  parseWxBackupChatRow,
} from "../xb-parser/xbRowParser.js";
import {
  openWxBackupDbReadOnly,
  resolveWxBackupTargetWxid,
  scanWxBackupFolder,
} from "../xb-parser/xbScanner.js";
import { appLogStore } from "../core/logger.js";
import {
  BATCH_CHUNK_SIZE,
  DEFAULT_XB_XOR_KEY,
  decodeWxBackupHex,
  detectXbXorKey,
  normalizeWxBackupTimestamp,
  sqliteCursorValue,
  toSafeNumber,
  type WxBackupRawChatRow,
  type WxBackupScanAccount,
} from "../xb-parser/xbTypes.js";

const XB_FAST_CHUNK_SIZE = BATCH_CHUNK_SIZE;

export interface SharedXbFastSyncResult {
  matched: boolean;
  xbAccountWxid?: string;
  processedMessages: number;
  addedMessages: number;
  addedBytes: number;
  estimatedSizeBytes: number;
  touchedSessionIds: string[];
  xbSessionIds: string[];
  referencedMediaUrls: Set<string>;
}

export interface XbBoundsInspection {
  statKey: string;
  totalInXb: number;
  minRid: bigint | number | null;
  maxRid: bigint | number | null;
  firstFp: string;
  lastFp: string;
  xorKey: number;
}

function safeRealpath(targetPath: string): string {
  if (!targetPath) return "";
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function readXbRowFingerprint(db: DatabaseSync, rowid: bigint | number): string {
  const row = db
    .prepare(
      "SELECT session, speak, new_msgid, create_time FROM wx_chat WHERE rowid = ? LIMIT 1"
    )
    .get(rowid) as
    | {
        session?: string;
        speak?: string;
        new_msgid?: number | bigint | string;
        create_time?: number | bigint | string;
      }
    | undefined;
  if (!row) return "";
  return `${row.session ?? ""}|${row.speak ?? ""}|${String(row.new_msgid ?? "")}|${String(row.create_time ?? "")}`;
}

function findMatchingSharedXbAccount(
  store: SqliteStore,
  localMediaDir: string,
  canonicalWxid: string
): WxBackupScanAccount | null {
  if (!localMediaDir || !localMediaDir.trim()) return null;
  let accounts: WxBackupScanAccount[];
  try {
    accounts = scanWxBackupFolder(localMediaDir, store).accounts;
  } catch {
    return null;
  }
  if (accounts.length === 0) return null;

  const knownWxids = new Set<string>([
    canonicalWxid,
    ...store.getRemoteAliasesForCanonical(canonicalWxid),
  ]);

  for (const acc of accounts) {
    if (knownWxids.has(acc.wxid)) return acc;
    if (resolveWxBackupTargetWxid(store, acc.wxid, acc.alias) === canonicalWxid) {
      return acc;
    }
  }
  return null;
}

export interface SharedXbInspectionResult {
  matched: boolean;
  xbAccountWxid?: string;
  xbPath?: string;
  totalMessages: number;
  hasRows: boolean;
  hasUnsyncedChanges: boolean;
  fingerprint: string;
}

const XB_SCAN_CACHE_TTL_MS = 5_000;
const xbTargetPathCache = new Map<
  string,
  { checkedAt: number; target: WxBackupScanAccount | null }
>();
const xbInspectStatCache = new Map<string, XbBoundsInspection>();

function readFileStatStamp(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

export function inspectXbBoundsCached(
  xbPath: string,
  useCache = true
): XbBoundsInspection | null {
  const realXbPath = safeRealpath(xbPath);
  const statKey = `${readFileStatStamp(realXbPath)}|${readFileStatStamp(`${realXbPath}-wal`)}`;
  if (statKey.startsWith("missing|")) return null;

  const cached = useCache ? xbInspectStatCache.get(realXbPath) : undefined;
  if (cached && cached.statKey === statKey) {
    return cached;
  }

  try {
    const { db: xbDb, close } = openWxBackupDbReadOnly(realXbPath);
    try {
      const hasChatTable = xbDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wx_chat' LIMIT 1"
        )
        .get() as { name?: string } | undefined;
      let inspected: XbBoundsInspection;
      if (!hasChatTable?.name) {
        inspected = {
          statKey,
          totalInXb: 0,
          minRid: null,
          maxRid: null,
          firstFp: "",
          lastFp: "",
          xorKey: DEFAULT_XB_XOR_KEY,
        };
      } else {
        const bounds = xbDb
          .prepare(
            "SELECT COUNT(*) AS cnt, MIN(rowid) AS min_rid, MAX(rowid) AS max_rid FROM wx_chat"
          )
          .get() as {
          cnt: number | bigint;
          min_rid: number | bigint | null;
          max_rid: number | bigint | null;
        };
        const totalInXb = toSafeNumber(bounds?.cnt);
        const minRid = sqliteCursorValue(bounds?.min_rid);
        const maxRid = sqliteCursorValue(bounds?.max_rid);
        const firstFp = minRid !== null ? readXbRowFingerprint(xbDb, minRid) : "";
        const lastFp = maxRid !== null ? readXbRowFingerprint(xbDb, maxRid) : "";
        const xorKey = totalInXb > 0 ? detectXbXorKey(xbDb) : DEFAULT_XB_XOR_KEY;
        inspected = { statKey, totalInXb, minRid, maxRid, firstFp, lastFp, xorKey };
      }
      xbInspectStatCache.set(realXbPath, inspected);
      return inspected;
    } finally {
      close();
    }
  } catch {
    return null;
  }
}

/**
 * 单一权威 `.xb` 同步完成判定（SSOT）：
 * 统一供 `BackupCoordinator` 自动入库探测、`protocolTempCleanup` 加密分片清理与 `storageCacheRelief` 冗余原目录检测共同调用。
 * 基于 `xb_fast_*`（总行数 + 最大 rowid + 首尾行指纹 + 非入库进行中 + 本地消息总数不低于 `.xb` 行数）精确判定，
 * 兼容软硬链接或不同宿主机/容器挂载路径别名，无需脆弱的时间戳抽样猜测。
 */
export function evaluateXbSyncCoverage(opts: {
  accountDb: AccountDb | undefined;
  inspected: XbBoundsInspection;
}): boolean {
  const { accountDb, inspected } = opts;
  if (inspected.totalInXb <= 0 || inspected.minRid === null || inspected.maxRid === null) {
    return true;
  }
  if (!accountDb) return false;
  if (accountDb.getMetaString("xb_fast_in_progress") === "1") return false;

  const prevCount = accountDb.getMetaNumber("xb_fast_count");
  const prevMaxRidStr = accountDb.getMetaString("xb_fast_max_rowid");
  const prevFirstFp = accountDb.getMetaString("xb_fast_first_fp");
  const prevLastFp = accountDb.getMetaString("xb_fast_last_fp");

  const prevXorKeyStr = accountDb.getMetaString("xb_xor_key");
  const expectedXorKeyStr = String(inspected.xorKey);
  const xorKeyMismatch =
    (prevXorKeyStr !== "" && prevXorKeyStr !== expectedXorKeyStr) ||
    (prevXorKeyStr === "" && inspected.xorKey !== DEFAULT_XB_XOR_KEY);
  if (xorKeyMismatch) return false;

  if (
    prevCount === inspected.totalInXb &&
    prevMaxRidStr === String(inspected.maxRid) &&
    Boolean(inspected.firstFp) &&
    inspected.firstFp === prevFirstFp &&
    Boolean(inspected.lastFp) &&
    inspected.lastFp === prevLastFp
  ) {
    return accountDb.getSummary().messages_count >= inspected.totalInXb;
  }
  return false;
}

export function isXbFileSyncedToAccountDb(opts: {
  store: SqliteStore;
  xbPath: string;
  canonicalWxid: string;
  useCache?: boolean;
}): { synced: boolean; hasRows: boolean; totalMessages: number } {
  const inspected = inspectXbBoundsCached(opts.xbPath, opts.useCache ?? false);
  if (!inspected) {
    return { synced: false, hasRows: false, totalMessages: 0 };
  }
  if (inspected.totalInXb <= 0 || inspected.minRid === null || inspected.maxRid === null) {
    return { synced: true, hasRows: false, totalMessages: 0 };
  }
  const accountDb = opts.store.findAccountDb(opts.canonicalWxid);
  const synced = evaluateXbSyncCoverage({ accountDb, inspected });
  return {
    synced,
    hasRows: true,
    totalMessages: inspected.totalInXb,
  };
}

/**
 * Inspect whether a shared `.xb` backup file for `wxid` exists, contains parsed `wx_chat`
 * rows, and differs from the authoritative `xb_fast_*` watermark stored in `AccountDb`.
 */
export function inspectSharedXbSyncState(opts: {
  store: SqliteStore;
  localMediaDir: string;
  wxid: string;
  useCache?: boolean;
}): SharedXbInspectionResult {
  const { store, localMediaDir, wxid, useCache = true } = opts;
  const empty: SharedXbInspectionResult = {
    matched: false,
    totalMessages: 0,
    hasRows: false,
    hasUnsyncedChanges: false,
    fingerprint: "",
  };
  if (!localMediaDir || !localMediaDir.trim()) return empty;

  const cacheKey = `${localMediaDir}::${wxid}`;
  const now = Date.now();
  let target: WxBackupScanAccount | null;
  const cachedTarget = xbTargetPathCache.get(cacheKey);
  if (
    useCache &&
    cachedTarget &&
    now - cachedTarget.checkedAt < XB_SCAN_CACHE_TTL_MS &&
    (!cachedTarget.target || fs.existsSync(cachedTarget.target.xb_path))
  ) {
    target = cachedTarget.target;
  } else {
    target = findMatchingSharedXbAccount(store, localMediaDir, wxid);
    xbTargetPathCache.set(cacheKey, { checkedAt: now, target });
  }
  if (!target) return empty;

  const inspected = inspectXbBoundsCached(target.xb_path, useCache);
  if (!inspected) return empty;

  const { totalInXb, minRid, maxRid, lastFp } = inspected;
  if (totalInXb <= 0 || minRid === null || maxRid === null) {
    return {
      matched: true,
      xbAccountWxid: target.wxid,
      xbPath: target.xb_path,
      totalMessages: 0,
      hasRows: false,
      hasUnsyncedChanges: false,
      fingerprint: `${target.xb_path}:0`,
    };
  }

  const accountDb = store.findAccountDb(wxid);
  const alreadySynced = evaluateXbSyncCoverage({ accountDb, inspected });

  return {
    matched: true,
    xbAccountWxid: target.wxid,
    xbPath: target.xb_path,
    totalMessages: totalInXb,
    hasRows: true,
    hasUnsyncedChanges: !alreadySynced,
    fingerprint: `${target.xb_path}:${totalInXb}:${String(maxRid)}:${lastFp}:${alreadySynced ? "synced" : "pending"}`,
  };
}

/**
 * Convenience helper returning `true` when the matched shared `.xb` database contains parsed rows.
 */
export function hasSharedXbParsedMessages(opts: {
  store: SqliteStore;
  localMediaDir: string;
  wxid: string;
}): boolean {
  return inspectSharedXbSyncState({ ...opts, useCache: false }).hasRows;
}

function backfillEmojiUrlsFromOpenedXb(
  accountDb: AccountDb,
  xbDb: DatabaseSync,
  canonicalWxid: string,
  targetWxid: string,
  prebuiltMd5Map?: Map<string, string>,
  xorKey?: number
): number {
  if (accountDb.getMetaString("emoji_md5_backfill_v1") === "1") return 0;
  if (accountDb.countMissingEmojiUrls() === 0) {
    accountDb.setMetaString("emoji_md5_backfill_v1", "1");
    return 0;
  }
  const resolvedXorKey = xorKey ?? detectXbXorKey(xbDb);
  const md5Map = prebuiltMd5Map ?? buildXbEmojiMd5Map(xbDb, targetWxid, resolvedXorKey);
  if (md5Map.size === 0) {
    accountDb.setMetaString("emoji_md5_backfill_v1", "1");
    return 0;
  }

  let rows: Array<{
    _cursor_rowid?: bigint | number;
    id?: bigint | number | string;
    session?: string;
    speak?: string;
    content?: string;
    xml?: string;
    create_time?: bigint | number;
    new_msgid?: bigint | number | string;
  }> = [];
  try {
    rows = xbDb
      .prepare(
        `SELECT rowid AS _cursor_rowid, id, session, speak, content, xml, create_time, new_msgid
         FROM wx_chat
         WHERE msg_type = 47`
      )
      .all() as typeof rows;
  } catch {
    return 0;
  }

  const updates: Array<{ sessWxid: string; msgId: string; legacyId?: string; mediaUrl: string }> = [];
  for (const r of rows) {
    const sessWxid = (r.session || "").trim();
    if (!sessWxid) continue;
    const decContent = decodeWxBackupHex(r.content, resolvedXorKey);
    const decXml = decodeWxBackupHex(r.xml, resolvedXorKey);
    const info = extractWxBackupEmojiInfo(decContent, decXml, targetWxid);
    const mediaUrl = info.cdnUrl || (info.md5 ? md5Map.get(info.md5) : undefined);
    if (!mediaUrl) continue;

    const rawNewMsgId =
      r.new_msgid !== undefined && r.new_msgid !== null ? String(r.new_msgid).trim() : "";
    const hasValidNewMsgId = Boolean(rawNewMsgId && rawNewMsgId !== "0");
    const rawSpeak = (r.speak || "").trim();
    const mappedSpeak = targetWxid && rawSpeak === targetWxid ? canonicalWxid : rawSpeak;
    const msgId = hasValidNewMsgId
      ? rawNewMsgId
      : computeDeterministicFallbackMsgId({
          sessWxid,
          speak: mappedSpeak,
          createTime: normalizeWxBackupTimestamp(r.create_time),
          msgType: 47,
          content: "[动画表情]",
        });
    const rawId = r.id ?? r._cursor_rowid;
    const legacyId = rawId !== undefined && rawId !== null ? String(rawId).trim() : undefined;
    updates.push({ sessWxid, msgId, legacyId, mediaUrl });
  }

  const updated = accountDb.backfillEmojiMediaUrls(updates);
  accountDb.setMetaString("emoji_md5_backfill_v1", "1");
  return updated;
}

/**
 * Heal existing `msg_type = 47` rows in `AccountDb` that lack `media_url` by matching their
 * `.xb` `md5` attributes against other emoji rows carrying valid `cdnurl` values.
 */
export function backfillMissingEmojiUrlsFromSharedXb(opts: {
  store: SqliteStore;
  accountDb: AccountDb;
  localMediaDir: string;
  wxid: string;
}): number {
  const { store, accountDb, localMediaDir, wxid } = opts;
  if (accountDb.getMetaString("emoji_md5_backfill_v1") === "1") return 0;
  if (accountDb.countMissingEmojiUrls() === 0) {
    accountDb.setMetaString("emoji_md5_backfill_v1", "1");
    return 0;
  }
  const target = findMatchingSharedXbAccount(store, localMediaDir, wxid);
  if (!target) return 0;
  const { db: xbDb, close } = openWxBackupDbReadOnly(target.xb_path);
  try {
    return backfillEmojiUrlsFromOpenedXb(accountDb, xbDb, wxid, target.wxid);
  } finally {
    close();
  }
}

async function upsertAllMatchingXbGroupMembers(
  accountDb: AccountDb,
  metadata: LoadedXbDirectoryMetadata,
  targetWxid: string,
  filterSet: Set<string> | null
): Promise<void> {
  let processed = 0;
  for (const [sessWxid, gmMap] of metadata.groupMembersMap.entries()) {
    if (!sessWxid || isDefinitePersonalWxid(sessWxid)) continue;
    if (filterSet && !filterSet.has(sessWxid)) continue;
    const grp = metadata.groupsMap.get(sessWxid);
    accountDb.upsertGroupMembers(sessWxid, buildXbGroupMemberList(gmMap, grp, targetWxid));
    if (++processed % 32 === 0) await yieldToEventLoop();
  }
}

export interface UnifiedXbIngestOptions {
  xbDb: DatabaseSync;
  xbPath: string;
  targetWxid: string;
  canonicalWxid: string;
  accountDb: AccountDb;
  mode: "full" | "incremental" | "selective";
  preloadedMetadata?: LoadedXbDirectoryMetadata;
  includeDirectoryOnlyFriends?: boolean;
  chunkSize?: number;
  filterSet?: Set<string> | null;
  minTimeSec?: number | null;
  maxTimeSec?: number | null;
  signal?: AbortSignal;
  onMessageProgress?: (info: {
    processedMessages: number;
    totalMessages: number;
    addedMessages: number;
    addedBytes: number;
    processedBytes: number;
    sessionsCount: number;
  }) => void;
  onIndexingStart?: (pendingFtsRows: number, sessionsCount: number, processedMessages: number, addedMessages: number) => void;
  onIndexingProgress?: (info: {
    processedRows: number;
    totalRows: number;
    indexedRows: number;
    sessionsCount: number;
    processedMessages: number;
    addedMessages: number;
  }) => void;
}

export interface UnifiedXbIngestResult {
  hasRows: boolean;
  totalInXb: number;
  processedMessages: number;
  addedMessages: number;
  addedBytes: number;
  sessionsCount: number;
  touchedSessionIds: string[];
  xbSessionIds: string[];
  referencedMediaUrls: Set<string>;
}

/**
 * 统一 `.xb` 数据库入库核心引擎（SSOT）：
 * 被离线微备份目录迁移（`importWxBackupFolder`）与共享卷实时快速合并（`trySyncFromSharedXb`）共同调用，
 * 保证通讯录、会话分类、群成员与群主名册、消息幂等去重、分片 FTS5 全文索引、动画表情 CDN 补全、会话水位线与 `xb_fast_*` 五元组水印完全一致。
 */
export async function ingestOpenedXbDatabase(
  opts: UnifiedXbIngestOptions
): Promise<UnifiedXbIngestResult> {
  const {
    xbDb,
    xbPath,
    targetWxid,
    canonicalWxid,
    accountDb,
    mode,
    filterSet = null,
    minTimeSec = null,
    maxTimeSec = null,
    signal,
    chunkSize = BATCH_CHUNK_SIZE,
    onMessageProgress,
    onIndexingStart,
    onIndexingProgress,
  } = opts;

  const hasDateFilter =
    (minTimeSec !== null && minTimeSec !== undefined) ||
    (maxTimeSec !== null && maxTimeSec !== undefined);
  const isUnfiltered = !filterSet && !hasDateFilter;
  const includeDirectoryOnlyFriends = opts.includeDirectoryOnlyFriends ?? isUnfiltered;
  const realXbPath = safeRealpath(xbPath);

  const hasChatTable = xbDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wx_chat' LIMIT 1")
    .get() as { name?: string } | undefined;

  const metadata = opts.preloadedMetadata ?? loadXbContactsAndGroups(xbDb);
  const distinctSessionIds = hasChatTable?.name
    ? (
        xbDb
          .prepare("SELECT DISTINCT session FROM wx_chat WHERE session != ''")
          .all() as Array<{ session: string }>
      )
        .map((r) => r.session.trim())
        .filter(Boolean)
    : [];

  const sessionInputs = buildXbSessionInputs({
    distinctChatSessions: distinctSessionIds,
    targetWxid,
    friendsMap: metadata.friendsMap,
    groupsMap: metadata.groupsMap,
    groupMembersMap: metadata.groupMembersMap,
    filterSet,
    includeDirectoryOnlyFriends,
  });
  for (let i = 0; i < sessionInputs.length; i += 250) {
    throwIfImportAborted(signal);
    if (i) await yieldToEventLoop();
    accountDb.upsertSessions(sessionInputs.slice(i, i + 250));
  }
  await upsertAllMatchingXbGroupMembers(accountDb, metadata, targetWxid, filterSet);

  if (!hasChatTable?.name) {
    accountDb.reconcileSessionTypes();
    return {
      hasRows: false,
      totalInXb: 0,
      processedMessages: 0,
      addedMessages: 0,
      addedBytes: 0,
      sessionsCount: sessionInputs.length,
      touchedSessionIds: [],
      xbSessionIds: distinctSessionIds,
      referencedMediaUrls: new Set(),
    };
  }

  const bounds = xbDb
    .prepare("SELECT COUNT(*) AS cnt, MIN(rowid) AS min_rid, MAX(rowid) AS max_rid FROM wx_chat")
    .get() as {
    cnt: number | bigint;
    min_rid: number | bigint | null;
    max_rid: number | bigint | null;
  };
  const totalInXb = toSafeNumber(bounds?.cnt);
  const minRid = sqliteCursorValue(bounds?.min_rid);
  const maxRid = sqliteCursorValue(bounds?.max_rid);

  if (totalInXb <= 0 || minRid === null || maxRid === null) {
    accountDb.reconcileSessionTypes();
    return {
      hasRows: false,
      totalInXb: 0,
      processedMessages: 0,
      addedMessages: 0,
      addedBytes: 0,
      sessionsCount: sessionInputs.length,
      touchedSessionIds: [],
      xbSessionIds: distinctSessionIds,
      referencedMediaUrls: new Set(),
    };
  }

  const xorKey = detectXbXorKey(xbDb);
  const currentXorKeyStr = String(xorKey);
  const prevXorKeyStr = accountDb.getMetaString("xb_xor_key");
  const needsXorContentRepair =
    (prevXorKeyStr !== "" && prevXorKeyStr !== currentXorKeyStr) ||
    (prevXorKeyStr === "" &&
      xorKey !== DEFAULT_XB_XOR_KEY &&
      accountDb.getSummary().messages_count > 0);

  if (xorKey !== DEFAULT_XB_XOR_KEY || needsXorContentRepair) {
    appLogStore.info(
      "backup",
      `检测到非默认 .xb 异或密钥 0x${xorKey.toString(16).padStart(2, "0")}`,
      `xbPath=${realXbPath} prevXorKey=${prevXorKeyStr || "legacy(0x61)"} repair=${needsXorContentRepair}`
    );
  }

  const firstFp = readXbRowFingerprint(xbDb, minRid);
  const lastFp = readXbRowFingerprint(xbDb, maxRid);
  let lastRowid: bigint | number | null = null;
  let remainingEstimate = totalInXb;

  if (isUnfiltered && mode !== "full" && !needsXorContentRepair) {
    const prevPath = accountDb.getMetaString("xb_fast_path");
    const prevCount = accountDb.getMetaNumber("xb_fast_count");
    const prevMaxRidStr = accountDb.getMetaString("xb_fast_max_rowid");
    const prevFirstFp = accountDb.getMetaString("xb_fast_first_fp");
    const prevLastFp = accountDb.getMetaString("xb_fast_last_fp");
    const inProgress = accountDb.getMetaString("xb_fast_in_progress") === "1";
    const sameOrigin =
      Boolean(firstFp) &&
      firstFp === prevFirstFp &&
      (!prevPath || safeRealpath(prevPath) === realXbPath || firstFp === prevFirstFp);

    if (!inProgress && sameOrigin && prevMaxRidStr) {
      try {
        const prevMaxRid = BigInt(prevMaxRidStr);
        const curMaxBig = BigInt(String(maxRid));
        const anchorFp = readXbRowFingerprint(xbDb, prevMaxRid);
        if (anchorFp && anchorFp === prevLastFp) {
          if (
            curMaxBig === prevMaxRid &&
            totalInXb === prevCount &&
            accountDb.getSummary().messages_count >= totalInXb
          ) {
            if (!prevXorKeyStr) {
              accountDb.setMetaString("xb_xor_key", currentXorKeyStr);
            }
            backfillEmojiUrlsFromOpenedXb(
              accountDb,
              xbDb,
              canonicalWxid,
              targetWxid,
              undefined,
              xorKey
            );
            accountDb.reconcileSessionTypes();
            return {
              hasRows: true,
              totalInXb,
              processedMessages: 0,
              addedMessages: 0,
              addedBytes: 0,
              sessionsCount: sessionInputs.length,
              touchedSessionIds: [],
              xbSessionIds: distinctSessionIds,
              referencedMediaUrls: new Set(),
            };
          }
          if (curMaxBig > prevMaxRid) {
            lastRowid = prevMaxRid;
            remainingEstimate = Math.max(1, totalInXb - prevCount);
          }
        }
      } catch {
        lastRowid = null;
      }
    } else if (inProgress && sameOrigin) {
      const cursorRowidStr = accountDb.getMetaString("xb_fast_cursor_rowid");
      const cursorFp = accountDb.getMetaString("xb_fast_cursor_fp");
      if (cursorRowidStr && cursorFp) {
        try {
          const cursorRowid = BigInt(cursorRowidStr);
          if (readXbRowFingerprint(xbDb, cursorRowid) === cursorFp) {
            lastRowid = cursorRowid;
            const remRow = xbDb
              .prepare("SELECT COUNT(*) AS cnt FROM wx_chat WHERE rowid > ?")
              .get(cursorRowid) as { cnt?: number | bigint } | undefined;
            remainingEstimate = toSafeNumber(remRow?.cnt);
          }
        } catch {
          lastRowid = null;
        }
      }
    }
  }

  const chatColumns = `
    rowid AS _cursor_rowid, id, session, speak, msg_type, content, xml, type, status, create_time,
    msg_source, push_content, new_msgid, msg_seq, mutable_media_id_list, ex
  `;
  const selectFirstChunk = xbDb.prepare(
    `SELECT ${chatColumns} FROM wx_chat ORDER BY rowid ASC LIMIT ?`
  );
  const selectNextChunk = xbDb.prepare(
    `SELECT ${chatColumns} FROM wx_chat WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`
  );
  const emojiMd5CdnMap = buildXbEmojiMd5Map(xbDb, targetWxid, xorKey);

  const touchedSessions = new Set<string>();
  const referencedMediaUrls = new Set<string>();
  let processedMessages = 0;
  let processedBytes = 0;
  let addedMessages = 0;
  let addedBytes = 0;
  let chunksProcessed = 0;
  const pendingWatermarks = new Set<string>();

  accountDb.beginBulkIngest();
  try {
    while (true) {
      throwIfImportAborted(signal);
      const rows = (
        lastRowid === null
          ? selectFirstChunk.all(chunkSize)
          : selectNextChunk.all(lastRowid, chunkSize)
      ) as unknown as Array<WxBackupRawChatRow & { _cursor_rowid: bigint | number | string }>;
      if (rows.length === 0) break;

      const bySession = new Map<string, StoredMessage[]>();
      let chunkEstBytes = 0;
      let candidateRowsInChunk = 0;
      for (const r of rows) {
        const cursor = sqliteCursorValue(r._cursor_rowid);
        if (cursor !== null) lastRowid = cursor;
        const sessWxid = (r.session || "").trim();
        if (!sessWxid || (filterSet && !filterSet.has(sessWxid))) continue;
        const rowForParse: WxBackupRawChatRow =
          r.id === null || r.id === undefined ? { ...r, id: r._cursor_rowid } : r;
        const parsed = parseWxBackupChatRow(
          rowForParse,
          canonicalWxid,
          metadata.friendsMap,
          metadata.groupMembersMap,
          targetWxid,
          emojiMd5CdnMap,
          xorKey
        );
        if (
          (minTimeSec !== null && minTimeSec !== undefined && parsed.create_time < minTimeSec) ||
          (maxTimeSec !== null && maxTimeSec !== undefined && parsed.create_time > maxTimeSec)
        ) {
          continue;
        }
        const msgSize = estimateMessageSize(parsed);
        processedBytes += msgSize;
        chunkEstBytes += msgSize;
        candidateRowsInChunk += 1;
        touchedSessions.add(sessWxid);
        if (!hasDateFilter) pendingWatermarks.add(sessWxid);
        if (parsed.media_url?.startsWith("/WeChatFiles/")) referencedMediaUrls.add(parsed.media_url);
        if (parsed.thumb_url?.startsWith("/WeChatFiles/")) referencedMediaUrls.add(parsed.thumb_url);

        let list = bySession.get(sessWxid);
        if (!list) {
          list = [];
          bySession.set(sessWxid, list);
        }
        list.push(parsed);
      }

      if (bySession.size > 0) {
        const added = accountDb.upsertMessagesMultiSessionBatch(canonicalWxid, bySession, {
          repairMediaAndMeta: mode === "full" || needsXorContentRepair ? true : "media_only",
          repairGarbledContent: needsXorContentRepair,
        });
        if (added > 0) {
          addedMessages += added;
          const avgRowBytes =
            candidateRowsInChunk > 0 ? chunkEstBytes / candidateRowsInChunk : 256;
          addedBytes += Math.round(avgRowBytes * added);
        }
      }

      chunksProcessed += 1;
      if (isUnfiltered && lastRowid !== null) {
        accountDb.setMetaEntries({
          xb_fast_path: realXbPath,
          xb_fast_first_fp: firstFp,
          xb_fast_cursor_rowid: String(lastRowid),
          xb_fast_cursor_fp: readXbRowFingerprint(xbDb, lastRowid),
          xb_fast_in_progress: "1",
        });
      }
      if (chunksProcessed % 4 === 0 && pendingWatermarks.size > 0) {
        accountDb.syncWatermarksFromStoredSessions(pendingWatermarks);
        pendingWatermarks.clear();
      }

      processedMessages += rows.length;
      const sessionsCount = Math.max(sessionInputs.length, touchedSessions.size);
      onMessageProgress?.({
        processedMessages,
        totalMessages: Math.max(remainingEstimate, processedMessages),
        addedMessages,
        addedBytes,
        processedBytes,
        sessionsCount,
      });

      if (rows.length === chunkSize) {
        await yieldToEventLoop();
      }
    }

    const pendingFtsRows = Math.max(
      0,
      accountDb.getMaxMessageRowid() - accountDb.getBulkFtsFlushedUpToRowid()
    );
    const sessionsCount = Math.max(sessionInputs.length, touchedSessions.size);
    if (pendingFtsRows > 0) {
      onIndexingStart?.(pendingFtsRows, sessionsCount, processedMessages, addedMessages);
      await accountDb.flushBulkFtsChunked({
        chunkSize: 1000,
        signal,
        onProgress: ({ processedRows, totalRows, indexedRows }) => {
          onIndexingProgress?.({
            processedRows,
            totalRows,
            indexedRows,
            sessionsCount,
            processedMessages,
            addedMessages,
          });
        },
      });
    }
  } finally {
    try {
      // Cancellation still needs to index committed rows before restoring the trigger.
      if (accountDb.getMaxMessageRowid() > accountDb.getBulkFtsFlushedUpToRowid()) {
        await accountDb.flushBulkFtsChunked({ chunkSize: 1000 });
      }
    } finally {
      accountDb.endBulkIngest();
    }
    const sessions = [...touchedSessions];
    for (let i = 0; i < sessions.length; i += 250) {
      if (i) await yieldToEventLoop();
      const batch = sessions.slice(i, i + 250);
      for (const id of batch) accountDb.syncGatewayTotalToStoredCount(id);
      if (!hasDateFilter) accountDb.syncWatermarksFromStoredSessions(batch);
    }
  }

  if (needsXorContentRepair && touchedSessions.size > 0) {
    for (const id of touchedSessions) {
      accountDb.rebuildDailyStatsForSessions([id]);
      await yieldToEventLoop();
    }
  }

  accountDb.reconcileSessionTypes();

  if (isUnfiltered) {
    backfillEmojiUrlsFromOpenedXb(
      accountDb,
      xbDb,
      canonicalWxid,
      targetWxid,
      emojiMd5CdnMap,
      xorKey
    );
    accountDb.setMetaEntries({
      xb_fast_path: realXbPath,
      xb_fast_count: String(totalInXb),
      xb_fast_max_rowid: String(maxRid),
      xb_fast_first_fp: firstFp,
      xb_fast_last_fp: lastFp,
      xb_fast_in_progress: "0",
      xb_fast_cursor_rowid: "",
      xb_fast_cursor_fp: "",
      xb_xor_key: currentXorKeyStr,
      emoji_md5_backfill_v1: "1",
    });
  }

  return {
    hasRows: true,
    totalInXb,
    processedMessages,
    addedMessages,
    addedBytes,
    sessionsCount: Math.max(sessionInputs.length, touchedSessions.size),
    touchedSessionIds: [...touchedSessions],
    xbSessionIds: distinctSessionIds,
    referencedMediaUrls,
  };
}

/**
 * Direct shared-volume `.xb` fast-path merge:
 * When `amicite-protocol` and `amicite-app` share `/protocol-shares`, reads `<wxid>.xb`
 * directly via local SQLite B-tree cursor instead of thousands of HTTP `/api/msg/sess_chat`
 * offset pages.
 */
export async function trySyncFromSharedXb(opts: {
  store: SqliteStore;
  accountDb: AccountDb;
  localMediaDir: string;
  wxid: string;
  mode: "full" | "incremental" | "selective";
  filterSet: Set<string> | null;
  minTimeSec?: number | null;
  maxTimeSec?: number | null;
  signal: AbortSignal;
  onProgress?: (info: {
    processedMessages: number;
    totalMessages: number;
    addedMessages: number;
    addedBytes: number;
    sessionsCount: number;
  }) => void;
}): Promise<SharedXbFastSyncResult> {
  const {
    store,
    accountDb,
    localMediaDir,
    wxid,
    mode,
    filterSet,
    minTimeSec = null,
    maxTimeSec = null,
    signal,
    onProgress,
  } = opts;

  const target = findMatchingSharedXbAccount(store, localMediaDir, wxid);
  if (!target) {
    return {
      matched: false,
      processedMessages: 0,
      addedMessages: 0,
      addedBytes: 0,
      estimatedSizeBytes: 0,
      touchedSessionIds: [],
      xbSessionIds: [],
      referencedMediaUrls: new Set(),
    };
  }

  if (target.wxid !== wxid) {
    store.linkAccountAlias(target.wxid, wxid, target.alias || "");
  }
  if (!store.getKV(`media_root:${wxid}`)) {
    store.setKV(`media_root:${wxid}`, target.media_root_dir);
  }

  const { db: xbDb, close } = openWxBackupDbReadOnly(target.xb_path);
  try {
    const ingested = await ingestOpenedXbDatabase({
      xbDb,
      xbPath: target.xb_path,
      targetWxid: target.wxid,
      canonicalWxid: wxid,
      accountDb,
      mode,
      chunkSize: XB_FAST_CHUNK_SIZE,
      filterSet,
      minTimeSec,
      maxTimeSec,
      signal,
      onMessageProgress: onProgress
        ? ({ processedMessages, totalMessages, addedMessages, addedBytes, sessionsCount }) =>
            onProgress({
              processedMessages,
              totalMessages,
              addedMessages,
              addedBytes,
              sessionsCount,
            })
        : undefined,
    });

    if (!ingested.hasRows) {
      return {
        matched: false,
        processedMessages: 0,
        addedMessages: 0,
        addedBytes: 0,
        estimatedSizeBytes: target.estimated_size_bytes,
        touchedSessionIds: [],
        xbSessionIds: ingested.xbSessionIds,
        referencedMediaUrls: new Set(),
      };
    }

    return {
      matched: true,
      xbAccountWxid: target.wxid,
      processedMessages: ingested.processedMessages,
      addedMessages: ingested.addedMessages,
      addedBytes: ingested.addedBytes,
      estimatedSizeBytes: target.estimated_size_bytes,
      touchedSessionIds: ingested.touchedSessionIds,
      xbSessionIds: ingested.xbSessionIds,
      referencedMediaUrls: ingested.referencedMediaUrls,
    };
  } finally {
    close();
  }
}
