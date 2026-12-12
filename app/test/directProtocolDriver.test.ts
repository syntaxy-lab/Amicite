import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buildServer } from "../src/api/server.js";
import { detectLocalDeviceName, resolveDeviceNameInfo, type AppConfig } from "../src/config.js";
import { API_CODE } from "../src/constants.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { BackupCoordinator } from "../src/sync/backupCoordinator.js";
import { AppEventBus } from "../src/events/eventBus.js";
import { AccountSessionManager } from "../src/session/accountSessionManager.js";
import { createTransportDriver } from "../src/transport/createDriver.js";
import {
  DirectProtocolDriver,
  mapProtocolQrState,
  stripCommercialFields,
} from "../src/transport/directProtocolDriver.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(root: string, protocolUrl = ""): AppConfig {
  const dataDir = path.join(root, "data");
  const webDir = path.join(root, "web");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  return {
    addr: "127.0.0.1:0",
    host: "127.0.0.1",
    port: 0,
    webDir,
    dataDir,
    version: "1.0.0",
    protocolUrl,
    mediaCacheDir: path.join(dataDir, "media_cache"),
    mediaCacheMaxMb: 32,
  };
}

async function startMockProtocolServer(
  handler: (req: http.IncomingMessage, url: URL) => { status?: number; body: unknown }
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const out = handler(req, url);
    const payload = JSON.stringify(out.body);
    res.writeHead(out.status ?? 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected server address");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("createTransportDriver & protocol helpers", () => {
  it("selects direct-protocol over http-bridge and handles unconfigured state", () => {
    assert.equal(createTransportDriver({}).isConfigured(), false);
    assert.equal(createTransportDriver({}).driverName, "unconfigured");

    const bridgeOnly = createTransportDriver({ bridgeUrl: "http://127.0.0.1:20395" });
    assert.equal(bridgeOnly.isConfigured(), true);
    assert.equal(bridgeOnly.driverName, "http-bridge");

    const both = createTransportDriver({
      protocolUrl: "http://127.0.0.1:20390",
      bridgeUrl: "http://127.0.0.1:20395",
    });
    assert.equal(both.isConfigured(), true);
    assert.equal(both.driverName, "direct-protocol");
  });

  it("maps protocol QR status codes and strips commercial fields cleanly", () => {
    assert.equal(mapProtocolQrState(1), "confirmed");
    assert.equal(mapProtocolQrState(3), "qr_ready");
    assert.equal(mapProtocolQrState(10), "qr_ready");
    assert.equal(mapProtocolQrState(11), "scanned");
    assert.equal(mapProtocolQrState(-2), "scanned");
    assert.equal(mapProtocolQrState(12), "confirming");
    assert.equal(mapProtocolQrState(30), "lan_verify");
    assert.equal(mapProtocolQrState(13), "timeout");
    assert.equal(mapProtocolQrState(14), "cancelled");
    assert.equal(mapProtocolQrState(15), "error");
    assert.equal(mapProtocolQrState(16), "captcha_required");
    assert.equal(mapProtocolQrState(17), "error");
    assert.equal(mapProtocolQrState(18), "error");

    const cleaned = stripCommercialFields({
      wxid: "wxid_1",
      nickname: "Alice",
      vip: true,
      vip_expire: 99999,
      free_count: 10,
      can_use: false,
      can_backup: false,
      can_restore: false,
    });
    assert.deepEqual(cleaned, { wxid: "wxid_1", nickname: "Alice" });
  });
});

describe("DirectProtocolDriver monolith integration & optimal algorithms", () => {
  it("handles QR login, rate limit 1104, delta QR delivery, and profile enrichment", async () => {
    let loginAttempts = 0;
    let statusCalls = 0;
    let listCalls = 0;
    let captureStopCalls = 0;
    let swipvalidErrCalls = 0;
    let receivedDeviceQuery = "";
    let receivedDeviceHeader = "";

    const mock = await startMockProtocolServer((req, url) => {
      if (url.pathname === "/api/capture/stop") {
        captureStopCalls += 1;
        return { body: { code: 1, msg: "ok" } };
      }
      if (url.pathname === "/api/wx/swipvalid_err") {
        swipvalidErrCalls += 1;
        return { body: { code: 1, msg: "ok" } };
      }
      if (url.pathname === "/api/wx/login") {
        loginAttempts += 1;
        receivedDeviceQuery = url.searchParams.get("device_name") || "";
        const rawHdr = req.headers["x-trim-username"];
        receivedDeviceHeader = typeof rawHdr === "string" ? rawHdr : "";
        if (loginAttempts === 1) {
          return { body: { code: 1104, msg: "请求频繁", freq_qr_time: 2 } };
        }
        return {
          body: {
            code: 1,
            cid: "cid_42",
            qr: "BASE64_QR_INIT",
            qr_expired: 180,
            status: 10,
          },
        };
      }
      if (url.pathname === "/api/wx/status") {
        statusCalls += 1;
        if (statusCalls === 1) {
          // Same QR -> delta optimization omits qr on HTTP response
          return { body: { status: 3, qr: "BASE64_QR_INIT", msg: "ok" } };
        }
        if (statusCalls === 2) {
          // Rotated QR -> delta optimization includes new qr
          return { body: { status: 3, qr: "BASE64_QR_ROTATED" } };
        }
        if (statusCalls === 3) {
          return { body: { status: 11 } };
        }
        if (statusCalls === 4) {
          return { body: { status: 16 } };
        }
        if (statusCalls === 5) {
          return { body: { status: 12 } };
        }
        if (statusCalls === 6) {
          return { body: { status: 30 } };
        }
        return { body: { status: 1, nickname: "Alice" } };
      }
      if (url.pathname === "/api/wx/list") {
        listCalls += 1;
        return {
          body: {
            code: 1,
            users: [
              {
                wxid: "wxid_alice",
                nickname: "Alice",
                alias: "alice_id",
                head: "https://example.com/a.jpg",
                status: 1,
                vip: true,
                can_backup: false,
              },
            ],
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });

    const root = makeTempDir("amicite-direct-qr-");
    const cfg = { ...makeConfig(root, mock.url), deviceName: "Test’s Laptop" };
    const store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    try {
      const resolved = resolveDeviceNameInfo(cfg, () => "");
      assert.equal(resolved.device_name, "Test’s Laptop");
      assert.equal(resolved.source, "local");
      assert.ok(typeof detectLocalDeviceName() === "string");

      // 1st attempt hits upstream rate limit 1104 with freq_qr_time countdown metadata
      const rateLimited = (await app.inject({ method: "POST", url: "/api/wx/login", payload: {} })).json();
      assert.equal(rateLimited.code, API_CODE.BAD_PARAMS);
      assert.equal(rateLimited.device_name, "Test’s Laptop");
      assert.equal(rateLimited.rate_limited, true);
      assert.equal(rateLimited.retry_after_sec, 120);
      assert.ok(rateLimited.next_refresh_at > Date.now());
      assert.match(rateLimited.msg, /频繁/);

      // 2nd attempt succeeds directly via DirectProtocolDriver and forwards X-Trim-Username (ASCII-normalized)
      const started = (await app.inject({ method: "POST", url: "/api/wx/login", payload: {} })).json();
      assert.equal(started.code, API_CODE.OK);
      assert.equal(started.session_id, "proto_cid_42");
      assert.ok(started.next_refresh_at > Date.now());
      assert.equal(started.device_name, "Test’s Laptop");
      assert.equal(receivedDeviceQuery, "Test’s Laptop");
      assert.equal(receivedDeviceHeader, "Test's Laptop");
      assert.equal(started.qr, "BASE64_QR_INIT");
      assert.equal(started.state, "qr_ready");

      // Reopening dialog / requesting login within cooldown reuses active QR instead of calling upstream again
      const reused = (await app.inject({ method: "POST", url: "/api/wx/login", payload: { force: true } })).json();
      assert.equal(reused.code, API_CODE.OK);
      assert.equal(reused.session_id, "proto_cid_42");
      assert.equal(loginAttempts, 2);

      // Poll #1: unchanged QR is omitted from JSON response, device_name is preserved
      const p1 = (await app.inject({ method: "GET", url: "/api/wx/status?session_id=proto_cid_42" })).json();
      assert.equal(p1.state, "qr_ready");
      assert.equal(p1.device_name, "Test’s Laptop");
      assert.equal("qr" in p1, false);

      // Poll #2: rotated QR is sent
      const p2 = (await app.inject({ method: "GET", url: "/api/wx/status?session_id=proto_cid_42" })).json();
      assert.equal(p2.state, "qr_ready");
      assert.equal(p2.qr, "BASE64_QR_ROTATED");

      // Poll #3: scanned
      const p3 = (await app.inject({ method: "GET", url: "/api/wx/status?session_id=proto_cid_42" })).json();
      assert.equal(p3.state, "scanned");

      // Poll #4: captcha_required
      const p4 = (await app.inject({ method: "GET", url: "/api/wx/status?session_id=proto_cid_42" })).json();
      assert.equal(p4.state, "captcha_required");

      // Poll #5: confirming (slider passed -> automatically stops capture without reporting error)
      const p5 = (await app.inject({ method: "GET", url: "/api/wx/status?session_id=proto_cid_42" })).json();
      assert.equal(p5.state, "confirming");

      // Poll #6: lan_verify (waiting for phone confirmation)
      const p6 = (await app.inject({ method: "GET", url: "/api/wx/status?session_id=proto_cid_42" })).json();
      assert.equal(p6.state, "lan_verify");

      // Poll #7: confirmed (status=1) -> falls back to /api/wx/list and strips commercial fields
      const p7 = (await app.inject({ method: "GET", url: "/api/wx/status?session_id=proto_cid_42" })).json();
      assert.equal(p7.state, "confirmed");
      assert.equal(p7.account.wxid, "wxid_alice");
      assert.equal(p7.account.alias, "alice_id");
      assert.equal(listCalls, 1);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(captureStopCalls, 1);
      assert.equal(swipvalidErrCalls, 0);

      // Missing / expired server session returns session_missing=true so client can re-acquire cleanly
      const missingRes = (
        await app.inject({ method: "GET", url: "/api/wx/status?session_id=proto_nonexistent" })
      ).json();
      assert.equal(missingRes.code, API_CODE.BAD_PARAMS);
      assert.equal(missingRes.session_missing, true);

      // Verify status=0 preserves state and status=17 resolves single online protocol user into already_online
      const mock17 = await startMockProtocolServer((_req, url) => {
        if (url.pathname === "/api/wx/login") {
          return { body: { code: 1, cid: "cid_17", qr: "QR17", status: 10 } };
        }
        if (url.pathname === "/api/wx/status") {
          if (statusCalls++ === 100) return { body: { status: 16 } };
          if (statusCalls === 102) return { body: { status: 0 } };
          return { body: { status: 17 } };
        }
        if (url.pathname === "/api/wx/list") {
          return {
            body: {
              code: 1,
              users: [{ wxid: "wxid_existing", nickname: "Bob", head: "https://ex/b.jpg", status: 1 }],
            },
          };
        }
        return { status: 404, body: {} };
      });
      try {
        statusCalls = 100;
        const driver17 = new DirectProtocolDriver(mock17.url);
        const s17 = await driver17.startQrLogin();
        assert.equal((await driver17.pollQrLogin(s17.sessionId)).state, "captcha_required");
        assert.equal((await driver17.pollQrLogin(s17.sessionId)).state, "captcha_required");
        const resolved17 = await driver17.pollQrLogin(s17.sessionId);
        assert.equal(resolved17.state, "already_online");
        assert.equal(resolved17.account?.wxid, "wxid_existing");
        assert.equal(resolved17.account?.nickname, "Bob");
      } finally {
        await mock17.close();
      }

      // Verify status=17 with single OFFLINE protocol user syncs into local store, switches to w=wxid relogin (status=2 push), and forwards scope=all deletion
      let remoteDeletedWxid = "";
      let offlineStage = 0;
      const mockOffline17 = await startMockProtocolServer((_req, url) => {
        if (url.pathname === "/api/wx/login") {
          const wParam = url.searchParams.get("w") || "";
          if (!wParam) {
            return { body: { code: 1, cid: "cid_off_1", qr: "QR_OFF_1", status: 10 } };
          }
          assert.equal(wParam, "wxid_off");
          return { body: { code: 1, cid: "cid_off_2", status: 2 } };
        }
        if (url.pathname === "/api/wx/status") {
          offlineStage += 1;
          if (offlineStage === 1) return { body: { status: 17 } };
          return { body: { status: 1, nickname: "OfflineBob" } };
        }
        if (url.pathname === "/api/wx/list") {
          return {
            body: {
              code: 1,
              users: [
                {
                  wxid: "wxid_off",
                  nickname: "OfflineBob",
                  head: "https://ex/ob.jpg",
                  status: offlineStage >= 2 ? 1 : 0,
                },
              ],
            },
          };
        }
        if (url.pathname === "/api/wx/del") {
          remoteDeletedWxid = url.searchParams.get("w") || "";
          return { body: { code: 1, msg: "ok" } };
        }
        return { status: 404, body: {} };
      });
      const rootOff = makeTempDir("amicite-off-17-");
      const storeOff = SqliteStore.open(makeConfig(rootOff, mockOffline17.url).dataDir);
      const appOff = await buildServer(makeConfig(rootOff, mockOffline17.url), storeOff, {
        enableAccessLog: false,
      });
      try {
        const startOff = (await appOff.inject({ method: "POST", url: "/api/wx/login", payload: {} })).json();
        assert.equal(startOff.state, "qr_ready");
        const pollOff1 = (
          await appOff.inject({
            method: "GET",
            url: `/api/wx/status?session_id=${encodeURIComponent(startOff.session_id)}`,
          })
        ).json();
        assert.equal(pollOff1.state, "scanned");
        assert.equal(pollOff1.account?.wxid, "wxid_off");
        assert.equal(storeOff.getUser("wxid_off")?.status, 0);

        const pollOff2 = (
          await appOff.inject({
            method: "GET",
            url: `/api/wx/status?session_id=${encodeURIComponent(startOff.session_id)}`,
          })
        ).json();
        assert.equal(pollOff2.state, "confirmed");
        assert.equal(storeOff.getUser("wxid_off")?.status, 1);

        const delRes = (
          await appOff.inject({
            method: "POST",
            url: "/api/wx/del",
            payload: { wxid: "wxid_off", confirm_wxid: "wxid_off", scope: "all" },
          })
        ).json();
        assert.equal(delRes.code, API_CODE.OK);
        assert.equal(remoteDeletedWxid, "wxid_off");
      } finally {
        await appOff.close();
        storeOff.close();
        await mockOffline17.close();
      }
    } finally {
      await app.close();
      store.close();
      await mock.close();
    }
  });

  it("streams multi-page ASC sessions in O(P) without restarting from page 1", async () => {
    const requestedPages: number[] = [];
    // 250 ASC messages across 2 upstream pages (pageSize=200): page 1 = 200, page 2 = 50
    const allMsgs = Array.from({ length: 250 }, (_, i) => ({
      id: `m_${String(i + 1).padStart(4, "0")}`,
      msg_type: 1,
      create_time: 1700000000 + i,
      speak: "wxid_alice",
      speak_name: "Alice",
      content: `msg_${i + 1}`,
    }));

    const mock = await startMockProtocolServer((_req, url) => {
      if (url.pathname === "/api/msg/sess_chat") {
        const page = Number(url.searchParams.get("page") || "1");
        const size = Number(url.searchParams.get("size") || "200");
        requestedPages.push(page);
        const start = (page - 1) * size;
        return {
          body: {
            total: allMsgs.length,
            chats: allMsgs.slice(start, start + size),
          },
        };
      }
      return { body: { code: 1 } };
    });

    try {
      const driver = new DirectProtocolDriver(mock.url);
      const chunks = [];
      for await (const chunk of driver.streamSessionMessages("wxid_alice", "peer_1", {
        afterTime: 0,
        afterMsgId: "",
        batchSize: 100,
      })) {
        chunks.push(chunk);
      }

      // 250 messages with batchSize=100 -> 100, 100, 50 (last chunk has done=true)
      assert.deepEqual(
        chunks.map((c) => ({ len: c.messages.length, done: c.done })),
        [
          { len: 100, done: false },
          { len: 100, done: false },
          { len: 50, done: true },
        ]
      );
      // Strictly visits page 1 then page 2 once (zero O(P^2) page=1 restarts!)
      assert.deepEqual(requestedPages, [1, 2]);
    } finally {
      await mock.close();
    }
  });

  it("early-stops DESC incremental sync in O(delta) and avoids premature watermark advance on cancel", async () => {
    const requestedPages: number[] = [];
    // 600 messages stored newest-first (DESC): page 1 = t=[600..401], page 2 = t=[400..201], page 3 = t=[200..1]
    const allDesc = Array.from({ length: 600 }, (_, i) => {
      const t = 1700000600 - i;
      return {
        id: `d_${t}`,
        msg_type: 1,
        create_time: t,
        speak: "wxid_alice",
        speak_name: "Alice",
        content: `desc_${t}`,
      };
    });

    const mock = await startMockProtocolServer((_req, url) => {
      if (url.pathname === "/api/msg/sess_chat") {
        const page = Number(url.searchParams.get("page") || "1");
        const size = Number(url.searchParams.get("size") || "200");
        requestedPages.push(page);
        const start = (page - 1) * size;
        return {
          body: {
            total: allDesc.length,
            chats: allDesc.slice(start, start + size),
          },
        };
      }
      if (url.pathname === "/api/wx/restore") {
        return { body: { code: 1 } };
      }
      return { body: { code: 1 } };
    });

    try {
      const driver = new DirectProtocolDriver(mock.url);
      const chunks = [];
      // Incremental cursor (afterTime = 1700000450, afterMsgId = "d_1700000450") -> 150 messages on page 1 match, min on page 1 is 1700000401 < 1700000450
      // So page 2 & page 3 MUST NOT be fetched!
      for await (const chunk of driver.streamSessionMessages("wxid_alice", "peer_desc", {
        afterTime: 1700000450,
        afterMsgId: "d_1700000450",
        batchSize: 300,
      })) {
        chunks.push(chunk);
      }

      assert.deepEqual(requestedPages, [1]);
      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].messages.length, 150);
      assert.equal(chunks[0].done, true);

      // Verify pushRestoreBatch cooldown deduplication & zero-alloc bytesSent
      const r1 = await driver.pushRestoreBatch(
        "wxid_alice",
        { wxid: "peer_desc", nickname: "Peer", isgroup: false },
        chunks[0].messages.slice(0, 10)
      );
      assert.equal(r1.accepted, 10);
      assert.ok(r1.bytesSent > 0);
    } finally {
      await mock.close();
    }
  });

  it("preserves safe watermark when a DESC sync is cancelled mid-stream before reaching older history", async () => {
    const root = makeTempDir("amicite-desc-cancel-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_alice", nickname: "Alice", status: 1 });
    const events = new AppEventBus();

    // Custom driver yielding 2 DESC chunks: chunk 1 has newer timestamps [500, 400], chunk 2 hangs until aborted
    let chunk1WrittenResolve!: () => void;
    const chunk1Written = new Promise<void>((r) => {
      chunk1WrittenResolve = r;
    });

    const descDriver: import("../src/transport/types.js").WeChatTransportDriver = {
      driverName: "mock-desc",
      isConfigured: () => true,
      isAvailable: async () => true,
      startQrLogin: async () => {
        throw new Error("unused");
      },
      pollQrLogin: async () => {
        throw new Error("unused");
      },
      getAccountConnection: async () => ({ state: "online" }),
      logout: async () => {},
      listRemoteSessions: async () => [
        {
          wxid: "peer_desc",
          nickname: "Peer",
          contact_type: 1,
          isgroup: false,
          remote_total: 4,
          remote_size_bytes: 256,
          last_time: 1700000500,
          display_content: "latest",
        },
      ],
      async *streamSessionMessages(_w, _s, _c, signal) {
        yield {
          messages: [
            { id: "m500", msg_type: 1, create_time: 1700000500, speak: "wxid_alice", speak_name: "Alice", content: "500" },
            { id: "m400", msg_type: 1, create_time: 1700000400, speak: "wxid_alice", speak_name: "Alice", content: "400" },
          ],
          remoteTotal: 4,
          done: false,
        };
        chunk1WrittenResolve();
        // Wait until cancelled while fetching older chunk 2
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        });
      },
      pushRestoreBatch: async () => ({ accepted: 0, bytesSent: 0 }),
    };

    const sessions = new AccountSessionManager(store, descDriver, events);
    const coordinator = new BackupCoordinator(store, descDriver, sessions, events);

    try {
      await coordinator.startBackup({ wxid: "wxid_alice", mode: "incremental" });
      await chunk1Written;
      // Wait a tick for chunk 1 DB flush, then cancel mid-stream
      await new Promise((r) => setTimeout(r, 30));
      coordinator.cancelBackup("wxid_alice");
      await new Promise((r) => setTimeout(r, 50));

      const db = store.findAccountDb("wxid_alice");
      assert.ok(db);
      const wm = db.getAllSyncWatermarks().get("peer_desc");
      assert.ok(wm);
      // Chunk 1 arrived in DESC order (500 -> 400) and was cancelled before done:
      // messages are saved, yet newest_msg_time stays at 0 so next sync won't skip older messages!
      assert.equal(wm.newest_msg_time, 0);
      assert.equal(wm.synced_count, 2);
    } finally {
      store.close();
    }
  });
});

describe("Consolidated REST resource APIs", () => {
  it("serves unified bootstrap, storage_path, folders, logs, pwd, backup, restore, analytics & export", async () => {
    const root = makeTempDir("amicite-unified-api-");
    const cfg = { ...makeConfig(root), deviceName: "Test Mac" };
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_u1", nickname: "Unified User", status: 1 });
    const db = store.openAccountDb("wxid_u1");
    db.upsertSessions([{ wxid: "peer_u1", nickname: "Peer", contact_type: 1, isgroup: false }]);
    db.upsertMessagesBatch("wxid_u1", "peer_u1", [
      { id: "mu_1", msg_type: 1, create_time: 1700000100, speak: "wxid_u1", speak_name: "Unified User", content: "hello consolidated api" },
    ]);

    const app = await buildServer(cfg, store, { enableAccessLog: false });
    try {
      // 1. /api/app/bootstrap merges version + device + accounts
      const boot = (await app.inject({ method: "GET", url: "/api/app/bootstrap" })).json();
      assert.equal(boot.code, API_CODE.OK);
      assert.equal(boot.version, "1.0.0");
      assert.equal(boot.device.device_name, "Test Mac");
      assert.equal(boot.users.length, 1);

      // 2. /api/app/storage_path handles both global and account-scoped paths
      const setGlobal = (await app.inject({ method: "POST", url: "/api/app/storage_path", payload: { path: "/tmp/global_bak" } })).json();
      assert.equal(setGlobal.code, API_CODE.OK);
      const getGlobal = (await app.inject({ method: "GET", url: "/api/app/storage_path" })).json();
      assert.equal(getGlobal.path, "/tmp/global_bak");

      const setAcc = (await app.inject({ method: "POST", url: "/api/app/storage_path", payload: { w: "wxid_u1", path: "/tmp/u1_bak" } })).json();
      assert.equal(setAcc.code, API_CODE.OK);
      const getAcc = (await app.inject({ method: "GET", url: "/api/app/storage_path?w=wxid_u1" })).json();
      assert.equal(getAcc.path, "/tmp/u1_bak");

      // 3. /api/app/folders lists & creates folders
      const mkDir = (await app.inject({ method: "POST", url: "/api/app/folders", payload: { p: root, name: "sub_bak" } })).json();
      assert.equal(mkDir.code, API_CODE.OK);
      const lsDir = (await app.inject({ method: "GET", url: `/api/app/folders?p=${encodeURIComponent(root)}` })).json();
      assert.equal(lsDir.code, API_CODE.OK);
      assert.ok(Object.values(lsDir.folds).includes("sub_bak"));

      // 4. /api/app/logs queries & clears logs
      const logs1 = (await app.inject({ method: "GET", url: "/api/app/logs" })).json();
      assert.equal(logs1.code, API_CODE.OK);
      const clr = (await app.inject({ method: "POST", url: "/api/app/logs", payload: { action: "clear" } })).json();
      assert.equal(clr.code, API_CODE.OK);

      // 5. /api/pwd unifies have/set/valid
      const have0 = (await app.inject({ method: "GET", url: "/api/pwd?w=wxid_u1" })).json();
      assert.equal(have0.isok, false);
      const setPwd = (await app.inject({ method: "POST", url: "/api/pwd", payload: { action: "set", w: "wxid_u1", pwd1: "", pwd2: "1234" } })).json();
      assert.equal(setPwd.isok, true);
      const validRes = await app.inject({ method: "POST", url: "/api/pwd", payload: { action: "valid", w: "wxid_u1", pwd: "1234" } });
      assert.equal(validRes.json().isok, true);
      const setCookie = validRes.headers["set-cookie"];
      const cookie = Array.isArray(setCookie) ? setCookie[0] : setCookie ?? "";

      // 6. /api/wx/backup?include=sessions,history & /api/wx/restore?include=readiness,sessions
      const bak = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_u1&include=sessions,history", headers: { cookie } })).json();
      assert.equal(bak.code, API_CODE.OK);
      assert.equal(bak.sessions.length, 1);
      assert.ok(Array.isArray(bak.history));

      const rst = (await app.inject({ method: "GET", url: "/api/wx/restore?w=wxid_u1&include=readiness,sessions", headers: { cookie } })).json();
      assert.equal(rst.code, API_CODE.OK);
      assert.equal(rst.local_messages_count, 1);
      assert.equal(rst.sessions.length, 1);

      // 7. /api/analytics merges stats + years + yearly info
      const ana = (await app.inject({ method: "GET", url: "/api/analytics?w=wxid_u1&include=years,yearly", headers: { cookie } })).json();
      assert.equal(ana.code, API_CODE.OK);
      assert.equal(ana.message_count, 1);
      assert.ok(Array.isArray(ana.years));
      assert.ok(ana.info);

      // 8. /api/msg/export with preview=true
      const expPrev = (await app.inject({ method: "POST", url: "/api/msg/export", headers: { cookie }, payload: { w: "wxid_u1", format: "json", preview: true } })).json();
      assert.equal(expPrev.code, API_CODE.OK);
      assert.equal(expPrev.message_count, 1);

      // 9. /api/msg/sess_chat single-roundtrip tail, locate context, include=dates,members & /api/msg/delete
      const batch250 = Array.from({ length: 249 }, (_, i) => ({
        id: `mu_${i + 2}`,
        msg_type: 1,
        create_time: 1700000101 + i,
        speak: "wxid_u1",
        speak_name: "Unified User",
        content: `msg_${i + 2}`,
      }));
      store.openAccountDb("wxid_u1").upsertMessagesBatch("wxid_u1", "peer_u1", batch250);

      // tail=1 with size=100 (total=250): returns page 2+3 merged (150 items) in ONE call!
      const tailChat = (
        await app.inject({
          method: "GET",
          url: "/api/msg/sess_chat?w=wxid_u1&sess=peer_u1&size=100&tail=1&include=dates,members",
          headers: { cookie },
        })
      ).json();
      assert.equal(tailChat.code, API_CODE.OK);
      assert.equal(tailChat.start_page, 2);
      assert.equal(tailChat.end_page, 3);
      assert.equal(tailChat.chats.length, 150);
      assert.ok(Array.isArray(tailChat.dates) && tailChat.dates.length >= 1);
      assert.ok(Array.isArray(tailChat.members));

      // locate_id near boundary of page 2 (index 102 -> localIdx=2 < 10) merges page 1+2 in ONE call!
      const locChat = (
        await app.inject({
          method: "GET",
          url: "/api/msg/sess_chat?w=wxid_u1&sess=peer_u1&size=100&locate_id=mu_103",
          headers: { cookie },
        })
      ).json();
      assert.equal(locChat.located, true);
      assert.equal(locChat.start_page, 1);
      assert.equal(locChat.end_page, 2);
      assert.equal(locChat.chats.length, 200);

      // Global dates metadata-only query (size=0, empty sess)
      const metaDates = (
        await app.inject({
          method: "GET",
          url: "/api/msg/sess_chat?w=wxid_u1&size=0&include=dates",
          headers: { cookie },
        })
      ).json();
      assert.equal(metaDates.code, API_CODE.OK);
      assert.equal(metaDates.chats.length, 0);
      assert.ok(Array.isArray(metaDates.dates) && metaDates.dates.length >= 1);

      // Unified POST /api/msg/delete for single message & whole session
      const delMsg = (
        await app.inject({
          method: "POST",
          url: "/api/msg/delete",
          headers: { cookie },
          payload: { w: "wxid_u1", sess: "peer_u1", id: "mu_1" },
        })
      ).json();
      assert.equal(delMsg.code, API_CODE.OK);

      const afterDelMsg = (
        await app.inject({
          method: "GET",
          url: "/api/msg/sess_chat?w=wxid_u1&sess=peer_u1&size=10",
          headers: { cookie },
        })
      ).json();
      assert.equal(afterDelMsg.total, 249);

      const delSess = (
        await app.inject({
          method: "POST",
          url: "/api/msg/delete",
          headers: { cookie },
          payload: { w: "wxid_u1", sess: "peer_u1" },
        })
      ).json();
      assert.equal(delSess.code, API_CODE.OK);
    } finally {
      await app.close();
      store.close();
      fs.rmSync("/tmp/global_bak", { recursive: true, force: true });
      fs.rmSync("/tmp/u1_bak", { recursive: true, force: true });
    }
  });
});

describe("Protocol account auto-discovery and login confirmation race guards", () => {
  it("auto-discovers existing protocol accounts on /api/app/bootstrap and /api/wx/list", async () => {
    let remoteStatus = 1;
    const mock = await startMockProtocolServer((_req, url) => {
      if (url.pathname === "/api/wx/list") {
        return {
          body: {
            code: 1,
            users: [
              {
                wxid: "wxid_proto_live",
                nickname: "Proto Live",
                alias: "proto_live",
                head: "https://example.com/p.jpg",
                status: remoteStatus,
              },
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });

    const root = makeTempDir("amicite-proto-sync-");
    const cfg = makeConfig(root, mock.url);
    const store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    try {
      assert.equal(store.listUsers().length, 0);
      const boot = (await app.inject({ method: "GET", url: "/api/app/bootstrap" })).json();
      assert.equal(boot.code, API_CODE.OK);
      assert.equal(boot.users.length, 1);
      assert.equal(boot.users[0].wxid, "wxid_proto_live");
      assert.equal(boot.users[0].status, 1);
      assert.equal(boot.users[0].conn_state, "online");

      remoteStatus = 0;
      const refreshed = (
        await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" })
      ).json();
      assert.equal(refreshed.users.length, 1);
      assert.equal(refreshed.users[0].status, 0);
      assert.equal(refreshed.users[0].conn_state, "reauth_required");
    } finally {
      await app.close();
      store.close();
      await mock.close();
    }
  });

  it("handles immediate already_online on startQrLogin and confirming fallback on empty list race", async () => {
    let listReturnUser = false;
    const mock = await startMockProtocolServer((_req, url) => {
      if (url.pathname === "/api/wx/login") {
        const w = url.searchParams.get("w") || "";
        if (w === "wxid_already") {
          return { body: { code: 1, cid: "cid_online", status: 10 } };
        }
        return { body: { code: 1, cid: "cid_race", qr: "QR_RACE", status: 10 } };
      }
      if (url.pathname === "/api/wx/status") {
        return { body: { status: 1 } };
      }
      if (url.pathname === "/api/wx/list") {
        if (!listReturnUser) {
          return { body: { code: 1, users: [] } };
        }
        return {
          body: {
            code: 1,
            users: [
              {
                wxid: "wxid_race_ok",
                nickname: "Race Winner",
                head: "https://example.com/rw.jpg",
                status: 1,
              },
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });

    const root = makeTempDir("amicite-login-race-");
    const cfg = makeConfig(root, mock.url);
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_already", nickname: "Already", status: 0 });
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    try {
      // 1. startQrLogin returning already_online persists online status and returns account
      const relogin = (
        await app.inject({ method: "POST", url: "/api/wx/login", payload: { wxid: "wxid_already" } })
      ).json();
      assert.equal(relogin.code, API_CODE.OK);
      assert.equal(relogin.state, "already_online");
      assert.equal(relogin.account?.wxid, "wxid_already");
      assert.equal(store.getUser("wxid_already")?.status, 1);

      // 2. status=1 when /api/wx/list is still empty falls back to confirming instead of dropping account
      const qr = (await app.inject({ method: "POST", url: "/api/wx/login", payload: {} })).json();
      const pollEmpty = (
        await app.inject({ method: "GET", url: `/api/wx/status?session_id=${qr.session_id}` })
      ).json();
      assert.equal(pollEmpty.state, "confirming");

      // Next poll once /api/wx/list returns the user completes as confirmed and persists user
      listReturnUser = true;
      const pollReady = (
        await app.inject({ method: "GET", url: `/api/wx/status?session_id=${qr.session_id}` })
      ).json();
      assert.equal(pollReady.state, "confirmed");
      assert.equal(pollReady.account?.wxid, "wxid_race_ok");
      assert.equal(store.getUser("wxid_race_ok")?.status, 1);
    } finally {
      await app.close();
      store.close();
      await mock.close();
    }
  });
});
