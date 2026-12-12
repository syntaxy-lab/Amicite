import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";

export interface RequestContextState {
  requestId: string;
  method: string;
  path: string;
  startedAtMs: number;
}

const requestStorage = new AsyncLocalStorage<RequestContextState>();

export function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const val = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const trimmed = typeof val === "string" ? val.trim() : "";
  if (trimmed && trimmed.length <= 128 && /^[\w.:-]+$/.test(trimmed)) {
    return trimmed;
  }
  return crypto.randomUUID();
}

export function runWithRequestContext<T>(ctx: RequestContextState, fn: () => T): T {
  return requestStorage.run(ctx, fn);
}

export function getRequestContext(): RequestContextState | undefined {
  return requestStorage.getStore();
}

export function getRequestId(): string | undefined {
  return requestStorage.getStore()?.requestId;
}
