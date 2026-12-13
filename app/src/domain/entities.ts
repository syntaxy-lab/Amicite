export class OldPasswordError extends Error {
  constructor() {
    super("pwd set 旧密码失败");
    this.name = "OldPasswordError";
  }
}

export interface User {
  wxid: string;
  nickname: string;
  alias?: string;
  head: string;
  status: number;
  created_at: string;
}

export interface StoredGroupMember {
  wxid: string;
  nickname: string;
  display_name?: string;
  head?: string;
  role?: "owner" | "admin" | "member";
}

export interface StoredSession {
  wxid: string;
  nickname: string;
  remark?: string;
  small_head?: string;
  alias?: string;
  contact_type: number; // 1=联系人, 2=群聊, 3=公众号, 4=企微, 10=已退群, 20=公众号(历史导入)
  isgroup: boolean;
  isquit?: boolean;
  gender?: number; // 1=男, 2=女, 0=未知
  region?: string;
  signature?: string;
  company?: string;
  pinned?: boolean;
  members?: StoredGroupMember[];
}

export interface UpsertSessionInput extends StoredSession {
  gateway_total?: number;
  gateway_size_bytes?: number;
  gateway_last_time?: number;
  gateway_first_time?: number;
  gateway_display_content?: string;
  gateway_last_msg_type?: number;
  gateway_member_count?: number;
}

export interface StoredMessage {
  id: string;
  rowid?: number;
  msg_type: number; // 1=文本, 3=图片, 34=语音, 43=视频, 47=表情, 48=位置, 49=文件/链接/引用/转账, 10000=系统
  sub_type?: "file" | "link" | "quote" | "transfer" | "redpacket" | "miniprogram";
  create_time: number;
  speak: string;
  speak_name: string;
  speak_remark?: string;
  speak_display?: string;
  speak_head?: string;
  content: string;
  media_url?: string;
  thumb_url?: string;
  media_width?: number;
  media_height?: number;
  duration?: number;
  voice_text?: string;
  voice_src?: string;
  new_msg_ids?: string;
  file_name?: string;
  file_size?: number;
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
  starred?: boolean;
}

export interface BackupHistoryItem {
  id: string;
  time: number;
  mode: "full" | "incremental" | "selective";
  session_ids: string[];
  session_count: number;
  message_count: number;
  added_messages: number;
  size_bytes: number;
  media_types: string[];
  date_start?: string;
  date_end?: string;
  status: "completed" | "cancelled";
}

export type MediaCategory =
  | "text"
  | "image"
  | "video"
  | "voice"
  | "file"
  | "link"
  | "location"
  | "other";

export interface FileMessageMeta {
  id: string;
  sess_wxid: string;
  msg_type: number;
  sub_type: string;
  file_name: string;
  file_size: number;
  file_ext: string;
  media_url: string;
  thumb_url?: string;
  duration?: number;
  create_time: number;
}

export interface DbHealthInfo {
  engine: "sqlite-wal-fts5";
  meta_db_bytes: number;
  open_account_dbs: number;
  account_dbs: Array<{
    wxid: string;
    db_file: string;
    db_bytes: number;
    wal_bytes: number;
    messages: number;
    sessions: number;
  }>;
  media_cache_bytes: number;
}
