import type { TaskStatusCode } from "../shared/constants.js";
import type { RemoteBackupPhase, RemoteSessionDescriptor } from "../transport/types.js";

export interface BackupNotice {
  id: string;
  level: "warning" | "info";
  title: string;
  message: string;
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

export interface SelectableSessionDto {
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

export interface BackupRunRequest {
  wxid: string;
  sessionIds?: string[];
  mode?: "full" | "incremental" | "selective";
  mediaTypes?: string[];
  dateStart?: string;
  dateEnd?: string;
  /** 为 true 时跳过等待手机端新传输，直接将协议端已接收的数据自动增量同步入库 */
  syncExistingOnly?: boolean;
}

export interface BackupProgressState {
  wxid: string;
  status: TaskStatusCode; // 0=idle, 1=running, 2=completed, 3=cancelled, 4=error
  remote_phase?: RemoteBackupPhase;
  stage:
    | "idle"
    | "waiting_phone"
    | "fetching"
    | "syncing"
    | "indexing"
    | "wxbackup_import"
    | "archive_import"
    | "completed"
    | "cancelled"
    | "error";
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

export interface ExternalTaskHandle {
  signal: AbortSignal;
  update: (patch: Partial<BackupProgressState>) => void;
  complete: (
    summary?: Partial<BackupProgressState>,
    notice?: { title: string; message: string }
  ) => void;
  fail: (errorMsg: string, noticeTitle?: string) => void;
  release: () => void;
}

export interface ActiveJobEntry {
  controller: AbortController;
  state: BackupProgressState;
  cleared?: boolean;
  abortRemoteOnCancel?: boolean;
  cancelMsg?: string;
}

export interface BackupProtectionState {
  busy: boolean;
  protectProtocol: boolean;
  activeWxids: string[];
  parsingWxids: string[];
  reason: string;
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Cancelled", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Cancelled", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function hasUnsyncedRemoteData(
  remotes: RemoteSessionDescriptor[],
  watermarks: Map<string, { newest_msg_time: number; synced_count: number }>
): boolean {
  for (const r of remotes) {
    const wm = watermarks.get(r.wxid);
    if (!wm) return true;
    if ((r.last_time || 0) > wm.newest_msg_time) return true;
    if ((r.remote_total || 0) > wm.synced_count) return true;
  }
  return false;
}
