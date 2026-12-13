import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  HttpByteStreamRequest,
  HttpByteStreamResponder,
} from "../domain/httpStream.js";
import { MEDIA_CACHE_CONTROL } from "../shared/constants.js";

export const ACCOUNT_BUCKET_REL_RE = /^\/[^/]+\/(?:BackupFiles|MigrationFiles)\//;
const ALLOWED_EMOJI_CDN_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:tc\.qq\.com|qpic\.cn|wechat\.com|wxs\.qq\.com|gtimg\.cn)$/i;
export const MAX_EMOJI_PROXY_BYTES = 20 * 1024 * 1024;

const MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".jfif": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".amr": "audio/amr",
  ".aud": "audio/silk",
  ".silk": "audio/silk",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

/**
 * Sniff standard image MIME type from header bytes (handles CDNs serving `application/octet-stream`).
 */
export function sniffImageMimeFromBuffer(hdr: Buffer): string | null {
  const read = hdr.length;
  if (read >= 3 && hdr[0] === 0xff && hdr[1] === 0xd8 && hdr[2] === 0xff) {
    return "image/jpeg";
  }
  if (read >= 8 && hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[2] === 0x4e && hdr[3] === 0x47) {
    return "image/png";
  }
  if (read >= 4 && hdr.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  if (
    read >= 12 &&
    hdr.subarray(0, 4).toString("ascii") === "RIFF" &&
    hdr.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (read >= 2 && hdr[0] === 0x42 && hdr[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    read >= 12 &&
    hdr.subarray(4, 8).toString("ascii") === "ftyp" &&
    hdr.subarray(8, 12).toString("ascii") === "avif"
  ) {
    return "image/avif";
  }
  return null;
}

/**
 * Validate and normalize an external WeChat/Tencent emoji CDN URL for safe server-side proxying.
 */
export function isAllowedExternalEmojiUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const decodedAmp = rawUrl.trim().replace(/&amp;/gi, "&");
  if (!decodedAmp) return null;
  let parsed: URL;
  try {
    parsed = new URL(decodedAmp);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || /^[0-9.]+$/.test(host) || host.includes(":")) {
    return null;
  }
  if (!ALLOWED_EMOJI_CDN_HOST_RE.test(host)) return null;
  return parsed.toString();
}

export async function sniffImageMime(filePath: string, offset = 0): Promise<string | null> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(filePath, "r");
    const hdr = Buffer.alloc(12);
    const { bytesRead: read } = await fh.read(hdr, 0, 12, offset);
    return sniffImageMimeFromBuffer(hdr.subarray(0, read));
  } catch {
    return null;
  } finally {
    if (fh !== undefined) {
      await fh.close().catch(() => undefined);
    }
  }
}

export async function guessMime(
  filePath: string,
  fallback = "application/octet-stream",
  offset = 0
): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();
  if (MIME_MAP[ext]) return MIME_MAP[ext];
  return (await sniffImageMime(filePath, offset)) ?? fallback;
}

function parseByteRange(
  rangeHeader: string | undefined,
  fileSize: number
): { start: number; end: number } | null {
  if (!rangeHeader || fileSize <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;

  const rawStart = m[1] ?? "";
  const rawEnd = m[2] ?? "";
  let start: number;
  let end: number;

  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd ? Number.parseInt(rawEnd, 10) : fileSize - 1;
  }

  if (start < 0 || start >= fileSize || end < start) return null;
  return { start, end: Math.min(end, fileSize - 1) };
}

export async function sendFileWithRange(
  req: HttpByteStreamRequest,
  reply: HttpByteStreamResponder,
  filePath: string,
  contentType: string,
  cacheHeader = MEDIA_CACHE_CONTROL,
  extraHeaders?: Record<string, string>,
  preloadedStat?: fs.Stats,
  dataOffset = 0
): Promise<boolean> {
  let st: fs.Stats;
  try {
    st = preloadedStat ?? (await fs.promises.stat(filePath));
    if (!st.isFile()) return false;
  } catch {
    return false;
  }

  const size = Math.max(0, st.size - dataOffset);
  reply.header("Accept-Ranges", "bytes");
  reply.header("Content-Type", contentType);
  reply.header("Cache-Control", cacheHeader);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      reply.header(k, v);
    }
  }

  const range = parseByteRange(req.headers.range, size);
  if (range) {
    const chunkLen = range.end - range.start + 1;
    reply.code(206);
    reply.header("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    reply.header("Content-Length", String(chunkLen));
    reply.send(
      fs.createReadStream(filePath, {
        start: dataOffset + range.start,
        end: dataOffset + range.end,
      })
    );
    return true;
  }

  reply.header("Content-Length", String(size));
  if (size === 0) {
    reply.send(Buffer.alloc(0));
  } else {
    reply.send(fs.createReadStream(filePath, dataOffset > 0 ? { start: dataOffset } : undefined));
  }
  return true;
}

export function isCacheableMediaPath(mediaUrl: string | undefined): mediaUrl is string {
  return Boolean(
    mediaUrl &&
      (mediaUrl.startsWith("/en/") ||
        mediaUrl.startsWith("/all/") ||
        mediaUrl.startsWith("/WeChatFiles/") ||
        ACCOUNT_BUCKET_REL_RE.test(mediaUrl))
  );
}

const SAFE_EMBED_IMAGE_CT_RE = /^image\/(?:jpeg|png|gif|webp|bmp|avif)$/i;
export const ACTIVE_DOCUMENT_CT_RE =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/svg\+xml|text\/xml|application\/xml|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript)\b/i;
const MEDIA_SANDBOX_CSP =
  "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

export function buildSafeMediaHeaders(
  contentType: string,
  baseHeaders: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Security-Policy": MEDIA_SANDBOX_CSP,
    "X-Content-Type-Options": "nosniff",
    ...baseHeaders,
  };
  if (ACTIVE_DOCUMENT_CT_RE.test(contentType.trim())) {
    headers["Content-Disposition"] = "attachment";
  }
  return headers;
}

export async function readCachedMediaDataUri(
  cacheDir: string | undefined,
  mediaUrl: string | undefined,
  maxBytes = 1536 * 1024
): Promise<string | null> {
  if (!cacheDir || !isCacheableMediaPath(mediaUrl)) return null;
  const resolvedDir = path.resolve(cacheDir);
  const key = crypto.createHash("sha256").update(mediaUrl).digest("hex");
  const binPath = path.join(resolvedDir, `${key}.bin`);
  const metaPath = path.join(resolvedDir, `${key}.json`);
  try {
    const st = await fs.promises.stat(binPath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    let ct = "image/jpeg";
    try {
      const metaRaw = await fs.promises.readFile(metaPath, "utf8");
      const meta = JSON.parse(metaRaw) as {
        ct?: string;
        contentType?: string;
      };
      const candidateCt = (meta.ct || meta.contentType || "").split(";")[0]?.trim() || "";
      if (SAFE_EMBED_IMAGE_CT_RE.test(candidateCt)) {
        ct = candidateCt.toLowerCase();
      }
    } catch {
      // meta file missing or malformed, fall back to image/jpeg
    }
    const buf = await fs.promises.readFile(binPath);
    return `data:${ct};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

export async function readCachedContentType(
  metaPath: string,
  fallback = "application/octet-stream"
): Promise<string> {
  try {
    const rawJson = await fs.promises.readFile(metaPath, "utf8");
    const meta = JSON.parse(rawJson) as {
      ct?: string;
      contentType?: string;
    };
    const raw = (meta.ct || meta.contentType || "").split(";")[0]?.trim();
    if (raw && !/[\r\n]/.test(raw)) return raw;
  } catch {
    // ignore missing or malformed meta
  }
  return fallback;
}
