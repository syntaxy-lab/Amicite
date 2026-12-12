import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { BJT_OFFSET_SECONDS, CONTACT_TYPE, MSG_TYPE, RAW_XML_MESSAGE_RE } from "../constants.js";
import type { MediaCategory, StoredMessage } from "./types.js";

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

const OFFICIAL_SERVICE_ALIASES = new Set([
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
  if (s.isgroup || isGroupWxid(s.wxid)) return false;
  const ct = Number(s.contact_type ?? CONTACT_TYPE.FRIEND);
  if (ct === CONTACT_TYPE.OFFICIAL || ct === CONTACT_TYPE.OFFICIAL_LEGACY) return true;
  const wxid = (s.wxid ?? "").trim().toLowerCase();
  if (wxid.startsWith("gh_") || (wxid.length > 0 && OFFICIAL_SERVICE_ALIASES.has(wxid))) {
    return true;
  }
  const alias = (s.alias ?? "").trim().toLowerCase();
  return alias.length > 0 && OFFICIAL_SERVICE_ALIASES.has(alias);
}

export function officialSessionSql(tablePrefix = ""): string {
  const aliases = officialServiceAliasesSqlList();
  return `(${tablePrefix}isgroup = 0 AND (${tablePrefix}contact_type IN (3, 20) OR LOWER(${tablePrefix}wxid) LIKE 'gh\\_%' ESCAPE '\\' OR LOWER(${tablePrefix}wxid) IN (${aliases}) OR LOWER(${tablePrefix}alias) IN (${aliases})))`;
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

export const MSG_TYPE_META: Record<number, { key: MediaCategory; label: string }> = {
  [MSG_TYPE.TEXT]: { key: "text", label: "文本" },
  [MSG_TYPE.IMAGE]: { key: "image", label: "图片" },
  [MSG_TYPE.VOICE]: { key: "voice", label: "语音" },
  [MSG_TYPE.VIDEO]: { key: "video", label: "视频" },
  [MSG_TYPE.EMOJI]: { key: "other", label: "表情" },
  [MSG_TYPE.LOCATION]: { key: "location", label: "位置" },
  [MSG_TYPE.APP]: { key: "file", label: "文件/卡片" },
  [MSG_TYPE.SYSTEM]: { key: "other", label: "系统消息" },
};

const APP_SUBTYPE_CATEGORY_MAP: Record<string, MediaCategory> = {
  file: "file",
  link: "link",
  miniprogram: "link",
  quote: "text",
};

const APP_SUBTYPE_LABEL_MAP: Record<string, string> = {
  file: "文件",
  link: "链接",
  quote: "引用回复",
  transfer: "转账",
  redpacket: "红包",
  miniprogram: "小程序",
};

const SIMPLE_MSG_CATEGORY_MAP: Record<number, MediaCategory> = {
  [MSG_TYPE.TEXT]: "text",
  [MSG_TYPE.IMAGE]: "image",
  [MSG_TYPE.VOICE]: "voice",
  [MSG_TYPE.VIDEO]: "video",
  [MSG_TYPE.LOCATION]: "location",
};

export function classifyMessageCategory(m: Pick<StoredMessage, "msg_type" | "sub_type">): MediaCategory {
  if (m.msg_type === MSG_TYPE.APP) {
    return (m.sub_type ? APP_SUBTYPE_CATEGORY_MAP[m.sub_type] : undefined) ?? "other";
  }
  return SIMPLE_MSG_CATEGORY_MAP[m.msg_type] ?? "other";
}

export function messageTypeLabel(m: Pick<StoredMessage, "msg_type" | "sub_type">): string {
  const subLabel = m.sub_type ? APP_SUBTYPE_LABEL_MAP[m.sub_type] : undefined;
  if (m.msg_type === MSG_TYPE.APP && subLabel) {
    return subLabel;
  }
  return MSG_TYPE_META[m.msg_type]?.label ?? "其他";
}

export function estimateMessageSize(
  m: Pick<StoredMessage, "content" | "file_size" | "msg_type" | "duration">
): number {
  const textBytes = Buffer.byteLength(m.content || "", "utf8") + 160;
  if (m.file_size && m.file_size > 0) return m.file_size + textBytes;
  if (m.msg_type === MSG_TYPE.IMAGE) return 420_000;
  if (m.msg_type === MSG_TYPE.VIDEO) return 3_200_000;
  if (m.msg_type === MSG_TYPE.VOICE) return (m.duration ?? 8) * 3200;
  return textBytes;
}

export interface BjtTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  weekday: number;
  ymd: string;
  ym: string;
}

const MAX_BJT_HOUR_CACHE = 8192;
const bjtHourCache = new Map<number, BjtTimeParts>();

export function getBjtParts(sec: number): BjtTimeParts {
  const safeSec = Number.isFinite(sec) ? Math.floor(sec) : 0;
  const hourBucket = Math.floor((safeSec + BJT_OFFSET_SECONDS) / 3600);
  const cached = bjtHourCache.get(hourBucket);
  if (cached) return cached;

  const d = new Date(hourBucket * 3600 * 1000);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const rawWd = d.getUTCDay();
  const weekday = rawWd === 0 ? 7 : rawWd; // 1=Mon..7=Sun
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  const parts: BjtTimeParts = Object.freeze({
    year,
    month,
    day,
    hour,
    weekday,
    ymd: `${year}-${mm}-${dd}`,
    ym: `${year}-${mm}`,
  });

  if (bjtHourCache.size >= MAX_BJT_HOUR_CACHE) {
    bjtHourCache.clear();
  }
  bjtHourCache.set(hourBucket, parts);
  return parts;
}

export function formatDateYMD(sec: number): string {
  return getBjtParts(sec).ymd;
}

export function formatDateTimeCN(sec: number): string {
  const d = new Date((sec + BJT_OFFSET_SECONDS) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
}

function parseDateBoundInternal(raw: string | undefined, endOfDay: boolean): number | null {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const suffix = endOfDay ? "T23:59:59+08:00" : "T00:00:00+08:00";
    const ms = Date.parse(`${s}${suffix}`);
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
  }
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

export function parseDateStart(raw: string | undefined): number | null {
  return parseDateBoundInternal(raw, false);
}

export function parseDateEnd(raw: string | undefined): number | null {
  return parseDateBoundInternal(raw, true);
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

const XML_ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
};

function decodeXmlEntities(input: string): string {
  const unwrapped = input.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return unwrapped.replace(
    /&#x([0-9a-fA-F]+);|&#(\d+);|&(amp|lt|gt|quot|apos|nbsp);/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : match;
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : match;
      }
      if (named) return XML_ENTITY_MAP[named] ?? match;
      return match;
    }
  );
}

function extractXmlTag(xml: string, tagName: string): string {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = re.exec(xml);
  return m ? decodeXmlEntities(m[1] ?? "").trim() : "";
}

function extractXmlAttr(xml: string, tagName: string, attrName: string): string {
  const tagRe = new RegExp(`<${tagName}\\b([^>]*)>`, "i");
  const tagMatch = tagRe.exec(xml);
  if (!tagMatch) return "";
  const attrRe = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const attrMatch = attrRe.exec(tagMatch[1] ?? "");
  return attrMatch ? decodeXmlEntities(attrMatch[1] ?? attrMatch[2] ?? "").trim() : "";
}

type AppMsgSummarizer = (xmlBody: string, title: string, des: string) => string;

function summarizeFinderFeedXml(xmlBody: string): string {
  const finderSection = /<finderFeed\b[\s\S]*?<\/finderFeed>/i.exec(xmlBody)?.[0] ?? xmlBody;
  const nick = extractXmlTag(finderSection, "nickname");
  const desc = extractXmlTag(finderSection, "desc");
  if (desc) {
    return nick ? `[视频号] ${nick}：${desc}` : `[视频号] ${desc}`;
  }
  return nick ? `[视频号] ${nick}` : "[视频号]";
}

function summarizeGroupAnnouncementXml(xmlBody: string): string {
  const annRaw = extractXmlTag(xmlBody, "announcement");
  const dataDesc = extractXmlTag(annRaw || xmlBody, "datadesc").replace(/\s+/g, " ").trim();
  return dataDesc ? `[群公告] ${dataDesc}` : "[群公告]";
}

const withTagLabel = (label: string): AppMsgSummarizer => (_xml, title) =>
  title ? `[${label}] ${title}` : `[${label}]`;

const APP_MSG_SUMMARIZERS: Record<string, AppMsgSummarizer> = {
  "4": withTagLabel("链接"),
  "5": withTagLabel("链接"),
  "6": withTagLabel("文件"),
  "8": () => "[动画表情]",
  "19": withTagLabel("聊天记录"),
  "33": withTagLabel("小程序"),
  "36": withTagLabel("小程序"),
  "51": (xml) => summarizeFinderFeedXml(xml),
  "53": (_xml, title, des) => title || des || "[引用消息]",
  "57": (_xml, title, des) => title || des || "[引用消息]",
  "87": (xml) => summarizeGroupAnnouncementXml(xml),
  "2000": withTagLabel("微信转账"),
  "2001": withTagLabel("微信红包"),
};

function summarizeAppMsgXml(xmlBody: string): string {
  const appType = extractXmlTag(xmlBody, "type");
  const title = extractXmlTag(xmlBody, "title");
  const des = extractXmlTag(xmlBody, "des");
  const summarizer = APP_MSG_SUMMARIZERS[appType];
  if (summarizer) {
    return summarizer(xmlBody, title, des);
  }
  return title || des || "[消息]";
}

/**
 * 将引用消息或富媒体消息中残留的微信原始 XML（如 <msg><img .../></msg>、<appmsg>...</appmsg>）
 * 规范化为人类可读文本，同时保留必要的前置引用发送者标识并去除冗余 wxid_ 前缀。
 */
export function formatWechatXmlSummary(rawContent: string, quoteSender?: string): string {
  if (!rawContent) return rawContent;
  const trimmed = rawContent.trim();
  const xmlStart = trimmed.search(/<\?xml\b|<msg\b/i);
  if (xmlStart === -1) return rawContent;

  const rawPrefix = trimmed.slice(0, xmlStart).trim();
  const xmlBody = trimmed.slice(xmlStart);
  if (!/<msg\b/i.test(xmlBody)) return rawContent;

  let speakerPrefix = "";
  if (rawPrefix && !/[<>]/.test(rawPrefix) && /[:：]$/.test(rawPrefix)) {
    const speakerName = rawPrefix.slice(0, -1).trim();
    const senderNorm = (quoteSender ?? "").trim();
    if (speakerName && !/^wxid_[a-zA-Z0-9_-]+$/i.test(speakerName) && speakerName !== senderNorm) {
      speakerPrefix = `${speakerName}: `;
    }
  }

  let summary = "";
  if (/<appmsg\b/i.test(xmlBody)) {
    summary = summarizeAppMsgXml(xmlBody);
  } else if (/<img\b/i.test(xmlBody)) {
    summary = "[图片]";
  } else if (/<videomsg\b/i.test(xmlBody)) {
    summary = "[视频]";
  } else if (/<voicemsg\b/i.test(xmlBody)) {
    summary = "[语音]";
  } else if (/<emoji\b/i.test(xmlBody)) {
    summary = "[动画表情]";
  } else if (/<location\b/i.test(xmlBody)) {
    const label =
      extractXmlAttr(xmlBody, "location", "poiname") ||
      extractXmlAttr(xmlBody, "location", "label");
    summary = label ? `[位置] ${label}` : "[位置]";
  } else {
    summary = extractXmlTag(xmlBody, "title") || "[消息]";
  }

  return `${speakerPrefix}${summary}`;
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

/**
 * 为缺失 `new_msgid` 的消息生成跨库/跨重建稳定的确定性回退主键（`h_<20位hex>`）。
 */
export function computeDeterministicFallbackMsgId(params: {
  sessWxid: string;
  speak: string;
  createTime: number;
  msgType: number;
  content: string;
}): string {
  const hex = crypto
    .createHash("sha256")
    .update(
      `${params.sessWxid}\0${params.speak}\0${params.createTime}\0${params.msgType}\0${params.content}`
    )
    .digest("hex")
    .slice(0, 20);
  return `h_${hex}`;
}

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
export const MAX_PASSWORD_INPUT_LENGTH = 256;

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

export function verifyPasswordHash(plain: string, stored: string): boolean {
  if (plain.length > MAX_PASSWORD_INPUT_LENGTH) {
    return false;
  }
  if (stored.startsWith("scrypt2$")) {
    const parts = stored.split("$");
    if (parts.length !== 6) return false;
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
      return false;
    }
    const expected = Buffer.from(hexHash, "hex");
    if (expected.length === 0) return false;
    try {
      const actual = crypto.scryptSync(plain, salt, expected.length, {
        N,
        r,
        p,
        maxmem: SCRYPT_MAXMEM,
      });
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
  if (!stored.startsWith("scrypt$")) {
    return false;
  }
  const parts = stored.split("$");
  if (parts.length !== 3) return false;
  const [, salt = "", hexHash = ""] = parts;
  if (!salt || !hexHash || hexHash.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hexHash)) {
    return false;
  }
  const expected = Buffer.from(hexHash, "hex");
  if (expected.length === 0) return false;
  try {
    const actual = crypto.scryptSync(plain, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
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
