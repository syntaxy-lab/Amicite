import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  fetchRemoteRegistryInfo,
  normalizeMirrorHost,
  parseImageRef,
  resolveCandidateRegistries,
} from "../src/update/registryClient.js";
import {
  SelfUpdateManager,
  shouldFallbackToBundleOnPullError,
} from "../src/update/selfUpdate.js";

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
        "ghcr.1ms.run",
        "ghcr.nju.edu.cn",
      ]);

      const mirrorRef = parseImageRef("ghcr.1ms.run/syntaxy-lab/amicite-app:latest");
      assert.deepEqual(resolveCandidateRegistries(mirrorRef, null), [
        "ghcr.1ms.run",
        "ghcr.nju.edu.cn",
        "ghcr.io",
      ]);

      process.env.AMICITE_IMAGE_MIRROR = "https://ghcr.nju.edu.cn/syntaxy-lab";
      assert.deepEqual(resolveCandidateRegistries(ghcrRef, null), [
        "ghcr.nju.edu.cn",
        "ghcr.io",
        "ghcr.1ms.run",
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
        "ghcr.io/syntaxy-lab/amicite-app",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });
});
