export interface ApiBaseResponse {
  code: number;
  msg: string;
  time?: number;
}

export type LoginQrState =
  | "init"
  | "qr_ready"
  | "scanned"
  | "captcha_required"
  | "confirming"
  | "lan_verify"
  | "confirmed"
  | "cancelled"
  | "expired"
  | "timeout"
  | "already_online"
  | "error";

export type AccountConnState = "online" | "offline" | "reauth_required";

export interface WxAccount {
  wxid: string;
  nickname: string;
  alias?: string;
  head: string;
  status: number;
  conn_state?: AccountConnState;
  conn_reason?: string;
  create_time?: number;
  have_chat?: boolean;
  have_pwd?: boolean;
  path_invalid?: boolean;
  last_time?: number;
  last_size?: number;
  backup_sessions_count?: number;
  backup_messages_count?: number;
  backup_status?: number;
  backup_stage?: string;
  remote_phase?: string;
  backup_msg?: string;
  backup_proc?: number;
  stage_fetch_proc?: number;
  stage_transfer_proc?: number;
  stage_parse_proc?: number;
  stage_sync_proc?: number;
  stage_index_proc?: number;
  speed_bps?: number;
  eta_ms?: number;
  restore_status?: number;
  restore_msg?: string;
  restore_proc?: number;
  restore_speed?: number;
  restore_remain_ms?: number;
}

export interface WxListResponse extends ApiBaseResponse {
  bridge_configured?: boolean;
  users: WxAccount[];
}

export interface WxLoginResponse extends ApiBaseResponse {
  session_id?: string;
  device_name?: string;
  state: LoginQrState;
  qr?: string;
  push_login?: boolean;
  expires_at?: number;
  next_refresh_at?: number;
  rate_limited?: boolean;
  retry_after_sec?: number;
  session_missing?: boolean;
  account_online?: boolean;
  bridge_configured?: boolean;
  account?: {
    wxid: string;
    nickname: string;
    alias?: string;
    head: string;
  };
}

export interface IncrementalBackupAnchor {
  latest_msg_time: number;
  last_backup_time: number;
  recommended_since_time: number;
  recommended_start_date?: string;
  archived_sessions: number;
  archived_messages: number;
  transfer_mode?: string;
  protocol_last_time?: number;
  protocol_has_checkpoint?: boolean;
}

export interface BackupHistoryRecord {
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

export interface SelectableBackupSession {
  wxid: string;
  nickname: string;
  remark?: string;
  small_head?: string;
  alias?: string;
  contact_type: number;
  isgroup: boolean;
  total: number;
  remote_total: number;
  raw_remote_total?: number;
  remote_last_time?: number;
  backed_up_last_time?: number;
  has_remote_updates?: boolean;
  unsynced_count?: number;
  size_bytes: number;
  estimated_size: number;
  last_time: number;
  display_content: string;
  already_backed_up: boolean;
  backed_up_count: number;
  pinned?: boolean;
}

export interface BackupProgressState {
  wxid: string;
  status: number;
  stage: string;
  remote_phase?: string;
  proc: number;
  stage_fetch_proc: number;
  stage_transfer_proc?: number;
  stage_parse_proc?: number;
  stage_sync_proc: number;
  stage_index_proc: number;
  msg: string;
  session_count: number;
  sessions_done: number;
  message_count: number;
  added_messages: number;
  size_bytes: number;
  speed_bps: number;
  eta_ms: number;
  updated_at: number;
}

export interface RestoreReadinessResponse extends ApiBaseResponse {
  bridge_configured: boolean;
  account_online: boolean;
  remote_data_ready?: boolean;
  remote_sessions_count?: number;
  local_sessions_count: number;
  local_messages_count: number;
  unavailable_reason?: string;
}

export interface RestoreStatusResponse extends ApiBaseResponse {
  restore_status: number;
  restore_msg: string;
  restore_proc: number;
  restore_speed: number;
  restore_remain_ms: number;
  sent_messages: number;
  total_messages: number;
  updated_at: number;
  bridge_configured?: boolean;
  account_online?: boolean;
  remote_data_ready?: boolean;
  remote_sessions_count?: number;
  local_sessions_count?: number;
  local_messages_count?: number;
  unavailable_reason?: string;
  total?: number;
  sessions?: ChatSession[];
}

export interface AppVersionResponse extends ApiBaseResponse {
  version: string;
}

export interface AppUpdateCheckResponse extends ApiBaseResponse {
  supported: boolean;
  update_method: "docker_socket" | "watchtower" | "bundle" | "none";
  unsupported_reason?: string;
  auth_required?: boolean;
  has_saved_auth?: boolean;
  current: {
    version: string;
    vcs_ref: string;
    build_date: string;
    image_ref: string;
    digest: string;
  };
  remote: {
    version?: string;
    digest: string;
    vcs_ref: string;
    build_date: string;
  } | null;
  has_update: boolean;
  checked_at: number;
  check_error?: string;
  resolved_registry?: string;
  registry_latency_ms?: number;
}

export type AppUpdatePhase =
  | "idle"
  | "pulling"
  | "recreating"
  | "restarting"
  | "done"
  | "error";

export interface AppUpdateStatusResponse extends ApiBaseResponse {
  phase: AppUpdatePhase;
  progress: number;
  message: string;
  error?: string;
  blocked?: boolean;
  started_at?: number;
  updated_at?: number;
}

export interface AppNotice {
  id: string;
  level: "warning" | "info";
  title: string;
  message: string;
}

export interface AppBootstrapResponse extends ApiBaseResponse {
  version: string;
  device: DeviceNameResponse;
  bridge_configured: boolean;
  notice?: AppNotice;
  users: WxAccount[];
}

export interface FolderListResponse extends ApiBaseResponse {
  path?: string;
  folds: Record<string, string | boolean>;
  roots?: string[];
  apps?: string[];
  disk?: Record<string, { free?: number; total?: number }>;
}

export interface StorageDetectedDir {
  path: string;
  encrypted_temp_bytes: number;
  encrypted_temp_files: number;
  aborted_unreferenced_bytes: number;
  aborted_unreferenced_files: number;
  total_bytes: number;
  has_unsynced_xb?: boolean;
}

export interface RedundantImportedDir {
  path: string;
  wxid: string;
  raw_wxid: string;
  kind: "imported_wxbackup" | "stale_default_media";
  logical_bytes: number;
  disk_freeable_bytes: number;
  file_count: number;
  has_xb: boolean;
  has_search_index: boolean;
  all_hardlinked: boolean;
}

export interface StorageTempCacheReport extends ApiBaseResponse {
  disk_free_bytes: number;
  disk_total_bytes: number;
  disk_low_space: boolean;
  active_upload?: boolean;
  has_unsynced_xb?: boolean;
  cleanable_unreferenced_bytes?: number;
  redundant_imported_bytes?: number;
  redundant_disk_freeable_bytes?: number;
  redundant_imported_dirs?: RedundantImportedDir[];
  encrypted_temp_bytes: number;
  encrypted_temp_files: number;
  aborted_unreferenced_bytes: number;
  aborted_unreferenced_files: number;
  update_staging_bytes: number;
  media_cache_bytes: number;
  reclaimable_bytes: number;
  scanned_roots: string[];
  detected_dirs?: StorageDetectedDir[];
  /** 首次全量扫描后台进行中，报告为占位，需稍后重拉 */
  scanning?: boolean;
}

export interface StorageTempCacheCleanupResponse extends StorageTempCacheReport {
  deleted_files: number;
  unlinked_bytes: number;
  actual_disk_freed_bytes: number;
  protocol_restarted: boolean;
  readonly_blocked: boolean;
  removed_redundant_dirs?: number;
  removed_redundant_logical_bytes?: number;
}

export interface BackupStatusResponse
  extends ApiBaseResponse,
    Partial<Omit<BackupProgressState, "msg">> {
  backup_status?: number;
  backup_msg?: string;
  backup_proc?: number;
  last_time?: number;
  last_size?: number;
  total?: number;
  transfer_mode?: string;
  incremental_anchor?: IncrementalBackupAnchor;
  sessions?: SelectableBackupSession[];
  history?: BackupHistoryRecord[];
}

export interface ChatSession {
  wxid: string;
  nickname: string;
  remark?: string;
  small_head?: string;
  alias?: string;
  end_time?: number;
  start_time?: number;
  display_content?: string;
  last_msg_type?: number;
  contact_type?: number;
  total?: number;
  isgroup?: boolean;
  pinned?: boolean;
  member_count?: number;
  size_bytes?: number;
  starred_count?: number;
  region?: string;
  signature?: string;
  company?: string;
}

export interface ChatMessage {
  id: number | string;
  rowid?: number;
  new_msg_ids?: string;
  msg_type: number;
  sub_type?: "file" | "link" | "quote" | "transfer" | "redpacket" | "miniprogram";
  create_time: number;
  speak?: string;
  speak_head?: string;
  speak_name?: string;
  speak_remark?: string;
  speak_display?: string;
  content: string;
  media_url?: string;
  thumb_url?: string;
  media_width?: number;
  media_height?: number;
  duration?: number;
  voice_text?: string;
  voice_src?: string;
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
  // Present in global search / media gallery results
  session_wxid?: string;
  session_name?: string;
  session_isgroup?: boolean;
  category?: string;
}

export interface GroupMemberItem {
  wxid: string;
  nickname: string;
  display_name?: string;
  head?: string;
  role?: "owner" | "admin" | "member";
  message_count: number;
}

export interface SessionDateCount {
  date: string;
  count: number;
}

export interface ContactItem {
  wxid: string;
  nickname: string;
  remark?: string;
  small_head?: string;
  big_head?: string;
  alias?: string;
  contact_type?: number;
  isgroup?: boolean;
  gender?: number;
  region?: string;
  signature?: string;
  company?: string;
  pyinitial?: string;
  total?: number;
  first_time?: number;
  last_time?: number;
  member_count?: number;
}

export interface AnalyticsTopSession {
  wxid: string;
  name: string;
  small_head?: string;
  isgroup: boolean;
  contact_type: number;
  total: number;
  sent: number;
  received: number;
  last_time: number;
}

export interface YearlyStatsSummary extends ApiBaseResponse {
  session_count?: number;
  message_count?: number;
  friend_count?: number;
  group_count?: number;
  wecom_count?: number;
  official_count?: number;
  male_friend_count?: number;
  female_friend_count?: number;
  send_count?: number;
  receive_count?: number;
  active_days?: number;
  avg_daily_messages?: number;
  longest_streak_days?: number;
  total_media_bytes?: number;
  total_chars?: number;
  first_msg_time?: number;
  last_msg_time?: number;
  msg_type_count?: string;
  msg_type_breakdown?: Array<{
    key: string;
    label: string;
    count: number;
    ratio: number;
  }>;
  monthly_trend?: Array<{
    month: string;
    total: number;
    sent: number;
    received: number;
  }>;
  hourly_distribution?: Array<{ hour: number; count: number }>;
  peak_hour?: number;
  persona_tag?: string;
  weekday_distribution?: Array<{ weekday: number; label: string; count: number }>;
  top_sessions?: AnalyticsTopSession[];
  top_keywords?: Array<{ word: string; count: number }>;
  available_years?: string[];
}

export interface YearlyReportDetail {
  year: string;
  total_messages: number;
  sent_messages: number;
  received_messages: number;
  active_days: number;
  longest_streak_days: number;
  total_chars: number;
  total_media_bytes: number;
  busiest_day?: { date: string; count: number };
  latest_night_msg?: {
    time: number;
    clock: string;
    session_name: string;
    content: string;
  } | null;
  top_friend?: AnalyticsTopSession | null;
  top_group?: AnalyticsTopSession | null;
  top_keywords?: Array<{ word: string; count: number }>;
  monthly_counts?: Array<{ month: string; count: number }>;
  msg_type_breakdown?: Array<{ key: string; label: string; count: number; ratio: number }>;
  summary_tags?: string[];
}

export type ExportFormat = "html" | "txt" | "csv" | "json";

export interface ExportChatPayload {
  w: string;
  sessionIds: string[];
  messageIds?: string[];
  format: ExportFormat;
  dateStart?: string;
  dateEnd?: string;
  msgTypes?: number[];
  keyword?: string;
  includeWxid?: boolean;
  includeSystem?: boolean;
  order?: "asc" | "desc";
}

export interface ExportPreviewResponse extends ApiBaseResponse {
  session_count: number;
  message_count: number;
  sample: Array<{
    session_name: string;
    time: string;
    sender: string;
    type: string;
    content: string;
  }>;
}

export interface AppLogEntry {
  id: number;
  ts: number;
  level: "info" | "warn" | "error";
  source: "app" | "api" | "backup";
  message: string;
  detail?: string;
  request_id?: string;
}

export interface LiveAccountProgress {
  wxid: string;
  nickname: string;
  head: string;
  status: number;
  conn_state: AccountConnState;
  backup_status: number;
  backup_stage: string;
  backup_msg: string;
  backup_proc: number;
  stage_fetch_proc: number;
  stage_sync_proc: number;
  stage_index_proc: number;
  speed_bps: number;
  last_size: number;
  restore_status: number;
  restore_msg: string;
  restore_proc: number;
}

export interface AppLogsResponse extends ApiBaseResponse {
  logs: AppLogEntry[];
  live: {
    bridgeConfigured: boolean;
    driverName: string;
    accounts: LiveAccountProgress[];
  };
}

export interface ImportArchiveResult {
  wxid: string;
  nickname: string;
  alias?: string;
  sessions_count: number;
  messages_count: number;
  media_files_restored: number;
}

export type ArchiveImportPhase =
  | "unpacking"
  | "validating"
  | "restoring_db"
  | "restoring_media"
  | "finalizing"
  | "completed"
  | "error";

export type ArchiveImportJobStatus = "running" | "completed" | "error";

export interface ArchiveImportJob {
  job_id: string;
  status: ArchiveImportJobStatus;
  phase: ArchiveImportPhase;
  proc: number;
  msg: string;
  wxid?: string;
  nickname?: string;
  imported?: ImportArchiveResult;
  error?: string;
  updated_at?: number;
}

export interface ArchiveImportProgressEvent extends ArchiveImportJob {
  type?: "archive_import_progress";
}

export interface BackupProgressSseEvent {
  type: "backup_progress";
  wxid: string;
  status: number;
  stage: string;
  remote_phase?: string;
  proc: number;
  stage_fetch_proc?: number;
  stage_transfer_proc?: number;
  stage_parse_proc?: number;
  stage_sync_proc?: number;
  stage_index_proc?: number;
  msg: string;
  session_count?: number;
  sessions_done?: number;
  message_count?: number;
  added_messages?: number;
  size_bytes?: number;
  speed_bps?: number;
  eta_ms?: number;
}

export interface ImportArchiveResponse extends ApiBaseResponse {
  imported?: ImportArchiveResult;
  started?: boolean;
  job_id?: string;
}

export interface ImportArchiveJobResponse extends ApiBaseResponse {
  job: ArchiveImportJob;
}

export interface DeviceNameResponse extends ApiBaseResponse {
  device_name: string;
  local_device_name: string;
  custom_device_name: string;
  source: "local" | "custom" | "unset";
}

export type FilePreviewKind =
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "csv"
  | "html"
  | "markdown"
  | "json"
  | "text"
  | "zip"
  | "image"
  | "video"
  | "audio"
  | "unsupported";

export type DocxPreviewBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string; list?: boolean }
  | { type: "table"; rows: string[][] };

export interface SpreadsheetPreviewSheet {
  name: string;
  rows: string[][];
  total_rows: number;
  total_cols: number;
  truncated?: boolean;
}

export interface PptxPreviewSlide {
  index: number;
  title: string;
  paragraphs: string[];
  tables: string[][][];
}

export interface ZipPreviewEntry {
  name: string;
  size: number;
  compressed_size: number;
  is_dir: boolean;
}

export interface FilePreviewResponse extends ApiBaseResponse {
  available: boolean;
  file_name: string;
  file_size: number;
  file_ext: string;
  mime_type: string;
  preview_kind: FilePreviewKind;
  raw_url: string;
  download_url: string;
  unavailable_reason?: string;
  encoding?: string;
  truncated?: boolean;
  text?: string;
  blocks?: DocxPreviewBlock[];
  sheets?: SpreadsheetPreviewSheet[];
  slides?: PptxPreviewSlide[];
  entries?: ZipPreviewEntry[];
  zip_stats?: {
    total_files: number;
    total_dirs: number;
    total_uncompressed_bytes: number;
    truncated: boolean;
  };
}

export interface VideoConvertResponse extends ApiBaseResponse {
  available: boolean;
  play_url: string;
  download_url: string;
  codec: string;
  transcoded: boolean;
  cached: boolean;
  format: "mp4" | "webm";
  mime_type: string;
  duration?: number;
  file_name?: string;
  file_size?: number;
  thumb_url?: string;
  unavailable_reason?: string;
}

export interface VoiceConvertResponse extends ApiBaseResponse {
  available: boolean;
  play_url: string;
  download_url: string;
  codec: string;
  transcoded: boolean;
  cached: boolean;
  format: "wav" | "mp3" | "m4a" | "aac" | "ogg" | "flac" | "webm";
  mime_type: string;
  duration?: number;
  file_name?: string;
  file_size?: number;
  unavailable_reason?: string;
}

export interface WxBackupScanAccount {
  wxid: string;
  nickname: string;
  alias?: string;
  head?: string;
  source_kind?: "wxbackup_xb" | "ios_backup";
  ios_account_hash?: string;
  xb_path: string;
  account_dir: string;
  media_root_dir: string;
  sessions_count: number;
  friends_count: number;
  groups_count: number;
  messages_count: number;
  first_msg_time: number;
  last_msg_time: number;
  estimated_size_bytes: number;
  has_backup_media: boolean;
  has_migration_media: boolean;
  already_exists: boolean;
  existing_messages: number;
}

export interface WxBackupScanResponse extends ApiBaseResponse {
  folder_path: string;
  accounts: WxBackupScanAccount[];
  hints: string[];
}

export interface WxBackupImportAccountResult {
  wxid: string;
  nickname: string;
  alias?: string;
  sessions_count: number;
  messages_count: number;
  added_messages: number;
  media_files_copied: number;
  media_mode: "copy" | "reference";
  media_root_dir: string;
}

export interface WxBackupImportResponse extends ApiBaseResponse {
  started?: boolean;
  async?: boolean;
  folder_path: string;
  media_mode: "copy" | "reference";
  targets?: Array<{
    wxid: string;
    nickname: string;
    messages_count: number;
  }>;
  accounts?: WxBackupImportAccountResult[];
  total_added_messages?: number;
  total_media_files_copied?: number;
}

export type NavTab = "backup" | "logs" | "setting" | "help";

export interface LoginModalTarget {
  wxid: string;
  nickname?: string;
  head?: string;
}

export interface PasswordDialogState {
  open: boolean;
  account: WxAccount | null;
  purpose: "chat" | "backup" | "restore" | "archive" | "unlock";
}
