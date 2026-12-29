import type { StoredMessage } from "../domain/entities.js";
import { computeDeterministicFallbackMsgId } from "../domain/messagePrimitives.js";
import type { LoginQrState } from "../shared/constants.js";
import { normalizeWxBackupMediaUrl } from "../shared/mediaPath.js";
import { normalizeSessionClassification } from "../shared/wxidClassifier.js";
import type {
  RemoteBackupPhase,
  RemoteRestorePhase,
  RemoteSessionDescriptor,
} from "./types.js";

export const PROTOCOL_PAGE_SIZE = 200;

const COMMERCIAL_FIELDS = new Set([
  "vip",
  "vip_expire",
  "free_count",
  "can_use",
  "can_backup",
  "can_restore",
]);

const VALID_SUB_TYPES = new Set<NonNullable<StoredMessage["sub_type"]>>([
  "file",
  "link",
  "quote",
  "transfer",
  "redpacket",
  "miniprogram",
]);

function normalizeSubType(raw: unknown): StoredMessage["sub_type"] {
  if (typeof raw !== "string") return undefined;
  return VALID_SUB_TYPES.has(raw as NonNullable<StoredMessage["sub_type"]>)
    ? (raw as StoredMessage["sub_type"])
    : undefined;
}

export interface ProtocolQrMeta {
  cid: string;
  wxidHint: string;
  statusWxid?: string;
  deviceName?: string;
  updatedAt: number;
  /** 会话绝对创建时间，poll 刷新 updatedAt 不得延长其寿命。 */
  createdAt?: number;
  lastState?: LoginQrState;
  /** 上次 poll 的原始状态码（字符串形式，缺失记为 missing），用于按原始码去重日志。 */
  lastRawStatus?: string;
  /** 首次连续收到未知/缺失状态码的时间；收到已知码后清除。 */
  unknownStatusSince?: number;
  /** 状态 17 触发定向重登的累计次数，防止反复请求登录接口。 */
  restartCount?: number;
  forceFreshQr?: boolean;
  /** 登录发起时协议端已在线的 wxid 快照，用于 cancelled 后认领新上线账号 */
  baselineOnlineWxids?: string[];
  /** 包含离线账号，避免将旧离线记录当作新同步。 */
  baselineWxids?: string[];
  baselineAliases?: Map<string, string>;
  reportedWxid?: string;
  reportedAlias?: string;
  identityConflict?: boolean;
  concurrentLogin?: boolean;
  invalidated?: boolean;
  statusIdentity?: boolean;
  statusFailed?: boolean;
  observedOffline?: string;
  lastDiagnostics?: string;
  claimFailures?: Map<string, { at: number; count: number }>;
  sawReadyBeforeCancel?: boolean;
  /** 是否已收到 scanned/confirming（手机已扫码/确认），cancelled 时据此进入认领宽限 */
  sawScannedOrConfirming?: boolean;
  /** 是否已进入 confirming（不代表手机确认成功），宽限时长与仅扫码区分 */
  sawConfirming?: boolean;
  captureCheckAt?: number;
  capturePending?: boolean;
  captureRunning?: boolean;
  /** 首次在已确认后收到 cancelled/timeout 的时间，宽限期内继续认领而非判取消 */
  cancelledGraceSince?: number;
}

export interface ProtocolLoginResponse extends ProtocolStatusResponse {
  session_id?: string;
  cid?: string | number;
  freq_qr_time?: number | string;
}

export interface ProtocolStatusResponse {
  code?: number;
  status?: number | string;
  qr?: string;
  qr_expired?: number | string;
  err?: string;
  msg?: string;
  wxid?: string;
  w?: string;
  nickname?: string;
  alias?: string;
  head?: string;
}

export interface ProtocolUserRaw {
  wxid?: string;
  nickname?: string;
  alias?: string;
  head?: string;
  status?: number | string;
  [k: string]: unknown;
}

export interface ProtocolListResponse {
  code?: number;
  users?: ProtocolUserRaw[];
}

export interface ProtocolSessListResponse {
  code?: number;
  msg?: string;
  total?: number;
  sess?: Record<string, unknown>[];
}

export interface ProtocolSessChatResponse {
  code?: number;
  msg?: string;
  total?: number;
  chats?: Record<string, unknown>[];
}

export interface ProtocolBackupStatusResponse {
  code?: number;
  msg?: string;
  backup_status?: number | string;
  backup_msg?: string;
  backup_proc?: number | string;
  proc1?: number | string;
  proc2?: number | string;
  proc3?: number | string;
  remaining_time?: number | string;
  index?: number | string;
  total?: number | string;
  speed?: number | string;
  transfer_mode?: string;
  have_chat?: boolean;
}

export interface ProtocolBackupVersionResponse {
  code?: number;
  transfer_mode?: string;
  isv4?: boolean;
  isHm?: boolean;
}

export interface ProtocolRestoreStatusResponse {
  code?: number;
  msg?: string;
  restore_status?: number | string;
  restore_msg?: string;
  restore_proc?: number | string;
  backup_status?: number | string;
  backup_msg?: string;
  backup_proc?: number | string;
  remaining_time?: number | string;
  index?: number | string;
  total?: number | string;
  speed?: number | string;
}

export function normalizeProgressRatio(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1) return Math.min(1, n / 100);
  return n;
}

export function mapProtocolBackupPhase(statusNum: unknown): RemoteBackupPhase {
  const s = Number(statusNum);
  if (!Number.isFinite(s) || s <= 0) return "idle";
  if (s >= 1 && s <= 4) return "waiting";
  if (s >= 5 && s <= 8) return "transferring";
  if (s >= 9 && s <= 19) return "parsing";
  if (s >= 20 && s <= 99) return "finalizing";
  if (s === 100) return "ready";
  if (s === 101) return "cancelled";
  if (s >= 102) return "error";
  return "idle";
}

export function mapProtocolRestorePhase(statusNum: unknown): RemoteRestorePhase {
  const s = Number(statusNum);
  if (!Number.isFinite(s) || s <= 0) return "idle";
  if (s >= 1 && s <= 4) return "waiting";
  if (s >= 5 && s <= 99) return "transferring";
  if (s === 100) return "completed";
  if (s === 101) return "cancelled";
  if (s >= 102) return "error";
  return "idle";
}

/**
 * 将协议容器数字状态码映射为语义化扫码状态。
 */
export function mapProtocolQrState(statusNum: unknown): LoginQrState {
  const s = protocolQrNumber(statusNum);
  if (s === 1) return "confirmed";
  if (s === 2 || s === 3 || s === 10) return "qr_ready";
  if (s === 11 || s === -2) return "scanned";
  if (s === 12 || s === -1) return "confirming";
  if (s === 13) return "timeout";
  if (s === 14) return "cancelled";
  if (s === 15 || s === 17 || s === 18) return "error";
  if (s === 16) return "captcha_required";
  if (s === 30) return "lan_verify";
  // 未知状态码不能伪装成 qr_ready：那会让前端以为又回到了扫码阶段，
  // 掩盖协议端的新状态并诱发重复扫码。映射为 confirming 继续等待，
  // 原始状态码由调用方记录日志（见 directProtocolDriver.pollQrLogin）。
  return "confirming";
}

const KNOWN_PROTOCOL_QR_STATUS = new Set([1, 2, 3, 10, 11, -2, -1, 12, 13, 14, 15, 16, 17, 18, 30]);

export function protocolQrNumber(value: unknown): number {
  return (typeof value === "number" || typeof value === "string") && /^-?\d+$/.test(String(value).trim())
    ? Number(value) : NaN;
}

export function isKnownProtocolQrStatus(statusNum: unknown): boolean {
  return KNOWN_PROTOCOL_QR_STATUS.has(protocolQrNumber(statusNum));
}

/**
 * 在接入边界剥离商业计费/权限等无关字段。
 */
export function stripCommercialFields<T extends Record<string, unknown>>(
  obj: T
): Record<string, unknown> {
  if (!obj || typeof obj !== "object") return obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!COMMERCIAL_FIELDS.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

function parseProtocolBool(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0 && !Number.isNaN(val);
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    return s === "1" || s === "true" || s === "yes";
  }
  return false;
}

export function normalizeProtocolSession(raw: Record<string, unknown>): RemoteSessionDescriptor {
  const clean = stripCommercialFields(raw);
  const wxid = String(clean.wxid || clean.username || clean.user || "");
  const nickname = String(clean.nickname || clean.nick_name || wxid);
  const alias = clean.alias ? String(clean.alias) : undefined;
  const company = clean.company ? String(clean.company) : undefined;
  const hasExplicitIsGroup =
    clean.isgroup !== undefined && clean.isgroup !== null && clean.isgroup !== "";
  const parsedCt = Number(clean.contact_type);
  const classified = normalizeSessionClassification({
    wxid,
    isgroup: hasExplicitIsGroup ? parseProtocolBool(clean.isgroup) : undefined,
    contact_type: Number.isFinite(parsedCt) && parsedCt > 0 ? parsedCt : undefined,
    alias,
    company,
  });
  return {
    wxid,
    nickname,
    remark: clean.remark ? String(clean.remark) : undefined,
    small_head:
      clean.small_head || clean.head ? String(clean.small_head || clean.head) : undefined,
    alias,
    contact_type: classified.contact_type,
    isgroup: classified.isgroup,
    pinned: Boolean(clean.pinned),
    remote_total: Number(clean.total ?? clean.msg_count ?? 0) || 0,
    remote_size_bytes: Number(clean.size_bytes ?? clean.size ?? 0) || 0,
    last_time: Number(clean.end_time ?? clean.last_time ?? 0) || 0,
    display_content: String(clean.display_content ?? clean.content ?? ""),
  };
}

function pickNonZeroId(val: unknown): string {
  if (val === undefined || val === null) return "";
  const s = String(val).trim();
  return s && s !== "0" ? s : "";
}

export function extractRawMsgMeta(
  raw: Record<string, unknown>,
  fallbackContext?: { sessWxid?: string }
): {
  id: string;
  createTime: number;
} {
  const createTime = Number(raw.create_time ?? raw.CreateTime ?? 0) || 0;
  const explicitId =
    pickNonZeroId(raw.new_msgid) ||
    pickNonZeroId(raw.new_msg_id) ||
    pickNonZeroId(raw.svr_id) ||
    pickNonZeroId(raw.msg_id) ||
    pickNonZeroId(raw.id);
  const id =
    explicitId ||
    computeDeterministicFallbackMsgId({
      sessWxid: String(raw.session ?? raw.sess_wxid ?? fallbackContext?.sessWxid ?? ""),
      speak: String(raw.speak ?? raw.talker ?? ""),
      createTime,
      msgType: Number(raw.msg_type ?? raw.type ?? 1) || 1,
      content: String(raw.content ?? ""),
    });
  return { id, createTime };
}

export function isAfterCursor(
  createTime: number,
  id: string,
  afterTime: number,
  afterMsgId: string
): boolean {
  return createTime > afterTime || (createTime === afterTime && id > afterMsgId);
}

export function normalizeProtocolMessage(
  raw: Record<string, unknown>,
  precomputed?: { id: string; createTime: number },
  accountWxid?: string
): StoredMessage {
  const meta = precomputed ?? extractRawMsgMeta(raw);
  const rawSpeak = String(raw.speak ?? raw.talker ?? "").trim();
  const isSelfFlag =
    raw.is_self === true ||
    raw.is_self === 1 ||
    Number(raw.is_sender ?? raw.IsSender ?? 0) === 1;
  const speak = rawSpeak || (isSelfFlag && accountWxid ? accountWxid : "");
  const msgType = Number(raw.msg_type ?? raw.type ?? 1) || 1;
  const rawVoiceSrc =
    raw.voice_src ?? raw.file_src ?? raw.file_path ?? raw.voice ?? raw.audio;
  const rawVoiceSrcStr = rawVoiceSrc ? String(rawVoiceSrc).trim() : "";
  const voiceSrc = rawVoiceSrcStr
    ? normalizeWxBackupMediaUrl(rawVoiceSrcStr, accountWxid) || rawVoiceSrcStr
    : undefined;
  const rawMedia = raw.media_url ?? raw.src ?? (msgType === 34 ? rawVoiceSrc : undefined);
  const rawMediaStr = rawMedia ? String(rawMedia).trim() : "";
  const mediaUrl = rawMediaStr
    ? normalizeWxBackupMediaUrl(rawMediaStr, accountWxid) || rawMediaStr
    : undefined;
  const thumbUrl = raw.thumb_url ?? raw.thumb;
  const speakHead = raw.speak_head ?? raw.head;
  const lat =
    raw.location_lat !== undefined && raw.location_lat !== ""
      ? Number(raw.location_lat)
      : undefined;
  const lng =
    raw.location_lng !== undefined && raw.location_lng !== ""
      ? Number(raw.location_lng)
      : undefined;
  const explicitNewMsgIds = raw.new_msg_ids ? String(raw.new_msg_ids).trim() : "";
  const singleNewMsgId = pickNonZeroId(raw.new_msgid) || pickNonZeroId(raw.new_msg_id);
  const newMsgIds = explicitNewMsgIds || singleNewMsgId || undefined;
  return {
    id: meta.id,
    msg_type: msgType,
    sub_type: normalizeSubType(raw.sub_type),
    create_time: meta.createTime,
    speak,
    speak_name: String(raw.speak_name ?? raw.speak_display ?? ""),
    speak_remark: raw.speak_remark ? String(raw.speak_remark) : undefined,
    speak_display: raw.speak_display ? String(raw.speak_display) : undefined,
    speak_head: speakHead ? String(speakHead) : undefined,
    content: String(raw.content ?? ""),
    media_url: mediaUrl || undefined,
    thumb_url: thumbUrl ? String(thumbUrl) : undefined,
    media_width: raw.media_width ? Number(raw.media_width) : undefined,
    media_height: raw.media_height ? Number(raw.media_height) : undefined,
    duration: raw.duration ? Number(raw.duration) : undefined,
    voice_text: raw.voice_text ? String(raw.voice_text) : undefined,
    voice_src: voiceSrc || undefined,
    new_msg_ids: newMsgIds,
    file_name: raw.file_name ? String(raw.file_name) : undefined,
    file_size: raw.file_size ? Number(raw.file_size) : undefined,
    file_ext: raw.file_ext ? String(raw.file_ext) : undefined,
    link_title: raw.link_title ? String(raw.link_title) : undefined,
    link_desc: raw.link_desc ? String(raw.link_desc) : undefined,
    link_url: raw.link_url ? String(raw.link_url) : undefined,
    link_source: raw.link_source ? String(raw.link_source) : undefined,
    location_label: raw.location_label ? String(raw.location_label) : undefined,
    location_address: raw.location_address ? String(raw.location_address) : undefined,
    location_lat: lat !== undefined && Number.isFinite(lat) ? lat : undefined,
    location_lng: lng !== undefined && Number.isFinite(lng) ? lng : undefined,
    quote_sender: raw.quote_sender ? String(raw.quote_sender) : undefined,
    quote_content: raw.quote_content ? String(raw.quote_content) : undefined,
    amount: raw.amount ? String(raw.amount) : undefined,
    transfer_status: raw.transfer_status ? String(raw.transfer_status) : undefined,
  };
}

export function toHeaderSafeDeviceName(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"');
  // HTTP/fetch 头仅允许 ASCII/Latin1；若含中文等非 ASCII 字符则回退依赖容器环境 WXBACKUP_DOCKER_USERNAME
  return /^[\x20-\x7e]+$/.test(normalized) ? normalized : "";
}
