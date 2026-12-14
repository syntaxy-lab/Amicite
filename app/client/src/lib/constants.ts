import { BRAND_EN, BRAND_NAME, BRAND_ZH } from "@shared/brand";
import {
  API_CODE,
  BJT_OFFSET_SECONDS,
  CONTACT_TYPE,
  MSG_TYPE,
  PASSWORD_LEGACY_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  TASK_STATUS,
} from "@shared/constants";

export {
  API_CODE,
  BRAND_EN,
  BRAND_NAME,
  BRAND_ZH,
  CONTACT_TYPE,
  MSG_TYPE,
  PASSWORD_LEGACY_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  TASK_STATUS,
};

export const UTC8_OFFSET_SEC = BJT_OFFSET_SECONDS;
export const THEME_STORAGE_KEY = "amicite-theme";
export type ThemeMode = "system" | "light" | "dark";
export const ACCOUNT_COUNT_STORAGE_KEY = "amicite-account-count";
export const NEED_PWD_EVENT = "amicite:need-pwd";
export const ACCOUNT_UNLOCKED_EVENT = "amicite:account-unlocked";
export const ARCHIVE_IMPORT_PROGRESS_EVENT = "amicite:archive-import-progress";
export const WXBACKUP_IMPORT_COMPLETED_EVENT = "amicite:wxbackup-import-completed";
export const STORAGE_CACHE_CLEANED_EVENT = "amicite:storage-cache-cleaned";
export const BRAND_LOGO_PATH = "/logo.svg";

export function isVisualMediaMsgType(msgType: number): boolean {
  return msgType === MSG_TYPE.IMAGE || msgType === MSG_TYPE.VIDEO;
}
