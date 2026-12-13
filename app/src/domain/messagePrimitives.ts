import crypto from "node:crypto";
import { BJT_OFFSET_SECONDS, MSG_TYPE } from "../shared/constants.js";
import type { MediaCategory, StoredMessage } from "./entities.js";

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

export function classifyMessageCategory(
  m: Pick<StoredMessage, "msg_type" | "sub_type">
): MediaCategory {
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
