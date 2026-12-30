import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_VERSION = "0.0.0-dev";

/**
 * Built-in Ed25519 release public key (SPKI PEM) for verifying signed OCI bundle layers
 * when `AMICITE_UPDATE_PUBLIC_KEY` or bundle signatures are present.
 */
export const DEFAULT_UPDATE_PUBLIC_KEY_PEM = "";

export interface AppConfig {
  addr: string;
  host: string;
  port: number;
  webDir: string;
  dataDir: string;
  version: string;
  /** 可选直连协议容器地址（单体内嵌适配） */
  protocolUrl?: string;
  /** 单容器（all-in-one）模式：protocol 与 app 同容器，启用看门狗与子进程重启 */
  allInOne?: boolean;
  /** 单容器模式下请求 s6 重启 protocol 的控制文件路径 */
  protocolRestartRequestFile?: string;
  /** 可选本地媒体根目录（只读直出） */
  localMediaDir?: string;
  /** 本地有界媒体缓存目录 */
  mediaCacheDir?: string;
  /** 本地有界媒体缓存上限（MB） */
  mediaCacheMaxMb?: number;
  /** 可选额外展示在目录选择器中的宿主机挂载根目录列表 */
  hostRoots?: string[];
  /** 允许目录浏览、存储迁移和微备份扫描访问的沙箱白名单根目录 */
  allowedStorageRoots?: string[];
  /** 可选独立系统级管理员口令（未设置时要求已解锁全部受保护账号） */
  adminPassword?: string;
  /** 自动读取到的本地设备名称（如 MacBook Air） */
  deviceName?: string;
  /** 协议网关探活/登录前预检超时（ms），慢 NAS 上 /api/wx/list 正常就要 3-6s，默认 15s */
  protocolProbeTimeoutMs?: number;
  /** 协议网关登录接口超时（ms），默认 60s */
  protocolLoginTimeoutMs?: number;
  /** 扫码已确认后协议端回 cancelled 时等待账号同步认领的宽限（ms），默认 180s */
  qrCancelledGraceMs?: number;
  /** 看门狗连续探活失败多少次才重启 protocol，默认 5 */
  watchdogFailureThreshold?: number;
  /** 本地协议授权与极速回环监听地址（默认 127.0.0.1:20386，设 off 关闭） */
  wxSvcLoopbackAddr?: string;
  /** 协议网关运行工作目录（用于按需同步 svc.txt） */
  wxProtocolVarDir?: string;
  /** 可选协议网关上游服务源列表（配置后自动启用 svc.txt 本地回环加速） */
  wxSvcUpstreamOrigins?: string[];
}

export interface UpdateRuntimeEnv {
  dataDir: string;
  image: string;
  imageMirror: string;
  registryMirrorsRaw: string;
  registryInsecure: boolean;
  registryUsername: string;
  registryPassword: string;
  watchtowerUrl: string;
  watchtowerToken: string;
  containerName: string;
  protocolContainerName: string;
  updateActive: boolean;
  updateDigest: string;
  vcsRef: string;
  buildDate: string;
  updatePublicKeyPem: string;
  requireBundleSignature: boolean;
  allowBundleUpdate: boolean;
}

function defaultDataDir(): string {
  try {
    if (fs.statSync("/data").isDirectory()) {
      return "/data";
    }
  } catch {
    // ignore
  }
  return "./data";
}

export function detectDefaultLocalMediaDir(
  candidates = [
    "/protocol-shares",
    path.resolve("protocol-bridge/data/shares"),
    path.resolve("../protocol-bridge/data/shares"),
  ]
): string {
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // ignore missing path
    }
  }
  return "";
}

export function defaultProtocolCandidates(inDocker = fs.existsSync("/.dockerenv")): string[] {
  return inDocker
    ? [
        "http://127.0.0.1:20367",
        "http://127.0.0.1:20365",
        "http://protocol:20367",
        "http://protocol:20365",
        "http://amicite-protocol:20367",
        "http://amicite-protocol:20365",
        "http://host.docker.internal:20390",
        "http://127.0.0.1:20390",
      ]
    : [
        "http://127.0.0.1:20367",
        "http://localhost:20367",
        "http://127.0.0.1:20365",
        "http://localhost:20365",
        "http://127.0.0.1:20390",
        "http://localhost:20390",
      ];
}

export async function probeAutoProtocolUrl(
  candidates: string[] = defaultProtocolCandidates(),
  timeoutMs = 700
): Promise<string> {
  const results = await Promise.all(
    candidates.map(async (baseUrl) => {
      try {
        const res = await fetch(`${baseUrl}/api/wx/list`, {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return "";
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (data && (Array.isArray(data.users) || typeof data.code === "number")) {
          return baseUrl;
        }
      } catch {
        // unreachable candidate
      }
      return "";
    })
  );
  return results.find((hit) => hit.length > 0) ?? "";
}

function envOr(key: string, fallback: string, env: NodeJS.ProcessEnv = process.env): string {
  const v = env[key];
  return v && v.length > 0 ? v : fallback;
}

/** 读取正数环境变量（超时/阈值类），非法或非正数时回退默认值。 */
export function envPositiveNumber(
  key: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
  bounds?: { min: number; max: number }
): number {
  const raw = Number(env[key]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  // 防误配（如按秒填 15 变成 15ms）把探活打成必超时、看门狗反复误杀
  if (bounds) return Math.min(bounds.max, Math.max(bounds.min, raw));
  return raw;
}

function readPackageVersion(): string {
  try {
    const candidates = [
      path.resolve(import.meta.dirname ?? ".", "..", "..", "package.json"),
      path.resolve(import.meta.dirname ?? ".", "..", "package.json"),
    ];
    for (const pkgPath of candidates) {
      if (!fs.existsSync(pkgPath)) continue;
      const raw = fs.readFileSync(pkgPath, "utf8");
      const parsed = JSON.parse(raw) as { name?: string; version?: string };
      if (parsed.version && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // ignore missing package.json
  }
  return DEFAULT_VERSION;
}

function readGitRef(args: string[]): string {
  try {
    const repoDir = path.resolve(import.meta.dirname ?? ".", "..", "..");
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export function resolveAppVersion(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.WX_VERSION?.trim() || env.AMICITE_VERSION?.trim();
  if (explicit) return explicit;

  const exactTag = readGitRef([
    "describe",
    "--tags",
    "--exact-match",
    "--match",
    "v[0-9]*",
    "HEAD",
  ]);
  if (exactTag) {
    return exactTag.replace(/^v/i, "");
  }

  return readPackageVersion();
}

export function parseListenAddr(addr: string): { host: string; port: number } {
  const trimmed = addr.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx === -1) {
    const port = Number(trimmed);
    return { host: "0.0.0.0", port: Number.isFinite(port) && port > 0 ? port : 20365 };
  }
  const hostPart = trimmed.slice(0, idx);
  const portPart = Number(trimmed.slice(idx + 1));
  return {
    host: hostPart || "0.0.0.0",
    port: Number.isFinite(portPart) && portPart > 0 ? portPart : 20365,
  };
}

const CONTAINER_OR_GENERIC_HOST_RE = /^(?:localhost|bogon|127\.0\.0\.1|[0-9a-f]{12,64}|(?:\d{1,3}\.){3}\d{1,3})$/i;

function sanitizeDetectedHost(raw: string): string {
  const cleaned = raw.trim().replace(/\.local$/i, "");
  if (!cleaned || CONTAINER_OR_GENERIC_HOST_RE.test(cleaned)) {
    return "";
  }
  return cleaned.slice(0, 64);
}

function readLinuxPrettyHostname(): string {
  try {
    const content = fs.readFileSync("/etc/machine-info", "utf8");
    const m = /^PRETTY_HOSTNAME=(.+)$/m.exec(content);
    if (m?.[1]) {
      const val = m[1].trim().replace(/^["']|["']$/g, "");
      if (val) return val.slice(0, 64);
    }
  } catch {
    // ignore missing /etc/machine-info
  }
  return "";
}

export function detectLocalDeviceName(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (
    env.WX_DEVICE_NAME ||
    env.DEVICE_NAME ||
    env.HOST_DEVICE_NAME ||
    env.COMPUTERNAME ||
    ""
  ).trim();
  if (fromEnv) return fromEnv.slice(0, 64);

  if (process.platform === "linux") {
    const pretty = readLinuxPrettyHostname();
    if (pretty) return pretty;
    const host = sanitizeDetectedHost(os.hostname());
    if (host) return host;
  }

  return "Amicite NAS";
}

export interface ResolvedDeviceNameInfo {
  device_name: string;
  local_device_name: string;
  custom_device_name: string;
  source: "local" | "custom" | "unset";
}

export function resolveDeviceNameInfo(
  cfg: Pick<AppConfig, "deviceName">,
  getCustomName: () => string
): ResolvedDeviceNameInfo {
  const localName = (cfg.deviceName || "").trim() || detectLocalDeviceName();
  const customName = getCustomName().trim();
  const effective = localName || customName;
  const source: ResolvedDeviceNameInfo["source"] = localName
    ? "local"
    : customName
    ? "custom"
    : "unset";
  return {
    device_name: effective,
    local_device_name: localName,
    custom_device_name: customName,
    source,
  };
}

export function parsePathList(raw: string): string[] {
  if (!raw.trim()) return [];
  const uniq = new Set<string>();
  for (const part of raw.split(/[,:;]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (resolved !== "/") {
      uniq.add(resolved);
    }
  }
  return [...uniq];
}

export function computeDefaultAllowedStorageRoots(params: {
  dataDir: string;
  localMediaDir?: string;
  mediaCacheDir?: string;
  hostRoots?: string[];
  explicitAllowedRoots?: string[];
}): string[] {
  if (params.explicitAllowedRoots && params.explicitAllowedRoots.length > 0) {
    const explicit = new Set<string>(params.explicitAllowedRoots.map((p) => path.resolve(p)));
    explicit.add(path.resolve(params.dataDir));
    if (params.localMediaDir?.trim()) explicit.add(path.resolve(params.localMediaDir));
    if (params.mediaCacheDir?.trim()) explicit.add(path.resolve(params.mediaCacheDir));
    for (const r of params.hostRoots ?? []) {
      if (r.trim()) explicit.add(path.resolve(r));
    }
    explicit.delete("/");
    return [...explicit];
  }

  const roots = new Set<string>();
  const addIfSafe = (candidate: string | undefined) => {
    const trimmed = (candidate ?? "").trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (resolved && resolved !== "/") {
      roots.add(resolved);
    }
  };

  addIfSafe(params.dataDir);
  addIfSafe(params.localMediaDir);
  addIfSafe(params.mediaCacheDir);
  for (const r of params.hostRoots ?? []) {
    addIfSafe(r);
  }
  for (const wellKnown of [
    os.homedir(),
    os.tmpdir(),
    "/Volumes",
    "/mnt",
    "/media",
    "/vol1",
    "/vol2",
    "/vol3",
    "/vol4",
    "/volume1",
    "/volume2",
    "/share",
    "/host",
    "/protocol-shares",
    "/data",
  ]) {
    addIfSafe(wellKnown);
  }
  return [...roots];
}

/** Centralized accessors for dynamic runtime environment variables (zero scattered `process.env`). */
export function readCookieSecretEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.WX_COOKIE_SECRET?.trim() || "";
}

export function readAdminPasswordEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.WX_ADMIN_PASSWORD?.trim() || "";
}

export function readAllowedStorageRootsEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return parsePathList(env.WX_ALLOWED_STORAGE_ROOTS || "");
}

export function readFfmpegBinaryPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.WX_FFMPEG_PATH?.trim() || "ffmpeg";
}

export function isAutoProtocolDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WX_DISABLE_AUTO_PROTOCOL === "1";
}

export function isQrPrewarmDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WX_DISABLE_QR_PREWARM === "1";
}

export function readUpdateRuntimeEnv(env: NodeJS.ProcessEnv = process.env): UpdateRuntimeEnv {
  return {
    dataDir: env.WX_DATA?.trim() || "/data",
    image: env.AMICITE_IMAGE?.trim() || "",
    imageMirror: (env.AMICITE_IMAGE_MIRROR || env.IMAGE_MIRROR || "").trim(),
    registryMirrorsRaw: env.AMICITE_REGISTRY_MIRRORS?.trim() || "",
    registryInsecure: env.AMICITE_REGISTRY_INSECURE === "true",
    registryUsername: env.AMICITE_REGISTRY_USERNAME?.trim() || "",
    registryPassword: env.AMICITE_REGISTRY_PASSWORD?.trim() || "",
    watchtowerUrl: env.WATCHTOWER_URL?.trim() || "",
    watchtowerToken: env.WATCHTOWER_TOKEN?.trim() || "",
    containerName: env.AMICITE_CONTAINER_NAME?.trim() || "amicite-app",
    protocolContainerName: env.AMICITE_PROTOCOL_CONTAINER_NAME?.trim() || "amicite-protocol",
    updateActive: env.AMICITE_UPDATE_ACTIVE === "1",
    updateDigest: env.AMICITE_UPDATE_DIGEST?.trim() || "",
    vcsRef: env.AMICITE_VCS_REF?.trim() || "dev",
    buildDate: env.AMICITE_BUILD_DATE?.trim() || "",
    updatePublicKeyPem:
      (env.AMICITE_UPDATE_PUBLIC_KEY?.trim() || DEFAULT_UPDATE_PUBLIC_KEY_PEM).replace(/\\n/g, "\n"),
    requireBundleSignature: env.AMICITE_REQUIRE_BUNDLE_SIGNATURE === "true",
    allowBundleUpdate: env.AMICITE_ALLOW_BUNDLE_UPDATE === "true",
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const addr = envOr("WX_ADDR", ":20365", env);
  const { host, port } = parseListenAddr(addr);

  const dataDir = path.resolve(envOr("WX_DATA", defaultDataDir(), env));
  const cacheMbRaw = Number(envOr("WX_MEDIA_CACHE_MB", "2048", env));
  const hostRoots = parsePathList(envOr("WX_HOST_ROOTS", "", env));
  const localMediaDir = envOr("WX_LOCAL_MEDIA_DIR", "", env) || detectDefaultLocalMediaDir();
  const mediaCacheDir = envOr("WX_MEDIA_CACHE_DIR", path.join(dataDir, "media_cache"), env);
  const explicitAllowedRoots = parsePathList(envOr("WX_ALLOWED_STORAGE_ROOTS", "", env));
  const allowedStorageRoots = computeDefaultAllowedStorageRoots({
    dataDir,
    localMediaDir,
    mediaCacheDir,
    hostRoots,
    ...(explicitAllowedRoots.length > 0 ? { explicitAllowedRoots } : {}),
  });
  const adminPassword = readAdminPasswordEnv(env);

  return {
    addr,
    host,
    port,
    webDir: path.resolve(envOr("WX_WEB", "web", env)),
    dataDir,
    version: resolveAppVersion(env),
    protocolUrl:
      envOr("WX_PROTOCOL_URL", "", env) ||
      envOr("PROTOCOL_URL", "", env) ||
      (env.AMICITE_ALLINONE === "1" ? "http://127.0.0.1:20365" : ""),
    allInOne: env.AMICITE_ALLINONE === "1",
    protocolRestartRequestFile:
      env.AMICITE_PROTOCOL_RESTART_FILE?.trim() || "/run/amicite/protocol-restart.request",
    localMediaDir,
    mediaCacheDir,
    mediaCacheMaxMb: Number.isFinite(cacheMbRaw) && cacheMbRaw >= 0 ? cacheMbRaw : 2048,
    ...(hostRoots.length > 0 ? { hostRoots } : {}),
    allowedStorageRoots,
    ...(adminPassword ? { adminPassword } : {}),
    deviceName: detectLocalDeviceName(env),
    protocolProbeTimeoutMs: envPositiveNumber("WX_PROTOCOL_PROBE_TIMEOUT_MS", 15_000, env, {
      min: 1_000,
      max: 120_000,
    }),
    protocolLoginTimeoutMs: envPositiveNumber("WX_PROTOCOL_LOGIN_TIMEOUT_MS", 60_000, env, {
      min: 5_000,
      max: 300_000,
    }),
    qrCancelledGraceMs: envPositiveNumber("WX_QR_CANCELLED_GRACE_MS", 180_000, env, {
      min: 1_000,
      max: 300_000,
    }),
    watchdogFailureThreshold: Math.max(
      1,
      Math.round(envPositiveNumber("WX_WATCHDOG_FAILURE_THRESHOLD", 5, env))
    ),
    wxSvcLoopbackAddr: envOr("WX_SVC_LOOPBACK_ADDR", "127.0.0.1:20386", env),
    wxProtocolVarDir: envOr("WX_PROTOCOL_VAR_DIR", "/var/apps/WxBackup/var", env),
    wxSvcUpstreamOrigins: (env.WX_SVC_UPSTREAM_URLS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
