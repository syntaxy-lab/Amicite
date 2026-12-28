import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it, type TestContext } from "node:test";
import { buildServer } from "../src/api/server.js";
import { createAppRoutes } from "../src/api/handlers/appRoutes.js";
import type { RouteContext } from "../src/api/handlers/shared.js";
import { importAccountArchiveFile } from "../src/backup/archivePackage.js";
import { importBudget, ImportSpaceError, limitUpload, tryReserveImport } from "../src/backup/importLimits.js";
import { BackupService } from "../src/backup/service.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { maintainBackupIndexes } from "../src/sync/backupSyncRunner.js";
import { BATCH_CHUNK_SIZE } from "../src/xb-parser/xbTypes.js";

function setup(t: TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-perf-"));
  const cfg = { dataDir, version: "1", mediaCacheDir: path.join(dataDir, "media") } as AppConfig;
  const store = SqliteStore.open(dataDir, { maxOpenAccounts: 1 });
  t.after(() => {
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  store.upsertAccountProfile({ wxid: "a", nickname: "A", status: 0 });
  const db = store.openAccountDb("a");
  return { store, cfg, db };
}

it("validates the staged replacement, protects leased data and retains a readable previous generation", async t => {
  const { cfg, store, db } = setup(t);
  const upload = path.join(cfg.dataDir, "upload");
  const target = db.filePath;
  db.setMetaString("generation", "old");
  fs.writeFileSync(upload, "SQLite format 3\0broken");
  await assert.rejects(importAccountArchiveFile(cfg, store, upload));
  assert.equal(db.getMetaString("generation"), "old");
  db.db.exec(`VACUUM INTO '${upload}.valid'`);
  const source = new DatabaseSync(upload + ".valid");
  source.exec("UPDATE account_meta SET v='new' WHERE k='generation'");
  source.close();
  const lease = store.leaseAccountDb("a", db);
  await assert.rejects(importAccountArchiveFile(cfg, store, upload + ".valid"), /使用中/);
  lease.release();
  assert.equal(fs.existsSync(target + ".bak"), false);
  await importAccountArchiveFile(cfg, store, upload + ".valid");
  assert.equal(store.openAccountDb("a").getMetaString("generation"), "new");
  const old = new DatabaseSync(target + ".bak", { readOnly: true });
  assert.equal(old.prepare("SELECT v FROM account_meta WHERE k='generation'").get()?.v, "old");
  old.close();
  assert.ok(!fs.readdirSync(path.dirname(target)).some(f => f.startsWith(".amicite-stage")));
});

it("LRU skips nested leases and trims excess handles after idempotent release", t => {
  const { db, store } = setup(t);
  const a = store.leaseAccountDb("a", db);
  const b = store.leaseAccountDb("a", db);
  const other = store.openAccountDb("b");
  const c = store.leaseAccountDb("b", other);
  a.release();
  a.release();
  assert.throws(() => store.deleteBackup("a"), /使用中/);
  assert.ok(db.db.isOpen);
  b.release();
  assert.ok(!db.db.isOpen && other.db.isOpen);
  c.release();
});

it("busy SQLite result rows stop migration and maintenance retries only unfinished work", async t => {
  const { db, store, cfg } = setup(t);
  db.db.exec("PRAGMA busy_timeout=1");
  const reader = new DatabaseSync(db.filePath);
  reader.exec("BEGIN; SELECT * FROM account_meta");
  db.setMetaString("pending", "1");
  try {
    assert.equal(db.checkpointWal("TRUNCATE"), false);
    await assert.rejects(store.migrateAccountStorageAsync("a", path.join(cfg.dataDir, "next")), /WAL/);
    await maintainBackupIndexes(db, "a", 100000);
    assert.equal(db.getMetaNumber("last_wal_truncate"), 0);
  } finally {
    reader.close();
  }
  await maintainBackupIndexes(db, "a", 100001);
  await maintainBackupIndexes(db, "a", 100002);
  assert.equal(db.getMetaNumber("last_fts_optimize"), 100000);
  assert.equal(db.getMetaNumber("last_wal_truncate"), 100001);
});

it("bounds import space, chunked uploads and concurrent background work", async () => {
  await assert.rejects(importBudget(os.tmpdir(), Number.MAX_SAFE_INTEGER), ImportSpaceError);
  await assert.rejects(pipeline(Readable.from(["xx", "yy"]), limitUpload(3),
    new Writable({ write(_chunk, _encoding, done) { done(); } })), ImportSpaceError);
  const first = tryReserveImport()!;
  first.handOff();
  first[Symbol.dispose]();
  assert.equal(tryReserveImport(), undefined);
  first.release();
  using second = tryReserveImport();
  first.release();
  assert.ok(second);
  assert.equal(tryReserveImport(), undefined);
});

it("keeps the upload slot until async replacement finishes, then accepts the next request", async t => {
  const { cfg, store, db } = setup(t);
  cfg.webDir = path.join(cfg.dataDir, "web");
  fs.mkdirSync(cfg.webDir);
  const file = path.join(cfg.dataDir, "snapshot");
  db.db.exec(`VACUUM INTO '${file}'`);
  const server = await buildServer(cfg, store, { enableAccessLog: false });
  const gate = Promise.withResolvers<void>();
  const replace = store.replaceAccountDb.bind(store);
  t.mock.method(store, "replaceAccountDb", async (...args: Parameters<typeof replace>) => {
    await gate.promise;
    return replace(...args);
  });
  const upload = (payload: Buffer) => server.inject({
    method: "POST", url: "/api/backup/import_package?async=1",
    headers: { "content-type": "application/octet-stream" }, payload,
  });
  try {
    assert.equal((await upload(Buffer.from("invalid"))).statusCode, 400);
    const accepted = await upload(fs.readFileSync(file));
    assert.equal(accepted.statusCode, 200);
    const job = accepted.json().job_id;
    assert.ok(job);
    assert.equal((await upload(Buffer.from("busy"))).statusCode, 429);
    assert.equal((await server.inject({
      method: "POST", url: "/api/backup/wxbackup/import", payload: { path: cfg.dataDir },
    })).statusCode, 429);
    gate.resolve();
    for (let i = 0; i < 200; i++) {
      const poll = await server.inject({ url: "/api/backup/import_job?id=" + job });
      if (poll.json().job.status === "completed") {
        assert.equal((await upload(Buffer.from("invalid"))).statusCode, 400);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("async import did not finish and release its slot");
  } finally {
    gate.resolve();
    await server.close();
  }
});

it("analytics, search and exports yield while preserving counts and the stream lease", async t => {
  const { db, store, cfg } = setup(t);
  assert.ok(BATCH_CHUNK_SIZE <= 500);
  db.upsertSessions([{ wxid: "bob", nickname: "Bob", contact_type: 1, isgroup: false }]);
  db.upsertMessagesBatch("a", "bob", Array.from({ length: 601 }, (_, i) => ({
    id: "id" + i, create_time: 1780000000 + Math.floor(i / 300), msg_type: 1, speak: "a", speak_name: "A", content: "测试消息",
  })));
  const reverse = [...db.iterateExportSessionMessages("bob", { order: "desc", keyword: "测试消息" })];
  assert.deepEqual(reverse.map(m => m.id), Array.from({ length: 601 }, (_, i) => "id" + (600 - i)));
  const service = new BackupService(cfg, store);
  let ran = false;
  setImmediate(() => { ran = true; });
  const [result, stats, exported] = await Promise.all([
    service.searchGlobal("a", { q: "测试消息" }), service.getAnalytics("a"),
    service.generateExportStream({ wxid: "a", format: "json" }),
  ]);
  assert.ok(ran);
  assert.equal(result.total, 601);
  assert.equal(stats.message_count, 601);
  assert.equal(exported.message_count, 601);
  store.openAccountDb("b");
  assert.throws(() => store.closeAccountDbHandle("a"), /使用中/);
  const closed = once(exported.stream, "close");
  let text = "";
  for await (const chunk of exported.stream) text += chunk;
  await closed;
  assert.deepEqual(JSON.parse(text).sessions[0].messages.map((m: {id: string}) => m.id),
    Array.from({ length: 601 }, (_, i) => "id" + i));
  assert.doesNotThrow(() => store.closeAccountDbHandle("a"));
});

it("SSE rejects before hijack and releases capacity on disconnect", async t => {
  const { cfg, store } = setup(t);
  const clients = new Set<{close(): void}>();
  for (let i = 0; i < 64; i++) clients.add({ close() {} });
  const ctx = { cfg, store, eventBus: { subscribe: () => () => {} }, sessionManager: { isDriverConfigured: () => false } };
  const handler = createAppRoutes(ctx as unknown as RouteContext, clients)["/api/events/stream"]!;
  let status = 0;
  let hijacked = false;
  const raw = Object.assign(new EventEmitter(), { writeHead() {}, write() {}, end() {} });
  const reply = { raw, hijack() { hijacked = true; }, code(n: number) { status = n; return this; }, header() { return this; }, send() {} };
  const invoke = () => handler({ headers: {} } as never, reply as never);
  await invoke();
  assert.equal(status, 429);
  assert.equal(hijacked, false);
  clients.delete([...clients][0]!);
  await invoke();
  assert.equal(hijacked, true);
  raw.emit("close");
  assert.equal(clients.size, 63);
});

const root = path.resolve(import.meta.dirname, "../..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const etc = "deploy/allinone/rootfs/etc";
it("port preflight reports TCP and UDP conflicts with exact port numbers", () => {
  const script = read(etc + "/cont-init.d/01-port-check").split("<<'JS'\n")[1]!.split("\nJS")[0];
  function fakeSocket() {
    const emitter = new EventEmitter();
    const conflict = () => emitter.emit("error", { code: "EADDRINUSE" });
    return Object.assign(emitter, { listen: conflict, bind: conflict });
  }
  const state = { exitCode: 0 };
  const errors: string[] = [];
  runInNewContext(script, {
    require: () => ({ createServer: fakeSocket, createSocket: fakeSocket }),
    console: { error: (msg: string) => errors.push(msg) },
    process: state,
  });
  assert.equal(state.exitCode, 1);
  for (const port of [20365, 8015, 8011, 9014]) assert.match(errors.join("\n"), new RegExp("TCP 端口 " + port));
  for (const port of [8011, 24011]) assert.match(errors.join("\n"), new RegExp("UDP 端口 " + port));
});

it("s6 logs and backs off repeated failures while clean stops are immediate", t => {
  const { cfg } = setup(t);
  for (const service of ["app", "protocol", "protocol-restart-helper"]) {
    assert.ok(read(etc + "/s6-overlay/s6-rc.d/" + service + "/finish").includes("amicite-finish " + service));
  }
  const script = read("deploy/allinone/rootfs/usr/local/bin/amicite-finish").replace("/run/", cfg.dataDir + "/");
  for (const [exit, delay] of [[1,1], [1,2], [1,4], [1,4], [0,0], [1,1]]) {
    const run = spawnSync("sh", ["-c", "sleep() { :; }\n" + script, "finish", "app", String(exit), "0"], { encoding: "utf8" });
    assert.equal(run.status, 0);
    assert.ok(run.stderr.includes(`exit=${exit} signal=0 backoff=${delay}s`));
  }
});

it("FPK tracks the release version and all compose services rotate logs", () => {
  const fpk = "deploy/fnos/fpk/app/docker/docker-compose.yaml";
  const version = JSON.parse(read("app/package.json")).version;
  assert.equal(read(fpk).split("amicite-allinone:" + version).length, 3);
  assert.match(read(fpk), /platform: linux\/amd64/);
  for (const file of [fpk, "docker-compose.yml", "docker-compose.allinone.yml", "deploy/local/docker-compose.yml",
    "deploy/fnos/docker-compose.yml", "deploy/fnos/docker-compose.allinone.yml"]) {
    const contents = read(file);
    const services = contents.split("container_name:").length;
    assert.equal(contents.split('max-size: "10m"').length, services);
    assert.equal(contents.split('max-file: "3"').length, services);
  }
  assert.match(read("app/protocol-logrotate.conf"), /size 10M\s+rotate 3[\s\S]*copytruncate/);
});
