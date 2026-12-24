import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { MediaServer } from "../src/media/mediaServer.js";
import {
  inspectSharedXbSyncState,
  trySyncFromSharedXb,
} from "../src/sync/localXbFastSync.js";
import { importWxBackupFolder } from "../src/backup/wxBackupImport.js";
import {
  decodeWxBackupHex,
  detectXbXorKey,
} from "../src/xb-parser/xbTypes.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "amicite-xorkey-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(root: string): AppConfig {
  const dataDir = path.join(root, "data");
  const webDir = path.join(root, "web");
  const localMediaDir = path.join(root, "shares");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(localMediaDir, { recursive: true });
  return {
    addr: "127.0.0.1:0",
    host: "127.0.0.1",
    port: 0,
    version: "1.1.32",
    dataDir,
    webDir,
    dbPath: path.join(dataDir, "amicite_meta.db"),
    localMediaDir,
    mediaCacheDir: path.join(dataDir, "media_cache"),
    mediaCacheMaxMb: 64,
    protocolUrl: "",
  };
}

function encodeXorHex(plain: string, key: number): string {
  const buf = Buffer.from(plain, "utf8");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ key;
  }
  return buf.toString("hex");
}

/** Simulates the legacy v1.1.32 bug: decoding a 0x32-XORed hex string with hardcoded 0x61. */
function simulateLegacyGarble(plain: string, actualKey = 0x32): string {
  const buf = Buffer.from(plain, "utf8");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ actualKey ^ 0x61;
  }
  return buf.toString("utf8");
}

function createBaseXbDb(xbPath: string, wxid: string, peer: string): DatabaseSync {
  fs.mkdirSync(path.dirname(xbPath), { recursive: true });
  const xb = new DatabaseSync(xbPath);
  xb.exec(`
    CREATE TABLE wx_config (wxid TEXT);
    CREATE TABLE wx_friend (
      friend_id TEXT, nickname TEXT, small_head TEXT, remark TEXT,
      contact_type INTEGER, alias TEXT, country TEXT, provice TEXT, city TEXT,
      sex INTEGER, status INTEGER
    );
    CREATE TABLE wx_chat (
      id INTEGER PRIMARY KEY, session TEXT, speak TEXT, msg_type INTEGER,
      content TEXT, xml TEXT, type INTEGER, status INTEGER, create_time INTEGER,
      msg_source TEXT, push_content TEXT, new_msgid INTEGER, msg_seq INTEGER,
      mutable_media_id_list TEXT, ex TEXT
    );
  `);
  xb.prepare("INSERT INTO wx_config (wxid) VALUES (?)").run(wxid);
  xb.prepare(
    "INSERT INTO wx_friend (friend_id, nickname, small_head, remark, contact_type, alias, country, provice, city, sex, status) VALUES (?, ?, '', '', 1, 'self_alias', '', '', '', 0, 1)"
  ).run(wxid, "本人");
  xb.prepare(
    "INSERT INTO wx_friend (friend_id, nickname, small_head, remark, contact_type, alias, country, provice, city, sex, status) VALUES (?, ?, '', '', 1, 'peer_alias', '', '', '', 0, 1)"
  ).run(peer, "长城客服");
  return xb;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Dynamic .xb XOR key detection and garbled-content self-healing", () => {
  it("detects 0x32, 0x61, 0x00, and arbitrary XOR keys via structured JSON/XML probes", () => {
    const root = makeTempDir();
    const wxid = "wxid_self_probe";
    const peer = "wxid_peer_probe";

    for (const key of [0x32, 0x61, 0x00, 0x5a]) {
      const xbPath = path.join(root, `key_${key.toString(16)}.xb`);
      const xb = createBaseXbDb(xbPath, wxid, peer);
      try {
        const imgJson = JSON.stringify({
          image: `/WeChatFiles/${wxid}/img/a.jpg`,
          thumb: `/WeChatFiles/${wxid}/img/a_thumb.jpg`,
        });
        const emojiXml = `<msg><emoji md5="c2f282d2a5f58dbd1d5800ee68ac3e87" type="2" cdnurl="http://vweixinf.tc.qq.com/110/20401/stodownload?m=abc" /></msg>`;
        xb.prepare(
          "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, ?, ?, ?, 0, 2, ?, ?)"
        ).run(
          1,
          peer,
          peer,
          1,
          encodeXorHex("联系电话：15541396515\n0415-5667788\n16604157777", key),
          "",
          1790000100,
          900000000001
        );
        xb.prepare(
          "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, ?, ?, ?, 0, 2, ?, ?)"
        ).run(
          2,
          peer,
          peer,
          3,
          encodeXorHex(imgJson, key),
          "",
          1790000200,
          900000000002
        );
        xb.prepare(
          "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, ?, ?, ?, 0, 2, ?, ?)"
        ).run(
          3,
          peer,
          peer,
          47,
          encodeXorHex(emojiXml, key),
          encodeXorHex(emojiXml, key),
          1790000300,
          900000000003
        );

        assert.equal(detectXbXorKey(xb), key);
        assert.equal(
          decodeWxBackupHex(encodeXorHex("15541396515", key), key),
          "15541396515"
        );
      } finally {
        xb.close();
      }
    }
  });

  it("detects 0x32 key even in a text-only Chinese database without JSON/XML rows", () => {
    const root = makeTempDir();
    const xbPath = path.join(root, "text_only_0x32.xb");
    const wxid = "wxid_text_only";
    const peer = "wxid_peer_text";
    const xb = createBaseXbDb(xbPath, wxid, peer);
    try {
      const samples = [
        "你好，明天上午九点在会议室讨论项目进度，请准时参加。",
        "收到，联系电话 15541396515，座机 0415-5667788，有问题随时沟通。",
        "已经把最新版本的报价单发到你邮箱了，请注意查收并确认细节。",
        "周末有空一起吃饭吗？听说附近新开了一家味道很不错的餐厅。",
        "好的没问题，我这边安排好时间就给你发微信，谢谢你的提醒！",
      ];
      const stmt = xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, 1, ?, '', 0, 2, ?, ?)"
      );
      samples.forEach((text, idx) => {
        stmt.run(
          idx + 1,
          peer,
          peer,
          encodeXorHex(text, 0x32),
          1790000100 + idx * 10,
          800000000001 + idx
        );
      });
      assert.equal(detectXbXorKey(xb), 0x32);
    } finally {
      xb.close();
    }
  });

  it("detects 0x32 key from group-prefixed XML rows (wxid_xxx:\n<msg>...</msg>)", () => {
    const root = makeTempDir();
    const xbPath = path.join(root, "group_xml_0x32.xb");
    const wxid = "wxid_group_xml";
    const room = "99887766@chatroom";
    const xb = createBaseXbDb(xbPath, wxid, room);
    try {
      const groupAppXml =
        "wxid_member_99:\n<msg><appmsg appid=\"\" sdkver=\"0\"><title>季度报价单.pdf</title><type>6</type></appmsg></msg>";
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, 49, ?, ?, 0, 2, ?, ?)"
      ).run(1, room, "wxid_member_99", encodeXorHex(groupAppXml, 0x32), encodeXorHex(groupAppXml, 0x32), 1790000500, 810000000001);
      assert.equal(detectXbXorKey(xb), 0x32);
    } finally {
      xb.close();
    }
  });

  it("preserves plaintext hex-looking strings and 8-digit dates without garbling them", () => {
    assert.equal(decodeWxBackupHex("1234", 0x32), "1234");
    assert.equal(decodeWxBackupHex("20260415", 0x32), "20260415");
    assert.equal(decodeWxBackupHex("deadbeef", 0x32), "deadbeef");
    assert.equal(decodeWxBackupHex("cafe0001", 0x61), "cafe0001");
  });

  it("imports a 0x32-encoded WeChatFiles folder cleanly without garbled text", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const wxFilesDir = path.join(root, "WeChatFiles");
    const wxid = "wxid_import_0x32";
    const peer = "123456789@chatroom";
    const xbPath = path.join(wxFilesDir, wxid, `${wxid}.xb`);

    const phoneNotice =
      "热线电话列表：\n0415-5667788\n0415-3899999 \n0415-2299999 \n手机：15541396515 / 16604157777";
    const imgJson = JSON.stringify({
      image: `/WeChatFiles/${wxid}/img/photo.jpg`,
      thumb: `/WeChatFiles/${wxid}/img/photo_s.jpg`,
    });

    const xb = createBaseXbDb(xbPath, wxid, peer);
    try {
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, ?, ?, '', 0, 2, ?, ?)"
      ).run(1, peer, "wxid_member_a", 1, encodeXorHex(phoneNotice, 0x32), 1790001000, 700000000001);
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, ?, ?, '', 0, 2, ?, ?)"
      ).run(2, peer, "wxid_member_a", 3, encodeXorHex(imgJson, 0x32), 1790001100, 700000000002);
    } finally {
      xb.close();
    }

    const store = SqliteStore.open(cfg.dataDir);
    const mediaServer = new MediaServer(cfg.localMediaDir, cfg.mediaCacheDir, cfg.mediaCacheMaxMb);
    try {
      const res = await importWxBackupFolder(cfg, store, mediaServer, {
        folderPath: wxFilesDir,
        mediaMode: "reference",
      });
      assert.equal(res.accounts.length, 1);
      assert.equal(res.accounts[0]?.added_messages, 2);

      const accDb = store.openAccountDb(wxid);
      const msgs = accDb.queryMessages(peer, { order: "asc" }).chats;
      assert.equal(msgs.length, 2);
      assert.equal(msgs[0]?.content, phoneNotice);
      assert.equal(msgs[1]?.content, "[图片]");
      assert.equal(msgs[1]?.media_url, `/WeChatFiles/${wxid}/img/photo.jpg`);
      assert.equal(accDb.getMetaString("xb_xor_key"), String(0x32));

      const ftsHits = accDb.searchGlobal({ q: "0415-5667788", size: 10 });
      assert.equal(ftsHits.total, 1);
      assert.equal(ftsHits.chats[0]?.id, "700000000001");
    } finally {
      store.close();
    }
  });

  it("detects legacy garbled AccountDb imported with hardcoded 0x61 and self-heals in-place on incremental shared .xb sync", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const wxid = "wxid_self_heal";
    const peer = "wxid_peer_heal";
    const xbPath = path.join(cfg.localMediaDir!, "data", "WeChatFiles", wxid, `${wxid}.xb`);

    const msg1 = "客服电话 15541396515，请惠存";
    const msg2 = "\n0415-5667788\n0415-3899999 \n备用：16604157777";
    const msgNoId = "无新消息ID的历史中文消息";
    const imgJson = JSON.stringify({
      image: `/WeChatFiles/${wxid}/img/heal.jpg`,
      thumb: `/WeChatFiles/${wxid}/img/heal_thumb.jpg`,
    });

    const xb = createBaseXbDb(xbPath, wxid, peer);
    try {
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, 1, ?, '', 0, 2, ?, ?)"
      ).run(1, peer, peer, encodeXorHex(msg1, 0x32), 1790002000, 600000000001);
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, 3, ?, '', 0, 2, ?, ?)"
      ).run(2, peer, peer, encodeXorHex(imgJson, 0x32), 1790002050, 600000000002);
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, 1, ?, '', 0, 2, ?, ?)"
      ).run(3, peer, peer, encodeXorHex(msgNoId, 0x32), 1790002080, 0);
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, 1, ?, '', 0, 2, ?, ?)"
      ).run(4, peer, peer, encodeXorHex(msg2, 0x32), 1790002100, 600000000003);
    } finally {
      xb.close();
    }

    const store = SqliteStore.open(cfg.dataDir);
    try {
      store.upsertAccountProfile({ wxid, nickname: "本人", alias: "self_alias", status: 1 });
      const accDb = store.openAccountDb(wxid);
      accDb.upsertSessions([{ wxid: peer, nickname: "长城客服", contact_type: 1, isgroup: false }]);

      // Simulate legacy v1.1.32 AccountDb rows garbled by hardcoded 0x61 decoding (matches customer screenshot: 15541396515 -> bffgb`jefbf)
      const garbled1 = simulateLegacyGarble(msg1, 0x32);
      const garbledNoId = simulateLegacyGarble(msgNoId, 0x32);
      const garbled2 = simulateLegacyGarble(msg2, 0x32);
      assert.ok(garbled1.includes("bffgb`jefbf"));
      assert.ok(garbled2.includes("Ycgbf~feeddkk"));

      accDb.upsertMessagesBatch(wxid, peer, [
        {
          id: "600000000001",
          msg_type: 1,
          create_time: 1790002000,
          speak: peer,
          content: garbled1,
        },
        {
          id: "600000000002",
          msg_type: 3,
          create_time: 1790002050,
          speak: peer,
          content: "[图片]",
        },
        {
          // No new_msgid -> stored under fallback h_<hash(garbled)> id
          id: "",
          msg_type: 1,
          create_time: 1790002080,
          speak: peer,
          content: garbledNoId,
        },
        {
          // Legacy short rowid (<= 9 digits) that should upgrade in-place without duplicating
          id: "4",
          msg_type: 1,
          create_time: 1790002100,
          speak: peer,
          content: garbled2,
        },
      ]);

      // Stamp legacy xb_fast_* watermarks (without xb_xor_key) as v1.1.32 did
      accDb.setMetaEntries({
        xb_fast_path: fs.realpathSync(xbPath),
        xb_fast_count: "4",
        xb_fast_max_rowid: "4",
        xb_fast_first_fp: `${peer}|${peer}|600000000001|1790002000`,
        xb_fast_last_fp: `${peer}|${peer}|600000000003|1790002100`,
        xb_fast_in_progress: "0",
      });

      // Step 1: Inspection must detect XOR key mismatch and flag hasUnsyncedChanges=true
      const beforeInspect = inspectSharedXbSyncState({
        store,
        localMediaDir: cfg.localMediaDir!,
        wxid,
        useCache: false,
      });
      assert.equal(beforeInspect.matched, true);
      assert.equal(beforeInspect.hasUnsyncedChanges, true);

      // Step 2: Incremental sync must bypass fast-skip and heal all garbled rows in-place
      const syncRes = await trySyncFromSharedXb({
        store,
        accountDb: accDb,
        localMediaDir: cfg.localMediaDir!,
        wxid,
        mode: "incremental",
        filterSet: null,
        signal: new AbortController().signal,
      });
      assert.equal(syncRes.matched, true);
      assert.equal(syncRes.processedMessages, 4);

      const healedMsgs = accDb.queryMessages(peer, { order: "asc" }).chats;
      // No duplicate ghost rows for h_<hash> or legacy short-id rows
      assert.equal(healedMsgs.length, 4);
      assert.equal(healedMsgs[0]?.content, msg1);
      assert.equal(healedMsgs[1]?.content, "[图片]");
      assert.equal(healedMsgs[1]?.media_url, `/WeChatFiles/${wxid}/img/heal.jpg`);
      assert.equal(healedMsgs[2]?.content, msgNoId);
      assert.equal(healedMsgs[3]?.id, "600000000003");
      assert.equal(healedMsgs[3]?.content, msg2);

      // Verify session preview was refreshed from garbled to clean text
      const peerSess = accDb.getSessionRow(peer);
      assert.equal(peerSess?.last_msg_content, msg2);

      // Verify daily_stats char_count was rebuilt to match clean text (not stale garbled UTF-8 length)
      const statsRow = accDb.db
        .prepare(
          "SELECT SUM(total_count) AS msgs, SUM(char_count) AS chars, SUM(CASE WHEN category = 'image' THEN total_count ELSE 0 END) AS imgs FROM daily_stats WHERE sess_wxid = ?"
        )
        .get(peer) as { msgs: number; chars: number; imgs: number };
      assert.equal(statsRow.msgs, 4);
      assert.equal(statsRow.imgs, 1);
      assert.equal(statsRow.chars, msg1.length + msgNoId.length + msg2.length);

      // Verify FTS5 index was updated by trg_msg_au trigger
      const ftsHits = accDb.searchGlobal({ q: "16604157777", size: 10 });
      assert.equal(ftsHits.total, 1);
      assert.equal(ftsHits.chats[0]?.id, "600000000003");

      // Step 3: After healing, xb_xor_key is persisted and inspection reports synced
      assert.equal(accDb.getMetaString("xb_xor_key"), String(0x32));
      const afterInspect = inspectSharedXbSyncState({
        store,
        localMediaDir: cfg.localMediaDir!,
        wxid,
        useCache: false,
      });
      assert.equal(afterInspect.hasUnsyncedChanges, false);
    } finally {
      store.close();
    }
  });
});
