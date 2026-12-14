import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  HttpByteStreamRequest,
  HttpByteStreamResponder,
} from "../domain/httpStream.js";
import type { MediaResolveOptions, MediaStoragePort } from "../domain/ports.js";
import { MEDIA_CACHE_CONTROL } from "../shared/constants.js";
import {
  ACCOUNT_BUCKET_REL_RE,
  ACTIVE_DOCUMENT_CT_RE,
  MAX_EMOJI_PROXY_BYTES,
  buildSafeMediaHeaders,
  guessMime,
  isAllowedExternalEmojiUrl,
  isCacheableMediaPath,
  readCachedContentType,
  readCachedMediaDataUri,
  sendFileWithRange,
  sniffImageMime,
  sniffImageMimeFromBuffer,
} from "./mediaHttpHelpers.js";
import { detectWxenPayloadOffsetAsync, isWxenFileAsync } from "./wxenFormat.js";

export {
  guessMime,
  isAllowedExternalEmojiUrl,
  isCacheableMediaPath,
  readCachedMediaDataUri,
  sendFileWithRange,
  sniffImageMimeFromBuffer,
};

export async function resolveLocalMediaFileInRoots(
  rawPathname: string,
  roots: string[]
): Promise<{ fullPath: string; stat: fs.Stats } | null> {
  if (roots.length === 0) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname.split("?")[0] ?? "");
  } catch {
    return null;
  }

  const isWeChatFiles = decoded.startsWith("/WeChatFiles/");
  const isAccountBucketRel = ACCOUNT_BUCKET_REL_RE.test(decoded);
  if (!isWeChatFiles && !isAccountBucketRel) {
    return null;
  }

  const relPath = isWeChatFiles ? decoded.slice(1) : `WeChatFiles${decoded}`;
  const directRelPath = decoded.slice(1);
  for (const rawRoot of roots) {
    if (!rawRoot) continue;
    const root = path.resolve(rawRoot);
    const candidates = [
      path.resolve(root, "data", relPath),
      path.resolve(root, relPath),
      ...(isAccountBucketRel
        ? [path.resolve(root, "data", directRelPath), path.resolve(root, directRelPath)]
        : []),
    ];
    for (const fullPath of candidates) {
      if (fullPath !== root && !fullPath.startsWith(root + path.sep)) {
        continue;
      }
      try {
        const stat = await fs.promises.stat(fullPath);
        if (stat.isFile()) return { fullPath, stat };
      } catch {
        continue;
      }
    }
  }
  return null;
}

export async function resolveCachedMediaBinInDirs(
  rawUrl: string,
  cacheDirs: string[]
): Promise<string | null> {
  if (!isCacheableMediaPath(rawUrl) || cacheDirs.length === 0) return null;
  const key = crypto.createHash("sha256").update(rawUrl).digest("hex");
  const seen = new Set<string>();
  for (const dir of cacheDirs) {
    if (!dir) continue;
    const resolvedDir = path.resolve(dir);
    if (seen.has(resolvedDir)) continue;
    seen.add(resolvedDir);
    const binPath = path.join(resolvedDir, `${key}.bin`);
    try {
      const st = await fs.promises.stat(binPath);
      if (st.isFile() && st.size > 0) return binPath;
    } catch {
      // cache miss
    }
  }
  return null;
}

/**
 * 纯本地媒体服务：
 * 1. 对本地媒体目录（如导入的 WeChatFiles）提供零拷贝静态直出（支持 Range 206 视频流）
 * 2. 对本地磁盘 media_cache 提供 O(1) 有界 LRU 缓存与水位线滞回淘汰
 */
export class MediaServer implements MediaStoragePort {
  private readonly localMediaRoot: string;
  private readonly cacheDir: string;
  private readonly maxCacheBytes: number;
  private readonly lowWatermarkBytes: number;
  private currentCacheBytes = 0;
  private readonly cacheEntries = new Map<string, { size: number; mtimeMs: number; ct: string }>();
  private extraStorageDirs: string[] = [];
  private upstreamBaseUrl = "";
  private readonly inFlightFetches = new Map<
    string,
    Promise<{ binPath: string; contentType: string } | null>
  >();

  constructor(localMediaDir: string, cacheDir: string, maxCacheMb: number) {
    this.localMediaRoot = localMediaDir ? path.resolve(localMediaDir) : "";
    this.cacheDir = cacheDir ? path.resolve(cacheDir) : "";
    this.maxCacheBytes = Math.max(0, maxCacheMb) * 1024 * 1024;
    this.lowWatermarkBytes = Math.floor(this.maxCacheBytes * 0.9);

    if (this.cacheDir && this.maxCacheBytes > 0) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      this.scanExistingCache();
    }
  }

  setUpstreamBaseUrl(baseUrl: string): void {
    this.upstreamBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  }

  hasUpstream(): boolean {
    return Boolean(this.upstreamBaseUrl);
  }

  getUpstreamBaseUrl(): string {
    return this.upstreamBaseUrl;
  }

  private sanitizeUpstreamMediaUrl(rawUrl: string): string | null {
    if (!rawUrl || !this.upstreamBaseUrl) return null;
    const trimmed = rawUrl.trim();
    if (!isCacheableMediaPath(trimmed)) return null;
    const pathname = trimmed.split("?")[0] ?? "";
    let decoded = pathname;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (decoded.includes("..") || decoded.includes("\\") || decoded.includes("\0")) {
      return null;
    }
    if (ACCOUNT_BUCKET_REL_RE.test(trimmed)) {
      return `/WeChatFiles${trimmed}`;
    }
    return trimmed;
  }

  private getMediaRoots(preferredDirs?: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const pushDir = (dir?: string) => {
      const trimmed = dir?.trim();
      if (!trimmed) return;
      const resolved = path.resolve(trimmed);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        out.push(resolved);
      }
    };
    for (const d of preferredDirs ?? []) {
      pushDir(d);
    }
    pushDir(this.localMediaRoot);
    for (const d of this.extraStorageDirs) {
      pushDir(d);
    }
    return out;
  }

  private async findLocalMediaFile(
    rawPathname: string,
    preferredDirs?: string[]
  ): Promise<{ fullPath: string; stat: fs.Stats } | null> {
    return resolveLocalMediaFileInRoots(rawPathname, this.getMediaRoots(preferredDirs));
  }

  private async materializeLocalWxenToCache(
    rawUrl: string,
    preferredDirs?: string[]
  ): Promise<string | null> {
    if (!this.cacheDir || this.maxCacheBytes <= 0) return null;
    const localHit = await this.findLocalMediaFile(rawUrl, preferredDirs);
    if (!localHit) return null;
    if (!(await isWxenFileAsync(localHit.fullPath))) return null;

    const unwrapped = await detectWxenPayloadOffsetAsync(localHit.fullPath, localHit.stat.size);
    if (!unwrapped) return null;

    const payloadSize = Math.max(0, localHit.stat.size - unwrapped.offset);
    if (payloadSize <= 0 || payloadSize > this.maxCacheBytes) return null;

    const key = crypto.createHash("sha256").update(rawUrl).digest("hex");
    const binPath = path.join(this.cacheDir, `${key}.bin`);
    const metaPath = path.join(this.cacheDir, `${key}.json`);
    const tmpBinPath = path.join(
      this.cacheDir,
      `${key}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`
    );

    try {
      await fs.promises.mkdir(this.cacheDir, { recursive: true });
      await pipeline(
        fs.createReadStream(localHit.fullPath, { start: unwrapped.offset }),
        fs.createWriteStream(tmpBinPath)
      );
      await fs.promises.rename(tmpBinPath, binPath);
      const contentType =
        unwrapped.mime ||
        (await guessMime(localHit.fullPath, "application/octet-stream", unwrapped.offset));
      const tmpMetaPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
      await fs.promises.writeFile(
        tmpMetaPath,
        JSON.stringify({ ct: contentType, url: rawUrl }),
        "utf8"
      );
      await fs.promises.rename(tmpMetaPath, metaPath);

      const prev = this.cacheEntries.get(key);
      if (prev) {
        this.currentCacheBytes = Math.max(0, this.currentCacheBytes - prev.size);
        this.cacheEntries.delete(key);
      }
      this.cacheEntries.set(key, { size: payloadSize, mtimeMs: Date.now(), ct: contentType });
      this.currentCacheBytes += payloadSize;
      this.evictIfNeeded();
      return binPath;
    } catch {
      await fs.promises.rm(tmpBinPath, { force: true }).catch(() => undefined);
      return null;
    }
  }

  async ensureCachedFilePath(rawUrl: string, opts?: MediaResolveOptions): Promise<string | null> {
    if (!isCacheableMediaPath(rawUrl)) return null;
    const candidateCacheDirs = [
      ...(opts?.preferredCacheDir ? [opts.preferredCacheDir] : []),
      ...(this.cacheDir && this.maxCacheBytes > 0 ? [this.cacheDir] : []),
      ...this.extraStorageDirs.map((dir) => path.join(dir, "media_cache")),
    ];
    const cachedHit = await resolveCachedMediaBinInDirs(rawUrl, candidateCacheDirs);
    if (cachedHit) return cachedHit;
    const fetched = await this.fetchAndCacheFromUpstream(rawUrl);
    if (fetched?.binPath) return fetched.binPath;
    return this.materializeLocalWxenToCache(rawUrl, opts?.preferredDirs);
  }

  private async fetchUpstreamRelativeBinaryToCache(
    cacheKeyRaw: string,
    relativeUrl: string
  ): Promise<{ binPath: string; contentType: string } | null> {
    if (!this.upstreamBaseUrl || !this.cacheDir || this.maxCacheBytes <= 0) return null;
    if (!relativeUrl.startsWith("/") || relativeUrl.startsWith("//")) return null;

    const key = crypto.createHash("sha256").update(cacheKeyRaw).digest("hex");
    const binPath = path.join(this.cacheDir, `${key}.bin`);
    const metaPath = path.join(this.cacheDir, `${key}.json`);
    try {
      const st = await fs.promises.stat(binPath);
      if (st.isFile() && st.size > 0) {
        return { binPath, contentType: await readCachedContentType(metaPath) };
      }
    } catch {
      // cache miss
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15_000);
    const tmpBinPath = path.join(
      this.cacheDir,
      `${key}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`
    );
    try {
      const res = await fetch(`${this.upstreamBaseUrl}${relativeUrl}`, {
        method: "GET",
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const rawCt = (res.headers.get("content-type") || "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (rawCt.includes("json") || rawCt.startsWith("text/html")) {
        await res.body.cancel().catch(() => undefined);
        return null;
      }
      const maxSingleBytes = Math.min(this.maxCacheBytes, 64 * 1024 * 1024);
      const chunks: Buffer[] = [];
      let total = 0;
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxSingleBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(Buffer.from(value));
      }
      if (total <= 0) return null;
      const bodyBuf = Buffer.concat(chunks, total);
      await fs.promises.mkdir(this.cacheDir, { recursive: true });
      await fs.promises.writeFile(tmpBinPath, bodyBuf);
      await fs.promises.rename(tmpBinPath, binPath);
      const contentType = rawCt || "application/octet-stream";
      const tmpMetaPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
      await fs.promises.writeFile(tmpMetaPath, JSON.stringify({ ct: contentType, url: relativeUrl }), "utf8");
      await fs.promises.rename(tmpMetaPath, metaPath);

      const prev = this.cacheEntries.get(key);
      if (prev) {
        this.currentCacheBytes = Math.max(0, this.currentCacheBytes - prev.size);
        this.cacheEntries.delete(key);
      }
      this.cacheEntries.set(key, { size: total, mtimeMs: Date.now(), ct: contentType });
      this.currentCacheBytes += total;
      this.evictIfNeeded();
      return { binPath, contentType };
    } catch {
      await fs.promises.rm(tmpBinPath, { force: true }).catch(() => undefined);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchUpstreamVoiceFallback(params: {
    wxid: string;
    sess: string;
    id: string;
    newMsgIds?: string;
    existingApiPath?: string;
  }): Promise<string | null> {
    if (!this.upstreamBaseUrl) return null;
    const candidateEndpoints: string[] = [];
    if (params.existingApiPath && params.existingApiPath.startsWith("/api/msg/")) {
      candidateEndpoints.push(params.existingApiPath);
    }
    const ids = [...new Set([params.id, params.newMsgIds].filter((v): v is string => Boolean(v && v.trim())))];
    for (const candidateId of ids) {
      const sp = new URLSearchParams({ w: params.wxid, sess: params.sess, id: candidateId });
      candidateEndpoints.push(`/api/msg/convert_voice?${sp.toString()}`);
    }

    for (const endpoint of candidateEndpoints) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 12_000);
      try {
        const res = await fetch(`${this.upstreamBaseUrl}${endpoint}`, {
          method: "GET",
          signal: ac.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        const ct = (res.headers.get("content-type") || "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (ct.includes("json")) {
          const payload = (await res.json()) as {
            code?: number;
            play_url?: string;
            media_url?: string;
            url?: string;
            data?: { play_url?: string; media_url?: string; url?: string };
          };
          const resolved =
            payload.play_url ||
            payload.media_url ||
            payload.url ||
            payload.data?.play_url ||
            payload.data?.media_url ||
            payload.data?.url ||
            "";
          if (!resolved || !resolved.startsWith("/") || resolved.startsWith("//")) continue;
          if (isCacheableMediaPath(resolved)) {
            const cached = await this.fetchAndCacheFromUpstream(resolved);
            if (cached?.binPath) return cached.binPath;
          } else {
            const cached = await this.fetchUpstreamRelativeBinaryToCache(`voice:${resolved}`, resolved);
            if (cached?.binPath) return cached.binPath;
          }
        } else if (ct.startsWith("audio/") || ct === "application/octet-stream") {
          await res.body?.cancel().catch(() => undefined);
          const cached = await this.fetchUpstreamRelativeBinaryToCache(`voice:${endpoint}`, endpoint);
          if (cached?.binPath) return cached.binPath;
        } else {
          await res.body?.cancel().catch(() => undefined);
        }
      } catch {
        // try next fallback endpoint
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  async resolveReadableLocalOrCachedFilePath(
    rawUrl: string,
    opts?: MediaResolveOptions
  ): Promise<string | null> {
    if (!isCacheableMediaPath(rawUrl)) return null;
    const localHit = await this.findLocalMediaFile(rawUrl, opts?.preferredDirs);
    if (localHit && localHit.stat.size > 0 && !(await isWxenFileAsync(localHit.fullPath))) {
      return localHit.fullPath;
    }
    return this.ensureCachedFilePath(rawUrl, opts);
  }

  async fetchAndCacheFromUpstream(
    rawUrl: string
  ): Promise<{ binPath: string; contentType: string } | null> {
    const safeUrl = this.sanitizeUpstreamMediaUrl(rawUrl);
    if (!safeUrl || !this.cacheDir || this.maxCacheBytes <= 0) return null;

    const key = crypto.createHash("sha256").update(safeUrl).digest("hex");
    const binPath = path.join(this.cacheDir, `${key}.bin`);
    const metaPath = path.join(this.cacheDir, `${key}.json`);
    try {
      const st = await fs.promises.stat(binPath);
      if (st.isFile() && st.size > 0) {
        const fallbackMime = await guessMime(safeUrl.split("?")[0] ?? safeUrl);
        return {
          binPath,
          contentType: await readCachedContentType(metaPath, fallbackMime),
        };
      }
    } catch {
      // miss
    }

    const existingFetch = this.inFlightFetches.get(key);
    if (existingFetch) return existingFetch;

    const task = (async (): Promise<{ binPath: string; contentType: string } | null> => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 20_000);
      const tmpBinPath = path.join(
        this.cacheDir,
        `${key}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`
      );
      try {
        const res = await fetch(`${this.upstreamBaseUrl}${safeUrl}`, {
          method: "GET",
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        const maxSingleBytes = Math.min(this.maxCacheBytes, 256 * 1024 * 1024);
        const contentLen = Number(res.headers.get("content-length") || 0);
        if (Number.isFinite(contentLen) && contentLen > maxSingleBytes) {
          await res.body.cancel().catch(() => undefined);
          return null;
        }

        await fs.promises.mkdir(this.cacheDir, { recursive: true });
        const outStream = fs.createWriteStream(tmpBinPath);
        let streamError: Error | null = null;
        outStream.on("error", (err) => {
          streamError = err;
        });
        let writtenBytes = 0;
        const reader = res.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (streamError) throw streamError;
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            writtenBytes += value.byteLength;
            if (writtenBytes > maxSingleBytes) {
              throw new Error("Media exceeds single-file cache limit");
            }
            if (!outStream.write(value)) {
              if (streamError) throw streamError;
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
                  outStream.off("drain", onDrain);
                  outStream.off("error", onError);
                };
                outStream.once("drain", onDrain);
                outStream.once("error", onError);
              });
            }
          }
          if (streamError) throw streamError;
          await new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => reject(err);
            outStream.once("error", onError);
            outStream.end((err?: Error | null) => {
              outStream.off("error", onError);
              if (err) reject(err);
              else resolve();
            });
          });
        } catch (err) {
          outStream.destroy();
          await reader.cancel().catch(() => undefined);
          throw err;
        }

        if (writtenBytes <= 0) {
          await fs.promises.rm(tmpBinPath, { force: true }).catch(() => undefined);
          return null;
        }

        const rawCt = (res.headers.get("content-type") || "").split(";")[0]?.trim();
        const contentType = rawCt || (await guessMime(safeUrl.split("?")[0] ?? safeUrl));
        await fs.promises.rename(tmpBinPath, binPath);
        const tmpMetaPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
        await fs.promises.writeFile(
          tmpMetaPath,
          JSON.stringify({ ct: contentType, url: safeUrl }),
          "utf8"
        );
        await fs.promises.rename(tmpMetaPath, metaPath);

        const prev = this.cacheEntries.get(key);
        if (prev) {
          this.currentCacheBytes = Math.max(0, this.currentCacheBytes - prev.size);
          this.cacheEntries.delete(key);
        }
        this.cacheEntries.set(key, { size: writtenBytes, mtimeMs: Date.now(), ct: contentType });
        this.currentCacheBytes += writtenBytes;
        this.evictIfNeeded();

        return { binPath, contentType };
      } catch {
        await fs.promises.rm(tmpBinPath, { force: true }).catch(() => undefined);
        return null;
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => {
      this.inFlightFetches.delete(key);
    });

    this.inFlightFetches.set(key, task);
    return task;
  }

  private async fetchEmojiWithValidatedRedirects(
    safeUrl: string,
    signal: AbortSignal
  ): Promise<globalThis.Response | null> {
    let currentUrl = safeUrl;
    for (let hop = 0; hop <= 2; hop += 1) {
      const res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => undefined);
        if (!loc) return null;
        let nextResolved: string;
        try {
          nextResolved = new URL(loc, currentUrl).toString();
        } catch {
          return null;
        }
        const validated = isAllowedExternalEmojiUrl(nextResolved);
        if (!validated) return null;
        currentUrl = validated;
        continue;
      }
      return res;
    }
    return null;
  }

  async tryProxyExternalEmoji(
    req: HttpByteStreamRequest,
    reply: HttpByteStreamResponder,
    rawUrl: string
  ): Promise<boolean> {
    if (req.method.toUpperCase() !== "GET") return false;
    const safeUrl = isAllowedExternalEmojiUrl(rawUrl);
    if (!safeUrl) return false;

    const key = crypto.createHash("sha256").update(`emoji:${safeUrl}`).digest("hex");
    if (this.cacheDir && this.maxCacheBytes > 0) {
      const binPath = path.join(this.cacheDir, `${key}.bin`);
      const metaPath = path.join(this.cacheDir, `${key}.json`);
      try {
        const st = await fs.promises.stat(binPath);
        if (st.isFile() && st.size > 0) {
          const ct = await readCachedContentType(metaPath, "image/gif");
          const effectiveCt =
            ct === "application/octet-stream"
              ? (await sniffImageMime(binPath, 0)) ?? "image/gif"
              : ct;
          this.cacheEntries.delete(key);
          this.cacheEntries.set(key, { size: st.size, mtimeMs: Date.now(), ct: effectiveCt });
          return sendFileWithRange(
            req,
            reply,
            binPath,
            effectiveCt,
            MEDIA_CACHE_CONTROL,
            buildSafeMediaHeaders(effectiveCt, { "X-Media-Cache": "HIT" }),
            st
          );
        }
      } catch {
        // cache miss
      }
    }

    const fetchAndCache = async (): Promise<{ binPath: string; contentType: string } | null> => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15_000);
      const maxSingleBytes = Math.min(this.maxCacheBytes || MAX_EMOJI_PROXY_BYTES, MAX_EMOJI_PROXY_BYTES);
      const tmpBinPath = this.cacheDir
        ? path.join(
            this.cacheDir,
            `${key}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`
          )
        : "";
      try {
        const res = await this.fetchEmojiWithValidatedRedirects(safeUrl, ac.signal);
        if (!res || !res.ok || !res.body) {
          await res?.body?.cancel().catch(() => undefined);
          return null;
        }
        const contentLen = Number(res.headers.get("content-length") || 0);
        if (Number.isFinite(contentLen) && contentLen > maxSingleBytes) {
          await res.body.cancel().catch(() => undefined);
          return null;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxSingleBytes) {
            await reader.cancel().catch(() => undefined);
            return null;
          }
          chunks.push(Buffer.from(value));
        }
        if (totalBytes <= 0) return null;
        const bodyBuf = Buffer.concat(chunks, totalBytes);
        const sniffed = sniffImageMimeFromBuffer(bodyBuf.subarray(0, 16));
        const rawCt = (res.headers.get("content-type") || "").split(";")[0]?.trim().toLowerCase() ?? "";
        const validImageCt = rawCt.startsWith("image/") && !ACTIVE_DOCUMENT_CT_RE.test(rawCt) ? rawCt : "";
        const contentType = sniffed || validImageCt;
        if (!contentType) {
          return null;
        }

        if (!this.cacheDir || this.maxCacheBytes <= 0) {
          reply.code(200);
          reply.header("Content-Type", contentType);
          reply.header("Content-Length", String(bodyBuf.length));
          reply.header("Cache-Control", MEDIA_CACHE_CONTROL);
          for (const [hk, hv] of Object.entries(
            buildSafeMediaHeaders(contentType, { "X-Media-Cache": "BYPASS" })
          )) {
            reply.header(hk, hv);
          }
          reply.send(bodyBuf);
          return { binPath: "", contentType };
        }

        await fs.promises.mkdir(this.cacheDir, { recursive: true });
        await fs.promises.writeFile(tmpBinPath, bodyBuf);
        const binPath = path.join(this.cacheDir, `${key}.bin`);
        const metaPath = path.join(this.cacheDir, `${key}.json`);
        await fs.promises.rename(tmpBinPath, binPath);
        const tmpMetaPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
        await fs.promises.writeFile(
          tmpMetaPath,
          JSON.stringify({ ct: contentType, url: safeUrl }),
          "utf8"
        );
        await fs.promises.rename(tmpMetaPath, metaPath);

        const prev = this.cacheEntries.get(key);
        if (prev) {
          this.currentCacheBytes = Math.max(0, this.currentCacheBytes - prev.size);
          this.cacheEntries.delete(key);
        }
        this.cacheEntries.set(key, { size: totalBytes, mtimeMs: Date.now(), ct: contentType });
        this.currentCacheBytes += totalBytes;
        this.evictIfNeeded();
        return { binPath, contentType };
      } catch {
        if (tmpBinPath) {
          await fs.promises.rm(tmpBinPath, { force: true }).catch(() => undefined);
        }
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    if (!this.cacheDir || this.maxCacheBytes <= 0) {
      const direct = await fetchAndCache();
      return Boolean(direct);
    }

    let pending = this.inFlightFetches.get(key);
    if (!pending) {
      pending = fetchAndCache().finally(() => {
        this.inFlightFetches.delete(key);
      });
      this.inFlightFetches.set(key, pending);
    }
    const cached = await pending;
    if (!cached || !cached.binPath) return false;
    return sendFileWithRange(
      req,
      reply,
      cached.binPath,
      cached.contentType,
      MEDIA_CACHE_CONTROL,
      buildSafeMediaHeaders(cached.contentType, { "X-Media-Cache": "MISS-CACHED" })
    );
  }

  async tryProxyAndCacheMedia(
    req: HttpByteStreamRequest,
    reply: HttpByteStreamResponder
  ): Promise<boolean> {
    if (req.method.toUpperCase() !== "GET") {
      return false;
    }
    const safeUrl = this.sanitizeUpstreamMediaUrl(req.url);
    if (!safeUrl) return false;

    const cached = await this.fetchAndCacheFromUpstream(safeUrl);
    if (cached) {
      return sendFileWithRange(
        req,
        reply,
        cached.binPath,
        cached.contentType,
        MEDIA_CACHE_CONTROL,
        buildSafeMediaHeaders(cached.contentType, { "X-Media-Cache": "MISS-CACHED" })
      );
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20_000);
    try {
      const headers: Record<string, string> = {};
      if (typeof req.headers.range === "string" && req.headers.range) {
        headers.range = req.headers.range;
      }
      const res = await fetch(`${this.upstreamBaseUrl}${safeUrl}`, {
        method: "GET",
        headers,
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        return false;
      }
      reply.code(res.status);
      const upstreamCt = res.headers.get("content-type") || "application/octet-stream";
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const v = res.headers.get(h);
        if (v) reply.header(h, v);
      }
      for (const [hk, hv] of Object.entries(
        buildSafeMediaHeaders(upstreamCt, { "X-Media-Cache": "PROXY-STREAM" })
      )) {
        reply.header(hk, hv);
      }
      reply.header("Cache-Control", MEDIA_CACHE_CONTROL);
      reply.send(Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream));
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  setExtraStorageDirs(dirs: string[]): void {
    const uniq = new Set<string>();
    for (const d of dirs) {
      const trimmed = d.trim();
      if (trimmed) uniq.add(path.resolve(trimmed));
    }
    this.extraStorageDirs = [...uniq];
  }

  getCacheBytes(): number {
    return this.currentCacheBytes;
  }

  async clearCache(): Promise<number> {
    if (!this.cacheDir) return 0;
    const prevBytes = this.currentCacheBytes;
    this.cacheEntries.clear();
    this.currentCacheBytes = 0;
    try {
      const entries = await fs.promises.readdir(this.cacheDir);
      await Promise.all(
        entries.map((name) =>
          fs.promises
            .rm(path.join(this.cacheDir, name), { recursive: true, force: true })
            .catch(() => undefined)
        )
      );
    } catch {
      // ignore missing cache dir
    }
    return prevBytes;
  }

  private scanExistingCache(): void {
    try {
      const files = fs.readdirSync(this.cacheDir);
      const binKeys = new Set<string>();
      const jsonKeys: string[] = [];
      const list: Array<{ key: string; size: number; mtimeMs: number; ct: string }> = [];

      for (const f of files) {
        if (f.includes(".tmp.")) {
          try {
            fs.unlinkSync(path.join(this.cacheDir, f));
          } catch {
            // ignore stale tmp cleanup failure
          }
          continue;
        }
        if (f.endsWith(".json")) {
          jsonKeys.push(f.slice(0, -5));
          continue;
        }
        if (!f.endsWith(".bin")) continue;
        const key = f.slice(0, -4);
        binKeys.add(key);
        const binPath = path.join(this.cacheDir, f);
        try {
          const st = fs.statSync(binPath);
          if (st.isFile()) {
            list.push({ key, size: st.size, mtimeMs: st.mtimeMs, ct: "" });
            this.currentCacheBytes += st.size;
          }
        } catch {
          // ignore broken entry
        }
      }

      for (const key of jsonKeys) {
        if (!binKeys.has(key)) {
          try {
            fs.unlinkSync(path.join(this.cacheDir, `${key}.json`));
          } catch {
            // ignore
          }
        }
      }

      if (this.currentCacheBytes > this.maxCacheBytes) {
        list.sort((a, b) => a.mtimeMs - b.mtimeMs);
      }
      for (const item of list) {
        this.cacheEntries.set(item.key, { size: item.size, mtimeMs: item.mtimeMs, ct: item.ct });
      }
      this.evictIfNeeded(true);
    } catch {
      // ignore
    }
  }

  private evictIfNeeded(syncUnlink = false): void {
    if (this.currentCacheBytes <= this.maxCacheBytes) return;
    while (this.currentCacheBytes > this.lowWatermarkBytes && this.cacheEntries.size > 0) {
      const oldestKey = this.cacheEntries.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const entry = this.cacheEntries.get(oldestKey)!;
      this.cacheEntries.delete(oldestKey);
      this.currentCacheBytes = Math.max(0, this.currentCacheBytes - entry.size);
      for (const ext of [".bin", ".json"]) {
        const p = path.join(this.cacheDir, `${oldestKey}${ext}`);
        if (syncUnlink) {
          try {
            fs.unlinkSync(p);
          } catch {
            // ignore
          }
        } else {
          void fs.promises.unlink(p).catch(() => undefined);
        }
      }
    }
  }

  async tryServeLocalFile(
    req: HttpByteStreamRequest,
    reply: HttpByteStreamResponder,
    rawPathname: string
  ): Promise<boolean> {
    const hit = await this.findLocalMediaFile(rawPathname);
    if (!hit) return false;
    const { fullPath, stat: st } = hit;

    if (await isWxenFileAsync(fullPath)) {
      const unwrapped = await detectWxenPayloadOffsetAsync(fullPath, st.size);
      if (!unwrapped) {
        return false;
      }
      const mime =
        unwrapped.mime || (await guessMime(fullPath, "application/octet-stream", unwrapped.offset));
      return sendFileWithRange(
        req,
        reply,
        fullPath,
        mime,
        MEDIA_CACHE_CONTROL,
        buildSafeMediaHeaders(mime, { "X-Media-Source": "local-wxen-unwrapped" }),
        st,
        unwrapped.offset
      );
    }

    const mime = await guessMime(fullPath);
    return sendFileWithRange(
      req,
      reply,
      fullPath,
      mime,
      MEDIA_CACHE_CONTROL,
      buildSafeMediaHeaders(mime, { "X-Media-Source": "local-file" }),
      st
    );
  }

  async tryServeCachedMedia(
    req: HttpByteStreamRequest,
    reply: HttpByteStreamResponder
  ): Promise<boolean> {
    if (req.method.toUpperCase() !== "GET") {
      return false;
    }

    const key = crypto.createHash("sha256").update(req.url).digest("hex");

    if (this.cacheDir && this.maxCacheBytes > 0) {
      const binPath = path.join(this.cacheDir, `${key}.bin`);
      const metaPath = path.join(this.cacheDir, `${key}.json`);

      let existing = this.cacheEntries.get(key);
      let st: fs.Stats | undefined;
      try {
        st = await fs.promises.stat(binPath);
        if (!st.isFile() || st.size <= 0) {
          st = undefined;
        }
      } catch {
        st = undefined;
      }

      if (!existing && st) {
        existing = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          ct: await readCachedContentType(metaPath, ""),
        };
        this.cacheEntries.set(key, existing);
        this.currentCacheBytes += st.size;
        this.evictIfNeeded();
      }

      if (existing && st) {
        const ct = existing.ct || (await readCachedContentType(metaPath));
        this.cacheEntries.delete(key);
        this.cacheEntries.set(key, { ...existing, mtimeMs: Date.now(), ct });
        return sendFileWithRange(
          req,
          reply,
          binPath,
          ct,
          MEDIA_CACHE_CONTROL,
          buildSafeMediaHeaders(ct, { "X-Media-Cache": "HIT" }),
          st
        );
      }
    }

    for (const dir of this.extraStorageDirs) {
      const perUserCacheDir = path.join(dir, "media_cache");
      if (this.cacheDir && perUserCacheDir === this.cacheDir) continue;
      const binPath = path.join(perUserCacheDir, `${key}.bin`);
      const metaPath = path.join(perUserCacheDir, `${key}.json`);
      let st: fs.Stats;
      try {
        st = await fs.promises.stat(binPath);
        if (!st.isFile()) continue;
      } catch {
        continue;
      }
      const ct = await readCachedContentType(metaPath);
      if (
        await sendFileWithRange(
          req,
          reply,
          binPath,
          ct,
          MEDIA_CACHE_CONTROL,
          buildSafeMediaHeaders(ct, { "X-Media-Cache": "HIT-ACCOUNT" }),
          st
        )
      ) {
        return true;
      }
    }

    return false;
  }
}
