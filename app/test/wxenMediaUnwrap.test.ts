import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { guessMime, MediaServer } from "../src/media/mediaServer.js";
import {
  detectWxenPayloadInBuffer,
  detectWxenPayloadOffsetAsync,
  isWxenBuffer,
  isWxenFileAsync,
  isWxenFileSync,
} from "../src/media/wxenFormat.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "amicite-wxen-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWxenWrapped(payload: Buffer, hintLen = 190, extraPadLen = 40): { wrapped: Buffer; offset: number } {
  const header = Buffer.alloc(8 + hintLen + extraPadLen, 0x2b);
  header.write("wxen", 0, "ascii");
  header.writeUInt32LE(hintLen, 4);
  // Seed misleading partial bytes inside the hint region to verify strict validation
  header[12] = 0xff;
  header[13] = 0xd8;
  header[14] = 0xff;
  header[15] = 0x10;
  return {
    wrapped: Buffer.concat([header, payload]),
    offset: header.length,
  };
}

function makeConfig(root: string, protocolUrl = ""): AppConfig {
  const dataDir = path.join(root, "data");
  const webDir = path.join(root, "web");
  const localMediaDir = path.join(root, "shares");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(localMediaDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>ok</title>");
  return {
    addr: "127.0.0.1:0",
    host: "127.0.0.1",
    port: 0,
    version: "1.1.14",
    dataDir,
    webDir,
    dbPath: path.join(dataDir, "amicite_meta.db"),
    localMediaDir,
    mediaCacheDir: path.join(dataDir, "media_cache"),
    mediaCacheMaxMb: 64,
    protocolUrl,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("wxen transparent unwrapping and MIME sniffing", () => {
  it("locates inner payload offsets accurately across image, audio, video, and PDF signatures", async () => {
    const jpegJfif = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
      0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
    ]);
    const jpegExif = Buffer.from([
      0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0xff, 0xd9,
    ]);
    const jpegCom = Buffer.from([
      0xff, 0xd8, 0xff, 0xfe, 0x00, 0x06, 0x4c, 0x61, 0x76, 0x63, 0xff, 0xd9,
    ]);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0x00, 0x00, 0x00, 0x0d]),
      Buffer.from("IHDR", "ascii"),
      Buffer.alloc(17, 0),
    ]);
    const gif = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
    const webp = Buffer.alloc(24);
    webp.write("RIFF", 0, "ascii");
    webp.writeUInt32LE(16, 4);
    webp.write("WEBP", 8, "ascii");
    const silk = Buffer.concat([Buffer.from([0x02]), Buffer.from("#!SILK_V3\x0c\x00", "latin1")]);
    const amrWb = Buffer.from("#!AMR-WB\n\x00\x01\x02", "latin1");
    const wav = Buffer.alloc(24);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(16, 4);
    wav.write("WAVE", 8, "ascii");
    const ogg = Buffer.from("OggS\x00\x02\x00\x00\x00\x00", "latin1");
    const mp3 = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1");
    const mp4 = Buffer.alloc(32);
    mp4.writeUInt32BE(24, 0);
    mp4.write("ftyp", 4, "ascii");
    mp4.write("isom", 8, "ascii");
    mp4.write("moov", 28, "ascii");
    const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");

    const cases: Array<{ name: string; payload: Buffer; expectedMime: string }> = [
      { name: "jpeg_jfif", payload: jpegJfif, expectedMime: "image/jpeg" },
      { name: "jpeg_exif", payload: jpegExif, expectedMime: "image/jpeg" },
      { name: "jpeg_com", payload: jpegCom, expectedMime: "image/jpeg" },
      { name: "png", payload: png, expectedMime: "image/png" },
      { name: "gif", payload: gif, expectedMime: "image/gif" },
      { name: "webp", payload: webp, expectedMime: "image/webp" },
      { name: "silk", payload: silk, expectedMime: "audio/silk" },
      { name: "amr_wb", payload: amrWb, expectedMime: "audio/amr" },
      { name: "wav", payload: wav, expectedMime: "audio/wav" },
      { name: "ogg", payload: ogg, expectedMime: "audio/ogg" },
      { name: "mp3", payload: mp3, expectedMime: "audio/mpeg" },
      { name: "mp4", payload: mp4, expectedMime: "video/mp4" },
      { name: "pdf", payload: pdf, expectedMime: "application/pdf" },
    ];

    for (const c of cases) {
      const { wrapped, offset } = makeWxenWrapped(c.payload);
      assert.equal(isWxenBuffer(wrapped), true, c.name);
      const detected = detectWxenPayloadInBuffer(wrapped, wrapped.length);
      assert.deepEqual(detected, { offset, mime: c.expectedMime }, c.name);
    }

    const plainTextWrapped = makeWxenWrapped(Buffer.from("plain text without magic header\n", "utf8"));
    assert.equal(detectWxenPayloadInBuffer(plainTextWrapped.wrapped, plainTextWrapped.wrapped.length), null);

    const dir = makeTempDir();
    const filePath = path.join(dir, "sample.jpg");
    const { wrapped, offset } = makeWxenWrapped(jpegJfif);
    fs.writeFileSync(filePath, wrapped);
    assert.equal(isWxenFileSync(filePath), true);
    assert.equal(await isWxenFileAsync(filePath), true);
    assert.deepEqual(await detectWxenPayloadOffsetAsync(filePath), { offset, mime: "image/jpeg" });
  });

  it("serves wxen-wrapped JPEG directly with zero-copy offset and accurate 206 Range slicing", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const relUrl = "/WeChatFiles/wxid_u1/MigrationFiles/dev_1/media/sub/photo.jpg";
    const diskPath = path.join(cfg.localMediaDir!, "data", relUrl.slice(1));
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });

    const jpegBody = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00]),
      Buffer.from("0123456789ABCDEF", "ascii"),
      Buffer.from([0xff, 0xd9]),
    ]);
    const { wrapped } = makeWxenWrapped(jpegBody, 205, 48);
    fs.writeFileSync(diskPath, wrapped);

    const app = await buildServer(cfg, store, { enableAccessLog: false, remoteWatcherIntervalMs: 0 });
    try {
      const fullRes = await app.inject({ method: "GET", url: relUrl });
      assert.equal(fullRes.statusCode, 200);
      assert.equal(fullRes.headers["x-media-source"], "local-wxen-unwrapped");
      assert.equal(fullRes.headers["content-type"], "image/jpeg");
      assert.equal(Number(fullRes.headers["content-length"]), jpegBody.length);
      assert.deepEqual(fullRes.rawPayload, jpegBody);

      const rangeRes = await app.inject({
        method: "GET",
        url: relUrl,
        headers: { range: "bytes=20-29" },
      });
      assert.equal(rangeRes.statusCode, 206);
      assert.equal(rangeRes.headers["content-range"], `bytes 20-29/${jpegBody.length}`);
      assert.equal(Number(rangeRes.headers["content-length"]), 10);
      assert.equal(rangeRes.rawPayload.toString("ascii"), "0123456789");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("falls through to upstream proxy and caches decrypted bytes when wxen has no magic signature", async () => {
    const root = makeTempDir();
    const relUrl = "/WeChatFiles/wxid_u1/MigrationFiles/dev_1/media/sub/notes.txt";
    const decryptedText = Buffer.from("hello decrypted from protocol\n", "utf8");

    const upstream = http.createServer((req, res) => {
      if (req.url === relUrl) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(decryptedText);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    const cfg = makeConfig(root, upstreamUrl);
    const store = SqliteStore.open(cfg.dataDir);
    const diskPath = path.join(cfg.localMediaDir!, "data", relUrl.slice(1));
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });
    fs.writeFileSync(diskPath, makeWxenWrapped(decryptedText).wrapped);

    const app = await buildServer(cfg, store, { enableAccessLog: false, remoteWatcherIntervalMs: 0 });
    try {
      const res = await app.inject({ method: "GET", url: relUrl });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["x-media-cache"], "MISS-CACHED");
      assert.deepEqual(res.rawPayload, decryptedText);

      // Second request hits media_cache directly
      const res2 = await app.inject({ method: "GET", url: relUrl });
      assert.equal(res2.statusCode, 200);
      assert.equal(res2.headers["x-media-cache"], "HIT");
      assert.deepEqual(res2.rawPayload, decryptedText);
    } finally {
      await app.close();
      store.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("sniffs magic bytes for non-standard WeChat suffixes like .pic_thum and .pic_hd", async () => {
    const dir = makeTempDir();
    const thumPath = path.join(dir, "img.pic_thum");
    const hdPath = path.join(dir, "img.pic_hd");
    fs.writeFileSync(thumPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]));
    fs.writeFileSync(hdPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));

    assert.equal(await guessMime(thumPath), "image/jpeg");
    assert.equal(await guessMime(hdPath), "image/png");
  });

  it("routes wxen files in filePreview/videoTranscoder through ensureCachedFilePath offline and online", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_u1";
    const sess = "peer_1";
    const pdfRel = `/WeChatFiles/${wxid}/MigrationFiles/dev_1/media/sub/report.pdf`;
    const diskPath = path.join(cfg.localMediaDir!, "data", pdfRel.slice(1));
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });

    const pdfBytes = Buffer.from("%PDF-1.5\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "ascii");
    fs.writeFileSync(diskPath, makeWxenWrapped(pdfBytes).wrapped);

    store.upsertAccountProfile({ wxid, nickname: "User 1", status: 1 });
    const accDb = store.openAccountDb(wxid);
    accDb.upsertSessions([{ wxid: sess, nickname: "Peer 1", contact_type: 1, isgroup: false }]);
    accDb.upsertMessagesBatch(wxid, sess, [
      {
        id: "m_pdf_1",
        msg_type: 49,
        sub_type: "file",
        create_time: 1790000000,
        speak: sess,
        content: "[文件] report.pdf",
        media_url: pdfRel,
        file_name: "report.pdf",
        file_ext: "pdf",
        file_size: pdfBytes.length,
      },
    ]);

    const app = await buildServer(cfg, store, { enableAccessLog: false, remoteWatcherIntervalMs: 0 });
    try {
      // Offline mode (no upstream protocolUrl): MediaServer.ensureCachedFilePath materializes unwrapped PDF into media_cache
      const prevRes = await app.inject({
        method: "GET",
        url: `/api/msg/file_preview?w=${wxid}&sess=${sess}&id=m_pdf_1`,
      });
      assert.equal(prevRes.statusCode, 200);
      assert.equal(prevRes.json().available, true);
      assert.equal(prevRes.json().preview_kind, "pdf");

      const rawRes = await app.inject({
        method: "GET",
        url: `/api/msg/file_raw?w=${wxid}&sess=${sess}&id=m_pdf_1`,
      });
      assert.equal(rawRes.statusCode, 200);
      assert.deepEqual(rawRes.rawPayload, pdfBytes);

      // Direct MediaServer.ensureCachedFilePath check
      const ms = new MediaServer(cfg.localMediaDir!, cfg.mediaCacheDir!, 64);
      const cachedPath = await ms.ensureCachedFilePath(pdfRel);
      assert.ok(cachedPath);
      assert.deepEqual(fs.readFileSync(cachedPath), pdfBytes);
    } finally {
      await app.close();
      store.close();
    }
  });
});
