import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { resolveAppVersion } from "../src/config.js";
import { createTarHeader } from "../src/backup/tarStream.js";
import {
  applyVerifiedBundleLayerTarGz,
  buildUpdaterHelperScript,
  fetchRegistryToken,
  isRemoteBuildOlder,
  parseImageRef,
  resolveUpdateMethod,
  SelfUpdateManager,
} from "../src/update/selfUpdate.js";

test("parseImageRef parses local LAN HTTP registry, ghcr.io, and Docker Hub refs", () => {
  const lan = parseImageRef("192.168.1.50:5000/team/amicite-app:latest");
  assert.equal(lan.registry, "192.168.1.50:5000");
  assert.equal(lan.repository, "team/amicite-app");
  assert.equal(lan.tag, "latest");
  assert.equal(lan.scheme, "http");

  const ghcr = parseImageRef("ghcr.io/example/amicite-app:v1.2.3");
  assert.equal(ghcr.registry, "ghcr.io");
  assert.equal(ghcr.repository, "example/amicite-app");
  assert.equal(ghcr.tag, "v1.2.3");
  assert.equal(ghcr.scheme, "https");

  const hub = parseImageRef("nginx:alpine");
  assert.equal(hub.registry, "registry-1.docker.io");
  assert.equal(hub.repository, "library/nginx");
  assert.equal(hub.tag, "alpine");
  assert.equal(hub.scheme, "https");
});

test("SelfUpdateManager starts in idle state", () => {
  const manager = new SelfUpdateManager("1.0.0");
  const status = manager.getStatus();
  assert.equal(status.phase, "idle");
  assert.equal(status.progress, 0);
});

test("isRemoteBuildOlder prevents downgrading newer local builds to older remote builds", () => {
  assert.equal(
    isRemoteBuildOlder("2026-12-08T16:14:50Z", "2026-12-08T13:31:30Z"),
    true
  );
  assert.equal(
    isRemoteBuildOlder("2026-12-08T13:31:30Z", "2026-12-08T16:14:50Z"),
    false
  );
  assert.equal(isRemoteBuildOlder("unknown", "2026-12-08T13:31:30Z"), false);
});

test("resolveUpdateMethod picks docker_socket > watchtower > bundle consistently", () => {
  assert.equal(
    resolveUpdateMethod({ hasSelfContainer: true, hasWatchtower: true }),
    "docker_socket"
  );
  assert.equal(
    resolveUpdateMethod({ hasSelfContainer: false, hasWatchtower: true }),
    "watchtower"
  );
  assert.equal(
    resolveUpdateMethod({ hasSelfContainer: false, hasWatchtower: false }),
    "bundle"
  );
});

test("startUpdate falls back to bundle/watchtower when docker.sock cannot inspect self container", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-selfupdate-"));
  const fakeSock = path.join(tmpDir, "docker.sock");
  fs.writeFileSync(fakeSock, "");

  let watchtowerCalled = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/update" && req.method === "POST") {
      watchtowerCalled = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const manager = new SelfUpdateManager("1.1.0", tmpDir, () => null, {
      dockerSockPath: fakeSock,
      watchtowerUrl: `http://127.0.0.1:${port}`,
      inspectSelf: async () => null,
    });

    const { started } = await manager.startUpdate();
    assert.equal(started, true);

    for (let i = 0; i < 40 && manager.getStatus().phase !== "done"; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(watchtowerCalled, true);
    assert.equal(manager.getStatus().phase, "done");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("startUpdate falls back to bundle update when docker.sock cannot inspect self container and no watchtower", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-bundle-fallback-"));
  const fakeSock = path.join(tmpDir, "docker.sock");
  fs.writeFileSync(fakeSock, "");

  let manifestRequested = false;
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v2/admin/amicite-app/manifests/")) {
      manifestRequested = true;
      res.writeHead(200, {
        "Content-Type": "application/vnd.oci.image.manifest.v1+json",
        "docker-content-digest": "sha256:abc",
      });
      res.end(JSON.stringify({ layers: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const prevImage = process.env.AMICITE_IMAGE;
  process.env.AMICITE_IMAGE = `127.0.0.1:${port}/admin/amicite-app:latest`;

  try {
    const manager = new SelfUpdateManager("1.1.0", tmpDir, () => null, {
      dockerSockPath: fakeSock,
      watchtowerUrl: "",
      inspectSelf: async () => null,
    });

    const { started } = await manager.startUpdate();
    assert.equal(started, true);

    for (let i = 0; i < 40 && manager.getStatus().phase !== "error"; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(manifestRequested, true);
    assert.equal(manager.getStatus().error, "未在镜像清单中找到可更新的应用层");
  } finally {
    if (prevImage === undefined) {
      delete process.env.AMICITE_IMAGE;
    } else {
      process.env.AMICITE_IMAGE = prevImage;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function buildSampleLayerArchive(
  entries: Array<{ name: string; content?: string; typeFlag?: "0" | "5" | "2" }>
): Buffer {
  const chunks: Buffer[] = [];
  const mtime = Math.floor(Date.now() / 1000);
  for (const entry of entries) {
    const typeFlag = entry.typeFlag ?? "0";
    const body =
      typeFlag === "0" && entry.content ? Buffer.from(entry.content, "utf8") : Buffer.alloc(0);
    chunks.push(createTarHeader(entry.name, body.length, mtime, typeFlag));
    if (body.length > 0) {
      chunks.push(body);
      const pad = (512 - (body.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

test("bundle update verifies SHA-256 layer digests, merges multi-layer overlays & whiteouts, and invokes restart callback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-bundle-verify-"));
  const layer1 = buildSampleLayerArchive([
    { name: "opt/amicite/package.json", content: '{"version":"1.1.0"}' },
    { name: "opt/amicite/dist/index.js", content: "export const ver = 1;" },
    { name: "opt/amicite/dist/legacy.js", content: "export const old = true;" },
    { name: "opt/amicite/web/index.html", content: "<html>v1</html>" },
    { name: "opt/other/readme.txt", content: "outside-app-dir" },
  ]);
  const layer2 = buildSampleLayerArchive([
    { name: "opt/amicite/dist/.wh.legacy.js", content: "" },
    { name: "opt/amicite/dist/index.js", content: "export const ver = 2;" },
  ]);
  const digest1 = `sha256:${crypto.createHash("sha256").update(layer1).digest("hex")}`;
  const digest2 = `sha256:${crypto.createHash("sha256").update(layer2).digest("hex")}`;

  let corruptSecondLayer = false;
  const origFetch = globalThis.fetch;
  const prevImage = process.env.AMICITE_IMAGE;
  const prevVcsRef = process.env.AMICITE_VCS_REF;
  process.env.AMICITE_IMAGE = "registry.local/admin/amicite-app:latest";
  process.env.AMICITE_VCS_REF = "0000000";

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/v2/admin/amicite-app/manifests/")) {
      return new Response(
        JSON.stringify({
          layers: [
            { digest: digest1, size: layer1.length },
            { digest: digest2, size: layer2.length },
          ],
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest":
              "sha256:1111111111111111111111111111111111111111111111111111111111111111",
          },
        }
      );
    }
    if (url.includes(encodeURIComponent(digest1))) {
      return new Response(new Uint8Array(layer1), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (url.includes(encodeURIComponent(digest2))) {
      const payload = corruptSecondLayer ? Buffer.from("mismatch-bytes") : layer2;
      return new Response(new Uint8Array(payload), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    corruptSecondLayer = true;
    const failMgr = new SelfUpdateManager("1.1.0", tmpDir, () => null, {
      dockerSockPath: path.join(tmpDir, "missing.sock"),
      watchtowerUrl: "",
    });
    await failMgr.startUpdate();
    for (let i = 0; i < 60 && failMgr.getStatus().phase !== "error"; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(failMgr.getStatus().phase, "error");
    assert.match(failMgr.getStatus().error ?? "", /SHA-256 完整性校验失败/);
    assert.equal(fs.existsSync(path.join(tmpDir, "app_update")), false);

    corruptSecondLayer = false;
    let restartExitCode: number | null = null;
    const okMgr = new SelfUpdateManager("1.1.0", tmpDir, () => null, {
      dockerSockPath: path.join(tmpDir, "missing.sock"),
      watchtowerUrl: "",
      onRestartRequested: (code) => {
        restartExitCode = code;
      },
    });
    await okMgr.startUpdate();
    for (let i = 0; i < 80 && restartExitCode === null; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(restartExitCode, 42);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "app_update", "dist", "index.js"), "utf8"),
      "export const ver = 2;"
    );
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "app_update", "web", "index.html"), "utf8"),
      "<html>v1</html>"
    );
    assert.equal(
      fs.existsSync(path.join(tmpDir, "app_update", "dist", "legacy.js")),
      false
    );
    assert.equal(fs.existsSync(path.join(tmpDir, "app_update", "opt")), false);
  } finally {
    globalThis.fetch = origFetch;
    if (prevImage === undefined) {
      delete process.env.AMICITE_IMAGE;
    } else {
      process.env.AMICITE_IMAGE = prevImage;
    }
    if (prevVcsRef === undefined) {
      delete process.env.AMICITE_VCS_REF;
    } else {
      process.env.AMICITE_VCS_REF = prevVcsRef;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("applyVerifiedBundleLayerTarGz rejects non-regular file entries and fetchRegistryToken blocks scheme downgrade", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-layer-validation-"));
  try {
    const nonRegularLayer = path.join(tmpDir, "non_regular.tar.gz");
    fs.writeFileSync(
      nonRegularLayer,
      buildSampleLayerArchive([{ name: "opt/amicite/dist/link_entry.js", typeFlag: "2" }])
    );
    const stagingDir = path.join(tmpDir, "staging");
    fs.mkdirSync(stagingDir, { recursive: true });
    await assert.rejects(
      () => applyVerifiedBundleLayerTarGz(nonRegularLayer, stagingDir),
      /不允许非普通文件条目/
    );

    const downgraded = await fetchRegistryToken(
      'Bearer realm="http://registry.internal.test/token",service="reg"',
      "https://ghcr.io",
      { username: "demo", password: "secret" }
    );
    assert.equal(downgraded, "");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveAppVersion prioritizes WX_VERSION / AMICITE_VERSION and never appends VCS sha", () => {
  assert.equal(resolveAppVersion({ WX_VERSION: "2.3.4" }), "2.3.4");
  assert.equal(resolveAppVersion({ AMICITE_VERSION: "1.4.0" }), "1.4.0");

  const withSha = resolveAppVersion({ AMICITE_VCS_REF: "abcdef1234567890" });
  assert.match(withSha, /^\d+\.\d+\.\d+$/);

  const autoResolved = resolveAppVersion({});
  assert.match(autoResolved, /^\d+\.\d+\.\d+$/);
});

test("checkForUpdates and bundle update propagate remote org.opencontainers.image.version into remote info and meta.json", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-remote-ver-"));
  const layer = buildSampleLayerArchive([
    { name: "opt/amicite/dist/index.js", content: "export const ok = true;" },
  ]);
  const layerDigest = `sha256:${crypto.createHash("sha256").update(layer).digest("hex")}`;
  const configBlob = Buffer.from(
    JSON.stringify({
      created: "2026-12-09T10:00:00Z",
      config: {
        Labels: {
          "org.opencontainers.image.version": "1.9.0",
          "org.opencontainers.image.revision": "9876543abcdef",
          "org.opencontainers.image.created": "2026-12-09T10:00:00Z",
        },
      },
    }),
    "utf8"
  );
  const configDigest = `sha256:${crypto.createHash("sha256").update(configBlob).digest("hex")}`;
  const manifestDigest =
    "sha256:2222222222222222222222222222222222222222222222222222222222222222";

  const origFetch = globalThis.fetch;
  const prevImage = process.env.AMICITE_IMAGE;
  const prevVcsRef = process.env.AMICITE_VCS_REF;
  process.env.AMICITE_IMAGE = "registry.local/admin/amicite-app:latest";
  process.env.AMICITE_VCS_REF = "0000000";

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/v2/admin/amicite-app/manifests/")) {
      return new Response(
        JSON.stringify({
          config: { digest: configDigest },
          layers: [{ digest: layerDigest, size: layer.length }],
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest": manifestDigest,
          },
        }
      );
    }
    if (url.includes(encodeURIComponent(configDigest))) {
      return new Response(new Uint8Array(configBlob), {
        status: 200,
        headers: { "content-type": "application/vnd.oci.image.config.v1+json" },
      });
    }
    if (url.includes(encodeURIComponent(layerDigest))) {
      return new Response(new Uint8Array(layer), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    let restartExitCode: number | null = null;
    const manager = new SelfUpdateManager("1.1.1", tmpDir, () => null, {
      dockerSockPath: path.join(tmpDir, "missing.sock"),
      watchtowerUrl: "",
      onRestartRequested: (code) => {
        restartExitCode = code;
      },
    });

    const checked = await manager.checkForUpdates();
    assert.equal(checked.has_update, true);
    assert.equal(checked.remote?.version, "1.9.0");

    await manager.startUpdate();
    for (let i = 0; i < 80 && restartExitCode === null; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(restartExitCode, 42);
    const meta = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "app_update", "meta.json"), "utf8")
    ) as { version?: string; vcs_ref?: string };
    assert.equal(meta.version, "1.9.0");
    assert.equal(meta.vcs_ref, "9876543abcdef");
  } finally {
    globalThis.fetch = origFetch;
    if (prevImage === undefined) {
      delete process.env.AMICITE_IMAGE;
    } else {
      process.env.AMICITE_IMAGE = prevImage;
    }
    if (prevVcsRef === undefined) {
      delete process.env.AMICITE_VCS_REF;
    } else {
      process.env.AMICITE_VCS_REF = prevVcsRef;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildUpdaterHelperScript logs console.warn instead of silently swallowing stop/remove container errors", () => {
  const script = buildUpdaterHelperScript(
    "container_old_123",
    { Image: "ghcr.io/example/amicite-app:latest" },
    "amicite-app",
    "/var/run/docker.sock"
  );
  assert.equal(script.includes(".catch(() => {})"), false);
  assert.match(script, /console\.warn\("\[amicite-updater\] stop old container failed:"/);
  assert.match(script, /console\.warn\("\[amicite-updater\] remove old container failed:"/);
});

test("docker_socket update automatically falls back to HTTP bundle hot-update when Docker daemon hits HTTPS->HTTP error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-https-fallback-"));
  const fakeSock = path.join(tmpDir, "docker.sock");

  const bundleContent = Buffer.from("console.log('fallback-ok');\n", "utf8");
  const entryName = "opt/amicite/dist/index.js";
  const tarHeader = createTarHeader(entryName, bundleContent.length);
  const padLen = (512 - (bundleContent.length % 512)) % 512;
  const tarBuf = Buffer.concat([tarHeader, bundleContent, Buffer.alloc(padLen), Buffer.alloc(1024)]);
  const layer = zlib.gzipSync(tarBuf);
  const layerDigest = `sha256:${crypto.createHash("sha256").update(layer).digest("hex")}`;
  const configBlob = Buffer.from(
    JSON.stringify({
      created: "2026-12-13T02:00:00Z",
      config: {
        Labels: {
          "org.opencontainers.image.version": "1.9.1",
          "org.opencontainers.image.revision": "abc1234",
          "org.opencontainers.image.created": "2026-12-13T02:00:00Z",
        },
      },
    }),
    "utf8"
  );
  const configDigest = `sha256:${crypto.createHash("sha256").update(configBlob).digest("hex")}`;

  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url?.startsWith("/images/create")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          message:
            'Get "https://192.168.1.50:5000/v2/": http: server gave HTTP response to HTTPS client',
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(fakeSock, resolve));

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    assert.equal(url.startsWith("http://192.168.1.50:5000/"), true);
    if (url.includes("/v2/team/amicite-app/manifests/")) {
      return new Response(
        JSON.stringify({
          config: { digest: configDigest },
          layers: [{ digest: layerDigest, size: layer.length }],
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest":
              "sha256:3333333333333333333333333333333333333333333333333333333333333333",
          },
        }
      );
    }
    if (url.includes(encodeURIComponent(configDigest))) {
      return new Response(new Uint8Array(configBlob), {
        status: 200,
        headers: { "content-type": "application/vnd.oci.image.config.v1+json" },
      });
    }
    if (url.includes(encodeURIComponent(layerDigest))) {
      return new Response(new Uint8Array(layer), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    let restartExitCode: number | null = null;
    const manager = new SelfUpdateManager("1.1.13", tmpDir, () => null, {
      dockerSockPath: fakeSock,
      inspectSelf: async () => ({
        container: {
          Id: "self_123",
          Name: "/amicite-app",
          Image: "sha256:old",
          Config: { Image: "192.168.1.50:5000/team/amicite-app:latest" },
        },
        image: { Id: "sha256:old", RepoDigests: [] },
      }),
      onRestartRequested: (code) => {
        restartExitCode = code;
      },
    });

    const started = await manager.startUpdate();
    assert.equal(started.started, true);
    for (let i = 0; i < 80 && restartExitCode === null; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(restartExitCode, 42);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "app_update", "dist", "index.js"), "utf8"),
      "console.log('fallback-ok');\n"
    );
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
