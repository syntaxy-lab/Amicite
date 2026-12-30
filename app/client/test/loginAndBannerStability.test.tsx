import { ensureTestDom } from "./setupDom";
import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanup, render, waitFor } from "@testing-library/react";
import { LoginDialog } from "@/components/LoginDialog";
import { StorageCacheBanner } from "@/components/StorageCacheBanner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { API_CODE } from "@/lib/constants";
import type { WxAccount } from "@/types/amicite";

before(() => {
  ensureTestDom();
});

afterEach(() => {
  cleanup();
});

describe("LoginDialog & StorageCacheBanner anti-flicker and push-relogin stability", () => {
  it("keeps device description monotonic without flickering and supports push relogin without empty-QR errors", async () => {
    const origStartQrLogin = api.startQrLogin;
    const origPollQrLogin = api.pollQrLogin;
    const origGetDeviceName = api.getDeviceName;

    let resolveDevice!: (val: Awaited<ReturnType<typeof api.getDeviceName>>) => void;
    api.getDeviceName = () =>
      new Promise((resolve) => {
        resolveDevice = resolve;
      });
    api.startQrLogin = async () => ({
      code: API_CODE.OK,
      msg: "ok",
      session_id: "qr_push_1",
      qr: "",
      state: "scanned",
      push_login: true,
      device_name: "FNOS",
    });
    api.pollQrLogin = async () => ({
      code: API_CODE.OK,
      msg: "已向手机微信发送登录确认通知，请在手机端点击确认登录",
      state: "scanned",
      push_login: true,
    });

    try {
      const targetAcc: WxAccount = {
        wxid: "wxid_relogin_1",
        nickname: "重登测试号",
        head: "",
        status: 0,
        conn_state: "reauth_required",
      };
      const { getByText, queryByText, rerender } = render(
        <TooltipProvider>
          <LoginDialog
            open={true}
            target={targetAcc}
            deviceName=""
            onOpenChange={() => undefined}
            onSuccess={async () => undefined}
          />
        </TooltipProvider>
      );

      assert.equal(queryByText("未检测到本地设备名"), null);
      assert.ok(getByText("正在读取设备名称..."));

      await waitFor(() => {
        assert.ok(getByText("请在手机微信确认登录"));
        assert.ok(getByText("FNOS"));
      });
      assert.equal(queryByText("二维码加载失败"), null);

      resolveDevice?.({
        code: API_CODE.OK,
        msg: "ok",
        device_name: "",
        local_device_name: "",
        custom_device_name: "",
        source: "unset",
      });
      rerender(
        <TooltipProvider>
          <LoginDialog
            open={true}
            target={targetAcc}
            deviceName=""
            onOpenChange={() => undefined}
            onSuccess={async () => undefined}
          />
        </TooltipProvider>
      );
      assert.ok(getByText("FNOS"));
      assert.equal(queryByText("未检测到本地设备名"), null);
    } finally {
      api.startQrLogin = origStartQrLogin;
      api.pollQrLogin = origPollQrLogin;
      api.getDeviceName = origGetDeviceName;
    }
  });

  it("preserves settled StorageCacheBanner report without unmounting when background rescan returns scanning=true", async () => {
    const origGetTempCacheStats = api.getTempCacheStats;
    let callIdx = 0;
    api.getTempCacheStats = async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          code: API_CODE.OK,
          msg: "ok",
          disk_free_bytes: 50 * 1024 ** 3,
          disk_total_bytes: 100 * 1024 ** 3,
          disk_low_space: false,
          has_unsynced_xb: true,
          encrypted_temp_bytes: 128 * 1024 ** 2,
          encrypted_temp_files: 2,
          aborted_unreferenced_bytes: 0,
          aborted_unreferenced_files: 0,
          update_staging_bytes: 0,
          media_cache_bytes: 0,
          reclaimable_bytes: 128 * 1024 ** 2,
          scanned_roots: ["/protocol-shares"],
          detected_dirs: [
            {
              path: "/protocol-shares",
              encrypted_temp_bytes: 128 * 1024 ** 2,
              encrypted_temp_files: 2,
              aborted_unreferenced_bytes: 0,
              aborted_unreferenced_files: 0,
              total_bytes: 128 * 1024 ** 2,
              has_unsynced_xb: true,
            },
          ],
        };
      }
      return {
        code: API_CODE.OK,
        msg: "ok",
        scanning: true,
        disk_free_bytes: 0,
        disk_total_bytes: 0,
        disk_low_space: false,
        encrypted_temp_bytes: 0,
        encrypted_temp_files: 0,
        aborted_unreferenced_bytes: 0,
        aborted_unreferenced_files: 0,
        update_staging_bytes: 0,
        media_cache_bytes: 0,
        reclaimable_bytes: 0,
        scanned_roots: [],
        detected_dirs: [],
      };
    };

    try {
      const { getByText, rerender } = render(
        <TooltipProvider>
          <StorageCacheBanner
            variant="banner"
            refreshSignal={1}
            onReviewMigration={() => undefined}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.ok(getByText(/检测到未导入微备份数据/));
      });

      rerender(
        <TooltipProvider>
          <StorageCacheBanner
            variant="banner"
            refreshSignal={2}
            onReviewMigration={() => undefined}
          />
        </TooltipProvider>
      );

      await waitFor(() => {
        assert.equal(callIdx, 2);
      });
      assert.ok(getByText(/检测到未导入微备份数据/));
    } finally {
      api.getTempCacheStats = origGetTempCacheStats;
    }
  });
});
