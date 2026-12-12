export const BATCH_CHUNK_SIZE = 2000;
export const MAX_SCAN_DEPTH = 4;
export const SKIP_SCAN_DIRS = new Set(["media", "media_cache", "node_modules", ".git", "log2"]);

export interface WxBackupScanAccount {
  wxid: string;
  nickname: string;
  alias?: string;
  head?: string;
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
 * 解码微备份 `.xb` 库中按字节异或 `0x61` 并以十六进制编码的文本/JSON/XML 字段。
 */
export function decodeWxBackupHex(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "";
  if (raw.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(raw)) {
    return raw;
  }
  const buf = Buffer.from(raw, "hex");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ 0x61;
  }
  return buf.toString("utf8");
}

/**
 * 规范化微备份中的媒体路径，提取 `/WeChatFiles/...` 相对基准或保留 HTTP(S) URL。
 */
export function normalizeWxBackupMediaUrl(
  raw: string | null | undefined,
  accountWxid?: string
): string {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const normalizedSlashes = trimmed.replace(/\\/g, "/");
  const idx = normalizedSlashes.indexOf("/WeChatFiles/");
  if (idx !== -1) {
    return normalizedSlashes.slice(idx);
  }
  const wechatFilesRel = normalizedSlashes.replace(/^\/+/, "");
  if (wechatFilesRel.startsWith("WeChatFiles/")) {
    return `/${wechatFilesRel}`;
  }
  const bucketWithAccount = /^[^/]+\/(?:BackupFiles|MigrationFiles)\//.exec(wechatFilesRel);
  if (bucketWithAccount) {
    return `/WeChatFiles/${wechatFilesRel}`;
  }
  if (
    accountWxid &&
    (wechatFilesRel.startsWith("BackupFiles/") || wechatFilesRel.startsWith("MigrationFiles/"))
  ) {
    return `/WeChatFiles/${accountWxid}/${wechatFilesRel}`;
  }
  return "";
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
