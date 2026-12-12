import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  defaultProtocolCandidates,
  detectDefaultLocalMediaDir,
  probeAutoProtocolUrl,
} from "../src/config.js";
import {
  computeLongestStreak,
  extractKeywordsFromTexts,
  sanitizeChatTextForKeywords,
} from "../src/db/accountAnalytics.js";
import {
  buildFtsTrigramQuery,
  buildSearchText,
  classifyMessageCategory,
  estimateMessageSize,
  formatDateTimeCN,
  formatDateYMD,
  formatSessionDisplayName,
  formatWechatXmlSummary,
  getBjtParts,
  hydrateMessageRow,
  isDefinitePersonalWxid,
  isGroupWxid,
  isOfficialAccountSession,
  isWecomWxid,
  messageTypeLabel,
  normalizeSessionClassification,
  parseDateEnd,
  parseDateStart,
  safeAccountDbRelativePath,
  serializeExtraFields,
  verifyPasswordHash,
  hashPassword,
  type RawMessageRow,
} from "../src/db/helpers.js";
import { normalizeProtocolSession } from "../src/transport/protocolNormalizers.js";
import type { StoredMessage } from "../src/db/types.js";

describe("db/helpers", () => {
  it("identifies official account sessions accurately", () => {
    assert.equal(isOfficialAccountSession({ isgroup: true, contact_type: 20 }), false);
    assert.equal(isOfficialAccountSession({ contact_type: 3 }), true);
    assert.equal(isOfficialAccountSession({ contact_type: 20 }), true);
    assert.equal(isOfficialAccountSession({ wxid: "gh_abcdef123456" }), true);
    assert.equal(isOfficialAccountSession({ alias: "mphelper" }), true);
    assert.equal(isOfficialAccountSession({ wxid: "wxid_normal", contact_type: 1 }), false);
  });

  it("classifies message categories and labels", () => {
    assert.equal(classifyMessageCategory({ msg_type: 1 }), "text");
    assert.equal(classifyMessageCategory({ msg_type: 3 }), "image");
    assert.equal(classifyMessageCategory({ msg_type: 34 }), "voice");
    assert.equal(classifyMessageCategory({ msg_type: 43 }), "video");
    assert.equal(classifyMessageCategory({ msg_type: 48 }), "location");
    assert.equal(classifyMessageCategory({ msg_type: 49, sub_type: "file" }), "file");
    assert.equal(classifyMessageCategory({ msg_type: 49, sub_type: "link" }), "link");
    assert.equal(classifyMessageCategory({ msg_type: 49, sub_type: "miniprogram" }), "link");
    assert.equal(classifyMessageCategory({ msg_type: 49, sub_type: "quote" }), "text");
    assert.equal(classifyMessageCategory({ msg_type: 49, sub_type: "transfer" }), "other");

    assert.equal(messageTypeLabel({ msg_type: 49, sub_type: "transfer" }), "转账");
    assert.equal(messageTypeLabel({ msg_type: 49, sub_type: "redpacket" }), "红包");
    assert.equal(messageTypeLabel({ msg_type: 3 }), "图片");
    assert.equal(messageTypeLabel({ msg_type: 99999 }), "其他");
  });

  it("estimates message sizes for text, explicit file size, and media defaults", () => {
    assert.equal(estimateMessageSize({ msg_type: 1, content: "hi" }), 162);
    assert.equal(estimateMessageSize({ msg_type: 3, content: "", file_size: 1234 }), 1234 + 160);
    assert.equal(estimateMessageSize({ msg_type: 3, content: "" }), 420_000);
    assert.equal(estimateMessageSize({ msg_type: 43, content: "" }), 3_200_000);
    assert.equal(estimateMessageSize({ msg_type: 34, content: "", duration: 5 }), 16_000);
  });

  it("formats BJT dates and parses date bounds in UTC+8", () => {
    // 2024-01-01 00:00:00 +08:00 == 2023-12-31 16:00:00 UTC == 1704038400
    const sec = 1704038400;
    const parts = getBjtParts(sec);
    assert.equal(parts.year, 2024);
    assert.equal(parts.month, 1);
    assert.equal(parts.day, 1);
    assert.equal(parts.hour, 0);
    assert.equal(parts.weekday, 1);
    assert.equal(formatDateYMD(sec), "2024-01-01");
    assert.equal(formatDateTimeCN(sec), "2024-01-01 00:00:00");

    assert.equal(parseDateStart("2024-01-01"), sec);
    assert.equal(parseDateEnd("2024-01-01"), sec + 86399);
    assert.equal(parseDateStart(""), null);
    assert.equal(parseDateStart("invalid-date"), null);
  });

  it("formats WeChat XML summaries for quotes and rich messages", () => {
    assert.equal(
      formatWechatXmlSummary('wxid_abc:\n<msg><img length="100" /></msg>', "张三"),
      "[图片]"
    );
    assert.equal(
      formatWechatXmlSummary('李四:\n<msg><videomsg /></msg>', "张三"),
      "李四: [视频]"
    );
    assert.equal(
      formatWechatXmlSummary(
        "<msg><appmsg><type>6</type><title><![CDATA[report & plan.pdf]]></title></appmsg></msg>"
      ),
      "[文件] report &amp; plan.pdf".replace("&amp;", "&")
    );
    assert.equal(
      formatWechatXmlSummary(
        '<msg><location poiname="静安寺" label="上海市" /></msg>'
      ),
      "[位置] 静安寺"
    );
    assert.equal(formatWechatXmlSummary("plain text"), "plain text");
  });

  it("builds search text omitting template placeholders and deduplicating fields", () => {
    const msg: StoredMessage = {
      id: "1",
      msg_type: 3,
      create_time: 1000,
      speak: "wxid_a",
      speak_name: "Alice",
      content: "[图片]",
      file_name: "photo.jpg",
      quote_content: "<msg><appmsg><type>5</type><title>Hello</title></appmsg></msg>",
    };
    assert.equal(buildSearchText(msg), "photo.jpg [链接] Hello");
  });

  it("round-trips StoredMessage extra fields through serializeExtraFields and hydrateMessageRow", () => {
    const original: StoredMessage = {
      id: "m1",
      msg_type: 49,
      sub_type: "link",
      create_time: 1704038400,
      speak: "wxid_1",
      speak_name: "Bob",
      content: "check this",
      link_title: "Example",
      link_url: "https://example.com",
      duration: 12,
      starred: true,
    };
    const extraJson = serializeExtraFields(original);
    const rawRow: RawMessageRow = {
      rowid: 7,
      sess_wxid: "wxid_chat",
      msg_id: "m1",
      msg_type: 49,
      sub_type: "link",
      category: "link",
      create_time: 1704038400,
      speak: "wxid_1",
      speak_name: "Bob",
      speak_display: "Bobby",
      speak_head: "",
      content: "check this",
      media_url: "",
      thumb_url: "",
      file_name: "",
      file_size: 0,
      starred: 1,
      extra_json: extraJson,
    };
    const hydrated = hydrateMessageRow(rawRow);
    assert.equal(hydrated.id, "m1");
    assert.equal(hydrated.rowid, 7);
    assert.equal(hydrated.link_title, "Example");
    assert.equal(hydrated.link_url, "https://example.com");
    assert.equal(hydrated.duration, 12);
    assert.equal(hydrated.starred, true);
  });

  it("generates safe account db paths, scrypt hashes, and FTS5 trigram queries", () => {
    const rel = safeAccountDbRelativePath("../evil:wxid");
    assert.match(rel, /^accounts\/evilwxid_[0-9a-f]{20}\.db$/);

    const hash = hashPassword("123456");
    assert.equal(verifyPasswordHash("123456", hash), true);
    assert.equal(verifyPasswordHash("654321", hash), false);
    assert.equal(verifyPasswordHash("123456", "plain"), false);
    assert.equal(verifyPasswordHash("a".repeat(500), hash), false);
    assert.throws(() => hashPassword("a".repeat(500)), /访问密码长度不能超过 256 个字符/);
    assert.equal(verifyPasswordHash("123456", "scrypt2$999999999$8$1$aa$bb"), false);

    assert.equal(
      formatWechatXmlSummary("<msg><appmsg><type>5</type><title>bad &#x110000; &#99999999;</title></appmsg></msg>"),
      "[链接] bad &#x110000; &#99999999;"
    );

    assert.equal(buildFtsTrigramQuery('  hello "world" ab '), '"hello" AND "world"');
    assert.equal(buildFtsTrigramQuery("ab c"), "");
  });

  it("sanitizes chat text, computes streaks, and extracts keywords", () => {
    assert.equal(sanitizeChatTextForKeywords("<msg><img /></msg>"), "");
    assert.equal(
      sanitizeChatTextForKeywords("hello https://example.com [图片] wxid_12345 world"),
      "hello       world"
    );
    assert.equal(computeLongestStreak(["2026-01-01", "2026-01-02", "2026-01-05", "2026-01-06", "2026-01-07"]), 3);
    const keywords = extractKeywordsFromTexts(["TypeScript clean code", "TypeScript refactoring"]);
    assert.equal(keywords[0]?.word, "TypeScript");
    assert.equal(keywords[0]?.count, 2);
  });

  it("auto-discovers local media dir and protocol gateway endpoint", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-cfg-"));
    const sharesDir = path.join(tmpDir, "shares");
    fs.mkdirSync(sharesDir, { recursive: true });
    try {
      assert.equal(
        detectDefaultLocalMediaDir([path.join(tmpDir, "missing"), sharesDir]),
        sharesDir
      );
      assert.equal(detectDefaultLocalMediaDir([path.join(tmpDir, "missing")]), "");

      assert.deepEqual(defaultProtocolCandidates(true), [
        "http://protocol:20365",
        "http://amicite-protocol:20365",
        "http://host.docker.internal:20390",
        "http://127.0.0.1:20390",
      ]);
      assert.deepEqual(defaultProtocolCandidates(false), [
        "http://127.0.0.1:20390",
        "http://localhost:20390",
      ]);

      const srv = http.createServer((req, res) => {
        if (req.url === "/api/wx/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: 1, users: [] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const addr = srv.address();
      assert.ok(addr && typeof addr === "object");
      const gatewayUrl = `http://127.0.0.1:${addr.port}`;
      try {
        const hit = await probeAutoProtocolUrl(["http://127.0.0.1:1", gatewayUrl], 500);
        assert.equal(hit, gatewayUrl);
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("classifies group vs personal wxids, normalizes session classification, and sanitizes protocol sessions", () => {
    assert.equal(isGroupWxid("12345@chatroom"), true);
    assert.equal(isGroupWxid("98765@im.chatroom"), true);
    assert.equal(isGroupWxid("12345@openim"), false);

    assert.equal(isWecomWxid("12345@openim"), true);
    assert.equal(isWecomWxid("kf_1@kefu.openim"), true);
    assert.equal(isWecomWxid(" 10000000000000001@openim "), true);
    assert.equal(isWecomWxid("wxid_abc"), false);

    assert.equal(isDefinitePersonalWxid("12345@openim"), true);
    assert.equal(isDefinitePersonalWxid("kf_1@kefu.openim"), true);
    assert.equal(isDefinitePersonalWxid("12345@app"), true);
    assert.equal(isDefinitePersonalWxid("s_123@stranger"), true);
    assert.equal(isDefinitePersonalWxid("wxid_teacher"), true);
    assert.equal(isDefinitePersonalWxid("gh_service"), true);
    assert.equal(isDefinitePersonalWxid("filehelper"), true);
    assert.equal(isDefinitePersonalWxid("mphelper"), true);
    assert.equal(isDefinitePersonalWxid("12345@chatroom"), false);

    assert.deepEqual(
      normalizeSessionClassification({ wxid: "123@chatroom", isgroup: false, contact_type: 1 }),
      { isgroup: true, contact_type: 2, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "999@im.chatroom", isgroup: false, contact_type: 1 }),
      { isgroup: true, contact_type: 2, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "123@openim", isgroup: true, contact_type: 10 }),
      { isgroup: false, contact_type: 4, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: " 10000000000000001@openim ", isgroup: true, contact_type: 2 }),
      { isgroup: false, contact_type: 4, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "kf_1@kefu.openim", isgroup: true, contact_type: 2 }),
      { isgroup: false, contact_type: 4, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "12345@app", isgroup: true, contact_type: 2 }),
      { isgroup: false, contact_type: 1, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "s_1@stranger", isgroup: true, contact_type: 2 }),
      { isgroup: false, contact_type: 1, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({
        wxid: "b".repeat(32),
        alias: "10000000000000001@openim",
        isgroup: true,
        contact_type: 2,
        hasGroupMeta: true,
      }),
      { isgroup: false, contact_type: 4, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "wxid_abc", isgroup: true, contact_type: 2 }),
      { isgroup: false, contact_type: 1, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "gh_123", isgroup: true, contact_type: 2 }),
      { isgroup: false, contact_type: 3, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "filehelper", isgroup: true, contact_type: 10 }),
      { isgroup: false, contact_type: 1, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "a".repeat(38), hasGroupMeta: true, contact_type: 1 }),
      { isgroup: true, contact_type: 2, isquit: false }
    );
    assert.deepEqual(
      normalizeSessionClassification({ wxid: "custom_alias", isgroup: false, contact_type: 2 }),
      { isgroup: false, contact_type: 1, isquit: false }
    );

    assert.equal(
      formatSessionDisplayName({ talker: "888@im.chatroom", isgroup: true }),
      "企微群聊 (888)"
    );

    const protoStringFalse = normalizeProtocolSession({
      wxid: "custom_user",
      nickname: "刘老师",
      isgroup: "false",
      contact_type: 2,
    });
    assert.equal(protoStringFalse.isgroup, false);
    assert.equal(protoStringFalse.contact_type, 1);

    const protoStringZero = normalizeProtocolSession({
      wxid: "custom_user2",
      isgroup: "0",
      contact_type: 10,
    });
    assert.equal(protoStringZero.isgroup, false);
    assert.equal(protoStringZero.contact_type, 1);

    const protoImChatroom = normalizeProtocolSession({
      wxid: "room9@im.chatroom",
      isgroup: false,
      contact_type: 1,
    });
    assert.equal(protoImChatroom.isgroup, true);
    assert.equal(protoImChatroom.contact_type, 2);

    const protoOpenim = normalizeProtocolSession({
      wxid: "ext_1@openim",
      isgroup: true,
      contact_type: 10,
    });
    assert.equal(protoOpenim.isgroup, false);
    assert.equal(protoOpenim.contact_type, 4);
  });
});
