import { appLogStore } from "../core/logger.js";

const DEFAULT_TIMEOUT_MS = 12_000;
const CIRCUIT_FAILURE_THRESHOLD = 4;
const CIRCUIT_COOLDOWN_MS = 15_000;

export class BridgeUnavailableError extends Error {
  readonly reason: string;
  constructor(
    message = "未连接本地接入驱动，请先启动接入服务或直接导入离线备份",
    reason = "unconfigured"
  ) {
    super(message);
    this.name = "BridgeUnavailableError";
    this.reason = reason;
  }
}

export class BridgeClientError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "BridgeClientError";
    this.statusCode = statusCode;
  }
}

export class BridgeRateLimitError extends BridgeClientError {
  readonly retryAfterSec: number;
  readonly cooldownUntil: number;

  constructor(message: string, retryAfterSec = 60, cooldownUntil?: number) {
    super(message, 429);
    this.name = "BridgeRateLimitError";
    const safeSec = Math.max(1, Math.ceil(retryAfterSec));
    this.retryAfterSec = safeSec;
    this.cooldownUntil = cooldownUntil ?? Date.now() + safeSec * 1000;
  }
}

export class ProtocolNotLoggedInError extends BridgeClientError {
  constructor(message = "请先扫码登录微信后再操作") {
    super(message, 401);
    this.name = "ProtocolNotLoggedInError";
  }
}

/**
 * 带断路器、超时与级联取消控制的 HTTP JSON 客户端：
 * 供直连协议驱动与 HTTP 桥接驱动共享，避免重复实现容错与熔断逻辑。
 */
export class ResilientHttpClient {
  readonly baseUrl: string;
  private consecutiveFailures = 0;
  private circuitOpenedAt = 0;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
  }

  isConfigured(): boolean {
    return this.baseUrl.length > 0;
  }

  private assertCircuitReady(endpoint: string): void {
    if (!this.isConfigured()) {
      throw new BridgeUnavailableError();
    }
    if (
      !["/api/wx/status", "/api/wx/login", "/api/wx/list"].includes(endpoint.split("?")[0] ?? "") &&
      this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD &&
      Date.now() - this.circuitOpenedAt < CIRCUIT_COOLDOWN_MS
    ) {
      throw new BridgeUnavailableError("接入驱动暂时不可达，正在冷却重试", "circuit_open");
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenedAt = 0;
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.circuitOpenedAt = Date.now();
    }
  }

  async requestJson<T>(
    endpoint: string,
    init: RequestInit & { timeoutMs?: number } = {}
  ): Promise<T> {
    this.assertCircuitReady(endpoint);
    const ac = new AbortController();
    const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => ac.abort(), timeoutMs);

    const onExternalAbort = () => ac.abort();
    init.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {};
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      const res = await fetch(`${this.baseUrl}${endpoint}`, {
        ...init,
        signal: ac.signal,
        headers: {
          ...headers,
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      if (!res.ok) {
        let errMsg = `Protocol HTTP ${res.status}`;
        try {
          const errBody = (await res.json()) as { error?: string; msg?: string };
          if (errBody?.error) errMsg = errBody.error;
          else if (errBody?.msg) errMsg = errBody.msg;
        } catch {
          // ignore non-json error body
        }
        if (res.status >= 500) {
          this.recordFailure();
          appLogStore.warn(
            "app",
            `协议网关不可用 reason=http_${res.status} endpoint=${endpoint.split("?")[0]}`
          );
          throw new BridgeUnavailableError(errMsg, `http_${res.status}`);
        }
        this.recordSuccess();
        throw new BridgeClientError(errMsg, res.status);
      }
      this.recordSuccess();
      return (await res.json()) as T;
    } catch (err) {
      if (init.signal?.aborted) throw err;
      if (err instanceof BridgeUnavailableError || err instanceof BridgeClientError) {
        throw err;
      }
      // list 返回了 HTTP 成功响应但正文无法解析，登录预检可按缺失基线处理。
      if (endpoint === "/api/wx/list" && err instanceof SyntaxError && !ac.signal.aborted) {
        throw new BridgeUnavailableError("协议账号列表不是有效 JSON", "invalid_json");
      }
      this.recordFailure();
      const detail = err instanceof Error ? err.message : "接入驱动连接失败";
      const reason = ac.signal.aborted ? "timeout" : "connect_failed";
      appLogStore.warn(
        "app",
        `协议网关不可用 reason=${reason} endpoint=${endpoint.split("?")[0]} timeoutMs=${timeoutMs}`
      );
      throw new BridgeUnavailableError(detail, reason);
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
