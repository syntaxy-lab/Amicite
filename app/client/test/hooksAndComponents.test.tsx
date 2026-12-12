import { ensureTestDom } from "./setupDom";
import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MessageBubble } from "@/components/MessageBubble";
import { ChatDateCalendar } from "@/components/chat/ChatDatePicker";
import { ChatWorkbenchHeader } from "@/components/chat/ChatWorkbenchHeader";
import { SessionInspectorPanel } from "@/components/chat/SessionInspectorPanel";
import { SessionListSidebar } from "@/components/chat/SessionListSidebar";
import { VoiceMessageBody } from "@/components/chat/VoiceMessageBody";
import { DatePicker } from "@/components/ui/date-picker";
import { TooltipProvider } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { API_CODE, MSG_TYPE, TASK_STATUS } from "@/lib/constants";
import { getPlayableVoiceUrl, stopVoicePlayback, toggleVoicePlayback } from "@/lib/voicePlayer";
import type { ChatMessage, ChatSession, WxAccount } from "@/types/amicite";

before(() => {
  ensureTestDom();
  const win = globalThis.window as unknown as { HTMLFormElement?: typeof HTMLFormElement };
  if (win.HTMLFormElement && !globalThis.HTMLFormElement) {
    globalThis.HTMLFormElement = win.HTMLFormElement;
  }
});

afterEach(() => {
  cleanup();
});

describe("Frontend components, shadcn Button usage & accessibility attributes", () => {
  it("VoiceMessageBody exposes accessible play aria-label, focus ring, and transcript toggle", () => {
    const voiceMsg: ChatMessage = {
      id: "v1",
      msg_type: MSG_TYPE.VOICE,
      create_time: 1_733_800_000,
      speak: "wxid_friend",
      content: "[语音]",
      duration: 12,
      voice_text: "明天上午十点开会",
    };

    const { getByRole, queryByText } = render(
      <VoiceMessageBody
        message={voiceMsg}
        isSelf={false}
        accountWxid="wxid_me"
        sessionWxid="wxid_friend"
      />
    );

    const playBtn = getByRole("button", { name: "播放语音（12 秒）" });
    assert.ok(playBtn.className.includes("focus-visible:ring-2"));
    assert.ok(queryByText("明天上午十点开会"));

    const toggleBtn = getByRole("button", { name: "收起文字" });
    assert.equal(toggleBtn.getAttribute("data-slot"), "button");
    fireEvent.click(toggleBtn);
    assert.equal(queryByText("明天上午十点开会"), null);

    fireEvent.click(getByRole("button", { name: "转文字" }));
    assert.ok(queryByText("明天上午十点开会"));
  });

  it("MessageBubble provides aria-labels, visible focus rings, and shadcn link button across media types", () => {
    let openedMediaId = "";
    let previewedFileId = "";
    let inspectedMsgId = "";

    const imgMsg: ChatMessage = {
      id: "img_1",
      msg_type: MSG_TYPE.IMAGE,
      create_time: 1_733_800_000,
      speak: "wxid_me",
      speak_name: "我",
      content: "[图片] 架构草图",
      media_url: "/WeChatFiles/sketch.png",
    };
    const fileMsg: ChatMessage = {
      id: "file_1",
      msg_type: MSG_TYPE.APP,
      sub_type: "file",
      create_time: 1_733_800_010,
      speak: "wxid_friend",
      speak_name: "同事",
      content: "检查报告.pdf",
      file_name: "检查报告.pdf",
      file_ext: "pdf",
      file_size: 2048,
    };
    const linkCardWithoutUrl: ChatMessage = {
      id: "link_1",
      msg_type: MSG_TYPE.APP,
      sub_type: "link",
      create_time: 1_733_800_020,
      speak: "wxid_friend",
      speak_name: "同事",
      content: "项目群的聊天记录",
      link_title: "项目群的聊天记录",
    };

    const { getByRole } = render(
      <TooltipProvider>
        <div>
          <MessageBubble
            message={imgMsg}
            isSelf={true}
            onOpenMedia={(m) => {
              openedMediaId = String(m.id);
            }}
          />
          <MessageBubble
            message={fileMsg}
            isSelf={false}
            onPreviewFile={(m) => {
              previewedFileId = String(m.id);
            }}
          />
          <MessageBubble
            message={linkCardWithoutUrl}
            isSelf={false}
            onInspectMessage={(m) => {
              inspectedMsgId = String(m.id);
            }}
          />
        </div>
      </TooltipProvider>
    );

    const imgBtn = getByRole("button", { name: "查看大图：架构草图" });
    assert.ok(imgBtn.className.includes("focus-visible:ring-2"));
    fireEvent.click(imgBtn);
    assert.equal(openedMediaId, "img_1");

    const fileBtn = getByRole("button", { name: "预览文件：检查报告.pdf" });
    assert.ok(fileBtn.className.includes("focus-visible:ring-2"));
    fireEvent.click(fileBtn);
    assert.equal(previewedFileId, "file_1");

    const titleBtn = getByRole("button", { name: "项目群的聊天记录" });
    assert.equal(titleBtn.getAttribute("data-slot"), "button");

    const detailBtn = getByRole("button", { name: /查看详情/ });
    assert.equal(detailBtn.getAttribute("data-slot"), "button");
    fireEvent.click(detailBtn);
    assert.equal(inspectedMsgId, "link_1");
  });

  it("ChatWorkbenchHeader renders account summary, backup progress banner, and login/logout actions without global search", () => {
    let loginClicked = false;
    let refreshed = false;
    const account: WxAccount = {
      wxid: "wxid_demo",
      nickname: "兰言测试号",
      head: "",
      status: 1,
      conn_state: "online",
      backup_status: TASK_STATUS.RUNNING,
      backup_proc: 0.64,
      backup_stage: "syncing",
      backup_msg: "正在同步会话 12/20",
    };

    const { getByRole, getByText, queryByRole, rerender } = render(
      <TooltipProvider>
        <ChatWorkbenchHeader
          account={account}
          sessionsLoaded={true}
          loading={false}
          allSessionsCount={20}
          sessionsTotal={20}
          totalBackedMessages={3456}
          activeTabRefreshing={false}
          onBack={() => undefined}
          onRequestLogin={() => {
            loginClicked = true;
          }}
          onRequestLogout={() => undefined}
          onRequestBackup={() => undefined}
          onOpenExport={() => undefined}
          onRefresh={() => {
            refreshed = true;
          }}
        />
      </TooltipProvider>
    );

    assert.ok(getByText("兰言测试号"));
    assert.ok(getByText("在线"));
    assert.ok(getByText("写入本地库"));
    assert.ok(getByText("备份中 64%"));
    assert.equal(queryByRole("button", { name: /全局搜索/ }), null);
    assert.ok(getByRole("button", { name: "退出登录" }));
    assert.equal(queryByRole("button", { name: /扫码登录/ }), null);

    const refreshBtn = getByRole("button", { name: "刷新数据" });
    fireEvent.click(refreshBtn);
    assert.equal(refreshed, true);

    rerender(
      <TooltipProvider>
        <ChatWorkbenchHeader
          account={{ ...account, status: 0, conn_state: "offline" }}
          sessionsLoaded={true}
          loading={false}
          allSessionsCount={20}
          sessionsTotal={20}
          totalBackedMessages={3456}
          activeTabRefreshing={false}
          onBack={() => undefined}
          onRequestLogin={() => {
            loginClicked = true;
          }}
          onRequestLogout={() => undefined}
          onRequestBackup={() => undefined}
          onOpenExport={() => undefined}
          onRefresh={() => undefined}
        />
      </TooltipProvider>
    );

    fireEvent.click(getByRole("button", { name: "扫码登录" }));
    assert.equal(loginClicked, true);

    loginClicked = false;
    rerender(
      <TooltipProvider>
        <ChatWorkbenchHeader
          account={{ ...account, status: 0, conn_state: "reauth_required" }}
          sessionsLoaded={true}
          loading={false}
          allSessionsCount={20}
          sessionsTotal={20}
          totalBackedMessages={3456}
          activeTabRefreshing={false}
          onBack={() => undefined}
          onRequestLogin={() => {
            loginClicked = true;
          }}
          onRequestLogout={() => undefined}
          onRequestBackup={() => undefined}
          onOpenExport={() => undefined}
          onRefresh={() => undefined}
        />
      </TooltipProvider>
    );

    fireEvent.click(getByRole("button", { name: "扫码重登" }));
    assert.equal(loginClicked, true);
  });

  it("SessionListSidebar merges unified message search and advanced search trigger", async () => {
    const origSearch = api.searchMessages;
    let jumpedTarget = "";
    let openedGlobalQuery = "";

    api.searchMessages = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      total: 1,
      chats: [
        {
          id: "msg_99",
          session_wxid: "wxid_peer",
          session_name: "合作伙伴",
          msg_type: MSG_TYPE.TEXT,
          create_time: 1_733_800_000,
          speak: "wxid_peer",
          sender_name: "张总",
          content: "下午三点对齐方案",
        },
      ],
    });

    try {
      const { getByLabelText, getByRole, findByText } = render(
        <TooltipProvider>
          <SessionListSidebar
            accountWxid="wxid_me"
            activeSess={null}
            allSessionsCount={1}
            filteredSessionsCount={0}
            visibleSessions={[]}
            sessionsLoaded={true}
            loading={false}
            sessionSearch="对齐方案"
            onSessionSearchChange={() => undefined}
            sessionType="all"
            onSessionTypeChange={() => undefined}
            sessionSort="recent"
            onSessionSortChange={() => undefined}
            hasMoreSessions={false}
            onLoadMoreSessions={() => undefined}
            onSelectSession={() => undefined}
            onJumpToMessage={(sessWxid, msgId) => {
              jumpedTarget = `${sessWxid}:${msgId}`;
            }}
            onOpenGlobalSearch={(q) => {
              openedGlobalQuery = q ?? "";
            }}
            onResetFilters={() => undefined}
            setSessionsViewportEl={() => undefined}
            setSessionsSentinelEl={() => undefined}
          />
        </TooltipProvider>
      );

      assert.ok(getByLabelText("搜索会话或全部聊天记录"));
      const msgBtn = await findByText(/对齐方案/);
      fireEvent.click(msgBtn);
      assert.equal(jumpedTarget, "wxid_peer:msg_99");

      fireEvent.click(getByRole("button", { name: "高级全文搜索" }));
      assert.equal(openedGlobalQuery, "对齐方案");
    } finally {
      api.searchMessages = origSearch;
    }
  });

  it("SessionInspectorPanel uses shadcn Button for media list items and accessible aria-labels for thumbnails", () => {
    let jumpedMsgId = "";
    let lightboxMsgId = "";
    const activeSess: ChatSession = {
      wxid: "wxid_peer",
      nickname: "合作伙伴",
      contact_type: 1,
      isgroup: false,
      total: 10,
    };
    const mediaItems: ChatMessage[] = [
      {
        id: "m_img",
        msg_type: MSG_TYPE.IMAGE,
        create_time: 1_733_800_000,
        speak: "wxid_peer",
        content: "[图片]",
        thumb_url: "/WeChatFiles/thumb.jpg",
      },
      {
        id: "m_link",
        msg_type: MSG_TYPE.APP,
        sub_type: "link",
        create_time: 1_733_800_050,
        speak: "wxid_peer",
        content: "技术方案文档",
        link_title: "技术方案文档",
      },
    ];

    const { getByRole } = render(
      <TooltipProvider>
        <SessionInspectorPanel
          accountWxid="wxid_me"
          activeSess={activeSess}
          inspectorOpen={true}
          mobileInspectorOpen={false}
          onMobileInspectorOpenChange={() => undefined}
          inspectorTab="media"
          onInspectorTabChange={() => undefined}
          loadingInspector={false}
          groupMembers={[]}
          memberRenderLimit={60}
          sessionDates={[]}
          sessionMediaItems={mediaItems}
          mediaCategory="all"
          onMediaCategoryChange={() => undefined}
          mediaCounts={{ all: 2, image: 1, link: 1 }}
          loadingMoreMedia={false}
          inspectorHasMore={false}
          senderFilter=""
          onToggleSenderFilter={() => undefined}
          dateRange={null}
          onDateRangeChange={() => undefined}
          voicePlayer={{
            activeKey: null,
            status: "idle",
            duration: 0,
            currentTime: 0,
            errorKey: null,
            errorMsg: "",
            resolvedUrls: {},
          }}
          setDesktopInspectorViewportEl={() => undefined}
          setMobileInspectorViewportEl={() => undefined}
          setInspectorSentinelEl={() => undefined}
          onLoadMore={() => undefined}
          onOpenExport={() => undefined}
          onRequestDeleteSession={() => undefined}
          onOpenLightbox={(m) => {
            lightboxMsgId = String(m.id);
          }}
          onJumpToMessage={(_sess, msgId) => {
            jumpedMsgId = msgId;
          }}
        />
      </TooltipProvider>
    );

    const thumbBtn = getByRole("button", { name: "预览图片" });
    assert.ok(thumbBtn.className.includes("focus-visible:ring-2"));
    fireEvent.click(thumbBtn);
    assert.equal(lightboxMsgId, "m_img");

    const linkItemBtn = getByRole("button", { name: /技术方案文档/ });
    assert.equal(linkItemBtn.getAttribute("data-slot"), "button");
    fireEvent.click(linkItemBtn);
    assert.equal(jumpedMsgId, "m_link");
  });

  it("DatePicker opens shadcn Calendar popover, selects a date, and clears value", async () => {
    let selected = "";
    const { getByLabelText, getByRole, queryByLabelText, rerender } = render(
      <DatePicker
        id="test-date"
        value={selected}
        onChange={(next) => {
          selected = next;
        }}
        placeholder="选择日期"
        defaultMonth={new Date(2026, 11, 1)}
      />
    );

    const trigger = getByRole("button", { name: /选择日期/ });
    fireEvent.click(trigger);

    await waitFor(() => {
      assert.ok(document.querySelector('[data-slot="calendar"]'));
    });

    const dayButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-slot="calendar-day-button"]')
    );
    const dec10 = dayButtons.find((btn) => btn.textContent?.trim() === "10");
    assert.ok(dec10);
    fireEvent.click(dec10);
    assert.equal(selected, "2026-12-10");

    rerender(
      <DatePicker
        id="test-date"
        value={selected}
        onChange={(next) => {
          selected = next;
        }}
        placeholder="选择日期"
      />
    );
    const clearBtn = getByLabelText("清除日期");
    fireEvent.click(clearBtn);
    assert.equal(selected, "");
    rerender(
      <DatePicker
        id="test-date"
        value={selected}
        onChange={(next) => {
          selected = next;
        }}
        placeholder="选择日期"
      />
    );
    assert.equal(queryByLabelText("清除日期"), null);
  });

  it("ChatDateCalendar uses shadcn Calendar for single-day and range selection", () => {
    const changes: Array<{ start: string; end: string } | null> = [];
    const { getByRole } = render(
      <TooltipProvider>
        <ChatDateCalendar
          sessionDates={[
            { date: "2026-12-03", count: 5 },
            { date: "2026-12-08", count: 12 },
          ]}
          value={null}
          onChange={(next) => {
            changes.push(next);
          }}
        />
      </TooltipProvider>
    );

    assert.ok(document.querySelector('[data-slot="calendar"]'));

    const day3 = getByRole("button", { name: /2026-12-03，5 条消息/ });
    assert.equal(day3.getAttribute("data-slot"), "calendar-day-button");
    fireEvent.click(day3);
    assert.deepEqual(changes[0], { start: "2026-12-03", end: "2026-12-03" });

    fireEvent.click(getByRole("radio", { name: "按范围" }));
    fireEvent.click(getByRole("button", { name: /2026-12-05/ }));
    fireEvent.click(getByRole("button", { name: /2026-12-08/ }));
    assert.deepEqual(changes[1], { start: "2026-12-05", end: "2026-12-08" });
  });

  it("voicePlayer resolves .aud voice messages via api.convertVoice and caches play_url", async () => {
    assert.equal(getPlayableVoiceUrl({ media_url: "/WeChatFiles/u1/v1.aud" }), "");
    assert.equal(getPlayableVoiceUrl({ media_url: "/WeChatFiles/u1/v1.mp3" }), "/WeChatFiles/u1/v1.mp3");

    const playedSrcs: string[] = [];
    const origAudio = globalThis.Audio;
    const origConvertVoice = api.convertVoice;
    let convertCalls = 0;

    class MockAudio {
      src = "";
      currentTime = 0;
      duration = 6;
      preload = "auto";
      ended = false;
      private handlers = new Map<string, Array<() => void>>();
      addEventListener(ev: string, fn: () => void) {
        const list = this.handlers.get(ev) ?? [];
        list.push(fn);
        this.handlers.set(ev, list);
      }
      pause() {}
      removeAttribute() {}
      async play() {
        playedSrcs.push(this.src);
      }
    }

    globalThis.Audio = MockAudio as unknown as typeof Audio;
    api.convertVoice = async (params) => {
      convertCalls += 1;
      return {
        code: 1,
        msg: "ok",
        available: true,
        play_url: `/api/msg/voice_raw?w=${params.w}&sess=${params.sess}&id=${params.id}`,
        download_url: `/api/msg/voice_raw?w=${params.w}&sess=${params.sess}&id=${params.id}&download=1`,
        codec: "silk",
        transcoded: true,
        cached: false,
        format: "wav",
        mime_type: "audio/wav",
        duration: 6,
      };
    };

    try {
      const audMsg: ChatMessage = {
        id: "voice_aud_1",
        msg_type: MSG_TYPE.VOICE,
        create_time: 1_733_800_000,
        speak: "wxid_friend",
        content: "[语音]",
        duration: 6,
        media_url: "/WeChatFiles/wxid_me/MigrationFiles/dev1/media/voice_aud_1.aud",
      };

      await toggleVoicePlayback({
        accountWxid: "wxid_me",
        sessionWxid: "wxid_friend",
        message: audMsg,
      });

      assert.equal(convertCalls, 1);
      assert.equal(playedSrcs[0], "/api/msg/voice_raw?w=wxid_me&sess=wxid_friend&id=voice_aud_1");
    } finally {
      stopVoicePlayback();
      globalThis.Audio = origAudio;
      api.convertVoice = origConvertVoice;
    }
  });
});
