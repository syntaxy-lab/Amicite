import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FileMessageMeta } from "../domain/entities.js";
import type {
  HttpByteStreamRequest,
  HttpByteStreamResponder,
} from "../domain/httpStream.js";
import { runFfmpegToAtomicTarget } from "./ffmpegRunner.js";
import {
  buildContentDisposition,
  type FileResolutionContext,
  resolveLocalOrCachedFilePathAsync,
} from "./filePreview.js";
import { sendFileWithRange } from "./mediaServer.js";

export type VideoOutputFormat = "mp4" | "webm";
export type DetectedVideoCodec = "h264" | "hevc" | "h264_high10" | "other" | "unknown";

export interface VideoConvertPayload {
  available: boolean;
  play_url: string;
  download_url: string;
  codec: DetectedVideoCodec;
  transcoded: boolean;
  cached: boolean;
  format: VideoOutputFormat;
  mime_type: string;
  duration?: number;
  file_name?: string;
  file_size?: number;
  thumb_url?: string;
  unavailable_reason?: string;
}

export interface VideoResolutionContext extends FileResolutionContext {
  format?: VideoOutputFormat;
  force?: boolean;
}

interface ResolvedVideoFile {
  available: boolean;
  filePath?: string;
  sourcePath?: string;
  codec: DetectedVideoCodec;
  transcoded: boolean;
  cached: boolean;
  format: VideoOutputFormat;
  mimeType: string;
  fileName: string;
  fileSize: number;
  unavailableReason?: string;
}

const HEAD_TAIL_SCAN_BYTES = 256 * 1024;
const TRANSCODE_TIMEOUT_MS = 180_000;

const inFlightTranscodes = new Map<string, Promise<string>>();

function getOutputMimeType(format: VideoOutputFormat, ext?: string): string {
  if (format === "webm") return "video/webm";
  if (ext === ".mov") return "video/quicktime";
  return "video/mp4";
}

function getSafeVideoFileName(
  meta: FileMessageMeta | null,
  id: string,
  format: VideoOutputFormat
): string {
  const raw = (meta?.file_name ?? "").trim();
  const base =
    raw && raw !== "[视频]" && !raw.startsWith("[") ? raw : `video_${id}.${format}`;
  return path.extname(base) ? base : `${base}.${format}`;
}

function buildVideoUrls(
  wxid: string,
  sess: string,
  id: string,
  format: VideoOutputFormat,
  force: boolean
): { playUrl: string; downloadUrl: string } {
  const playSp = new URLSearchParams({ w: wxid, sess, id, format });
  if (force) playSp.set("force", "1");
  const dlSp = new URLSearchParams({ w: wxid, sess, id, download: "1" });
  return {
    playUrl: `/api/msg/video_raw?${playSp.toString()}`,
    downloadUrl: `/api/msg/video_raw?${dlSp.toString()}`,
  };
}

function detectCodecInBuffer(buf: Buffer): DetectedVideoCodec | null {
  if (buf.includes("hvc1") || buf.includes("hev1")) {
    return "hevc";
  }

  const avcIdx = buf.indexOf("avc1");
  if (avcIdx >= 0) {
    const avccIdx = buf.indexOf("avcC", avcIdx);
    if (avccIdx >= 0 && avccIdx + 5 < buf.length) {
      const profileIdc = buf[avccIdx + 5];
      if (profileIdc === 110 || profileIdc === 122 || profileIdc === 244) {
        return "h264_high10";
      }
    }
    return "h264";
  }

  if (
    buf.includes("vp08") ||
    buf.includes("vp09") ||
    buf.includes("av01") ||
    buf.includes("mp4v") ||
    buf.includes("dvh1") ||
    buf.includes("dvhe")
  ) {
    return "other";
  }

  return null;
}

async function readExactSliceAsync(
  fh: fs.promises.FileHandle,
  position: number,
  length: number
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(buf, offset, length - offset, position + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === length ? buf : buf.subarray(0, offset);
}

/**
 * 异步轻量探测 MP4/MOV 视频轨编码（仅读取文件首尾片段，不阻塞 Node.js 主线程事件循环）。
 * 微信导出视频大多为 HEVC (hvc1/hev1) 或 H.264 (avc1)。
 */
export async function inspectMp4VideoCodecAsync(filePath: string): Promise<DetectedVideoCodec> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size <= 0) return "unknown";

    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".mkv" || ext === ".avi" || ext === ".flv" || ext === ".wmv" || ext === ".ts") {
      return "other";
    }

    fh = await fs.promises.open(filePath, "r");
    const headLen = Math.min(stat.size, HEAD_TAIL_SCAN_BYTES);
    const headBuf = await readExactSliceAsync(fh, 0, headLen);

    if (
      headBuf.length >= 4 &&
      headBuf[0] === 0x1a &&
      headBuf[1] === 0x45 &&
      headBuf[2] === 0xdf &&
      headBuf[3] === 0xa3
    ) {
      return "other";
    }

    const headCodec = detectCodecInBuffer(headBuf);
    if (headCodec) return headCodec;

    if (stat.size > headLen) {
      const tailOffset = Math.max(headLen, stat.size - HEAD_TAIL_SCAN_BYTES);
      const tailLen = stat.size - tailOffset;
      if (tailLen > 0) {
        const tailBuf = await readExactSliceAsync(fh, tailOffset, tailLen);
        const tailCodec = detectCodecInBuffer(tailBuf);
        if (tailCodec) return tailCodec;
      }
    }

    return "unknown";
  } catch {
    return "unknown";
  } finally {
    if (fh !== undefined) {
      await fh.close().catch(() => undefined);
    }
  }
}

async function resolveSourceVideoFile(ctx: FileResolutionContext): Promise<{
  ok: boolean;
  filePath?: string;
  reason?: string;
}> {
  const mediaUrl = (ctx.meta?.media_url ?? "").trim();
  if (!mediaUrl) {
    return {
      ok: false,
      reason: "当前备份仅保存了视频封面，未包含原始视频文件",
    };
  }

  const localPath = await resolveLocalOrCachedFilePathAsync(ctx);
  if (localPath) {
    return { ok: true, filePath: localPath };
  }

  return {
    ok: false,
    reason: "视频原文件暂未缓存在本地，无法在线播放",
  };
}

function runFfmpegTranscode(
  inputPath: string,
  outputPath: string,
  format: VideoOutputFormat
): Promise<void> {
  return runFfmpegToAtomicTarget({
    outputPath,
    outputExt: format,
    timeoutMs: TRANSCODE_TIMEOUT_MS,
    label: "视频",
    minValidBytes: 1,
    buildArgs: (tmpPath) =>
      format === "webm"
        ? [
            "-y",
            "-i",
            inputPath,
            "-c:v",
            "libvpx",
            "-deadline",
            "realtime",
            "-cpu-used",
            "4",
            "-crf",
            "28",
            "-b:v",
            "1M",
            "-pix_fmt",
            "yuv420p",
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:a",
            "libopus",
            "-b:a",
            "96k",
            "-f",
            "webm",
            tmpPath,
          ]
        : [
            "-y",
            "-i",
            inputPath,
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "23",
            "-pix_fmt",
            "yuv420p",
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            tmpPath,
          ],
  });
}

async function resolvePlayableVideo(ctx: VideoResolutionContext): Promise<ResolvedVideoFile> {
  const format: VideoOutputFormat = ctx.format === "webm" ? "webm" : "mp4";
  const force = Boolean(ctx.force);
  const { meta, id } = ctx;
  const fallbackName = getSafeVideoFileName(meta, id, format);

  if (!meta) {
    return {
      available: false,
      codec: "unknown",
      transcoded: false,
      cached: false,
      format,
      mimeType: getOutputMimeType(format),
      fileName: fallbackName,
      fileSize: 0,
      unavailableReason: "未找到该视频消息记录",
    };
  }

  const srcResult = await resolveSourceVideoFile(ctx);
  if (!srcResult.ok || !srcResult.filePath) {
    return {
      available: false,
      codec: "unknown",
      transcoded: false,
      cached: false,
      format,
      mimeType: getOutputMimeType(format),
      fileName: fallbackName,
      fileSize: meta.file_size || 0,
      unavailableReason: srcResult.reason || "视频文件不可用",
    };
  }

  const sourcePath = srcResult.filePath;
  const srcStat = await fs.promises.stat(sourcePath);
  const sourceExt = path.extname(meta.file_name || sourcePath).toLowerCase();
  const codec = await inspectMp4VideoCodecAsync(sourcePath);

  const canPlayDirect =
    !force &&
    ((format === "mp4" && codec === "h264") ||
      (format === "webm" && sourceExt === ".webm"));

  if (canPlayDirect) {
    return {
      available: true,
      filePath: sourcePath,
      sourcePath,
      codec,
      transcoded: false,
      cached: true,
      format,
      mimeType: getOutputMimeType(format, sourceExt),
      fileName: fallbackName,
      fileSize: srcStat.size,
    };
  }

  const cacheRoot = ctx.mediaCacheDir
    ? path.resolve(ctx.mediaCacheDir, "video_decoded")
    : path.join(os.tmpdir(), "amicite-video-decoded");
  await fs.promises.mkdir(cacheRoot, { recursive: true });

  const keyInput = `${meta.media_url || sourcePath}:${srcStat.size}`;
  const cacheKey = crypto.createHash("sha256").update(keyInput).digest("hex");
  const outPath = path.join(cacheRoot, `${cacheKey}_${format}.${format}`);

  try {
    const existing = await fs.promises.stat(outPath);
    if (existing.isFile() && existing.size > 0) {
      return {
        available: true,
        filePath: outPath,
        sourcePath,
        codec,
        transcoded: true,
        cached: true,
        format,
        mimeType: getOutputMimeType(format),
        fileName: `${path.parse(fallbackName).name}.${format}`,
        fileSize: existing.size,
      };
    }
  } catch {
    // not cached yet
  }

  const inflightKey = `${cacheKey}_${format}`;
  let pending = inFlightTranscodes.get(inflightKey);
  if (!pending) {
    pending = runFfmpegTranscode(sourcePath, outPath, format)
      .then(() => outPath)
      .finally(() => {
        inFlightTranscodes.delete(inflightKey);
      });
    inFlightTranscodes.set(inflightKey, pending);
  }

  const transcodedPath = await pending;
  const outStat = await fs.promises.stat(transcodedPath);
  return {
    available: true,
    filePath: transcodedPath,
    sourcePath,
    codec,
    transcoded: true,
    cached: false,
    format,
    mimeType: getOutputMimeType(format),
    fileName: `${path.parse(fallbackName).name}.${format}`,
    fileSize: outStat.size,
  };
}

export async function preparePlayableVideo(
  ctx: VideoResolutionContext
): Promise<VideoConvertPayload> {
  const format: VideoOutputFormat = ctx.format === "webm" ? "webm" : "mp4";
  const force = Boolean(ctx.force);
  const { playUrl, downloadUrl } = buildVideoUrls(ctx.wxid, ctx.sess, ctx.id, format, force);
  const resolved = await resolvePlayableVideo(ctx);

  return {
    available: resolved.available,
    play_url: resolved.available ? playUrl : "",
    download_url: resolved.sourcePath || resolved.available ? downloadUrl : "",
    codec: resolved.codec,
    transcoded: resolved.transcoded,
    cached: resolved.cached,
    format: resolved.format,
    mime_type: resolved.mimeType,
    duration: ctx.meta?.duration || undefined,
    file_name: resolved.fileName,
    file_size: resolved.fileSize,
    thumb_url: ctx.meta?.thumb_url || "",
    unavailable_reason: resolved.unavailableReason,
  };
}

export async function serveResolvedVideoRaw(
  req: HttpByteStreamRequest,
  reply: HttpByteStreamResponder,
  ctx: VideoResolutionContext & { forceDownload?: boolean }
): Promise<boolean> {
  if (ctx.forceDownload && ctx.meta) {
    const src = await resolveSourceVideoFile(ctx);
    if (src.ok && src.filePath) {
      const ext = path.extname(ctx.meta.file_name || src.filePath).toLowerCase() || ".mp4";
      const dlName = getSafeVideoFileName(ctx.meta, ctx.id, ext === ".webm" ? "webm" : "mp4");
      const ok = await sendFileWithRange(
        req,
        reply,
        src.filePath,
        getOutputMimeType(ext === ".webm" ? "webm" : "mp4", ext),
        "private, max-age=86400",
        {
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": buildContentDisposition("attachment", dlName),
        }
      );
      if (ok) return true;
    }
  }

  const resolved = await resolvePlayableVideo(ctx);
  if (!resolved.available || !resolved.filePath) {
    reply.code(404);
    reply.header("Content-Type", "application/problem+json; charset=utf-8");
    reply.send({
      type: "urn:amicite:problem:video-not-found",
      title: "视频文件不可用",
      status: 404,
      detail: resolved.unavailableReason || "视频文件暂不可用",
      error_code: "VIDEO_NOT_FOUND",
      code: 404,
      msg: resolved.unavailableReason || "视频文件暂不可用",
    });
    return false;
  }

  const disposition = ctx.forceDownload ? "attachment" : "inline";
  const ok = await sendFileWithRange(
    req,
    reply,
    resolved.filePath,
    resolved.mimeType,
    "private, max-age=86400",
    {
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": buildContentDisposition(disposition, resolved.fileName),
    }
  );
  if (!ok) {
    reply.code(404);
    reply.header("Content-Type", "application/problem+json; charset=utf-8");
    reply.send({
      type: "urn:amicite:problem:video-read-failed",
      title: "视频实体读取失败",
      status: 404,
      detail: "视频实体文件读取失败",
      error_code: "VIDEO_READ_FAILED",
      code: 404,
      msg: "视频实体文件读取失败",
    });
    return false;
  }
  return true;
}
