export const TAR_BLOCK_SIZE = 512;

export function encodeTarOctal(value: number, length: number): Buffer {
  const buf = Buffer.alloc(length, 0x30);
  const oct = Math.max(0, Math.floor(value)).toString(8);
  const maxDigits = length - 1;
  const trimmed = oct.length > maxDigits ? oct.slice(-maxDigits) : oct;
  buf.write(trimmed, maxDigits - trimmed.length, "ascii");
  buf[length - 1] = 0;
  return buf;
}

export function encodeTarSize(size: number): Buffer {
  // Standard ustar uses 11 octal digits (up to ~8 GiB). Above that, GNU base-256 handles arbitrary sizes.
  if (size <= 0o77777777777) {
    return encodeTarOctal(size, 12);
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

export function splitTarUstarPath(rawName: string): { name: string; prefix: string } {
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
  const { name, prefix } = splitTarUstarPath(entryPath);

  header.write(name, 0, 100, "utf8");
  encodeTarOctal(typeFlag === "5" ? 0o755 : 0o644, 8).copy(header, 100);
  encodeTarOctal(0, 8).copy(header, 108);
  encodeTarOctal(0, 8).copy(header, 116);
  encodeTarSize(size).copy(header, 124);
  encodeTarOctal(mtimeSec, 12).copy(header, 136);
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
  const chk = encodeTarOctal(sum, 7);
  chk.copy(header, 148);
  header[155] = 0x20;
  return header;
}

export function readTarCString(buf: Buffer, start: number, len: number): string {
  let end = start;
  const max = start + len;
  while (end < max && buf[end] !== 0) end += 1;
  return buf.subarray(start, end).toString("utf8");
}

export function parseTarOctalOrBinarySize(buf: Buffer, start = 0, len = buf.length): number {
  const first = buf[start] ?? 0;
  if ((first & 0x80) !== 0) {
    let val = 0n;
    for (let i = 1; i < len; i += 1) {
      val = (val << 8n) | BigInt(buf[start + i] ?? 0);
    }
    return Number(val);
  }
  const str = readTarCString(buf, start, len).trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : -1;
}

export function parsePaxRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx <= offset) break;
    const lenNum = Number.parseInt(buf.subarray(offset, spaceIdx).toString("ascii"), 10);
    if (!Number.isFinite(lenNum) || lenNum <= spaceIdx - offset + 1 || offset + lenNum > buf.length) {
      break;
    }
    const record = buf.subarray(spaceIdx + 1, offset + lenNum).toString("utf8").replace(/\n$/, "");
    const eqIdx = record.indexOf("=");
    if (eqIdx > 0) {
      out[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
    }
    offset += lenNum;
  }
  return out;
}
