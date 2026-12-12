import {
  DEFAULT_IMAGE_REF,
  type ParsedImageRef,
  type RegistryCredentials,
} from "./types.js";

function isInsecureRegistryHost(registry: string): boolean {
  if (process.env.AMICITE_REGISTRY_INSECURE === "true") return true;
  const host = registry.split(":")[0]?.toLowerCase() ?? "";
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host.endsWith(".local") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.")
  ) {
    return true;
  }
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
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
  // Prevent HTTPS -> HTTP credential downgrade attack via malicious WWW-Authenticate realm
  if (originUrl.protocol === "https:" && tokenUrl.protocol !== "https:") {
    return "";
  }
  if (params.service) tokenUrl.searchParams.set("service", params.service);
  if (params.scope) tokenUrl.searchParams.set("scope", params.scope);

  const headers: Record<string, string> = {};
  const user = auth?.username || process.env.AMICITE_REGISTRY_USERNAME;
  const pass = auth?.password || process.env.AMICITE_REGISTRY_PASSWORD;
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
  timeoutMs = 10_000
): Promise<Response> {
  const res = await fetch(url, {
    headers: { Accept: accept },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status !== 401) return res;

  const wwwAuth = res.headers.get("www-authenticate") || "";
  const token = await fetchRegistryToken(wwwAuth, new URL(url).origin, auth);
  if (token) {
    return fetch(url, {
      headers: {
        Accept: accept,
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  const user = auth?.username || process.env.AMICITE_REGISTRY_USERNAME;
  const pass = auth?.password || process.env.AMICITE_REGISTRY_PASSWORD;
  if (user && pass) {
    return fetch(url, {
      headers: {
        Accept: accept,
        Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  return res;
}

export async function fetchRemoteRegistryInfo(
  parsed: ParsedImageRef,
  auth: RegistryCredentials | null
): Promise<{
  version: string;
  digest: string;
  platformDigests: string[];
  vcsRef: string;
  buildDate: string;
  layers: Array<{ digest: string; size?: number }>;
}> {
  const accept = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");

  const manifestUrl = `${parsed.scheme}://${parsed.registry}/v2/${parsed.repository}/manifests/${encodeURIComponent(parsed.tag)}`;
  const res = await fetchRegistryWithAuth(manifestUrl, accept, auth);
  if (res.status === 401 || res.status === 403) {
    throw new RegistryAuthError("镜像仓库需要登录认证（私有仓库）");
  }
  if (!res.ok) {
    throw new Error(`镜像仓库返回 HTTP ${res.status}`);
  }

  const topDigest = res.headers.get("docker-content-digest") || "";
  const body = (await res.json().catch(() => null)) as {
    manifests?: Array<{
      digest?: string;
      platform?: { architecture?: string; os?: string };
    }>;
    config?: { digest?: string };
    layers?: Array<{ digest?: string; size?: number }>;
  } | null;

  const platformDigests: string[] = [];
  if (topDigest) platformDigests.push(topDigest);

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
  }

  let configDigest = body?.config?.digest || "";
  let layers: Array<{ digest: string; size?: number }> = Array.isArray(body?.layers)
    ? body.layers.filter(
        (l): l is { digest: string; size?: number } => typeof l.digest === "string"
      )
    : [];

  if (!configDigest && targetManifestDigest && targetManifestDigest !== topDigest) {
    const subUrl = `${parsed.scheme}://${parsed.registry}/v2/${parsed.repository}/manifests/${encodeURIComponent(targetManifestDigest)}`;
    const subRes = await fetchRegistryWithAuth(subUrl, accept, auth);
    if (subRes.ok) {
      const subBody = (await subRes.json().catch(() => null)) as {
        config?: { digest?: string };
        layers?: Array<{ digest?: string; size?: number }>;
      } | null;
      configDigest = subBody?.config?.digest || "";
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
      auth
    );
    if (blobRes.ok) {
      const cfgJson = (await blobRes.json().catch(() => null)) as {
        created?: string;
        config?: { Labels?: Record<string, string>; Env?: string[] };
      } | null;
      const labels = cfgJson?.config?.Labels ?? {};
      vcsRef = labels["org.opencontainers.image.revision"] || "";
      buildDate =
        labels["org.opencontainers.image.created"] || cfgJson?.created || "";
      version = labels["org.opencontainers.image.version"] || "";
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
    platformDigests,
    vcsRef,
    buildDate,
    layers,
  };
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
