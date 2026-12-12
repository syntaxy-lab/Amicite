import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  MAX_BUNDLE_LAYER_BYTES,
  SHA256_DIGEST_RE,
  TAR_BLOCK_SIZE,
} from "./types.js";

function readTarCString(buf: Buffer, start: number, len: number): string {
  let end = start;
  const max = start + len;
  while (end < max && buf[end] !== 0) end += 1;
  return buf.subarray(start, end).toString("utf8");
}

function parseTarOctalOrBinarySize(buf: Buffer, start: number, len: number): number {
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

function parsePaxRecords(buf: Buffer): Record<string, string> {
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

function mapBundleRelativeTarget(rawEntryPath: string): string | null {
  const normalized = rawEntryPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
  if (!normalized || normalized.includes("\0")) return null;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.some((p) => p === "." || p === "..")) {
    throw new Error(`更新层包含非法相对路径: ${rawEntryPath}`);
  }
  const clean = parts.join("/");
  if (clean === "opt/amicite/package.json") return "package.json";
  if (clean === "opt/amicite/dist" || clean.startsWith("opt/amicite/dist/")) {
    return clean.slice("opt/amicite/".length);
  }
  if (clean === "opt/amicite/web" || clean.startsWith("opt/amicite/web/")) {
    return clean.slice("opt/amicite/".length);
  }
  return null;
}

/**
 * Stream-download an OCI layer blob to disk while enforcing MAX_BUNDLE_LAYER_BYTES
 * and verifying exact SHA-256 match against `expectedDigest` (`sha256:<64-hex>`).
 */
export async function downloadAndVerifyLayerBlob(
  res: Response,
  destPath: string,
  expectedDigest: string
): Promise<void> {
  const digestMatch = SHA256_DIGEST_RE.exec(expectedDigest.trim());
  if (!digestMatch?.[1]) {
    throw new Error(`镜像层摘要格式不合法: ${expectedDigest}`);
  }
  const expectedHex = digestMatch[1].toLowerCase();
  if (!res.body) {
    throw new Error("镜像层响应体为空");
  }

  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(destPath);
  let writeErr: Error | null = null;
  out.on("error", (err) => {
    writeErr = err;
  });
  const reader = res.body.getReader();
  let received = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (writeErr) throw writeErr;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      received += value.byteLength;
      if (received > MAX_BUNDLE_LAYER_BYTES) {
        throw new Error("镜像层体积超出安全上限 (80MB)");
      }
      hash.update(value);
      if (!out.write(value)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            out.off("error", onErr);
            resolve();
          };
          const onErr = (err: Error) => {
            out.off("drain", onDrain);
            reject(err);
          };
          out.once("drain", onDrain);
          out.once("error", onErr);
        });
      }
      if (writeErr) throw writeErr;
    }
    await new Promise<void>((resolve, reject) => {
      if (writeErr) {
        reject(writeErr);
        return;
      }
      out.end((err?: Error | null) => (err || writeErr ? reject(err ?? writeErr!) : resolve()));
    });
  } catch (err) {
    out.destroy();
    await reader.cancel().catch(() => undefined);
    await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
    throw err;
  }

  const actualHex = hash.digest("hex").toLowerCase();
  if (actualHex !== expectedHex) {
    await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
    throw new Error(
      `镜像层 SHA-256 完整性校验失败 (expected ${expectedHex.slice(0, 12)}, got ${actualHex.slice(0, 12)})`
    );
  }
}

/**
 * Pure-Node safe OCI tar.gz layer extractor for `/opt/amicite/{dist,web,package.json}`:
 * - Preserves files from earlier layers while overlaying updates and honoring OCI `.wh.*` whiteouts
 * - Strictly rejects symlinks, hardlinks, device nodes, and path traversal (`..`)
 * - Works identically across Alpine BusyBox, Debian GNU, and macOS without spawning external `tar`
 */
export async function applyVerifiedBundleLayerTarGz(
  tarGzPath: string,
  stagingDir: string
): Promise<number> {
  const resolvedStaging = path.resolve(stagingDir);
  const gunzip = zlib.createGunzip();
  const input = fs.createReadStream(tarGzPath);
  input.on("error", (err) => gunzip.destroy(err));
  const stream = input.pipe(gunzip);

  let buf = Buffer.alloc(0);
  const iterator = stream[Symbol.asyncIterator]();

  const ensureBytes = async (needed: number): Promise<boolean> => {
    while (buf.length < needed) {
      const next = await iterator.next();
      if (next.done) return false;
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    }
    return true;
  };

  const consumeBytes = (n: number): Buffer => {
    const slice = buf.subarray(0, n);
    buf = buf.subarray(n);
    return slice;
  };

  const skipBytes = async (total: number): Promise<void> => {
    let remaining = total;
    while (remaining > 0) {
      if (buf.length > 0) {
        const drop = Math.min(buf.length, remaining);
        buf = buf.subarray(drop);
        remaining -= drop;
        continue;
      }
      const next = await iterator.next();
      if (next.done) throw new Error("镜像层 TAR 流意外截断");
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      if (chunk.length <= remaining) {
        remaining -= chunk.length;
      } else {
        buf = chunk.subarray(remaining);
        remaining = 0;
      }
    }
  };

  let pendingLongName = "";
  let pendingPaxPath = "";
  let pendingPaxSize: number | null = null;
  let appliedFiles = 0;

  try {
    while (await ensureBytes(TAR_BLOCK_SIZE)) {
      const hdr = consumeBytes(TAR_BLOCK_SIZE);
      if (hdr.every((b) => b === 0)) {
        continue;
      }

      const name = readTarCString(hdr, 0, 100);
      const prefix = readTarCString(hdr, 345, 155);
      const rawSize = pendingPaxSize ?? parseTarOctalOrBinarySize(hdr, 124, 12);
      pendingPaxSize = null;
      if (rawSize < 0 || rawSize > MAX_BUNDLE_LAYER_BYTES * 4) {
        throw new Error("镜像层 TAR 条目大小不合法");
      }
      const typeByte = hdr[156] ?? 0;
      const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
      const padBytes = (TAR_BLOCK_SIZE - (rawSize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

      if (typeFlag === "L") {
        if (!(await ensureBytes(rawSize))) throw new Error("镜像层 LongLink 条目截断");
        pendingLongName = consumeBytes(rawSize).toString("utf8").replace(/\0+$/, "");
        await skipBytes(padBytes);
        continue;
      }

      if (typeFlag === "x" || typeFlag === "g") {
        if (!(await ensureBytes(rawSize))) throw new Error("镜像层 PAX 条目截断");
        const pax = parsePaxRecords(consumeBytes(rawSize));
        await skipBytes(padBytes);
        if (typeFlag === "x") {
          if (pax.path) pendingPaxPath = pax.path;
          if (pax.size) {
            const parsedSz = Number.parseInt(pax.size, 10);
            if (Number.isFinite(parsedSz) && parsedSz >= 0) pendingPaxSize = parsedSz;
          }
        }
        continue;
      }

      const entryPath =
        pendingPaxPath || pendingLongName || (prefix ? `${prefix}/${name}` : name);
      pendingPaxPath = "";
      pendingLongName = "";

      const relTarget = mapBundleRelativeTarget(entryPath);
      if (!relTarget) {
        await skipBytes(rawSize + padBytes);
        continue;
      }

      const baseName = path.posix.basename(relTarget);
      const parentRel = path.posix.dirname(relTarget);
      const resolvedParent =
        parentRel === "."
          ? resolvedStaging
          : path.resolve(resolvedStaging, parentRel);
      if (
        resolvedParent !== resolvedStaging &&
        !resolvedParent.startsWith(resolvedStaging + path.sep)
      ) {
        throw new Error(`镜像层路径越界: ${entryPath}`);
      }

      // Handle OCI overlay whiteout markers (.wh..wh..opq and .wh.<name>)
      if (baseName === ".wh..wh..opq") {
        await skipBytes(rawSize + padBytes);
        if (resolvedParent !== resolvedStaging && fs.existsSync(resolvedParent)) {
          await fs.promises.rm(resolvedParent, { recursive: true, force: true });
          await fs.promises.mkdir(resolvedParent, { recursive: true });
        }
        continue;
      }
      if (baseName.startsWith(".wh.")) {
        await skipBytes(rawSize + padBytes);
        const targetToDelete = path.resolve(resolvedParent, baseName.slice(4));
        if (targetToDelete.startsWith(resolvedStaging + path.sep)) {
          await fs.promises.rm(targetToDelete, { recursive: true, force: true });
        }
        continue;
      }

      const destAbs = path.resolve(resolvedStaging, relTarget);
      if (destAbs !== resolvedStaging && !destAbs.startsWith(resolvedStaging + path.sep)) {
        throw new Error(`镜像层目标路径越界: ${entryPath}`);
      }

      if (typeFlag === "5") {
        await skipBytes(rawSize + padBytes);
        await fs.promises.mkdir(destAbs, { recursive: true });
        continue;
      }

      if (typeFlag !== "0") {
        throw new Error(`镜像层应用目录中不允许非普通文件条目 (type=${typeFlag}, path=${entryPath})`);
      }

      await fs.promises.mkdir(path.dirname(destAbs), { recursive: true });
      const out = fs.createWriteStream(destAbs, { mode: 0o644 });
      let fileWriteErr: Error | null = null;
      out.on("error", (err) => {
        fileWriteErr = err;
      });
      let remaining = rawSize;
      try {
        while (remaining > 0) {
          if (fileWriteErr) throw fileWriteErr;
          if (buf.length === 0) {
            const next = await iterator.next();
            if (fileWriteErr) throw fileWriteErr;
            if (next.done) throw new Error("镜像层文件内容意外截断");
            buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
          }
          const take = Math.min(buf.length, remaining);
          const slice = consumeBytes(take);
          remaining -= take;
          if (!out.write(slice)) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = () => {
                out.off("error", onErr);
                resolve();
              };
              const onErr = (err: Error) => {
                out.off("drain", onDrain);
                reject(err);
              };
              out.once("drain", onDrain);
              out.once("error", onErr);
            });
          }
          if (fileWriteErr) throw fileWriteErr;
        }
        await new Promise<void>((resolve, reject) => {
          if (fileWriteErr) {
            reject(fileWriteErr);
            return;
          }
          out.end((err?: Error | null) =>
            err || fileWriteErr ? reject(err ?? fileWriteErr!) : resolve()
          );
        });
      } catch (err) {
        out.destroy();
        throw err;
      }
      await skipBytes(padBytes);
      appliedFiles += 1;
    }
  } finally {
    if (!input.destroyed) input.destroy();
    if (!gunzip.destroyed) gunzip.destroy();
  }

  return appliedFiles;
}
