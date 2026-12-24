import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { isAllowedExternalEmojiUrl } from "../src/media/mediaServer.js";
import { backfillMissingEmojiUrlsFromSharedXb } from "../src/sync/localXbFastSync.js";
import {
  buildXbEmojiMd5Map,
  extractWxBackupEmojiInfo,
  parseWxBackupChatRow,
} from "../src/xb-parser/xbRowParser.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "amicite-emoji-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodeXorHex(plain: string): string {
  const buf = Buffer.from(plain, "utf8");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ 0x61;
  }
  return buf.toString("hex");
}

function makeConfig(root: string): AppConfig {
  const dataDir = path.join(root, "data");
  const webDir = path.join(root, "web");
  const localMediaDir = path.join(root, "shares");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(localMediaDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>ok</title>");
  return {
    addr: "127.0.0.1:0",
    host: "127.0.0.1",
    port: 0,
    version: "1.1.15",
    dataDir,
    webDir,
    dbPath: path.join(dataDir, "amicite_meta.db"),
    localMediaDir,
    mediaCacheDir: path.join(dataDir, "media_cache"),
    mediaCacheMaxMb: 64,
    protocolUrl: "",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Emoji CDN proxy and MD5 recovery/backfill", () => {
  it("validates allowed WeChat/Tencent emoji CDN URLs and rejects SSRF targets", () => {
    assert.equal(
      isAllowedExternalEmojiUrl(
        "http://vweixinf.tc.qq.com/110/20401/stodownload?m=abc&amp;bizid=1022"
      ),
      "http://vweixinf.tc.qq.com/110/20401/stodownload?m=abc&bizid=1022"
    );
    assert.equal(
      isAllowedExternalEmojiUrl("https://wxapp.tc.qq.com/275/20304/stodownload?m=def"),
      "https://wxapp.tc.qq.com/275/20304/stodownload?m=def"
    );
    assert.equal(
      isAllowedExternalEmojiUrl("http://emoji.qpic.cn/wx_emoji/xyz/"),
      "http://emoji.qpic.cn/wx_emoji/xyz/"
    );

    assert.equal(isAllowedExternalEmojiUrl("http://127.0.0.1:8080/secret"), null);
    assert.equal(isAllowedExternalEmojiUrl("http://192.168.1.50:20385/api/wx/list"), null);
    assert.equal(isAllowedExternalEmojiUrl("http://localhost/foo"), null);
    assert.equal(isAllowedExternalEmojiUrl("http://evil.example.com/emoji.gif"), null);
    assert.equal(isAllowedExternalEmojiUrl("http://vweixinf.tc.qq.com:8443/x"), null);
    assert.equal(isAllowedExternalEmojiUrl("http://user:pass@vweixinf.tc.qq.com/x"), null);
    assert.equal(isAllowedExternalEmojiUrl("file:///etc/passwd"), null);
  });

  it("proxies octet-stream GIF from CDN with sniffed image/gif, caches HIT, and rejects non-allowlisted URLs", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir);
    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
    const targetUrl = "http://vweixinf.tc.qq.com/110/20401/stodownload?m=test123&bizid=1022";

    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === targetUrl) {
        fetchCount += 1;
        return new Response(new Uint8Array(gifBytes), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(gifBytes.length),
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = await buildServer(cfg, store, { enableAccessLog: false, remoteWatcherIntervalMs: 0 });
    try {
      const badRes = await app.inject({
        method: "GET",
        url: `/api/msg/emoji_proxy?url=${encodeURIComponent("http://127.0.0.1:8080/steal")}`,
      });
      assert.equal(badRes.statusCode, 400);

      const firstRes = await app.inject({
        method: "GET",
        url: `/api/msg/emoji_proxy?url=${encodeURIComponent(targetUrl)}`,
      });
      assert.equal(firstRes.statusCode, 200);
      assert.equal(firstRes.headers["content-type"], "image/gif");
      assert.equal(firstRes.headers["x-media-cache"], "MISS-CACHED");
      assert.deepEqual(firstRes.rawPayload, gifBytes);
      assert.equal(fetchCount, 1);

      const secondRes = await app.inject({
        method: "GET",
        url: `/api/msg/emoji_proxy?url=${encodeURIComponent(targetUrl)}`,
      });
      assert.equal(secondRes.statusCode, 200);
      assert.equal(secondRes.headers["content-type"], "image/gif");
      assert.equal(secondRes.headers["x-media-cache"], "HIT");
      assert.deepEqual(secondRes.rawPayload, gifBytes);
      assert.equal(fetchCount, 1);
    } finally {
      globalThis.fetch = origFetch;
      await app.close();
      store.close();
    }
  });

  it("extracts spaced cdnurl XML attributes and heals md5-only emojis via .xb lookup and backfill", () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const wxid = "wxid_self_1";
    const peer = "wxid_peer_1";
    const md5 = "c2f282d2a5f58dbd1d5800ee68ac3e87";
    const rawCdnWithAmp =
      "http://vweixinf.tc.qq.com/110/20401/stodownload?m=c2f282d2a5f58dbd1d5800ee68ac3e87&amp;bizid=1022";
    const expectedCdn =
      "http://vweixinf.tc.qq.com/110/20401/stodownload?m=c2f282d2a5f58dbd1d5800ee68ac3e87&bizid=1022";

    const spacedXml = `<msg><emoji md5="${md5}" type="2" cdnurl = "${rawCdnWithAmp}" /></msg>`;
    const md5OnlyXml = `<msg><emoji md5="${md5}" type="2" len = "173715"></emoji></msg>`;

    const infoSpaced = extractWxBackupEmojiInfo("", spacedXml, wxid);
    assert.equal(infoSpaced.md5, md5);
    assert.equal(infoSpaced.cdnUrl, expectedCdn);

    const xbPath = path.join(cfg.localMediaDir!, "data", "WeChatFiles", wxid, `${wxid}.xb`);
    fs.mkdirSync(path.dirname(xbPath), { recursive: true });
    const xb = new DatabaseSync(xbPath);
    try {
      xb.exec(`
        CREATE TABLE wx_config (wxid TEXT);
        CREATE TABLE wx_friend (friend_id TEXT, nickname TEXT, small_head TEXT, remark TEXT, contact_type INTEGER, alias TEXT, country TEXT, provice TEXT, city TEXT, sex INTEGER, status INTEGER);
        CREATE TABLE wx_chat (id INTEGER PRIMARY KEY, session TEXT, speak TEXT, msg_type INTEGER, content TEXT, xml TEXT, type INTEGER, status INTEGER, create_time INTEGER, msg_source TEXT, push_content TEXT, new_msgid INTEGER, msg_seq INTEGER, mutable_media_id_list TEXT, ex TEXT);
      `);
      xb.prepare("INSERT INTO wx_config (wxid) VALUES (?)").run(wxid);
      xb.prepare(
        "INSERT INTO wx_friend (friend_id, nickname, small_head, remark, contact_type, alias, country, provice, city, sex, status) VALUES (?, ?, '', '', 1, 'alias_1', '', '', '', 0, 1)"
      ).run(wxid, "Self");
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, 47, ?, ?, 0, 2, ?, ?)"
      ).run(1, peer, peer, encodeXorHex(spacedXml), encodeXorHex(spacedXml), 1790000100, 1000000000001);
      xb.prepare(
        "INSERT INTO wx_chat (id, session, speak, msg_type, content, xml, type, status, create_time, new_msgid) VALUES (?, ?, ?, 47, ?, ?, 0, 2, ?, ?)"
      ).run(2, peer, wxid, encodeXorHex(md5OnlyXml), encodeXorHex(md5OnlyXml), 1790000200, 1000000000002);

      const md5Map = buildXbEmojiMd5Map(xb, wxid);
      assert.equal(md5Map.get(md5), expectedCdn);

      const parsedSelf = parseWxBackupChatRow(
        {
          id: 2,
          session: peer,
          speak: wxid,
          msg_type: 47,
          content: encodeXorHex(md5OnlyXml),
          xml: encodeXorHex(md5OnlyXml),
          create_time: 1790000200,
          new_msgid: 1000000000002,
        },
        wxid,
        new Map(),
        new Map(),
        wxid,
        md5Map
      );
      assert.equal(parsedSelf.media_url, expectedCdn);
    } finally {
      xb.close();
    }

    // Verify AccountDb backfill heals an already-imported self emoji with empty media_url
    const store = SqliteStore.open(cfg.dataDir);
    try {
      store.upsertAccountProfile({ wxid, nickname: "Self", alias: "alias_1", status: 1 });
      const accDb = store.openAccountDb(wxid);
      accDb.upsertSessions([{ wxid: peer, nickname: "Peer", contact_type: 1, isgroup: false }]);
      accDb.upsertMessagesBatch(wxid, peer, [
        {
          id: "1000000000001",
          msg_type: 47,
          create_time: 1790000100,
          speak: peer,
          content: "[动画表情]",
          media_url: expectedCdn,
        },
        {
          id: "1000000000002",
          msg_type: 47,
          create_time: 1790000200,
          speak: wxid,
          content: "[动画表情]",
        },
      ]);
      assert.equal(accDb.countMissingEmojiUrls(), 1);

      const healed = backfillMissingEmojiUrlsFromSharedXb({
        store,
        accountDb: accDb,
        localMediaDir: cfg.localMediaDir!,
        wxid,
      });
      assert.equal(healed, 1);
      assert.equal(accDb.countMissingEmojiUrls(), 0);
      assert.equal(accDb.getMetaString("emoji_md5_backfill_v1"), "1");
      const msgs = accDb.queryMessages(peer, { order: "asc" }).chats;
      assert.equal(msgs[1]?.media_url, expectedCdn);
    } finally {
      store.close();
    }
  });
});
