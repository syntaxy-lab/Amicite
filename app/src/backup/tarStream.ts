import fs from "node:fs";
import path from "node:path";
import { createTarHeader, TAR_BLOCK_SIZE } from "../tar/tarHeader.js";
import { extractTarGzStream } from "../tar/tarStreamExtractor.js";

export { createTarHeader, TAR_BLOCK_SIZE };

export const DEFAULT_MAX_TAR_UNPACK_BYTES = 32 * 1024 * 1024 * 1024; // 32 GiB
export const DEFAULT_MAX_TAR_ENTRIES = 250_000;
const MAX_IMPORT_MANIFEST_BYTES = 16 * 1024 * 1024;

function sanitizeArchiveEntryPath(rawPath: string): string | null {
  const normalized = path.posix.normalize(`/${rawPath.replace(/\\/g, "/")}`).replace(/^\/+/, "");
  if (!normalized || normalized === "." || normalized.startsWith("..") || normalized.includes("\0")) {
    return null;
  }
  return normalized;
}

/** Stream a file in 256 KiB chunks for zero-accumulation TAR packaging. */
export async function* readFileChunks(filePath: string): AsyncGenerator<Buffer> {
  const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
  try {
    for await (const chunk of stream) {
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    }
  } finally {
    if (!stream.destroyed) {
      stream.destroy();
    }
  }
}

/** Recursively enumerate all files under `rootDir` with relative POSIX-like paths. */
export function listFilesRecursive(
  rootDir: string,
  baseRel = ""
): Array<{ abs: string; rel: string; size: number; mtimeSec: number }> {
  if (!fs.existsSync(rootDir)) return [];
  const results: Array<{ abs: string; rel: string; size: number; mtimeSec: number }> = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const abs = path.join(rootDir, entry.name);
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(abs, rel));
    } else if (entry.isFile()) {
      const st = fs.statSync(abs);
      results.push({ abs, rel, size: st.size, mtimeSec: Math.floor(st.mtimeMs / 1000) });
    }
  }
  return results;
}

export interface UnpackTarOptions {
  directMediaCacheDir?: string;
  maxTotalBytes?: number;
  maxEntries?: number;
  onMediaEntry?: (size: number) => void;
  onProgress?: (info: { bytesRead: number; totalBytes: number; extractedFiles: number }) => void;
}

/**
 * Stream-unpack a `.tar.gz` archive safely into `destDir` (and optional direct `media_cache/`)
 * via the shared `extractTarGzStream` engine with decompression-bomb byte & entry circuit breakers.
 */
export async function unpackTarArchiveToDir(
  tarGzPath: string,
  destDir: string,
  opts: UnpackTarOptions = {}
): Promise<{ directMediaRestored: number }> {
  const resolvedDestDir = path.resolve(destDir);
  const resolvedDirectMediaDir = opts.directMediaCacheDir
    ? path.resolve(opts.directMediaCacheDir)
    : "";
  const maxTotalBytes =
    typeof opts.maxTotalBytes === "number" && opts.maxTotalBytes > 0
      ? opts.maxTotalBytes
      : DEFAULT_MAX_TAR_UNPACK_BYTES;
  const maxEntries =
    typeof opts.maxEntries === "number" && opts.maxEntries > 0
      ? opts.maxEntries
      : DEFAULT_MAX_TAR_ENTRIES;

  let directMediaRestored = 0;

  await extractTarGzStream(tarGzPath, {
    maxTotalBytes,
    maxEntries,
    label: "归档",
    onInputProgress: opts.onProgress,
    onFileExtracted: ({ tag }) => {
      if (tag === "direct_media") {
        directMediaRestored += 1;
      }
    },
    resolveEntry: async ({ rawPath, typeFlag, size }) => {
      const safeRel = sanitizeArchiveEntryPath(rawPath);
      if (!safeRel || (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5")) {
        return { action: "skip" };
      }
      if (safeRel === "manifest.json" && size > MAX_IMPORT_MANIFEST_BYTES) {
        throw new Error("归档文件 manifest.json 体积异常");
      }

      let targetPath = path.resolve(resolvedDestDir, safeRel);
      if (targetPath !== resolvedDestDir && !targetPath.startsWith(resolvedDestDir + path.sep)) {
        throw new Error(`非法归档路径: ${rawPath}`);
      }

      if (safeRel.startsWith("media_cache/")) opts.onMediaEntry?.(size);
      let isDirectMedia = false;
      if (resolvedDirectMediaDir && safeRel.startsWith("media_cache/")) {
        const mediaSubRel = safeRel.slice("media_cache/".length);
        if (!mediaSubRel) {
          return { action: "mkdir", targetPath: resolvedDirectMediaDir };
        }
        const mediaTarget = path.resolve(resolvedDirectMediaDir, mediaSubRel);
        if (
          mediaTarget !== resolvedDirectMediaDir &&
          !mediaTarget.startsWith(resolvedDirectMediaDir + path.sep)
        ) {
          throw new Error(`非法归档路径: ${rawPath}`);
        }
        if (typeFlag === "5") {
          return { action: "mkdir", targetPath: mediaTarget };
        }
        try {
          await fs.promises.access(mediaTarget);
          return { action: "skip" };
        } catch {
          // media target does not exist yet
        }
        targetPath = mediaTarget;
        isDirectMedia = true;
      }

      if (typeFlag === "5") {
        return { action: "mkdir", targetPath };
      }
      return {
        action: "write",
        targetPath,
        ...(isDirectMedia ? { tag: "direct_media" } : {}),
      };
    },
  });

  return { directMediaRestored };
}
