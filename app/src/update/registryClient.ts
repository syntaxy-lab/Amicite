import { readUpdateRuntimeEnv } from "../core/config.js";
import {
  DEFAULT_GHCR_MIRRORS,
  DEFAULT_IMAGE_REF,
  DOCKER_CLIENT_USER_AGENT,
  type ParsedImageRef,
  type RegistryCredentials,
} from "./types.js";

const DISABLE_MIRROR_VALUES = new Set(["none", "off", "false", "0"]);

export function normalizeMirrorHost(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.split("/")[0]?.trim() || "";
}

export function resolveCandidateRegistries(
  parsed: ParsedImageRef,
  auth: RegistryCredentials | null = null,
  preferredRegistry?: string
): string[] {
  const env = readUpdateRuntimeEnv();
  const hasExplicitAuth = Boolean(
    (auth?.username && auth?.password) ||
      (env.registryUsername && env.registryPassword)
  );
  if (hasExplicitAuth) {
    return [parsed.registry];
  }

  const rawMirrors = env.registryMirrorsRaw;
  if (rawMirrors && DISABLE_MIRROR_VALUES.has(rawMirrors.toLowerCase())) {
    return [parsed.registry];
  }

  const configuredMirrors = rawMirrors
    ? rawMirrors
        .split(",")
        .map(normalizeMirrorHost)
        .filter(Boolean)
    : [...DEFAULT_GHCR_MIRRORS];

  const preferredEnvMirror = normalizeMirrorHost(env.imageMirror);
  if (preferredEnvMirror && !configuredMirrors.includes(preferredEnvMirror)) {
    configuredMirrors.unshift(preferredEnvMirror);
  }

  const knownGhcrGroup = new Set<string>([
    "ghcr.io",
    ...DEFAULT_GHCR_MIRRORS,
    ...configuredMirrors,
  ]);
  if (!knownGhcrGroup.has(parsed.registry)) {
    return [parsed.registry];
  }

  const ordered: string[] = [];
  const pushUnique = (host: string | undefined) => {
    const normalized = host ? normalizeMirrorHost(host) : "";
    if (normalized && !ordered.includes(normalized)) {
      ordered.push(normalized);
    }
  };

  if (preferredRegistry && knownGhcrGroup.has(normalizeMirrorHost(preferredRegistry))) {
    pushUnique(preferredRegistry);
  }
  if (preferredEnvMirror) {
    pushUnique(preferredEnvMirror);
  }
  pushUnique(parsed.registry);
  for (const m of configuredMirrors) {
    pushUnique(m);
  }
  if (parsed.registry !== "ghcr.io") {
    pushUnique("ghcr.io");
  }
  return ordered;
}

/**
 * Only allow plaintext `http://` registry transport when explicitly opted in via
 * `AMICITE_REGISTRY_INSECURE=true`. Never auto-downgrade private IPs or `.local` mDNS
 * hosts to plaintext HTTP (prevents LAN ARP/mDNS MITM bundle RCE).
 */
export function isInsecureRegistryHost(_registry?: string): boolean {
  return readUpdateRuntimeEnv().registryInsecure;
}

export function withRegistryHost(parsed: ParsedImageRef, registry: string): ParsedImageRef {
  const host = normalizeMirrorHost(registry) || parsed.registry;
  return {
    ...parsed,
    registry: host,
    scheme: isInsecureRegistryHost(host) ? "http" : "https",
  };
}

export function parseImageRef(rawRef: string): ParsedImageRef {
  const trimmed = rawRef.trim() || DEFAULT_IMAGE_REF;
  const withoutDigest = trimmed.split("@")[0] ?? trimmed;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  const hasTag = lastColon > lastSlash;
  const namePart = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest;
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) || "latest" : "latest";

  const firstSlash = namePart.indexOf("/");
  const firstSegment = firstSlash > 0 ? namePart.slice(0, firstSlash) : "";
  const isRegistry =
    firstSegment.includes(".") ||
    firstSegment.includes(":") ||
    firstSegment === "localhost";

  const registry = isRegistry ? firstSegment : "registry-1.docker.io";
  const repository = isRegistry
    ? namePart.slice(firstSlash + 1)
    : namePart.includes("/")
      ? namePart
      : `library/${namePart}`;

  return {
    raw: trimmed,
    registry,
    repository,
    tag,
    scheme: isInsecureRegistryHost(registry) ? "http" : "https",
  };
}

function parseBearerChallenge(header: string): Record<string, string> | null {
  const bearerIdx = header.search(/\bBearer\s+/i);
  if (bearerIdx < 0) return null;
  const afterBearer = header.slice(bearerIdx).replace(/^Bearer\s+/i, "");
  const nextSchemeIdx = afterBearer.search(/,\s*(?:Basic|Digest)\s+/i);
  const bearerPart = nextSchemeIdx >= 0 ? afterBearer.slice(0, nextSchemeIdx) : afterBearer;

  const out: Record<string, string> = {};
  const re = /(\w+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(bearerPart)) !== null) {
    if (match[1] && match[2] !== undefined && !(match[1] in out)) {
      out[match[1]] = match[2];
    }
  }
  return out.realm ? out : null;
}

export async function fetchRegistryToken(
  wwwAuth: string,
  baseOrigin: string,
  auth: RegistryCredentials | null
): Promise<string> {
  const params = parseBearerChallenge(wwwAuth);
  if (!params?.realm) return "";
  let tokenUrl: URL;
  let originUrl: URL;
  try {
    originUrl = new URL(baseOrigin);
    tokenUrl = new URL(params.realm, baseOrigin);
  } catch {
    return "";
  }
  if (tokenUrl.protocol !== "http:" && tokenUrl.protocol !== "https:") {
    return "";
  }
  if (originUrl.protocol === "https:" && tokenUrl.protocol !== "https:") {
    return "";
  }
  if (params.service) tokenUrl.searchParams.set("service", params.service);
  if (params.scope) tokenUrl.searchParams.set("scope", params.scope);

  const headers: Record<string, string> = {
    "User-Agent": DOCKER_CLIENT_USER_AGENT,
  };
  const env = readUpdateRuntimeEnv();
  const user = auth?.username || env.registryUsername;
  const pass = auth?.password || env.registryPassword;
  if (user && pass) {
    headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  }

  const res = await fetch(tokenUrl, {
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return "";
  const data = (await res.json().catch(() => null)) as {
    token?: string;
    access_token?: string;
  } | null;
  return data?.token || data?.access_token || "";
}

export class RegistryAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryAuthError";
  }
}

export async function fetchRegistryWithAuth(
  url: string,
  accept: string,
  auth: RegistryCredentials | null,
  timeoutMs = 10_000,
  externalSignal?: AbortSignal
): Promise<Response> {
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    headers: {
      Accept: accept,
      "User-Agent": DOCKER_CLIENT_USER_AGENT,
    },
    signal,
  });
  if (res.status !== 401) return res;

  const wwwAuth = res.headers.get("www-authenticate") || "";
  const token = await fetchRegistryToken(wwwAuth, new URL(url).origin, auth);
  if (token) {
    return fetch(url, {
      headers: {
        Accept: accept,
        "User-Agent": DOCKER_CLIENT_USER_AGENT,
        Authorization: `Bearer ${token}`,
      },
      signal: externalSignal
        ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
  }

  const env = readUpdateRuntimeEnv();
  const user = auth?.username || env.registryUsername;
  const pass = auth?.password || env.registryPassword;
  if (user && pass) {
    return fetch(url, {
      headers: {
        Accept: accept,
        "User-Agent": DOCKER_CLIENT_USER_AGENT,
        Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`,
      },
      signal: externalSignal
        ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
  }

  return res;
}

async function parseRegistryJson<T>(res: Response, label: string): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    const preview = text.trim().slice(0, 80);
    throw new Error(`${label}返回了非 JSON 响应${preview ? `: ${preview}` : ""}`);
  }
}

export interface RemoteRegistryInfo {
  version: string;
  digest: string;
  targetManifestDigest: string;
  bundleSignature?: string;
  platformDigests: string[];
  vcsRef: string;
  buildDate: string;
  layers: Array<{ digest: string; size?: number }>;
  resolvedRegistry: string;
  latencyMs?: number;
}

export interface RegistryProbeRanking {
  orderedRegistries: string[];
  fastestRegistry?: string;
  fastestLatencyMs?: number;
  latenciesMs: Record<string, number>;
}

async function fetchRemoteRegistryInfoSingle(
  parsed: ParsedImageRef,
  auth: RegistryCredentials | null,
  timeoutMs: number
): Promise<RemoteRegistryInfo> {
  const accept = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");

  const manifestUrl = `${parsed.scheme}://${parsed.registry}/v2/${parsed.repository}/manifests/${encodeURIComponent(parsed.tag)}`;
  const res = await fetchRegistryWithAuth(manifestUrl, accept, auth, timeoutMs);
  if (res.status === 401 || res.status === 403) {
    throw new RegistryAuthError("镜像仓库需要登录认证（私有仓库）");
  }
  if (!res.ok) {
    throw new Error(`镜像仓库返回 HTTP ${res.status}`);
  }

  const topDigest = res.headers.get("docker-content-digest") || "";
  const body = await parseRegistryJson<{
    annotations?: Record<string, string>;
    manifests?: Array<{
      digest?: string;
      annotations?: Record<string, string>;
      platform?: { architecture?: string; os?: string };
    }>;
    config?: { digest?: string };
    layers?: Array<{ digest?: string; size?: number }>;
  }>(res, "镜像清单");

  const platformDigests: string[] = [];
  if (topDigest) platformDigests.push(topDigest);

  let bundleSignature = body?.annotations?.["org.amicite.bundle.signature"] || "";
  let targetManifestDigest = topDigest;
  if (Array.isArray(body?.manifests) && body.manifests.length > 0) {
    const arch = process.arch === "arm64" ? "arm64" : "amd64";
    const matched =
      body.manifests.find(
        (m) => m.platform?.os === "linux" && m.platform?.architecture === arch
      ) ??
      body.manifests.find(
        (m) => m.platform?.os === "linux" && m.platform?.architecture === "amd64"
      ) ??
      body.manifests[0];
    if (matched?.digest) {
      targetManifestDigest = matched.digest;
      platformDigests.push(matched.digest);
    }
    if (!bundleSignature && matched?.annotations?.["org.amicite.bundle.signature"]) {
      bundleSignature = matched.annotations["org.amicite.bundle.signature"];
    }
  }

  let configDigest = body?.config?.digest || "";
  let layers: Array<{ digest: string; size?: number }> = Array.isArray(body?.layers)
    ? body.layers.filter(
        (l): l is { digest: string; size?: number } => typeof l.digest === "string"
      )
    : [];

  if (!configDigest && targetManifestDigest && targetManifestDigest !== topDigest) {
    const subUrl = `${parsed.scheme}://${parsed.registry}/v2/${parsed.repository}/manifests/${encodeURIComponent(targetManifestDigest)}`;
    const subRes = await fetchRegistryWithAuth(subUrl, accept, auth, timeoutMs);
    if (subRes.ok) {
      const subBody = await parseRegistryJson<{
        annotations?: Record<string, string>;
        config?: { digest?: string };
        layers?: Array<{ digest?: string; size?: number }>;
      }>(subRes, "平台清单").catch(() => null);
      configDigest = subBody?.config?.digest || "";
      if (!bundleSignature && subBody?.annotations?.["org.amicite.bundle.signature"]) {
        bundleSignature = subBody.annotations["org.amicite.bundle.signature"];
      }
      if (Array.isArray(subBody?.layers)) {
        layers = subBody.layers.filter(
          (l): l is { digest: string; size?: number } => typeof l.digest === "string"
        );
      }
    }
  }

  let version = "";
  let vcsRef = "";
  let buildDate = "";
  if (configDigest) {
    const blobUrl = `${parsed.scheme}://${parsed.registry}/v2/${parsed.repository}/blobs/${encodeURIComponent(configDigest)}`;
    const blobRes = await fetchRegistryWithAuth(
      blobUrl,
      "application/vnd.oci.image.config.v1+json, application/json",
      auth,
      timeoutMs
    );
    if (blobRes.ok) {
      const cfgJson = await parseRegistryJson<{
        created?: string;
        config?: { Labels?: Record<string, string>; Env?: string[] };
      }>(blobRes, "镜像配置");
      const labels = cfgJson?.config?.Labels ?? {};
      vcsRef = labels["org.opencontainers.image.revision"] || "";
      buildDate =
        labels["org.opencontainers.image.created"] || cfgJson?.created || "";
      version = labels["org.opencontainers.image.version"] || "";
      if (!bundleSignature && labels["org.amicite.bundle.signature"]) {
        bundleSignature = labels["org.amicite.bundle.signature"];
      }
      if (!version && Array.isArray(cfgJson?.config?.Env)) {
        const verEnv = cfgJson.config.Env.find(
          (e) => e.startsWith("AMICITE_VERSION=") || e.startsWith("WX_VERSION=")
        );
        if (verEnv) {
          version = verEnv.slice(verEnv.indexOf("=") + 1).trim();
        }
      }
    }
  }

  return {
    version,
    digest: topDigest || targetManifestDigest,
    targetManifestDigest: targetManifestDigest || topDigest,
    ...(bundleSignature ? { bundleSignature } : {}),
    platformDigests,
    vcsRef,
    buildDate,
    layers,
    resolvedRegistry: parsed.registry,
  };
}

export async function probeAndRankRegistries(
  parsed: ParsedImageRef,
  candidates: string[],
  auth: RegistryCredentials | null,
  options?: {
    timeoutMs?: number;
    settleWindowMs?: number;
    signal?: AbortSignal;
  }
): Promise<RegistryProbeRanking> {
  const uniqueCandidates = Array.from(new Set(candidates.map((c) => c.trim()).filter(Boolean)));
  if (uniqueCandidates.length === 0) {
    return { orderedRegistries: [], latenciesMs: {} };
  }
  if (options?.signal?.aborted) {
    throw new DOMException("已取消测速", "AbortError");
  }

  const accept = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");

  const timeoutMs = options?.timeoutMs ?? 4_500;
  const settleWindowMs = Math.max(0, options?.settleWindowMs ?? 1_200);
  const probeController = new AbortController();
  const effectiveSignal = options?.signal
    ? AbortSignal.any([options.signal, probeController.signal])
    : probeController.signal;

  const latenciesMs: Record<string, number> = {};
  const fullSucceeded: Array<{ registry: string; elapsedMs: number }> = [];
  const manifestOnly: Array<{ registry: string; elapsedMs: number }> = [];
  let finishedCount = 0;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let resolved = false;

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (options?.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    };
    const finish = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      probeController.abort();
      resolve();
    };
    const onExternalAbort = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      probeController.abort();
      reject(new DOMException("已取消测速", "AbortError"));
    };
    if (options?.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    for (const registry of uniqueCandidates) {
      const target = withRegistryHost(parsed, registry);
      const manifestUrl = `${target.scheme}://${target.registry}/v2/${target.repository}/manifests/${encodeURIComponent(target.tag)}`;
      const startedAt = Date.now();
      void (async () => {
        const res = await fetchRegistryWithAuth(
          manifestUrl,
          accept,
          auth,
          timeoutMs,
          effectiveSignal
        );
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const ct = res.headers.get("content-type") || "";
        const text = await res.text();
        if (ct.includes("text/html") || text.trimStart().startsWith("<")) {
          throw new Error("non-JSON mirror response");
        }
        const manifestJson = JSON.parse(text) as {
          manifests?: Array<{ digest?: string; platform?: { architecture?: string; os?: string } }>;
          config?: { digest?: string };
        };
        let configDigest = manifestJson.config?.digest || "";
        if (!configDigest && Array.isArray(manifestJson.manifests) && manifestJson.manifests.length > 0) {
          const arch = process.arch === "arm64" ? "arm64" : "amd64";
          const matched =
            manifestJson.manifests.find(
              (m) => m.platform?.os === "linux" && m.platform?.architecture === arch
            ) ??
            manifestJson.manifests.find(
              (m) => m.platform?.os === "linux" && m.platform?.architecture === "amd64"
            ) ??
            manifestJson.manifests[0];
          if (matched?.digest) {
            const subUrl = `${target.scheme}://${target.registry}/v2/${target.repository}/manifests/${encodeURIComponent(matched.digest)}`;
            const subRes = await fetchRegistryWithAuth(
              subUrl,
              accept,
              auth,
              timeoutMs,
              effectiveSignal
            );
            if (!subRes.ok) {
              throw new Error(`sub-manifest HTTP ${subRes.status}`);
            }
            const subCt = subRes.headers.get("content-type") || "";
            const subText = await subRes.text();
            if (subCt.includes("text/html") || subText.trimStart().startsWith("<")) {
              throw new Error("non-JSON sub-manifest response");
            }
            const subJson = JSON.parse(subText) as { config?: { digest?: string } };
            configDigest = subJson.config?.digest || "";
          }
        }
        let blobVerified = !configDigest;
        if (configDigest) {
          try {
            const blobUrl = `${target.scheme}://${target.registry}/v2/${target.repository}/blobs/${encodeURIComponent(configDigest)}`;
            const blobRes = await fetchRegistryWithAuth(
              blobUrl,
              "application/vnd.oci.image.config.v1+json, application/json",
              auth,
              timeoutMs,
              effectiveSignal
            );
            if (blobRes.ok) {
              const blobCt = blobRes.headers.get("content-type") || "";
              const blobText = await blobRes.text();
              if (!blobCt.includes("text/html") && !blobText.trimStart().startsWith("<")) {
                JSON.parse(blobText);
                blobVerified = true;
              }
            }
          } catch {
            blobVerified = false;
          }
        }
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        if (!resolved) {
          if (blobVerified) {
            latenciesMs[registry] = elapsedMs;
            fullSucceeded.push({ registry, elapsedMs });
            if (fullSucceeded.length === 1 && uniqueCandidates.length > 1) {
              if (settleWindowMs === 0) {
                finish();
                return;
              }
              settleTimer = setTimeout(finish, settleWindowMs);
            }
          } else {
            manifestOnly.push({ registry, elapsedMs });
          }
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          finishedCount += 1;
          if (finishedCount >= uniqueCandidates.length) {
            finish();
          }
        });
    }
  });

  fullSucceeded.sort((a, b) => a.elapsedMs - b.elapsedMs);
  manifestOnly.sort((a, b) => a.elapsedMs - b.elapsedMs);
  const orderedSucceeded = [
    ...fullSucceeded.map((s) => s.registry),
    ...manifestOnly.map((s) => s.registry),
  ];
  const succeededSet = new Set(orderedSucceeded);
  const remaining = uniqueCandidates.filter((r) => !succeededSet.has(r));
  const best = fullSucceeded[0] ?? manifestOnly[0];
  if (best && latenciesMs[best.registry] === undefined) {
    latenciesMs[best.registry] = best.elapsedMs;
  }
  return {
    orderedRegistries: [...orderedSucceeded, ...remaining],
    fastestRegistry: best?.registry,
    fastestLatencyMs: best?.elapsedMs,
    latenciesMs,
  };
}

export async function probeFastestReachableMirror(
  parsed: ParsedImageRef,
  mirrors: string[],
  auth: RegistryCredentials | null,
  timeoutMs = 3_000,
  externalSignal?: AbortSignal
): Promise<string | undefined> {
  if (mirrors.length === 0) return undefined;
  const ranked = await probeAndRankRegistries(parsed, mirrors, auth, {
    timeoutMs,
    settleWindowMs: 0,
    signal: externalSignal,
  });
  return ranked.fastestRegistry;
}

export async function fetchRemoteRegistryInfo(
  parsed: ParsedImageRef,
  auth: RegistryCredentials | null,
  options?: {
    preferredRegistry?: string;
    timeoutMs?: number;
    probeFastest?: boolean;
    probeTimeoutMs?: number;
  }
): Promise<RemoteRegistryInfo> {
  const baseCandidates = resolveCandidateRegistries(
    parsed,
    auth,
    options?.preferredRegistry
  );
  let candidates = baseCandidates;
  let probeLatencies: Record<string, number> = {};

  if (options?.probeFastest && baseCandidates.length > 1) {
    const ranked = await probeAndRankRegistries(parsed, baseCandidates, auth, {
      timeoutMs: options.probeTimeoutMs ?? 4_500,
      settleWindowMs: 1_200,
    });
    candidates = ranked.orderedRegistries;
    probeLatencies = ranked.latenciesMs;
  }

  let lastError: unknown = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const registry = candidates[i]!;
    const candidateParsed = withRegistryHost(parsed, registry);
    const hasMoreCandidates = i < candidates.length - 1;
    const timeoutMs =
      options?.timeoutMs ?? (hasMoreCandidates && registry === "ghcr.io" ? 5_000 : 10_000);
    const startedAt = Date.now();
    try {
      const info = await fetchRemoteRegistryInfoSingle(candidateParsed, auth, timeoutMs);
      const elapsedMs = probeLatencies[registry] ?? Math.max(0, Date.now() - startedAt);
      return {
        ...info,
        latencyMs: elapsedMs,
      };
    } catch (err) {
      if (err instanceof RegistryAuthError && candidates.length === 1) {
        throw err;
      }
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError || "无法连接镜像仓库"));
}

export function isRemoteBuildOlder(
  localBuildDate: string,
  remoteBuildDate: string
): boolean {
  const localMs = Date.parse(localBuildDate);
  const remoteMs = Date.parse(remoteBuildDate);
  if (Number.isNaN(localMs) || Number.isNaN(remoteMs)) {
    return false;
  }
  return remoteMs < localMs - 60_000;
}
