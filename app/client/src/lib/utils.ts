import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { MSG_TYPE } from "@shared/constants";
import {
  isDefinitePersonalWxid,
  isGroupSession,
  isGroupWxid,
  isOfficialAccountSession as isOfficialSession,
  isWecomContact,
  isWecomWxid,
} from "@shared/wxidClassifier";

export {
  isDefinitePersonalWxid,
  isGroupSession,
  isGroupWxid,
  isOfficialSession,
  isWecomContact,
  isWecomWxid,
};

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * 判断可滚动容器是否已接近底部，用于全站长列表/长检索动态下拉加载。
 */
export function isScrollNearBottom(el: HTMLElement, thresholdPx = 120): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= thresholdPx;
}

export function getMessageSenderName(m: {
  speak_display?: string;
  speak_remark?: string;
  speak_name?: string;
  speak?: string;
}): string {
  const named = m.speak_display || m.speak_remark || m.speak_name;
  if (named) return named;
  const rawSpeak = (m.speak ?? "").trim();
  if (!rawSpeak) return "未知";
  if (/^[0-9a-f]{24,}$/i.test(rawSpeak)) {
    return `群成员 (${rawSpeak.slice(-4)})`;
  }
  return rawSpeak;
}

export function getMessageTypeLabel(m: {
  msg_type: number;
  sub_type?: string;
  content?: string;
  link_url?: string;
  link_source?: string;
  link_title?: string;
}): string {
  if (m.msg_type === MSG_TYPE.TEXT) return "文本消息";
  if (m.msg_type === MSG_TYPE.IMAGE) return "图片消息";
  if (m.msg_type === MSG_TYPE.VOICE) return "语音消息";
  if (m.msg_type === MSG_TYPE.CARD) return "个人名片";
  if (m.msg_type === MSG_TYPE.VIDEO) return "视频消息";
  if (m.msg_type === MSG_TYPE.EMOJI) return "动画表情";
  if (m.msg_type === MSG_TYPE.LOCATION) return "位置消息";
  if (m.msg_type === MSG_TYPE.SYSTEM || m.msg_type === MSG_TYPE.RECALL_SYS) return "系统消息";
  if (m.msg_type === MSG_TYPE.APP) {
    if (m.sub_type === "file") return "文件附件";
    if (m.sub_type === "link") {
      if (!m.link_url && (m.content ?? "").startsWith("#接龙")) return "群接龙";
      if (m.link_source === "微信视频号") return "微信视频号";
      if (m.link_source === "聊天记录" || (!m.link_url && m.link_title?.endsWith("的聊天记录"))) {
        return "聊天记录";
      }
      return "链接 / 文章";
    }
    if (m.sub_type === "miniprogram") return "小程序卡片";
    if (m.sub_type === "quote") return "引用回复";
    if (m.sub_type === "transfer") return "微信转账";
    if (m.sub_type === "redpacket") return "微信红包";
    return "富文本卡片";
  }
  return `消息类型 #${m.msg_type}`;
}

export function getSessionDisplayName(s: {
  remark?: string;
  nickname?: string;
  wxid: string;
}): string {
  return s.remark || s.nickname || s.wxid;
}

export type SessionCategoryFilter = "all" | "dm" | "group" | "official" | "starred";

export function filterChatSessions<
  T extends {
    wxid: string;
    nickname?: string;
    remark?: string;
    alias?: string;
    contact_type?: number;
    isgroup?: boolean;
    starred_count?: number;
    display_content?: string;
  },
>(
  sessions: T[],
  category: SessionCategoryFilter,
  query: string,
  opts: { matchDisplayContent?: boolean } = {}
): T[] {
  const kw = query.trim().toLowerCase();
  return sessions.filter((s) => {
    const isGroup = isGroupSession(s);
    const official = isOfficialSession(s);
    if (category === "all" && official) return false;
    if (category === "dm" && (isGroup || official)) return false;
    if (category === "group" && !isGroup) return false;
    if (category === "official" && !official) return false;
    if (category === "starred" && (s.starred_count ?? 0) <= 0) return false;
    if (!kw) return true;
    return (
      (s.remark ?? "").toLowerCase().includes(kw) ||
      (s.nickname ?? "").toLowerCase().includes(kw) ||
      s.wxid.toLowerCase().includes(kw) ||
      Boolean(opts.matchDisplayContent && (s.display_content ?? "").toLowerCase().includes(kw))
    );
  });
}

export function mergeUniqueByKey<T>(prev: T[], next: T[], getKey: (item: T) => string): T[] {
  const seen = new Set(prev.map(getKey));
  const merged = [...prev];
  for (const item of next) {
    const key = getKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

export function getErrorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}
