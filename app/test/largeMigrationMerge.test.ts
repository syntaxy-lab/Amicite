import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/config.js";
import { API_CODE, type AccountConnState } from "../src/constants.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import type { StoredMessage } from "../src/db/types.js";
import { AppEventBus } from "../src/events/eventBus.js";
import { AccountSessionManager } from "../src/session/accountSessionManager.js";
import { BackupCoordinator, type BackupProgressState } from "../src/sync/backupCoordinator.js";
import { applyRemoteTransferStatus } from "../src/sync/backupSyncRunner.js";
import { mapProtocolBackupPhase } from "../src/transport/protocolNormalizers.js";
import {
  abortProtocolRemoteBackup,
  listProtocolRemoteSessions,
  pollProtocolRemoteBackup,
  prepareProtocolRemoteBackup,
  streamProtocolSessionMessages,
} from "../src/transport/protocolStreamAndBackup.js";
import {
  BridgeClientError,
  ProtocolNotLoggedInError,
  type ResilientHttpClient,
} from "../src/transport/resilientHttpClient.js";
import type {
  QrLoginPollResult,
  QrLoginStartResult,
  RemoteAccountDescriptor,
  RemoteBackupPrepareResult,
  RemoteBackupStatus,
  RemoteSessionDescriptor,
  RestoreBatchResult,
  RestoreSessionPayload,
  StreamMessagesChunk,
  SyncMessageCursor,
  WeChatTransportDriver,
} from "../src/transport/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(root: string, localMediaDir?: string): AppConfig {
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
    localMediaDir,
    version: "1.1.9",
    mediaCacheDir: path.join(dataDir, "media_cache"),
    mediaCacheMaxMb: 32,
  };
}

function encodeWxBackupXorHex(plain: string): string {
  const buf = Buffer.from(plain, "utf8");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ 0x61;
  }
  return buf.toString("hex");
}

function createXbDatabase(
  xbPath: string,
  opts: {
    wxid: string;
    alias: string;
    nickname: string;
    migrationSizeBytes: number;
    friends: Array<{ id: string; nickname: string; remark?: string }>;
    rows: Array<{
      id: number;
      session: string;
      speak: string;
      msgType: number;
      content: string;
      createTime: number;
      newMsgId: number;
    }>;
  }
): void {
  fs.mkdirSync(path.dirname(xbPath), { recursive: true });
  if (fs.existsSync(xbPath)) {
    fs.unlinkSync(xbPath);
  }
  const db = new DatabaseSync(xbPath);
  try {
    db.exec(`
      CREATE TABLE wx_config (wxid TEXT);
      CREATE TABLE wx_friend (
        friend_id TEXT, nickname TEXT, small_head TEXT, remark TEXT,
        contact_type INTEGER, alias TEXT, country TEXT, provice TEXT,
        city TEXT, sex INTEGER, status INTEGER
      );
      CREATE TABLE map (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE wx_chat (
        id INTEGER PRIMARY KEY,
        session TEXT,
        speak TEXT,
        msg_type INTEGER,
        content TEXT,
        xml TEXT,
        type INTEGER,
        status INTEGER,
        create_time INTEGER,
        msg_source TEXT,
        push_content TEXT,
        new_msgid INTEGER,
        msg_seq INTEGER,
        mutable_media_id_list TEXT,
        ex TEXT
      );
    `);
    db.prepare("INSERT INTO wx_config (wxid) VALUES (?)").run(opts.wxid);
    const insFriend = db.prepare(`
      INSERT INTO wx_friend (friend_id, nickname, small_head, remark, contact_type, alias, country, provice, city, sex, status)
      VALUES (?, ?, '', ?, 1, ?, '', '', '', 0, 1)
    `);
    insFriend.run(opts.wxid, opts.nickname, "", opts.alias);
    for (const f of opts.friends) {
      insFriend.run(f.id, f.nickname, f.remark ?? "", "");
    }
    db.prepare("INSERT INTO map (key, value) VALUES ('backup_info:migration', ?)").run(
      JSON.stringify({ size: opts.migrationSizeBytes })
    );
    const insChat = db.prepare(`
      INSERT INTO wx_chat (
        id, session, speak, msg_type, content, xml, type, status, create_time,
        msg_source, push_content, new_msgid, msg_seq, mutable_media_id_list, ex
      ) VALUES (?, ?, ?, ?, ?, '', 0, 2, ?, '', '', ?, 0, '', '')
    `);
    for (const r of opts.rows) {
      insChat.run(
        r.id,
        r.session,
        r.speak,
        r.msgType,
        encodeWxBackupXorHex(r.content),
        r.createTime,
        r.newMsgId
      );
    }
  } finally {
    db.close();
  }
}

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for async condition");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("123GB large migration data protection, lossless merge & O(Δ) ingestion", () => {
  it("never deletes active/recent MigrationFiles chunks on /api/app/bootstrap or /api/wx/list refresh when protocol list is slow or empty", async () => {
    const root = makeTempDir("amicite-123gb-protect-");
    const mediaRoot = path.join(root, "protocol-shares");
    const migDir = path.join(
      mediaRoot,
      "data",
      "WeChatFiles",
      "wxid_test_legacy_001",
      "MigrationFiles",
      "iphone_123gb"
    );
    fs.mkdirSync(migDir, { recursive: true });
    const liveBackupDb = path.join(migDir, "Backup.db");
    const liveBakChunk = path.join(migDir, "BAK_0_MEDIA");
    fs.writeFileSync(liveBackupDb, "live-encrypted-index");
    fs.writeFileSync(liveBakChunk, "live-123gb-payload");
    // Backdate files by 10 hours so ONLY the bootstrap/empty-list race guard protects them first!
    const oldSec = Math.floor((Date.now() - 10 * 3600 * 1000) / 1000);
    for (const p of [liveBackupDb, liveBakChunk, migDir]) {
      fs.utimesSync(p, oldSec, oldSec);
    }

    const cfg = makeConfig(root, mediaRoot);
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({
      wxid: "wxid_test_legacy_001",
      nickname: "Test User",
      alias: "test_alias_01",
      status: 1,
    });

    // Simulate protocol container busy parsing 123 GB: listRemoteAccounts initially fails/times out,
    // then responds with intermediate parsing status 15 (previously unmapped -> idle!).
    let listAttempt = 0;
    const driver: WeChatTransportDriver = {
      driverName: "mock-heavy-protocol",
      isConfigured: () => true,
      isAvailable: async () => true,
      startQrLogin: async (): Promise<QrLoginStartResult> => {
        throw new Error("unused");
      },
      pollQrLogin: async (): Promise<QrLoginPollResult> => {
        throw new Error("unused");
      },
      listRemoteAccounts: async (): Promise<RemoteAccountDescriptor[]> => {
        listAttempt += 1;
        if (listAttempt <= 2) {
          throw new Error("Protocol busy decrypting 123GB");
        }
        return [
          {
            wxid: "wxid_test_legacy_001",
            nickname: "Test User",
            alias: "test_alias_01",
            head: "",
            status: 1,
            backup: {
              phase: mapProtocolBackupPhase(15), // intermediate code 15 -> must map to "parsing", NOT "idle"!
              proc: 0,
              proc1: 1,
              proc2: 0.25,
              proc3: 0,
              speedBps: 0,
              etaMs: 0,
              transferredCount: 250,
              totalCount: 1000,
              msg: "解析迁移数据",
            },
          },
        ];
      },
      getAccountConnection: async (): Promise<{ state: AccountConnState }> => ({
        state: "online",
      }),
      logout: async () => {},
      prepareRemoteBackup: async (): Promise<RemoteBackupPrepareResult> => ({
        triggerMode: "phone_push",
        status: {
          phase: "parsing",
          proc: 0,
          proc1: 1,
          proc2: 0.25,
          proc3: 0,
          speedBps: 0,
          etaMs: 0,
          transferredCount: 250,
          totalCount: 1000,
          msg: "解析迁移数据",
        },
      }),
      pollRemoteBackup: async (): Promise<RemoteBackupStatus> => ({
        phase: "parsing",
        proc: 0,
        proc1: 1,
        proc2: 0.3,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 300,
        totalCount: 1000,
        msg: "解析迁移数据",
      }),
      listRemoteSessions: async () => [],
      async *streamSessionMessages(): AsyncGenerator<StreamMessagesChunk> {},
      pushRestoreBatch: async (): Promise<RestoreBatchResult> => ({
        accepted: 0,
        bytesSent: 0,
      }),
    };

    const app = await buildServer(cfg, store, {
      enableAccessLog: false,
      transportDriver: driver,
      remoteWatcherIntervalMs: 0,
    });

    try {
      // Refresh #1: bootstrap with existing local user triggers SWR background sync (returns [] immediately)
      const boot = await app.inject({ method: "GET", url: "/api/app/bootstrap" });
      assert.equal(boot.json().code, API_CODE.OK);
      // Refresh #2: explicit refresh while protocol times out
      const listRes = await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      assert.equal(listRes.json().code, API_CODE.OK);
      await new Promise((r) => setTimeout(r, 80));

      // Neither Backup.db nor BAK_0_MEDIA may be deleted!
      assert.equal(fs.existsSync(liveBackupDb), true);
      assert.equal(fs.existsSync(liveBakChunk), true);

      // Refresh #3: protocol responds with intermediate status=15 -> mapped to "parsing", still protected!
      await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(fs.existsSync(liveBackupDb), true);
      assert.equal(fs.existsSync(liveBakChunk), true);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("merges rebuilt/replaced .xb directly from /protocol-shares without losing any existing archived sessions or messages", async () => {
    const root = makeTempDir("amicite-xb-fast-merge-");
    const mediaRoot = path.join(root, "protocol-shares");
    const cfg = makeConfig(root, mediaRoot);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_test_legacy_001";
    store.upsertAccountProfile({
      wxid,
      nickname: "Test User",
      alias: "test_alias_01",
      status: 1,
    });

    // Existing local archive: 2 sessions (peer_old_only + peer_shared) with 96.8 GB recorded size
    const accDb = store.openAccountDb(wxid);
    accDb.upsertSessions([
      { wxid: "peer_old_only", nickname: "Old Archive Friend", contact_type: 1, isgroup: false },
      { wxid: "peer_shared", nickname: "Shared Friend", contact_type: 1, isgroup: false },
    ]);
    accDb.upsertMessagesBatch(wxid, "peer_old_only", [
      {
        id: "old_1",
        msg_type: 1,
        create_time: 1700000100,
        speak: "peer_old_only",
        speak_name: "Old Archive Friend",
        content: "旧归档独有会话消息",
      },
    ]);
    accDb.upsertMessagesBatch(wxid, "peer_shared", [
      {
        id: "2002",
        msg_type: 1,
        create_time: 1750000200,
        speak: wxid,
        speak_name: "Test User",
        content: "2026 年已有消息",
      },
      {
        // Simulate legacy pre-fix .xb import that stored short sequential row.id ("7") instead of 64-bit new_msgid
        id: "7",
        msg_type: 1,
        create_time: 1755000250,
        speak: "peer_shared",
        speak_name: "Shared Friend",
        content: "旧版短自增ID导入消息",
      },
    ]);
    accDb.syncWatermarksFromStoredSessions();
    accDb.setMetaNumber("last_size", 96_800_000_000);

    // Upstream amicite-protocol finishes parsing 123 GB migration and writes a fresh .xb
    // containing BOTH older 2021 history (new_msgid=1001) AND newer 2026 message (new_msgid=2003),
    // while omitting peer_old_only!
    const xbPath = path.join(mediaRoot, "data", "WeChatFiles", wxid, `${wxid}.xb`);
    createXbDatabase(xbPath, {
      wxid,
      alias: "test_alias_01",
      nickname: "Test User",
      migrationSizeBytes: 123_000_000_000,
      friends: [
        { id: "peer_shared", nickname: "Shared Friend", remark: "挚友备注" },
        { id: "peer_new_123", nickname: "New Migrated Friend" },
      ],
      rows: [
        {
          id: 1,
          session: "peer_shared",
          speak: "peer_shared",
          msgType: 1,
          content: "2021 年早期历史迁移消息",
          createTime: 1620000100,
          newMsgId: 1001,
        },
        {
          id: 2,
          session: "peer_shared",
          speak: wxid,
          msgType: 1,
          content: "2026 年已有消息",
          createTime: 1750000200,
          newMsgId: 2002,
        },
        {
          id: 99,
          session: "peer_shared",
          speak: "peer_shared",
          msgType: 1,
          content: "旧版短自增ID导入消息",
          createTime: 1755000250,
          newMsgId: 5964770276100099,
        },
        {
          id: 3,
          session: "peer_shared",
          speak: "peer_shared",
          msgType: 1,
          content: "123GB 最新增量消息",
          createTime: 1760000300,
          newMsgId: 2003,
        },
        {
          id: 4,
          session: "peer_new_123",
          speak: "peer_new_123",
          msgType: 1,
          content: "全新会话消息",
          createTime: 1760000400,
          newMsgId: 3001,
        },
      ],
    });

    let sessChatHttpCalls = 0;
    const driver: WeChatTransportDriver = {
      driverName: "mock-protocol-with-shared-xb",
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
      listRemoteSessions: async (): Promise<RemoteSessionDescriptor[]> => [
        {
          wxid: "peer_shared",
          nickname: "Shared Friend",
          contact_type: 1,
          isgroup: false,
          remote_total: 4,
          remote_size_bytes: 512,
          last_time: 1760000300,
          display_content: "123GB 最新增量消息",
        },
        {
          wxid: "peer_new_123",
          nickname: "New Migrated Friend",
          contact_type: 1,
          isgroup: false,
          remote_total: 1,
          remote_size_bytes: 256,
          last_time: 1760000400,
          display_content: "全新会话消息",
        },
      ],
      async *streamSessionMessages(): AsyncGenerator<StreamMessagesChunk> {
        sessChatHttpCalls += 1;
        yield { messages: [], done: true };
      },
      pushRestoreBatch: async (_w, _s: RestoreSessionPayload) => ({ accepted: 0, bytesSent: 0 }),
    };

    const events = new AppEventBus();
    const sessions = new AccountSessionManager(store, driver, events);
    const coordinator = new BackupCoordinator(store, driver, sessions, events, mediaRoot, {
      pollIntervalMs: 20,
    });

    try {
      await coordinator.startBackup({ wxid, syncExistingOnly: true });
      await waitUntil(() => coordinator.getStatus(wxid).status === 2);

      // Zero HTTP /api/msg/sess_chat calls needed because shared .xb fast-path already merged 100%!
      assert.equal(sessChatHttpCalls, 0);

      // Verify lossless cumulative merge:
      // - peer_old_only: 1 message preserved!
      // - peer_shared: 3 messages (2021 historical + 2026 existing deduplicated + 123GB new)!
      // - peer_new_123: 1 message added!
      const summary = accDb.getSummary();
      assert.equal(summary.sessions_count, 3);
      assert.equal(summary.messages_count, 6);
      assert.equal(summary.last_size, 123_000_000_000);

      const sharedMsgs = accDb.queryMessages("peer_shared", { order: "asc" }).chats;
      assert.deepEqual(
        sharedMsgs.map((m) => m.content),
        ["2021 年早期历史迁移消息", "2026 年已有消息", "旧版短自增ID导入消息", "123GB 最新增量消息"]
      );
      assert.equal(sharedMsgs[2]?.id, "5964770276100099");
      assert.equal(accDb.queryMessages("peer_old_only").total, 1);
      assert.equal(accDb.queryMessages("peer_new_123").total, 1);
    } finally {
      store.close();
    }
  });

  it("jumps directly to ascending tail pages in O(Δ) and backfills older history over HTTP when no shared .xb exists", async () => {
    const requestedPages: number[] = [];
    const totalMsgs = 2500;
    const allAsc = Array.from({ length: totalMsgs }, (_, i) => ({
      id: `m_${String(i + 1).padStart(5, "0")}`,
      msg_type: 1,
      create_time: 1700000001 + i,
      speak: "peer_big",
      speak_name: "Big Peer",
      content: `msg_${i + 1}`,
    }));

    const fakeHttp = {
      async requestJson<T>(endpoint: string): Promise<T> {
        const u = new URL(endpoint, "http://127.0.0.1:20365");
        const page = Number(u.searchParams.get("page") || "1");
        const size = Number(u.searchParams.get("size") || "200");
        requestedPages.push(page);
        const start = (page - 1) * size;
        return {
          code: 1,
          total: allAsc.length,
          chats: allAsc.slice(start, start + size),
        } as unknown as T;
      },
    } as unknown as ResilientHttpClient;

    // Already archived first 2,490 messages (up to create_time = 1700002490), pageSize = 500 ->
    // candidatePage = floor((2490 - 500) / 500) + 1 = 4 (starts at index 1500, time 1700001501 <= 1700002490).
    // Skips pages 1, 2, 3 completely and only fetches pages 4, 5, 6!
    const received: StoredMessage[] = [];
    for await (const chunk of streamProtocolSessionMessages(fakeHttp, "wxid_u", "peer_big", {
      afterTime: 1700002490,
      afterMsgId: "m_02490",
      batchSize: 500,
      pageSize: 500,
      knownSyncedCount: 2490,
    })) {
      received.push(...chunk.messages);
    }

    assert.equal(received.length, 10);
    assert.equal(received[0]?.id, "m_02491");
    assert.equal(received[9]?.id, "m_02500");
    assert.equal(requestedPages.includes(1), false);
    assert.equal(requestedPages.includes(2), false);
    assert.equal(requestedPages.includes(3), false);
    assert.equal(requestedPages[0], 4);

    // Also verify HTTP historical backfill merge when remoteTotal > storedCount with older timestamps
    const root = makeTempDir("amicite-http-backfill-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_http_merge";
    store.upsertAccountProfile({ wxid, nickname: "HTTP Merge", status: 1 });
    const db = store.openAccountDb(wxid);
    db.upsertSessions([{ wxid: "peer_h", nickname: "Peer H", contact_type: 1, isgroup: false }]);
    db.upsertMessagesBatch(wxid, "peer_h", [
      { id: "msg_recent", msg_type: 1, create_time: 1750000900, speak: "peer_h", content: "近期消息" },
    ]);
    db.syncWatermarksFromStoredSessions();

    const httpBackfillDriver: WeChatTransportDriver = {
      driverName: "mock-http-backfill",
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
          wxid: "peer_h",
          nickname: "Peer H",
          contact_type: 1,
          isgroup: false,
          remote_total: 3,
          remote_size_bytes: 300,
          last_time: 1750000900, // same newest time, but 2 older historical messages arrived!
          display_content: "近期消息",
        },
      ],
      async *streamSessionMessages(_w, _s, cursor: SyncMessageCursor) {
        const all: StoredMessage[] = [
          { id: "msg_2019", msg_type: 1, create_time: 1560000100, speak: "peer_h", content: "2019历史1" },
          { id: "msg_2020", msg_type: 1, create_time: 1590000100, speak: "peer_h", content: "2020历史2" },
          { id: "msg_recent", msg_type: 1, create_time: 1750000900, speak: "peer_h", content: "近期消息" },
        ];
        yield {
          messages: all.filter((m) => m.create_time > cursor.afterTime),
          remoteTotal: 3,
          done: true,
        };
      },
      pushRestoreBatch: async () => ({ accepted: 0, bytesSent: 0 }),
    };

    const events = new AppEventBus();
    const sessions = new AccountSessionManager(store, httpBackfillDriver, events);
    const coordinator = new BackupCoordinator(store, httpBackfillDriver, sessions, events);
    try {
      await coordinator.startBackup({ wxid, syncExistingOnly: true });
      await waitUntil(() => coordinator.getStatus(wxid).status === 2);
      assert.equal(db.getSummary().messages_count, 3);
      assert.deepEqual(
        db.queryMessages("peer_h", { order: "asc" }).chats.map((m) => m.content),
        ["2019历史1", "2020历史2", "近期消息"]
      );
    } finally {
      store.close();
    }

    // Verify parsing phase progress does NOT freeze at 27% when phone transfer (proc1=1) is done
    const progressState: BackupProgressState = {
      wxid,
      status: 1,
      stage: "fetching",
      proc: 0.05,
      stage_fetch_proc: 0.05,
      stage_sync_proc: 0,
      stage_index_proc: 0,
      msg: "",
      session_count: 0,
      sessions_done: 0,
      message_count: 0,
      added_messages: 0,
      size_bytes: 0,
      speed_bps: 0,
      eta_ms: 0,
      updated_at: 0,
    };
    applyRemoteTransferStatus(
      progressState,
      {
        phase: "parsing",
        proc: 0,
        proc1: 1,
        proc2: 0.15,
        proc3: 0,
        speedBps: 0,
        etaMs: 0,
        transferredCount: 0,
        totalCount: 0,
        msg: "解析迁移数据",
      },
      true
    );
    assert.ok(progressState.proc > 0.5, `Expected parsing proc > 50%, got ${progressState.proc}`);
    assert.match(progressState.msg, /手机传输已完成/);
  });

  it("surfaces protocol 1102 reauth, 1118 port-8015 conflict, and breaks wedged remote backup locks without zombie re-attach", async () => {
    let statusMode: "1118" | "1102" | "wedged" | "idle" = "1118";
    let breakCalls = 0;

    const mockHttp = {
      isConfigured: () => true,
      async requestJson<T>(endpoint: string): Promise<T> {
        const u = new URL(endpoint, "http://127.0.0.1:20365");
        if (u.pathname === "/api/wx/list") {
          return {
            code: 1,
            users: [
              {
                wxid: "wxid_export_fix",
                nickname: "Test User",
                status: 1,
                backup_status: statusMode === "wedged" ? 10 : 0,
                backup_proc: statusMode === "wedged" ? 0.27 : 0,
                backup_msg: statusMode === "wedged" ? "解析迁移数据" : "",
              },
            ],
          } as unknown as T;
        }
        if (u.pathname === "/api/wx/backup_version") {
          return { code: 1, transfer_mode: "v4" } as unknown as T;
        }
        if (u.pathname === "/api/wx/backup_status") {
          if (statusMode === "1102") {
            return { code: 1102, msg: "当前账号未登录" } as unknown as T;
          }
          if (statusMode === "1118" || statusMode === "idle") {
            return { code: 1, backup_status: 0, backup_proc: 0 } as unknown as T;
          }
          return {
            code: 1,
            backup_status: 10,
            backup_proc: 0.27,
            backup_msg: "解析迁移数据",
          } as unknown as T;
        }
        if (u.pathname === "/api/wx/backup") {
          return { code: 1118, msg: "备份失败，端口被占用" } as unknown as T;
        }
        if (u.pathname === "/api/wx/backup_break") {
          breakCalls += 1;
          return { code: 1, msg: "ok" } as unknown as T;
        }
        if (u.pathname === "/api/msg/sess_list") {
          return { code: 1102, msg: "当前账号未登录" } as unknown as T;
        }
        return { code: 1 } as unknown as T;
      },
    } as unknown as ResilientHttpClient;

    await assert.rejects(
      () => prepareProtocolRemoteBackup(mockHttp, "wxid_export_fix"),
      (err: unknown) => err instanceof BridgeClientError && /8015/.test(err.message)
    );
    statusMode = "1102";
    await assert.rejects(
      () => pollProtocolRemoteBackup(mockHttp, "wxid_export_fix"),
      (err: unknown) => err instanceof ProtocolNotLoggedInError
    );
    await assert.rejects(
      () => listProtocolRemoteSessions(mockHttp, "wxid_export_fix"),
      (err: unknown) => err instanceof ProtocolNotLoggedInError
    );

    const root = makeTempDir("amicite-export-wedged-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({ wxid: "wxid_export_fix", nickname: "Test User", status: 1 });

    const driver: WeChatTransportDriver = {
      driverName: "mock-direct-protocol",
      isConfigured: () => true,
      isAvailable: async () => true,
      startQrLogin: async () => {
        throw new Error("unused");
      },
      pollQrLogin: async () => {
        throw new Error("unused");
      },
      listRemoteAccounts: async () => [
        {
          wxid: "wxid_export_fix",
          nickname: "Test User",
          head: "",
          status: 1,
          backup: {
            phase: statusMode === "wedged" ? "parsing" : "idle",
            proc: statusMode === "wedged" ? 0.27 : 0,
            proc1: statusMode === "wedged" ? 1 : 0,
            proc2: statusMode === "wedged" ? 0.27 : 0,
            proc3: 0,
            speedBps: 0,
            etaMs: 0,
            transferredCount: 0,
            totalCount: 0,
            msg: statusMode === "wedged" ? "解析迁移数据" : "",
          },
        },
      ],
      getAccountConnection: async () => ({ state: "online" }),
      logout: async () => {},
      prepareRemoteBackup: (w, s) => prepareProtocolRemoteBackup(mockHttp, w, s),
      pollRemoteBackup: (w, s) => pollProtocolRemoteBackup(mockHttp, w, s),
      abortRemoteBackup: (w) => abortProtocolRemoteBackup(mockHttp, w),
      listRemoteSessions: (w) => listProtocolRemoteSessions(mockHttp, w),
      async *streamSessionMessages(): AsyncGenerator<StreamMessagesChunk> {},
      pushRestoreBatch: async () => ({ accepted: 0, bytesSent: 0 }),
    };

    const app = await buildServer(cfg, store, {
      enableAccessLog: false,
      transportDriver: driver,
      remoteWatcherIntervalMs: 0,
    });

    try {
      statusMode = "1118";
      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: "wxid_export_fix" },
      });
      await waitUntil(async () => {
        const st = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_export_fix" })).json();
        return st.status === 4;
      });
      const st1118 = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_export_fix" })).json();
      assert.match(st1118.msg, /8015/);

      statusMode = "wedged";
      const cancelRes = (
        await app.inject({
          method: "POST",
          url: "/api/wx/backup",
          payload: { w: "wxid_export_fix", action: "cancel" },
        })
      ).json();
      assert.equal(cancelRes.code, API_CODE.OK);
      await waitUntil(() => breakCalls >= 1);
      await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" });
      const stAfterCancel = (
        await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_export_fix" })
      ).json();
      assert.equal(stAfterCancel.status, 3);

      statusMode = "1102";
      await app.inject({
        method: "POST",
        url: "/api/wx/backup",
        payload: { w: "wxid_export_fix" },
      });
      await waitUntil(async () => {
        const st = (await app.inject({ method: "GET", url: "/api/wx/backup?w=wxid_export_fix" })).json();
        return st.status === 4;
      });
      const list1102 = (await app.inject({ method: "GET", url: "/api/wx/list" })).json();
      assert.equal(list1102.users[0]?.conn_state, "reauth_required");

      const prevBreaks = breakCalls;
      const outRes = (
        await app.inject({
          method: "POST",
          url: "/api/wx/logout",
          payload: { w: "wxid_export_fix" },
        })
      ).json();
      assert.equal(outRes.code, API_CODE.OK);
      await waitUntil(() => breakCalls > prevBreaks);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("keeps account logged out across forceRefresh when protocol global.db has stale status=1, logs out all aliased remote IDs, and forces fresh QR on relogin", async () => {
    const root = makeTempDir("amicite-logout-latch-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    store.upsertAccountProfile({
      wxid: "wxid_test_legacy_001",
      nickname: "Test User",
      alias: "test_alias_01",
      status: 1,
    });

    const loggedOutRemotes: string[] = [];
    const loginRequests: Array<{ hint?: string; forceFreshQr?: boolean }> = [];

    const stubbornDriver: WeChatTransportDriver = {
      driverName: "mock-stubborn-protocol",
      isConfigured: () => true,
      isAvailable: async () => true,
      listRemoteAccounts: async () => [
        {
          wxid: "opaque_online_hash",
          nickname: "Test User",
          alias: "test_alias_01",
          head: "",
          status: 1,
        },
        {
          wxid: "opaque_offline_hash",
          nickname: "Test User",
          alias: "test_alias_01",
          head: "",
          status: 0,
        },
      ],
      startQrLogin: async (wxidHint, _deviceName, opts) => {
        loginRequests.push({ hint: wxidHint, forceFreshQr: opts?.forceFreshQr });
        return {
          sessionId: "sess_fresh_qr",
          qrData: "BASE64_FRESH_QR",
          expiresAt: Date.now() + 120_000,
          state: opts?.forceFreshQr ? "qr_ready" : "already_online",
        };
      },
      pollQrLogin: async () => ({
        state: "confirmed",
        account: {
          wxid: "opaque_online_hash",
          nickname: "Test User",
          alias: "test_alias_01",
          head: "",
        },
      }),
      getAccountConnection: async () => ({ state: "online" }),
      logout: async (remoteWxid) => {
        loggedOutRemotes.push(remoteWxid);
      },
      listRemoteSessions: async () => [],
      async *streamSessionMessages(): AsyncGenerator<StreamMessagesChunk> {},
      pushRestoreBatch: async () => ({ accepted: 0, bytesSent: 0 }),
    };

    const app = await buildServer(cfg, store, {
      enableAccessLog: false,
      transportDriver: stubbornDriver,
      remoteWatcherIntervalMs: 0,
    });

    try {
      const listBefore = (await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" })).json();
      assert.equal(listBefore.users.length, 1);
      assert.equal(listBefore.users[0]?.wxid, "wxid_test_legacy_001");
      assert.equal(listBefore.users[0]?.conn_state, "online");

      const out = (
        await app.inject({
          method: "POST",
          url: "/api/wx/logout",
          payload: { w: "wxid_test_legacy_001" },
        })
      ).json();
      assert.equal(out.code, API_CODE.OK);
      assert.equal(loggedOutRemotes.includes("opaque_online_hash"), true);
      assert.equal(loggedOutRemotes.includes("opaque_offline_hash"), true);

      const listAfterLogout = (
        await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" })
      ).json();
      assert.equal(listAfterLogout.users[0]?.status, 0);
      assert.equal(listAfterLogout.users[0]?.conn_state, "offline");

      const loginStart = (
        await app.inject({
          method: "POST",
          url: "/api/wx/login",
          payload: { wxid: "wxid_test_legacy_001" },
        })
      ).json();
      assert.equal(loginStart.code, API_CODE.OK);
      assert.equal(loginStart.state, "qr_ready");
      assert.equal(loginStart.qr, "BASE64_FRESH_QR");
      assert.equal(loginRequests[0]?.hint, "opaque_online_hash");
      assert.equal(loginRequests[0]?.forceFreshQr, true);

      const pollDone = (
        await app.inject({
          method: "GET",
          url: `/api/wx/status?session_id=${encodeURIComponent(loginStart.session_id)}`,
        })
      ).json();
      assert.equal(pollDone.state, "confirmed");
      const listAfterRelogin = (
        await app.inject({ method: "GET", url: "/api/wx/list?refresh=1" })
      ).json();
      assert.equal(listAfterRelogin.users[0]?.status, 1);
      assert.equal(listAfterRelogin.users[0]?.conn_state, "online");
    } finally {
      await app.close();
      store.close();
    }
  });
});
