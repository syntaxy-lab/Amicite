import type { AccountConnState } from "../constants.js";
import type { StoredMessage } from "../db/types.js";
import {
  BridgeUnavailableError,
  ResilientHttpClient,
} from "./resilientHttpClient.js";
import type {
  QrLoginPollResult,
  QrLoginStartResult,
  RemoteSessionDescriptor,
  RestoreBatchResult,
  RestoreSessionPayload,
  StreamMessagesChunk,
  SyncMessageCursor,
  WeChatTransportDriver,
} from "./types.js";

export { BridgeUnavailableError };

/**
 * 标准 HTTP 本地桥接驱动（兼容外置 WX_BRIDGE_URL 桥接服务模式）。
 */
export class HttpBridgeTransportDriver implements WeChatTransportDriver {
  readonly driverName: string;
  private readonly http: ResilientHttpClient;

  constructor(baseUrl: string) {
    this.http = new ResilientHttpClient(baseUrl);
    this.driverName = this.http.isConfigured() ? "http-bridge" : "unconfigured";
  }

  isConfigured(): boolean {
    return this.http.isConfigured();
  }

  async isAvailable(): Promise<boolean> {
    if (!this.isConfigured()) return false;
    try {
      await this.http.requestJson("/health", { method: "GET", timeoutMs: 2500 });
      return true;
    } catch {
      return false;
    }
  }

  startQrLogin(wxidHint?: string, deviceName?: string): Promise<QrLoginStartResult> {
    return this.http.requestJson<QrLoginStartResult>("/auth/qr/start", {
      method: "POST",
      body: JSON.stringify({
        wxid: wxidHint || undefined,
        deviceName: deviceName?.trim() || undefined,
      }),
    });
  }

  pollQrLogin(sessionId: string): Promise<QrLoginPollResult> {
    const sp = new URLSearchParams({ session_id: sessionId });
    return this.http.requestJson<QrLoginPollResult>(`/auth/qr/status?${sp.toString()}`, {
      method: "GET",
    });
  }

  getAccountConnection(wxid: string): Promise<{ state: AccountConnState; reason?: string }> {
    const sp = new URLSearchParams({ wxid });
    return this.http.requestJson<{ state: AccountConnState; reason?: string }>(
      `/auth/connection?${sp.toString()}`,
      { method: "GET", timeoutMs: 4000 }
    );
  }

  async logout(wxid: string): Promise<void> {
    if (!this.isConfigured()) return;
    await this.http.requestJson("/auth/logout", {
      method: "POST",
      body: JSON.stringify({ wxid }),
    });
  }

  async listRemoteSessions(wxid: string): Promise<RemoteSessionDescriptor[]> {
    const sp = new URLSearchParams({ wxid });
    const data = await this.http.requestJson<{ sessions?: RemoteSessionDescriptor[] }>(
      `/sync/sessions?${sp.toString()}`,
      { method: "GET", timeoutMs: 20_000 }
    );
    return Array.isArray(data.sessions) ? data.sessions : [];
  }

  async *streamSessionMessages(
    wxid: string,
    sessWxid: string,
    cursor: SyncMessageCursor,
    signal?: AbortSignal
  ): AsyncGenerator<StreamMessagesChunk> {
    let afterTime = cursor.afterTime;
    let afterMsgId = cursor.afterMsgId;

    while (true) {
      if (signal?.aborted) {
        throw new DOMException("Sync aborted", "AbortError");
      }
      const res = await this.http.requestJson<{
        messages?: StoredMessage[];
        remote_total?: number;
        has_more?: boolean;
      }>("/sync/messages", {
        method: "POST",
        signal,
        timeoutMs: 30_000,
        body: JSON.stringify({
          wxid,
          session_id: sessWxid,
          after_time: afterTime,
          after_msg_id: afterMsgId,
          limit: cursor.batchSize,
        }),
      });

      const batch = Array.isArray(res.messages) ? res.messages : [];
      const last = batch[batch.length - 1];
      if (last) {
        if (last.create_time > afterTime) {
          afterTime = last.create_time;
          afterMsgId = last.id;
        } else if (last.create_time === afterTime && last.id > afterMsgId) {
          afterMsgId = last.id;
        }
      }

      const done = !res.has_more || batch.length === 0;
      yield {
        messages: batch,
        remoteTotal: res.remote_total,
        done,
      };
      if (done) break;
    }
  }

  pushRestoreBatch(
    wxid: string,
    sess: RestoreSessionPayload,
    messages: StoredMessage[],
    signal?: AbortSignal
  ): Promise<RestoreBatchResult> {
    return this.http.requestJson<RestoreBatchResult>("/restore/push", {
      method: "POST",
      signal,
      timeoutMs: 30_000,
      body: JSON.stringify({
        wxid,
        session: sess,
        messages,
      }),
    });
  }
}
