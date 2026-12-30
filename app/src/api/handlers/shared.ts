import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function expandUserTilde(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AccountAuthManager } from "../../auth/accountAuth.js";
import type { ArchiveImportCoordinator } from "../../backup/archiveImportCoordinator.js";
import type { BackupService, ExportOptions } from "../../backup/service.js";
import { computeDefaultAllowedStorageRoots, type AppConfig } from "../../core/config.js";
import type { SqliteStore } from "../../db/sqliteStore.js";
import type { User } from "../../db/types.js";
import { sendProblem } from "../../errors/appError.js";
import type { AppEventBus } from "../../events/eventBus.js";
import type { MediaServer } from "../../media/mediaServer.js";
import type { AccountSessionManager } from "../../session/accountSessionManager.js";
import { API_CODE } from "../../shared/constants.js";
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
  archiveImportCoordinator: ArchiveImportCoordinator;
  mediaServer: MediaServer;
  eventBus: AppEventBus;
  sessionManager: AccountSessionManager;
  backupCoordinator: BackupCoordinator;
  restoreCoordinator: RestoreCoordinator;
  hasActiveUiClients?: () => boolean;
  onRestartRequested?: (exitCode: number) => void;
  toLocalAccountDto: (u: User, req?: FastifyRequest) => Record<string, unknown>;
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
  restoreCoordinator?: RestoreCoordinator,
  unlocked = true
): Record<string, unknown> {
  const parsed = Date.parse(u.created_at);
  const summary = backupService?.getAccountSummary(u.wxid);
  const bState = backupCoordinator?.getStatus(u.wxid);
  const rState = restoreCoordinator?.getStatus(u.wxid);
  const conn = sessionManager?.getCachedConnectionState(u.wxid);
  const effectiveConnState = conn?.state ?? (u.status ? "online" : "offline");
  const effectiveStatus = effectiveConnState === "online" ? 1 : 0;
  const havePwd = store.hasPassword(u.wxid);

  if (havePwd && !unlocked) {
    return {
      wxid: u.wxid,
      nickname: u.nickname,
      head: u.head ?? "",
      status: effectiveStatus,
      conn_state: effectiveConnState,
      have_pwd: true,
      locked: true,
      have_chat: summary?.have_chat ?? false,
      last_time: 0,
      last_size: 0,
      backup_sessions_count: 0,
      backup_messages_count: 0,
      backup_status: 0,
      backup_stage: "idle",
      backup_proc: 0,
      stage_fetch_proc: 0,
      stage_transfer_proc: 0,
      stage_parse_proc: 0,
      stage_sync_proc: 0,
      stage_index_proc: 0,
      backup_msg: "",
      speed_bps: 0,
      eta_ms: 0,
      restore_status: 0,
      restore_msg: "",
      restore_proc: 0,
      restore_speed: 0,
      restore_remain_ms: 0,
      create_time: Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000),
    };
  }

  return {
    wxid: u.wxid,
    nickname: u.nickname,
    alias: u.alias,
    head: u.head ?? "",
    status: effectiveStatus,
    conn_state: effectiveConnState,
    conn_reason: conn?.reason,
    have_pwd: havePwd,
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
    } else {
      void sendProblem(reply, {
        status: opts.statusCode ?? 400,
        title: "请求参数错误",
        detail: "参数错误：缺少账号标识",
        errorCode: "BAD_PARAMS",
        legacyCode: API_CODE.BAD_PARAMS,
      });
    }
    return null;
  }
  if (!auth.ensureAccess(req, reply, w)) return null;
  return w;
}

const INTERNAL_OR_SENSITIVE_OS_PREFIXES = [
  "/opt/amicite",
  "/etc",
  "/private/etc",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "/sbin",
  "/bin",
  "/usr",
  "/lib",
  "/lib64",
  "/System",
  "/Library",
  "/var/run",
  "/private/var/run",
  "/run",
  "/var/lib/docker",
];

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function matchesPrefixPath(candidate: string, prefix: string): boolean {
  const normCandidate = path.resolve(candidate);
  const normPrefix = path.resolve(prefix);
  const c = CASE_INSENSITIVE_FS ? normCandidate.toLowerCase() : normCandidate;
  const p = CASE_INSENSITIVE_FS ? normPrefix.toLowerCase() : normPrefix;
  return c === p || c.startsWith(p + path.sep);
}

async function resolveRealPathViaAncestorAsync(targetPath: string): Promise<string | null> {
  let current = path.resolve(targetPath);
  const trailingParts: string[] = [];
  while (true) {
    try {
      const realBase = await fs.promises.realpath(current);
      return trailingParts.length > 0
        ? path.join(realBase, ...trailingParts.reverse())
        : realBase;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        return null;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    trailingParts.push(path.basename(current));
    current = parent;
  }
  return null;
}

export function resolveEffectiveAllowedStorageRoots(
  cfg: AppConfig,
  extraConfiguredDirs: string[] = []
): string[] {
  const baseRoots =
    cfg.allowedStorageRoots && cfg.allowedStorageRoots.length > 0
      ? cfg.allowedStorageRoots
      : computeDefaultAllowedStorageRoots({
          dataDir: cfg.dataDir,
          localMediaDir: cfg.localMediaDir,
          mediaCacheDir: cfg.mediaCacheDir,
          hostRoots: cfg.hostRoots,
        });
  const uniq = new Set<string>();
  for (const r of [...baseRoots, ...extraConfiguredDirs]) {
    const trimmed = r.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (resolved !== "/") {
      uniq.add(resolved);
    }
  }
  return [...uniq];
}

function checkForbiddenCandidateSet(
  candidates: Iterable<string>,
  cfg: AppConfig,
  metaDbPath?: string,
  allowRoot = false
): boolean {
  const webRoot = cfg.webDir ? path.resolve(cfg.webDir) : "";
  const dataRoot = cfg.dataDir ? path.resolve(cfg.dataDir) : "";
  const resolvedMeta = metaDbPath ? path.resolve(metaDbPath) : "";

  for (const candidate of candidates) {
    if (!allowRoot && (candidate === "/" || candidate === "/private")) return true;
    if (resolvedMeta && candidate === resolvedMeta) return true;
    if (webRoot && matchesPrefixPath(candidate, webRoot)) return true;
    for (const prefix of INTERNAL_OR_SENSITIVE_OS_PREFIXES) {
      if (matchesPrefixPath(candidate, prefix)) return true;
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

/**
 * Async realpath-aware sandbox check enforcing both:
 * 1. Denylist against OS system directories (`/etc`, `/proc`, `/root`, `/var/run`, etc.) and Amicite internals;
 * 2. Positive `allowedStorageRoots` whitelist (resolved through symlinks so symlink escape is impossible).
 */
export async function isDisallowedStoragePathAsync(
  rawPath: string,
  cfg: AppConfig,
  opts?: {
    metaDbPath?: string;
    extraConfiguredDirs?: string[];
  }
): Promise<boolean> {
  const trimmed = expandUserTilde(rawPath);
  if (!trimmed || trimmed.includes("\0")) return true;

  const absCandidate = path.resolve(trimmed);
  const realCandidate = await resolveRealPathViaAncestorAsync(trimmed);
  const candidates = new Set<string>([absCandidate]);
  if (realCandidate) {
    candidates.add(realCandidate);
  }

  if (checkForbiddenCandidateSet(candidates, cfg, opts?.metaDbPath, false)) {
    return true;
  }

  const effectiveTarget = realCandidate ?? absCandidate;
  const allowedRoots = resolveEffectiveAllowedStorageRoots(cfg, opts?.extraConfiguredDirs);
  if (allowedRoots.length === 0) return true;

  for (const root of allowedRoots) {
    const realRoot = (await resolveRealPathViaAncestorAsync(root)) ?? path.resolve(root);
    if (matchesPrefixPath(effectiveTarget, realRoot) || matchesPrefixPath(absCandidate, path.resolve(root))) {
      // If a symlink inside an allowed root points outside all allowed roots, realCandidate must match realRoot!
      if (!realCandidate || matchesPrefixPath(realCandidate, realRoot)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Synchronous denylist helper retained for pure synchronous callers.
 */
export function isForbiddenSystemPath(
  rawPath: string,
  cfg: AppConfig,
  metaDbPath?: string,
  opts?: { allowRoot?: boolean }
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return true;
  return checkForbiddenCandidateSet([path.resolve(trimmed)], cfg, metaDbPath, opts?.allowRoot === true);
}
