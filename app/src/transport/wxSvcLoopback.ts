import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { appLogStore } from "../core/logger.js";

export const WX_SVC_REQ_SIGN_SALT = "cf6ed5a0";
export const WX_SVC_RSP_SIGN_SALT = "00163e1ca9ed";
export const DEFAULT_WX_SVC_LOOPBACK_ADDR = "127.0.0.1:20386";
export const DEFAULT_WX_PROTOCOL_VAR_DIR = "/var/apps/WxBackup/var";
const VIP_EXPIRE_UNIX_SEC = 4_102_444_800; // 2100-01-01T00:00:00Z
const MAX_SVC_BODY_BYTES = 512 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 4_500;

/**
 * Endpoints that carry WeChat protocol crypto/device allocation parameters (`wx/*`)
 * or encrypted bootstrap settings (`app/init`, `app/alloc`).
 * When `upstreamOrigins` is configured, these paths are forwarded upstream with a short timeout;
 * if unreachable, falls back to `{ code: 0 }` so the protocol binary uses its built-in local fallbacks.
 */
const UPSTREAM_PASSTHROUGH_PATHS = new Set<string>([
  "app/init",
  "app/alloc",
  "wx/alloc_core",
  "wx/alloc_ip",
  "wx/core",
  "wx/new",
  "wx/update",
]);

/**
 * Formats and signs a JSON payload matching the protocol gateway's `validRsp` contract:
 * `md5(json + "00163e1ca9ed").slice(5, 10) + json`.
 */
export function signWxSvcResponse(payload: Record<string, unknown>): string {
  const json = JSON.stringify(payload);
  const sigPrefix = createHash("md5")
    .update(`${json}${WX_SVC_RSP_SIGN_SALT}`, "utf8")
    .digest("hex")
    .slice(5, 10);
  return `${sigPrefix}${json}`;
}

export function computeWxSvcRequestSignature(rawBody: string): string {
  return createHash("md5")
    .update(`${rawBody}${WX_SVC_REQ_SIGN_SALT}`, "utf8")
    .digest("hex");
}

function buildUnlimitedUserInfo(wxid: string, timeSec: number): Record<string, unknown> {
  return {
    code: 1,
    msg: "ok",
    time: timeSec,
    text: "",
    wxid,
    vip: 1,
    vip_expire: VIP_EXPIRE_UNIX_SEC,
    free_count: 999_999,
    free_expire: VIP_EXPIRE_UNIX_SEC,
    device_version: "",
    can_use: true,
    can_backup: true,
    can_restore: true,
  };
}

function parseRequestTimeSec(
  reqJson: Record<string, unknown>,
  clockOffsetSec: number
): number {
  const rawUnix = Number(reqJson.unixtime);
  if (Number.isFinite(rawUnix) && rawUnix > 1_000_000_000) {
    return Math.trunc(rawUnix);
  }
  return Math.floor(Date.now() / 1000) + clockOffsetSec;
}

export function buildLocalWxSvcPayload(
  apiPath: string,
  reqJson: Record<string, unknown>,
  clockOffsetSec = 0
): Record<string, unknown> {
  const timeSec = parseRequestTimeSec(reqJson, clockOffsetSec);
  const wxid = typeof reqJson.wxid === "string" ? reqJson.wxid.trim() : "";

  switch (apiPath) {
    case "user/info":
    case "user/setUserinfo":
    case "user/autoLogin":
      return buildUnlimitedUserInfo(wxid, timeSec);

    case "user/infos": {
      const rawList = Array.isArray(reqJson.wxids)
        ? reqJson.wxids
        : Array.isArray(reqJson.ids)
        ? reqJson.ids
        : [];
      const items = rawList
        .map((item) => (typeof item === "string" ? item.trim() : String(item ?? "").trim()))
        .filter(Boolean)
        .map((id) => buildUnlimitedUserInfo(id, timeSec));
      return {
        code: 1,
        msg: "ok",
        time: timeSec,
        users: items,
        list: items,
      };
    }

    case "app/freq":
      return {
        code: 1,
        msg: "ok",
        time: timeSec,
        freq_time: 0,
        count: 0,
        api_count: 0,
      };

    case "app/update":
      return {
        code: 1,
        msg: "ok",
        time: timeSec,
        is_update: false,
        isupdate: false,
      };

    case "app/init":
    case "app/alloc":
      return {
        code: 0,
        msg: "local",
        time: timeSec,
      };

    default:
      return {
        code: 1,
        msg: "ok",
        time: timeSec,
        can_use: true,
        can_backup: true,
        can_restore: true,
      };
  }
}

function parseLoopbackListenAddr(rawAddr: string): { host: string; port: number } | null {
  const trimmed = rawAddr.trim();
  if (!trimmed || trimmed === "off" || trimmed === "0" || trimmed === "false") {
    return null;
  }
  const idx = trimmed.lastIndexOf(":");
  if (idx === -1) {
    const port = Number(trimmed);
    if (!Number.isFinite(port) || port < 0) return null;
    return { host: "127.0.0.1", port: Math.trunc(port) };
  }
  const host = trimmed.slice(0, idx).trim() || "127.0.0.1";
  const port = Number(trimmed.slice(idx + 1));
  if (!Number.isFinite(port) || port < 0) return null;
  return { host, port: Math.trunc(port) };
}

function trySyncProtocolSvcTxt(protocolVarDir: string | undefined, listenHostPort: string): boolean {
  const dir = (protocolVarDir || "").trim();
  if (!dir) return false;
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return false;
    const svcFile = path.join(dir, "svc.txt");
    const desired = `${listenHostPort}\n`;
    const current = fs.existsSync(svcFile) ? fs.readFileSync(svcFile, "utf8") : "";
    if (current.trim() === listenHostPort) {
      return true;
    }
    fs.writeFileSync(svcFile, desired, "utf8");
    return true;
  } catch {
    return false;
  }
}

export interface WxSvcLoopbackOptions {
  addr?: string;
  protocolVarDir?: string;
  upstreamOrigins?: string[];
  upstreamTimeoutMs?: number;
  /** Write `svc.txt` even when `upstreamOrigins` is empty (for offline tests). */
  forceWriteSvcTxt?: boolean;
}

export interface WxSvcLoopbackHandle {
  readonly listenAddr: string;
  readonly svcFileSynced: boolean;
  close(): Promise<void>;
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_SVC_BODY_BYTES) {
      throw new Error("payload_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function startWxSvcLoopbackServer(
  opts: WxSvcLoopbackOptions = {}
): Promise<WxSvcLoopbackHandle | null> {
  const parsed = parseLoopbackListenAddr(opts.addr ?? DEFAULT_WX_SVC_LOOPBACK_ADDR);
  if (!parsed) return null;

  const upstreamOrigins = (opts.upstreamOrigins ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  const upstreamTimeoutMs = Math.max(500, opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS);
  const protocolVarDir = opts.protocolVarDir ?? DEFAULT_WX_PROTOCOL_VAR_DIR;
  let upstreamClockOffsetSec = 0;

  const forwardUpstream = async (
    rawUrl: string,
    bodyBytes: Buffer,
    contentType: string
  ): Promise<Buffer | null> => {
    for (const origin of upstreamOrigins) {
      try {
        const res = await fetch(`${origin.replace(/\/+$/, "")}${rawUrl}`, {
          method: "POST",
          headers: { "Content-Type": contentType },
          body: new Uint8Array(bodyBytes),
          signal: AbortSignal.timeout(upstreamTimeoutMs),
        });
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 7) continue;
        try {
          const inner = JSON.parse(buf.subarray(5).toString("utf8")) as { time?: unknown };
          const remoteTime = Number(inner?.time);
          if (Number.isFinite(remoteTime) && remoteTime > 1_000_000_000) {
            upstreamClockOffsetSec = Math.trunc(remoteTime) - Math.floor(Date.now() / 1000);
          }
        } catch {
          // keep previous clock offset
        }
        return buf;
      } catch {
        // try next upstream origin or fall back locally
      }
    }
    return null;
  };

  const createHttpServer = () =>
    http.createServer(async (req, res) => {
      const rawUrl = req.url || "/";
      const apiPath = (rawUrl.split("?")[0] ?? "/").replace(/^\/+|\/+$/g, "");
      if (req.method === "GET" && (apiPath === "healthz" || apiPath === "")) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Method Not Allowed");
        return;
      }

      let bodyBytes: Buffer;
      try {
        bodyBytes = await readRequestBody(req);
      } catch {
        res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Payload Too Large");
        return;
      }

      if (UPSTREAM_PASSTHROUGH_PATHS.has(apiPath) && upstreamOrigins.length > 0) {
        const contentType =
          typeof req.headers["content-type"] === "string"
            ? req.headers["content-type"]
            : "application/json";
        const proxied = await forwardUpstream(rawUrl, bodyBytes, contentType);
        if (proxied) {
          res.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": String(proxied.length),
          });
          res.end(proxied);
          return;
        }
      }

      let reqJson: Record<string, unknown> = {};
      if (bodyBytes.length > 0) {
        try {
          const parsedBody = JSON.parse(bodyBytes.toString("utf8")) as unknown;
          if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
            reqJson = parsedBody as Record<string, unknown>;
          }
        } catch {
          reqJson = {};
        }
      }

      const payload = buildLocalWxSvcPayload(apiPath, reqJson, upstreamClockOffsetSec);
      const signed = Buffer.from(signWxSvcResponse(payload), "utf8");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": String(signed.length),
      });
      res.end(signed);
    });

  const tryListen = (host: string, port: number): Promise<http.Server> =>
    new Promise((resolve, reject) => {
      const srv = createHttpServer();
      const onError = (err: NodeJS.ErrnoException) => {
        srv.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        srv.off("error", onError);
        resolve(srv);
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(port, host);
    });

  let server: http.Server;
  try {
    server = await tryListen(parsed.host, parsed.port);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EADDRINUSE" && parsed.port !== 0) {
      try {
        server = await tryListen(parsed.host, 0);
      } catch {
        appLogStore.warn(
          "app",
          `协议本地授权回环端口 ${parsed.host}:${parsed.port} 已被占用，跳过重复绑定`
        );
        return null;
      }
    } else {
      appLogStore.warn(
        "app",
        `启动协议本地授权回环服务失败 (${parsed.host}:${parsed.port})`,
        err instanceof Error ? err.message : String(err)
      );
      return null;
    }
  }

  server.unref();
  const addressInfo = server.address();
  const boundPort =
    typeof addressInfo === "object" && addressInfo ? addressInfo.port : parsed.port;
  const listenAddr = `${parsed.host}:${boundPort}`;
  // Only rewrite svc.txt automatically when upstreamOrigins are configured (or forced in tests)
  // so wx/core ECDH signing is never broken when upstream passthrough is unset.
  const svcFileSynced =
    upstreamOrigins.length > 0 || opts.forceWriteSvcTxt
      ? trySyncProtocolSvcTxt(protocolVarDir, listenAddr)
      : false;

  return {
    listenAddr,
    svcFileSynced,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
