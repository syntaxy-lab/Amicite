import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { AppShell } from "@/components/AppShell";
import { useQrLoginSession } from "@/components/login/useQrLoginSession";
import { StorageCacheBanner } from "@/components/StorageCacheBanner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppController } from "@/hooks/useAppController";
import { api, isAccountOnline } from "@/lib/api";
import { API_CODE } from "@/lib/constants";
import { HomePage } from "@/pages/HomePage";
import type { StorageTempCacheReport, WxAccount } from "@/types/amicite";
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

describe("isAccountOnline single-source-of-truth helper", () => {
  it("strictly prioritizes conn_state over stale status=1", () => {
    assert.equal(isAccountOnline(null), false);
    assert.equal(isAccountOnline(undefined), false);
    assert.equal(isAccountOnline({ status: 1, conn_state: "offline" }), false);
    assert.equal(isAccountOnline({ status: 1, conn_state: "reauth_required" }), false);
    assert.equal(isAccountOnline({ status: 0, conn_state: "online" }), true);
    assert.equal(isAccountOnline({ status: 1, conn_state: "online" }), true);
    assert.equal(isAccountOnline({ status: 1 }), true);
    assert.equal(isAccountOnline({ status: 0 }), false);
  });
});

describe("Logout UI & stale poll race protection", () => {
  const testOnline: WxAccount = {
    wxid: "wxid_test_001",
    nickname: "Test User",
    alias: "test_alias_01",
    head: "",
    status: 1,
    conn_state: "online",
    have_chat: true,
    backup_sessions_count: 12,
    backup_messages_count: 340,
    last_size: 1_000_000,
  };

  it("discards in-flight stale getWxList responses started before logout and immediately flips UI to offline", async () => {
    const origBootstrap = api.getBootstrap;
    const origGetWxList = api.getWxList;
    const origLogout = api.wxLogout;

    let resolveSlowStalePoll: ((res: { code: number; msg: string; users: WxAccount[] }) => void) | null =
      null;
    let listCallCount = 0;

    api.getBootstrap = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      version: "1.1.12",
      bridge_configured: true,
      device: {
        code: API_CODE.OK,
        msg: "ok",
        device_name: "TestNAS",
        local_device_name: "TestNAS",
        custom_device_name: "",
        source: "local",
      },
      users: [testOnline],
    });

    api.getWxList = async () => {
      listCallCount += 1;
      if (listCallCount === 1) {
        return new Promise((resolve) => {
          resolveSlowStalePoll = resolve;
        });
      }
      return {
        code: API_CODE.OK,
        msg: "ok",
        users: [{ ...testOnline, status: 0, conn_state: "offline" }],
      };
    };

    api.wxLogout = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      users: [{ ...testOnline, status: 0, conn_state: "offline" }],
    });

    try {
      const { result } = renderHook(() => useAppController());
      await waitFor(() => {
        assert.equal(result.current.listReady, true);
        assert.equal(result.current.accounts[0]?.conn_state, "online");
      });

      // Start a slow background getWxList that holds a stale online snapshot
      let stalePromise: Promise<void> | undefined;
      act(() => {
        stalePromise = result.current.fetchAccounts({ silent: true });
      });

      // Execute logout while stale getWxList is still in flight
      await act(async () => {
        await result.current.handleLogoutAccount(testOnline);
      });

      assert.equal(result.current.accounts[0]?.status, 0);
      assert.equal(result.current.accounts[0]?.conn_state, "offline");

      // Now let the slow pre-logout getWxList resolve with stale online data -> must be ignored!
      await act(async () => {
        resolveSlowStalePoll?.({
          code: API_CODE.OK,
          msg: "ok",
          users: [testOnline],
        });
        await stalePromise;
      });

      assert.equal(result.current.accounts[0]?.status, 0);
      assert.equal(result.current.accounts[0]?.conn_state, "offline");
    } finally {
      api.getBootstrap = origBootstrap;
      api.getWxList = origGetWxList;
      api.wxLogout = origLogout;
    }
  });

  it("renders sidebar and HomePage as offline (离线可看 / 扫码登录) even if legacy status=1 leaks when conn_state=offline", () => {
    const origGetStats = api.getTempCacheStats;
    api.getTempCacheStats = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      disk_free_bytes: 50 * 1024 * 1024 * 1024,
      disk_total_bytes: 500 * 1024 * 1024 * 1024,
      disk_low_space: false,
      encrypted_temp_bytes: 0,
      encrypted_temp_files: 0,
      aborted_unreferenced_bytes: 0,
      aborted_unreferenced_files: 0,
      update_staging_bytes: 0,
      media_cache_bytes: 0,
      reclaimable_bytes: 0,
      scanned_roots: [],
    });

    try {
      const offlineWithLegacyBit: WxAccount = {
        ...testOnline,
        status: 1,
        conn_state: "offline",
      };

      const view = render(
        <TooltipProvider>
          <AppShell
            activeTab="backup"
            onChangeTab={() => undefined}
            accounts={[offlineWithLegacyBit]}
            activeChatAccount={null}
            onSelectAccount={() => undefined}
            onClearChat={() => undefined}
            themeMode="dark"
            darkMode={true}
            onChangeTheme={() => undefined}
          >
            <HomePage
              accounts={[offlineWithLegacyBit]}
              loading={false}
              listReady={true}
              deviceName="TestNAS"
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
          </AppShell>
        </TooltipProvider>
      );

      assert.ok(view.getByText("离线可看"));
      assert.equal(view.queryByText("已登录"), null);
      assert.ok(view.getByText("扫码登录"));
      assert.equal(view.queryByLabelText("退出登录"), null);
    } finally {
      api.getTempCacheStats = origGetStats;
    }
  });
});

describe("StorageCacheBanner migration review alert", () => {
  it("shows a review action for migration data instead of deleting it", async () => {
    const origGetStats = api.getTempCacheStats;
    const origCleanup = api.cleanupTempCache;

    const fullReport: StorageTempCacheReport = {
      code: API_CODE.OK,
      msg: "ok",
      disk_free_bytes: 256 * 1024 * 1024,
      disk_total_bytes: 512 * 1024 * 1024 * 1024,
      disk_low_space: true,
      encrypted_temp_bytes: 123 * 1024 * 1024 * 1024,
      encrypted_temp_files: 6,
      aborted_unreferenced_bytes: 33 * 1024 * 1024 * 1024,
      aborted_unreferenced_files: 420,
      update_staging_bytes: 0,
      media_cache_bytes: 512 * 1024 * 1024,
      reclaimable_bytes: 156 * 1024 * 1024 * 1024,
      scanned_roots: ["/tmp/amicite-test/shares"],
    };

    let cleanupOpts: { includeMediaCache?: boolean; restartProtocol?: boolean } | undefined;
    let cleanedCallbackCount = 0;
    let reviewMigrationCount = 0;

    api.getTempCacheStats = async () => fullReport;
    api.cleanupTempCache = async (opts) => {
      cleanupOpts = opts;
      return {
        ...fullReport,
        disk_free_bytes: 156 * 1024 * 1024 * 1024,
        disk_low_space: false,
        encrypted_temp_bytes: 0,
        encrypted_temp_files: 0,
        aborted_unreferenced_bytes: 0,
        aborted_unreferenced_files: 0,
        reclaimable_bytes: 0,
        deleted_files: 426,
        unlinked_bytes: 156 * 1024 * 1024 * 1024,
        actual_disk_freed_bytes: 156 * 1024 * 1024 * 1024,
        protocol_restarted: true,
        readonly_blocked: false,
      };
    };

    try {
      const view = render(
        <StorageCacheBanner
          variant="banner"
          onReviewMigration={() => {
            reviewMigrationCount += 1;
          }}
          onCleaned={() => {
            cleanedCallbackCount += 1;
          }}
        />
      );

      await waitFor(() => {
        assert.ok(view.getByText(/存储空间告急/));
      });

      const btn = view.getByRole("button", { name: /扫描微备份目录/ });
      await act(async () => {
        fireEvent.click(btn);
      });

      assert.equal(cleanupOpts, undefined);
      assert.equal(cleanedCallbackCount, 0);
      assert.equal(reviewMigrationCount, 1);
    } finally {
      api.getTempCacheStats = origGetStats;
      api.cleanupTempCache = origCleanup;
    }
  });
});

describe("useQrLoginSession single-acquisition guard on deviceName sync", () => {
  it("does not fire a duplicate startQrLogin request when server device_name updates parent prop while modal is open", async () => {
    const origStart = api.startQrLogin;
    const origPoll = api.pollQrLogin;
    let startCalls = 0;

    api.startQrLogin = async () => {
      startCalls += 1;
      return {
        code: API_CODE.OK,
        msg: "ok",
        session_id: "sess_single_1",
        state: "qr_ready",
        qr: "iVBORw0KGgo=",
        device_name: "TestNAS",
        expires_at: Date.now() + 180_000,
      };
    };
    api.pollQrLogin = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      session_id: "sess_single_1",
      state: "qr_ready",
    });

    try {
      const { result, rerender } = renderHook(
        ({ devName }: { devName: string }) =>
          useQrLoginSession({
            open: true,
            target: { wxid: "wxid_test_owner_001", nickname: "Test User" },
            deviceName: devName,
            onOpenChange: () => undefined,
            onSuccess: () => undefined,
          }),
        { initialProps: { devName: "" } }
      );

      await waitFor(() => {
        assert.equal(result.current.state, "qr_ready");
      });

      rerender({ devName: "TestNAS" });
      await new Promise((r) => setTimeout(r, 50));

      assert.equal(startCalls, 1);
    } finally {
      api.startQrLogin = origStart;
      api.pollQrLogin = origPoll;
    }
  });
});
