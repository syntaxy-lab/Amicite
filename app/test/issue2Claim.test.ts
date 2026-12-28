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

it("-1 超 90 秒仍有效，14 后超过 60 秒才同步也能认领", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  await poll(-1);
  state.now += 91_000;
  assert.equal((await poll(-1)).state, "confirming");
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
  await poll(-1);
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
  await poll(-1);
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
  await poll(-1);
  assert.equal((await poll(14)).account?.wxid, "one");
});

it("新登录不会抢先清掉刚到 TTL 的活跃会话", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  state.now += 590_000;
  await poll(-1);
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
  await poll(-1);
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
    state.status = -1;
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
  await poll(-1);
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
  assert.equal((await poll(-1)).state, "confirming");
});
