import { ensureTestDom } from "./setupDom";
import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { MessageBubble } from "@/components/MessageBubble";
import { AppShell } from "@/components/AppShell";
import { AppGlobalDialogs } from "@/components/AppGlobalDialogs";
import { ImportArchiveDialog } from "@/components/ImportArchiveDialog";
import { SelectiveBackupDialog } from "@/components/SelectiveBackupDialog";
import { ChatDateCalendar } from "@/components/chat/ChatDatePicker";
import { ChatWorkbenchHeader } from "@/components/chat/ChatWorkbenchHeader";
import { SessionInspectorPanel } from "@/components/chat/SessionInspectorPanel";
import { SessionListSidebar } from "@/components/chat/SessionListSidebar";
import { VoiceMessageBody } from "@/components/chat/VoiceMessageBody";
import { DatePicker } from "@/components/ui/date-picker";
import {
  Sidebar,
  SidebarProvider,
  useSidebar,
} from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ARCHIVE_IMPORT_PROGRESS_EVENT } from "@/hooks/useAppEnvironment";
import { isAccountUnlocked, useAppController } from "@/hooks/useAppController";
import { StorageCacheBanner } from "@/components/StorageCacheBanner";
import { HelpPage } from "@/pages/HelpPage";
import { HomePage } from "@/pages/HomePage";
import { LogsPage } from "@/pages/LogsPage";
import { api, ApiHttpError } from "@/lib/api";
import {
  ACCOUNT_UNLOCKED_EVENT,
  API_CODE,
  MSG_TYPE,
  NEED_PWD_EVENT,
  TASK_STATUS,
  WXBACKUP_IMPORT_COMPLETED_EVENT,
} from "@/lib/constants";
import { getPlayableVoiceUrl, stopVoicePlayback, toggleVoicePlayback } from "@/lib/voicePlayer";
import type { ArchiveImportProgressEvent, ChatMessage, ChatSession, WxAccount } from "@/types/amicite";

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

  it("LogsPage distinguishes loading, fetch error with retry, and genuinely empty logs", async () => {
    const origGetAppLogs = api.getAppLogs;
    let attempt = 0;

    api.getAppLogs = async (_opts, signal) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        });
      }
      if (attempt === 2) {
        throw new Error("请求超时");
      }
      return {
        code: 1,
        msg: "ok",
        logs: [
          {
            id: 1,
            ts: 1_797_106_227_266,
            level: "info",
            source: "app",
            message: "业务服务已启动",
          },
        ],
        live: {
          bridgeConfigured: true,
          driverName: "direct-protocol",
          accounts: [],
        },
      };
    };

    try {
      const { getByRole, queryByText, getByText } = render(
        <TooltipProvider>
          <LogsPage />
        </TooltipProvider>
      );

      // Pending initial load must show loading indicator, not "暂无匹配的日志记录"
      await waitFor(() => {
        assert.ok(getByText("正在加载运行日志..."));
      });
      assert.equal(queryByText("暂无匹配的日志记录"), null);

      // Manual refresh triggers attempt 2 (error), must display error alert instead of empty state
      fireEvent.click(getByRole("button", { name: "立即刷新" }));
      await waitFor(() => {
        assert.ok(getByText("日志加载异常"));
        assert.ok(getByText("请求超时"));
      });
      assert.equal(queryByText("暂无匹配的日志记录"), null);

      // Retry succeeds (attempt 3) and clears error while displaying logs
      fireEvent.click(getByRole("button", { name: "重试" }));
      await waitFor(() => {
        assert.ok(getByText("业务服务已启动"));
      });
      assert.equal(queryByText("日志加载异常"), null);

      // Clear button requires AlertDialog confirmation before calling api.clearAppLogs
      const origClearAppLogs = api.clearAppLogs;
      let clearCalls = 0;
      api.clearAppLogs = async () => {
        clearCalls += 1;
        return { code: 1, msg: "ok" };
      };
      try {
        fireEvent.click(getByRole("button", { name: "清空" }));
        assert.equal(clearCalls, 0);
        await waitFor(() => {
          assert.ok(getByText("确认清空业务运行日志？"));
        });
        fireEvent.click(getByRole("button", { name: "确认清空" }));
        await waitFor(() => {
          assert.equal(clearCalls, 1);
        });
      } finally {
        api.clearAppLogs = origClearAppLogs;
      }
    } finally {
      api.getAppLogs = origGetAppLogs;
    }
  });

  it("SidebarProvider & AppShell suppress mobile sidebar Sheet and Cmd+B (<768px) while keeping desktop (>=768px) functional", async () => {
    const origInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
    const origMatchMedia = window.matchMedia;

    const setViewportWidth = (width: number) => {
      Object.defineProperty(window, "innerWidth", {
        value: width,
        configurable: true,
        writable: true,
      });
      window.matchMedia = ((query: string) => ({
        matches: width < 768 && query.includes("767"),
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;
    };

    function SidebarProbe() {
      const { openMobile, isMobile, disableMobileSheet, toggleSidebar } = useSidebar();
      return (
        <div>
          <span data-testid="probe-state">
            {`${isMobile}:${disableMobileSheet}:${openMobile}`}
          </span>
          <button type="button" onClick={toggleSidebar}>
            probe-toggle
          </button>
        </div>
      );
    }

    const demoAcc: WxAccount = {
      wxid: "wxid_shell",
      nickname: "侧栏测试号",
      head: "",
      status: 1,
      conn_state: "online",
    };

    try {
      // 1. Mobile viewport (<768px): Sidebar returns null, toggleSidebar & Cmd/Ctrl+B are no-ops, trigger hidden on mobile
      setViewportWidth(390);
      const mobileProbe = render(
        <SidebarProvider defaultOpen disableMobileSheet>
          <Sidebar>
            <div>移动端不应出现的侧栏内容</div>
          </Sidebar>
          <SidebarProbe />
        </SidebarProvider>
      );
      assert.equal(mobileProbe.getByTestId("probe-state").textContent, "true:true:false");
      assert.equal(document.querySelector('[data-slot="sidebar"]'), null);
      assert.equal(document.querySelector('[data-mobile="true"]'), null);

      fireEvent.click(mobileProbe.getByRole("button", { name: "probe-toggle" }));
      fireEvent.keyDown(window, { key: "b", metaKey: true });
      fireEvent.keyDown(window, { key: "b", ctrlKey: true });
      assert.equal(mobileProbe.getByTestId("probe-state").textContent, "true:true:false");
      assert.equal(document.querySelector('[data-mobile="true"]'), null);
      cleanup();

      const mobileShell = render(
        <TooltipProvider>
          <AppShell
            activeTab="backup"
            onChangeTab={() => undefined}
            accounts={[demoAcc]}
            activeChatAccount={null}
            onSelectAccount={() => undefined}
            onClearChat={() => undefined}
            themeMode="system"
            darkMode={false}
            onChangeTheme={() => undefined}
          >
            <div>主内容</div>
          </AppShell>
        </TooltipProvider>
      );
      const mobileTrigger = document.querySelector('[data-sidebar="trigger"]');
      assert.ok(mobileTrigger);
      assert.ok(mobileTrigger.className.includes("hidden"));
      assert.ok(mobileTrigger.className.includes("md:inline-flex"));
      assert.equal(document.querySelector('[data-mobile="true"]'), null);
      fireEvent.keyDown(window, { key: "b", metaKey: true });
      assert.equal(document.querySelector('[data-mobile="true"]'), null);
      assert.ok(mobileShell.getByLabelText("移动端底部导航"));
      cleanup();

      // 2. Desktop viewport (>=768px): Sidebar, trigger, and Cmd+B remain 100% functional
      setViewportWidth(1280);
      render(
        <TooltipProvider>
          <AppShell
            activeTab="backup"
            onChangeTab={() => undefined}
            accounts={[demoAcc]}
            activeChatAccount={null}
            onSelectAccount={() => undefined}
            onClearChat={() => undefined}
            themeMode="system"
            darkMode={false}
            onChangeTheme={() => undefined}
          >
            <div>桌面主内容</div>
          </AppShell>
        </TooltipProvider>
      );

      const sidebarEl = document.querySelector('[data-slot="sidebar"]');
      assert.ok(sidebarEl);
      assert.equal(sidebarEl.getAttribute("data-state"), "expanded");

      const headerEl = document.querySelector("header");
      assert.ok(headerEl);
      assert.equal(headerEl.className.includes("sticky"), false);
      assert.ok(headerEl.className.includes("shrink-0"));
      assert.ok(headerEl.className.includes("touch-none"));
      assert.ok(headerEl.className.includes("overscroll-none"));
      const insetEl = document.querySelector('[data-slot="sidebar-inset"]');
      assert.ok(insetEl);
      assert.ok(insetEl.className.includes("min-h-0"));
      assert.ok(insetEl.className.includes("h-full"));
      assert.ok(insetEl.className.includes("max-h-dvh"));
      assert.ok(insetEl.className.includes("overflow-hidden"));
      const wrapperEl = document.querySelector('[data-slot="sidebar-wrapper"]');
      assert.ok(wrapperEl);
      assert.ok(wrapperEl.className.includes("fixed"));
      assert.ok(wrapperEl.className.includes("inset-0"));
      assert.ok(wrapperEl.className.includes("h-dvh"));
      assert.ok(wrapperEl.className.includes("overflow-hidden"));
      assert.equal(document.querySelector('[data-sidebar="rail"]'), null);

      const desktopTrigger = document.querySelector('[data-sidebar="trigger"]') as HTMLElement | null;
      assert.ok(desktopTrigger);
      fireEvent.click(desktopTrigger);
      assert.equal(sidebarEl.getAttribute("data-state"), "collapsed");
      fireEvent.click(desktopTrigger);
      assert.equal(sidebarEl.getAttribute("data-state"), "expanded");

      fireEvent.keyDown(window, { key: "b", metaKey: true });
      assert.equal(sidebarEl.getAttribute("data-state"), "collapsed");
      fireEvent.keyDown(window, { key: "b", metaKey: true });
      assert.equal(sidebarEl.getAttribute("data-state"), "expanded");
    } finally {
      if (origInnerWidth) {
        Object.defineProperty(window, "innerWidth", origInnerWidth);
      }
      window.matchMedia = origMatchMedia;
    }
  });

  it("ImportArchiveDialog shows live wxbackup migration progress, cancel, and auto-observes active accounts on reopen", async () => {
    const origScan = api.scanWxBackupFolder;
    const origImport = api.importWxBackupFolder;
    const origCancel = api.cancelBackup;

    let cancelledWxid = "";
    let closeCalls = 0;
    let importedCalls = 0;

    api.scanWxBackupFolder = async (folderPath) => ({
      code: API_CODE.OK,
      msg: "ok",
      folder_path: folderPath,
      hints: [],
      accounts: [
        {
          wxid: "wxid_mig_1",
          nickname: "迁移测试号",
          xb_path: "/protocol-shares/wxid_mig_1/test.xb",
          account_dir: "/protocol-shares/wxid_mig_1",
          media_root_dir: "/protocol-shares/wxid_mig_1",
          sessions_count: 12,
          friends_count: 8,
          groups_count: 4,
          messages_count: 15000,
          first_msg_time: 1_700_000_000,
          last_msg_time: 1_733_800_000,
          estimated_size_bytes: 10 * 1024 * 1024,
          has_backup_media: true,
          has_migration_media: false,
          already_exists: false,
          existing_messages: 0,
        },
      ],
    });
    api.importWxBackupFolder = async (params) => {
      assert.equal(params.async, true);
      return {
        code: API_CODE.OK,
        msg: "ok",
        started: true,
        async: true,
        folder_path: params.path,
        media_mode: params.media_mode ?? "copy",
        targets: [
          {
            wxid: "wxid_mig_1",
            nickname: "迁移测试号",
            messages_count: 15000,
          },
        ],
      };
    };
    api.cancelBackup = async (wxid) => {
      cancelledWxid = wxid;
      return {
        code: API_CODE.OK,
        msg: "迁移已取消",
        state: {
          wxid,
          status: TASK_STATUS.CANCELLED,
          stage: "wxbackup_import",
          proc: 0.48,
          stage_fetch_proc: 0,
          stage_sync_proc: 0,
          stage_index_proc: 0,
          msg: "迁移已取消",
          session_count: 12,
          sessions_done: 5,
          message_count: 15000,
          added_messages: 7200,
          size_bytes: 1024,
          speed_bps: 0,
          eta_ms: 0,
          updated_at: 1_733_800_100,
        },
      };
    };

    try {
      const runningAccount: WxAccount = {
        wxid: "wxid_mig_1",
        nickname: "迁移测试号",
        head: "",
        status: 0,
        conn_state: "offline",
        backup_status: TASK_STATUS.RUNNING,
        backup_stage: "wxbackup_import",
        backup_proc: 0.48,
        backup_msg: "正在构建全文检索索引 48%",
        backup_sessions_count: 12,
        backup_messages_count: 15000,
        speed_bps: 2048,
        eta_ms: 15000,
      };

      const { getAllByText, getByRole, getByText, rerender } = render(
        <TooltipProvider>
          <ImportArchiveDialog
            open={true}
            accounts={[]}
            onOpenChange={(next) => {
              if (!next) closeCalls += 1;
            }}
            onImported={() => {
              importedCalls += 1;
            }}
          />
        </TooltipProvider>
      );

      fireEvent.click(getByRole("button", { name: "扫描识别" }));
      await waitFor(() => {
        assert.ok(getByText("迁移测试号"));
      });

      fireEvent.click(getByRole("button", { name: "开始迁移导入" }));
      await waitFor(() => {
        assert.ok(getByRole("button", { name: "转入后台继续" }));
        assert.ok(getByRole("button", { name: "取消迁移" }));
      });
      // Must NOT auto-close after started: true
      assert.equal(closeCalls, 0);

      // Update live account progress via props
      rerender(
        <TooltipProvider>
          <ImportArchiveDialog
            open={true}
            accounts={[runningAccount]}
            onOpenChange={(next) => {
              if (!next) closeCalls += 1;
            }}
            onImported={() => {
              importedCalls += 1;
            }}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText("48%"));
        assert.ok(getByText("重建索引"));
        assert.ok(getByText("正在构建全文检索索引 48%"));
        assert.ok(getByText(/2\.0 KB\/s/));
        assert.ok(getByText(/约 15 秒/));
      });

      // Transition to completed summary Alert
      rerender(
        <TooltipProvider>
          <ImportArchiveDialog
            open={true}
            accounts={[
              {
                ...runningAccount,
                backup_status: TASK_STATUS.COMPLETED,
                backup_stage: "completed",
                backup_proc: 1,
                backup_msg: "微备份数据迁移完成",
                speed_bps: 0,
                eta_ms: 0,
              },
            ]}
            onOpenChange={(next) => {
              if (!next) closeCalls += 1;
            }}
            onImported={() => {
              importedCalls += 1;
            }}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getAllByText("微备份数据迁移完成").length >= 1);
        assert.ok(document.querySelector('[data-slot="alert-title"]')?.textContent?.includes("微备份数据迁移完成"));
        assert.ok(importedCalls >= 2);
      });
      cleanup();

      // Reopening while another account is actively migrating auto-enters live view & supports cancel
      const reopenView = render(
        <TooltipProvider>
          <ImportArchiveDialog
            open={true}
            accounts={[runningAccount]}
            onOpenChange={() => undefined}
            onImported={() => undefined}
          />
        </TooltipProvider>
      );
      await waitFor(() => {
        assert.ok(reopenView.getByText("48%"));
        assert.ok(reopenView.getByRole("button", { name: "取消迁移" }));
      });
      fireEvent.click(reopenView.getByRole("button", { name: "取消迁移" }));
      await waitFor(() => {
        assert.equal(cancelledWxid, "wxid_mig_1");
      });
    } finally {
      api.scanWxBackupFolder = origScan;
      api.importWxBackupFolder = origImport;
      api.cancelBackup = origCancel;
    }
  });

  it("ImportArchiveDialog archive tab runs ?async=1 two-phase progress with SSE stage updates and completion", async () => {
    const origImportPkg = api.importMigrationPackage;
    const origGetImportJob = api.getImportJob;

    api.importMigrationPackage = async (_file, opts) => {
      assert.equal(opts?.async, true);
      opts?.onProgress?.(65);
      return {
        code: API_CODE.OK,
        msg: "ok",
        started: true,
        job_id: "job_arc_1",
      };
    };
    api.getImportJob = async (jobId) => ({
      code: API_CODE.OK,
      msg: "ok",
      job: {
        job_id: jobId,
        status: "running",
        phase: "unpacking",
        proc: 0.15,
        msg: "正在解压迁移包...",
      },
    });

    try {
      const { getByRole, getByText } = render(
        <TooltipProvider>
          <ImportArchiveDialog
            open={true}
            accounts={[]}
            onOpenChange={() => undefined}
            onImported={() => undefined}
          />
        </TooltipProvider>
      );

      const archiveTabTrigger = getByRole("tab", { name: /兰言迁移包/ });
      fireEvent.pointerDown(archiveTabTrigger, { button: 0, ctrlKey: false });
      fireEvent.mouseDown(archiveTabTrigger);
      fireEvent.click(archiveTabTrigger);

      const fileInput = await waitFor(() => {
        const el = document.body.querySelector('input[type="file"]') as HTMLInputElement | null;
        assert.ok(el);
        return el;
      });
      const mockFile = new File(["mock-archive"], "backup.tar.gz", { type: "application/gzip" });
      fireEvent.change(fileInput, { target: { files: [mockFile] } });

      fireEvent.click(getByRole("button", { name: "开始导入" }));

      await waitFor(() => {
        assert.ok(getByText(/阶段 2 \/ 2/));
        assert.ok(getByText("解压迁移包"));
        assert.ok(getByText("校验数据库"));
        assert.ok(getByText("恢复账号数据"));
        assert.ok(getByText("恢复媒体缓存"));
      });

      const sseEvent = new CustomEvent<ArchiveImportProgressEvent>(ARCHIVE_IMPORT_PROGRESS_EVENT, {
        detail: {
          job_id: "job_arc_1",
          status: "running",
          phase: "restoring_media",
          proc: 0.72,
          msg: "正在恢复媒体缓存 72/100",
        },
      });
      window.dispatchEvent(sseEvent);

      await waitFor(() => {
        assert.ok(getByText("72%"));
        assert.ok(getByText("正在恢复媒体缓存 72/100"));
      });

      const doneEvent = new CustomEvent<ArchiveImportProgressEvent>(ARCHIVE_IMPORT_PROGRESS_EVENT, {
        detail: {
          job_id: "job_arc_1",
          status: "completed",
          phase: "completed",
          proc: 1,
          msg: "导入完成",
          imported: {
            wxid: "wxid_arc_1",
            nickname: "归档测试号",
            sessions_count: 6,
            messages_count: 888,
            media_files_restored: 34,
          },
        },
      });
      window.dispatchEvent(doneEvent);

      await waitFor(() => {
        assert.ok(getByText("导入完成，可直接浏览与导出"));
        assert.ok(getByText("归档测试号"));
      });
    } finally {
      api.importMigrationPackage = origImportPkg;
      api.getImportJob = origGetImportJob;
    }
  });

  it("HomePage renders ETA on active backup cards and allows clicking migrating button to reopen dialog", () => {
    let importOpened = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 1, msg: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    try {
      const migratingAcc: WxAccount = {
        wxid: "wxid_home_mig",
        nickname: "首页进度号",
        head: "",
        status: 0,
        conn_state: "offline",
        backup_status: TASK_STATUS.RUNNING,
        backup_stage: "wxbackup_import",
        backup_proc: 0.42,
        backup_msg: "正在导入消息",
        speed_bps: 1024,
        eta_ms: 12000,
      };

      const { getByRole, getByText } = render(
        <TooltipProvider>
          <HomePage
            accounts={[migratingAcc]}
            loading={false}
            listReady={true}
            onRefresh={async () => undefined}
            onStartAddAccount={() => undefined}
            onStartBackup={() => undefined}
            onStartRestore={() => undefined}
            onReloginAccount={() => undefined}
            onLogoutAccount={async () => undefined}
            onStartImport={() => {
              importOpened = true;
            }}
            onOpenChat={() => undefined}
            onOpenDelete={() => undefined}
          />
        </TooltipProvider>
      );

      assert.ok(getByText(/1\.0 KB\/s · 约 12 秒 · 42%/));
      const migBtn = getByRole("button", { name: /迁移中 42%/ }) as HTMLButtonElement;
      assert.equal(migBtn.disabled, false);
      fireEvent.click(migBtn);
      assert.equal(importOpened, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("StorageCacheBanner displays detected_dirs paths, passes suggested path to onReviewMigration, and forces refresh on card", async () => {
    const origGetTempCacheStats = api.getTempCacheStats;
    const forceFlags: Array<boolean | undefined> = [];
    const reviewedPaths: Array<string | undefined> = [];

    api.getTempCacheStats = async (opts) => {
      forceFlags.push(opts?.force);
      return {
        code: API_CODE.OK,
        msg: "ok",
        disk_free_bytes: 20 * 1024 * 1024 * 1024,
        disk_total_bytes: 100 * 1024 * 1024 * 1024,
        disk_low_space: false,
        encrypted_temp_bytes: 80 * 1024 * 1024,
        encrypted_temp_files: 3,
        aborted_unreferenced_bytes: 16 * 1024 * 1024,
        aborted_unreferenced_files: 2,
        update_staging_bytes: 0,
        media_cache_bytes: 4 * 1024 * 1024,
        reclaimable_bytes: 0,
        scanned_roots: ["/protocol-shares", "/data"],
        detected_dirs: [
          {
            path: "/protocol-shares/wxid_legacy",
            encrypted_temp_bytes: 80 * 1024 * 1024,
            encrypted_temp_files: 3,
            aborted_unreferenced_bytes: 0,
            aborted_unreferenced_files: 0,
            total_bytes: 80 * 1024 * 1024,
          },
          {
            path: "/data/temp_mig",
            encrypted_temp_bytes: 0,
            encrypted_temp_files: 0,
            aborted_unreferenced_bytes: 16 * 1024 * 1024,
            aborted_unreferenced_files: 2,
            total_bytes: 16 * 1024 * 1024,
          },
        ],
      };
    };

    try {
      const bannerView = render(
        <TooltipProvider>
          <StorageCacheBanner
            variant="banner"
            onReviewMigration={(suggestedPath) => {
              reviewedPaths.push(suggestedPath);
            }}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(bannerView.getByText("/protocol-shares/wxid_legacy"));
        assert.ok(bannerView.getByText("/data/temp_mig"));
      });
      fireEvent.click(bannerView.getByRole("button", { name: "扫描微备份目录" }));
      assert.equal(reviewedPaths[0], "/protocol-shares/wxid_legacy");
      cleanup();

      const cardView = render(
        <TooltipProvider>
          <StorageCacheBanner
            variant="card"
            onReviewMigration={(suggestedPath) => {
              reviewedPaths.push(suggestedPath);
            }}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(cardView.getByText("/protocol-shares/wxid_legacy"));
        assert.ok(cardView.getByText("/data/temp_mig"));
      });
      const scanBtns = cardView.getAllByRole("button", { name: "扫描此目录" });
      assert.equal(scanBtns.length, 2);
      fireEvent.click(scanBtns[1]);
      assert.equal(reviewedPaths[1], "/data/temp_mig");

      fireEvent.click(cardView.getByRole("button", { name: "重新扫描存储缓存" }));
      await waitFor(() => {
        assert.equal(forceFlags.includes(true), true);
      });
    } finally {
      api.getTempCacheStats = origGetTempCacheStats;
    }
  });

  it("HomePage renders three-stage segmented progress for phone transfer, parsing, and ingest", () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 1, msg: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    try {
      const transferringAcc: WxAccount = {
        wxid: "wxid_seg_1",
        nickname: "分段进度号",
        head: "",
        status: 1,
        conn_state: "online",
        backup_status: TASK_STATUS.RUNNING,
        backup_stage: "fetching",
        remote_phase: "transferring",
        backup_proc: 0.45,
        stage_transfer_proc: 0.95,
        stage_parse_proc: 0,
        stage_sync_proc: 0,
        stage_index_proc: 0,
        backup_msg: "接收手机迁移数据",
        speed_bps: 77 * 1024 * 1024,
      };

      const { getByText, queryByText, rerender } = render(
        <TooltipProvider>
          <HomePage
            accounts={[transferringAcc]}
            loading={false}
            listReady={true}
            onRefresh={async () => undefined}
            onStartAddAccount={() => undefined}
            onStartBackup={() => undefined}
            onStartRestore={() => undefined}
            onReloginAccount={() => undefined}
            onLogoutAccount={async () => undefined}
            onStartImport={() => undefined}
            onOpenChat={() => undefined}
            onOpenDelete={() => undefined}
          />
        </TooltipProvider>
      );

      assert.ok(getByText("77.0 MB/s"));
      assert.equal(queryByText(/45%/), null);
      assert.ok(getByText("1. 手机传输"));
      assert.ok(getByText("95%"));
      assert.ok(getByText("2. 解密整理"));
      assert.ok(getByText("3. 合库索引"));

      rerender(
        <TooltipProvider>
          <HomePage
            accounts={[
              {
                ...transferringAcc,
                remote_phase: "parsing",
                stage_transfer_proc: 1,
                stage_parse_proc: 0.4,
                backup_msg: "正在解密迁移包",
                speed_bps: 0,
              },
            ]}
            loading={false}
            listReady={true}
            onRefresh={async () => undefined}
            onStartAddAccount={() => undefined}
            onStartBackup={() => undefined}
            onStartRestore={() => undefined}
            onReloginAccount={() => undefined}
            onLogoutAccount={async () => undefined}
            onStartImport={() => undefined}
            onOpenChat={() => undefined}
            onOpenDelete={() => undefined}
          />
        </TooltipProvider>
      );

      assert.ok(getByText("100%"));
      assert.ok(getByText("40%"));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("StorageCacheBanner suppresses low-space alert when cache is negligible and alerts only when cache is large", async () => {
    const origGetTempCacheStats = api.getTempCacheStats;
    let currentReport: Awaited<ReturnType<typeof api.getTempCacheStats>> = {
      code: API_CODE.OK,
      msg: "ok",
      disk_free_bytes: 5 * 1024 * 1024 * 1024,
      disk_total_bytes: 100 * 1024 * 1024 * 1024,
      disk_low_space: true,
      active_upload: true,
      encrypted_temp_bytes: 0,
      encrypted_temp_files: 0,
      aborted_unreferenced_bytes: 0,
      aborted_unreferenced_files: 0,
      update_staging_bytes: 0,
      media_cache_bytes: 1024 * 1024,
      reclaimable_bytes: 0,
      scanned_roots: ["/data"],
      detected_dirs: [],
    };
    api.getTempCacheStats = async () => currentReport;

    try {
      const noCacheView = render(
        <TooltipProvider>
          <StorageCacheBanner variant="banner" />
        </TooltipProvider>
      );
      await waitFor(() => {
        assert.equal(noCacheView.container.firstChild, null);
      });
      cleanup();

      currentReport = {
        ...currentReport,
        active_upload: false,
        update_staging_bytes: 128 * 1024 * 1024,
        reclaimable_bytes: 128 * 1024 * 1024,
      };
      const highCacheView = render(
        <TooltipProvider>
          <StorageCacheBanner variant="banner" />
        </TooltipProvider>
      );
      await waitFor(() => {
        assert.ok(highCacheView.getByText(/存储空间告急/));
        assert.ok(highCacheView.getByRole("button", { name: "清理缓存" }));
      });
    } finally {
      api.getTempCacheStats = origGetTempCacheStats;
    }
  });

  it("StorageCacheBanner allows one-click cleanup of reclaimable encrypted chunks and opt-in unreferenced migration files", async () => {
    const origGetTempCacheStats = api.getTempCacheStats;
    const origCleanupTempCache = api.cleanupTempCache;
    const cleanupPayloads: Array<Record<string, unknown>> = [];

    const reportWithResiduals: Awaited<ReturnType<typeof api.getTempCacheStats>> = {
      code: API_CODE.OK,
      msg: "ok",
      disk_free_bytes: 5 * 1024 * 1024 * 1024,
      disk_total_bytes: 100 * 1024 * 1024 * 1024,
      disk_low_space: true,
      active_upload: false,
      encrypted_temp_bytes: 200 * 1024 * 1024,
      encrypted_temp_files: 4,
      aborted_unreferenced_bytes: 120 * 1024 * 1024,
      aborted_unreferenced_files: 12,
      update_staging_bytes: 0,
      media_cache_bytes: 0,
      reclaimable_bytes: 200 * 1024 * 1024,
      scanned_roots: ["/protocol-shares"],
      detected_dirs: [
        {
          path: "/protocol-shares",
          encrypted_temp_bytes: 200 * 1024 * 1024,
          encrypted_temp_files: 4,
          aborted_unreferenced_bytes: 120 * 1024 * 1024,
          aborted_unreferenced_files: 12,
          total_bytes: 320 * 1024 * 1024,
        },
      ],
    };

    api.getTempCacheStats = async () => reportWithResiduals;
    api.cleanupTempCache = async (opts) => {
      cleanupPayloads.push((opts ?? {}) as Record<string, unknown>);
      return {
        ...reportWithResiduals,
        disk_low_space: false,
        encrypted_temp_bytes: 0,
        encrypted_temp_files: 0,
        aborted_unreferenced_bytes: opts?.includeUnreferencedMigration ? 0 : 120 * 1024 * 1024,
        aborted_unreferenced_files: opts?.includeUnreferencedMigration ? 0 : 12,
        reclaimable_bytes: 0,
        deleted_files: opts?.includeUnreferencedMigration ? 16 : 4,
        unlinked_bytes: 200 * 1024 * 1024,
        actual_disk_freed_bytes: 200 * 1024 * 1024,
        protocol_restarted: false,
        readonly_blocked: false,
      };
    };

    try {
      const bannerView = render(
        <TooltipProvider>
          <StorageCacheBanner variant="banner" onReviewMigration={() => undefined} />
        </TooltipProvider>
      );
      await waitFor(() => {
        assert.ok(bannerView.getByRole("button", { name: "一键清理" }));
        assert.ok(bannerView.getByRole("button", { name: "扫描微备份目录" }));
      });
      fireEvent.click(bannerView.getByRole("button", { name: "一键清理" }));
      await waitFor(() => {
        assert.equal(cleanupPayloads.length, 1);
      });
      assert.equal(cleanupPayloads[0]!.includeEncryptedTemp, true);
      assert.equal(cleanupPayloads[0]!.includeUnreferencedMigration, false);
      cleanup();

      const cardView = render(
        <TooltipProvider>
          <StorageCacheBanner variant="card" />
        </TooltipProvider>
      );
      await waitFor(() => {
        assert.ok(cardView.getByText(/同时清理未入库的迁移目录冗余文件/));
      });
      fireEvent.click(cardView.getByText(/同时清理未入库的迁移目录冗余文件/));
      fireEvent.click(cardView.getByRole("button", { name: "一键清理缓存与加密残留" }));
      await waitFor(() => {
        assert.equal(cleanupPayloads.length, 2);
      });
      assert.equal(cleanupPayloads[1]!.includeEncryptedTemp, true);
      assert.equal(cleanupPayloads[1]!.includeUnreferencedMigration, true);
    } finally {
      api.getTempCacheStats = origGetTempCacheStats;
      api.cleanupTempCache = origCleanupTempCache;
    }
  });

  it("StorageCacheBanner differentiates unsynced .xb (one-click import) from post-import cleanable unreferenced leftovers", async () => {
    const origGetTempCacheStats = api.getTempCacheStats;
    const origCleanupTempCache = api.cleanupTempCache;
    const reviewed: Array<string | undefined> = [];
    const cleanPayloads: Array<Record<string, unknown>> = [];

    let reportState: Awaited<ReturnType<typeof api.getTempCacheStats>> = {
      code: API_CODE.OK,
      msg: "ok",
      disk_free_bytes: 50 * 1024 * 1024 * 1024,
      disk_total_bytes: 100 * 1024 * 1024 * 1024,
      disk_low_space: false,
      active_upload: false,
      has_unsynced_xb: true,
      cleanable_unreferenced_bytes: 0,
      encrypted_temp_bytes: 0,
      encrypted_temp_files: 0,
      aborted_unreferenced_bytes: 0,
      aborted_unreferenced_files: 0,
      update_staging_bytes: 0,
      media_cache_bytes: 0,
      reclaimable_bytes: 0,
      scanned_roots: ["/protocol-shares"],
      detected_dirs: [
        {
          path: "/protocol-shares",
          encrypted_temp_bytes: 0,
          encrypted_temp_files: 0,
          aborted_unreferenced_bytes: 0,
          aborted_unreferenced_files: 0,
          total_bytes: 0,
          has_unsynced_xb: true,
        },
      ],
    };

    api.getTempCacheStats = async () => reportState;
    api.cleanupTempCache = async (opts) => {
      cleanPayloads.push((opts ?? {}) as Record<string, unknown>);
      return {
        ...reportState,
        aborted_unreferenced_bytes: 0,
        aborted_unreferenced_files: 0,
        cleanable_unreferenced_bytes: 0,
        reclaimable_bytes: 0,
        detected_dirs: [],
        deleted_files: 120,
        unlinked_bytes: 200 * 1024 * 1024,
        actual_disk_freed_bytes: 200 * 1024 * 1024,
        protocol_restarted: false,
        readonly_blocked: false,
      };
    };

    try {
      const unsyncedView = render(
        <TooltipProvider>
          <StorageCacheBanner
            variant="banner"
            onReviewMigration={(p) => reviewed.push(p)}
          />
        </TooltipProvider>
      );
      await waitFor(() => {
        assert.ok(unsyncedView.getByRole("button", { name: "一键导入历史备份" }));
      });
      fireEvent.click(unsyncedView.getByRole("button", { name: "一键导入历史备份" }));
      assert.equal(reviewed[0], "/protocol-shares");
      cleanup();

      // After .xb import completes: has_unsynced_xb=false and cleanable_unreferenced_bytes > 0 -> offers one-click residual clean
      reportState = {
        ...reportState,
        has_unsynced_xb: false,
        aborted_unreferenced_bytes: 200 * 1024 * 1024,
        aborted_unreferenced_files: 120,
        cleanable_unreferenced_bytes: 200 * 1024 * 1024,
        detected_dirs: [
          {
            path: "/protocol-shares",
            encrypted_temp_bytes: 0,
            encrypted_temp_files: 0,
            aborted_unreferenced_bytes: 200 * 1024 * 1024,
            aborted_unreferenced_files: 120,
            total_bytes: 200 * 1024 * 1024,
            has_unsynced_xb: false,
          },
        ],
      };
      const cleanableView = render(
        <TooltipProvider>
          <StorageCacheBanner
            variant="banner"
            onReviewMigration={(p) => reviewed.push(p)}
          />
        </TooltipProvider>
      );
      await waitFor(() => {
        assert.ok(cleanableView.getByText(/已归档迁移残留/));
        assert.ok(cleanableView.getByRole("button", { name: "一键清理残留" }));
      });
      fireEvent.click(cleanableView.getByRole("button", { name: "一键清理残留" }));
      await waitFor(() => {
        assert.equal(cleanPayloads.length, 1);
      });
      assert.equal(cleanPayloads[0]!.includeEncryptedTemp, true);
      assert.equal(cleanPayloads[0]!.includeUnreferencedMigration, true);
    } finally {
      api.getTempCacheStats = origGetTempCacheStats;
      api.cleanupTempCache = origCleanupTempCache;
    }
  });

  it("ImportArchiveDialog pre-fills initialFolderPath and auto-scans when autoScanOnOpen is true", async () => {
    const origScan = api.scanWxBackupFolder;
    const scannedTargets: string[] = [];

    api.scanWxBackupFolder = async (folderPath) => {
      scannedTargets.push(folderPath);
      return {
        code: API_CODE.OK,
        msg: "ok",
        folder_path: folderPath,
        hints: [],
        accounts: [
          {
            wxid: "wxid_auto_1",
            nickname: "自动扫描账号",
            xb_path: `${folderPath}/msg.xb`,
            account_dir: folderPath,
            media_root_dir: folderPath,
            sessions_count: 2,
            friends_count: 1,
            groups_count: 1,
            messages_count: 120,
            first_msg_time: 1_700_000_000,
            last_msg_time: 1_733_800_000,
            estimated_size_bytes: 1024 * 1024,
            has_backup_media: false,
            has_migration_media: false,
            already_exists: false,
            existing_messages: 0,
          },
        ],
      };
    };

    try {
      const { getByDisplayValue, getByText } = render(
        <TooltipProvider>
          <ImportArchiveDialog
            open={true}
            accounts={[]}
            initialFolderPath="/protocol-shares/detected_dir"
            autoScanOnOpen={true}
            onOpenChange={() => undefined}
            onImported={() => undefined}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.deepEqual(scannedTargets, ["/protocol-shares/detected_dir"]);
        assert.ok(getByDisplayValue("/protocol-shares/detected_dir"));
        assert.ok(getByText("自动扫描账号"));
      });
    } finally {
      api.scanWxBackupFolder = origScan;
    }
  });

  it("useAppController handles NEED_PWD_EVENT outside /chat with unlock purpose and emits ACCOUNT_UNLOCKED_EVENT without redirecting", async () => {
    const origBootstrap = api.getBootstrap;
    const lockedAcc: WxAccount = {
      wxid: "wxid_locked_logs",
      nickname: "加密账号",
      head: "",
      status: 1,
      conn_state: "online",
      have_pwd: true,
    };
    api.getBootstrap = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      version: "1.1.18",
      device: {
        code: API_CODE.OK,
        msg: "ok",
        device_name: "Test-Mac",
        local_device_name: "Test-Mac",
        custom_device_name: "",
        source: "local",
      },
      bridge_configured: true,
      users: [lockedAcc],
    });

    const unlockedEvents: Array<string | undefined> = [];
    const onUnlocked = (ev: Event) => {
      unlockedEvents.push((ev as CustomEvent<{ wxid?: string }>).detail?.wxid);
    };
    window.addEventListener(ACCOUNT_UNLOCKED_EVENT, onUnlocked);
    window.history.replaceState(null, "", "/logs");

    try {
      const { result } = renderHook(() => useAppController());
      await waitFor(() => {
        assert.equal(result.current.listReady, true);
      });
      assert.equal(result.current.route.page, "logs");

      act(() => {
        window.dispatchEvent(
          new CustomEvent(NEED_PWD_EVENT, { detail: { wxid: lockedAcc.wxid } })
        );
      });
      assert.equal(result.current.pwdDialog.open, true);
      assert.equal(result.current.pwdDialog.purpose, "unlock");
      assert.equal(isAccountUnlocked(lockedAcc.wxid), false);

      act(() => {
        result.current.handlePasswordVerified();
      });
      assert.equal(isAccountUnlocked(lockedAcc.wxid), true);
      assert.equal(result.current.route.page, "logs");
      assert.deepEqual(unlockedEvents, [lockedAcc.wxid]);
    } finally {
      window.removeEventListener(ACCOUNT_UNLOCKED_EVENT, onUnlocked);
      window.history.replaceState(null, "", "/");
      sessionStorage.clear();
      api.getBootstrap = origBootstrap;
    }
  });

  it("LogsPage pauses polling on 401 ApiHttpError until ACCOUNT_UNLOCKED_EVENT fires, then re-fetches", async () => {
    const origGetAppLogs = api.getAppLogs;
    const origSetInterval = window.setInterval;
    const origClearInterval = window.clearInterval;

    let calls = 0;
    let locked = true;
    const intervalCallbacks: Array<() => void> = [];
    const activeIntervals = new Set<number>();
    let nextTimerId = 100;

    window.setInterval = ((cb: TimerHandler) => {
      const id = ++nextTimerId;
      activeIntervals.add(id);
      if (typeof cb === "function") {
        intervalCallbacks.push(cb as () => void);
      }
      return id;
    }) as typeof window.setInterval;

    window.clearInterval = ((id?: number) => {
      if (typeof id === "number") {
        activeIntervals.delete(id);
      }
    }) as typeof window.clearInterval;

    api.getAppLogs = async () => {
      calls += 1;
      if (locked) {
        throw new ApiHttpError(401, "需要输入访问密码解锁此账号");
      }
      return {
        code: API_CODE.OK,
        msg: "ok",
        logs: [
          {
            id: 1,
            ts: 1_797_106_227_266,
            level: "info",
            source: "app",
            message: "解锁后日志加载成功",
          },
        ],
        live: {
          bridgeConfigured: true,
          driverName: "direct-protocol",
          accounts: [],
        },
      };
    };

    try {
      const { getByText, queryByText } = render(
        <TooltipProvider>
          <LogsPage />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText("需要验证访问密码"));
        assert.ok(getByText("需要输入访问密码解锁此账号"));
      });
      assert.equal(calls, 1);
      // Polling interval must be paused/cleared while authBlocked is true
      assert.equal(activeIntervals.size, 0);

      // Unlocking fires ACCOUNT_UNLOCKED_EVENT -> clears authBlocked, immediately re-fetches, and resumes polling
      locked = false;
      act(() => {
        window.dispatchEvent(
          new CustomEvent(ACCOUNT_UNLOCKED_EVENT, { detail: { wxid: "wxid_locked_logs" } })
        );
      });

      await waitFor(() => {
        assert.ok(getByText("解锁后日志加载成功"));
      });
      assert.equal(calls, 2);
      assert.equal(queryByText("需要验证访问密码"), null);
      assert.equal(activeIntervals.size, 1);
    } finally {
      window.setInterval = origSetInterval;
      window.clearInterval = origClearInterval;
      api.getAppLogs = origGetAppLogs;
    }
  });

  it("HelpPage shows elapsed time, rich pulling progress, and exits updating state when clicking 取消更新", async () => {
    const origCheckForUpdates = api.checkForUpdates;
    const origGetUpdateStatus = api.getUpdateStatus;
    const origCancelUpdate = api.cancelUpdate;

    let cancelCalls = 0;

    api.checkForUpdates = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      supported: true,
      update_method: "docker_socket",
      current: {
        version: "1.1.19",
        vcs_ref: "abc1234",
        build_date: "2026-12-13T00:00:00Z",
        image_ref: "ghcr.io/syntaxy-lab/amicite-app:latest",
        digest: "sha256:1111",
      },
      remote: {
        version: "1.1.20",
        digest: "sha256:2222",
        vcs_ref: "def5678",
        build_date: "2026-12-13T01:00:00Z",
      },
      has_update: true,
      checked_at: Date.now(),
      resolved_registry: "ghcr.1ms.run",
      registry_latency_ms: 42,
    });

    api.getUpdateStatus = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      phase: "pulling",
      progress: 42,
      message: "Downloading (0fb5a2d1efb5) · 18.2 MB / 48.0 MB · 1.4 MB/s",
      started_at: Date.now() - 85_000,
      updated_at: Date.now(),
    });

    api.cancelUpdate = async () => {
      cancelCalls += 1;
      return {
        code: API_CODE.OK,
        msg: "ok",
        cancelled: true,
        phase: "idle",
        progress: 0,
        message: "已取消更新",
        updated_at: Date.now(),
      };
    };

    try {
      const { getByRole, getByText, queryByRole, queryByText } = render(
        <TooltipProvider>
          <HelpPage versionInfo={{ code: API_CODE.OK, msg: "ok", version: "1.1.19" }} />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText("加速源 ghcr.1ms.run · 42ms"));
        assert.ok(
          getByText("Downloading (0fb5a2d1efb5) · 18.2 MB / 48.0 MB · 1.4 MB/s")
        );
        assert.ok(getByText(/已耗时 \d{2}:\d{2}/));
        assert.ok(getByText("42%"));
        assert.ok(getByRole("button", { name: "取消更新" }));
      });

      fireEvent.click(getByRole("button", { name: "取消更新" }));

      await waitFor(() => {
        assert.equal(cancelCalls, 1);
        assert.equal(Boolean(queryByRole("button", { name: "取消更新" })), false);
        assert.equal(
          Boolean(queryByText("Downloading (0fb5a2d1efb5) · 18.2 MB / 48.0 MB · 1.4 MB/s")),
          false
        );
      });

      // Manual re-check returning direct ghcr.io without latency omits latency suffix cleanly
      api.checkForUpdates = async () => ({
        code: API_CODE.OK,
        msg: "ok",
        supported: true,
        update_method: "docker_socket",
        current: {
          version: "1.1.19",
          vcs_ref: "abc1234",
          build_date: "2026-12-13T00:00:00Z",
          image_ref: "ghcr.io/syntaxy-lab/amicite-app:latest",
          digest: "sha256:1111",
        },
        remote: null,
        has_update: false,
        checked_at: Date.now(),
        resolved_registry: "ghcr.io",
      });
      fireEvent.click(getByRole("button", { name: "检查更新" }));
      await waitFor(() => {
        assert.ok(getByText("直连源 ghcr.io"));
      });
    } finally {
      api.checkForUpdates = origCheckForUpdates;
      api.getUpdateStatus = origGetUpdateStatus;
      api.cancelUpdate = origCancelUpdate;
    }
  });

  it("SelectiveBackupDialog shows incremental anchor date, detects partial remote updates, and submits selective date-filtered sync", async () => {
    const origGetBackupStatus = api.getBackupStatus;
    const origStartBackup = api.startBackup;
    const startCalls: Array<Parameters<typeof api.startBackup>[0]> = [];

    const account: WxAccount = {
      wxid: "wxid_inc_ui",
      nickname: "增量测试号",
      head: "",
      status: 1,
      conn_state: "online",
      backup_sessions_count: 1,
      backup_messages_count: 1200,
      last_time: 1765152000,
    };

    api.getBackupStatus = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      wxid: account.wxid,
      status: TASK_STATUS.IDLE,
      stage: "completed",
      proc: 1,
      incremental_anchor: {
        latest_msg_time: 1765152000,
        last_backup_time: 1765152000,
        recommended_since_time: 1765152000,
        recommended_start_date: "2025-12-08",
        archived_sessions: 1,
        archived_messages: 1200,
      },
      sessions: [
        {
          wxid: "peer_pending",
          nickname: "张三",
          contact_type: 1,
          isgroup: false,
          total: 1200,
          remote_total: 1200,
          raw_remote_total: 5,
          remote_last_time: 1765411200,
          backed_up_last_time: 1765152000,
          has_remote_updates: true,
          unsynced_count: 5,
          size_bytes: 2048,
          estimated_size: 2048,
          last_time: 1765411200,
          display_content: "新消息",
          already_backed_up: true,
          backed_up_count: 1200,
        },
        {
          wxid: "peer_synced",
          nickname: "李四",
          contact_type: 1,
          isgroup: false,
          total: 300,
          remote_total: 300,
          has_remote_updates: false,
          unsynced_count: 0,
          size_bytes: 1024,
          estimated_size: 1024,
          last_time: 1765000000,
          display_content: "已同步",
          already_backed_up: true,
          backed_up_count: 300,
        },
      ],
      history: [
        {
          id: "bak_1",
          time: 1765152000,
          mode: "incremental",
          session_ids: ["peer_pending"],
          session_count: 1,
          message_count: 1200,
          added_messages: 15,
          size_bytes: 4096,
          media_types: ["text"],
          status: "completed",
        },
      ],
    });

    api.startBackup = async (params) => {
      startCalls.push(params);
      return {
        code: API_CODE.OK,
        msg: "ok",
        started: true,
        state: {
          wxid: account.wxid,
          status: TASK_STATUS.COMPLETED,
          stage: "completed",
          proc: 1,
          stage_fetch_proc: 1,
          stage_sync_proc: 1,
          stage_index_proc: 1,
          msg: "备份完成：新增 5 条，累计 1205 条",
          session_count: 1,
          sessions_done: 1,
          message_count: 1205,
          added_messages: 5,
          size_bytes: 4096,
          speed_bps: 0,
          eta_ms: 0,
          updated_at: 1765411205,
        },
      };
    };

    try {
      const { getByRole, getByText } = render(
        <TooltipProvider>
          <SelectiveBackupDialog
            open={true}
            account={account}
            onOpenChange={() => undefined}
            onBackupCompleted={() => undefined}
            onOpenChat={() => undefined}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText("增量断点已就绪"));
        assert.ok(getByText("2025-12-08"));
        assert.ok(getByText("检测到协议端已有待入库新数据"));
      });

      // Expand advanced filter and auto-fill recommended start date
      fireEvent.click(getByRole("button", { name: /同步过滤与核验选项/ }));
      await waitFor(() => {
        assert.ok(getByRole("button", { name: "填入 2025-12-08" }));
      });
      fireEvent.click(getByRole("button", { name: "填入 2025-12-08" }));

      // Expand per-session picker and sync selected pending session
      fireEvent.click(getByRole("button", { name: /按会话勾选同步/ }));
      await waitFor(() => {
        assert.ok(getByText("张三"));
        assert.ok(getByRole("button", { name: "同步所选会话 (1)" }));
      });
      fireEvent.click(getByRole("button", { name: "同步所选会话 (1)" }));

      await waitFor(() => {
        assert.equal(startCalls.length, 1);
      });
      assert.deepEqual(startCalls[0], {
        w: "wxid_inc_ui",
        syncExistingOnly: true,
        mode: "selective",
        sessionIds: ["peer_pending"],
        dateStart: "2025-12-08",
      });
    } finally {
      api.getBackupStatus = origGetBackupStatus;
      api.startBackup = origStartBackup;
    }
  });

  it("SelectiveBackupDialog warns when v3.5 push protocol lacks mobile-readable incremental checkpoint", async () => {
    const origGetBackupStatus = api.getBackupStatus;
    const account: WxAccount = {
      wxid: "wxid_v35_warn",
      nickname: "推送提示测试",
      head: "",
      status: 1,
      conn_state: "online",
      backup_sessions_count: 940,
      backup_messages_count: 869303,
      last_time: 1797171545,
    };

    api.getBackupStatus = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      wxid: account.wxid,
      status: TASK_STATUS.IDLE,
      stage: "completed",
      proc: 1,
      incremental_anchor: {
        latest_msg_time: 1797171545,
        last_backup_time: 1797190085,
        recommended_since_time: 1797171545,
        recommended_start_date: "2026-12-13",
        archived_sessions: 943,
        archived_messages: 869303,
        transfer_mode: "v3.5",
        protocol_last_time: 0,
        protocol_has_checkpoint: false,
      },
      sessions: [],
      history: [],
    });

    try {
      const { getByText, getAllByText } = render(
        <TooltipProvider>
          <SelectiveBackupDialog
            open={true}
            account={account}
            onOpenChange={() => undefined}
            onBackupCompleted={() => undefined}
            onOpenChat={() => undefined}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText("移动端需手选时间"));
        assert.ok(getByText(/移动端当前读不到本地归档断点/));
        assert.ok(getAllByText(/2026-12-13 至今/).length >= 1);
      });
    } finally {
      api.getBackupStatus = origGetBackupStatus;
    }
  });

  it("StorageCacheBanner surfaces redundant imported dirs and confirms deletion via AlertDialog", async () => {
    const origGetTempCacheStats = api.getTempCacheStats;
    const origCleanupTempCache = api.cleanupTempCache;
    const cleanupCalls: Array<Record<string, unknown>> = [];

    api.getTempCacheStats = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      disk_free_bytes: 500 * 1024 ** 3,
      disk_total_bytes: 1024 ** 4,
      disk_low_space: false,
      active_upload: false,
      has_unsynced_xb: false,
      cleanable_unreferenced_bytes: 0,
      redundant_imported_bytes: 80 * 1024 ** 3,
      redundant_disk_freeable_bytes: 900 * 1024 ** 2,
      redundant_imported_dirs: [
        {
          path: "/vol1/1000/Wechat/wxid_wpmp5zoekljn22",
          wxid: "canon_1",
          raw_wxid: "wxid_wpmp5zoekljn22",
          kind: "imported_wxbackup",
          logical_bytes: 80 * 1024 ** 3,
          disk_freeable_bytes: 900 * 1024 ** 2,
          file_count: 1200,
          has_xb: true,
          has_search_index: true,
          all_hardlinked: false,
        },
      ],
      encrypted_temp_bytes: 0,
      encrypted_temp_files: 0,
      aborted_unreferenced_bytes: 0,
      aborted_unreferenced_files: 0,
      update_staging_bytes: 0,
      media_cache_bytes: 0,
      reclaimable_bytes: 0,
      scanned_roots: ["/vol1/1000/Wechat"],
      detected_dirs: [],
    });

    api.cleanupTempCache = async (opts) => {
      cleanupCalls.push((opts ?? {}) as Record<string, unknown>);
      return {
        code: API_CODE.OK,
        msg: "ok",
        disk_free_bytes: 501 * 1024 ** 3,
        disk_total_bytes: 1024 ** 4,
        disk_low_space: false,
        has_unsynced_xb: false,
        cleanable_unreferenced_bytes: 0,
        redundant_imported_bytes: 0,
        redundant_disk_freeable_bytes: 0,
        redundant_imported_dirs: [],
        encrypted_temp_bytes: 0,
        encrypted_temp_files: 0,
        aborted_unreferenced_bytes: 0,
        aborted_unreferenced_files: 0,
        update_staging_bytes: 0,
        media_cache_bytes: 0,
        reclaimable_bytes: 0,
        scanned_roots: ["/vol1/1000/Wechat"],
        detected_dirs: [],
        deleted_files: 1200,
        unlinked_bytes: 900 * 1024 ** 2,
        actual_disk_freed_bytes: 900 * 1024 ** 2,
        protocol_restarted: false,
        readonly_blocked: false,
        removed_redundant_dirs: 1,
        removed_redundant_logical_bytes: 80 * 1024 ** 3,
      };
    };

    try {
      const { getByRole, getByText, queryByRole } = render(
        <TooltipProvider>
          <StorageCacheBanner variant="banner" onReviewMigration={() => undefined} />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText(/检测到 1 个已完整导入的原备份 \/ 冗余目录/));
        assert.ok(getByRole("button", { name: /一键清理冗余目录/ }));
      });

      fireEvent.click(getByRole("button", { name: /一键清理冗余目录/ }));

      await waitFor(() => {
        assert.ok(getByText("确认删除已归档的冗余目录？"));
        assert.ok(getByRole("button", { name: /确认删除冗余目录/ }));
      });

      fireEvent.click(getByRole("button", { name: /确认删除冗余目录/ }));

      await waitFor(() => {
        assert.equal(cleanupCalls.length, 1);
        assert.deepEqual(cleanupCalls[0]?.cleanupImportedDirs, [
          "/vol1/1000/Wechat/wxid_wpmp5zoekljn22",
        ]);
        assert.equal(queryByRole("button", { name: /一键清理冗余目录/ }), null);
      });
    } finally {
      api.getTempCacheStats = origGetTempCacheStats;
      api.cleanupTempCache = origCleanupTempCache;
    }
  });

  it("ImportArchiveDialog detects cleanable redundant source folder after scanning/importing copy mode", async () => {
    const origScan = api.scanWxBackupFolder;
    const origGetTempCacheStats = api.getTempCacheStats;

    api.scanWxBackupFolder = async (folderPath: string) => ({
      code: API_CODE.OK,
      msg: "ok",
      folder_path: folderPath,
      accounts: [
        {
          wxid: "wxid_wpmp5zoekljn22",
          nickname: "John Tao",
          xb_path: `${folderPath}/wxid_wpmp5zoekljn22/wxid_wpmp5zoekljn22.xb`,
          account_dir: `${folderPath}/wxid_wpmp5zoekljn22`,
          media_root_dir: folderPath,
          sessions_count: 934,
          friends_count: 100,
          groups_count: 20,
          messages_count: 857582,
          first_msg_time: 1654251975,
          last_msg_time: 1795452284,
          estimated_size_bytes: 80 * 1024 ** 3,
          has_backup_media: true,
          has_migration_media: true,
          already_exists: true,
          existing_messages: 869303,
        },
      ],
      hints: [],
    });

    api.getTempCacheStats = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      disk_free_bytes: 500 * 1024 ** 3,
      disk_total_bytes: 1024 ** 4,
      disk_low_space: false,
      has_unsynced_xb: false,
      cleanable_unreferenced_bytes: 0,
      redundant_imported_bytes: 80 * 1024 ** 3,
      redundant_disk_freeable_bytes: 900 * 1024 ** 2,
      redundant_imported_dirs: [
        {
          path: "/vol1/1000/Wechat/wxid_wpmp5zoekljn22",
          wxid: "canon_1",
          raw_wxid: "wxid_wpmp5zoekljn22",
          kind: "imported_wxbackup",
          logical_bytes: 80 * 1024 ** 3,
          disk_freeable_bytes: 900 * 1024 ** 2,
          file_count: 1200,
          has_xb: true,
          has_search_index: true,
          all_hardlinked: false,
        },
      ],
      encrypted_temp_bytes: 0,
      encrypted_temp_files: 0,
      aborted_unreferenced_bytes: 0,
      aborted_unreferenced_files: 0,
      update_staging_bytes: 0,
      media_cache_bytes: 0,
      reclaimable_bytes: 0,
      scanned_roots: ["/vol1/1000/Wechat"],
      detected_dirs: [],
    });

    try {
      const { getByRole, getByText } = render(
        <TooltipProvider>
          <ImportArchiveDialog
            open={true}
            accounts={[]}
            initialFolderPath="/vol1/1000/Wechat"
            autoScanOnOpen={true}
            onOpenChange={() => undefined}
            onImported={() => undefined}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText("已识别可清理的原微备份目录"));
        assert.ok(getByRole("button", { name: /一键删除原备份目录/ }));
      });
    } finally {
      api.scanWxBackupFolder = origScan;
      api.getTempCacheStats = origGetTempCacheStats;
    }
  });

  it("AppGlobalDialogs automatically opens RedundantDirsCleanupDialog when background wxbackup import completes", async () => {
    const origGetTempCacheStats = api.getTempCacheStats;
    api.getTempCacheStats = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      disk_free_bytes: 500 * 1024 ** 3,
      disk_total_bytes: 1024 ** 4,
      disk_low_space: false,
      has_unsynced_xb: false,
      cleanable_unreferenced_bytes: 0,
      redundant_imported_bytes: 30 * 1024 ** 3,
      redundant_disk_freeable_bytes: 30 * 1024 ** 3,
      redundant_imported_dirs: [
        {
          path: "/protocol-shares/data/WeChatFiles/wxid_wpmp5zoekljn22",
          wxid: "canon_1",
          raw_wxid: "wxid_wpmp5zoekljn22",
          kind: "imported_wxbackup",
          logical_bytes: 30 * 1024 ** 3,
          disk_freeable_bytes: 30 * 1024 ** 3,
          file_count: 55628,
          has_xb: true,
          has_search_index: false,
          all_hardlinked: false,
        },
      ],
      encrypted_temp_bytes: 0,
      encrypted_temp_files: 0,
      aborted_unreferenced_bytes: 0,
      aborted_unreferenced_files: 0,
      update_staging_bytes: 0,
      media_cache_bytes: 0,
      reclaimable_bytes: 0,
      scanned_roots: ["/protocol-shares"],
      detected_dirs: [],
    });

    try {
      const { getByText } = render(
        <TooltipProvider>
          <AppGlobalDialogs
            accounts={[]}
            deviceName="FNOS"
            loginOpen={false}
            loginTarget={null}
            pwdDialog={{ open: false, account: null, purpose: "chat" }}
            resolvedBackupTarget={null}
            restoreTarget={null}
            importDialogOpen={false}
            resolvedDeleteTarget={null}
            onLoginOpenChange={() => undefined}
            onDeviceNameChange={() => undefined}
            onOpenImportDialog={() => undefined}
            onImportDialogOpenChange={() => undefined}
            onPasswordOpenChange={() => undefined}
            onPasswordVerified={() => undefined}
            onClearBackupTarget={() => undefined}
            onClearRestoreTarget={() => undefined}
            onClearDeleteTarget={() => undefined}
            onFetchAccounts={async () => undefined}
            onBumpChatRefresh={() => undefined}
            onOpenChat={() => undefined}
            onReloginAccount={() => undefined}
            onRequestBackup={() => undefined}
            onAccountDeleted={async () => undefined}
          />
        </TooltipProvider>
      );

      act(() => {
        window.dispatchEvent(
          new CustomEvent(WXBACKUP_IMPORT_COMPLETED_EVENT, { detail: { wxid: "canon_1" } })
        );
      });

      await waitFor(() => {
        assert.ok(getByText("确认删除已归档的冗余目录？"));
        assert.ok(getByText("/protocol-shares/data/WeChatFiles/wxid_wpmp5zoekljn22"));
      });
    } finally {
      api.getTempCacheStats = origGetTempCacheStats;
    }
  });

  it("SelectiveBackupDialog supports active xwechat-4.0 one-click incremental trigger, 64-hex key binding, and LAN 8015 explanation", async () => {
    const origGetBackupStatus = api.getBackupStatus;
    const origSetAccountDbKey = api.setAccountDbKey;
    const origStartBackup = api.startBackup;

    const account: WxAccount = {
      wxid: "wxid_xwechat_ui",
      nickname: "容器增量测试",
      head: "",
      status: 1,
      conn_state: "online",
      backup_sessions_count: 12,
      backup_messages_count: 360,
      last_time: 1797171545,
    };

    let boundKey = "";
    let startedSyncExistingOnly: boolean | undefined;

    api.getBackupStatus = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      wxid: account.wxid,
      status: TASK_STATUS.IDLE,
      stage: "completed",
      proc: 1,
      transfer_mode: "xwechat-4.0",
      incremental_anchor: {
        latest_msg_time: 1797171545,
        last_backup_time: 1797171545,
        recommended_since_time: 1797171545,
        recommended_start_date: "2026-12-13",
        archived_sessions: 12,
        archived_messages: 360,
        transfer_mode: "xwechat-4.0",
        protocol_last_time: 1797171545,
        protocol_has_checkpoint: true,
      },
      sessions: [],
      history: [],
    });
    api.setAccountDbKey = async (params) => {
      boundKey = params.passphrase || params.rawKey || "";
      return { code: API_CODE.OK, msg: "ok", verified_dbs: 3 };
    };
    api.startBackup = async (params) => {
      startedSyncExistingOnly = params.syncExistingOnly;
      return {
        code: API_CODE.OK,
        msg: "ok",
        started: true,
        state: {
          wxid: account.wxid,
          status: TASK_STATUS.COMPLETED,
          stage: "completed",
          proc: 1,
          stage_fetch_proc: 1,
          stage_sync_proc: 1,
          stage_index_proc: 1,
          msg: "备份完成：新增 5 条，累计 365 条",
          session_count: 12,
          sessions_done: 12,
          message_count: 365,
          added_messages: 5,
          size_bytes: 20480,
          speed_bps: 0,
          eta_ms: 0,
          updated_at: 1797171900,
        },
      };
    };

    try {
      const { getByText, getByLabelText, queryByText } = render(
        <TooltipProvider>
          <SelectiveBackupDialog
            open={true}
            account={account}
            onOpenChange={() => undefined}
            onBackupCompleted={() => undefined}
            onOpenChat={() => undefined}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText("增量断点已就绪"));
        assert.ok(getByText("一键触发容器内微信增量同步（含实时 WAL 日志）"));
        assert.ok(getByText("立即触发增量备份"));
        assert.equal(queryByText(/移动端当前读不到本地归档断点/), null);
      });

      fireEvent.click(getByText(/手机「导出聊天记录」提示“暂无法连接另一台设备”/));
      await waitFor(() => {
        assert.ok(getByText(/8015/));
      });

      fireEvent.click(getByText("配置数据库解密密钥（微信 4.1+ 加密库解锁）"));
      const keyInput = await waitFor(() => getByLabelText("数据库解密密钥"));
      const validHex = "b2".repeat(32);
      fireEvent.change(keyInput, { target: { value: validHex } });
      fireEvent.click(getByText("验证并绑定"));
      await waitFor(() => {
        assert.equal(boundKey, validHex);
      });

      fireEvent.click(getByText("立即触发增量备份"));
      await waitFor(() => {
        assert.equal(startedSyncExistingOnly, false);
        assert.ok(getByText("备份已完成"));
      });
    } finally {
      api.getBackupStatus = origGetBackupStatus;
      api.setAccountDbKey = origSetAccountDbKey;
      api.startBackup = origStartBackup;
    }
  });
});
