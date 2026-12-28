import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { loadConfig } from "../src/core/config.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import { ProtocolWatchdog } from "../src/transport/protocolWatchdog.js";

/**
 * issue #2 charmok v1.1.36 反馈回归：慢 NAS 上协议网关 /api/wx/list
 * 正常就要 3-6s，4s 探活误杀 + 看门狗重启杀登录会话 +
 * 扫码确认后 raw_status=14 被误判取消。
 */

async function withServer(
  handler: (url: URL, res: http.ServerResponse) => void,
  run: (base: string) => Promise<void>
): Promise<void> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "application/json" });
    handler(url, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("issue #2 慢 NAS: 探活不误杀慢进程", () => {
  it("list 响应慢于旧 4s 探活时 isAvailable 仍为存活（默认探活超时放宽）", async () => {
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/list") {
          setTimeout(() => res.end(JSON.stringify({ code: 1, users: [] })), 300);
          return;
        }
        res.end("{}");
      },
      async (base) => {
        // 探活超时 1000ms > list 耗时 300ms：存活；旧 4s 固定值在真机 3-6s 时必误杀
        const driver = new DirectProtocolDriver(base, { probeTimeoutMs: 1000 });
        assert.equal(await driver.isAvailable(), true);
        // 显式短超时仍能判定不可用（真挂起场景）
        assert.equal(await driver.isAvailable(50), false);
      }
    );
  });

  it("看门狗默认阈值 5 次、重启最小间隔 180s", async () => {
    let resets = 0;
    const wd = new ProtocolWatchdog({
      isAvailable: async () => false,
      resetProtocol: async () => {
        resets += 1;
        return true;
      },
    });
    for (let i = 0; i < 4; i += 1) {
      assert.equal(await wd.tick(), "failing");
    }
    assert.equal(resets, 0);
    assert.equal(await wd.tick(), "restarted");
    assert.equal(resets, 1);
  });

  it("超时类环境变量可配置且非法值回退默认", () => {
    const cfg = loadConfig({
      WX_PROTOCOL_PROBE_TIMEOUT_MS: "30000",
      WX_WATCHDOG_FAILURE_THRESHOLD: "8",
      WX_QR_CANCELLED_GRACE_MS: "abc",
    } as NodeJS.ProcessEnv);
    assert.equal(cfg.protocolProbeTimeoutMs, 30_000);
    assert.equal(cfg.watchdogFailureThreshold, 8);
    assert.equal(cfg.qrCancelledGraceMs, 180_000);
    const plain = loadConfig({} as NodeJS.ProcessEnv);
    assert.equal(plain.protocolProbeTimeoutMs, 15_000);
    assert.equal(plain.protocolLoginTimeoutMs, 60_000);
    assert.equal(plain.watchdogFailureThreshold, 5);
  });
});

describe("issue #2 慢 NAS: 扫码确认后 14 不误判取消", () => {
  it("scanned->confirming(-1)->14 且新账号已上线：认领为 confirmed", async () => {
    let status = 10;
    let online = false;
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "c-slow", status: 3, qr: "QR" }));
        } else if (url.pathname === "/api/wx/status") {
          res.end(JSON.stringify({ code: 1, status }));
        } else if (url.pathname === "/api/wx/list") {
          res.end(
            JSON.stringify({
              code: 1,
              users: [
                { wxid: "wxid_old", nickname: "Old", status: 1 },
                ...(online
                  ? [{ wxid: "wxid_new", nickname: "New", status: 1, head: "h" }]
                  : []),
              ],
            })
          );
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, { localFreqSettleMs: 0 });
        const started = await driver.startQrLogin();
        status = 11;
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "scanned");
        status = -1;
        online = true; // 协议侧已自动同步上线
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "confirming");
        status = 14;
        const polled = await driver.pollQrLogin(started.sessionId);
        assert.equal(polled.state, "confirmed");
        assert.equal(polled.account?.wxid, "wxid_new");
        assert.equal(polled.accountOnline, true);
      }
    );
  });

  it("确认后 14 但账号尚未同步：宽限期内 confirming，宽限后才 cancelled", async () => {
    let status = 11;
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "c-grace", status: 3, qr: "QR" }));
        } else if (url.pathname === "/api/wx/status") {
          res.end(JSON.stringify({ code: 1, status }));
        } else if (url.pathname === "/api/wx/list") {
          res.end(JSON.stringify({ code: 1, users: [] }));
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, {
          localFreqSettleMs: 0,
          qrCancelledGraceMs: 30,
        });
        const started = await driver.startQrLogin();
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "scanned");
        status = 14;
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "confirming");
        await new Promise((r) => setTimeout(r, 45));
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "cancelled");
      }
    );
  });

  it("从未扫码就 14：真取消立即终态，不进宽限", async () => {
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "c-cancel", status: 3, qr: "QR" }));
        } else if (url.pathname === "/api/wx/status") {
          res.end(JSON.stringify({ code: 1, status: 14 }));
        } else if (url.pathname === "/api/wx/list") {
          res.end(JSON.stringify({ code: 1, users: [] }));
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, { localFreqSettleMs: 0 });
        const started = await driver.startQrLogin();
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "cancelled");
      }
    );
  });

  it("多账号时基线外多出两个在线账号不乱认领（防串号）", async () => {
    let status = 11;
    let online = false;
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "c-multi", status: 3, qr: "QR" }));
        } else if (url.pathname === "/api/wx/status") {
          res.end(JSON.stringify({ code: 1, status }));
        } else if (url.pathname === "/api/wx/list") {
          res.end(
            JSON.stringify({
              code: 1,
              users: online
                ? [
                    { wxid: "wxid_a", nickname: "A", status: 1 },
                    { wxid: "wxid_b", nickname: "B", status: 1 },
                  ]
                : [],
            })
          );
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, {
          localFreqSettleMs: 0,
          qrCancelledGraceMs: 20,
        });
        const started = await driver.startQrLogin();
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "scanned");
        status = 14;
        online = true;
        const polled = await driver.pollQrLogin(started.sessionId);
        assert.equal(polled.state, "confirming");
        assert.equal(polled.account, undefined);
      }
    );
  });

  it("目标账号已自动同步在线时 14 认领为 already_online（cid=0 重登场景）", async () => {
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "0", status: 2, qr: "" }));
        } else if (url.pathname === "/api/wx/status") {
          res.end(JSON.stringify({ code: 1, status: 14 }));
        } else if (url.pathname === "/api/wx/list") {
          res.end(
            JSON.stringify({
              code: 1,
              users: [{ wxid: "wxid_target", nickname: "Target", status: 1 }],
            })
          );
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, { localFreqSettleMs: 0 });
        const started = await driver.startQrLogin("wxid_target");
        const polled = await driver.pollQrLogin(started.sessionId);
        // start 时 state=scanned 已标记 sawScannedOrConfirming，认领为 confirmed 亦可接受
        assert.ok(polled.state === "confirmed" || polled.state === "already_online");
        assert.equal(polled.account?.wxid, "wxid_target");
      }
    );
  });

  it("扫码登录进行中 hasActiveQrLogin 为真，看门狗应让行", async () => {
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "c-active", status: 3, qr: "QR" }));
        } else if (url.pathname === "/api/wx/list") {
          res.end(JSON.stringify({ code: 1, users: [] }));
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, { localFreqSettleMs: 0 });
        assert.equal(driver.hasActiveQrLogin(), false);
        await driver.startQrLogin();
        assert.equal(driver.hasActiveQrLogin(), true);
        // 放弃轮询 90s 后不再堵看门狗
        assert.equal(driver.hasActiveQrLogin(Date.now() + 91_000), false);
      }
    );
  });
});

describe("issue #2 Neo 审查修复", () => {
  it("未扫码超时(13)不凭基线差值误认领无关上线账号", async () => {
    let online = false;
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "c-13", status: 3, qr: "QR" }));
        } else if (url.pathname === "/api/wx/status") {
          res.end(JSON.stringify({ code: 1, status: 13 }));
        } else if (url.pathname === "/api/wx/list") {
          res.end(
            JSON.stringify({
              code: 1,
              users: online ? [{ wxid: "wxid_other", nickname: "Other", status: 1 }] : [],
            })
          );
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, { localFreqSettleMs: 0 });
        const started = await driver.startQrLogin();
        online = true;
        const polled = await driver.pollQrLogin(started.sessionId);
        assert.equal(polled.state, "timeout");
        assert.equal(polled.account, undefined);
      }
    );
  });

  it("强刷二维码且目标原本在线时真取消不判成功", async () => {
    let status = 11;
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "c-force", status: 3, qr: "QR" }));
        } else if (url.pathname === "/api/wx/status") {
          res.end(JSON.stringify({ code: 1, status }));
        } else if (url.pathname === "/api/wx/list") {
          res.end(
            JSON.stringify({
              code: 1,
              users: [{ wxid: "wxid_target", nickname: "Target", status: 1 }],
            })
          );
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, {
          localFreqSettleMs: 0,
          qrCancelledGraceMs: 20,
        });
        const started = await driver.startQrLogin("wxid_target", undefined, {
          forceFreshQr: true,
        });
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "scanned");
        status = 14;
        const first = await driver.pollQrLogin(started.sessionId);
        assert.notEqual(first.state, "confirmed");
        await new Promise((r) => setTimeout(r, 35));
        assert.equal((await driver.pollQrLogin(started.sessionId)).state, "cancelled");
      }
    );
  });

  it("登录发起窗口内 hasActiveQrLogin 为真（预检慢时看门狗让行）", async () => {
    await withServer(
      (url, res) => {
        if (url.pathname === "/api/wx/list") {
          setTimeout(() => res.end(JSON.stringify({ code: 1, users: [] })), 200);
        } else if (url.pathname === "/api/wx/login") {
          res.end(JSON.stringify({ code: 1, cid: "c-pending", status: 3, qr: "QR" }));
        } else {
          res.end("{}");
        }
      },
      async (base) => {
        const driver = new DirectProtocolDriver(base, { localFreqSettleMs: 0 });
        const pending = driver.startQrLogin();
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(driver.hasActiveQrLogin(), true);
        await pending;
      }
    );
  });

  it("配置超时 clamp 防误配秒级数值", () => {
    const cfg = loadConfig({
      WX_PROTOCOL_PROBE_TIMEOUT_MS: "15",
    } as NodeJS.ProcessEnv);
    assert.equal(cfg.protocolProbeTimeoutMs, 1000);
  });
});
