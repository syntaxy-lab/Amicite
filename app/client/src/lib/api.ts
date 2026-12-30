import { triggerFileDownload } from "@/lib/browser";
import { NEED_PWD_EVENT, UTC8_OFFSET_SEC } from "@/lib/constants";
import type {
  ApiBaseResponse,
  AppBootstrapResponse,
  AppLogsResponse,
  AppUpdateCheckResponse,
  AppUpdateStatusResponse,
  BackupProgressState,
  BackupStatusResponse,
  ChatMessage,
  ChatSession,
  ContactItem,
  DeviceNameResponse,
  ExportChatPayload,
  ExportPreviewResponse,
  FilePreviewResponse,
  FolderListResponse,
  GroupMemberItem,
  ImportArchiveJobResponse,
  ImportArchiveResponse,
  RestoreReadinessResponse,
  RestoreStatusResponse,
  SessionDateCount,
  StorageTempCacheCleanupResponse,
  StorageTempCacheReport,
  VideoConvertResponse,
  VoiceConvertResponse,
  WxAccount,
  WxBackupImportResponse,
  WxBackupScanResponse,
  WxListResponse,
  WxLoginResponse,
  YearlyReportDetail,
  YearlyStatsSummary,
} from "@/types/amicite";

const ALLOWED_EMOJI_PROXY_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:tc\.qq\.com|qpic\.cn|wechat\.com|wxs\.qq\.com|gtimg\.cn)$/i;

/**
 * Rewrite external WeChat/Tencent emoji CDN URLs to Amicite's same-origin proxy
 * so HTTP-only/cert-mismatched/octet-stream CDN images load cleanly over HTTPS and HTTP.
 */
export function resolveEmojiMediaUrl(rawUrl?: string, accountWxid?: string): string {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const clean = rawUrl.trim().replace(/&amp;/gi, "&");
  if (!clean) return "";
  if (!/^https?:\/\//i.test(clean)) return clean;
  try {
    const parsed = new URL(clean);
    if (!ALLOWED_EMOJI_PROXY_HOST_RE.test(parsed.hostname)) return clean;
    const sp = new URLSearchParams({ url: parsed.toString() });
    if (accountWxid) sp.set("w", accountWxid);
    return `/api/msg/emoji_proxy?${sp.toString()}`;
  } catch {
    return clean;
  }
}

async function throwUnauthorizedError(
  res: Response,
  opts?: { silentUnauthorized?: boolean }
): Promise<never> {
  let body: { wxid?: string; msg?: string; detail?: string; need_pwd?: boolean };
  try {
    body = (await res.json()) as {
      wxid?: string;
      msg?: string;
      detail?: string;
      need_pwd?: boolean;
    };
  } catch {
    throw new ApiHttpError(401, "HTTP 401");
  }
  if (!opts?.silentUnauthorized && body.need_pwd && body.wxid && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(NEED_PWD_EVENT, { detail: { wxid: body.wxid } }));
  }
  throw new ApiHttpError(401, body.detail || body.msg || "需要输入访问密码解锁此账号");
}

export function detectPreferredVideoFormat(): "mp4" | "webm" {
  if (typeof document === "undefined") return "mp4";
  const video = document.createElement("video");
  if (typeof video.canPlayType !== "function") return "mp4";
  const mp4Support = video.canPlayType('video/mp4; codecs="avc1.42E01E, mp4a.40.2"');
  if (mp4Support === "probably" || mp4Support === "maybe") {
    return "mp4";
  }
  const webmSupport = video.canPlayType('video/webm; codecs="vp8, opus"');
  if (webmSupport === "probably" || webmSupport === "maybe") {
    return "webm";
  }
  return "mp4";
}

export class ApiHttpError extends Error {
  status: number;
  blocked?: boolean;
  code?: number;

  constructor(
    status: number,
    msg: string,
    extra?: { blocked?: boolean; code?: number }
  ) {
    super(msg);
    this.name = "ApiHttpError";
    this.status = status;
    this.blocked = extra?.blocked;
    this.code = extra?.code;
  }
}

async function requestJson<T>(
  url: string,
  init?: RequestInit,
  opts?: { silentUnauthorized?: boolean; loginProblem?: 404 | 429 }
): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin", ...init });
  if (res.status === 401) {
    return throwUnauthorizedError(res, opts);
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let extra: { blocked?: boolean; code?: number } | undefined;
    try {
      const body = (await res.json()) as {
        detail?: string;
        session_missing?: boolean;
        rate_limited?: boolean;
        msg?: string;
        blocked?: boolean;
        code?: number;
      };
      if (
        opts?.loginProblem === res.status &&
        body &&
        (res.status === 404 ? body.session_missing === true : body.rate_limited === true)
      ) {
        return { ...body, state: "error", msg: body.detail || body.msg } as T;
      }
      if (body?.detail || body?.msg) {
        msg = body.detail || body.msg || msg;
      }
      extra = { blocked: body?.blocked, code: body?.code };
    } catch {
      // ignore non-json error body
    }
    throw new ApiHttpError(res.status, msg, extra);
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("text/html")) {
    throw new Error("页面或接口资源已更新，请刷新浏览器后重试");
  }
  return (await res.json()) as T;
}

function postJson<T>(
  url: string,
  body: unknown,
  signal?: AbortSignal,
  loginProblem?: 429
): Promise<T> {
  return requestJson<T>(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    },
    { loginProblem }
  );
}

function deleteJson<T>(url: string, body?: unknown): Promise<T> {
  return requestJson<T>(url, {
    method: "DELETE",
    ...(body !== undefined
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
}

function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") {
      sp.set(k, String(v));
    }
  }
  return sp.toString();
}

export const api = {
  // ---- App 基础引导、设备名、目录与存储路径 ----
  getBootstrap: () => requestJson<AppBootstrapResponse>("/api/app/bootstrap"),
  ackNotice: (id: string) =>
    postJson<ApiBaseResponse & { cleared?: boolean }>("/api/app/notice/ack", { id }),
  getDeviceName: () => requestJson<DeviceNameResponse>("/api/app/device_name"),
  setDeviceName: (deviceName: string) =>
    postJson<DeviceNameResponse>("/api/app/device_name", {
      device_name: deviceName,
    }),
  checkForUpdates: () => requestJson<AppUpdateCheckResponse>("/api/app/update/check"),
  getUpdateStatus: () => requestJson<AppUpdateStatusResponse>("/api/app/update/status"),
  applyUpdate: () => postJson<AppUpdateStatusResponse>("/api/app/update/apply", {}),
  cancelUpdate: () =>
    postJson<
      AppUpdateStatusResponse & {
        cancelled?: boolean;
        state?: AppUpdateStatusResponse;
      }
    >("/api/app/update/cancel", {}),
  getStoragePath: (w?: string) =>
    requestJson<
      ApiBaseResponse & {
        path?: string;
        effective_dir?: string;
        effective_db_path?: string;
        effective_media_cache_dir?: string;
        is_custom?: boolean;
      }
    >(`/api/app/storage_path?${qs({ w })}`),
  setStoragePath: (path: string, w?: string) =>
    postJson<
      ApiBaseResponse & {
        path?: string;
        effective_dir?: string;
        effective_db_path?: string;
        effective_media_cache_dir?: string;
        is_custom?: boolean;
        migrated?: boolean;
      }
    >("/api/app/storage_path", {
      path,
      ...(w ? { w } : {}),
    }),
  listFolders: (p: string) =>
    requestJson<FolderListResponse>(`/api/app/folders?${qs({ p })}`),
  createFolder: (p: string, name: string) =>
    postJson<ApiBaseResponse & { path?: string }>("/api/app/folders", { p, name }),
  getTempCacheStats: (opts?: { force?: boolean }) =>
    requestJson<StorageTempCacheReport>(
      opts?.force
        ? "/api/app/storage/temp_cache?force=1"
        : "/api/app/storage/temp_cache",
      undefined,
      { silentUnauthorized: !opts?.force }
    ),
  cleanupTempCache: (opts?: {
    includeMediaCache?: boolean;
    includeEncryptedTemp?: boolean;
    includeUnreferencedMigration?: boolean;
    includeImportedDirs?: boolean;
    cleanupImportedDirs?: string[];
  }) =>
    postJson<StorageTempCacheCleanupResponse>("/api/app/storage/temp_cache", {
      ...(opts?.includeMediaCache !== undefined
        ? { include_media_cache: opts.includeMediaCache }
        : {}),
      ...(opts?.includeEncryptedTemp !== undefined
        ? { include_encrypted_temp: opts.includeEncryptedTemp }
        : {}),
      ...(opts?.includeUnreferencedMigration !== undefined
        ? { include_unreferenced_migration: opts.includeUnreferencedMigration }
        : {}),
      ...(opts?.includeImportedDirs !== undefined
        ? { include_imported_dirs: opts.includeImportedDirs }
        : {}),
      ...(opts?.cleanupImportedDirs !== undefined
        ? { cleanup_imported_dirs: opts.cleanupImportedDirs }
        : {}),
    }),

  // ---- 账号接入、登录、重登与退出 ----
  getWxList: (forceRefresh = false) =>
    requestJson<WxListResponse>(forceRefresh ? "/api/wx/list?refresh=1" : "/api/wx/list", {
      signal: AbortSignal.timeout(45_000),
    }),
  prewarmQrLogin: (w?: string, deviceName?: string) =>
    postJson<ApiBaseResponse & { prewarming?: boolean }>("/api/wx/login", {
      prewarm: true,
      ...(w ? { wxid: w } : {}),
      ...(deviceName ? { device_name: deviceName } : {}),
    }),
  startQrLogin: (w?: string, deviceName?: string, force?: boolean) =>
    postJson<WxLoginResponse>(
      "/api/wx/login",
      {
        ...(w ? { wxid: w } : {}),
        ...(deviceName ? { device_name: deviceName } : {}),
        ...(force ? { force: true } : {}),
      },
      AbortSignal.timeout(180_000),
      429
    ),
  pollQrLogin: (sessionId: string) =>
    requestJson<WxLoginResponse>(
      `/api/wx/status?${qs({ session_id: sessionId })}`,
      { signal: AbortSignal.timeout(60_000) },
      { loginProblem: 404 }
    ),
  getCaptchaStatus: () =>
    requestJson<ApiBaseResponse & { available: boolean; running: boolean; viewer_ws?: string }>(
      "/api/wx/captcha/status",
      { signal: AbortSignal.timeout(10_000) }
    ),
  stopCaptcha: (sessionId?: string) =>
    postJson<ApiBaseResponse>(
      "/api/wx/captcha/stop",
      { ...(sessionId ? { session_id: sessionId } : {}) },
      AbortSignal.timeout(10_000)
    ),
  wxLogout: (w: string) =>
    postJson<ApiBaseResponse & { users?: WxAccount[] }>("/api/wx/logout", { w }),
  wxDisconnect: (w: string, reason?: string) =>
    postJson<ApiBaseResponse>("/api/wx/disconnect", { w, reason }),
  wxDel: (
    w: string,
    opts?: {
      scope?: "all" | "index";
      confirmWxid?: string;
      password?: string;
    }
  ) =>
    deleteJson<ApiBaseResponse & { scope?: "all" | "index" }>("/api/wx/del", {
      w,
      scope: opts?.scope ?? "all",
      confirm_wxid: opts?.confirmWxid ?? "",
      ...(opts?.password ? { password: opts.password } : {}),
    }),

  // ---- 统一备份与传回手机 ----
  getBackupStatus: (w: string, opts?: { includeSessions?: boolean; includeHistory?: boolean }) => {
    const inc: string[] = [];
    if (opts?.includeSessions) inc.push("sessions");
    if (opts?.includeHistory) inc.push("history");
    return requestJson<BackupStatusResponse>(
      `/api/wx/backup?${qs({ w, include: inc.length > 0 ? inc.join(",") : undefined })}`
    );
  },
  startBackup: (params: {
    w: string;
    sessionIds?: string[];
    mode?: "full" | "incremental" | "selective";
    dateStart?: string;
    dateEnd?: string;
    syncExistingOnly?: boolean;
  }) =>
    postJson<ApiBaseResponse & { started?: boolean; state?: BackupProgressState }>(
      "/api/wx/backup",
      params
    ),
  cancelBackup: (w: string, opts?: { abortRemote?: boolean }) =>
    postJson<ApiBaseResponse & { state?: BackupProgressState }>("/api/wx/backup", {
      w,
      action: "cancel",
      ...(opts?.abortRemote ? { abortRemote: true } : {}),
    }),
  setAccountDbKey: (params: { w: string; passphrase?: string; rawKey?: string }) =>
    postJson<ApiBaseResponse & { verified_dbs?: number }>("/api/wx/backup", {
      w: params.w,
      action: "set_db_key",
      ...(params.passphrase ? { passphrase: params.passphrase } : {}),
      ...(params.rawKey ? { rawKey: params.rawKey } : {}),
    }),

  getRestoreStatus: (w: string, opts?: { includeReadiness?: boolean; includeSessions?: boolean }) => {
    const inc: string[] = [];
    if (opts?.includeReadiness) inc.push("readiness");
    if (opts?.includeSessions) inc.push("sessions");
    return requestJson<RestoreStatusResponse>(
      `/api/wx/restore?${qs({ w, include: inc.length > 0 ? inc.join(",") : undefined })}`
    );
  },
  startRestore: (w: string, sessions?: string[]) =>
    postJson<RestoreStatusResponse>("/api/wx/restore", {
      w,
      ...(sessions && sessions.length > 0 ? { sessions } : {}),
    }),
  cancelRestore: (w: string) =>
    postJson<RestoreStatusResponse>("/api/wx/restore", { w, action: "cancel" }),

  // ---- 统一访问密码 ----
  havePwd: (w: string) =>
    requestJson<ApiBaseResponse & { isok: boolean }>(`/api/pwd?${qs({ w })}`),
  validPwd: (w: string, pwd: string) =>
    postJson<ApiBaseResponse & { isok: boolean }>("/api/pwd", { action: "valid", w, pwd }),
  setPwd: (wxid: string, currentPwd: string, nextPwd: string) =>
    postJson<ApiBaseResponse & { isok: boolean }>("/api/pwd", {
      action: "set",
      w: wxid,
      pwd1: currentPwd,
      pwd2: nextPwd,
    }),

  // ---- 聊天 / 媒体库 / 通讯录 / 搜索 ----
  getSessList: (
    w: string,
    page = 1,
    size = 100,
    opts?: { type?: string; q?: string; sort?: string }
  ) =>
    requestJson<ApiBaseResponse & { total: number; sess: ChatSession[] }>(
      `/api/msg/sess_list?${qs({
        w,
        page,
        size,
        type: opts?.type,
        q: opts?.q,
        sort: opts?.sort,
      })}`
    ),
  getSessChat: (
    w: string,
    sess: string,
    page = 1,
    size = 200,
    opts?: {
      category?: string;
      q?: string;
      sender?: string;
      date?: string;
      dateStart?: string;
      dateEnd?: string;
      order?: "asc" | "desc";
      locateId?: string;
      tail?: boolean;
      cursorTime?: number;
      cursorRowid?: number;
      direction?: "before" | "after";
      include?: Array<"dates" | "members">;
    }
  ) =>
    requestJson<
      ApiBaseResponse & {
        total: number;
        page?: number;
        start_page?: number;
        end_page?: number;
        located?: boolean;
        located_index?: number;
        chats: ChatMessage[];
        name?: string;
        remark?: string;
        isgroup?: boolean;
        member_count?: number;
        type_counts?: Record<string, number>;
        dates?: SessionDateCount[];
        members?: GroupMemberItem[];
      }
    >(
      `/api/msg/sess_chat?${qs({
        w,
        sess,
        page,
        size,
        category: opts?.category,
        q: opts?.q,
        sender: opts?.sender,
        date: opts?.date,
        date_start: opts?.dateStart,
        date_end: opts?.dateEnd,
        order: opts?.order,
        locate_id: opts?.locateId,
        tail: opts?.tail ? "1" : undefined,
        cursor_time: opts?.cursorTime,
        cursor_rowid: opts?.cursorRowid,
        direction: opts?.direction,
        include: opts?.include && opts.include.length > 0 ? opts.include.join(",") : undefined,
      })}`
    ),
  getFriendList: (w: string, t = 1, page = 1, size = 100, q?: string) =>
    requestJson<ApiBaseResponse & { total: number; friends: ContactItem[] }>(
      `/api/msg/friend_list?${qs({ w, t, page, size, q })}`
    ),
  searchMessages: (
    w: string,
    opts: {
      q?: string;
      sess?: string;
      category?: string;
      dateStart?: string;
      dateEnd?: string;
      page?: number;
      size?: number;
      signal?: AbortSignal;
    }
  ) =>
    requestJson<ApiBaseResponse & { total: number; chats: ChatMessage[] }>(
      `/api/msg/search?${qs({
        w,
        q: opts.q,
        sess: opts.sess,
        category: opts.category,
        date_start: opts.dateStart,
        date_end: opts.dateEnd,
        page: opts.page ?? 1,
        size: opts.size ?? 80,
      })}`,
      opts.signal ? { signal: opts.signal } : undefined
    ),
  deleteArchiveTarget: (w: string, sess: string, id?: string) =>
    deleteJson<ApiBaseResponse>("/api/msg/delete", {
      w,
      sess,
      ...(id ? { id } : {}),
    }),
  getMediaGallery: (
    w: string,
    opts?: { category?: string; sess?: string; q?: string; page?: number; size?: number }
  ) =>
    requestJson<
      ApiBaseResponse & {
        total: number;
        items: ChatMessage[];
        counts: Record<string, number>;
      }
    >(
      `/api/msg/media?${qs({
        w,
        category: opts?.category,
        sess: opts?.sess,
        q: opts?.q,
        page: opts?.page ?? 1,
        size: opts?.size ?? 100,
      })}`
    ),
  toggleStarMessage: (w: string, sess: string, id: string) =>
    postJson<ApiBaseResponse & { starred?: boolean }>("/api/msg/star", {
      w,
      sess,
      id,
    }),
  getFilePreview: (
    params: { w: string; sess: string; id: string },
    signal?: AbortSignal
  ) =>
    requestJson<FilePreviewResponse>(
      `/api/msg/file_preview?${qs({
        w: params.w,
        sess: params.sess,
        id: params.id,
      })}`,
      signal ? { signal } : undefined
    ),
  convertVideo: (
    params: {
      w: string;
      sess: string;
      id: string;
      format?: "mp4" | "webm";
      force?: boolean;
    },
    signal?: AbortSignal
  ) =>
    requestJson<VideoConvertResponse>(
      `/api/msg/convert_video?${qs({
        w: params.w,
        sess: params.sess,
        id: params.id,
        format: params.format ?? detectPreferredVideoFormat(),
        force: params.force ? "1" : undefined,
      })}`,
      signal ? { signal } : undefined
    ),
  convertVoice: (
    params: {
      w: string;
      sess: string;
      id: string;
      force?: boolean;
    },
    signal?: AbortSignal
  ) =>
    requestJson<VoiceConvertResponse>(
      `/api/msg/convert_voice?${qs({
        w: params.w,
        sess: params.sess,
        id: params.id,
        force: params.force ? "1" : undefined,
      })}`,
      signal ? { signal } : undefined
    ),

  // ---- 导出聊天记录（一次性流式下载票据，零前端内存驻留） ----
  previewExport: (payload: ExportChatPayload, signal?: AbortSignal) =>
    postJson<ExportPreviewResponse>("/api/msg/export", { ...payload, preview: true }, signal),
  exportChatRecords: async (
    payload: ExportChatPayload
  ): Promise<{ filename: string; sessionCount: number; messageCount: number }> => {
    const ticketRes = await postJson<
      ApiBaseResponse & {
        ticket?: string;
        download_url?: string;
        filename?: string;
        session_count?: number;
        message_count?: number;
      }
    >("/api/msg/export", {
      ...payload,
      create_ticket: true,
    });
    if (ticketRes.code !== 1 || !ticketRes.download_url) {
      throw new Error(ticketRes.msg || "创建导出流式下载链接失败");
    }
    const filename = ticketRes.filename || `amicite_export.${payload.format}`;
    triggerFileDownload(ticketRes.download_url, filename);
    return {
      filename,
      sessionCount: ticketRes.session_count ?? 0,
      messageCount: ticketRes.message_count ?? 0,
    };
  },

  exportMigrationPackage: async (
    w: string,
    options?: { includeMedia?: boolean }
  ): Promise<{ filename: string }> => {
    const includeMedia = options?.includeMedia === false ? 0 : 1;
    const preflight = await requestJson<ApiBaseResponse & { filename?: string }>(
      `/api/backup/export_package?${qs({ w, include_media: includeMedia, check: 1 })}`
    );
    if (preflight.code !== 1) {
      throw new Error(preflight.msg || "导出迁移包预检失败");
    }
    const filename = preflight.filename || `amicite_migration_${w}.tar.gz`;
    const downloadUrl = `/api/backup/export_package?${qs({ w, include_media: includeMedia })}`;
    triggerFileDownload(downloadUrl, filename);
    return { filename };
  },

  importMigrationPackage: (
    file: File,
    options?: {
      wxid?: string;
      nickname?: string;
      async?: boolean;
      onProgress?: (pct: number) => void;
    }
  ): Promise<ImportArchiveResponse> =>
    new Promise((resolve, reject) => {
      const query = qs({
        wxid: options?.wxid?.trim() || undefined,
        nickname: options?.nickname?.trim() || undefined,
        async: options?.async ? "1" : undefined,
      });
      const url = query
        ? `/api/backup/import_package?${query}`
        : "/api/backup/import_package";
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/octet-stream");

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          options?.onProgress?.(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
        }
      };

      xhr.onload = () => {
        options?.onProgress?.(100);
        let body: ImportArchiveResponse & {
          detail?: string;
          need_pwd?: boolean;
          wxid?: string;
        } = {
          code: xhr.status,
          msg: "",
        };
        try {
          body = JSON.parse(xhr.responseText || "{}") as typeof body;
        } catch {
          // ignore non-json response
        }

        if (xhr.status === 401) {
          if (body.need_pwd && body.wxid && typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent(NEED_PWD_EVENT, { detail: { wxid: body.wxid } })
            );
          }
          reject(new Error(body.detail || body.msg || "需要输入访问密码解锁此账号"));
          return;
        }

        if (xhr.status < 200 || xhr.status >= 300 || body.code !== 1) {
          reject(new Error(body.detail || body.msg || `导入失败 (HTTP ${xhr.status})`));
          return;
        }
        resolve(body);
      };

      xhr.onerror = () => reject(new Error("网络异常，导入请求中断"));
      xhr.onabort = () => reject(new Error("已取消导入"));
      xhr.send(file);
    }),

  getImportJob: (jobId: string) =>
    requestJson<ImportArchiveJobResponse>(
      `/api/backup/import_job?${qs({ id: jobId })}`
    ),

  scanWxBackupFolder: (folderPath: string) =>
    postJson<WxBackupScanResponse>("/api/backup/wxbackup/scan", {
      path: folderPath.trim(),
    }),

  importWxBackupFolder: (params: {
    path: string;
    wxids?: string[];
    media_mode?: "copy" | "reference";
    async?: boolean;
  }) =>
    postJson<WxBackupImportResponse>("/api/backup/wxbackup/import", {
      path: params.path.trim(),
      wxids: params.wxids,
      media_mode: params.media_mode ?? "copy",
      ...(params.async ? { async: true } : {}),
    }),

  // ---- 统一数据分析与年度报告 ----
  getAnalytics: (
    w: string,
    opts?: {
      year?: string;
      scope?: "all" | "dm" | "group";
      refresh?: boolean;
      includeYears?: boolean;
      includeYearly?: boolean;
      reportYear?: string;
      stats?: boolean;
    }
  ) => {
    const inc: string[] = [];
    if (opts?.includeYears) inc.push("years");
    if (opts?.includeYearly) inc.push("yearly");
    return requestJson<YearlyStatsSummary & { years?: string[]; info?: YearlyReportDetail }>(
      `/api/analytics?${qs({
        w,
        year: opts?.year,
        scope: opts?.scope,
        refresh: opts?.refresh ? 1 : undefined,
        include: inc.length > 0 ? inc.join(",") : undefined,
        report_year: opts?.reportYear,
        stats: opts?.stats === false ? 0 : undefined,
      })}`
    );
  },

  // ---- 运行日志 ----
  getAppLogs: (
    opts?: {
      level?: string;
      source?: string;
      q?: string;
      limit?: number;
    },
    signal?: AbortSignal
  ) =>
    requestJson<AppLogsResponse>(
      `/api/app/logs?${qs({
        level: opts?.level,
        source: opts?.source,
        q: opts?.q,
        limit: opts?.limit,
      })}`,
      signal ? { signal } : undefined
    ),
  clearAppLogs: () => deleteJson<ApiBaseResponse>("/api/app/logs"),
};

export function isAccountOnline(
  acc: Pick<WxAccount, "conn_state" | "status"> | null | undefined
): boolean {
  if (!acc) return false;
  if (acc.conn_state) {
    return acc.conn_state === "online";
  }
  return Boolean(acc.status);
}

export function extractRestoreReadiness(res: RestoreStatusResponse): RestoreReadinessResponse {
  return {
    code: res.code,
    msg: res.msg,
    bridge_configured: Boolean(res.bridge_configured),
    account_online: Boolean(res.account_online),
    remote_data_ready: res.remote_data_ready,
    remote_sessions_count: res.remote_sessions_count ?? 0,
    local_sessions_count: res.local_sessions_count ?? 0,
    local_messages_count: res.local_messages_count ?? 0,
    unavailable_reason: res.unavailable_reason,
  };
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function toUtc8Date(sec: number): Date {
  return new Date((sec + UTC8_OFFSET_SEC) * 1000);
}

export function formatUnixTime(sec?: number): string {
  if (!sec || sec <= 0) return "暂无";
  const d = toUtc8Date(sec);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${y}/${m}/${day} ${hh}:${mm}`;
}

export function formatUnixTimeWithSeconds(sec?: number): string {
  if (!sec || sec <= 0) return "暂无";
  const d = toUtc8Date(sec);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${y}/${m}/${day} ${hh}:${mm}:${ss}`;
}

export function formatDateOnly(sec?: number): string {
  if (!sec || sec <= 0) return "";
  const d = toUtc8Date(sec);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function buildMessageFileRawUrl(params: {
  w: string;
  sess: string;
  id: string;
  download?: boolean;
}): string {
  return `/api/msg/file_raw?${qs({
    w: params.w,
    sess: params.sess,
    id: params.id,
    download: params.download ? "1" : undefined,
  })}`;
}

export function formatClockOnly(sec?: number): string {
  if (!sec || sec <= 0) return "";
  const d = toUtc8Date(sec);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function formatEta(ms?: number): string {
  if (!ms || ms <= 0) return "";
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `约 ${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `约 ${min} 分 ${rem} 秒` : `约 ${min} 分钟`;
}
