import type { ContactCategoryKey, LetterGroup } from "@/lib/contactIndex";
import type { ChatMessage, ChatSession, ContactItem } from "@/types/amicite";

export type SessionTypeFilter = "all" | "dm" | "group" | "official" | "starred";
export type SessionSortOrder = "recent" | "count" | "name";
export type InspectorTab = "overview" | "members" | "media" | "dates";
export type InspectorMediaCategory =
  | "all"
  | "image"
  | "video"
  | "file"
  | "voice"
  | "link"
  | "location";

export const INSPECTOR_MEDIA_CATEGORIES: ReadonlyArray<{
  id: InspectorMediaCategory;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "image", label: "图片" },
  { id: "video", label: "视频" },
  { id: "file", label: "文件" },
  { id: "voice", label: "语音" },
  { id: "link", label: "链接" },
  { id: "location", label: "位置" },
];

export type DeleteConfirmTarget =
  | { kind: "message"; message: ChatMessage }
  | { kind: "session"; session: ChatSession };

export interface ContactCategorySection {
  key: ContactCategoryKey;
  label: string;
  unit: string;
  letterGroups: Array<LetterGroup<ContactItem>>;
  total: number;
}

export const MSG_PAGE_SIZE = 50;

export const MSG_CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "text", label: "文本" },
  { id: "image", label: "图片" },
  { id: "video", label: "视频" },
  { id: "voice", label: "语音" },
  { id: "file", label: "文件" },
  { id: "link", label: "链接" },
  { id: "location", label: "位置" },
  { id: "starred", label: "收藏" },
] as const;
