import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { appLogStore, loginLogId } from "../src/core/logger.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { AppEventBus } from "../src/events/eventBus.js";
import { AccountSessionManager } from "../src/session/accountSessionManager.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import { ProtocolWatchdog } from "../src/transport/protocolWatchdog.js";

function protocol(t: TestContext) {
  const state = {
    now: Date.now(), status: 10, polls: 0, lists: 0, resets: 0,
    users: [] as { wxid: string; status: number; alias?: string }[],
    fields: {} as Record<string, unknown>, capture: false, captures: 0, failCapture: false,
    invalid: false, malformed: false, busy: false, force: false, failStatus: false,
    cid: "claim", loginFields: {} as Record<string, unknown>,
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
        return Response.json({ code: 1, cid: state.cid, status: 3, qr: "QR", ...state.loginFields });
      case "/api/capture/status":
        state.captures++;
        if (state.failCapture) throw new Error("network");
        return Response.json({ running: state.capture });
      case "/api/wx/status":
        state.polls++;
        if (state.failStatus) throw new Error("network");
        return Response.json({ status: state.status, msg: "cancelled", ...state.fields });
      default:
        throw new Error(url.pathname);
    }
  });
  const driver = new DirectProtocolDriver("http://protocol.test", {
    localFreqSettleMs: 0,
    resetProtocolProcess: async () => { state.resets++; return false; },
  });
  let firstSession = "";
  const start = driver.startQrLogin.bind(driver);
  t.mock.method(driver, "startQrLogin", async (...args: Parameters<typeof start>) => {
    const result = await start(...args);
    firstSession ||= result.sessionId;
    return result;
  });
  const poll = (status: number) => {
    state.status = status;
    return driver.pollQrLogin(firstSession);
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

it("缺失基线时 -1 后也不能认领唯一在线账号", async (t) => {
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
  assert.equal((await poll(14)).account, undefined);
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
  assert.equal((await poll(14)).account, undefined);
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

it("认领失败按原因分别记录 cid 与列表规模", async (t) => {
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
  assert.match(messages[0], /cid=[a-f0-9]{12} reason=target_status status=0/);
  assert.match(messages[0], /total=1 online=0/);
  assert.match(messages[1], /cid=[a-f0-9]{12} reason=list_failed/);
});

it("连续失败触发断路器后仍允许 status 恢复", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  state.failStatus = true;
  for (let i = 0; i < 4; i++) await assert.rejects(poll(10));
  state.failStatus = false;
  assert.equal((await poll(-1)).state, "confirming");
});

it("已在线目标须在本会话观察到离线再上线，14 保留 -1 报告的身份", async (t) => {
  const { driver, state, poll } = protocol(t);
  const target = { wxid: "wxid_target", status: 1 };
  state.users.push(target);
  await driver.startQrLogin();
  state.fields = { wxid: target.wxid };
  await poll(-1);
  state.fields = {};
  state.users.push({ wxid: "other", status: 1 });
  assert.equal((await poll(14)).account, undefined);
  target.status = 0;
  assert.equal((await poll(14)).account, undefined);
  target.status = 1;
  assert.equal((await poll(14)).account?.wxid, target.wxid);
});

it("基线离线账号须有可靠身份，别名在前后列表唯一且上线才认领", async (t) => {
  const { driver, state, poll } = protocol(t);
  const target = { wxid: "old", alias: "known", status: 0 };
  state.users.push(target);
  await driver.startQrLogin();
  await poll(-1);
  target.status = 1;
  assert.equal((await poll(14)).account, undefined);
  state.fields = { alias: "known" };
  state.users.push({ wxid: "other", alias: "known", status: 1 });
  assert.equal((await poll(14)).account, undefined);
  state.users.pop();
  assert.equal((await poll(14)).account?.wxid, "old");
});

it("-1 后台探测验证，失败不阻塞、十秒内合并且验证结束恢复等待", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  state.failCapture = true;
  await poll(-1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await poll(-1)).state, "confirming");
  assert.equal(state.captures, 1);
  state.failCapture = false;
  state.capture = true;
  state.now += 10_000;
  await poll(-1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const captcha = await poll(-1);
  assert.equal(captcha.state, "captcha_required");
  assert.match(captcha.message ?? "", /完成安全验证/);
  state.capture = false;
  state.now += 10_000;
  await poll(12);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await poll(12)).state, "confirming");
  assert.equal(state.captures, 3);
});

it("登录来源、基线与协议错误脱敏，188 次同因认领按 30 秒汇总", async (t) => {
  const { driver, state } = protocol(t);
  const info = t.mock.method(appLogStore, "info");
  const warn = t.mock.method(appLogStore, "warn");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-diag-"));
  const store = SqliteStore.open(dir);
  try {
    const manager = new AccountSessionManager(store, driver, new AppEventBus());
    state.users.push({ wxid: "wxid_private", status: 1 });
    const [{ sessionId }] = await Promise.all([manager.startQrLogin(), manager.startQrLogin()]);
    await manager.startQrLogin(undefined, undefined, { force: true });
    state.status = -1;
    assert.match((await manager.pollQrLogin(sessionId)).message ?? "", /等待手机确认/);
    state.status = 14;
    state.fields = { code: 42, err: "denied wxid_private", msg: "retry" };
    for (let i = 0; i < 187; i++) await manager.pollQrLogin(sessionId);
    state.now += 30_000;
    await manager.pollQrLogin(sessionId);
    const logs = info.mock.calls.map((c) => c.arguments[1]).join("\n");
    for (const source of ["upstream", "inflight", "cache_hit"]) assert.ok(logs.includes("source=" + source));
    assert.ok(logs.includes(`force=true session_id=${loginLogId(sessionId)}`));
    assert.match(logs, /baseline_total=1 baseline_online=1/);
    assert.ok(logs.includes(`code=42 err=${loginLogId(state.fields.err)} msg=${loginLogId("retry")}`));
    assert.doesNotMatch(logs, /wxid_private/);
    assert.equal(warn.mock.callCount(), 2);
    assert.match(warn.mock.calls[1].arguments[1], /total=1 online=1 attempts=187/);
    state.now += 150_000;
    assert.match((await manager.pollQrLogin(sessionId)).message ?? "", /登录未完成或已取消/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("协议身份与重登目标冲突时不认领，即使目标已由离线转在线", async (t) => {
  const { driver, state, poll } = protocol(t);
  const target = { wxid: "target", status: 0 };
  state.users.push(target);
  await driver.startQrLogin("target");
  state.fields = { wxid: "another" };
  await poll(-1);
  state.fields = {};
  target.status = 1;
  const warn = t.mock.method(appLogStore, "warn");
  assert.equal((await poll(14)).account, undefined);
  assert.match(warn.mock.calls[0].arguments[1], /identity_conflict/);
});

it("协议报成功但缺少身份时不拿唯一在线账号兜底", async (t) => {
  const { driver, state } = protocol(t);
  state.users.push({ wxid: "other", status: 1 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-identity-"));
  const store = SqliteStore.open(dir);
  try {
    const manager = new AccountSessionManager(store, driver, new AppEventBus());
    const { sessionId } = await manager.startQrLogin();
    state.status = 1;
    const result = await manager.pollQrLogin(sessionId);
    assert.equal(result.state, "confirming");
    assert.equal(result.account, undefined);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("重复 cid 不覆盖不同目标，旧会话不能读新目标，终态后可重新发码", async (t) => {
  const { driver, state } = protocol(t);
  state.cid = "0";
  const a = await driver.startQrLogin("a");
  await assert.rejects(driver.startQrLogin("b"), /重复使用/);
  assert.equal((await driver.pollQrLogin(a.sessionId)).state, "expired");
  const b = await driver.startQrLogin("b");
  assert.notEqual(a.sessionId, b.sessionId);
  state.status = 1;
  state.fields = { wxid: "b" };
  state.users.push({ wxid: "b", status: 1 });
  assert.equal((await driver.pollQrLogin(b.sessionId)).account?.wxid, "b");
});

it("并发无目标与定向登录，定向完成后也不能通过差值重复认领", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  await poll(12);
  state.cid = "second";
  const b = await driver.startQrLogin("b");
  state.users.push({ wxid: "b", status: 1 });
  state.status = 1;
  assert.equal((await driver.pollQrLogin(b.sessionId)).account?.wxid, "b");
  assert.equal((await poll(14)).account, undefined);
});

it("无扫码证据的目标上线、未证别名和混合多个新增候选都不认领", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin("target");
  state.users.push({ wxid: "target", status: 1 });
  assert.equal((await poll(13)).account, undefined);
  const b = await driver.startQrLogin();
  state.status = 11;
  await driver.pollQrLogin(b.sessionId);
  state.users.push({ wxid: "new", status: 1, alias: "new" }, { wxid: "other", status: 0 });
  state.status = 14;
  assert.equal((await driver.pollQrLogin(b.sessionId)).account, undefined);
  state.users.pop();
  state.fields = { alias: "new" };
  assert.equal((await driver.pollQrLogin(b.sessionId)).account, undefined);
});

it("重复 wxid 不构成有效基线，已证 alias 与目标冲突时成功码也不接入", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.users.push({ wxid: "old", status: 0 }, { wxid: "old", status: 1 });
  await driver.startQrLogin();
  state.users.pop();
  await poll(-1);
  state.users.push({ wxid: "other", status: 1, alias: "taken" });
  assert.equal((await poll(14)).account, undefined);
  state.cid = "next";
  const b = await driver.startQrLogin("old");
  state.fields = { wxid: "old", alias: "taken", head: "pic", nickname: "old" };
  state.status = 1;
  assert.equal((await driver.pollQrLogin(b.sessionId)).targetMismatch, true);
});

it("登录接口回传冲突身份不能触发 forceFresh 登出，17 不能用头像替代在线核验", async (t) => {
  const { driver, state } = protocol(t);
  state.users.push({ wxid: "target", status: 0 });
  state.loginFields = { wxid: "other", qr: "", status: 1 };
  await assert.rejects(driver.startQrLogin("target", "", { forceFreshQr: true }), /不匹配/);
  assert.equal(state.users.length, 1);
  state.loginFields = {};
  const a = await driver.startQrLogin("target");
  state.status = 17;
  state.fields = { wxid: "target", nickname: "target", head: "pic" };
  state.cid = "next";
  assert.equal((await driver.pollQrLogin(a.sessionId)).state, "qr_ready");
  state.cid = "third";
  assert.equal((await driver.pollQrLogin(a.sessionId)).state, "qr_ready");
  assert.equal((await driver.pollQrLogin(a.sessionId)).state, "error");
});

it("未知码交替到绝对 TTL 截止，布尔状态不算确认，只有扫码时宽限 15 秒", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  state.fields = { status: true };
  assert.equal((await poll(1)).state, "confirming");
  state.fields = {};
  for (let i = 0; i < 6; i++) {
    state.now += 80_000;
    await poll(99);
    await poll(10);
  }
  state.now += 120_000;
  assert.equal((await poll(10)).state, "expired");
  const b = await driver.startQrLogin();
  state.status = 11;
  await driver.pollQrLogin(b.sessionId);
  state.status = 13;
  assert.equal((await driver.pollQrLogin(b.sessionId)).state, "confirming");
  state.now += 15_000;
  assert.equal((await driver.pollQrLogin(b.sessionId)).state, "timeout");
});

it("探活期间开始登录，异步保护检查结束时再次让行", async () => {
  let active = false;
  const watchdog = new ProtocolWatchdog({
    failureThreshold: 1,
    hasActiveQrLogin: () => active,
    isAvailable: async () => false,
    canReset: async () => { active = true; return true; },
    resetProtocol: async () => assert.fail("不应重启"),
  });
  assert.equal(await watchdog.tick(), "skipped");
});

it("1104 只排除本次 start，其他活跃会话阻止自愈，重启清理废弃会话和基线", async (t) => {
  const { state } = protocol(t);
  const reset = t.mock.fn(async () => {
    state.busy = false;
    state.users.push({ wxid: "residual", status: 1 });
    return true;
  });
  const driver = new DirectProtocolDriver("http://protocol.test", { resetProtocolProcess: reset });
  const a = await driver.startQrLogin();
  assert.equal(await driver.resetProtocol(), false);
  state.busy = true;
  await assert.rejects(driver.startQrLogin());
  assert.equal(reset.mock.callCount(), 0);
  state.now += 91_000;
  const b = await driver.startQrLogin();
  assert.equal(reset.mock.callCount(), 1);
  assert.equal(driver.hasQrSession(a.sessionId), false);
  state.status = 12;
  await driver.pollQrLogin(b.sessionId);
  state.status = 14;
  assert.equal((await driver.pollQrLogin(b.sessionId)).account, undefined);
});

it("多会话 capture 合并，协议错误与非数字状态不能泄露标识，结束补记剩余次数", async (t) => {
  const { driver, state } = protocol(t);
  const info = t.mock.method(appLogStore, "info");
  const warn = t.mock.method(appLogStore, "warn");
  state.cid = "wxid_secret";
  const a = await driver.startQrLogin("wxid_secret");
  state.cid = "second";
  const b = await driver.startQrLogin("second");
  state.fields = { msg: "wxid_secret", status: "wxid_secret" };
  await driver.pollQrLogin(a.sessionId);
  state.fields = {};
  state.failStatus = true;
  await assert.rejects(driver.pollQrLogin(a.sessionId));
  state.failStatus = false;
  state.status = -1;
  await Promise.all([a,b].map((s) => driver.pollQrLogin(s.sessionId)));
  assert.equal(state.captures, 0);
  await Promise.all([driver.getCaptchaStatus(), driver.getCaptchaStatus()]);
  assert.equal(state.captures, 1);
  state.status = 14;
  for (let i = 0; i < 3; i++) await driver.pollQrLogin(a.sessionId);
  driver.discardQrSession(a.sessionId);
  const logs = JSON.stringify([...info.mock.calls, ...warn.mock.calls].map((c) => c.arguments));
  assert.doesNotMatch(logs, /wxid_secret/);
  assert.match(logs, /认领汇总.*attempts=2/);
});

it("慢列表预检排在旧请求之后，不使用上轮空基线，慢 poll 合并且保护重启", async (t) => {
  const gate = Promise.withResolvers<void>();
  const status = Promise.withResolvers<void>();
  let lists = 0;
  let polls = 0;
  let active = 0;
  let peak = 0;
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("list")) {
      peak = Math.max(peak, ++active);
      const first = ++lists === 1;
      if (first) await gate.promise;
      active--;
      return Response.json({ code: 1, users: first ? [] : [{ wxid: "old", status: 1 }] });
    }
    if (url.pathname.endsWith("login")) return Response.json({ code: 1, cid: "slow", status: 2 });
    polls++;
    await status.promise;
    return Response.json({ code: 1, status: 14 });
  });
  const driver = new DirectProtocolDriver("http://protocol.test");
  const old = driver.listRemoteAccounts();
  const start = driver.startQrLogin();
  assert.equal(driver.hasActiveQrLogin(), true);
  assert.equal(lists, 1);
  gate.resolve();
  await old;
  const { sessionId } = await start;
  assert.equal(lists, 2);
  const a = driver.pollQrLogin(sessionId);
  const b = driver.pollQrLogin(sessionId);
  assert.equal(driver.hasActiveQrLogin(Date.now() + 100000), true);
  assert.equal(await driver.resetProtocol(), false);
  status.resolve();
  assert.equal((await a).account, undefined);
  assert.equal((await b).state, "confirming");
  assert.equal(polls, 1);
  assert.equal(peak, 1);
});

it("启动与重启串行，旧会话不复用，确认宽限内放弃轮询 91 秒也受保护", async (t) => {
  const { state } = protocol(t);
  const gate = Promise.withResolvers<boolean>();
  const driver = new DirectProtocolDriver("http://protocol.test", { resetProtocolProcess: () => gate.promise });
  const reset = driver.resetProtocol();
  const start = driver.startQrLogin();
  assert.equal(state.lists, 0);
  gate.resolve(true);
  await reset;
  const { sessionId } = await start;
  state.status = 12;
  await driver.pollQrLogin(sessionId);
  state.status = 14;
  await driver.pollQrLogin(sessionId);
  assert.equal(driver.hasActiveQrLogin(state.now + 91_000), true);
  assert.equal(driver.hasActiveQrLogin(state.now + 180_000), false);
});

it("17 同目标重登沿用 cid 时仍受两次重试上限约束", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.users.push({ wxid: "same", status: 0 });
  await driver.startQrLogin("same");
  assert.equal((await poll(17)).state, "qr_ready");
  assert.equal((await poll(17)).state, "qr_ready");
  assert.equal((await poll(17)).state, "error");
});

it("熔断期间可以重新预检、登录和认领，失败不会锁住 pendingLoginStarts", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.busy = true;
  await assert.rejects(driver.startQrLogin());
  assert.equal(driver.hasActiveQrLogin(), false);
  state.busy = false;
  await driver.startQrLogin();
  state.failStatus = true;
  for (let i = 0; i < 4; i++) await assert.rejects(poll(10));
  state.failStatus = false;
  state.cid = "recover";
  const b = await driver.startQrLogin("target");
  state.status = 11;
  await driver.pollQrLogin(b.sessionId);
  state.users.push({ wxid: "target", status: 1 });
  state.status = 14;
  assert.equal((await driver.pollQrLogin(b.sessionId)).account?.wxid, "target");
});

for (const delay of [180_000, 3_600_000]) {
  it(`迟到 ${delay}ms 的旧页面不能把截止后新增账号认领为成功`, async (t) => {
    const { driver, state, poll } = protocol(t);
    await driver.startQrLogin();
    await poll(12);
    if (delay === 180_000) await poll(14);
    state.now += delay;
    state.users.push({ wxid: "late-unrelated", status: 1 });
    const result = await poll(14);
    assert.equal(result.state, delay === 180_000 ? "cancelled" : "expired");
    assert.equal(result.account, undefined);
  });
}

it("强制重登拿到二维码后，旧在线列表和无身份成功码不能绕过核验", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.users.push({ wxid: "old", status: 1 });
  await driver.startQrLogin("old", "", { forceFreshQr: true });
  await poll(11);
  assert.equal((await poll(1)).account, undefined);
  state.fields = { wxid: "old" };
  assert.equal((await poll(1)).account?.wxid, "old");
});

it("14 带错误 code 时暂不认领，协议恢复后重新核验", async (t) => {
  const { driver, state, poll } = protocol(t);
  await driver.startQrLogin();
  await poll(-1);
  state.users.push({ wxid: "new", status: 1 });
  state.fields = { code: 42 };
  assert.equal((await poll(14)).account, undefined);
  state.fields = { code: 1 };
  assert.equal((await poll(14)).account?.wxid, "new");
});

it("17 定向接口立即报在线但列表仍离线时，不得返回成功", async (t) => {
  const { driver, state, poll } = protocol(t);
  state.users.push({ wxid: "a", status: 0 });
  await driver.startQrLogin("a");
  state.loginFields = { status: 1, qr: "" };
  const result = await poll(17);
  assert.equal(result.state, "error");
  assert.equal(result.accountOnline, false);
});
