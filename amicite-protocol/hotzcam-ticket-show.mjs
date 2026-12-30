#!/usr/bin/env node
/**
 * hotzcam-ticket-show.mjs
 *
 * Generic recon / automation tool for Hotzcam (StripChat white-label) ticket shows.
 *
 * It works with any model URL or slug, detects the current show mode, extracts the
 * ticket price and show identifiers, prints the reverse-engineered purchase API, and
 * can optionally call the ticket purchase endpoint with a logged-in browser session.
 *
 * Examples:
 *   node hotzcam-ticket-show.mjs https://zh.hotzcam.com/NONO-NAR
 *   node hotzcam-ticket-show.mjs https://zh.hotzcam.com/_RazaL_ --config
 *   node hotzcam-ticket-show.mjs _RazaL_ --watch --interval 10 --config
 *   node hotzcam-ticket-show.mjs _RazaL_ --browser-port 9334 --buy --dry-run
 *   node hotzcam-ticket-show.mjs _RazaL_ --cookie-file cookies.txt --buy
 *
 * No third-party dependencies. Node.js 18+ for HTTP; Node.js 22+ for --browser-port
 * (uses the built-in global WebSocket for Chrome DevTools Protocol).
 */

import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

const DEFAULT_BASE = "https://zh.hotzcam.com";
const DEFAULT_FRONT_VERSION = "12.2.47";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const COMMON_HEADERS = {
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  "user-agent": USER_AGENT,
  "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"macOS"',
};

const HTML_HEADERS = {
  accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "upgrade-insecure-requests": "1",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
};

const API_HEADERS = {
  accept: "application/json, text/plain, */*",
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-origin",
};

const HELP = `
hotzcam-ticket-show.mjs — generic ticket-show recon / purchase tool

Usage:
  node hotzcam-ticket-show.mjs <model-url-or-slug> [options]

Target:
  https://zh.hotzcam.com/NONO-NAR   or just   NONO-NAR

Options:
  --base-url <url>              Site origin used when the positional argument is a slug
                                (default: ${DEFAULT_BASE})
  --watch                       Poll until the show changes (ticket show announced/started/ended)
  --interval <seconds>          Watch interval (default: 15)
  --max-polls <n>               Stop watching after n polls (useful for tests)
  --config                      Also fetch the token/ticket purchase config
  --buy                         Call the ticket purchase endpoint when a ticket show is detected
  --dry-run                     Do not send the purchase request; print its URL and body
  --browser-port <port>         Attach to Chrome DevTools on 127.0.0.1:<port> and use that
                                tab's cookies/session for the API calls
  --cookies <header>            Raw Cookie header value for standalone HTTP mode
  --cookie-file <path>          Netscape cookie file (curl/browser export)
  --user-id <id>                Logged-in user id (otherwise read from initial-dynamic)
  --jwt <token>                 Optional Authorization header value
  --csrf <token>                CSRF token override
  --csrf-timestamp <value>      CSRF timestamp override
  --csrf-notify-timestamp <v>   CSRF notify timestamp override
  --front-version <value>       Front-Version header (default: ${DEFAULT_FRONT_VERSION})
  --json                        Machine-readable output (one JSON object per poll)
  --verbose                     Print HTTP debug details
  --help                        This help

Reverse-engineered endpoint set (all paths relative to the site origin):
  GET  /api/front/v3/config/initial-dynamic?requestPath=/{slug}
  GET  /api/front/purchase/digest/config?ticketShowTokensSum={price}&features=ticketPricePackageC
  POST /api/front/show/models/{modelId}/viewers/{userId}/ticketShows/tickets
  GET  /api/front/show/models/{modelId}/viewers/{userId}/groupShows/remainPayment
  PUT  /api/front/show/models/{modelId}/groupShows/{userId}
  DELETE /api/front/show/models/{modelId}/viewers/{userId}/groupShows
`;

function log(...args) {
  console.log(...args);
}

function vlog(verbose, ...args) {
  if (verbose) console.log(...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomHex(bytes = 8) {
  return randomBytes(bytes).toString("hex");
}

function safeJsonParse(text) {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseTarget(input, baseUrlOverride) {
  let url;
  if (/^https?:\/\//i.test(input)) {
    url = new URL(input);
  } else {
    const base = baseUrlOverride || DEFAULT_BASE;
    const path = String(input).replace(/^\/+/, "");
    url = new URL("/" + path, base);
  }

  // Drop query/hash, but keep the case-sensitive model path.
  const pageUrl = `${url.protocol}//${url.host}${url.pathname}`;
  const segments = url.pathname.split("/").filter(Boolean);
  const rawSlug = segments.length ? segments[segments.length - 1] : "";
  let slug;
  try {
    slug = decodeURIComponent(rawSlug);
  } catch {
    slug = rawSlug;
  }

  if (!slug) {
    throw new Error("Target URL has no model slug in its path");
  }

  return {
    base: `${url.protocol}//${url.host}`,
    hostname: url.hostname,
    slug,
    pageUrl,
    path: "/" + segments.join("/"),
  };
}

/*
 * The SSR HTML embeds:
 *   window.__PRELOADED_STATE__ = {"abTesting":...}
 * Use a brace scanner so braces inside strings do not end the object early.
 */
function extractPreloadedState(html) {
  const marker = "window.__PRELOADED_STATE__ = ";
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) {
    throw new Error(
      "window.__PRELOADED_STATE__ not found in the page HTML (Cloudflare challenge, consent page, or the page format changed)"
    );
  }

  const start = html.indexOf("{", markerIndex + marker.length);
  if (start < 0) throw new Error("SSR state marker found but no JSON object follows it");

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const raw = html.slice(start, i + 1);
        try {
          return JSON.parse(raw);
        } catch (err) {
          throw new Error(`SSR state JSON parse failed: ${err.message}`);
        }
      }
    }
  }

  throw new Error("SSR state JSON object was not closed");
}

function parseNetscapeCookieFile(text, hostname) {
  const cookies = new Map();

  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;

    // "#HttpOnly_" is a Netscape convention, not a comment.
    if (line.startsWith("#") && !line.startsWith("#HttpOnly_")) continue;
    if (line.startsWith("#HttpOnly_")) line = line.slice("#HttpOnly_".length);

    const parts = line.split("\t");
    if (parts.length < 7) continue;

    const domain = parts[0];
    const name = parts[5];
    const value = parts.slice(6).join("\t");
    const bareDomain = domain.replace(/^\./, "");

    if (hostname === bareDomain || hostname.endsWith("." + bareDomain)) {
      cookies.set(name, value);
    }
  }

  return cookies;
}

function cookiesMapToHeader(cookies) {
  return [...cookies.entries()]
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function cdpCookiesToHeader(cookies, hostname) {
  const map = new Map();
  for (const cookie of cookies || []) {
    const domain = String(cookie.domain || "").replace(/^\./, "");
    if (!domain) continue;
    if (hostname === domain || hostname.endsWith("." + domain)) {
      map.set(cookie.name, cookie.value);
    }
  }
  return cookiesMapToHeader(map);
}

function isCloudflareBlock(status, text) {
  return (
    status === 403 &&
    typeof text === "string" &&
    (text.includes("Attention Required!") ||
      text.includes("Just a moment") ||
      text.includes("cf-chl") ||
      text.includes("challenges.cloudflare.com"))
  );
}

function summarizeState(state, target) {
  const viewCam = state?.viewCam || {};
  const model = viewCam.model || {};
  const show = viewCam.show || null;
  const details = show?.details || {};
  const groupShow = details.groupShow || null;
  const announcement = viewCam.groupShowAnnouncement || null;

  const showEnded = !show || show.isDeleted || Boolean(show.endedAt);
  const ticketActive =
    Boolean(show) &&
    show.mode === "groupShow" &&
    groupShow?.type === "ticket" &&
    !showEnded;
  const groupActive =
    Boolean(show) &&
    show.mode === "groupShow" &&
    Boolean(groupShow) &&
    groupShow.type !== "ticket" &&
    !showEnded;
  const announcedTicket = Boolean(
    !ticketActive && announcement && announcement.type === "ticket"
  );
  const announcedGroup = Boolean(
    !ticketActive &&
      !groupActive &&
      announcement &&
      announcement.type !== "ticket"
  );

  let phase = "unknown";
  if (!model || !Object.keys(model).length) {
    phase = "not_found";
  } else if (model.status === "off" || model.status === "offline") {
    phase = "offline";
  } else if (ticketActive) {
    phase = "ticket_show_active";
  } else if (groupActive) {
    phase = "group_show_active";
  } else if (announcedTicket) {
    phase = "ticket_show_announced";
  } else if (announcedGroup) {
    phase = "group_show_announced";
  } else if (model.status === "public") {
    phase = "public";
  } else if (
    !showEnded &&
    ["private", "p2p", "spy", "virtual_private"].includes(show?.mode)
  ) {
    phase = "private_show";
  } else if (["private", "p2p", "spy"].includes(model.status)) {
    phase = "private_show";
  } else if (model.isLive) {
    phase = "public";
  }

  const ticketPrice = ticketActive
    ? (groupShow.rate ?? model.ticketRate ?? null)
    : announcedTicket
      ? (announcement.rate ?? model.ticketRate ?? null)
      : (model.ticketRate ?? null);

  const rates = {
    ticketRate: model.ticketRate ?? null,
    groupRate: model.groupRate ?? null,
    privateRate: model.privateRate ?? null,
    spyRate: model.spyRate ?? null,
    p2pRate: model.p2pRate ?? null,
  };

  const currentUser =
    state?.userSession?.currentUser ||
    state?.user ||
    state?.viewCam?.currentUser ||
    null;

  return {
    target: {
      url: target.pageUrl,
      base: target.base,
      slug: target.slug,
      hostname: target.hostname,
    },
    model: {
      id: model.id ?? null,
      username: model.username ?? target.slug,
      status: model.status ?? null,
      isLive: model.isLive ?? null,
      isOnline: model.isOnline ?? null,
      rates,
    },
    phase,
    show: show
      ? {
          id: show.id ?? null,
          mode: show.mode ?? null,
          type: groupShow?.type ?? null,
          topic: groupShow?.topic ?? null,
          rate: groupShow?.rate ?? null,
          startAt: groupShow?.startAt ?? null,
          announcedAt: groupShow?.announcedAt ?? null,
          createdAt: show.createdAt ?? null,
          endedAt: show.endedAt ?? null,
          endBy: show.endBy ?? null,
          isDeleted: show.isDeleted ?? false,
        }
      : null,
    announcement: announcement
      ? {
          type: announcement.type ?? null,
          topic: announcement.topic ?? null,
          rate: announcement.rate ?? null,
          startAt: announcement.startAt ?? null,
          usersCount: announcement.usersCount ?? null,
          ticketParticipantsCount: announcement.ticketParticipantsCount ?? null,
        }
      : null,
    ticketPrice,
    ticketActive,
    groupActive,
    announcedTicket,
    announcedGroup,
    isShowAvailable: viewCam.isShowAvailable ?? null,
    ticketShowRemainingPayment: viewCam.ticketShowRemainingPayment ?? null,
    hasGroupShowReservation: viewCam.hasGroupShowReservation ?? null,
    currentUserJoinedToGroupShow: viewCam.currentUserJoinedToGroupShow ?? null,
    currentUserId: currentUser?.id ?? null,
    modelChat: {
      isAvailable: Boolean(viewCam.modelChat),
    },
  };
}

class HttpClient {
  constructor({ base, pageUrl, cookieHeader, jwt, frontVersion, timeoutMs, verbose }) {
    this.base = base;
    this.pageUrl = pageUrl;
    this.cookieHeader = cookieHeader || "";
    this.jwt = jwt || "";
    this.frontVersion = frontVersion || DEFAULT_FRONT_VERSION;
    this.timeoutMs = timeoutMs;
    this.verbose = verbose;
  }

  async request(
    method,
    path,
    { body, html = false, headers = {}, referer, omitCookies = false } = {}
  ) {
    const url = /^https?:\/\//i.test(path) ? path : this.base + path;
    const baseHeaders = {
      ...COMMON_HEADERS,
      ...(html ? HTML_HEADERS : API_HEADERS),
    };

    if (!html) {
      baseHeaders.origin = this.base;
      baseHeaders.referer = referer || this.pageUrl;
      baseHeaders["front-version"] = this.frontVersion;
    }

    const finalHeaders = { ...baseHeaders, ...headers };
    if (body !== undefined) {
      finalHeaders["content-type"] = "application/json";
    }
    if (this.cookieHeader && !omitCookies) finalHeaders.cookie = this.cookieHeader;
    if (this.jwt) finalHeaders.authorization = this.jwt;

    if (this.verbose) {
      vlog(true, `[http] ${method} ${url}`, body ? JSON.stringify(body) : "");
    }

    let signal;
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      signal = AbortSignal.timeout(this.timeoutMs);
    }

    const response = await fetch(url, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "follow",
      signal,
    });

    const text = await response.text();
    const data = safeJsonParse(text);

    if (this.verbose) {
      vlog(
        true,
        `[http] ${response.status} ${method} ${url} len=${text.length}`,
        data && data.error ? `error=${data.error}` : ""
      );
    }

    return {
      status: response.status,
      headers: response.headers,
      text,
      data,
      url: response.url || url,
    };
  }
}

class CdpClient {
  constructor({ port, hostname, slug, verbose }) {
    this.port = Number(port);
    this.hostname = hostname;
    this.slug = slug;
    this.verbose = verbose;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.target = null;
  }

  async connect() {
    if (typeof WebSocket === "undefined") {
      throw new Error(
        "This Node.js build has no global WebSocket; --browser-port needs Node.js 22+"
      );
    }

    const listResponse = await fetch(`http://127.0.0.1:${this.port}/json/list`);
    const targets = await listResponse.json();
    const pageTargets = targets.filter(
      (target) =>
        target.type === "page" &&
        typeof target.url === "string" &&
        target.url.includes(this.hostname)
    );

    if (!pageTargets.length) {
      throw new Error(
        `No Chrome page target found for ${this.hostname} on 127.0.0.1:${this.port}`
      );
    }

    this.target =
      pageTargets.find((target) =>
        target.url.toLowerCase().includes(String(this.slug).toLowerCase())
      ) || pageTargets[0];

    this.ws = new WebSocket(this.target.webSocketDebuggerUrl);
    this.ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const resolver = this.pending.get(message.id);
        this.pending.delete(message.id);
        resolver(message);
      }
    };

    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("Chrome DevTools WebSocket connection failed"));
    });

    await this.send("Runtime.enable");
    vlog(this.verbose, `[cdp] attached to ${this.target.url}`);
    return this.target;
  }

  send(method, params = {}) {
    if (!this.ws) throw new Error("CDP client is not connected");
    return new Promise((resolve) => {
      const id = ++this.nextId;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const response = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
    });

    if (response.result?.exceptionDetails) {
      const details = response.result.exceptionDetails;
      throw new Error(
        details.exception?.description || details.text || "Runtime.evaluate failed"
      );
    }

    return response.result?.result?.value;
  }

  async getAllCookies() {
    const response = await this.send("Network.getAllCookies");
    return response.result?.cookies || [];
  }

  async fetchText(url, { method = "GET", body, headers = {} } = {}) {
    const bodyJson = body === undefined ? "undefined" : JSON.stringify(JSON.stringify(body));
    const headersJson = JSON.stringify(headers);
    const expression = `(async()=>{
      try {
        const response = await fetch(${JSON.stringify(url)}, {
          method: ${JSON.stringify(method)},
          headers: ${headersJson},
          body: ${bodyJson},
          credentials: 'include'
        });
        const text = await response.text();
        return JSON.stringify({
          status: response.status,
          url: response.url,
          text
        });
      } catch (error) {
        return JSON.stringify({ error: String(error) });
      }
    })()`;

    const raw = await this.evaluate(expression);
    const parsed = JSON.parse(raw);
    if (parsed.error) throw new Error(`In-page fetch failed: ${parsed.error}`);
    return parsed;
  }

  async fetchJson(url, options = {}) {
    const result = await this.fetchText(url, options);
    return {
      status: result.status,
      url: result.url,
      text: result.text,
      data: safeJsonParse(result.text),
    };
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function fetchPage({ client, cdp, target, verbose }) {
  const attempts = [
    { name: "http", omitCookies: false },
    // The public SSR state does not need session cookies. A browser's Cloudflare
    // cookies can make a non-browser HTTP/1.1 request look inconsistent, so retry
    // anonymously before giving up.
    { name: "http-anon", omitCookies: true },
  ];

  let lastError = null;
  for (const attempt of attempts) {
    try {
      const response = await client.request("GET", target.pageUrl, {
        html: true,
        omitCookies: attempt.omitCookies,
      });
      if (
        response.status === 200 &&
        response.text.includes("window.__PRELOADED_STATE__")
      ) {
        return { html: response.text, source: attempt.name, status: response.status };
      }
      if (isCloudflareBlock(response.status, response.text)) {
        lastError = new Error(
          `Cloudflare blocked the page request (HTTP ${response.status})`
        );
      } else {
        lastError = new Error(
          `Page fetch (${attempt.name}) returned HTTP ${response.status} without the SSR state marker`
        );
      }
    } catch (err) {
      lastError = err;
    }
    vlog(verbose, `[page] ${attempt.name} failed: ${lastError?.message}`);
  }

  if (!cdp) throw lastError || new Error("Page fetch failed");

  vlog(verbose, `[page] HTTP attempts failed, retrying in-page`);
  const result = await cdp.fetchText(target.pageUrl, {
    headers: { accept: HTML_HEADERS.accept },
  });
  if (result.status !== 200) {
    throw new Error(`In-page page fetch failed with HTTP ${result.status}`);
  }
  if (!result.text.includes("window.__PRELOADED_STATE__")) {
    throw new Error(
      `In-page page fetch returned no SSR state marker (HTTP ${result.status})`
    );
  }
  return { html: result.text, source: "cdp", status: result.status };
}

async function getInitialDynamic({ client, cdp, target }) {
  const path =
    "/api/front/v3/config/initial-dynamic?requestPath=" +
    encodeURIComponent("/" + target.slug);
  const absolute = client.base + path;

  let response;
  if (cdp) {
    response = await cdp.fetchJson(absolute, {
      headers: { accept: "application/json" },
    });
  } else {
    response = await client.request("GET", path, {});
  }

  if (response.status !== 200 || !response.data) {
    throw new Error(
      `initial-dynamic failed (HTTP ${response.status}): ${String(response.text).slice(0, 200)}`
    );
  }

  return response.data.initialDynamic || response.data;
}

function pickTicketPackage(config) {
  const methods = config?.options?.methods || {};
  const candidates = [];

  for (const [methodKey, method] of Object.entries(methods)) {
    for (const [packageKey, pkg] of Object.entries(method.packages || {})) {
      if (pkg.purchaseType !== "ticketShow") continue;
      const billings = Object.entries(pkg.billings || {}).map(([id, billing]) => ({
        id,
        name: billing.name || null,
        displayName: billing.displayName || null,
        urlMode: billing.urlMode || null,
        hasDigest: Boolean(billing.purchase?.digest),
        digest: billing.purchase?.digest || null,
        request: billing.purchase?.request || null,
      }));

      candidates.push({
        methodKey,
        methodName: method.name || null,
        isDefaultMethod: Boolean(method.isDefault),
        packageKey,
        isDefaultPackage: Boolean(pkg.isDefault),
        package: pkg,
        billings,
      });
    }
  }

  candidates.sort((a, b) => {
    if (Number(b.isDefaultMethod) !== Number(a.isDefaultMethod)) {
      return Number(b.isDefaultMethod) - Number(a.isDefaultMethod);
    }
    if (Number(b.isDefaultPackage) !== Number(a.isDefaultPackage)) {
      return Number(b.isDefaultPackage) - Number(a.isDefaultPackage);
    }
    return Number(a.package.currencySum || 0) - Number(b.package.currencySum || 0);
  });

  return candidates;
}

async function getPurchaseConfig({ client, cdp, price }) {
  const path =
    "/api/front/purchase/digest/config?ticketShowTokensSum=" +
    encodeURIComponent(String(price)) +
    "&features=ticketPricePackageC";
  const absolute = client.base + path;

  let response;
  if (cdp) {
    response = await cdp.fetchJson(absolute, {
      headers: { accept: "application/json" },
    });
  } else {
    response = await client.request("GET", path, {});
  }

  if (response.status !== 200 || !response.data) {
    throw new Error(
      `purchase config failed (HTTP ${response.status}): ${String(response.text).slice(0, 200)}`
    );
  }

  const candidates = pickTicketPackage(response.data);
  return { data: response.data, ticketPackages: candidates };
}

function buildCsrfBody(initialDynamic, overrides = {}) {
  return {
    csrfToken: overrides.csrf || initialDynamic?.csrfToken || "",
    csrfTimestamp: overrides.csrfTimestamp || initialDynamic?.csrfTimestamp || "",
    csrfNotifyTimestamp:
      overrides.csrfNotifyTimestamp || initialDynamic?.csrfNotifyTimestamp || "",
  };
}

async function purchaseTicket({
  client,
  cdp,
  summary,
  initialDynamic,
  userId,
  csrfOverrides,
  dryRun,
}) {
  if (!summary.model.id) throw new Error("Model id is missing; cannot build purchase URL");
  if (!userId) {
    return {
      ok: false,
      reason: "no_authenticated_user",
      message:
        "The ticket purchase API requires an authenticated user; the current session is a guest.",
      request: {
        method: "POST",
        url: `${client.base}/api/front/show/models/${summary.model.id}/viewers/{userId}/ticketShows/tickets`,
        body: {
          an: [],
          ampl: null,
          ...buildCsrfBody(initialDynamic, csrfOverrides),
          uniq: "<random>",
        },
      },
    };
  }

  const body = {
    an: [],
    ampl: null,
    ...buildCsrfBody(initialDynamic, csrfOverrides),
    uniq: randomHex(8),
  };
  const path = `/api/front/show/models/${encodeURIComponent(
    summary.model.id
  )}/viewers/${encodeURIComponent(userId)}/ticketShows/tickets`;
  const absolute = client.base + path;

  const requestInfo = { method: "POST", url: absolute, userId, body };

  if (dryRun) {
    return { ok: true, dryRun: true, request: requestInfo };
  }

  let response;
  if (cdp) {
    response = await cdp.fetchJson(absolute, {
      method: "POST",
      body,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
    });
  } else {
    response = await client.request("POST", path, { body });
  }

  const ok =
    response.status >= 200 &&
    response.status < 300 &&
    !(response.data && response.data.error);

  return {
    ok,
    status: response.status,
    data: response.data,
    text: response.text,
    request: requestInfo,
  };
}

function printHumanReport({ summary, initialDynamic, purchaseConfig, target, source }) {
  log("");
  log(`Target       : ${target.pageUrl}`);
  log(`Model        : ${summary.model.username} (id=${summary.model.id ?? "?"})`);
  log(
    `Model state  : status=${summary.model.status ?? "?"} live=${summary.model.isLive} online=${summary.model.isOnline}`
  );
  log(
    `Rates        : ticket=${summary.model.rates.ticketRate} group=${summary.model.rates.groupRate} private=${summary.model.rates.privateRate} spy=${summary.model.rates.spyRate} p2p=${summary.model.rates.p2pRate}`
  );
  log(`Phase        : ${summary.phase}`);
  log(`Page source  : ${source}`);
  log(
    `Session      : authMode=${initialDynamic?.authMode ?? "?"} guestId=${initialDynamic?.guestId ?? "?"} userId=${summary.currentUserId ?? initialDynamic?.user?.id ?? "none"}`
  );
  log(`Ticket price : ${summary.ticketPrice ?? "unknown"} tokens`);

  if (summary.show) {
    log(
      `Show         : id=${summary.show.id ?? "?"} mode=${summary.show.mode ?? "?"} type=${summary.show.type ?? "?"} rate=${summary.show.rate ?? "?"}`
    );
    if (summary.show.topic) log(`Show topic   : ${summary.show.topic}`);
    if (summary.show.startAt) log(`Show start   : ${summary.show.startAt}`);
    if (summary.show.endedAt) log(`Show ended   : ${summary.show.endedAt}`);
    log(
      `Show flags   : active=${summary.ticketActive} joined=${summary.currentUserJoinedToGroupShow} available=${summary.isShowAvailable} remainingPayment=${JSON.stringify(summary.ticketShowRemainingPayment)} reservation=${summary.hasGroupShowReservation}`
    );
  }

  if (summary.announcement) {
    log(
      `Announcement : type=${summary.announcement.type} rate=${summary.announcement.rate} startAt=${summary.announcement.startAt} users=${summary.announcement.usersCount} paid=${summary.announcement.ticketParticipantsCount}`
    );
    if (summary.announcement.topic) log(`Announcement : topic=${summary.announcement.topic}`);
  }

  if (summary.ticketActive) {
    log("");
    log("=== TICKET SHOW ACTIVE ===");
    log(
      `Purchase: POST ${target.base}/api/front/show/models/${summary.model.id}/viewers/{userId}/ticketShows/tickets`
    );
    log(
      'Body    : {"an":[],"ampl":null,"csrfToken":"<from initial-dynamic>","csrfTimestamp":"...","csrfNotifyTimestamp":"...","uniq":"<random>"}'
    );
    log(
      `Check   : GET ${target.base}/api/front/show/models/${summary.model.id}/viewers/{userId}/groupShows/remainPayment`
    );
    log(
      `Join WS : channel groupShow@${summary.model.id} (events: userJoined, counter, ticketPaymentCompleted)`
    );
    log(
      `Tip WS  : channel newChatMessage@${summary.model.id} (details.source="ticketShow", details.amount=${summary.ticketPrice})`
    );
  } else if (summary.announcedTicket) {
    log("");
    log("=== TICKET SHOW ANNOUNCED ===");
    log(
      `The show has not started yet. Purchase/join when it starts: POST ${target.base}/api/front/show/models/${summary.model.id}/viewers/{userId}/ticketShows/tickets`
    );
  } else {
    log("");
    log("=== CURRENT SHOW IS NOT A TICKET SHOW ===");
    log(
      `No active ticket show to purchase. Default ticket rate for this model: ${summary.model.rates.ticketRate} tokens.`
    );
  }

  if (purchaseConfig) {
    const first = purchaseConfig.ticketPackages[0];
    if (first) {
      log("");
      log("=== TICKET TOKEN PACKAGE ===");
      log(
        `Method      : ${first.methodName} (default=${first.isDefaultMethod}) package=${first.packageKey}`
      );
      log(
        `Price       : ${first.package.currencyCode} ${first.package.currencySum} for ${first.package.tokensSum} tokens (+${first.package.tokensExtra ?? 0} extra)`
      );
      log(`Purchase type: ${first.package.purchaseType}`);
      log(
        `Billings    : ${first.billings
          .map((billing) => `${billing.name}(digest=${billing.hasDigest})`)
          .join(", ")}`
      );
      log(
        `Config API  : GET ${target.base}/api/front/purchase/digest/config?ticketShowTokensSum=${summary.ticketPrice}&features=ticketPricePackageC`
      );
    } else {
      log("No ticketShow package was found in the purchase config.");
    }
  }
}

function printJsonLine(value) {
  console.log(JSON.stringify(value));
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        watch: { type: "boolean", default: false },
        interval: { type: "string", default: "15" },
        "max-polls": { type: "string" },
        config: { type: "boolean", default: false },
        buy: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "browser-port": { type: "string" },
        cookies: { type: "string" },
        "cookie-file": { type: "string" },
        "user-id": { type: "string" },
        jwt: { type: "string" },
        csrf: { type: "string" },
        "csrf-timestamp": { type: "string" },
        "csrf-notify-timestamp": { type: "string" },
        "base-url": { type: "string" },
        "front-version": { type: "string" },
        json: { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(err.message);
    console.error(HELP);
    process.exit(2);
  }

  const options = parsed.values;
  const positionals = parsed.positionals;

  if (options.help || positionals.length === 0) {
    console.log(HELP);
    process.exit(options.help ? 0 : 2);
  }

  const target = parseTarget(positionals[0], options["base-url"]);
  const intervalMs = Math.max(1, Number(options.interval) || 15) * 1000;
  const maxPolls = options["max-polls"] ? Math.max(1, Number(options["max-polls"])) : 0;

  let cookieHeader = options.cookies || "";

  if (options["cookie-file"]) {
    const text = await readFile(options["cookie-file"], "utf8");
    const map = parseNetscapeCookieFile(text, target.hostname);
    if (!map.size) {
      throw new Error(`No cookies for ${target.hostname} found in ${options["cookie-file"]}`);
    }
    cookieHeader = cookiesMapToHeader(map);
  }

  let cdp = null;
  if (options["browser-port"]) {
    cdp = new CdpClient({
      port: options["browser-port"],
      hostname: target.hostname,
      slug: target.slug,
      verbose: options.verbose,
    });
    await cdp.connect();
    const browserCookieHeader = cdpCookiesToHeader(
      await cdp.getAllCookies(),
      target.hostname
    );
    if (browserCookieHeader) {
      cookieHeader = options.cookies
        ? `${browserCookieHeader}; ${options.cookies}`
        : browserCookieHeader;
    }
  }

  const client = new HttpClient({
    base: target.base,
    pageUrl: target.pageUrl,
    cookieHeader,
    jwt: options.jwt || "",
    frontVersion: options["front-version"] || DEFAULT_FRONT_VERSION,
    timeoutMs: 30000,
    verbose: options.verbose,
  });

  let lastKey = null;
  let lastBuyKey = null;
  let polls = 0;

  while (true) {
    polls += 1;

    let page;
    try {
      page = await fetchPage({ client, cdp, target, verbose: options.verbose });
    } catch (err) {
      if (!options.watch) throw err;
      const record = {
        timestamp: new Date().toISOString(),
        target: target.pageUrl,
        error: err.message,
      };
      if (options.json) printJsonLine(record);
      else console.error(`[watch] ${record.timestamp} fetch error: ${err.message}`);
      if (maxPolls && polls >= maxPolls) break;
      await sleep(intervalMs);
      continue;
    }

    const state = extractPreloadedState(page.html);
    const summary = summarizeState(state, target);

    let initialDynamic = null;
    let initialDynamicError = null;
    try {
      initialDynamic = await getInitialDynamic({ client, cdp, target });
    } catch (err) {
      initialDynamicError = err.message;
      if (!options.watch) throw err;
    }

    let purchaseConfig = null;
    if (options.config && summary.ticketPrice) {
      try {
        purchaseConfig = await getPurchaseConfig({
          client,
          cdp,
          price: summary.ticketPrice,
        });
      } catch (err) {
        if (!options.watch) throw err;
        initialDynamicError = initialDynamicError || err.message;
      }
    }

    const key = JSON.stringify({
      phase: summary.phase,
      showId: summary.show?.id ?? null,
      startAt: summary.announcement?.startAt ?? null,
      price: summary.ticketPrice,
    });

    const changed = key !== lastKey;

    let purchaseResult = null;
    if (
      options.buy &&
      (summary.ticketActive || summary.announcedTicket) &&
      lastBuyKey !== key
    ) {
      lastBuyKey = key;
      const inferredUserId =
        options["user-id"] ||
        initialDynamic?.user?.id ||
        initialDynamic?.user?.userId ||
        summary.currentUserId ||
        null;

      purchaseResult = await purchaseTicket({
        client,
        cdp,
        summary,
        initialDynamic,
        userId: inferredUserId,
        csrfOverrides: {
          csrf: options.csrf,
          csrfTimestamp: options["csrf-timestamp"],
          csrfNotifyTimestamp: options["csrf-notify-timestamp"],
        },
        dryRun: options["dry-run"],
      });
    }

    if (options.json) {
      printJsonLine({
        timestamp: new Date().toISOString(),
        summary,
        initialDynamic: initialDynamic
          ? {
              authMode: initialDynamic.authMode,
              guestId: initialDynamic.guestId,
              userId: initialDynamic.user?.id ?? initialDynamic.user?.userId ?? null,
              csrfToken: initialDynamic.csrfToken,
              csrfTimestamp: initialDynamic.csrfTimestamp,
              csrfNotifyTimestamp: initialDynamic.csrfNotifyTimestamp,
              captcha: initialDynamic.captcha,
            }
          : null,
        initialDynamicError,
        ticketPackages: purchaseConfig?.ticketPackages || null,
        purchaseResult,
        pageSource: page.source,
      });
    } else if (changed || !options.watch) {
      printHumanReport({
        summary,
        initialDynamic,
        purchaseConfig,
        target,
        source: page.source,
      });

      if (initialDynamicError) {
        log(`initial-dynamic warning: ${initialDynamicError}`);
      }

      if (purchaseResult) {
        log("");
        log("=== TICKET PURCHASE RESULT ===");
        if (purchaseResult.ok) {
          if (purchaseResult.dryRun) {
            log("Dry run: request not sent.");
            log(`POST ${purchaseResult.request.url}`);
            log(`Body ${JSON.stringify(purchaseResult.request.body)}`);
          } else {
            log(`HTTP ${purchaseResult.status}`);
            log(purchaseResult.text);
          }
        } else {
          if (purchaseResult.status) log(`HTTP ${purchaseResult.status}`);
          if (purchaseResult.message) log(purchaseResult.message);
          if (purchaseResult.request) {
            log(`POST ${purchaseResult.request.url}`);
            log(`Body ${JSON.stringify(purchaseResult.request.body)}`);
          }
          if (purchaseResult.data) log(JSON.stringify(purchaseResult.data));
          else if (purchaseResult.text) log(purchaseResult.text);
        }
      }
    }

    lastKey = key;

    if (!options.watch) break;
    if (maxPolls && polls >= maxPolls) break;
    await sleep(intervalMs);
  }

  if (cdp) cdp.close();
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
