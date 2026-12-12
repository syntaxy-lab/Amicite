import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import { decode as decodeSilkPcm } from "silk-wasm";
import { normalizeWxBackupMediaUrl } from "../backup/wxBackupTypes.js";
import type { FileMessageMeta } from "../db/types.js";
import { buildContentDisposition } from "./filePreview.js";
import { isCacheableMediaPath, sendFileWithRange } from "./mediaServer.js";
import { detectWxenPayloadOffsetAsync, isWxenFileAsync } from "./wxenFormat.js";

export type DetectedVoiceCodec =
  | "silk"
  | "amr"
  | "mp3"
  | "wav"
  | "m4a"
  | "aac"
  | "ogg"
  | "flac"
  | "webm"
  | "other"
  | "unknown";

export type VoiceOutputFormat = "wav" | "mp3" | "m4a" | "aac" | "ogg" | "flac" | "webm";

export interface VoiceSourceMeta {
  id: string;
  media_url?: string;
  voice_src?: string;
  new_msg_ids?: string;
}

export interface VoiceConvertPayload {
  available: boolean;
  play_url: string;
  download_url: string;
  codec: DetectedVoiceCodec;
  transcoded: boolean;
  cached: boolean;
  format: VoiceOutputFormat;
  mime_type: string;
  duration?: number;
  file_name?: string;
  file_size?: number;
  unavailable_reason?: string;
}

export interface VoiceResolutionContext {
  wxid: string;
  sess: string;
  id: string;
  voiceMeta: VoiceSourceMeta | null;
  fileMeta: FileMessageMeta | null;
  mediaCacheDir?: string;
  resolveReadableMedia: (url: string) => Promise<string | null>;
  fetchUpstreamVoiceFallback?: (params: {
    wxid: string;
    sess: string;
    id: string;
    newMsgIds?: string;
    existingApiPath?: string;
  }) => Promise<string | null>;
  force?: boolean;
}

interface ResolvedVoiceFile {
  available: boolean;
  filePath?: string;
  sourcePath?: string;
  sourceOffset?: number;
  externalUrl?: string;
  codec: DetectedVoiceCodec;
  transcoded: boolean;
  cached: boolean;
  format: VoiceOutputFormat;
  mimeType: string;
  fileName: string;
  fileSize: number;
  duration?: number;
  unavailableReason?: string;
}

const SILK_SAMPLE_RATE = 24_000;
const TRANSCODE_TIMEOUT_MS = 30_000;
const inFlightVoiceDecodes = new Map<string, Promise<string>>();

const DIRECT_BROWSER_CODECS = new Set<DetectedVoiceCodec>(["mp3", "wav", "m4a", "aac"]);
const CONDITIONAL_BROWSER_CODECS = new Set<DetectedVoiceCodec>(["ogg", "flac", "webm"]);

const CODEC_FORMAT_META: Record<
  Exclude<DetectedVoiceCodec, "silk" | "amr" | "other" | "unknown">,
  { format: VoiceOutputFormat; mime: string }
> = {
  mp3: { format: "mp3", mime: "audio/mpeg" },
  wav: { format: "wav", mime: "audio/wav" },
  m4a: { format: "m4a", mime: "audio/mp4" },
  aac: { format: "aac", mime: "audio/aac" },
  ogg: { format: "ogg", mime: "audio/ogg" },
  flac: { format: "flac", mime: "audio/flac" },
  webm: { format: "webm", mime: "audio/webm" },
};

/**
 * Wrap mono 16-bit signed little-endian PCM frames into a standard RIFF/WAV buffer.
 */
export function buildWavBufferFromPcmS16le(
  pcm: Uint8Array,
  sampleRate = SILK_SAMPLE_RATE
): Buffer {
  const pcmLen = pcm.byteLength;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmLen, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmLen, 40);
  return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
}

/**
 * Sniff the actual audio codec from raw file header bytes (ignoring misleading `.aud` extensions).
 */
export function sniffVoiceCodecFromBuffer(
  buf: Buffer,
  hintExt = ""
): DetectedVoiceCodec {
  const len = buf.length;
  if (
    (len >= 10 && buf[0] === 0x02 && buf.subarray(1, 10).toString("ascii") === "#!SILK_V3") ||
    (len >= 9 && buf.subarray(0, 9).toString("ascii") === "#!SILK_V3")
  ) {
    return "silk";
  }
  if (
    (len >= 9 && buf.subarray(0, 9).toString("ascii") === "#!AMR-WB\n") ||
    (len >= 6 && buf.subarray(0, 6).toString("ascii") === "#!AMR\n")
  ) {
    return "amr";
  }
  if (
    len >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return "wav";
  }
  if (len >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") {
    return "ogg";
  }
  if (len >= 4 && buf.subarray(0, 4).toString("ascii") === "fLaC") {
    return "flac";
  }
  if (len >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    return "m4a";
  }
  if (
    len >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return "webm";
  }
  if (
    (len >= 3 && buf.subarray(0, 3).toString("ascii") === "ID3") ||
    (len >= 2 && buf[0] === 0xff && ((buf[1] ?? 0) & 0xe0) === 0xe0 && ((buf[1] ?? 0) & 0x06) !== 0)
  ) {
    return "mp3";
  }

  const ext = hintExt.trim().replace(/^\./, "").toLowerCase();
  if (ext === "silk") return "silk";
  if (ext === "amr") return "amr";
  if (ext === "mp3") return "mp3";
  if (ext === "wav") return "wav";
  if (ext === "m4a") return "m4a";
  if (ext === "aac") return "aac";
  if (ext === "ogg") return "ogg";
  if (ext === "flac") return "flac";
  if (ext === "webm") return "webm";
  if (ext === "aud") return "other";
  return "unknown";
}

async function sniffVoiceCodecFromFile(
  filePath: string,
  offset = 0,
  hintExt = ""
): Promise<DetectedVoiceCodec> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(filePath, "r");
    const hdr = Buffer.alloc(64);
    const { bytesRead } = await fh.read(hdr, 0, 64, offset);
    return sniffVoiceCodecFromBuffer(hdr.subarray(0, bytesRead), hintExt);
  } catch {
    return "unknown";
  } finally {
    if (fh !== undefined) {
      await fh.close().catch(() => undefined);
    }
  }
}

/**
 * Decode a raw SILK v3 stream (with or without leading `0x02` byte) into a 24 kHz mono WAV buffer.
 */
export async function decodeSilkBufferToWav(
  silkBuf: Buffer
): Promise<{ wavBuffer: Buffer; durationSec: number }> {
  const normalized =
    silkBuf.length >= 9 && silkBuf.subarray(0, 9).toString("ascii") === "#!SILK_V3"
      ? Buffer.concat([Buffer.from([0x02]), silkBuf])
      : silkBuf;
  const decoded = await decodeSilkPcm(normalized, SILK_SAMPLE_RATE);
  const wavBuffer = buildWavBufferFromPcmS16le(decoded.data, SILK_SAMPLE_RATE);
  const durationSec = Math.max(
    1,
    Math.round((decoded.duration > 0 ? decoded.duration : (decoded.data.byteLength / 48)) / 1000)
  );
  return { wavBuffer, durationSec };
}

async function readFileFromOffset(filePath: string, offset: number): Promise<Buffer> {
  if (offset <= 0) {
    return fs.promises.readFile(filePath);
  }
  const st = await fs.promises.stat(filePath);
  const len = Math.max(0, st.size - offset);
  const buf = Buffer.allocUnsafe(len);
  const fh = await fs.promises.open(filePath, "r");
  try {
    let readTotal = 0;
    while (readTotal < len) {
      const { bytesRead } = await fh.read(buf, readTotal, len - readTotal, offset + readTotal);
      if (bytesRead <= 0) break;
      readTotal += bytesRead;
    }
    return readTotal === len ? buf : buf.subarray(0, readTotal);
  } finally {
    await fh.close();
  }
}

async function writeFileAtomic(targetPath: string, data: Buffer): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`
  );
  try {
    await fs.promises.writeFile(tmpPath, data);
    await fs.promises.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function materializeOffsetSlice(
  sourcePath: string,
  offset: number,
  targetPath: string
): Promise<string> {
  const dir = path.dirname(targetPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`
  );
  try {
    await pipeline(
      fs.createReadStream(sourcePath, offset > 0 ? { start: offset } : undefined),
      fs.createWriteStream(tmpPath)
    );
    await fs.promises.rename(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

function runFfmpegVoiceToWav(inputPath: string, outputPath: string): Promise<void> {
  const ffmpegBin = process.env.WX_FFMPEG_PATH?.trim() || "ffmpeg";
  const dir = path.dirname(outputPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(outputPath, ".wav")}.tmp.${process.pid}.${Date.now()}.wav`
  );

  const args = [
    "-y",
    "-i",
    inputPath,
    "-vn",
    "-ar",
    String(SILK_SAMPLE_RATE),
    "-ac",
    "1",
    "-f",
    "wav",
    tmpPath,
  ];

  return new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegBin, args, {
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail += chunk.toString("utf8");
      if (stderrTail.length > 4096) {
        stderrTail = stderrTail.slice(-4096);
      }
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fs.rmSync(tmpPath, { force: true });
      reject(new Error(`ffmpeg 语音转码超时（>${Math.round(TRANSCODE_TIMEOUT_MS / 1000)}s）`));
    }, TRANSCODE_TIMEOUT_MS);

    child.once("error", (err) => {
      clearTimeout(timer);
      fs.rmSync(tmpPath, { force: true });
      reject(new Error(`启动 ffmpeg 失败: ${err.message}`));
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        fs.rmSync(tmpPath, { force: true });
        const detail = stderrTail.trim().split("\n").slice(-3).join(" | ");
        reject(new Error(`ffmpeg 语音转码失败 (exit=${code ?? -1})${detail ? `: ${detail}` : ""}`));
        return;
      }
      try {
        const st = fs.statSync(tmpPath);
        if (!st.isFile() || st.size <= 44) {
          fs.rmSync(tmpPath, { force: true });
          reject(new Error("ffmpeg 未生成有效的输出音频文件"));
          return;
        }
        fs.renameSync(tmpPath, outputPath);
        resolve();
      } catch (err) {
        fs.rmSync(tmpPath, { force: true });
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

function buildVoiceUrls(
  wxid: string,
  sess: string,
  id: string,
  force: boolean
): { playUrl: string; downloadUrl: string } {
  const playSp = new URLSearchParams({ w: wxid, sess, id });
  if (force) playSp.set("force", "1");
  const dlSp = new URLSearchParams({ w: wxid, sess, id, download: "1" });
  return {
    playUrl: `/api/msg/voice_raw?${playSp.toString()}`,
    downloadUrl: `/api/msg/voice_raw?${dlSp.toString()}`,
  };
}

function getSafeVoiceFileName(id: string, format: VoiceOutputFormat): string {
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "audio";
  return `voice_${safeId}.${format}`;
}

function collectCandidateUrls(ctx: VoiceResolutionContext): string[] {
  const rawList = [
    ctx.voiceMeta?.media_url,
    ctx.voiceMeta?.voice_src,
    ctx.fileMeta?.media_url,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawList) {
    const trimmed = (raw ?? "").trim();
    if (!trimmed || trimmed.startsWith("/api/msg/voice_raw")) continue;
    const normalized =
      normalizeWxBackupMediaUrl(trimmed, ctx.wxid) || trimmed;
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

async function decodeWithDedup(
  inflightKey: string,
  worker: () => Promise<string>
): Promise<string> {
  let pending = inFlightVoiceDecodes.get(inflightKey);
  if (!pending) {
    pending = worker().finally(() => {
      inFlightVoiceDecodes.delete(inflightKey);
    });
    inFlightVoiceDecodes.set(inflightKey, pending);
  }
  return pending;
}

async function resolvePlayableVoice(ctx: VoiceResolutionContext): Promise<ResolvedVoiceFile> {
  const force = Boolean(ctx.force);
  const candidates = collectCandidateUrls(ctx);
  const baseDuration = ctx.fileMeta?.duration || undefined;
  const fallbackName = getSafeVoiceFileName(ctx.id, "wav");

  if (!ctx.voiceMeta && !ctx.fileMeta) {
    return {
      available: false,
      codec: "unknown",
      transcoded: false,
      cached: false,
      format: "wav",
      mimeType: "audio/wav",
      fileName: fallbackName,
      fileSize: 0,
      unavailableReason: "未找到该语音消息记录",
    };
  }

  let sourcePath: string | null = null;
  let matchedUrl = "";
  let existingApiPath: string | undefined;

  for (const candidate of candidates) {
    if (/^https?:\/\//i.test(candidate)) {
      if (!force && !/\.(?:aud|silk|amr)($|\?)/i.test(candidate)) {
        const ext = path.extname(candidate.split("?")[0] ?? "").toLowerCase();
        const codec = sniffVoiceCodecFromBuffer(Buffer.alloc(0), ext);
        const meta =
          codec in CODEC_FORMAT_META
            ? CODEC_FORMAT_META[codec as keyof typeof CODEC_FORMAT_META]
            : { format: "mp3" as VoiceOutputFormat, mime: "audio/mpeg" };
        return {
          available: true,
          externalUrl: candidate,
          codec,
          transcoded: false,
          cached: true,
          format: meta.format,
          mimeType: meta.mime,
          fileName: getSafeVoiceFileName(ctx.id, meta.format),
          fileSize: 0,
          duration: baseDuration,
        };
      }
      continue;
    }

    if (candidate.startsWith("/api/msg/")) {
      if (!existingApiPath) existingApiPath = candidate;
      continue;
    }

    if (isCacheableMediaPath(candidate)) {
      const hit = await ctx.resolveReadableMedia(candidate);
      if (hit) {
        sourcePath = hit;
        matchedUrl = candidate;
        break;
      }
    }
  }

  if (!sourcePath && ctx.fetchUpstreamVoiceFallback) {
    const targetId = ctx.voiceMeta?.id || ctx.id;
    const fetchedPath = await ctx.fetchUpstreamVoiceFallback({
      wxid: ctx.wxid,
      sess: ctx.sess,
      id: targetId,
      newMsgIds: ctx.voiceMeta?.new_msg_ids,
      existingApiPath,
    });
    if (fetchedPath) {
      sourcePath = fetchedPath;
      matchedUrl = existingApiPath || `upstream:${targetId}`;
    }
  }

  if (!sourcePath) {
    return {
      available: false,
      codec: "unknown",
      transcoded: false,
      cached: false,
      format: "wav",
      mimeType: "audio/wav",
      fileName: fallbackName,
      fileSize: 0,
      duration: baseDuration,
      unavailableReason: "离线归档未包含可播放的音频文件",
    };
  }

  let sourceOffset = 0;
  let wxenDetectedMime = "";
  if (await isWxenFileAsync(sourcePath)) {
    const unwrapped = await detectWxenPayloadOffsetAsync(sourcePath);
    if (!unwrapped) {
      return {
        available: false,
        sourcePath,
        codec: "unknown",
        transcoded: false,
        cached: false,
        format: "wav",
        mimeType: "audio/wav",
        fileName: fallbackName,
        fileSize: 0,
        duration: baseDuration,
        unavailableReason: "离线音频文件为加密封装格式，且未找到可解码的音频载荷",
      };
    }
    sourceOffset = unwrapped.offset;
    wxenDetectedMime = unwrapped.mime;
  }

  const hintExt = path.extname((matchedUrl || sourcePath).split("?")[0] ?? "").toLowerCase();
  let codec = await sniffVoiceCodecFromFile(sourcePath, sourceOffset, hintExt);
  if (codec === "unknown" && wxenDetectedMime === "audio/silk") codec = "silk";
  if (codec === "unknown" && wxenDetectedMime === "audio/amr") codec = "amr";

  const srcStat = await fs.promises.stat(sourcePath);
  const payloadSize = Math.max(0, srcStat.size - sourceOffset);
  if (payloadSize <= 0) {
    return {
      available: false,
      codec,
      transcoded: false,
      cached: false,
      format: "wav",
      mimeType: "audio/wav",
      fileName: fallbackName,
      fileSize: 0,
      duration: baseDuration,
      unavailableReason: "音频文件内容为空",
    };
  }

  const cacheRoot = ctx.mediaCacheDir
    ? path.resolve(ctx.mediaCacheDir, "voice_decoded")
    : path.join(os.tmpdir(), "amicite-voice-decoded");

  const isDirectNative =
    DIRECT_BROWSER_CODECS.has(codec) || (!force && CONDITIONAL_BROWSER_CODECS.has(codec));

  if (isDirectNative && codec in CODEC_FORMAT_META) {
    const meta = CODEC_FORMAT_META[codec as keyof typeof CODEC_FORMAT_META];
    if (sourceOffset === 0) {
      return {
        available: true,
        filePath: sourcePath,
        sourcePath,
        sourceOffset: 0,
        codec,
        transcoded: false,
        cached: true,
        format: meta.format,
        mimeType: meta.mime,
        fileName: getSafeVoiceFileName(ctx.id, meta.format),
        fileSize: payloadSize,
        duration: baseDuration,
      };
    }

    const unwrapKey = crypto
      .createHash("sha256")
      .update(`${matchedUrl || sourcePath}:${srcStat.size}:raw:${meta.format}`)
      .digest("hex");
    const unwrappedPath = path.join(cacheRoot, `${unwrapKey}.${meta.format}`);
    try {
      const cachedStat = await fs.promises.stat(unwrappedPath);
      if (cachedStat.isFile() && cachedStat.size > 0) {
        return {
          available: true,
          filePath: unwrappedPath,
          sourcePath,
          sourceOffset,
          codec,
          transcoded: false,
          cached: true,
          format: meta.format,
          mimeType: meta.mime,
          fileName: getSafeVoiceFileName(ctx.id, meta.format),
          fileSize: cachedStat.size,
          duration: baseDuration,
        };
      }
    } catch {
      // miss
    }

    const finalPath = await decodeWithDedup(`unwrap:${unwrapKey}`, () =>
      materializeOffsetSlice(sourcePath!, sourceOffset, unwrappedPath)
    );
    const outStat = await fs.promises.stat(finalPath);
    return {
      available: true,
      filePath: finalPath,
      sourcePath,
      sourceOffset,
      codec,
      transcoded: false,
      cached: false,
      format: meta.format,
      mimeType: meta.mime,
      fileName: getSafeVoiceFileName(ctx.id, meta.format),
      fileSize: outStat.size,
      duration: baseDuration,
    };
  }

  // SILK / AMR / forced / unknown container -> decode or transcode to 24kHz mono WAV
  const cacheKey = crypto
    .createHash("sha256")
    .update(`${matchedUrl || sourcePath}:${srcStat.size}:${sourceOffset}:wav`)
    .digest("hex");
  const wavOutPath = path.join(cacheRoot, `${cacheKey}.wav`);

  if (!force) {
    try {
      const existing = await fs.promises.stat(wavOutPath);
      if (existing.isFile() && existing.size > 44) {
        return {
          available: true,
          filePath: wavOutPath,
          sourcePath,
          sourceOffset,
          codec,
          transcoded: true,
          cached: true,
          format: "wav",
          mimeType: "audio/wav",
          fileName: getSafeVoiceFileName(ctx.id, "wav"),
          fileSize: existing.size,
          duration: baseDuration,
        };
      }
    } catch {
      // cache miss
    }
  }

  let decodedDuration = baseDuration;
  const transcodedPath = await decodeWithDedup(`wav:${cacheKey}`, async () => {
    if (codec === "silk") {
      const rawSilk = await readFileFromOffset(sourcePath!, sourceOffset);
      const { wavBuffer, durationSec } = await decodeSilkBufferToWav(rawSilk);
      decodedDuration = baseDuration || durationSec;
      await writeFileAtomic(wavOutPath, wavBuffer);
      return wavOutPath;
    }

    let inputForFfmpeg = sourcePath!;
    let tempUnwrappedPath = "";
    if (sourceOffset > 0) {
      await fs.promises.mkdir(cacheRoot, { recursive: true });
      tempUnwrappedPath = path.join(
        cacheRoot,
        `${cacheKey}.in.${process.pid}.${Date.now()}${hintExt || ".aud"}`
      );
      await materializeOffsetSlice(sourcePath!, sourceOffset, tempUnwrappedPath);
      inputForFfmpeg = tempUnwrappedPath;
    }
    try {
      await runFfmpegVoiceToWav(inputForFfmpeg, wavOutPath);
      return wavOutPath;
    } finally {
      if (tempUnwrappedPath) {
        await fs.promises.rm(tempUnwrappedPath, { force: true }).catch(() => undefined);
      }
    }
  });

  const outStat = await fs.promises.stat(transcodedPath);
  return {
    available: true,
    filePath: transcodedPath,
    sourcePath,
    sourceOffset,
    codec,
    transcoded: true,
    cached: false,
    format: "wav",
    mimeType: "audio/wav",
    fileName: getSafeVoiceFileName(ctx.id, "wav"),
    fileSize: outStat.size,
    duration: decodedDuration,
  };
}

/**
 * Resolve, unwrap, and decode a WeChat voice message into a browser-playable audio descriptor.
 */
export async function preparePlayableVoice(
  ctx: VoiceResolutionContext
): Promise<VoiceConvertPayload> {
  const force = Boolean(ctx.force);
  const resolved = await resolvePlayableVoice(ctx);
  const { playUrl, downloadUrl } = buildVoiceUrls(ctx.wxid, ctx.sess, ctx.id, force);

  return {
    available: resolved.available,
    play_url: resolved.available ? resolved.externalUrl || playUrl : "",
    download_url: resolved.available || resolved.sourcePath ? downloadUrl : "",
    codec: resolved.codec,
    transcoded: resolved.transcoded,
    cached: resolved.cached,
    format: resolved.format,
    mime_type: resolved.mimeType,
    duration: resolved.duration,
    file_name: resolved.fileName,
    file_size: resolved.fileSize,
    unavailable_reason: resolved.unavailableReason,
  };
}

/**
 * Stream the decoded/playable audio file (or raw download when `forceDownload` is true)
 * with HTTP 206 byte-range support.
 */
export async function serveResolvedVoiceRaw(
  req: FastifyRequest,
  reply: FastifyReply,
  ctx: VoiceResolutionContext & { forceDownload?: boolean }
): Promise<boolean> {
  const resolved = await resolvePlayableVoice(ctx);
  if (!resolved.available) {
    reply.code(404).send({
      code: 404,
      msg: resolved.unavailableReason || "离线归档未包含可播放的音频文件",
    });
    return false;
  }

  if (resolved.externalUrl) {
    return reply.redirect(resolved.externalUrl);
  }

  if (!resolved.filePath) {
    reply.code(404).send({ code: 404, msg: "音频文件读取失败" });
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
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Disposition": buildContentDisposition(disposition, resolved.fileName),
    }
  );
  if (!ok) {
    reply.code(404).send({ code: 404, msg: "音频实体文件读取失败" });
    return false;
  }
  return true;
}
