import type { DatabaseSync } from "node:sqlite";
import { normalizeWxBackupMediaUrl } from "../shared/mediaPath.js";

export { normalizeWxBackupMediaUrl };

export const DEFAULT_XB_XOR_KEY = 0x61;
const ALT_KNOWN_XB_XOR_KEY = 0x32;
const EVEN_HEX_RE = /^[0-9a-fA-F]+$/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const WECHAT_XML_HEAD_RE =
  /^<(?:msg|appmsg|sysmsg|revokemsg|emoji|voicemsg|img|videomsg|location|qamsg|\?xml)\b/i;
const WECHAT_XML_TAIL_RE = /<\/(?:msg|appmsg|sysmsg|emoji)>/i;
const KNOWN_WX_JSON_KEYS = new Set([
  "appmsg",
  "image",
  "img",
  "thumb",
  "thumb_path",
  "thumb_url",
  "video",
  "video_path",
  "voice",
  "voice_src",
  "voice_path",
  "file_path",
  "file_src",
  "location",
  "nickname",
  "dur",
  "cdnurl",
  "src",
  "path",
  "big_image",
  "hd_image",
  "mid_image",
]);
const COMMON_CJK_CHARS = new Set(
  "的一是不了人我在有他这为之大来以个中上们到说国和地也子时道出而要于就下得可你年生自会那后能对着事其里所去行过家十用发天如然作方成者多日都三小军二无同么经法当起与好看学进种将还分此心前面又定见只主没公从啊吧呢吗嗯哦哈微信群聊图片视频语音文件链接位置消息测试明天见"
);
const COMMON_CJK_PUNCT = new Set("，。？！、：；“”‘’（）【】《》—…·");

function decodeHexBufferWithKey(buf: Buffer, xorKey: number): string {
  const key = xorKey & 0xff;
  if (key === 0) {
    return buf.toString("utf8");
  }
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i += 1) {
    out[i] = (buf[i] ?? 0) ^ key;
  }
  return out.toString("utf8");
}

function isCleanDecodedText(decoded: string): boolean {
  return !decoded.includes("\uFFFD") && !FORBIDDEN_CTRL_RE.test(decoded);
}

function isLikelyJsonOrXml(decoded: string): boolean {
  const trimmed = decoded.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
    } catch {
      return false;
    }
  }
  return WECHAT_XML_HEAD_RE.test(trimmed) || WECHAT_XML_TAIL_RE.test(trimmed);
}

function scoreDecodedTextSample(decoded: string): number {
  if (!isCleanDecodedText(decoded)) return -10_000;
  let score = 0;
  for (const ch of decoded) {
    const cp = ch.codePointAt(0) ?? 0;
    if (COMMON_CJK_CHARS.has(ch)) {
      score += 24;
    } else if (COMMON_CJK_PUNCT.has(ch)) {
      score += 20;
    } else if (cp >= 0x4e00 && cp <= 0x9fff) {
      score += 12;
    } else if ((cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf)) {
      score += 16;
    } else if (
      (cp >= 0x30 && cp <= 0x39) ||
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x61 && cp <= 0x7a) ||
      ch === " " ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "\t"
    ) {
      score += 4;
    } else if ("-_.,:/?!@()[]\"'".includes(ch)) {
      score += 2;
    } else if (cp >= 0x20 && cp <= 0x7e) {
      score -= 2;
    } else {
      score -= 12;
    }
  }
  return score;
}

/**
 * 自动探测微备份 `.xb` SQLite 数据库 `wx_chat.content` / `wx_chat.xml` 使用的单字节异或密钥。
 *
 * 不同版本或账号实例的微备份 `.xb` 库可能使用不同的单字节 XOR 密钥（已知包括 `0x61`、`0x32` 等）。
 * 1) 优先从图片/视频/语音/链接/表情/XML 行中提取确定性结构证据（JSON `{...}` 与微信 XML `<msg>...`），准确率 100%；
 * 2) 若库中仅含纯文本行，则对 0x00..0xFF 执行按 UTF-8 字节权重平衡的中文/ASCII 频度打分；
 * 3) 若无十六进制样本或表不存在，则安全回退至默认密钥 `0x61`。
 */
export function detectXbXorKey(xbDb: DatabaseSync): number {
  const structuralVotes = new Map<number, number>();
  const addVote = (key: number, weight: number): void => {
    const k = key & 0xff;
    structuralVotes.set(k, (structuralVotes.get(k) ?? 0) + weight);
  };

  try {
    const jsonRows = xbDb
      .prepare(
        `SELECT content FROM wx_chat
         WHERE msg_type IN (3, 34, 42, 43, 47, 48, 49)
           AND content IS NOT NULL
           AND length(content) >= 4
         LIMIT 80`
      )
      .all() as Array<{ content?: string }>;

    for (const row of jsonRows) {
      const raw = typeof row.content === "string" ? row.content : "";
      if (!raw || raw.length % 2 !== 0 || !EVEN_HEX_RE.test(raw)) continue;
      const buf = Buffer.from(raw, "hex");
      if (buf.length < 2) continue;

      const jsonKey = (buf[0] ?? 0) ^ 0x7b; // '{'
      if (((buf[buf.length - 1] ?? 0) ^ jsonKey) === 0x7d) {
        const decoded = decodeHexBufferWithKey(buf, jsonKey);
        if (isCleanDecodedText(decoded)) {
          try {
            const parsed = JSON.parse(decoded) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const hasKnownKey = Object.keys(parsed as Record<string, unknown>).some((k) =>
                KNOWN_WX_JSON_KEYS.has(k)
              );
              addVote(jsonKey, hasKnownKey ? 2000 : 1000);
              continue;
            }
          } catch {
            // not JSON with this key
          }
        }
      }

      const xmlHeadKey = (buf[0] ?? 0) ^ 0x3c; // '<'
      const xmlDecoded = decodeHexBufferWithKey(buf, xmlHeadKey).trim();
      if (
        isCleanDecodedText(xmlDecoded) &&
        (WECHAT_XML_HEAD_RE.test(xmlDecoded) || WECHAT_XML_TAIL_RE.test(xmlDecoded))
      ) {
        addVote(xmlHeadKey, 1000);
        continue;
      }

      // 群聊 XML 常见前缀为 `wxid_xxx:\n<msg>...</msg>`，首字节不是 '<' 但尾字节必为 '>'
      const xmlTailKey = (buf[buf.length - 1] ?? 0) ^ 0x3e; // '>'
      if (xmlTailKey !== xmlHeadKey) {
        const tailDecoded = decodeHexBufferWithKey(buf, xmlTailKey).trim();
        if (isCleanDecodedText(tailDecoded) && WECHAT_XML_TAIL_RE.test(tailDecoded)) {
          addVote(xmlTailKey, 1000);
        }
      }
    }

    const xmlRows = xbDb
      .prepare(
        `SELECT xml FROM wx_chat
         WHERE xml IS NOT NULL AND length(xml) >= 10
         LIMIT 80`
      )
      .all() as Array<{ xml?: string }>;

    for (const row of xmlRows) {
      const raw = typeof row.xml === "string" ? row.xml : "";
      if (!raw || raw.length % 2 !== 0 || !EVEN_HEX_RE.test(raw)) continue;
      const buf = Buffer.from(raw, "hex");
      if (buf.length < 5) continue;
      const xmlHeadKey = (buf[0] ?? 0) ^ 0x3c; // '<'
      const xmlDecoded = decodeHexBufferWithKey(buf, xmlHeadKey).trim();
      if (
        isCleanDecodedText(xmlDecoded) &&
        (WECHAT_XML_HEAD_RE.test(xmlDecoded) || WECHAT_XML_TAIL_RE.test(xmlDecoded))
      ) {
        addVote(xmlHeadKey, 1000);
        continue;
      }
      const xmlTailKey = (buf[buf.length - 1] ?? 0) ^ 0x3e; // '>'
      if (xmlTailKey !== xmlHeadKey) {
        const tailDecoded = decodeHexBufferWithKey(buf, xmlTailKey).trim();
        if (isCleanDecodedText(tailDecoded) && WECHAT_XML_TAIL_RE.test(tailDecoded)) {
          addVote(xmlTailKey, 1000);
        }
      }
    }
  } catch {
    return DEFAULT_XB_XOR_KEY;
  }

  if (structuralVotes.size > 0) {
    let bestKey = DEFAULT_XB_XOR_KEY;
    let bestVotes = -1;
    for (const [k, votes] of structuralVotes.entries()) {
      if (votes > bestVotes || (votes === bestVotes && k === DEFAULT_XB_XOR_KEY)) {
        bestVotes = votes;
        bestKey = k;
      }
    }
    return bestKey;
  }

  // Tier 2: 纯文本库回退（按字节平衡的 UTF-8 / CJK / ASCII 频度打分）
  let textBuffers: Buffer[];
  try {
    const textRows = xbDb
      .prepare(
        `SELECT content FROM wx_chat
         WHERE content IS NOT NULL AND length(content) >= 2
         LIMIT 80`
      )
      .all() as Array<{ content?: string }>;
    textBuffers = textRows
      .map((r) => (typeof r.content === "string" ? r.content : ""))
      .filter((raw) => raw.length >= 2 && raw.length % 2 === 0 && EVEN_HEX_RE.test(raw))
      .map((raw) => Buffer.from(raw.length > 512 ? raw.slice(0, 512) : raw, "hex"));
  } catch {
    return DEFAULT_XB_XOR_KEY;
  }

  if (textBuffers.length === 0) {
    return DEFAULT_XB_XOR_KEY;
  }

  let bestKey = DEFAULT_XB_XOR_KEY;
  let bestScore = -Infinity;
  for (let k = 0; k < 256; k += 1) {
    let total = k === DEFAULT_XB_XOR_KEY ? 2 : k === ALT_KNOWN_XB_XOR_KEY ? 1 : 0;
    let validRows = 0;
    for (const buf of textBuffers) {
      const decoded = decodeHexBufferWithKey(buf, k);
      const sc = scoreDecodedTextSample(decoded);
      if (sc <= -10_000) {
        total -= 500;
      } else {
        validRows += 1;
        total += sc;
      }
    }
    if (validRows > 0 && total > bestScore) {
      bestScore = total;
      bestKey = k;
    }
  }

  return bestScore > 0 ? bestKey : DEFAULT_XB_XOR_KEY;
}

/**
 * 解码微备份 `.xb` 库中按字节异或并十六进制编码的文本/JSON/XML 字段。
 * 默认异或密钥为 `0x61`，可通过 `detectXbXorKey(xbDb)` 自动识别各账号/版本真实密钥（如 `0x32` 等）。
 */
export function decodeWxBackupHex(
  raw: string | null | undefined,
  xorKey = DEFAULT_XB_XOR_KEY
): string {
  if (!raw || typeof raw !== "string") return "";
  if (raw.length % 2 !== 0 || !EVEN_HEX_RE.test(raw)) {
    return raw;
  }
  const buf = Buffer.from(raw, "hex");
  const primaryKey = xorKey & 0xff;
  const decoded = decodeHexBufferWithKey(buf, primaryKey);
  // 误判保护：明文恰好是偶数长度纯十六进制（如 "1234"、"abcd"）或遇到混合密钥行时，
  // 合法解码结果不应含替换字符或 C0/C1 控制字符（\t \n \r 除外）。
  if (isCleanDecodedText(decoded)) {
    return decoded;
  }
  // 混合密钥兜底：若同一 .xb 库内混有不同历史版本的行，尝试已知备用密钥，仅在得到明确结构化或中文文本时采纳
  if (raw.length >= 8) {
    const fallbackKeys =
      primaryKey === DEFAULT_XB_XOR_KEY
        ? [ALT_KNOWN_XB_XOR_KEY]
        : [DEFAULT_XB_XOR_KEY, ALT_KNOWN_XB_XOR_KEY].filter((k) => k !== primaryKey);
    for (const fk of fallbackKeys) {
      const alt = decodeHexBufferWithKey(buf, fk);
      if (isCleanDecodedText(alt) && (isLikelyJsonOrXml(alt) || /[\u4e00-\u9fff]/.test(alt))) {
        return alt;
      }
    }
  }
  return raw;
}

export const BATCH_CHUNK_SIZE = 500;
export const MAX_SCAN_DEPTH = 4;
export const SKIP_SCAN_DIRS = new Set(["media", "media_cache", "node_modules", ".git", "log2"]);

export interface WxBackupScanAccount {
  wxid: string;
  nickname: string;
  alias?: string;
  head?: string;
  source_kind?: "wxbackup_xb" | "ios_backup";
  ios_account_hash?: string;
  xb_path: string;
  account_dir: string;
  media_root_dir: string;
  sessions_count: number;
  friends_count: number;
  groups_count: number;
  messages_count: number;
  first_msg_time: number;
  last_msg_time: number;
  estimated_size_bytes: number;
  has_backup_media: boolean;
  has_migration_media: boolean;
  already_exists: boolean;
  existing_messages: number;
}

export interface WxBackupScanResult {
  folder_path: string;
  accounts: WxBackupScanAccount[];
  hints: string[];
}

export interface WxBackupImportAccountResult {
  wxid: string;
  nickname: string;
  alias?: string;
  sessions_count: number;
  messages_count: number;
  added_messages: number;
  media_files_copied: number;
  media_mode: "copy" | "reference";
  media_root_dir: string;
}

export interface WxBackupImportResult {
  folder_path: string;
  media_mode: "copy" | "reference";
  accounts: WxBackupImportAccountResult[];
  total_added_messages: number;
  total_media_files_copied: number;
}

export interface WxBackupImportProgress {
  wxid: string;
  phase: "preparing" | "messages" | "indexing" | "media" | "finalizing";
  proc: number;
  msg: string;
  sessionsTotal: number;
  sessionsDone: number;
  messagesTotal: number;
  messagesProcessed: number;
  addedMessages: number;
  mediaFilesTotal: number;
  mediaFilesCopied: number;
  speedBps: number;
  etaMs: number;
}

export interface WxBackupFriendRecord {
  friend_id: string;
  nickname: string;
  small_head: string;
  remark: string;
  contact_type: number;
  alias: string;
  country: string;
  provice: string;
  city: string;
  sex: number;
  status: number;
}

export interface WxBackupGroupRecord {
  groupid: string;
  nickName: string;
  remark: string;
  memberCount: number;
  smallHeadImgUrl: string;
  chatroomStatus: number;
  chatRoomOwner: string;
}

export interface WxBackupGroupMemberRecord {
  groupid: string;
  member: string;
  nickname: string;
  displayName: string;
  smallHeadImgUrl: string;
  status: number;
  chatroomMemberFlag: number;
}

export interface WxBackupRawChatRow {
  id: number | bigint | string;
  session: string;
  speak: string;
  msg_type: number | bigint;
  content: string;
  xml: string;
  type: number | bigint;
  status: number | bigint;
  create_time: number | bigint;
  msg_source?: string;
  push_content?: string;
  new_msgid?: number | bigint | string;
  msg_seq?: number | bigint | string;
  mutable_media_id_list?: string;
  ex?: string;
}

export function toSafeNumber(raw: unknown, fallback = 0): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : fallback;
  }
  if (typeof raw === "bigint") {
    return Number(raw);
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

export function sqliteCursorValue(raw: unknown): bigint | number | null {
  if (typeof raw === "bigint" || typeof raw === "number") {
    return raw;
  }
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }
  return null;
}

/**
 * 将微备份时间戳（秒/毫秒/微秒/纳秒，兼容 BigInt）归一化为 Unix 秒级时间戳。
 */
export function normalizeWxBackupTimestamp(raw: unknown): number {
  if (typeof raw === "bigint") {
    if (raw <= 0n) return 0;
    let sec = raw;
    while (sec > 100_000_000_000n) {
      sec /= 1000n;
    }
    return Number(sec);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  let sec = n;
  while (sec > 1e11) {
    sec = Math.floor(sec / 1000);
  }
  return Math.floor(sec);
}
