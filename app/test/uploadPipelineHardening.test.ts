import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { buildServer } from "../src/api/server.js";
import { importWxBackupFolder } from "../src/backup/wxBackupImport.js";
import type { AppConfig } from "../src/core/config.js";
import { API_CODE, type AccountConnState } from "../src/shared/constants.js";
import { linkOrCopyFile } from "../src/xb-parser/xbMediaCopy.js";
import { parseWxBackupChatRow } from "../src/xb-parser/xbRowParser.js";
import { openWxBackupDbReadOnly } from "../src/xb-parser/xbScanner.js";
import { computeDeterministicFallbackMsgId } from "../src/db/helpers.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import type { StoredMessage } from "../src/db/types.js";
import { AppEventBus } from "../src/events/eventBus.js";
import { MediaServer } from "../src/media/mediaServer.js";
import { AccountSessionManager } from "../src/session/accountSessionManager.js";
import { BackupCoordinator } from "../src/sync/backupCoordinator.js";
import { runRemoteSyncPipeline } from "../src/sync/backupSyncRunner.js";
import type { ActiveJobEntry, BackupProgressState } from "../src/sync/backupTypes.js";
import { trySyncFromSharedXb } from "../src/sync/localXbFastSync.js";
import { cleanupOrphanedEncryptedChunks } from "../src/sync/protocolTempCleanup.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import {
  extractRawMsgMeta,
  normalizeProtocolMessage,
} from "../src/transport/protocolNormalizers.js";
import type {
  RemoteAccountDescriptor,
  RemoteBackupPhase,
  RemoteBackupStatus,
  RemoteSessionDescriptor,
  StreamMessagesChunk,
  WeChatTransportDriver,
} from "../src/transport/types.js";
import { SelfUpdateManager } from "../src/update/selfUpdate.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(root: string, opts?: { localMediaDir?: string }): AppConfig {
  const dataDir = path.join(root, "data");
  const webDir = path.join(root, "web");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>ok</title>");
  return {
    addr: "127.0.0.1:0",
    host: "127.0.0.1",
    port: 0,
    webDir,
    dataDir,
    version: "1.1.13",
    localMediaDir: opts?.localMediaDir,
    mediaCacheDir: path.join(dataDir, "media_cache"),
    mediaCacheMaxMb: 32,
  };
}

function encodeWxBackupHex(plain: string): string {
  const buf = Buffer.from(plain, "utf8");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ 0x61;
  }
  return buf.toString("hex");
}

function createMinimalXbDb(
  xbPath: string,
  wxid: string,
  rows: Array<{
    id: number;
    session: string;
    speak: string;
    msg_type: number;
    contentHex: string;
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
        contact_type INTEGER DEFAULT 0,
        big_head TEXT DEFAULT '',
        country TEXT DEFAULT '',
        alias TEXT DEFAULT '',
        city TEXT DEFAULT '',
        provice TEXT DEFAULT '',
        sex INTEGER DEFAULT 0,
        status INTEGER DEFAULT 0,
        ex TEXT DEFAULT ''
      );
      CREATE TABLE wx_group (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        groupid TEXT,
        nickName TEXT DEFAULT '',
        remark TEXT DEFAULT '',
        chatroomStatus INTEGER DEFAULT 0,
        memberCount INTEGER DEFAULT 0,
        smallHeadImgUrl TEXT DEFAULT '',
        chatRoomOwner TEXT DEFAULT '',
        ex TEXT DEFAULT ''
      );
      CREATE TABLE wx_group_member (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        groupid TEXT,
        member TEXT,
        nickname TEXT DEFAULT '',
        status INTEGER DEFAULT 0,
        smallHeadImgUrl TEXT DEFAULT '',
        bigHeadImgUrl TEXT DEFAULT '',
        displayName TEXT DEFAULT '',
        chatroomMemberFlag INTEGER DEFAULT 0,
        ex TEXT DEFAULT ''
      );
      CREATE TABLE wx_chat (
        id INTEGER PRIMARY KEY,
        session TEXT DEFAULT '',
        speak TEXT DEFAULT '',
        msg_type INTEGER DEFAULT 1,
        content TEXT DEFAULT '',
        xml TEXT DEFAULT '',
        type INTEGER DEFAULT 0,
        status INTEGER DEFAULT 0,
        create_time INTEGER DEFAULT 0,
        msg_source TEXT DEFAULT '',
        push_content TEXT DEFAULT '',
        new_msgid INTEGER DEFAULT 0,
        msg_seq INTEGER DEFAULT 0,
        mutable_media_id_list TEXT DEFAULT '',
        ex TEXT DEFAULT ''
      );
    `);
    db.prepare("INSERT INTO wx_config (wxid, ex) VALUES (?, '')").run(wxid);
    const sessionsSeen = new Set<string>();
    const insertFriend = db.prepare(
      "INSERT INTO wx_friend (friend_id, nickname, contact_type) VALUES (?, ?, 1)"
    );
    const insertChat = db.prepare(`
      INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid)
      VALUES (?, ?, ?, ?, ?, '', 0, 3, ?, ?)
    `);
    db.exec("BEGIN");
    try {
      for (const r of rows) {
        if (!sessionsSeen.has(r.session)) {
          sessionsSeen.add(r.session);
          insertFriend.run(r.session, `Peer ${r.session}`);
        }
        insertChat.run(
          r.id,
          r.session,
          r.speak,
          r.msg_type,
          r.contentHex,
          r.create_time,
          r.new_msgid ?? 0
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.close();
  }
}

class HardeningMockDriver implements WeChatTransportDriver {
  readonly driverName = "mock-hardening";
  configured = true;
  remotePhase: RemoteBackupPhase = "idle";
  remoteAccounts: RemoteAccountDescriptor[] = [];
  abortRemoteCalls: string[] = [];
  logoutCalls: string[] = [];
  remoteSessions: RemoteSessionDescriptor[] = [];
  messagesBySess = new Map<string, StoredMessage[]>();

  async listRemoteAccounts(): Promise<RemoteAccountDescriptor[]> {
    return this.remoteAccounts;
  }

  isConfigured(): boolean {
    return this.configured;
  }

  async isAvailable(): Promise<boolean> {
    return this.configured;
  }

  async startQrLogin() {
    return {
      sessionId: "qr_1",
      qrData: "data:image/png;base64,iVBORw0KGgo=",
      expiresAt: Date.now() + 60_000,
      state: "qr_ready" as const,
    };
  }

  async pollQrLogin() {
    return { state: "qr_ready" as const };
  }

  async getAccountConnection(): Promise<{ state: AccountConnState; reason?: string }> {
    return { state: "online" };
  }

  async logout(wxid: string): Promise<void> {
    this.logoutCalls.push(wxid);
  }

  async prepareRemoteBackup(): Promise<{
    triggerMode: "phone_push";
    status: RemoteBackupStatus;
  }> {
    return {
      triggerMode: "phone_push",
      status: {
        phase: this.remotePhase,
        proc: 0.5,
        proc1: 1,
        proc2: 0.5,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 1,
        totalCount: 1,
        msg: `phase=${this.remotePhase}`,
      },
    };
  }

  async pollRemoteBackup(): Promise<RemoteBackupStatus> {
    return {
      phase: this.remotePhase,
      proc: 0.6,
      proc1: 1,
      proc2: 0.6,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 1,
      totalCount: 1,
      msg: `phase=${this.remotePhase}`,
    };
  }

  async abortRemoteBackup(wxid: string): Promise<void> {
    this.abortRemoteCalls.push(wxid);
  }

  async listRemoteSessions(): Promise<RemoteSessionDescriptor[]> {
    return this.remoteSessions;
  }

  async *streamSessionMessages(
    _wxid: string,
    sessWxid: string
  ): AsyncGenerator<StreamMessagesChunk> {
    const list = this.messagesBySess.get(sessWxid) ?? [];
    yield { messages: list, done: true };
  }

  async startRemoteRestore() {
    return {
      phase: "completed" as const,
      proc: 1,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: "done",
    };
  }

  async pollRemoteRestore() {
    return {
      phase: "completed" as const,
      proc: 1,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 0,
      totalCount: 0,
      msg: "done",
    };
  }
}

async function waitUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pillar 1: SelfUpdateManager & /api/app/update/apply protection", () => {
  it("blocks SelfUpdateManager.startUpdate when canStartUpdate returns allowed=false and proceeds when allowed=true", async () => {
    const tmpDir = makeTempDir("amicite-update-guard-");
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      let allowUpdate = false;
      const manager = new SelfUpdateManager("1.1.13", tmpDir, () => null, {
        dockerSockPath: path.join(tmpDir, "missing.sock"),
        watchtowerUrl: `http://127.0.0.1:${port}`,
        inspectSelf: async () => null,
        canStartUpdate: () =>
          allowUpdate
            ? { allowed: true }
            : { allowed: false, reason: "协议端正在解密整理已上传的聊天记录" },
      });

      const blocked = await manager.startUpdate();
      assert.equal(blocked.started, false);
      assert.equal(blocked.blocked, true);
      assert.match(blocked.reason ?? "", /解密整理/);
      assert.equal(manager.getStatus().phase, "idle");

      allowUpdate = true;
      const allowed = await manager.startUpdate();
      assert.equal(allowed.started, true);
      assert.equal(allowed.blocked, undefined);
      await waitUntil(() => manager.getStatus().phase === "done");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("returns HTTP 409 blocked=true on /api/app/update/apply during parsing/transferring/syncing and succeeds when idle", async (t) => {
    // 每次切换协议阶段时跨过强制刷新合并窗口，保留原有的阶段保护断言。
    const now = Date.now;
    let offset = 0;
    t.mock.method(Date, "now", () => now() + offset);
    const root = makeTempDir("amicite-update-route-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const driver = new HardeningMockDriver();
    const wxid = "wxid_update_guard";
    store.upsertAccountProfile({ wxid, nickname: "Guard", status: 1 });

    const app = await buildServer(cfg, store, {
      enableAccessLog: false,
      transportDriver: driver,
      remoteWatcherIntervalMs: 0,
    });
    const prevWatchtowerUrl = process.env.WATCHTOWER_URL;
    const mockWatchtower = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => mockWatchtower.listen(0, "127.0.0.1", resolve));
    const wtAddr = mockWatchtower.address();
    const wtPort = typeof wtAddr === "object" && wtAddr ? wtAddr.port : 0;
    process.env.WATCHTOWER_URL = `http://127.0.0.1:${wtPort}`;

    try {
      const makeRemote = (phase: RemoteBackupPhase): RemoteAccountDescriptor[] => [
        {
          wxid,
          nickname: "Guard",
          status: 1,
          backup: {
            phase,
            proc: 0.4,
            proc1: 0.4,
            proc2: 0,
            proc3: 0,
            speedBps: 0,
            etaMs: 0,
            transferredCount: 1,
            totalCount: 2,
            msg: phase,
          },
        },
      ];

      // 1) transferring
      driver.remotePhase = "transferring";
      driver.remoteAccounts = makeRemote("transferring");
      await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      let res = await app.inject({ method: "POST", url: "/api/app/update/apply" });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, API_CODE.BAD_PARAMS);
      assert.equal(res.json().blocked, true);

      // 2) parsing
      driver.remotePhase = "parsing";
      driver.remoteAccounts = makeRemote("parsing");
      offset += 5100;
      await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      res = await app.inject({ method: "POST", url: "/api/app/update/apply" });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, API_CODE.BAD_PARAMS);
      assert.equal(res.json().blocked, true);
      assert.match(String(res.json().msg), /解密整理/);

      // 3) syncing (active local ingest job via delayed stream)
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
      driver.remotePhase = "idle";
      driver.remoteAccounts = makeRemote("idle");
      offset += 5100;
      await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      // Cancel any auto-attached job from earlier phases first
      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: wxid, action: "cancel", abortRemote: true },
      });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` });
        return st.json().status !== 1;
      });

      driver.remoteSessions = [
        { wxid: "peer_sync", nickname: "Peer", isgroup: false, contact_type: 1, remote_total: 1 },
      ];
      driver.streamSessionMessages = async function* () {
        await streamGate;
        yield {
          messages: [
            {
              id: "1000000000001",
              msg_type: 1,
              create_time: 1700000001,
              speak: "peer_sync",
              content: "syncing msg",
            },
          ],
          done: true,
        };
      };
      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: wxid, syncExistingOnly: true },
      });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` });
        return st.json().stage === "syncing";
      });

      res = await app.inject({ method: "POST", url: "/api/app/update/apply" });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().blocked, true);
      assert.match(String(res.json().msg), /合并入库|索引/);

      // Finish syncing and become idle
      releaseStream();
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` });
        return st.json().status === 2;
      });

      // Idle update apply is NOT blocked by 409
      const idleRes = await app.inject({ method: "POST", url: "/api/app/update/apply" });
      assert.notEqual(idleRes.statusCode, 409);
      assert.equal(idleRes.json().blocked ?? false, false);
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: "/api/app/update/status" });
        const phase = st.json().phase;
        return phase === "done" || phase === "error" || phase === "idle";
      });
    } finally {
      if (prevWatchtowerUrl === undefined) {
        delete process.env.WATCHTOWER_URL;
      } else {
        process.env.WATCHTOWER_URL = prevWatchtowerUrl;
      }
      await new Promise<void>((resolve) => mockWatchtower.close(() => resolve()));
      await app.close();
      store.close();
    }
  });
});

describe("Pillar 2: DirectProtocolDriver 1104 protocol reset guard", () => {
  it("skips 1104 protocol reset when guard returns false or /api/wx/list reports parsing/finalizing", async () => {
    let resetCalls = 0;
    let remoteBackupStatus = 0;
    let loginCalls = 0;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/api/wx/login") {
        loginCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            resetCalls > 0
              ? { code: 1, session_id: "sess_after_reset", status: 3, qr: "QR_DATA" }
              : { code: 1104, msg: "rate limited" }
          )
        );
        return;
      }
      if (url.pathname === "/api/wx/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: 1,
            users: [{ wxid: "wxid_busy", status: 1, backup_status: remoteBackupStatus }],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      let guardAllowed = false;
      const driver = new DirectProtocolDriver(`http://127.0.0.1:${port}`, {
        localFreqSettleMs: 0,
        protocolResetCooldownMs: 0,
        canResetProtocol: () => guardAllowed,
        resetProtocolProcess: async () => {
          resetCalls += 1;
          return true;
        },
      });

      // Case 1: guard returns false -> skip reset
      await assert.rejects(() => driver.startQrLogin(undefined, "FNOS"));
      assert.equal(resetCalls, 0);
      assert.ok(loginCalls >= 1);

      // Case 2: guard returns true, but /api/wx/list reports parsing (12) -> skip reset
      guardAllowed = true;
      remoteBackupStatus = 12;
      await assert.rejects(() => driver.startQrLogin(undefined, "FNOS"));
      assert.equal(resetCalls, 0);

      // Case 3: guard returns true, /api/wx/list reports finalizing (25) -> skip reset
      remoteBackupStatus = 25;
      await assert.rejects(() => driver.startQrLogin(undefined, "FNOS"));
      assert.equal(resetCalls, 0);

      // Case 4: guard returns true and /api/wx/list reports idle (0) -> performs reset and succeeds
      remoteBackupStatus = 0;
      const qr = await driver.startQrLogin(undefined, "FNOS");
      assert.equal(resetCalls, 1);
      assert.equal(qr.state, "qr_ready");
      assert.equal(qr.qrData, "QR_DATA");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Pillar 3: Stage-aware cancel & logout protection", () => {
  it("preserves remote parsing on normal cancelBackup, aborts only on abortRemote=true, and guards /api/wx/logout", async () => {
    const root = makeTempDir("amicite-stage-cancel-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const driver = new HardeningMockDriver();
    const wxid = "wxid_parsing_guard";
    store.upsertAccountProfile({ wxid, nickname: "ParsingUser", status: 1 });

    driver.remotePhase = "parsing";
    driver.remoteAccounts = [
      {
        wxid,
        nickname: "ParsingUser",
        status: 1,
        backup: {
          phase: "parsing",
          proc: 0.65,
          proc1: 1,
          proc2: 0.65,
          proc3: 0,
          speedBps: 0,
          etaMs: 0,
          transferredCount: 3,
          totalCount: 5,
          msg: "正在解析",
        },
      },
    ];

    const app = await buildServer(cfg, store, {
      enableAccessLog: false,
      transportDriver: driver,
      remoteWatcherIntervalMs: 0,
    });

    try {
      // Seed observed remote parsing phase & attach active backup job
      await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxid}` });
        return st.json().remote_phase === "parsing";
      });

      // 1) Normal cancel during parsing MUST NOT call abortRemoteBackup
      const softCancelRes = await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: wxid, action: "cancel" },
      });
      assert.equal(softCancelRes.statusCode, 200);
      assert.equal(driver.abortRemoteCalls.length, 0);
      assert.match(String(softCancelRes.json().msg), /协议端仍在后台继续解密整理/);

      // 2) Logout during parsing without force returns 409 blocked=true
      const logoutBlocked = await app.inject({
        method: "POST",
        url: "/api/wx/logout",
        payload: { w: wxid },
      });
      assert.equal(logoutBlocked.statusCode, 409);
      assert.equal(logoutBlocked.json().blocked, true);
      assert.equal(driver.logoutCalls.length, 0);
      assert.equal(driver.abortRemoteCalls.length, 0);

      // 3) Explicit abortRemote: true DOES call abortRemoteBackup
      const forceCancelRes = await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: wxid, action: "cancel", abortRemote: true },
      });
      assert.equal(forceCancelRes.statusCode, 200);
      assert.deepEqual(driver.abortRemoteCalls, [wxid]);

      // 4) On a second account in finalizing, /api/wx/logout without force returns 409 and with force: true succeeds & aborts remote
      const wxidFinal = "wxid_finalizing_guard";
      store.upsertAccountProfile({ wxid: wxidFinal, nickname: "FinalUser", status: 1 });
      driver.remotePhase = "finalizing";
      driver.remoteAccounts = [
        {
          wxid: wxidFinal,
          nickname: "FinalUser",
          status: 1,
          backup: {
            phase: "finalizing",
            proc: 0.9,
            proc1: 1,
            proc2: 0.9,
            proc3: 0,
            speedBps: 0,
            etaMs: 0,
            transferredCount: 5,
            totalCount: 5,
            msg: "正在生成 .xb",
          },
        },
      ];
      await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      await waitUntil(async () => {
        const st = await app.inject({ method: "GET", url: `/api/wx/backup?w=${wxidFinal}` });
        return st.json().remote_phase === "finalizing";
      });

      const finalLogoutBlocked = await app.inject({
        method: "POST",
        url: "/api/wx/logout",
        payload: { w: wxidFinal },
      });
      assert.equal(finalLogoutBlocked.statusCode, 409);
      assert.equal(finalLogoutBlocked.json().blocked, true);

      const forceLogout = await app.inject({
        method: "POST",
        url: "/api/wx/logout",
        payload: { w: wxidFinal, force: true },
      });
      assert.equal(forceLogout.statusCode, 200);
      assert.ok(driver.abortRemoteCalls.includes(wxidFinal));
      assert.deepEqual(driver.logoutCalls, [wxidFinal]);
    } finally {
      await app.close();
      store.close();
    }
  });
});

describe("Pillar 4: Conservative orphan cleanup protection", () => {
  it("does NOT shrink orphan age on low disk and enforces startupDelay + 2 consecutive idle observations + isAccountSafeToClean", async () => {
    const root = makeTempDir("amicite-conservative-cleanup-");
    const mediaRoot = path.join(root, "protocol-shares");
    const accSafeDir = path.join(mediaRoot, "data", "WeChatFiles", "wxid_ingested_ok");
    const accUnSafeDir = path.join(mediaRoot, "data", "WeChatFiles", "wxid_uningested_xb");
    const orphanSafeSub = path.join(accSafeDir, "MigrationFiles", "android_old_ok");
    const orphanUnsafeSub = path.join(accUnSafeDir, "MigrationFiles", "android_old_unsafe");

    fs.mkdirSync(orphanSafeSub, { recursive: true });
    fs.mkdirSync(orphanUnsafeSub, { recursive: true });

    const tenMinOldMs = Date.now() - 10 * 60_000;
    const eightHoursOldMs = Date.now() - 8 * 3600_000;

    // 10-min-old file under accSafeDir: must NOT be deleted even under low disk
    const recentBak = path.join(accSafeDir, "MigrationFiles", "android_10m", "BAK_0_TEXT");
    fs.mkdirSync(path.dirname(recentBak), { recursive: true });
    fs.writeFileSync(recentBak, "10-min-old");
    fs.utimesSync(recentBak, tenMinOldMs / 1000, tenMinOldMs / 1000);
    fs.utimesSync(path.dirname(recentBak), tenMinOldMs / 1000, tenMinOldMs / 1000);

    // 8h-old orphan in accSafeDir (has ingested DB)
    const oldSafeBak = path.join(orphanSafeSub, "BAK_0_MEDIA");
    fs.writeFileSync(oldSafeBak, "old-safe-orphan");
    fs.utimesSync(oldSafeBak, eightHoursOldMs / 1000, eightHoursOldMs / 1000);
    fs.utimesSync(orphanSafeSub, eightHoursOldMs / 1000, eightHoursOldMs / 1000);

    // 8h-old .xb + orphan in accUnSafeDir (NO ingested DB -> must be protected!)
    const unsafeXb = path.join(accUnSafeDir, "wxid_uningested_xb.xb");
    const oldUnsafeBak = path.join(orphanUnsafeSub, "BAK_0_MEDIA");
    fs.writeFileSync(unsafeXb, "uningested-xb");
    fs.writeFileSync(oldUnsafeBak, "old-unsafe-orphan");
    for (const p of [unsafeXb, oldUnsafeBak, orphanUnsafeSub]) {
      fs.utimesSync(p, eightHoursOldMs / 1000, eightHoursOldMs / 1000);
    }

    // Verify cleanupOrphanedEncryptedChunks directly with mocked low disk statfs: 10-min-old file is NOT deleted
    const origStatfs = fs.promises.statfs;
    fs.promises.statfs = (async () => ({
      type: 0,
      bsize: 4096,
      blocks: 10000,
      bfree: 100,
      bavail: 100,
      files: 100,
      ffree: 100,
    })) as unknown as typeof fs.promises.statfs;
    try {
      const directRes = await cleanupOrphanedEncryptedChunks(mediaRoot, {
        isAccountSafeToClean: (name) => name === "wxid_ingested_ok",
      });
      assert.equal(fs.existsSync(recentBak), true);
      assert.equal(fs.existsSync(oldUnsafeBak), true);
      assert.equal(fs.existsSync(oldSafeBak), false);
      assert.equal(directRes.deletedFiles, 1);
    } finally {
      fs.promises.statfs = origStatfs;
    }

    // Recreate oldSafeBak and verify BackupCoordinator startupCleanupDelayMs + 2 consecutive idle observations + isAccountSafeToClean
    fs.mkdirSync(orphanSafeSub, { recursive: true });
    fs.writeFileSync(oldSafeBak, "old-safe-orphan-2");
    fs.utimesSync(oldSafeBak, eightHoursOldMs / 1000, eightHoursOldMs / 1000);
    fs.utimesSync(orphanSafeSub, eightHoursOldMs / 1000, eightHoursOldMs / 1000);
    const safeXb = path.join(accSafeDir, "wxid_ingested_ok.xb");
    fs.writeFileSync(safeXb, "ingested-xb");
    fs.utimesSync(safeXb, eightHoursOldMs / 1000, eightHoursOldMs / 1000);

    const cfg = makeConfig(root, { localMediaDir: mediaRoot });
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_ingested_ok", nickname: "Safe", status: 1 });
    store.openAccountDb("wxid_ingested_ok").upsertMessagesBatch("wxid_ingested_ok", "peer_1", [
      {
        id: "m_ok_1",
        msg_type: 1,
        create_time: 1700000000,
        speak: "peer_1",
        content: "ingested",
      },
    ]);

    const events = new AppEventBus();
    const driver = new HardeningMockDriver();
    const sessions = new AccountSessionManager(store, driver, events);
    const idlePayload: RemoteAccountDescriptor[] = [
      {
        wxid: "wxid_ingested_ok",
        nickname: "Safe",
        status: 1,
        backup: {
          phase: "idle",
          proc: 0,
          proc1: 0,
          proc2: 0,
          proc3: 0,
          speedBps: 0,
          etaMs: 0,
          transferredCount: 0,
          totalCount: 0,
          msg: "idle",
        },
      },
    ];
    const activePayload: RemoteAccountDescriptor[] = [
      {
        wxid: "wxid_ingested_ok",
        nickname: "Safe",
        status: 1,
        backup: {
          phase: "waiting",
          proc: 0,
          proc1: 0,
          proc2: 0,
          proc3: 0,
          speedBps: 0,
          etaMs: 0,
          transferredCount: 0,
          totalCount: 0,
          msg: "waiting",
        },
      },
    ];

    try {
      // A) startupCleanupDelayMs=5000 blocks cleanup even after 2 idle observations
      const delayedCoord = new BackupCoordinator(store, driver, sessions, events, mediaRoot, {
        startupCleanupDelayMs: 5000,
      });
      delayedCoord.observeRemoteAccounts(idlePayload);
      delayedCoord.observeRemoteAccounts(idlePayload);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(fs.existsSync(oldSafeBak), true);

      // B) startupCleanupDelayMs=0: 1st idle -> no cleanup; active observation resets counter;
      //    next 1st idle -> no cleanup; 2nd consecutive idle -> cleans oldSafeBak while keeping oldUnsafeBak!
      const immediateCoord = new BackupCoordinator(store, driver, sessions, events, mediaRoot, {
        startupCleanupDelayMs: 0,
      });
      immediateCoord.observeRemoteAccounts(idlePayload);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(fs.existsSync(oldSafeBak), true);

      // Reset consecutive counter with an active observation
      immediateCoord.observeRemoteAccounts(activePayload);
      immediateCoord.cancelBackup("wxid_ingested_ok", { abortRemote: true });
      await waitUntil(() => !immediateCoord.getActiveBackupProtectionState().busy);

      // First idle after reset -> still skipped
      immediateCoord.observeRemoteAccounts(idlePayload);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(fs.existsSync(oldSafeBak), true);

      // Second consecutive idle -> cleans oldSafeBak, preserves recentBak & oldUnsafeBak
      immediateCoord.observeRemoteAccounts(idlePayload);
      await waitUntil(() => !fs.existsSync(oldSafeBak));
      assert.equal(fs.existsSync(recentBak), true);
      assert.equal(fs.existsSync(oldUnsafeBak), true);
    } finally {
      store.close();
    }
  });
});

describe("Pillar 5A: Checkpointed .xb fast sync", () => {
  it("writes xb_fast_cursor_rowid on mid-sync abort and resumes from cursor on next run with 0 duplicates", async () => {
    const root = makeTempDir("amicite-xb-checkpoint-");
    const mediaRoot = path.join(root, "shares");
    const wxid = "wxid_xb_ckpt";
    const xbPath = path.join(mediaRoot, "data", "WeChatFiles", wxid, `${wxid}.xb`);

    // 7500 rows -> Chunk 1 = 5000 rows, Chunk 2 = 2500 rows
    const rows = Array.from({ length: 7500 }, (_, i) => ({
      id: i + 1,
      session: i % 2 === 0 ? "peer_even" : "peer_odd",
      speak: i % 2 === 0 ? "peer_even" : wxid,
      msg_type: 1,
      contentHex: encodeWxBackupHex(`checkpoint-msg-${i + 1}`),
      create_time: (1700000000 + i) * 1000,
      new_msgid: 9000000000000n + BigInt(i + 1),
    }));
    createMinimalXbDb(xbPath, wxid, rows);

    const cfg = makeConfig(root, { localMediaDir: mediaRoot });
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid, nickname: "Ckpt", status: 1 });
    const accountDb = store.openAccountDb(wxid);

    try {
      const controller1 = new AbortController();
      await assert.rejects(
        () =>
          trySyncFromSharedXb({
            store,
            accountDb,
            localMediaDir: mediaRoot,
            wxid,
            mode: "incremental",
            filterSet: null,
            signal: controller1.signal,
            onProgress: (info) => {
              if (info.processedMessages >= 5000) {
                controller1.abort();
              }
            },
          }),
        (err: unknown) => err instanceof DOMException && err.name === "AbortError"
      );

      assert.equal(accountDb.getMetaString("xb_fast_in_progress"), "1");
      assert.equal(accountDb.getMetaString("xb_fast_cursor_rowid"), "5000");
      assert.ok(accountDb.getMetaString("xb_fast_cursor_fp").length > 0);
      assert.equal(accountDb.getSummary().messages_count, 5000);
      assert.ok(accountDb.getAllSyncWatermarks().size > 0);

      // Resume from checkpoint
      const controller2 = new AbortController();
      const res2 = await trySyncFromSharedXb({
        store,
        accountDb,
        localMediaDir: mediaRoot,
        wxid,
        mode: "incremental",
        filterSet: null,
        signal: controller2.signal,
      });

      assert.equal(res2.matched, true);
      assert.equal(res2.processedMessages, 2500);
      assert.equal(res2.addedMessages, 2500);
      assert.equal(accountDb.getSummary().messages_count, 7500);
      assert.equal(accountDb.getMetaString("xb_fast_in_progress"), "0");
      assert.equal(accountDb.getMetaString("xb_fast_cursor_rowid"), "");
      assert.equal(accountDb.getMetaString("xb_fast_max_rowid"), "7500");
    } finally {
      store.close();
    }
  });
});

describe("Pillar 5B: Unified deterministic message IDs & bidirectional dedupe", () => {
  it("computes stable h_... IDs for new_msgid=0 across .xb rebuilds and dedupes short integer vs canonical IDs bidirectionally", async () => {
    const rowA = parseWxBackupChatRow(
      {
        id: 1,
        session: "peer_hash",
        speak: "peer_hash",
        msg_type: 1,
        content: encodeWxBackupHex("hello deterministic"),
        xml: "",
        create_time: 1750000000000,
        new_msgid: 0,
      },
      "wxid_me",
      new Map(),
      new Map()
    );
    const rowB = parseWxBackupChatRow(
      {
        id: 9999,
        session: "peer_hash",
        speak: "peer_hash",
        msg_type: 1,
        content: encodeWxBackupHex("hello deterministic"),
        xml: "",
        create_time: 1750000000000,
        new_msgid: 0,
      },
      "wxid_me",
      new Map(),
      new Map()
    );
    assert.ok(rowA && rowB);
    assert.equal(rowA.id, rowB.id);
    assert.match(rowA.id, /^h_[0-9a-f]{20}$/);

    // Protocol normalizer fallback matches same deterministic ID & preserves new_msg_ids
    const protoMeta = extractRawMsgMeta(
      {
        new_msgid: 0,
        id: 0,
        speak: "peer_hash",
        msg_type: 1,
        content: "hello deterministic",
        create_time: 1750000000,
      },
      { sessWxid: "peer_hash" }
    );
    assert.equal(
      protoMeta.id,
      computeDeterministicFallbackMsgId({
        sessWxid: "peer_hash",
        speak: "peer_hash",
        createTime: 1750000000,
        msgType: 1,
        content: "hello deterministic",
      })
    );
    const normalized = normalizeProtocolMessage(
      {
        new_msgid: "987654321012345",
        speak: "peer_hash",
        msg_type: 1,
        content: "with 64bit id",
        create_time: 1750000010,
      },
      undefined,
      "wxid_me"
    );
    assert.equal(normalized.id, "987654321012345");
    assert.equal(normalized.new_msg_ids, "987654321012345");

    // Rebuilt .xb import produces 0 duplicates
    const root = makeTempDir("amicite-det-msgid-");
    const cfg = makeConfig(root);
    const shares1 = path.join(root, "shares1");
    const shares2 = path.join(root, "shares2");
    const wxid = "wxid_det_id";

    createMinimalXbDb(path.join(shares1, "data", "WeChatFiles", wxid, `${wxid}.xb`), wxid, [
      {
        id: 1,
        session: "peer_hash",
        speak: "peer_hash",
        msg_type: 1,
        contentHex: encodeWxBackupHex("rebuild stable msg"),
        create_time: 1750001000000,
        new_msgid: 0,
      },
    ]);
    createMinimalXbDb(path.join(shares2, "data", "WeChatFiles", wxid, `${wxid}.xb`), wxid, [
      {
        id: 777,
        session: "peer_hash",
        speak: "peer_hash",
        msg_type: 1,
        contentHex: encodeWxBackupHex("rebuild stable msg"),
        create_time: 1750001000000,
        new_msgid: 0,
      },
    ]);

    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer("", cfg.mediaCacheDir ?? "", 32);
    try {
      const imp1 = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: shares1,
        mediaMode: "reference",
      });
      const imp2 = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: shares2,
        mediaMode: "reference",
      });
      assert.equal(imp1.total_added_messages, 1);
      assert.equal(imp2.total_added_messages, 0);

      // Bidirectional dedupe: existing 64-bit new_msgid NOT duplicated by incoming short HTTP integer id
      const accDb = store.openAccountDb(wxid);
      const added64 = accDb.upsertMessagesBatch(wxid, "peer_hash", [
        {
          id: "888888888888888",
          msg_type: 1,
          create_time: 1750002000,
          speak: "peer_hash",
          content: "existing 64bit message",
        },
      ]);
      assert.equal(added64, 1);

      const addedShort = accDb.upsertMessagesBatch(wxid, "peer_hash", [
        {
          id: "42",
          msg_type: 1,
          create_time: 1750002000,
          speak: "peer_hash",
          content: "existing 64bit message",
        },
      ]);
      assert.equal(addedShort, 0);
      const msgs = accDb.queryMessages("peer_hash", { page: 1, size: 50 }).chats;
      assert.equal(msgs.filter((m) => m.content === "existing 64bit message").length, 1);
    } finally {
      store.close();
    }
  });
});

describe("Pillar 5C: Storage amplification (hardlink, Stage 3 media resume, WAL truncate, immutable .xb)", () => {
  it("creates hardlinks on same fs, falls back to copy on EXDEV, resumes Stage 3 media mirroring, truncates WAL, and reads .xb without temp copy", async () => {
    const root = makeTempDir("amicite-storage-amp-");
    const srcFile = path.join(root, "src.jpg");
    const dstLink = path.join(root, "dst_link.jpg");
    const dstCopy = path.join(root, "dst_copy.jpg");
    fs.writeFileSync(srcFile, "IMAGE_PAYLOAD");

    const mode1 = await linkOrCopyFile(srcFile, dstLink);
    assert.equal(mode1, "hardlink");
    const stSrc = fs.statSync(srcFile);
    const stDst = fs.statSync(dstLink);
    assert.equal(stSrc.ino, stDst.ino);
    assert.equal(stDst.nlink, 2);

    const modeExists = await linkOrCopyFile(srcFile, dstLink);
    assert.equal(modeExists, "exists");

    // Simulate EXDEV fallback to copy
    const origLink = fs.promises.link;
    fs.promises.link = (async () => {
      const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException;
      err.code = "EXDEV";
      throw err;
    }) as typeof fs.promises.link;
    try {
      const modeCopy = await linkOrCopyFile(srcFile, dstCopy);
      assert.equal(modeCopy, "copy");
      assert.equal(fs.readFileSync(dstCopy, "utf8"), "IMAGE_PAYLOAD");
      assert.notEqual(fs.statSync(dstCopy).ino, stSrc.ino);
    } finally {
      fs.promises.link = origLink;
    }

    // AccountDb journal_size_limit + checkpointWal("TRUNCATE") + collectUnmirroredMediaUrls + Stage 3 resume
    const cfg = makeConfig(root, { localMediaDir: path.join(root, "protocol-shares") });
    const wxid = "wxid_storage_amp";
    const customStorageDir = path.join(root, "custom_archive");
    const mediaRel1 = `/${wxid}/BackupFiles/media/pic1.jpg`;
    const mediaRel2 = `/${wxid}/BackupFiles/media/pic2.jpg`;
    const srcMedia1 = path.join(cfg.localMediaDir!, "data", "WeChatFiles", wxid, "BackupFiles", "media", "pic1.jpg");
    const srcMedia2 = path.join(cfg.localMediaDir!, "data", "WeChatFiles", wxid, "BackupFiles", "media", "pic2.jpg");
    fs.mkdirSync(path.dirname(srcMedia1), { recursive: true });
    fs.writeFileSync(srcMedia1, "PIC1");
    fs.writeFileSync(srcMedia2, "PIC2");

    const store = SqliteStore.open(cfg.dataDir);
    try {
      store.upsertAccountProfile({ wxid, nickname: "StorageAmp", status: 1 });
      store.setKV(`user_path:${wxid}`, customStorageDir);
      const db = store.openAccountDb(wxid);

      const jsl = db.db.prepare("PRAGMA journal_size_limit").get() as {
        journal_size_limit?: number;
      };
      assert.equal(jsl.journal_size_limit, 67108864);

      db.upsertMessagesBatch(wxid, "peer_m", [
        {
          id: "9100000000001",
          msg_type: 3,
          create_time: 1750003001,
          speak: "peer_m",
          content: "[图片]",
          media_url: `/WeChatFiles${mediaRel1}`,
        },
        {
          id: "9100000000002",
          msg_type: 3,
          create_time: 1750003002,
          speak: "peer_m",
          content: "[图片]",
          media_url: `/WeChatFiles${mediaRel2}`,
        },
      ]);

      // Verify WAL truncate shrinks -wal file to 0 bytes
      const walPath = `${db.filePath}-wal`;
      assert.ok(fs.existsSync(walPath));
      db.checkpointWal("TRUNCATE");
      assert.equal(fs.statSync(walPath).size, 0);

      // Run Stage 3 via runRemoteSyncPipeline when HTTP sync returns 0 new messages:
      // Stage 3 MUST resume mirroring previously unmirrored media from media_mirror_max_rowid=0
      const driver = new HardeningMockDriver();
      const events = new AppEventBus();
      const sessions = new AccountSessionManager(store, driver, events);
      const activeJobs = new Map<string, ActiveJobEntry>();
      const controller = new AbortController();
      const state: BackupProgressState = {
        wxid,
        status: 1,
        stage: "fetching",
        proc: 0,
        stage_fetch_proc: 0,
        stage_sync_proc: 0,
        stage_index_proc: 0,
        msg: "running",
        session_count: 0,
        sessions_done: 0,
        message_count: 0,
        added_messages: 0,
        size_bytes: 0,
        speed_bps: 0,
        eta_ms: 0,
        updated_at: Math.floor(Date.now() / 1000),
      };
      const jobEntry: ActiveJobEntry = { controller, state };
      activeJobs.set(wxid, jobEntry);

      await runRemoteSyncPipeline(
        {
          store,
          driver,
          sessions,
          events,
          localMediaDir: cfg.localMediaDir!,
          waitingPhoneTimeoutMs: 1000,
          pollIntervalMs: 20,
          manualCancelCooldownUntil: new Map(),
          activeJobs,
          emitProgress: () => undefined,
          cleanupProtocolEncryptedTempAsync: async () => undefined,
        },
        { wxid, mode: "incremental", syncExistingOnly: true },
        "incremental",
        controller,
        state,
        jobEntry
      );

      assert.equal(state.status, 2);
      assert.equal(db.getMetaNumber("media_mirror_max_rowid"), db.getMaxMessageRowid());
      const mirrored1 = path.join(customStorageDir, "WeChatFiles", wxid, "BackupFiles", "media", "pic1.jpg");
      const mirrored2 = path.join(customStorageDir, "WeChatFiles", wxid, "BackupFiles", "media", "pic2.jpg");
      assert.equal(fs.existsSync(mirrored1), true);
      assert.equal(fs.existsSync(mirrored2), true);
      assert.equal(fs.statSync(mirrored1).ino, fs.statSync(srcMedia1).ino);
    } finally {
      store.close();
    }

    // Verify openWxBackupDbReadOnly opens cleanly without creating amicite-xb-* temp dirs
    const xbFile = path.join(root, "ro_test.xb");
    createMinimalXbDb(xbFile, wxid, [
      {
        id: 1,
        session: "peer_ro",
        speak: "peer_ro",
        msg_type: 1,
        contentHex: encodeWxBackupHex("ro-msg"),
        create_time: 1750004000000,
      },
    ]);
    const beforeTmpCount = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith("amicite-xb-")).length;
    const opened = openWxBackupDbReadOnly(xbFile);
    try {
      const cnt = (opened.db.prepare("SELECT COUNT(*) AS c FROM wx_chat").get() as { c: number | bigint }).c;
      assert.equal(Number(cnt), 1);
      const afterTmpCount = fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith("amicite-xb-")).length;
      assert.equal(afterTmpCount, beforeTmpCount);
    } finally {
      opened.close();
    }
  });
});
