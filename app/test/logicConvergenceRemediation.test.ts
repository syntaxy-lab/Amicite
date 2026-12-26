import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import zlib from "node:zlib";
import { LEGACY_COMPAT_ROUTES, PRIMARY_ROUTES, ROUTES } from "../src/api/routes.js";
import { buildServer } from "../src/api/server.js";
import { importAccountArchiveFile } from "../src/backup/archivePackage.js";
import { createTarHeader, unpackTarArchiveToDir } from "../src/backup/tarStream.js";
import { importWxBackupFolder } from "../src/backup/wxBackupImport.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { MediaServer } from "../src/media/mediaServer.js";
import { API_CODE } from "../src/shared/constants.js";
import { decodeXmlEntities } from "../src/shared/xmlEntities.js";
import { isXbFileSyncedToAccountDb } from "../src/sync/localXbFastSync.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import {
  applyVerifiedBundleLayerTarGz,
  resolveUpdateMethod,
  SelfUpdateManager,
} from "../src/update/selfUpdate.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "amicite-remediation-"): string {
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
    version: "1.1.31",
    localMediaDir,
    mediaCacheDir,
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Functional Logic Convergence & Architecture Audit Remediation Suite", () => {
  it("P0-01: coordinates real protocol /api/wx/restore -> /api/wx/restore_status -> /api/wx/restore_break and gates remote_data_ready", async () => {
    const root = makeTempDir("amicite-real-restore-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const wxid = "wxid_restore_real";

    let remoteHaveChat = false;
    let restorePhaseStatus = 1; // 1=waiting, 5=transferring, 100=completed
    const startedQueries: string[] = [];
    let breakCalled = false;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const u = new URL(rawUrl);
      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (u.pathname === "/api/wx/list") {
        return json({
          code: 1,
          users: [
            {
              wxid,
              nickname: "Restore Tester",
              status: 1,
              have_chat: remoteHaveChat,
            },
          ],
        });
      }
      if (u.pathname === "/api/msg/sess_list") {
        return json({
          code: 1,
          total: remoteHaveChat ? 1 : 0,
          sess: remoteHaveChat
            ? [{ wxid: "peer_r1", nickname: "Peer R1", total: 2, end_time: 1780000200 }]
            : [],
        });
      }
      if (u.pathname === "/api/wx/restore") {
        startedQueries.push(u.search);
        return json({
          code: 1,
          restore_status: 1,
          restore_proc: 5,
          restore_msg: "等待手机确认接收",
        });
      }
      if (u.pathname === "/api/wx/restore_status") {
        return json({
          code: 1,
          restore_status: restorePhaseStatus,
          restore_proc: restorePhaseStatus === 100 ? 100 : restorePhaseStatus === 5 ? 60 : 5,
          speed: restorePhaseStatus === 5 ? 4096 : 0,
          index: restorePhaseStatus === 100 ? 2 : 1,
          total: 2,
          restore_msg:
            restorePhaseStatus === 100
              ? "回传手机完成"
              : restorePhaseStatus === 5
                ? "正在向手机传输"
                : "等待手机确认接收",
        });
      }
      if (u.pathname === "/api/wx/restore_break") {
        breakCalled = true;
        return json({ code: 1 });
      }
      return json({}, 404);
    }) as typeof fetch;

    const driver = new DirectProtocolDriver("http://protocol.local");
    const app = await buildServer(
      { ...cfg, protocolUrl: "http://protocol.local" },
      store,
      { enableAccessLog: false, transportDriver: driver, remoteWatcherIntervalMs: 0 }
    );

    try {
      store.upsertAccountProfile({ wxid, nickname: "Restore Tester", status: 1 });
      const db = store.openAccountDb(wxid);
      db.upsertSessions([{ wxid: "peer_r1", nickname: "Peer R1", contact_type: 1, isgroup: false }]);
      db.upsertMessagesBatch(wxid, "peer_r1", [
        { id: "rm_1", msg_type: 1, create_time: 1780000100, speak: wxid, content: "msg 1" },
        { id: "rm_2", msg_type: 1, create_time: 1780000200, speak: "peer_r1", content: "msg 2" },
      ]);

      // 1. Offline-only archive without protocol data -> remote_data_ready=false, remote_sessions_count=0
      const rdOffline = (
        await app.inject({ method: "GET", url: `/api/wx/restore?w=${wxid}&include=readiness,sessions` })
      ).json();
      assert.equal(rdOffline.remote_data_ready, false);
      assert.equal(rdOffline.remote_sessions_count, 0);
      assert.ok(rdOffline.unavailable_reason);

      // 2. Protocol has decrypted session data -> remote_data_ready=true, remote_sessions_count=1
      remoteHaveChat = true;
      const rdReady = (
        await app.inject({ method: "GET", url: `/api/wx/restore?w=${wxid}&include=readiness,sessions` })
      ).json();
      assert.equal(rdReady.remote_data_ready, true);
      assert.equal(rdReady.remote_sessions_count, 1);
      assert.equal(rdReady.sessions[0].wxid, "peer_r1");

      // 3. Start restore -> polls waiting -> transferring -> completed
      const startRes = await app.inject({
        method: "POST",
        url: "/api/wx/restore",
        payload: { w: wxid, sessions: ["peer_r1"] },
      });
      assert.equal(startRes.statusCode, 200);
      assert.equal(startRes.json().code, API_CODE.OK);
      assert.equal(startedQueries.length, 1);
      assert.match(startedQueries[0]!, /sessions=peer_r1/);

      restorePhaseStatus = 5;
      await new Promise((r) => setTimeout(r, 950));
      restorePhaseStatus = 100;

      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const st = (await app.inject({ method: "GET", url: `/api/wx/restore?w=${wxid}` })).json();
        if (st.restore_status === 2) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      const doneSt = (await app.inject({ method: "GET", url: `/api/wx/restore?w=${wxid}` })).json();
      assert.equal(doneSt.restore_status, 2);
      assert.equal(doneSt.restore_proc, 1);

      // 4. Cancel active restore calls /api/wx/restore_break
      restorePhaseStatus = 1;
      await app.inject({
        method: "POST",
        url: "/api/wx/restore",
        payload: { w: wxid, sessions: ["peer_r1"] },
      });
      const cancelRes = await app.inject({
        method: "POST",
        url: "/api/wx/restore",
        payload: { w: wxid, action: "cancel" },
      });
      assert.equal(cancelRes.statusCode, 200);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(breakCalled, true);
    } finally {
      globalThis.fetch = origFetch;
      await app.close();
      store.close();
    }
  });

  it("P0-02: offline importWxBackupFolder writes unified xb_fast_* 5-tuple watermarks and persists wx_group_member", async () => {
    const root = makeTempDir("amicite-xb-unified-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer(cfg.localMediaDir!, cfg.mediaCacheDir!, 32);
    const wxid = "wxid_unified_owner";
    const groupWxid = "998877@chatroom";
    const xbDir = path.join(root, "xb-src", wxid);
    const xbPath = path.join(xbDir, `${wxid}.xb`);
    fs.mkdirSync(xbDir, { recursive: true });

    const xb = new DatabaseSync(xbPath);
    try {
      xb.exec(`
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
        CREATE TABLE wx_group (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          groupid TEXT,
          nickName TEXT DEFAULT '',
          remark TEXT DEFAULT '',
          chatroomStatus INTEGER DEFAULT 0,
          memberCount INTEGER DEFAULT 0,
          smallHeadImgUrl TEXT DEFAULT '',
          chatRoomOwner TEXT DEFAULT ''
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
      xb.prepare("INSERT INTO wx_config (wxid) VALUES (?)").run(wxid);
      xb.prepare("INSERT INTO wx_friend (friend_id, nickname) VALUES (?, ?)").run(wxid, "Owner");
      xb.prepare(
        "INSERT INTO wx_group (groupid, nickName, memberCount, chatRoomOwner) VALUES (?, ?, 2, ?)"
      ).run(groupWxid, "架构委员会", wxid);
      xb.prepare(
        "INSERT INTO wx_group_member (groupid, member, nickname, displayName) VALUES (?, ?, ?, ?)"
      ).run(groupWxid, wxid, "Owner", "群主");
      xb.prepare(
        "INSERT INTO wx_group_member (groupid, member, nickname, displayName) VALUES (?, ?, ?, ?)"
      ).run(groupWxid, "wxid_member_2", "Member Two", "架构师二号");
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, create_time, new_msgid) VALUES (1, ?, 'wxid_member_2', 1, ?, 1780000100000, 9100000000001)"
      ).run(groupWxid, encodeWxBackupHex("统一入库引擎群聊消息"));
    } finally {
      xb.close();
    }

    try {
      const res = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: xbDir,
        mediaMode: "reference",
      });
      assert.equal(res.total_added_messages, 1);

      const accDb = store.openAccountDb(wxid);
      // Group members persisted cleanly
      const members = accDb.queryGroupMembers(groupWxid);
      assert.equal(members.length, 2);
      assert.equal(
        members.find((m) => m.wxid === "wxid_member_2")?.display_name,
        "架构师二号"
      );

      // Unified xb_fast_* 5-tuple watermark written and recognized by SSOT evaluator
      assert.equal(accDb.getMetaString("xb_fast_max_rowid"), "1");
      assert.equal(accDb.getMetaString("xb_fast_count"), "1");
      assert.notEqual(accDb.getMetaString("xb_fast_in_progress"), "1");
      const coverage = isXbFileSyncedToAccountDb({
        store,
        xbPath,
        canonicalWxid: wxid,
        useCache: false,
      });
      assert.equal(coverage.synced, true);
      assert.equal(coverage.hasRows, true);
    } finally {
      store.close();
    }
  });

  it("P1-03 & P1-04: disables unsafe default bundle update without docker.sock and returns export ticket metadata", async () => {
    const root = makeTempDir("amicite-update-ticket-");
    const cfg = makeConfig(root);
    const missingSock = path.join(root, "nonexistent.sock");

    // 1. P1-03: Default without docker.sock, watchtower, public key, or allowBundleUpdate -> "none"
    assert.equal(
      resolveUpdateMethod({
        hasSelfContainer: false,
        hasWatchtower: false,
        allowBundle: false,
      }),
      "none"
    );
    assert.equal(
      resolveUpdateMethod({
        hasSelfContainer: false,
        hasWatchtower: false,
        allowBundle: true,
      }),
      "bundle"
    );

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("offline", { status: 503 })) as typeof fetch;
    try {
      const mgr = new SelfUpdateManager("1.1.31", cfg.dataDir, () => null, {
        dockerSockPath: missingSock,
        watchtowerUrl: "",
        allowBundleUpdate: false,
      });
      const checked = await mgr.checkForUpdates();
      assert.equal(checked.supported, false);
      assert.equal(checked.update_method, "none");
      const blockedStart = await mgr.startUpdate();
      assert.equal(blockedStart.started, false);
      assert.match(blockedStart.reason ?? "", /docker\.sock/);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 2. P1-04: POST /api/msg/export with create_ticket=true returns filename, session_count, message_count
    const store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });
    try {
      const wxid = "wxid_ticket_meta";
      store.upsertAccountProfile({ wxid, nickname: "TicketMeta", status: 0 });
      const db = store.openAccountDb(wxid);
      db.upsertSessions([{ wxid: "peer_t1", nickname: "Peer T1", contact_type: 1, isgroup: false }]);
      db.upsertMessagesBatch(wxid, "peer_t1", [
        { id: "tm_1", msg_type: 1, create_time: 1780000100, speak: wxid, content: "ticket 1" },
        { id: "tm_2", msg_type: 1, create_time: 1780000200, speak: "peer_t1", content: "ticket 2" },
      ]);

      const ticketRes = await app.inject({
        method: "POST",
        url: "/api/msg/export",
        payload: { w: wxid, format: "html", create_ticket: true },
      });
      assert.equal(ticketRes.statusCode, 200);
      const body = ticketRes.json() as {
        code: number;
        ticket: string;
        download_url: string;
        filename: string;
        session_count: number;
        message_count: number;
      };
      assert.equal(body.code, API_CODE.OK);
      assert.match(body.filename, /\.html$/);
      assert.equal(body.session_count, 1);
      assert.equal(body.message_count, 2);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("P2-01, P2-04, P2-05, P3-02, P3-03: preserves raw .db stars as SSOT, enforces unified identity + single user_path KV, guards TAR stream, and splits route tables", async () => {
    const dirSrc = makeTempDir("amicite-ssot-src-");
    const dirDst = makeTempDir("amicite-ssot-dst-");
    const cfgSrc = makeConfig(dirSrc);
    const cfgDst = makeConfig(dirDst);
    const wxid = "wxid_star_ssot";

    // 1. P2-01: Create raw .db with starred message, import ONLY the .db file into fresh store -> star MUST survive!
    let rawDbPath: string;
    const storeSrc = SqliteStore.open(cfgSrc.dataDir);
    try {
      storeSrc.upsertAccountProfile({ wxid, nickname: "Star Owner", alias: "star_alias", status: 0 });
      const dbSrc = storeSrc.openAccountDb(wxid);
      dbSrc.upsertSessions([{ wxid: "peer_star", nickname: "Peer Star", contact_type: 1, isgroup: false }]);
      dbSrc.upsertMessagesBatch(wxid, "peer_star", [
        { id: "s_1", msg_type: 1, create_time: 1780000100, speak: wxid, content: "important starred msg" },
        { id: "s_2", msg_type: 1, create_time: 1780000200, speak: "peer_star", content: "normal msg" },
      ]);
      storeSrc.toggleStar(wxid, "peer_star", "s_1");
      dbSrc.checkpointWal("TRUNCATE");
      rawDbPath = storeSrc.getAccountDbPath(wxid);
    } finally {
      storeSrc.close();
    }

    const storeDst = SqliteStore.open(cfgDst.dataDir);
    try {
      const imported = await importAccountArchiveFile(cfgDst, storeDst, rawDbPath);
      assert.equal(imported.wxid, wxid);
      assert.deepEqual(storeDst.getAllStarredByAccount(wxid), { peer_star: ["s_1"] });
      assert.equal(storeDst.getStarredCountsByAccount(wxid).get("peer_star"), 1);
      const queried = storeDst.openAccountDb(wxid).queryMessages("peer_star", { starred: true });
      assert.equal(queried.total, 1);
      assert.equal(queried.chats[0]?.id, "s_1");
      assert.equal(queried.chats[0]?.starred, true);

      // 2. P2-05: Unified resolveAccountIdentity across wxid, remote alias, and WeChat alias + single user_path KV
      storeDst.linkAccountAlias("00112233445566778899aabbccddeeff", wxid, "star_alias");
      assert.equal(storeDst.resolveAccountIdentity(wxid), wxid);
      assert.equal(storeDst.resolveAccountIdentity("00112233445566778899aabbccddeeff"), wxid);
      assert.equal(storeDst.resolveAccountIdentity("STAR_ALIAS"), wxid);

      const customDir = path.join(dirDst, "custom-acc-dir");
      await storeDst.migrateAccountStorageAsync(wxid, customDir, cfgDst.mediaCacheDir);
      assert.equal(storeDst.getKV(`user_path:${wxid}`), path.resolve(customDir));
      assert.equal(storeDst.getKV(`backup_path:${wxid}`), "");

      // Password-protected account blocks unauthenticated /WeChatFiles/<alias>/... access via resolveAccountIdentity
      const aliasMediaFile = path.join(cfgDst.localMediaDir!, "WeChatFiles", "star_alias", "secret.jpg");
      fs.mkdirSync(path.dirname(aliasMediaFile), { recursive: true });
      fs.writeFileSync(aliasMediaFile, "secret-bytes");
      await storeDst.setPasswordAsync(wxid, "", "LockPass123");
      const app = await buildServer(cfgDst, storeDst, { enableAccessLog: false });
      try {
        const unauthAliasMedia = await app.inject({
          method: "GET",
          url: "/WeChatFiles/star_alias/secret.jpg",
        });
        assert.equal(unauthAliasMedia.statusCode, 401);
      } finally {
        await app.close();
      }
    } finally {
      storeDst.close();
    }

    // 3. P2-04: Unified extractTarGzStream blocks path traversal & symlinks
    const evilTarGz = path.join(dirDst, "evil.tar.gz");
    const evilHdr = createTarHeader("../escape.txt", 4, Math.floor(Date.now() / 1000), "0");
    const evilBody = Buffer.alloc(512, 0);
    evilBody.write("evil", 0, "utf8");
    fs.writeFileSync(evilTarGz, zlib.gzipSync(Buffer.concat([evilHdr, evilBody, Buffer.alloc(1024, 0)])));
    await unpackTarArchiveToDir(evilTarGz, path.join(dirDst, "unpack"));
    assert.equal(fs.existsSync(path.join(dirDst, "escape.txt")), false);
    await assert.rejects(
      () => applyVerifiedBundleLayerTarGz(evilTarGz, path.join(dirDst, "bundle-unpack")),
      /非法|越界|不受支持/
    );

    // 4. P3-02 & P3-03: Shared decodeXmlEntities & route table split parity
    assert.equal(decodeXmlEntities("A &amp; B &#x4E2D;&#25991; &quot;ok&quot;"), 'A & B 中文 "ok"');
    assert.equal(ROUTES.length, PRIMARY_ROUTES.length + LEGACY_COMPAT_ROUTES.length);
    assert.equal(
      PRIMARY_ROUTES.some((r) => r.path === "/api/wx/restore_status"),
      false
    );
    assert.equal(
      LEGACY_COMPAT_ROUTES.some((r) => r.path === "/api/wx/restore_status"),
      true
    );
  });
});
