import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import type { AccountAuthManager } from "../auth/accountAuth.js";

function normalizeHostPort(rawHost: string, protocol = "http:"): string {
  const first = rawHost.split(",")[0]?.trim().toLowerCase() ?? "";
  if (!first) return "";
  try {
    return new URL(`${protocol}//${first}`).host;
  } catch {
    return first;
  }
}

export function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const trimmed = addr.trim().toLowerCase();
  return (
    trimmed === "127.0.0.1" ||
    trimmed === "::1" ||
    trimmed === "::ffff:127.0.0.1"
  );
}

export function isTrustedRequestOrigin(
  originHeader: string | string[] | undefined,
  hostHeader: string | string[] | undefined,
  forwardedHostHeader?: string | string[] | undefined
): boolean {
  const originRaw = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!originRaw) return true;
  if (originRaw === "null") return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originRaw);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return false;
  }
  const originHost = parsedOrigin.host.toLowerCase();
  for (const rawCandidate of [hostHeader, forwardedHostHeader]) {
    const candidate = Array.isArray(rawCandidate) ? rawCandidate[0] : rawCandidate;
    if (!candidate) continue;
    if (normalizeHostPort(candidate, parsedOrigin.protocol) === originHost) {
      return true;
    }
  }
  return false;
}

/**
 * Verify WebSocket upgrade origin + authentication before tunneling captcha screencast traffic.
 * Rejects cross-origin browser requests, non-loopback originless upgrades without a valid session cookie,
 * and unauthenticated clients whenever any account or admin password is enabled.
 */
export function attachCaptchaWsUpgradeProxy(params: {
  server: http.Server;
  protocolWsBase: string;
  auth: AccountAuthManager;
  wsSockets: Set<Duplex>;
}): void {
  const { server, protocolWsBase, auth, wsSockets } = params;

  server.on("upgrade", (req, clientSocket, head) => {
    const reqPath = (req.url || "").split("?")[0];
    if (reqPath !== "/api/wx/captcha/ws" && reqPath !== "/viewer/ws") {
      clientSocket.destroy();
      return;
    }

    const originRaw = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    const hasOrigin = Boolean(originRaw && originRaw.trim().length > 0);
    if (hasOrigin) {
      if (
        !isTrustedRequestOrigin(
          req.headers.origin,
          req.headers.host,
          req.headers["x-forwarded-host"]
        )
      ) {
        if (!clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        }
        clientSocket.destroy();
        return;
      }
    } else if (
      !isLoopbackRemoteAddress(req.socket?.remoteAddress) &&
      !auth.hasValidSessionCookie(req.headers.cookie)
    ) {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      }
      clientSocket.destroy();
      return;
    }

    if (!auth.hasAdminAccessFromCookieHeader(req.headers.cookie)) {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      }
      clientSocket.destroy();
      return;
    }

    let target: URL;
    try {
      target = new URL("/viewer/ws", protocolWsBase);
    } catch {
      clientSocket.destroy();
      return;
    }

    wsSockets.add(clientSocket);
    let upstreamSocketRef: Duplex | null = null;
    const closeBoth = () => {
      wsSockets.delete(clientSocket);
      if (upstreamSocketRef) wsSockets.delete(upstreamSocketRef);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (upstreamSocketRef && !upstreamSocketRef.destroyed) upstreamSocketRef.destroy();
    };

    const forwardHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined && k.toLowerCase() !== "cookie") {
        forwardHeaders[k] = v;
      }
    }
    forwardHeaders.host = target.host;
    forwardHeaders.origin = target.origin;

    const requester = target.protocol === "https:" ? https : http;
    const upstreamReq = requester.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: "GET",
      headers: forwardHeaders,
    });

    upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      upstreamSocketRef = upstreamSocket;
      wsSockets.add(upstreamSocket);
      const lines: string[] = [
        `HTTP/${upstreamRes.httpVersion || "1.1"} ${upstreamRes.statusCode || 101} ${
          upstreamRes.statusMessage || "Switching Protocols"
        }`,
      ];
      for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
        const hk = upstreamRes.rawHeaders[i];
        const hv = upstreamRes.rawHeaders[i + 1];
        if (hk && hv !== undefined) lines.push(`${hk}: ${hv}`);
      }
      clientSocket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead && upstreamHead.length > 0) {
        clientSocket.write(upstreamHead);
      }
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.on("error", closeBoth);
      upstreamSocket.on("close", closeBoth);
    });

    upstreamReq.on("response", (res) => {
      res.resume();
      if (!clientSocket.destroyed) {
        clientSocket.write(
          `HTTP/1.1 ${res.statusCode || 502} ${res.statusMessage || "Bad Gateway"}\r\n\r\n`
        );
      }
      closeBoth();
    });

    upstreamReq.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      }
      closeBoth();
    });

    clientSocket.on("error", closeBoth);
    clientSocket.on("close", closeBoth);
    upstreamReq.end();
  });
}
