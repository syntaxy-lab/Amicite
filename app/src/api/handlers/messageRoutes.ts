import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AccountAuthManager } from "../../auth/accountAuth.js";
import type { BackupService, ExportOptions } from "../../backup/service.js";
import type { FileMessageMeta } from "../../db/types.js";
import { sendProblem } from "../../errors/appError.js";
import { buildFilePreviewPayload, serveMessageFileRaw } from "../../media/filePreview.js";
import { isAllowedExternalEmojiUrl } from "../../media/mediaServer.js";
import {
  preparePlayableVideo,
  serveResolvedVideoRaw,
  type VideoOutputFormat,
} from "../../media/videoTranscoder.js";
import {
  preparePlayableVoice,
  serveResolvedVoiceRaw,
} from "../../media/voiceTranscoder.js";
import { API_CODE } from "../../shared/constants.js";
import {
  extractAccountWxid,
  extractWxidFromBodyOrQuery,
  parseBoundedIntParam,
  parseCsvList,
  parseExportOptions,
  readBodyObject,
  requireAuthorizedWxid,
  type RouteContext,
  type RouteHandler,
} from "./shared.js";

const EXPORT_TICKET_TTL_MS = 60_000;
const MAX_EXPORT_TICKETS = 64;

interface ExportDownloadTicket {
  wxid: string;
  options: ExportOptions;
  expiresAt: number;
}

function resolveAuthorizedMessageMedia(
  req: FastifyRequest,
  reply: FastifyReply,
  auth: AccountAuthManager,
  backupService: BackupService
): {
  wxid: string;
  sess: string;
  id: string;
  q: Record<string, string | undefined>;
  meta: FileMessageMeta | null;
} | null {
  const q = req.query as Record<string, string | undefined>;
  const w = extractAccountWxid(req);
  const sess = (q.sess ?? "").trim();
  const id = (q.id ?? "").trim();
  if (!w || !sess || !id) {
    void sendProblem(reply, {
      status: 400,
      title: "请求参数错误",
      detail: "参数错误",
      errorCode: "BAD_PARAMS",
      legacyCode: API_CODE.BAD_PARAMS,
    });
    return null;
  }
  if (!auth.ensureAccess(req, reply, w)) return null;
  return {
    wxid: w,
    sess,
    id,
    q,
    meta: backupService.getFileMessageMeta(w, sess, id),
  };
}

export function createMessageAndAnalyticsRoutes(
  ctx: RouteContext
): Record<string, RouteHandler> {
  const { cfg, auth, backupService } = ctx;
  const exportTickets = new Map<string, ExportDownloadTicket>();

  const pruneExportTickets = (now = Date.now()) => {
    for (const [k, v] of exportTickets.entries()) {
      if (v.expiresAt <= now) {
        exportTickets.delete(k);
      }
    }
    while (exportTickets.size >= MAX_EXPORT_TICKETS) {
      const oldest = exportTickets.keys().next().value as string | undefined;
      if (!oldest) break;
      exportTickets.delete(oldest);
    }
  };

  const buildMediaResolveContext = (wxid: string) => {
    const accountStorageDir = ctx.store.getAccountStorageDir(wxid);
    const externalMediaRoot = ctx.store.getKV(`media_root:${wxid}`).trim();
    const accountCacheDir = ctx.store.getAccountMediaCacheDir(wxid, cfg.mediaCacheDir);
    const preferredDirs = [accountStorageDir, externalMediaRoot].filter(
      (d): d is string => Boolean(d && d.trim())
    );
    const resolveOpts = {
      preferredDirs,
      preferredCacheDir: accountCacheDir || undefined,
    };
    return {
      accountStorageDir,
      accountCacheDir,
      resolveReadableMedia: (url: string) =>
        ctx.mediaServer.resolveReadableLocalOrCachedFilePath(url, resolveOpts),
      ensureMediaCached: (url: string) =>
        ctx.mediaServer.ensureCachedFilePath(url, resolveOpts),
    };
  };

  const sendExportStream = (
    reply: Parameters<RouteHandler>[1],
    exported: Awaited<ReturnType<typeof backupService.generateExportStream>>,
    fmt: string
  ) => {
    const encodedName = encodeURIComponent(exported.filename);
    return reply
      .header("Content-Type", exported.contentType)
      .header(
        "Content-Disposition",
        `attachment; filename="amicite_export.${fmt}"; filename*=UTF-8''${encodedName}`
      )
      .header("X-Export-Sessions", String(exported.session_count))
      .header("X-Export-Messages", String(exported.message_count))
      .send(exported.stream);
  };

  return {
    "/api/msg/sess_list": async (req, reply) => {
      const w = extractAccountWxid(req);
      if (!w) return reply.send({ code: API_CODE.OK, msg: "ok", total: 0, sess: [] });
      if (!auth.ensureAccess(req, reply, w)) return;
      const q = req.query as Record<string, string | undefined>;
      const res = await backupService.getSessionList(w, {
        page: parseBoundedIntParam(q.page, 1, 1, 10000),
        size: parseBoundedIntParam(q.size, 50, 1, 500),
        type: q.type,
        q: q.q,
        sort: q.sort,
      });
      return reply.send({ code: API_CODE.OK, msg: "ok", ...res });
    },

    "/api/msg/sess_chat": async (req, reply) => {
      const w = extractAccountWxid(req);
      const q = req.query as Record<string, string | undefined>;
      const includes = (parseCsvList(q.include) ?? []).filter(
        (v): v is "dates" | "members" => v === "dates" || v === "members"
      );
      const isMetaOnly = q.size === "0" && includes.length > 0;
      if (!w || (!q.sess && !isMetaOnly)) {
        return reply.send({ code: API_CODE.OK, msg: "ok", total: 0, chats: [], type_counts: {} });
      }
      if (!auth.ensureAccess(req, reply, w)) return;
      const cursorTime = q.cursor_time !== undefined ? Number(q.cursor_time) : undefined;
      const cursorRowid = q.cursor_rowid !== undefined ? Number(q.cursor_rowid) : undefined;
      const direction =
        q.direction === "before" || q.direction === "after" ? q.direction : undefined;
      const res = await backupService.getSessionMessages(w, q.sess ?? "", {
        page: parseBoundedIntParam(q.page, 1, 1, 100000),
        size: q.size === "0" ? 0 : parseBoundedIntParam(q.size, 100, 1, 500),
        msgType: q.msg_type,
        category: q.category,
        q: q.q,
        sender: q.sender,
        date: q.date,
        dateStart: q.date_start,
        dateEnd: q.date_end,
        starred: q.starred === "1",
        order: q.order === "desc" ? "desc" : "asc",
        locateId: q.locate_id,
        tail: q.tail === "1",
        cursorTime: cursorTime !== undefined && Number.isFinite(cursorTime) ? cursorTime : undefined,
        cursorRowid:
          cursorRowid !== undefined && Number.isFinite(cursorRowid) ? cursorRowid : undefined,
        direction,
        include: includes,
      });
      return reply.send({ code: API_CODE.OK, msg: "ok", ...res });
    },

    "/api/msg/delete": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const body = readBodyObject(req);
      const w = extractWxidFromBodyOrQuery(req, body).trim();
      const sess = (typeof body.sess === "string" ? body.sess : q.sess ?? "").trim();
      const id = (typeof body.id === "string" ? body.id : q.id ?? "").trim();
      if (!w || !sess) {
        return sendProblem(reply, {
          status: 400,
          title: "请求参数错误",
          detail: "参数错误",
          errorCode: "BAD_PARAMS",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      if (!auth.ensureAccess(req, reply, w)) return;
      if (id) {
        await backupService.deleteMessage(w, sess, id);
      } else {
        await backupService.deleteSession(w, sess);
      }
      return reply.send({ code: API_CODE.OK, msg: "ok" });
    },

    "/api/msg/friend_list": async (req, reply) => {
      const w = extractAccountWxid(req);
      if (!w) return reply.send({ code: API_CODE.OK, msg: "ok", total: 0, friends: [] });
      if (!auth.ensureAccess(req, reply, w)) return;
      const q = req.query as Record<string, string | undefined>;
      const res = await backupService.getFriends(w, {
        type: parseBoundedIntParam(q.t, 1, 0, 100),
        page: parseBoundedIntParam(q.page, 1, 1, 10000),
        size: parseBoundedIntParam(q.size, 100, 1, 500),
        q: q.q,
      });
      return reply.send({ code: API_CODE.OK, msg: "ok", ...res });
    },

    "/api/msg/search": async (req, reply) => {
      const w = extractAccountWxid(req);
      if (!w) return reply.send({ code: API_CODE.OK, msg: "ok", total: 0, chats: [] });
      if (!auth.ensureAccess(req, reply, w)) return;
      const q = req.query as Record<string, string | undefined>;
      const res = await backupService.searchGlobal(w, {
        q: q.q || q.key || "",
        sess: q.sess,
        category: q.category,
        dateStart: q.date_start,
        dateEnd: q.date_end,
        page: parseBoundedIntParam(q.page, 1, 1, 10000),
        size: parseBoundedIntParam(q.size, 50, 1, 200),
      });
      return reply.send({ code: API_CODE.OK, msg: "ok", ...res });
    },

    "/api/msg/media": async (req, reply) => {
      const w = extractAccountWxid(req);
      if (!w) {
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          total: 0,
          items: [],
          counts: { all: 0, image: 0, video: 0, file: 0, voice: 0, link: 0, location: 0 },
        });
      }
      if (!auth.ensureAccess(req, reply, w)) return;
      const q = req.query as Record<string, string | undefined>;
      const res = await backupService.getMediaGallery(w, {
        category: q.category,
        sess: q.sess,
        q: q.q,
        page: parseBoundedIntParam(q.page, 1, 1, 10000),
        size: parseBoundedIntParam(q.size, 80, 1, 200),
      });
      return reply.send({ code: API_CODE.OK, msg: "ok", ...res });
    },

    "/api/msg/star": async (req, reply) => {
      const body = readBodyObject(req);
      const w = (typeof body.w === "string" && body.w) || extractAccountWxid(req);
      const sess = typeof body.sess === "string" ? body.sess : "";
      const id = typeof body.id === "string" ? body.id : "";
      if (!w || !sess || !id) {
        return sendProblem(reply, {
          status: 400,
          title: "请求参数错误",
          detail: "参数错误",
          errorCode: "BAD_PARAMS",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      if (!auth.ensureAccess(req, reply, w)) return;
      const res = backupService.toggleStarMessage(w, sess, id);
      if (!res.ok) {
        return sendProblem(reply, {
          status: 404,
          title: "消息不存在",
          detail: "消息不存在",
          errorCode: "MESSAGE_NOT_FOUND",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      return reply.send({ code: API_CODE.OK, msg: "ok", starred: res.starred });
    },

    "/api/msg/convert_video": async (req, reply) => {
      const resolved = resolveAuthorizedMessageMedia(req, reply, auth, backupService);
      if (!resolved) return;
      const format: VideoOutputFormat = resolved.q.format === "webm" ? "webm" : "mp4";
      const force = resolved.q.force === "1" || resolved.q.force === "true";
      const mediaCtx = buildMediaResolveContext(resolved.wxid);
      try {
        const payload = await preparePlayableVideo({
          wxid: resolved.wxid,
          sess: resolved.sess,
          id: resolved.id,
          meta: resolved.meta,
          localMediaDir: mediaCtx.accountStorageDir || cfg.localMediaDir,
          mediaCacheDir: mediaCtx.accountCacheDir,
          resolveReadableMedia: mediaCtx.resolveReadableMedia,
          ensureMediaCached: mediaCtx.ensureMediaCached,
          format,
          force,
        });
        return reply.send({ code: API_CODE.OK, msg: "ok", ...payload });
      } catch (err) {
        const message = err instanceof Error ? err.message : "视频解码失败";
        return reply.send({
          code: API_CODE.VIDEO_CONVERT_FAILED,
          msg: message,
          available: false,
          play_url: "",
          download_url: "",
          codec: "unknown",
          transcoded: false,
          cached: false,
          format,
          mime_type: format === "webm" ? "video/webm" : "video/mp4",
          thumb_url: resolved.meta?.thumb_url || "",
          unavailable_reason: message,
        });
      }
    },

    "/api/msg/video_raw": async (req, reply) => {
      const resolved = resolveAuthorizedMessageMedia(req, reply, auth, backupService);
      if (!resolved) return reply;
      const format: VideoOutputFormat = resolved.q.format === "webm" ? "webm" : "mp4";
      const force = resolved.q.force === "1" || resolved.q.force === "true";
      const forceDownload = resolved.q.download === "1" || resolved.q.download === "true";
      const mediaCtx = buildMediaResolveContext(resolved.wxid);
      try {
        await serveResolvedVideoRaw(req, reply, {
          wxid: resolved.wxid,
          sess: resolved.sess,
          id: resolved.id,
          meta: resolved.meta,
          localMediaDir: mediaCtx.accountStorageDir || cfg.localMediaDir,
          mediaCacheDir: mediaCtx.accountCacheDir,
          resolveReadableMedia: mediaCtx.resolveReadableMedia,
          ensureMediaCached: mediaCtx.ensureMediaCached,
          format,
          force,
          forceDownload,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "视频流读取失败";
        if (!reply.sent) {
          sendProblem(reply, {
            status: 500,
            title: "视频流读取失败",
            detail: message,
            errorCode: "VIDEO_STREAM_FAILED",
            legacyCode: API_CODE.VIDEO_CONVERT_FAILED,
          });
        }
      }
      return reply;
    },

    "/api/msg/convert_voice": async (req, reply) => {
      const resolved = resolveAuthorizedMessageMedia(req, reply, auth, backupService);
      if (!resolved) return;
      const force = resolved.q.force === "1" || resolved.q.force === "true";
      const voiceMeta = backupService.getVoiceMeta(resolved.wxid, resolved.sess, resolved.id);
      const fileMeta =
        resolved.meta ??
        (voiceMeta ? backupService.getFileMessageMeta(resolved.wxid, resolved.sess, voiceMeta.id) : null);
      const mediaCtx = buildMediaResolveContext(resolved.wxid);
      try {
        const payload = await preparePlayableVoice({
          wxid: resolved.wxid,
          sess: resolved.sess,
          id: resolved.id,
          voiceMeta,
          fileMeta,
          mediaCacheDir: mediaCtx.accountCacheDir,
          resolveReadableMedia: mediaCtx.resolveReadableMedia,
          fetchUpstreamVoiceFallback: ctx.mediaServer.hasUpstream()
            ? (p) => ctx.mediaServer.fetchUpstreamVoiceFallback(p)
            : undefined,
          force,
        });
        return reply.send({ code: API_CODE.OK, msg: "ok", ...payload });
      } catch (err) {
        const message = err instanceof Error ? err.message : "语音解码失败";
        return reply.send({
          code: API_CODE.VOICE_CONVERT_FAILED,
          msg: message,
          available: false,
          play_url: "",
          download_url: "",
          codec: "unknown",
          transcoded: false,
          cached: false,
          format: "wav",
          mime_type: "audio/wav",
          unavailable_reason: message,
        });
      }
    },

    "/api/msg/voice_raw": async (req, reply) => {
      const resolved = resolveAuthorizedMessageMedia(req, reply, auth, backupService);
      if (!resolved) return reply;
      const force = resolved.q.force === "1" || resolved.q.force === "true";
      const forceDownload = resolved.q.download === "1" || resolved.q.download === "true";
      const voiceMeta = backupService.getVoiceMeta(resolved.wxid, resolved.sess, resolved.id);
      const fileMeta =
        resolved.meta ??
        (voiceMeta ? backupService.getFileMessageMeta(resolved.wxid, resolved.sess, voiceMeta.id) : null);
      const mediaCtx = buildMediaResolveContext(resolved.wxid);
      try {
        await serveResolvedVoiceRaw(req, reply, {
          wxid: resolved.wxid,
          sess: resolved.sess,
          id: resolved.id,
          voiceMeta,
          fileMeta,
          mediaCacheDir: mediaCtx.accountCacheDir,
          resolveReadableMedia: mediaCtx.resolveReadableMedia,
          fetchUpstreamVoiceFallback: ctx.mediaServer.hasUpstream()
            ? (p) => ctx.mediaServer.fetchUpstreamVoiceFallback(p)
            : undefined,
          force,
          forceDownload,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "音频流读取失败";
        if (!reply.sent) {
          sendProblem(reply, {
            status: 500,
            title: "音频流读取失败",
            detail: message,
            errorCode: "VOICE_STREAM_FAILED",
            legacyCode: API_CODE.VOICE_CONVERT_FAILED,
          });
        }
      }
      return reply;
    },

    "/api/msg/file_preview": async (req, reply) => {
      const resolved = resolveAuthorizedMessageMedia(req, reply, auth, backupService);
      if (!resolved) return;
      const mediaCtx = buildMediaResolveContext(resolved.wxid);
      const payload = await buildFilePreviewPayload({
        wxid: resolved.wxid,
        sess: resolved.sess,
        id: resolved.id,
        meta: resolved.meta,
        localMediaDir: mediaCtx.accountStorageDir || cfg.localMediaDir,
        mediaCacheDir: mediaCtx.accountCacheDir,
        resolveReadableMedia: mediaCtx.resolveReadableMedia,
        ensureMediaCached: mediaCtx.ensureMediaCached,
      });
      return reply.send({ code: API_CODE.OK, msg: "ok", ...payload });
    },

    "/api/msg/file_raw": async (req, reply) => {
      const resolved = resolveAuthorizedMessageMedia(req, reply, auth, backupService);
      if (!resolved) return reply;
      const mediaCtx = buildMediaResolveContext(resolved.wxid);
      await serveMessageFileRaw(req, reply, {
        wxid: resolved.wxid,
        sess: resolved.sess,
        id: resolved.id,
        meta: resolved.meta,
        localMediaDir: mediaCtx.accountStorageDir || cfg.localMediaDir,
        mediaCacheDir: mediaCtx.accountCacheDir,
        resolveReadableMedia: mediaCtx.resolveReadableMedia,
        ensureMediaCached: mediaCtx.ensureMediaCached,
        forceDownload: resolved.q.download === "1" || resolved.q.download === "true",
      });
      return reply;
    },

    "/api/msg/emoji_proxy": async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const w = extractAccountWxid(req).trim();
      if (w) {
        if (!auth.ensureAccess(req, reply, w)) return reply;
      } else if (!auth.ensureAdminAccess(req, reply)) {
        return reply;
      }
      const safeUrl = isAllowedExternalEmojiUrl(q.url);
      if (!safeUrl) {
        return sendProblem(reply, {
          status: 400,
          title: "不支持的表情链接",
          detail: "仅支持代理微信或腾讯表情 CDN 链接",
          errorCode: "INVALID_EMOJI_URL",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      const served = await ctx.mediaServer.tryProxyExternalEmoji(req, reply, safeUrl);
      if (!served) {
        return reply.code(404).send("Not Found");
      }
      return reply;
    },

    // 统一导出接口：支持 POST 预览、一次性流式下载票据 (create_ticket) 及直接流式下载
    "/api/msg/export": async (req, reply) => {
      if (req.method === "GET") {
        const q = req.query as Record<string, string | undefined>;
        const ticketId = (q.ticket ?? "").trim();
        if (ticketId) {
          pruneExportTickets();
          const ticket = exportTickets.get(ticketId);
          if (!ticket) {
            return sendProblem(reply, {
              status: 404,
              title: "导出链接已失效",
              detail: "导出下载票据不存在或已过期，请重新发起导出",
              errorCode: "EXPORT_TICKET_EXPIRED",
              legacyCode: API_CODE.BAD_PARAMS,
            });
          }
          if (!auth.ensureAccess(req, reply, ticket.wxid)) return;
          exportTickets.delete(ticketId);
          const exported = await backupService.generateExportStream(ticket.options);
          return sendExportStream(reply, exported, ticket.options.format);
        }

        const w = extractAccountWxid(req);
        if (!w) return reply.send({ code: API_CODE.OK, msg: "ok", time: 0 });
        if (!auth.ensureAccess(req, reply, w)) return;
        const fmt =
          q.format === "txt" || q.format === "csv" || q.format === "json" ? q.format : "html";
        const exported = await backupService.generateExportStream({
          wxid: w,
          sessionIds: parseCsvList(q.sessions || q.sess),
          format: fmt,
          dateStart: q.date_start,
          dateEnd: q.date_end,
          keyword: q.q,
        });
        return sendExportStream(reply, exported, fmt);
      }

      const w = requireAuthorizedWxid(req, reply, auth, { fromBody: true, statusCode: 400 });
      if (!w) return;
      const body = readBodyObject(req);
      if (body.preview === true) {
        const format: ExportOptions["format"] =
          body.format === "txt" || body.format === "csv" || body.format === "json"
            ? body.format
            : "html";
        const preview = await backupService.previewExport(parseExportOptions(w, body, format));
        return reply.send({ code: API_CODE.OK, msg: "ok", ...preview });
      }

      const fmt = body.format;
      if (fmt !== "html" && fmt !== "txt" && fmt !== "csv" && fmt !== "json") {
        return sendProblem(reply, {
          status: 400,
          title: "不支持的导出格式",
          detail: "不支持的导出格式",
          errorCode: "UNSUPPORTED_EXPORT_FORMAT",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      const opts = parseExportOptions(w, body, fmt);
      if (opts.dateStart && opts.dateEnd && opts.dateStart > opts.dateEnd) {
        return sendProblem(reply, {
          status: 400,
          title: "日期范围不合法",
          detail: "开始日期不能晚于结束日期",
          errorCode: "INVALID_DATE_RANGE",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      if (Array.isArray(opts.sessionIds) && opts.sessionIds.length === 0) {
        return sendProblem(reply, {
          status: 400,
          title: "未选择导出会话",
          detail: "请至少选择一个会话导出",
          errorCode: "EMPTY_SESSION_SELECTION",
          legacyCode: API_CODE.BAD_PARAMS,
        });
      }
      if (body.create_ticket === true) {
        pruneExportTickets();
        const summary = backupService.summarizeExport(opts);
        const ticket = `exp_${Date.now()}_${crypto.randomBytes(12).toString("hex")}`;
        exportTickets.set(ticket, {
          wxid: w,
          options: opts,
          expiresAt: Date.now() + EXPORT_TICKET_TTL_MS,
        });
        return reply.send({
          code: API_CODE.OK,
          msg: "ok",
          ticket,
          download_url: `/api/msg/export?ticket=${encodeURIComponent(ticket)}`,
          filename: summary.filename,
          session_count: summary.session_count,
          message_count: summary.message_count,
        });
      }
      const exported = await backupService.generateExportStream(opts);
      return sendExportStream(reply, exported, fmt);
    },

    // 统一数据分析与年度报告接口：支持 refresh=1、include=years,yearly 与 report_year
    "/api/analytics": async (req, reply) => {
      const w = extractAccountWxid(req);
      const q = req.query as Record<string, string | undefined>;
      if (w && !auth.ensureAccess(req, reply, w)) return;
      const scope = q.scope === "dm" || q.scope === "group" ? q.scope : "all";
      const refresh = q.refresh === "1" || q.refresh === "true";
      const includes = new Set(parseCsvList(q.include) ?? []);

      if (includes.has("yearly") && !includes.has("stats") && q.stats === "0") {
        const info = w
          ? await backupService.getYearlyInfo(w, q.report_year || q.year || "", scope)
          : null;
        return reply.send({ code: API_CODE.OK, msg: "ok", info: info ?? {} });
      }

      const data = await backupService.getAnalytics(w, { year: q.year, scope, refresh });
      const years =
        includes.has("years") && w ? await backupService.getYears(w) : data.available_years;
      const targetReportYear =
        q.report_year || (q.year && q.year !== "all" ? q.year : years?.[0] ?? "");
      const yearlyInfo =
        includes.has("yearly") && w && targetReportYear
          ? await backupService.getYearlyInfo(w, targetReportYear, scope)
          : undefined;

      return reply.send({
        code: API_CODE.OK,
        msg: "ok",
        time: Math.floor(Date.now() / 1000),
        ...data,
        ...(includes.has("years") ? { years: years ?? [] } : {}),
        ...(yearlyInfo !== undefined ? { info: yearlyInfo ?? {} } : {}),
      });
    },
  };
}
