import { createHash } from "node:crypto";
import { getRequestId } from "../context/requestContext.js";

/** 上游标识可能含账号信息，只保留可对照的摘要。 */
export function loginLogId(value: unknown): string {
  return value == null ? "-" : createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

export type AppLogLevel = "info" | "warn" | "error";
export type AppLogSource = "app" | "api" | "backup";

export interface AppLogEntry {
  id: number;
  ts: number;
  level: AppLogLevel;
  source: AppLogSource;
  message: string;
  detail?: string;
  request_id?: string;
}

const SENSITIVE_QUERY_RE = /((?:pwd|pwd1|pwd2|password|token|secret|cookie|access_token)=)[^&\s]+/gi;
const SENSITIVE_JSON_RE =
  /("(?:pwd|pwd1|pwd2|password|token|secret|access_token|cookie)"\s*:\s*")[^"]*(")/gi;
const SENSITIVE_AUTH_HEADER_RE = /(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/-]+=*/gi;

/** Mask secrets or passwords before persisting or emitting operational logs. */
export function maskSensitiveLogText(text: string): string {
  return text
    .replace(SENSITIVE_QUERY_RE, "$1***")
    .replace(SENSITIVE_JSON_RE, "$1***$2")
    .replace(SENSITIVE_AUTH_HEADER_RE, "$1***");
}

const MAX_LOG_ENTRIES = 1000;

/**
 * 固定容量环形日志缓冲区：写入 O(1)，避免 Array.splice(0, k) 的 O(N) 搬移。
 */
export class AppLogStore {
  private readonly ring: Array<AppLogEntry | undefined> = new Array(MAX_LOG_ENTRIES);
  private head = 0;
  private count = 0;
  private nextId = 1;

  add(
    level: AppLogLevel,
    source: AppLogSource,
    message: string,
    detail?: string
  ): AppLogEntry {
    const requestId = getRequestId();
    const safeMessage = maskSensitiveLogText(message);
    const safeDetail = detail ? maskSensitiveLogText(detail) : undefined;
    const entry: AppLogEntry = {
      id: this.nextId++,
      ts: Date.now(),
      level,
      source,
      message: safeMessage,
      ...(safeDetail ? { detail: safeDetail } : {}),
      ...(requestId ? { request_id: requestId } : {}),
    };
    const writeIdx = (this.head + this.count) % MAX_LOG_ENTRIES;
    this.ring[writeIdx] = entry;
    if (this.count < MAX_LOG_ENTRIES) {
      this.count += 1;
    } else {
      this.head = (this.head + 1) % MAX_LOG_ENTRIES;
    }
    return entry;
  }

  info(source: AppLogSource, message: string, detail?: string): AppLogEntry {
    return this.add("info", source, message, detail);
  }

  warn(source: AppLogSource, message: string, detail?: string): AppLogEntry {
    return this.add("warn", source, message, detail);
  }

  error(source: AppLogSource, message: string, detail?: string): AppLogEntry {
    return this.add("error", source, message, detail);
  }

  clear(): void {
    this.ring.fill(undefined);
    this.head = 0;
    this.count = 0;
  }

  query(opts?: {
    level?: string;
    source?: string;
    q?: string;
    limit?: number;
  }): AppLogEntry[] {
    const level = opts?.level && opts.level !== "all" ? opts.level : "";
    const source = opts?.source && opts.source !== "all" ? opts.source : "";
    const q = opts?.q?.trim().toLowerCase() ?? "";
    const limit = Math.max(1, Math.min(opts?.limit ?? 200, MAX_LOG_ENTRIES));

    const matched: AppLogEntry[] = [];
    for (let offset = this.count - 1; offset >= 0; offset -= 1) {
      const idx = (this.head + offset) % MAX_LOG_ENTRIES;
      const e = this.ring[idx];
      if (!e) continue;
      if (level && e.level !== level) continue;
      if (source && e.source !== source) continue;
      if (
        q &&
        !e.message.toLowerCase().includes(q) &&
        !(e.detail?.toLowerCase().includes(q) ?? false)
      ) {
        continue;
      }
      matched.push(e);
      if (matched.length >= limit) break;
    }
    return matched;
  }
}

export const appLogStore = new AppLogStore();
