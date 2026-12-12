import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useChatMessages } from "@/components/chat/hooks/useChatMessages";
import { useChatSessions } from "@/components/chat/hooks/useChatSessions";
import { useChatWorkbenchDialogs } from "@/components/chat/hooks/useChatWorkbenchDialogs";
import { useContactsDirectory } from "@/components/chat/hooks/useContactsDirectory";
import {
  formatSelectedMessagesText,
  toggleSetMember,
  useSelection,
} from "@/components/chat/hooks/useSelection";
import { useSessionInspector } from "@/components/chat/hooks/useSessionInspector";
import { api } from "@/lib/api";
import { MSG_TYPE } from "@/lib/constants";
import type { ChatSubTab } from "@/lib/router";
import type { ChatMessage, ChatSession, GroupMemberItem } from "@/types/amicite";
import { ensureTestDom } from "./setupDom";

before(() => {
  ensureTestDom();
});

afterEach(() => {
  cleanup();
});

describe("useSelection custom hook", () => {
  it("starts with selectMode disabled and an empty selection set", () => {
    const { result } = renderHook(() => useSelection());
    assert.equal(result.current.selectMode, false);
    assert.equal(result.current.selectedMsgIds.size, 0);
  });

  it("handles mode toggling, message selection/deselection, and clearing", () => {
    const { result } = renderHook(() => useSelection());
    act(() => {
      result.current.toggleSelectMode();
      result.current.toggleSelectMsg("a");
      result.current.toggleSelectMsg("b");
    });
    assert.equal(result.current.selectMode, true);
    assert.deepEqual([...result.current.selectedMsgIds], ["a", "b"]);

    act(() => {
      result.current.toggleSelectMode();
    });
    assert.equal(result.current.selectMode, false);
    assert.equal(result.current.selectedMsgIds.size, 0);
  });

  it("handles empty message lists or unselected copy calls safely as a no-op", () => {
    const { result } = renderHook(() => useSelection());
    assert.doesNotThrow(() => {
      act(() => {
        result.current.copySelectedMessages([]);
      });
    });
    act(() => {
      result.current.toggleSelectMode();
      result.current.toggleSelectMsg("missing_id");
    });
    const sample: ChatMessage[] = [
      {
        id: "1",
        msg_type: MSG_TYPE.TEXT,
        create_time: 1_733_800_000,
        speak: "wxid_a",
        content: "hello",
      },
    ];
    assert.doesNotThrow(() => {
      act(() => {
        result.current.copySelectedMessages(sample);
      });
    });

    const base = new Set(["10"]);
    const added = toggleSetMember(base, "20");
    assert.equal(base.size, 1);
    const formatted = formatSelectedMessagesText(
      [
        {
          id: "10",
          msg_type: MSG_TYPE.TEXT,
          create_time: 1_733_800_000,
          speak: "wxid_alice",
          speak_display: "Alice",
          content: "第一条消息",
        },
        {
          id: "20",
          msg_type: MSG_TYPE.TEXT,
          create_time: 1_733_800_060,
          speak: "wxid_bob",
          speak_name: "Bob",
          content: "第二条消息",
        },
      ],
      added
    );
    assert.equal(formatted.count, 2);
    assert.match(formatted.text, /Alice: 第一条消息/);
    assert.match(formatted.text, /Bob: 第二条消息/);
  });
});

describe("useChatSessions custom hook", () => {
  it("exposes loading initial state seeded with initialBackupSessionsCount", () => {
    const origGetSessList = api.getSessList;
    const resolvers: Array<(v: Awaited<ReturnType<typeof api.getSessList>>) => void> = [];
    api.getSessList = () =>
      new Promise((resolve) => {
        resolvers.push(resolve);
      });

    try {
      const { result, unmount } = renderHook(() =>
        useChatSessions({
          accountWxid: "wxid_owner",
          initialBackupSessionsCount: 12,
          isActivePage: true,
          tab: "messages",
        })
      );
      assert.equal(result.current.loading, true);
      assert.equal(result.current.sessionsLoaded, false);
      assert.equal(result.current.sessionsTotal, 12);
      assert.deepEqual(result.current.allSessions, []);
      assert.equal(result.current.activeSess, null);
      resolvers[0]?.({ code: 1, msg: "ok", total: 0, sess: [] });
      unmount();
    } finally {
      api.getSessList = origGetSessList;
    }
  });

  it("transitions state on initialSessionWxid match, search/type filter, and pagination", async () => {
    const origGetSessList = api.getSessList;
    const manySessions: ChatSession[] = Array.from({ length: 45 }, (_, idx) => ({
      wxid: `wxid_u_${idx + 1}`,
      nickname: `好友_${idx + 1}`,
      contact_type: 1,
      isgroup: false,
      total: 10,
    }));
    manySessions.push({
      wxid: "gh_service",
      nickname: "官方服务号",
      contact_type: 20,
      isgroup: false,
      total: 5,
    });

    api.getSessList = async () => ({
      code: 1,
      msg: "ok",
      total: manySessions.length,
      sess: manySessions,
    });

    try {
      const { result } = renderHook(() =>
        useChatSessions({
          accountWxid: "wxid_owner",
          initialSessionWxid: "gh_service",
          isActivePage: true,
          tab: "messages",
        })
      );

      await waitFor(() => {
        assert.equal(result.current.sessionsLoaded, true);
      });

      // Selecting an official initialSessionWxid automatically switches sessionType to "official"
      assert.equal(result.current.activeSessWxid, "gh_service");
      assert.equal(result.current.sessionType, "official");
      assert.equal(result.current.filteredSessions.length, 1);

      act(() => {
        result.current.setSessionType("all");
      });
      await waitFor(() => {
        assert.equal(result.current.filteredSessions.length, 45);
        assert.equal(result.current.visibleSessions.length, 40);
        assert.equal(result.current.hasMoreSessions, true);
      });

      act(() => {
        result.current.loadMoreSessions();
      });
      assert.equal(result.current.visibleSessions.length, 45);
      assert.equal(result.current.hasMoreSessions, false);
    } finally {
      api.getSessList = origGetSessList;
    }
  });

  it("handles API failure and empty session data cleanly without throwing", async () => {
    const origGetSessList = api.getSessList;
    let shouldFail = true;
    api.getSessList = async () => {
      if (shouldFail) {
        throw new Error("network down");
      }
      return { code: 1, msg: "ok", total: 0, sess: [] };
    };

    try {
      const { result } = renderHook(() =>
        useChatSessions({
          accountWxid: "wxid_owner",
          isActivePage: true,
          tab: "messages",
        })
      );

      await waitFor(() => {
        assert.equal(result.current.sessionsLoaded, true);
        assert.equal(result.current.loading, false);
      });
      assert.equal(result.current.activeSess, null);
      assert.equal(result.current.totalBackedMessages, 0);

      shouldFail = false;
      await act(async () => {
        await result.current.loadSessions();
      });
      assert.equal(result.current.allSessions.length, 0);
      assert.equal(result.current.activeSess, null);
    } finally {
      api.getSessList = origGetSessList;
    }
  });
});

describe("useContactsDirectory custom hook", () => {
  it("stays idle in initial state when active tab is not addressBook", () => {
    let called = false;
    const origGetFriendList = api.getFriendList;
    api.getFriendList = async () => {
      called = true;
      return { code: 1, msg: "ok", total: 0, friends: [] };
    };

    try {
      const { result } = renderHook(() =>
        useContactsDirectory({
          accountWxid: "wxid_owner",
          tab: "messages",
          refreshSignal: 0,
        })
      );
      assert.equal(called, false);
      assert.equal(result.current.contactsLoaded, false);
      assert.equal(result.current.loadingContacts, false);
      assert.deepEqual(result.current.contacts, []);
      assert.equal(result.current.selectedContact, null);
    } finally {
      api.getFriendList = origGetFriendList;
    }
  });

  it("loads contacts when switching to addressBook, updates selection, and reloads on refreshSignal", async () => {
    const origGetFriendList = api.getFriendList;
    let fetchCount = 0;
    api.getFriendList = async () => {
      fetchCount += 1;
      return {
        code: 1,
        msg: "ok",
        total: 2,
        friends: [
          { wxid: "wxid_1", nickname: "安娜", contact_type: 1 },
          { wxid: "wxid_2", nickname: "陈工", company: "兰言科技", contact_type: 1 },
        ],
      };
    };

    try {
      const { result, rerender } = renderHook(
        (props: { tab: ChatSubTab; refreshSignal: number }) =>
          useContactsDirectory({
            accountWxid: "wxid_owner",
            tab: props.tab,
            refreshSignal: props.refreshSignal,
          }),
        { initialProps: { tab: "messages" as ChatSubTab, refreshSignal: 0 } }
      );

      rerender({ tab: "addressBook", refreshSignal: 0 });
      await waitFor(() => {
        assert.equal(result.current.contactsLoaded, true);
      });
      assert.equal(fetchCount, 1);
      assert.equal(result.current.selectedContact?.wxid, "wxid_1");
      assert.equal(result.current.availableContactLetters.has("A"), true);

      act(() => {
        result.current.setSelectedContact(result.current.contacts[1]!);
      });
      assert.equal(result.current.selectedContact?.wxid, "wxid_2");

      rerender({ tab: "addressBook", refreshSignal: 1 });
      await waitFor(() => {
        assert.equal(fetchCount, 2);
      });
    } finally {
      api.getFriendList = origGetFriendList;
    }
  });

  it("recovers cleanly from API errors and empty contact responses", async () => {
    const origGetFriendList = api.getFriendList;
    let fail = true;
    api.getFriendList = async () => {
      if (fail) throw new Error("db busy");
      return { code: 1, msg: "ok", total: 0, friends: [] };
    };

    try {
      const { result } = renderHook(() =>
        useContactsDirectory({
          accountWxid: "wxid_owner",
          tab: "addressBook",
          refreshSignal: 0,
        })
      );

      await waitFor(() => {
        assert.equal(result.current.contactsLoaded, true);
        assert.equal(result.current.loadingContacts, false);
      });
      assert.equal(result.current.filteredContactsCount, 0);
      assert.equal(result.current.selectedContact, null);

      fail = false;
      await act(async () => {
        await result.current.loadContacts();
      });
      assert.deepEqual(result.current.visibleContactSections.sections, []);
    } finally {
      api.getFriendList = origGetFriendList;
    }
  });
});

describe("useSessionInspector custom hook", () => {
  const groupSess: ChatSession = {
    wxid: "dev@chatroom",
    nickname: "开发群",
    contact_type: 2,
    isgroup: true,
    total: 50,
  };

  it("initializes in overview tab with empty media and group members", () => {
    const { result } = renderHook(() =>
      useSessionInspector({
        accountWxid: "wxid_owner",
        activeSess: null,
        activeSessWxid: "",
        tab: "messages",
        isActivePage: true,
      })
    );
    assert.equal(result.current.inspectorOpen, true);
    assert.equal(result.current.mobileInspectorOpen, false);
    assert.equal(result.current.inspectorTab, "overview");
    assert.equal(result.current.mediaCategory, "all");
    assert.deepEqual(result.current.groupMembers, []);
    assert.deepEqual(result.current.sessionMediaItems, []);
    assert.equal(result.current.inspectorHasMore, false);
  });

  it("loads media gallery items with pagination and loads group members when switching inspector tabs", async () => {
    const origGetMediaGallery = api.getMediaGallery;
    const origGetSessChat = api.getSessChat;

    api.getMediaGallery = async (_wxid, opts) => ({
      code: 1,
      msg: "ok",
      total: 2,
      counts: { all: 2, image: 2 },
      items:
        opts?.page === 2
          ? [
              {
                id: "img_2",
                msg_type: MSG_TYPE.IMAGE,
                create_time: 1_733_800_100,
                speak: "u2",
                content: "[图片]",
              },
            ]
          : [
              {
                id: "img_1",
                msg_type: MSG_TYPE.IMAGE,
                create_time: 1_733_800_000,
                speak: "u1",
                content: "[图片]",
              },
            ],
    });

    const mockMembers: GroupMemberItem[] = [
      { wxid: "u1", nickname: "成员一", role: "owner", message_count: 30 },
      { wxid: "u2", nickname: "成员二", role: "member", message_count: 20 },
    ];
    api.getSessChat = async () => ({
      code: 1,
      msg: "ok",
      total: 0,
      chats: [],
      members: mockMembers,
    });

    try {
      const { result } = renderHook(() =>
        useSessionInspector({
          accountWxid: "wxid_owner",
          activeSess: groupSess,
          activeSessWxid: groupSess.wxid,
          tab: "messages",
          isActivePage: true,
        })
      );

      act(() => {
        result.current.setInspectorTab("media");
      });

      await waitFor(() => {
        assert.equal(result.current.sessionMediaItems.length, 1);
      });
      assert.equal(result.current.mediaCounts.image, 2);
      assert.equal(result.current.inspectorHasMore, true);

      await act(async () => {
        result.current.handleInspectorLoadMore();
      });
      await waitFor(() => {
        assert.equal(result.current.sessionMediaItems.length, 2);
      });
      assert.equal(result.current.inspectorHasMore, false);

      act(() => {
        result.current.setInspectorTab("members");
      });
      await waitFor(() => {
        assert.equal(result.current.groupMembers.length, 2);
      });
      assert.equal(result.current.groupMembers[0]?.wxid, "u1");
    } finally {
      api.getMediaGallery = origGetMediaGallery;
      api.getSessChat = origGetSessChat;
    }
  });

  it("recovers from media API failure and resets cleanly when activeSessWxid becomes empty", async () => {
    const origGetMediaGallery = api.getMediaGallery;
    api.getMediaGallery = async () => {
      throw new Error("gallery failed");
    };

    try {
      const { result, rerender } = renderHook(
        (props: { sess: ChatSession | null; wxid: string }) =>
          useSessionInspector({
            accountWxid: "wxid_owner",
            activeSess: props.sess,
            activeSessWxid: props.wxid,
            tab: "messages",
            isActivePage: true,
          }),
        { initialProps: { sess: groupSess as ChatSession | null, wxid: groupSess.wxid } }
      );

      act(() => {
        result.current.acceptGroupMembersFromTimeline(groupSess.wxid, [
          { wxid: "u1", nickname: "成员一", message_count: 5 },
        ]);
        result.current.setInspectorTab("media");
      });

      await waitFor(() => {
        assert.equal(result.current.loadingInspector, false);
      });
      assert.deepEqual(result.current.sessionMediaItems, []);

      rerender({ sess: null, wxid: "" });
      await waitFor(() => {
        assert.deepEqual(result.current.groupMembers, []);
      });
    } finally {
      api.getMediaGallery = origGetMediaGallery;
    }
  });
});

describe("useChatMessages custom hook", () => {
  it("starts with empty timeline and default filters when no session is selected", () => {
    const { result } = renderHook(() =>
      useChatMessages({
        accountWxid: "wxid_owner",
        activeSessWxid: "",
        tab: "messages",
        isActivePage: true,
        shouldIncludeMembers: () => false,
        onGroupMembersLoaded: () => undefined,
        onSessionMemberCountUpdated: () => undefined,
      })
    );
    assert.deepEqual(result.current.messages, []);
    assert.equal(result.current.msgTotal, 0);
    assert.equal(result.current.msgCategory, "all");
    assert.equal(result.current.msgOrder, "asc");
    assert.equal(result.current.loadingMessages, false);
    assert.equal(result.current.hasPrevMsgs, false);
    assert.equal(result.current.hasMoreMsgs, false);
  });

  it("loads messages, dates, member counts, appends pages, locates messages, and resets filters", async () => {
    const origGetSessChat = api.getSessChat;
    let updatedMemberCount = 0;

    api.getSessChat = async (_wxid, _sess, page, _size, opts) => {
      if (opts?.locateId === "msg_target") {
        return {
          code: 1,
          msg: "ok",
          total: 2,
          page: 1,
          start_page: 1,
          end_page: 1,
          located: true,
          chats: [
            {
              id: "msg_target",
              rowid: 2,
              msg_type: MSG_TYPE.TEXT,
              create_time: 1_733_800_050,
              speak: "u1",
              content: "定位目标消息",
            },
          ],
        };
      }
      if (page === 2) {
        return {
          code: 1,
          msg: "ok",
          total: 120,
          page: 2,
          start_page: 2,
          end_page: 2,
          chats: [
            {
              id: "m_page2",
              rowid: 101,
              msg_type: MSG_TYPE.TEXT,
              create_time: 1_733_800_200,
              speak: "u2",
              content: "第二页消息",
            },
          ],
        };
      }
      return {
        code: 1,
        msg: "ok",
        total: 120,
        page: 1,
        start_page: 1,
        end_page: 1,
        member_count: 16,
        type_counts: { all: 120, text: 100, starred: 3 },
        dates: [{ date: "2026-12-10", count: 12 }],
        chats: [
          {
            id: "m_page1",
            rowid: 1,
            msg_type: MSG_TYPE.TEXT,
            create_time: 1_733_800_000,
            speak: "u1",
            content: "第一页消息",
          },
        ],
      };
    };

    try {
      const { result } = renderHook(() =>
        useChatMessages({
          accountWxid: "wxid_owner",
          activeSessWxid: "team@chatroom",
          tab: "messages",
          isActivePage: true,
          shouldIncludeMembers: () => false,
          onGroupMembersLoaded: () => undefined,
          onSessionMemberCountUpdated: (_s, cnt) => {
            updatedMemberCount = cnt;
          },
        })
      );

      await waitFor(() => {
        assert.equal(result.current.messages.length, 1);
      });
      assert.equal(result.current.msgTotal, 120);
      assert.equal(result.current.hasMoreMsgs, true);
      assert.equal(result.current.sessionDates[0]?.date, "2026-12-10");
      assert.equal(updatedMemberCount, 16);

      await act(async () => {
        await result.current.loadMessages(2, "append");
      });
      assert.deepEqual(
        result.current.messages.map((m) => m.id),
        ["m_page1", "m_page2"]
      );

      act(() => {
        result.current.setMsgCategory("image");
        result.current.setSenderFilter("u1");
      });
      assert.equal(result.current.msgCategory, "image");

      act(() => {
        result.current.scheduleLocateMessage("team@chatroom", "msg_target");
      });
      await waitFor(() => {
        assert.equal(result.current.highlightMsgId, "msg_target");
      });
      assert.equal(result.current.msgCategory, "all");
      assert.equal(result.current.senderFilter, "");
    } finally {
      api.getSessChat = origGetSessChat;
    }
  });

  it("handles API errors and unlocated messages cleanly", async () => {
    const origGetSessChat = api.getSessChat;
    let shouldReject = true;
    api.getSessChat = async () => {
      if (shouldReject) throw new Error("sqlite error");
      return {
        code: 1,
        msg: "ok",
        total: 0,
        page: 1,
        located: false,
        chats: [],
      };
    };

    try {
      const { result } = renderHook(() =>
        useChatMessages({
          accountWxid: "wxid_owner",
          activeSessWxid: "wxid_peer",
          tab: "messages",
          isActivePage: true,
          shouldIncludeMembers: () => false,
          onGroupMembersLoaded: () => undefined,
          onSessionMemberCountUpdated: () => undefined,
        })
      );

      await waitFor(() => {
        assert.equal(result.current.loadingMessages, false);
      });
      assert.deepEqual(result.current.messages, []);

      shouldReject = false;
      await act(async () => {
        await result.current.loadMessages(1, "replace", "missing_msg");
      });
      assert.equal(result.current.highlightMsgId, null);
      assert.deepEqual(result.current.messages, []);
    } finally {
      api.getSessChat = origGetSessChat;
    }
  });
});

describe("useChatWorkbenchDialogs custom hook", () => {
  function useDialogHarness(isActivePage = true) {
    const selection = useSelection();
    const sessions = useChatSessions({
      accountWxid: "wxid_owner",
      isActivePage,
      tab: "messages",
    });
    const inspector = useSessionInspector({
      accountWxid: "wxid_owner",
      activeSess: sessions.activeSess,
      activeSessWxid: sessions.activeSessWxid,
      tab: "messages",
      isActivePage,
    });
    const timeline = useChatMessages({
      accountWxid: "wxid_owner",
      activeSessWxid: sessions.activeSessWxid,
      tab: "messages",
      isActivePage,
      shouldIncludeMembers: () => false,
      onGroupMembersLoaded: () => undefined,
      onSessionMemberCountUpdated: () => undefined,
    });
    const dialogs = useChatWorkbenchDialogs({
      accountWxid: "wxid_owner",
      isActivePage,
      sessions,
      timeline,
      inspector,
      selection,
      updateTab: () => undefined,
      bumpLocalRefresh: () => undefined,
    });
    return { dialogs, sessions, timeline };
  }

  it("starts with all dialogs, lightboxes, and deletion targets closed", async () => {
    const origGetSessList = api.getSessList;
    const origGetSessChat = api.getSessChat;
    api.getSessList = async () => ({ code: 1, msg: "ok", total: 0, sess: [] });
    api.getSessChat = async () => ({ code: 1, msg: "ok", total: 0, chats: [] });

    try {
      const { result } = renderHook(() => useDialogHarness(true));
      await waitFor(() => {
        assert.equal(result.current.sessions.sessionsLoaded, true);
      });
      assert.equal(result.current.dialogs.globalSearchOpen, false);
      assert.equal(result.current.dialogs.exportOpen, false);
      assert.equal(result.current.dialogs.lightboxState.open, false);
      assert.equal(result.current.dialogs.inspectMessage, null);
      assert.equal(result.current.dialogs.previewFileMessage, null);
      assert.equal(result.current.dialogs.deleteConfirm, null);
    } finally {
      api.getSessList = origGetSessList;
      api.getSessChat = origGetSessChat;
    }
  });

  it("toggles stars, opens search/export/lightbox, deletes archived messages, and closes modals when page becomes inactive", async () => {
    const origGetSessList = api.getSessList;
    const origGetSessChat = api.getSessChat;
    const origToggleStar = api.toggleStarMessage;
    const origDeleteTarget = api.deleteArchiveTarget;

    const peerSess: ChatSession = {
      wxid: "wxid_peer",
      nickname: "老友",
      contact_type: 1,
      isgroup: false,
      total: 2,
    };
    const imgMsg: ChatMessage = {
      id: "m_img",
      msg_type: MSG_TYPE.IMAGE,
      create_time: 1_733_800_000,
      speak: "wxid_peer",
      content: "[图片]",
      session_wxid: "wxid_peer",
    };

    api.getSessList = async () => ({ code: 1, msg: "ok", total: 1, sess: [peerSess] });
    api.getSessChat = async () => ({
      code: 1,
      msg: "ok",
      total: 1,
      type_counts: { all: 1, starred: 0 },
      chats: [imgMsg],
    });
    api.toggleStarMessage = async () => ({ code: 1, msg: "ok", starred: true });
    api.deleteArchiveTarget = async () => ({ code: 1, msg: "ok" });

    try {
      const { result, rerender } = renderHook(
        ({ active }: { active: boolean }) => useDialogHarness(active),
        { initialProps: { active: true } }
      );

      await waitFor(() => {
        assert.equal(result.current.timeline.messages.length, 1);
      });

      act(() => {
        result.current.dialogs.openAnalyticsKeywordSearch("储能", {
          start: "2026-01-01",
          end: "2026-12-31",
        });
        result.current.dialogs.openExportDialog(["wxid_peer"], ["m_img"]);
        result.current.dialogs.openLightboxForMessage(imgMsg, [imgMsg]);
      });
      assert.equal(result.current.dialogs.globalSearchOpen, true);
      assert.equal(result.current.dialogs.globalSearchInitQuery, "储能");
      assert.equal(result.current.dialogs.exportOpen, true);
      assert.equal(result.current.dialogs.lightboxState.open, true);

      let starRes: boolean | undefined;
      await act(async () => {
        starRes = await result.current.dialogs.handleToggleStar(imgMsg);
      });
      assert.equal(starRes, true);
      assert.equal(result.current.timeline.messages[0]?.starred, true);
      assert.equal(result.current.dialogs.starSyncState?.starred, true);

      act(() => {
        result.current.dialogs.handleDeleteMessageStable(imgMsg);
      });
      assert.equal(result.current.dialogs.deleteConfirm?.kind, "message");

      await act(async () => {
        await result.current.dialogs.handleConfirmDelete();
      });
      assert.equal(result.current.dialogs.deleteConfirm, null);
      assert.equal(result.current.dialogs.deleteSyncState?.msgId, "m_img");

      rerender({ active: false });
      await waitFor(() => {
        assert.equal(result.current.dialogs.globalSearchOpen, false);
        assert.equal(result.current.dialogs.exportOpen, false);
        assert.equal(result.current.dialogs.lightboxState.open, false);
      });
    } finally {
      api.getSessList = origGetSessList;
      api.getSessChat = origGetSessChat;
      api.toggleStarMessage = origToggleStar;
      api.deleteArchiveTarget = origDeleteTarget;
    }
  });

  it("handles star/delete API errors, missing jump targets, and non-visual lightbox calls safely", async () => {
    const origGetSessList = api.getSessList;
    const origGetSessChat = api.getSessChat;
    const origToggleStar = api.toggleStarMessage;
    const origDeleteTarget = api.deleteArchiveTarget;

    api.getSessList = async () => ({ code: 1, msg: "ok", total: 0, sess: [] });
    api.getSessChat = async () => ({ code: 1, msg: "ok", total: 0, chats: [] });
    api.toggleStarMessage = async () => {
      throw new Error("star failed");
    };
    api.deleteArchiveTarget = async () => {
      throw new Error("delete failed");
    };

    const textMsg: ChatMessage = {
      id: "m_txt",
      msg_type: MSG_TYPE.TEXT,
      create_time: 1_733_800_000,
      speak: "wxid_peer",
      content: "纯文本",
      session_wxid: "wxid_peer",
    };

    try {
      const { result } = renderHook(() => useDialogHarness(true));
      await waitFor(() => {
        assert.equal(result.current.sessions.sessionsLoaded, true);
      });

      act(() => {
        result.current.dialogs.openLightboxForMessage(textMsg, [textMsg]);
      });
      assert.equal(result.current.dialogs.lightboxState.open, false);

      let starResult: boolean | undefined = true;
      await act(async () => {
        starResult = await result.current.dialogs.handleToggleStar(textMsg);
      });
      assert.equal(starResult, undefined);

      act(() => {
        result.current.dialogs.handleDeleteMessageStable(textMsg);
      });
      await act(async () => {
        await result.current.dialogs.handleConfirmDelete();
      });
      assert.equal(result.current.dialogs.deletingTarget, false);

      await act(async () => {
        await result.current.dialogs.jumpToSessionAndMessage("nonexistent_wxid", "1");
      });
      assert.equal(result.current.sessions.activeSess, null);
    } finally {
      api.getSessList = origGetSessList;
      api.getSessChat = origGetSessChat;
      api.toggleStarMessage = origToggleStar;
      api.deleteArchiveTarget = origDeleteTarget;
    }
  });
});
