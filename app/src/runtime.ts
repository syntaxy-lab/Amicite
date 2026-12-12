export const MIN_NODE_MAJOR = 26;
export const MIN_SECURE_NODE_VERSION = "26.13.1";
export const RECOMMENDED_NODE_VERSION = "26.14.0";

let warnedSecurityPatch = false;

export function parseNodeVersion(versionStr = process.versions.node): {
  major: number;
  minor: number;
  patch: number;
} {
  const cleaned = versionStr.trim().replace(/^v/i, "").split("-")[0] ?? "";
  const [majRaw, minRaw, patRaw] = cleaned.split(".");
  const major = Number.parseInt(majRaw ?? "0", 10);
  const minor = Number.parseInt(minRaw ?? "0", 10);
  const patch = Number.parseInt(patRaw ?? "0", 10);
  return {
    major: Number.isFinite(major) ? major : 0,
    minor: Number.isFinite(minor) ? minor : 0,
    patch: Number.isFinite(patch) ? patch : 0,
  };
}

export function assertSupportedNodeRuntime(opts?: {
  version?: string;
  silentWarn?: boolean;
}): void {
  const raw = (opts?.version ?? process.versions.node).replace(/^v/i, "");
  const { major, minor, patch } = parseNodeVersion(raw);

  if (major < MIN_NODE_MAJOR) {
    throw new Error(
      `Unsupported Node.js runtime v${raw}. Amicite only supports Node.js >= ${MIN_NODE_MAJOR} (Active LTS, recommended >= ${RECOMMENDED_NODE_VERSION}). Legacy Node.js versions are not supported.`,
    );
  }

  if (
    !opts?.silentWarn &&
    !warnedSecurityPatch &&
    major === MIN_NODE_MAJOR &&
    (minor < 13 || (minor === 13 && patch < 1))
  ) {
    warnedSecurityPatch = true;
    console.warn(
      `[amicite] security notice: running on Node.js v${raw}; please upgrade to >= v${RECOMMENDED_NODE_VERSION} (security patch baseline v${MIN_SECURE_NODE_VERSION})`,
    );
  }
}
