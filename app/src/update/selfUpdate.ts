import fs from "node:fs";
import path from "node:path";
import { readUpdateRuntimeEnv } from "../core/config.js";
import {
  applyVerifiedBundleLayerTarGz,
  buildBundleSignaturePayload,
  downloadAndVerifyLayerBlob,
  verifyBundleEd25519Signature,
  verifyBundleRuntimeCompatibility,
} from "./bundleVerifier.js";
import {
  buildUpdaterHelperScript,
  dockerPullImage,
  dockerTagImage,
  dockerUntagImage,
  inspectSelfContainer,
  recreateSelfContainerViaHelper,
  sanitizeInheritedContainerEnv,
  sanitizeInheritedContainerLabels,
  sanitizeInheritedHostConfig,
} from "./dockerContainerUpdater.js";
import {
  fetchRegistryToken,
  fetchRegistryWithAuth,
  fetchRemoteRegistryInfo,
  isInsecureRegistryHost,
  isRemoteBuildOlder,
  normalizeMirrorHost,
  parseImageRef,
  probeAndRankRegistries,
  RegistryAuthError,
  resolveCandidateRegistries,
  withRegistryHost,
} from "./registryClient.js";
import {
  DEFAULT_IMAGE_REF,
  DOCKER_SOCK,
  type InspectedSelfContainer,
  LAYER_DOWNLOAD_TIMEOUT_MS,
  MAX_BUNDLE_LAYER_BYTES,
  type ParsedImageRef,
  REGISTRY_MIRROR_CACHE_TTL_MS,
  type RegistryCredentials,
  type SelfUpdateOptions,
  SHA256_DIGEST_RE,
  type UpdateCheckResult,
  type UpdateRunPhase,
  type UpdateRunState,
} from "./types.js";

export {
  applyVerifiedBundleLayerTarGz,
  buildBundleSignaturePayload,
  buildUpdaterHelperScript,
  fetchRegistryToken,
  isInsecureRegistryHost,
  isRemoteBuildOlder,
  parseImageRef,
  sanitizeInheritedContainerEnv,
  sanitizeInheritedContainerLabels,
  sanitizeInheritedHostConfig,
  verifyBundleEd25519Signature,
  verifyBundleRuntimeCompatibility,
  type InspectedSelfContainer,
  type ParsedImageRef,
  type RegistryCredentials,
  type SelfUpdateOptions,
  type UpdateCheckResult,
  type UpdateRunPhase,
  type UpdateRunState,
};

export function shouldFallbackToBundleOnPullError(
  errMsg: string,
  scheme: "http" | "https",
  isFinalCandidate = false
): boolean {
  if (/http:\s*server gave HTTP response to HTTPS client/i.test(errMsg)) {
    return scheme === "http" || isFinalCandidate;
  }
  if (
    isFinalCandidate &&
    /(?:502\s*Bad\s*Gateway|503\s*Service|504\s*Gateway|响应超时|下载速度过慢|HTTP\s*50[0234]|ECONNRESET|ETIMEDOUT|unexpected\s*EOF)/i.test(
      errMsg
    )
  ) {
    return true;
  }
  return scheme === "http" && /(?:x509:|tls:|certificate|https:\/\/)/i.test(errMsg);
}

export const UNSUPPORTED_SELF_UPDATE_REASON =
  "当前容器未挂载 /var/run/docker.sock 且未配置 Watchtower，为保障容器运行环境一致性与代码签名安全，已禁用未签名应用层热覆盖。请在宿主机执行 docker compose pull && docker compose up -d 完成完整升级（或挂载 docker.sock 开启页面一键升级）。";

export function resolveUpdateMethod(params: {
  hasSelfContainer: boolean;
  hasWatchtower: boolean;
  allowBundle?: boolean;
}): "docker_socket" | "watchtower" | "bundle" | "none" {
  if (params.hasSelfContainer) return "docker_socket";
  if (params.hasWatchtower) return "watchtower";
  if (params.allowBundle) return "bundle";
  return "none";
}

function resolveDefaultHostPackageJsonPath(): string {
  const candidates = [
    "/opt/amicite/package.json",
    path.resolve(import.meta.dirname ?? ".", "..", "..", "package.json"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[1]!;
}

export class SelfUpdateManager {
  private state: UpdateRunState = {
    phase: "idle",
    progress: 0,
    message: "",
  };
  private preferredRegistryCache: {
    imageRef: string;
    registry: string;
    at: number;
  } | null = null;
  private activeRunId = 0;
  private activeAbortController: AbortController | null = null;
  private readonly dataDir: string;

  constructor(
    private readonly appVersion: string,
    dataDir?: string,
    private readonly getRegistryAuth: () => RegistryCredentials | null = () => null,
    private readonly options: SelfUpdateOptions = {}
  ) {
    this.dataDir = dataDir || readUpdateRuntimeEnv().dataDir;
  }

  private getCachedPreferredRegistry(imageRef: string): string | undefined {
    const cached = this.preferredRegistryCache;
    if (!cached || cached.imageRef !== imageRef) return undefined;
    if (Date.now() - cached.at > REGISTRY_MIRROR_CACHE_TTL_MS) return undefined;
    return cached.registry;
  }

  private setCachedPreferredRegistry(imageRef: string, registry: string): void {
    this.preferredRegistryCache = {
      imageRef,
      registry,
      at: Date.now(),
    };
  }

  private getDockerSockPath(): string {
    return this.options.dockerSockPath ?? DOCKER_SOCK;
  }

  private getWatchtowerUrl(): string {
    return (this.options.watchtowerUrl ?? readUpdateRuntimeEnv().watchtowerUrl).trim();
  }

  private async resolveSelfContainer(): Promise<InspectedSelfContainer | null> {
    if (this.options.inspectSelf) {
      return this.options.inspectSelf();
    }
    const sockPath = this.getDockerSockPath();
    return fs.existsSync(sockPath) ? inspectSelfContainer(sockPath) : null;
  }

  getStatus(): UpdateRunState {
    return { ...this.state };
  }

  private setState(next: Partial<UpdateRunState>): void {
    this.state = {
      ...this.state,
      ...next,
      updated_at: Date.now(),
    };
  }

  private isRunActive(runId: number, signal?: AbortSignal): boolean {
    return this.activeRunId === runId && !signal?.aborted;
  }

  private throwIfRunAborted(runId: number, signal?: AbortSignal): void {
    if (!this.isRunActive(runId, signal)) {
      throw new DOMException("已取消更新", "AbortError");
    }
  }

  private setRunState(runId: number, signal: AbortSignal | undefined, next: Partial<UpdateRunState>): void {
    if (!this.isRunActive(runId, signal)) return;
    this.setState(next);
  }

  async checkForUpdates(): Promise<UpdateCheckResult> {
    const env = readUpdateRuntimeEnv();
    const watchtowerUrl = this.getWatchtowerUrl();
    const selfInfo = await this.resolveSelfContainer();

    const rawContainerImage = selfInfo?.container.Config?.Image?.trim() || "";
    const envImage = env.image;
    const imageRef =
      rawContainerImage.includes("/")
        ? rawContainerImage
        : envImage || rawContainerImage || DEFAULT_IMAGE_REF;
    const parsed = parseImageRef(imageRef);

    const repoDigests = selfInfo?.image?.RepoDigests ?? [];
    const matchedDigestEntry =
      repoDigests.find((d) => d.startsWith(`${parsed.registry}/${parsed.repository}@`)) ??
      repoDigests.find((d) => d.includes(`/${parsed.repository}@`)) ??
      repoDigests[0] ??
      "";
    const activeUpdateDigest = env.updateActive ? env.updateDigest : "";
    const localDigest =
      activeUpdateDigest ||
      (matchedDigestEntry.includes("@") ? matchedDigestEntry.split("@")[1] ?? "" : "");

    const localVcsRef = env.vcsRef || "dev";
    const localBuildDate = env.buildDate || selfInfo?.image?.Created || "unknown";
    const publicKeyPem = (this.options.bundlePublicKeyPem ?? env.updatePublicKeyPem).trim();
    const allowBundle = Boolean(
      this.options.allowBundleUpdate ?? (env.allowBundleUpdate || Boolean(publicKeyPem))
    );

    const updateMethod: UpdateCheckResult["update_method"] = resolveUpdateMethod({
      hasSelfContainer: Boolean(selfInfo),
      hasWatchtower: Boolean(watchtowerUrl),
      allowBundle,
    });
    const supported = updateMethod !== "none";

    let remote: UpdateCheckResult["remote"] = null;
    let hasUpdate = false;
    let checkError: string | undefined;
    let authRequired = false;
    let resolvedRegistry: string | undefined;
    let registryLatencyMs: number | undefined;
    const savedAuth = this.getRegistryAuth();
    const hasSavedAuth = Boolean(
      (savedAuth?.username && savedAuth?.password) ||
        (env.registryUsername && env.registryPassword)
    );
    const hasExplicitMirrorEnv = Boolean(normalizeMirrorHost(env.imageMirror));

    try {
      const info = await fetchRemoteRegistryInfo(parsed, savedAuth, {
        preferredRegistry: this.getCachedPreferredRegistry(imageRef),
        probeFastest: !hasExplicitMirrorEnv,
      });
      if (info.resolvedRegistry) {
        this.setCachedPreferredRegistry(imageRef, info.resolvedRegistry);
        resolvedRegistry = info.resolvedRegistry;
      }
      if (typeof info.latencyMs === "number") {
        registryLatencyMs = info.latencyMs;
      }
      const baseVer = this.appVersion.split("+")[0] || "dev";
      const remoteVersion = info.version || baseVer;
      remote = {
        version: remoteVersion,
        digest: info.digest,
        vcs_ref: info.vcsRef,
        build_date: info.buildDate,
      };
      if (isRemoteBuildOlder(localBuildDate, info.buildDate)) {
        hasUpdate = false;
      } else if (localDigest && info.digest) {
        hasUpdate = !info.platformDigests.includes(localDigest);
      } else if (localVcsRef && localVcsRef !== "dev" && info.vcsRef) {
        hasUpdate = localVcsRef !== info.vcsRef;
      }
    } catch (err) {
      if (err instanceof RegistryAuthError) {
        authRequired = true;
      }
      checkError = err instanceof Error ? err.message : String(err);
    }

    return {
      supported,
      update_method: updateMethod,
      unsupported_reason: supported ? undefined : UNSUPPORTED_SELF_UPDATE_REASON,
      auth_required: authRequired,
      has_saved_auth: hasSavedAuth,
      current: {
        version: this.appVersion,
        vcs_ref: localVcsRef,
        build_date: localBuildDate,
        image_ref: imageRef,
        digest: localDigest,
      },
      remote,
      has_update: hasUpdate,
      checked_at: Date.now(),
      check_error: checkError,
      ...(resolvedRegistry ? { resolved_registry: resolvedRegistry } : {}),
      ...(typeof registryLatencyMs === "number" ? { registry_latency_ms: registryLatencyMs } : {}),
    };
  }

  private isBundleUpdateAllowed(): boolean {
    const env = readUpdateRuntimeEnv();
    const publicKeyPem = (this.options.bundlePublicKeyPem ?? env.updatePublicKeyPem).trim();
    return Boolean(
      this.options.allowBundleUpdate ?? (env.allowBundleUpdate || Boolean(publicKeyPem))
    );
  }

  async startUpdate(): Promise<{
    started: boolean;
    blocked?: boolean;
    reason?: string;
    state: UpdateRunState;
  }> {
    if (
      this.state.phase === "pulling" ||
      this.state.phase === "recreating" ||
      this.state.phase === "restarting"
    ) {
      return { started: false, state: this.getStatus() };
    }

    if (this.options.canStartUpdate) {
      const guard = await this.options.canStartUpdate();
      if (guard && !guard.allowed) {
        return {
          started: false,
          blocked: true,
          reason: guard.reason || "当前有备份或整理任务进行中，请等待完成后再更新",
          state: this.getStatus(),
        };
      }
    }

    const watchtowerUrl = this.getWatchtowerUrl();
    const selfInfo = await this.resolveSelfContainer();
    const method = resolveUpdateMethod({
      hasSelfContainer: Boolean(selfInfo),
      hasWatchtower: Boolean(watchtowerUrl),
      allowBundle: this.isBundleUpdateAllowed(),
    });
    if (method === "none") {
      this.setState({
        phase: "error",
        progress: 0,
        message: "当前环境未启用页面内直接升级",
        error: UNSUPPORTED_SELF_UPDATE_REASON,
      });
      return {
        started: false,
        reason: UNSUPPORTED_SELF_UPDATE_REASON,
        state: this.getStatus(),
      };
    }

    const runId = ++this.activeRunId;
    const controller = new AbortController();
    this.activeAbortController = controller;

    this.setState({
      phase: "pulling",
      progress: 10,
      message: "正在准备拉取最新更新...",
      error: undefined,
      started_at: Date.now(),
    });

    void this.executeUpdate(runId, controller.signal)
      .catch((err) => {
        if (
          !this.isRunActive(runId, controller.signal) ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        this.setState({
          phase: "error",
          progress: 0,
          message: "更新失败",
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (this.activeRunId === runId && this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
      });

    return { started: true, state: this.getStatus() };
  }

  cancelUpdate(): { cancelled: boolean; state: UpdateRunState } {
    if (
      this.state.phase !== "pulling" &&
      this.state.phase !== "recreating" &&
      !this.activeAbortController
    ) {
      return { cancelled: false, state: this.getStatus() };
    }
    this.activeRunId += 1;
    const ctrl = this.activeAbortController;
    this.activeAbortController = null;
    ctrl?.abort(new DOMException("已取消更新", "AbortError"));
    this.setState({
      phase: "idle",
      progress: 0,
      message: "已取消更新",
      started_at: undefined,
      error: undefined,
    });
    return { cancelled: true, state: this.getStatus() };
  }

  private async executeUpdate(runId: number, signal: AbortSignal): Promise<void> {
    this.throwIfRunAborted(runId, signal);
    const watchtowerUrl = this.getWatchtowerUrl();
    const selfInfo = await this.resolveSelfContainer();
    this.throwIfRunAborted(runId, signal);
    const method = resolveUpdateMethod({
      hasSelfContainer: Boolean(selfInfo),
      hasWatchtower: Boolean(watchtowerUrl),
      allowBundle: this.isBundleUpdateAllowed(),
    });

    if (method === "docker_socket" && selfInfo) {
      await this.runDockerSocketUpdate(selfInfo, runId, signal);
      return;
    }
    if (method === "watchtower" && watchtowerUrl) {
      await this.runWatchtowerUpdate(watchtowerUrl, runId, signal);
      return;
    }
    if (method === "bundle") {
      await this.runBundleUpdate(undefined, runId, signal);
      return;
    }
    throw new Error(UNSUPPORTED_SELF_UPDATE_REASON);
  }

  private async runBundleUpdate(
    imageRefOverride?: string,
    runId = this.activeRunId,
    signal?: AbortSignal
  ): Promise<void> {
    this.throwIfRunAborted(runId, signal);
    const env = readUpdateRuntimeEnv();
    const imageRef =
      imageRefOverride?.trim() || env.image || DEFAULT_IMAGE_REF;
    const parsed = parseImageRef(imageRef);
    const auth = this.getRegistryAuth();
    const hasExplicitMirrorEnv = Boolean(normalizeMirrorHost(env.imageMirror));

    this.setRunState(runId, signal, {
      phase: "pulling",
      progress: 12,
      message: hasExplicitMirrorEnv ? "正在获取最新镜像清单..." : "正在测速评估国内外镜像源...",
    });

    const info = await fetchRemoteRegistryInfo(parsed, auth, {
      preferredRegistry: this.getCachedPreferredRegistry(imageRef),
      probeFastest: !hasExplicitMirrorEnv,
    });
    this.throwIfRunAborted(runId, signal);
    this.setCachedPreferredRegistry(imageRef, info.resolvedRegistry);
    const candidateLayers = info.layers
      .slice(-6)
      .filter(
        (l) =>
          SHA256_DIGEST_RE.test(l.digest) &&
          (l.size === undefined || (l.size >= 0 && l.size <= MAX_BUNDLE_LAYER_BYTES))
      );

    if (candidateLayers.length === 0) {
      throw new Error("未在镜像清单中找到可更新的应用层");
    }

    const stagingDir = path.join(this.dataDir, "app_update.staging");
    const tmpDir = path.join(this.dataDir, "app_update.tmp");
    await fs.promises.rm(stagingDir, { recursive: true, force: true });
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
    await fs.promises.mkdir(stagingDir, { recursive: true });
    await fs.promises.mkdir(tmpDir, { recursive: true });

    try {
      let activeRegistry = info.resolvedRegistry;
      const baseRegistryCandidates = resolveCandidateRegistries(
        parsed,
        auth,
        activeRegistry
      );
      let registryCandidates = baseRegistryCandidates;
      if (baseRegistryCandidates.length > 1 && !hasExplicitMirrorEnv) {
        const ranked = await probeAndRankRegistries(parsed, baseRegistryCandidates, auth, {
          timeoutMs: 4_500,
          settleWindowMs: 1_200,
          signal,
        });
        this.throwIfRunAborted(runId, signal);
        registryCandidates = ranked.orderedRegistries;
        if (ranked.fastestRegistry) {
          activeRegistry = ranked.fastestRegistry;
        }
      }
      let doneLayers = 0;
      for (const layer of candidateLayers) {
        this.throwIfRunAborted(runId, signal);
        doneLayers += 1;
        const pct = 20 + Math.round((doneLayers / candidateLayers.length) * 55);
        this.setRunState(runId, signal, {
          phase: "pulling",
          progress: pct,
          message: `正在下载并校验更新层 (${doneLayers}/${candidateLayers.length})...`,
        });

        const tarPath = path.join(tmpDir, `layer_${doneLayers}.tar.gz`);
        const tryRegistries = [
          activeRegistry,
          ...registryCandidates.filter((r) => r !== activeRegistry),
        ];
        let lastLayerErr: unknown = null;
        let downloaded = false;
        for (const reg of tryRegistries) {
          this.throwIfRunAborted(runId, signal);
          const targetParsed = withRegistryHost(parsed, reg);
          const blobUrl = `${targetParsed.scheme}://${targetParsed.registry}/v2/${targetParsed.repository}/blobs/${encodeURIComponent(layer.digest)}`;
          try {
            const blobRes = await fetchRegistryWithAuth(
              blobUrl,
              "application/octet-stream, */*",
              auth,
              LAYER_DOWNLOAD_TIMEOUT_MS,
              signal
            );
            if (!blobRes.ok) {
              throw new Error(`下载镜像层失败 (HTTP ${blobRes.status})`);
            }
            await downloadAndVerifyLayerBlob(blobRes, tarPath, layer.digest);
            activeRegistry = reg;
            downloaded = true;
            break;
          } catch (err) {
            lastLayerErr = err;
          }
        }
        if (!downloaded) {
          throw lastLayerErr instanceof Error
            ? lastLayerErr
            : new Error(String(lastLayerErr || "下载镜像层失败"));
        }
        try {
          await applyVerifiedBundleLayerTarGz(tarPath, stagingDir);
        } finally {
          await fs.promises.rm(tarPath, { force: true }).catch(() => undefined);
        }
      }

      if (!fs.existsSync(path.join(stagingDir, "dist", "index.js"))) {
        throw new Error("更新包不完整：未找到 dist/index.js");
      }

      // P0-03: Cryptographic Ed25519 signature verification when public key or strict policy is configured
      const publicKeyPem =
        (this.options.bundlePublicKeyPem ?? env.updatePublicKeyPem).trim();
      const requireSignature =
        this.options.requireBundleSignature ??
        (env.requireBundleSignature || Boolean(publicKeyPem));
      let sigFromBundleFile = "";
      try {
        sigFromBundleFile = (
          await fs.promises.readFile(path.join(stagingDir, "bundle.sig"), "utf8")
        ).trim();
      } catch {
        sigFromBundleFile = "";
      }
      const effectiveSignature = (info.bundleSignature || sigFromBundleFile).trim();
      if (requireSignature || (publicKeyPem && effectiveSignature)) {
        if (!publicKeyPem) {
          throw new Error("已启用热更新强制验签，但未配置 AMICITE_UPDATE_PUBLIC_KEY 公钥");
        }
        if (!effectiveSignature) {
          throw new Error("热更新包缺失 Ed25519 数字签名，已拒绝应用未签名代码层");
        }
        const layerDigests = candidateLayers.map((l) => l.digest);
        const validTop = verifyBundleEd25519Signature({
          manifestDigest: info.digest,
          layerDigests,
          signatureBase64: effectiveSignature,
          publicKeyPem,
        });
        const validPlatform =
          validTop ||
          (info.targetManifestDigest !== info.digest &&
            verifyBundleEd25519Signature({
              manifestDigest: info.targetManifestDigest,
              layerDigests,
              signatureBase64: effectiveSignature,
              publicKeyPem,
            }));
        if (!validPlatform) {
          throw new Error("热更新包 Ed25519 数字签名校验失败，镜像源数据可能被篡改");
        }
      }

      // P0-03: Runtime dependency compatibility check before symlinking host node_modules
      await verifyBundleRuntimeCompatibility({
        hostPackageJsonPath:
          this.options.hostPackageJsonPath ?? resolveDefaultHostPackageJsonPath(),
        bundlePackageJsonPath: path.join(stagingDir, "package.json"),
      });

      this.throwIfRunAborted(runId, signal);
      this.setRunState(runId, signal, {
        phase: "recreating",
        progress: 85,
        message: "正在应用新版本文件...",
      });

      let pkgVersion = "";
      try {
        const pkgRaw = await fs.promises.readFile(
          path.join(stagingDir, "package.json"),
          "utf8"
        );
        const pkgParsed = JSON.parse(pkgRaw) as { version?: string };
        if (pkgParsed.version?.trim()) pkgVersion = pkgParsed.version.trim();
      } catch {
        // ignore missing package.json in bundle
      }
      const baseVer = pkgVersion || this.appVersion.split("+")[0] || "dev";
      const nextVersion = info.version || baseVer;
      await fs.promises.writeFile(
        path.join(stagingDir, "meta.json"),
        JSON.stringify(
          {
            version: nextVersion,
            vcs_ref: info.vcsRef,
            build_date: info.buildDate,
            digest: info.digest,
          },
          null,
          2
        )
      );

      const targetDir = path.join(this.dataDir, "app_update");
      const oldDir = path.join(this.dataDir, "app_update.old");
      await fs.promises.rm(oldDir, { recursive: true, force: true });
      if (fs.existsSync(targetDir)) {
        await fs.promises.rename(targetDir, oldDir);
      }
      await fs.promises.rename(stagingDir, targetDir);
      await fs.promises.rm(oldDir, { recursive: true, force: true });
    } finally {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }

    this.throwIfRunAborted(runId, signal);
    this.setRunState(runId, signal, {
      phase: "restarting",
      progress: 95,
      message: "更新已完成，正在重启 Amicite · 兰言服务...",
    });

    setTimeout(() => {
      if (this.options.onRestartRequested) {
        this.options.onRestartRequested(42);
      } else {
        process.exit(42);
      }
    }, 800);
  }

  private async runWatchtowerUpdate(
    watchtowerUrl: string,
    runId = this.activeRunId,
    signal?: AbortSignal
  ): Promise<void> {
    this.throwIfRunAborted(runId, signal);
    this.setRunState(runId, signal, {
      phase: "restarting",
      progress: 60,
      message: "已通知 Watchtower 拉取并更新容器...",
    });
    const headers: Record<string, string> = {};
    const token = readUpdateRuntimeEnv().watchtowerToken;
    if (token) headers.Authorization = `Bearer ${token}`;

    const fetchSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    const res = await fetch(`${watchtowerUrl.replace(/\/+$/, "")}/v1/update`, {
      method: "POST",
      headers,
      signal: fetchSignal,
    });
    if (!res.ok) {
      throw new Error(`Watchtower 返回 HTTP ${res.status}`);
    }
    this.setRunState(runId, signal, {
      phase: "done",
      progress: 100,
      message: "更新指令已发送，服务即将重启",
    });
  }

  private async runDockerSocketUpdate(
    selfInfo: InspectedSelfContainer,
    runId = this.activeRunId,
    signal?: AbortSignal
  ): Promise<void> {
    this.throwIfRunAborted(runId, signal);
    const env = readUpdateRuntimeEnv();
    const sockPath = this.getDockerSockPath();
    const { container } = selfInfo;
    const rawContainerImage = container.Config?.Image?.trim() || "";
    const envImage = env.image;
    const imageRef =
      rawContainerImage.includes("/")
        ? rawContainerImage
        : envImage || rawContainerImage || DEFAULT_IMAGE_REF;
    const parsed = parseImageRef(imageRef);
    const auth = this.getRegistryAuth();
    const fromImage =
      parsed.registry === "registry-1.docker.io"
        ? parsed.repository
        : `${parsed.registry}/${parsed.repository}`;

    const hasExplicitMirrorEnv = Boolean(normalizeMirrorHost(env.imageMirror));
    const baseCandidates = resolveCandidateRegistries(parsed, auth);
    let candidateRegistries = baseCandidates;

    if (baseCandidates.length > 1 && !hasExplicitMirrorEnv) {
      this.setRunState(runId, signal, {
        phase: "pulling",
        progress: 12,
        message: "正在测速评估国内外镜像源...",
      });
      const ranked = await probeAndRankRegistries(parsed, baseCandidates, auth, {
        timeoutMs: 4_500,
        settleWindowMs: 1_200,
        signal,
      });
      this.throwIfRunAborted(runId, signal);
      candidateRegistries = ranked.orderedRegistries;
      if (ranked.fastestRegistry) {
        this.setCachedPreferredRegistry(imageRef, ranked.fastestRegistry);
        const isMirror = ranked.fastestRegistry !== parsed.registry;
        const latencySuffix =
          typeof ranked.fastestLatencyMs === "number" ? ` (${ranked.fastestLatencyMs}ms)` : "";
        this.setRunState(runId, signal, {
          phase: "pulling",
          progress: 14,
          message: `已选择最快${isMirror ? "国内加速" : "国际直连"}源 ${ranked.fastestRegistry}${latencySuffix}`,
        });
      }
    }

    let pulledRegistry = "";
    let lastPullErr: unknown = null;

    for (let i = 0; i < candidateRegistries.length; i += 1) {
      this.throwIfRunAborted(runId, signal);
      const candidateReg = candidateRegistries[i]!;
      const isFinalCandidate = i === candidateRegistries.length - 1;
      const hasFallbackRemaining = !isFinalCandidate;
      const stallTimeoutMs =
        this.options.pullStallTimeoutMs ?? (hasFallbackRemaining ? 25_000 : 45_000);
      const minTrickleBps = hasFallbackRemaining ? 16 * 1024 : 0;
      const candidateParsed = withRegistryHost(parsed, candidateReg);
      const candidateFromImage =
        candidateParsed.registry === "registry-1.docker.io"
          ? candidateParsed.repository
          : `${candidateParsed.registry}/${candidateParsed.repository}`;
      const isMirror = candidateReg !== parsed.registry;

      this.setRunState(runId, signal, {
        phase: "pulling",
        progress: 15,
        message: isMirror
          ? `正在通过加速源拉取 ${candidateFromImage}:${candidateParsed.tag}...`
          : `正在拉取 ${candidateFromImage}:${candidateParsed.tag}...`,
      });

      const pullOne = (platform?: string) =>
        dockerPullImage(
          candidateFromImage,
          candidateParsed.tag,
          auth,
          candidateParsed.registry,
          (progress, detail) => {
            this.setRunState(runId, signal, {
              phase: "pulling",
              progress,
              message: detail,
            });
          },
          platform,
          sockPath,
          stallTimeoutMs,
          {
            signal,
            minTrickleBps,
          }
        );

      try {
        await pullOne();
        pulledRegistry = candidateReg;
        break;
      } catch (pullErr) {
        this.throwIfRunAborted(runId, signal);
        if (pullErr instanceof Error && pullErr.name === "AbortError") {
          throw pullErr;
        }
        const msg = pullErr instanceof Error ? pullErr.message : String(pullErr);
        if (/no matching manifest/i.test(msg)) {
          this.setRunState(runId, signal, {
            phase: "pulling",
            progress: 15,
            message: "未找到当前架构镜像，尝试拉取 linux/amd64 版本...",
          });
          try {
            await pullOne("linux/amd64");
            pulledRegistry = candidateReg;
            break;
          } catch (retryErr) {
            this.throwIfRunAborted(runId, signal);
            if (retryErr instanceof Error && retryErr.name === "AbortError") {
              throw retryErr;
            }
            const retryMsg =
              retryErr instanceof Error ? retryErr.message : String(retryErr);
            if (
              this.isBundleUpdateAllowed() &&
              shouldFallbackToBundleOnPullError(retryMsg, candidateParsed.scheme, isFinalCandidate)
            ) {
              this.setRunState(runId, signal, {
                phase: "pulling",
                progress: 15,
                message:
                  "宿主机 Docker 未配置 HTTP 镜像仓库白名单，自动切换为内置安全热更新通道...",
              });
              await this.runBundleUpdate(imageRef, runId, signal);
              return;
            }
            lastPullErr = retryErr;
          }
        } else if (
          this.isBundleUpdateAllowed() &&
          shouldFallbackToBundleOnPullError(msg, candidateParsed.scheme, isFinalCandidate)
        ) {
          this.setRunState(runId, signal, {
            phase: "pulling",
            progress: 15,
            message:
              "宿主机 Docker 未配置 HTTP 镜像仓库白名单，自动切换为内置安全热更新通道...",
          });
          await this.runBundleUpdate(imageRef, runId, signal);
          return;
        } else {
          lastPullErr = pullErr;
        }
      }

      const nextReg = candidateRegistries[i + 1];
      if (nextReg) {
        this.setRunState(runId, signal, {
          phase: "pulling",
          progress: 15,
          message: `镜像源 ${candidateReg} 拉取受阻，正在切换至 ${nextReg}...`,
        });
      }
    }

    this.throwIfRunAborted(runId, signal);
    if (!pulledRegistry) {
      throw lastPullErr instanceof Error
        ? lastPullErr
        : new Error(String(lastPullErr || "拉取镜像失败"));
    }

    if (pulledRegistry !== parsed.registry) {
      const pulledRef = `${pulledRegistry}/${parsed.repository}:${parsed.tag}`;
      if (pulledRef !== `${fromImage}:${parsed.tag}`) {
        await dockerTagImage(pulledRef, fromImage, parsed.tag, sockPath);
        await dockerUntagImage(pulledRef, sockPath);
      }
    }

    this.throwIfRunAborted(runId, signal);
    this.setRunState(runId, signal, {
      phase: "recreating",
      progress: 82,
      message: "镜像拉取完成，正在清理历史热更缓存并准备重建容器...",
    });

    for (const dirName of [
      "app_update",
      "app_update.staging",
      "app_update.tmp",
      "app_update.old",
    ]) {
      await fs.promises
        .rm(path.join(this.dataDir, dirName), { recursive: true, force: true })
        .catch(() => undefined);
    }

    this.throwIfRunAborted(runId, signal);
    await recreateSelfContainerViaHelper({
      container,
      imageRef,
      sockPath,
      onBeforeStartHelper: () => {
        this.setRunState(runId, signal, {
          phase: "restarting",
          progress: 92,
          message: "正在重启 Amicite · 兰言服务，页面将在恢复后自动刷新...",
        });
      },
    });
  }
}
