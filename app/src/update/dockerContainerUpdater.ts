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

export function dockerPullImage(
  fromImage: string,
  tag: string,
  auth: RegistryCredentials | null,
  serverAddress: string,
  onProgress: (progress: number, detail: string) => void,
  platform?: string,
  sockPath = DOCKER_SOCK,
  stallTimeoutMs = 45_000
): Promise<void> {
  return new Promise((resolve, reject) => {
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
    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      clearStallTimer();
      resolve();
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearStallTimer();
      reject(err);
    };
    const req = http.request(
      {
        socketPath: sockPath,
        path: `/images/create?${query}`,
        method: "POST",
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      },
      (res) => {
        const armStallTimer = () => {
          clearStallTimer();
          if (stallTimeoutMs <= 0) return;
          stallTimer = setTimeout(() => {
            const err = new Error(`拉取镜像响应超时 (${Math.round(stallTimeoutMs / 1000)}s 无数据返回)`);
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

        const layerStates = new Map<string, { current: number; total: number; done: boolean }>();
        let buffer = "";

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
            if (evt.id) {
              const prev = layerStates.get(evt.id) ?? {
                current: 0,
                total: 0,
                done: false,
              };
              const st = (evt.status ?? "").toLowerCase();
              if (st.includes("complete") || st.includes("already exists")) {
                prev.done = true;
                if (prev.total > 0) prev.current = prev.total;
              } else if (evt.progressDetail?.total) {
                prev.total = evt.progressDetail.total;
                prev.current = evt.progressDetail.current ?? prev.current;
              }
              layerStates.set(evt.id, prev);
            }
            let pct = 20;
            if (layerStates.size > 0) {
              let doneCount = 0;
              for (const item of layerStates.values()) {
                if (item.done) doneCount += 1;
              }
              pct = 15 + Math.round((doneCount / layerStates.size) * 60);
            }
            const detail = evt.status
              ? `${evt.status}${evt.id ? ` (${evt.id})` : ""}`
              : "正在拉取镜像层...";
            onProgress(Math.min(75, pct), detail);
          } catch {
            // ignore partial json line
          }
          return true;
        };

        res.on("data", (chunk: Buffer) => {
          armStallTimer();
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
