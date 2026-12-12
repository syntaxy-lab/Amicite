import fs from "node:fs";

export const WXEN_MAGIC = Buffer.from("wxen", "ascii");

const WXEN_SCAN_LIMIT = 2048;
const WXEN_READ_BYTES = 4096;

const MP4_NEXT_BOXES = new Set(["moov", "mdat", "free", "wide", "skip", "uuid", "meta", "pdin"]);
const MP4_BRANDS = new Set(["isom", "iso2", "mp41", "mp42", "qt  ", "M4V ", "M4A ", "avc1"]);
const HEIC_BRANDS = new Set(["heic", "heix", "mif1", "msf1"]);

/**
 * Check whether a buffer begins with the 4-byte WxBackup `wxen` wrapper magic.
 */
export function isWxenBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x77 &&
    buf[1] === 0x78 &&
    buf[2] === 0x65 &&
    buf[3] === 0x6e
  );
}

/**
 * Synchronously inspect the first 4 bytes of a file to check for the `wxen` magic header.
 */
export function isWxenFileSync(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(4);
    const bytesRead = fs.readSync(fd, buf, 0, 4, 0);
    return bytesRead >= 4 && isWxenBuffer(buf);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Asynchronously inspect the first 4 bytes of a file to check for the `wxen` magic header.
 */
export async function isWxenFileAsync(filePath: string): Promise<boolean> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(filePath, "r");
    const buf = Buffer.allocUnsafe(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    return bytesRead >= 4 && isWxenBuffer(buf);
  } catch {
    return false;
  } finally {
    if (fh !== undefined) {
      await fh.close().catch(() => undefined);
    }
  }
}

function matchJpegAt(buf: Buffer, i: number): boolean {
  if (i + 6 > buf.length) return false;
  if (buf[i] !== 0xff || buf[i + 1] !== 0xd8 || buf[i + 2] !== 0xff) return false;
  const m = buf[i + 3] ?? 0;
  const validMarker =
    (m >= 0xe0 && m <= 0xef) || m === 0xdb || m === 0xc0 || m === 0xc2 || m === 0xfe;
  if (!validMarker) return false;

  if (m === 0xe0 && i + 10 <= buf.length && buf.subarray(i + 6, i + 10).toString("ascii") === "JFIF") {
    return true;
  }
  if (m === 0xe1 && i + 10 <= buf.length) {
    const sig = buf.subarray(i + 6, i + 10).toString("ascii");
    if (sig === "Exif" || sig === "http") return true;
  }
  const segLen = buf.readUInt16BE(i + 4);
  return segLen >= 2 && i + 4 + segLen < buf.length && buf[i + 4 + segLen] === 0xff;
}

function matchPngAt(buf: Buffer, i: number): boolean {
  if (i + 16 > buf.length) return false;
  return (
    buf[i] === 0x89 &&
    buf[i + 1] === 0x50 &&
    buf[i + 2] === 0x4e &&
    buf[i + 3] === 0x47 &&
    buf[i + 4] === 0x0d &&
    buf[i + 5] === 0x0a &&
    buf[i + 6] === 0x1a &&
    buf[i + 7] === 0x0a &&
    buf.subarray(i + 12, i + 16).toString("ascii") === "IHDR"
  );
}

function matchGifAt(buf: Buffer, i: number): boolean {
  if (i + 6 > buf.length) return false;
  const sig = buf.subarray(i, i + 6).toString("ascii");
  return sig === "GIF87a" || sig === "GIF89a";
}

function matchWebpAt(buf: Buffer, i: number, totalFileSize: number): boolean {
  if (i + 12 > buf.length) return false;
  if (buf.subarray(i, i + 4).toString("ascii") !== "RIFF") return false;
  if (buf.subarray(i + 8, i + 12).toString("ascii") !== "WEBP") return false;
  const riffSize = buf.readUInt32LE(i + 4);
  return riffSize >= 12 && riffSize + 8 <= totalFileSize - i + 16;
}

function matchSilkAt(buf: Buffer, i: number): boolean {
  if (i + 10 <= buf.length && buf[i] === 0x02 && buf.subarray(i + 1, i + 10).toString("ascii") === "#!SILK_V3") {
    return true;
  }
  return i + 9 <= buf.length && buf.subarray(i, i + 9).toString("ascii") === "#!SILK_V3";
}

function matchAmrAt(buf: Buffer, i: number): boolean {
  if (i + 9 <= buf.length && buf.subarray(i, i + 9).toString("ascii") === "#!AMR-WB\n") {
    return true;
  }
  return i + 6 <= buf.length && buf.subarray(i, i + 6).toString("ascii") === "#!AMR\n";
}

function matchWavAt(buf: Buffer, i: number, totalFileSize: number): boolean {
  if (i + 12 > buf.length) return false;
  if (buf.subarray(i, i + 4).toString("ascii") !== "RIFF") return false;
  if (buf.subarray(i + 8, i + 12).toString("ascii") !== "WAVE") return false;
  const riffSize = buf.readUInt32LE(i + 4);
  return riffSize >= 12 && riffSize + 8 <= totalFileSize - i + 16;
}

function matchOggAt(buf: Buffer, i: number): boolean {
  if (i + 6 > buf.length) return false;
  return (
    buf.subarray(i, i + 4).toString("ascii") === "OggS" &&
    buf[i + 4] === 0x00 &&
    (buf[i + 5] ?? 0xff) <= 0x07
  );
}

function matchId3Mp3At(buf: Buffer, i: number): boolean {
  if (i + 10 > buf.length) return false;
  if (buf.subarray(i, i + 3).toString("ascii") !== "ID3") return false;
  const major = buf[i + 3] ?? 0xff;
  const minor = buf[i + 4] ?? 0xff;
  if (major < 2 || major > 4 || minor === 0xff) return false;
  return (
    ((buf[i + 6] ?? 0x80) & 0x80) === 0 &&
    ((buf[i + 7] ?? 0x80) & 0x80) === 0 &&
    ((buf[i + 8] ?? 0x80) & 0x80) === 0 &&
    ((buf[i + 9] ?? 0x80) & 0x80) === 0
  );
}

function matchFtypAt(buf: Buffer, i: number): string | null {
  if (i + 12 > buf.length) return null;
  if (buf.subarray(i + 4, i + 8).toString("ascii") !== "ftyp") return null;
  const boxSize = buf.readUInt32BE(i);
  if (boxSize < 16 || boxSize > 64) return null;
  const brand = buf.subarray(i + 8, i + 12).toString("ascii");
  const isHeic = HEIC_BRANDS.has(brand);
  if (i + boxSize + 8 <= buf.length) {
    const nextBox = buf.subarray(i + boxSize + 4, i + boxSize + 8).toString("ascii");
    if (MP4_NEXT_BOXES.has(nextBox)) {
      return isHeic ? "image/heic" : "video/mp4";
    }
  }
  if (isHeic) return "image/heic";
  if (MP4_BRANDS.has(brand)) return "video/mp4";
  return null;
}

function matchPdfAt(buf: Buffer, i: number): boolean {
  if (i + 7 > buf.length) return false;
  const sig = buf.subarray(i, i + 7).toString("ascii");
  return sig === "%PDF-1." || sig === "%PDF-2.";
}

function matchZipAt(buf: Buffer, i: number): boolean {
  if (i + 10 > buf.length) return false;
  if (buf[i] !== 0x50 || buf[i + 1] !== 0x4b || buf[i + 2] !== 0x03 || buf[i + 3] !== 0x04) {
    return false;
  }
  const versionNeeded = buf.readUInt16LE(i + 4);
  const method = buf.readUInt16LE(i + 8);
  return versionNeeded <= 63 && (method === 0 || method === 8);
}

/**
 * Scan the prefix of a `wxen`-wrapped buffer to locate the unencrypted inner payload offset
 * and its validated MIME type, returning `null` if no unambiguous magic signature is found.
 */
export function detectWxenPayloadInBuffer(
  buf: Buffer,
  totalFileSize = buf.length
): { offset: number; mime: string } | null {
  if (buf.length < 16 || !isWxenBuffer(buf)) return null;
  const hint = buf.readUInt32LE(4);
  const start = 8 + hint < buf.length - 8 ? 8 + hint : 8;
  const limit = Math.min(buf.length - 8, WXEN_SCAN_LIMIT);

  for (let i = start; i <= limit; i += 1) {
    if (matchJpegAt(buf, i)) return { offset: i, mime: "image/jpeg" };
    if (matchPngAt(buf, i)) return { offset: i, mime: "image/png" };
    if (matchGifAt(buf, i)) return { offset: i, mime: "image/gif" };
    if (matchWebpAt(buf, i, totalFileSize)) return { offset: i, mime: "image/webp" };
    if (matchSilkAt(buf, i)) return { offset: i, mime: "audio/silk" };
    if (matchAmrAt(buf, i)) return { offset: i, mime: "audio/amr" };
    if (matchWavAt(buf, i, totalFileSize)) return { offset: i, mime: "audio/wav" };
    if (matchOggAt(buf, i)) return { offset: i, mime: "audio/ogg" };
    if (matchId3Mp3At(buf, i)) return { offset: i, mime: "audio/mpeg" };
    const ftypMime = matchFtypAt(buf, i);
    if (ftypMime) return { offset: i, mime: ftypMime };
    if (matchPdfAt(buf, i)) return { offset: i, mime: "application/pdf" };
    if (matchZipAt(buf, i)) return { offset: i, mime: "application/zip" };
  }
  return null;
}

/**
 * Asynchronously read the prefix of a local `wxen` file and return its unwrapped payload offset
 * and MIME type, or `null` if the file cannot be safely unwrapped locally.
 */
export async function detectWxenPayloadOffsetAsync(
  filePath: string,
  preloadedSize?: number
): Promise<{ offset: number; mime: string } | null> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(filePath, "r");
    const totalSize = preloadedSize ?? (await fh.stat()).size;
    const toRead = Math.min(totalSize, WXEN_READ_BYTES);
    if (toRead < 16) return null;
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    while (bytesRead < toRead) {
      const res = await fh.read(buf, bytesRead, toRead - bytesRead, bytesRead);
      if (res.bytesRead <= 0) break;
      bytesRead += res.bytesRead;
    }
    return detectWxenPayloadInBuffer(buf.subarray(0, bytesRead), totalSize);
  } catch {
    return null;
  } finally {
    if (fh !== undefined) {
      await fh.close().catch(() => undefined);
    }
  }
}
