import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const TAR_BLOCK_SIZE = 512;
const MAX_IMPORT_MANIFEST_BYTES = 16 * 1024 * 1024;
const SMALL_TAR_ENTRY_LIMIT = 512 * 1024;

function encodeOctal(value: number, length: number): Buffer {
  const buf = Buffer.alloc(length, 0x30);
  const oct = Math.max(0, Math.floor(value)).toString(8);
  const maxDigits = length - 1;
  const trimmed = oct.length > maxDigits ? oct.slice(-maxDigits) : oct;
  buf.write(trimmed, maxDigits - trimmed.length, "ascii");
  buf[length - 1] = 0;
  return buf;
}

function encodeTarSize(size: number): Buffer {
  // Standard ustar uses 11 octal digits (up to ~8 GiB). Above that, GNU base-256 handles arbitrary sizes.
  if (size <= 0o77777777777) {
    return encodeOctal(size, 12);
  }
  const buf = Buffer.alloc(12, 0);
  buf[0] = 0x80;
  let remaining = BigInt(Math.floor(size));
  for (let i = 11; i >= 1; i -= 1) {
    buf[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return buf;
}

function splitTarPath(rawName: string): { name: string; prefix: string } {
  const clean = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
  if (Buffer.byteLength(clean, "utf8") <= 100) {
    return { name: clean, prefix: "" };
  }
  const parts = clean.split("/");
  let name = parts.pop() ?? clean;
  while (parts.length > 0 && Buffer.byteLength(`${parts[parts.length - 1]}/${name}`, "utf8") <= 100) {
    name = `${parts.pop()}/${name}`;
  }
  const prefix = parts.join("/");
  if (Buffer.byteLength(name, "utf8") > 100 || Buffer.byteLength(prefix, "utf8") > 155) {
    throw new Error(`归档文件路径过长，无法打包: ${rawName}`);
  }
  return { name, prefix };
}

/** Build a 512-byte POSIX USTAR header (with GNU base-256 size fallback >8 GiB). */
export function createTarHeader(
  entryPath: string,
  size: number,
  mtimeSec: number,
  typeFlag = "0"
): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  const { name, prefix } = splitTarPath(entryPath);

  header.write(name, 0, 100, "utf8");
  encodeOctal(typeFlag === "5" ? 0o755 : 0o644, 8).copy(header, 100);
  encodeOctal(0, 8).copy(header, 108);
  encodeOctal(0, 8).copy(header, 116);
  encodeTarSize(size).copy(header, 124);
  encodeOctal(mtimeSec, 12).copy(header, 136);
  // Checksum field filled with ASCII spaces prior to computing checksum
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) {
    header.write(prefix, 345, 155, "utf8");
  }

  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    sum += header[i] ?? 0;
  }
  const chk = encodeOctal(sum, 7);
  chk.copy(header, 148);
  header[155] = 0x20;
  return header;
}

function parseTarSize(buf: Buffer): number {
  if (((buf[0] ?? 0) & 0x80) !== 0) {
    let val = 0n;
    for (let i = 1; i < 12; i += 1) {
      val = (val << 8n) + BigInt(buf[i] ?? 0);
    }
    return Number(val);
  }
  const raw = buf.toString("ascii").replace(/\0.*$/, "").trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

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

/** Stream-unpack a `.tar.gz` archive safely into `destDir` (and optional direct `media_cache/`). */
export async function unpackTarArchiveToDir(
  tarGzPath: string,
  destDir: string,
  opts: {
    directMediaCacheDir?: string;
    onProgress?: (info: { bytesRead: number; totalBytes: number; extractedFiles: number }) => void;
  } = {}
): Promise<{ directMediaRestored: number }> {
  const resolvedDestDir = path.resolve(destDir);
  const resolvedDirectMediaDir = opts.directMediaCacheDir
    ? path.resolve(opts.directMediaCacheDir)
    : "";
  const totalBytes = fs.existsSync(tarGzPath) ? fs.statSync(tarGzPath).size : 0;
  let bytesRead = 0;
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
  const ensureDir = (dirPath: string) => {
    if (createdDirs.has(dirPath)) return;
    fs.mkdirSync(dirPath, { recursive: true });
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
        chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
      fs.writeFileSync(target, data);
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

          const rawName = hdr.toString("utf8", 0, 100).replace(/\0.*$/, "");
          const rawPrefix = hdr.toString("utf8", 345, 500).replace(/\0.*$/, "");
          const joinedName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
          const typeFlag = hdr.toString("ascii", 156, 157);
          const size = parseTarSize(hdr.subarray(124, 136));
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
              ensureDir(resolvedDirectMediaDir);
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
              ensureDir(mediaTarget);
              state = "header";
              continue;
            }
            if (fs.existsSync(mediaTarget)) {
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
            ensureDir(targetPath);
            state = "header";
            continue;
          }

          ensureDir(path.dirname(targetPath));
          remainingBody = size;
          if (remainingBody === 0) {
            fs.writeFileSync(targetPath, Buffer.alloc(0));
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
