import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDisallowedStoragePathAsync } from "../src/api/handlers/shared.js";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "amicite-audit-test-"): string {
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
    version: "1.1.27",
    localMediaDir,
    mediaCacheDir,
    mediaCacheMaxMb: 64,
    allowedStorageRoots: [dataDir, localMediaDir],
  };
}

async function seedAccount(
  store: SqliteStore,
  wxid: string,
  opts?: { alias?: string; password?: string }
) {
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
      content: "hello architecture audit",
    },
  ]);
  store.updateAccountBackupStats(wxid, 1704038400, 4096);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Security & Architecture Audit Regression Suite", () => {
  it("P0-01/P0-02/P0-04: enforces ALL-locked-account admin auth, redacts locked DTO metadata, and rejects unauthenticated package uploads pre-stream", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir, { maxOpenAccounts: 4 });
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    await seedAccount(store, "wxid_a", { alias: "secret_alias_a", password: "PasswordA1" });
    await seedAccount(store, "wxid_b", { alias: "secret_alias_b", password: "PasswordB2" });

    try {
      // Locked accounts redact alias & sizes in bootstrap
      const bootRes = await app.inject({ method: "GET", url: "/api/app/bootstrap" });
      assert.equal(bootRes.statusCode, 200);
      const bootUsers = bootRes.json().users as Array<{
        wxid: string;
        alias?: string;
        last_size: number;
        have_pwd: boolean;
        locked: boolean;
      }>;
      assert.equal(bootUsers.length, 2);
      for (const u of bootUsers) {
        assert.equal(u.have_pwd, true);
        assert.equal(u.locked, true);
        assert.equal(u.alias, undefined);
        assert.equal(u.last_size, 0);
      }

      // Unlocking only ONE of two locked accounts MUST NOT grant global admin access (P0-02)
      const unlockARes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { w: "wxid_a", action: "valid", pwd: "PasswordA1" },
      });
      assert.equal(unlockARes.statusCode, 200);
      const rawCookieA = unlockARes.headers["set-cookie"];
      const cookieA = (Array.isArray(rawCookieA) ? rawCookieA[0] : rawCookieA ?? "").split(";")[0]!;

      const logsWithSingleUnlock = await app.inject({
        method: "GET",
        url: "/api/app/logs",
        headers: { cookie: cookieA },
      });
      assert.equal(logsWithSingleUnlock.statusCode, 401);

      const uploadRejectedPreStream = await app.inject({
        method: "POST",
        url: "/api/backup/import_package",
        headers: {
          cookie: cookieA,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("not-allowed-before-auth"),
      });
      assert.equal(uploadRejectedPreStream.statusCode, 401);

      // Unlocking the second locked account on the same session grants admin access
      const unlockBRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        headers: { cookie: cookieA },
        payload: { w: "wxid_b", action: "valid", pwd: "PasswordB2" },
      });
      assert.equal(unlockBRes.statusCode, 200);
      const rawCookieAB = unlockBRes.headers["set-cookie"];
      const cookieAB = (Array.isArray(rawCookieAB) ? rawCookieAB[0] : rawCookieAB ?? "").split(";")[0]!;

      const logsUnlocked = await app.inject({
        method: "GET",
        url: "/api/app/logs",
        headers: { cookie: cookieAB },
      });
      assert.equal(logsUnlocked.statusCode, 200);
      assert.equal(logsUnlocked.json().code, 1);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("P0-02: enforces positive storage root whitelist and blocks symlink traversal via realpath", async () => {
    const root = makeTempDir();
    const outsideDir = makeTempDir("amicite-outside-");
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir, { maxOpenAccounts: 2 });
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    const escapeLink = path.join(cfg.dataDir, "symlink-escape");
    fs.symlinkSync(outsideDir, escapeLink);

    try {
      const allowedSubdir = path.join(cfg.dataDir, "custom_sub");
      assert.equal(
        await isDisallowedStoragePathAsync(allowedSubdir, cfg, { metaDbPath: store.metaDbPath }),
        false
      );
      assert.equal(
        await isDisallowedStoragePathAsync(outsideDir, cfg, { metaDbPath: store.metaDbPath }),
        true
      );
      assert.equal(
        await isDisallowedStoragePathAsync(escapeLink, cfg, { metaDbPath: store.metaDbPath }),
        true
      );

      const scanEscapeRes = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/scan",
        payload: { path: escapeLink },
      });
      assert.equal(scanEscapeRes.statusCode, 403);
      assert.match(String(scanEscapeRes.headers["content-type"]), /application\/problem\+json/);
      assert.equal(scanEscapeRes.json().error_code, "FORBIDDEN_SYSTEM_PATH");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("P1-02/P1-04/P1-05/P2-02: supports streaming export tickets, DELETE + RFC 9457 Problem Details, two-way star sync, and 6..64 password bounds", async () => {
    const root = makeTempDir();
    const cfg = makeConfig(root);
    const store = SqliteStore.open(cfg.dataDir, { maxOpenAccounts: 2 });
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    const wxid = "wxid_open_audit";
    await seedAccount(store, wxid);

    try {
      // P1-05: Two-way star sync across meta.db and AccountDb
      const starOn = store.toggleStar(wxid, "wxid_peer", "m1");
      assert.equal(starOn, true);
      assert.equal(store.getStarredSet(wxid, "wxid_peer").has("m1"), true);

      store.removeStar(wxid, "wxid_peer", "m1");
      assert.equal(store.getStarredSet(wxid, "wxid_peer").size, 0);
      const chatAfterUnstar = await app.inject({
        method: "GET",
        url: `/api/msg/sess_chat?w=${encodeURIComponent(wxid)}&sess=wxid_peer`,
      });
      assert.equal(chatAfterUnstar.statusCode, 200);
      assert.equal(Boolean(chatAfterUnstar.json().chats[0]?.starred), false);

      // P1-02: One-time streaming export ticket & migration package preflight
      const ticketRes = await app.inject({
        method: "POST",
        url: "/api/msg/export",
        payload: { w: wxid, format: "json", create_ticket: true },
      });
      assert.equal(ticketRes.statusCode, 200);
      const ticketJson = ticketRes.json() as {
        code: number;
        ticket: string;
        download_url: string;
      };
      assert.equal(ticketJson.code, 1);
      assert.ok(ticketJson.ticket.startsWith("exp_"));
      assert.ok(ticketJson.download_url.includes(ticketJson.ticket));

      const streamRes = await app.inject({
        method: "GET",
        url: ticketJson.download_url,
      });
      assert.equal(streamRes.statusCode, 200);
      assert.match(streamRes.body, /hello architecture audit/);

      // Replaying consumed one-time ticket returns 404 RFC 9457 Problem Details
      const replayRes = await app.inject({
        method: "GET",
        url: ticketJson.download_url,
      });
      assert.equal(replayRes.statusCode, 404);
      assert.match(String(replayRes.headers["content-type"]), /application\/problem\+json/);

      const preflightRes = await app.inject({
        method: "GET",
        url: `/api/backup/export_package?w=${encodeURIComponent(wxid)}&check=1`,
      });
      assert.equal(preflightRes.statusCode, 200);
      assert.equal(preflightRes.json().ready, true);

      // P1-04: DELETE verb & RFC 9457 validation error
      const badDeleteRes = await app.inject({
        method: "DELETE",
        url: "/api/msg/delete",
        payload: { w: wxid, sess: "" },
      });
      assert.equal(badDeleteRes.statusCode, 400);
      assert.match(String(badDeleteRes.headers["content-type"]), /application\/problem\+json/);
      assert.equal(badDeleteRes.json().status, 400);
      assert.equal(badDeleteRes.json().error_code, "BAD_PARAMS");

      const okDeleteMsg = await app.inject({
        method: "DELETE",
        url: "/api/msg/delete",
        payload: { w: wxid, sess: "wxid_peer", id: "m1" },
      });
      assert.equal(okDeleteMsg.statusCode, 200);
      assert.equal(okDeleteMsg.json().code, 1);

      const okClearLogs = await app.inject({
        method: "DELETE",
        url: "/api/app/logs",
      });
      assert.equal(okClearLogs.statusCode, 200);
      assert.equal(okClearLogs.json().code, 1);

      // P2-02: Password length bounds 6..64 on set
      const shortPwdRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { w: wxid, action: "set", pwd1: "", pwd2: "12345" },
      });
      assert.equal(shortPwdRes.statusCode, 400);

      const longPwdRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { w: wxid, action: "set", pwd1: "", pwd2: "a".repeat(65) },
      });
      assert.equal(longPwdRes.statusCode, 400);

      const validSetPwdRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { w: wxid, action: "set", pwd1: "", pwd2: "SecurePass123!" },
      });
      assert.equal(validSetPwdRes.statusCode, 200);
      assert.equal(validSetPwdRes.json().isok, true);
    } finally {
      await app.close();
      store.close();
    }
  });
});
