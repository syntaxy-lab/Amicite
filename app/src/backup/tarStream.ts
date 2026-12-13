import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  createTarHeader,
  parseTarOctalOrBinarySize,
  readTarCString,
  TAR_BLOCK_SIZE,
} from "../tar/tarHeader.js";

export { createTarHeader, TAR_BLOCK_SIZE };

export const DEFAULT_MAX_TAR_UNPACK_BYTES = 32 * 1024 * 1024 * 1024; // 32 GiB
export const DEFAULT_MAX_TAR_ENTRIES = 250_000;
const MAX_IMPORT_MANIFEST_BYTES = 16 * 1024 * 1024;
const SMALL_TAR_ENTRY_LIMIT = 512 * 1024;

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

/**
 * 零拷贝分块队列读取器：避免 TAR 流式解包时每次收到 chunk 都整块 Buffer.concat 拷贝。
 */
class TarChunkQueue {
  private readonly chunks: Buffer[] = [];
  private headIdx = 0;
  private headOffset = 0;
  private totalBytes = 0;

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  get available(): number {
    return this.totalBytes;
  }

  private compact(): void {
    if (this.headIdx >= 16) {
      this.chunks.splice(0, this.headIdx);
      this.headIdx = 0;
    }
  }

  readExact(n: number): Buffer | null {
    if (this.totalBytes < n) return null;
    const head = this.chunks[this.headIdx];
    if (!head) return null;
    const headAvail = head.length - this.headOffset;
    if (headAvail >= n) {
      const view = head.subarray(this.headOffset, this.headOffset + n);
      this.consume(n);
      return view;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const cur = this.chunks[this.headIdx];
      if (!cur) break;
      const avail = cur.length - this.headOffset;
      const take = Math.min(avail, n - written);
      cur.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.consume(take);
    }
    return out;
  }

  takeUpTo(maxLen: number): Buffer {
    if (this.totalBytes === 0 || maxLen <= 0) return Buffer.alloc(0);
    const head = this.chunks[this.headIdx];
    if (!head) return Buffer.alloc(0);
    const avail = head.length - this.headOffset;
    const take = Math.min(avail, maxLen);
    const slice = head.subarray(this.headOffset, this.headOffset + take);
    this.consume(take);
    return slice;
  }

  skipUpTo(maxLen: number): number {
    const skipped = Math.min(this.totalBytes, maxLen);
    let rem = skipped;
    while (rem > 0) {
      const head = this.chunks[this.headIdx];
      if (!head) break;
      const avail = head.length - this.headOffset;
      const step = Math.min(avail, rem);
      this.consume(step);
      rem -= step;
    }
    return skipped;
  }

  private consume(n: number): void {
    this.totalBytes -= n;
    this.headOffset += n;
    const head = this.chunks[this.headIdx];
    if (!head) return;
    if (this.headOffset >= head.length) {
      this.headIdx += 1;
      this.headOffset = 0;
      this.compact();
    }
  }
}

export interface UnpackTarOptions {
  directMediaCacheDir?: string;
  maxTotalBytes?: number;
  maxEntries?: number;
  onProgress?: (info: { bytesRead: number; totalBytes: number; extractedFiles: number }) => void;
}

/**
 * Stream-unpack a `.tar.gz` archive safely into `destDir` (and optional direct `media_cache/`)
 * with decompression-bomb byte & entry circuit breakers and non-blocking async file writes.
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

  let totalBytes = 0;
  try {
    totalBytes = (await fs.promises.stat(tarGzPath)).size;
  } catch {
    totalBytes = 0;
  }

  let bytesRead = 0;
  let decompressedBytes = 0;
  let extractedPayloadBytes = 0;
  let entryCount = 0;
  let extractedFiles = 0;
  let lastProgressEmitAt = 0;
  const emitProgress = (force = false) => {
    if (!opts.onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressEmitAt < 200) return;
    lastProgressEmitAt = now;
    opts.onProgress({
      bytesRead: Math.min(bytesRead, totalBytes || bytesRead),
      totalBytes,
      extractedFiles,
    });
  };

  const gunzip = zlib.createGunzip();
  const input = fs.createReadStream(tarGzPath, { highWaterMark: 256 * 1024 });
  input.on("data", (chunk: Buffer | string) => {
    bytesRead += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    emitProgress(false);
  });
  input.on("error", (err) => {
    gunzip.destroy(err);
  });
  const unpacked = input.pipe(gunzip);

  const createdDirs = new Set<string>();
  const ensureDirAsync = async (dirPath: string): Promise<void> => {
    if (createdDirs.has(dirPath)) return;
    await fs.promises.mkdir(dirPath, { recursive: true });
    createdDirs.add(dirPath);
  };

  const queue = new TarChunkQueue();
  let state: "header" | "body" | "pad" | "done" = "header";
  let curOut: fs.WriteStream | null = null;
  let curOutError: Error | null = null;
  let curSmallTargetPath: string | null = null;
  let curSmallChunks: Buffer[] | null = null;
  let curSkipBody = false;
  let curIsDirectMedia = false;
  let directMediaRestored = 0;
  let remainingBody = 0;
  let remainingPad = 0;

  const closeCurrentOut = async () => {
    if (curSmallTargetPath && curSmallChunks) {
      const target = curSmallTargetPath;
      const chunks = curSmallChunks;
      curSmallTargetPath = null;
      curSmallChunks = null;
      const data =
        chunks.length === 0
          ? Buffer.alloc(0)
          : chunks.length === 1
          ? (chunks[0] ?? Buffer.alloc(0))
          : Buffer.concat(chunks);
      await fs.promises.writeFile(target, data);
      extractedFiles += 1;
      if (curIsDirectMedia) {
        directMediaRestored += 1;
      }
      curIsDirectMedia = false;
      curSkipBody = false;
      emitProgress(false);
      return;
    }
    if (curOut) {
      const stream = curOut;
      const pendingErr = curOutError;
      const countMedia = curIsDirectMedia;
      curOut = null;
      curOutError = null;
      curIsDirectMedia = false;
      curSkipBody = false;
      if (pendingErr) {
        stream.destroy();
        throw pendingErr;
      }
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        stream.once("error", onError);
        stream.end(() => {
          stream.off("error", onError);
          resolve();
        });
      });
      extractedFiles += 1;
      if (countMedia) {
        directMediaRestored += 1;
      }
      emitProgress(false);
      return;
    }
    curIsDirectMedia = false;
    curSkipBody = false;
  };

  const writeToOut = async (chunk: Buffer) => {
    if (curSkipBody || chunk.length === 0) return;
    if (curSmallChunks !== null) {
      curSmallChunks.push(Buffer.from(chunk));
      return;
    }
    if (!curOut) return;
    if (curOutError) throw curOutError;
    const stream = curOut;
    if (!stream.write(chunk)) {
      if (curOutError) throw curOutError;
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanupWait();
          resolve();
        };
        const onError = (err: Error) => {
          cleanupWait();
          reject(err);
        };
        const cleanupWait = () => {
          stream.off("drain", onDrain);
          stream.off("error", onError);
        };
        stream.once("drain", onDrain);
        stream.once("error", onError);
      });
    }
  };

  try {
    for await (const rawChunk of unpacked) {
      if (state === "done") continue;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      decompressedBytes += chunk.length;
      if (decompressedBytes > maxTotalBytes) {
        throw new Error(
          `归档解压总体积超出安全上限 (${Math.round(maxTotalBytes / (1024 * 1024))} MB)，已触发防炸弹熔断`
        );
      }
      queue.push(chunk);

      while (queue.available > 0) {
        if ((state as string) === "done") break;
        if (state === "header") {
          const hdr = queue.readExact(TAR_BLOCK_SIZE);
          if (!hdr) break;

          let allZero = true;
          for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
            if (hdr[i] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            state = "done";
            break;
          }

          entryCount += 1;
          if (entryCount > maxEntries) {
            throw new Error(`归档包含的文件条目数超出安全上限 (${maxEntries})，已中止解包`);
          }

          const rawName = readTarCString(hdr, 0, 100);
          const rawPrefix = readTarCString(hdr, 345, 155);
          const joinedName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
          const typeFlag = hdr.toString("ascii", 156, 157);
          const size = parseTarOctalOrBinarySize(hdr, 124, 12);
          if (size < 0) {
            throw new Error(`归档条目大小字段损坏: ${joinedName}`);
          }
          extractedPayloadBytes += size;
          if (extractedPayloadBytes > maxTotalBytes) {
            throw new Error(
              `归档声明的文件总大小超出安全上限 (${Math.round(maxTotalBytes / (1024 * 1024))} MB)，已触发防炸弹熔断`
            );
          }
          remainingPad = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

          const safeRel = sanitizeArchiveEntryPath(joinedName);
          if (!safeRel || (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5")) {
            curSkipBody = true;
            remainingBody = size;
            state = size > 0 ? "body" : remainingPad > 0 ? "pad" : "header";
            if (size === 0) curSkipBody = false;
            continue;
          }
          if (safeRel === "manifest.json" && size > MAX_IMPORT_MANIFEST_BYTES) {
            throw new Error("归档文件 manifest.json 体积异常");
          }

          let targetPath = path.resolve(resolvedDestDir, safeRel);
          if (targetPath !== resolvedDestDir && !targetPath.startsWith(resolvedDestDir + path.sep)) {
            throw new Error(`非法归档路径: ${joinedName}`);
          }

          curIsDirectMedia = false;
          curSkipBody = false;
          if (resolvedDirectMediaDir && safeRel.startsWith("media_cache/")) {
            const mediaSubRel = safeRel.slice("media_cache/".length);
            if (!mediaSubRel) {
              await ensureDirAsync(resolvedDirectMediaDir);
              state = "header";
              continue;
            }
            const mediaTarget = path.resolve(resolvedDirectMediaDir, mediaSubRel);
            if (
              mediaTarget !== resolvedDirectMediaDir &&
              !mediaTarget.startsWith(resolvedDirectMediaDir + path.sep)
            ) {
              throw new Error(`非法归档路径: ${joinedName}`);
            }
            if (typeFlag === "5") {
              await ensureDirAsync(mediaTarget);
              state = "header";
              continue;
            }
            let mediaExists = false;
            try {
              await fs.promises.access(mediaTarget);
              mediaExists = true;
            } catch {
              mediaExists = false;
            }
            if (mediaExists) {
              curSkipBody = true;
              remainingBody = size;
              state = size > 0 ? "body" : remainingPad > 0 ? "pad" : "header";
              if (size === 0) curSkipBody = false;
              continue;
            }
            targetPath = mediaTarget;
            curIsDirectMedia = true;
          }

          if (typeFlag === "5") {
            await ensureDirAsync(targetPath);
            state = "header";
            continue;
          }

          await ensureDirAsync(path.dirname(targetPath));
          remainingBody = size;
          if (remainingBody === 0) {
            await fs.promises.writeFile(targetPath, Buffer.alloc(0));
            extractedFiles += 1;
            if (curIsDirectMedia) {
              directMediaRestored += 1;
              curIsDirectMedia = false;
            }
            emitProgress(false);
            state = remainingPad > 0 ? "pad" : "header";
          } else if (remainingBody <= SMALL_TAR_ENTRY_LIMIT) {
            curSmallTargetPath = targetPath;
            curSmallChunks = [];
            state = "body";
          } else {
            curOutError = null;
            const out = fs.createWriteStream(targetPath, { highWaterMark: 1024 * 1024 });
            out.on("error", (err) => {
              curOutError = err;
            });
            curOut = out;
            state = "body";
          }
        } else if (state === "body") {
          const slice = queue.takeUpTo(remainingBody);
          remainingBody -= slice.length;
          await writeToOut(slice);
          if (remainingBody === 0) {
            await closeCurrentOut();
            state = remainingPad > 0 ? "pad" : "header";
          }
        } else if (state === "pad") {
          const skipped = queue.skipUpTo(remainingPad);
          remainingPad -= skipped;
          if (remainingPad === 0) {
            state = "header";
          }
        }
      }
    }
    await closeCurrentOut();
    emitProgress(true);
    return { directMediaRestored };
  } catch (err) {
    curSmallTargetPath = null;
    curSmallChunks = null;
    curSkipBody = false;
    curIsDirectMedia = false;
    if (curOut) {
      curOut.destroy();
      curOut = null;
      curOutError = null;
    }
    throw err;
  } finally {
    if (!input.destroyed) {
      input.destroy();
    }
    if (!gunzip.destroyed) {
      gunzip.destroy();
    }
  }
}
