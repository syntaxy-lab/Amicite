import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatRoute, parseRoute } from "../../client/src/lib/router.js";
import {
  buildMonthGrid,
  buildSessionDateLookup,
  buildYearHeatmapGrid,
  computeMonthPresetRange,
  findAdjacentActiveDate,
  formatDateFilterLabel,
  getDaysInMonth,
  getHeatmapLevel,
  getMondayWeekday,
  isSingleDateFilter,
  normalizeDateRange,
  parseYmd,
  shiftYearMonth,
  shiftYmd,
} from "../../client/src/lib/calendar.js";
import {
  classifyContactGroup,
  getContactDisplayName,
  getContactInitialLetter,
  groupContactsByAlphabet,
} from "../../client/src/lib/contactIndex.js";
import {
  filterChatSessions,
  getErrorMessage,
  getMessageSenderName,
  getSessionDisplayName,
  isGroupSession,
  isOfficialSession,
  isWecomContact,
  isWecomWxid,
  mergeUniqueByKey,
  normalizeDialogSession,
} from "../../client/src/lib/utils.js";
import { findWeChatEmojiByToken } from "../../client/src/lib/wechatEmoji.js";
import { RELEASE_NOTES, getReleaseNotesForVersion } from "../../client/src/lib/releaseNotes.js";

describe("client router", () => {
  it("parses and formats routes accurately", () => {
    assert.deepEqual(parseRoute("/"), { page: "backup" });
    assert.deepEqual(parseRoute("/logs/"), { page: "logs" });
    assert.deepEqual(parseRoute("/settings"), { page: "setting" });
    assert.deepEqual(parseRoute("/help"), { page: "help" });
    assert.deepEqual(parseRoute("/chat/wxid_a%20b", "?session=wxid_s"), {
      page: "chat",
      wxid: "wxid_a b",
      subTab: "messages",
      sessionWxid: "wxid_s",
    });
    assert.deepEqual(parseRoute("/chat/wxid_a/contacts"), {
      page: "chat",
      wxid: "wxid_a",
      subTab: "addressBook",
      sessionWxid: undefined,
    });
    assert.deepEqual(parseRoute("/chat/wxid_a/stats"), {
      page: "chat",
      wxid: "wxid_a",
      subTab: "statistics",
      sessionWxid: undefined,
    });

    assert.equal(
      formatRoute({ page: "chat", wxid: "wxid_a b", subTab: "messages", sessionWxid: "wxid_s" }),
      "/chat/wxid_a%20b?session=wxid_s"
    );
    assert.equal(formatRoute({ page: "setting" }), "/settings");
  });
});

describe("client contactIndex & utils", () => {
  it("classifies official, wecom, group, and personal contacts", () => {
    assert.equal(isOfficialSession({ wxid: "gh_123" }), true);
    assert.equal(isWecomWxid("123@openim"), true);
    assert.equal(isWecomWxid("kf_1@kefu.openim"), true);
    assert.equal(isWecomContact({ wxid: "123@openim" }), true);
    assert.equal(isWecomContact({ wxid: "kf_1@kefu.openim" }), true);
    assert.equal(isWecomContact({ wxid: "opaque_123", alias: "10000000000000001@openim", isgroup: true }), true);
    assert.equal(isGroupSession({ wxid: "123@chatroom", isgroup: false }), true);
    assert.equal(isGroupSession({ wxid: "999@im.chatroom", isgroup: false }), true);
    assert.equal(isGroupSession({ wxid: "123@openim", isgroup: true, contact_type: 10 }), false);
    assert.equal(isGroupSession({ wxid: "kf_1@kefu.openim", isgroup: true, contact_type: 2 }), false);
    assert.equal(isGroupSession({ wxid: "s_1@stranger", isgroup: true, contact_type: 2 }), false);
    assert.equal(isGroupSession({ wxid: "opaque_123", alias: "10000000000000001@openim", isgroup: true }), false);
    assert.equal(isGroupSession({ wxid: "wxid_p", isgroup: false, contact_type: 2 }), false);
    assert.equal(classifyContactGroup({ wxid: "123@chatroom", isgroup: true }), "group");
    assert.equal(classifyContactGroup({ wxid: "999@im.chatroom", isgroup: false, contact_type: 1 }), "group");
    assert.equal(classifyContactGroup({ wxid: "123@openim", isgroup: true, contact_type: 10 }), "wecom");
    assert.equal(classifyContactGroup({ wxid: "kf_1@kefu.openim", isgroup: true, contact_type: 2 }), "wecom");
    assert.equal(classifyContactGroup({ wxid: "opaque_123", alias: "10000000000000001@openim", isgroup: true }), "wecom");
    assert.equal(classifyContactGroup({ wxid: "wxid_p", isgroup: false, contact_type: 2 }), "personal");
    assert.equal(classifyContactGroup({ wxid: "gh_123" }), "official");
    assert.equal(classifyContactGroup({ wxid: "a", company: "Acme" }), "wecom");
    assert.equal(classifyContactGroup({ wxid: "wxid_p", contact_type: 1 }), "personal");
  });

  it("computes initials, polyphones, and alphabetical groups", () => {
    assert.equal(getContactInitialLetter("曾先生"), "Z");
    assert.equal(getContactInitialLetter("Alice"), "A");
    assert.equal(getContactInitialLetter("123"), "#");
    assert.equal(getContactDisplayName({ wxid: "w1", nickname: "Nick", remark: "Remark" }), "Remark");

    const grouped = groupContactsByAlphabet([
      { wxid: "1", nickname: "Bob" },
      { wxid: "2", nickname: "Alice" },
      { wxid: "3", nickname: "999" },
    ]);
    assert.deepEqual(
      grouped.map((g) => g.letter),
      ["A", "B", "#"]
    );
  });

  it("resolves sender/session names, filters sessions, deduplicates lists, and formats errors", () => {
    assert.equal(getMessageSenderName({ speak_display: "Display", speak: "w1" }), "Display");
    assert.equal(
      getMessageSenderName({ speak: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0001" }),
      "群成员 (0001)"
    );
    assert.equal(getMessageSenderName({}), "未知");
    assert.equal(getSessionDisplayName({ wxid: "w1", nickname: "Nick" }), "Nick");

    const sessions = [
      { wxid: "u1", nickname: "Alice", isgroup: false, contact_type: 1, starred_count: 1 },
      { wxid: "ext_1@openim", nickname: "WeCom Teacher", isgroup: true, contact_type: 10 },
      { wxid: "kf_1@kefu.openim", nickname: "WeCom KF", isgroup: true, contact_type: 2 },
      { wxid: "s_1@stranger", nickname: "Stranger", isgroup: true, contact_type: 2 },
      { wxid: "opaque_openim", alias: "10000000000000001@openim", nickname: "测试联系人A", isgroup: true, contact_type: 2 },
      { wxid: "g1@chatroom", nickname: "Team", isgroup: true, contact_type: 2 },
      { wxid: "g2@im.chatroom", nickname: "WeCom Group", isgroup: false, contact_type: 1 },
      { wxid: "gh_news", nickname: "News", isgroup: false, contact_type: 20 },
    ];
    assert.deepEqual(
      filterChatSessions(sessions, "all", "").map((s) => s.wxid),
      ["u1", "ext_1@openim", "kf_1@kefu.openim", "s_1@stranger", "opaque_openim", "g1@chatroom", "g2@im.chatroom"]
    );
    assert.deepEqual(
      filterChatSessions(sessions, "dm", "").map((s) => s.wxid),
      ["u1", "ext_1@openim", "kf_1@kefu.openim", "s_1@stranger", "opaque_openim"]
    );
    assert.deepEqual(
      filterChatSessions(sessions, "group", "").map((s) => s.wxid),
      ["g1@chatroom", "g2@im.chatroom"]
    );
    assert.deepEqual(
      filterChatSessions(sessions, "official", "").map((s) => s.wxid),
      ["gh_news"]
    );
    assert.deepEqual(
      filterChatSessions(sessions, "starred", "ali").map((s) => s.wxid),
      ["u1"]
    );

    assert.deepEqual(
      normalizeDialogSession({ wxid: "g2@im.chatroom", isgroup: false }, 0),
      {
        id: "g2@im.chatroom",
        title: "企微群聊 (g2)",
        head: "",
        isGroup: true,
        messageCount: 0,
        sizeBytes: 0,
      }
    );
    assert.equal(
      normalizeDialogSession({ wxid: "ext_1@openim", nickname: "Teacher", isgroup: true }, 1).isGroup,
      false
    );

    const merged = mergeUniqueByKey(
      [{ id: "1" }, { id: "2" }],
      [{ id: "2" }, { id: "3" }],
      (x) => x.id
    );
    assert.deepEqual(
      merged.map((x) => x.id),
      ["1", "2", "3"]
    );

    assert.equal(getErrorMessage(new Error("boom"), "fallback"), "boom");
    assert.equal(getErrorMessage(null, "fallback"), "fallback");
  });
});

describe("client calendar utilities", () => {
  it("parses dates, handles leap years, shifts months/days, and builds 42-cell Monday-first grids", () => {
    assert.deepEqual(parseYmd("2024-02-29"), { year: 2024, month: 2, day: 29 });
    assert.equal(parseYmd("2025-02-29"), null);
    assert.equal(parseYmd("invalid"), null);

    assert.equal(getDaysInMonth(2024, 2), 29);
    assert.equal(getDaysInMonth(2025, 2), 28);
    assert.equal(getMondayWeekday(2026, 12, 7), 1); // 2026-12-07 is Monday

    assert.deepEqual(shiftYearMonth(2026, 1, -1), { year: 2025, month: 12 });
    assert.deepEqual(shiftYearMonth(2026, 12, 1), { year: 2027, month: 1 });
    assert.equal(shiftYmd("2026-03-01", -1), "2026-02-28");

    const grid = buildMonthGrid(2026, 12);
    assert.equal(grid.length, 42);
    assert.equal(grid[0].ymd, "2026-11-30"); // Monday before Dec 1 (Tue)
    assert.equal(grid[0].inCurrentMonth, false);
    assert.equal(grid[1].ymd, "2026-12-01");
    assert.equal(grid[1].inCurrentMonth, true);
    assert.equal(grid[31].ymd, "2026-12-31");
  });

  it("normalizes date ranges, computes presets, and navigates adjacent active dates", () => {
    assert.deepEqual(normalizeDateRange("2026-12-10", "2026-12-01"), {
      start: "2026-12-01",
      end: "2026-12-10",
    });
    assert.equal(isSingleDateFilter({ start: "2026-12-05", end: "2026-12-05" }), true);
    assert.equal(isSingleDateFilter({ start: "2026-12-01", end: "2026-12-05" }), false);
    assert.equal(formatDateFilterLabel({ start: "2026-12-05", end: "2026-12-05" }), "2026-12-05");
    assert.equal(
      formatDateFilterLabel({ start: "2026-12-01", end: "2026-12-05" }),
      "2026-12-01 ~ 2026-12-05"
    );
    assert.deepEqual(computeMonthPresetRange(2024, 2), {
      start: "2024-02-01",
      end: "2024-02-29",
    });

    const dates = [
      { date: "2026-12-07", count: 12 },
      { date: "2026-12-05", count: 4 },
      { date: "2026-11-30", count: 8 },
      { date: "2026-11-10", count: 0 },
    ];
    assert.equal(findAdjacentActiveDate(dates, "2026-12-05", "prev"), "2026-11-30");
    assert.equal(findAdjacentActiveDate(dates, "2026-12-05", "next"), "2026-12-07");
    assert.equal(findAdjacentActiveDate(dates, "2026-11-30", "prev"), null);
    assert.equal(findAdjacentActiveDate(dates, "2026-12-07", "next"), null);

    const lookup = buildSessionDateLookup(dates);
    assert.equal(lookup.countByDate.get("2026-12-07"), 12);
    assert.equal(lookup.countByDate.has("2026-11-10"), false);
    assert.equal(lookup.countByYm.get("2026-12"), 16);
    assert.equal(lookup.countByYear.get(2026), 24);
    assert.equal(lookup.latestDate, "2026-12-07");
    assert.equal(lookup.earliestDate, "2026-11-30");
    assert.equal(lookup.maxCount, 12);

    assert.equal(getHeatmapLevel(0, 100), 0);
    assert.equal(getHeatmapLevel(5, 100), 1);
    assert.equal(getHeatmapLevel(25, 100), 2);
    assert.equal(getHeatmapLevel(50, 100), 3);
    assert.equal(getHeatmapLevel(80, 100), 4);

    const leapGrid = buildYearHeatmapGrid(2024);
    const totalLeapDays = leapGrid.weeks
      .flat()
      .filter((c) => c !== null).length;
    assert.equal(totalLeapDays, 366);
    assert.equal(leapGrid.monthLabels.length, 12);
  });

  it("resolves WeChat emoji tokens across canonical codes, English aliases, and legacy codes", () => {
    assert.equal(findWeChatEmojiByToken("[Facepalm]")?.id, "055");
    assert.equal(findWeChatEmojiByToken("[捂脸]")?.id, "055");
    assert.equal(findWeChatEmojiByToken("[Doge]")?.id, "066");
    assert.equal(findWeChatEmojiByToken("/::)")?.id, "001");
    assert.equal(findWeChatEmojiByToken("[NotAnEmoji]"), null);
  });

  it("resolves local release notes by exact version, prefixed version, and fallback", () => {
    assert.ok(RELEASE_NOTES.length >= 5);
    const v9 = getReleaseNotesForVersion("v1.1.9+abc1234");
    assert.equal(v9.exactMatch, true);
    assert.equal(v9.current.version, "1.1.9");
    assert.ok(v9.current.changes.length >= 3);
    assert.ok(v9.history.every((item) => item.version !== "1.1.9"));

    const fallback = getReleaseNotesForVersion("9.9.9");
    assert.equal(fallback.exactMatch, false);
    assert.equal(fallback.current.version, RELEASE_NOTES[0].version);
  });
});
