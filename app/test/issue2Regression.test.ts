import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { AppEventBus } from "../src/events/eventBus.js";
import type { MediaServer } from "../src/media/mediaServer.js";
import { AccountSessionManager } from "../src/session/accountSessionManager.js";
import { formatRemoteBackupDiagnostics } from "../src/sync/remoteTransferMonitor.js";
import {
  BACKUP_MIN_FREE_BYTES,
  evaluateBackupDiskSpace,
  inspectStorageTempCache,
  invalidateStorageTempCache,
  TEMP_CACHE_TTL_MS,
  TempCacheGenerationGuard,
} from "../src/sync/storageCacheRelief.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import {
  isKnownProtocolQrStatus,
  mapProtocolQrState,
} from "../src/transport/protocolNormalizers.js";
import { pollProtocolRemoteBackup } from "../src/transport/protocolStreamAndBackup.js";
import type { ResilientHttpClient } from "../src/transport/resilientHttpClient.js";
import type { WeChatTransportDriver } from "../src/transport/types.js";

describe("issue #2: 多账号扫码不串号", () => {
  it("未知协议状态码映射为 confirming 而不是 qr_ready", () => {
    assert.equal(mapProtocolQrState(99), "confirming");
    assert.equal(mapProtocolQrState(14), "cancelled");
    assert.equal(mapProtocolQrState(3), "qr_ready");
    assert.equal(isKnownProtocolQrStatus(14), true);
    assert.equal(isKnownProtocolQrStatus(99), false);
  });

  it("目标账号确认后解析不到时不拿第一个在线账号顶替", async () => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (url.pathname === "/api/wx/login") {
        res.end(JSON.stringify({ code: 1, cid: "c1", status: 3, qr: "QR" }));
      } else if (url.pathname === "/api/wx/status") {
        // 已确认，但不回传 wxid/nickname（别名未绑定场景）
        res.end(JSON.stringify({ code: 1, status: 1 }));
      } else if (url.pathname === "/api/wx/list") {
        res.end(
          JSON.stringify({
            code: 1,
            users: [
              { wxid: "wxid_first_online", nickname: "First", status: 1 },
              { wxid: "wxid_second_online", nickname: "Second", status: 1 },
            ],
          })
        );
      } else {
        res.end("{}");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const driver = new DirectProtocolDriver(`http://127.0.0.1:${port}`, {
        localFreqSettleMs: 0,
      });
      const started = await driver.startQrLogin("wxid_target");
      const polled = await driver.pollQrLogin(started.sessionId);
      assert.equal(polled.state, "confirmed");
      assert.equal(polled.account, undefined);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("issue #2: 备份失败诊断与空间预检", () => {
  it("诊断串带原始 backup_status/code 与各阶段进度", () => {
    const diag = formatRemoteBackupDiagnostics({
      phase: "error",
      proc: 0.5,
      proc1: 1,
      proc2: 0.42,
      proc3: 0,
      speedBps: 0,
      etaMs: 0,
      transferredCount: 12,
      totalCount: 30,
      msg: "数据库出错",
      rawStatus: 102,
      rawCode: 1,
    });
    assert.match(diag, /backup_status=102/);
    assert.match(diag, /code=1/);
    assert.match(diag, /proc2=42%/);
    assert.match(diag, /sessions=12\/30/);
  });

  it("剩余空间低于保守阈值时拦截，查不到空间时不拦截", () => {
    const low = evaluateBackupDiskSpace(500 * 1024 * 1024, 100 * 1024 ** 3);
    assert.equal(low.ok, false);
    assert.match(low.message || "", /剩余空间/);
    assert.equal(evaluateBackupDiskSpace(BACKUP_MIN_FREE_BYTES, 100 * 1024 ** 3).ok, true);
    assert.equal(evaluateBackupDiskSpace(0, 0).ok, true);
    // 小容量卷（测试 tmpfs 等）不拦截
    assert.equal(evaluateBackupDiskSpace(100 * 1024 * 1024, 512 * 1024 * 1024).ok, true);
  });

  it("temp_cache TTL 已延长到 10 分钟", () => {
    assert.equal(TEMP_CACHE_TTL_MS, 600_000);
  });
});

async function withProtocolServer(
  handler: (url: URL) => unknown,
  run: (driver: DirectProtocolDriver) => Promise<void>,
  driverOpts: ConstructorParameters<typeof DirectProtocolDriver>[1] = {}
): Promise<void> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(handler(url)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await run(
      new DirectProtocolDriver(`http://127.0.0.1:${port}`, {
        localFreqSettleMs: 0,
        ...driverOpts,
      })
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("issue #2 审查修复: 登录状态机", () => {
  it("未知码 0/负数/缺失映射 confirming 且不算已知码，-1 配额终止映射为 error", () => {
    for (const raw of [0, -99, undefined, null, ""]) {
      assert.equal(mapProtocolQrState(raw), "confirming");
      assert.equal(isKnownProtocolQrStatus(raw), false);
    }
    assert.equal(mapProtocolQrState(-1), "error");
    assert.equal(isKnownProtocolQrStatus(-1), true);
    assert.equal(mapProtocolQrState(12), "confirming");
    assert.equal(isKnownProtocolQrStatus(12), true);
  });

  it("未知状态码持续超时后转 error，正常 confirming(12) 不被误杀", async () => {
    let status: number | undefined = 99;
    await withProtocolServer(
      (url) => {
        if (url.pathname === "/api/wx/login") {
          return { code: 1, cid: "unknown1", status: 3, qr: "QR" };
        }
        return { code: 1, status };
      },
      async (driver) => {
        const started = await driver.startQrLogin("wxid_target");
        const first = await driver.pollQrLogin(started.sessionId);
        assert.equal(first.state, "confirming");
        await new Promise((r) => setTimeout(r, 15));
        const timedOut = await driver.pollQrLogin(started.sessionId);
        assert.equal(timedOut.state, "error");
        assert.match(timedOut.message || "", /raw_status=99/);
      },
      { unknownQrStatusTimeoutMs: 5 }
    );

    status = 12;
    await withProtocolServer(
      (url) => {
        if (url.pathname === "/api/wx/login") {
          return { code: 1, cid: "confirming1", status: 3, qr: "QR" };
        }
        return { code: 1, status };
      },
      async (driver) => {
        const started = await driver.startQrLogin("wxid_target");
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "confirming");
        await new Promise((r) => setTimeout(r, 15));
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "confirming");
      },
      { unknownQrStatusTimeoutMs: 5 }
    );
  });

  it("状态 17 定向重登有次数上限，不会无限请求登录接口", async () => {
    let loginCalls = 0;
    await withProtocolServer(
      (url) => {
        if (url.pathname === "/api/wx/login") {
          loginCalls += 1;
          return { code: 1, cid: `c${loginCalls}`, status: 3, qr: "QR" };
        }
        if (url.pathname === "/api/wx/list") {
          return {
            code: 1,
            users: [{ wxid: "wxid_target", nickname: "Target", status: 0 }],
          };
        }
        return { code: 1, status: 17 };
      },
      async (driver) => {
        const started = await driver.startQrLogin("wxid_target");
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "qr_ready");
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "qr_ready");
        const capped = await driver.pollQrLogin(started.sessionId);
        assert.equal(capped.state, "error");
        assert.match(capped.message || "", /账号列表/);
        // 初始 1 次 + 最多 2 次定向重登
        assert.equal(loginCalls, 3);
      }
    );
  });

  it("directWxid 与 hint 不一致时不拼凑身份", async () => {
    await withProtocolServer(
      (url) => {
        if (url.pathname === "/api/wx/login") {
          return { code: 1, cid: "mismatch1", status: 3, qr: "QR" };
        }
        if (url.pathname === "/api/wx/list") {
          return {
            code: 1,
            users: [
              { wxid: "wxid_target", nickname: "Target", status: 0 },
              { wxid: "wxid_other", nickname: "Other", status: 1 },
            ],
          };
        }
        return {
          code: 1,
          status: 1,
          wxid: "wxid_other",
          nickname: "Other",
          head: "https://example.com/other.png",
        };
      },
      async (driver) => {
        const started = await driver.startQrLogin("wxid_target");
        const polled = await driver.pollQrLogin(started.sessionId);
        assert.equal(polled.state, "confirmed");
        assert.equal(polled.account, undefined);
      }
    );
  });

  it("无目标时昵称重名不匹配", async () => {
    await withProtocolServer(
      (url) => {
        if (url.pathname === "/api/wx/login") {
          return { code: 1, cid: "dupname1", status: 3, qr: "QR" };
        }
        if (url.pathname === "/api/wx/list") {
          return {
            code: 1,
            users: [
              { wxid: "wxid_a", nickname: "Same", status: 1 },
              { wxid: "wxid_b", nickname: "Same", status: 1 },
            ],
          };
        }
        return { code: 1, status: 1, nickname: "Same" };
      },
      async (driver) => {
        const started = await driver.startQrLogin();
        const polled = await driver.pollQrLogin(started.sessionId);
        assert.equal(polled.account, undefined);
      }
    );
  });

  it("backup_status=0 不被丢弃", async () => {
    const fakeHttp = {
      requestJson: async () => ({ code: 1, backup_status: 0, backup_msg: "" }),
    } as unknown as ResilientHttpClient;
    const status = await pollProtocolRemoteBackup(fakeHttp, "wxid_target");
    assert.equal(status.rawStatus, 0);
    assert.equal(status.rawCode, 1);
  });
});

describe("issue #2 审查修复: manager 不顶替确认结果", () => {
  it("协议端目标账号未在线时保持 confirming，在线后才确认", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-issue2-manager-"));
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const store = SqliteStore.open(dataDir);
    try {
      store.upsertAccountProfile({ wxid: "wxid_target", nickname: "Target", status: 0 });
      let targetOnline = false;
      const driver = {
        driverName: "mock",
        isConfigured: () => true,
        isAvailable: async () => true,
        startQrLogin: async () => ({
          sessionId: "mock-session",
          qrData: "QR",
          expiresAt: Date.now() + 120_000,
          state: "qr_ready" as const,
        }),
        pollQrLogin: async () => ({ state: "confirmed" as const }),
        listRemoteAccounts: async () => [
          { wxid: "wxid_other", nickname: "Other", head: "", status: 1 },
          {
            wxid: "wxid_target",
            nickname: "Target",
            head: "",
            status: targetOnline ? 1 : 0,
          },
        ],
        getAccountConnection: async () => ({ state: "offline" as const }),
        logout: async () => undefined,
        listRemoteSessions: async () => [],
        streamSessionMessages: async function* () {
          // empty
        },
        startRemoteRestore: async () => ({
          phase: "completed" as const,
          proc: 1,
          speedBps: 0,
          etaMs: 0,
          transferredCount: 0,
          totalCount: 0,
          msg: "done",
        }),
        pollRemoteRestore: async () => ({
          phase: "completed" as const,
          proc: 1,
          speedBps: 0,
          etaMs: 0,
          transferredCount: 0,
          totalCount: 0,
          msg: "done",
        }),
      } satisfies WeChatTransportDriver;
      const sessions = new AccountSessionManager(store, driver, new AppEventBus());
      const started = await sessions.startQrLogin("wxid_target");

      const waiting = await sessions.pollQrLogin(started.sessionId);
      assert.equal(waiting.state, "confirming");
      assert.equal(waiting.account, undefined);
      assert.equal(store.getUser("wxid_target")?.status, 0);

      targetOnline = true;
      const confirmed = await sessions.pollQrLogin(started.sessionId);
      assert.equal(confirmed.state, "confirmed");
      assert.equal(confirmed.account?.wxid, "wxid_target");
      assert.equal(store.getUser("wxid_target")?.status, 1);
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("issue #2 审查修复: temp_cache SWR 竞态与退避", () => {
  it("代际守卫使 invalidate 前启动的扫描失效", () => {
    const guard = new TempCacheGenerationGuard();
    const generation = guard.current("k");
    assert.equal(guard.isCurrent("k", generation), true);
    guard.bumpMatching((key) => key === "k", ["k"]);
    assert.equal(guard.isCurrent("k", generation), false);
    const next = guard.current("k");
    guard.bumpAll();
    assert.equal(guard.isCurrent("k", next), false);
  });

  function makeStorageFixture(prefix: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const dataDir = path.join(root, "data");
    const webDir = path.join(root, "web");
    const localMediaDir = path.join(root, "local-media");
    const mediaCacheDir = path.join(dataDir, "media_cache");
    for (const dir of [dataDir, webDir, localMediaDir, mediaCacheDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const cfg: AppConfig = {
      addr: "127.0.0.1:0",
      host: "127.0.0.1",
      port: 0,
      webDir,
      dataDir,
      version: "1.1.33",
      localMediaDir,
      mediaCacheDir,
      mediaCacheMaxMb: 64,
    };
    const stagingDir = path.join(dataDir, "app_update.staging");
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, "bundle.bin"), Buffer.alloc(4096, 1));
    return { root, cfg, stagingDir };
  }

  it("首次扫描期间重复轮询和其他缓存键均立即返回占位", async () => {
    const { root, cfg } = makeStorageFixture("amicite-issue2-pending-");
    const store = SqliteStore.open(cfg.dataDir);
    try {
      const params = { cfg, store, backgroundFirstScan: true };
      const reports = await Promise.all([
        inspectStorageTempCache(params),
        inspectStorageTempCache(params),
        inspectStorageTempCache({ ...params, activeUploadWxids: ["busy"] }),
      ]);
      const completed = await inspectStorageTempCache({ cfg, store });
      assert.equal(completed.update_staging_bytes, 4096);
      assert.ok(reports.every((r) => r.scanning));
    } finally {
      invalidateStorageTempCache();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("invalidate 后后台旧扫描不复活过期报告", async () => {
    const { root, cfg, stagingDir } = makeStorageFixture("amicite-issue2-swr-");
    const store = SqliteStore.open(cfg.dataDir);
    const realNow = Date.now;
    let offsetMs = 0;
    Date.now = () => realNow() + offsetMs;
    try {
      invalidateStorageTempCache();
      const mediaServer = { getCacheBytes: () => 0 } as unknown as MediaServer;
      const first = await inspectStorageTempCache({ cfg, store, mediaServer });
      assert.equal(first.update_staging_bytes, 4096);

      const extraPath = path.join(stagingDir, "extra.bin");
      fs.writeFileSync(extraPath, Buffer.alloc(2048, 2));
      offsetMs = TEMP_CACHE_TTL_MS + 1000;

      let signalScanReached!: () => void;
      const scanReached = new Promise<void>((resolve) => {
        signalScanReached = resolve;
      });
      let armed = true;
      const racingMediaServer = {
        getCacheBytes: () => {
          if (armed) {
            armed = false;
            // 模拟后台扫描完成前发生清理失效，并删掉新文件：
            // 旧扫描报告（6144）不得在失效后写回缓存。
            invalidateStorageTempCache(cfg, store);
            fs.rmSync(extraPath, { force: true });
            signalScanReached();
          }
          return 0;
        },
      } as unknown as MediaServer;

      const stale = await inspectStorageTempCache({
        cfg,
        store,
        mediaServer: racingMediaServer,
      });
      assert.equal(stale.update_staging_bytes, 4096);
      await scanReached;
      await new Promise((r) => setTimeout(r, 30));

      const after = await inspectStorageTempCache({ cfg, store, mediaServer });
      assert.equal(after.update_staging_bytes, 4096);
    } finally {
      Date.now = realNow;
      invalidateStorageTempCache();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("SWR 后台刷新失败后退避，不立即重扫", async () => {
    const { root, cfg } = makeStorageFixture("amicite-issue2-swr-fail-");
    const store = SqliteStore.open(cfg.dataDir);
    const realNow = Date.now;
    let offsetMs = 0;
    Date.now = () => realNow() + offsetMs;
    try {
      invalidateStorageTempCache();
      const okMediaServer = { getCacheBytes: () => 0 } as unknown as MediaServer;
      await inspectStorageTempCache({ cfg, store, mediaServer: okMediaServer });

      offsetMs = TEMP_CACHE_TTL_MS + 1000;
      let attempts = 0;
      let signalAttempt!: () => void;
      const attempted = new Promise<void>((resolve) => {
        signalAttempt = resolve;
      });
      const failingMediaServer = {
        getCacheBytes: () => {
          attempts += 1;
          signalAttempt();
          throw new Error("scan failed");
        },
      } as unknown as MediaServer;

      const stale = await inspectStorageTempCache({
        cfg,
        store,
        mediaServer: failingMediaServer,
      });
      assert.equal(stale.update_staging_bytes, 4096);
      await attempted;
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(attempts, 1);

      // 退避期内再次轮询直接返回旧报告，不启动新扫描
      const duringBackoff = await inspectStorageTempCache({
        cfg,
        store,
        mediaServer: failingMediaServer,
      });
      assert.equal(duringBackoff.update_staging_bytes, 4096);
      assert.equal(attempts, 1);
    } finally {
      Date.now = realNow;
      invalidateStorageTempCache();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
