import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { AppEventBus } from "../src/events/eventBus.js";
import { AccountSessionManager } from "../src/session/accountSessionManager.js";
import { createAliasedTransportDriver } from "../src/transport/aliasedTransportDriver.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import { BridgeRateLimitError } from "../src/transport/resilientHttpClient.js";

test("DirectProtocolDriver relogin never pre-fires 0ms logout+login back-to-back and self-heals from local 1104 rate locks via parameterless fallback & protocol reset", async () => {
  const origFetch = globalThis.fetch;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-qr-1104-heal-"));
  const store = new SqliteStore(path.join(root, "data"));
  store.upsertAccountProfile({
    wxid: "wxid_test_owner_001",
    nickname: "Test User",
    alias: "test_alias_01",
    head: "",
    status: 1,
  });

  const calledPaths: string[] = [];
  let lastActionAt = 0;
  let inMemoryRateSaturated = false;
  let resetCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const u = new URL(rawUrl);
    calledPaths.push(`${u.pathname}${u.search}`);

    if (u.pathname === "/api/wx/list") {
      return new Response(
        JSON.stringify({
          code: 1,
          users: [
            {
              wxid: "wxid_test_owner_001",
              nickname: "Test User",
              alias: "test_alias_01",
              status: 0,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (u.pathname === "/api/wx/logout") {
      lastActionAt = Date.now();
      return new Response(JSON.stringify({ code: 1, msg: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (u.pathname === "/api/wx/login") {
      // Simulate WxBackup CheckFreq: back-to-back logout->login within <15ms triggers local 1104!
      const now = Date.now();
      if (lastActionAt > 0 && now - lastActionAt < 15) {
        lastActionAt = now;
        return new Response(
          JSON.stringify({ code: 1104, msg: "请求频繁，请稍候再试" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      lastActionAt = now;

      if (inMemoryRateSaturated) {
        return new Response(
          JSON.stringify({ code: 1104, msg: "请求二维码过于频繁" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          code: 1,
          cid: "cid_fresh_99",
          qr: "BASE64_RECOVERED_QR",
          qr_expired: 240,
          status: 2,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (u.pathname === "/api/wx/status") {
      return new Response(
        JSON.stringify({
          code: 1,
          status: 1,
          wxid: "wxid_test_owner_001",
          nickname: "Test User",
          alias: "test_alias_01",
          head: "/h.png",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const rawDriver = new DirectProtocolDriver("http://protocol.local:20365", {
      localFreqSettleMs: 25,
      protocolResetCooldownMs: 100,
      resetProtocolProcess: async () => {
        resetCalls += 1;
        inMemoryRateSaturated = false;
        lastActionAt = 0;
        return true;
      },
    });
    const driver = createAliasedTransportDriver(rawDriver, store);
    const sessions = new AccountSessionManager(store, driver, new AppEventBus());

    // 1. User logs out, then waits 30ms and clicks "扫码登录":
    // startQrLogin MUST NOT pre-call /api/wx/logout right before /api/wx/login!
    await sessions.logout("wxid_test_owner_001");
    await new Promise((r) => setTimeout(r, 30));
    calledPaths.length = 0;

    // Fire TWO concurrent startQrLogin calls (e.g. StrictMode / double click) -> must coalesce into 1 upstream call!
    const [snapA, snapB] = await Promise.all([
      sessions.startQrLogin("wxid_test_owner_001", "TestNAS"),
      sessions.startQrLogin("wxid_test_owner_001", "TestNAS"),
    ]);
    assert.equal(snapA.sessionId, snapB.sessionId);
    assert.equal(snapA.state, "qr_ready");
    assert.equal(snapA.qrData, "BASE64_RECOVERED_QR");
    assert.equal(
      calledPaths.filter((p) => p.startsWith("/api/wx/logout")).length,
      0
    );
    assert.equal(
      calledPaths.filter((p) => p.startsWith("/api/wx/login")).length,
      1
    );

    // 2. Now simulate saturated in-memory qrRate in amicite-protocol returning local 1104 (no freq_qr_time):
    // DirectProtocolDriver falls back to w="" and resets protocol process once to self-heal!
    inMemoryRateSaturated = true;
    calledPaths.length = 0;
    const healed = await rawDriver.startQrLogin("wxid_test_owner_001", "TestNAS", {
      forceFreshQr: true,
    });
    assert.equal(resetCalls, 1);
    assert.equal(healed.state, "qr_ready");
    assert.equal(healed.qrData, "BASE64_RECOVERED_QR");

    // Polling after parameterless fallback omits mismatched w query param and resolves account cleanly
    calledPaths.length = 0;
    const polled = await rawDriver.pollQrLogin(healed.sessionId);
    assert.equal(polled.state, "confirmed");
    assert.equal(calledPaths[0], "/api/wx/status?cid=cid_fresh_99");

    // 3. When protocol still returns 1104 even within reset cooldown, throws 180s upstream cooldown
    inMemoryRateSaturated = true;
    await assert.rejects(
      () =>
        rawDriver.startQrLogin("wxid_test_owner_001", "TestNAS", {
          forceFreshQr: true,
        }),
      (err: unknown) =>
        err instanceof BridgeRateLimitError && err.retryAfterSec === 180
    );
  } finally {
    globalThis.fetch = origFetch;
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
