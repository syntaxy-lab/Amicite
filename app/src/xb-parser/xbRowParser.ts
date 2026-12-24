import type { DatabaseSync } from "node:sqlite";
import type { StoredMessage } from "../domain/entities.js";
import {
  computeDeterministicFallbackMsgId,
  formatWechatXmlSummary,
} from "../domain/messagePrimitives.js";
import { MSG_TYPE } from "../shared/constants.js";
import {
  DEFAULT_XB_XOR_KEY,
  decodeWxBackupHex,
  detectXbXorKey,
  normalizeWxBackupMediaUrl,
  normalizeWxBackupTimestamp,
  toSafeNumber,
  type WxBackupFriendRecord,
  type WxBackupGroupMemberRecord,
  type WxBackupRawChatRow,
} from "./xbTypes.js";

interface ParsedWxBackupJson {
  thumb?: string;
  thumb_path?: string;
  thumb_url?: string;
  image?: string;
  img?: string;
  src?: string;
  big_image?: string;
  hd_image?: string;
  mid_image?: string;
  video?: string;
  video_path?: string;
  voice?: string;
  voice_src?: string;
  voice_path?: string;
  audio?: string;
  audio_path?: string;
  media_url?: string;
  voice_text?: string;
  trans_text?: string;
  url?: string;
  cdnurl?: string;
  path?: string;
  file_path?: string;
  file_src?: string;
  file_size?: number;
  dur?: number;
  location?: {
    x?: string | number;
    y?: string | number;
    label?: string;
    poiname?: string;
  };
  bigheadimgurl?: string;
  smallheadimgurl?: string;
  nickname?: string;
  username?: string;
  appmsg?: {
    type?: string | number;
    title?: string;
    des?: string;
    url?: string;
    thumburl?: string;
    sourcedisplayname?: string;
    Appattach?: {
      path?: string;
      fileext?: string;
      totallen?: string | number;
      cdnthumburl?: string;
    };
    refermsg?: {
      displayname?: string;
      fromusr?: string;
      chatusr?: string;
      content?: string;
      type?: string | number;
    };
    wcpayinfo?: {
      feedesc?: string;
      pay_memo?: string;
      paysubtype?: string | number;
    };
    finder_feed?: {
      nickname?: string;
      desc?: string;
      media_list?: {
        media?: {
          thumb_url?: string;
          cover_url?: string;
          url?: string;
        };
      };
    };
  };
  appinfo?: {
    Appname?: string;
  };
}

function tryParseJson<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}

function parseMediaList(raw: string | undefined): string[] {
  if (!raw || !raw.trim().startsWith("[")) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr)
      ? arr.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
  } catch {
    return [];
  }
}

function extractXmlTagSimple(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(xml);
  if (!m) return "";
  return (m[1] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

function extractXmlAttrSimple(xml: string, tag: string, attr: string): string {
  const tagRe = new RegExp(`<${tag}\\b([^>]*)>`, "i");
  const tagMatch = tagRe.exec(xml);
  if (!tagMatch) return "";
  const attrRe = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const attrMatch = attrRe.exec(tagMatch[1] ?? "");
  return (attrMatch?.[1] ?? attrMatch?.[2] ?? "").trim();
}

function formatTransferStatus(paysubtype: string | number | undefined): string | undefined {
  const s = String(paysubtype ?? "").trim();
  if (s === "1") return "发起转账";
  if (s === "3") return "已收款";
  if (s === "4") return "已退还";
  if (s === "8") return "收到转账";
  return undefined;
}

const EMOJI_MD5_ATTR_RE = /\bmd5\s*=\s*"([0-9a-f]{32})"/i;
const EMOJI_CDN_ATTR_RE = /\bcdnurl\s*=\s*"([^"]+)"/i;

export function extractWxBackupEmojiInfo(
  decodedContent: string,
  decodedXml: string,
  accountWxid?: string
): { md5?: string; cdnUrl?: string } {
  const combined = decodedXml || decodedContent || "";
  const md5Match = EMOJI_MD5_ATTR_RE.exec(combined) || EMOJI_MD5_ATTR_RE.exec(decodedContent || "");
  const md5 = md5Match?.[1]?.toLowerCase();

  const trimmedContent = (decodedContent || "").trim();
  const json = tryParseJson<ParsedWxBackupJson>(decodedContent);
  const rawCdn =
    normalizeWxBackupMediaUrl(
      json?.cdnurl || json?.url || json?.image || json?.thumb || json?.file_src || json?.file_path,
      accountWxid
    ) ||
    (/^https?:\/\//i.test(trimmedContent) ? trimmedContent : "") ||
    extractXmlTagSimple(decodedContent, "cdnurl") ||
    extractXmlTagSimple(decodedXml, "cdnurl") ||
    (EMOJI_CDN_ATTR_RE.exec(decodedContent)?.[1] ?? "") ||
    (EMOJI_CDN_ATTR_RE.exec(decodedXml)?.[1] ?? "");

  const cdnUrl = rawCdn ? rawCdn.trim().replace(/&amp;/gi, "&") : undefined;
  return { md5, cdnUrl: cdnUrl || undefined };
}

export function buildXbEmojiMd5Map(
  xbDb: DatabaseSync,
  accountWxid?: string,
  xorKey?: number
): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const effectiveXorKey = xorKey ?? detectXbXorKey(xbDb);
    const rows = xbDb
      .prepare("SELECT content, xml FROM wx_chat WHERE msg_type = 47")
      .all() as Array<{ content?: string; xml?: string }>;
    for (const r of rows) {
      const decContent = decodeWxBackupHex(r.content, effectiveXorKey);
      const decXml = decodeWxBackupHex(r.xml, effectiveXorKey);
      const { md5, cdnUrl } = extractWxBackupEmojiInfo(decContent, decXml, accountWxid);
      if (md5 && cdnUrl && !map.has(md5)) {
        map.set(md5, cdnUrl);
      }
    }
  } catch {
    // ignore missing/malformed table in minimal test fixtures
  }
  return map;
}

/**
 * 将微备份 `wx_chat` 单行记录转换并规范化为兰言 `StoredMessage`。
 */
export function parseWxBackupChatRow(
  row: WxBackupRawChatRow,
  accountWxid: string,
  friendsMap: Map<string, WxBackupFriendRecord>,
  groupMembersMap: Map<string, Map<string, WxBackupGroupMemberRecord>>,
  sourceSelfWxid?: string,
  emojiMd5CdnMap?: Map<string, string>,
  xorKey = DEFAULT_XB_XOR_KEY
): StoredMessage {
  const sessWxid = (row.session || "").trim();
  const rawSpeak = (row.speak || "").trim();
  const mappedSpeak =
    sourceSelfWxid && rawSpeak === sourceSelfWxid ? accountWxid : rawSpeak;
  const msgType = toSafeNumber(row.msg_type);
  const appType = toSafeNumber(row.type);
  const isSystem = msgType === MSG_TYPE.SYSTEM || msgType === MSG_TYPE.RECALL_SYS;
  const speak = isSystem
    ? mappedSpeak === sessWxid
      ? "system"
      : mappedSpeak || "system"
    : mappedSpeak;

  const friend = rawSpeak ? friendsMap.get(rawSpeak) : undefined;
  const gm = sessWxid && rawSpeak ? groupMembersMap.get(sessWxid)?.get(rawSpeak) : undefined;
  const speakName =
    (gm?.nickname || "").trim() ||
    (friend?.nickname || "").trim() ||
    (mappedSpeak === accountWxid
      ? friendsMap.get(sourceSelfWxid || accountWxid)?.nickname ||
        friendsMap.get(accountWxid)?.nickname ||
        ""
      : "") ||
    "";
  const speakDisplay = (gm?.displayName || "").trim() || undefined;
  const speakRemark = (friend?.remark || "").trim() || undefined;
  const rawHead =
    (gm?.smallHeadImgUrl || "").trim() ||
    (friend?.small_head || "").trim() ||
    "";
  const mediaFallbackAccount = sourceSelfWxid || accountWxid;
  const speakHead =
    normalizeWxBackupMediaUrl(rawHead, mediaFallbackAccount) || rawHead || undefined;

  const decodedContent = decodeWxBackupHex(row.content, xorKey);
  const decodedXml = decodeWxBackupHex(row.xml, xorKey);
  const json = tryParseJson<ParsedWxBackupJson>(decodedContent);
  const mediaList = parseMediaList(row.mutable_media_id_list);
  const createTime = normalizeWxBackupTimestamp(row.create_time);
  const rawNewMsgId =
    row.new_msgid !== undefined && row.new_msgid !== null ? String(row.new_msgid).trim() : "";
  const hasValidNewMsgId = Boolean(rawNewMsgId && rawNewMsgId !== "0");

  const base: StoredMessage = {
    id: hasValidNewMsgId ? rawNewMsgId : "",
    msg_type: msgType === MSG_TYPE.RECALL_SYS ? MSG_TYPE.SYSTEM : msgType || 1,
    create_time: createTime,
    speak,
    speak_name: speakName,
    ...(hasValidNewMsgId ? { new_msg_ids: rawNewMsgId } : {}),
    ...(speakDisplay ? { speak_display: speakDisplay } : {}),
    ...(speakRemark ? { speak_remark: speakRemark } : {}),
    ...(speakHead ? { speak_head: speakHead } : {}),
    content: "",
  };

  const finalizeMessage = (): StoredMessage => {
    if (msgType === MSG_TYPE.TEXT) {
      base.content = decodedContent;
      return base;
    }

    if (msgType === MSG_TYPE.SYSTEM || msgType === MSG_TYPE.RECALL_SYS) {
      base.msg_type = MSG_TYPE.SYSTEM;
      const rawText = decodedContent.trim();
      if (rawText.startsWith("<")) {
        base.content = formatWechatXmlSummary(rawText);
      } else if (rawText === "拍一拍" && decodedXml) {
        const template = extractXmlTagSimple(decodedXml, "template");
        base.content = template ? template.replace(/\$\{[^}]+\}/g, "").trim() || "拍了拍" : "拍一拍";
      } else {
        base.content = rawText || "[系统消息]";
      }
      return base;
    }

    if (msgType === MSG_TYPE.IMAGE) {
      const imgUrl = normalizeWxBackupMediaUrl(
        json?.image ||
          json?.img ||
          json?.hd_image ||
          json?.big_image ||
          json?.mid_image ||
          json?.src ||
          json?.file_path ||
          json?.file_src ||
          json?.path,
        mediaFallbackAccount
      );
      const thumbUrl = normalizeWxBackupMediaUrl(
        json?.thumb || json?.thumb_path || json?.thumb_url,
        mediaFallbackAccount
      );
      base.content = "[图片]";
      if (imgUrl || thumbUrl) base.media_url = imgUrl || thumbUrl;
      if (thumbUrl) base.thumb_url = thumbUrl;
      return base;
    }

    if (msgType === MSG_TYPE.VOICE) {
      const xmlDurMs = Number(
        extractXmlAttrSimple(decodedXml, "voicemsg", "voicelength") ||
          extractXmlAttrSimple(decodedContent, "voicemsg", "voicelength") ||
          0
      );
      const durMs = (Number(json?.dur ?? 0) || 0) || (Number.isFinite(xmlDurMs) ? xmlDurMs : 0);
      const durSec = durMs > 0 ? Math.max(1, Math.round(durMs / 1000)) : 1;
      const rawVoicePath =
        json?.file_src ||
        json?.file_path ||
        json?.voice_src ||
        json?.voice_path ||
        json?.audio_path ||
        json?.voice ||
        json?.audio ||
        json?.media_url ||
        json?.src ||
        json?.path ||
        json?.url ||
        mediaList.find(
          (item) => /\.(?:aud|silk|amr|mp3|wav|m4a|ogg|aac)$/i.test(item) && /[\\/]/.test(item)
        );
      const voiceUrl = normalizeWxBackupMediaUrl(rawVoicePath, mediaFallbackAccount);
      const voiceText = (json?.voice_text || json?.trans_text || "").trim();
      base.content = "[语音]";
      base.duration = durSec;
      if (voiceText) base.voice_text = voiceText;
      if (voiceUrl) {
        base.voice_src = voiceUrl;
        base.media_url = voiceUrl;
      }
      return base;
    }

    if (msgType === MSG_TYPE.VIDEO) {
      const videoUrl = normalizeWxBackupMediaUrl(
        json?.video || json?.video_path || json?.file_src || json?.file_path || json?.src,
        mediaFallbackAccount
      );
      const thumbUrl = normalizeWxBackupMediaUrl(
        json?.thumb || json?.thumb_path || json?.thumb_url,
        mediaFallbackAccount
      );
      base.content = "[视频]";
      if (videoUrl) base.media_url = videoUrl;
      else if (mediaList.find((m) => m.endsWith(".mp4"))) {
        const mp4Name = mediaList.find((m) => m.endsWith(".mp4"))!;
        if (thumbUrl && thumbUrl.includes("/")) {
          base.media_url = `${thumbUrl.slice(0, thumbUrl.lastIndexOf("/") + 1)}${mp4Name}`;
        }
      }
      if (thumbUrl) base.thumb_url = thumbUrl;
      return base;
    }

    if (msgType === MSG_TYPE.EMOJI) {
      base.content = "[动画表情]";
      const emojiInfo = extractWxBackupEmojiInfo(decodedContent, decodedXml, mediaFallbackAccount);
      const emojiMedia =
        emojiInfo.cdnUrl || (emojiInfo.md5 ? emojiMd5CdnMap?.get(emojiInfo.md5) : undefined) || "";
      if (emojiMedia) {
        base.media_url = emojiMedia;
      }
      return base;
    }

    if (msgType === MSG_TYPE.LOCATION) {
      const loc = json?.location;
      const label = (loc?.poiname || loc?.label || "").trim();
      const addr = (loc?.label || "").trim();
      const lat = loc?.x !== undefined ? Number(loc.x) : undefined;
      const lng = loc?.y !== undefined ? Number(loc.y) : undefined;
      base.content = label ? `[位置] ${label}` : "[位置]";
      if (label) base.location_label = label;
      if (addr && addr !== label) base.location_address = addr;
      if (lat !== undefined && Number.isFinite(lat)) base.location_lat = lat;
      if (lng !== undefined && Number.isFinite(lng)) base.location_lng = lng;
      return base;
    }

    if (msgType === 42) {
      const cardNick = (json?.nickname || "").trim();
      base.content = cardNick ? `[名片] ${cardNick}` : "[个人名片]";
      const headUrl =
        normalizeWxBackupMediaUrl(json?.smallheadimgurl, mediaFallbackAccount) ||
        (json?.smallheadimgurl || "").trim();
      if (headUrl) base.thumb_url = headUrl;
      return base;
    }

    if (msgType === 50) {
      base.content = "[音视频通话]";
      return base;
    }

    if (msgType === MSG_TYPE.APP) {
      const appmsg = json?.appmsg;
      const subCode = Number(appType || appmsg?.type || 0) || 0;
      const title = (appmsg?.title || "").trim();
      const des = (appmsg?.des || "").trim();
      const linkUrl = (appmsg?.url || "").trim();
      const source = (appmsg?.sourcedisplayname || json?.appinfo?.Appname || "").trim();

      if (subCode === 6) {
        const filePath = normalizeWxBackupMediaUrl(
          json?.file_path || appmsg?.Appattach?.path || json?.file_src || json?.path,
          mediaFallbackAccount
        );
        const rawSize = Number(json?.file_size || appmsg?.Appattach?.totallen || 0) || 0;
        const extFromName = title.includes(".") ? title.split(".").pop()?.toLowerCase() || "" : "";
        const fileExt = (appmsg?.Appattach?.fileext || extFromName || "").trim();
        base.sub_type = "file";
        base.file_name = title || "未命名文件";
        if (rawSize > 0) base.file_size = rawSize;
        if (fileExt) base.file_ext = fileExt;
        if (filePath) base.media_url = filePath;
        base.content = `[文件] ${base.file_name}`;
        return base;
      }

      if (subCode === 57) {
        base.sub_type = "quote";
        base.content = title || des || "[引用消息]";
        const ref = appmsg?.refermsg;
        if (ref) {
          const refSenderWxid = (ref.chatusr || ref.fromusr || "").trim();
          const refFriend = refSenderWxid ? friendsMap.get(refSenderWxid) : undefined;
          const refSender =
            (ref.displayname || "").trim() ||
            refFriend?.remark ||
            refFriend?.nickname ||
            refSenderWxid ||
            undefined;
          if (refSender) base.quote_sender = refSender;
          const rawRefContent = (ref.content || "").trim();
          base.quote_content = rawRefContent
            ? formatWechatXmlSummary(rawRefContent, refSender)
            : "[消息]";
        }
        return base;
      }

      if (subCode === 53) {
        base.content = title || des || "[接龙]";
        return base;
      }

      if (subCode === 5 || subCode === 4) {
        base.sub_type = "link";
        base.link_title = title || "链接消息";
        if (des) base.link_desc = des;
        if (linkUrl) base.link_url = linkUrl;
        if (source) base.link_source = source;
        const thumb = normalizeWxBackupMediaUrl(
          json?.thumb ||
            json?.thumb_path ||
            json?.thumb_url ||
            appmsg?.thumburl ||
            appmsg?.Appattach?.cdnthumburl,
          mediaFallbackAccount
        );
        if (thumb) base.thumb_url = thumb;
        base.content = `[链接] ${base.link_title}`;
        return base;
      }

      if (subCode === 33 || subCode === 36) {
        base.sub_type = "miniprogram";
        base.link_title = title || des || "小程序";
        if (des && des !== base.link_title) base.link_desc = des;
        if (linkUrl) base.link_url = linkUrl;
        if (source) base.link_source = source;
        const thumb = normalizeWxBackupMediaUrl(
          json?.thumb ||
            json?.thumb_path ||
            json?.thumb_url ||
            appmsg?.thumburl ||
            appmsg?.Appattach?.cdnthumburl,
          mediaFallbackAccount
        );
        if (thumb) base.thumb_url = thumb;
        base.content = `[小程序] ${base.link_title}`;
        return base;
      }

      if (subCode === 2000) {
        base.sub_type = "transfer";
        const fee = (appmsg?.wcpayinfo?.feedesc || "").trim();
        const statusText = formatTransferStatus(appmsg?.wcpayinfo?.paysubtype);
        if (fee) base.amount = fee;
        if (statusText) base.transfer_status = statusText;
        base.content = fee ? `[微信转账] ${fee}` : `[微信转账] ${des || title}`.trim();
        return base;
      }

      if (subCode === 2001) {
        base.sub_type = "redpacket";
        const memo = (appmsg?.wcpayinfo?.pay_memo || des || title || "恭喜发财，大吉大利").trim();
        base.content = `[微信红包] ${memo}`;
        return base;
      }

      if (subCode === 19) {
        base.sub_type = "link";
        base.link_title = title || "聊天记录";
        if (des) base.link_desc = des;
        base.content = `[聊天记录] ${base.link_title}`;
        return base;
      }

      if (subCode === 51 && appmsg?.finder_feed) {
        const nick = (appmsg.finder_feed.nickname || "").trim();
        const desc = (appmsg.finder_feed.desc || "").trim();
        base.sub_type = "link";
        base.link_title = nick ? `视频号：${nick}` : "视频号动态";
        if (desc) base.link_desc = desc;
        base.content = desc
          ? nick
            ? `[视频号] ${nick}：${desc}`
            : `[视频号] ${desc}`
          : nick
          ? `[视频号] ${nick}`
          : "[视频号]";
        return base;
      }

      if (subCode === 87) {
        base.content = title || des || "[群公告]";
        return base;
      }

      base.content = title || des || (decodedXml ? formatWechatXmlSummary(decodedXml) : "[卡片消息]");
      return base;
    }

    base.content = decodedContent || (decodedXml ? formatWechatXmlSummary(decodedXml) : "[消息]");
    return base;
  };

  const result = finalizeMessage();
  if (!hasValidNewMsgId) {
    result.id = computeDeterministicFallbackMsgId({
      sessWxid,
      speak,
      createTime,
      msgType: result.msg_type,
      content: result.content,
    });
  }
  return result;
}
