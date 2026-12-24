import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { dockerPullImage } from "../src/update/dockerContainerUpdater.js";
import {
  fetchRemoteRegistryInfo,
  normalizeMirrorHost,
  parseImageRef,
  probeAndRankRegistries,
  resolveCandidateRegistries,
} from "../src/update/registryClient.js";
import { SelfUpdateManager, shouldFallbackToBundleOnPullError } from "../src/update/selfUpdate.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

function makeTempDir(prefix = "amicite-mirror-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function saveAndRestoreEnv(keys: string[]) {
  const snapshot = new Map<string, string | undefined>();
  for (const key of keys) {
    snapshot.set(key, process.env[key]);
  }
  return () => {
    for (const [key, val] of snapshot.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  };
}

afterEach(async () => {
  for (const srv of activeServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GHCR mirror resolution and self-update fallback", () => {
  it("normalizes mirror hosts from bare host, URL, or registry prefix", () => {
    assert.equal(normalizeMirrorHost("ghcr.1ms.run"), "ghcr.1ms.run");
    assert.equal(
      normalizeMirrorHost("https://ghcr.nju.edu.cn/syntaxy-lab/"),
      "ghcr.nju.edu.cn"
    );
    assert.equal(normalizeMirrorHost("http://192.168.1.50:5000/ns"), "192.168.1.50:5000");
    assert.equal(normalizeMirrorHost(""), "");
  });

  it("resolves default, preferred, disabled, and private registry candidates", () => {
    const restore = saveAndRestoreEnv([
      "AMICITE_REGISTRY_MIRRORS",
      "AMICITE_IMAGE_MIRROR",
      "IMAGE_MIRROR",
      "AMICITE_REGISTRY_USERNAME",
      "AMICITE_REGISTRY_PASSWORD",
    ]);
    try {
      delete process.env.AMICITE_REGISTRY_MIRRORS;
      delete process.env.AMICITE_IMAGE_MIRROR;
      delete process.env.IMAGE_MIRROR;
      delete process.env.AMICITE_REGISTRY_USERNAME;
      delete process.env.AMICITE_REGISTRY_PASSWORD;

      const ghcrRef = parseImageRef("ghcr.io/syntaxy-lab/amicite-app:latest");
      assert.deepEqual(resolveCandidateRegistries(ghcrRef, null), [
        "ghcr.io",
        "ghcr.dockerproxy.net",
        "ghcr.milu.moe",
        "ghcr.1ms.run",
        "ghcr.m.daocloud.io",
        "ghcr.nju.edu.cn",
      ]);

      const mirrorRef = parseImageRef("ghcr.1ms.run/syntaxy-lab/amicite-app:latest");
      assert.deepEqual(resolveCandidateRegistries(mirrorRef, null), [
        "ghcr.1ms.run",
        "ghcr.dockerproxy.net",
        "ghcr.milu.moe",
        "ghcr.m.daocloud.io",
        "ghcr.nju.edu.cn",
        "ghcr.io",
      ]);

      process.env.AMICITE_IMAGE_MIRROR = "https://ghcr.nju.edu.cn/syntaxy-lab";
      assert.deepEqual(resolveCandidateRegistries(ghcrRef, null), [
        "ghcr.nju.edu.cn",
        "ghcr.io",
        "ghcr.dockerproxy.net",
        "ghcr.milu.moe",
        "ghcr.1ms.run",
        "ghcr.m.daocloud.io",
      ]);
      delete process.env.AMICITE_IMAGE_MIRROR;

      process.env.AMICITE_REGISTRY_MIRRORS = "none";
      assert.deepEqual(resolveCandidateRegistries(ghcrRef, null), ["ghcr.io"]);
      delete process.env.AMICITE_REGISTRY_MIRRORS;

      const privateRef = parseImageRef("registry.example.com/team/amicite-app:latest");
      assert.deepEqual(resolveCandidateRegistries(privateRef, null), [
        "registry.example.com",
      ]);

      assert.deepEqual(
        resolveCandidateRegistries(ghcrRef, { username: "u", password: "p" }),
        ["ghcr.io"]
      );
    } finally {
      restore();
    }
  });

  it("falls back to domestic mirror when ghcr.io fails or returns non-JSON challenge", async () => {
    const restore = saveAndRestoreEnv([
      "AMICITE_REGISTRY_MIRRORS",
      "AMICITE_IMAGE_MIRROR",
      "IMAGE_MIRROR",
    ]);
    const originalFetch = globalThis.fetch;
    const requestedUrls: Array<{ url: string; ua: string }> = [];

    try {
      delete process.env.AMICITE_IMAGE_MIRROR;
      delete process.env.IMAGE_MIRROR;
      process.env.AMICITE_REGISTRY_MIRRORS = "ghcr.1ms.run,ghcr.nju.edu.cn";

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        requestedUrls.push({ url, ua: headers.get("user-agent") || "" });

        if (url.startsWith("https://ghcr.io/")) {
          throw new Error("connect ETIMEDOUT ghcr.io:443");
        }
        if (url.startsWith("https://ghcr.1ms.run/v2/syntaxy-lab/amicite-app/manifests/")) {
          return new Response("<!DOCTYPE html><html>challenge</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        if (url === "https://ghcr.nju.edu.cn/v2/syntaxy-lab/amicite-app/manifests/latest") {
          return new Response(
            JSON.stringify({
              config: { digest: "sha256:cfg123" },
              layers: [{ digest: "sha256:layer123", size: 1024 }],
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/vnd.oci.image.manifest.v1+json",
                "docker-content-digest": "sha256:manifest123",
              },
            }
          );
        }
        if (decodeURIComponent(url) === "https://ghcr.nju.edu.cn/v2/syntaxy-lab/amicite-app/blobs/sha256:cfg123") {
          return new Response(
            JSON.stringify({
              created: "2026-12-13T00:00:00Z",
              config: {
                Labels: {
                  "org.opencontainers.image.version": "1.1.18",
                  "org.opencontainers.image.revision": "abc1234",
                },
              },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            }
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const parsed = parseImageRef("ghcr.io/syntaxy-lab/amicite-app:latest");
      const info = await fetchRemoteRegistryInfo(parsed, null);
      assert.equal(info.resolvedRegistry, "ghcr.nju.edu.cn");
      assert.equal(info.version, "1.1.18");
      assert.equal(info.vcsRef, "abc1234");
      assert.equal(info.digest, "sha256:manifest123");
      assert.ok(requestedUrls.every((r) => r.ua.startsWith("docker/")));
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("pulls from mirror via docker socket, re-tags to original imageRef, and recreates container", async () => {
    const restore = saveAndRestoreEnv([
      "AMICITE_REGISTRY_MIRRORS",
      "AMICITE_IMAGE_MIRROR",
      "IMAGE_MIRROR",
    ]);
    const originalFetch = globalThis.fetch;
    const tempDir = makeTempDir();
    const sockPath = path.join(tempDir, "docker.sock");
    const calls: string[] = [];
    let createdHelperImage = "";

    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        calls.push(`${req.method} ${reqUrl}`);

        if (req.method === "GET" && reqUrl.startsWith("/containers/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              Id: "container-123",
              Name: "/amicite-app",
              Image: "sha256:oldimage",
              Config: {
                Image: "ghcr.io/syntaxy-lab/amicite-app:latest",
                Env: ["WX_ADDR=:20385"],
              },
              HostConfig: { NetworkMode: "host" },
              NetworkSettings: { Networks: {} },
            })
          );
          return;
        }
        if (req.method === "GET" && reqUrl.startsWith("/images/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              Id: "sha256:oldimage",
              Created: "2026-12-01T00:00:00Z",
              RepoDigests: ["ghcr.io/syntaxy-lab/amicite-app@sha256:olddigest"],
            })
          );
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/images/create?")) {
          const parsedUrl = new URL(`http://localhost${reqUrl}`);
          const fromImage = parsedUrl.searchParams.get("fromImage") || "";
          if (fromImage.startsWith("ghcr.io/")) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ message: "i/o timeout reaching ghcr.io" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(`${JSON.stringify({ id: "layer1", status: "Pull complete" })}\n`);
          return;
        }
        if (req.method === "POST" && reqUrl.includes("/tag?")) {
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "DELETE" && reqUrl.startsWith("/images/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/containers/create?")) {
          const parsedBody = JSON.parse(bodyStr || "{}") as { Image?: string };
          createdHelperImage = parsedBody.Image || "";
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "helper-456" }));
          return;
        }
        if (req.method === "POST" && reqUrl === "/containers/helper-456/start") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    try {
      delete process.env.AMICITE_IMAGE_MIRROR;
      delete process.env.IMAGE_MIRROR;
      process.env.AMICITE_REGISTRY_MIRRORS = "ghcr.1ms.run";

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://ghcr.io/")) {
          throw new Error("connect ETIMEDOUT ghcr.io:443");
        }
        if (url === "https://ghcr.1ms.run/v2/syntaxy-lab/amicite-app/manifests/latest") {
          return new Response(
            JSON.stringify({
              config: { digest: "sha256:cfgnew" },
              layers: [{ digest: "sha256:layernew", size: 100 }],
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/vnd.oci.image.manifest.v1+json",
                "docker-content-digest": "sha256:newdigest",
              },
            }
          );
        }
        if (decodeURIComponent(url) === "https://ghcr.1ms.run/v2/syntaxy-lab/amicite-app/blobs/sha256:cfgnew") {
          return new Response(
            JSON.stringify({
              created: "2026-12-13T00:00:00Z",
              config: { Labels: { "org.opencontainers.image.version": "1.1.18" } },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url === "https://ghcr.nju.edu.cn/v2/syntaxy-lab/amicite-app/manifests/latest") {
          await new Promise((r) => setTimeout(r, 40));
          return new Response(
            JSON.stringify({ config: { digest: "sha256:cfgnew" }, layers: [] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const manager = new SelfUpdateManager("1.1.17", tempDir, () => null, {
        dockerSockPath: sockPath,
        pullStallTimeoutMs: 5_000,
      });

      const check = await manager.checkForUpdates();
      assert.equal(check.has_update, true);
      assert.equal(check.remote?.version, "1.1.18");

      const started = await manager.startUpdate();
      assert.equal(started.started, true);

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const st = manager.getStatus();
        if (st.phase === "restarting" || st.phase === "error") break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const finalStatus = manager.getStatus();
      assert.equal(finalStatus.phase, "restarting", finalStatus.error || finalStatus.message);
      assert.equal(createdHelperImage, "ghcr.io/syntaxy-lab/amicite-app:latest");
      assert.ok(
        calls.some((c) =>
          c.startsWith("POST /images/create?fromImage=ghcr.1ms.run%2Fsyntaxy-lab%2Famicite-app")
        )
      );
      assert.ok(
        calls.some((c) =>
          c.includes("/tag?repo=ghcr.io%2Fsyntaxy-lab%2Famicite-app&tag=latest")
        )
      );
      assert.ok(
        calls.some((c) =>
          c.startsWith("DELETE /images/ghcr.1ms.run%2Fsyntaxy-lab%2Famicite-app%3Alatest")
        )
      );
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("retries remaining https candidates when an https mirror returns HTTP response to HTTPS client, and handles trailing NDJSON", async () => {
    assert.equal(
      shouldFallbackToBundleOnPullError(
        "http: server gave HTTP response to HTTPS client",
        "https",
        false
      ),
      false
    );
    assert.equal(
      shouldFallbackToBundleOnPullError(
        "http: server gave HTTP response to HTTPS client",
        "https",
        true
      ),
      true
    );
    assert.equal(
      shouldFallbackToBundleOnPullError(
        "http: server gave HTTP response to HTTPS client",
        "http",
        false
      ),
      true
    );
    assert.equal(
      shouldFallbackToBundleOnPullError(
        'Docker 拉取镜像失败 (HTTP 500): {"message":"received unexpected HTTP status: 502 Bad Gateway"}',
        "https",
        false
      ),
      false
    );
    assert.equal(
      shouldFallbackToBundleOnPullError(
        'Docker 拉取镜像失败 (HTTP 500): {"message":"received unexpected HTTP status: 502 Bad Gateway"}',
        "https",
        true
      ),
      true
    );

    const restore = saveAndRestoreEnv([
      "AMICITE_REGISTRY_MIRRORS",
      "AMICITE_IMAGE_MIRROR",
      "IMAGE_MIRROR",
    ]);
    const originalFetch = globalThis.fetch;
    const tempDir = makeTempDir();
    const sockPath = path.join(tempDir, "docker.sock");
    const pullAttempts: string[] = [];

    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET" && reqUrl.startsWith("/containers/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              Id: "container-123",
              Name: "/amicite-app",
              Image: "sha256:oldimage",
              Config: {
                Image: "ghcr.io/syntaxy-lab/amicite-app:latest",
                Env: ["WX_ADDR=:20385"],
              },
              HostConfig: { NetworkMode: "host" },
              NetworkSettings: { Networks: {} },
            })
          );
          return;
        }
        if (req.method === "GET" && reqUrl.startsWith("/images/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              Id: "sha256:oldimage",
              Created: "2026-12-01T00:00:00Z",
              RepoDigests: ["ghcr.io/syntaxy-lab/amicite-app@sha256:olddigest"],
            })
          );
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/images/create?")) {
          const parsedUrl = new URL(`http://localhost${reqUrl}`);
          const fromImage = parsedUrl.searchParams.get("fromImage") || "";
          pullAttempts.push(fromImage);
          if (fromImage.startsWith("ghcr.1ms.run/")) {
            // Simulate NDJSON error without trailing newline on misbehaving https mirror
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Get \"https://ghcr.1ms.run/v2/\": http: server gave HTTP response to HTTPS client",
              })
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "layer1", status: "Pull complete" }));
          return;
        }
        if (req.method === "POST" && reqUrl.includes("/tag?")) {
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "DELETE" && reqUrl.startsWith("/images/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/containers/create?")) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "helper-789" }));
          return;
        }
        if (req.method === "POST" && reqUrl === "/containers/helper-789/start") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    try {
      delete process.env.AMICITE_IMAGE_MIRROR;
      delete process.env.IMAGE_MIRROR;
      process.env.AMICITE_REGISTRY_MIRRORS = "ghcr.1ms.run,ghcr.nju.edu.cn";

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://ghcr.1ms.run/v2/syntaxy-lab/amicite-app/manifests/latest") {
          return new Response(
            JSON.stringify({
              config: { digest: "sha256:cfgnew" },
              layers: [{ digest: "sha256:layernew", size: 100 }],
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/vnd.oci.image.manifest.v1+json",
                "docker-content-digest": "sha256:newdigest",
              },
            }
          );
        }
        if (decodeURIComponent(url) === "https://ghcr.1ms.run/v2/syntaxy-lab/amicite-app/blobs/sha256:cfgnew") {
          return new Response(
            JSON.stringify({
              created: "2026-12-13T00:00:00Z",
              config: { Labels: { "org.opencontainers.image.version": "1.1.18" } },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url === "https://ghcr.nju.edu.cn/v2/syntaxy-lab/amicite-app/manifests/latest") {
          await new Promise((r) => setTimeout(r, 40));
          return new Response(
            JSON.stringify({ config: { digest: "sha256:cfgnew" }, layers: [] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const manager = new SelfUpdateManager("1.1.17", tempDir, () => null, {
        dockerSockPath: sockPath,
        pullStallTimeoutMs: 5_000,
      });

      const check = await manager.checkForUpdates();
      assert.equal(check.has_update, true);
      const started = await manager.startUpdate();
      assert.equal(started.started, true);

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const st = manager.getStatus();
        if (st.phase === "restarting" || st.phase === "error") break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const finalStatus = manager.getStatus();
      assert.equal(finalStatus.phase, "restarting", finalStatus.error || finalStatus.message);
      assert.deepEqual(pullAttempts, [
        "ghcr.1ms.run/syntaxy-lab/amicite-app",
        "ghcr.nju.edu.cn/syntaxy-lab/amicite-app",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("reports fractional byte-level progress and download speed in dockerPullImage", async () => {
    const tempDir = makeTempDir();
    const sockPath = path.join(tempDir, "docker.sock");
    const totalBytes = 48 * 1024 * 1024;
    const step1Bytes = Math.round(18.2 * 1024 * 1024);
    const step2Bytes = Math.round(36.4 * 1024 * 1024);

    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/images/create?")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write(
          `${JSON.stringify({
            id: "0fb5a2d1efb5",
            status: "Downloading",
            progressDetail: { current: step1Bytes, total: totalBytes },
          })}\n`
        );
        setTimeout(() => {
          res.write(
            `${JSON.stringify({
              id: "0fb5a2d1efb5",
              status: "Downloading",
              progressDetail: { current: step2Bytes, total: totalBytes },
            })}\n`
          );
        }, 240);
        setTimeout(() => {
          res.end(
            `${JSON.stringify({
              id: "0fb5a2d1efb5",
              status: "Pull complete",
            })}\n`
          );
        }, 480);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    const updates: Array<{ pct: number; detail: string }> = [];
    await dockerPullImage(
      "ghcr.1ms.run/syntaxy-lab/amicite-app",
      "latest",
      null,
      "ghcr.1ms.run",
      (pct, detail) => updates.push({ pct, detail }),
      undefined,
      sockPath,
      5_000
    );

    assert.equal(updates.length, 3);
    assert.ok(updates[0]!.pct > 15 && updates[0]!.pct < updates[1]!.pct);
    assert.ok(updates[1]!.pct < updates[2]!.pct);
    assert.equal(updates[2]!.pct, 75);
    assert.match(updates[0]!.detail, /Downloading \(0fb5a2d1efb5\) · 18\.2 MB \/ 48\.0 MB/);
    assert.match(updates[1]!.detail, /36\.4 MB \/ 48\.0 MB · .*\/s/);
  });

  it("aborts stalled zero-byte keepalive pulls and falls back to the next mirror", async () => {
    const tempDir = makeTempDir();
    const sockPath = path.join(tempDir, "docker.sock");
    const keepaliveTimers: Array<ReturnType<typeof setInterval>> = [];
    const pullAttempts: string[] = [];

    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET" && reqUrl.startsWith("/containers/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              Id: "container-123",
              Name: "/amicite-app",
              Image: "sha256:oldimage",
              Config: { Image: "ghcr.io/syntaxy-lab/amicite-app:latest", Env: [] },
              HostConfig: {},
              NetworkSettings: { Networks: {} },
            })
          );
          return;
        }
        if (req.method === "GET" && reqUrl.startsWith("/images/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "sha256:oldimage", RepoDigests: [] }));
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/images/create?")) {
          const parsedUrl = new URL(`http://localhost${reqUrl}`);
          const fromImage = parsedUrl.searchParams.get("fromImage") || "";
          pullAttempts.push(fromImage);
          if (fromImage.startsWith("ghcr.1ms.run/")) {
            // Keep sending 0-byte Downloading events every 30ms -> must NOT reset byte-stall timer!
            res.writeHead(200, { "Content-Type": "application/json" });
            const timer = setInterval(() => {
              if (!res.destroyed && !res.writableEnded) {
                res.write(
                  `${JSON.stringify({
                    id: "stalled1",
                    status: "Downloading",
                    progressDetail: { current: 0, total: 50_000_000 },
                  })}\n`
                );
              }
            }, 30);
            keepaliveTimers.push(timer);
            req.on("close", () => clearInterval(timer));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(`${JSON.stringify({ id: "layer1", status: "Pull complete" })}\n`);
          return;
        }
        if (req.method === "POST" && reqUrl.includes("/tag?")) {
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "DELETE" && reqUrl.startsWith("/images/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/containers/create?")) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "helper-stall" }));
          return;
        }
        if (req.method === "POST" && reqUrl === "/containers/helper-stall/start") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    const restore = saveAndRestoreEnv(["AMICITE_REGISTRY_MIRRORS", "AMICITE_IMAGE_MIRROR"]);
    const originalFetch = globalThis.fetch;
    try {
      delete process.env.AMICITE_IMAGE_MIRROR;
      process.env.AMICITE_REGISTRY_MIRRORS = "ghcr.1ms.run,ghcr.nju.edu.cn";
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://ghcr.1ms.run/v2/")) {
          return new Response(JSON.stringify({ config: { digest: "sha256:c" }, layers: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.startsWith("https://ghcr.nju.edu.cn/v2/")) {
          await new Promise((r) => setTimeout(r, 40));
          return new Response(JSON.stringify({ config: { digest: "sha256:c" }, layers: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const manager = new SelfUpdateManager("1.1.17", tempDir, () => null, {
        dockerSockPath: sockPath,
        pullStallTimeoutMs: 140,
      });

      const started = await manager.startUpdate();
      assert.equal(started.started, true);

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const st = manager.getStatus();
        if (st.phase === "restarting" || st.phase === "error") break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const finalStatus = manager.getStatus();
      assert.equal(finalStatus.phase, "restarting", finalStatus.error || finalStatus.message);
      assert.deepEqual(pullAttempts, [
        "ghcr.1ms.run/syntaxy-lab/amicite-app",
        "ghcr.nju.edu.cn/syntaxy-lab/amicite-app",
      ]);
    } finally {
      for (const t of keepaliveTimers) clearInterval(t);
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("supports AbortSignal in dockerPullImage, cancelUpdate() in SelfUpdateManager, and POST /api/app/update/cancel", async () => {
    const tempDir = makeTempDir();
    const sockPath = path.join(tempDir, "docker.sock");
    let streamDestroyed = false;

    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      if (req.method === "GET" && reqUrl.startsWith("/containers/") && reqUrl.endsWith("/json")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            Id: "container-123",
            Name: "/amicite-app",
            Image: "sha256:oldimage",
            Config: { Image: "ghcr.io/syntaxy-lab/amicite-app:latest", Env: [] },
            HostConfig: {},
            NetworkSettings: { Networks: {} },
          })
        );
        return;
      }
      if (req.method === "POST" && reqUrl.startsWith("/images/create?")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write(`${JSON.stringify({ id: "l1", status: "Downloading", progressDetail: { current: 1024, total: 102400 } })}\n`);
        req.on("close", () => {
          streamDestroyed = true;
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    // Direct AbortSignal check on dockerPullImage
    const ac = new AbortController();
    const pullPromise = dockerPullImage(
      "ghcr.1ms.run/syntaxy-lab/amicite-app",
      "latest",
      null,
      "ghcr.1ms.run",
      () => {
        ac.abort();
      },
      undefined,
      sockPath,
      5_000,
      { signal: ac.signal }
    );
    await assert.rejects(pullPromise, (err: unknown) => err instanceof Error && err.name === "AbortError");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(streamDestroyed, true);

    // SelfUpdateManager.cancelUpdate() guard against stale updates
    const restore = saveAndRestoreEnv(["AMICITE_REGISTRY_MIRRORS"]);
    const originalFetch = globalThis.fetch;
    try {
      process.env.AMICITE_REGISTRY_MIRRORS = "ghcr.1ms.run";
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ config: { digest: "sha256:c" }, layers: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;

      const manager = new SelfUpdateManager("1.1.17", tempDir, () => null, {
        dockerSockPath: sockPath,
        pullStallTimeoutMs: 5_000,
      });
      const started = await manager.startUpdate();
      assert.equal(started.started, true);
      await new Promise((r) => setTimeout(r, 60));

      const cancelRes = manager.cancelUpdate();
      assert.equal(cancelRes.cancelled, true);
      assert.equal(cancelRes.state.phase, "idle");
      assert.equal(cancelRes.state.progress, 0);
      assert.equal(cancelRes.state.message, "已取消更新");

      // Wait briefly to confirm aborted run does not overwrite idle state
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(manager.getStatus().phase, "idle");
      assert.equal(manager.cancelUpdate().cancelled, false);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }

    // HTTP POST /api/app/update/cancel admin auth & route test
    const dataDir = path.join(tempDir, "srv-data");
    const webDir = path.join(tempDir, "srv-web");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>ok</title>");
    const cfg: AppConfig = {
      addr: "127.0.0.1:0",
      host: "127.0.0.1",
      port: 0,
      webDir,
      dataDir,
      version: "1.1.19",
      mediaCacheDir: path.join(dataDir, "media_cache"),
      mediaCacheMaxMb: 32,
    };
    const store = SqliteStore.open(dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });
    try {
      store.upsertAccountProfile({ wxid: "wxid_upd_lock", nickname: "Admin", status: 0 });
      await store.setPasswordAsync("wxid_upd_lock", "", "updpass123");

      const unauthCancel = await app.inject({ method: "POST", url: "/api/app/update/cancel" });
      assert.equal(unauthCancel.statusCode, 401);
      assert.equal(unauthCancel.json().need_pwd, true);

      const unlockRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { action: "valid", w: "wxid_upd_lock", pwd: "updpass123" },
      });
      const cookie = String(unlockRes.headers["set-cookie"]).split(";")[0]!;
      const authedCancel = await app.inject({
        method: "POST",
        url: "/api/app/update/cancel",
        headers: { cookie },
      });
      assert.equal(authedCancel.statusCode, 200);
      assert.equal(authedCancel.json().code, 1);
      assert.equal(authedCancel.json().cancelled, false);
      assert.equal(authedCancel.json().state.phase, "idle");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("proactively selects the fastest reachable domestic mirror ahead of ghcr.io during pull", async () => {
    const restore = saveAndRestoreEnv(["AMICITE_REGISTRY_MIRRORS", "AMICITE_IMAGE_MIRROR"]);
    const originalFetch = globalThis.fetch;
    const tempDir = makeTempDir();
    const sockPath = path.join(tempDir, "docker.sock");
    const pullAttempts: string[] = [];

    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET" && reqUrl.startsWith("/containers/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              Id: "container-123",
              Name: "/amicite-app",
              Image: "sha256:oldimage",
              Config: { Image: "ghcr.io/syntaxy-lab/amicite-app:latest", Env: [] },
              HostConfig: {},
              NetworkSettings: { Networks: {} },
            })
          );
          return;
        }
        if (req.method === "GET" && reqUrl.startsWith("/images/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "sha256:oldimage", RepoDigests: [] }));
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/images/create?")) {
          const parsedUrl = new URL(`http://localhost${reqUrl}`);
          pullAttempts.push(parsedUrl.searchParams.get("fromImage") || "");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(`${JSON.stringify({ id: "l1", status: "Pull complete" })}\n`);
          return;
        }
        if (req.method === "POST" && reqUrl.includes("/tag?")) {
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "DELETE" && reqUrl.startsWith("/images/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/containers/create?")) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "helper-fast" }));
          return;
        }
        if (req.method === "POST" && reqUrl === "/containers/helper-fast/start") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    try {
      delete process.env.AMICITE_IMAGE_MIRROR;
      process.env.AMICITE_REGISTRY_MIRRORS = "ghcr.1ms.run,ghcr.nju.edu.cn";

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://ghcr.io/")) {
          // Simulate slow domestic RTT to international ghcr.io -> ghcr.nju.edu.cn wins probe race!
          await new Promise((r) => setTimeout(r, 120));
          return new Response(
            JSON.stringify({ config: { digest: "sha256:cfg_ghcr" }, layers: [] }),
            {
              status: 200,
              headers: {
                "content-type": "application/vnd.oci.image.manifest.v1+json",
                "docker-content-digest": "sha256:new_ghcr",
              },
            }
          );
        }
        if (url.startsWith("https://ghcr.1ms.run/v2/")) {
          // First mirror is slower/challenged -> ghcr.nju.edu.cn wins probe race!
          await new Promise((r) => setTimeout(r, 120));
          return new Response("<html>slow</html>", { status: 502, headers: { "content-type": "text/html" } });
        }
        if (url.startsWith("https://ghcr.nju.edu.cn/v2/")) {
          return new Response(JSON.stringify({ config: { digest: "sha256:cfg_nju" }, layers: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const manager = new SelfUpdateManager("1.1.17", tempDir, () => null, {
        dockerSockPath: sockPath,
        pullStallTimeoutMs: 5_000,
      });

      const checkRes = await manager.checkForUpdates();
      assert.equal(checkRes.resolved_registry, "ghcr.nju.edu.cn");
      assert.equal(typeof checkRes.registry_latency_ms, "number");
      const started = await manager.startUpdate();
      assert.equal(started.started, true);

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const st = manager.getStatus();
        if (st.phase === "restarting" || st.phase === "error") break;
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.equal(manager.getStatus().phase, "restarting");
      assert.deepEqual(pullAttempts, ["ghcr.nju.edu.cn/syntaxy-lab/amicite-app"]);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("picks international ghcr.io when fastest and dynamically re-evaluates across consecutive updates when speeds flip", async () => {
    const restore = saveAndRestoreEnv(["AMICITE_REGISTRY_MIRRORS", "AMICITE_IMAGE_MIRROR"]);
    const originalFetch = globalThis.fetch;
    const tempDir = makeTempDir();
    const sockPath = path.join(tempDir, "docker.sock");
    const pullAttempts: string[] = [];
    let fastMode: "intl" | "domestic" = "intl";

    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET" && reqUrl.startsWith("/containers/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              Id: "container-123",
              Name: "/amicite-app",
              Image: "sha256:oldimage",
              Config: { Image: "ghcr.io/syntaxy-lab/amicite-app:latest", Env: [] },
              HostConfig: {},
              NetworkSettings: { Networks: {} },
            })
          );
          return;
        }
        if (req.method === "GET" && reqUrl.startsWith("/images/") && reqUrl.endsWith("/json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "sha256:oldimage", RepoDigests: [] }));
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/images/create?")) {
          const parsedUrl = new URL(`http://localhost${reqUrl}`);
          pullAttempts.push(parsedUrl.searchParams.get("fromImage") || "");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(`${JSON.stringify({ id: "l1", status: "Pull complete" })}\n`);
          return;
        }
        if (req.method === "POST" && reqUrl.includes("/tag?")) {
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "DELETE" && reqUrl.startsWith("/images/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
          return;
        }
        if (req.method === "POST" && reqUrl.startsWith("/containers/create?")) {
          if (pullAttempts.length === 1 && fastMode === "intl") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ message: "simulated helper error on run 1" }));
            return;
          }
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ Id: "helper-dyn" }));
          return;
        }
        if (req.method === "POST" && reqUrl === "/containers/helper-dyn/start") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    try {
      delete process.env.AMICITE_IMAGE_MIRROR;
      process.env.AMICITE_REGISTRY_MIRRORS = "ghcr.1ms.run,ghcr.nju.edu.cn";

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const isGhcr = url.startsWith("https://ghcr.io/");
        const isMirror1 = url.startsWith("https://ghcr.1ms.run/");
        const isMirror2 = url.startsWith("https://ghcr.nju.edu.cn/");
        if (!isGhcr && !isMirror1 && !isMirror2) {
          return new Response("not found", { status: 404 });
        }
        if (fastMode === "intl") {
          if (isMirror1 || isMirror2) {
            await new Promise((r) => setTimeout(r, 120));
          }
        } else {
          if (isGhcr || isMirror2) {
            await new Promise((r) => setTimeout(r, 120));
          }
        }
        if (url.includes("/manifests/")) {
          return new Response(
            JSON.stringify({ config: { digest: "sha256:cfg_dyn" }, layers: [] }),
            {
              status: 200,
              headers: {
                "content-type": "application/vnd.oci.image.manifest.v1+json",
                "docker-content-digest": "sha256:new_dyn",
              },
            }
          );
        }
        return new Response(
          JSON.stringify({
            created: "2026-12-13T00:00:00Z",
            config: { Labels: { "org.opencontainers.image.version": "1.1.21" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch;

      const manager = new SelfUpdateManager("1.1.20", tempDir, () => null, {
        dockerSockPath: sockPath,
        pullStallTimeoutMs: 5_000,
      });

      // Run #1: overseas server where ghcr.io is faster -> checkForUpdates & startUpdate both select ghcr.io
      fastMode = "intl";
      const check1 = await manager.checkForUpdates();
      assert.equal(check1.resolved_registry, "ghcr.io");
      assert.equal(typeof check1.registry_latency_ms, "number");

      const start1 = await manager.startUpdate();
      assert.equal(start1.started, true);
      const deadline1 = Date.now() + 5_000;
      while (Date.now() < deadline1) {
        const st = manager.getStatus();
        if (st.phase === "error" || st.phase === "restarting") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(manager.getStatus().phase, "error");
      assert.deepEqual(pullAttempts, ["ghcr.io/syntaxy-lab/amicite-app"]);

      // Run #2 on the SAME manager instance: speeds flip so ghcr.1ms.run is fastest -> re-benchmarks and flips!
      fastMode = "domestic";
      const check2 = await manager.checkForUpdates();
      assert.equal(check2.resolved_registry, "ghcr.1ms.run");
      assert.equal(typeof check2.registry_latency_ms, "number");

      const start2 = await manager.startUpdate();
      assert.equal(start2.started, true);
      const deadline2 = Date.now() + 5_000;
      while (Date.now() < deadline2) {
        const st = manager.getStatus();
        if (st.phase === "restarting" || st.phase === "error") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(manager.getStatus().phase, "restarting", manager.getStatus().error || manager.getStatus().message);
      assert.deepEqual(pullAttempts, [
        "ghcr.io/syntaxy-lab/amicite-app",
        "ghcr.1ms.run/syntaxy-lab/amicite-app",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("ranks end-to-end manifest+blob verified mirror ahead of fast-manifest/broken-blob source", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.startsWith("https://ghcr.io/")) {
          if (url.includes("/manifests/")) {
            return new Response(
              JSON.stringify({ config: { digest: "sha256:cfg_e2e" }, layers: [] }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          // Fast manifest, but blob endpoint fails with 502 HTML
          return new Response("<html>502</html>", {
            status: 502,
            headers: { "content-type": "text/html" },
          });
        }
        if (url.startsWith("https://ghcr.dockerproxy.net/")) {
          await new Promise((r) => setTimeout(r, 40));
          return new Response(
            JSON.stringify({ config: { digest: "sha256:cfg_e2e" }, layers: [] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url.startsWith("https://ghcr.milu.moe/")) {
          await new Promise((r) => setTimeout(r, 90));
          return new Response(
            JSON.stringify({ config: { digest: "sha256:cfg_e2e" }, layers: [] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("timeout", { status: 504 });
      }) as typeof fetch;

      const parsed = parseImageRef("ghcr.io/syntaxy-lab/amicite-app:latest");
      const ranked = await probeAndRankRegistries(
        parsed,
        ["ghcr.io", "ghcr.milu.moe", "ghcr.dockerproxy.net", "ghcr.nju.edu.cn"],
        null,
        { timeoutMs: 2_000, settleWindowMs: 500 }
      );
      assert.equal(ranked.fastestRegistry, "ghcr.dockerproxy.net");
      assert.deepEqual(ranked.orderedRegistries, [
        "ghcr.dockerproxy.net",
        "ghcr.milu.moe",
        "ghcr.io",
        "ghcr.nju.edu.cn",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
