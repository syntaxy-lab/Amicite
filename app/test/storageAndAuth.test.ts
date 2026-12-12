import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AccountAuthManager } from "../src/auth/accountAuth.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { OldPasswordError } from "../src/db/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SqliteStore & AccountDb", () => {
  it("manages passwords, KV pairs, accounts, messages, FTS search, and stars", () => {
    const dir = makeTempDir();
    const store = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      const wxid = "wxid_alice";
      store.upsertAccountProfile({
        wxid,
        nickname: "Alice",
        alias: "alice",
        head: "",
        status: 1,
        created_at: "2026-01-01T00:00:00.000Z",
      });
      assert.equal(store.listUsers().length, 1);

      assert.equal(store.hasPassword(wxid), false);
      store.setPassword(wxid, "", "1234");
      assert.equal(store.hasPassword(wxid), true);
      assert.equal(store.verifyPassword(wxid, "1234"), true);
      assert.equal(store.verifyPassword(wxid, "0000"), false);
      assert.throws(() => store.setPassword(wxid, "wrong", "5678"), OldPasswordError);
      store.setPassword(wxid, "1234", "");
      assert.equal(store.hasPassword(wxid), false);

      store.setKV("k1", "v1");
      assert.equal(store.getKV("k1"), "v1");

      const accDb = store.openAccountDb(wxid);
      assert.ok(accDb);
      accDb.upsertSessions([
        {
          wxid: "wxid_bob",
          nickname: "Bob",
          contact_type: 1,
          isgroup: false,
        },
      ]);

      const inserted = accDb.upsertMessagesBatch(wxid, "wxid_bob", [
        {
          id: "m1",
          msg_type: 1,
          create_time: 1704038400,
          speak: "wxid_alice",
          speak_name: "Alice",
          content: "hello lanthanum backup",
        },
        {
          id: "m2",
          msg_type: 1,
          create_time: 1704038460,
          speak: "wxid_bob",
          speak_name: "Bob",
          content: "second message here",
        },
      ]);
      assert.equal(inserted, 2);
      // Duplicate insert should be ignored
      assert.equal(
        accDb.upsertMessagesBatch(wxid, "wxid_bob", [
          {
            id: "m1",
            msg_type: 1,
            create_time: 1704038400,
            speak: "wxid_alice",
            speak_name: "Alice",
            content: "hello lanthanum backup",
          },
        ]),
        0
      );

      const q1 = accDb.queryMessages("wxid_bob", { q: "lanthanum" });
      assert.equal(q1.total, 1);
      assert.equal(q1.chats[0]?.id, "m1");

      const starred = store.toggleStar(wxid, "wxid_bob", "m1");
      assert.equal(starred, true);
      assert.equal(accDb.getStarredSet("wxid_bob").has("m1"), true);

      const { analytics } = accDb.queryAnalytics();
      assert.equal(analytics.message_count, 2);
      assert.equal(analytics.session_count, 1);

      assert.equal(accDb.deleteMessage("wxid_bob", "m2"), true);
      assert.equal(accDb.queryMessages("wxid_bob").total, 1);
    } finally {
      store.close();
    }
  });

  it("analyzes user-sent behavior and content exclusively across groups, DMs, and yearly info", () => {
    const dir = makeTempDir();
    const me = "wxid_me";
    const base = 1704038400; // 2024-01-01 00:00:00 +08:00 (Monday)

    const store = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      store.upsertAccountProfile({
        wxid: me,
        nickname: "Me",
        alias: "me",
        head: "",
        status: 1,
        created_at: "2024-01-01T00:00:00.000Z",
      });

      const accDb = store.openAccountDb(me);
      assert.ok(accDb);
      accDb.upsertSessions([
        { wxid: "wxid_friend", nickname: "Friend", contact_type: 1, isgroup: false },
        { wxid: "g_active@chatroom", nickname: "ActiveGroup", contact_type: 2, isgroup: true },
        { wxid: "g_lurk@chatroom", nickname: "LurkGroup", contact_type: 2, isgroup: true },
        { wxid: "gh_news", nickname: "OfficialNews", contact_type: 20, isgroup: false },
      ]);

      // DM: user sends 2 text messages at 10:00 on Jan 1; friend sends 1 image at 02:00 on Jan 5
      accDb.upsertMessagesBatch(me, "wxid_friend", [
        {
          id: "dm1",
          msg_type: 1,
          create_time: base + 10 * 3600,
          speak: me,
          speak_name: "Me",
          content: "alphaProject kickoff",
        },
        {
          id: "dm2",
          msg_type: 1,
          create_time: base + 10 * 3600 + 60,
          speak: me,
          speak_name: "Me",
          content: "alphaProject notes",
        },
        {
          id: "dm3",
          msg_type: 3,
          create_time: base + 4 * 86400 + 2 * 3600,
          speak: "wxid_friend",
          speak_name: "Friend",
          content: "[图片]",
          file_size: 2_000_000,
        },
      ]);

      // ActiveGroup: user sends 1 text message at 23:30 on Jan 3; group mate sends 5 messages + 1 huge video at 04:40 on Jan 4
      accDb.upsertMessagesBatch(me, "g_active@chatroom", [
        {
          id: "ga1",
          msg_type: 1,
          create_time: base + 2 * 86400 + 23 * 3600 + 1800,
          speak: me,
          speak_name: "Me",
          content: "alphaProject groupSync",
        },
        ...Array.from({ length: 5 }, (_, idx) => ({
          id: `ga_other_${idx}`,
          msg_type: 1,
          create_time: base + 3 * 86400 + 4 * 3600 + idx * 60,
          speak: "wxid_other_member",
          speak_name: "OtherMember",
          content: "spamKeyword noisyGroupChat",
        })),
        {
          id: "ga_other_vid",
          msg_type: 43,
          create_time: base + 3 * 86400 + 4 * 3600 + 2400,
          speak: "wxid_other_member",
          speak_name: "OtherMember",
          content: "[视频]",
          file_size: 9_000_000,
        },
      ]);

      // LurkGroup: user sends 0 messages; others send 10 messages on Jan 6
      accDb.upsertMessagesBatch(
        me,
        "g_lurk@chatroom",
        Array.from({ length: 10 }, (_, idx) => ({
          id: `gl_${idx}`,
          msg_type: 1,
          create_time: base + 5 * 86400 + 3 * 3600 + idx * 30,
          speak: "wxid_stranger",
          speak_name: "Stranger",
          content: "lurkSpamTerm neverSpokenByMe",
        }))
      );

      // Official account: pushes article at 04:55 on Jan 7
      accDb.upsertMessagesBatch(me, "gh_news", [
        {
          id: "gh1",
          msg_type: 49,
          sub_type: "link",
          create_time: base + 6 * 86400 + 4 * 3600 + 3300,
          speak: "gh_news",
          speak_name: "OfficialNews",
          content: "officialPushArticle",
          file_size: 500_000,
        },
      ]);

      // Group scope check: only my sent message in g_active should drive behavior/content metrics
      const { analytics: groupStats } = accDb.queryAnalytics({ scope: "group", year: "2024" });
      assert.equal(groupStats.send_count, 1);
      assert.equal(groupStats.receive_count, 16);
      assert.equal(groupStats.active_days, 1);
      assert.equal(groupStats.avg_daily_messages, 1);
      assert.equal(groupStats.total_chars, "alphaProject groupSync".length);
      assert.equal(groupStats.total_media_bytes, 0);
      assert.equal(groupStats.peak_hour, 23);
      assert.deepEqual(
        groupStats.msg_type_breakdown.map((b) => ({ key: b.key, count: b.count })),
        [{ key: "text", count: 1 }]
      );
      assert.equal(
        groupStats.top_keywords.some((k) => k.word === "alphaProject" && k.count === 1),
        true
      );
      assert.equal(
        groupStats.top_keywords.some((k) => /spamKeyword|lurkSpamTerm/i.test(k.word)),
        false
      );
      // LurkGroup has sent=0 so it must NOT appear in top_sessions
      assert.deepEqual(
        groupStats.top_sessions.map((s) => s.wxid),
        ["g_active@chatroom"]
      );

      // All scope check
      const { analytics: allStats } = accDb.queryAnalytics({ scope: "all", year: "2024" });
      assert.equal(allStats.send_count, 3);
      assert.equal(allStats.active_days, 2);
      assert.equal(allStats.peak_hour, 10);
      assert.equal(
        allStats.total_chars,
        "alphaProject kickoff".length +
          "alphaProject notes".length +
          "alphaProject groupSync".length
      );
      assert.equal(allStats.total_media_bytes, 0);
      // Top sessions ranked by sent DESC (Friend: 2, ActiveGroup: 1), excluding LurkGroup & OfficialNews
      assert.deepEqual(
        allStats.top_sessions.map((s) => s.wxid),
        ["wxid_friend", "g_active@chatroom"]
      );

      // Yearly report check
      const yearly = accDb.queryYearlyInfo("2024");
      assert.ok(yearly);
      assert.equal(yearly.busiest_day?.date, "2024-01-01");
      assert.equal(yearly.busiest_day?.count, 2);
      assert.equal(yearly.latest_night_msg?.content, "alphaProject groupSync");
      assert.equal(yearly.latest_night_msg?.clock, "23:30");
      assert.equal(yearly.top_friend?.wxid, "wxid_friend");
      assert.equal(yearly.top_group?.wxid, "g_active@chatroom");
      assert.equal(yearly.monthly_counts[0]?.count, 3);

      // Simulate legacy DB before daily_stats_sent_schema migration
      accDb.db.exec("UPDATE daily_stats SET sent_char_count = 0, sent_media_bytes = 0");
      accDb.db.exec("DELETE FROM account_meta WHERE k = 'daily_stats_sent_schema'");
    } finally {
      store.close();
    }

    const reopenedStore = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      const reopenedDb = reopenedStore.openAccountDb(me);
      assert.ok(reopenedDb);
      const { analytics: migratedStats } = reopenedDb.queryAnalytics({
        scope: "all",
        year: "2024",
        refresh: true,
      });
      assert.equal(
        migratedStats.total_chars,
        "alphaProject kickoff".length +
          "alphaProject notes".length +
          "alphaProject groupSync".length
      );
      assert.equal(migratedStats.total_media_bytes, 0);

      // Deleting a sent message should decrement sent_char_count accurately
      assert.equal(reopenedDb.deleteMessage("wxid_friend", "dm2"), true);
      const { analytics: afterDelete } = reopenedDb.queryAnalytics({
        scope: "all",
        year: "2024",
      });
      assert.equal(afterDelete.send_count, 2);
      assert.equal(
        afterDelete.total_chars,
        "alphaProject kickoff".length + "alphaProject groupSync".length
      );
    } finally {
      reopenedStore.close();
    }
  });

  it("enriches empty message sender metadata from group_members, sessions & account_meta, hides 0-msg contacts from session list, and migrates #接龙", () => {
    const dir = makeTempDir();
    const me = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001";
    const groupWxid = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0001";
    const peerWxid = "cccccccccccccccccccccccccccccccccc0001";
    const store = SqliteStore.open(dir, { maxOpenAccounts: 2 });

    try {
      store.upsertAccountProfile({
        wxid: me,
        nickname: "Test User",
        alias: "test_alias_01",
        head: "https://example.com/me.jpg",
        status: 1,
      });
      const db = store.openAccountDb(me);
      db.setMetaEntries({
        account_wxid: me,
        account_nickname: "Test User",
        account_head: "https://example.com/me.jpg",
      });

      db.upsertSessions([
        {
          wxid: groupWxid,
          nickname: "测试群A",
          contact_type: 10,
          isgroup: true,
          gateway_member_count: 2,
        },
        {
          wxid: "wxid_zero_contact",
          nickname: "Empty Contact",
          contact_type: 1,
          isgroup: false,
        },
      ]);

      db.upsertGroupMembers(groupWxid, [
        {
          wxid: peerWxid,
          nickname: "测试成员A",
          display_name: "成员显示名A",
          head: "https://example.com/peer.jpg",
          role: "member",
        },
      ]);
      // Even if a subsequent friend_list sync passes member_count=2, group member_count must not downgrade
      db.upsertSessions([
        {
          wxid: groupWxid,
          nickname: "测试群A",
          contact_type: 10,
          isgroup: true,
          gateway_member_count: 2,
        },
      ]);

      db.upsertMessagesBatch(me, groupWxid, [
        {
          id: "m_peer",
          msg_type: 1,
          create_time: 1795589466,
          speak: peerWxid,
          speak_name: "",
          content: "hello group",
        },
        {
          id: "m_self",
          msg_type: 49,
          sub_type: "link",
          create_time: 1795589500,
          speak: me,
          speak_name: "",
          content: "#接龙\n1. 测试",
          link_title: "#接龙\n1. 测试",
        },
      ]);

      // Simulate legacy DB before chat_display_schema migration
      db.db.prepare("DELETE FROM account_meta WHERE k = 'chat_display_schema'").run();
    } finally {
      store.close();
    }

    const reopened = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      const db = reopened.openAccountDb(me);
      // Session list & summary should include only active sessions (exclude 0-msg contact)
      assert.equal(db.getContactsCount(), 2);
      assert.equal(db.getSummary().sessions_count, 1);
      const sessList = db.querySessionList({ page: 1, size: 50 });
      assert.equal(sessList.total, 1);
      assert.equal(sessList.sess[0].wxid, groupWxid);
      assert.equal(sessList.sess[0].member_count, 1);

      const q = db.queryMessages(groupWxid, { order: "asc" });
      assert.equal(q.total, 2);
      assert.equal(q.member_count, 1);
      // Enriched from group_members
      assert.equal(q.chats[0].speak_display, "成员显示名A");
      assert.equal(q.chats[0].speak_name, "测试成员A");
      assert.equal(q.chats[0].speak_head, "https://example.com/peer.jpg");
      // Enriched from account_meta + migrated #接龙 from link -> text
      assert.equal(q.chats[1].speak_name, "Test User");
      assert.equal(q.chats[1].speak_head, "https://example.com/me.jpg");
      assert.equal(q.chats[1].sub_type, undefined);
      assert.equal(q.type_counts.link, 0);
      assert.equal(q.type_counts.text, 2);

      // Verify repairMessagesMetadataBatch upgrades premature status=20 placeholders & empty speak_name
      db.upsertMessagesBatch(me, groupWxid, [
        {
          id: "m_loc_stale",
          msg_type: 48,
          create_time: 1795589600,
          speak: "wxid_ex_member",
          speak_name: "",
          content: "[消息]",
        },
      ]);
      assert.equal(db.sessionNeedsMetadataRepair(groupWxid), true);
      const repairedCount = db.repairMessagesMetadataBatch(groupWxid, [
        {
          id: "m_peer",
          msg_type: 1,
          create_time: 1795589466,
          speak: peerWxid,
          speak_name: "测试成员A",
          speak_display: "成员显示名A",
          speak_head: "https://example.com/peer.jpg",
          content: "hello group",
        },
        {
          id: "m_self",
          msg_type: 1,
          create_time: 1795589500,
          speak: me,
          speak_name: "Test User",
          speak_head: "https://example.com/me.jpg",
          content: "#接龙\n1. 测试",
        },
        {
          id: "m_loc_stale",
          msg_type: 48,
          create_time: 1795589600,
          speak: "wxid_ex_member",
          speak_name: "ExMember",
          speak_head: "https://example.com/ex.jpg",
          content: "测试大厦1号",
          location_label: "测试大厦1号",
          location_address: "测试路100号",
        },
      ]);
      assert.equal(repairedCount, 3);
      const afterRepair = db.queryMessages(groupWxid, { order: "asc" });
      const locRow = afterRepair.chats.find((c) => c.id === "m_loc_stale");
      assert.equal(locRow?.speak_name, "ExMember");
      assert.equal(locRow?.speak_head, "https://example.com/ex.jpg");
      assert.equal(locRow?.content, "测试大厦1号");
      assert.equal(afterRepair.chats.find((c) => c.id === "m_loc_stale")?.location_label, "测试大厦1号");
      assert.equal(db.sessionNeedsMetadataRepair(groupWxid), false);

      // Verify empty msg_type=47 night message never produces blank latest_night_msg.content
      const nightTs = 1788464565; // 2026-09-04 03:42:45 +08:00
      db.upsertMessagesBatch(me, groupWxid, [
        {
          id: "m_night_emoji",
          msg_type: 47,
          create_time: nightTs,
          speak: me,
          speak_name: "Test User",
          content: "",
        },
      ]);
      db.db.prepare("DELETE FROM account_meta WHERE k = 'empty_media_content_schema'").run();
    } finally {
      reopened.close();
    }

    const reopened2 = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      const db2 = reopened2.openAccountDb(me);
      const yearly = db2.queryYearlyInfo("2026");
      assert.ok(yearly?.latest_night_msg);
      assert.equal(yearly!.latest_night_msg!.content, "[动画表情]");
    } finally {
      reopened2.close();
    }
  });
});

describe("AccountAuthManager", () => {
  it("signs, verifies, and revokes unlock cookies and enforces rate limits", () => {
    const dir = makeTempDir();
    const store = SqliteStore.open(dir);
    try {
      const wxid = "wxid_locked";
      store.setPassword(wxid, "", "9999");
      const auth = new AccountAuthManager(store);

      const headers: Record<string, string> = {};
      let statusCode = 200;
      let sentBody: unknown;
      const makeReply = () =>
        ({
          header(name: string, val: string) {
            headers[name] = val;
            return this;
          },
          code(c: number) {
            statusCode = c;
            return this;
          },
          send(body: unknown) {
            sentBody = body;
            return this;
          },
        }) as unknown as FastifyReply;

      const unauthReq = { headers: {} } as FastifyRequest;
      assert.equal(auth.isUnlocked(unauthReq, wxid), false);
      assert.equal(auth.ensureAccess(unauthReq, makeReply(), wxid), false);
      assert.equal(statusCode, 401);
      assert.deepEqual((sentBody as { need_pwd: boolean }).need_pwd, true);

      auth.grantUnlockCookie(unauthReq, makeReply(), wxid);
      const cookiePair = headers["Set-Cookie"]!.split(";")[0];
      const authedReq = { headers: { cookie: cookiePair } } as FastifyRequest;
      assert.equal(auth.isUnlocked(authedReq, wxid), true);

      // Tampered cookie should fail verification
      const tamperedReq = {
        headers: { cookie: `${cookiePair}tampered` },
      } as FastifyRequest;
      assert.equal(auth.isUnlocked(tamperedReq, wxid), false);

      auth.revokeUnlockCookie(authedReq, makeReply(), wxid);
      const revokedPair = headers["Set-Cookie"]!.split(";")[0];
      assert.equal(auth.isUnlocked({ headers: { cookie: revokedPair } } as FastifyRequest, wxid), false);

      for (let i = 0; i < 5; i++) {
        assert.equal(auth.checkRateLimit("127.0.0.1", wxid).allowed, true);
        auth.recordFailure("127.0.0.1", wxid);
      }
      assert.equal(auth.checkRateLimit("127.0.0.1", wxid).allowed, false);
      auth.clearFailures("127.0.0.1", wxid);
      assert.equal(auth.checkRateLimit("127.0.0.1", wxid).allowed, true);

      const malformedReq = {
        headers: {
          cookie: "__proto__=polluted; constructor=bad; amicite_unlock_%E0%A4%A=broken; a=%ZZ",
        },
      } as FastifyRequest;
      assert.equal(auth.isUnlocked(malformedReq, wxid), false);
    } finally {
      store.close();
    }
  });

  it("enforces password set rate limits, cross-origin CSRF protection, locked logout/disconnect auth, and forbidden paths over HTTP", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const webDir = path.join(dir, "web");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });
    const store = SqliteStore.open(dataDir);
    const { buildServer } = await import("../src/api/server.js");
    const app = await buildServer(
      {
        addr: "127.0.0.1:0",
        host: "127.0.0.1",
        port: 0,
        webDir,
        dataDir,
        version: "1.1.0",
        mediaCacheDir: path.join(dataDir, "media_cache"),
        mediaCacheMaxMb: 16,
      },
      store,
      { enableAccessLog: false }
    );

    try {
      const wxid = "wxid_sec_guard";
      store.upsertAccountProfile({ wxid, nickname: "SecGuard", status: 1 });
      store.setPassword(wxid, "", "123456");

      const csrfRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        headers: {
          host: "localhost:20385",
          origin: "https://evil.example.com",
        },
        payload: { action: "valid", w: wxid, pwd: "123456" },
      });
      assert.equal(csrfRes.statusCode, 403);
      assert.equal(csrfRes.json().error_code, "CROSS_ORIGIN_FORBIDDEN");

      const sameOriginCheck = await app.inject({
        method: "POST",
        url: "/api/pwd",
        headers: {
          host: "localhost:20385",
          origin: "http://localhost:20385",
        },
        payload: { action: "have", w: wxid },
      });
      assert.equal(sameOriginCheck.statusCode, 200);
      assert.equal(sameOriginCheck.json().isok, true);

      const unknownActionRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { action: "verify", w: wxid, pwd1: "123456" },
      });
      assert.equal(unknownActionRes.statusCode, 400);
      assert.equal(store.hasPassword(wxid), true);

      const missingPwd2Res = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { action: "set", w: wxid, pwd1: "123456" },
      });
      assert.equal(missingPwd2Res.statusCode, 400);
      assert.equal(missingPwd2Res.json().error_code, "MISSING_NEW_PASSWORD");
      assert.equal(store.hasPassword(wxid), true);

      const logoutLocked = await app.inject({
        method: "POST",
        url: "/api/wx/logout",
        payload: { w: wxid },
      });
      assert.equal(logoutLocked.statusCode, 401);
      assert.equal(logoutLocked.json().need_pwd, true);

      const disconnectLocked = await app.inject({
        method: "POST",
        url: "/api/wx/disconnect",
        payload: { w: wxid },
      });
      assert.equal(disconnectLocked.statusCode, 401);

      const shortPwdRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { action: "set", w: wxid, pwd1: "123456", pwd2: "12" },
      });
      assert.equal(shortPwdRes.statusCode, 400);

      for (let i = 0; i < 5; i += 1) {
        const wrongSet = await app.inject({
          method: "POST",
          url: "/api/pwd",
          payload: { action: "set", w: wxid, pwd1: "wrong_old", pwd2: "654321" },
        });
        assert.equal(wrongSet.statusCode, 200);
        assert.equal(wrongSet.json().isok, false);
      }
      const lockedOutSet = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { action: "set", w: wxid, pwd1: "123456", pwd2: "654321" },
      });
      assert.equal(lockedOutSet.statusCode, 429);

      for (const badPath of [
        "/opt/amicite",
        path.join(dataDir, "app_update"),
        webDir,
      ]) {
        const folderRes = await app.inject({
          method: "GET",
          url: `/api/app/folders?path=${encodeURIComponent(badPath)}`,
        });
        assert.equal(folderRes.statusCode, 403);

        const storageRes = await app.inject({
          method: "POST",
          url: "/api/app/storage_path",
          payload: { path: badPath },
        });
        assert.equal(storageRes.statusCode, 403);
      }

      // Root `/` is browsable read-only for selecting mounted NAS/user paths,
      // while setting `/` itself as writable storage_path remains forbidden.
      const rootFolderRes = await app.inject({
        method: "GET",
        url: "/api/app/folders?p=%2F",
      });
      assert.equal(rootFolderRes.statusCode, 200);
      assert.equal(rootFolderRes.json().code, 1);
      assert.equal(rootFolderRes.json().path, "/");
      assert.ok(Array.isArray(rootFolderRes.json().roots));
      assert.ok(rootFolderRes.json().roots.includes(path.resolve(dataDir)));

      const rootStorageRes = await app.inject({
        method: "POST",
        url: "/api/app/storage_path",
        payload: { path: "/" },
      });
      assert.equal(rootStorageRes.statusCode, 403);

      // Ordinary directories outside internal app folders (e.g. /etc) are not blocked by OS prefix rules
      const etcFolderRes = await app.inject({
        method: "GET",
        url: "/api/app/folders?p=%2Fetc",
      });
      assert.equal(etcFolderRes.statusCode, 200);
      assert.equal(etcFolderRes.json().code, 1);
    } finally {
      await app.close();
      store.close();
    }
  });
});

describe("AccountDb date and date-range message queries", () => {
  it("filters session messages by exact date, dateStart/dateEnd range, and returns active dates", () => {
    const dir = makeTempDir();
    const store = SqliteStore.open(dir);
    try {
      const wxid = "wxid_date_test";
      const sess = "wxid_peer";
      store.upsertAccountProfile({ wxid, nickname: "Me" });
      const accDb = store.openAccountDb(wxid);
      accDb.upsertSessions([{ wxid: sess, nickname: "Peer", isgroup: false, contact_type: 1 }]);

      // UTC+8 timestamps:
      // 2025-05-01 10:00+08:00, 2025-05-03 12:00+08:00, 2025-05-05 23:30+08:00
      const t1 = Math.floor(Date.parse("2025-05-01T10:00:00+08:00") / 1000);
      const t2 = Math.floor(Date.parse("2025-05-03T12:00:00+08:00") / 1000);
      const t3 = Math.floor(Date.parse("2025-05-05T23:30:00+08:00") / 1000);

      accDb.upsertMessagesBatch(wxid, sess, [
        { id: "m1", msg_type: 1, create_time: t1, speak: wxid, content: "day1" },
        { id: "m2", msg_type: 1, create_time: t2, speak: sess, content: "day3" },
        { id: "m3", msg_type: 1, create_time: t3, speak: wxid, content: "day5" },
      ]);

      const dates = accDb.querySessionDates(sess);
      assert.deepEqual(dates, [
        { date: "2025-05-05", count: 1 },
        { date: "2025-05-03", count: 1 },
        { date: "2025-05-01", count: 1 },
      ]);

      const single = accDb.queryMessages(sess, { date: "2025-05-03" });
      assert.equal(single.total, 1);
      assert.deepEqual(
        single.chats.map((m) => m.id),
        ["m2"]
      );

      const sameStartEnd = accDb.queryMessages(sess, {
        dateStart: "2025-05-05",
        dateEnd: "2025-05-05",
      });
      assert.equal(sameStartEnd.total, 1);
      assert.deepEqual(
        sameStartEnd.chats.map((m) => m.id),
        ["m3"]
      );

      const range = accDb.queryMessages(sess, {
        dateStart: "2025-05-01",
        dateEnd: "2025-05-03",
      });
      assert.equal(range.total, 2);
      assert.deepEqual(
        range.chats.map((m) => m.id),
        ["m1", "m2"]
      );

      const emptyRange = accDb.queryMessages(sess, {
        dateStart: "2025-05-10",
        dateEnd: "2025-05-12",
      });
      assert.equal(emptyRange.total, 0);
      assert.deepEqual(emptyRange.chats, []);
    } finally {
      store.close();
    }
  });

  it("reconciles poisoned group/personal session types on migration and prevents re-poisoning on upsertSessions", () => {
    const dir = makeTempDir();
    const me = "wxid_me_reconcile";
    const openimWxid = "10000000000000002@openim";
    const teacherWxid = "wxid_teacher";
    const customPersonalWxid = "test_openim_user_1";
    const wecomGroupWxid = "99999@im.chatroom";
    const realHexGroupWxid = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0001";
    const groupMemberWxid = "wxid_member_1";

    const store = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      store.upsertAccountProfile({ wxid: me, nickname: "Me" });
      const db = store.openAccountDb(me);
      db.upsertSessions([
        { wxid: openimWxid, nickname: "机构-测试联系人A", contact_type: 1, isgroup: false },
        { wxid: teacherWxid, nickname: "测试联系人B", contact_type: 1, isgroup: false },
        { wxid: customPersonalWxid, nickname: "测试联系人A", contact_type: 1, isgroup: false },
        { wxid: wecomGroupWxid, nickname: "企微项目群", contact_type: 2, isgroup: true },
        { wxid: realHexGroupWxid, nickname: "真实十六进制群", contact_type: 10, isgroup: true },
      ]);
      db.upsertGroupMembers(realHexGroupWxid, [
        { wxid: groupMemberWxid, nickname: "成员1", role: "member" },
      ]);

      const t = 1780000000;
      db.upsertMessagesBatch(me, openimWxid, [
        { id: "om1", msg_type: 1, create_time: t, speak: me, content: "hi teacher" },
        { id: "om2", msg_type: 1, create_time: t + 1, speak: openimWxid, content: "hello" },
      ]);
      db.upsertMessagesBatch(me, teacherWxid, [
        { id: "tm1", msg_type: 1, create_time: t + 2, speak: me, content: "hi" },
        { id: "tm2", msg_type: 1, create_time: t + 3, speak: teacherWxid, content: "ok" },
      ]);
      db.upsertMessagesBatch(me, customPersonalWxid, [
        { id: "cm1", msg_type: 1, create_time: t + 4, speak: me, content: "请问报考" },
        { id: "cm2", msg_type: 1, create_time: t + 5, speak: customPersonalWxid, content: "收到" },
      ]);
      db.upsertMessagesBatch(me, wecomGroupWxid, [
        { id: "wg1", msg_type: 1, create_time: t + 6, speak: me, content: "大家好" },
        { id: "wg2", msg_type: 1, create_time: t + 7, speak: openimWxid, content: "收到" },
      ]);
      db.upsertMessagesBatch(me, realHexGroupWxid, [
        { id: "hg1", msg_type: 1, create_time: t + 8, speak: me, content: "群消息" },
        { id: "hg2", msg_type: 1, create_time: t + 9, speak: groupMemberWxid, content: "收到" },
      ]);

      // Simulate poisoned legacy DB state before session_type_schema migration
      db.db
        .prepare("UPDATE sessions SET isgroup = 1, contact_type = 10 WHERE wxid IN (?, ?)")
        .run(openimWxid, customPersonalWxid);
      db.db
        .prepare("UPDATE sessions SET isgroup = 1, contact_type = 2 WHERE wxid = ?")
        .run(teacherWxid);
      db.db
        .prepare("UPDATE sessions SET isgroup = 0, contact_type = 1 WHERE wxid = ?")
        .run(wecomGroupWxid);
      db.db.prepare("DELETE FROM account_meta WHERE k = 'session_type_schema'").run();
      // Prime stale analytics cache before migration
      db.queryAnalytics({ year: "all", scope: "all" });
    } finally {
      store.close();
    }

    const reopened = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      const db = reopened.openAccountDb(me);
      const openimRow = db.getSessionRow(openimWxid);
      const teacherRow = db.getSessionRow(teacherWxid);
      const customRow = db.getSessionRow(customPersonalWxid);
      const wecomGroupRow = db.getSessionRow(wecomGroupWxid);
      const hexGroupRow = db.getSessionRow(realHexGroupWxid);

      assert.equal(openimRow?.isgroup, 0);
      assert.equal(openimRow?.contact_type, 4);
      assert.equal(teacherRow?.isgroup, 0);
      assert.equal(teacherRow?.contact_type, 1);
      assert.equal(customRow?.isgroup, 0);
      assert.equal(customRow?.contact_type, 1);
      assert.equal(wecomGroupRow?.isgroup, 1);
      assert.equal(wecomGroupRow?.contact_type, 2);
      assert.equal(hexGroupRow?.isgroup, 1);

      const dmSess = db.querySessionList({ page: 1, size: 50, type: "dm" });
      assert.deepEqual(
        dmSess.sess.map((s) => s.wxid).sort(),
        [openimWxid, customPersonalWxid, teacherWxid].sort()
      );
      const groupSess = db.querySessionList({ page: 1, size: 50, type: "group" });
      assert.deepEqual(
        groupSess.sess.map((s) => s.wxid).sort(),
        [wecomGroupWxid, realHexGroupWxid].sort()
      );

      const { analytics } = db.queryAnalytics({ year: "all", scope: "all" });
      assert.equal(analytics.group_count, 2);
      const groupTop = analytics.top_sessions.filter((s) => s.isgroup).map((s) => s.wxid);
      assert.deepEqual(groupTop.sort(), [wecomGroupWxid, realHexGroupWxid].sort());

      // Calling upsertSessions with anomalous contact_type 2/10 and isgroup=false must NOT re-poison
      db.upsertSessions([
        { wxid: openimWxid, nickname: "机构-测试联系人A", contact_type: 10, isgroup: false },
        { wxid: teacherWxid, nickname: "测试联系人B", contact_type: 2, isgroup: false },
        { wxid: customPersonalWxid, nickname: "测试联系人A", contact_type: 2, isgroup: false },
      ]);
      assert.equal(db.getSessionRow(openimWxid)?.isgroup, 0);
      assert.equal(db.getSessionRow(openimWxid)?.contact_type, 4);
      assert.equal(db.getSessionRow(teacherWxid)?.isgroup, 0);
      assert.equal(db.getSessionRow(teacherWxid)?.contact_type, 1);
      assert.equal(db.getSessionRow(customPersonalWxid)?.isgroup, 0);
      assert.equal(db.getSessionRow(customPersonalWxid)?.contact_type, 1);
    } finally {
      reopened.close();
    }
  });

  it("purges stray group_members for @openim/@kefu.openim/@stranger and re-migrates session_type_schema v1 to v2", () => {
    const dir = makeTempDir();
    const me = "wxid_me_reconcile_v2";
    const openimWxid = "10000000000000001@openim";
    const kefuWxid = "kf_1001@kefu.openim";
    const strangerWxid = "v3_abc@stranger";
    const realGroupWxid = "real_room@chatroom";

    const store = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      store.upsertAccountProfile({ wxid: me, nickname: "Me" });
      const db = store.openAccountDb(me);
      db.upsertSessions([
        { wxid: openimWxid, nickname: "测试企业联系人", contact_type: 4, isgroup: false },
        { wxid: kefuWxid, nickname: "客服", contact_type: 4, isgroup: false },
        { wxid: strangerWxid, nickname: "陌生人", contact_type: 1, isgroup: false },
        { wxid: realGroupWxid, nickname: "真实群", contact_type: 2, isgroup: true },
      ]);
      const t = 1780001000;
      db.upsertMessagesBatch(me, openimWxid, [
        { id: "ax1", msg_type: 1, create_time: t, speak: openimWxid, content: "Hey 测试客户" },
        { id: "ax2", msg_type: 1, create_time: t + 1, speak: me, content: "收到" },
      ]);
      db.upsertMessagesBatch(me, kefuWxid, [
        { id: "kf1", msg_type: 1, create_time: t + 2, speak: kefuWxid, content: "您好" },
      ]);
      db.upsertMessagesBatch(me, strangerWxid, [
        { id: "st1", msg_type: 1, create_time: t + 3, speak: strangerWxid, content: "你好" },
      ]);
      db.upsertGroupMembers(realGroupWxid, [{ wxid: me, nickname: "Me", role: "member" }]);

      // Simulate legacy v1 migrated DB with poisoned flags and stray group_members rows
      db.db
        .prepare("UPDATE sessions SET isgroup = 1, contact_type = 2, member_count = 2 WHERE wxid IN (?, ?, ?)")
        .run(openimWxid, kefuWxid, strangerWxid);
      db.db
        .prepare(
          "INSERT INTO group_members (sess_wxid, wxid, nickname, display_name, head, role, message_count) VALUES (?, ?, '测试企业联系人', '', '', 'member', 1)"
        )
        .run(openimWxid, openimWxid);
      db.db
        .prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('session_type_schema', '1')")
        .run();
    } finally {
      store.close();
    }

    const reopened = SqliteStore.open(dir, { maxOpenAccounts: 2 });
    try {
      const db = reopened.openAccountDb(me);
      const schemaRow = db.db
        .prepare("SELECT v FROM account_meta WHERE k = 'session_type_schema'")
        .get() as { v: string } | undefined;
      assert.equal(schemaRow?.v, "2");

      assert.equal(db.getSessionRow(openimWxid)?.isgroup, 0);
      assert.equal(db.getSessionRow(openimWxid)?.contact_type, 4);
      assert.equal(db.getSessionRow(kefuWxid)?.isgroup, 0);
      assert.equal(db.getSessionRow(kefuWxid)?.contact_type, 4);
      assert.equal(db.getSessionRow(strangerWxid)?.isgroup, 0);
      assert.equal(db.getSessionRow(strangerWxid)?.contact_type, 1);
      assert.equal(db.getSessionRow(realGroupWxid)?.isgroup, 1);

      const strayCount = db.db
        .prepare("SELECT COUNT(*) AS cnt FROM group_members WHERE sess_wxid = ?")
        .get(openimWxid) as { cnt: number };
      assert.equal(strayCount.cnt, 0);
      assert.deepEqual(db.queryGroupMembers(openimWxid), []);
      assert.deepEqual(db.queryGroupMembers(strangerWxid), []);
      assert.equal(db.queryGroupMembers(realGroupWxid).length, 1);

      // upsertGroupMembers must ignore definite personal wxids
      db.upsertGroupMembers(openimWxid, [{ wxid: openimWxid, nickname: "测试企业联系人", role: "member" }]);
      assert.deepEqual(db.queryGroupMembers(openimWxid), []);
    } finally {
      reopened.close();
    }
  });
});
