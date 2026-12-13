import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  classifyMessageCategory,
  computeDeterministicFallbackMsgId,
  estimateMessageSize,
  formatDateTimeCN,
  formatDateYMD,
  formatWechatXmlSummary,
  getBjtParts,
  messageTypeLabel,
  MSG_TYPE_META,
  parseDateEnd,
  parseDateStart,
  type BjtTimeParts,
} from "../domain/messagePrimitives.js";
import { RAW_XML_MESSAGE_RE } from "../shared/constants.js";
import {
  formatSessionDisplayName,
  isDefinitePersonalWxid,
  isGroupWxid,
  isOfficialAccountSession,
  isOpaqueHexWxid,
  isWecomWxid,
  normalizeSessionClassification,
  OFFICIAL_SERVICE_ALIASES,
} from "../shared/wxidClassifier.js";
import type { StoredMessage } from "./types.js";

export {
  classifyMessageCategory,
  computeDeterministicFallbackMsgId,
  estimateMessageSize,
  formatDateTimeCN,
  formatDateYMD,
  formatSessionDisplayName,
  formatWechatXmlSummary,
  getBjtParts,
  isDefinitePersonalWxid,
  isGroupWxid,
  isOfficialAccountSession,
  isOpaqueHexWxid,
  isWecomWxid,
  messageTypeLabel,
  MSG_TYPE_META,
  normalizeSessionClassification,
  OFFICIAL_SERVICE_ALIASES,
  parseDateEnd,
  parseDateStart,
  type BjtTimeParts,
};

const PLACEHOLDER_CONTENTS = new Set([
  "[图片]",
  "[视频]",
  "[语音]",
  "[动画表情]",
  "[表情]",
  "[消息]",
  "[链接]",
  "[引用消息]",
  "[位置]",
]);

export function groupWxidSql(tablePrefix = ""): string {
  const col = `LOWER(TRIM(${tablePrefix}wxid))`;
  return `(${col} LIKE '%@chatroom' OR ${col} LIKE '%@im.chatroom')`;
}

export function wecomWxidSql(tablePrefix = ""): string {
  const col = `LOWER(TRIM(${tablePrefix}wxid))`;
  return `(${col} LIKE '%@openim' OR ${col} LIKE '%@kefu.openim')`;
}

export function wecomAliasSql(tablePrefix = ""): string {
  const col = `LOWER(TRIM(${tablePrefix}alias))`;
  return `(${col} LIKE '%@openim' OR ${col} LIKE '%@kefu.openim')`;
}

export function officialServiceAliasesSqlList(): string {
  return [...OFFICIAL_SERVICE_ALIASES].map((a) => `'${a}'`).join(", ");
}

export function definitePersonalWxidSql(tablePrefix = ""): string {
  const aliases = officialServiceAliasesSqlList();
  const col = `LOWER(TRIM(${tablePrefix}wxid))`;
  return `(${col} LIKE '%@openim' OR ${col} LIKE '%@kefu.openim' OR ${col} LIKE '%@app' OR ${col} LIKE '%@stranger' OR ${col} LIKE '%@qqim' OR ${col} LIKE '%@t.qq.com' OR ${col} LIKE '%@bottle' OR ${col} LIKE 'wxid\\_%' ESCAPE '\\' OR ${col} LIKE 'gh\\_%' ESCAPE '\\' OR ${col} IN ('filehelper', ${aliases}))`;
}

export function officialSessionSql(tablePrefix = ""): string {
  const aliases = officialServiceAliasesSqlList();
  return `(${tablePrefix}isgroup = 0 AND (${tablePrefix}contact_type IN (3, 20) OR LOWER(${tablePrefix}wxid) LIKE 'gh\\_%' ESCAPE '\\' OR LOWER(${tablePrefix}wxid) IN (${aliases}) OR LOWER(${tablePrefix}alias) IN (${aliases})))`;
}

/**
 * 构造用于 FTS5 索引的紧凑文本，跳过无检索价值的模板占位符以减少 30%~50% 索引体积。
 */
export function buildSearchText(m: StoredMessage): string {
  const parts: string[] = [];
  const rawC = (m.content || "").trim();
  const c =
    rawC && RAW_XML_MESSAGE_RE.test(rawC)
      ? formatWechatXmlSummary(rawC)
      : rawC;
  if (c && !PLACEHOLDER_CONTENTS.has(c)) {
    parts.push(c);
  }
  const normalizedQuote = m.quote_content
    ? formatWechatXmlSummary(m.quote_content, m.quote_sender)
    : undefined;
  for (const field of [
    m.voice_text,
    m.file_name,
    m.link_title,
    m.link_desc,
    m.location_label,
    m.location_address,
    normalizedQuote,
  ]) {
    const v = field?.trim();
    if (v && v !== c && !PLACEHOLDER_CONTENTS.has(v)) {
      parts.push(v);
    }
  }
  return parts.join(" ").trim();
}

export interface MessageExtraFields {
  speak_remark?: string;
  media_width?: number;
  media_height?: number;
  duration?: number;
  voice_text?: string;
  voice_src?: string;
  new_msg_ids?: string;
  file_ext?: string;
  link_title?: string;
  link_desc?: string;
  link_url?: string;
  link_source?: string;
  location_label?: string;
  location_address?: string;
  location_lat?: number;
  location_lng?: number;
  quote_sender?: string;
  quote_content?: string;
  amount?: string;
  transfer_status?: string;
}

export function serializeExtraFields(m: StoredMessage): string {
  const extra: MessageExtraFields = {};
  if (m.speak_remark) extra.speak_remark = m.speak_remark;
  if (m.media_width !== undefined) extra.media_width = m.media_width;
  if (m.media_height !== undefined) extra.media_height = m.media_height;
  if (m.duration !== undefined) extra.duration = m.duration;
  if (m.voice_text) extra.voice_text = m.voice_text;
  if (m.voice_src) extra.voice_src = m.voice_src;
  if (m.new_msg_ids) extra.new_msg_ids = m.new_msg_ids;
  if (m.file_ext) extra.file_ext = m.file_ext;
  if (m.link_title) extra.link_title = m.link_title;
  if (m.link_desc) extra.link_desc = m.link_desc;
  if (m.link_url) extra.link_url = m.link_url;
  if (m.link_source) extra.link_source = m.link_source;
  if (m.location_label) extra.location_label = m.location_label;
  if (m.location_address) extra.location_address = m.location_address;
  if (m.location_lat !== undefined) extra.location_lat = m.location_lat;
  if (m.location_lng !== undefined) extra.location_lng = m.location_lng;
  if (m.quote_sender) extra.quote_sender = m.quote_sender;
  if (m.quote_content) extra.quote_content = m.quote_content;
  if (m.amount) extra.amount = m.amount;
  if (m.transfer_status) extra.transfer_status = m.transfer_status;
  return Object.keys(extra).length > 0 ? JSON.stringify(extra) : "";
}

export interface RawMessageRow {
  rowid: number;
  sess_wxid: string;
  msg_id: string;
  msg_type: number;
  sub_type: string;
  category: string;
  create_time: number;
  speak: string;
  speak_name: string;
  speak_display: string;
  speak_head: string;
  content: string;
  media_url: string;
  thumb_url: string;
  file_name: string;
  file_size: number;
  starred: number;
  extra_json?: string | null;
}

export function hydrateMessageRow(row: RawMessageRow): StoredMessage {
  let extra: MessageExtraFields = {};
  if (row.extra_json) {
    try {
      extra = JSON.parse(row.extra_json) as MessageExtraFields;
    } catch {
      extra = {};
    }
  }
  const normalizedQuoteContent = extra.quote_content
    ? formatWechatXmlSummary(extra.quote_content, extra.quote_sender)
    : undefined;
  const msg: StoredMessage = {
    id: row.msg_id,
    rowid: Number(row.rowid),
    msg_type: Number(row.msg_type),
    create_time: Number(row.create_time),
    speak: row.speak,
    speak_name: row.speak_name,
    content: row.content,
    ...(row.sub_type ? { sub_type: row.sub_type as StoredMessage["sub_type"] } : {}),
    ...(extra.speak_remark ? { speak_remark: extra.speak_remark } : {}),
    ...(row.speak_display ? { speak_display: row.speak_display } : {}),
    ...(row.speak_head ? { speak_head: row.speak_head } : {}),
    ...(row.media_url ? { media_url: row.media_url } : {}),
    ...(row.thumb_url ? { thumb_url: row.thumb_url } : {}),
    ...(extra.media_width !== undefined ? { media_width: extra.media_width } : {}),
    ...(extra.media_height !== undefined ? { media_height: extra.media_height } : {}),
    ...(extra.duration !== undefined ? { duration: extra.duration } : {}),
    ...(extra.voice_text ? { voice_text: extra.voice_text } : {}),
    ...(extra.voice_src ? { voice_src: extra.voice_src } : {}),
    ...(extra.new_msg_ids ? { new_msg_ids: extra.new_msg_ids } : {}),
    ...(row.file_name ? { file_name: row.file_name } : {}),
    ...(row.file_size > 0 ? { file_size: Number(row.file_size) } : {}),
    ...(extra.file_ext ? { file_ext: extra.file_ext } : {}),
    ...(extra.link_title ? { link_title: extra.link_title } : {}),
    ...(extra.link_desc ? { link_desc: extra.link_desc } : {}),
    ...(extra.link_url ? { link_url: extra.link_url } : {}),
    ...(extra.link_source ? { link_source: extra.link_source } : {}),
    ...(extra.location_label ? { location_label: extra.location_label } : {}),
    ...(extra.location_address ? { location_address: extra.location_address } : {}),
    ...(extra.location_lat !== undefined ? { location_lat: extra.location_lat } : {}),
    ...(extra.location_lng !== undefined ? { location_lng: extra.location_lng } : {}),
    ...(extra.quote_sender ? { quote_sender: extra.quote_sender } : {}),
    ...(normalizedQuoteContent ? { quote_content: normalizedQuoteContent } : {}),
    ...(extra.amount ? { amount: extra.amount } : {}),
    ...(extra.transfer_status ? { transfer_status: extra.transfer_status } : {}),
    ...(row.starred ? { starred: true } : {}),
  };
  return msg;
}

export function safeAccountDbRelativePath(wxid: string): string {
  const hash = crypto.createHash("sha256").update(wxid).digest("hex").slice(0, 20);
  const slug = wxid.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 18);
  return `accounts/${slug ? `${slug}_` : ""}${hash}.db`;
}

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
export const MAX_PASSWORD_INPUT_LENGTH = 256;

function scryptAsync(
  password: string,
  salt: string,
  keylen: number,
  options?: crypto.ScryptOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cb = (err: Error | null, derivedKey: Buffer) => {
      if (err) reject(err);
      else resolve(derivedKey);
    };
    if (options) {
      crypto.scrypt(password, salt, keylen, options, cb);
    } else {
      crypto.scrypt(password, salt, keylen, cb);
    }
  });
}

function parseStoredScryptHash(stored: string): {
  salt: string;
  expected: Buffer;
  options?: crypto.ScryptOptions;
} | null {
  if (stored.startsWith("scrypt2$")) {
    const parts = stored.split("$");
    if (parts.length !== 6) return null;
    const [, nStr = "", rStr = "", pStr = "", salt = "", hexHash = ""] = parts;
    const N = Number(nStr);
    const r = Number(rStr);
    const p = Number(pStr);
    if (
      !Number.isInteger(N) ||
      N < 1024 ||
      N > 1_048_576 ||
      (N & (N - 1)) !== 0 ||
      !Number.isInteger(r) ||
      r < 1 ||
      r > 32 ||
      !Number.isInteger(p) ||
      p < 1 ||
      p > 16 ||
      !salt ||
      !hexHash ||
      hexHash.length % 2 !== 0 ||
      !/^[0-9a-f]+$/i.test(hexHash)
    ) {
      return null;
    }
    const expected = Buffer.from(hexHash, "hex");
    if (expected.length === 0) return null;
    return {
      salt,
      expected,
      options: { N, r, p, maxmem: SCRYPT_MAXMEM },
    };
  }
  if (!stored.startsWith("scrypt$")) {
    return null;
  }
  const parts = stored.split("$");
  if (parts.length !== 3) return null;
  const [, salt = "", hexHash = ""] = parts;
  if (!salt || !hexHash || hexHash.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hexHash)) {
    return null;
  }
  const expected = Buffer.from(hexHash, "hex");
  if (expected.length === 0) return null;
  return { salt, expected };
}

export function hashPassword(plain: string): string {
  if (plain.length > MAX_PASSWORD_INPUT_LENGTH) {
    throw new Error(`访问密码长度不能超过 ${MAX_PASSWORD_INPUT_LENGTH} 个字符`);
  }
  const salt = crypto.randomBytes(32).toString("hex");
  const derived = crypto
    .scryptSync(plain, salt, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    })
    .toString("hex");
  return `scrypt2$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived}`;
}

export async function hashPasswordAsync(plain: string): Promise<string> {
  if (plain.length > MAX_PASSWORD_INPUT_LENGTH) {
    throw new Error(`访问密码长度不能超过 ${MAX_PASSWORD_INPUT_LENGTH} 个字符`);
  }
  const salt = crypto.randomBytes(32).toString("hex");
  const derived = await scryptAsync(plain, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt2$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived.toString("hex")}`;
}

export function verifyPasswordHash(plain: string, stored: string): boolean {
  if (plain.length > MAX_PASSWORD_INPUT_LENGTH) {
    return false;
  }
  const parsed = parseStoredScryptHash(stored);
  if (!parsed) return false;
  try {
    const actual = parsed.options
      ? crypto.scryptSync(plain, parsed.salt, parsed.expected.length, parsed.options)
      : crypto.scryptSync(plain, parsed.salt, parsed.expected.length);
    return actual.length === parsed.expected.length && crypto.timingSafeEqual(actual, parsed.expected);
  } catch {
    return false;
  }
}

export async function verifyPasswordHashAsync(plain: string, stored: string): Promise<boolean> {
  if (plain.length > MAX_PASSWORD_INPUT_LENGTH) {
    return false;
  }
  const parsed = parseStoredScryptHash(stored);
  if (!parsed) return false;
  try {
    const actual = await scryptAsync(plain, parsed.salt, parsed.expected.length, parsed.options);
    return actual.length === parsed.expected.length && crypto.timingSafeEqual(actual, parsed.expected);
  } catch {
    return false;
  }
}

/**
 * 格式化 trigram FTS5 安全短语查询，避免特殊符号导致 SQLite syntax error。
 */
export function buildFtsTrigramQuery(rawQuery: string): string {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, ""))
    .filter((t) => t.length >= 3);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}
