import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "amicite-del-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(rootDir: string): AppConfig {
  const dataDir = path.join(rootDir, "data");
  const webDir = path.join(rootDir, "web");
  const localMediaDir = path.join(rootDir, "local-media");
  const mediaCacheDir = path.join(dataDir, "media_cache");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(localMediaDir, { recursive: true });
  fs.mkdirSync(mediaCacheDir, { recursive: true });
  return {
    addr: ":20365",
    host: "127.0.0.1",
    port: 20365,
    webDir,
    dataDir,
    version: "1.0.0",
    localMediaDir,
    mediaCacheDir,
    mediaCacheMaxMb: 64,
  };
}

async function seedAccount(store: SqliteStore, wxid: string, opts?: { alias?: string; password?: string }) {
  store.upsertAccountProfile({
    wxid,
    nickname: `Nick_${wxid}`,
    alias: opts?.alias ?? "",
    head: "",
    status: 0,
  });
  if (opts?.password) {
    await store.setPasswordAsync(wxid, "", opts.password);
  }
  const db = store.openAccountDb(wxid);
  db.upsertSessions([
    {
      wxid: "wxid_peer",
      nickname: "Peer",
      contact_type: 1,
      isgroup: false,
    },
  ]);
  db.upsertMessagesBatch(wxid, "wxid_peer", [
    {
      id: "m1",
      msg_type: 1,
      create_time: 1704038400,
      speak: wxid,
      speak_name: `Nick_${wxid}`,
      content: "hello",
    },
  ]);
  store.toggleStar(wxid, "wxid_peer", "m1");
  store.updateAccountBackupStats(wxid, 1704038400, 1024);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Account deletion (/api/wx/del)", () => {
  it("validates confirm_wxid (wxid or alias) and always verifies account password on POST", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir, { maxOpenAccounts: 2 });
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    const wxid = "wxid_hash_123456";
    await seedAccount(store, wxid, { alias: "AliceAlias", password: "1234" });

    try {
      // GET /api/pwd/valid with plaintext pwd in query must be rejected
      const getPwdRejected = await app.inject({
        method: "GET",
        url: `/api/pwd/valid?w=${encodeURIComponent(wxid)}&pwd=1234`,
      });
      assert.equal(getPwdRejected.statusCode, 405);

      // Unlock cookie via POST /api/pwd first to prove POST /api/wx/del still enforces password re-check
      const validRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { w: wxid, action: "valid", pwd: "1234" },
      });
      assert.equal(validRes.statusCode, 200);
      const setCookie = validRes.headers["set-cookie"];
      const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie ?? "";

      // 1. Mismatched confirm_wxid -> 400
      const badConfirm = await app.inject({
        method: "POST",
        url: "/api/wx/del",
        headers: { cookie: cookieHeader },
        payload: { w: wxid, scope: "all", confirm_wxid: "wrong_id", password: "1234" },
      });
      assert.equal(badConfirm.statusCode, 400);
      assert.ok(store.getUser(wxid));

      // 2. Missing password -> 400
      const missingPwd = await app.inject({
        method: "POST",
        url: "/api/wx/del",
        headers: { cookie: cookieHeader },
        payload: { w: wxid, scope: "all", confirm_wxid: "AliceAlias" },
      });
      assert.equal(missingPwd.statusCode, 400);
      assert.ok(store.getUser(wxid));

      // 3. Wrong password -> 403
      const wrongPwd = await app.inject({
        method: "POST",
        url: "/api/wx/del",
        headers: { cookie: cookieHeader },
        payload: { w: wxid, scope: "all", confirm_wxid: "AliceAlias", password: "9999" },
      });
      assert.equal(wrongPwd.statusCode, 403);
      assert.ok(store.getUser(wxid));

      // 4. Correct alias + correct password -> 200 and fully deleted
      const okDel = await app.inject({
        method: "POST",
        url: "/api/wx/del",
        headers: { cookie: cookieHeader },
        payload: { w: wxid, scope: "all", confirm_wxid: "AliceAlias", password: "1234" },
      });
      assert.equal(okDel.statusCode, 200);
      assert.equal(okDel.json().code, 1);
      assert.equal(store.getUser(wxid), undefined);
      assert.equal(store.hasPassword(wxid), false);
      assert.equal(fs.existsSync(store.getAccountDbPath(wxid)), false);
      assert.equal(store.listUsers().length, 0);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("scope=index deletes only the local index database while preserving account and password", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir, { maxOpenAccounts: 2 });
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    const wxid = "wxid_keep_account";
    await seedAccount(store, wxid, { password: "5678" });
    const dbPath = store.getAccountDbPath(wxid);
    assert.equal(fs.existsSync(dbPath), true);

    try {
      const unlocked = await app.inject({
        method: "POST", url: "/api/pwd",
        payload: { w: wxid, action: "valid", pwd: "5678" },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/wx/del",
        headers: { cookie: String(unlocked.headers["set-cookie"]).split(";")[0] },
        payload: { w: wxid, scope: "index", confirm_wxid: wxid, password: "5678" },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().code, 1);
      assert.equal(res.json().scope, "index");

      // Index DB & stars are removed
      assert.equal(fs.existsSync(dbPath), false);
      assert.equal(store.getStarredSet(wxid, "wxid_peer").size, 0);

      // Account and password are preserved
      assert.ok(store.getUser(wxid));
      assert.equal(store.hasPassword(wxid), true);

      const listRes = await app.inject({ method: "GET", url: "/api/wx/list" });
      const listBody = listRes.json();
      assert.equal(listBody.users.length, 1);
      assert.equal(listBody.users[0].wxid, wxid);
      assert.equal(listBody.users[0].have_chat, false);
      assert.equal(listBody.users[0].last_time, 0);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("removes account completely on scope=all and stays deleted across /api/wx/list", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir, { maxOpenAccounts: 2 });
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    const wxid = "wxid_local_delete";
    await seedAccount(store, wxid, { alias: "local_alias" });
    const dbPath = store.getAccountDbPath(wxid);

    try {
      const delRes = await app.inject({
        method: "POST",
        url: "/api/wx/del",
        payload: { w: wxid, scope: "all", confirm_wxid: "local_alias" },
      });
      assert.equal(delRes.statusCode, 200);
      assert.equal(delRes.json().code, 1);
      assert.equal(store.getUser(wxid), undefined);
      assert.equal(fs.existsSync(dbPath), false);

      const listRes = await app.inject({ method: "GET", url: "/api/wx/list" });
      assert.equal(listRes.json().users.length, 0);
    } finally {
      await app.close();
      store.close();
    }
  });
});
