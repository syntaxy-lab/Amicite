import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import type { RemoteAccountDescriptor, WeChatTransportDriver } from "../src/transport/types.js";
import {
  sanitizeInheritedContainerEnv,
  sanitizeInheritedContainerLabels,
  sanitizeInheritedHostConfig,
} from "../src/update/selfUpdate.js";

function makeTestConfig(params: {
  dataDir: string;
  webDir: string;
  localMediaDir: string;
  mediaCacheDir: string;
  hostRoots?: string[];
}): AppConfig {
  return {
    addr: ":0",
    host: "localhost",
    port: 0,
    version: "1.1.12",
    dataDir: params.dataDir,
    webDir: params.webDir,
    dbPath: path.join(params.dataDir, "amicite_meta.db"),
    localMediaDir: params.localMediaDir,
    mediaCacheDir: params.mediaCacheDir,
    mediaCacheMaxMb: 64,
    hostRoots: params.hostRoots ?? [],
    protocolUrl: "",
    bridgeUrl: "",
    bridgeToken: "",
    deviceName: "TestNAS",
    localDeviceName: "TestNAS",
  };
}

test("self-update container sanitizers strip frozen AMICITE_* env, OCI image labels, and legacy :ro share mount", () => {
  const cleanedEnv = sanitizeInheritedContainerEnv([
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/bin:/bin",
    "NODE_ENV=production",
    "WX_ADDR=:20385",
    "WX_DEVICE_NAME=TestNAS",
    "WX_HOST_ROOTS=/tmp/amicite-test",
    "AMICITE_IMAGE=registry.local/admin/amicite-app:latest",
    "AMICITE_VERSION=1.1.9",
    "AMICITE_VCS_REF=deadbeef",
    "AMICITE_BUILD_DATE=2026-12-10T01:00:00Z",
    "AMICITE_IMAGE_SOURCE=amicite-repo",
    "AMICITE_UPDATE_ACTIVE=1",
    "AMICITE_UPDATE_DIGEST=sha256:old",
  ]);

  assert.deepEqual(cleanedEnv, [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/bin:/bin",
    "NODE_ENV=production",
    "WX_ADDR=:20385",
    "WX_DEVICE_NAME=TestNAS",
    "WX_HOST_ROOTS=/tmp/amicite-test",
    "AMICITE_IMAGE=registry.local/admin/amicite-app:latest",
  ]);

  const cleanedLabels = sanitizeInheritedContainerLabels({
    "com.centurylinklabs.watchtower.enable": "true",
    "com.docker.compose.service": "app",
    "org.opencontainers.image.version": "1.1.9",
    "org.opencontainers.image.revision": "deadbeef",
    "org.opencontainers.image.created": "2026-12-10T01:00:00Z",
  });
  assert.deepEqual(cleanedLabels, {
    "com.centurylinklabs.watchtower.enable": "true",
    "com.docker.compose.service": "app",
  });

  const cleanedHostCfg = sanitizeInheritedHostConfig({
    NetworkMode: "host",
    Binds: [
      "/tmp/amicite-test/data:/data",
      "/tmp/amicite-test/protocol-data/shares:/protocol-shares:ro",
      "/tmp/amicite-test:/tmp/amicite-test",
    ],
  });
  assert.deepEqual(cleanedHostCfg.Binds, [
    "/tmp/amicite-test/data:/data",
    "/tmp/amicite-test/protocol-data/shares:/protocol-shares",
    "/tmp/amicite-test:/tmp/amicite-test",
  ]);
});

test("storage cleanup preserves unverified migration files and only removes app-owned staging", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-cache-relief-"));
  const dataDir = path.join(root, "data");
  const webDir = path.join(root, "web");
  const mediaCacheDir = path.join(dataDir, "media_cache");
  const hostRoot = path.join(root, "host_root");
  const realSharesDir = path.join(hostRoot, "Amicite", "protocol-data", "shares");
  const symlinkMountDir = path.join(root, "protocol-shares-link");

  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>ok</title>");
  fs.mkdirSync(mediaCacheDir, { recursive: true });
  fs.mkdirSync(realSharesDir, { recursive: true });
  fs.symlinkSync(realSharesDir, symlinkMountDir);

  const accountDir = path.join(realSharesDir, "data", "WeChatFiles", "test_alias_01");
  const archivedSub = path.join(accountDir, "MigrationFiles", "sub_archived", "media");
  const abortedSub = path.join(accountDir, "MigrationFiles", "sub_aborted_27pct");
  const abortedMedia = path.join(abortedSub, "media");
  const backupFilesMedia = path.join(accountDir, "BackupFiles", "sub_bkp", "media");
  const siblingProtocolCache = path.join(hostRoot, "Amicite", "protocol-data", "cache");
  const updateStaging = path.join(dataDir, "app_update.staging");

  for (const dir of [
    archivedSub,
    abortedMedia,
    backupFilesMedia,
    siblingProtocolCache,
    updateStaging,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const xbPath = path.join(accountDir, "test_alias_01.xb");
  const xb = new DatabaseSync(xbPath);
  xb.exec("CREATE TABLE wx_chat (id INTEGER PRIMARY KEY, content TEXT);");
  // An empty `.xb` must not be treated as proof that all migration media was imported.
  xb.close();

  const keptPhoto = path.join(archivedSub, "kept_photo.jpg");
  const keptThumb = path.join(archivedSub, "kept_thumb.jpg");
  const keptAvatar = path.join(archivedSub, "kept_avatar.jpg");
  const keptGroupMemberHead = path.join(archivedSub, "kept_member_head.jpg");
  const keptInAborted = path.join(abortedMedia, "referenced_in_aborted.jpg");
  const keptBackupFile = path.join(backupFilesMedia, "backup_doc.pdf");

  fs.writeFileSync(keptPhoto, Buffer.alloc(2048, 1));
  fs.writeFileSync(keptThumb, Buffer.alloc(1024, 2));
  fs.writeFileSync(keptAvatar, Buffer.alloc(512, 3));
  fs.writeFileSync(keptGroupMemberHead, Buffer.alloc(512, 4));
  fs.writeFileSync(keptInAborted, Buffer.alloc(4096, 5));
  fs.writeFileSync(keptBackupFile, Buffer.alloc(3072, 6));

  const encText = path.join(abortedSub, "BAK_0_TEXT");
  const encMedia = path.join(abortedSub, "BAK_0_MEDIA");
  const backupDb = path.join(abortedSub, "Backup.db");
  const backupDbWal = path.join(abortedSub, "Backup.db-wal");
  const orphanVideo = path.join(abortedMedia, "orphan_unreferenced_27pct.mp4");
  const stagingLayer = path.join(updateStaging, "layer_1.tar.gz");
  const mediaTmp = path.join(mediaCacheDir, "partial.mp4.tmp.999");
  const protoTransient = path.join(siblingProtocolCache, "chunk.bin");

  fs.writeFileSync(encText, Buffer.alloc(8192, 7));
  fs.writeFileSync(encMedia, Buffer.alloc(16384, 8));
  fs.writeFileSync(backupDb, Buffer.alloc(4096, 9));
  fs.writeFileSync(backupDbWal, Buffer.alloc(2048, 10));
  fs.writeFileSync(orphanVideo, Buffer.alloc(12288, 11));
  fs.writeFileSync(stagingLayer, Buffer.alloc(1536, 12));
  fs.writeFileSync(protoTransient, Buffer.alloc(1024, 14));

  const store = new SqliteStore(dataDir);
  store.upsertAccountProfile({
    wxid: "wxid_test_canonical_001",
    nickname: "Test User",
    alias: "test_alias_01",
    head: "/WeChatFiles/test_alias_01/MigrationFiles/sub_archived/media/kept_avatar.jpg",
    status: 1,
  });

  const accDb = store.openAccountDb("wxid_test_canonical_001");
  accDb.upsertSessions([
    {
      wxid: "room_1@chatroom",
      nickname: "核心项目群",
      small_head: "/WeChatFiles/test_alias_01/MigrationFiles/sub_archived/media/kept_avatar.jpg",
      isgroup: true,
      contact_type: 2,
      gateway_total: 2,
      gateway_last_time: 1700000100,
      gateway_first_time: 1700000000,
      gateway_display_content: "[图片]",
      gateway_last_msg_type: 3,
    },
  ]);
  accDb.upsertGroupMembers("room_1@chatroom", [
    {
      wxid: "member_1",
      nickname: "成员甲",
      head: "/WeChatFiles/test_alias_01/MigrationFiles/sub_archived/media/kept_member_head.jpg",
    },
  ]);
  accDb.upsertMessagesBatch("wxid_test_canonical_001", "room_1@chatroom", [
    {
      id: "m_1",
      msg_type: 3,
      create_time: 1700000050,
      speak: "member_1",
      speak_name: "成员甲",
      speak_head: "/WeChatFiles/test_alias_01/MigrationFiles/sub_archived/media/kept_avatar.jpg",
      content: "[图片]",
      media_url: "/WeChatFiles/test_alias_01/MigrationFiles/sub_archived/media/kept_photo.jpg",
      thumb_url: "/WeChatFiles/test_alias_01/MigrationFiles/sub_archived/media/kept_thumb.jpg",
    },
    {
      id: "m_2",
      msg_type: 3,
      create_time: 1700000100,
      speak: "member_1",
      speak_name: "成员甲",
      content: "[图片]",
      media_url:
        "/WeChatFiles/test_alias_01/MigrationFiles/sub_aborted_27pct/media/referenced_in_aborted.jpg",
    },
  ]);

  const abortedCalls: string[] = [];
  const mockDriver: WeChatTransportDriver = {
    driverName: "mock-protocol",
    isConfigured: () => true,
    isAvailable: async () => true,
    listRemoteAccounts: async () => [
      { wxid: "test_alias_01", nickname: "Test User", alias: "test_alias_01", head: "", status: 1 },
    ],
    getAccountConnection: async () => ({ state: "online" }),
    startQrLogin: async () => ({
      sessionId: "qr_1",
      state: "qr_ready",
      qrData: "BASE64_FRESH_QR",
      expiresAt: Date.now() + 60_000,
    }),
    pollQrLogin: async () => ({ state: "qr_ready", qrData: "BASE64_FRESH_QR" }),
    logout: async () => undefined,
    abortRemoteBackup: async (wxid) => {
      abortedCalls.push(wxid);
    },
    listSelectableSessions: async () => [],
    streamBackupSession: async function* () {
      // empty generator
    },
    pushRestoreBatch: async () => ({ accepted: 0, bytesSent: 0 }),
  };

  const cfg = makeTestConfig({
    dataDir,
    webDir,
    localMediaDir: symlinkMountDir,
    mediaCacheDir,
    hostRoots: [hostRoot],
  });
  const app = await buildServer(cfg, store, {
    enableAccessLog: false,
    transportDriver: mockDriver,
    remoteWatcherIntervalMs: 0,
  });

  fs.writeFileSync(mediaTmp, Buffer.alloc(512, 13));

  try {
    const inspectRes = await app.inject({
      method: "GET",
      url: "/api/app/storage/temp_cache",
    });
    assert.equal(inspectRes.statusCode, 200);
    const report = inspectRes.json() as {
      code: number;
      encrypted_temp_bytes: number;
      encrypted_temp_files: number;
      aborted_unreferenced_bytes: number;
      aborted_unreferenced_files: number;
      update_staging_bytes: number;
      reclaimable_bytes: number;
      scanned_roots: string[];
    };
    assert.equal(report.code, 1);
    assert.equal(report.scanned_roots.length, 1);
    assert.equal(report.encrypted_temp_files, 4);
    assert.equal(report.encrypted_temp_bytes, 8192 + 16384 + 4096 + 2048);
    assert.equal(report.aborted_unreferenced_files, 1);
    assert.equal(report.aborted_unreferenced_bytes, 12288);
    assert.equal(report.update_staging_bytes, 1536 + 512);
    assert.equal(
      report.reclaimable_bytes,
      report.update_staging_bytes
    );

    const cleanRes = await app.inject({
      method: "POST",
      url: "/api/app/storage/temp_cache",
      payload: { restart_protocol: false },
    });
    assert.equal(cleanRes.statusCode, 200);
    const cleaned = cleanRes.json() as {
      code: number;
      deleted_files: number;
      unlinked_bytes: number;
      reclaimable_bytes: number;
    };
    assert.equal(cleaned.code, 1);
    assert.equal(abortedCalls.length, 0);
    assert.equal(cleaned.unlinked_bytes, report.reclaimable_bytes);
    assert.equal(cleaned.reclaimable_bytes, 0);

    for (const removed of [stagingLayer, mediaTmp]) {
      assert.equal(fs.existsSync(removed), false, `expected removed: ${removed}`);
    }

    for (const preserved of [
      xbPath,
      encText,
      encMedia,
      backupDb,
      backupDbWal,
      orphanVideo,
      protoTransient,
      keptPhoto,
      keptThumb,
      keptAvatar,
      keptGroupMemberHead,
      keptInAborted,
      keptBackupFile,
    ]) {
      assert.equal(fs.existsSync(preserved), true, `expected preserved: ${preserved}`);
    }
    assert.equal(accDb.getSummary().messages_count, 2);
  } finally {
    await app.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("POST /api/wx/logout stays 100% offline across /api/wx/list, /api/app/bootstrap, and /api/wx/restore even under SQLITE_FULL disk-full errors and stale protocol status=1", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-logout-sqlite-full-"));
  const dataDir = path.join(root, "data");
  const webDir = path.join(root, "web");
  const sharesDir = path.join(root, "shares");
  const mediaCacheDir = path.join(dataDir, "media_cache");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html>");
  fs.mkdirSync(sharesDir, { recursive: true });
  fs.mkdirSync(mediaCacheDir, { recursive: true });

  const store = new SqliteStore(dataDir);
  store.upsertAccountProfile({
    wxid: "wxid_canonical_archive",
    nickname: "Test User",
    alias: "test_alias_01",
    head: "/head.jpg",
    status: 1,
  });
  const accDb = store.openAccountDb("wxid_canonical_archive");
  accDb.upsertSessions([
    {
      wxid: "friend_1",
      nickname: "老友",
      isgroup: false,
      contact_type: 1,
      gateway_total: 1,
      gateway_last_time: 1700000200,
      gateway_first_time: 1700000200,
      gateway_display_content: "存档无损",
      gateway_last_msg_type: 1,
    },
  ]);
  accDb.upsertMessagesBatch("wxid_canonical_archive", "friend_1", [
    {
      id: "archive_msg_1",
      msg_type: 1,
      create_time: 1700000200,
      speak: "friend_1",
      speak_name: "老友",
      content: "存档无损",
    },
  ]);

  const remoteAccounts: RemoteAccountDescriptor[] = [
    {
      wxid: "test_alias_01",
      nickname: "Test User",
      alias: "test_alias_01",
      head: "/head.jpg",
      status: 1,
    },
  ];
  const driverLogoutCalls: string[] = [];
  const qrForceFlags: boolean[] = [];

  const stubbornDriver: WeChatTransportDriver = {
    driverName: "stubborn-protocol",
    isConfigured: () => true,
    isAvailable: async () => true,
    listRemoteAccounts: async () => remoteAccounts,
    getAccountConnection: async () => ({ state: "online" }),
    startQrLogin: async (_wxid, _dev, opts) => {
      qrForceFlags.push(Boolean(opts?.forceFreshQr));
      return {
        sessionId: "sess_relogin_1",
        state: "qr_ready",
        qrData: "BASE64_FRESH_QR",
        expiresAt: Date.now() + 120_000,
      };
    },
    pollQrLogin: async () => ({
      state: "confirmed",
      account: {
        wxid: "test_alias_01",
        nickname: "Test User",
        alias: "test_alias_01",
        head: "/head.jpg",
      },
    }),
    logout: async (wxid) => {
      driverLogoutCalls.push(wxid);
    },
    abortRemoteBackup: async () => undefined,
    listSelectableSessions: async () => [],
    streamBackupSession: async function* () {
      // empty generator
    },
    pushRestoreBatch: async () => ({ accepted: 0, bytesSent: 0 }),
  };

  const cfg = makeTestConfig({
    dataDir,
    webDir,
    localMediaDir: sharesDir,
    mediaCacheDir,
  });
  const app = await buildServer(cfg, store, {
    enableAccessLog: false,
    transportDriver: stubbornDriver,
    remoteWatcherIntervalMs: 0,
  });

  try {
    const initListRes = await app.inject({
      method: "GET",
      url: "/api/wx/list?refresh=1",
    });
    const initBody = initListRes.json() as {
      users: Array<{ wxid: string; status: number; conn_state: string }>;
    };
    assert.equal(initBody.users.length, 1);
    assert.equal(initBody.users[0]?.wxid, "wxid_canonical_archive");
    assert.equal(initBody.users[0]?.status, 1);
    assert.equal(initBody.users[0]?.conn_state, "online");

    const origSetKV = store.setKV.bind(store);
    const origSetUserStatus = store.setUserStatus.bind(store);
    const origUpsertProfile = store.upsertAccountProfile.bind(store);
    let simulateDiskFull = true;

    store.setKV = (key: string, value: string) => {
      if (simulateDiskFull) {
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      origSetKV(key, value);
    };
    store.setUserStatus = (wxid: string, status: number) => {
      if (simulateDiskFull) {
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      origSetUserStatus(wxid, status);
    };
    store.upsertAccountProfile = (profile) => {
      if (simulateDiskFull) {
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      return origUpsertProfile(profile);
    };

    const logoutRes = await app.inject({
      method: "POST",
      url: "/api/wx/logout",
      payload: { w: "wxid_canonical_archive" },
    });
    assert.equal(logoutRes.statusCode, 200);
    const logoutBody = logoutRes.json() as {
      code: number;
      users: Array<{
        wxid: string;
        status: number;
        conn_state: string;
        backup_messages_count: number;
      }>;
    };
    assert.equal(logoutBody.code, 1);
    assert.equal(logoutBody.users[0]?.status, 0);
    assert.equal(logoutBody.users[0]?.conn_state, "offline");
    assert.equal(logoutBody.users[0]?.backup_messages_count, 1);
    assert.ok(driverLogoutCalls.includes("test_alias_01"));
    assert.ok(driverLogoutCalls.includes("wxid_canonical_archive"));

    const afterListRes = await app.inject({
      method: "GET",
      url: "/api/wx/list?refresh=1",
    });
    const afterListBody = afterListRes.json() as {
      users: Array<{ wxid: string; status: number; conn_state: string }>;
    };
    assert.equal(afterListBody.users[0]?.status, 0);
    assert.equal(afterListBody.users[0]?.conn_state, "offline");

    const bootRes = await app.inject({
      method: "GET",
      url: "/api/app/bootstrap",
    });
    const bootBody = bootRes.json() as {
      users: Array<{ wxid: string; status: number; conn_state: string }>;
    };
    assert.equal(bootBody.users[0]?.status, 0);
    assert.equal(bootBody.users[0]?.conn_state, "offline");

    const restoreRes = await app.inject({
      method: "GET",
      url: "/api/wx/restore?w=wxid_canonical_archive&include=readiness",
    });
    const restoreBody = restoreRes.json() as { account_online: boolean };
    assert.equal(restoreBody.account_online, false);

    simulateDiskFull = false;
    const loginStartRes = await app.inject({
      method: "POST",
      url: "/api/wx/login",
      payload: { wxid: "wxid_canonical_archive" },
    });
    const loginStartBody = loginStartRes.json() as {
      code: number;
      session_id: string;
      state: string;
    };
    assert.equal(loginStartBody.code, 1);
    assert.equal(loginStartBody.state, "qr_ready");
    assert.deepEqual(qrForceFlags, [true]);

    const pollRes = await app.inject({
      method: "GET",
      url: `/api/wx/status?session_id=${encodeURIComponent(loginStartBody.session_id)}`,
    });
    const pollBody = pollRes.json() as { state: string };
    assert.equal(pollBody.state, "confirmed");

    const reloggedList = await app.inject({
      method: "GET",
      url: "/api/wx/list?refresh=1",
    });
    const reloggedUsers = (
      reloggedList.json() as {
        users: Array<{ status: number; conn_state: string; backup_messages_count: number }>;
      }
    ).users;
    assert.equal(reloggedUsers[0]?.status, 1);
    assert.equal(reloggedUsers[0]?.conn_state, "online");
    assert.equal(reloggedUsers[0]?.backup_messages_count, 1);
  } finally {
    await app.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
