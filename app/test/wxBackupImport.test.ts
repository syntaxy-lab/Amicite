import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "../src/api/server.js";
import {
  decodeWxBackupHex,
  importWxBackupFolder,
  normalizeWxBackupMediaUrl,
  normalizeWxBackupTimestamp,
  scanWxBackupFolder,
} from "../src/backup/wxBackupImport.js";
import type { AppConfig } from "../src/config.js";
import { API_CODE } from "../src/constants.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { MediaServer } from "../src/media/mediaServer.js";
import { createAliasedTransportDriver } from "../src/transport/aliasedTransportDriver.js";
import type { WeChatTransportDriver } from "../src/transport/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(root: string): AppConfig {
  const dataDir = path.join(root, "amicite_data");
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

function encodeWxBackupHex(plain: string): string {
  const buf = Buffer.from(plain, "utf8");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ 0x61;
  }
  return buf.toString("hex");
}

function createSampleWxBackupFixture(
  rootDir: string,
  opts: { wxid?: string; nickname?: string } = {}
): {
  sharesRoot: string;
  weChatFilesDir: string;
  accountDir: string;
  xbPath: string;
  wxid: string;
} {
  const wxid = opts.wxid ?? "wxid_test_wb_01";
  const nickname = opts.nickname ?? "微备份测试号";
  const sharesRoot = path.join(rootDir, "shares");
  const weChatFilesDir = path.join(sharesRoot, "data", "WeChatFiles");
  const accountDir = path.join(weChatFilesDir, wxid);
  const migDevDir = path.join(accountDir, "MigrationFiles", "android_dev1");
  const migMediaSub = path.join(migDevDir, "media", "sub01");
  const bakMediaDir = path.join(accountDir, "BackupFiles", "android_dev1", "media");

  fs.mkdirSync(migMediaSub, { recursive: true });
  fs.mkdirSync(bakMediaDir, { recursive: true });

  // Encrypted temp blobs that MUST NOT be copied during copy mode
  fs.writeFileSync(path.join(migDevDir, "BAK_0_MEDIA"), Buffer.from("encrypted-blob-media"));
  fs.writeFileSync(path.join(migDevDir, "BAK_0_TEXT"), Buffer.from("encrypted-blob-text"));
  fs.writeFileSync(path.join(migDevDir, "Backup.db"), Buffer.from("encrypted-backup-db"));

  // Real media files referenced by messages & avatars
  fs.writeFileSync(path.join(migMediaSub, "photo01.jpg"), Buffer.from("JPEGDATA01"));
  fs.writeFileSync(path.join(migMediaSub, "photo01_thumb.jpg"), Buffer.from("THUMB01"));
  fs.writeFileSync(path.join(migMediaSub, "voice01.aud"), Buffer.from("SILKVOICE01"));
  fs.writeFileSync(path.join(migMediaSub, "video01.mp4"), Buffer.from("MP4VIDEO01"));
  fs.writeFileSync(path.join(migMediaSub, "video01.jpg"), Buffer.from("VIDEOTHUMB01"));
  fs.writeFileSync(path.join(migMediaSub, "report.pdf"), Buffer.from("%PDF-1.4 sample"));
  fs.writeFileSync(path.join(bakMediaDir, "avatar_self.jpg"), Buffer.from("SELFHEAD"));

  const xbPath = path.join(accountDir, `${wxid}.xb`);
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
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session TEXT,
        speak TEXT,
        msg_type INTEGER,
        content TEXT,
        xml TEXT,
        type INTEGER,
        status INTEGER,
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
    db.prepare("INSERT INTO map (key, value) VALUES (?, ?)").run(
      "backup_info:migration",
      JSON.stringify({ have: true, time: 1796712840, size: 12345678 })
    );

    const insertFriend = db.prepare(`
      INSERT INTO wx_friend (friend_id, nickname, small_head, remark, contact_type, alias, country, provice, city, sex)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertFriend.run(
      wxid,
      nickname,
      `/WeChatFiles/${wxid}/BackupFiles/android_dev1/media/avatar_self.jpg`,
      "",
      1,
      "wb_alias",
      "CN",
      "TestProvince",
      "TestCity",
      1
    );
    insertFriend.run("wxid_friend_bob", "Bob", "", "鲍勃备注", 1, "bob_wx", "CN", "Beijing", "", 1);
    insertFriend.run("wxid_friend_carol", "Carol", "", "", 1, "", "", "", "", 2);

    db.prepare(`
      INSERT INTO wx_group (groupid, nickName, remark, chatroomStatus, memberCount, smallHeadImgUrl, chatRoomOwner)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("10001@chatroom", "研发迁移群", "", 0, 3, "", wxid);

    const insertGm = db.prepare(`
      INSERT INTO wx_group_member (groupid, member, nickname, displayName, smallHeadImgUrl)
      VALUES (?, ?, ?, ?, ?)
    `);
    insertGm.run("10001@chatroom", wxid, nickname, "测试群主", "");
    insertGm.run("10001@chatroom", "wxid_friend_bob", "Bob", "测试鲍勃", "");

    const insertChat = db.prepare(`
      INSERT INTO wx_chat (session, speak, msg_type, content, xml, type, status, create_time, mutable_media_id_list)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 1. Plain text
    insertChat.run(
      "wxid_friend_bob",
      "wxid_friend_bob",
      1,
      encodeWxBackupHex("你好，微备份老消息迁移测试！"),
      encodeWxBackupHex("你好，微备份老消息迁移测试！"),
      0,
      3,
      1780000100000,
      ""
    );

    // 2. Image
    insertChat.run(
      "wxid_friend_bob",
      wxid,
      3,
      encodeWxBackupHex(
        JSON.stringify({
          image: `/WeChatFiles/${wxid}/MigrationFiles/android_dev1/media/sub01/photo01.jpg`,
          thumb: `/WeChatFiles/${wxid}/MigrationFiles/android_dev1/media/sub01/photo01_thumb.jpg`,
        })
      ),
      "",
      0,
      2,
      1780000200000,
      JSON.stringify(["photo01.jpg", "photo01_thumb.jpg"])
    );

    // 3. Voice with /var/apps/WxBackup/shares/data prefix
    insertChat.run(
      "wxid_friend_bob",
      "wxid_friend_bob",
      34,
      encodeWxBackupHex(
        JSON.stringify({
          dur: 6400,
          file_src: `/var/apps/WxBackup/shares/data/WeChatFiles/${wxid}/MigrationFiles/android_dev1/media/sub01/voice01.aud`,
        })
      ),
      "",
      0,
      3,
      1780000300000,
      JSON.stringify(["voice01.aud"])
    );

    // 4. Video
    insertChat.run(
      "wxid_friend_bob",
      wxid,
      43,
      encodeWxBackupHex(
        JSON.stringify({
          video: `/WeChatFiles/${wxid}/MigrationFiles/android_dev1/media/sub01/video01.mp4`,
          thumb: `/WeChatFiles/${wxid}/MigrationFiles/android_dev1/media/sub01/video01.jpg`,
        })
      ),
      "",
      0,
      2,
      1780000400000,
      JSON.stringify(["video01.mp4", "video01.jpg"])
    );

    // 5. File attachment (49/6)
    insertChat.run(
      "10001@chatroom",
      "wxid_friend_bob",
      49,
      encodeWxBackupHex(
        JSON.stringify({
          file_path: `/WeChatFiles/${wxid}/MigrationFiles/android_dev1/media/sub01/report.pdf`,
          file_size: 4096,
          appmsg: {
            type: "6",
            title: "项目总结.pdf",
            Appattach: { fileext: "pdf", totallen: "4096" },
          },
        })
      ),
      "",
      6,
      3,
      1780000500000,
      JSON.stringify(["report.pdf"])
    );

    // 6. Quote message (49/57)
    insertChat.run(
      "10001@chatroom",
      wxid,
      49,
      encodeWxBackupHex(
        JSON.stringify({
          appmsg: {
            type: "57",
            title: "收到文件了",
            refermsg: {
              displayname: "测试鲍勃",
              chatusr: "wxid_friend_bob",
              content: "<msg><appmsg><type>6</type><title>项目总结.pdf</title></appmsg></msg>",
              type: "49",
            },
          },
        })
      ),
      "",
      57,
      2,
      1780000600000,
      ""
    );

    // 7. Transfer (49/2000) & Location (48)
    insertChat.run(
      "wxid_friend_bob",
      "wxid_friend_bob",
      49,
      encodeWxBackupHex(
        JSON.stringify({
          appmsg: {
            type: "2000",
            title: "微信转账",
            des: "收到转账88.00元",
            wcpayinfo: { feedesc: "¥88.00", paysubtype: "8" },
          },
        })
      ),
      "",
      2000,
      3,
      1780000700000,
      ""
    );

    insertChat.run(
      "wxid_friend_bob",
      wxid,
      48,
      encodeWxBackupHex(
        JSON.stringify({
          location: {
            x: "32.0603",
            y: "118.7969",
            label: "测试市测试区测试路1号",
            poiname: "测试广场",
          },
        })
      ),
      "",
      0,
      2,
      1780000800000,
      ""
    );
  } finally {
    db.close();
  }

  return {
    sharesRoot,
    weChatFilesDir,
    accountDir,
    xbPath,
    wxid,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("WxBackup helpers", () => {
  it("decodes XOR-0x61 hex strings and normalizes media URLs and ms timestamps", () => {
    const sample = "测试文本 Hello 123";
    const encoded = encodeWxBackupHex(sample);
    assert.equal(decodeWxBackupHex(encoded), sample);
    assert.equal(decodeWxBackupHex("plain text"), "plain text");

    assert.equal(
      normalizeWxBackupMediaUrl(
        "/var/apps/WxBackup/shares/data/WeChatFiles/wxid_abc/MigrationFiles/dev/media/a.jpg"
      ),
      "/WeChatFiles/wxid_abc/MigrationFiles/dev/media/a.jpg"
    );
    assert.equal(
      normalizeWxBackupMediaUrl("https://wx.qlogo.cn/mmhead/132"),
      "https://wx.qlogo.cn/mmhead/132"
    );
    assert.equal(normalizeWxBackupMediaUrl(""), "");

    assert.equal(normalizeWxBackupTimestamp(1780000100000), 1780000100);
    assert.equal(normalizeWxBackupTimestamp(1780000100), 1780000100);
  });
});

describe("WxBackup scan and offline migration", () => {
  it("scans parent shares dir, WeChatFiles dir, and account dir consistently", () => {
    const root = makeTempDir("amicite-wb-scan-");
    const cfg = makeConfig(root);
    const fixture = createSampleWxBackupFixture(root);
    const store = SqliteStore.open(cfg.dataDir);
    try {
      for (const candidate of [fixture.sharesRoot, fixture.weChatFilesDir, fixture.accountDir]) {
        const res = scanWxBackupFolder(candidate, store);
        assert.equal(res.accounts.length, 1);
        const acc = res.accounts[0]!;
        assert.equal(acc.wxid, fixture.wxid);
        assert.equal(acc.nickname, "微备份测试号");
        assert.equal(acc.sessions_count, 2);
        assert.equal(acc.messages_count, 8);
        assert.equal(acc.has_backup_media, true);
        assert.equal(acc.has_migration_media, true);
        assert.equal(acc.already_exists, false);
        assert.equal(acc.estimated_size_bytes, 12345678);
      }

      // Empty dir returns helpful hint
      const emptyDir = path.join(root, "empty");
      fs.mkdirSync(emptyDir, { recursive: true });
      const emptyScan = scanWxBackupFolder(emptyDir, store);
      assert.equal(emptyScan.accounts.length, 0);
      assert.equal(emptyScan.hints.length > 0, true);
    } finally {
      store.close();
    }
  });

  it("imports accounts, messages, FTS5 search, group members, and copies media while skipping encrypted blobs", async () => {
    const root = makeTempDir("amicite-wb-copy-");
    const cfg = makeConfig(root);
    const fixture = createSampleWxBackupFixture(root);
    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer("", cfg.mediaCacheDir ?? "", 32);

    try {
      const result = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: fixture.sharesRoot,
        mediaMode: "copy",
      });

      assert.equal(result.accounts.length, 1);
      assert.equal(result.total_added_messages, 8);
      assert.equal(result.total_media_files_copied, 7);

      const user = store.getUser(fixture.wxid);
      assert.equal(user?.nickname, "微备份测试号");
      assert.equal(user?.alias, "wb_alias");

      const accountDb = store.openAccountDb(fixture.wxid);
      const summary = accountDb.getSummary();
      assert.equal(summary.messages_count, 8);
      assert.equal(summary.sessions_count, 2);

      // Verify FTS5 search works on imported Chinese text and file titles
      const searchRes = accountDb.searchGlobal({ q: "老消息迁移" });
      assert.equal(searchRes.total, 1);
      const fileSearch = accountDb.searchGlobal({ q: "项目总结" });
      assert.equal(fileSearch.total >= 1, true);

      // Verify group members & parsed message subtypes
      const members = accountDb.queryGroupMembers("10001@chatroom");
      assert.equal(members.length, 2);

      const bobMsgs = accountDb.queryMessages("wxid_friend_bob", { page: 1, size: 20 });
      assert.equal(bobMsgs.total, 6);
      const voiceMsg = bobMsgs.chats.find((m) => m.msg_type === 34);
      assert.equal(voiceMsg?.duration, 6);
      assert.equal(
        voiceMsg?.voice_src,
        `/WeChatFiles/${fixture.wxid}/MigrationFiles/android_dev1/media/sub01/voice01.aud`
      );
      const transferMsg = bobMsgs.chats.find((m) => m.sub_type === "transfer");
      assert.equal(transferMsg?.amount, "¥88.00");
      const locMsg = bobMsgs.chats.find((m) => m.msg_type === 48);
      assert.equal(locMsg?.location_label, "测试广场");

      // Verify encrypted blobs were NOT copied, while real media WAS copied
      const copiedBase = path.join(cfg.dataDir, "WeChatFiles", fixture.wxid);
      assert.equal(
        fs.existsSync(
          path.join(copiedBase, "MigrationFiles", "android_dev1", "media", "sub01", "photo01.jpg")
        ),
        true
      );
      assert.equal(
        fs.existsSync(path.join(copiedBase, "MigrationFiles", "android_dev1", "BAK_0_MEDIA")),
        false
      );
      assert.equal(
        fs.existsSync(path.join(copiedBase, "MigrationFiles", "android_dev1", "Backup.db")),
        false
      );

      // Re-importing is idempotent (0 new messages, 0 new files)
      const secondRun = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: fixture.sharesRoot,
        mediaMode: "copy",
      });
      assert.equal(secondRun.total_added_messages, 0);
      assert.equal(secondRun.total_media_files_copied, 0);
    } finally {
      store.close();
    }
  });

  it("supports HTTP scan & reference-mode import and serves original media directly", async () => {
    const root = makeTempDir("amicite-wb-http-");
    const cfg = makeConfig(root);
    const fixture = createSampleWxBackupFixture(root, { wxid: "wxid_ref_user" });
    const store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    try {
      const scanRes = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/scan",
        payload: { path: fixture.weChatFilesDir },
      });
      assert.equal(scanRes.statusCode, 200);
      const scanBody = scanRes.json();
      assert.equal(scanBody.code, API_CODE.OK);
      assert.equal(scanBody.accounts.length, 1);
      assert.equal(scanBody.accounts[0].wxid, "wxid_ref_user");

      const importRes = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/import",
        payload: {
          path: fixture.weChatFilesDir,
          wxids: ["wxid_ref_user"],
          media_mode: "reference",
        },
      });
      assert.equal(importRes.statusCode, 200);
      const importBody = importRes.json();
      assert.equal(importBody.code, API_CODE.OK);
      assert.equal(importBody.media_mode, "reference");
      assert.equal(importBody.total_added_messages, 8);
      assert.equal(importBody.total_media_files_copied, 0);

      // MediaServer should serve the original file directly via persisted media_root:*
      const mediaRes = await app.inject({
        method: "GET",
        url: "/WeChatFiles/wxid_ref_user/MigrationFiles/android_dev1/media/sub01/photo01.jpg",
      });
      assert.equal(mediaRes.statusCode, 200);
      assert.equal(mediaRes.body, "JPEGDATA01");
      assert.equal(mediaRes.headers["x-media-source"], "local-file");

      // And account should appear in /api/wx/list
      const listRes = await app.inject({ method: "GET", url: "/api/wx/list" });
      assert.equal(listRes.statusCode, 200);
      const users = listRes.json().users as Array<{ wxid: string; backup_messages_count: number }>;
      const migrated = users.find((u) => u.wxid === "wxid_ref_user");
      assert.ok(migrated);
      assert.equal(migrated.backup_messages_count, 8);

      store.setPassword("wxid_ref_user", "", "lock1234");
      const lockedImport = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/import",
        payload: {
          path: fixture.weChatFilesDir,
          wxids: ["wxid_ref_user"],
          media_mode: "reference",
        },
      });
      assert.equal(lockedImport.statusCode, 401);
      assert.equal(lockedImport.json().need_pwd, true);

      const forbiddenScan = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/scan",
        payload: { path: "/opt/amicite" },
      });
      assert.equal(forbiddenScan.statusCode, 403);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("handles 64-bit SQLite integers exceeding Number.MAX_SAFE_INTEGER without precision loss", async () => {
    const root = makeTempDir("amicite-wb-bigint-");
    const cfg = makeConfig(root);
    const fixture = createSampleWxBackupFixture(root, { wxid: "wxid_bigint_user" });

    // Inject rows with 64-bit integer id, new_msgid, msg_seq, and nanosecond create_time
    const xbDb = new DatabaseSync(fixture.xbPath);
    try {
      xbDb.exec(`
        INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid, msg_seq)
        VALUES
          (5964770276107937497, 'wxid_friend_bob', 'wxid_friend_bob', 1,
           '${encodeWxBackupHex("64位大整数消息A")}', '', 0, 3, 1780000100000, 5964770276107937497, 5964770276107937497),
          (5964770276107937498, 'wxid_friend_bob', 'wxid_bigint_user', 1,
           '${encodeWxBackupHex("64位大整数消息B")}', '', 0, 2, 1780000900000000000, 5964770276107937498, 5964770276107937498);
      `);
    } finally {
      xbDb.close();
    }

    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer("", cfg.mediaCacheDir ?? "", cfg.mediaCacheMaxMb ?? 32);
    try {
      const scan = scanWxBackupFolder(fixture.weChatFilesDir, store);
      assert.equal(scan.accounts.length, 1);
      assert.equal(scan.accounts[0]?.messages_count, 10);
      assert.equal(scan.accounts[0]?.last_msg_time, 1780000900);

      const imported = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: fixture.weChatFilesDir,
        wxids: ["wxid_bigint_user"],
        mediaMode: "reference",
      });
      assert.equal(imported.total_added_messages, 10);

      const accountDb = store.openAccountDb("wxid_bigint_user");
      const page = accountDb.queryMessages("wxid_friend_bob", { page: 1, size: 50 });
      const ids = page.chats.map((m) => m.id);
      assert.ok(ids.includes("5964770276107937497"));
      assert.ok(ids.includes("5964770276107937498"));
      assert.equal(
        page.chats.find((m) => m.id === "5964770276107937497")?.content,
        "64位大整数消息A"
      );
      assert.equal(
        page.chats.find((m) => m.id === "5964770276107937498")?.create_time,
        1780000900
      );
    } finally {
      store.close();
    }
  });

  it("runs async wxbackup import in background and reports progress/completion on account list", async () => {
    const root = makeTempDir("amicite-wb-async-");
    const cfg = makeConfig(root);
    const fixture = createSampleWxBackupFixture(root, { wxid: "wxid_async_user" });
    const store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    try {
      const startRes = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/import",
        payload: {
          path: fixture.weChatFilesDir,
          wxids: ["wxid_async_user"],
          media_mode: "copy",
          async: true,
        },
      });
      assert.equal(startRes.statusCode, 200);
      const startBody = startRes.json();
      assert.equal(startBody.code, API_CODE.OK);
      assert.equal(startBody.started, true);
      assert.equal(startBody.async, true);
      assert.equal(startBody.targets[0]?.wxid, "wxid_async_user");

      // Wait for background task to finish via /api/wx/list
      let completedUser: { backup_status?: number; backup_messages_count?: number } | undefined;
      for (let i = 0; i < 40; i += 1) {
        const listRes = await app.inject({ method: "GET", url: "/api/wx/list" });
        assert.equal(listRes.statusCode, 200);
        const users = listRes.json().users as Array<{
          wxid: string;
          backup_status?: number;
          backup_messages_count?: number;
        }>;
        const found = users.find((u) => u.wxid === "wxid_async_user");
        assert.ok(found, "account card should appear immediately after async import starts");
        if (found.backup_status !== 1 && (found.backup_messages_count ?? 0) === 8) {
          completedUser = found;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(completedUser, "background migration should complete within timeout");
      assert.equal(completedUser.backup_messages_count, 8);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("auto-merges split protocol and wxbackup accounts sharing the same alias on reopen and bridges driver calls", async () => {
    const root = makeTempDir("amicite-wb-merge-reopen-");
    const cfg = makeConfig(root);
    const legacyWxid = "wxid_test_owner_001";
    const protoWxid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001";
    const fixture = createSampleWxBackupFixture(root, { wxid: legacyWxid });

    // Seed wxbackup DB + pre-existing empty protocol account with same alias
    let store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer("", cfg.mediaCacheDir ?? "", 32);
    try {
      await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: fixture.sharesRoot,
        mediaMode: "copy",
      });
      // Simulate historical split DB rows prior to v1.1.6 by inserting protoWxid directly
      (store as unknown as { metaDb: DatabaseSync }).metaDb
        .prepare(
          "INSERT INTO accounts (wxid, nickname, alias, head, status, last_backup_time, last_backup_size, db_file, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          protoWxid,
          "Test User",
          "wb_alias",
          "https://wx.qlogo.cn/mmhead/ver_1/valid/132",
          1,
          0,
          0,
          "accounts/proto.db",
          new Date().toISOString()
        );
      assert.equal(store.listUsers().length, 2);
    } finally {
      store.close();
    }

    // Reopen SqliteStore: auto-reconcile should merge protoWxid -> legacyWxid
    store = SqliteStore.open(cfg.dataDir);
    try {
      const users = store.listUsers();
      assert.equal(users.length, 1);
      assert.equal(users[0]?.wxid, legacyWxid);
      assert.equal(users[0]?.status, 1);
      assert.equal(users[0]?.head, "https://wx.qlogo.cn/mmhead/ver_1/valid/132");
      assert.equal(store.resolveCanonicalWxid(protoWxid), legacyWxid);
      assert.equal(store.openAccountDb(legacyWxid).getSummary().messages_count, 8);

      // Verify AliasedTransportDriver translates both directions transparently
      let receivedConnWxid = "";
      const innerDriver: WeChatTransportDriver = {
        driverName: "mock-proto",
        isConfigured: () => true,
        isAvailable: async () => true,
        startQrLogin: async () => ({ sessionId: "s1", state: "qr_ready", qr: "qr" }),
        pollQrLogin: async () => ({
          state: "confirmed",
          account: { wxid: protoWxid, nickname: "Test User", alias: "wb_alias", head: "" },
        }),
        listRemoteAccounts: async () => [
          { wxid: protoWxid, nickname: "Test User", alias: "wb_alias", head: "", status: 1 },
        ],
        getAccountConnection: async (w) => {
          receivedConnWxid = w;
          return { state: "online" };
        },
        logout: async () => {},
        listRemoteSessions: async () => [],
        async *streamSessionMessages(w) {
          yield {
            messages: [
              {
                id: "live_1",
                msg_type: 1,
                create_time: 1780000999,
                speak: w,
                content: "在线增量消息",
              },
            ],
            done: true,
          };
        },
        pushRestoreBatch: async () => ({ accepted: 0 }),
      };

      const wrapped = createAliasedTransportDriver(innerDriver, store);
      const remotes = await wrapped.listRemoteAccounts!();
      assert.equal(remotes[0]?.wxid, legacyWxid);
      await wrapped.getAccountConnection(legacyWxid);
      assert.equal(receivedConnWxid, protoWxid);

      const streamed: string[] = [];
      for await (const chunk of wrapped.streamSessionMessages(legacyWxid, "wxid_friend_bob", {})) {
        for (const m of chunk.messages) streamed.push(m.speak);
      }
      assert.deepEqual(streamed, [legacyWxid]);
    } finally {
      store.close();
    }
  });

  it("merges wxbackup offline import directly into an existing online protocol account with matching alias", async () => {
    const root = makeTempDir("amicite-wb-merge-import-");
    const cfg = makeConfig(root);
    const legacyWxid = "wxid_legacy_wb_02";
    const protoWxid = "proto_online_hash_02";
    const fixture = createSampleWxBackupFixture(root, { wxid: legacyWxid });

    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer("", cfg.mediaCacheDir ?? "", 32);
    try {
      store.upsertAccountProfile({
        wxid: protoWxid,
        nickname: "Test User",
        alias: "wb_alias",
        head: "https://wx.qlogo.cn/mmhead/ver_1/valid/132",
        status: 1,
      });

      const scan = scanWxBackupFolder(fixture.sharesRoot, store);
      assert.equal(scan.accounts[0]?.already_exists, true);

      const imported = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: fixture.sharesRoot,
        mediaMode: "copy",
      });
      assert.equal(imported.accounts.length, 1);
      assert.equal(imported.accounts[0]?.wxid, protoWxid);
      assert.equal(imported.total_added_messages, 8);

      const users = store.listUsers();
      assert.equal(users.length, 1);
      assert.equal(users[0]?.wxid, protoWxid);
      assert.equal(users[0]?.status, 1);
      assert.equal(store.resolveCanonicalWxid(legacyWxid), protoWxid);

      const accDb = store.openAccountDb(protoWxid);
      const msgs = accDb.queryMessages("wxid_friend_bob", { page: 1, size: 20 });
      assert.equal(msgs.total, 6);
      assert.ok(msgs.chats.some((m) => m.speak === protoWxid));
    } finally {
      store.close();
    }
  });

  it("normalizes /<wxid>/BackupFiles paths without /WeChatFiles, heals existing DBs, and backfills missing media on re-import", async () => {
    assert.equal(
      normalizeWxBackupMediaUrl("/wxid_abc/BackupFiles/dev1/media/pic.jpg"),
      "/WeChatFiles/wxid_abc/BackupFiles/dev1/media/pic.jpg"
    );
    assert.equal(
      normalizeWxBackupMediaUrl("BackupFiles/dev1/media/pic.jpg", "wxid_abc"),
      "/WeChatFiles/wxid_abc/BackupFiles/dev1/media/pic.jpg"
    );

    const root = makeTempDir("amicite-wb-heal-");
    const cfg = makeConfig(root);
    const wxid = "wxid_heal_01";
    const fixture = createSampleWxBackupFixture(root, { wxid });

    // Inject rows storing unprefixed /<wxid>/BackupFiles/... paths (exact format from real .xb)
    const xbDb = new DatabaseSync(fixture.xbPath);
    try {
      xbDb.exec(`
        UPDATE wx_friend
        SET small_head = '/${wxid}/BackupFiles/android_dev1/media/avatar_self.jpg'
        WHERE friend_id = 'wxid_friend_bob';

        INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time)
        VALUES
          (90001, 'wxid_friend_bob', 'wxid_friend_bob', 3,
           '${encodeWxBackupHex(
             JSON.stringify({
               image: `/${wxid}/MigrationFiles/android_dev1/media/sub01/photo01.jpg`,
               thumb: `/${wxid}/MigrationFiles/android_dev1/media/sub01/photo01_thumb.jpg`,
             })
           )}', '', 0, 3, 1780005000000),
          (90002, 'wxid_friend_bob', '${wxid}', 34,
           '${encodeWxBackupHex(
             JSON.stringify({
               dur: 4200,
               file_src: `BackupFiles/android_dev1/media/sub_voice.aud`,
             })
           )}', '', 0, 2, 1780005100000);
      `);
    } finally {
      xbDb.close();
    }

    // Seed pre-1.1.7 broken DB state where messages exist WITHOUT media_url and session lacks /WeChatFiles
    let store = SqliteStore.open(cfg.dataDir);
    try {
      store.upsertAccountProfile({ wxid, nickname: "HealTest", head: `/${wxid}/BackupFiles/android_dev1/media/avatar_self.jpg` });
      const accDb = store.openAccountDb(wxid);
      accDb.upsertSessions([
        {
          wxid: "wxid_friend_bob",
          nickname: "Bob",
          small_head: `/${wxid}/BackupFiles/android_dev1/media/avatar_self.jpg`,
        },
      ]);
      accDb.upsertMessagesBatch(wxid, "wxid_friend_bob", [
        {
          id: "90001",
          msg_type: 3,
          create_time: 1780005000,
          speak: "wxid_friend_bob",
          speak_name: "",
          speak_head: `/${wxid}/BackupFiles/android_dev1/media/avatar_self.jpg`,
          content: "[图片]",
        },
        {
          id: "90002",
          msg_type: 34,
          create_time: 1780005100,
          speak: wxid,
          content: "[语音]",
          duration: 4,
        },
      ]);
      // Reset migration flag to simulate opening an older DB
      accDb.db.prepare("DELETE FROM account_meta WHERE k = 'wxbackup_media_prefix_v1'").run();
    } finally {
      store.close();
    }

    // Reopen: migration fixes broken /<wxid>/BackupFiles paths immediately
    store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });
    try {
      const accDb = store.openAccountDb(wxid);
      const bobSess = accDb.getSessionRow("wxid_friend_bob");
      assert.equal(
        bobSess?.small_head,
        `/WeChatFiles/${wxid}/BackupFiles/android_dev1/media/avatar_self.jpg`
      );

      // Re-import .xb via HTTP API: backfills previously empty media_url / thumb_url / voice_src / speak_name
      const reimportRes = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/import",
        payload: {
          path: fixture.sharesRoot,
          media_mode: "copy",
        },
      });
      assert.equal(reimportRes.statusCode, 200);
      assert.equal(reimportRes.json().total_added_messages, 8);

      const chat = accDb.queryMessages("wxid_friend_bob", { page: 1, size: 50 });
      const healedImg = chat.chats.find((m) => m.create_time === 1780005000 && m.msg_type === 3);
      assert.match(healedImg?.id ?? "", /^h_[0-9a-f]{20}$/);
      assert.equal(
        healedImg?.media_url,
        `/WeChatFiles/${wxid}/MigrationFiles/android_dev1/media/sub01/photo01.jpg`
      );
      assert.equal(
        healedImg?.thumb_url,
        `/WeChatFiles/${wxid}/MigrationFiles/android_dev1/media/sub01/photo01_thumb.jpg`
      );
      assert.equal(healedImg?.speak_name, "Bob");

      const healedVoice = chat.chats.find((m) => m.create_time === 1780005100 && m.msg_type === 34);
      assert.match(healedVoice?.id ?? "", /^h_[0-9a-f]{20}$/);
      assert.equal(
        healedVoice?.voice_src,
        `/WeChatFiles/${wxid}/BackupFiles/android_dev1/media/sub_voice.aud`
      );

      // Verify HTTP endpoint serves both /WeChatFiles/... and unprefixed /<wxid>/BackupFiles/...
      const avatarRes = await app.inject({
        method: "GET",
        url: `/${wxid}/BackupFiles/android_dev1/media/avatar_self.jpg`,
      });
      assert.equal(avatarRes.statusCode, 200);
      assert.equal(avatarRes.body, "SELFHEAD");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("keeps @openim personal contacts with anomalous wx_friend.contact_type as personal and imports @im.chatroom as group", async () => {
    const root = makeTempDir("amicite-wb-wecom-group-");
    const cfg = makeConfig(root);
    const wxid = "wxid_wb_classify";
    const fixture = createSampleWxBackupFixture(root, { wxid });

    const xbDb = new DatabaseSync(fixture.xbPath);
    try {
      xbDb.exec(`
        INSERT INTO wx_friend (friend_id, nickname, small_head, remark, contact_type, alias, country, provice, city, sex, status)
        VALUES
          ('ext_teacher@openim', '测试联系人A', '', '机构-测试联系人A', 10, '', '', '', '', 0, 1),
          ('ext_sales@openim', '测试联系人B', '', '', 2, '', '', '', '', 0, 1);

        INSERT INTO wx_group (groupid, nickName, remark, chatroomStatus, memberCount, smallHeadImgUrl, chatRoomOwner)
        VALUES ('wg_888@im.chatroom', '企微协作群', '', 0, 4, '', '${wxid}');

        INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time)
        VALUES
          (91001, 'ext_teacher@openim', 'ext_teacher@openim', 1, '${encodeWxBackupHex("你好")}', '', 0, 3, 1780006000000),
          (91002, 'wg_888@im.chatroom', 'ext_teacher@openim', 1, '${encodeWxBackupHex("群内讨论")}', '', 0, 3, 1780006100000);
      `);
    } finally {
      xbDb.close();
    }

    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer("", cfg.mediaCacheDir ?? "", 32);
    try {
      const imported = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: fixture.sharesRoot,
        mediaMode: "copy",
      });
      assert.equal(imported.accounts.length, 1);

      const accDb = store.openAccountDb(wxid);
      const teacher = accDb.getSessionRow("ext_teacher@openim");
      const sales = accDb.getSessionRow("ext_sales@openim");
      const wecomGroup = accDb.getSessionRow("wg_888@im.chatroom");

      assert.equal(teacher?.isgroup, 0);
      assert.equal(teacher?.contact_type, 4);
      assert.equal(sales?.isgroup, 0);
      assert.equal(sales?.contact_type, 4);
      assert.equal(wecomGroup?.isgroup, 1);
      assert.equal(wecomGroup?.contact_type, 2);
    } finally {
      store.close();
    }
  });
});
