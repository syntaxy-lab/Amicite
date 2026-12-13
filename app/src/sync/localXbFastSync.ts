import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { throwIfImportAborted, yieldToEventLoop } from "../backup/wxBackupMediaCopy.js";
import {
  buildXbEmojiMd5Map,
  extractWxBackupEmojiInfo,
  parseWxBackupChatRow,
} from "../backup/wxBackupRowParser.js";
import {
  openWxBackupDbReadOnly,
  resolveWxBackupTargetWxid,
  scanWxBackupFolder,
} from "../backup/wxBackupScanner.js";
import {
  decodeWxBackupHex,
  normalizeWxBackupMediaUrl,
  normalizeWxBackupTimestamp,
  sqliteCursorValue,
  toSafeNumber,
  type WxBackupFriendRecord,
  type WxBackupGroupMemberRecord,
  type WxBackupRawChatRow,
  type WxBackupScanAccount,
} from "../backup/wxBackupTypes.js";
import { CONTACT_TYPE } from "../constants.js";
import type { AccountDb, UpsertSessionInput } from "../db/accountDb.js";
import {
  computeDeterministicFallbackMsgId,
  estimateMessageSize,
  formatSessionDisplayName,
  isDefinitePersonalWxid,
  isGroupWxid,
  normalizeSessionClassification,
} from "../db/helpers.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { StoredGroupMember, StoredMessage } from "../db/types.js";

const XB_FAST_CHUNK_SIZE = 5000;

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

  const localUser = store.getUser(canonicalWxid);
  const localAlias = (localUser?.alias ?? "").trim().toLowerCase();
  const knownWxids = new Set<string>([
    canonicalWxid,
    ...store.getRemoteAliasesForCanonical(canonicalWxid),
  ]);

  for (const acc of accounts) {
    if (knownWxids.has(acc.wxid)) return acc;
    if (resolveWxBackupTargetWxid(store, acc.wxid, acc.alias) === canonicalWxid) {
      return acc;
    }
    if (localAlias && acc.alias && acc.alias.trim().toLowerCase() === localAlias) {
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
const xbInspectStatCache = new Map<
  string,
  {
    statKey: string;
    totalInXb: number;
    minRid: bigint | number | null;
    maxRid: bigint | number | null;
    firstFp: string;
    lastFp: string;
  }
>();

function readFileStatStamp(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

/**
 * Inspect whether a shared `.xb` backup file for `wxid` exists, contains parsed `wx_chat`
 * rows, and differs from the last completed `xb_fast_*` watermark stored in `AccountDb`.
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
  let target: WxBackupScanAccount | null = null;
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

  const statKey = `${readFileStatStamp(target.xb_path)}|${readFileStatStamp(`${target.xb_path}-wal`)}`;
  if (statKey.startsWith("missing|")) return empty;

  let inspected = useCache ? xbInspectStatCache.get(target.xb_path) : undefined;
  if (!inspected || inspected.statKey !== statKey) {
    try {
      const { db: xbDb, close } = openWxBackupDbReadOnly(target.xb_path);
      try {
        const hasChatTable = xbDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wx_chat' LIMIT 1"
          )
          .get() as { name?: string } | undefined;
        if (!hasChatTable?.name) {
          inspected = {
            statKey,
            totalInXb: 0,
            minRid: null,
            maxRid: null,
            firstFp: "",
            lastFp: "",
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
          inspected = { statKey, totalInXb, minRid, maxRid, firstFp, lastFp };
        }
        xbInspectStatCache.set(target.xb_path, inspected);
      } finally {
        close();
      }
    } catch {
      return empty;
    }
  }

  const { totalInXb, minRid, maxRid, firstFp, lastFp } = inspected;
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
  let alreadySynced = false;
  if (accountDb) {
    const prevPath = accountDb.getMetaString("xb_fast_path");
    const prevCount = accountDb.getMetaNumber("xb_fast_count");
    const prevMaxRidStr = accountDb.getMetaString("xb_fast_max_rowid");
    const prevFirstFp = accountDb.getMetaString("xb_fast_first_fp");
    const prevLastFp = accountDb.getMetaString("xb_fast_last_fp");
    const inProgress = accountDb.getMetaString("xb_fast_in_progress") === "1";
    alreadySynced =
      !inProgress &&
      prevPath === target.xb_path &&
      prevMaxRidStr === String(maxRid) &&
      totalInXb === prevCount &&
      Boolean(firstFp) &&
      firstFp === prevFirstFp &&
      Boolean(lastFp) &&
      lastFp === prevLastFp;
  }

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
  prebuiltMd5Map?: Map<string, string>
): number {
  if (accountDb.getMetaString("emoji_md5_backfill_v1") === "1") return 0;
  if (accountDb.countMissingEmojiUrls() === 0) {
    accountDb.setMetaString("emoji_md5_backfill_v1", "1");
    return 0;
  }
  const md5Map = prebuiltMd5Map ?? buildXbEmojiMd5Map(xbDb, targetWxid);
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
    const decContent = decodeWxBackupHex(r.content);
    const decXml = decodeWxBackupHex(r.xml);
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

/**
 * Direct shared-volume `.xb` fast-path merge:
 * When `amicite-protocol` and `amicite-app` share `/protocol-shares`, reads `<wxid>.xb`
 * directly via local SQLite B-tree cursor instead of thousands of HTTP `/api/msg/sess_chat`
 * offset pages:
 * - If `.xb` was appended in-place, resumes at `rowid > prev_max_rowid` (`O(Δ)`).
 * - If `.xb` was rebuilt/replaced by a fresh phone migration, merges all rows via
 *   `INSERT OR IGNORE` so 100% of existing archived messages in `AccountDb` are preserved
 *   alongside all newly migrated historical and recent messages.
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
  const hasDateFilter =
    (minTimeSec !== null && minTimeSec !== undefined) ||
    (maxTimeSec !== null && maxTimeSec !== undefined);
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

  const { db: xbDb, close } = openWxBackupDbReadOnly(target.xb_path);
  try {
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
    if (totalInXb <= 0 || minRid === null || maxRid === null) {
      return {
        matched: false,
        processedMessages: 0,
        addedMessages: 0,
        addedBytes: 0,
        estimatedSizeBytes: target.estimated_size_bytes,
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

    const firstFp = readXbRowFingerprint(xbDb, minRid);
    const lastFp = readXbRowFingerprint(xbDb, maxRid);
    const readDistinctXbSessionIds = () =>
      (
        xbDb
          .prepare("SELECT DISTINCT session FROM wx_chat WHERE session != ''")
          .all() as Array<{ session: string }>
      )
        .map((r) => r.session.trim())
        .filter(Boolean);

    let lastRowid: bigint | number | null = null;
    let remainingEstimate = totalInXb;

    if (!filterSet && !hasDateFilter && mode !== "full") {
      const prevPath = accountDb.getMetaString("xb_fast_path");
      const prevCount = accountDb.getMetaNumber("xb_fast_count");
      const prevMaxRidStr = accountDb.getMetaString("xb_fast_max_rowid");
      const prevFirstFp = accountDb.getMetaString("xb_fast_first_fp");
      const prevLastFp = accountDb.getMetaString("xb_fast_last_fp");
      const inProgress = accountDb.getMetaString("xb_fast_in_progress") === "1";

      if (!inProgress && prevPath === target.xb_path && prevMaxRidStr && firstFp && firstFp === prevFirstFp) {
        try {
          const prevMaxRid = BigInt(prevMaxRidStr);
          const curMaxBig = BigInt(String(maxRid));
          const anchorFp = readXbRowFingerprint(xbDb, prevMaxRid);
          if (anchorFp && anchorFp === prevLastFp) {
            if (curMaxBig === prevMaxRid && totalInXb === prevCount) {
              backfillEmojiUrlsFromOpenedXb(accountDb, xbDb, wxid, target.wxid);
              return {
                matched: true,
                xbAccountWxid: target.wxid,
                processedMessages: 0,
                addedMessages: 0,
                addedBytes: 0,
                estimatedSizeBytes: target.estimated_size_bytes,
                touchedSessionIds: [],
                xbSessionIds: readDistinctXbSessionIds(),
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
      } else if (prevPath === target.xb_path && firstFp && firstFp === prevFirstFp && inProgress) {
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

    const tableRows = xbDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tables = new Set(tableRows.map((r) => r.name));

    const friendsMap = new Map<string, WxBackupFriendRecord>();
    if (tables.has("wx_friend")) {
      const friendRows = xbDb
        .prepare(
          `SELECT friend_id, nickname, small_head, remark, contact_type, alias,
                  country, provice, city, sex, status
           FROM wx_friend`
        )
        .all() as unknown as WxBackupFriendRecord[];
      for (const f of friendRows) {
        if (!f.friend_id) continue;
        friendsMap.set(f.friend_id, {
          ...f,
          contact_type: toSafeNumber(f.contact_type),
          sex: toSafeNumber(f.sex),
          status: toSafeNumber(f.status),
        });
      }
    }

    const groupsMap = new Map<
      string,
      {
        groupid: string;
        nickName: string;
        remark: string;
        memberCount: number;
        smallHeadImgUrl: string;
        chatroomStatus: number;
        chatRoomOwner: string;
      }
    >();
    if (tables.has("wx_group")) {
      const gRows = xbDb
        .prepare(
          `SELECT groupid, nickName, remark, memberCount, smallHeadImgUrl, chatroomStatus, chatRoomOwner
           FROM wx_group`
        )
        .all() as Array<{
        groupid: string;
        nickName: string;
        remark: string;
        memberCount: number | bigint;
        smallHeadImgUrl: string;
        chatroomStatus: number | bigint;
        chatRoomOwner: string;
      }>;
      for (const g of gRows) {
        if (g.groupid) {
          groupsMap.set(g.groupid, {
            ...g,
            memberCount: toSafeNumber(g.memberCount),
            chatroomStatus: toSafeNumber(g.chatroomStatus),
          });
        }
      }
    }

    const groupMembersMap = new Map<string, Map<string, WxBackupGroupMemberRecord>>();
    if (tables.has("wx_group_member")) {
      const gmRows = xbDb
        .prepare(
          `SELECT groupid, member, nickname, displayName, smallHeadImgUrl, status, chatroomMemberFlag
           FROM wx_group_member`
        )
        .all() as unknown as WxBackupGroupMemberRecord[];
      for (const gm of gmRows) {
        if (!gm.groupid || !gm.member) continue;
        let byMember = groupMembersMap.get(gm.groupid);
        if (!byMember) {
          byMember = new Map<string, WxBackupGroupMemberRecord>();
          groupMembersMap.set(gm.groupid, byMember);
        }
        byMember.set(gm.member, {
          ...gm,
          status: toSafeNumber(gm.status),
          chatroomMemberFlag: toSafeNumber(gm.chatroomMemberFlag),
        });
      }
    }

    const sessionRows = xbDb
      .prepare("SELECT DISTINCT session FROM wx_chat WHERE session != ''")
      .all() as Array<{ session: string }>;
    const sessionInputs: UpsertSessionInput[] = [];
    for (const sr of sessionRows) {
      const sessWxid = sr.session.trim();
      if (!sessWxid || (filterSet && !filterSet.has(sessWxid))) continue;
      const grp = groupsMap.get(sessWxid);
      const fr = friendsMap.get(sessWxid);
      const gmMap = groupMembersMap.get(sessWxid);
      const hasGroupMeta = Boolean(grp) || Boolean(gmMap && gmMap.size > 0);
      const classified = normalizeSessionClassification({
        wxid: sessWxid,
        isgroup: !isDefinitePersonalWxid(sessWxid) && (isGroupWxid(sessWxid) || hasGroupMeta),
        contact_type: grp
          ? grp.chatroomStatus === 1
            ? CONTACT_TYPE.QUIT_GROUP
            : CONTACT_TYPE.GROUP
          : fr?.contact_type,
        isquit: Boolean(grp?.chatroomStatus === 1),
        alias: fr?.alias,
        gender: fr?.sex || 0,
        hasGroupMeta,
      });
      const isgroup = classified.isgroup;
      const displayNick = formatSessionDisplayName({
        talker: sessWxid,
        rawNick: isgroup ? grp?.nickName || fr?.nickname : fr?.nickname,
        matchedNickname: fr?.nickname,
        matchedRemark: isgroup ? grp?.remark || fr?.remark : fr?.remark,
        matchedWxid: sessWxid,
        isgroup,
      });
      const members: StoredGroupMember[] | undefined =
        isgroup && gmMap
          ? [...gmMap.values()].map((gm) => ({
            wxid: gm.member,
            nickname: gm.nickname || gm.member,
            display_name: gm.displayName || undefined,
            head:
              normalizeWxBackupMediaUrl(gm.smallHeadImgUrl, target.wxid) ||
              gm.smallHeadImgUrl ||
              undefined,
            role: grp?.chatRoomOwner && grp.chatRoomOwner === gm.member ? "owner" : "member",
          }))
        : undefined;
      const rawHead = isgroup ? grp?.smallHeadImgUrl || fr?.small_head : fr?.small_head;
      const smallHead = normalizeWxBackupMediaUrl(rawHead, target.wxid) || (rawHead || "").trim();
      const region = [fr?.country, fr?.provice, fr?.city].filter(Boolean).join(" ").trim();
      sessionInputs.push({
        wxid: sessWxid,
        nickname: displayNick,
        remark: (isgroup ? grp?.remark || fr?.remark : fr?.remark) || undefined,
        small_head: smallHead || undefined,
        alias: fr?.alias || undefined,
        contact_type: classified.contact_type,
        isgroup,
        isquit: classified.isquit,
        gender: fr?.sex || 0,
        region: region || undefined,
        gateway_member_count: isgroup ? grp?.memberCount || members?.length || 0 : 2,
        members,
      });
    }
    if (sessionInputs.length > 0) {
      accountDb.upsertSessions(sessionInputs);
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

    const emojiMd5CdnMap = buildXbEmojiMd5Map(xbDb, target.wxid);

    const touchedSessions = new Set<string>();
    const referencedMediaUrls = new Set<string>();
    let processedMessages = 0;
    let addedMessages = 0;
    let addedBytes = 0;
    let chunksProcessed = 0;

    accountDb.beginBulkIngest();
    try {
      while (true) {
        throwIfImportAborted(signal);
        const rows = (
          lastRowid === null
            ? selectFirstChunk.all(XB_FAST_CHUNK_SIZE)
            : selectNextChunk.all(lastRowid, XB_FAST_CHUNK_SIZE)
        ) as unknown as Array<WxBackupRawChatRow & { _cursor_rowid: bigint | number | string }>;
        if (rows.length === 0) break;

        const bySession = new Map<string, StoredMessage[]>();
        for (const r of rows) {
          const cursor = sqliteCursorValue(r._cursor_rowid);
          if (cursor !== null) lastRowid = cursor;
          const sessWxid = (r.session || "").trim();
          if (!sessWxid || (filterSet && !filterSet.has(sessWxid))) continue;
          const rowForParse: WxBackupRawChatRow =
            r.id === null || r.id === undefined ? { ...r, id: r._cursor_rowid } : r;
          const parsed = parseWxBackupChatRow(
            rowForParse,
            wxid,
            friendsMap,
            groupMembersMap,
            target.wxid,
            emojiMd5CdnMap
          );
          if (
            (minTimeSec !== null && minTimeSec !== undefined && parsed.create_time < minTimeSec) ||
            (maxTimeSec !== null && maxTimeSec !== undefined && parsed.create_time > maxTimeSec)
          ) {
            continue;
          }
          let list = bySession.get(sessWxid);
          if (!list) {
            list = [];
            bySession.set(sessWxid, list);
          }
          list.push(parsed);
        }

        let sliceStartMs = Date.now();
        for (const [sessWxid, batch] of bySession.entries()) {
          for (let offset = 0; offset < batch.length; offset += 250) {
            const subBatch = batch.length > 250 ? batch.slice(offset, offset + 250) : batch;
            const added = accountDb.upsertMessagesBatch(wxid, sessWxid, subBatch, {
              repairMediaAndMeta: mode === "full" ? true : "media_only",
            });
            touchedSessions.add(sessWxid);
            if (added > 0) {
              addedMessages += added;
              for (const m of subBatch) {
                addedBytes += estimateMessageSize(m);
                if (m.media_url?.startsWith("/WeChatFiles/")) referencedMediaUrls.add(m.media_url);
                if (m.thumb_url?.startsWith("/WeChatFiles/")) referencedMediaUrls.add(m.thumb_url);
              }
            }
            if (Date.now() - sliceStartMs >= 25) {
              await yieldToEventLoop();
              sliceStartMs = Date.now();
            }
          }
        }

        chunksProcessed += 1;
        if (!filterSet && !hasDateFilter && lastRowid !== null) {
          accountDb.setMetaEntries({
            xb_fast_path: target.xb_path,
            xb_fast_first_fp: firstFp,
            xb_fast_cursor_rowid: String(lastRowid),
            xb_fast_cursor_fp: readXbRowFingerprint(xbDb, lastRowid),
            xb_fast_in_progress: "1",
          });
        }
        if (!hasDateFilter && chunksProcessed % 4 === 0 && touchedSessions.size > 0) {
          accountDb.syncWatermarksFromStoredSessions(touchedSessions);
        }

        processedMessages += rows.length;
        onProgress?.({
          processedMessages,
          totalMessages: Math.max(remainingEstimate, processedMessages),
          addedMessages,
          addedBytes,
          sessionsCount: Math.max(sessionInputs.length, touchedSessions.size),
        });

        if (rows.length === XB_FAST_CHUNK_SIZE) {
          await yieldToEventLoop();
        }
      }
    } finally {
      accountDb.endBulkIngest();
      if (touchedSessions.size > 0) {
        for (const sessWxid of touchedSessions) {
          accountDb.syncGatewayTotalToStoredCount(sessWxid);
        }
        if (!hasDateFilter) {
          accountDb.syncWatermarksFromStoredSessions(touchedSessions);
        }
      }
    }

    accountDb.reconcileSessionTypes();

    if (!filterSet && !hasDateFilter) {
      backfillEmojiUrlsFromOpenedXb(accountDb, xbDb, wxid, target.wxid, emojiMd5CdnMap);
      accountDb.setMetaEntries({
        xb_fast_path: target.xb_path,
        xb_fast_count: String(totalInXb),
        xb_fast_max_rowid: String(maxRid),
        xb_fast_first_fp: firstFp,
        xb_fast_last_fp: lastFp,
        xb_fast_in_progress: "0",
        xb_fast_cursor_rowid: "",
        xb_fast_cursor_fp: "",
      });
    }

    return {
      matched: true,
      xbAccountWxid: target.wxid,
      processedMessages,
      addedMessages,
      addedBytes,
      estimatedSizeBytes: target.estimated_size_bytes,
      touchedSessionIds: [...touchedSessions],
      xbSessionIds: sessionRows.map((r) => r.session.trim()).filter(Boolean),
      referencedMediaUrls,
    };
  } finally {
    close();
  }
}
