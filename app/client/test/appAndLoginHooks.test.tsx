import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useQrLoginSession } from "@/components/login/useQrLoginSession";
import {
  isAccountUnlocked,
  setAccountUnlocked,
  useAppController,
} from "@/hooks/useAppController";
import { api } from "@/lib/api";
import { API_CODE, NEED_PWD_EVENT, THEME_STORAGE_KEY } from "@/lib/constants";
import type { WxAccount } from "@/types/amicite";
import { ensureTestDom } from "./setupDom";

before(() => {
  ensureTestDom();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("useQrLoginSession custom hook", () => {
  it("登录 POST 在途时连点只发一次，失败与成功后均可重试", async (t) => {
    let reject!: (err: Error) => void;
    const pending = new Promise<never>((_, fail) => { reject = fail; });
    let first = true;
    const post = t.mock.method(api, "startQrLogin", async () => {
      if (first) {
        first = false;
        return pending;
      }
      return { code: API_CODE.OK, session_id: "retry", state: "qr_ready" };
    });
    const { result } = renderHook(() => useQrLoginSession({
      open: true, target: null, onOpenChange: () => {}, onSuccess: () => {},
    }));
    act(() => { void result.current.fetchQrSession(true); });
    assert.equal(post.mock.callCount(), 1);
    await act(async () => { reject(new Error("network")); });
    assert.equal(result.current.loading, false);
    assert.equal(result.current.state, "error");
    await act(async () => { await result.current.fetchQrSession(true); });
    assert.equal(result.current.state, "qr_ready");
    await act(async () => { await result.current.fetchQrSession(true); });
    assert.equal(post.mock.callCount(), 3);
  });

  it("后台确认继续轮询，切回时不重入，取消后延迟强制复查账号", async (t) => {
    t.mock.method(api, "startQrLogin", async () => ({
      code: API_CODE.OK, session_id: "hidden", state: "confirming",
    }));
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const poll = t.mock.method(api, "pollQrLogin", async () => {
      await pending;
      return { code: API_CODE.OK, state: "cancelled" };
    });
    const refresh = t.mock.fn();
    const timers = new Map<number, () => void>();
    t.mock.method(window, "setTimeout", (fn: () => void, ms: number) => {
      timers.set(ms, fn);
      return ms;
    });
    const original = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    try {
      const { result } = renderHook(() => useQrLoginSession({
        open: true, target: null, onOpenChange: () => {}, onSuccess: refresh,
      }));
      await act(async () => {});
      assert.equal(result.current.state, "confirming");
      assert.match(result.current.statusMsg, /等待手机确认/);
      timers.get(800)!();
      assert.equal(poll.mock.callCount(), 1);
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
      assert.equal(poll.mock.callCount(), 1);
      await act(async () => { finish(); });
      assert.equal(result.current.state, "cancelled");
      assert.match(result.current.statusMsg, /登录未完成或已取消/);
      assert.equal(refresh.mock.callCount(), 0);
      timers.get(10_000)!();
      assert.deepEqual(refresh.mock.calls[0].arguments, [{ silent: true, forceRefresh: true }]);
    } finally {
      if (original) Object.defineProperty(document, "hidden", original);
      else Reflect.deleteProperty(document, "hidden");
    }
  });

  it("stays idle when closed, acquires QR when opened, and polls through scanned to confirmed", async () => {
    const origStart = api.startQrLogin;
    const origPoll = api.pollQrLogin;
    let startCalls = 0;
    let pollCalls = 0;
    let succeeded = 0;
    let closedModal = false;
    let syncedDevice = "";

    api.startQrLogin = async () => {
      startCalls += 1;
      return {
        code: API_CODE.OK,
        msg: "ok",
        session_id: "sess_qr_1",
        state: "qr_ready",
        qr: "iVBORw0KGgo=",
        device_name: "Amicite-Mac",
        expires_at: Date.now() + 120_000,
      };
    };

    api.pollQrLogin = async () => {
      pollCalls += 1;
      if (pollCalls === 1) {
        return {
          code: API_CODE.OK,
          msg: "请在手机端点击确认",
          session_id: "sess_qr_1",
          state: "scanned",
          account: { wxid: "wxid_login_1", nickname: "兰言用户", head: "/head.png" },
        };
      }
      return {
        code: API_CODE.OK,
        msg: "ok",
        session_id: "sess_qr_1",
        state: "confirmed",
        account: { wxid: "wxid_login_1", nickname: "兰言用户", head: "/head.png" },
      };
    };

    try {
      const { result, rerender } = renderHook(
        ({ open }: { open: boolean }) =>
          useQrLoginSession({
            open,
            target: null,
            deviceName: "Old-Mac",
            onOpenChange: (next) => {
              if (!next) closedModal = true;
            },
            onSuccess: () => {
              succeeded += 1;
            },
            onDeviceNameChange: (name) => {
              syncedDevice = name;
            },
          }),
        { initialProps: { open: false } }
      );

      assert.equal(startCalls, 0);
      assert.equal(result.current.state, "init");

      rerender({ open: true });

      await waitFor(() => {
        assert.equal(result.current.qrSrc, "data:image/png;base64,iVBORw0KGgo=");
      });
      assert.equal(syncedDevice, "Amicite-Mac");
      assert.equal(result.current.resolvedDeviceName, "Amicite-Mac");
      assert.ok(result.current.qrExpiryRemainingSec > 0);

      await waitFor(
        () => {
          assert.equal(succeeded, 1);
          assert.equal(closedModal, true);
        },
        { timeout: 3500 }
      );
      assert.equal(result.current.scannedProfile?.nickname, "兰言用户");
    } finally {
      api.startQrLogin = origStart;
      api.pollQrLogin = origPoll;
    }
  });

  it("handles bridge unavailable, rate-limit cooldown caching, forced refresh, and QR expiration/timeout", async () => {
    const origStart = api.startQrLogin;
    const origPoll = api.pollQrLogin;
    let mode: "bridge" | "ratelimit" | "ready" = "bridge";
    let startCalls = 0;

    api.startQrLogin = async () => {
      startCalls += 1;
      if (mode === "bridge") {
        return {
          code: API_CODE.BRIDGE_UNAVAILABLE,
          msg: "协议端未连接",
          state: "error",
        };
      }
      if (mode === "ratelimit") {
        return {
          code: 429,
          rate_limited: true,
          retry_after_sec: 45,
          msg: "请求二维码过于频繁",
          state: "error",
        };
      }
      return {
        code: API_CODE.OK,
        msg: "ok",
        session_id: "sess_timeout",
        state: "qr_ready",
        qr: "https://example.com/qr.png",
      };
    };

    api.pollQrLogin = async () => ({
      code: API_CODE.OK,
      msg: "二维码已过期",
      session_id: "sess_timeout",
      state: "timeout",
    });

    try {
      const target = { wxid: "wxid_rl_target", nickname: "重登号" };
      const { result, rerender } = renderHook(
        ({ open }: { open: boolean }) =>
          useQrLoginSession({
            open,
            target,
            onOpenChange: () => undefined,
            onSuccess: () => undefined,
          }),
        { initialProps: { open: true } }
      );

      await waitFor(() => {
        assert.equal(result.current.bridgeMissing, true);
        assert.equal(result.current.state, "error");
        assert.equal(result.current.isTerminalRetryable, true);
      });

      mode = "ratelimit";
      await act(async () => {
        await result.current.fetchQrSession(true);
      });
      assert.equal(result.current.rateLimited, true);
      assert.ok(result.current.refreshRemainingSec > 0);
      const callsAfterRateLimit = startCalls;

      // Reopening without force hits cached cooldown instead of calling startQrLogin again
      rerender({ open: false });
      rerender({ open: true });
      await waitFor(() => {
        assert.equal(result.current.rateLimited, true);
      });
      assert.equal(startCalls, callsAfterRateLimit);

      // Force refresh bypasses cooldown cache, then poll transitions to timeout
      mode = "ready";
      await act(async () => {
        await result.current.fetchQrSession(true);
      });
      assert.equal(result.current.rateLimited, false);
      assert.equal(result.current.qrSrc, "https://example.com/qr.png");

      await waitFor(
        () => {
          assert.equal(result.current.state, "timeout");
          assert.equal(result.current.isTerminalRetryable, true);
        },
        { timeout: 3000 }
      );
    } finally {
      api.startQrLogin = origStart;
      api.pollQrLogin = origPoll;
    }
  });

  it("auto-reacquires once on missing session, survives transient poll failure, and stops captcha on close", async () => {
    const origStart = api.startQrLogin;
    const origPoll = api.pollQrLogin;
    const origStopCaptcha = api.stopCaptcha;

    let startSeq = 0;
    let pollSeq = 0;
    let stoppedCaptchaSess = "";

    api.startQrLogin = async () => {
      startSeq += 1;
      return {
        code: API_CODE.OK,
        msg: "ok",
        session_id: `sess_${startSeq}`,
        state: "qr_ready",
        qr: "raw_b64",
      };
    };

    api.pollQrLogin = async (sid) => {
      pollSeq += 1;
      if (sid === "sess_1") {
        // First session vanished on bridge restart -> triggers automatic re-acquisition
        return {
          code: API_CODE.OK,
          msg: "登录会话不存在",
          session_id: sid,
          session_missing: true,
          state: "error",
        };
      }
      if (pollSeq === 2) {
        throw new Error("transient network glitch");
      }
      return {
        code: API_CODE.OK,
        msg: "需要滑块验证",
        session_id: sid,
        state: "captcha_required",
      };
    };

    api.stopCaptcha = async (sid) => {
      stoppedCaptchaSess = sid ?? "";
      return { code: API_CODE.OK, msg: "ok" };
    };

    try {
      const { result, rerender } = renderHook(
        ({ open }: { open: boolean }) =>
          useQrLoginSession({
            open,
            target: { wxid: "wxid_recover" },
            onOpenChange: () => undefined,
            onSuccess: () => undefined,
          }),
        { initialProps: { open: true } }
      );

      await waitFor(
        () => {
          assert.equal(startSeq, 2);
          assert.equal(result.current.state, "captcha_required");
        },
        { timeout: 4500 }
      );

      rerender({ open: false });
      await waitFor(() => {
        assert.equal(stoppedCaptchaSess, "sess_2");
      });
    } finally {
      api.startQrLogin = origStart;
      api.pollQrLogin = origPoll;
      api.stopCaptcha = origStopCaptcha;
    }
  });
});

describe("useAppController custom hook", () => {
  const openAccount: WxAccount = {
    wxid: "wxid_open",
    nickname: "公开归档号",
    head: "",
    status: 1,
    have_pwd: false,
    have_chat: true,
    backup_sessions_count: 5,
    backup_messages_count: 100,
  };

  const lockedAccount: WxAccount = {
    wxid: "wxid_locked",
    nickname: "加密归档号",
    head: "",
    status: 1,
    have_pwd: true,
    have_chat: true,
    backup_sessions_count: 8,
    backup_messages_count: 260,
  };

  const makeBootstrapResponse = (
    users: WxAccount[],
    deviceName = "Amicite-Studio",
    withNotice = false
  ) => ({
    code: API_CODE.OK,
    msg: "ok",
    version: "1.1.9",
    bridge_configured: true,
    device: {
      code: API_CODE.OK,
      msg: "ok",
      device_name: deviceName,
      local_device_name: deviceName,
      custom_device_name: "",
      source: "local" as const,
    },
    ...(withNotice
      ? {
          notice: {
            id: "notice_1",
            level: "info" as const,
            title: "版本更新",
            message: "已完成数据库优化",
          },
        }
      : {}),
    users,
  });

  it("bootstraps accounts/version/device, acknowledges notice, syncs theme, and reacts to SSE events", async () => {
    const origBootstrap = api.getBootstrap;
    const origGetWxList = api.getWxList;
    const origAckNotice = api.ackNotice;
    const origEventSource = globalThis.EventSource;

    let ackedId = "";
    let sseUrl = "";
    let sseClosed = false;
    let sseOnMessage: ((ev: MessageEvent) => void) | null = null;

    class MockEventSource {
      url: string;
      constructor(url: string) {
        this.url = url;
        sseUrl = url;
      }
      set onmessage(fn: ((ev: MessageEvent) => void) | null) {
        sseOnMessage = fn;
      }
      get onmessage() {
        return sseOnMessage;
      }
      close() {
        sseClosed = true;
      }
    }

    globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
    api.getBootstrap = async () => makeBootstrapResponse([openAccount], "Amicite-Studio", true);
    api.getWxList = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      users: [openAccount, lockedAccount],
    });
    api.ackNotice = async (id) => {
      ackedId = id;
      return { code: API_CODE.OK, msg: "ok" };
    };

    try {
      const { result, unmount } = renderHook(() => useAppController());

      await waitFor(() => {
        assert.equal(result.current.listReady, true);
        assert.equal(result.current.listLoading, false);
      });

      assert.equal(result.current.accounts.length, 1);
      assert.equal(result.current.versionInfo?.version, "1.1.9");
      assert.equal(result.current.deviceName, "Amicite-Studio");
      assert.equal(ackedId, "notice_1");

      act(() => {
        result.current.setThemeMode("dark");
      });
      assert.equal(result.current.darkMode, true);
      assert.equal(document.documentElement.classList.contains("dark"), true);
      assert.equal(localStorage.getItem(THEME_STORAGE_KEY), "dark");

      assert.equal(sseUrl, "/api/events/stream");
      act(() => {
        sseOnMessage?.(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "account_changed",
              wxid: "wxid_open",
              reason: "backup_completed",
            }),
          })
        );
      });

      await waitFor(
        () => {
          assert.equal(result.current.chatRefreshSignal, 1);
          assert.equal(result.current.accounts.length, 2);
        },
        { timeout: 1500 }
      );

      unmount();
      assert.equal(sseClosed, true);
    } finally {
      api.getBootstrap = origBootstrap;
      api.getWxList = origGetWxList;
      api.ackNotice = origAckNotice;
      globalThis.EventSource = origEventSource;
    }
  });

  it("gates password-protected accounts, handles verification/NEED_PWD_EVENT, and updates route & document.title", async () => {
    const origBootstrap = api.getBootstrap;
    api.getBootstrap = async () => makeBootstrapResponse([openAccount, lockedAccount]);

    try {
      const { result } = renderHook(() => useAppController());
      const getPage = (): string => result.current.route.page;

      await waitFor(() => {
        assert.equal(result.current.listReady, true);
      });

      // Locked account blocks direct chat entry and opens password dialog
      act(() => {
        result.current.handleOpenChat(lockedAccount);
      });
      assert.equal(result.current.pwdDialog.open, true);
      assert.equal(result.current.pwdDialog.purpose, "chat");
      assert.equal(getPage(), "backup");

      // Verifying password unlocks sessionStorage and navigates into chat
      act(() => {
        result.current.handlePasswordVerified();
      });
      assert.equal(isAccountUnlocked(lockedAccount.wxid), true);
      assert.equal(getPage(), "chat");
      assert.equal(result.current.isChatViewVisible, true);
      assert.match(document.title, /加密归档号/);

      // Server 401 NEED_PWD_EVENT revokes unlock and prompts password dialog
      act(() => {
        window.dispatchEvent(
          new CustomEvent(NEED_PWD_EVENT, { detail: { wxid: lockedAccount.wxid } })
        );
      });
      assert.equal(isAccountUnlocked(lockedAccount.wxid), false);
      assert.equal(result.current.pwdDialog.open, true);

      // Closing password dialog while still locked exits chat back to backup home
      act(() => {
        result.current.handlePasswordOpenChange(false);
      });
      assert.equal(getPage(), "backup");
    } finally {
      api.getBootstrap = origBootstrap;
    }
  });

  it("handles logout, index/all account deletion, and bootstrap failure recovery cleanly", async () => {
    const origBootstrap = api.getBootstrap;
    const origGetWxList = api.getWxList;
    const origLogout = api.wxLogout;

    let failBootstrap = true;
    let serverUsers: WxAccount[] = [openAccount, lockedAccount];

    api.getBootstrap = async () => {
      if (failBootstrap) throw new Error("boot failed");
      return makeBootstrapResponse(serverUsers);
    };
    api.getWxList = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      users: serverUsers,
    });
    api.wxLogout = async () => ({ code: API_CODE.OK, msg: "ok" });

    try {
      // 1. Bootstrap failure still marks listReady=true and listLoading=false
      const failedHook = renderHook(() => useAppController());
      await waitFor(() => {
        assert.equal(failedHook.result.current.listReady, true);
        assert.equal(failedHook.result.current.listLoading, false);
      });
      failedHook.unmount();

      // 2. Logout & account deletion flows
      failBootstrap = false;
      setAccountUnlocked(lockedAccount.wxid, true);
      const { result } = renderHook(() => useAppController());
      const getPage = (): string => result.current.route.page;

      await waitFor(() => {
        assert.equal(result.current.accounts.length, 2);
      });

      act(() => {
        result.current.handleOpenChat(lockedAccount);
      });
      assert.equal(getPage(), "chat");

      await act(async () => {
        await result.current.handleLogoutAccount(lockedAccount);
      });
      assert.equal(isAccountUnlocked(lockedAccount.wxid), false);
      assert.equal(getPage(), "backup");

      // Delete index only: clears backup counts, bumps chatRefreshSignal
      serverUsers = [
        {
          ...openAccount,
          have_chat: false,
          backup_sessions_count: 0,
          backup_messages_count: 0,
        },
        lockedAccount,
      ];
      await act(async () => {
        await result.current.handleAccountDeleted({
          wxid: openAccount.wxid,
          scope: "index",
        });
      });
      assert.equal(result.current.chatRefreshSignal, 1);

      // Delete all: removes account and redirects out of its chat page
      act(() => {
        result.current.handleOpenChat(openAccount);
      });
      assert.equal(getPage(), "chat");

      serverUsers = [lockedAccount];
      await act(async () => {
        await result.current.handleAccountDeleted({
          wxid: openAccount.wxid,
          scope: "all",
        });
      });
      assert.equal(getPage(), "backup");
      assert.deepEqual(
        result.current.accounts.map((a) => a.wxid),
        ["wxid_locked"]
      );
    } finally {
      api.getBootstrap = origBootstrap;
      api.getWxList = origGetWxList;
      api.wxLogout = origLogout;
    }
  });
});

describe("扫码 HTTP 与生命周期回归", () => {
  it("真实请求层传递 404 补取和 429 倒计时，普通 404 仍抛出", async (t) => {
    let posts = 0;
    const signals: AbortSignal[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      signals.push(init.signal!);
      if (url.includes("ordinary")) return Response.json({}, { status: 404 });
      if (url.includes("status")) return Response.json({
        code: 400, session_missing: true, detail: "会话不存在",
      }, { status: 404 });
      if (++posts === 1) return Response.json({ code: API_CODE.OK, session_id: "id", state: "qr_ready" });
      return Response.json({
        code: 400, rate_limited: true, retry_after_sec: 42, detail: "稍后再试",
      }, { status: 429 });
    });
    const { result } = renderHook(() => useQrLoginSession({
      open: true, target: { wxid: "http-test" }, onOpenChange: () => {}, onSuccess: () => {},
    }), { reactStrictMode: true });
    await waitFor(() => assert.equal(result.current.state, "qr_ready"));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(posts, 2);
    assert.equal(result.current.rateLimited, true);
    assert.equal(result.current.statusMsg, "稍后再试");
    assert.ok(result.current.refreshRemainingSec > 40);
    await assert.rejects(api.pollQrLogin("ordinary"), /404/);
    assert.ok(signals.every(Boolean));
  });

  it("卸载后迟到的即时成功回调不能关闭新弹窗", async (t) => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    t.mock.method(api, "startQrLogin", async () => ({
      code: API_CODE.OK, state: "already_online", session_id: "instant",
    }));
    const close = t.mock.fn();
    const success = t.mock.fn(() => gate);
    const { unmount } = renderHook(() => useQrLoginSession({
      open: true, target: { wxid: "instant" }, onOpenChange: close, onSuccess: success,
    }));
    await waitFor(() => assert.equal(success.mock.callCount(), 1));
    unmount();
    await act(async () => { finish(); });
    assert.equal(close.mock.callCount(), 0);
  });
});
