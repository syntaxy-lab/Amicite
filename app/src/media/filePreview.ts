import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileMessageMeta } from "../domain/entities.js";
import type {
  HttpByteStreamRequest,
  HttpByteStreamResponder,
} from "../domain/httpStream.js";
import { isCacheableMediaPath, sendFileWithRange } from "./mediaServer.js";
import { isWxenFileAsync, isWxenFileSync } from "./wxenFormat.js";
import {
  decodeTextSmart,
  decodeXmlEntities,
  type DocxPreviewBlock,
  parseDelimitedText,
  parseDocxBuffer,
  parseDocxBufferAsync,
  parsePptxBuffer,
  parsePptxBufferAsync,
  parseXlsxBuffer,
  parseXlsxBufferAsync,
  type PptxPreviewSlide,
  type SpreadsheetPreviewSheet,
} from "./officeParsers.js";
import {
  type InternalZipEntry,
  type ParsedZipArchive,
  extractZipEntryBuffer,
  extractZipEntryBufferAsync,
  isZipBuffer,
  normalizeZipPath,
  parseZipDirectory,
} from "./zipReader.js";

export {
  decodeTextSmart,
  decodeXmlEntities,
  type DocxPreviewBlock,
  extractZipEntryBuffer,
  extractZipEntryBufferAsync,
  type InternalZipEntry,
  isZipBuffer,
  normalizeZipPath,
  parseDelimitedText,
  parseDocxBuffer,
  parseDocxBufferAsync,
  parsePptxBuffer,
  parsePptxBufferAsync,
  parseXlsxBuffer,
  parseXlsxBufferAsync,
  parseZipDirectory,
  type ParsedZipArchive,
  type PptxPreviewSlide,
  type SpreadsheetPreviewSheet,
};

export type FilePreviewKind =
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "csv"
  | "html"
  | "markdown"
  | "json"
  | "text"
  | "zip"
  | "image"
  | "video"
  | "audio"
  | "unsupported";

export interface ZipPreviewEntry {
  name: string;
  size: number;
  compressed_size: number;
  is_dir: boolean;
}

export interface FilePreviewPayload {
  available: boolean;
  file_name: string;
  file_size: number;
  file_ext: string;
  mime_type: string;
  preview_kind: FilePreviewKind;
  raw_url: string;
  download_url: string;
  unavailable_reason?: string;
  encoding?: string;
  truncated?: boolean;
  text?: string;
  blocks?: DocxPreviewBlock[];
  sheets?: SpreadsheetPreviewSheet[];
  slides?: PptxPreviewSlide[];
  entries?: ZipPreviewEntry[];
  zip_stats?: {
    total_files: number;
    total_dirs: number;
    total_uncompressed_bytes: number;
    truncated: boolean;
  };
}

const MAX_PREFETCH_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const MAX_HTML_PREVIEW_BYTES = 5 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1000;

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8",
  jsonl: "application/x-ndjson; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  xhtml: "application/xhtml+xml; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  toml: "text/plain; charset=utf-8",
  ini: "text/plain; charset=utf-8",
  conf: "text/plain; charset=utf-8",
  env: "text/plain; charset=utf-8",
  sh: "text/plain; charset=utf-8",
  bash: "text/plain; charset=utf-8",
  py: "text/plain; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  tsx: "text/plain; charset=utf-8",
  jsx: "text/plain; charset=utf-8",
  css: "text/css; charset=utf-8",
  sql: "text/plain; charset=utf-8",
  c: "text/plain; charset=utf-8",
  cc: "text/plain; charset=utf-8",
  cpp: "text/plain; charset=utf-8",
  h: "text/plain; charset=utf-8",
  java: "text/plain; charset=utf-8",
  go: "text/plain; charset=utf-8",
  rs: "text/plain; charset=utf-8",
  zip: "application/zip",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  m4v: "video/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  flac: "audio/flac",
};

const TEXT_EXTS = new Set([
  "txt",
  "log",
  "ini",
  "conf",
  "cfg",
  "env",
  "toml",
  "yaml",
  "yml",
  "xml",
  "sh",
  "bash",
  "zsh",
  "bat",
  "ps1",
  "py",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "css",
  "scss",
  "less",
  "sql",
  "c",
  "cc",
  "cpp",
  "cxx",
  "h",
  "hpp",
  "java",
  "kt",
  "go",
  "rs",
  "rb",
  "php",
  "swift",
  "r",
  "vue",
  "svelte",
]);

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "ico"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "m4v"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "ogg", "flac"]);
const FORCE_DOWNLOAD_EXTS = new Set(["html", "htm", "xhtml", "svg", "xml", "mhtml"]);

export function getFileMimeType(ext: string): string {
  const clean = ext.trim().replace(/^\./, "").toLowerCase();
  return MIME_BY_EXT[clean] ?? "application/octet-stream";
}

export function isForceDownloadExt(ext: string): boolean {
  const clean = ext.trim().replace(/^\./, "").toLowerCase();
  return FORCE_DOWNLOAD_EXTS.has(clean);
}

export function classifyPreviewKind(ext: string): FilePreviewKind {
  const clean = ext.trim().replace(/^\./, "").toLowerCase();
  if (clean === "pdf") return "pdf";
  if (clean === "docx") return "docx";
  if (clean === "xlsx") return "xlsx";
  if (clean === "pptx") return "pptx";
  if (clean === "csv" || clean === "tsv") return "csv";
  if (clean === "html" || clean === "htm") return "html";
  if (clean === "md" || clean === "markdown") return "markdown";
  if (clean === "json" || clean === "jsonl") return "json";
  if (clean === "zip") return "zip";
  if (IMAGE_EXTS.has(clean)) return "image";
  if (VIDEO_EXTS.has(clean)) return "video";
  if (AUDIO_EXTS.has(clean)) return "audio";
  if (TEXT_EXTS.has(clean)) return "text";
  return "unsupported";
}

export function buildContentDisposition(
  disposition: "inline" | "attachment",
  fileName: string
): string {
  const safeName = (fileName || "file")
    .replace(/[\r\n\0/\\"]/g, "_")
    .trim() || "file";
  const asciiFallback =
    safeName.replace(/[^\x20-\x7e]/g, "_").replace(/_+/g, "_") || "download";
  const encoded = encodeURIComponent(safeName).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function resolveLocalShareFilePath(localMediaDir: string | undefined, mediaUrl: string): string | null {
  if (!localMediaDir || !mediaUrl) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(mediaUrl.split("?")[0] ?? "");
  } catch {
    return null;
  }
  if (!decoded.startsWith("/WeChatFiles/")) return null;
  const mediaRoot = path.resolve(localMediaDir);
  const candidates = [
    path.resolve(mediaRoot, "data", decoded.slice(1)),
    path.resolve(mediaRoot, decoded.slice(1)),
  ];

  for (const fullPath of candidates) {
    if (fullPath !== mediaRoot && !fullPath.startsWith(mediaRoot + path.sep)) {
      continue;
    }
    try {
      const st = fs.statSync(fullPath);
      if (st.isFile() && st.size > 0 && !isWxenFileSync(fullPath)) return fullPath;
    } catch {
      // ignore missing path
    }
  }
  return null;
}

function resolveCachedFilePath(mediaCacheDir: string | undefined, mediaUrl: string): string | null {
  if (!mediaCacheDir || !isCacheableMediaPath(mediaUrl)) return null;
  const resolvedDir = path.resolve(mediaCacheDir);
  const key = crypto.createHash("sha256").update(mediaUrl).digest("hex");
  const binPath = path.join(resolvedDir, `${key}.bin`);
  try {
    const st = fs.statSync(binPath);
    if (st.isFile() && st.size > 0) return binPath;
  } catch {
    // ignore missing cache file
  }
  return null;
}

async function resolveLocalShareFilePathAsync(
  localMediaDir: string | undefined,
  mediaUrl: string
): Promise<string | null> {
  if (!localMediaDir || !mediaUrl) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(mediaUrl.split("?")[0] ?? "");
  } catch {
    return null;
  }
  if (!decoded.startsWith("/WeChatFiles/")) return null;
  const mediaRoot = path.resolve(localMediaDir);
  const candidates = [
    path.resolve(mediaRoot, "data", decoded.slice(1)),
    path.resolve(mediaRoot, decoded.slice(1)),
  ];
  for (const fullPath of candidates) {
    if (fullPath !== mediaRoot && !fullPath.startsWith(mediaRoot + path.sep)) continue;
    try {
      const st = await fs.promises.stat(fullPath);
      if (st.isFile() && st.size > 0 && !(await isWxenFileAsync(fullPath))) return fullPath;
    } catch {
      // ignore
    }
  }
  return null;
}

async function resolveCachedFilePathAsync(
  mediaCacheDir: string | undefined,
  mediaUrl: string
): Promise<string | null> {
  if (!mediaCacheDir || !isCacheableMediaPath(mediaUrl)) return null;
  const resolvedDir = path.resolve(mediaCacheDir);
  const key = crypto.createHash("sha256").update(mediaUrl).digest("hex");
  const binPath = path.join(resolvedDir, `${key}.bin`);
  try {
    const st = await fs.promises.stat(binPath);
    if (st.isFile() && st.size > 0) return binPath;
  } catch {
    // ignore
  }
  return null;
}

async function readLocalFileSliceAsync(
  filePath: string,
  maxBytes: number
): Promise<{ buffer: Buffer; totalSize: number; truncated: boolean }> {
  const st = await fs.promises.stat(filePath);
  const totalSize = st.size;
  const toRead = Math.min(totalSize, maxBytes);
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buffer, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return {
      buffer: offset === toRead ? buffer : buffer.subarray(0, offset),
      totalSize,
      truncated: totalSize > toRead,
    };
  } finally {
    await fh.close();
  }
}

export interface FileResolutionContext {
  wxid: string;
  sess: string;
  id: string;
  meta: FileMessageMeta | null;
  localMediaDir?: string;
  mediaCacheDir?: string;
  ensureMediaCached?: (mediaUrl: string) => Promise<string | null>;
}

function buildRawUrls(wxid: string, sess: string, id: string): { rawUrl: string; downloadUrl: string } {
  const sp = new URLSearchParams({ w: wxid, sess, id });
  return {
    rawUrl: `/api/msg/file_raw?${sp.toString()}`,
    downloadUrl: `/api/msg/file_raw?${sp.toString()}&download=1`,
  };
}

export function resolveLocalOrCachedFilePath(ctx: FileResolutionContext): string | null {
  const mediaUrl = ctx.meta?.media_url ?? "";
  if (!mediaUrl) return null;
  return (
    resolveLocalShareFilePath(ctx.localMediaDir, mediaUrl) ??
    resolveCachedFilePath(ctx.mediaCacheDir, mediaUrl)
  );
}

export async function resolveLocalOrCachedFilePathAsync(
  ctx: FileResolutionContext
): Promise<string | null> {
  const mediaUrl = ctx.meta?.media_url ?? "";
  if (!mediaUrl) return null;
  const local =
    (await resolveLocalShareFilePathAsync(ctx.localMediaDir, mediaUrl)) ??
    (await resolveCachedFilePathAsync(ctx.mediaCacheDir, mediaUrl));
  if (local) return local;
  if (!ctx.ensureMediaCached) return null;
  return ctx.ensureMediaCached(mediaUrl);
}

export async function buildFilePreviewPayload(ctx: FileResolutionContext): Promise<FilePreviewPayload> {
  const { wxid, sess, id, meta } = ctx;
  const { rawUrl, downloadUrl } = buildRawUrls(wxid, sess, id);

  if (!meta) {
    return {
      available: false,
      file_name: "",
      file_size: 0,
      file_ext: "",
      mime_type: "application/octet-stream",
      preview_kind: "unsupported",
      raw_url: rawUrl,
      download_url: downloadUrl,
      unavailable_reason: "未找到该文件消息记录",
    };
  }

  const ext = meta.file_ext.toLowerCase();
  const mimeType = getFileMimeType(ext);
  let previewKind = classifyPreviewKind(ext);
  const fileSize = meta.file_size;

  if (!meta.media_url) {
    return {
      available: false,
      file_name: meta.file_name,
      file_size: fileSize,
      file_ext: ext,
      mime_type: mimeType,
      preview_kind: previewKind,
      raw_url: rawUrl,
      download_url: downloadUrl,
      unavailable_reason: "当前备份记录未包含该文件的原始实体（仅保留了文件名与大小信息）",
    };
  }

  const localPath = await resolveLocalOrCachedFilePathAsync(ctx);

  const isDirectStreamKind =
    previewKind === "pdf" ||
    previewKind === "image" ||
    previewKind === "video" ||
    previewKind === "audio" ||
    (previewKind === "unsupported" && ext !== "doc" && ext !== "xls" && ext !== "ppt");

  if (isDirectStreamKind) {
    if (localPath) {
      const st = await fs.promises.stat(localPath);
      return {
        available: true,
        file_name: meta.file_name,
        file_size: fileSize || st.size,
        file_ext: ext,
        mime_type: mimeType,
        preview_kind: previewKind,
        raw_url: rawUrl,
        download_url: downloadUrl,
      };
    }
    return {
      available: false,
      file_name: meta.file_name,
      file_size: fileSize,
      file_ext: ext,
      mime_type: mimeType,
      preview_kind: previewKind,
      raw_url: rawUrl,
      download_url: downloadUrl,
      unavailable_reason: "文件实体暂不可用（当前本地备份未缓存该文件实体）",
    };
  }

  if (
    previewKind === "text" ||
    previewKind === "csv" ||
    previewKind === "json" ||
    previewKind === "markdown" ||
    previewKind === "html"
  ) {
    if (!localPath) {
      return {
        available: false,
        file_name: meta.file_name,
        file_size: fileSize,
        file_ext: ext,
        mime_type: mimeType,
        preview_kind: previewKind,
        raw_url: rawUrl,
        download_url: downloadUrl,
        unavailable_reason: "文件实体暂不可用（当前本地备份未缓存该文件实体）",
      };
    }
    const maxBytes = previewKind === "html" ? MAX_HTML_PREVIEW_BYTES : MAX_TEXT_PREVIEW_BYTES;
    const slice = await readLocalFileSliceAsync(localPath, maxBytes);

    const decoded = decodeTextSmart(slice.buffer, slice.truncated);
    if (decoded.isBinary) {
      return {
        available: true,
        file_name: meta.file_name,
        file_size: fileSize || slice.totalSize,
        file_ext: ext,
        mime_type: mimeType,
        preview_kind: "unsupported",
        raw_url: rawUrl,
        download_url: downloadUrl,
        unavailable_reason: "文件内容为二进制格式，请下载后使用对应软件打开",
      };
    }

    const basePayload: FilePreviewPayload = {
      available: true,
      file_name: meta.file_name,
      file_size: fileSize || slice.totalSize,
      file_ext: ext,
      mime_type: mimeType,
      preview_kind: previewKind,
      raw_url: rawUrl,
      download_url: downloadUrl,
      encoding: decoded.encoding,
      truncated: slice.truncated,
      text: decoded.text,
    };

    if (previewKind === "csv") {
      basePayload.sheets = [parseDelimitedText(decoded.text, ext === "tsv" ? "\t" : undefined)];
    }
    return basePayload;
  }

  const fullPath = localPath;

  if (!fullPath) {
    return {
      available: false,
      file_name: meta.file_name,
      file_size: fileSize,
      file_ext: ext,
      mime_type: mimeType,
      preview_kind: previewKind,
      raw_url: rawUrl,
      download_url: downloadUrl,
      unavailable_reason:
        fileSize > MAX_PREFETCH_FILE_BYTES
          ? "文件体积超过 64 MB 在线解析上限，请直接下载查看"
          : "文件实体暂不可用（当前本地备份未缓存该文件实体）",
    };
  }

  const realSize = (await fs.promises.stat(fullPath)).size;
  if (realSize > MAX_PREFETCH_FILE_BYTES) {
    return {
      available: true,
      file_name: meta.file_name,
      file_size: fileSize || realSize,
      file_ext: ext,
      mime_type: mimeType,
      preview_kind: "unsupported",
      raw_url: rawUrl,
      download_url: downloadUrl,
      unavailable_reason: "文件体积超过 64 MB 在线解析上限，请下载后本地查看",
    };
  }

  const archiveBuf = await fs.promises.readFile(fullPath);

  if (ext === "doc" || ext === "xls" || ext === "ppt") {
    if (isZipBuffer(archiveBuf)) {
      previewKind = ext === "doc" ? "docx" : ext === "xls" ? "xlsx" : "pptx";
    } else {
      return {
        available: true,
        file_name: meta.file_name,
        file_size: fileSize || realSize,
        file_ext: ext,
        mime_type: mimeType,
        preview_kind: "unsupported",
        raw_url: rawUrl,
        download_url: downloadUrl,
        unavailable_reason: "旧版二进制 Office 格式（.doc/.xls/.ppt）暂不支持直接解析，请下载后本地打开",
      };
    }
  }

  try {
    if (previewKind === "docx") {
      const parsed = await parseDocxBufferAsync(archiveBuf);
      return {
        available: true,
        file_name: meta.file_name,
        file_size: fileSize || realSize,
        file_ext: ext,
        mime_type: mimeType,
        preview_kind: "docx",
        raw_url: rawUrl,
        download_url: downloadUrl,
        blocks: parsed.blocks,
        truncated: parsed.truncated,
      };
    }

    if (previewKind === "xlsx") {
      const sheets = await parseXlsxBufferAsync(archiveBuf);
      return {
        available: true,
        file_name: meta.file_name,
        file_size: fileSize || realSize,
        file_ext: ext,
        mime_type: mimeType,
        preview_kind: "xlsx",
        raw_url: rawUrl,
        download_url: downloadUrl,
        sheets,
        truncated: sheets.some((s) => Boolean(s.truncated)),
      };
    }

    if (previewKind === "pptx") {
      const slides = await parsePptxBufferAsync(archiveBuf);
      return {
        available: true,
        file_name: meta.file_name,
        file_size: fileSize || realSize,
        file_ext: ext,
        mime_type: mimeType,
        preview_kind: "pptx",
        raw_url: rawUrl,
        download_url: downloadUrl,
        slides,
      };
    }

    if (previewKind === "zip") {
      const parsedZip = parseZipDirectory(archiveBuf);
      if (!parsedZip) {
        throw new Error("无法识别 ZIP 压缩包目录结构");
      }
      const truncated = parsedZip.entries.length > MAX_ZIP_ENTRIES;
      const entries: ZipPreviewEntry[] = parsedZip.entries.slice(0, MAX_ZIP_ENTRIES).map((e) => ({
        name: e.name,
        size: e.uncompressedSize,
        compressed_size: e.compressedSize,
        is_dir: e.isDir,
      }));
      return {
        available: true,
        file_name: meta.file_name,
        file_size: fileSize || realSize,
        file_ext: ext,
        mime_type: mimeType,
        preview_kind: "zip",
        raw_url: rawUrl,
        download_url: downloadUrl,
        entries,
        truncated,
        zip_stats: {
          total_files: parsedZip.totalFiles,
          total_dirs: parsedZip.totalDirs,
          total_uncompressed_bytes: parsedZip.totalUncompressedBytes,
          truncated,
        },
      };
    }
  } catch (err) {
    return {
      available: true,
      file_name: meta.file_name,
      file_size: fileSize || realSize,
      file_ext: ext,
      mime_type: mimeType,
      preview_kind: "unsupported",
      raw_url: rawUrl,
      download_url: downloadUrl,
      unavailable_reason:
        err instanceof Error ? `文档解析失败（${err.message}），请下载原文件查看` : "文档解析失败，请下载原文件查看",
    };
  }

  return {
    available: true,
    file_name: meta.file_name,
    file_size: fileSize || realSize,
    file_ext: ext,
    mime_type: mimeType,
    preview_kind: "unsupported",
    raw_url: rawUrl,
    download_url: downloadUrl,
  };
}

export async function serveMessageFileRaw(
  req: HttpByteStreamRequest,
  reply: HttpByteStreamResponder,
  ctx: FileResolutionContext & { forceDownload?: boolean }
): Promise<boolean> {
  const { meta } = ctx;
  if (!meta || !meta.media_url) {
    reply.code(404);
    reply.header("Content-Type", "application/problem+json; charset=utf-8");
    reply.send({
      type: "urn:amicite:problem:file-not-found",
      title: "文件实体不存在",
      status: 404,
      detail: "文件实体不存在",
      error_code: "FILE_NOT_FOUND",
      code: 404,
      msg: "文件实体不存在",
    });
    return false;
  }

  const ext = meta.file_ext.toLowerCase();
  const contentType = getFileMimeType(ext);
  const disposition: "inline" | "attachment" =
    ctx.forceDownload || isForceDownloadExt(ext) ? "attachment" : "inline";

  const extraHeaders: Record<string, string> = {
    "Content-Disposition": buildContentDisposition(disposition, meta.file_name),
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  };

  const filePath = await resolveLocalOrCachedFilePathAsync(ctx);
  if (filePath) {
    return await sendFileWithRange(
      req,
      reply,
      filePath,
      contentType,
      "private, max-age=86400",
      extraHeaders
    );
  }

  reply.code(404);
  reply.header("Content-Type", "application/problem+json; charset=utf-8");
  reply.send({
    type: "urn:amicite:problem:file-not-found",
    title: "文件实体不存在",
    status: 404,
    detail: "文件实体不存在",
    error_code: "FILE_NOT_FOUND",
    code: 404,
    msg: "文件实体不存在",
  });
  return false;
}
