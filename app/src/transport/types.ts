import type { StoredMessage, StoredSession } from "../domain/entities.js";
import type { AccountConnState, LoginQrState } from "../shared/constants.js";

export interface QrLoginStartResult {
  sessionId: string;
  qrData: string;
  expiresAt: number;
  state: LoginQrState;
  /** 是否为免扫码手机推送确认登录（status=2 且无二维码） */
  pushLogin?: boolean;
  /** 底层协议网关返回的定制引导提示文案 */
  message?: string;
}

export interface QrLoginPollResult {
  state: LoginQrState;
  qrData?: string;
  expiresAt?: number;
  message?: string;
  accountOnline?: boolean;
  /** 是否为免扫码手机推送确认登录 */
  pushLogin?: boolean;
  /** 协议返回了不同目标，禁止上层按列表兜底认领。 */
  targetMismatch?: boolean;
  account?: {
    wxid: string;
    nickname: string;
    alias?: string;
    head: string;
  };
}

export interface RemoteAccountDescriptor {
  wxid: string;
  nickname: string;
  alias?: string;
  head: string;
  status: number;
  have_chat?: boolean;
  transfer_mode?: string;
  last_time?: number;
  last_size?: number;
  backup?: RemoteBackupStatus;
}

export interface RemoteSessionDescriptor extends StoredSession {
  remote_total: number;
  remote_size_bytes: number;
  last_time: number;
  display_content: string;
}

export interface SyncMessageCursor {
  afterTime: number;
  afterMsgId: string;
  batchSize: number;
  /** Optional protocol page size override (defaults to PROTOCOL_PAGE_SIZE = 200). */
  pageSize?: number;
  /** Optional count of messages already archived locally for O(Δ) ascending tail jump. */
  knownSyncedCount?: number;
  /** Optional remote total count to avoid out-of-bounds tail probes on incremental phone exports. */
  remoteTotal?: number;
}

export interface StreamMessagesChunk {
  messages: StoredMessage[];
  remoteTotal?: number;
  done: boolean;
}

export type RemoteRestorePhase =
  | "idle"
  | "waiting"
  | "transferring"
  | "completed"
  | "cancelled"
  | "error";

export interface RemoteRestoreStatus {
  phase: RemoteRestorePhase;
  proc: number;
  speedBps: number;
  etaMs: number;
  transferredCount: number;
  totalCount: number;
  msg: string;
}

export type RemoteBackupPhase =
  | "idle"
  | "waiting"
  | "transferring"
  | "parsing"
  | "finalizing"
  | "ready"
  | "cancelled"
  | "error";

export interface RemoteBackupStatus {
  phase: RemoteBackupPhase;
  proc: number;
  proc1: number;
  proc2: number;
  proc3: number;
  speedBps: number;
  etaMs: number;
  transferredCount: number;
  totalCount: number;
  msg: string;
  transferMode?: string;
  haveChat?: boolean;
  /** 协议容器原始 backup_status 数值码，失败诊断用；旧协议端可能不返回。 */
  rawStatus?: number;
  /** 协议容器原始 code 数值码，失败诊断用。 */
  rawCode?: number;
}

export interface RemoteBackupPrepareResult {
  triggerMode: "pc_pull" | "phone_push";
  transferMode?: string;
  keyRequired?: boolean;
  status: RemoteBackupStatus;
}

export interface CaptchaStatusResult {
  available: boolean;
  running: boolean;
  viewerWsPath: string;
}

/**
 * 传输驱动抽象接口：
 * 完全解耦上层状态机/数据库与底层微信通道实现，不含任何商业计费、远程上报或私有适配逻辑。
 */
export interface WeChatTransportDriver {
  readonly driverName: string;
  isConfigured(): boolean;
  isAvailable(timeoutMs?: number): Promise<boolean>;
  /** 是否有正在扫码/确认中的登录会话（看门狗重启前须让行，避免杀掉登录会话） */
  hasActiveQrLogin?(): boolean;
  hasQrSession?(sessionId: string): boolean;
  discardQrSession?(sessionId: string): void;

  startQrLogin(
    wxidHint?: string,
    deviceName?: string,
    opts?: { forceFreshQr?: boolean }
  ): Promise<QrLoginStartResult>;
  pollQrLogin(sessionId: string): Promise<QrLoginPollResult>;
  getProtocolBaseUrl?(): string;
  setProtocolResetGuard?(guard: () => boolean | Promise<boolean>): void;
  resetProtocol?(): Promise<boolean>;
  getCaptchaStatus?(): Promise<CaptchaStatusResult>;
  stopCaptcha?(sessionId?: string, opts?: { aborted?: boolean }): Promise<void>;
  listRemoteAccounts?(): Promise<RemoteAccountDescriptor[]>;
  getAccountConnection(wxid: string): Promise<{ state: AccountConnState; reason?: string }>;
  logout(wxid: string): Promise<void>;
  deleteAccount?(wxid: string): Promise<void>;

  prepareRemoteBackup?(wxid: string, signal?: AbortSignal): Promise<RemoteBackupPrepareResult>;
  pollRemoteBackup?(wxid: string, signal?: AbortSignal): Promise<RemoteBackupStatus>;
  abortRemoteBackup?(wxid: string): Promise<void>;
  configureAccountKey?(
    wxid: string,
    opts: { passphrase?: string; rawKey?: string }
  ): Promise<{ verifiedDbs: number }>;

  listRemoteSessions(wxid: string): Promise<RemoteSessionDescriptor[]>;
  streamSessionMessages(
    wxid: string,
    sessWxid: string,
    cursor: SyncMessageCursor,
    signal?: AbortSignal
  ): AsyncGenerator<StreamMessagesChunk>;

  startRemoteRestore(
    wxid: string,
    sessionIds: string[],
    signal?: AbortSignal
  ): Promise<RemoteRestoreStatus>;
  pollRemoteRestore(wxid: string, signal?: AbortSignal): Promise<RemoteRestoreStatus>;
  abortRemoteRestore?(wxid: string): Promise<void>;
}
