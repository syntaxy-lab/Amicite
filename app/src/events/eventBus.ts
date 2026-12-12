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
      proc: number;
      msg: string;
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
