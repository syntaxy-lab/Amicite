import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const inflateRawAsync = promisify(zlib.inflateRaw);

export const MAX_OFFICE_ENTRY_BYTES = 16 * 1024 * 1024;

export interface InternalZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDir: boolean;
}

export interface ParsedZipArchive {
  entries: InternalZipEntry[];
  byName: Map<string, InternalZipEntry>;
  totalEntries: number;
  totalFiles: number;
  totalDirs: number;
  totalUncompressedBytes: number;
}

function decodeZipEntryName(rawNameBuf: Buffer, flags: number): string {
  if ((flags & 0x0800) !== 0) {
    return rawNameBuf.toString("utf8");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(rawNameBuf);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(rawNameBuf);
    } catch {
      return rawNameBuf.toString("latin1");
    }
  }
}

export function isZipBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05) &&
    (buf[3] === 0x04 || buf[3] === 0x06)
  );
}

export function normalizeZipPath(target: string, baseDir = "xl"): string {
  const clean = target.replace(/\\/g, "/");
  if (clean.startsWith("/")) return clean.replace(/^\/+/, "");
  return path.posix.normalize(`${baseDir}/${clean}`);
}

/**
 * 解析 ZIP 中央目录索引，按需支持单文件安全解压。
 */
export function parseZipDirectory(buf: Buffer): ParsedZipArchive | null {
  if (buf.length < 22) return null;
  const minStart = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) return null;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) return null;

  const entries: InternalZipEntry[] = [];
  const byName = new Map<string, InternalZipEntry>();
  let totalFiles = 0;
  let totalDirs = 0;
  let totalUncompressedBytes = 0;

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (cursor + 46 <= cdEnd && cursor + 46 <= buf.length) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > buf.length) break;

    const rawName = decodeZipEntryName(buf.subarray(cursor + 46, nameEnd), flags);
    const normalizedName = rawName.replace(/\\/g, "/");
    const isDir = normalizedName.endsWith("/");
    if (isDir) totalDirs += 1;
    else {
      totalFiles += 1;
      totalUncompressedBytes += uncompressedSize;
    }

    const entry: InternalZipEntry = {
      name: normalizedName,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDir,
    };
    entries.push(entry);
    byName.set(normalizedName, entry);

    cursor = nameEnd + extraLen + commentLen;
  }

  return {
    entries,
    byName,
    totalEntries: Math.max(totalEntries, entries.length),
    totalFiles,
    totalDirs,
    totalUncompressedBytes,
  };
}

function locateCompressedSlice(
  archiveBuf: Buffer,
  entry: InternalZipEntry,
  maxOutputBytes: number
): Buffer | null {
  if (entry.uncompressedSize > maxOutputBytes) {
    throw new Error(`ZIP 条目 ${entry.name} 解压体积超出预览限制`);
  }
  const off = entry.localHeaderOffset;
  if (off < 0 || off + 30 > archiveBuf.length) return null;
  if (archiveBuf.readUInt32LE(off) !== 0x04034b50) return null;

  const localNameLen = archiveBuf.readUInt16LE(off + 26);
  const localExtraLen = archiveBuf.readUInt16LE(off + 28);
  const dataStart = off + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataStart < 0 || dataEnd > archiveBuf.length) return null;

  return archiveBuf.subarray(dataStart, dataEnd);
}

export function extractZipEntryBuffer(
  archiveBuf: Buffer,
  entry: InternalZipEntry,
  maxOutputBytes = MAX_OFFICE_ENTRY_BYTES
): Buffer | null {
  if (entry.isDir) return Buffer.alloc(0);
  const slice = locateCompressedSlice(archiveBuf, entry, maxOutputBytes);
  if (!slice) return null;
  if (entry.method === 0) {
    return slice.length > maxOutputBytes ? null : Buffer.from(slice);
  }
  if (entry.method === 8) {
    return zlib.inflateRawSync(slice, { maxOutputLength: maxOutputBytes });
  }
  return null;
}

/**
 * 异步解压单个 ZIP 条目（通过 libuv 线程池执行 zlib.inflateRaw，不阻塞 Node 主线程事件循环）。
 */
export async function extractZipEntryBufferAsync(
  archiveBuf: Buffer,
  entry: InternalZipEntry,
  maxOutputBytes = MAX_OFFICE_ENTRY_BYTES
): Promise<Buffer | null> {
  if (entry.isDir) return Buffer.alloc(0);
  const slice = locateCompressedSlice(archiveBuf, entry, maxOutputBytes);
  if (!slice) return null;
  if (entry.method === 0) {
    return slice.length > maxOutputBytes ? null : Buffer.from(slice);
  }
  if (entry.method === 8) {
    return inflateRawAsync(slice, { maxOutputLength: maxOutputBytes });
  }
  return null;
}
