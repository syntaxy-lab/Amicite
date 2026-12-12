import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { buildServer } from "../src/api/server.js";
import { exportAccountArchivePackage } from "../src/backup/archivePackage.js";
import { importWxBackupFolder } from "../src/backup/wxBackupImport.js";
import {
  collectCopyTasksSkippingEncryptedBlobs,
  copyWxBackupAccountMedia,
} from "../src/backup/wxBackupMediaCopy.js";
import type { AppConfig } from "../src/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import type { StoredMessage } from "../src/db/types.js";
import { MediaServer } from "../src/media/mediaServer.js";
import {
  executeDeepTempCacheCleanup,
  inspectStorageTempCache,
  invalidateStorageTempCache,
} from "../src/sync/storageCacheRelief.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(root: string): AppConfig {
  const dataDir = path.join(root, "data");
  const webDir = path.join(root, "web");
  const localMediaDir = path.join(root, "local-media");
  const mediaCacheDir = path.join(dataDir, "media_cache");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(localMediaDir, { recursive: true });
  fs.mkdirSync(mediaCacheDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>ok</title>");
  return {
    addr: "127.0.0.1:0",
    host: "127.0.0.1",
    port: 0,
    webDir,
    dataDir,
    version: "1.1.17",
    localMediaDir,
    mediaCacheDir,
    mediaCacheMaxMb: 64,
  };
}

function encodeWxBackupHex(plain: string): string {
  const buf = Buffer.from(plain, "utf8");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ 0x61;
  }
  return buf.toString("hex");
}

function createSyntheticXbDb(
  xbPath: string,
  wxid: string,
  rows: Array<{
    id: number;
    session: string;
    speak: string;
    msg_type: number;
    content: string;
    create_time: number;
    new_msgid?: number | bigint;
  }>
): void {
  fs.mkdirSync(path.dirname(xbPath), { recursive: true });
  const db = new DatabaseSync(xbPath);
  try {
    db.exec(`
      CREATE TABLE map (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, value TEXT);
      CREATE TABLE wx_config (id INTEGER PRIMARY KEY AUTOINCREMENT, wxid TEXT DEFAULT '', ex TEXT DEFAULT '');
      CREATE TABLE wx_friend (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        friend_id TEXT,
        nickname TEXT DEFAULT '',
        small_head TEXT DEFAULT '',
        remark TEXT DEFAULT '',
        contact_type INTEGER DEFAULT 1,
        alias TEXT DEFAULT '',
        country TEXT DEFAULT '',
        provice TEXT DEFAULT '',
        city TEXT DEFAULT '',
        sex INTEGER DEFAULT 0,
        status INTEGER DEFAULT 0
      );
      CREATE TABLE wx_chat (
        id INTEGER PRIMARY KEY,
        session TEXT,
        speak TEXT,
        msg_type INTEGER,
        content TEXT,
        xml TEXT DEFAULT '',
        type INTEGER DEFAULT 0,
        status INTEGER DEFAULT 0,
        create_time INTEGER,
        msg_source TEXT DEFAULT '',
        push_content TEXT DEFAULT '',
        new_msgid INTEGER DEFAULT 0,
        msg_seq INTEGER DEFAULT 0,
        mutable_media_id_list TEXT DEFAULT '',
        ex TEXT DEFAULT ''
      );
    `);
    db.prepare("INSERT INTO wx_config (wxid) VALUES (?)").run(wxid);
    db.prepare("INSERT INTO wx_friend (friend_id, nickname) VALUES (?, ?)").run(wxid, "Owner");
    const insertChat = db.prepare(`
      INSERT INTO wx_chat (id, session, speak, msg_type, content, create_time, new_msgid)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      insertChat.run(
        r.id,
        r.session,
        r.speak,
        r.msg_type,
        encodeWxBackupHex(r.content),
        r.create_time,
        r.new_msgid ?? 0
      );
    }
  } finally {
    db.close();
  }
}

afterEach(() => {
  invalidateStorageTempCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Import performance, deferred chunked FTS5, async archive job & temp_cache cache", () => {
  it("batches multi-session inserts in one tx, defers FTS5 to chunked flush, and deduplicates legacy short IDs", async () => {
    const dir = makeTempDir("amicite-bulk-fts-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_bulk_owner";
    try {
      store.upsertAccountProfile({ wxid, nickname: "Bulk Owner", status: 0 });
      const accDb = store.openAccountDb(wxid);

      // Seed one legacy short-ID message before bulk ingest
      accDb.upsertMessagesBatch(wxid, "wxid_s1", [
        {
          id: "42",
          msg_type: 1,
          create_time: 1780000100,
          speak: "wxid_s1",
          speak_name: "Peer 1",
          content: "历史短ID消息需要升级对齐",
        },
      ]);

      accDb.beginBulkIngest();
      const startRowid = accDb.getBulkIngestStartRowid();
      assert.equal(startRowid, 1);

      const bySession = new Map<string, StoredMessage[]>();
      const s1Msgs: StoredMessage[] = [
        // Same content/time/speak with canonical 64-bit msg_id -> upgrades rowid=1 instead of duplicating
        {
          id: "9000000000042",
          msg_type: 1,
          create_time: 1780000100,
          speak: "wxid_s1",
          speak_name: "Peer 1",
          content: "历史短ID消息需要升级对齐",
        },
      ];
      for (let i = 0; i < 600; i += 1) {
        s1Msgs.push({
          id: String(9100000000000 + i),
          msg_type: 1,
          create_time: 1780001000 + i,
          speak: i % 2 === 0 ? wxid : "wxid_s1",
          speak_name: i % 2 === 0 ? "Bulk Owner" : "Peer 1",
          content: i === 333 ? "跨会话批量分片索引命中词甲" : `会话一普通消息内容_${i}`,
        });
      }
      const s2Msgs: StoredMessage[] = [];
      for (let i = 0; i < 650; i += 1) {
        s2Msgs.push({
          id: String(9200000000000 + i),
          msg_type: 1,
          create_time: 1780002000 + i,
          speak: i % 2 === 0 ? wxid : "wxid_s2",
          speak_name: i % 2 === 0 ? "Bulk Owner" : "Peer 2",
          content: i === 444 ? "跨会话批量分片索引命中词乙" : `会话二普通消息内容_${i}`,
        });
      }
      bySession.set("wxid_s1", s1Msgs);
      bySession.set("wxid_s2", s2Msgs);

      const added = accDb.upsertMessagesMultiSessionBatch(wxid, bySession);
      assert.equal(added, 1250);

      // Verify FTS5 was deferred during active bulk scope
      assert.equal(accDb.searchGlobal({ q: "命中词甲" }).total, 0);
      assert.equal(accDb.getBulkFtsFlushedUpToRowid(), startRowid);

      // Flush in 1000-row chunks (min clamped to 1000) and verify progress callback
      const progressCalls: Array<{ processedRows: number; totalRows: number }> = [];
      const indexed = await accDb.flushBulkFtsChunked({
        chunkSize: 1000,
        onProgress: (p) => progressCalls.push({ processedRows: p.processedRows, totalRows: p.totalRows }),
      });
      assert.equal(indexed, 1250);
      assert.equal(progressCalls.length, 2);
      assert.equal(progressCalls[1]!.processedRows, progressCalls[1]!.totalRows);
      assert.ok(progressCalls[1]!.processedRows >= 1250);

      // Insert one more batch inside bulk scope WITHOUT calling flushBulkFtsChunked -> endBulkIngest must flush it
      accDb.upsertMessagesBatch(wxid, "wxid_s2", [
        {
          id: "9300000000001",
          msg_type: 1,
          create_time: 1780009999,
          speak: wxid,
          speak_name: "Bulk Owner",
          content: "结束阶段兜底补刷索引关键词",
        },
      ]);
      accDb.endBulkIngest();

      assert.equal(accDb.searchGlobal({ q: "命中词甲" }).total, 1);
      assert.equal(accDb.searchGlobal({ q: "命中词乙" }).total, 1);
      assert.equal(accDb.searchGlobal({ q: "兜底补刷索引" }).total, 1);

      // Legacy short ID upgraded in place without duplicate row
      assert.equal(accDb.getSessionRow("wxid_s1")?.msg_count, 601);
      assert.equal(accDb.hasMessage("wxid_s1", "9000000000042"), true);
      assert.equal(accDb.hasMessage("wxid_s1", "42"), false);

      // trg_msg_ai restored after endBulkIngest
      accDb.upsertMessagesBatch(wxid, "wxid_s1", [
        {
          id: "9400000000001",
          msg_type: 1,
          create_time: 1780010000,
          speak: wxid,
          speak_name: "Bulk Owner",
          content: "触发器恢复后的实时检索验证",
        },
      ]);
      assert.equal(accDb.searchGlobal({ q: "实时检索验证" }).total, 1);
    } finally {
      store.close();
    }
  });

  it("emits preparing, messages, indexing, media, finalizing phases and copies media concurrently in wxBackupImport", async () => {
    const dir = makeTempDir("amicite-xb-phases-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer(cfg.localMediaDir!, cfg.mediaCacheDir!, 32);
    const wxid = "wxid_xb_phase_user";

    try {
      const xbFolder = path.join(dir, "xb-source");
      const accountDir = path.join(xbFolder, "WeChatFiles", wxid);
      const xbPath = path.join(accountDir, `${wxid}.xb`);
      const mediaSrcDir = path.join(accountDir, "BackupFiles", "sess_a", "media");
      fs.mkdirSync(mediaSrcDir, { recursive: true });
      for (let i = 0; i < 12; i += 1) {
        fs.writeFileSync(path.join(mediaSrcDir, `pic_${i}.jpg`), Buffer.alloc(1024, i + 1));
      }

      const rows = Array.from({ length: 50 }, (_, i) => ({
        id: i + 1,
        session: i % 2 === 0 ? "wxid_peer_a" : "wxid_peer_b",
        speak: i % 2 === 0 ? wxid : "wxid_peer_a",
        msg_type: 1,
        content: `微备份阶段进度测试消息_${i}`,
        create_time: 1780000000 + i * 10,
        new_msgid: BigInt(9500000000000 + i),
      }));
      createSyntheticXbDb(xbPath, wxid, rows);

      // Verify collectCopyTasksSkippingEncryptedBlobs & copyWxBackupAccountMedia directly
      const collected: Array<{ src: string; dst: string; size: number }> = [];
      const totalBytes = await collectCopyTasksSkippingEncryptedBlobs(
        mediaSrcDir,
        path.join(dir, "direct-dst"),
        collected
      );
      assert.equal(collected.length, 12);
      assert.equal(totalBytes, 12 * 1024);

      const copyProgressEvents: Array<{ copiedFiles: number; etaMs: number }> = [];
      const directCopied = await copyWxBackupAccountMedia(
        accountDir,
        wxid,
        path.join(dir, "media-test-out"),
        {
          onProgress: (info) => {
            copyProgressEvents.push({ copiedFiles: info.copiedFiles, etaMs: info.etaMs });
          },
        }
      );
      assert.equal(directCopied, 12);
      assert.ok(copyProgressEvents.some((e) => e.copiedFiles === 12 && e.etaMs === 0));

      const seenPhases = new Set<string>();
      const progressLog: Array<{ phase: string; proc: number }> = [];
      const result = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: xbFolder,
        mediaMode: "copy",
        onProgress: (p) => {
          seenPhases.add(p.phase);
          progressLog.push({ phase: p.phase, proc: p.proc });
        },
      });

      assert.equal(result.accounts.length, 1);
      assert.equal(result.total_added_messages, 50);
      assert.equal(result.total_media_files_copied, 12);
      assert.deepEqual(
        ["preparing", "messages", "indexing", "media", "finalizing"].every((ph) =>
          seenPhases.has(ph)
        ),
        true
      );
      assert.equal(store.openAccountDb(wxid).searchGlobal({ q: "阶段进度测试" }).total, 50);
    } finally {
      store.close();
    }
  });

  it("supports async POST /api/backup/import_package?async=1, SSE archive_import_progress, and GET /api/backup/import_job", async () => {
    const dirA = makeTempDir("amicite-async-src-");
    const dirB = makeTempDir("amicite-async-dst-");
    const cfgA = makeConfig(dirA);
    const cfgB = makeConfig(dirB);
    const wxid = "wxid_async_archive";

    const storeA = SqliteStore.open(cfgA.dataDir);
    let archivePath = "";
    try {
      storeA.upsertAccountProfile({ wxid, nickname: "Async Archive User", status: 1 });
      const dbA = storeA.openAccountDb(wxid);
      dbA.upsertSessions([{ wxid: "wxid_p", nickname: "Peer", contact_type: 1, isgroup: false }]);
      dbA.upsertMessagesBatch(wxid, "wxid_p", [
        {
          id: "m_async_1",
          msg_type: 3,
          create_time: 1780000100,
          speak: wxid,
          content: "[图片]",
          media_url: "/en/async_pic.jpg",
        },
      ]);
      const hash = crypto.createHash("sha256").update("/en/async_pic.jpg").digest("hex");
      fs.writeFileSync(path.join(cfgA.mediaCacheDir!, `${hash}.bin`), Buffer.from("ASYNC_MEDIA"));

      const pkg = await exportAccountArchivePackage(cfgA, storeA, wxid, { includeMedia: true });
      archivePath = path.join(dirA, pkg.filename);
      const { pipeline } = await import("node:stream/promises");
      await pipeline(pkg.stream, fs.createWriteStream(archivePath));
    } finally {
      storeA.close();
    }

    const storeB = SqliteStore.open(cfgB.dataDir);
    const app = await buildServer(cfgB, storeB, { enableAccessLog: false });
    try {
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const sseEvents: Array<Record<string, unknown>> = [];

      const sseDone = new Promise<void>((resolve) => {
        const req = http.get(`${address}/api/events/stream`, (res) => {
          let buf = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buf += chunk;
            const lines = buf.split("\n\n");
            buf = lines.pop() ?? "";
            for (const block of lines) {
              const dataLine = block
                .split("\n")
                .find((l) => l.startsWith("data: "));
              if (!dataLine) continue;
              const parsed = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
              sseEvents.push(parsed);
              if (
                parsed.type === "archive_import_progress" &&
                parsed.status === "completed"
              ) {
                req.destroy();
                resolve();
              }
            }
          });
        });
        req.on("error", () => resolve());
      });

      // Wait briefly so SSE stream connects before triggering job
      await new Promise((r) => setTimeout(r, 50));

      // Invalid archive format rejected immediately in async mode
      const badRes = await app.inject({
        method: "POST",
        url: "/api/backup/import_package?async=1",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from("not-a-gzip-or-sqlite"),
      });
      assert.equal(badRes.statusCode, 400);

      // Missing job ID returns 404
      const missingJobRes = await app.inject({
        method: "GET",
        url: "/api/backup/import_job?id=does_not_exist",
      });
      assert.equal(missingJobRes.statusCode, 404);

      const rawArchive = fs.readFileSync(archivePath);
      const startRes = await app.inject({
        method: "POST",
        url: "/api/backup/import_package?async=1",
        headers: { "content-type": "application/octet-stream" },
        payload: rawArchive,
      });
      assert.equal(startRes.statusCode, 200);
      const startBody = startRes.json() as { code: number; started: boolean; job_id: string };
      assert.equal(startBody.code, 1);
      assert.equal(startBody.started, true);
      assert.ok(startBody.job_id);

      let finalJob: Record<string, unknown> | undefined;
      for (let i = 0; i < 60; i += 1) {
        const pollRes = await app.inject({
          method: "GET",
          url: `/api/backup/import_job?id=${encodeURIComponent(startBody.job_id)}`,
        });
        assert.equal(pollRes.statusCode, 200);
        const pollBody = pollRes.json() as { code: number; job: Record<string, unknown> };
        finalJob = pollBody.job;
        if (finalJob.status === "completed" || finalJob.status === "error") {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      await Promise.race([sseDone, new Promise((r) => setTimeout(r, 1500))]);

      assert.equal(finalJob?.status, "completed");
      assert.equal(finalJob?.phase, "completed");
      assert.equal(finalJob?.proc, 1);
      assert.equal(finalJob?.wxid, wxid);

      const archiveEvents = sseEvents.filter(
        (e) => e.type === "archive_import_progress" && e.job_id === startBody.job_id
      );
      assert.ok(archiveEvents.length >= 2);
      assert.equal(archiveEvents[archiveEvents.length - 1]?.status, "completed");
      assert.equal(storeB.openAccountDb(wxid).getSummary().messages_count, 1);
    } finally {
      await app.close();
      storeB.close();
    }
  });

  it("caches inspectStorageTempCache for 30s, deduplicates concurrent calls, and invalidates on cleanup", async () => {
    const dir = makeTempDir("amicite-temp-cache-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer(cfg.localMediaDir!, cfg.mediaCacheDir!, 32);

    try {
      const stagingDir = path.join(cfg.dataDir, "app_update.staging");
      fs.mkdirSync(stagingDir, { recursive: true });
      fs.writeFileSync(path.join(stagingDir, "bundle.tar.gz"), Buffer.alloc(4096, 1));

      // Concurrent calls share the same in-flight scan and return identical results
      const [r1, r2] = await Promise.all([
        inspectStorageTempCache({ cfg, store, mediaServer }),
        inspectStorageTempCache({ cfg, store, mediaServer }),
      ]);
      assert.equal(r1.update_staging_bytes, 4096);
      assert.equal(r2.update_staging_bytes, 4096);

      // Adding another file within 30s still hits TTL cache
      fs.writeFileSync(path.join(stagingDir, "extra.bin"), Buffer.alloc(2048, 2));
      const rCached = await inspectStorageTempCache({ cfg, store, mediaServer });
      assert.equal(rCached.update_staging_bytes, 4096);

      // Executing cleanup invalidates cache and reflects zero staging bytes
      const cleaned = await executeDeepTempCacheCleanup({ cfg, store, mediaServer });
      assert.equal(cleaned.update_staging_bytes, 0);
      assert.ok(cleaned.deleted_files >= 2);

      const rAfter = await inspectStorageTempCache({ cfg, store, mediaServer });
      assert.equal(rAfter.update_staging_bytes, 0);
    } finally {
      store.close();
    }
  });
});
