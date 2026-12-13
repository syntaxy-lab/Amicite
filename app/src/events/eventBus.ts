import { EventEmitter } from "node:events";

export type AppEventPayload =
  | { type: "account_changed"; wxid: string; reason: string; status: number }
  | {
      type: "login_progress";
      session_id: string;
      state: string;
      wxid?: string;
      message?: string;
    }
  | {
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
  | {
      type: "archive_import_progress";
      job_id: string;
      status: "running" | "completed" | "error";
      phase: string;
      proc: number;
      msg: string;
      wxid?: string;
      nickname?: string;
      imported?: {
        wxid: string;
        nickname: string;
        alias?: string;
        sessions_count: number;
        messages_count: number;
        media_files_restored: number;
      };
      error?: string;
    }
  | {
      type: "restore_progress";
      wxid: string;
      status: number;
      proc: number;
      msg: string;
    }
  | {
      type: "notice";
      id: string;
      level: "warning" | "info";
      title: string;
      message: string;
    };

export class AppEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(event: AppEventPayload): void {
    this.emitter.emit("event", event);
  }

  subscribe(listener: (event: AppEventPayload) => void): () => void {
    this.emitter.on("event", listener);
    return () => {
      this.emitter.off("event", listener);
    };
  }
}
