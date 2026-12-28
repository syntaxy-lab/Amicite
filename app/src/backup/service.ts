import type { AccountDb } from "../db/accountDb.js";
import { runAccountQuery } from "../db/accountQueryWorker.js";
import { Readable } from "node:stream";
import type { AppConfig } from "../core/config.js";
import {
  formatDateTimeCN,
  formatDateYMD,
  isDefinitePersonalWxid,
  isGroupWxid,
  messageTypeLabel,
} from "../db/helpers.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type {
  BackupHistoryItem,
  FileMessageMeta,
} from "../db/types.js";
import type { ExportOptions } from "./exportTypes.js";
import {
  formatExportSenderName,
  streamCsvExport,
  streamHtmlExport,
  streamJsonExport,
  streamTxtExport,
} from "./exporters.js";

export type { ExportOptions };

/**
 * 归档查询与流式导出应用服务：
 * 专注提供只读会话/消息/通讯录/多媒体/统计检索、消息删除/收藏切换与流式多格式导出（状态协调已统一收口至 BackupCoordinator）。
 */
export class BackupService {
  private readonly cfg: AppConfig;
  private readonly store: SqliteStore;

  constructor(cfg: AppConfig, store: SqliteStore) {
    this.cfg = cfg;
    this.store = store;
  }

  private resolveAccountDb(wxid: string): AccountDb | undefined {
    return this.store.findAccountDb(wxid);
  }

  getAccountSummary(wxid: string): {
    have_chat: boolean;
    last_time: number;
    last_size: number;
    backup_sessions_count: number;
    backup_messages_count: number;
    backup_status: number;
    backup_proc: number;
    backup_msg: string;
  } {
    const db = this.store.findAccountDb(wxid);
    const summary = db?.getSummary();
    const sessCount = summary?.sessions_count ?? 0;
    const msgCount = summary?.messages_count ?? 0;
    return {
      have_chat: sessCount > 0,
      last_time: summary?.last_time ?? 0,
      last_size: summary?.last_size ?? 0,
      backup_sessions_count: sessCount,
      backup_messages_count: msgCount,
      backup_status: 0,
      backup_proc: 0,
      backup_msg: "",
    };
  }

  getBackupHistory(wxid: string): BackupHistoryItem[] {
    return this.store.findAccountDb(wxid)?.getBackupHistory(30) ?? [];
  }

  async getSessionList(
    wxid: string,
    opts: { page?: number; size?: number; type?: string; q?: string; sort?: string } = {}
  ) {
    const db = this.resolveAccountDb(wxid);
    if (!db) return { total: 0, sess: [] };
    return db.querySessionList(opts);
  }

  async getSessionMessages(
    wxid: string,
    sessWxid: string,
    opts: {
      page?: number;
      size?: number;
      msgType?: number | string;
      category?: string;
      q?: string;
      sender?: string;
      date?: string;
      dateStart?: string;
      dateEnd?: string;
      starred?: boolean;
      order?: "asc" | "desc";
      locateId?: string;
      tail?: boolean;
      cursorTime?: number;
      cursorRowid?: number;
      direction?: "before" | "after";
      include?: Array<"dates" | "members">;
    } = {}
  ) {
    const db = this.resolveAccountDb(wxid);
    const includes = new Set(opts.include ?? []);
    if (!db) {
      return {
        total: 0,
        page: 1,
        start_page: 1,
        end_page: 1,
        located: false,
        located_index: -1,
        chats: [],
        name: "",
        remark: "",
        isgroup: false,
        type_counts: {} as Record<string, number>,
        ...(includes.has("dates") ? { dates: [] } : {}),
        ...(includes.has("members") ? { members: [] } : {}),
      };
    }

    const dates = includes.has("dates")
      ? db.querySessionDates(sessWxid || undefined)
      : undefined;
    const members =
      includes.has("members") && sessWxid
        ? isDefinitePersonalWxid(sessWxid)
          ? []
          : db.queryGroupMembers(sessWxid)
        : undefined;

    if (opts.size === 0) {
      return {
        total: 0,
        page: 1,
        start_page: 1,
        end_page: 1,
        located: false,
        located_index: -1,
        chats: [],
        name: "",
        remark: "",
        isgroup: isGroupWxid(sessWxid),
        type_counts: {} as Record<string, number>,
        ...(dates !== undefined ? { dates } : {}),
        ...(members !== undefined ? { members } : {}),
      };
    }

    const res = db.queryMessages(sessWxid, opts);
    return {
      ...res,
      ...(dates !== undefined ? { dates } : {}),
      ...(members !== undefined ? { members } : {}),
    };
  }

  async getFriends(
    wxid: string,
    opts: { type?: number; page?: number; size?: number; q?: string } = {}
  ) {
    const db = this.resolveAccountDb(wxid);
    if (!db) return { total: 0, friends: [] };
    return db.queryFriends(opts);
  }

  async searchGlobal(
    wxid: string,
    opts: {
      q?: string;
      sess?: string;
      category?: string;
      dateStart?: string;
      dateEnd?: string;
      page?: number;
      size?: number;
    } = {}
  ) {
    const db = this.resolveAccountDb(wxid);
    if (!db) return { total: 0, chats: [] };
    using _lease = this.store.leaseAccountDb(wxid, db);
    return await runAccountQuery(db, "searchGlobal", opts);
  }

  async getMediaGallery(
    wxid: string,
    opts: { category?: string; sess?: string; q?: string; page?: number; size?: number } = {}
  ) {
    const db = this.resolveAccountDb(wxid);
    if (!db) {
      return {
        total: 0,
        items: [],
        counts: { all: 0, image: 0, video: 0, file: 0, voice: 0, link: 0, location: 0 },
      };
    }
    return db.queryMediaGallery(opts);
  }

  toggleStarMessage(wxid: string, sessWxid: string, msgId: string): { ok: boolean; starred: boolean } {
    const db = this.store.findAccountDb(wxid);
    if (!db || !db.hasMessage(sessWxid, msgId)) {
      return { ok: false, starred: false };
    }
    const starred = this.store.toggleStar(wxid, sessWxid, msgId);
    return { ok: true, starred };
  }

  getVoiceMeta(wxid: string, sessWxid: string, msgIdOrNewIds: string) {
    const db = this.store.findAccountDb(wxid);
    return db ? db.findVoiceMeta(sessWxid, msgIdOrNewIds) : null;
  }

  getFileMessageMeta(wxid: string, sessWxid: string, msgId: string): FileMessageMeta | null {
    const db = this.resolveAccountDb(wxid);
    return db ? db.findFileMessageMeta(sessWxid, msgId) : null;
  }

  saveVoiceMediaUrl(
    wxid: string,
    sessWxid: string,
    msgIdOrNewIds: string,
    mediaUrl: string
  ): boolean {
    const db = this.store.findAccountDb(wxid);
    return db ? db.updateMessageMediaUrl(sessWxid, msgIdOrNewIds, mediaUrl) : false;
  }

  async deleteSession(wxid: string, sessWxid: string): Promise<boolean> {
    this.store.clearSessionStars(wxid, sessWxid);
    const db = this.store.findAccountDb(wxid);
    return db ? db.deleteSession(sessWxid) : false;
  }

  async deleteMessage(wxid: string, sessWxid: string, msgId: string): Promise<boolean> {
    this.store.removeStar(wxid, sessWxid, msgId);
    const db = this.store.findAccountDb(wxid);
    return db ? db.deleteMessage(sessWxid, msgId) : false;
  }

  async getAnalytics(
    wxid: string,
    opts: { year?: string; scope?: "all" | "dm" | "group"; refresh?: boolean } = {}
  ) {
    const db = this.resolveAccountDb(wxid);
    if (!db) {
      return {
        session_count: 0,
        message_count: 0,
        friend_count: 0,
        group_count: 0,
        wecom_count: 0,
        official_count: 0,
        male_friend_count: 0,
        female_friend_count: 0,
        send_count: 0,
        receive_count: 0,
        active_days: 0,
        avg_daily_messages: 0,
        longest_streak_days: 0,
        total_media_bytes: 0,
        total_chars: 0,
        first_msg_time: 0,
        last_msg_time: 0,
        msg_type_count: "{}",
        msg_type_breakdown: [],
        monthly_trend: [],
        hourly_distribution: Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 })),
        peak_hour: 0,
        persona_tag: "暂无数据",
        weekday_distribution: ["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map(
          (label, idx) => ({ weekday: idx + 1, label, count: 0 })
        ),
        top_sessions: [],
        top_keywords: [],
        available_years: [] as string[],
      };
    }

    using _lease = this.store.leaseAccountDb(wxid, db);
    return (await runAccountQuery(db, "queryAnalytics", opts)).analytics;
  }

  async getYears(wxid: string): Promise<string[]> {
    const db = this.store.findAccountDb(wxid);
    if (!db) return [];
    using _lease = this.store.leaseAccountDb(wxid, db);
    return await runAccountQuery(db, "queryAvailableYears");
  }

  async getYearlyInfo(wxid: string, year: string, scope: "all" | "dm" | "group" = "all") {
    const db = this.resolveAccountDb(wxid);
    if (!db) return null;
    using _lease = this.store.leaseAccountDb(wxid, db);
    return await runAccountQuery(db, "queryYearlyInfo", year, scope);
  }

  async previewExport(opts: ExportOptions) {
    const db = this.resolveAccountDb(opts.wxid);
    if (!db) return { session_count: 0, message_count: 0, sample: [] };

    using _lease = this.store.leaseAccountDb(opts.wxid, db);
    const { sessions, totalMessages } = await runAccountQuery(db, "countExportMessages", opts);
    const sample: Array<{
      session_name: string;
      time: string;
      sender: string;
      type: string;
      content: string;
    }> = [];

    for (const s of sessions.slice(0, 2)) {
      let taken = 0;
      for (const m of db.iterateExportSessionMessages(s.wxid, opts)) {
        sample.push({
          session_name: s.name,
          time: formatDateTimeCN(m.create_time),
          sender: formatExportSenderName(m),
          type: messageTypeLabel(m),
          content: m.content,
        });
        taken += 1;
        if (taken >= 3 || sample.length >= 5) break;
      }
      if (sample.length >= 5) break;
    }

    return {
      session_count: sessions.length,
      message_count: totalMessages,
      sample: sample.slice(0, 5),
    };
  }

  private resolveAccountName(wxid: string): string {
    const localUser = this.store.getUser(wxid);
    return localUser?.nickname || wxid;
  }

  async summarizeExport(opts: ExportOptions) {
    const db = this.resolveAccountDb(opts.wxid);
    using _lease = db && this.store.leaseAccountDb(opts.wxid, db);
    const { sessions, totalMessages } = db
      ? await runAccountQuery(db, "countExportMessages", opts)
      : { sessions: [], totalMessages: 0 };
    const format = opts.format;
    const stamp = formatDateYMD(Math.floor(Date.now() / 1000)).replace(/-/g, "");
    const rawSafeScope =
      sessions.length === 1 && sessions[0]
        ? sessions[0].name
            .replace(/[^\w\u4e00-\u9fa5-]+/g, "_")
            .replace(/^_+|_+$/g, "")
            .slice(0, 24)
        : `${sessions.length}个会话`;
    const safeScope = rawSafeScope || "chat";
    return {
      filename: `amicite_${safeScope}_${stamp}.${format}`,
      session_count: sessions.length,
      message_count: totalMessages,
      sessions,
    };
  }

  /**
   * 游标流式导出（HTML / TXT / CSV / JSON）：
   * 使用 SQLite iterate() 分块写入 Readable 流，导出百万级消息时内存始终维持在常数级别。
   */
  async generateExportStream(opts: ExportOptions): Promise<{
    filename: string;
    contentType: string;
    stream: Readable;
    session_count: number;
    message_count: number;
  }> {
    const db = this.resolveAccountDb(opts.wxid);
    using _lease = db && this.store.leaseAccountDb(opts.wxid, db);
    const {
      filename,
      session_count,
      message_count: totalMessages,
      sessions,
    } = await this.summarizeExport(opts);
    const accountName = this.resolveAccountName(opts.wxid);
    const includeWxid = Boolean(opts.includeWxid);
    const format = opts.format;

    const mediaCacheDir = this.store.getAccountMediaCacheDir(opts.wxid, this.cfg.mediaCacheDir);
    async function* generateChunks(): AsyncGenerator<string> {
      if (!db) {
        if (format === "json") {
          yield JSON.stringify({ summary: { session_count: 0, message_count: 0 }, sessions: [] });
        }
        return;
      }

      if (format === "json") {
        yield* streamJsonExport(db, opts, accountName, sessions, totalMessages, includeWxid);
      } else if (format === "csv") {
        yield* streamCsvExport(db, opts, sessions, includeWxid);
      } else if (format === "txt") {
        yield* streamTxtExport(db, opts, accountName, sessions, totalMessages, includeWxid);
      } else {
        yield* streamHtmlExport(
          db,
          opts,
          accountName,
          sessions,
          totalMessages,
          includeWxid,
          mediaCacheDir
        );
      }
    }

    const contentTypeMap: Record<ExportOptions["format"], string> = {
      json: "application/json; charset=utf-8",
      csv: "text/csv; charset=utf-8",
      txt: "text/plain; charset=utf-8",
      html: "text/html; charset=utf-8",
    };

    const stream = Readable.from(generateChunks());
    if (db) stream.once("close", this.store.leaseAccountDb(opts.wxid, db).release);
    return {
      filename,
      contentType: contentTypeMap[format],
      stream,
      session_count,
      message_count: totalMessages,
    };
  }
}
