import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { BackupService } from "../src/backup/service.js";
import type { AppConfig } from "../src/config.js";
import { computeLongestStreak, extractKeywordsFromTexts } from "../src/db/accountAnalytics.js";
import { isSqliteBusyError } from "../src/db/accountDb.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { buildServer } from "../src/api/server.js";
import { AppLogStore, appLogStore } from "../src/logger.js";
import { MediaServer, readCachedMediaDataUri } from "../src/media/mediaServer.js";
import { WECHAT_EMOJI_DEFS, getWeChatEmojiSearchVariants } from "../src/db/wechatEmojiTable.js";
import { findWeChatEmojiByToken } from "../client/src/lib/wechatEmoji.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("AppLogStore circular ring buffer", () => {
  it("overwrites oldest entries on wrap-around, filters by level/source/query, and clears cleanly", () => {
    const store = new AppLogStore();

    for (let i = 1; i <= 1050; i += 1) {
      const source = i % 3 === 0 ? "backup" : i % 2 === 0 ? "api" : "app";
      const level = i % 10 === 0 ? "error" : i % 5 === 0 ? "warn" : "info";
      store.add(level, source, `entry_${i}`, i === 1049 ? "needle_detail" : undefined);
    }

    const latest = store.query({ limit: 5 });
    assert.equal(latest.length, 5);
    assert.deepEqual(
      latest.map((e) => e.message),
      ["entry_1050", "entry_1049", "entry_1048", "entry_1047", "entry_1046"]
    );

    // Entries 1..50 must have been overwritten by the 1000-slot ring
    assert.equal(store.query({ q: "entry_10", limit: 200 }).some((e) => e.message === "entry_10"), false);
    const allRetained = store.query({ limit: 1000 });
    assert.equal(allRetained.length, 1000);
    assert.equal(allRetained[0].message, "entry_1050");
    assert.equal(allRetained[999].message, "entry_51");

    const filtered = store.query({ level: "warn", source: "api", q: "entry_104" });
    assert.equal(filtered.some((e) => e.message === "entry_1045"), false); // 1045 % 2 !== 0
    assert.equal(filtered.some((e) => e.message === "entry_1040"), false); // 1040 % 10 === 0 (error)

    const detailMatch = store.query({ q: "needle_detail" });
    assert.equal(detailMatch.length, 1);
    assert.equal(detailMatch[0].message, "entry_1049");

    // Sensitive tokens, JSON passwords, and Bearer headers must be masked in logs
    store.add(
      "info",
      "api",
      'POST /api/pwd?access_token=tok_123 {"pwd1":"mySecret1","password":"p2"}',
      "Authorization: Bearer super_secret_jwt"
    );
    const masked = store.query({ limit: 1 })[0]!;
    assert.equal(masked.message.includes("tok_123"), false);
    assert.equal(masked.message.includes("mySecret1"), false);
    assert.equal(masked.message.includes("p2"), false);
    assert.equal(masked.detail?.includes("super_secret_jwt"), false);

    store.clear();
    assert.equal(store.query().length, 0);
  });
});

describe("Analytics single-pass scanner, Min-Heap Top-K & streak calculation", () => {
  it("extracts Top-K CJK and ASCII keywords while filtering stop-words, URLs and wxids", () => {
    const corpus = [
      "sqlite 查询优化 https://example.com/test wxid_abc12345",
      "sqlite 索引与 sqlite 聚合 TypeScript 测试",
      "TypeScript TypeScript sqlite 数据 测试",
      "杭州旅行杭州旅行杭州旅行",
      "的 了 是 在 我们 你们 这个 那个 [图片]",
    ];

    const top3 = extractKeywordsFromTexts(corpus, 3);
    assert.equal(top3.length, 3);
    assert.deepEqual(top3, [
      { word: "sqlite", count: 4 },
      { word: "TypeScript", count: 3 },
      { word: "测试", count: 2 },
    ]);

    // Exceeding 4-char CJK chunk deduplicates bi-grams per chunk while preserving valid phrases
    const cjkTop = extractKeywordsFromTexts(["杭州旅行杭州旅行杭州旅行"], 5);
    assert.ok(cjkTop.some((item) => item.word === "杭州" && item.count === 1));

    assert.deepEqual(extractKeywordsFromTexts([], 5), []);
    assert.deepEqual(extractKeywordsFromTexts(["hello world"], 0), []);
  });

  it("filters fenced/inline/unfenced code snippets, JSON, SQL, CSS, and file paths from keywords", () => {
    const corpus = [
      "```ts\nconst foo = useState(0);\nreturn foo.bar();\n```",
      "今天去吃火锅啦，周末约起来！",
      "周末再吃一次火锅，别看 src/components/AnalyticsPanel.tsx 了",
      "改了个 bug `const x = useEffect()` 终于好了",
      [
        "import { useState } from 'react';",
        "export function DemoWidget() {",
        "  const [count, setCount] = useState(0);",
        "  if (count === 0 && count !== 1) {",
        "    console.log(count);",
        "  }",
        "  return count;",
        "}",
      ].join("\n"),
      '{"status": 200, "snake_case_key": "value", "border_radius": "8px"}',
      "SELECT sess_wxid, total_count FROM daily_stats WHERE year = 2023;",
      ".card-box { display: flex; padding: 12px; background-color: #ff00aa; }",
    ];

    const kw = extractKeywordsFromTexts(corpus, 10);
    const words = kw.map((item) => item.word);
    assert.ok(words.includes("火锅"));
    assert.ok(words.includes("周末"));
    for (const bad of [
      "const",
      "useState",
      "useEffect",
      "return",
      "function",
      "console",
      "AnalyticsPanel",
      "tsx",
      "snake_case_key",
      "daily_stats",
      "SELECT",
      "display",
      "padding",
    ]) {
      assert.equal(words.includes(bad), false, `expected code token "${bad}" to be filtered`);
    }
  });

  it("computes longest consecutive day streaks accurately", () => {
    assert.equal(computeLongestStreak([]), 0);
    assert.equal(computeLongestStreak(["2026-03-01"]), 1);
    assert.equal(
      computeLongestStreak([
        "2026-03-01",
        "2026-03-02",
        "2026-03-05",
        "2026-03-06",
        "2026-03-07",
        "2026-03-08",
      ]),
      4
    );
  });

  it("tokenizes and canonicalizes WeChat bracket and legacy emojis without leaking alias text", () => {
    const corpus = [
      "今天加班[Facepalm]",
      "太难了[捂脸][捂臉]",
      "哈哈[Doge][旺柴]",
      "笑死[Grin][Sob][Smirk]",
      "/::) 你好",
    ];
    const kw = extractKeywordsFromTexts(corpus, 10);
    const map = new Map(kw.map((item) => [item.word, item.count]));
    assert.equal(map.get("[捂脸]"), 3);
    assert.equal(map.get("[旺柴]"), 2);
    assert.equal(map.get("[呲牙]"), 1);
    assert.equal(map.get("[流泪]"), 1);
    assert.equal(map.get("[奸笑]"), 1);
    assert.equal(map.get("[微笑]"), 1);
    for (const leaked of ["Facepalm", "Doge", "Grin", "Sob", "Smirk", "捂脸", "旺柴"]) {
      assert.equal(map.has(leaked), false, `expected "${leaked}" not to leak as plain word`);
    }
  });

  it("keeps backend emoji table in full parity with client wechatEmoji definitions and expands emoji search", () => {
    for (const def of WECHAT_EMOJI_DEFS) {
      const canonical = findWeChatEmojiByToken(`[${def.code}]`);
      assert.ok(canonical, `missing client emoji for [${def.code}]`);
      assert.equal(canonical.id, def.id);
      const variants = getWeChatEmojiSearchVariants(`[${def.code}]`);
      assert.ok(variants && variants.includes(`[${def.code}]`));
      for (const alias of def.aliases ?? []) {
        const hit = findWeChatEmojiByToken(`[${alias}]`);
        assert.ok(hit && hit.id === def.id, `alias mismatch for [${alias}]`);
        assert.ok(variants.includes(`[${alias}]`));
      }
      for (const leg of def.legacy ?? []) {
        const hit = findWeChatEmojiByToken(leg);
        assert.ok(hit && hit.id === def.id, `legacy mismatch for ${leg}`);
        assert.ok(variants.includes(leg));
      }
    }

    const root = makeTempDir("amicite-emoji-search-");
    const store = SqliteStore.open(root);
    try {
      const wxid = "wxid_owner_emoji";
      store.upsertAccountProfile({ wxid, nickname: "Owner", status: 0 });
      const db = store.openAccountDb(wxid);
      db.upsertSessions([
        {
          wxid: "friend_1",
          nickname: "好友一号",
          small_head: "https://example.com/head.jpg",
          contact_type: 1,
          isgroup: false,
        },
      ]);
      const baseTs = Math.floor(Date.parse("2026-06-01T12:00:00+08:00") / 1000);
      db.upsertMessagesBatch(wxid, "friend_1", [
        { id: "e1", msg_type: 1, create_time: baseTs, speak: wxid, content: "太无语了 [Facepalm]" },
        { id: "e2", msg_type: 1, create_time: baseTs + 10, speak: wxid, content: "真的服 [捂脸]" },
        { id: "e3", msg_type: 1, create_time: baseTs + 20, speak: wxid, content: "狗头保命 [Doge]" },
        { id: "e4", msg_type: 1, create_time: baseTs + 30, speak: wxid, content: "晚安 /::)" },
      ]);

      const analytics = db.queryAnalytics({ refresh: true }).analytics;
      assert.equal(analytics.top_sessions[0]?.small_head, "https://example.com/head.jpg");
      const kwMap = new Map(analytics.top_keywords.map((k) => [k.word, k.count]));
      assert.equal(kwMap.get("[捂脸]"), 2);
      assert.equal(kwMap.get("[旺柴]"), 1);
      assert.equal(kwMap.get("[微笑]"), 1);

      const globalFacepalm = db.searchGlobal({ q: "[捂脸]" });
      assert.equal(globalFacepalm.total, 2);
      assert.deepEqual(
        globalFacepalm.chats.map((c) => c.id).sort(),
        ["e1", "e2"]
      );

      const sessDoge = db.queryMessages("friend_1", { q: "[旺柴]" });
      assert.equal(sessDoge.total, 1);
      assert.equal(sessDoge.chats[0]?.id, "e3");

      const globalSmile = db.searchGlobal({ q: "[微笑]" });
      assert.equal(globalSmile.total, 1);
      assert.equal(globalSmile.chats[0]?.id, "e4");
    } finally {
      store.close();
    }
  });
});

describe("AccountDb.summarizeFilteredBackup & BackupService.executeBackup", () => {
  it("aggregates matching sessions and messages via SQL GROUP BY across filters", async () => {
    const root = makeTempDir("amicite-backup-sql-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const cfg: AppConfig = {
      addr: "127.0.0.1:0",
      host: "127.0.0.1",
      port: 0,
      webDir: path.join(root, "web"),
      dataDir,
      version: "1.0.0",
      mediaCacheDir: path.join(dataDir, "media_cache"),
      mediaCacheMaxMb: 64,
    };

    const store = SqliteStore.open(dataDir);
    try {
      const wxid = "wxid_owner_sql";
      store.upsertAccountProfile({ wxid, nickname: "Owner", status: 0 });
      const db = store.openAccountDb(wxid);
      db.upsertSessions([
        { wxid: "sess_a", nickname: "Session A", contact_type: 1, isgroup: false },
        { wxid: "sess_b", nickname: "Session B", contact_type: 1, isgroup: false },
      ]);
      db.upsertMessagesBatch(wxid, "sess_a", [
        {
          id: "m1",
          msg_type: 1,
          create_time: Math.floor(Date.parse("2026-05-01T10:00:00+08:00") / 1000),
          speak: wxid,
          content: "纯文本消息",
        },
        {
          id: "m2",
          msg_type: 3,
          create_time: Math.floor(Date.parse("2026-05-03T10:00:00+08:00") / 1000),
          speak: "sess_a",
          content: "[图片]",
        },
        {
          id: "m3",
          msg_type: 48,
          create_time: Math.floor(Date.parse("2026-05-04T10:00:00+08:00") / 1000),
          speak: wxid,
          content: "[位置] 西湖",
          location_label: "西湖",
        },
      ]);
      db.upsertMessagesBatch(wxid, "sess_b", [
        {
          id: "m4",
          msg_type: 3,
          create_time: Math.floor(Date.parse("2026-05-03T12:00:00+08:00") / 1000),
          speak: "sess_b",
          content: "[图片]",
        },
      ]);

      const allImgs = db.summarizeFilteredBackup({ mediaTypes: ["image"] });
      assert.deepEqual(allImgs.sessionIds.sort(), ["sess_a", "sess_b"]);
      assert.equal(allImgs.totalMessages, 2);

      // "other" includes "location" category
      const locViaOther = db.summarizeFilteredBackup({ mediaTypes: ["other"] });
      assert.deepEqual(locViaOther.sessionIds, ["sess_a"]);
      assert.equal(locViaOther.totalMessages, 1);

      const ranged = db.summarizeFilteredBackup({
        sessionIds: ["sess_a"],
        dateStart: "2026-05-02",
        dateEnd: "2026-05-04",
      });
      assert.deepEqual(ranged.sessionIds, ["sess_a"]);
      assert.equal(ranged.totalMessages, 2);

      assert.deepEqual(db.summarizeFilteredBackup({ sessionIds: [] }), {
        sessionIds: [],
        totalMessages: 0,
      });

      const backupSvc = new BackupService(cfg, store);
      const runRes = await backupSvc.executeBackup({
        wxid,
        sessionIds: ["sess_a"],
        mediaTypes: ["text"],
        mode: "selective",
      });
      assert.equal(runRes.backup.message_count, 1);
      assert.deepEqual(runRes.backup.session_ids, ["sess_a"]);
    } finally {
      store.close();
    }
  });
});

describe("MediaServer local files, cache cleanup & LRU eviction", () => {
  it("cleans temp/orphan files, evicts down to 90% low-watermark, and serves Range requests", async () => {
    const root = makeTempDir("amicite-media-");
    const localMediaDir = path.join(root, "local");
    const cacheDir = path.join(root, "cache");
    fs.mkdirSync(path.join(localMediaDir, "WeChatFiles", "sub"), { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    // Local file for /WeChatFiles/ traversal-safe serving + active SVG isolation
    const localSample = path.join(localMediaDir, "WeChatFiles", "sub", "clip.mp4");
    fs.writeFileSync(localSample, Buffer.from("0123456789abcdef"));
    const localSvg = path.join(localMediaDir, "WeChatFiles", "sub", "xss.svg");
    fs.writeFileSync(localSvg, "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");

    // Orphan metadata + temp file should be cleaned on startup
    fs.writeFileSync(path.join(cacheDir, "orphan_only.json"), '{"ct":"image/png"}');
    fs.writeFileSync(path.join(cacheDir, "aborted.tmp.123"), "partial");

    // 3 cached blobs of 450 KB each (total 1.35 MB > 1 MB max => evict oldest down to <= 0.9 MB)
    const now = Date.now();
    const specs = [
      { url: "/en/old.jpg", bytes: 450 * 1024, mtimeOffsetMs: -30_000 },
      { url: "/en/mid.jpg", bytes: 450 * 1024, mtimeOffsetMs: -20_000 },
      { url: "/en/new.jpg", bytes: 450 * 1024, mtimeOffsetMs: -10_000 },
    ];
    const keys = specs.map((spec) => {
      const key = crypto.createHash("sha256").update(spec.url).digest("hex");
      const binPath = path.join(cacheDir, `${key}.bin`);
      const jsonPath = path.join(cacheDir, `${key}.json`);
      fs.writeFileSync(binPath, Buffer.alloc(spec.bytes, 0x41));
      fs.writeFileSync(jsonPath, JSON.stringify({ ct: "image/jpeg" }));
      const ts = new Date(now + spec.mtimeOffsetMs);
      fs.utimesSync(binPath, ts, ts);
      return key;
    });

    const server = new MediaServer(localMediaDir, cacheDir, 1);

    assert.equal(fs.existsSync(path.join(cacheDir, "orphan_only.json")), false);
    assert.equal(fs.existsSync(path.join(cacheDir, "aborted.tmp.123")), false);
    // old (450KB) evicted -> 900KB <= 0.9MB low watermark; both mid & new survive
    assert.equal(fs.existsSync(path.join(cacheDir, `${keys[0]}.bin`)), false);
    assert.equal(fs.existsSync(path.join(cacheDir, `${keys[0]}.json`)), false);
    assert.equal(fs.existsSync(path.join(cacheDir, `${keys[1]}.bin`)), true);
    assert.equal(fs.existsSync(path.join(cacheDir, `${keys[2]}.bin`)), true);
    assert.equal(server.getCacheBytes(), 900 * 1024);

    // Verify Fastify HTTP serving for local WeChatFiles with Range 206 & cached /en/*
    const app = Fastify();
    app.get("/WeChatFiles/*", async (req, reply) => {
      const pathname = (req.url || "/").split("?")[0];
      if (await server.tryServeLocalFile(req, reply, pathname)) return reply;
      return reply.code(404).send();
    });
    app.get("/en/*", async (req, reply) => {
      if (await server.tryServeCachedMedia(req, reply)) return reply;
      return reply.code(404).send();
    });

    try {
      const rangeRes = await app.inject({
        method: "GET",
        url: "/WeChatFiles/sub/clip.mp4",
        headers: { range: "bytes=2-5" },
      });
      assert.equal(rangeRes.statusCode, 206);
      assert.equal(rangeRes.headers["x-media-source"], "local-file");
      assert.equal(rangeRes.body, "2345");

      const traversalRes = await app.inject({
        method: "GET",
        url: "/WeChatFiles/../../etc/passwd",
      });
      assert.equal(traversalRes.statusCode, 404);

      const cacheHit = await app.inject({ method: "GET", url: "/en/new.jpg" });
      assert.equal(cacheHit.statusCode, 200);
      assert.equal(cacheHit.headers["x-media-cache"], "HIT");
      assert.equal(cacheHit.headers["content-type"], "image/jpeg");
      assert.match(String(cacheHit.headers["content-security-policy"]), /sandbox/);
      assert.equal(cacheHit.headers["x-content-type-options"], "nosniff");

      const svgRes = await app.inject({ method: "GET", url: "/WeChatFiles/sub/xss.svg" });
      assert.equal(svgRes.statusCode, 200);
      assert.equal(svgRes.headers["content-type"], "image/svg+xml");
      assert.match(String(svgRes.headers["content-security-policy"]), /sandbox/);
      assert.equal(svgRes.headers["x-content-type-options"], "nosniff");
      assert.equal(svgRes.headers["content-disposition"], "attachment");

      const cacheMiss = await app.inject({ method: "GET", url: "/en/old.jpg" });
      assert.equal(cacheMiss.statusCode, 404);

      const dataUri = await readCachedMediaDataUri(cacheDir, "/en/new.jpg");
      assert.ok(dataUri?.startsWith("data:image/jpeg;base64,"));
      const oversizedUri = await readCachedMediaDataUri(cacheDir, "/en/new.jpg", 128);
      assert.equal(oversizedUri, null);
      const missingUri = await readCachedMediaDataUri(cacheDir, "/en/old.jpg");
      assert.equal(missingUri, null);
    } finally {
      await app.close();
    }
  });
});

describe("AccountDb.checkpointWal & isSqliteBusyError", () => {
  it("ignores SQLITE_BUSY errors during WAL checkpoint while rethrowing other SQLite/IO failures", () => {
    assert.equal(isSqliteBusyError({ errcode: 5, message: "database is locked" }), true);
    assert.equal(isSqliteBusyError({ errcode: 261, errstr: "database is locked" }), true);
    assert.equal(isSqliteBusyError({ code: "SQLITE_BUSY" }), true);
    assert.equal(isSqliteBusyError({ errcode: 10, message: "disk I/O error" }), false);

    const root = makeTempDir("amicite-wal-busy-");
    const store = SqliteStore.open(root);
    try {
      store.upsertAccountProfile({ wxid: "wxid_wal", nickname: "WAL", status: 0 });
      const accountDb = store.openAccountDb("wxid_wal");
      const origExec = accountDb.db.exec.bind(accountDb.db);

      accountDb.db.exec = () => {
        throw Object.assign(new Error("database is locked"), { errcode: 5 });
      };
      assert.doesNotThrow(() => accountDb.checkpointWal("PASSIVE"));

      accountDb.db.exec = () => {
        throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
      };
      assert.throws(() => accountDb.checkpointWal("PASSIVE"), /disk I\/O error/);

      accountDb.db.exec = origExec;
    } finally {
      store.close();
    }
  });
});

describe("/api/app/logs & quiet poll filtering", () => {
  it("suppresses fast /api/wx/list poll noise while returning startup and error logs", async () => {
    const root = makeTempDir("amicite-logs-api-");
    const webDir = path.join(root, "web");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><html></html>");
    const store = SqliteStore.open(root);
    const cfg: AppConfig = {
      addr: "127.0.0.1:0",
      host: "127.0.0.1",
      port: 0,
      webDir,
      dataDir: root,
      version: "1.1.17-test",
    };

    appLogStore.clear();
    const app = await buildServer(cfg, store, {
      enableAccessLog: true,
      remoteWatcherIntervalMs: 0,
    });
    try {
      await app.inject({ method: "GET", url: "/api/wx/list" });
      await app.inject({ method: "GET", url: "/api/app/device_name" });
      const logsRes = await app.inject({
        method: "GET",
        url: "/api/app/logs?level=all&source=all&limit=50",
      });
      assert.equal(logsRes.statusCode, 200);
      const body = logsRes.json() as {
        code: number;
        logs: Array<{ source: string; message: string }>;
      };
      assert.equal(body.code, 1);
      assert.ok(body.logs.some((l) => l.source === "app" && l.message.includes("业务服务已启动")));
      assert.ok(body.logs.some((l) => l.source === "api" && l.message.includes("/api/app/device_name")));
      assert.equal(
        body.logs.some((l) => l.source === "api" && l.message.includes("/api/wx/list")),
        false
      );
    } finally {
      await app.close();
      store.close();
    }
  });
});
