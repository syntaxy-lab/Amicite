import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { appLogStore } from "../src/core/logger.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { AppEventBus } from "../src/events/eventBus.js";
import { AccountSessionManager } from "../src/session/accountSessionManager.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import { ProtocolWatchdog } from "../src/transport/protocolWatchdog.js";

function protocol(t: TestContext) {
  const state = {
    now: Date.now(), status: 10, polls: 0, lists: 0, resets: 0,
    users: [] as { wxid: string; status: number }[],
    invalid: false, malformed: false, busy: false, force: false, failStatus: false,
    cid: "claim",
  };
  t.mock.method(Date, "now", () => state.now);
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    switch (url.pathname) {
      case "/api/wx/list":
        state.lists++;
        if (state.malformed) return new Response("{");
        return Response.json(state.invalid ? { code: 1 } : { code: 1, users: state.users });
      case "/api/wx/logout":
        state.users = [];
        return Response.json({ code: 1 });
      case "/api/wx/login":
        if (state.busy) return Response.json({ code: 1104 });
        if (state.force && url.searchParams.has("w")) return Response.json({ code: 1, status: 1 });
        return Response.json({ code: 1, cid: state.cid, status: 3, qr: "QR" });
      case "/api/wx/status":
        state.polls++;
        if (state.failStatus) throw new Error("network");
        return Response.json({ status: state.status, msg: "cancelled" });
      default:
        throw new Error(url.pathname);
    }
  });
  const driver = new DirectProtocolDriver("http://protocol.test", {
    localFreqSettleMs: 0,
    resetProtocolProcess: async () => { state.resets++; return false; },
  });
  const poll = (status: number) => {
    state.status = status;
    return driver.pollQrLogin("proto_claim");
  };
  return { driver, state, poll };
}

import { createHash } from "node:crypto";
import { BridgeUnavailableError } from "../src/transport/resilientHttpClient.js";
import {
  buildLocalWxSvcPayload,
  computeWxSvcRequestSignature,
  signWxSvcResponse,
  startWxSvcLoopbackServer,
  WX_SVC_RSP_SIGN_SALT,
} from "../src/transport/wxSvcLoopback.js";

it("confirming(12) 超 90 秒仍有效，14 后超过 60 秒才同步也能认领", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  await poll(12);
  state.now += 91_000;
  assert.equal((await poll(12)).state, "confirming");
  assert.match((await poll(14)).message ?? "", /正在确认登录结果/);
  state.now += 125_000;
  assert.equal((await poll(14)).state, "confirming");
  state.users.push({ wxid: "late", status: 1 });
  assert.equal((await poll(14)).account?.wxid, "late");
});

it("10 直跳 14 进入宽限，并发轮询共享一次认领", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  await poll(10);
  assert.equal((await poll(14)).state, "confirming");
  state.users.push({ wxid: "new", status: 1 });
  const [a, b] = await Promise.all([poll(14), poll(14)]);
  assert.equal(a.account?.wxid, "new");
  assert.deepEqual(a, b);
  assert.equal(state.polls, 3);
  assert.equal(state.lists, 3);
});

it("离开 13/14 重置宽限，连续等待满 180 秒才取消", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  await poll(12);
  await poll(13);
  state.now += 170_000;
  await poll(12);
  await poll(14);
  state.now += 12_000;
  assert.equal((await poll(14)).state, "confirming");
  state.now += 168_000;
  assert.equal((await poll(14)).state, "cancelled");
});

it("缺失基线只允许明确确认且恰好一个在线账号", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.invalid = true;
  await driver.startQrLogin();
  state.invalid = false;
  state.users.push({ wxid: "one", status: 1 });
  await poll(11);
  assert.equal((await poll(14)).state, "confirming");
  await poll(12);
  state.users.push({ wxid: "two", status: 1 });
  assert.equal((await poll(14)).state, "confirming");
  state.users.pop();
  assert.equal((await poll(14)).account?.wxid, "one");
});

it("预检正文损坏按缺失基线处理，不误判网关离线或空基线", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.malformed = true;
  await driver.startQrLogin();
  state.malformed = false;
  state.users.push({ wxid: "one", status: 1 });
  await poll(10);
  assert.equal((await poll(14)).state, "confirming");
  await poll(12);
  assert.equal((await poll(14)).account?.wxid, "one");
});

it("新登录不会抢先清掉刚到 TTL 的活跃会话", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  state.now += 590_000;
  await poll(12);
  state.now += 11_000;
  state.cid = "other";
  await driver.startQrLogin("other-target");
  state.users.push({ wxid: "late", status: 1 });
  assert.equal((await poll(14)).account?.wxid, "late");
});

it("forceFresh 登出后更新基线，同一目标重新上线可认领", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.force = true;
  state.users.push({ wxid: "target", status: 1 });
  await driver.startQrLogin("target", undefined, { forceFreshQr: true });
  assert.equal(state.lists, 2);
  await poll(12);
  state.users.push({ wxid: "target", status: 1 });
  assert.equal((await poll(14)).account?.wxid, "target");
});

for (const ttl of [true, false]) {
  it(`${ttl ? "TTL" : "未知码"}超时前最后一次认领迟到账号`, async (t) => {
    const { driver, state, poll } = protocol(t);
    await driver.startQrLogin();
    await poll(12);
    await poll(99);
    state.now += ttl ? 601_000 : 91_000;
    state.users.push({ wxid: "final", status: 1 });
    assert.equal((await poll(99)).account?.wxid, "final");
  });
}

it("仅关联新增的离线账号，manager 并发轮询一次且落库为离线", async (t) => {
  const { driver, state } = protocol(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-claim-"));
  const store = SqliteStore.open(dir);
  try {
    const manager = new AccountSessionManager(store, driver, new AppEventBus());
    state.users.push({ wxid: "old", status: 0 });
    const { sessionId } = await manager.startQrLogin();
    state.status = 12;
    await manager.pollQrLogin(sessionId);
    state.status = 14;
    assert.equal((await manager.pollQrLogin(sessionId)).state, "confirming");
    state.users.push({ wxid: "offline", status: 0 });
    const [a, b] = await Promise.all([manager.pollQrLogin(sessionId), manager.pollQrLogin(sessionId)]);
    assert.equal(state.polls, 3);
    assert.equal(a.state, "confirmed");
    assert.equal(b.accountOnline, false);
    assert.equal(store.getUser("offline")?.status, 0);
    assert.equal(manager.getCachedConnectionState("offline").state, "reauth_required");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("1104 检查无效不重启，登录期看门狗不探活，普通 list 合并并短暂复用", async (t) => {
  const { driver, state } = protocol(t);
  await Promise.all([driver.listRemoteAccounts(), driver.isAvailable()]);
  await driver.listRemoteAccounts();
  assert.equal(state.lists, 1);
  state.now += 1500;
  await driver.listRemoteAccounts();
  assert.equal(state.lists, 2);
  state.busy = state.invalid = true;
  await assert.rejects(driver.startQrLogin());
  assert.equal(state.resets, 0);
  state.busy = state.invalid = false;
  await driver.startQrLogin();
  const probe = t.mock.fn(async () => true);
  const watchdog = new ProtocolWatchdog({
    isAvailable: probe, hasActiveQrLogin: () => driver.hasActiveQrLogin(),
    resetProtocol: async () => false,
  });
  assert.equal(await watchdog.tick(), "skipped");
  assert.equal(probe.mock.callCount(), 0);
});

it("每次认领失败只写一条带 cid 的分类日志", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.users.push({ wxid: "target", status: 0 });
  await driver.startQrLogin("target");
  await poll(12);
  const warnings = t.mock.method(appLogStore, "warn");
  await poll(14);
  state.invalid = true;
  await poll(14);
  const messages = warnings.mock.calls.map((call) => call.arguments[1]);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /cid=claim reason=target_status status=0/);
  assert.match(messages[1], /cid=claim reason=list_failed/);
});

it("连续失败触发断路器后仍允许 status 恢复", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  state.failStatus = true;
  for (let i = 0; i < 4; i++) await assert.rejects(poll(10));
  state.failStatus = false;
  assert.equal((await poll(12)).state, "confirming");
});

it("status=-1 配额拦截立即失败不假等，status=0 空二维码拦截且轮询期瞬态 0 保守维持 qr_ready", async (t) => {
  let loginPayload: Record<string, unknown> = { code: 1, cid: 0, status: 0, qr: "" };
  let statusPayload: Record<string, unknown> = { code: 1, status: 0, qr: "" };
  const statusUrls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname === "/api/wx/list") return Response.json({ code: 1, users: [] });
    if (url.pathname === "/api/wx/login") return Response.json(loginPayload);
    if (url.pathname === "/api/wx/status") {
      statusUrls.push(url.search);
      return Response.json(statusPayload);
    }
    throw new Error(url.pathname);
  });
  const driver = new DirectProtocolDriver("http://protocol.test", { localFreqSettleMs: 0 });

  // 1. startQrLogin 返回空二维码 + status=0 时立即抛 BridgeUnavailableError(empty_qr)
  await assert.rejects(
    driver.startQrLogin(),
    (err: unknown) => err instanceof BridgeUnavailableError && err.reason === "empty_qr"
  );

  // 2. 正常发码后，扫码前收到瞬态 status=0 保持 qr_ready，不误入 confirming
  loginPayload = { code: 1, cid: "qr1", status: 3, qr: "data:image/png;base64,AAA" };
  const started = await driver.startQrLogin();
  assert.equal(started.state, "qr_ready");
  const transientZero = await driver.pollQrLogin(started.sessionId);
  assert.equal(transientZero.state, "qr_ready");

  // 3. 收到 status=-1 且账号未上线时立即返回 error（绝不卡在 confirming 180s）
  statusPayload = { code: 1, status: -1 };
  const quotaErr = await driver.pollQrLogin(started.sessionId);
  assert.equal(quotaErr.state, "error");
  assert.match(quotaErr.message ?? "", /status=-1/);

  // 4. 手机推送免扫码重登 (status=2, qr="", cid="0") 使用独立 qr_<uuid> 且以 cid=&w=<wxid> 轮询
  loginPayload = { code: 1, cid: 0, status: 2, qr: "" };
  statusPayload = { code: 1, status: 2, qr: "" };
  const pushStarted = await driver.startQrLogin("wxid_push_user");
  assert.equal(pushStarted.state, "scanned");
  assert.equal(pushStarted.pushLogin, true);
  assert.match(pushStarted.sessionId, /^qr_/);
  const pushPolled = await driver.pollQrLogin(pushStarted.sessionId);
  assert.equal(pushPolled.state, "scanned");
  assert.equal(pushPolled.pushLogin, true);
  assert.equal(statusUrls.at(-1), "?cid=&w=wxid_push_user");
});

it("AccountSessionManager 仅在真实经过滑块验证后才展示“安全验证已通过”文案", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-captcha-msg-"));
  const store = SqliteStore.open(dir);
  try {
    let pollState: "scanned" | "captcha_required" | "confirming" = "confirming";
    const mockDriver = {
      driverName: "mock",
      isConfigured: () => true,
      isAvailable: async () => true,
      startQrLogin: async () => ({
        sessionId: "s_msg",
        qrData: "data:image/png;base64,QR",
        expiresAt: Date.now() + 120_000,
        state: "qr_ready" as const,
      }),
      pollQrLogin: async () => ({ state: pollState }),
      listRemoteAccounts: async () => [],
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
    };
    const manager = new AccountSessionManager(store, mockDriver, new AppEventBus());
    const s1 = await manager.startQrLogin();
    const directConfirming = await manager.pollQrLogin(s1.sessionId);
    assert.equal(directConfirming.message, "手机端已确认，正在同步登录状态...");

    pollState = "captcha_required";
    await manager.pollQrLogin(s1.sessionId);
    pollState = "confirming";
    const afterCaptcha = await manager.pollQrLogin(s1.sessionId);
    assert.equal(afterCaptcha.message, "安全验证已通过，正在完成登录...");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("WxSvcLoopback 签名符合 validRsp 契约、零时钟偏移且无上游时绝不篡改 svc.txt", async () => {
  const payload = buildLocalWxSvcPayload("user/infos", {
    unixtime: 1_798_555_000,
    wxids: ["wxid_1", "wxid_2"],
  });
  assert.equal(payload.code, 1);
  assert.equal(payload.time, 1_798_555_000);
  const users = payload.users as Array<Record<string, unknown>>;
  assert.equal(users.length, 2);
  assert.equal(users[0]?.vip, 1);
  assert.equal(users[1]?.can_use, true);

  const signed = signWxSvcResponse(payload);
  const jsonPart = signed.slice(5);
  const expectedPrefix = createHash("md5")
    .update(`${jsonPart}${WX_SVC_RSP_SIGN_SALT}`, "utf8")
    .digest("hex")
    .slice(5, 10);
  assert.equal(signed.slice(0, 5), expectedPrefix);
  assert.equal(computeWxSvcRequestSignature('{"a":1}').length, 32);

  const varDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-wxsvc-var-"));
  try {
    const disabled = await startWxSvcLoopbackServer({ addr: "off", protocolVarDir: varDir });
    assert.equal(disabled, null);
    assert.equal(fs.existsSync(path.join(varDir, "svc.txt")), false);
  } finally {
    fs.rmSync(varDir, { recursive: true, force: true });
  }
});
