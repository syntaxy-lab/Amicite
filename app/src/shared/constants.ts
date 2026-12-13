export const API_CODE = {
  OK: 1,
  BRIDGE_UNAVAILABLE: 1105,
  BAD_PARAMS: 1106,
  PASSWORD_INCORRECT: 1104,
  PASSWORD_REQUIRED: 1113,
  VIDEO_CONVERT_FAILED: 1120,
  VOICE_CONVERT_FAILED: 1121,
} as const;

export type LoginQrState =
  | "init"
  | "qr_ready"
  | "scanned"
  | "captcha_required"
  | "confirming"
  | "lan_verify"
  | "confirmed"
  | "cancelled"
  | "expired"
  | "timeout"
  | "already_online"
  | "error";

export type AccountConnState = "online" | "offline" | "reauth_required";

export type TaskStatusCode = 0 | 1 | 2 | 3 | 4;
// 0=idle, 1=running, 2=completed, 3=cancelled, 4=error

export const TASK_STATUS = {
  IDLE: 0,
  RUNNING: 1,
  COMPLETED: 2,
  CANCELLED: 3,
  ERROR: 4,
} as const;

export const MSG_TYPE = {
  TEXT: 1,
  IMAGE: 3,
  VOICE: 34,
  CARD: 42,
  VIDEO: 43,
  EMOJI: 47,
  LOCATION: 48,
  APP: 49,
  SYSTEM: 10000,
  RECALL_SYS: 10002,
} as const;

export const CONTACT_TYPE = {
  FRIEND: 1,
  GROUP: 2,
  OFFICIAL: 3,
  WECOM: 4,
  QUIT_GROUP: 10,
  OFFICIAL_LEGACY: 20,
} as const;

export const PASSWORD_MIN_LENGTH = 6;
export const PASSWORD_MAX_LENGTH = 64;
/** 历史已设 4~5 位短密码仍允许解锁/校验与修改，避免存量账号被锁死 */
export const PASSWORD_LEGACY_MIN_LENGTH = 4;

export const BJT_OFFSET_SECONDS = 8 * 3600;
export const SQLITE_BUSY_TIMEOUT_MS = 5000;
export const MEDIA_CACHE_CONTROL = "private, max-age=604800, immutable";
export const RAW_XML_MESSAGE_RE =
  /^\s*(?:[A-Za-z0-9_-]+:\s*)?(?:<\?xml\b|<msg\b|<sysmsg\b|<appmsg\b)/i;
