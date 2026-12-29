import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { buildServer } from "../src/api/server.js";
import { ADMIN_SCOPE_KEY } from "../src/auth/accountAuth.js";
import { loadConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { AppEventBus } from "../src/events/eventBus.js";
import { AccountSessionManager, LoginSessionMissingError } from "../src/session/accountSessionManager.js";
import { createAliasedTransportDriver } from "../src/transport/aliasedTransportDriver.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import type { RemoteAccountDescriptor, WeChatTransportDriver } from "../src/transport/types.js";

const account = (wxid: string, status = 1) => ({ wxid, nickname: wxid, status, head: "" });

function fixture(t: TestContext, overrides: Partial<WeChatTransportDriver> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-security-"));
  const cfg = {
    ...loadConfig({} as NodeJS.ProcessEnv),
    dataDir: root, webDir: path.join(root, "web"), mediaCacheDir: path.join(root, "cache"),
    localMediaDir: path.join(root, "media"), adminPassword: "admin-pass",
  };
  for (const dir of [cfg.webDir, cfg.mediaCacheDir, cfg.localMediaDir]) fs.mkdirSync(dir);
  let current = SqliteStore.open(root);
  const driver: WeChatTransportDriver = Object.assign(new DirectProtocolDriver("http://protocol.test"), {
    listRemoteAccounts: async () => [],
    logout: async () => {},
    deleteAccount: async () => {},
    // 删除会在后台同时中止备份和回传，不能让真实驱动去解析 protocol.test。
    abortRemoteBackup: async () => {},
    abortRemoteRestore: async () => {},
    startQrLogin: async () => ({
      state: "qr_ready" as const, sessionId: "test", qrData: "QR", expiresAt: Date.now() + 120000,
    }),
  }, overrides);
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  t.after(async () => {
    await server?.close();
    current.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  return {
    store: current,
    manager: () => new AccountSessionManager(current, driver, new AppEventBus()),
    reopen: () => {
      current.close();
      current = SqliteStore.open(root);
      return current;
    },
    driver,
    server: async () => {
      server = await buildServer(cfg, current, {
        enableAccessLog: false, remoteWatcherIntervalMs: 0, transportDriver: driver,
      });
      return server;
    },
  };
}

async function unlock(app: Awaited<ReturnType<typeof buildServer>>, w = ADMIN_SCOPE_KEY, pwd = "admin-pass") {
  const res = await app.inject({ method: "POST", url: "/api/pwd", payload: { action: "valid", w, pwd } });
  assert.equal(res.json().isok, true);
  return String(res.headers["set-cookie"]).split(";")[0]!;
}

it("初次设密需要管理权限，无密码账号不能通过验证或取得解锁凭据", async (t) => {
  const f = fixture(t);
  f.store.upsertAccountProfile(account("open"));
  const app = await f.server();
  const set = (cookie = "") => app.inject({
    method: "POST", url: "/api/pwd", headers: { cookie },
    payload: { action: "set", w: "open", pwd2: "new-pass" },
  });
  assert.equal((await set()).statusCode, 401);
  assert.equal(f.store.hasPassword("open"), false);
  assert.equal(await f.store.verifyPasswordAsync("open", "any"), false);
  for (const pwd of ["", "any", "admin-pass"]) {
    const res = await app.inject({
      method: "POST", url: "/api/pwd", payload: { action: "valid", w: "open", pwd },
    });
    assert.equal(res.json().isok, false);
    assert.equal(res.headers["set-cookie"], undefined);
  }
  assert.equal((await set(await unlock(app))).json().isok, true);
  assert.equal(await f.store.verifyPasswordAsync("open", "new-pass"), true);
});

it("全账号解锁可首次设密，已配置的管理员口令仍保护删除、导入和迁移", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("账号删除测试不应发起真实协议请求");
  });
  const f = fixture(t);
  for (const id of ["protected", "open"]) f.store.upsertAccountProfile(account(id));
  await f.store.setPasswordAsync("protected", "", "account-pass");
  const app = await f.server();
  const cookie = await unlock(app, "protected", "account-pass");
  const remove = (cookie: string) => app.inject({
    method: "DELETE", url: "/api/wx/del", headers: { cookie },
    payload: { w: "open", confirm_wxid: "open", password: "open-pass" },
  });
  assert.equal((await remove(cookie)).statusCode, 401);
  for (const url of ["/api/app/storage_path", "/api/backup/wxbackup/import"]) {
    const res = await app.inject({ method: "POST", url, headers: { cookie }, payload: { w: "open" } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().wxid, ADMIN_SCOPE_KEY);
  }
  const upload = await app.inject({
    method: "POST", url: "/api/backup/import_package?w=open",
    headers: { cookie, "content-type": "application/octet-stream" }, payload: Buffer.from("data"),
  });
  assert.equal(upload.statusCode, 401);
  const set = await app.inject({
    method: "POST", url: "/api/pwd", headers: { cookie },
    payload: { w: "open", action: "set", pwd2: "open-pass" },
  });
  assert.equal(set.json().isok, true);
  assert.equal((await remove(await unlock(app))).statusCode, 200);
  assert.equal(f.store.getUser("open"), undefined);
  assert.equal(fetch.mock.callCount(), 0);
});

it("强制刷新先鉴权，合并并发和五秒内的请求", async (t) => {
  const list = t.mock.fn(async () => [account("one")]);
  const f = fixture(t, { listRemoteAccounts: list });
  const app = await f.server();
  const refresh = (cookie = "") => app.inject({
    method: "GET", url: "/api/wx/list?refresh=1", headers: { cookie },
  });
  assert.equal((await refresh()).statusCode, 401);
  assert.equal(list.mock.callCount(), 0);
  const cookie = await unlock(app);
  const results = await Promise.all([refresh(cookie), refresh(cookie)]);
  assert.ok(results.every((r) => r.json().users[0].wxid === "one"));
  await refresh(cookie);
  assert.equal(list.mock.callCount(), 1);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 5100);
  await refresh(cookie);
  assert.equal(list.mock.callCount(), 2);
});

it("登录接口隐藏内部异常，同时保留会话缺失的错误码", async (t) => {
  const fail = async () => { throw new Error("SQLITE_ERROR /private/internal.db token=hidden"); };
  const f = fixture(t, { startQrLogin: fail });
  f.store.upsertAccountProfile(account("open"));
  const app = await f.server();
  const login = await app.inject({ method: "POST", url: "/api/wx/login", payload: { wxid: "open" } });
  assert.equal(login.statusCode, 502);
  assert.doesNotMatch(login.body, /SQLITE|private|internal.db|hidden/);
  const missing = await app.inject({ method: "GET", url: "/api/wx/status?w=open&session_id=missing" });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().session_missing, true);
});

it("相同 alias 不建映射、不合并或删除分库，重启后仍独立", async (t) => {
  const f = fixture(t, { listRemoteAccounts: async () => [{ ...account("third"), alias: "same" }] });
  for (const wxid of ["first", "second"]) {
    f.store.upsertAccountProfile({ ...account(wxid), alias: "same" });
    f.store.openAccountDb(wxid).setMetaEntries({ marker: wxid });
  }
  await f.store.setPasswordAsync("first", "", "first-pass");
  assert.equal(f.store.resolveAccountIdentity("third", "same", { linkOrMerge: true }), "third");
  const wrapped = createAliasedTransportDriver(f.driver, f.store);
  assert.equal((await wrapped.listRemoteAccounts!())[0]?.wxid, "third");
  assert.deepEqual(f.store.reconcileDuplicateAccountsByAlias(), []);
  const store = f.reopen();
  assert.equal(store.listUsers().length, 2);
  assert.equal(store.resolveCanonicalWxid("third"), "third");
  assert.equal(store.findCanonicalByAlias("same"), undefined);
  assert.ok(store.hasPassword("first"));
  for (const id of ["first", "second"]) assert.equal(store.findAccountDb(id)?.getMetaString("marker"), id);
  store.linkAccountAlias("remote", "first");
  assert.equal(store.resolveAccountIdentity("remote", "changed"), "first");
});

it("整组删除标记跨重启生效，在线、离线和残留分库都不复活", async (t) => {
  const f = fixture(t, { listRemoteAccounts: async () => [
    account("canonical"), account("remote"), account("other", 0), account("keep"),
  ] });
  f.store.upsertAccountProfile(account("canonical"));
  f.store.linkAccountAlias("remote", "canonical");
  f.store.linkAccountAlias("other", "canonical");
  f.store.openAccountDb("canonical").setMetaEntries({ account_wxid: "canonical" });
  f.manager().markAccountDeleted("canonical");
  f.store.deleteUser("canonical");
  f.store.clearAccountAliases("canonical");
  const store = f.reopen();
  const manager = f.manager();
  const observed = t.mock.fn();
  manager.setRemoteAccountsObserver(observed);
  await manager.syncAccountsWithDriver({ force: true });
  assert.deepEqual(store.listUsers().map((u) => u.wxid), ["keep"]);
  assert.deepEqual(observed.mock.calls[0].arguments[0].map((u: RemoteAccountDescriptor) => u.wxid), ["keep"]);
});

it("即时登录必须由本次有效原始列表确认，失败或过期不能复用旧在线记录", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let mode = "ok";
  const f = fixture(t, {
    startQrLogin: async () => ({ state: "already_online", sessionId: "s", qrData: "", expiresAt: 0 }),
    listRemoteAccounts: async () => {
      if (mode === "failed") throw new Error("offline");
      if (mode === "expired") now += 31000;
      if (mode === "other") return [account("other")];
      return [account("target")];
    },
    pollQrLogin: async () => ({ state: "confirmed" }),
  });
  f.store.upsertAccountProfile(account("target"));
  const manager = f.manager();
  await manager.logout("target");
  await manager.syncAccountsWithDriver({ force: true });
  for (mode of ["failed", "expired", "other"]) {
    const started = await manager.startQrLogin("target");
    assert.equal(started.state, "confirming");
    assert.equal((await manager.pollQrLogin(started.sessionId)).state, "confirming");
    assert.equal(f.store.getKV("manual_logout:target"), "1");
    assert.equal(f.store.getUser("target")?.status, 0);
    assert.equal(f.store.getUser("other"), undefined);
  }
  mode = "ok";
  assert.equal((await manager.startQrLogin("target")).state, "already_online");
  assert.equal(f.store.getUser("target")?.status, 1);
  assert.equal(f.store.getKV("manual_logout:target"), "");
});

it("列表失败保持原状态，可信空列表才将账号标离线", async (t) => {
  let failure = true;
  const f = fixture(t, { listRemoteAccounts: async () => {
    if (failure) throw new Error("timeout");
    return [];
  } });
  f.store.upsertAccountProfile(account("user"));
  const manager = f.manager();
  assert.equal(await manager.syncAccountsWithDriver({ force: true }), undefined);
  assert.equal(f.store.getUser("user")?.status, 1);
  failure = false;
  assert.deepEqual(await manager.syncAccountsWithDriver({ force: true }), []);
  assert.equal(f.store.getUser("user")?.status, 0);
});

for (const online of [true, false]) {
  it(`poll 目标不符时不解锁也不落盘，返回在线状态 ${online}`, async (t) => {
    const f = fixture(t, { pollQrLogin: async () => ({
      state: "confirmed", account: { ...account("other"), alias: "same" }, accountOnline: online,
    }) });
    f.store.upsertAccountProfile({ ...account("target"), alias: "same" });
    const manager = f.manager();
    await manager.logout("target");
    const session = await manager.startQrLogin("target");
    const result = await manager.pollQrLogin(session.sessionId);
    assert.equal(result.state, "error");
    assert.equal(result.account, undefined);
    assert.equal(f.store.getKV("manual_logout:target"), "1");
    assert.equal(f.store.getUser("other"), undefined);
  });
}

for (const action of ["logout", "delete"]) {
  it(`${action} 前的列表、连接探测、登录发起和轮询结果不能覆盖新状态`, async (t) => {
    const gate = Promise.withResolvers<void>();
    const f = fixture(t, {
      listRemoteAccounts: async () => { await gate.promise; return [account("user"), account("late")]; },
      getAccountConnection: async () => { await gate.promise; return { state: "online" }; },
      pollQrLogin: async () => {
        await gate.promise;
        return { state: "confirmed", account: account("user"), accountOnline: true };
      },
    });
    f.store.upsertAccountProfile(account("user"));
    const manager = f.manager();
    const { sessionId } = await manager.startQrLogin("user");
    const poll = manager.pollQrLogin(sessionId);
    const sync = manager.syncAccountsWithDriver({ force: true });
    const connection = manager.refreshAccountConnection("user");
    const start = manager.startQrLogin();
    if (action === "logout") await manager.logout("user");
    else {
      manager.markAccountDeleted("user");
      f.store.deleteUser("user");
    }
    gate.resolve();
    await Promise.all([assert.rejects(start, LoginSessionMissingError), assert.rejects(poll, LoginSessionMissingError)]);
    assert.equal(await sync, undefined);
    assert.equal((await connection).state, "offline");
    assert.equal(f.store.getUser("user")?.status, action === "logout" ? 0 : undefined);
    assert.equal(f.store.getUser("late"), undefined);
  });
}

it("无直接扫码证据的 confirmed 不得清除删除标志，旧二维码不能跨重启复用", async (t) => {
  let id = 0;
  let live = true;
  const f = fixture(t, {
    hasQrSession: () => live,
    startQrLogin: async () => ({
      state: "qr_ready", sessionId: String(++id), qrData: "QR", expiresAt: Date.now() + 120000,
    }),
    pollQrLogin: async () => ({ state: "confirmed", account: account("gone"), accountOnline: true }),
  });
  const manager = f.manager();
  manager.markAccountDeleted("gone");
  const first = await manager.startQrLogin();
  assert.equal((await manager.startQrLogin(undefined, undefined, { force: true })).sessionId, first.sessionId);
  live = false;
  const second = await manager.startQrLogin();
  assert.notEqual(first.sessionId, second.sessionId);
  await assert.rejects(manager.pollQrLogin(first.sessionId), LoginSessionMissingError);
  assert.equal((await manager.pollQrLogin(second.sessionId)).state, "error");
  assert.equal(f.store.getKV("deleted_account:gone"), "1");
  assert.equal(f.store.getUser("gone"), undefined);
});

it("离线重登请求 fresh，二维码剩余时间不滑动，过期及超时终态不可复活", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let id = 0;
  let polls = 0;
  const f = fixture(t, {
    hasQrSession: () => true,
    startQrLogin: async (_hint, _name, opts) => {
      assert.equal(opts?.forceFreshQr, true);
      return { state: "qr_ready", sessionId: String(++id), qrData: "QR", expiresAt: now + 12000 };
    },
    pollQrLogin: async () => ({
      state: ++polls === 1 ? "qr_ready" : "timeout", expiresAt: now + 12000,
    }),
  });
  f.store.upsertAccountProfile(account("offline", 0));
  const manager = f.manager();
  const first = await manager.startQrLogin("offline");
  now += 6000;
  await manager.pollQrLogin(first.sessionId);
  now += 6000;
  for (let i = 0; i < 2; i++) assert.equal((await manager.pollQrLogin(first.sessionId)).state, "expired");
  const second = await manager.startQrLogin("offline");
  for (let i = 0; i < 2; i++) assert.equal((await manager.pollQrLogin(second.sessionId)).state, "timeout");
  assert.equal(polls, 2);
});

it("切换目标不能借用在途 poll，确认中重开复用同一会话，强刷后迟到结果不落库", async (t) => {
  let id = 0;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const gate = Promise.withResolvers<void>();
  const f = fixture(t, {
    hasQrSession: () => true,
    startQrLogin: async () => ({
      state: "confirming", sessionId: String(++id), qrData: "", expiresAt: now + 120000,
    }),
    pollQrLogin: async () => {
      await gate.promise;
      return { state: "confirmed", account: account("a"), accountOnline: true };
    },
  });
  const manager = f.manager();
  const a = await manager.startQrLogin("a");
  const pending = manager.pollQrLogin(a.sessionId, "a");
  await assert.rejects(manager.pollQrLogin(a.sessionId, "b"), LoginSessionMissingError);
  assert.equal((await manager.startQrLogin("a")).sessionId, a.sessionId);
  now += 31000;
  assert.notEqual((await manager.startQrLogin("a", undefined, { force: true })).sessionId, a.sessionId);
  gate.resolve();
  await assert.rejects(pending, LoginSessionMissingError);
  assert.equal(f.store.getUser("a"), undefined);
});

it("匿名扫码转成 17 定向重登后，新接入请求不复用该账号的定向二维码", async (t) => {
  let id = 0;
  const f = fixture(t, {
    hasQrSession: () => true,
    startQrLogin: async () => ({
      state: "qr_ready", sessionId: String(++id), qrData: "generic", expiresAt: Date.now() + 120000,
    }),
    pollQrLogin: async () => ({
      state: "qr_ready", qrData: "personal", account: account("only-a", 0), accountOnline: false,
    }),
  });
  const manager = f.manager();
  const a = await manager.startQrLogin();
  assert.equal((await manager.pollQrLogin(a.sessionId)).qrData, "personal");
  const b = await manager.startQrLogin();
  assert.notEqual(b.sessionId, a.sessionId);
  assert.equal(b.qrData, "generic");
});
