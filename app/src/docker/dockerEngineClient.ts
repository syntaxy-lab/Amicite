import fs from "node:fs";
import http from "node:http";
import { readUpdateRuntimeEnv } from "../core/config.js";

export const DOCKER_SOCK = "/var/run/docker.sock";

export interface DockerContainerInspect {
  Id: string;
  Name: string;
  Image: string;
  Config?: {
    Image?: string;
    Env?: string[];
    Cmd?: string[] | null;
    Labels?: Record<string, string>;
    ExposedPorts?: Record<string, Record<string, never>>;
  };
  HostConfig?: Record<string, unknown>;
  NetworkSettings?: {
    Networks?: Record<string, Record<string, unknown>>;
  };
}

export interface DockerImageInspect {
  Id: string;
  Created?: string;
  RepoDigests?: string[];
}

export interface InspectedSelfContainer {
  container: DockerContainerInspect;
  image: DockerImageInspect | null;
}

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

export async function restartProtocolContainerIfPresent(
  sockPath = DOCKER_SOCK
): Promise<boolean> {
  if (!fs.existsSync(sockPath)) return false;
  const { protocolContainerName } = readUpdateRuntimeEnv();
  const directCandidates = [protocolContainerName || "amicite-protocol"];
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
