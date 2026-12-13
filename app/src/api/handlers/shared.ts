import fs from "node:fs";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AccountAuthManager } from "../../auth/accountAuth.js";
import type { BackupService, ExportOptions } from "../../backup/service.js";
import type { AppConfig } from "../../config.js";
import { API_CODE } from "../../constants.js";
import type { SqliteStore } from "../../db/sqliteStore.js";
import type { User } from "../../db/types.js";
import { sendProblem } from "../../errors/appError.js";
import type { AppEventBus } from "../../events/eventBus.js";
import type { MediaServer } from "../../media/mediaServer.js";
import type { AccountSessionManager } from "../../session/accountSessionManager.js";
import type { BackupCoordinator } from "../../sync/backupCoordinator.js";
import type { RestoreCoordinator } from "../../sync/restoreCoordinator.js";
import type { WeChatTransportDriver } from "../../transport/types.js";

export type RouteHandler = (
  req: FastifyRequest,
  reply: FastifyReply
) => Promise<unknown> | unknown;

export interface RouteContext {
  cfg: AppConfig;
  store: SqliteStore;
  auth: AccountAuthManager;
  driver?: WeChatTransportDriver;
  backupService: BackupService;
  mediaServer: MediaServer;
  eventBus: AppEventBus;
  sessionManager: AccountSessionManager;
  backupCoordinator: BackupCoordinator;
  restoreCoordinator: RestoreCoordinator;
  onRestartRequested?: (exitCode: number) => void;
  toLocalAccountDto: (u: User) => Record<string, unknown>;
}

export function extractAccountWxid(req: FastifyRequest): string {
  const q = req.query as Record<string, string | undefined>;
  for (const k of ["w", "wxid", "user"]) {
    const v = q[k];
    if (v) return v;
  }
  return "";
}

export function readBodyObject(req: FastifyRequest): Record<string, unknown> {
  return (req.body && typeof req.body === "object"
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;
}

export function extractWxidFromBodyOrQuery(
  req: FastifyRequest,
  body: Record<string, unknown>
): string {
  return (
    (typeof body.w === "string" && body.w) ||
    (typeof body.wxid === "string" && body.wxid) ||
    extractAccountWxid(req)
  );
}

export function parseIntParam(val: string | undefined, fallback: number): number {
  if (!val) return fallback;
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Parse an integer query parameter clamped to [min, max] to prevent unbounded page sizes. */
export function parseBoundedIntParam(
  val: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = parseIntParam(val, fallback);
  return Math.max(min, Math.min(parsed, max));
}

export function parseCsvList(val: string | undefined): string[] | undefined {
  if (val === undefined) return undefined;
  return val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseExportOptions(
  wxid: string,
  body: Record<string, unknown>,
  format: ExportOptions["format"]
): ExportOptions {
  return {
    wxid,
    sessionIds: Array.isArray(body.sessionIds)
      ? body.sessionIds.filter((s): s is string => typeof s === "string")
      : undefined,
    messageIds: Array.isArray(body.messageIds)
      ? body.messageIds.filter((s): s is string => typeof s === "string")
      : undefined,
    format,
    dateStart: typeof body.dateStart === "string" ? body.dateStart : undefined,
    dateEnd: typeof body.dateEnd === "string" ? body.dateEnd : undefined,
    msgTypes: Array.isArray(body.msgTypes)
      ? body.msgTypes.map(Number).filter((n) => Number.isFinite(n))
      : undefined,
    keyword: typeof body.keyword === "string" ? body.keyword : undefined,
    includeWxid: Boolean(body.includeWxid),
    includeSystem: body.includeSystem !== false,
    order: body.order === "desc" ? "desc" : "asc",
  };
}

export function buildLocalAccountDto(
  store: SqliteStore,
  backupService: BackupService | undefined,
  u: User,
  sessionManager?: AccountSessionManager,
  backupCoordinator?: BackupCoordinator,
  restoreCoordinator?: RestoreCoordinator
): Record<string, unknown> {
  const parsed = Date.parse(u.created_at);
  const summary = backupService?.getAccountSummary(u.wxid);
  const bState = backupCoordinator?.getStatus(u.wxid);
  const rState = restoreCoordinator?.getStatus(u.wxid);
  const conn = sessionManager?.getCachedConnectionState(u.wxid);
  const effectiveConnState = conn?.state ?? (u.status ? "online" : "offline");
  const effectiveStatus = effectiveConnState === "online" ? 1 : 0;
  return {
    wxid: u.wxid,
    nickname: u.nickname,
    alias: u.alias,
    head: u.head ?? "",
    status: effectiveStatus,
    conn_state: effectiveConnState,
    conn_reason: conn?.reason,
    have_pwd: store.hasPassword(u.wxid),
    have_chat: summary?.have_chat ?? false,
    last_time: summary?.last_time ?? 0,
    last_size: summary?.last_size ?? 0,
    backup_sessions_count: summary?.backup_sessions_count ?? 0,
    backup_messages_count: summary?.backup_messages_count ?? 0,
    backup_status: bState?.status ?? summary?.backup_status ?? 0,
    backup_stage: bState?.stage ?? "idle",
    remote_phase: bState?.remote_phase,
    backup_proc: bState?.proc ?? summary?.backup_proc ?? 0,
    stage_fetch_proc: bState?.stage_fetch_proc ?? 0,
    stage_transfer_proc: bState?.stage_transfer_proc ?? 0,
    stage_parse_proc: bState?.stage_parse_proc ?? 0,
    stage_sync_proc: bState?.stage_sync_proc ?? 0,
    stage_index_proc: bState?.stage_index_proc ?? 0,
    backup_msg: bState?.msg ?? summary?.backup_msg ?? "",
    speed_bps: bState?.speed_bps ?? 0,
    eta_ms: bState?.eta_ms ?? 0,
    restore_status: rState?.restore_status ?? 0,
    restore_msg: rState?.restore_msg ?? "",
    restore_proc: rState?.restore_proc ?? 0,
    restore_speed: rState?.restore_speed ?? 0,
    restore_remain_ms: rState?.restore_remain_ms ?? 0,
    create_time: Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000),
  };
}

export function requireAuthorizedWxid(
  req: FastifyRequest,
  reply: FastifyReply,
  auth: AccountAuthManager,
  opts: {
    fromBody?: boolean;
    statusCode?: number;
    emptyPayload?: Record<string, unknown>;
  } = {}
): string | null {
  const w = opts.fromBody
    ? extractWxidFromBodyOrQuery(req, readBodyObject(req))
    : extractAccountWxid(req);
  if (!w) {
    if (opts.emptyPayload) {
      void reply.send({ code: API_CODE.OK, msg: "ok", ...opts.emptyPayload });
    } else if (opts.statusCode) {
      void sendProblem(reply, {
        status: opts.statusCode,
        title: "请求参数错误",
        detail: "参数错误",
        errorCode: "BAD_PARAMS",
        legacyCode: API_CODE.BAD_PARAMS,
      });
    } else {
      void reply.send({ code: API_CODE.BAD_PARAMS, msg: "参数错误" });
    }
    return null;
  }
  if (!auth.ensureAccess(req, reply, w)) return null;
  return w;
}

const INTERNAL_APP_PREFIXES = ["/opt/amicite"];

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function matchesPrefixPath(candidate: string, prefix: string): boolean {
  const normCandidate = path.resolve(candidate);
  const normPrefix = path.resolve(prefix);
  const c = CASE_INSENSITIVE_FS ? normCandidate.toLowerCase() : normCandidate;
  const p = CASE_INSENSITIVE_FS ? normPrefix.toLowerCase() : normPrefix;
  return c === p || c.startsWith(p + path.sep);
}

function resolveRealPathViaAncestor(targetPath: string): string | null {
  let current = path.resolve(targetPath);
  const trailingParts: string[] = [];
  while (true) {
    try {
      if (fs.existsSync(current)) {
        const realBase = fs.realpathSync(current);
        return trailingParts.length > 0
          ? path.join(realBase, ...trailingParts.reverse())
          : realBase;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    trailingParts.push(path.basename(current));
    current = parent;
  }
  return null;
}

/**
 * Guard against browsing, writing, or migrating storage into Amicite's own internal
 * application directories (bundle root, static web assets, metadata db, self-update staging),
 * while allowing host/user directories and (when allowRoot is true) read-only `/` browsing.
 */
export function isForbiddenSystemPath(
  rawPath: string,
  cfg: AppConfig,
  metaDbPath?: string,
  opts?: { allowRoot?: boolean }
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return true;
  const candidates = new Set<string>([path.resolve(trimmed)]);
  const realCandidate = resolveRealPathViaAncestor(trimmed);
  if (realCandidate) {
    candidates.add(realCandidate);
  }

  const webRoot = cfg.webDir ? path.resolve(cfg.webDir) : "";
  const dataRoot = cfg.dataDir ? path.resolve(cfg.dataDir) : "";
  const resolvedMeta = metaDbPath ? path.resolve(metaDbPath) : "";
  const allowRoot = opts?.allowRoot === true;

  for (const candidate of candidates) {
    if (!allowRoot && (candidate === "/" || candidate === "/private")) return true;
    if (resolvedMeta && candidate === resolvedMeta) return true;
    if (webRoot && matchesPrefixPath(candidate, webRoot)) return true;
    for (const appPrefix of INTERNAL_APP_PREFIXES) {
      if (matchesPrefixPath(candidate, appPrefix)) return true;
    }
    if (dataRoot) {
      for (const internalUpdateDir of [
        "app_update",
        "app_update.staging",
        "app_update.tmp",
        "app_update.old",
      ]) {
        if (matchesPrefixPath(candidate, path.join(dataRoot, internalUpdateDir))) {
          return true;
        }
      }
    }
  }
  return false;
}
