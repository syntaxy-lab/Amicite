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
import type { AppConfig } from "../src/core/config.js";
import {
  collectCopyTasksSkippingEncryptedBlobs,
  copyWxBackupAccountMedia,
} from "../src/xb-parser/xbMediaCopy.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import type { StoredMessage } from "../src/db/types.js";
import { MediaServer } from "../src/media/mediaServer.js";
import {
  executeDeepTempCacheCleanup,
  inspectStorageTempCache,
  invalidateStorageTempCache,
} from "../src/sync/storageCacheRelief.js";
import { createAliasedTransportDriver } from "../src/transport/aliasedTransportDriver.js";
import type { WeChatTransportDriver } from "../src/transport/types.js";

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
    let archivePath: string;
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

  it("keeps hex canonical accounts online in aliasedTransportDriver even when offline wxid_ aliases are linked", async () => {
    const dir = makeTempDir("amicite-alias-conn-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const hexCanonical = "0123456789abcdef0123456789abcdef";
    const offlineAlias = "wxid_offline_xb_import";

    try {
      store.upsertAccountProfile({
        wxid: hexCanonical,
        nickname: "Hex Online",
        alias: "alice_wx",
        status: 1,
      });
      store.linkAccountAlias(offlineAlias, hexCanonical, "alice_wx");

      const requestedRemoteIds: string[] = [];
      const mockInner: WeChatTransportDriver = {
        driverName: "mock-alias",
        isConfigured: () => true,
        isAvailable: async () => true,
        startQrLogin: async () => ({
          sessionId: "s1",
          qrData: "",
          expiresAt: 0,
          nextRefreshAt: 0,
          state: "waiting",
          message: "",
        }),
        pollQrLogin: async () => ({
          sessionId: "s1",
          state: "waiting",
          message: "",
          expiresAt: 0,
          nextRefreshAt: 0,
        }),
        listRemoteAccounts: async () => [
          {
            wxid: hexCanonical,
            nickname: "Hex Online",
            alias: "alice_wx",
            status: 1,
          },
        ],
        getAccountConnection: async (remoteWxid) => {
          requestedRemoteIds.push(remoteWxid);
          return remoteWxid === hexCanonical
            ? { state: "online" }
            : { state: "offline" };
        },
        logout: async () => undefined,
        listRemoteSessions: async (remoteWxid) => {
          requestedRemoteIds.push(remoteWxid);
          return [];
        },
        async *streamSessionMessages() {
          // empty
        },
        startRemoteRestore: async () => ({
          phase: "completed",
          proc: 1,
          speedBps: 0,
          etaMs: 0,
          transferredCount: 0,
          totalCount: 0,
          msg: "done",
        }),
        pollRemoteRestore: async () => ({
          phase: "completed",
          proc: 1,
          speedBps: 0,
          etaMs: 0,
          transferredCount: 0,
          totalCount: 0,
          msg: "done",
        }),
      };

      const aliased = createAliasedTransportDriver(mockInner, store);

      // Before listRemoteAccounts is even called, toRemote prefers hex canonical over offline wxid_ alias
      await aliased.listRemoteSessions(hexCanonical);
      assert.equal(requestedRemoteIds[0], hexCanonical);

      // getAccountConnection resolves online via listRemoteAccounts + mapRemoteAccount
      const conn = await aliased.getAccountConnection(hexCanonical);
      assert.equal(conn.state, "online");

      // Alias query also resolves to online hex canonical
      const aliasConn = await aliased.getAccountConnection(offlineAlias);
      assert.equal(aliasConn.state, "online");
    } finally {
      store.close();
    }
  });

  it("populates detected_dirs sorted by total_bytes and bypasses TTL cache on force=1", async () => {
    const dir = makeTempDir("amicite-detected-dirs-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer(cfg.localMediaDir!, cfg.mediaCacheDir!, 32);

    try {
      const root1 = cfg.localMediaDir!;
      const root2 = path.join(dir, "custom-storage");
      fs.mkdirSync(root2, { recursive: true });
      store.upsertAccountProfile({ wxid: "wxid_det_1", nickname: "Det1", status: 0 });
      store.setKV("user_path:wxid_det_1", root2);

      // Root 1: 1000 bytes encrypted + 2500 bytes unreferenced MigrationFiles = 3500 bytes
      const r1Mig = path.join(root1, "WeChatFiles", "wxid_det_1", "MigrationFiles", "sess_a");
      fs.mkdirSync(r1Mig, { recursive: true });
      fs.writeFileSync(path.join(r1Mig, "BAK_0_TEXT"), Buffer.alloc(1000, 1));
      fs.writeFileSync(path.join(r1Mig, "aborted_chunk.dat"), Buffer.alloc(2500, 2));

      // Root 2: 5000 bytes encrypted (larger -> sorted first)
      const r2Mig = path.join(root2, "WeChatFiles", "wxid_det_1", "BackupFiles", "sess_b");
      fs.mkdirSync(r2Mig, { recursive: true });
      fs.writeFileSync(path.join(r2Mig, "Backup.db"), Buffer.alloc(5000, 3));

      const first = await inspectStorageTempCache({ cfg, store, mediaServer });
      assert.equal(first.detected_dirs.length, 2);
      assert.equal(first.detected_dirs[0]!.path, fs.realpathSync(root2));
      assert.equal(first.detected_dirs[0]!.encrypted_temp_bytes, 5000);
      assert.equal(first.detected_dirs[0]!.total_bytes, 5000);
      assert.equal(first.detected_dirs[1]!.path, fs.realpathSync(root1));
      assert.equal(first.detected_dirs[1]!.encrypted_temp_bytes, 1000);
      assert.equal(first.detected_dirs[1]!.aborted_unreferenced_bytes, 2500);
      assert.equal(first.detected_dirs[1]!.total_bytes, 3500);

      // Mutate root1 and verify cached vs force=1 HTTP route
      fs.writeFileSync(path.join(r1Mig, "BAK_1_MEDIA"), Buffer.alloc(4000, 4));
      const app = await buildServer(cfg, store, { enableAccessLog: false });
      try {
        const cachedHttp = await app.inject({
          method: "GET",
          url: "/api/app/storage/temp_cache",
        });
        assert.equal(cachedHttp.statusCode, 200);
        assert.equal(cachedHttp.json().encrypted_temp_bytes, 6000);

        const forcedHttp = await app.inject({
          method: "GET",
          url: "/api/app/storage/temp_cache?force=1",
        });
        assert.equal(forcedHttp.statusCode, 200);
        const forcedBody = forcedHttp.json() as {
          encrypted_temp_bytes: number;
          detected_dirs: Array<{ path: string; total_bytes: number }>;
        };
        assert.equal(forcedBody.encrypted_temp_bytes, 10000);
        assert.equal(forcedBody.detected_dirs[0]!.path, fs.realpathSync(root1));
        assert.equal(forcedBody.detected_dirs[0]!.total_bytes, 7500);

        // executeDeepTempCacheCleanup deletes encrypted chunks by default while keeping unreferenced unless opted in
        store.upsertAccountProfile({ wxid: "wxid_det_1", nickname: "DetUser", status: 1 });
        store.openAccountDb("wxid_det_1").upsertMessagesBatch("wxid_det_1", "peer_1", [
          {
            id: "m_keep_1",
            msg_type: 1,
            create_time: 1700000000,
            speak: "peer_1",
            content: "db record",
          },
        ]);
        const cleanupEncryptedRes = await app.inject({
          method: "POST",
          url: "/api/app/storage/temp_cache",
          payload: {},
        });
        assert.equal(cleanupEncryptedRes.statusCode, 200);
        const encBody = cleanupEncryptedRes.json() as {
          deleted_files: number;
          encrypted_temp_bytes: number;
          aborted_unreferenced_bytes: number;
          reclaimable_bytes: number;
        };
        assert.equal(encBody.deleted_files, 3);
        assert.equal(encBody.encrypted_temp_bytes, 0);
        assert.equal(encBody.aborted_unreferenced_bytes, 2500);
        assert.equal(encBody.reclaimable_bytes, 0);
        assert.equal(fs.existsSync(path.join(r1Mig, "BAK_0_TEXT")), false);
        assert.equal(fs.existsSync(path.join(r1Mig, "aborted_chunk.dat")), true);

        const cleanupUnrefRes = await app.inject({
          method: "POST",
          url: "/api/app/storage/temp_cache",
          payload: { include_unreferenced_migration: true },
        });
        assert.equal(cleanupUnrefRes.statusCode, 200);
        const unrefBody = cleanupUnrefRes.json() as {
          deleted_files: number;
          aborted_unreferenced_bytes: number;
        };
        assert.equal(unrefBody.deleted_files, 1);
        assert.equal(unrefBody.aborted_unreferenced_bytes, 0);
        assert.equal(fs.existsSync(path.join(r1Mig, "aborted_chunk.dat")), false);
      } finally {
        await app.close();
      }
    } finally {
      store.close();
    }
  });

  it("moves referenced /WeChatFiles and per-account media_cache cleanly in migrateAccountStorageAsync and updates media_root", async () => {
    const dir = makeTempDir("amicite-storage-migrate-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_mig_media";

    try {
      store.upsertAccountProfile({ wxid, nickname: "Mig Media", status: 0 });
      const db = store.openAccountDb(wxid);
      const relMedia = `/WeChatFiles/${wxid}/BackupFiles/s1/media/pic_01.jpg`;
      const relDup = `/WeChatFiles/${wxid}/BackupFiles/s1/media/dup_02.jpg`;
      db.upsertSessions([{ wxid: "wxid_p", nickname: "P", contact_type: 1, isgroup: false }]);
      db.upsertMessagesBatch(wxid, "wxid_p", [
        {
          id: "m1",
          msg_type: 3,
          create_time: 1780000100,
          speak: wxid,
          content: "[图片]",
          media_url: relMedia,
        },
        {
          id: "m2",
          msg_type: 3,
          create_time: 1780000200,
          speak: wxid,
          content: "[图片]",
          media_url: relDup,
        },
      ]);

      // Seed files in dataDir/WeChatFiles/...
      const srcMedia1 = path.join(cfg.dataDir, relMedia.slice(1));
      const srcMedia2 = path.join(cfg.dataDir, relDup.slice(1));
      fs.mkdirSync(path.dirname(srcMedia1), { recursive: true });
      fs.writeFileSync(srcMedia1, Buffer.from("PIC_ONE_BYTES"));
      fs.writeFileSync(srcMedia2, Buffer.from("DUP_BYTES"));

      const customDir1 = path.join(dir, "custom-1");
      const preExistingDup = path.join(customDir1, relDup.slice(1));
      fs.mkdirSync(path.dirname(preExistingDup), { recursive: true });
      fs.writeFileSync(preExistingDup, Buffer.from("DUP_BYTES"));

      // Step 1: Migrate dataDir -> customDir1
      const res1 = await store.migrateAccountStorageAsync(wxid, customDir1, cfg.mediaCacheDir);
      assert.equal(res1.migrated, true);
      assert.equal(fs.existsSync(path.join(customDir1, relMedia.slice(1))), true);
      assert.equal(fs.existsSync(srcMedia1), false);
      assert.equal(fs.existsSync(srcMedia2), false); // equal-size dup unlinked from old location
      assert.equal(fs.existsSync(path.join(cfg.dataDir, "WeChatFiles")), false); // empty subdirs pruned
      assert.equal(fs.existsSync(cfg.dataDir), true); // dataDir itself preserved
      assert.equal(store.getKV(`media_root:${wxid}`), path.resolve(customDir1));

      // Step 2: Seed per-account media_cache in customDir1 and migrate customDir1 -> customDir2
      const hash1 = crypto.createHash("sha256").update(relMedia).digest("hex");
      const oldCacheFile = path.join(customDir1, "media_cache", `${hash1}.bin`);
      fs.mkdirSync(path.dirname(oldCacheFile), { recursive: true });
      fs.writeFileSync(oldCacheFile, Buffer.from("CACHED_PIC"));

      const customDir2 = path.join(dir, "custom-2");
      const res2 = await store.migrateAccountStorageAsync(wxid, customDir2, cfg.mediaCacheDir);
      assert.equal(res2.migrated, true);
      assert.equal(fs.existsSync(path.join(customDir2, relMedia.slice(1))), true);
      assert.equal(fs.existsSync(path.join(customDir1, relMedia.slice(1))), false);
      assert.equal(fs.existsSync(path.join(customDir2, "media_cache", `${hash1}.bin`)), true);
      assert.equal(fs.existsSync(oldCacheFile), false);
      assert.equal(store.getKV(`media_root:${wxid}`), path.resolve(customDir2));

      // Step 3: External unrelated media_root:<wxid> is preserved on subsequent migration
      const externalRef = path.join(dir, "external-ref-root");
      store.setKV(`media_root:${wxid}`, externalRef);
      const customDir3 = path.join(dir, "custom-3");
      await store.migrateAccountStorageAsync(wxid, customDir3, cfg.mediaCacheDir);
      assert.equal(store.getKV(`media_root:${wxid}`), externalRef);
    } finally {
      store.close();
    }
  });

  it("guards concurrent migration and DB handle reopens during migrateAccountStorageAsync and deduplicates refUrls", async () => {
    const dir = makeTempDir("amicite-async-migrate-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_async_mig";

    try {
      store.upsertAccountProfile({ wxid, nickname: "Async Mig", status: 0 });
      const db = store.openAccountDb(wxid);
      const sharedMediaUrl = `/WeChatFiles/${wxid}/BackupFiles/s1/media/shared_pic.jpg`;
      db.upsertSessions([{ wxid: "wxid_p", nickname: "P", contact_type: 1, isgroup: false }]);
      // Insert two messages referencing the exact same media_url
      db.upsertMessagesBatch(wxid, "wxid_p", [
        {
          id: "m_dup_1",
          msg_type: 3,
          create_time: 1780000100,
          speak: wxid,
          content: "[图片]",
          media_url: sharedMediaUrl,
        },
        {
          id: "m_dup_2",
          msg_type: 3,
          create_time: 1780000200,
          speak: wxid,
          content: "[图片]",
          media_url: sharedMediaUrl,
        },
      ]);

      const srcMedia = path.join(cfg.dataDir, sharedMediaUrl.slice(1));
      fs.mkdirSync(path.dirname(srcMedia), { recursive: true });
      fs.writeFileSync(srcMedia, Buffer.from("ASYNC_MEDIA_PAYLOAD"));

      const nextDir = path.join(dir, "async-custom-dir");
      const origRename = fs.promises.rename;
      let releaseDbRename!: () => void;
      const dbRenameEntered = new Promise<void>((resolveEnter) => {
        const dbRenameGate = new Promise<void>((resolveGate) => {
          releaseDbRename = resolveGate;
        });
        fs.promises.rename = (async (src: fs.PathLike, dst: fs.PathLike) => {
          if (String(src).endsWith(".db")) {
            resolveEnter();
            await dbRenameGate;
          }
          return origRename.call(fs.promises, src, dst);
        }) as typeof fs.promises.rename;
      });

      const migrationPromise = store.migrateAccountStorageAsync(
        wxid,
        nextDir,
        cfg.mediaCacheDir
      );

      try {
        await dbRenameEntered;

        // While DB move is in flight, findAccountDb returns undefined & openAccountDb/concurrent migrate throw
        assert.equal(store.findAccountDb(wxid), undefined);
        assert.throws(() => store.openAccountDb(wxid), /账号存储目录正在迁移中/);
        await assert.rejects(
          () => store.migrateAccountStorageAsync(wxid, path.join(dir, "other"), cfg.mediaCacheDir),
          /账号存储目录正在迁移中/
        );
      } finally {
        releaseDbRename();
        fs.promises.rename = origRename;
      }

      const res = await migrationPromise;
      assert.equal(res.migrated, true);
      assert.equal(fs.existsSync(res.dbPath), true);
      assert.equal(fs.existsSync(path.join(nextDir, sharedMediaUrl.slice(1))), true);
      assert.equal(fs.existsSync(srcMedia), false);
      assert.equal(fs.existsSync(path.join(cfg.dataDir, "WeChatFiles")), false);
      assert.equal(store.getKV(`media_root:${wxid}`), path.resolve(nextDir));
      assert.equal(store.openAccountDb(wxid).getSummary().messages_count, 2);
    } finally {
      store.close();
    }
  });

  it("enforces ensureAdminAccess on POST /api/app/device_name when locked accounts exist", async () => {
    const dir = makeTempDir("amicite-admin-device-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });
    const wxid = "wxid_admin_lock";

    try {
      // Allowed when no account has a password
      const openPost = await app.inject({
        method: "POST",
        url: "/api/app/device_name",
        payload: { device_name: "Open NAS" },
      });
      assert.equal(openPost.statusCode, 200);
      assert.equal(openPost.json().custom_device_name, "Open NAS");

      // Lock an account with a password
      store.upsertAccountProfile({ wxid, nickname: "Admin Lock", status: 0 });
      await store.setPasswordAsync(wxid, "", "adminpass123");

      // GET remains accessible; POST without unlock cookie returns 401 need_pwd: true
      const getRes = await app.inject({ method: "GET", url: "/api/app/device_name" });
      assert.equal(getRes.statusCode, 200);

      const blockedPost = await app.inject({
        method: "POST",
        url: "/api/app/device_name",
        payload: { device_name: "Unauthorized Rename" },
      });
      assert.equal(blockedPost.statusCode, 401);
      assert.equal(blockedPost.json().need_pwd, true);
      assert.equal(store.getKV("device_name"), "Open NAS");

      // Unlock the protected account -> POST /api/app/device_name succeeds
      const unlockRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { action: "valid", w: wxid, pwd: "adminpass123" },
      });
      assert.equal(unlockRes.statusCode, 200);
      assert.equal(unlockRes.json().isok, true);
      const cookie = String(unlockRes.headers["set-cookie"]).split(";")[0]!;

      const allowedPost = await app.inject({
        method: "POST",
        url: "/api/app/device_name",
        headers: { cookie },
        payload: { device_name: "Authorized NAS" },
      });
      assert.equal(allowedPost.statusCode, 200);
      assert.equal(allowedPost.json().custom_device_name, "Authorized NAS");
      assert.equal(store.getKV("device_name"), "Authorized NAS");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("lazily and chunkedly collects referenced media URLs in inspectStorageTempCache without full-table UNION", async () => {
    const dir = makeTempDir("amicite-lazy-temp-cache-");
    const cfg = makeConfig(dir);
    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer(cfg.localMediaDir!, cfg.mediaCacheDir!, 32);
    const wxid = "wxid_lazy_scan";

    try {
      store.upsertAccountProfile({ wxid, nickname: "Lazy Scan", status: 0 });
      const db = store.openAccountDb(wxid);
      const refRel = `/WeChatFiles/${wxid}/MigrationFiles/sess_a/kept.jpg`;
      db.upsertSessions([
        {
          wxid: "sess_a",
          nickname: "Peer A",
          contact_type: 1,
          isgroup: false,
          small_head: "/WeChatFiles/sess_head.jpg",
        },
      ]);
      db.upsertMessagesBatch(wxid, "sess_a", [
        {
          id: "m1",
          msg_type: 3,
          create_time: 1780000100,
          speak: wxid,
          content: "[图片]",
          media_url: refRel,
        },
        {
          id: "m2",
          msg_type: 3,
          create_time: 1780000200,
          speak: "sess_a",
          content: "[图片]",
          thumb_url: `/WeChatFiles/${wxid}/BackupFiles/sess_a/thumb.jpg`,
          speak_head: "https://wx.qlogo.cn/avatar.jpg",
        },
        {
          id: "m3",
          msg_type: 1,
          create_time: 1780000300,
          speak: wxid,
          content: "hello",
        },
      ]);

      // Chunked iterator yields all referenced URLs across small chunks
      const chunkedUrls: string[] = [];
      for (const chunk of db.iterateReferencedMediaUrlChunks(1)) {
        chunkedUrls.push(...chunk);
      }
      assert.ok(chunkedUrls.includes(refRel));
      assert.ok(chunkedUrls.includes("/WeChatFiles/sess_head.jpg"));
      assert.ok(chunkedUrls.includes("https://wx.qlogo.cn/avatar.jpg"));

      // Spy on legacy UNION method and chunked iterator: when no MigrationFiles candidates exist, neither runs
      let unionCalled = 0;
      let chunkedCalled = 0;
      const origUnion = db.collectReferencedMediaUrls.bind(db);
      const origIter = db.iterateReferencedMediaUrlChunks.bind(db);
      db.collectReferencedMediaUrls = () => {
        unionCalled += 1;
        return origUnion();
      };
      db.iterateReferencedMediaUrlChunks = (chunkSize?: number) => {
        chunkedCalled += 1;
        return origIter(chunkSize);
      };

      const backupDir = path.join(cfg.localMediaDir!, "WeChatFiles", wxid, "BackupFiles", "sess_a");
      fs.mkdirSync(backupDir, { recursive: true });
      fs.writeFileSync(path.join(backupDir, "BAK_0_TEXT"), Buffer.alloc(512, 1));

      const noMigReport = await inspectStorageTempCache({ cfg, store, mediaServer, force: true });
      assert.equal(noMigReport.encrypted_temp_bytes, 512);
      assert.equal(unionCalled, 0);
      assert.equal(chunkedCalled, 0);

      // Once MigrationFiles candidates exist, only chunked iterator runs (never legacy 3-table UNION)
      const migDir = path.join(cfg.localMediaDir!, "WeChatFiles", wxid, "MigrationFiles", "sess_a");
      fs.mkdirSync(migDir, { recursive: true });
      fs.writeFileSync(path.join(migDir, "kept.jpg"), Buffer.alloc(1234, 2));
      fs.writeFileSync(path.join(migDir, "aborted.jpg"), Buffer.alloc(2345, 3));

      const withMigReport = await inspectStorageTempCache({ cfg, store, mediaServer, force: true });
      assert.equal(unionCalled, 0);
      assert.equal(chunkedCalled, 1);
      assert.equal(withMigReport.aborted_unreferenced_files, 1);
      assert.equal(withMigReport.aborted_unreferenced_bytes, 2345);

      // When wxid is actively uploading/migrating, its files are excluded from cache/temp alerts
      const activeUploadReport = await inspectStorageTempCache({
        cfg,
        store,
        mediaServer,
        force: true,
        activeUploadWxids: [wxid],
      });
      assert.equal(activeUploadReport.active_upload, true);
      assert.equal(activeUploadReport.encrypted_temp_bytes, 0);
      assert.equal(activeUploadReport.aborted_unreferenced_bytes, 0);
      assert.equal(activeUploadReport.detected_dirs.length, 0);
    } finally {
      store.close();
    }
  });

  it("recognizes and safely cleans already-imported WxBackup source dirs and stale default media copies while protecting reference mode", async () => {
    const root = makeTempDir("amicite-redundant-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer(cfg.localMediaDir ?? "", cfg.mediaCacheDir ?? "", 16);
    try {
      const wxid = "wxid_redundant_1";
      const customStorageDir = path.join(root, "custom-wechat");
      fs.mkdirSync(customStorageDir, { recursive: true });
      store.upsertAccountProfile({ wxid, nickname: "CleanUser", status: 0 });
      store.setKV(`user_path:${wxid}`, customStorageDir);

      // Stand-alone WxBackup directory directly under customStorageDir + unrelated sibling Weixin/
      const srcAccountDir = path.join(customStorageDir, wxid);
      const xbPath = path.join(srcAccountDir, `${wxid}.xb`);
      createSyntheticXbDb(xbPath, wxid, [
        { id: 1, session: "peer_a", speak: "peer_a", msg_type: 1, content: "first", create_time: 1700000100 },
        { id: 2, session: "peer_b", speak: wxid, msg_type: 1, content: "last", create_time: 1700000200 },
      ]);
      const srcMediaFile = path.join(
        srcAccountDir,
        "BackupFiles",
        "android_1",
        "media",
        "h1",
        "pic.jpg"
      );
      fs.mkdirSync(path.dirname(srcMediaFile), { recursive: true });
      fs.writeFileSync(srcMediaFile, Buffer.alloc(1024, 7));
      const searchIdxFile = path.join(srcAccountDir, "search.index", "store", "meta.bin");
      fs.mkdirSync(path.dirname(searchIdxFile), { recursive: true });
      fs.writeFileSync(searchIdxFile, Buffer.alloc(2048, 8));

      const unrelatedPCFile = path.join(customStorageDir, "Weixin", "Cache", "keep.bin");
      fs.mkdirSync(path.dirname(unrelatedPCFile), { recursive: true });
      fs.writeFileSync(unrelatedPCFile, Buffer.from("keep"));

      // Stale copy in default cfg.dataDir/WeChatFiles when active storage is customStorageDir
      const staleDefaultMedia = path.join(
        cfg.dataDir,
        "WeChatFiles",
        wxid,
        "BackupFiles",
        "android_1",
        "media",
        "h1",
        "pic.jpg"
      );
      fs.mkdirSync(path.dirname(staleDefaultMedia), { recursive: true });
      fs.writeFileSync(staleDefaultMedia, Buffer.alloc(1024, 7));

      // Before import: unsynced .xb must be flagged, never marked redundant
      const beforeReport = await inspectStorageTempCache({ cfg, store, mediaServer, force: true });
      assert.equal(beforeReport.has_unsynced_xb, true);
      assert.equal(beforeReport.redundant_imported_dirs?.length ?? 0, 0);

      // Import with copy mode -> creates target WeChatFiles media + records copy source
      await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: srcAccountDir,
        mediaMode: "copy",
      });

      const afterImportReport = await inspectStorageTempCache({ cfg, store, mediaServer, force: true });
      assert.equal(afterImportReport.has_unsynced_xb, false);
      const redundantPaths = (afterImportReport.redundant_imported_dirs ?? []).map((d) => d.path);
      assert.ok(redundantPaths.includes(fs.realpathSync(srcAccountDir)));
      assert.ok(redundantPaths.includes(fs.realpathSync(path.join(cfg.dataDir, "WeChatFiles", wxid))));
      const srcEntry = afterImportReport.redundant_imported_dirs!.find(
        (d) => d.path === fs.realpathSync(srcAccountDir)
      )!;
      assert.equal(srcEntry.kind, "imported_wxbackup");
      assert.equal(srcEntry.has_xb, true);
      assert.equal(srcEntry.has_search_index, true);

      // Even if KV ledger is absent (pre-upgrade already-imported folder fallback), DB+media verification still recognizes it
      store.setKV("wxbackup_imported_sources", "");
      const fallbackReport = await inspectStorageTempCache({ cfg, store, mediaServer, force: true });
      assert.ok(
        (fallbackReport.redundant_imported_dirs ?? []).some(
          (d) => d.path === fs.realpathSync(srcAccountDir)
        )
      );

      // Simulate active phone upload while cleaning imported source via HTTP endpoint
      store.upsertAccountProfile({ wxid, nickname: "CleanUser", status: 1 });
      const app = await buildServer(cfg, store, { enableAccessLog: false });
      try {
        const cleanRes = await app.inject({
          method: "POST",
          url: "/api/app/storage/temp_cache",
          payload: {
            include_media_cache: false,
            include_encrypted_temp: false,
            include_unreferenced_migration: false,
            include_imported_dirs: true,
            cleanup_imported_dirs: [srcAccountDir],
          },
        });
        assert.equal(cleanRes.statusCode, 200);
        const body = cleanRes.json() as {
          code: number;
          removed_redundant_dirs?: number;
          redundant_imported_dirs?: Array<{ path: string }>;
        };
        assert.equal(body.code, 1);
        assert.equal(body.removed_redundant_dirs, 1);
        assert.equal(fs.existsSync(srcAccountDir), false);
        // Active WeChatFiles target & unrelated Weixin dir must stay intact
        const liveTargetPic = path.join(
          customStorageDir,
          "WeChatFiles",
          wxid,
          "BackupFiles",
          "android_1",
          "media",
          "h1",
          "pic.jpg"
        );
        assert.equal(fs.existsSync(liveTargetPic), true);
        assert.equal(fs.statSync(liveTargetPic).size, 1024);
        assert.equal(fs.existsSync(unrelatedPCFile), true);
      } finally {
        await app.close();
      }

      // Clean stale default media copy too
      const cleanStale = await executeDeepTempCacheCleanup({
        cfg,
        store,
        mediaServer,
        includeEncryptedTemp: false,
        includeImportedDirs: true,
      });
      assert.equal(cleanStale.removed_redundant_dirs, 1);
      assert.equal(fs.existsSync(path.join(cfg.dataDir, "WeChatFiles", wxid)), false);

      // Reference mode source must NEVER be marked redundant
      const refWxid = "wxid_ref_protect";
      store.upsertAccountProfile({ wxid: refWxid, nickname: "RefUser", status: 0 });
      const refSrcDir = path.join(root, "ref-backup", refWxid);
      createSyntheticXbDb(path.join(refSrcDir, `${refWxid}.xb`), refWxid, [
        { id: 1, session: "peer_r", speak: "peer_r", msg_type: 1, content: "ref", create_time: 1700000500 },
      ]);
      const refMedia = path.join(refSrcDir, "BackupFiles", "s_r", "media", "h2", "keep.jpg");
      fs.mkdirSync(path.dirname(refMedia), { recursive: true });
      fs.writeFileSync(refMedia, Buffer.alloc(512, 9));
      await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: refSrcDir,
        mediaMode: "reference",
      });
      const refReport = await inspectStorageTempCache({ cfg, store, mediaServer, force: true });
      assert.equal(
        (refReport.redundant_imported_dirs ?? []).some((d) => d.path === fs.realpathSync(refSrcDir)),
        false
      );
      assert.equal(fs.existsSync(refMedia), true);

      // Cleaning all unreferenced MigrationFiles with cached prevReport must immediately refresh redundant_imported_dirs
      const orphanWxid = "wxid_orphan_rescan";
      store.upsertAccountProfile({ wxid: orphanWxid, nickname: "OrphanRescan", status: 0 });
      const orphanSrcDir = path.join(root, "protocol-shares", "data", "WeChatFiles", orphanWxid);
      createSyntheticXbDb(path.join(orphanSrcDir, `${orphanWxid}.xb`), orphanWxid, [
        { id: 1, session: "peer_o", speak: "peer_o", msg_type: 1, content: "ok", create_time: 1700000600 },
      ]);
      const orphanKeepMedia = path.join(orphanSrcDir, "BackupFiles", "s_o", "media", "h3", "kept.jpg");
      fs.mkdirSync(path.dirname(orphanKeepMedia), { recursive: true });
      fs.writeFileSync(orphanKeepMedia, Buffer.alloc(512, 5));
      await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: orphanSrcDir,
        mediaMode: "copy",
      });
      // Inject an unreferenced MigrationFiles attachment after import
      const orphanUnrefFile = path.join(
        orphanSrcDir,
        "MigrationFiles",
        "android_o",
        "media",
        "h4",
        "aborted.jpg"
      );
      fs.mkdirSync(path.dirname(orphanUnrefFile), { recursive: true });
      fs.writeFileSync(orphanUnrefFile, Buffer.alloc(2048, 3));
      const localCfg: AppConfig = {
        ...cfg,
        localMediaDir: path.join(root, "protocol-shares"),
      };
      const cachedBefore = await inspectStorageTempCache({
        cfg: localCfg,
        store,
        mediaServer,
        force: true,
      });
      assert.equal(cachedBefore.has_unsynced_xb, false);
      assert.equal(cachedBefore.aborted_unreferenced_bytes, 2048);
      // Unreferenced MigrationFiles orphans must NOT block recognizing the verified .xb source dir as redundant
      assert.ok(
        (cachedBefore.redundant_imported_dirs ?? []).some(
          (d) => d.path === fs.realpathSync(orphanSrcDir)
        )
      );
      // Conversely, a DB-referenced MigrationFiles file missing from target MUST still block redundant marking
      const orphanMissingRefFile = path.join(
        orphanSrcDir,
        "MigrationFiles",
        "android_o",
        "media",
        "h4",
        "missing_ref.jpg"
      );
      fs.writeFileSync(orphanMissingRefFile, Buffer.alloc(1024, 6));
      store.openAccountDb(orphanWxid).upsertMessagesBatch(orphanWxid, "peer_o", [
        {
          id: "m_orphan_ref",
          msg_type: 3,
          create_time: 1700000700,
          speak: "peer_o",
          content: "[图片]",
          media_url: "MigrationFiles/android_o/media/h4/missing_ref.jpg",
        },
      ]);
      const blockedReport = await inspectStorageTempCache({
        cfg: localCfg,
        store,
        mediaServer,
        force: true,
      });
      assert.equal(
        (blockedReport.redundant_imported_dirs ?? []).some(
          (d) => d.path === fs.realpathSync(orphanSrcDir)
        ),
        false
      );
      fs.rmSync(orphanMissingRefFile, { force: true });
      await inspectStorageTempCache({ cfg: localCfg, store, mediaServer, force: true });
      const afterUnrefClean = await executeDeepTempCacheCleanup({
        cfg: localCfg,
        store,
        mediaServer,
        includeEncryptedTemp: false,
        includeUnreferencedMigration: true,
      });
      assert.equal(afterUnrefClean.aborted_unreferenced_bytes, 0);
      assert.equal(fs.existsSync(orphanUnrefFile), false);
      assert.ok(
        (afterUnrefClean.redundant_imported_dirs ?? []).some(
          (d) => d.path === fs.realpathSync(orphanSrcDir)
        )
      );
    } finally {
      store.close();
    }
  });
});
