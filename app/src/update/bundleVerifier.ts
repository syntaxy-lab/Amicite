import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { extractTarGzStream } from "../tar/tarStreamExtractor.js";
import {
  MAX_BUNDLE_LAYER_BYTES,
  SHA256_DIGEST_RE,
} from "./types.js";

function mapBundleRelativeTarget(rawEntryPath: string): string | null {
  const normalized = rawEntryPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
  if (!normalized || normalized.includes("\0")) return null;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.some((p) => p === "." || p === "..")) {
    throw new Error(`更新层包含非法相对路径: ${rawEntryPath}`);
  }
  const clean = parts.join("/");
  if (clean === "opt/amicite/package.json") return "package.json";
  if (clean === "opt/amicite/bundle.sig") return "bundle.sig";
  if (clean === "opt/amicite/dist" || clean.startsWith("opt/amicite/dist/")) {
    return clean.slice("opt/amicite/".length);
  }
  if (clean === "opt/amicite/web" || clean.startsWith("opt/amicite/web/")) {
    return clean.slice("opt/amicite/".length);
  }
  return null;
}

export function buildBundleSignaturePayload(
  manifestDigest: string,
  layerDigests: string[]
): Buffer {
  const normalizedManifest = manifestDigest.trim().toLowerCase();
  const normalizedLayers = layerDigests.map((d) => d.trim().toLowerCase()).join(",");
  return Buffer.from(`amicite-bundle-v1:${normalizedManifest}:${normalizedLayers}`, "utf8");
}

/**
 * Verify Ed25519 signature over the OCI manifest digest + ordered layer digests
 * to prevent compromised registry mirrors from serving tampered JS bundles.
 */
export function verifyBundleEd25519Signature(params: {
  manifestDigest: string;
  layerDigests: string[];
  signatureBase64: string;
  publicKeyPem: string;
}): boolean {
  const sigTrimmed = params.signatureBase64.trim();
  const keyTrimmed = params.publicKeyPem.trim();
  if (!sigTrimmed || !keyTrimmed) return false;
  try {
    const pubKey = crypto.createPublicKey(keyTrimmed);
    const sigBuf = Buffer.from(sigTrimmed, "base64");
    if (sigBuf.length === 0) return false;
    const payload = buildBundleSignaturePayload(params.manifestDigest, params.layerDigests);
    return crypto.verify(null, payload, pubKey, sigBuf);
  } catch {
    return false;
  }
}

function extractMajorSemver(range: string): string | null {
  const cleaned = range.trim().replace(/^[~^>=<\s]+/, "");
  const m = /^(\d+)\./.exec(cleaned);
  return m?.[1] ?? null;
}

/**
 * Verify that a hot-update bundle's `package.json` runtime `dependencies` are satisfied by
 * the host container's `/opt/amicite/package.json` (since bundle mode reuses host `node_modules`).
 */
export async function verifyBundleRuntimeCompatibility(params: {
  hostPackageJsonPath: string;
  bundlePackageJsonPath: string;
}): Promise<void> {
  let bundleRaw: string;
  try {
    bundleRaw = await fs.promises.readFile(params.bundlePackageJsonPath, "utf8");
  } catch {
    return;
  }

  let hostRaw: string;
  try {
    hostRaw = await fs.promises.readFile(params.hostPackageJsonPath, "utf8");
  } catch {
    return;
  }

  const bundlePkg = JSON.parse(bundleRaw) as {
    dependencies?: Record<string, string>;
  };
  const hostPkg = JSON.parse(hostRaw) as {
    dependencies?: Record<string, string>;
  };

  const bundleDeps = bundlePkg.dependencies ?? {};
  const hostDeps = hostPkg.dependencies ?? {};

  for (const [depName, bundleRange] of Object.entries(bundleDeps)) {
    const hostRange = hostDeps[depName];
    if (!hostRange) {
      throw new Error(
        `热更新包新增了运行时依赖 "${depName}" (${bundleRange})，当前基础镜像未内置该模块，请通过完整 Docker 镜像升级`
      );
    }
    const bundleMajor = extractMajorSemver(bundleRange);
    const hostMajor = extractMajorSemver(hostRange);
    if (bundleMajor && hostMajor && bundleMajor !== hostMajor) {
      throw new Error(
        `热更新包依赖 "${depName}" 主版本变更 (${hostRange} -> ${bundleRange})，与基础镜像不兼容，请通过完整 Docker 镜像升级`
      );
    }
  }
}

/**
 * Stream-download an OCI layer blob to disk while enforcing MAX_BUNDLE_LAYER_BYTES
 * and verifying exact SHA-256 match against `expectedDigest` (`sha256:<64-hex>`).
 */
export async function downloadAndVerifyLayerBlob(
  res: Response,
  destPath: string,
  expectedDigest: string
): Promise<void> {
  const digestMatch = SHA256_DIGEST_RE.exec(expectedDigest.trim());
  if (!digestMatch?.[1]) {
    throw new Error(`镜像层摘要格式不合法: ${expectedDigest}`);
  }
  const expectedHex = digestMatch[1].toLowerCase();
  if (!res.body) {
    throw new Error("镜像层响应体为空");
  }

  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(destPath);
  let writeErr: Error | null = null;
  out.on("error", (err) => {
    writeErr = err;
  });
  const reader = res.body.getReader();
  let received = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (writeErr) throw writeErr;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      received += value.byteLength;
      if (received > MAX_BUNDLE_LAYER_BYTES) {
        throw new Error("镜像层体积超出安全上限 (80MB)");
      }
      hash.update(value);
      if (!out.write(value)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            out.off("error", onErr);
            resolve();
          };
          const onErr = (err: Error) => {
            out.off("drain", onDrain);
            reject(err);
          };
          out.once("drain", onDrain);
          out.once("error", onErr);
        });
      }
      if (writeErr) throw writeErr;
    }
    await new Promise<void>((resolve, reject) => {
      if (writeErr) {
        reject(writeErr);
        return;
      }
      out.end((err?: Error | null) => (err || writeErr ? reject(err ?? writeErr!) : resolve()));
    });
  } catch (err) {
    out.destroy();
    await reader.cancel().catch(() => undefined);
    await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
    throw err;
  }

  const actualHex = hash.digest("hex").toLowerCase();
  if (actualHex !== expectedHex) {
    await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
    throw new Error(
      `镜像层 SHA-256 完整性校验失败 (expected ${expectedHex.slice(0, 12)}, got ${actualHex.slice(0, 12)})`
    );
  }
}

/**
 * Pure-Node safe OCI tar.gz layer extractor for `/opt/amicite/{dist,web,package.json,bundle.sig}`
 * powered by the shared O(1) `extractTarGzStream` engine:
 * - Preserves files from earlier layers while overlaying updates and honoring OCI `.wh.*` whiteouts
 * - Strictly rejects symlinks, hardlinks, device nodes, and path traversal (`..`)
 * - Enforces cumulative unpacked byte budget to block gzip bombs
 */
export async function applyVerifiedBundleLayerTarGz(
  tarGzPath: string,
  stagingDir: string
): Promise<number> {
  const resolvedStaging = path.resolve(stagingDir);
  const maxLayerUnpackedBytes = MAX_BUNDLE_LAYER_BYTES * 4;

  const { extractedFiles } = await extractTarGzStream(tarGzPath, {
    maxTotalBytes: maxLayerUnpackedBytes,
    maxSingleEntryBytes: maxLayerUnpackedBytes,
    stopOnZeroBlock: false,
    strictTruncation: true,
    label: "镜像层",
    resolveEntry: async ({ rawPath, typeFlag }) => {
      const relTarget = mapBundleRelativeTarget(rawPath);
      if (!relTarget) {
        return { action: "skip" };
      }

      const baseName = path.posix.basename(relTarget);
      const parentRel = path.posix.dirname(relTarget);
      const resolvedParent =
        parentRel === "." ? resolvedStaging : path.resolve(resolvedStaging, parentRel);
      if (
        resolvedParent !== resolvedStaging &&
        !resolvedParent.startsWith(resolvedStaging + path.sep)
      ) {
        throw new Error(`镜像层路径越界: ${rawPath}`);
      }

      if (baseName === ".wh..wh..opq") {
        if (resolvedParent !== resolvedStaging && fs.existsSync(resolvedParent)) {
          await fs.promises.rm(resolvedParent, { recursive: true, force: true });
          await fs.promises.mkdir(resolvedParent, { recursive: true });
        }
        return { action: "skip" };
      }
      if (baseName.startsWith(".wh.")) {
        const targetToDelete = path.resolve(resolvedParent, baseName.slice(4));
        if (targetToDelete.startsWith(resolvedStaging + path.sep)) {
          await fs.promises.rm(targetToDelete, { recursive: true, force: true });
        }
        return { action: "skip" };
      }

      const destAbs = path.resolve(resolvedStaging, relTarget);
      if (destAbs !== resolvedStaging && !destAbs.startsWith(resolvedStaging + path.sep)) {
        throw new Error(`镜像层目标路径越界: ${rawPath}`);
      }

      if (typeFlag === "5") {
        return { action: "mkdir", targetPath: destAbs };
      }
      if (typeFlag !== "0" && typeFlag !== "\0") {
        throw new Error(
          `镜像层应用目录中不允许非普通文件条目 (type=${typeFlag}, path=${rawPath})`
        );
      }

      return {
        action: "write",
        targetPath: destAbs,
        mode: 0o644,
      };
    },
  });

  return extractedFiles;
}
