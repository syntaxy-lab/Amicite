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

export const API_CODE = {
  OK: 1,
  BRIDGE_UNAVAILABLE: 1105,
  BAD_PARAMS: 1106,
  PASSWORD_INCORRECT: 1104,
  PASSWORD_REQUIRED: 1113,
} as const;

export const TASK_STATUS = {
  IDLE: 0,
  RUNNING: 1,
  COMPLETED: 2,
  CANCELLED: 3,
  ERROR: 4,
} as const;

export const UTC8_OFFSET_SEC = 8 * 3600;
export const THEME_STORAGE_KEY = "amicite-theme";
export type ThemeMode = "system" | "light" | "dark";
export const ACCOUNT_COUNT_STORAGE_KEY = "amicite-account-count";
export const NEED_PWD_EVENT = "amicite:need-pwd";
export const ACCOUNT_UNLOCKED_EVENT = "amicite:account-unlocked";
export const ARCHIVE_IMPORT_PROGRESS_EVENT = "amicite:archive-import-progress";

export const BRAND_EN = "Amicite";
export const BRAND_ZH = "兰言";
export const BRAND_NAME = "Amicite · 兰言";
export const BRAND_LOGO_PATH = "/logo.svg";

export function isVisualMediaMsgType(msgType: number): boolean {
  return msgType === MSG_TYPE.IMAGE || msgType === MSG_TYPE.VIDEO;
}
