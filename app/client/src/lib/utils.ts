import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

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

export function isGroupSession(s: {
  wxid?: string;
  alias?: string;
  isgroup?: boolean;
  contact_type?: number;
}): boolean {
  if (isGroupWxid(s.wxid)) return true;
  if (isDefinitePersonalWxid(s.wxid) || isWecomWxid(s.alias)) return false;
  return Boolean(s.isgroup);
}

/**
 * 判断会话是否属于公众号/服务号/内置系统服务号（如 contact_type 3/20、gh_ 前缀或 mphelper 等），
 * 用于与个人好友单聊、群聊 cleanly 分栏展示。
 */
export function isOfficialSession(s: {
  wxid?: string;
  alias?: string;
  contact_type?: number;
  isgroup?: boolean;
}): boolean {
  if (isGroupSession(s)) return false;
  if (s.contact_type === 3 || s.contact_type === 20) return true;
  const wxid = (s.wxid ?? "").trim().toLowerCase();
  if (wxid.startsWith("gh_") || (wxid.length > 0 && OFFICIAL_SERVICE_ALIASES.has(wxid))) {
    return true;
  }
  const alias = (s.alias ?? "").trim().toLowerCase();
  return alias.length > 0 && OFFICIAL_SERVICE_ALIASES.has(alias);
}

/**
 * 判断联系人/会话是否属于企业微信联系人。
 */
export function isWecomContact(c: {
  wxid?: string;
  alias?: string;
  contact_type?: number;
  company?: string;
  isgroup?: boolean;
}): boolean {
  if (isGroupSession(c)) return false;
  if (c.contact_type === 4) return true;
  if (isWecomWxid(c.wxid) || isWecomWxid(c.alias)) return true;
  return Boolean((c.company ?? "").trim());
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

export function stripThirdPartyCgiPrefix(rawUrl?: string): string {
  return String(rawUrl || "").replace(/^\/cgi\/ThirdParty\/[^/]+\/index\.cgi(?=\/)/i, "");
}

export interface NormalizedDialogSession {
  id: string;
  title: string;
  head: string;
  isGroup: boolean;
  messageCount: number;
  sizeBytes: number;
}

export function normalizeDialogSession(
  item: {
    talker?: string;
    wxid?: string;
    user?: string;
    session?: string;
    remark?: string;
    nick_name?: string;
    nickname?: string;
    name?: string;
    small_head?: string;
    head?: string;
    isgroup?: boolean;
    total?: number;
    count?: number;
    total_size?: number;
    size_bytes?: number;
    estimated_size?: number;
    size?: number;
  },
  idx: number
): NormalizedDialogSession {
  const id = String(
    item.talker || item.wxid || item.session || item.user || `session_${idx}`
  );
  const rawNick =
    item.remark || item.nick_name || item.nickname || item.name || "";
  const isGroup = isGroupSession({ wxid: id, isgroup: item.isgroup });
  const title =
    rawNick ||
    (isGroup && isGroupWxid(id)
      ? id.toLowerCase().endsWith("@im.chatroom")
        ? `企微群聊 (${id.replace(/@im\.chatroom$/i, "")})`
        : `微信群聊 (${id.replace(/@chatroom$/i, "")})`
      : id);
  return {
    id,
    title,
    head: stripThirdPartyCgiPrefix(item.small_head || item.head),
    isGroup,
    messageCount: Number(item.total ?? item.count ?? 0) || 0,
    sizeBytes:
      Number(
        item.total_size ?? item.size_bytes ?? item.estimated_size ?? item.size ?? 0
      ) || 0,
  };
}
