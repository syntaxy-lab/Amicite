import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_VERSION = "0.0.0-dev";

export interface AppConfig {
  addr: string;
  host: string;
  port: number;
  webDir: string;
  dataDir: string;
  version: string;
  /** 可选直连协议容器地址（单体内嵌适配，优先于 bridgeUrl） */
  protocolUrl?: string;
  /** 可选外部本地传输驱动桥接地址（兼容 WX_BRIDGE_URL） */
  bridgeUrl?: string;
  /** 可选本地媒体根目录（只读直出） */
  localMediaDir?: string;
  /** 本地有界媒体缓存目录 */
  mediaCacheDir?: string;
  /** 本地有界媒体缓存上限（MB） */
  mediaCacheMaxMb?: number;
  /** 可选额外展示在目录选择器中的宿主机挂载根目录列表 */
  hostRoots?: string[];
  /** 自动读取到的本地设备名称（如 MacBook Air） */
  deviceName?: string;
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
        "http://protocol:20365",
        "http://amicite-protocol:20365",
        "http://host.docker.internal:20390",
        "http://127.0.0.1:20390",
      ]
    : ["http://127.0.0.1:20390", "http://localhost:20390"];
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

function envOr(key: string, fallback: string): string {
  const v = process.env[key];
  return v && v.length > 0 ? v : fallback;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(import.meta.dirname ?? ".", "..", "package.json");
    const raw = fs.readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    if (parsed.version && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // ignore missing package.json
  }
  return DEFAULT_VERSION;
}

function readGitRef(args: string[]): string {
  try {
    const repoDir = path.resolve(import.meta.dirname ?? ".", "..");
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

function readDarwinComputerName(): string {
  for (const key of ["ComputerName", "LocalHostName"]) {
    try {
      const out = execFileSync("scutil", ["--get", key], {
        encoding: "utf8",
        timeout: 500,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (out) return out.slice(0, 64);
    } catch {
      // ignore if scutil unavailable
    }
  }
  return "";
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

export function detectLocalDeviceName(): string {
  const fromEnv = (
    process.env.WX_DEVICE_NAME ||
    process.env.DEVICE_NAME ||
    process.env.HOST_DEVICE_NAME ||
    process.env.COMPUTERNAME ||
    ""
  ).trim();
  if (fromEnv) return fromEnv.slice(0, 64);

  if (process.platform === "darwin") {
    const macName = readDarwinComputerName();
    if (macName) return macName;
  } else if (process.platform === "linux") {
    const pretty = readLinuxPrettyHostname();
    if (pretty) return pretty;
  }

  return sanitizeDetectedHost(os.hostname());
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

function parseHostRoots(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw
    .split(/[,:;]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s));
}

export function loadConfig(): AppConfig {
  const addr = envOr("WX_ADDR", ":20365");
  const { host, port } = parseListenAddr(addr);

  const dataDir = path.resolve(envOr("WX_DATA", defaultDataDir()));
  const cacheMbRaw = Number(envOr("WX_MEDIA_CACHE_MB", "2048"));
  const hostRoots = parseHostRoots(envOr("WX_HOST_ROOTS", ""));

  return {
    addr,
    host,
    port,
    webDir: path.resolve(envOr("WX_WEB", "web")),
    dataDir,
    version: resolveAppVersion(),
    protocolUrl: envOr("WX_PROTOCOL_URL", "") || envOr("PROTOCOL_URL", ""),
    bridgeUrl: envOr("WX_BRIDGE_URL", ""),
    localMediaDir: envOr("WX_LOCAL_MEDIA_DIR", "") || detectDefaultLocalMediaDir(),
    mediaCacheDir: envOr("WX_MEDIA_CACHE_DIR", path.join(dataDir, "media_cache")),
    mediaCacheMaxMb: Number.isFinite(cacheMbRaw) && cacheMbRaw >= 0 ? cacheMbRaw : 2048,
    ...(hostRoots.length > 0 ? { hostRoots } : {}),
    deviceName: detectLocalDeviceName(),
  };
}
