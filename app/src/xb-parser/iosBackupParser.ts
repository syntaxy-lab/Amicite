import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { StoredMessage, UpsertSessionInput } from "../domain/entities.js";
import {
  computeDeterministicFallbackMsgId,
  formatWechatXmlSummary,
} from "../domain/messagePrimitives.js";
import type { XbAccountLookupPort } from "../domain/ports.js";
import { MSG_TYPE } from "../shared/constants.js";
import {
  normalizeWxBackupTimestamp,
  toSafeNumber,
  type WxBackupScanAccount,
} from "./xbTypes.js";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");
const IOS_WECHAT_DOMAIN = "AppDomain-com.tencent.xin";
const HEX32_RE = /^[0-9a-f]{32}$/i;
const ALL_ZERO_HASH = "00000000000000000000000000000000";

const WELL_KNOWN_WECHAT_IDS = [
  "filehelper",
  "weixin",
  "fmessage",
  "medianote",
  "floatbottle",
  "qmessage",
  "qqmail",
  "tmessage",
  "newsapp",
  "brandsessionholder",
  "notification_messages",
];

export interface IosManifestFileEntry {
  fileID: string;
  relativePath: string;
  absPath: string;
}

export interface IosContactInfo {
  wxid: string;
  nickname: string;
  remark: string;
  alias: string;
  head: string;
  contactType: number;
  isGroup: boolean;
}

export interface IosMediaRef {
  srcAbsPath: string;
  destRelPath: string;
}

export interface IosResolvedAccountBundle {
  backupDir: string;
  manifestPath: string;
  accountHash: string;
  wxid: string;
  nickname: string;
  alias: string;
  head: string;
  contactsByWxid: Map<string, IosContactInfo>;
  wxidByMd5: Map<string, string>;
  messageDbPaths: string[];
  mediaByTalkerAndKey: Map<string, string>;
}

export function md5HexLower(input: string): string {
  return createHash("md5").update(input, "utf8").digest("hex").toLowerCase();
}

export function isPlainSqliteFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(SQLITE_HEADER.length);
    const n = fs.readSync(fd, buf, 0, SQLITE_HEADER.length, 0);
    return n === SQLITE_HEADER.length && buf.equals(SQLITE_HEADER);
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

/**
 * Decode length-delimited UTF-8 string fields (wireType === 2) from an iOS WCDB protobuf blob
 * (`dbContactRemark`, `dbContactHeadImage`).
 */
export function decodeProtobufStringFields(raw: Uint8Array | Buffer | null | undefined): Map<number, string> {
  const out = new Map<number, string>();
  if (!raw || raw.length === 0) return out;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  let offset = 0;

  const readVarint = (): number | null => {
    let result = 0;
    let shift = 0;
    while (offset < buf.length && shift < 35) {
      const byte = buf[offset]!;
      offset += 1;
      result += (byte & 0x7f) * Math.pow(2, shift);
      if ((byte & 0x80) === 0) return result;
      shift += 7;
    }
    return null;
  };

  while (offset < buf.length) {
    const tag = readVarint();
    if (tag === null || tag <= 0) break;
    const wireType = tag & 0x07;
    const fieldNo = Math.floor(tag / 8);
    if (wireType === 0) {
      if (readVarint() === null) break;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 2) {
      const len = readVarint();
      if (len === null || len < 0 || offset + len > buf.length) break;
      const str = buf.subarray(offset, offset + len).toString("utf8").trim();
      offset += len;
      if (str && !str.includes("\uFFFD") && !out.has(fieldNo)) {
        out.set(fieldNo, str);
      }
    } else if (wireType === 5) {
      offset += 4;
    } else {
      break;
    }
  }
  return out;
}

export function resolveIosBackupPhysicalFile(backupDir: string, fileID: string): string {
  const clean = fileID.trim();
  if (clean.length < 2) return "";
  const sharded = path.join(backupDir, clean.slice(0, 2), clean);
  if (fs.existsSync(sharded)) return sharded;
  const flat = path.join(backupDir, clean);
  if (fs.existsSync(flat)) return flat;
  return "";
}

/**
 * Find candidate `Manifest.db` files inside `rootDir` (supports pointing directly at `<UDID>` folder
 * or at `~/Library/Application Support/MobileSync/Backup` parent folder).
 */
export function findIosManifestCandidates(
  rootDir: string
): { plainManifests: string[]; encryptedManifests: string[] } {
  const plainManifests: string[] = [];
  const encryptedManifests: string[] = [];

  const checkDir = (dir: string) => {
    const manifest = path.join(dir, "Manifest.db");
    try {
      const st = fs.statSync(manifest);
      if (!st.isFile() || st.size < 100) return;
      if (isPlainSqliteFile(manifest)) {
        plainManifests.push(manifest);
      } else {
        encryptedManifests.push(manifest);
      }
    } catch {
      // ignore
    }
  };

  checkDir(rootDir);
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      checkDir(path.join(rootDir, ent.name));
    }
  } catch {
    // ignore
  }
  return { plainManifests, encryptedManifests };
}

function extractCandidateTokensFromBinaryFile(filePath: string, expectedMd5: string): string {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > 4 * 1024 * 1024) return "";
    const raw = fs.readFileSync(filePath).toString("latin1");
    const tokenRe = /[A-Za-z][A-Za-z0-9_-]{4,36}/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(raw)) !== null) {
      const cand = m[0]!;
      if (md5HexLower(cand) === expectedMd5) {
        return cand;
      }
    }
  } catch {
    // ignore
  }
  return "";
}

type OpenReadOnlyFn = (dbPath: string) => {
  db: import("node:sqlite").DatabaseSync;
  close: () => void;
};

function loadContactsFromIosWcdb(
  wcdbPath: string,
  openReadOnly: OpenReadOnlyFn
): {
  contactsByWxid: Map<string, IosContactInfo>;
  wxidByMd5: Map<string, string>;
} {
  const contactsByWxid = new Map<string, IosContactInfo>();
  const wxidByMd5 = new Map<string, string>();
  for (const wk of WELL_KNOWN_WECHAT_IDS) {
    wxidByMd5.set(md5HexLower(wk), wk);
  }
  if (!wcdbPath || !isPlainSqliteFile(wcdbPath)) {
    return { contactsByWxid, wxidByMd5 };
  }

  const { db: contactSql, close } = openReadOnly(wcdbPath);
  try {
    const tbl = contactSql
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Friend' LIMIT 1")
      .get() as { name?: string } | undefined;
    if (!tbl?.name) {
      return { contactsByWxid, wxidByMd5 };
    }

    const colRows = contactSql.prepare("PRAGMA table_info(Friend)").all() as Array<{
      name?: string;
    }>;
    const cols = new Set(colRows.map((c) => c.name || ""));
    const selectCols = [
      "userName",
      cols.has("type") ? "type" : "0 AS type",
      cols.has("certificationFlag") ? "certificationFlag" : "0 AS certificationFlag",
      cols.has("dbContactRemark") ? "dbContactRemark" : "NULL AS dbContactRemark",
      cols.has("dbContactHeadImage") ? "dbContactHeadImage" : "NULL AS dbContactHeadImage",
    ].join(", ");

    const rows = contactSql.prepare(`SELECT ${selectCols} FROM Friend`).all() as Array<{
      userName?: string;
      type?: number | bigint;
      certificationFlag?: number | bigint;
      dbContactRemark?: Uint8Array | null;
      dbContactHeadImage?: Uint8Array | null;
    }>;

    for (const r of rows) {
      const wxid = (r.userName || "").trim();
      if (!wxid) continue;
      wxidByMd5.set(md5HexLower(wxid), wxid);

      const remarkFields = decodeProtobufStringFields(r.dbContactRemark);
      const headFields = decodeProtobufStringFields(r.dbContactHeadImage);
      const nickname = remarkFields.get(1) || "";
      const alias = remarkFields.get(2) || "";
      const remark = remarkFields.get(3) || "";
      const head = headFields.get(2) || headFields.get(3) || "";
      const isGroup = wxid.endsWith("@chatroom") || wxid.endsWith("@im.chatroom");
      const certFlag = toSafeNumber(r.certificationFlag);
      const contactType = isGroup
        ? 2
        : wxid.startsWith("gh_") || certFlag > 0
        ? 3
        : wxid.endsWith("@openim")
        ? 4
        : 1;

      contactsByWxid.set(wxid, {
        wxid,
        nickname: nickname || remark || wxid,
        remark,
        alias,
        head,
        contactType,
        isGroup,
      });
    }
  } finally {
    close();
  }
  return { contactsByWxid, wxidByMd5 };
}

export function loadIosBackupAccountBundles(
  manifestPath: string,
  openReadOnly: OpenReadOnlyFn,
  targetAccountHash?: string
): IosResolvedAccountBundle[] {
  const backupDir = path.dirname(manifestPath);
  const { db: manifestSql, close } = openReadOnly(manifestPath);

  interface PerAccountFiles {
    contactDbPath: string;
    mmsettingPath: string;
    messageDbPaths: string[];
    mediaByTalkerAndKey: Map<string, string>;
  }

  const byHash = new Map<string, PerAccountFiles>();
  let localInfoPath = "";

  try {
    const hasFiles = manifestSql
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Files' LIMIT 1")
      .get() as { name?: string } | undefined;
    if (!hasFiles?.name) return [];

    const rows = manifestSql
      .prepare(
        `SELECT fileID, relativePath
         FROM Files
         WHERE domain = ? AND flags = 1 AND relativePath LIKE 'Documents/%'`
      )
      .all(IOS_WECHAT_DOMAIN) as Array<{ fileID?: string; relativePath?: string }>;

    for (const r of rows) {
      const fileID = (r.fileID || "").trim();
      const rel = (r.relativePath || "").trim();
      if (!fileID || !rel) continue;

      if (rel === "Documents/LocalInfo.lst") {
        localInfoPath = resolveIosBackupPhysicalFile(backupDir, fileID);
        continue;
      }

      const parts = rel.split("/");
      if (parts.length < 3 || parts[0] !== "Documents") continue;
      const accHash = (parts[1] || "").toLowerCase();
      if (!HEX32_RE.test(accHash) || accHash === ALL_ZERO_HASH) continue;
      if (targetAccountHash && accHash !== targetAccountHash.toLowerCase()) continue;

      let bucket = byHash.get(accHash);
      if (!bucket) {
        bucket = {
          contactDbPath: "",
          mmsettingPath: "",
          messageDbPaths: [],
          mediaByTalkerAndKey: new Map(),
        };
        byHash.set(accHash, bucket);
      }

      const subRel = parts.slice(2).join("/");
      if (subRel === "DB/WCDB_Contact.sqlite") {
        bucket.contactDbPath = resolveIosBackupPhysicalFile(backupDir, fileID);
      } else if (subRel === "mmsetting.archive") {
        bucket.mmsettingPath = resolveIosBackupPhysicalFile(backupDir, fileID);
      } else if (
        subRel === "DB/MM.sqlite" ||
        /^DB\/message_\d+\.sqlite$/i.test(subRel)
      ) {
        const abs = resolveIosBackupPhysicalFile(backupDir, fileID);
        if (abs && isPlainSqliteFile(abs)) {
          bucket.messageDbPaths.push(abs);
        }
      } else if (
        parts.length >= 5 &&
        (parts[2] === "Img" || parts[2] === "Audio" || parts[2] === "Video" || parts[2] === "OpenData")
      ) {
        const talkerMd5 = (parts[3] || "").toLowerCase();
        const fileName = parts[parts.length - 1] || "";
        if (HEX32_RE.test(talkerMd5) && fileName) {
          const abs = resolveIosBackupPhysicalFile(backupDir, fileID);
          if (abs) {
            bucket.mediaByTalkerAndKey.set(`${parts[2]}/${talkerMd5}/${fileName}`, abs);
          }
        }
      }
    }
  } finally {
    close();
  }

  const bundles: IosResolvedAccountBundle[] = [];
  for (const [accHash, files] of byHash.entries()) {
    if (files.messageDbPaths.length === 0 && !files.contactDbPath) continue;
    files.messageDbPaths.sort();

    const { contactsByWxid, wxidByMd5 } = loadContactsFromIosWcdb(
      files.contactDbPath,
      openReadOnly
    );

    let selfWxid = wxidByMd5.get(accHash) || "";
    if (!selfWxid && files.mmsettingPath) {
      selfWxid = extractCandidateTokensFromBinaryFile(files.mmsettingPath, accHash);
    }
    if (!selfWxid && localInfoPath) {
      selfWxid = extractCandidateTokensFromBinaryFile(localInfoPath, accHash);
    }
    if (!selfWxid) {
      selfWxid = `ios_${accHash.slice(0, 12)}`;
    }
    wxidByMd5.set(accHash, selfWxid);

    const selfContact = contactsByWxid.get(selfWxid);
    const nickname = selfContact?.nickname || selfWxid;
    const alias = selfContact?.alias || "";
    const head = selfContact?.head || "";

    bundles.push({
      backupDir,
      manifestPath,
      accountHash: accHash,
      wxid: selfWxid,
      nickname,
      alias,
      head,
      contactsByWxid,
      wxidByMd5,
      messageDbPaths: files.messageDbPaths,
      mediaByTalkerAndKey: files.mediaByTalkerAndKey,
    });
  }
  return bundles;
}

export function inspectIosManifestAccounts(
  manifestPath: string,
  store: XbAccountLookupPort,
  openReadOnly: OpenReadOnlyFn
): WxBackupScanAccount[] {
  const bundles = loadIosBackupAccountBundles(manifestPath, openReadOnly);
  const results: WxBackupScanAccount[] = [];

  for (const bundle of bundles) {
    let messagesCount = 0;
    const sessionTables = new Set<string>();
    let minTime = 0;
    let maxTime = 0;
    let estimatedBytes = 0;

    for (const msgDbPath of bundle.messageDbPaths) {
      try {
        estimatedBytes += fs.statSync(msgDbPath).size;
      } catch {
        // ignore
      }
      const { db: msgSql, close } = openReadOnly(msgDbPath);
      try {
        const chatTables = msgSql
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'Chat_%'"
          )
          .all() as Array<{ name?: string }>;
        for (const t of chatTables) {
          const tblName = (t.name || "").trim();
          const md5Part = tblName.slice(5).toLowerCase();
          if (!HEX32_RE.test(md5Part)) continue;
          const safeTbl = `"${tblName.replace(/"/g, '""')}"`;
          const st = msgSql
            .prepare(
              `SELECT COUNT(*) AS cnt, MIN(CreateTime) AS min_t, MAX(CreateTime) AS max_t FROM ${safeTbl}`
            )
            .get() as {
            cnt?: number | bigint;
            min_t?: number | bigint | null;
            max_t?: number | bigint | null;
          };
          const cnt = toSafeNumber(st?.cnt);
          if (cnt <= 0) continue;
          sessionTables.add(md5Part);
          messagesCount += cnt;
          const t0 = normalizeWxBackupTimestamp(st?.min_t);
          const t1 = normalizeWxBackupTimestamp(st?.max_t);
          if (t0 > 0 && (minTime === 0 || t0 < minTime)) minTime = t0;
          if (t1 > maxTime) maxTime = t1;
        }
      } finally {
        close();
      }
    }

    if (messagesCount === 0 && bundle.contactsByWxid.size === 0) continue;

    let friendsCount = 0;
    let groupsCount = 0;
    for (const c of bundle.contactsByWxid.values()) {
      if (c.isGroup) groupsCount += 1;
      else friendsCount += 1;
    }

    const resolvedWxid = store.resolveAccountIdentity(bundle.wxid, bundle.alias);
    const existingUser = store.getUser(resolvedWxid);
    const existingDb = store.findAccountDb(resolvedWxid);
    const existingSummary = existingDb ? existingDb.getSummary() : null;
    const hasMedia = bundle.mediaByTalkerAndKey.size > 0;

    results.push({
      wxid: bundle.wxid,
      nickname: bundle.nickname,
      ...(bundle.alias ? { alias: bundle.alias } : {}),
      ...(bundle.head ? { head: bundle.head } : {}),
      source_kind: "ios_backup",
      ios_account_hash: bundle.accountHash,
      xb_path: manifestPath,
      account_dir: bundle.backupDir,
      media_root_dir: bundle.backupDir,
      sessions_count: sessionTables.size,
      friends_count: friendsCount,
      groups_count: groupsCount,
      messages_count: messagesCount,
      first_msg_time: minTime,
      last_msg_time: maxTime,
      estimated_size_bytes: estimatedBytes,
      has_backup_media: hasMedia,
      has_migration_media: false,
      already_exists: Boolean(existingUser || existingDb),
      existing_messages: existingSummary?.messages_count ?? 0,
    });
  }

  return results;
}

function extractXmlTag(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(xml);
  if (!m) return "";
  return (m[1] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

function extractXmlAttr(xml: string, tag: string, attr: string): string {
  const tagRe = new RegExp(`<${tag}\\b([^>]*)>`, "i");
  const tm = tagRe.exec(xml);
  if (!tm) return "";
  const attrRe = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const am = attrRe.exec(tm[1] ?? "");
  return (am?.[1] ?? am?.[2] ?? "").trim();
}

export interface IosRawChatRow {
  MesLocalID: number | bigint;
  MesSvrID: number | bigint;
  CreateTime: number | bigint;
  Message: string | null;
  Type: number | bigint;
  Des: number | bigint;
}

/**
 * Normalize a single iOS WeChat `Chat_<md5>` SQLite row into Amicite's `StoredMessage` schema,
 * recording any matched physical media files (`Img`, `Audio`, `Video`, `OpenData`) into `mediaQueue`.
 */
export function normalizeIosChatRow(opts: {
  row: IosRawChatRow;
  sessWxid: string;
  talkerMd5: string;
  isGroup: boolean;
  canonicalWxid: string;
  selfNickname: string;
  selfHead: string;
  contactsByWxid: Map<string, IosContactInfo>;
  mediaByTalkerAndKey: Map<string, string>;
  mediaQueue: Map<string, IosMediaRef>;
}): StoredMessage {
  const {
    row,
    sessWxid,
    talkerMd5,
    isGroup,
    canonicalWxid,
    selfNickname,
    selfHead,
    contactsByWxid,
    mediaByTalkerAndKey,
    mediaQueue,
  } = opts;

  const localId = toSafeNumber(row.MesLocalID);
  const svrIdStr =
    row.MesSvrID !== undefined && row.MesSvrID !== null ? String(row.MesSvrID).trim() : "";
  const hasSvrId = Boolean(svrIdStr && svrIdStr !== "0");
  const createTime = normalizeWxBackupTimestamp(row.CreateTime);
  const rawType = toSafeNumber(row.Type) || 1;
  const isSelf = toSafeNumber(row.Des) === 0;

  let rawMessage = typeof row.Message === "string" ? row.Message : "";
  let speak = isSelf ? canonicalWxid : isGroup ? "" : sessWxid;

  if (!isSelf && isGroup && rawMessage.includes(":\n")) {
    const idx = rawMessage.indexOf(":\n");
    const prefix = rawMessage.slice(0, idx).trim();
    if (prefix && prefix.length <= 64 && !/[\s<>]/.test(prefix)) {
      speak = prefix;
      rawMessage = rawMessage.slice(idx + 2);
    }
  }
  if (!speak) {
    speak = isGroup ? sessWxid : sessWxid;
  }

  const isSystem = rawType === MSG_TYPE.SYSTEM || rawType === MSG_TYPE.RECALL_SYS;
  if (isSystem) {
    speak = "system";
  }

  const speakerContact = speak === canonicalWxid ? undefined : contactsByWxid.get(speak);
  const speakName =
    speak === canonicalWxid
      ? selfNickname
      : speakerContact?.nickname || "";
  const speakRemark = speakerContact?.remark || undefined;
  const speakHead =
    speak === canonicalWxid
      ? selfHead || undefined
      : speakerContact?.head || undefined;

  const registerMedia = (
    category: "Img" | "Audio" | "Video" | "OpenData",
    candidates: Array<{ srcName: string; outExt: string }>
  ): string | undefined => {
    for (const c of candidates) {
      const hit = mediaByTalkerAndKey.get(`${category}/${talkerMd5}/${c.srcName}`);
      if (hit) {
        const destRel = path.posix.join(
          "WeChatFiles",
          canonicalWxid,
          "IosMedia",
          talkerMd5,
          `${localId}${c.outExt}`
        );
        const url = `/${destRel}`;
        if (!mediaQueue.has(url)) {
          mediaQueue.set(url, { srcAbsPath: hit, destRelPath: destRel });
        }
        return url;
      }
    }
    return undefined;
  };

  const msg: StoredMessage = {
    id: hasSvrId ? svrIdStr : "",
    msg_type: isSystem ? MSG_TYPE.SYSTEM : rawType,
    create_time: createTime,
    speak,
    speak_name: speakName,
    ...(hasSvrId ? { new_msg_ids: svrIdStr } : {}),
    ...(speakRemark ? { speak_remark: speakRemark } : {}),
    ...(speakHead ? { speak_head: speakHead } : {}),
    content: "",
  };

  if (rawType === MSG_TYPE.TEXT) {
    msg.content = rawMessage;
  } else if (isSystem) {
    const trimmed = rawMessage.trim();
    msg.content = trimmed.startsWith("<")
      ? formatWechatXmlSummary(trimmed)
      : trimmed.replace(/<[^>]+>/g, "").trim() || "[系统消息]";
  } else if (rawType === MSG_TYPE.IMAGE) {
    msg.content = "[图片]";
    const fullImg = registerMedia("Img", [
      { srcName: `${localId}.pic_hd`, outExt: ".jpg" },
      { srcName: `${localId}.pic`, outExt: ".jpg" },
    ]);
    const thumbImg = registerMedia("Img", [
      { srcName: `${localId}.pic_thum`, outExt: "_thumb.jpg" },
    ]);
    if (fullImg || thumbImg) msg.media_url = fullImg || thumbImg;
    if (thumbImg) msg.thumb_url = thumbImg;
  } else if (rawType === MSG_TYPE.VOICE) {
    msg.content = "[语音]";
    const durMs = Number(extractXmlAttr(rawMessage, "voicemsg", "voicelength") || 0);
    msg.duration = durMs > 0 ? Math.max(1, Math.round(durMs / 1000)) : 1;
    const audUrl = registerMedia("Audio", [
      { srcName: `${localId}.aud`, outExt: ".aud" },
      { srcName: `${localId}.silk`, outExt: ".silk" },
      { srcName: `${localId}.amr`, outExt: ".amr" },
    ]);
    if (audUrl) {
      msg.voice_src = audUrl;
      msg.media_url = audUrl;
    }
  } else if (rawType === MSG_TYPE.VIDEO) {
    msg.content = "[视频]";
    const mp4Url = registerMedia("Video", [{ srcName: `${localId}.mp4`, outExt: ".mp4" }]);
    const thumbUrl = registerMedia("Video", [
      { srcName: `${localId}.video_thum`, outExt: "_vthumb.jpg" },
    ]);
    if (mp4Url) msg.media_url = mp4Url;
    if (thumbUrl) msg.thumb_url = thumbUrl;
  } else if (rawType === MSG_TYPE.EMOJI) {
    msg.content = "[动画表情]";
    const cdn =
      extractXmlAttr(rawMessage, "emoji", "cdnurl") ||
      extractXmlTag(rawMessage, "cdnurl");
    if (cdn) {
      msg.media_url = cdn.replace(/&amp;/gi, "&");
    }
  } else if (rawType === MSG_TYPE.LOCATION) {
    const label =
      extractXmlAttr(rawMessage, "location", "poiname") ||
      extractXmlAttr(rawMessage, "location", "label");
    const addr = extractXmlAttr(rawMessage, "location", "label");
    const lat = Number(extractXmlAttr(rawMessage, "location", "x"));
    const lng = Number(extractXmlAttr(rawMessage, "location", "y"));
    msg.content = label ? `[位置] ${label}` : "[位置]";
    if (label) msg.location_label = label;
    if (addr && addr !== label) msg.location_address = addr;
    if (Number.isFinite(lat) && lat !== 0) msg.location_lat = lat;
    if (Number.isFinite(lng) && lng !== 0) msg.location_lng = lng;
  } else if (rawType === MSG_TYPE.APP) {
    const appType = Number(extractXmlTag(rawMessage, "type") || 0);
    const title = extractXmlTag(rawMessage, "title");
    const des = extractXmlTag(rawMessage, "des");
    const url = extractXmlTag(rawMessage, "url");
    const source = extractXmlTag(rawMessage, "sourcedisplayname");

    if (appType === 6) {
      const ext = extractXmlTag(rawMessage, "fileext").toLowerCase();
      const totalLen = Number(extractXmlTag(rawMessage, "totallen") || 0);
      msg.sub_type = "file";
      msg.file_name = title || "未命名文件";
      if (totalLen > 0) msg.file_size = totalLen;
      if (ext) msg.file_ext = ext;
      const fileUrl = ext
        ? registerMedia("OpenData", [{ srcName: `${localId}.${ext}`, outExt: `.${ext}` }])
        : undefined;
      if (fileUrl) msg.media_url = fileUrl;
      msg.content = `[文件] ${msg.file_name}`;
    } else if (appType === 57) {
      msg.sub_type = "quote";
      msg.content = title || "[引用消息]";
      const refBlock = extractXmlTag(rawMessage, "refermsg");
      if (refBlock) {
        const refSender =
          extractXmlTag(refBlock, "displayname") || extractXmlTag(refBlock, "chatusr");
        const refContent = extractXmlTag(refBlock, "content");
        if (refSender) msg.quote_sender = refSender;
        if (refContent) msg.quote_content = formatWechatXmlSummary(refContent, refSender);
      }
    } else if (appType === 5 || appType === 4) {
      msg.sub_type = "link";
      msg.link_title = title || "链接消息";
      if (des) msg.link_desc = des;
      if (url) msg.link_url = url;
      if (source) msg.link_source = source;
      msg.content = `[链接] ${msg.link_title}`;
    } else if (appType === 33 || appType === 36) {
      msg.sub_type = "miniprogram";
      msg.link_title = title || des || "小程序";
      if (url) msg.link_url = url;
      if (source) msg.link_source = source;
      msg.content = `[小程序] ${msg.link_title}`;
    } else if (appType === 2000) {
      msg.sub_type = "transfer";
      const fee = extractXmlTag(rawMessage, "feedesc");
      if (fee) msg.amount = fee;
      msg.content = fee ? `[微信转账] ${fee}` : `[微信转账] ${des || title}`.trim();
    } else if (appType === 2001) {
      msg.sub_type = "redpacket";
      const memo =
        extractXmlTag(rawMessage, "sendertitle") ||
        extractXmlTag(rawMessage, "receivertitle") ||
        des ||
        title ||
        "恭喜发财，大吉大利";
      msg.content = `[微信红包] ${memo}`;
    } else {
      msg.content = title || des || formatWechatXmlSummary(rawMessage) || "[卡片消息]";
    }
  } else if (rawType === 42) {
    const nick = extractXmlAttr(rawMessage, "msg", "nickname");
    msg.content = nick ? `[名片] ${nick}` : "[个人名片]";
  } else if (rawType === 50) {
    msg.content = "[音视频通话]";
  } else {
    msg.content = rawMessage.trim().startsWith("<")
      ? formatWechatXmlSummary(rawMessage)
      : rawMessage || "[消息]";
  }

  if (!hasSvrId) {
    msg.id = computeDeterministicFallbackMsgId({
      sessWxid,
      speak,
      createTime,
      msgType: msg.msg_type,
      content: msg.content,
    });
  }
  return msg;
}

export function buildIosSessionInputs(
  bundle: IosResolvedAccountBundle,
  discoveredTalkers: Map<string, { isGroup: boolean }>
): UpsertSessionInput[] {
  const out: UpsertSessionInput[] = [];
  const seen = new Set<string>();

  for (const [sessWxid, meta] of discoveredTalkers.entries()) {
    if (!sessWxid || sessWxid === bundle.wxid) continue;
    seen.add(sessWxid);
    const c = bundle.contactsByWxid.get(sessWxid);
    const isGroup = Boolean(c?.isGroup || meta.isGroup || sessWxid.endsWith("@chatroom"));
    out.push({
      wxid: sessWxid,
      nickname: c?.nickname || sessWxid,
      remark: c?.remark || undefined,
      small_head: c?.head || undefined,
      alias: c?.alias || undefined,
      contact_type: c?.contactType ?? (isGroup ? 2 : 1),
      isgroup: isGroup,
    });
  }

  for (const [wxid, c] of bundle.contactsByWxid.entries()) {
    if (seen.has(wxid) || wxid === bundle.wxid) continue;
    out.push({
      wxid,
      nickname: c.nickname || wxid,
      remark: c.remark || undefined,
      small_head: c.head || undefined,
      alias: c.alias || undefined,
      contact_type: c.contactType,
      isgroup: c.isGroup,
    });
  }
  return out;
}
