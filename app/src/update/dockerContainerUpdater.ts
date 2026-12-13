import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import {
  DOCKER_SOCK,
  type DockerContainerInspect,
  type DockerImageInspect,
  type InspectedSelfContainer,
  type RegistryCredentials,
} from "./types.js";

export function dockerRequest<T = unknown>(
  method: string,
  reqPath: string,
  body?: unknown,
  timeoutMs = 15_000,
  sockPath = DOCKER_SOCK
): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath: sockPath,
        path: reqPath,
        method,
        timeout: timeoutMs,
        headers: payload
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
            }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data: unknown = text;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            // keep raw text
          }
          resolve({ status: res.statusCode ?? 0, data: data as T });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Docker API timeout: ${method} ${reqPath}`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function formatPullSize(bytes: number): string {
  if (bytes >= 1024 * 100) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface DockerPullOptions {
  signal?: AbortSignal;
  minTrickleBps?: number;
  trickleGraceMs?: number;
}

export function dockerPullImage(
  fromImage: string,
  tag: string,
  auth: RegistryCredentials | null,
  serverAddress: string,
  onProgress: (progress: number, detail: string) => void,
  platform?: string,
  sockPath = DOCKER_SOCK,
  stallTimeoutMs = 45_000,
  opts?: DockerPullOptions
): Promise<void> {
  return new Promise((resolve, reject) => {
    const signal = opts?.signal;
    if (signal?.aborted) {
      reject(new DOMException("更新已取消", "AbortError"));
      return;
    }

    const platformParam = platform ? `&platform=${encodeURIComponent(platform)}` : "";
    const query = `fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(tag)}${platformParam}`;
    const headers: Record<string, string> = {};
    if (auth?.username && auth?.password) {
      headers["X-Registry-Auth"] = Buffer.from(
        JSON.stringify({
          username: auth.username,
          password: auth.password,
          serveraddress: serverAddress,
        })
      ).toString("base64");
    }
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let trickleTimer: ReturnType<typeof setInterval> | null = null;
    let activeRes: http.IncomingMessage | null = null;
    const clearTimers = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (trickleTimer) {
        clearInterval(trickleTimer);
        trickleTimer = null;
      }
    };
    const cleanupAbort = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupAbort();
      resolve();
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupAbort();
      reject(err);
    };
    const onAbort = () => {
      const abortErr = new DOMException("更新已取消", "AbortError");
      activeRes?.destroy(abortErr);
      req.destroy(abortErr);
      finishReject(abortErr as unknown as Error);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const req = http.request(
      {
        socketPath: sockPath,
        path: `/images/create?${query}`,
        method: "POST",
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      },
      (res) => {
        activeRes = res;
        const clearStallOnly = () => {
          if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
          }
        };
        const armStallTimer = () => {
          clearStallOnly();
          if (stallTimeoutMs <= 0) return;
          stallTimer = setTimeout(() => {
            const err = new Error(
              `拉取镜像响应超时 (${Math.round(stallTimeoutMs / 1000)}s 无有效下载进度)`
            );
            res.destroy(err);
            req.destroy(err);
            finishReject(err);
          }, stallTimeoutMs);
        };
        armStallTimer();

        if ((res.statusCode ?? 500) >= 400) {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => {
            armStallTimer();
            chunks.push(c);
          });
          res.on("end", () => {
            finishReject(
              new Error(
                `Docker 拉取镜像失败 (HTTP ${res.statusCode}): ${Buffer.concat(chunks).toString("utf8").slice(0, 240)}`
              )
            );
          });
          res.on("error", (err) => finishReject(err instanceof Error ? err : new Error(String(err))));
          return;
        }

        const layerStates = new Map<
          string,
          { status: string; current: number; total: number; downloadedBytes: number; done: boolean }
        >();
        const milestoneStages = new Map<string, string>();
        let buffer = "";
        const pullStartedAt = Date.now();
        let lastStallResetBytes = 0;
        let lastObservedCumulativeBytes = 0;
        let speedWindowStartAt = pullStartedAt;
        let speedWindowStartBytes = 0;
        let smoothedSpeedBps = 0;

        const minTrickleBps = opts?.minTrickleBps ?? 0;
        const trickleGraceMs = opts?.trickleGraceMs ?? 15_000;
        let trickleWindowAt = pullStartedAt;
        let trickleWindowBytes = 0;

        if (minTrickleBps > 0 && stallTimeoutMs > 0) {
          trickleTimer = setInterval(() => {
            if (settled) return;
            const now = Date.now();
            if (now - pullStartedAt < trickleGraceMs) {
              trickleWindowAt = now;
              trickleWindowBytes = lastObservedCumulativeBytes;
              return;
            }
            let hasActiveDownload = false;
            for (const item of layerStates.values()) {
              if (!item.done && item.status.includes("downloading")) {
                hasActiveDownload = true;
                break;
              }
            }
            if (!hasActiveDownload) {
              trickleWindowAt = now;
              trickleWindowBytes = lastObservedCumulativeBytes;
              return;
            }
            const windowMs = now - trickleWindowAt;
            if (windowMs >= 5_000) {
              const deltaBytes = Math.max(0, lastObservedCumulativeBytes - trickleWindowBytes);
              const bps = (deltaBytes * 1000) / windowMs;
              if (bps < minTrickleBps) {
                const err = new Error(
                  `镜像下载速度过慢 (${Math.round(bps / 1024)} KB/s)，切换备用镜像源`
                );
                res.destroy(err);
                req.destroy(err);
                finishReject(err);
                return;
              }
              trickleWindowAt = now;
              trickleWindowBytes = lastObservedCumulativeBytes;
            }
          }, 2_000);
          trickleTimer.unref?.();
        }

        const processNdjsonLine = (trimmed: string): boolean => {
          try {
            const evt = JSON.parse(trimmed) as {
              id?: string;
              status?: string;
              error?: string;
              progressDetail?: { current?: number; total?: number };
            };
            if (evt.error) {
              res.destroy();
              req.destroy();
              finishReject(new Error(evt.error));
              return false;
            }

            const rawStatus = (evt.status ?? "").trim();
            const lowerStatus = rawStatus.toLowerCase();
            const evtCur =
              typeof evt.progressDetail?.current === "number" &&
              Number.isFinite(evt.progressDetail.current)
                ? Math.max(0, evt.progressDetail.current)
                : 0;
            const evtTot =
              typeof evt.progressDetail?.total === "number" &&
              Number.isFinite(evt.progressDetail.total)
                ? Math.max(0, evt.progressDetail.total)
                : 0;

            if (evt.id) {
              const prev = layerStates.get(evt.id) ?? {
                status: "",
                current: 0,
                total: 0,
                downloadedBytes: 0,
                done: false,
              };
              prev.status = lowerStatus;
              if (evtTot > 0) prev.total = evtTot;
              if (lowerStatus.includes("pull complete") || lowerStatus.includes("already exists")) {
                prev.done = true;
                if (prev.total > 0) {
                  prev.current = prev.total;
                  prev.downloadedBytes = Math.max(prev.downloadedBytes, prev.total);
                }
              } else if (
                lowerStatus.includes("download complete") ||
                lowerStatus.includes("verifying checksum")
              ) {
                if (prev.total > 0) {
                  prev.current = prev.total;
                  prev.downloadedBytes = Math.max(prev.downloadedBytes, prev.total);
                }
              } else if (lowerStatus.includes("extracting")) {
                if (evtTot > 0) {
                  prev.current = evtCur;
                  prev.downloadedBytes = Math.max(prev.downloadedBytes, evtTot);
                }
              } else if (evtCur > 0 || evtTot > 0) {
                prev.current = evtCur;
                prev.downloadedBytes = Math.max(prev.downloadedBytes, evtCur);
              }
              layerStates.set(evt.id, prev);
            }

            let doneCount = 0;
            let partialSum = 0;
            let cumulativeDownloadedBytes = 0;
            let cumulativeTotalBytes = 0;
            for (const item of layerStates.values()) {
              cumulativeDownloadedBytes += item.downloadedBytes;
              if (item.total > 0) cumulativeTotalBytes += item.total;
              if (item.done) {
                doneCount += 1;
              } else if (item.total > 0 && item.current > 0) {
                partialSum += Math.min(0.99, item.current / item.total);
              }
            }
            lastObservedCumulativeBytes = cumulativeDownloadedBytes;

            // Only reset byte-stall timer when bytes advance >= 16 KB or layer hits a milestone stage
            let shouldResetStall = cumulativeDownloadedBytes - lastStallResetBytes >= 16 * 1024;
            if (shouldResetStall) {
              lastStallResetBytes = cumulativeDownloadedBytes;
            }
            if (evt.id && lowerStatus) {
              const milestone = lowerStatus.includes("pull complete")
                ? "pull_complete"
                : lowerStatus.includes("already exists")
                  ? "already_exists"
                  : lowerStatus.includes("extracting")
                    ? "extracting"
                    : lowerStatus.includes("download complete")
                      ? "download_complete"
                      : "";
              if (milestone && milestoneStages.get(evt.id) !== milestone) {
                milestoneStages.set(evt.id, milestone);
                shouldResetStall = true;
              }
            }
            if (shouldResetStall) {
              armStallTimer();
            }

            const now = Date.now();
            const speedWindowMs = now - speedWindowStartAt;
            if (cumulativeDownloadedBytes > speedWindowStartBytes && speedWindowMs >= 400) {
              const instSpeed =
                ((cumulativeDownloadedBytes - speedWindowStartBytes) * 1000) / speedWindowMs;
              smoothedSpeedBps =
                smoothedSpeedBps > 0
                  ? Math.round(smoothedSpeedBps * 0.6 + instSpeed * 0.4)
                  : Math.round(instSpeed);
              speedWindowStartAt = now;
              speedWindowStartBytes = cumulativeDownloadedBytes;
            } else if (
              smoothedSpeedBps === 0 &&
              cumulativeDownloadedBytes >= 16 * 1024 &&
              now - pullStartedAt >= 200
            ) {
              smoothedSpeedBps = Math.round(
                (cumulativeDownloadedBytes * 1000) / Math.max(1, now - pullStartedAt)
              );
            }

            let pct = 20;
            if (layerStates.size > 0) {
              pct = Math.max(
                15,
                Math.min(75, 15 + Math.round(((doneCount + partialSum) / layerStates.size) * 60))
              );
            }

            const baseDetail = rawStatus
              ? `${rawStatus}${evt.id ? ` (${evt.id})` : ""}`
              : "正在拉取镜像层...";
            const dispCur = evtTot > 0 ? evtCur : cumulativeDownloadedBytes;
            const dispTot = evtTot > 0 ? evtTot : cumulativeTotalBytes;
            const detailParts = [baseDetail];
            if (dispCur > 0 && dispTot > 0) {
              detailParts.push(`${formatPullSize(dispCur)} / ${formatPullSize(dispTot)}`);
            } else if (dispCur > 0) {
              detailParts.push(formatPullSize(dispCur));
            }
            if (smoothedSpeedBps > 0 && lowerStatus.includes("downloading")) {
              detailParts.push(`${formatPullSize(smoothedSpeedBps)}/s`);
            }
            onProgress(pct, detailParts.join(" · "));
          } catch {
            // ignore partial json line
          }
          return true;
        };

        res.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            if (!processNdjsonLine(trimmed)) return;
          }
        });

        res.on("end", () => {
          const trailing = buffer.trim();
          buffer = "";
          if (trailing && !processNdjsonLine(trailing)) {
            return;
          }
          finishResolve();
        });
        res.on("error", (err) => finishReject(err instanceof Error ? err : new Error(String(err))));
      }
    );
    if (stallTimeoutMs > 0) {
      stallTimer = setTimeout(() => {
        const err = new Error(`连接 Docker 拉取镜像超时 (${Math.round(stallTimeoutMs / 1000)}s)`);
        req.destroy(err);
        finishReject(err);
      }, stallTimeoutMs);
    }
    req.on("error", (err) => finishReject(err instanceof Error ? err : new Error(String(err))));
    req.end();
  });
}

export async function dockerTagImage(
  sourceImageRef: string,
  targetRepo: string,
  targetTag: string,
  sockPath = DOCKER_SOCK
): Promise<void> {
  const res = await dockerRequest<{ message?: string }>(
    "POST",
    `/images/${encodeURIComponent(sourceImageRef)}/tag?repo=${encodeURIComponent(targetRepo)}&tag=${encodeURIComponent(targetTag)}`,
    undefined,
    15_000,
    sockPath
  );
  if (res.status >= 300) {
    throw new Error(
      `标记镜像别名失败 (HTTP ${res.status}): ${res.data?.message || ""}`
    );
  }
}

export async function dockerUntagImage(
  imageRef: string,
  sockPath = DOCKER_SOCK
): Promise<void> {
  await dockerRequest(
    "DELETE",
    `/images/${encodeURIComponent(imageRef)}?noprune=1`,
    undefined,
    10_000,
    sockPath
  ).catch(() => undefined);
}

export async function inspectSelfContainer(
  sockPath = DOCKER_SOCK
): Promise<InspectedSelfContainer | null> {
  if (!fs.existsSync(sockPath)) return null;
  const hostname = os.hostname().trim();
  const candidates = [
    hostname,
    process.env.AMICITE_CONTAINER_NAME || "amicite-app",
  ].filter(Boolean);

  let container: DockerContainerInspect | null = null;
  for (const idOrName of candidates) {
    try {
      const res = await dockerRequest<DockerContainerInspect>(
        "GET",
        `/containers/${encodeURIComponent(idOrName)}/json`,
        undefined,
        15_000,
        sockPath
      );
      if (res.status === 200 && res.data?.Id) {
        container = res.data;
        break;
      }
    } catch {
      // try next candidate
    }
  }
  if (!container) return null;

  let image: DockerImageInspect | null = null;
  try {
    const imgRes = await dockerRequest<DockerImageInspect>(
      "GET",
      `/images/${encodeURIComponent(container.Image)}/json`,
      undefined,
      15_000,
      sockPath
    );
    if (imgRes.status === 200 && imgRes.data?.Id) {
      image = imgRes.data;
    }
  } catch {
    // ignore image inspect failure
  }
  return { container, image };
}

export function buildUpdaterHelperScript(
  oldContainerId: string,
  newConfig: Record<string, unknown>,
  containerName: string,
  sockPath = DOCKER_SOCK
): string {
  const payloadJson = JSON.stringify(newConfig);
  return `
const http = require("node:http");
const sock = ${JSON.stringify(sockPath)};
const oldId = ${JSON.stringify(oldContainerId)};
const name = ${JSON.stringify(containerName)};
const payload = ${payloadJson};

function req(method, path, body) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? JSON.stringify(body) : undefined;
    const r = http.request({
      socketPath: sock,
      path,
      method,
      headers: raw ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw) } : undefined
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    r.on("error", reject);
    if (raw) r.write(raw);
    r.end();
  });
}

(async () => {
  await new Promise((r) => setTimeout(r, 1200));
  const stopRes = await req("POST", "/containers/" + encodeURIComponent(oldId) + "/stop?t=10").catch((err) => {
    console.warn("[amicite-updater] stop old container failed:", oldId, err && err.message ? err.message : err);
    return null;
  });
  if (stopRes && stopRes.status >= 300 && stopRes.status !== 304 && stopRes.status !== 404) {
    console.warn("[amicite-updater] stop old container returned non-2xx:", oldId, stopRes.status, stopRes.body);
  }
  const delRes = await req("DELETE", "/containers/" + encodeURIComponent(oldId) + "?force=true").catch((err) => {
    console.warn("[amicite-updater] remove old container failed:", oldId, err && err.message ? err.message : err);
    return null;
  });
  if (delRes && delRes.status >= 300 && delRes.status !== 404) {
    console.warn("[amicite-updater] remove old container returned non-2xx:", oldId, delRes.status, delRes.body);
  }
  const created = await req("POST", "/containers/create?name=" + encodeURIComponent(name), payload);
  if (created.status >= 300) {
    console.error("[amicite-updater] create failed:", created.status, created.body);
    process.exit(1);
  }
  const parsed = JSON.parse(created.body || "{}");
  const started = await req("POST", "/containers/" + encodeURIComponent(parsed.Id) + "/start");
  if (started.status >= 300) {
    console.error("[amicite-updater] start failed:", started.status, started.body);
    process.exit(1);
  }
  process.exit(0);
})().catch((err) => {
  console.error("[amicite-updater] error:", err);
  process.exit(1);
});
`.trim();
}

const IMAGE_BAKED_ENV_KEYS = new Set([
  "AMICITE_VERSION",
  "AMICITE_VCS_REF",
  "AMICITE_BUILD_DATE",
  "AMICITE_IMAGE_SOURCE",
  "AMICITE_UPDATE_ACTIVE",
  "AMICITE_UPDATE_DIGEST",
]);

export function sanitizeInheritedContainerEnv(
  envList: string[] | undefined
): string[] {
  if (!Array.isArray(envList)) return [];
  return envList.filter((entry) => {
    const eqIdx = entry.indexOf("=");
    const key = (eqIdx >= 0 ? entry.slice(0, eqIdx) : entry).trim();
    return Boolean(key) && !IMAGE_BAKED_ENV_KEYS.has(key);
  });
}

export function sanitizeInheritedContainerLabels(
  labels: Record<string, string> | undefined
): Record<string, string> {
  if (!labels || typeof labels !== "object") return {};
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels)) {
    if (k.startsWith("org.opencontainers.image.")) continue;
    cleaned[k] = v;
  }
  return cleaned;
}

export function sanitizeInheritedHostConfig(
  hostConfig: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!hostConfig || typeof hostConfig !== "object") return {};
  const cloned: Record<string, unknown> = { ...hostConfig };
  if (Array.isArray(cloned.Binds)) {
    cloned.Binds = cloned.Binds.map((bind) => {
      if (typeof bind !== "string") return bind;
      return bind.replace(/:(\/protocol-shares):ro$/i, ":$1");
    });
  }
  return cloned;
}

export async function restartProtocolContainerIfPresent(
  sockPath = DOCKER_SOCK
): Promise<boolean> {
  if (!fs.existsSync(sockPath)) return false;
  const directCandidates = [
    process.env.AMICITE_PROTOCOL_CONTAINER_NAME || "amicite-protocol",
  ];
  for (const name of directCandidates) {
    if (!name) continue;
    try {
      const res = await dockerRequest(
        "POST",
        `/containers/${encodeURIComponent(name)}/restart?t=3`,
        undefined,
        12_000,
        sockPath
      );
      if (res.status >= 200 && res.status < 300) {
        return true;
      }
    } catch {
      // fall through to container list discovery
    }
  }

  try {
    const listRes = await dockerRequest<
      Array<{ Id?: string; Names?: string[]; Image?: string }>
    >("GET", "/containers/json", undefined, 8000, sockPath);
    if (listRes.status === 200 && Array.isArray(listRes.data)) {
      const hit = listRes.data.find((c) => {
        const names = Array.isArray(c.Names) ? c.Names.join(" ") : "";
        const img = typeof c.Image === "string" ? c.Image : "";
        return (
          /amicite[-_]protocol/i.test(names) || /amicite[-:]protocol/i.test(img)
        );
      });
      if (hit?.Id) {
        const res = await dockerRequest(
          "POST",
          `/containers/${encodeURIComponent(hit.Id)}/restart?t=3`,
          undefined,
          12_000,
          sockPath
        );
        return res.status >= 200 && res.status < 300;
      }
    }
  } catch {
    // ignore docker socket discovery errors
  }
  return false;
}

export async function recreateSelfContainerViaHelper(params: {
  container: DockerContainerInspect;
  imageRef: string;
  sockPath: string;
  onBeforeStartHelper: () => void;
}): Promise<void> {
  const { container, imageRef, sockPath, onBeforeStartHelper } = params;
  const containerName = container.Name.replace(/^\/+/, "") || "amicite-app";
  const networkMode =
    typeof container.HostConfig?.NetworkMode === "string"
      ? container.HostConfig.NetworkMode
      : "";
  const skipEndpointsConfig =
    networkMode === "host" ||
    networkMode === "none" ||
    networkMode.startsWith("container:");
  const networks = container.NetworkSettings?.Networks ?? {};
  const endpointsConfig: Record<string, Record<string, unknown>> = {};
  if (!skipEndpointsConfig) {
    for (const [netName, netCfg] of Object.entries(networks)) {
      endpointsConfig[netName] = {
        Aliases: Array.isArray(netCfg.Aliases) ? netCfg.Aliases : undefined,
      };
    }
  }

  const newContainerPayload: Record<string, unknown> = {
    Image: imageRef,
    Env: sanitizeInheritedContainerEnv(container.Config?.Env),
    Cmd: container.Config?.Cmd ?? undefined,
    Labels: sanitizeInheritedContainerLabels(container.Config?.Labels),
    ExposedPorts: container.Config?.ExposedPorts ?? undefined,
    HostConfig: sanitizeInheritedHostConfig(container.HostConfig),
    NetworkingConfig:
      !skipEndpointsConfig && Object.keys(endpointsConfig).length > 0
        ? { EndpointsConfig: endpointsConfig }
        : undefined,
  };

  const helperScript = buildUpdaterHelperScript(
    container.Id,
    newContainerPayload,
    containerName,
    sockPath
  );
  const helperName = `amicite-updater-${Date.now()}`;
  const helperRes = await dockerRequest<{ Id?: string; message?: string }>(
    "POST",
    `/containers/create?name=${encodeURIComponent(helperName)}`,
    {
      Image: imageRef,
      Entrypoint: ["node", "-e", helperScript],
      HostConfig: {
        AutoRemove: true,
        Binds: [`${sockPath}:${sockPath}`],
      },
    },
    15_000,
    sockPath
  );

  if (helperRes.status >= 300 || !helperRes.data?.Id) {
    throw new Error(
      `创建更新辅助容器失败 (HTTP ${helperRes.status}): ${helperRes.data?.message || ""}`
    );
  }

  onBeforeStartHelper();

  const startRes = await dockerRequest<{ message?: string }>(
    "POST",
    `/containers/${encodeURIComponent(helperRes.data.Id)}/start`,
    undefined,
    15_000,
    sockPath
  );
  if (startRes.status >= 300) {
    throw new Error(
      `启动更新辅助容器失败 (HTTP ${startRes.status}): ${startRes.data?.message || ""}`
    );
  }
}
