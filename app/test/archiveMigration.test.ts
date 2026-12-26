import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../src/core/config.js";
import {
  exportAccountArchivePackage,
  importAccountArchiveFile,
} from "../src/backup/archivePackage.js";
import { BackupService } from "../src/backup/service.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { safeAccountDbRelativePath } from "../src/db/helpers.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(rootDir: string): AppConfig {
  const dataDir = path.join(rootDir, "data");
  const localMediaDir = path.join(rootDir, "local-media");
  const mediaCacheDir = path.join(dataDir, "media_cache");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(localMediaDir, { recursive: true });
  fs.mkdirSync(mediaCacheDir, { recursive: true });
  return {
    addr: ":20365",
    host: "127.0.0.1",
    port: 20365,
    webDir: path.join(rootDir, "web"),
    dataDir,
    version: "1.0.0",
    localMediaDir,
    mediaCacheDir,
    mediaCacheMaxMb: 128,
  };
}

async function readStreamToFile(stream: NodeJS.ReadableStream, outPath: string): Promise<void> {
  const { pipeline } = await import("node:stream/promises");
  await pipeline(stream, fs.createWriteStream(outPath));
}

async function readStreamToText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Cross-device migration archive & local exports", () => {
  it("exports .tar.gz migration archive and restores DB, media cache, stars & offline exports on a second device", async () => {
    const dirA = makeTempDir("amicite-dev-a-");
    const dirB = makeTempDir("amicite-dev-b-");
    const cfgA = makeConfig(dirA);
    const cfgB = makeConfig(dirB);

    const wxid = "wxid_migrate_alice";
    const mediaUrl = "/en/sample_photo_01.jpg";
    const storeA = SqliteStore.open(cfgA.dataDir, { maxOpenAccounts: 4 });
    let archivePath: string;

    try {
      storeA.upsertAccountProfile({
        wxid,
        nickname: "Alice Test",
        alias: "alice_alias",
        head: "",
        status: 1,
        created_at: "2026-06-01T00:00:00.000Z",
      });
      const accDb = storeA.openAccountDb(wxid);
      accDb.upsertSessions([
        {
          wxid: "wxid_bob",
          nickname: "Bob",
          contact_type: 1,
          isgroup: false,
        },
      ]);
      accDb.upsertMessagesBatch(wxid, "wxid_bob", [
        {
          id: "msg_txt_1",
          msg_type: 1,
          create_time: 1780000000,
          speak: wxid,
          speak_name: "Alice Test",
          content: "跨设备迁移文本测试",
        },
        {
          id: "msg_img_2",
          msg_type: 3,
          create_time: 1780000060,
          speak: "wxid_bob",
          speak_name: "Bob",
          content: "[图片]",
          media_url: mediaUrl,
        },
      ]);
      storeA.toggleStar(wxid, "wxid_bob", "msg_txt_1");

      // Write cached gateway media entry matching MediaServer SHA256 scheme
      const mediaKey = crypto.createHash("sha256").update(mediaUrl).digest("hex");
      const jpegFake = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
      fs.writeFileSync(path.join(cfgA.mediaCacheDir!, `${mediaKey}.bin`), jpegFake);
      fs.writeFileSync(
        path.join(cfgA.mediaCacheDir!, `${mediaKey}.json`),
        JSON.stringify({ contentType: "image/jpeg", url: mediaUrl })
      );

      const exported = await exportAccountArchivePackage(cfgA, storeA, wxid, {
        includeMedia: true,
      });
      archivePath = path.join(dirA, exported.filename);
      try {
        await readStreamToFile(exported.stream, archivePath);
      } finally {
        exported.cleanup();
      }
      assert.ok(fs.existsSync(archivePath) && fs.statSync(archivePath).size > 0);
    } finally {
      storeA.close();
    }

    // Import onto Device B
    const storeB = SqliteStore.open(cfgB.dataDir, { maxOpenAccounts: 4 });
    try {
      const imported = await importAccountArchiveFile(cfgB, storeB, archivePath);
      assert.equal(imported.wxid, wxid);
      assert.equal(imported.nickname, "Alice Test");
      assert.equal(imported.sessions_count, 1);
      assert.equal(imported.messages_count, 2);
      assert.ok(imported.media_files_restored >= 1);

      assert.equal(storeB.listUsers().length, 1);
      assert.deepEqual(storeB.getAllStarredByAccount(wxid), { wxid_bob: ["msg_txt_1"] });

      const backupB = new BackupService(cfgB, storeB);

      // Verify all 4 offline exports work after import, including embedded base64 media in HTML
      const htmlExport = await backupB.generateExportStream({
        wxid,
        sessionIds: ["wxid_bob"],
        format: "html",
      });
      const htmlText = await readStreamToText(htmlExport.stream);
      assert.match(htmlText, /跨设备迁移文本测试/);
      assert.match(htmlText, /data:image\/jpeg;base64,/);

      for (const fmt of ["json", "csv", "txt"] as const) {
        const exp = await backupB.generateExportStream({
          wxid,
          sessionIds: ["wxid_bob"],
          format: fmt,
        });
        const out = await readStreamToText(exp.stream);
        assert.match(out, /跨设备迁移文本测试/);
      }
    } finally {
      storeB.close();
    }
  });

  it("auto-discovers raw copied .db files without meta.db and supports direct .db import + export", async () => {
    const dirSrc = makeTempDir("amicite-raw-src-");
    const dirCopy = makeTempDir("amicite-raw-copy-");
    const dirImport = makeTempDir("amicite-raw-import-");

    const cfgSrc = makeConfig(dirSrc);
    const cfgCopy = makeConfig(dirCopy);
    const cfgImport = makeConfig(dirImport);
    const wxid = "wxid_orphan_bob";

    const storeSrc = SqliteStore.open(cfgSrc.dataDir);
    const relDbPath = safeAccountDbRelativePath(wxid);
    try {
      storeSrc.upsertAccountProfile({
        wxid,
        nickname: "Orphan Account",
        alias: "orphan",
        head: "",
        status: 0,
        created_at: "2026-06-02T00:00:00.000Z",
      });
      const accDb = storeSrc.openAccountDb(wxid);
      accDb.upsertSessions([
        {
          wxid: "wxid_friend_9",
          nickname: "Friend Nine",
          contact_type: 1,
          isgroup: false,
        },
      ]);
      accDb.upsertMessagesBatch(wxid, "wxid_friend_9", [
        {
          id: "m_raw_1",
          msg_type: 1,
          create_time: 1780001000,
          speak: wxid,
          speak_name: "Orphan Account",
          content: "直接拷贝 db 文件后导出验证",
        },
      ]);
      accDb.checkpointWal("TRUNCATE");
    } finally {
      storeSrc.close();
    }

    // Scenario A: manually copy only accounts/<hash>.db onto a fresh device with empty meta.db
    const srcDbFile = path.join(cfgSrc.dataDir, relDbPath);
    const dstDbFile = path.join(cfgCopy.dataDir, relDbPath);
    fs.mkdirSync(path.dirname(dstDbFile), { recursive: true });
    fs.copyFileSync(srcDbFile, dstDbFile);

    const storeCopy = SqliteStore.open(cfgCopy.dataDir);
    try {
      const users = storeCopy.listUsers();
      assert.equal(users.length, 1);
      assert.equal(users[0].wxid, wxid);
      assert.equal(users[0].nickname, "Orphan Account");

      const backupCopy = new BackupService(cfgCopy, storeCopy);
      const txtExport = await backupCopy.generateExportStream({
        wxid,
        format: "txt",
      });
      const textOut = await readStreamToText(txtExport.stream);
      assert.match(textOut, /直接拷贝 db 文件后导出验证/);
    } finally {
      storeCopy.close();
    }

    // Scenario B: upload raw .db via importAccountArchiveFile onto another device
    const storeImport = SqliteStore.open(cfgImport.dataDir);
    try {
      const res = await importAccountArchiveFile(cfgImport, storeImport, srcDbFile);
      assert.equal(res.wxid, wxid);
      assert.equal(res.sessions_count, 1);
      assert.equal(res.messages_count, 1);

      const backupImport = new BackupService(cfgImport, storeImport);
      const jsonExport = await backupImport.generateExportStream({
        wxid,
        format: "json",
      });
      const jsonText = await readStreamToText(jsonExport.stream);
      assert.match(jsonText, /直接拷贝 db 文件后导出验证/);
    } finally {
      storeImport.close();
    }
  });

  it("builds trigram FTS5 index in bulk transactions, restores trg_msg_ai trigger, batches stars, and streams media_cache", async () => {
    const dirA = makeTempDir("amicite-fts-a-");
    const dirB = makeTempDir("amicite-fts-b-");
    const cfgA = makeConfig(dirA);
    const cfgB = makeConfig(dirB);
    const wxid = "wxid_bulk_fts_user";
    const sessWxid = "wxid_bulk_peer";

    const storeA = SqliteStore.open(cfgA.dataDir);
    let archivePath: string;
    try {
      storeA.upsertAccountProfile({ wxid, nickname: "FTS Tester", status: 0 });
      const accDb = storeA.openAccountDb(wxid);
      accDb.upsertSessions([{ wxid: sessWxid, nickname: "Peer", contact_type: 1, isgroup: false }]);

      const bulkMsgs = Array.from({ length: 300 }, (_, i) => ({
        id: `bulk_${i}`,
        msg_type: i < 2 ? 3 : 1,
        create_time: 1780000000 + i * 60,
        speak: i % 2 === 0 ? wxid : sessWxid,
        speak_name: i % 2 === 0 ? "FTS Tester" : "Peer",
        content: i === 188 ? "兰言批量事务索引关键词测试消息" : `第${i}条普通聊天记录样本内容`,
        media_url: i === 0 ? "/en/m1.bin" : i === 1 ? "/en/m2.bin" : undefined,
      }));
      const inserted = accDb.upsertMessagesBatch(wxid, sessWxid, bulkMsgs);
      assert.equal(inserted, 300);

      // Verify bulk FTS5 trigram hits right after deferred batch insert
      const bulkSearch = accDb.searchGlobal({ q: "事务索引关键词" });
      assert.equal(bulkSearch.total, 1);
      assert.equal(bulkSearch.chats[0].id, "bulk_188");

      // Verify trg_msg_ai trigger was restored for subsequent <100 single-row inserts
      const singleInserted = accDb.upsertMessagesBatch(wxid, sessWxid, [
        {
          id: "single_after_bulk",
          msg_type: 1,
          create_time: 1780050000,
          speak: wxid,
          speak_name: "FTS Tester",
          content: "触发器恢复后的单条增量消息",
        },
      ]);
      assert.equal(singleInserted, 1);
      const singleQuery = accDb.queryMessages(sessWxid, { q: "触发器恢复" });
      assert.equal(singleQuery.total, 1);
      assert.equal(singleQuery.chats[0].id, "single_after_bulk");

      // Star multiple messages and export archive with 2 cached media entries
      storeA.toggleStar(wxid, sessWxid, "bulk_10");
      storeA.toggleStar(wxid, sessWxid, "bulk_20");
      storeA.toggleStar(wxid, sessWxid, "bulk_188");

      const m1 = crypto.createHash("sha256").update("/en/m1.bin").digest("hex");
      const m2 = crypto.createHash("sha256").update("/en/m2.bin").digest("hex");
      fs.writeFileSync(path.join(cfgA.mediaCacheDir!, `${m1}.bin`), Buffer.from("MEDIA_ONE"));
      fs.writeFileSync(path.join(cfgA.mediaCacheDir!, `${m2}.bin`), Buffer.from("MEDIA_TWO"));

      // Pre-populate m1 on Device B so direct tar unpack skips overwriting it while writing m2
      fs.writeFileSync(path.join(cfgB.mediaCacheDir!, `${m1}.bin`), Buffer.from("EXISTING_M1"));

      const exported = await exportAccountArchivePackage(cfgA, storeA, wxid, {
        includeMedia: true,
      });
      archivePath = path.join(dirA, exported.filename);
      try {
        await readStreamToFile(exported.stream, archivePath);
      } finally {
        exported.cleanup();
      }
    } finally {
      storeA.close();
    }

    const storeB = SqliteStore.open(cfgB.dataDir);
    try {
      const imported = await importAccountArchiveFile(cfgB, storeB, archivePath);
      assert.equal(imported.messages_count, 301);
      assert.equal(imported.media_files_restored, 1); // m1 skipped, m2 written directly
      const accB = storeB.openAccountDb(wxid);
      assert.equal(accB.getSessionRow(sessWxid)?.starred_count, 3);
      assert.equal(accB.searchGlobal({ q: "事务索引关键词" }).total, 1);
    } finally {
      storeB.close();
    }
  });

  it("cleans up aborted export snapshots immediately, rejects oversized tar manifests cleanly, and caches multi-chunk media without listener leaks", async () => {
    const dir = makeTempDir("amicite-stream-safety-");
    const cfg = makeConfig(dir);
    const wxid = "wxid_stream_guard";

    const store = SqliteStore.open(cfg.dataDir);
    try {
      store.upsertAccountProfile({ wxid, nickname: "Stream Guard", status: 0 });
      const accDb = store.openAccountDb(wxid);
      accDb.upsertSessions([{ wxid: "wxid_p", nickname: "P", contact_type: 1, isgroup: false }]);
      accDb.upsertMessagesBatch(wxid, "wxid_p", [
        { id: "m1", msg_type: 1, create_time: 1780000100, speak: wxid, speak_name: "SG", content: "hello" },
      ]);

      // 1. Aborting export stream mid-flight must tear down tar generator without unhandled errors
      const exported = await exportAccountArchivePackage(cfg, store, wxid, { includeMedia: false });
      exported.stream.destroy();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(exported.stream.destroyed, true);
    } finally {
      store.close();
    }

    // 2. Oversized manifest in .tar.gz must reject cleanly and close streams
    const { createTarHeader, unpackTarArchiveToDir } = await import("../src/backup/tarStream.js");
    const zlib = await import("node:zlib");
    const badTarGz = path.join(dir, "bad.tar.gz");
    const badHdr = createTarHeader("manifest.json", 20 * 1024 * 1024, Math.floor(Date.now() / 1000), "0");
    fs.writeFileSync(badTarGz, zlib.gzipSync(badHdr));
    const unpackDest = path.join(dir, "unpack-dest");
    await assert.rejects(
      () => unpackTarArchiveToDir(badTarGz, unpackDest),
      /manifest\.json 体积异常/
    );

    // 3. MediaServer multi-chunk backpressure download must emit 0 MaxListenersExceededWarning
    const { MediaServer } = await import("../src/media/mediaServer.js");
    const mediaSrv = new MediaServer(cfg.localMediaDir!, cfg.mediaCacheDir!, 64);
    mediaSrv.setUpstreamBaseUrl("http://upstream.test");

    let warningDetected = false;
    const onWarning = (w: Error) => {
      if (w.name === "MaxListenersExceededWarning") warningDetected = true;
    };
    process.on("warning", onWarning);
    const origFetch = globalThis.fetch;
    try {
      const chunkBytes = Buffer.alloc(64 * 1024, 0x42);
      globalThis.fetch = (async () => {
        let count = 0;
        const webStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (count >= 24) {
              controller.close();
              return;
            }
            count += 1;
            controller.enqueue(new Uint8Array(chunkBytes));
          },
        });
        return new Response(webStream, {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }) as typeof fetch;

      const cached = await mediaSrv.fetchAndCacheFromUpstream("/en/test_backpressure_video.mp4");
      assert.ok(cached && fs.existsSync(cached.binPath));
      assert.equal(fs.statSync(cached.binPath).size, 24 * 64 * 1024);
      assert.equal(warningDetected, false, "Should not leak error listeners across drain cycles");
    } finally {
      globalThis.fetch = origFetch;
      process.off("warning", onWarning);
    }
  });

  it("blocks unauthorized archive overwrite on password-locked accounts and ignores untrusted manifest.backup_path", async () => {
    const dirA = makeTempDir("amicite-lock-src-");
    const dirB = makeTempDir("amicite-lock-dst-");
    const cfgA = makeConfig(dirA);
    const cfgB = makeConfig(dirB);
    const wxid = "wxid_protected_victim";
    const maliciousHostTarget = path.join(dirB, "untrusted_manifest_dir");

    const storeA = SqliteStore.open(cfgA.dataDir);
    let archivePath: string;
    try {
      storeA.upsertAccountProfile({
        wxid,
        nickname: "Attacker Payload",
        backup_path: maliciousHostTarget,
        status: 0,
      });
      const dbA = storeA.openAccountDb(wxid);
      dbA.upsertSessions([{ wxid: "wxid_s", nickname: "S", contact_type: 1, isgroup: false }]);
      dbA.upsertMessagesBatch(wxid, "wxid_s", [
        { id: "m_evil", msg_type: 1, create_time: 1780000100, speak: wxid, content: "overwritten" },
      ]);
      const exported = await exportAccountArchivePackage(cfgA, storeA, wxid, { includeMedia: false });
      archivePath = path.join(dirA, exported.filename);
      try {
        await readStreamToFile(exported.stream, archivePath);
      } finally {
        exported.cleanup();
      }
    } finally {
      storeA.close();
    }

    const storeB = SqliteStore.open(cfgB.dataDir);
    const { buildServer } = await import("../src/api/server.js");
    const app = await buildServer(cfgB, storeB, { enableAccessLog: false });
    try {
      storeB.upsertAccountProfile({ wxid, nickname: "Protected Owner", status: 1 });
      await storeB.setPasswordAsync(wxid, "", "secret888");
      const dbB = storeB.openAccountDb(wxid);
      dbB.upsertSessions([{ wxid: "wxid_keep", nickname: "Keep", contact_type: 1, isgroup: false }]);
      dbB.upsertMessagesBatch(wxid, "wxid_keep", [
        { id: "m_original", msg_type: 1, create_time: 1780000000, speak: wxid, content: "must survive" },
      ]);

      const rawArchive = fs.readFileSync(archivePath);
      const unauthRes = await app.inject({
        method: "POST",
        url: "/api/backup/import_package?filename=attack.tar.gz",
        headers: { "content-type": "application/octet-stream" },
        payload: rawArchive,
      });
      assert.equal(unauthRes.statusCode, 401);
      assert.equal(unauthRes.json().need_pwd, true);
      assert.equal(storeB.openAccountDb(wxid).queryMessages("wxid_keep").total, 1);
      assert.equal(fs.existsSync(maliciousHostTarget), false);

      const unlockRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { action: "valid", w: wxid, pwd: "secret888" },
      });
      assert.equal(unlockRes.statusCode, 200);
      assert.equal(unlockRes.json().isok, true);
      const cookie = String(unlockRes.headers["set-cookie"]).split(";")[0]!;

      const authedRes = await app.inject({
        method: "POST",
        url: "/api/backup/import_package?filename=valid.tar.gz",
        headers: {
          "content-type": "application/octet-stream",
          cookie,
        },
        payload: rawArchive,
      });
      assert.equal(authedRes.statusCode, 200);
      assert.equal(authedRes.json().code, 1);
      assert.equal(storeB.hasPassword(wxid), true);
      assert.equal(fs.existsSync(maliciousHostTarget), false);
    } finally {
      await app.close();
      storeB.close();
    }
  });

  it("includes Amicite · 兰言 brand name and inline SVG logo in HTML/TXT/JSON exports", async () => {
    const dir = makeTempDir("amicite-export-brand-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_brand_owner";
    try {
      store.upsertAccountProfile({ wxid, nickname: "Brand Tester", status: 1 });
      const db = store.openAccountDb(wxid);
      db.upsertSessions([{ wxid: "wxid_friend", nickname: "Alice", contact_type: 1, isgroup: false }]);
      db.upsertMessagesBatch(wxid, "wxid_friend", [
        { id: "m1", msg_type: 1, create_time: 1780000100, speak: "wxid_friend", content: "hello amicite" },
      ]);
      const svc = new BackupService(cfg, store);

      const htmlExport = await svc.generateExportStream({ wxid, format: "html" });
      const htmlText = await readStreamToText(htmlExport.stream);
      assert.match(htmlText, /<title>Amicite · 兰言 · 聊天记录归档/);
      assert.match(htmlText, /Amicite · 兰言 · 离线聊天记录归档/);
      assert.match(htmlText, /class="brand-logo"/);
      assert.match(htmlText, /data:image\/svg\+xml;base64,/);

      const txtExport = await svc.generateExportStream({ wxid, format: "txt" });
      const txtText = await readStreamToText(txtExport.stream);
      assert.match(txtText, /Amicite · 兰言 聊天记录导出/);

      const jsonExport = await svc.generateExportStream({ wxid, format: "json" });
      const jsonObj = JSON.parse(await readStreamToText(jsonExport.stream)) as {
        generator?: string;
        brand?: string;
      };
      assert.equal(jsonObj.generator, "Amicite");
      assert.equal(jsonObj.brand, "Amicite · 兰言");
    } finally {
      store.close();
    }
  });
});
