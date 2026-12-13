import { CONTACT_TYPE } from "./constants.js";

export const OFFICIAL_SERVICE_ALIASES = new Set([
  "mphelper",
  "weixingongzhong",
  "weixin",
  "qqmail",
  "fmessage",
  "floatbottle",
  "medianote",
  "qmessage",
  "tmessage",
  "newsapp",
  "exmail_tool",
  "brandsessionholder",
  "officialaccounts",
]);

export function isGroupWxid(wxid?: string): boolean {
  const lower = (wxid ?? "").trim().toLowerCase();
  return lower.endsWith("@chatroom") || lower.endsWith("@im.chatroom");
}

export function isWecomWxid(wxid?: string): boolean {
  const lower = (wxid ?? "").trim().toLowerCase();
  return lower.endsWith("@openim") || lower.endsWith("@kefu.openim");
}

export function isDefinitePersonalWxid(wxid?: string): boolean {
  const lower = (wxid ?? "").trim().toLowerCase();
  if (!lower) return false;
  if (
    lower.endsWith("@openim") ||
    lower.endsWith("@kefu.openim") ||
    lower.endsWith("@app") ||
    lower.endsWith("@stranger") ||
    lower.endsWith("@qqim") ||
    lower.endsWith("@t.qq.com") ||
    lower.endsWith("@bottle")
  ) {
    return true;
  }
  if (lower.startsWith("wxid_") || lower.startsWith("gh_")) return true;
  return lower === "filehelper" || OFFICIAL_SERVICE_ALIASES.has(lower);
}

export function isGroupSession(s: {
  wxid?: string;
  alias?: string;
  isgroup?: boolean | number;
  contact_type?: number;
}): boolean {
  if (isGroupWxid(s.wxid)) return true;
  if (isDefinitePersonalWxid(s.wxid) || isWecomWxid(s.alias)) return false;
  return Boolean(s.isgroup);
}

/**
 * 识别微信订阅号/服务号及内置系统服务号：
 * 历史导出库中的公众号 contact_type 通常为 20 或 3，
 * 部分内置服务号（如公众平台安全助手 mphelper、微信公众平台 weixingongzhong）会落在 contact_type=1。
 */
export function isOfficialAccountSession(s: {
  wxid?: string;
  alias?: string;
  contact_type?: number;
  isgroup?: boolean | number;
}): boolean {
  if (isGroupSession(s)) return false;
  const ct = Number(s.contact_type ?? CONTACT_TYPE.FRIEND);
  if (ct === CONTACT_TYPE.OFFICIAL || ct === CONTACT_TYPE.OFFICIAL_LEGACY) return true;
  const wxid = (s.wxid ?? "").trim().toLowerCase();
  if (wxid.startsWith("gh_") || (wxid.length > 0 && OFFICIAL_SERVICE_ALIASES.has(wxid))) {
    return true;
  }
  const alias = (s.alias ?? "").trim().toLowerCase();
  return alias.length > 0 && OFFICIAL_SERVICE_ALIASES.has(alias);
}

export function isWecomContact(c: {
  wxid?: string;
  alias?: string;
  contact_type?: number;
  company?: string;
  isgroup?: boolean | number;
}): boolean {
  if (isGroupSession(c)) return false;
  if (Number(c.contact_type) === CONTACT_TYPE.WECOM) return true;
  if (isWecomWxid(c.wxid) || isWecomWxid(c.alias)) return true;
  return Boolean((c.company ?? "").trim());
}

/**
 * 统一规范化会话/联系人类型，防止企微(@openim)/个人联系人因异常 contact_type (2/10) 被误标为群聊，
 * 并正确识别 @chatroom 与 @im.chatroom 群聊。
 */
export function normalizeSessionClassification(input: {
  wxid: string;
  isgroup?: boolean;
  contact_type?: number;
  isquit?: boolean;
  alias?: string;
  company?: string;
  gender?: number;
  hasGroupMeta?: boolean;
}): { isgroup: boolean; contact_type: number; isquit: boolean } {
  const rawCt = Number(input.contact_type);
  const hasValidRawCt = Number.isFinite(rawCt) && rawCt > 0;
  const resolvePersonalContactType = (): number => {
    if (isWecomWxid(input.wxid) || isWecomWxid(input.alias)) return CONTACT_TYPE.WECOM;
    if (
      isOfficialAccountSession({
        wxid: input.wxid,
        alias: input.alias,
        contact_type: hasValidRawCt ? rawCt : undefined,
        isgroup: false,
      })
    ) {
      return rawCt === CONTACT_TYPE.OFFICIAL || rawCt === CONTACT_TYPE.OFFICIAL_LEGACY
        ? rawCt
        : CONTACT_TYPE.OFFICIAL;
    }
    if (
      (hasValidRawCt && rawCt === CONTACT_TYPE.WECOM) ||
      Boolean((input.company ?? "").trim())
    ) {
      return CONTACT_TYPE.WECOM;
    }
    return CONTACT_TYPE.FRIEND;
  };

  if (isGroupWxid(input.wxid)) {
    const isquit = Boolean(input.isquit) || rawCt === CONTACT_TYPE.QUIT_GROUP;
    return {
      isgroup: true,
      contact_type: isquit ? CONTACT_TYPE.QUIT_GROUP : CONTACT_TYPE.GROUP,
      isquit,
    };
  }

  if (isDefinitePersonalWxid(input.wxid) || isWecomWxid(input.alias)) {
    return {
      isgroup: false,
      contact_type: resolvePersonalContactType(),
      isquit: false,
    };
  }

  const isgroup = input.hasGroupMeta
    ? true
    : typeof input.isgroup === "boolean"
    ? input.isgroup
    : (rawCt === CONTACT_TYPE.GROUP || rawCt === CONTACT_TYPE.QUIT_GROUP) &&
      !(input.alias ?? "").trim() &&
      !(input.company ?? "").trim() &&
      !(input.gender === 1 || input.gender === 2);

  if (isgroup) {
    const isquit = Boolean(input.isquit) || rawCt === CONTACT_TYPE.QUIT_GROUP;
    return {
      isgroup: true,
      contact_type: isquit ? CONTACT_TYPE.QUIT_GROUP : CONTACT_TYPE.GROUP,
      isquit,
    };
  }

  return {
    isgroup: false,
    contact_type: resolvePersonalContactType(),
    isquit: false,
  };
}

export function isOpaqueHexWxid(val: string, rawWxid = ""): boolean {
  const trimmed = val.trim();
  return !trimmed || trimmed === rawWxid || /^[0-9a-f]{16,}$/i.test(trimmed);
}

export function formatSessionDisplayName(opts: {
  talker: string;
  rawNick?: string;
  matchedNickname?: string;
  matchedRemark?: string;
  matchedWxid?: string;
  isgroup?: boolean;
}): string {
  const rawNick = (opts.rawNick ?? "").trim();
  if (rawNick && !isOpaqueHexWxid(rawNick, opts.matchedWxid ?? opts.talker)) {
    return rawNick;
  }
  const matchedRemark = (opts.matchedRemark ?? "").trim();
  if (matchedRemark && !isOpaqueHexWxid(matchedRemark, opts.matchedWxid ?? "")) {
    return matchedRemark;
  }
  const matchedNick = (opts.matchedNickname ?? "").trim();
  if (matchedNick && !isOpaqueHexWxid(matchedNick, opts.matchedWxid ?? "")) {
    return matchedNick;
  }
  if (opts.isgroup && isGroupWxid(opts.talker)) {
    if (opts.talker.toLowerCase().endsWith("@im.chatroom")) {
      return `企微群聊 (${opts.talker.replace(/@im\.chatroom$/i, "")})`;
    }
    return `微信群聊 (${opts.talker.replace(/@chatroom$/i, "")})`;
  }
  return opts.talker;
}
