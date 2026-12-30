import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { API_CODE } from "../src/shared/constants.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function md5Hex(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex").toLowerCase();
}

function encodeProtobufStringField(fieldNo: number, value: string): Buffer {
  const strBuf = Buffer.from(value, "utf8");
  const tag = (fieldNo << 3) | 2;
  const lenBytes: number[] = [];
  let n = strBuf.length;
  while (n >= 0x80) {
    lenBytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  lenBytes.push(n);
  return Buffer.concat([Buffer.from([tag, ...lenBytes]), strBuf]);
}

function createMockIosFinderBackup(backupRoot: string): {
  udidDir: string;
  selfWxid: string;
  friendWxid: string;
  groupWxid: string;
} {
  const udidDir = path.join(backupRoot, "00008110-0011223344556677");
  fs.mkdirSync(udidDir, { recursive: true });

  const selfWxid = "wxid_ios_owner88";
  const friendWxid = "wxid_friend_bob";
  const groupWxid = "99887766@chatroom";
  const accHash = md5Hex(selfWxid);
  const friendMd5 = md5Hex(friendWxid);
  const groupMd5 = md5Hex(groupWxid);

  const registerBackupFile = (
    manifestSql: DatabaseSync,
    relPath: string,
    writer: (absPath: string) => void
  ) => {
    const fileID = createHash("sha1")
      .update(`AppDomain-com.tencent.xin-${relPath}`, "utf8")
      .digest("hex");
    const absPath = path.join(udidDir, fileID.slice(0, 2), fileID);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    writer(absPath);
    manifestSql
      .prepare(
        "INSERT INTO Files (fileID, domain, relativePath, flags) VALUES (?, 'AppDomain-com.tencent.xin', ?, 1)"
      )
      .run(fileID, relPath);
  };

  const manifestPath = path.join(udidDir, "Manifest.db");
  const manifestSql = new DatabaseSync(manifestPath);
  try {
    manifestSql.exec(`
      CREATE TABLE Files (
        fileID TEXT PRIMARY KEY,
        domain TEXT,
        relativePath TEXT,
        flags INTEGER,
        file BLOB
      );
    `);

    // 1. WCDB_Contact.sqlite
    registerBackupFile(
      manifestSql,
      `Documents/${accHash}/DB/WCDB_Contact.sqlite`,
      (absPath) => {
        const cdb = new DatabaseSync(absPath);
        try {
          cdb.exec(`
            CREATE TABLE Friend (
              userName TEXT PRIMARY KEY,
              type INTEGER DEFAULT 3,
              certificationFlag INTEGER DEFAULT 0,
              dbContactRemark BLOB,
              dbContactHeadImage BLOB
            );
          `);
          const ins = cdb.prepare(
            "INSERT INTO Friend (userName, type, dbContactRemark, dbContactHeadImage) VALUES (?, 3, ?, ?)"
          );
          ins.run(
            selfWxid,
            Buffer.concat([
              encodeProtobufStringField(1, "兰言机主"),
              encodeProtobufStringField(2, "amicite_owner"),
            ]),
            encodeProtobufStringField(2, "/avatars/owner.png")
          );
          ins.run(
            friendWxid,
            Buffer.concat([
              encodeProtobufStringField(1, "Bob"),
              encodeProtobufStringField(3, "老鲍勃"),
            ]),
            encodeProtobufStringField(2, "/avatars/bob.png")
          );
          ins.run(
            groupWxid,
            encodeProtobufStringField(1, "产品研发核心群"),
            null
          );
        } finally {
          cdb.close();
        }
      }
    );

    // 2. message_1.sqlite (plain SQLite 3 Chat_<md5> tables)
    registerBackupFile(
      manifestSql,
      `Documents/${accHash}/DB/message_1.sqlite`,
      (absPath) => {
        const mdb = new DatabaseSync(absPath);
        try {
          mdb.exec(`
            CREATE TABLE Chat_${friendMd5} (
              CreateTime INTEGER,
              Des INTEGER,
              MesLocalID INTEGER PRIMARY KEY,
              MesSvrID INTEGER,
              Message TEXT,
              Type INTEGER
            );
            CREATE TABLE Chat_${groupMd5} (
              CreateTime INTEGER,
              Des INTEGER,
              MesLocalID INTEGER PRIMARY KEY,
              MesSvrID INTEGER,
              Message TEXT,
              Type INTEGER
            );
          `);
          const insFriend = mdb.prepare(
            `INSERT INTO Chat_${friendMd5} (MesLocalID, MesSvrID, CreateTime, Message, Type, Des) VALUES (?, ?, ?, ?, ?, ?)`
          );
          insFriend.run(1, 500001, 1782000100, "你好，这是 iPhone 本地备份直读测试", 1, 1);
          insFriend.run(2, 500002, 1782000200, "<msg><img /></msg>", 3, 0);

          const insGroup = mdb.prepare(
            `INSERT INTO Chat_${groupMd5} (MesLocalID, MesSvrID, CreateTime, Message, Type, Des) VALUES (?, ?, ?, ?, ?, ?)`
          );
          insGroup.run(10, 600010, 1782000300, `${friendWxid}:\n群里发的免密钥同步消息`, 1, 1);
        } finally {
          mdb.close();
        }
      }
    );

    // 3. Sharded image media file for MesLocalID=2
    registerBackupFile(
      manifestSql,
      `Documents/${accHash}/Img/${friendMd5}/2.pic_hd`,
      (absPath) => {
        fs.writeFileSync(absPath, Buffer.from("IOS_BACKUP_HD_IMAGE_BYTES"));
      }
    );
  } finally {
    manifestSql.close();
  }

  return { udidDir, selfWxid, friendWxid, groupWxid };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("iOS Finder / MobileSync unencrypted local backup zero-key scan & import", () => {
  it("scans MobileSync parent folder and imports full chat history, contacts, FTS5 search, and media without any DB key", async () => {
    const root = makeTempDir("amicite-ios-backup-");
    const dataDir = path.join(root, "data");
    const webDir = path.join(root, "web");
    const mobileSyncRoot = path.join(root, "MobileSync", "Backup");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });

    const { selfWxid, friendWxid, groupWxid } = createMockIosFinderBackup(mobileSyncRoot);

    const cfg: AppConfig = {
      addr: "127.0.0.1:0",
      host: "127.0.0.1",
      port: 0,
      webDir,
      dataDir,
      version: "1.0.0",
      mediaCacheDir: path.join(dataDir, "media_cache"),
      mediaCacheMaxMb: 32,
      allowedStorageRoots: [root],
    };
    const store = SqliteStore.open(cfg.dataDir);
    const app = await buildServer(cfg, store, { enableAccessLog: false });

    try {
      // 1. Scan parent MobileSync/Backup directory directly
      const scanRes = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/scan",
        payload: { path: mobileSyncRoot },
      });
      assert.equal(scanRes.statusCode, 200);
      const scanJson = scanRes.json();
      assert.equal(scanJson.code, API_CODE.OK);
      assert.equal(scanJson.accounts.length, 1);
      assert.equal(scanJson.accounts[0].wxid, selfWxid);
      assert.equal(scanJson.accounts[0].nickname, "兰言机主");
      assert.equal(scanJson.accounts[0].alias, "amicite_owner");
      assert.equal(scanJson.accounts[0].source_kind, "ios_backup");
      assert.equal(scanJson.accounts[0].sessions_count, 2);
      assert.equal(scanJson.accounts[0].messages_count, 3);
      assert.equal(scanJson.accounts[0].has_backup_media, true);

      // 2. Import synchronously with media copy
      const impRes = await app.inject({
        method: "POST",
        url: "/api/backup/wxbackup/import",
        payload: {
          path: mobileSyncRoot,
          wxids: [selfWxid],
          media_mode: "copy",
          async: false,
        },
      });
      assert.equal(impRes.statusCode, 200);
      const impJson = impRes.json();
      assert.equal(impJson.code, API_CODE.OK);
      assert.equal(impJson.total_added_messages, 3);
      assert.equal(impJson.total_media_files_copied, 1);

      // 3. Verify messages, group speaker resolution, FTS5 search, and extracted image serving
      const accDb = store.findAccountDb(selfWxid);
      assert.ok(accDb);
      const friendMsgs = accDb.queryMessages(friendWxid);
      assert.equal(friendMsgs.chats.length, 2);
      assert.equal(friendMsgs.chats[0]?.content, "你好，这是 iPhone 本地备份直读测试");
      assert.equal(friendMsgs.chats[1]?.speak, selfWxid);
      assert.ok(friendMsgs.chats[1]?.media_url?.startsWith(`/WeChatFiles/${selfWxid}/IosMedia/`));

      const groupMsgs = accDb.queryMessages(groupWxid);
      assert.equal(groupMsgs.chats.length, 1);
      assert.equal(groupMsgs.chats[0]?.speak, friendWxid);
      assert.equal(groupMsgs.chats[0]?.content, "群里发的免密钥同步消息");

      const ftsHits = accDb.searchGlobal({ q: "免密钥同步" });
      assert.equal(ftsHits.total, 1);

      const mediaHttp = await app.inject({
        method: "GET",
        url: friendMsgs.chats[1]!.media_url!,
      });
      assert.equal(mediaHttp.statusCode, 200);
      assert.equal(mediaHttp.body, "IOS_BACKUP_HD_IMAGE_BYTES");
    } finally {
      await app.close();
      store.close();
    }
  });
});
