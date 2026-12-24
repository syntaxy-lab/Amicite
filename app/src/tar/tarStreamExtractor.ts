import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  parsePaxRecords,
  parseTarOctalOrBinarySize,
  readTarCString,
  TAR_BLOCK_SIZE,
} from "./tarHeader.js";

const SMALL_TAR_ENTRY_LIMIT = 512 * 1024;
const MAX_META_HEADER_ENTRY_BYTES = 1024 * 1024;

/**
 * 零拷贝分块队列读取器：避免 TAR 流式解包时每次收到 chunk 都整块 Buffer.concat 产生 O(N^2) 拷贝。
 */
export class TarChunkQueue {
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
    if (n === 0) return Buffer.alloc(0);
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

export interface TarEntryMetadata {
  rawPath: string;
  typeFlag: string;
  size: number;
}

export type TarResolvedEntryAction =
  | { action: "skip" }
  | { action: "mkdir"; targetPath: string }
  | { action: "write"; targetPath: string; mode?: number; tag?: string };

export interface TarStreamExtractOptions {
  maxTotalBytes: number;
  maxEntries?: number;
  maxSingleEntryBytes?: number;
  /**
   * When `false` (OCI layer tarballs), consecutive zero blocks do not prematurely stop
   * before checking remaining blocks in concatenated streams, and truncated bodies throw.
   */
  stopOnZeroBlock?: boolean;
  strictTruncation?: boolean;
  label?: string;
  resolveEntry: (
    entry: TarEntryMetadata
  ) => Promise<TarResolvedEntryAction> | TarResolvedEntryAction;
  onInputProgress?: (info: {
    bytesRead: number;
    totalBytes: number;
    extractedFiles: number;
  }) => void;
  onFileExtracted?: (info: {
    targetPath: string;
    rawPath: string;
    size: number;
    tag?: string;
  }) => void;
}

/**
 * 统一的流式安全 `.tar.gz` 解包核心引擎（SSOT）：
 * - 基于 O(1) `TarChunkQueue` 消除整块 `Buffer.concat` 内存抖动
 * - 完整支持 POSIX USTAR (`name` + `prefix`)、GNU LongLink (`L`) 与 POSIX PAX (`x` / `g`) 扩展头
 * - 内置解压流字节上限、声明载荷总上限与最大条目数三重防炸弹熔断
 * - 小文件直写与大文件背压流式落盘自动切换
 */
export async function extractTarGzStream(
  tarGzPath: string,
  opts: TarStreamExtractOptions
): Promise<{ extractedFiles: number }> {
  const maxTotalBytes = opts.maxTotalBytes;
  const maxEntries = opts.maxEntries ?? 250_000;
  const maxSingleEntryBytes = opts.maxSingleEntryBytes ?? maxTotalBytes;
  const stopOnZeroBlock = opts.stopOnZeroBlock ?? true;
  const strictTruncation = opts.strictTruncation ?? false;
  const label = opts.label || "归档";

  let totalBytes = 0;
  try {
    totalBytes = (await fs.promises.stat(tarGzPath)).size;
  } catch {
    totalBytes = 0;
  }

  let bytesRead = 0;
  let decompressedBytes = 0;
  let declaredWrittenBytes = 0;
  let entryCount = 0;
  let extractedFiles = 0;
  let lastProgressEmitAt = 0;

  const emitProgress = (force = false) => {
    if (!opts.onInputProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressEmitAt < 200) return;
    lastProgressEmitAt = now;
    opts.onInputProgress({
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
  let state: "header" | "meta_body" | "body" | "pad" | "done" = "header";
  let metaKind: "longlink" | "pax_local" | "pax_global" | null = null;
  let metaChunks: Buffer[] = [];
  let pendingLongName = "";
  let pendingPaxPath = "";
  let pendingPaxSize: number | null = null;

  let curOut: fs.WriteStream | null = null;
  let curOutError: Error | null = null;
  let curSmallTargetPath: string | null = null;
  let curSmallMode: number | undefined;
  let curSmallChunks: Buffer[] | null = null;
  let curSkipBody = false;
  let curEntryMeta: { targetPath: string; rawPath: string; size: number; tag?: string } | null =
    null;
  let remainingBody = 0;
  let remainingPad = 0;

  const finishExtractedFile = (meta: {
    targetPath: string;
    rawPath: string;
    size: number;
    tag?: string;
  }) => {
    extractedFiles += 1;
    opts.onFileExtracted?.(meta);
    emitProgress(false);
  };

  const closeCurrentOut = async () => {
    const finishedMeta = curEntryMeta;
    curEntryMeta = null;

    if (curSmallTargetPath && curSmallChunks) {
      const target = curSmallTargetPath;
      const mode = curSmallMode;
      const chunks = curSmallChunks;
      curSmallTargetPath = null;
      curSmallMode = undefined;
      curSmallChunks = null;
      curSkipBody = false;
      const data =
        chunks.length === 0
          ? Buffer.alloc(0)
          : chunks.length === 1
          ? (chunks[0] ?? Buffer.alloc(0))
          : Buffer.concat(chunks);
      await fs.promises.writeFile(target, data, mode !== undefined ? { mode } : undefined);
      if (finishedMeta) {
        finishExtractedFile(finishedMeta);
      }
      return;
    }

    if (curOut) {
      const stream = curOut;
      const pendingErr = curOutError;
      curOut = null;
      curOutError = null;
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
      if (finishedMeta) {
        finishExtractedFile(finishedMeta);
      }
      return;
    }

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

  const applyCompletedMetaHeader = () => {
    const rawBuf =
      metaChunks.length === 0
        ? Buffer.alloc(0)
        : metaChunks.length === 1
        ? (metaChunks[0] ?? Buffer.alloc(0))
        : Buffer.concat(metaChunks);
    metaChunks = [];
    if (metaKind === "longlink") {
      pendingLongName = rawBuf.toString("utf8").replace(/\0+$/, "");
    } else if (metaKind === "pax_local") {
      const pax = parsePaxRecords(rawBuf);
      if (pax.path) pendingPaxPath = pax.path;
      if (pax.size) {
        const parsedSz = Number.parseInt(pax.size, 10);
        if (Number.isFinite(parsedSz) && parsedSz >= 0) {
          pendingPaxSize = parsedSz;
        }
      }
    }
    metaKind = null;
  };

  try {
    for await (const rawChunk of unpacked) {
      if (state === "done") continue;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      decompressedBytes += chunk.length;
      if (decompressedBytes > maxTotalBytes) {
        throw new Error(
          `${label}解压总体积超出安全上限 (${Math.round(maxTotalBytes / (1024 * 1024))} MB)，已触发防炸弹熔断`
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
            if (stopOnZeroBlock) {
              state = "done";
              break;
            }
            continue;
          }

          const rawName = readTarCString(hdr, 0, 100);
          const rawPrefix = readTarCString(hdr, 345, 155);
          const typeByte = hdr[156] ?? 0;
          const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
          const size = pendingPaxSize ?? parseTarOctalOrBinarySize(hdr, 124, 12);
          pendingPaxSize = null;
          if (size < 0 || size > maxSingleEntryBytes) {
            throw new Error(`${label} TAR 条目大小不合法: ${rawName}`);
          }
          remainingPad = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

          if (typeFlag === "L" || typeFlag === "x" || typeFlag === "g") {
            if (size > MAX_META_HEADER_ENTRY_BYTES) {
              throw new Error(`${label} TAR 扩展元数据头过大`);
            }
            metaKind =
              typeFlag === "L"
                ? "longlink"
                : typeFlag === "x"
                ? "pax_local"
                : "pax_global";
            metaChunks = [];
            remainingBody = size;
            if (remainingBody === 0) {
              applyCompletedMetaHeader();
              state = remainingPad > 0 ? "pad" : "header";
            } else {
              state = "meta_body";
            }
            continue;
          }

          entryCount += 1;
          if (entryCount > maxEntries) {
            throw new Error(`${label}包含的文件条目数超出安全上限 (${maxEntries})，已中止解包`);
          }

          const joinedPath =
            pendingPaxPath ||
            pendingLongName ||
            (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
          pendingPaxPath = "";
          pendingLongName = "";

          const decision = await opts.resolveEntry({
            rawPath: joinedPath,
            typeFlag,
            size,
          });

          if (decision.action === "skip") {
            curSkipBody = true;
            remainingBody = size;
            state = size > 0 ? "body" : remainingPad > 0 ? "pad" : "header";
            if (size === 0) curSkipBody = false;
            continue;
          }

          if (decision.action === "mkdir") {
            await ensureDirAsync(decision.targetPath);
            curSkipBody = true;
            remainingBody = size;
            state = size > 0 ? "body" : remainingPad > 0 ? "pad" : "header";
            if (size === 0) curSkipBody = false;
            continue;
          }

          declaredWrittenBytes += size;
          if (declaredWrittenBytes > maxTotalBytes) {
            throw new Error(
              `${label}解压总体积超出安全上限 (${Math.round(maxTotalBytes / (1024 * 1024))} MB)，已触发防炸弹熔断`
            );
          }

          const targetPath = decision.targetPath;
          await ensureDirAsync(path.dirname(targetPath));
          curSkipBody = false;
          remainingBody = size;
          const fileMeta = {
            targetPath,
            rawPath: joinedPath,
            size,
            tag: decision.tag,
          };

          if (remainingBody === 0) {
            await fs.promises.writeFile(
              targetPath,
              Buffer.alloc(0),
              decision.mode !== undefined ? { mode: decision.mode } : undefined
            );
            finishExtractedFile(fileMeta);
            state = remainingPad > 0 ? "pad" : "header";
          } else if (remainingBody <= SMALL_TAR_ENTRY_LIMIT) {
            curSmallTargetPath = targetPath;
            curSmallMode = decision.mode;
            curSmallChunks = [];
            curEntryMeta = fileMeta;
            state = "body";
          } else {
            curOutError = null;
            const out = fs.createWriteStream(targetPath, {
              highWaterMark: 1024 * 1024,
              ...(decision.mode !== undefined ? { mode: decision.mode } : {}),
            });
            out.on("error", (err) => {
              curOutError = err;
            });
            curOut = out;
            curEntryMeta = fileMeta;
            state = "body";
          }
        } else if (state === "meta_body") {
          const slice = queue.takeUpTo(remainingBody);
          if (slice.length > 0) {
            metaChunks.push(Buffer.from(slice));
            remainingBody -= slice.length;
          }
          if (remainingBody === 0) {
            applyCompletedMetaHeader();
            state = remainingPad > 0 ? "pad" : "header";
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

    if (
      strictTruncation &&
      (state === "meta_body" ||
        (state === "body" && remainingBody > 0) ||
        (state === "pad" && remainingPad > 0))
    ) {
      throw new Error(`${label} TAR 流意外截断`);
    }

    await closeCurrentOut();
    emitProgress(true);
    return { extractedFiles };
  } catch (err) {
    curSmallTargetPath = null;
    curSmallMode = undefined;
    curSmallChunks = null;
    curEntryMeta = null;
    curSkipBody = false;
    metaChunks = [];
    metaKind = null;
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
