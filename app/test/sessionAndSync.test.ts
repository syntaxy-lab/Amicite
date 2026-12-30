import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { API_CODE, type AccountConnState } from "../src/shared/constants.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import type { StoredMessage } from "../src/db/types.js";
import { BoundedDedupeWindow, EmaThroughputEstimator } from "../src/sync/emaEstimator.js";
import { BackupCoordinator } from "../src/sync/backupCoordinator.js";
import { AccountSessionManager } from "../src/session/accountSessionManager.js";
import { AppEventBus } from "../src/events/eventBus.js";
import type {
  QrLoginPollResult,
  QrLoginStartResult,
  RemoteBackupPrepareResult,
  RemoteBackupStatus,
  RemoteRestoreStatus,
  RemoteSessionDescriptor,
  StreamMessagesChunk,
  SyncMessageCursor,
  WeChatTransportDriver,
} from "../src/transport/types.js";
import { DirectProtocolDriver, mapProtocolBackupPhase } from "../src/transport/directProtocolDriver.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(root: string): AppConfig {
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
    mediaCacheDir: path.join(dataDir, "media_cache"),
    mediaCacheMaxMb: 32,
  };
}

class MockWeChatTransportDriver implements WeChatTransportDriver {
  readonly driverName = "mock-bridge";
  configured = true;
  logoutCalls: string[] = [];
  startedRestoreSessions: string[][] = [];
  observedCursors: Array<{ sess: string; afterTime: number; afterMsgId: string }> = [];
  remoteMessagesBySess = new Map<string, StoredMessage[]>();
  private restorePollCount = 0;

  private pollStep = new Map<string, number>();
  private qrAccount = {
    wxid: "wxid_mock_alice",
    nickname: "Alice Connected",
    alias: "alice_wx",
    head: "https://example.com/head.png",
  };

  isConfigured(): boolean {
    return this.configured;
  }

  async isAvailable(): Promise<boolean> {
    return this.configured;
  }

  async startQrLogin(wxidHint?: string): Promise<QrLoginStartResult> {
    const sessionId = `qr_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    this.pollStep.set(sessionId, 0);
    if (wxidHint) {
      this.qrAccount = { ...this.qrAccount, wxid: wxidHint };
    }
    return {
      sessionId,
      qrData: "data:image/png;base64,iVBORw0KGgo=",
      expiresAt: Date.now() + 120_000,
      state: "qr_ready",
    };
  }

  async pollQrLogin(sessionId: string): Promise<QrLoginPollResult> {
    const step = (this.pollStep.get(sessionId) ?? 0) + 1;
    this.pollStep.set(sessionId, step);
    if (step === 1) {
      return { state: "scanned", message: "已扫码" };
    }
    return {
      state: "confirmed",
      account: this.qrAccount,
    };
  }

  async getAccountConnection(wxid: string): Promise<{ state: AccountConnState; reason?: string }> {
    return { state: wxid === this.qrAccount.wxid ? "online" : "offline" };
  }

  async logout(wxid: string): Promise<void> {
    this.logoutCalls.push(wxid);
  }

  async listRemoteSessions(): Promise<RemoteSessionDescriptor[]> {
    const out: RemoteSessionDescriptor[] = [];
    for (const [sessWxid, msgs] of this.remoteMessagesBySess) {
      const last = msgs[msgs.length - 1];
      out.push({
        wxid: sessWxid,
        nickname: sessWxid === "sess_peer1" ? "Peer One" : "Group Two",
        contact_type: sessWxid.endsWith("@chatroom") ? 2 : 1,
        isgroup: sessWxid.endsWith("@chatroom"),
        remote_total: msgs.length,
        remote_size_bytes: msgs.length * 64,
        last_time: last?.create_time ?? 0,
        display_content: last?.content ?? "",
      });
    }
    return out;
  }

  async *streamSessionMessages(
    _wxid: string,
    sessWxid: string,
    cursor: SyncMessageCursor,
    signal?: AbortSignal
  ): AsyncGenerator<StreamMessagesChunk> {
    this.observedCursors.push({
      sess: sessWxid,
      afterTime: cursor.afterTime,
      afterMsgId: cursor.afterMsgId,
    });
    const all = this.remoteMessagesBySess.get(sessWxid) ?? [];
    const filtered = all.filter(
      (m) =>
        m.create_time > cursor.afterTime ||
        (m.create_time === cursor.afterTime && m.id > cursor.afterMsgId)
    );
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    yield {
      messages: filtered,
      remoteTotal: all.length,
      done: true,
    };
  }

  async startRemoteRestore(
    _wxid: string,
    sessionIds: string[]
  ): Promise<RemoteRestoreStatus> {
    this.startedRestoreSessions.push([...sessionIds]);
    this.restorePollCount = 0;
    const totalCount = sessionIds.reduce(
      (sum, id) => sum + (this.remoteMessagesBySess.get(id)?.length ?? 0),
      0
    );
    return {
      phase: "transferring",
      proc: 0.25,
      speedBps: 2048,
      etaMs: 500,
      transferredCount: 1,
      totalCount,
      msg: "正在向手机端回传",
    };
  }

  async pollRemoteRestore(_wxid: string): Promise<RemoteRestoreStatus> {
    this.restorePollCount += 1;
    const allIds = this.startedRestoreSessions.at(-1) ?? [];
    const totalCount = allIds.reduce(
      (sum, id) => sum + (this.remoteMessagesBySess.get(id)?.length ?? 0),
      0
    );
    if (this.restorePollCount >= 1) {
      return {
        phase: "completed",
        proc: 1,
        speedBps: 0,
        etaMs: 0,
        transferredCount: totalCount,
        totalCount,
        msg: `回传完成，共恢复 ${allIds.length} 个会话（${totalCount} 条消息）至手机端`,
      };
    }
    return {
      phase: "transferring",
      proc: 0.5,
      speedBps: 2048,
      etaMs: 250,
      transferredCount: 1,
      totalCount,
      msg: "正在向手机端回传",
    };
  }
}

async function waitUntil(pred: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for async coordinator condition");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("EMA throughput estimator & bounded dedupe window", () => {
  it("smooths EMA throughput rates and bounds dedupe window cardinality cleanly", () => {
    const ema = new EmaThroughputEstimator(0.5, 1000);
    const s1 = ema.sample(100, 10_000, 200, 2000); // 100 units/s, 10KB/s
    assert.equal(s1.unitsPerSec, 100);
    assert.equal(s1.bytesPerSec, 10_000);
    assert.equal(s1.etaMs, 2000);

    const s2 = ema.sample(300, 30_000, 150, 3000); // inst 200/s => EMA 150/s
    assert.equal(s2.unitsPerSec, 150);
    assert.equal(s2.etaMs, 1000);

    const win = new BoundedDedupeWindow(64);
    for (let i = 0; i < 64; i += 1) {
      assert.equal(win.tryAccept(`m_${i}`), true);
      assert.equal(win.tryAccept(`m_${i}`), false);
    }
    assert.equal(win.size, 64);
    assert.equal(win.tryAccept("m_64"), true); // evicts m_0
    assert.equal(win.size, 64);
    assert.equal(win.tryAccept("m_0"), true); // m_0 evicted so accepted again
  });
});

describe("Account lifecycle, incremental backup watermarks & phone restore", () => {
  it("handles unconfigured driver gracefully with BRIDGE_UNAVAILABLE and local readiness", async () => {
    const root = makeTempDir("amicite-nobridge-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    try {
      const qrRes = await app.inject({ method: "POST", url: "/api/wx/login", payload: {} });
      assert.equal(qrRes.statusCode, 200);
      assert.equal(qrRes.json().code, API_CODE.BRIDGE_UNAVAILABLE);
      assert.equal(qrRes.json().bridge_configured, false);

      // Unknown /api/* GET routes must return 404 JSON rather than SPA index.html
      fs.writeFileSync(path.join(cfg.webDir, "index.html"), "<!doctype html><html></html>");
      const notFoundApi = await app.inject({ method: "GET", url: "/api/app/nonexistent_route" });
      assert.equal(notFoundApi.statusCode, 404);
      assert.equal(notFoundApi.json().code, 404);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("completes QR login -> incremental backup -> disconnect -> relogin -> restore -> logout", async () => {
    const root = makeTempDir("amicite-e2e-lifecycle-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const driver = new MockWeChatTransportDriver();
    driver.remoteMessagesBySess.set("sess_peer1", [
      {
        id: "msg_1",
        msg_type: 1,
        create_time: 1780000100,
        speak: "wxid_mock_alice",
        speak_name: "Alice",
        content: "第一条备份消息",
      },
      {
        id: "msg_1", // duplicate inside same batch -> filtered by BoundedDedupeWindow
        msg_type: 1,
        create_time: 1780000100,
        speak: "wxid_mock_alice",
        speak_name: "Alice",
        content: "第一条备份消息",
      },
      {
        id: "msg_2",
        msg_type: 1,
        create_time: 1780000200,
        speak: "sess_peer1",
        speak_name: "Peer One",
        content: "第二条回复消息",
      },
    ]);

    const app = await buildServer(cfg, store, { enableAccessLog: false, transportDriver: driver });

    try {
      // 1. QR login onboarding
      const startQr = await app.inject({ method: "POST", url: "/api/wx/login", payload: {} });
      assert.equal(startQr.json().code, API_CODE.OK);
      const sessionId = startQr.json().session_id as string;
      assert.equal(startQr.json().state, "qr_ready");

      const poll1 = await app.inject({ method: "GET", url: `/api/wx/status?session_id=${sessionId}` });
      assert.equal(poll1.json().state, "scanned");

      const poll2 = await app.inject({ method: "GET", url: `/api/wx/status?session_id=${sessionId}` });
      assert.equal(poll2.json().state, "confirmed");
      assert.equal(poll2.json().account.wxid, "wxid_mock_alice");

      // Verify account is online in /api/wx/list and has NO legacy billing fields
      const list1 = await app.inject({ method: "GET", url: "/api/wx/list" });
      assert.equal(list1.json().users.length, 1);
      assert.equal(list1.json().users[0].status, 1);
      assert.equal(list1.json().users[0].conn_state, "online");
      assert.equal("vip" in list1.json().users[0], false);

      // 2. Selective/Incremental backup run #1
      const startBak1 = await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: "wxid_mock_alice", mode: "incremental", sessionIds: ["sess_peer1"] },
      });
      assert.equal(startBak1.json().code, API_CODE.OK);
      assert.equal(startBak1.json().started, true);

      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/backup_status?w=wxid_mock_alice" });
        return st.json().status === 2;
      });

      const st1 = (await app.inject({ method: "GET", url: "/api/wx/backup_status?w=wxid_mock_alice" })).json();
      assert.equal(st1.message_count, 2);
      assert.equal(st1.added_messages, 2);

      // 3. Append a 3rd remote message and run incremental backup #2 -> resumes from (1780000200, "msg_2")
      driver.remoteMessagesBySess.get("sess_peer1")!.push({
        id: "msg_3",
        msg_type: 1,
        create_time: 1780000300,
        speak: "wxid_mock_alice",
        speak_name: "Alice",
        content: "增量续传第三条消息",
      });

      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: "wxid_mock_alice", mode: "incremental" },
      });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/backup_status?w=wxid_mock_alice" });
        return st.json().status === 2 && st.json().message_count === 3;
      });
      assert.equal(driver.observedCursors[1].afterTime, 1780000200);
      assert.equal(driver.observedCursors[1].afterMsgId, "msg_2");

      // 4. Disconnect account -> reauth_required, then relogin keeping local records
      const disc = await app.inject({
        method: "POST",
        url: "/api/wx/disconnect",
        payload: { w: "wxid_mock_alice", reason: "心跳超时" },
      });
      assert.equal(disc.json().code, API_CODE.OK);

      const listDisc = (await app.inject({ method: "GET", url: "/api/wx/list" })).json();
      assert.equal(listDisc.users[0].status, 0);
      assert.equal(listDisc.users[0].conn_state, "reauth_required");
      assert.equal(listDisc.users[0].backup_messages_count, 3);

      // Relogin via QR
      const reloginStart = (
        await app.inject({ method: "POST", url: "/api/wx/login", payload: { wxid: "wxid_mock_alice" } })
      ).json();
      await app.inject({ method: "GET", url: `/api/wx/status?session_id=${reloginStart.session_id}` });
      await app.inject({ method: "GET", url: `/api/wx/status?session_id=${reloginStart.session_id}` });

      const listRelogin = (await app.inject({ method: "GET", url: "/api/wx/list" })).json();
      assert.equal(listRelogin.users[0].status, 1);
      assert.equal(listRelogin.users[0].conn_state, "online");
      assert.equal(listRelogin.users[0].backup_messages_count, 3);

      // 5. Phone restore readiness + execution
      const rd = (
        await app.inject({ method: "GET", url: "/api/wx/restore_readiness?w=wxid_mock_alice" })
      ).json();
      assert.equal(rd.bridge_configured, true);
      assert.equal(rd.account_online, true);
      assert.equal(rd.local_messages_count, 3);

      const resStart = (
        await app.inject({
          method: "POST",
          url: "/api/wx/restore",
          payload: { w: "wxid_mock_alice", sessions: ["sess_peer1"] },
        })
      ).json();
      assert.equal(resStart.code, API_CODE.OK);

      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/restore_status?w=wxid_mock_alice" });
        return st.json().restore_status === 2;
      });
      assert.equal(driver.startedRestoreSessions.length, 1);
      assert.deepEqual(driver.startedRestoreSessions[0], ["sess_peer1"]);

      // 6. Logout preserves local archive and marks offline
      const outRes = (
        await app.inject({ method: "POST", url: "/api/wx/logout", payload: { w: "wxid_mock_alice" } })
      ).json();
      assert.equal(outRes.code, API_CODE.OK);
      assert.deepEqual(driver.logoutCalls, ["wxid_mock_alice"]);

      const listOut = (await app.inject({ method: "GET", url: "/api/wx/list" })).json();
      assert.equal(listOut.users[0].status, 0);
      assert.equal(listOut.users[0].conn_state, "offline");
      assert.equal(listOut.users[0].backup_messages_count, 3);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("maps protocol backup phases and coordinates waiting_phone -> transferring -> auto incremental sync", async () => {
    assert.equal(mapProtocolBackupPhase(0), "idle");
    assert.equal(mapProtocolBackupPhase(1), "waiting");
    assert.equal(mapProtocolBackupPhase(5), "transferring");
    assert.equal(mapProtocolBackupPhase(9), "parsing");
    assert.equal(mapProtocolBackupPhase(10), "parsing");
    assert.equal(mapProtocolBackupPhase(20), "finalizing");
    assert.equal(mapProtocolBackupPhase(100), "ready");
    assert.equal(mapProtocolBackupPhase(101), "cancelled");
    assert.equal(mapProtocolBackupPhase(102), "error");

    const root = makeTempDir("amicite-phone-wait-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const driver = new MockWeChatTransportDriver();
    const pollQueue: RemoteBackupStatus[] = [
      {
        phase: "waiting",
        proc: 0,
        proc1: 0,
        proc2: 0,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 0,
        totalCount: 1,
        msg: "等待手机确认",
        transferMode: "v3.5",
      },
      {
        phase: "transferring",
        proc: 0.5,
        proc1: 0.5,
        proc2: 0,
        proc3: 0,
        speedBps: 2048,
        etaMs: 1000,
        transferredCount: 1,
        totalCount: 1,
        msg: "正在接收手机端聊天记录",
        transferMode: "v3.5",
      },
      {
        phase: "ready",
        proc: 1,
        proc1: 1,
        proc2: 1,
        proc3: 1,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 1,
        totalCount: 1,
        msg: "备份完成",
        transferMode: "v3.5",
      },
    ];
    let pollIdx = 0;
    let abortedRemote = false;

    driver.remoteMessagesBySess.set("sess_phone_1", [
      {
        id: "pm_1",
        msg_type: 1,
        create_time: 1780000500,
        speak: "wxid_mock_alice",
        speak_name: "Alice",
        content: "来自手机端全部备份的第一条消息",
      },
    ]);
    driver.prepareRemoteBackup = async (): Promise<RemoteBackupPrepareResult> => ({
      triggerMode: "phone_push",
      transferMode: "v3.5",
      status: {
        phase: "idle",
        proc: 0,
        proc1: 0,
        proc2: 0,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 0,
        totalCount: 0,
        msg: "未备份",
        transferMode: "v3.5",
      },
    });
    driver.pollRemoteBackup = async (): Promise<RemoteBackupStatus> => {
      const next = pollQueue[Math.min(pollIdx, pollQueue.length - 1)];
      pollIdx += 1;
      return next;
    };
    driver.abortRemoteBackup = async () => {
      abortedRemote = true;
    };

    const app = await buildServer(cfg, store, { enableAccessLog: false, transportDriver: driver });
    try {
      const qr = (await app.inject({ method: "POST", url: "/api/wx/login", payload: {} })).json();
      await app.inject({ method: "GET", url: `/api/wx/status?session_id=${qr.session_id}` });
      await app.inject({ method: "GET", url: `/api/wx/status?session_id=${qr.session_id}` });

      const start = (
        await app.inject({
          method: "POST",
          url: "/api/wx/backup",
          payload: { w: "wxid_mock_alice" },
        })
      ).json();
      assert.equal(start.code, API_CODE.OK);
      assert.equal(start.state.stage, "waiting_phone");

      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/backup_status?w=wxid_mock_alice" });
        return st.json().status === 2;
      }, 6000);

      const doneSt = (
        await app.inject({ method: "GET", url: "/api/wx/backup_status?w=wxid_mock_alice" })
      ).json();
      assert.equal(doneSt.added_messages, 1);
      assert.equal(doneSt.message_count, 1);
      assert.equal(abortedRemote, false);

      // Verify cancelling while waiting_phone invokes abortRemoteBackup cleanly
      pollIdx = 0;
      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: "wxid_mock_alice" },
      });
      await waitUntil(async () => pollIdx >= 1);
      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: "wxid_mock_alice", action: "cancel" },
      });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/backup_status?w=wxid_mock_alice" });
        return st.json().status === 3;
      });
      assert.equal(abortedRemote, true);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("supports per-user independent storage directories, media mirroring, and live migration", async () => {
    const root = makeTempDir("amicite-multiuser-dir-");
    const cfg = makeConfig(root);
    const localMediaDir = path.join(root, "protocol-shares");
    const aliceMediaFile = path.join(localMediaDir, "data", "WeChatFiles", "wxid_alice", "photo.jpg");
    fs.mkdirSync(path.dirname(aliceMediaFile), { recursive: true });
    fs.writeFileSync(aliceMediaFile, Buffer.from("alice-photo-bytes"));
    cfg.localMediaDir = localMediaDir;

    const aliceDir1 = path.join(root, "user_alice_1");
    const aliceDir2 = path.join(root, "user_alice_2");
    const bobDir = path.join(root, "user_bob");

    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_alice", nickname: "Alice", status: 1 });
    store.upsertAccountProfile({ wxid: "wxid_bob", nickname: "Bob", status: 1 });

    const driver = new MockWeChatTransportDriver();
    driver.getAccountConnection = async () => ({ state: "online" });
    driver.remoteMessagesBySess.set("sess_chat_1", [
      {
        id: "m_alice_1",
        msg_type: 3,
        create_time: 1780001000,
        speak: "wxid_alice",
        speak_name: "Alice",
        content: "[图片]",
        media_url: "/WeChatFiles/wxid_alice/photo.jpg",
      },
    ]);

    const app = await buildServer(cfg, store, { enableAccessLog: false, transportDriver: driver });
    try {
      // 1. Bind different directories to Alice and Bob
      const setAlice = (
        await app.inject({
          method: "POST",
          url: "/api/app/storage_path",
          payload: { w: "wxid_alice", path: aliceDir1 },
        })
      ).json();
      assert.equal(setAlice.code, API_CODE.OK);
      assert.equal(setAlice.is_custom, true);
      assert.equal(setAlice.path, path.resolve(aliceDir1));

      const setBob = (
        await app.inject({
          method: "POST",
          url: "/api/app/storage_path",
          payload: { w: "wxid_bob", path: bobDir },
        })
      ).json();
      assert.equal(setBob.code, API_CODE.OK);
      assert.equal(setBob.path, path.resolve(bobDir));

      // 2. Run backup for both Alice and Bob
      await app.inject({ method: "POST", url: "/api/wx/backup", payload: { w: "wxid_alice" } });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_alice" });
        return st.json().status === 2;
      });

      await app.inject({ method: "POST", url: "/api/wx/backup", payload: { w: "wxid_bob" } });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_bob" });
        return st.json().status === 2;
      });

      const aliceDb1 = store.getAccountDbPath("wxid_alice");
      const bobDb = store.getAccountDbPath("wxid_bob");
      assert.equal(aliceDb1.startsWith(path.resolve(aliceDir1) + path.sep), true);
      assert.equal(bobDb.startsWith(path.resolve(bobDir) + path.sep), true);
      assert.equal(fs.existsSync(aliceDb1), true);
      assert.equal(fs.existsSync(bobDb), true);

      // Attachment mirrored into Alice's dedicated storage directory
      const mirroredPhoto = path.join(aliceDir1, "WeChatFiles", "wxid_alice", "photo.jpg");
      assert.equal(fs.existsSync(mirroredPhoto), true);

      // 3. Migrate Alice from aliceDir1 -> aliceDir2
      const migrateAlice = (
        await app.inject({
          method: "POST",
          url: "/api/app/storage_path",
          payload: { w: "wxid_alice", path: aliceDir2 },
        })
      ).json();
      assert.equal(migrateAlice.code, API_CODE.OK);
      assert.equal(migrateAlice.migrated, true);

      const aliceDb2 = store.getAccountDbPath("wxid_alice");
      assert.equal(aliceDb2.startsWith(path.resolve(aliceDir2) + path.sep), true);
      assert.equal(fs.existsSync(aliceDb2), true);
      assert.equal(fs.existsSync(aliceDb1), false);
      assert.equal(fs.existsSync(bobDb), true); // Bob unaffected

      // Messages & search still intact after migration
      const chats = (
        await app.inject({
          method: "GET",
          url: "/api/msg/sess_chat?w=wxid_alice&sess=sess_chat_1&page=1&size=20",
        })
      ).json();
      assert.equal(chats.chats.length, 1);

      // Remove original protocol-shares file and verify MediaServer still serves from mirrored aliceDir1
      fs.rmSync(localMediaDir, { recursive: true, force: true });
      const mediaRes = await app.inject({
        method: "GET",
        url: "/WeChatFiles/wxid_alice/photo.jpg",
      });
      assert.equal(mediaRes.statusCode, 200);
      assert.equal(mediaRes.body, "alice-photo-bytes");

      // 4. Reset Alice back to default /data/accounts
      const resetAlice = (
        await app.inject({
          method: "POST",
          url: "/api/app/storage_path",
          payload: { w: "wxid_alice", path: "" },
        })
      ).json();
      assert.equal(resetAlice.code, API_CODE.OK);
      assert.equal(resetAlice.is_custom, false);
      assert.equal(resetAlice.migrated, true);
      const aliceDefaultDb = store.getAccountDbPath("wxid_alice");
      assert.equal(aliceDefaultDb.startsWith(path.join(cfg.dataDir, "accounts") + path.sep), true);
      assert.equal(fs.existsSync(aliceDefaultDb), true);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("proxies captcha screencast status, stop controls, and WebSocket upgrade tunnel", async () => {
    let stopCalled = false;
    let swipErrCid = "";
    let upstreamReceived = "";

    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");
      if (u.pathname === "/api/capture/status") {
        res.end(JSON.stringify({ code: 1, running: true, viewerWS: "/viewer/ws" }));
        return;
      }
      if (u.pathname === "/api/capture/stop") {
        stopCalled = true;
        res.end(JSON.stringify({ code: 1 }));
        return;
      }
      if (u.pathname === "/api/wx/swipvalid_err") {
        swipErrCid = u.searchParams.get("cid") || "";
        res.end(JSON.stringify({ code: 1 }));
        return;
      }
      res.end(JSON.stringify({ code: 1, users: [] }));
    });

    upstream.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"] || "";
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.write("FRAME_PAYLOAD");
      socket.on("data", (chunk) => {
        upstreamReceived += chunk.toString("utf8");
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddr = upstream.address() as { port: number };
    const root = makeTempDir("amicite-captcha-ws-");
    const cfg = { ...makeConfig(root), protocolUrl: `http://127.0.0.1:${upstreamAddr.port}` };
    const store = SqliteStore.open(cfg.dataDir);
    const driver = new DirectProtocolDriver(cfg.protocolUrl);
    const app = await buildServer(cfg, store, { enableAccessLog: false, transportDriver: driver });

    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const appAddr = app.server.address() as { port: number };

      const capSt = (await app.inject({ method: "GET", url: "/api/wx/captcha/status" })).json();
      assert.equal(capSt.code, API_CODE.OK);
      assert.equal(capSt.available, true);
      assert.equal(capSt.running, true);
      assert.equal(capSt.viewer_ws, "/api/wx/captcha/ws");

      let clientSockRef: import("node:stream").Duplex | null = null;
      const tunnelPayload = await new Promise<string>((resolve, reject) => {
        const wsReq = http.request({
          hostname: "127.0.0.1",
          port: appAddr.port,
          path: "/api/wx/captcha/ws",
          method: "GET",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
            "Sec-WebSocket-Version": "13",
          },
        });
        wsReq.on("response", (res) => {
          reject(new Error(`Unexpected HTTP status ${res.statusCode} instead of 101`));
        });
        wsReq.on("upgrade", (_res, sock, head) => {
          clientSockRef = sock;
          sock.on("error", () => undefined);
          let buf = head ? head.toString("utf8") : "";
          sock.write("MOUSE_EVENT");
          const finishIfReady = () => {
            if (buf.includes("FRAME_PAYLOAD")) {
              resolve(buf);
              return true;
            }
            return false;
          };
          if (!finishIfReady()) {
            sock.on("data", (chunk: Buffer) => {
              buf += chunk.toString("utf8");
              finishIfReady();
            });
          }
        });
        wsReq.on("error", reject);
        wsReq.end();
      });

      assert.ok(tunnelPayload.includes("FRAME_PAYLOAD"));
      await waitUntil(async () => upstreamReceived.includes("MOUSE_EVENT"));
      clientSockRef?.destroy();

      const stopRes = (
        await app.inject({
          method: "POST",
          url: "/api/wx/captcha/stop",
          payload: { session_id: "proto_8899" },
        })
      ).json();
      assert.equal(stopRes.code, API_CODE.OK);
      assert.equal(stopCalled, true);
      assert.equal(swipErrCid, "8899");
    } finally {
      await app.close();
      store.close();
      upstream.closeAllConnections?.();
      upstream.close();
    }
  });

  it("persists backup session summary/last_time, aborts on protocol 1103, and caches upstream /en/ media", async () => {
    let return1103OnBackup = false;
    const upstreamImg = Buffer.from("FAKE_PNG_BYTES_1234567890");
    let imgRequests = 0;

    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/api/wx/list") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            code: 1,
            users: [
              {
                wxid: "wxid_sync1",
                nickname: "Sync User",
                head: "",
                status: 1,
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === "/api/wx/backup_status") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          return1103OnBackup
            ? JSON.stringify({ code: 1103, msg: "请登录微信后再进行操作" })
            : JSON.stringify({ code: 1, backup_status: 100, backup_proc: 100 })
        );
        return;
      }
      if (u.pathname === "/api/wx/backup_version") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ code: 1, transfer_mode: "v3.5" }));
        return;
      }
      if (u.pathname === "/api/msg/sess_list") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            code: 1,
            total: 1,
            sess: [
              {
                wxid: "peer_s1",
                nickname: "Peer S1",
                total: 1,
                end_time: 1780000900,
                display_content: "最新摘要",
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === "/api/msg/sess_chat") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            code: 1,
            total: 1,
            chats: [
              {
                id: "m_img_1",
                msg_type: 3,
                create_time: 1780000900,
                is_self: true,
                content: "[图片]",
                src: "/en/pic/test_photo.png",
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === "/en/pic/test_photo.png") {
        imgRequests += 1;
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(upstreamImg.length),
        });
        res.end(upstreamImg);
        return;
      }
      if (u.pathname === "/api/wx/logout") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ code: 1, msg: "ok" }));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;

    const root = makeTempDir("amicite-sync-media-");
    const cfg = { ...makeConfig(root), protocolUrl: `http://127.0.0.1:${port}` };
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_sync1", nickname: "Sync User", status: 1 });
    const driver = new DirectProtocolDriver(cfg.protocolUrl);
    const app = await buildServer(cfg, store, { enableAccessLog: false, transportDriver: driver });

    try {
      // 1. Run backup -> updates account_meta.last_time & maps is_self + src -> media_url
      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: "wxid_sync1", syncExistingOnly: true },
      });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_sync1" });
        return st.json().status === 2;
      });
      const accDb = store.findAccountDb("wxid_sync1");
      assert.ok(accDb);
      assert.ok(accDb.getSummary().last_time > 0);
      const msgs = accDb.queryMessages("peer_s1");
      assert.equal(msgs.chats[0]?.speak, "wxid_sync1");
      assert.equal(msgs.chats[0]?.media_url, "/en/pic/test_photo.png");

      // 2. Upstream /en/* media fetch writes through to media_cache and serves Range requests from cache
      const m1 = await app.inject({ method: "GET", url: "/en/pic/test_photo.png" });
      assert.equal(m1.statusCode, 200);
      assert.equal(m1.headers["x-media-cache"], "MISS-CACHED");
      assert.equal(m1.body, upstreamImg.toString());
      assert.equal(imgRequests, 1);

      const m2 = await app.inject({
        method: "GET",
        url: "/en/pic/test_photo.png",
        headers: { range: "bytes=0-3" },
      });
      assert.equal(m2.statusCode, 206);
      assert.equal(m2.headers["x-media-cache"], "HIT");
      assert.equal(m2.body, "FAKE");
      assert.equal(imgRequests, 1);

      // 3. Protocol 1103 during remote backup aborts with error & marks reauth_required
      return1103OnBackup = true;
      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: "wxid_sync1" },
      });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_sync1" });
        return st.json().status === 4;
      });
      const listAfter1103 = (await app.inject({ method: "GET", url: "/api/wx/list" })).json();
      assert.equal(listAfter1103.users[0].conn_state, "reauth_required");

      // 4. Logout revokes unlock cookie
      await store.setPasswordAsync("wxid_sync1", "", "123456");
      const loginPwd = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { action: "valid", w: "wxid_sync1", pwd: "123456" },
      });
      const cookie = String(loginPwd.headers["set-cookie"]).split(";")[0];
      const logoutRes = await app.inject({
        method: "POST",
        url: "/api/wx/logout",
        headers: { cookie },
        payload: { w: "wxid_sync1" },
      });
      assert.equal(logoutRes.json().code, API_CODE.OK);
      const revokedCookie = String(logoutRes.headers["set-cookie"]).split(";")[0];
      const sessAfterLogout = await app.inject({
        method: "GET",
        url: "/api/msg/sess_list?w=wxid_sync1",
        headers: { cookie: revokedCookie },
      });
      assert.equal(sessAfterLogout.statusCode, 401);
    } finally {
      await app.close();
      store.close();
      upstream.closeAllConnections?.();
      upstream.close();
    }
  });

  it("auto-attaches to passive phone-initiated backup, prevents sync loops, respects index suppression, and handles parsing->idle", async () => {
    let protoBackupStatus = 5;
    let protoBackupMsg = "接收手机迁移数据";
    let protoBackupProc = 0.45;
    let protoHaveChat = false;
    let sessListCount = 0;

    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/api/wx/list") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            code: 1,
            users: [
              {
                wxid: "wxid_passive1",
                nickname: "Passive Phone User",
                head: "",
                status: 1,
                backup_status: protoBackupStatus,
                backup_msg: protoBackupMsg,
                backup_proc: protoBackupProc,
                proc1: protoBackupStatus === 5 ? 0.9 : 1,
                proc2: protoBackupStatus === 10 ? 0.5 : protoBackupStatus === 100 ? 1 : 0,
                proc3: protoBackupStatus === 100 ? 1 : 0,
                speed: protoBackupStatus === 5 ? 1024000 : 0,
                index: protoBackupStatus === 100 ? 1 : 0,
                total: 1,
                transfer_mode: "v3.5",
                have_chat: protoHaveChat,
                last_time: protoHaveChat ? 1780001000 : 0,
                last_size: protoHaveChat ? 256 : 0,
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === "/api/wx/backup_status") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            code: 1,
            backup_status: protoBackupStatus,
            backup_msg: protoBackupMsg,
            backup_proc: protoBackupProc,
            proc1: protoBackupStatus === 5 ? 0.9 : 1,
            proc2: protoBackupStatus === 10 ? 0.5 : protoBackupStatus === 100 ? 1 : 0,
            proc3: protoBackupStatus === 100 ? 1 : 0,
            speed: protoBackupStatus === 5 ? 1024000 : 0,
            index: protoBackupStatus === 100 ? 1 : 0,
            total: 1,
            transfer_mode: "v3.5",
            have_chat: protoHaveChat,
          })
        );
        return;
      }
      if (u.pathname === "/api/wx/backup_version") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ code: 1, transfer_mode: "v3.5" }));
        return;
      }
      if (u.pathname === "/api/msg/sess_list") {
        sessListCount += 1;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            code: 1,
            total: 1,
            sess: [
              {
                wxid: "peer_p1",
                nickname: "Peer Passive",
                total: 1,
                end_time: 1780001000,
                display_content: "手机端主动迁移消息",
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === "/api/msg/sess_chat") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            code: 1,
            total: 1,
            chats: [
              {
                id: "mp_1",
                msg_type: 1,
                create_time: 1780001000,
                is_self: false,
                speak: "peer_p1",
                speak_name: "Peer Passive",
                content: "手机端主动迁移消息",
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;

    const root = makeTempDir("amicite-passive-sync-");
    const cfg = { ...makeConfig(root), protocolUrl: `http://127.0.0.1:${port}` };
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_passive1", nickname: "Passive Phone User", status: 1 });
    const driver = new DirectProtocolDriver(cfg.protocolUrl);
    const app = await buildServer(cfg, store, {
      enableAccessLog: false,
      transportDriver: driver,
      remoteWatcherIntervalMs: 60,
    });

    try {
      // 1. Without calling POST /api/wx/backup, watcher detects backup_status=5 and auto-attaches
      await waitUntil(async () => {
        const listRes = (await app.inject({ method: "GET", url: "/api/wx/list" })).json();
        return (
          listRes.users[0]?.backup_status === 1 &&
          listRes.users[0]?.backup_stage === "fetching" &&
          listRes.users[0]?.backup_msg === "接收手机迁移数据"
        );
      });

      // 2. Protocol moves to parsing (10) with have_chat=true -> stays in active parsing job, then finishes (100)
      protoBackupStatus = 10;
      protoBackupMsg = "解析迁移数据";
      protoBackupProc = 0.7;
      protoHaveChat = true;
      await waitUntil(async () => {
        const stRes = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_passive1" })).json();
        return stRes.status === 1 && stRes.msg === "解析迁移数据";
      });

      protoBackupStatus = 100;
      protoBackupMsg = "备份完成";
      protoBackupProc = 1;
      await waitUntil(async () => {
        const stRes = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_passive1" })).json();
        return stRes.status === 2 && stRes.message_count === 1;
      });

      const accDb = store.findAccountDb("wxid_passive1");
      assert.ok(accDb);
      assert.equal(accDb.queryMessages("peer_p1").chats[0]?.content, "手机端主动迁移消息");

      // 3. At most one ready-fingerprint verification check runs; subsequent /api/wx/list refreshes must NOT loop
      const countAfterFinish = sessListCount;
      await new Promise((r) => setTimeout(r, 250));
      const settledCount = sessListCount;
      assert.ok(settledCount <= countAfterFinish + 1);
      await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(sessListCount, settledCount);

      // 4. POST /api/wx/del scope=index clears local index and suppresses auto-re-ingest of already-present remote data
      const delRes = (
        await app.inject({
          method: "POST",
          url: "/api/wx/del?w=wxid_passive1&scope=index&confirm_wxid=wxid_passive1",
        })
      ).json();
      assert.equal(delRes.code, API_CODE.OK);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(store.findAccountDb("wxid_passive1")?.getSummary().messages_count ?? 0, 0);

      // 5. New transfer arriving later clears suppression, and parsing (10) -> idle (0) with have_chat=true still ingests cleanly
      protoBackupStatus = 10;
      protoBackupMsg = "解析新一轮迁移数据";
      protoBackupProc = 0.6;
      protoHaveChat = true;
      await waitUntil(async () => {
        const stRes = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_passive1" })).json();
        return stRes.status === 1 && stRes.msg === "解析新一轮迁移数据";
      });

      protoBackupStatus = 0;
      protoBackupMsg = "";
      protoBackupProc = 0;
      protoHaveChat = true;
      await waitUntil(async () => {
        const stRes = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_passive1" })).json();
        return stRes.status === 2 && stRes.message_count === 1;
      });
    } finally {
      await app.close();
      store.close();
      upstream.closeAllConnections?.();
      upstream.close();
    }
  });

  it("aborts stale waiting_phone backups on timeout, sets cooldown, and deduplicates unchanged SSE progress", async () => {
    const root = makeTempDir("amicite-wait-timeout-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_wait_timeout";
    store.upsertAccountProfile({ wxid, nickname: "WaitTester", status: 1 });

    let abortedCount = 0;
    const driver = new MockWeChatTransportDriver();
    driver.getAccountConnection = async () => ({ state: "online" });
    driver.prepareRemoteBackup = async () => ({
      triggerMode: "phone_push",
      status: {
        phase: "waiting",
        proc: 0.03,
        proc1: 0,
        proc2: 0,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 0,
        totalCount: 0,
        msg: "手机正在连接",
      },
    });
    driver.pollRemoteBackup = async () => ({
      phase: "waiting",
      proc: 0.03,
      proc1: 0,
      proc2: 0,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: "手机正在连接",
    });
    driver.abortRemoteBackup = async () => {
      abortedCount += 1;
    };

    const events = new AppEventBus();
    const emittedProgress: Array<{ status: number; stage: string; msg: string }> = [];
    events.subscribe((evt) => {
      if (evt.type === "backup_progress") {
        emittedProgress.push({ status: evt.status, stage: evt.stage, msg: evt.msg });
      }
    });

    const sessions = new AccountSessionManager(store, driver, events);
    const coordinator = new BackupCoordinator(store, driver, sessions, events, cfg.localMediaDir, {
      waitingPhoneTimeoutMs: 120,
      pollIntervalMs: 25,
    });

    try {
      await coordinator.startBackup({ wxid });
      await waitUntil(async () => coordinator.getStatus(wxid).status === 4, 3000);

      const st = coordinator.getStatus(wxid);
      assert.equal(st.status, 4);
      assert.equal(st.stage, "error");
      assert.match(st.msg, /等待手机端连接超时/);
      assert.equal(abortedCount, 1);

      // Should have emitted initial waiting + waiting update + final error, not N duplicate waiting events
      const waitingEvents = emittedProgress.filter((e) => e.status === 1 && e.stage === "waiting_phone");
      assert.ok(waitingEvents.length <= 2, `Expected deduplicated waiting events, got ${waitingEvents.length}`);

      // Cooldown must prevent immediate re-attach if protocol still reports phase=waiting
      coordinator.observeRemoteAccounts([
        {
          wxid,
          nickname: "WaitTester",
          status: 1,
          backup: {
            phase: "waiting",
            proc: 0.03,
            proc1: 0,
            proc2: 0,
            proc3: 0,
            speedBps: 0,
            etaMs: 0,
            transferredCount: 0,
            totalCount: 0,
            msg: "手机正在连接",
          },
        },
      ]);
      assert.equal(coordinator.getStatus(wxid).status, 4);
    } finally {
      store.close();
    }
  });

  it("ingests already-parsed remote sessions when phone stops mid-transfer, and sets cooldown when none are parsed", async () => {
    const root = makeTempDir("amicite-partial-cancel-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const wxidWithData = "wxid_partial_ok";
    const wxidEmpty = "wxid_partial_empty";
    store.upsertAccountProfile({ wxid: wxidWithData, nickname: "PartialOK", status: 1 });
    store.upsertAccountProfile({ wxid: wxidEmpty, nickname: "PartialEmpty", status: 1 });

    let phaseWithData: "transferring" | "cancelled" = "transferring";
    let phaseEmpty: "transferring" | "cancelled" = "transferring";
    const driver = new MockWeChatTransportDriver();
    driver.getAccountConnection = async () => ({ state: "online" });
    driver.prepareRemoteBackup = async (wxid) => ({
      triggerMode: "phone_push",
      status: {
        phase: wxid === wxidWithData ? phaseWithData : phaseEmpty,
        proc: 0.2,
        proc1: 0.2,
        proc2: 0,
        proc3: 0,
        speedBps: 1024,
        etaMs: 1000,
        transferredCount: 1,
        totalCount: 5,
        msg: "正在从手机接收聊天记录...",
      },
    });
    driver.pollRemoteBackup = async (wxid) => {
      const phase = wxid === wxidWithData ? phaseWithData : phaseEmpty;
      return {
        phase,
        proc: 0.2,
        proc1: 0.2,
        proc2: 0,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 1,
        totalCount: 5,
        msg: phase === "cancelled" ? "迁移已取消" : "正在从手机接收聊天记录...",
      };
    };
    driver.listRemoteSessions = async (wxid) =>
      wxid === wxidWithData
        ? [{ wxid: "peer_p1", nickname: "Partial Peer", isgroup: false, contact_type: 1, remote_total: 1 }]
        : [];
    driver.streamSessionMessages = async function* (wxid, sessWxid) {
      if (wxid === wxidWithData && sessWxid === "peer_p1") {
        yield {
          messages: [{ id: "pm1", msg_type: 1, create_time: 1700000100, speak: "peer_p1", content: "partial saved" }],
          done: true,
        };
      }
    };

    const events = new AppEventBus();
    const sessions = new AccountSessionManager(store, driver, events);
    const coordinator = new BackupCoordinator(store, driver, sessions, events, cfg.localMediaDir, {
      waitingPhoneTimeoutMs: 2000,
      pollIntervalMs: 20,
    });

    try {
      // Case 1: Phone cancels mid-transfer after protocol already parsed 1 session -> must ingest it!
      await coordinator.startBackup({ wxid: wxidWithData });
      await new Promise((r) => setTimeout(r, 40));
      phaseWithData = "cancelled";
      await waitUntil(async () => coordinator.getStatus(wxidWithData).status === 2, 3000);
      const okSt = coordinator.getStatus(wxidWithData);
      assert.equal(okSt.status, 2);
      assert.match(okSt.msg, /手机端提前结束传输/);
      assert.equal(store.findAccountDb(wxidWithData)?.getSummary().messages_count, 1);

      // Case 2: Phone cancels while protocol only has encrypted chunks (0 parsed sessions) -> honest msg + cooldown
      await coordinator.startBackup({ wxid: wxidEmpty });
      await new Promise((r) => setTimeout(r, 40));
      phaseEmpty = "cancelled";
      await waitUntil(async () => coordinator.getStatus(wxidEmpty).status === 3, 3000);
      const emptySt = coordinator.getStatus(wxidEmpty);
      assert.equal(emptySt.status, 3);
      assert.match(emptySt.msg, /尚未解析出可入库的会话记录/);

      // Cooldown prevents re-attach loop when protocol briefly bounces back to transferring/paused
      coordinator.observeRemoteAccounts([
        {
          wxid: wxidEmpty,
          nickname: "PartialEmpty",
          status: 1,
          backup: {
            phase: "transferring",
            proc: 0.2,
            proc1: 0.2,
            proc2: 0,
            proc3: 0,
            speedBps: 0,
            etaMs: 0,
            transferredCount: 0,
            totalCount: 0,
            msg: "迁移已暂停",
          },
        },
      ]);
      assert.equal(coordinator.getStatus(wxidEmpty).status, 3);
    } finally {
      store.close();
    }
  });

  it("cleans up orphaned encrypted MigrationFiles chunks while preserving media/.xb, emits notice, and syncs idle ready data", async () => {
    const root = makeTempDir("amicite-orphan-cleanup-");
    const cfg = makeConfig(root);
    const mediaRoot = path.join(root, "protocol-shares");
    const accDir = path.join(mediaRoot, "data", "WeChatFiles", "wxid_real_123");
    const orphanSub = path.join(accDir, "MigrationFiles", "android_deadbeef");
    const recentActiveSub = path.join(
      mediaRoot,
      "data",
      "WeChatFiles",
      "wxid_recent_transfer",
      "MigrationFiles",
      "android_live_123gb"
    );
    const mediaSub = path.join(accDir, "BackupFiles", "session_1", "media");
    fs.mkdirSync(orphanSub, { recursive: true });
    fs.mkdirSync(recentActiveSub, { recursive: true });
    fs.mkdirSync(mediaSub, { recursive: true });
    const xbFile = path.join(accDir, "wxid_real_123.xb");
    const orphanDb = path.join(orphanSub, "Backup.db");
    const orphanBak = path.join(orphanSub, "BAK_0_TEXT");
    const recentBak = path.join(recentActiveSub, "BAK_0_MEDIA");
    fs.writeFileSync(xbFile, "keep-xb");
    fs.writeFileSync(path.join(mediaSub, "pic.jpg"), "keep-media");
    fs.writeFileSync(orphanDb, "x".repeat(4096));
    fs.writeFileSync(orphanBak, "y".repeat(4096));
    fs.writeFileSync(recentBak, "z".repeat(4096));
    const staleTimeSec = Math.floor((Date.now() - 8 * 3600 * 1000) / 1000);
    for (const stalePath of [xbFile, orphanDb, orphanBak, orphanSub]) {
      fs.utimesSync(stalePath, staleTimeSec, staleTimeSec);
    }

    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_opaque_cleanup";
    store.upsertAccountProfile({ wxid, nickname: "Cleaner", status: 1 });
    store.upsertAccountProfile({ wxid: "wxid_real_123", nickname: "Real", status: 1 });
    store
      .openAccountDb("wxid_real_123")
      .upsertMessagesBatch("wxid_real_123", "peer_1", [
        {
          id: "m_ingested_1",
          msg_type: 1,
          create_time: 1700000000,
          speak: "peer_1",
          content: "already ingested",
        },
      ]);

    const notices: Array<{ id: string; level: string; title: string; message: string }> = [];
    const events = new AppEventBus();
    events.subscribe((evt) => {
      if (evt.type === "notice") {
        notices.push({ id: evt.id, level: evt.level, title: evt.title, message: evt.message });
      }
    });

    const driver = new MockWeChatTransportDriver();
    driver.getAccountConnection = async () => ({ state: "online" });
    driver.prepareRemoteBackup = async () => ({
      triggerMode: "phone_push",
      status: {
        phase: "idle",
        proc: 0,
        proc1: 0,
        proc2: 0,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 0,
        totalCount: 0,
        msg: "未备份",
        haveChat: true,
      },
    });
    driver.pollRemoteBackup = async () => ({
      phase: "idle",
      proc: 0,
      proc1: 0,
      proc2: 0,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: "未备份",
    });
    driver.listRemoteSessions = async () => [
      { wxid: "peer_idle_1", nickname: "Idle Peer", isgroup: false, contact_type: 1, remote_total: 1 },
    ];
    driver.streamSessionMessages = async function* () {
      yield {
        messages: [{ id: "im1", msg_type: 1, create_time: 1700000200, speak: "peer_idle_1", content: "from idle xb" }],
        done: true,
      };
    };

    const sessions = new AccountSessionManager(store, driver, events);
    const coordinator = new BackupCoordinator(store, driver, sessions, events, mediaRoot, {
      waitingPhoneTimeoutMs: 1000,
      pollIntervalMs: 20,
      startupCleanupDelayMs: 0,
    });

    try {
      const idleRemotePayload = [
        {
          wxid,
          nickname: "Cleaner",
          status: 1,
          have_chat: false,
          backup: {
            phase: "idle" as const,
            proc: 0,
            proc1: 0,
            proc2: 0,
            proc3: 0,
            speedBps: 0,
            etaMs: 0,
            transferredCount: 0,
            totalCount: 0,
            msg: "未备份",
          },
        },
      ];

      // 1st idle observeRemoteAccounts: guarded by 2-consecutive-idle-observation check
      coordinator.observeRemoteAccounts(idleRemotePayload);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(fs.existsSync(orphanSub), true);
      assert.equal(notices.length, 0);

      // 2nd consecutive idle observeRemoteAccounts cleans up orphaned chunks while preserving .xb & media/
      coordinator.observeRemoteAccounts(idleRemotePayload);

      await waitUntil(async () => notices.length === 1, 3000);
      assert.equal(fs.existsSync(orphanSub), false);
      assert.equal(fs.existsSync(recentBak), true);
      assert.equal(fs.existsSync(path.join(accDir, "wxid_real_123.xb")), true);
      assert.equal(fs.existsSync(path.join(mediaSub, "pic.jpg")), true);
      assert.equal(notices.length, 1);
      assert.match(notices[0]!.title, /已自动清理历史未完结加密缓存/);
      assert.equal(coordinator.getLatestNotice()?.id, notices[0]!.id);
      assert.equal(coordinator.ackNotice(notices[0]!.id), true);
      assert.equal(coordinator.consumeLatestNotice(), undefined);

      // 2. Starting backup when protocol phase is idle but already has unsynced parsed sessions ingests them immediately
      await coordinator.startBackup({ wxid });
      await waitUntil(async () => coordinator.getStatus(wxid).status === 2, 3000);
      assert.equal(store.findAccountDb(wxid)?.getSummary().messages_count, 1);
    } finally {
      store.close();
    }
  });

  it("emits deduplicated warning notices on transfer stall and explicit phone pause, then resets on recovery", async () => {
    const root = makeTempDir("amicite-transfer-stall-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const driver = new MockWeChatTransportDriver();
    const events = new AppEventBus();
    const notices: Array<{ id: string; level: string; title: string; message: string }> = [];
    events.subscribe((evt) => {
      if (evt.type === "notice") {
        notices.push({
          id: String(evt.id ?? ""),
          level: String(evt.level ?? ""),
          title: String(evt.title ?? ""),
          message: String(evt.message ?? ""),
        });
      }
    });

    const wxid = "wxid_mock_alice";
    store.upsertAccountProfile({ wxid, nickname: "Stall Tester", status: 1 });
    driver.remoteMessagesBySess.set("sess_stall_1", [
      {
        id: "sm_1",
        msg_type: 1,
        create_time: 1780000900,
        speak: wxid,
        speak_name: "Alice",
        content: "恢复后入库消息",
      },
    ]);

    const pollQueue: RemoteBackupStatus[] = [
      // Polls 1-5: stalled at proc1=0.25, speedBps=0 (exceeds transferStallWarnMs=60ms)
      { phase: "transferring", proc: 0.125, proc1: 0.25, proc2: 0, proc3: 0, speedBps: 0, etaMs: 0, transferredCount: 6, totalCount: 100, msg: "接收手机迁移数据" },
      { phase: "transferring", proc: 0.125, proc1: 0.25, proc2: 0, proc3: 0, speedBps: 0, etaMs: 0, transferredCount: 6, totalCount: 100, msg: "接收手机迁移数据" },
      { phase: "transferring", proc: 0.125, proc1: 0.25, proc2: 0, proc3: 0, speedBps: 0, etaMs: 0, transferredCount: 6, totalCount: 100, msg: "接收手机迁移数据" },
      { phase: "transferring", proc: 0.125, proc1: 0.25, proc2: 0, proc3: 0, speedBps: 0, etaMs: 0, transferredCount: 6, totalCount: 100, msg: "接收手机迁移数据" },
      { phase: "transferring", proc: 0.125, proc1: 0.25, proc2: 0, proc3: 0, speedBps: 0, etaMs: 0, transferredCount: 6, totalCount: 100, msg: "接收手机迁移数据" },
      // Polls 6-7: explicit phone pause message (emits pause notice once)
      { phase: "transferring", proc: 0.125, proc1: 0.25, proc2: 0, proc3: 0, speedBps: 0, etaMs: 0, transferredCount: 6, totalCount: 100, msg: "迁移已暂停，请在手机上继续或重新开始" },
      { phase: "transferring", proc: 0.125, proc1: 0.25, proc2: 0, proc3: 0, speedBps: 0, etaMs: 0, transferredCount: 6, totalCount: 100, msg: "迁移已暂停，请在手机上继续或重新开始" },
      // Poll 8: resumed & advancing -> Poll 9: ready
      { phase: "transferring", proc: 0.35, proc1: 0.7, proc2: 0, proc3: 0, speedBps: 5_000_000, etaMs: 1000, transferredCount: 70, totalCount: 100, msg: "接收手机迁移数据" },
      { phase: "ready", proc: 1, proc1: 1, proc2: 1, proc3: 1, speedBps: 0, etaMs: 0, transferredCount: 100, totalCount: 100, msg: "备份完成" },
    ];
    let pollIdx = 0;
    driver.prepareRemoteBackup = async (): Promise<RemoteBackupPrepareResult> => ({
      triggerMode: "phone_push",
      transferMode: "v3.5",
      status: {
        phase: "transferring",
        proc: 0.125,
        proc1: 0.25,
        proc2: 0,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 6,
        totalCount: 100,
        msg: "接收手机迁移数据",
        transferMode: "v3.5",
      },
    });
    driver.pollRemoteBackup = async (): Promise<RemoteBackupStatus> => {
      const next = pollQueue[Math.min(pollIdx, pollQueue.length - 1)]!;
      pollIdx += 1;
      return next;
    };

    const sessions = new AccountSessionManager(store, driver, events);
    const coordinator = new BackupCoordinator(store, driver, sessions, events, undefined, {
      waitingPhoneTimeoutMs: 2000,
      pollIntervalMs: 20,
      transferStallWarnMs: 60,
    });

    try {
      await coordinator.startBackup({ wxid });
      await waitUntil(async () => coordinator.getStatus(wxid).status === 2, 4000);
      assert.equal(store.findAccountDb(wxid)?.getSummary().messages_count, 1);
      assert.equal(notices.length, 2);
      assert.equal(notices[0]!.title, "手机端传输疑似停滞");
      assert.match(notices[0]!.message, /25\.0%/);
      assert.equal(notices[1]!.title, "手机端聊天迁移已暂停");
      assert.equal(notices[1]!.message, "迁移已暂停，请在手机上继续或重新开始");
    } finally {
      store.close();
    }
  });

  it("releases indefinite explicit phone pause after transferPauseTimeoutMs and aborts stuck remote session", async () => {
    const root = makeTempDir("amicite-pause-timeout-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const events = new AppEventBus();
    const wxid = "wxid_mock_alice";
    store.upsertAccountProfile({ wxid, nickname: "PauseTimeoutUser", status: 1 });

    let abortedCount = 0;
    const driver = new MockWeChatTransportDriver();
    driver.prepareRemoteBackup = async (): Promise<RemoteBackupPrepareResult> => ({
      triggerMode: "phone_push",
      transferMode: "v3.5",
      status: {
        phase: "transferring",
        proc: 0.47,
        proc1: 0.94,
        proc2: 0,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 670,
        totalCount: 940,
        msg: "迁移已暂停，请在手机上继续或重新开始",
        transferMode: "v3.5",
      },
    });
    driver.pollRemoteBackup = async (): Promise<RemoteBackupStatus> => ({
      phase: "transferring",
      proc: 0.47,
      proc1: 0.94,
      proc2: 0,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 670,
      totalCount: 940,
      msg: "迁移已暂停，请在手机上继续或重新开始",
      transferMode: "v3.5",
    });
    driver.listRemoteSessions = async () => [];
    driver.abortRemoteBackup = async () => {
      abortedCount += 1;
    };

    const sessions = new AccountSessionManager(store, driver, events);
    const coordinator = new BackupCoordinator(store, driver, sessions, events, undefined, {
      waitingPhoneTimeoutMs: 2000,
      pollIntervalMs: 20,
      transferStallWarnMs: 40,
      transferPauseTimeoutMs: 120,
    });

    try {
      await coordinator.startBackup({ wxid });
      await waitUntil(async () => coordinator.getStatus(wxid).status === 3, 4000);
      assert.equal(abortedCount, 1);
      assert.match(coordinator.getStatus(wxid).msg, /已自动释放等待/);
    } finally {
      store.close();
    }
  });

  function writeTestXbDb(
    xbPath: string,
    wxid: string,
    rows: Array<{
      id: number;
      session: string;
      speak: string;
      msg_type: number;
      content: string;
      create_time: number;
      new_msgid: number;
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
          Buffer.from(r.content, "utf8").toString("hex"),
          r.create_time,
          r.new_msgid
        );
      }
    } finally {
      db.close();
    }
  }

  it("rescues unsynced shared .xb messages when protocol errors mid-parsing even if listRemoteSessions returns empty", async () => {
    const root = makeTempDir("amicite-xb-error-rescue-");
    const cfg = makeConfig(root);
    const mediaRoot = path.join(root, "protocol-shares");
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_xb_rescue";
    store.upsertAccountProfile({ wxid, nickname: "RescueUser", status: 1 });
    const accountDb = store.openAccountDb(wxid);
    accountDb.upsertSessions([
      {
        wxid: "123456@chatroom",
        nickname: "AI 核心交流群",
        contact_type: 2,
        isgroup: true,
        gateway_member_count: 88,
      },
    ]);
    accountDb.upsertMessagesBatch(wxid, "peer_existing", [
      {
        id: "m_existing_1",
        msg_type: 1,
        create_time: 1700000000,
        speak: "peer_existing",
        content: "existing record",
      },
    ]);

    const xbPath = path.join(mediaRoot, "data", "WeChatFiles", wxid, `${wxid}.xb`);
    const migSub = path.join(mediaRoot, "data", "WeChatFiles", wxid, "MigrationFiles", "android_live");
    const keptMediaDir = path.join(migSub, "media");
    fs.mkdirSync(keptMediaDir, { recursive: true });
    const encBakPath = path.join(migSub, "BAK_0_TEXT");
    const encDbPath = path.join(migSub, "Backup.db");
    const keptMediaPath = path.join(keptMediaDir, "kept.jpg");
    fs.writeFileSync(encBakPath, Buffer.alloc(1024, 9));
    fs.writeFileSync(encDbPath, Buffer.alloc(512, 8));
    fs.writeFileSync(keptMediaPath, "image-bytes");
    writeTestXbDb(xbPath, wxid, [
      {
        id: 1,
        session: "123456@chatroom",
        speak: "peer_xb",
        msg_type: 1,
        content: "rescued group row 1",
        create_time: 1700000100,
        new_msgid: 9001,
      },
      {
        id: 2,
        session: "peer_xb",
        speak: wxid,
        msg_type: 1,
        content: "rescued row 2",
        create_time: 1700000200,
        new_msgid: 9002,
      },
    ]);

    const notices: Array<{ level: string; title: string; message: string }> = [];
    const events = new AppEventBus();
    events.subscribe((evt) => {
      if (evt.type === "notice") {
        notices.push({ level: evt.level, title: evt.title, message: evt.message });
      }
    });

    const driver = new MockWeChatTransportDriver();
    driver.getAccountConnection = async () => ({ state: "online" });
    driver.prepareRemoteBackup = async () => ({
      triggerMode: "phone_push",
      status: {
        phase: "parsing",
        proc: 0.63,
        proc1: 0.85,
        proc2: 0.63,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 85,
        totalCount: 100,
        msg: "正在解密解析手机数据",
      },
    });
    driver.pollRemoteBackup = async () => ({
      phase: "error",
      proc: 0.63,
      proc1: 0.85,
      proc2: 0.63,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 85,
      totalCount: 100,
      msg: "磁盘空间不足",
    });
    driver.listRemoteSessions = async () => [];

    const sessions = new AccountSessionManager(store, driver, events);
    const coordinator = new BackupCoordinator(store, driver, sessions, events, mediaRoot, {
      waitingPhoneTimeoutMs: 2000,
      pollIntervalMs: 20,
    });

    try {
      await coordinator.startBackup({ wxid });
      await waitUntil(async () => coordinator.getStatus(wxid).status === 2, 4000);
      const st = coordinator.getStatus(wxid);
      assert.equal(st.status, 2);
      assert.match(st.msg, /协议端因「磁盘空间不足」提前中止，已抢救合并已解析的 2 条新消息（累计 3 条）/);
      assert.equal(store.findAccountDb(wxid)?.getSummary().messages_count, 3);
      assert.ok(
        notices.some(
          (n) =>
            n.level === "warning" &&
            n.title.includes("抢救") &&
            n.message.includes("磁盘空间不足")
        )
      );
      assert.equal(fs.existsSync(encBakPath), false);
      assert.equal(fs.existsSync(encDbPath), false);
      assert.equal(fs.existsSync(xbPath), true);
      assert.equal(fs.existsSync(keptMediaPath), true);
      // Partial .xb rescue (0 groups in wx_group) must preserve real existing group name
      assert.equal(accountDb.getSessionRow("123456@chatroom")?.nickname, "AI 核心交流群");
      // Upgrading a placeholder group name when real metadata arrives still works
      accountDb.upsertSessions([
        { wxid: "789012@chatroom", nickname: "微信群聊 (789012)", contact_type: 2, isgroup: true },
      ]);
      assert.equal(accountDb.getSessionRow("789012@chatroom")?.nickname, "微信群聊 (789012)");
      accountDb.upsertSessions([
        { wxid: "789012@chatroom", nickname: "微信群聊 (789012)", contact_type: 2, isgroup: true },
        { wxid: "123456@chatroom", nickname: "deadbeef0123456789", contact_type: 2, isgroup: true },
      ]);
      assert.equal(accountDb.getSessionRow("123456@chatroom")?.nickname, "AI 核心交流群");
      accountDb.upsertSessions([
        { wxid: "789012@chatroom", nickname: "真实群名称恢复", contact_type: 2, isgroup: true },
      ]);
      assert.equal(accountDb.getSessionRow("789012@chatroom")?.nickname, "真实群名称恢复");
    } finally {
      store.close();
    }
  });

  it("auto-ingests unsynced shared .xb messages when observeRemoteAccounts sees idle have_chat=true with last_time=0", async () => {
    const root = makeTempDir("amicite-xb-idle-auto-");
    const cfg = makeConfig(root);
    const mediaRoot = path.join(root, "protocol-shares");
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_idle_xb";
    store.upsertAccountProfile({ wxid, nickname: "IdleXbUser", status: 1 });
    const db = store.openAccountDb(wxid);
    db.upsertMessagesBatch(wxid, "peer_existing", [
      {
        id: "m_existing_1",
        msg_type: 1,
        create_time: 1700000000,
        speak: "peer_existing",
        content: "existing record",
      },
    ]);
    db.setMetaNumber("last_time", 1700000000);

    const xbPath = path.join(mediaRoot, "data", "WeChatFiles", wxid, `${wxid}.xb`);
    writeTestXbDb(xbPath, wxid, [
      {
        id: 1,
        session: "peer_xb",
        speak: "peer_xb",
        msg_type: 1,
        content: "idle xb row 1",
        create_time: 1700000100,
        new_msgid: 9101,
      },
      {
        id: 2,
        session: "peer_xb",
        speak: wxid,
        msg_type: 1,
        content: "idle xb row 2",
        create_time: 1700000200,
        new_msgid: 9102,
      },
    ]);

    let listSessionsCalls = 0;
    let streamCalls = 0;
    const driver = new MockWeChatTransportDriver();
    driver.getAccountConnection = async () => ({ state: "online" });
    driver.listRemoteSessions = async () => {
      listSessionsCalls += 1;
      return [
        {
          wxid: "peer_xb",
          nickname: "Peer XB",
          isgroup: false,
          contact_type: 1,
          remote_total: 0,
          last_time: 0,
        },
      ];
    };
    driver.streamSessionMessages = async function* () {
      streamCalls += 1;
      yield { messages: [], done: true };
    };

    const events = new AppEventBus();
    const sessions = new AccountSessionManager(store, driver, events);
    const coordinator = new BackupCoordinator(store, driver, sessions, events, mediaRoot, {
      waitingPhoneTimeoutMs: 2000,
      pollIntervalMs: 20,
    });

    try {
      const remoteDescriptor = [
        {
          wxid,
          nickname: "IdleXbUser",
          status: 1,
          have_chat: true,
          last_time: 0,
          last_size: 0,
          backup: {
            phase: "idle" as const,
            proc: 0,
            proc1: 0,
            proc2: 0,
            proc3: 0,
            speedBps: 0,
            etaMs: 0,
            transferredCount: 0,
            totalCount: 0,
            msg: "未备份",
            haveChat: true,
          },
        },
      ];
      coordinator.observeRemoteAccounts(remoteDescriptor);
      await waitUntil(
        async () =>
          store.findAccountDb(wxid)?.getSummary().messages_count === 3 &&
          coordinator.getStatus(wxid).status === 2,
        4000
      );
      assert.equal(streamCalls, 0);
      assert.equal(store.findAccountDb(wxid)?.getSummary().messages_count, 3);

      const callsAfterFirstIngest = listSessionsCalls;
      coordinator.observeRemoteAccounts(remoteDescriptor);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(listSessionsCalls, callsAfterFirstIngest);
    } finally {
      store.close();
    }
  });

  it("exposes incremental anchor, detects partial incremental phone exports, filters by dateStart, and avoids out-of-bounds tail probes", async () => {
    const requestedPages: number[] = [];
    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");
      if (u.pathname === "/api/wx/list") {
        res.end(
          JSON.stringify({
            code: 1,
            users: [{ wxid: "wxid_inc1", nickname: "IncUser", head: "", status: 1 }],
          })
        );
        return;
      }
      if (u.pathname === "/api/wx/backup_status") {
        res.end(JSON.stringify({ code: 1, backup_status: 0, backup_proc: 0 }));
        return;
      }
      if (u.pathname === "/api/wx/backup_version") {
        res.end(JSON.stringify({ code: 1, transfer_mode: "v3.5" }));
        return;
      }
      if (u.pathname === "/api/msg/sess_list") {
        res.end(
          JSON.stringify({
            code: 1,
            total: 1,
            sess: [
              {
                wxid: "peer_inc",
                nickname: "Peer Inc",
                // Simulate a partial incremental phone export containing only 2 recent messages
                // while local archive already stores 2500 historical messages
                total: 2,
                end_time: 1765411200, // 2025-12-11 08:00:00 BJT
                display_content: "最新增量消息",
              },
            ],
          })
        );
        return;
      }
      if (u.pathname === "/api/msg/sess_chat") {
        const page = Number(u.searchParams.get("page") || "1");
        requestedPages.push(page);
        res.end(
          JSON.stringify({
            code: 1,
            total: 2,
            chats:
              page === 1
                ? [
                    {
                      id: "inc_old_skip",
                      msg_type: 1,
                      create_time: 1765238400, // 2025-12-09 08:00:00 BJT
                      is_self: false,
                      speak: "peer_inc",
                      content: "旧日期过滤跳过",
                    },
                    {
                      id: "inc_new_keep",
                      msg_type: 1,
                      create_time: 1765411200, // 2025-12-11 08:00:00 BJT
                      is_self: false,
                      speak: "peer_inc",
                      content: "增量保留消息",
                    },
                  ]
                : [],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ code: 404 }));
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;
    const root = makeTempDir("amicite-inc-anchor-");
    const cfg = { ...makeConfig(root), protocolUrl: `http://127.0.0.1:${port}` };
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_inc1", nickname: "IncUser", status: 1 });
    const db = store.openAccountDb("wxid_inc1");

    // Seed 2500 historical messages up to 2025-12-08 08:00:00 BJT (1765152000)
    const hist: StoredMessage[] = [];
    for (let i = 0; i < 2500; i += 1) {
      hist.push({
        id: `hist_${i}`,
        msg_type: 1,
        create_time: 1765000000 + i * 60,
        speak: "peer_inc",
        speak_name: "Peer Inc",
        content: `历史消息 ${i}`,
      });
    }
    hist[hist.length - 1]!.create_time = 1765152000;
    db.upsertMessagesBatch("wxid_inc1", "peer_inc", hist);
    db.syncWatermarksFromStoredSessions(["peer_inc"]);
    db.setMetaNumber("last_time", 1765152000);

    const driver = new DirectProtocolDriver(cfg.protocolUrl);
    const app = await buildServer(cfg, store, { enableAccessLog: false, transportDriver: driver });
    try {
      const qRes = (
        await app.inject({
          method: "GET",
          url: "/api/wx/backup?w=wxid_inc1&include=sessions,history",
        })
      ).json();
      assert.equal(qRes.code, API_CODE.OK);
      assert.equal(qRes.incremental_anchor.latest_msg_time, 1765152000);
      assert.equal(qRes.incremental_anchor.recommended_start_date, "2025-12-08");
      assert.equal(qRes.incremental_anchor.archived_messages, 2500);
      assert.equal(qRes.sessions.length, 1);
      assert.equal(qRes.sessions[0].has_remote_updates, true);
      assert.equal(qRes.sessions[0].raw_remote_total, 2);
      assert.equal(qRes.sessions[0].unsynced_count, 2);

      // Run selective date-filtered sync starting from 2025-12-10
      const startRes = (
        await app.inject({
          method: "POST",
          url: "/api/wx/backup",
          payload: {
            w: "wxid_inc1",
            mode: "selective",
            sessionIds: ["peer_inc"],
            dateStart: "2025-12-10",
            syncExistingOnly: true,
          },
        })
      ).json();
      assert.equal(startRes.code, API_CODE.OK);

      await waitUntil(async () => {
        const st = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_inc1" })).json();
        return st.status === 2;
      });

      // Verify no out-of-bounds page=2/3 probe was issued when knownSyncedCount (2500) > remoteTotal (2)
      assert.deepEqual(requestedPages, [1]);
      assert.equal(db.hasMessage("peer_inc", "inc_old_skip"), false);
      assert.equal(db.hasMessage("peer_inc", "inc_new_keep"), true);
      assert.equal(db.getSummary().messages_count, 2501);
      const history = db.getBackupHistory(5);
      assert.equal(history[0]?.date_start, "2025-12-10");
      assert.equal(history[0]?.added_messages, 1);
    } finally {
      await app.close();
      store.close();
      upstream.closeAllConnections?.();
      upstream.close();
    }
  });

  it("triggers active xwechat-4.0 pc_pull incremental sync immediately without waiting_phone and supports set_db_key", async () => {
    const root = makeTempDir("amicite-pc-pull-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_xwechat_1";
    store.upsertAccountProfile({ wxid, nickname: "XWeChatUser", status: 1 });

    let keyUnlocked = false;
    let boundPassphrase = "";
    const driver = new MockWeChatTransportDriver();
    driver.getAccountConnection = async () => ({ state: "online" });
    driver.listRemoteAccounts = async () => [
      {
        wxid,
        nickname: "XWeChatUser",
        head: "",
        status: 1,
        transfer_mode: "xwechat-4.0",
        have_chat: keyUnlocked,
      },
    ];
    driver.configureAccountKey = async (_w, opts) => {
      boundPassphrase = opts.passphrase || opts.rawKey || "";
      keyUnlocked = true;
      return { verifiedDbs: 2 };
    };
    driver.prepareRemoteBackup = async () => ({
      triggerMode: "pc_pull",
      transferMode: "xwechat-4.0",
      keyRequired: !keyUnlocked,
      status: {
        phase: "idle",
        proc: keyUnlocked ? 1 : 0,
        proc1: 0,
        proc2: 0,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 0,
        totalCount: 0,
        msg: keyUnlocked
          ? "增量扫描完成：1 个会话（含实时 WAL 帧）"
          : "检测到微信 4.1+ 加密数据库已落盘，尚未提取到解密密钥",
        transferMode: "xwechat-4.0",
        haveChat: keyUnlocked,
      },
    });
    driver.pollRemoteBackup = async () => ({
      phase: "idle",
      proc: 0,
      proc1: 0,
      proc2: 0,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: "实时自动归档已同步",
      transferMode: "xwechat-4.0",
      haveChat: keyUnlocked,
    });
    driver.remoteMessagesBySess.set("peer_wal_1", [
      {
        id: "wal_msg_1",
        msg_type: 1,
        create_time: 1781000100,
        speak: "peer_wal_1",
        speak_name: "Peer WAL",
        content: "来自 WAL 帧的新消息",
      },
    ]);

    const app = await buildServer(cfg, store, { enableAccessLog: false, transportDriver: driver });
    try {
      const anchorRes = (
        await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` })
      ).json();
      assert.equal(anchorRes.transfer_mode, "xwechat-4.0");
      assert.equal(anchorRes.incremental_anchor.protocol_has_checkpoint, true);

      // 1. Before key is configured -> fails immediately with explicit key guidance instead of hanging 180s
      const startLocked = (
        await app.inject({ method: "POST", url: "/api/wx/backup", payload: { w: wxid } })
      ).json();
      assert.equal(startLocked.state.stage, "fetching");
      await waitUntil(async () => {
        const st = (await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` })).json();
        return st.status === 4;
      });
      const lockedSt = (await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` })).json();
      assert.match(lockedSt.msg, /加密数据库|解密密钥/);

      // 2. Bind 64-hex passphrase via POST /api/wx/backup action=set_db_key
      const fakeHexKey = "a1".repeat(32);
      const bindRes = (
        await app.inject({
          method: "POST",
          url: "/api/wx/backup",
          payload: { w: wxid, action: "set_db_key", passphrase: fakeHexKey },
        })
      ).json();
      assert.equal(bindRes.code, API_CODE.OK);
      assert.equal(bindRes.verified_dbs, 2);
      assert.equal(boundPassphrase, fakeHexKey);

      // 3. Trigger pc_pull incremental backup -> completes immediately with 1 WAL message
      const startUnlocked = (
        await app.inject({ method: "POST", url: "/api/wx/backup", payload: { w: wxid } })
      ).json();
      assert.equal(startUnlocked.code, API_CODE.OK);
      assert.notEqual(startUnlocked.state.stage, "waiting_phone");
      await waitUntil(async () => {
        const st = (await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` })).json();
        return st.status === 2;
      });
      const doneSt = (await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` })).json();
      assert.equal(doneSt.added_messages, 1);
      assert.equal(doneSt.message_count, 1);

      // 4. Trigger again when 0 new messages -> still completes immediately without waiting_phone
      await app.inject({ method: "POST", url: "/api/wx/backup", payload: { w: wxid } });
      await waitUntil(async () => {
        const st = (await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` })).json();
        return st.status === 2 && st.added_messages === 0;
      });
    } finally {
      await app.close();
      store.close();
    }
  });
});
