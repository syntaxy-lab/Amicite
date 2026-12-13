import type { DatabaseSync } from "node:sqlite";
import { CONTACT_TYPE, MSG_TYPE, RAW_XML_MESSAGE_RE } from "../shared/constants.js";
import {
  buildSearchText,
  definitePersonalWxidSql,
  estimateMessageSize,
  formatWechatXmlSummary,
  getBjtParts,
  groupWxidSql,
  hydrateMessageRow,
  isOfficialAccountSession,
  isOpaqueHexWxid,
  officialServiceAliasesSqlList,
  wecomAliasSql,
  wecomWxidSql,
  withTransaction,
  type RawMessageRow,
} from "./helpers.js";

export const MSG_AFTER_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS trg_msg_ai AFTER INSERT ON messages WHEN length(new.search_text) > 0 BEGIN
    INSERT INTO messages_fts(rowid, search_text, speak_name)
    VALUES (new.rowid, new.search_text, new.speak_name);
  END;
`;

export const MSG_AFTER_UPDATE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS trg_msg_au AFTER UPDATE OF search_text, speak_name ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, search_text, speak_name)
    SELECT 'delete', old.rowid, old.search_text, old.speak_name WHERE length(old.search_text) > 0;
    INSERT INTO messages_fts(rowid, search_text, speak_name)
    SELECT new.rowid, new.search_text, new.speak_name WHERE length(new.search_text) > 0;
  END;
`;

/**
 * 修复历史数据库中残留在 search_text / messages_fts 里的微信原始 XML（如引用消息 quote_content），
 * 避免全局搜索、会话内搜索、媒体检索与导出关键词筛选命中 XML 标签/属性。
 */
function migrateSearchTextXml(db: DatabaseSync): void {
  const verRow = db
    .prepare("SELECT v FROM account_meta WHERE k = 'search_text_schema'")
    .get() as { v: string } | undefined;
  if (verRow?.v === "2") return;

  const hasAnyMsg = db.prepare("SELECT 1 AS x FROM messages LIMIT 1").get();
  if (!hasAnyMsg) {
    db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('search_text_schema', '2')").run();
    return;
  }

  const dirtyRows = db
    .prepare(`
      SELECT m.rowid, m.sess_wxid, m.msg_id, m.msg_type, m.sub_type, m.category, m.create_time,
             m.speak, m.speak_name, m.speak_display, m.speak_head, m.content, m.search_text,
             m.media_url, m.thumb_url, m.file_name, m.file_size, m.starred, e.extra_json
      FROM messages m
      LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
      WHERE m.search_text LIKE '%<msg%'
         OR m.search_text LIKE '%<?xml%'
         OR m.search_text LIKE '%<appmsg%'
         OR m.search_text LIKE '%<sysmsg%'
    `)
    .all() as unknown as Array<RawMessageRow & { search_text: string }>;

  withTransaction(db, () => {
    if (dirtyRows.length >= 100) {
      db.exec("DROP TRIGGER IF EXISTS trg_msg_au;");
      let updatedCount = 0;
      try {
        const updateStmt = db.prepare("UPDATE messages SET search_text = ? WHERE rowid = ?");
        for (const r of dirtyRows) {
          const hydrated = hydrateMessageRow(r);
          if (RAW_XML_MESSAGE_RE.test(hydrated.content || "")) {
            hydrated.content = formatWechatXmlSummary(hydrated.content);
          }
          const cleaned = buildSearchText(hydrated);
          if (cleaned !== r.search_text) {
            updateStmt.run(cleaned, r.rowid);
            updatedCount += 1;
          }
        }
        if (updatedCount > 0) {
          db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild');");
        }
      } finally {
        db.exec(MSG_AFTER_UPDATE_TRIGGER_SQL);
      }
    } else if (dirtyRows.length > 0) {
      const updateStmt = db.prepare("UPDATE messages SET search_text = ? WHERE rowid = ?");
      for (const r of dirtyRows) {
        const hydrated = hydrateMessageRow(r);
        if (RAW_XML_MESSAGE_RE.test(hydrated.content || "")) {
          hydrated.content = formatWechatXmlSummary(hydrated.content);
        }
        const cleaned = buildSearchText(hydrated);
        if (cleaned !== r.search_text) {
          updateStmt.run(cleaned, r.rowid);
        }
      }
    }
    db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('search_text_schema', '2')").run();
  });
}

export function initAccountDbSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_meta (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      wxid TEXT PRIMARY KEY,
      nickname TEXT NOT NULL DEFAULT '',
      remark TEXT NOT NULL DEFAULT '',
      small_head TEXT NOT NULL DEFAULT '',
      alias TEXT NOT NULL DEFAULT '',
      contact_type INTEGER NOT NULL DEFAULT 1,
      isgroup INTEGER NOT NULL DEFAULT 0,
      isquit INTEGER NOT NULL DEFAULT 0,
      gender INTEGER NOT NULL DEFAULT 0,
      region TEXT NOT NULL DEFAULT '',
      signature TEXT NOT NULL DEFAULT '',
      company TEXT NOT NULL DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      member_count INTEGER NOT NULL DEFAULT 0,
      gateway_total INTEGER NOT NULL DEFAULT 0,
      msg_count INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      first_msg_time INTEGER NOT NULL DEFAULT 0,
      last_msg_time INTEGER NOT NULL DEFAULT 0,
      last_msg_content TEXT NOT NULL DEFAULT '',
      last_msg_type INTEGER NOT NULL DEFAULT 1,
      starred_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_list ON sessions (pinned DESC, last_msg_time DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_type ON sessions (contact_type, msg_count DESC);

    CREATE TABLE IF NOT EXISTS group_members (
      sess_wxid TEXT NOT NULL,
      wxid TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      head TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'member',
      message_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (sess_wxid, wxid)
    );

    CREATE TABLE IF NOT EXISTS messages (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      sess_wxid TEXT NOT NULL,
      msg_id TEXT NOT NULL,
      msg_type INTEGER NOT NULL DEFAULT 1,
      sub_type TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'text',
      create_time INTEGER NOT NULL,
      ymd TEXT NOT NULL,
      ym TEXT NOT NULL,
      year INTEGER NOT NULL,
      hour INTEGER NOT NULL,
      weekday INTEGER NOT NULL,
      is_sent INTEGER NOT NULL DEFAULT 0,
      speak TEXT NOT NULL DEFAULT '',
      speak_name TEXT NOT NULL DEFAULT '',
      speak_display TEXT NOT NULL DEFAULT '',
      speak_head TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      search_text TEXT NOT NULL DEFAULT '',
      media_url TEXT NOT NULL DEFAULT '',
      thumb_url TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL DEFAULT '',
      file_size INTEGER NOT NULL DEFAULT 0,
      starred INTEGER NOT NULL DEFAULT 0,
      has_extra INTEGER NOT NULL DEFAULT 0,
      UNIQUE (sess_wxid, msg_id)
    );

    CREATE INDEX IF NOT EXISTS idx_msg_sess_cursor   ON messages (sess_wxid, create_time, rowid);
    CREATE INDEX IF NOT EXISTS idx_msg_sess_cat      ON messages (sess_wxid, category, create_time, rowid);
    CREATE INDEX IF NOT EXISTS idx_msg_sess_cat_star ON messages (sess_wxid, category, starred);
    CREATE INDEX IF NOT EXISTS idx_msg_sess_ymd      ON messages (sess_wxid, ymd, create_time);
    CREATE INDEX IF NOT EXISTS idx_msg_year_hour   ON messages (year, hour, msg_type);
    CREATE INDEX IF NOT EXISTS idx_msg_sent_year_hour ON messages (is_sent, year, hour, msg_type)
      WHERE is_sent = 1;
    CREATE INDEX IF NOT EXISTS idx_msg_media       ON messages (category, create_time DESC, rowid DESC)
      WHERE category NOT IN ('text', 'other');
    CREATE INDEX IF NOT EXISTS idx_msg_starred     ON messages (sess_wxid, create_time, rowid)
      WHERE starred = 1;

    CREATE TABLE IF NOT EXISTS messages_extra (
      msg_rowid INTEGER PRIMARY KEY,
      extra_json TEXT NOT NULL,
      FOREIGN KEY (msg_rowid) REFERENCES messages(rowid) ON DELETE CASCADE
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      search_text,
      speak_name,
      content='messages',
      content_rowid='rowid',
      tokenize='trigram case_sensitive 0'
    );

    ${MSG_AFTER_INSERT_TRIGGER_SQL}

    CREATE TRIGGER IF NOT EXISTS trg_msg_ad AFTER DELETE ON messages WHEN length(old.search_text) > 0 BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, search_text, speak_name)
      VALUES ('delete', old.rowid, old.search_text, old.speak_name);
    END;

    ${MSG_AFTER_UPDATE_TRIGGER_SQL}

    INSERT INTO messages_fts(messages_fts, rank) VALUES('automerge', 8);
    INSERT INTO messages_fts(messages_fts, rank) VALUES('crisismerge', 64);

    CREATE TABLE IF NOT EXISTS daily_stats (
      sess_wxid TEXT NOT NULL,
      ymd TEXT NOT NULL,
      year INTEGER NOT NULL,
      ym TEXT NOT NULL,
      hour INTEGER NOT NULL,
      weekday INTEGER NOT NULL,
      category TEXT NOT NULL,
      msg_type INTEGER NOT NULL,
      total_count INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      received_count INTEGER NOT NULL DEFAULT 0,
      char_count INTEGER NOT NULL DEFAULT 0,
      media_bytes INTEGER NOT NULL DEFAULT 0,
      sent_char_count INTEGER NOT NULL DEFAULT 0,
      sent_media_bytes INTEGER NOT NULL DEFAULT 0,
      min_time INTEGER NOT NULL DEFAULT 0,
      max_time INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (sess_wxid, ymd, hour, category, msg_type)
    );

    CREATE INDEX IF NOT EXISTS idx_daily_stats_year ON daily_stats (year, ymd);

    CREATE TABLE IF NOT EXISTS analytics_cache (
      cache_key TEXT PRIMARY KEY,
      data_version INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_cursors (
      sess_wxid TEXT PRIMARY KEY,
      newest_msg_id TEXT NOT NULL DEFAULT '',
      newest_msg_time INTEGER NOT NULL DEFAULT 0,
      backfill_cursor_id TEXT NOT NULL DEFAULT '',
      backfill_done INTEGER NOT NULL DEFAULT 0,
      gateway_total INTEGER NOT NULL DEFAULT 0,
      synced_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'idle',
      last_error TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS backup_history (
      id TEXT PRIMARY KEY,
      time INTEGER NOT NULL,
      mode TEXT NOT NULL,
      session_ids_json TEXT NOT NULL,
      session_count INTEGER NOT NULL,
      message_count INTEGER NOT NULL,
      added_messages INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      media_types_json TEXT NOT NULL,
      date_start TEXT,
      date_end TEXT,
      status TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_backup_history_time ON backup_history (time DESC);

    INSERT OR IGNORE INTO account_meta (k, v) VALUES ('data_version', '1');
    INSERT OR IGNORE INTO account_meta (k, v) VALUES ('last_time', '0');
    INSERT OR IGNORE INTO account_meta (k, v) VALUES ('last_size', '0');
  `);

  const sessCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
  if (!sessCols.some((c) => c.name === "company")) {
    db.exec("ALTER TABLE sessions ADD COLUMN company TEXT NOT NULL DEFAULT ''");
  }
  const dailyCols = db.prepare("PRAGMA table_info(daily_stats)").all() as Array<{ name: string }>;
  if (!dailyCols.some((c) => c.name === "sent_char_count")) {
    db.exec("ALTER TABLE daily_stats ADD COLUMN sent_char_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!dailyCols.some((c) => c.name === "sent_media_bytes")) {
    db.exec("ALTER TABLE daily_stats ADD COLUMN sent_media_bytes INTEGER NOT NULL DEFAULT 0");
  }
  migrateSearchTextXml(db);
  migrateDailyStatsSentMetrics(db);
  migrateChatDisplaySchema(db);
  migrateEmptyMediaContent(db);
  migrateWxBackupMediaPrefix(db);
  migrateSessionTypeSchema(db);
}

/**
 * 修复早期微备份导入时遗漏 `/WeChatFiles` 前缀的本地头像与附件路径（如 `/<wxid>/BackupFiles/...`）。
 */
function migrateWxBackupMediaPrefix(db: DatabaseSync): void {
  const verRow = db
    .prepare("SELECT v FROM account_meta WHERE k = 'wxbackup_media_prefix_v1'")
    .get() as { v: string } | undefined;
  if (verRow?.v === "1") return;

  const predicateFor = (col: string) =>
    `${col} LIKE '/%' AND ${col} NOT LIKE '/WeChatFiles/%' AND (substr(${col}, instr(substr(${col}, 2), '/') + 1) LIKE '/BackupFiles/%' OR substr(${col}, instr(substr(${col}, 2), '/') + 1) LIKE '/MigrationFiles/%')`;

  withTransaction(db, () => {
    let totalChanged = 0;
    // 安全说明：SQLite 不支持对表名与列名进行参数绑定；此处 targets 只接受下方写死的内部常量白名单，
    // 严禁将任何外部输入传入表名或列名。
    const targets = [
      ["sessions", "small_head"],
      ["group_members", "head"],
      ["messages", "speak_head"],
      ["messages", "media_url"],
      ["messages", "thumb_url"],
    ] as const;
    for (const [table, col] of targets) {
      if (!/^[a-z_]+$/.test(table) || !/^[a-z_]+$/.test(col)) {
        throw new Error("Unexpected SQL identifier outside internal constant whitelist");
      }
      const res = db
        .prepare(`UPDATE ${table} SET ${col} = '/WeChatFiles' || ${col} WHERE ${predicateFor(col)}`)
        .run();
      totalChanged += Number(res.changes ?? 0);
    }

    if (totalChanged > 0) {
      const ver = db.prepare("SELECT v FROM account_meta WHERE k = 'data_version'").get() as
        | { v: string }
        | undefined;
      const nextVer = (ver ? Number(ver.v) || 1 : 1) + 1;
      db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('data_version', ?)").run(
        String(nextVer)
      );
    }
    db.prepare(
      "INSERT OR REPLACE INTO account_meta (k, v) VALUES ('wxbackup_media_prefix_v1', '1')"
    ).run();
  });
}

/**
 * 补齐早期网关返回空字符串的媒体占位文本（如 msg_type=47 动画表情 content=''），
 * 避免年度报告/搜索结果/气泡出现空白引号 “”。
 */
function migrateEmptyMediaContent(db: DatabaseSync): void {
  const verRow = db
    .prepare("SELECT v FROM account_meta WHERE k = 'empty_media_content_schema'")
    .get() as { v: string } | undefined;
  if (verRow?.v === "1") return;

  withTransaction(db, () => {
    const updates: Array<[number, string]> = [
      [MSG_TYPE.IMAGE, "[图片]"],
      [MSG_TYPE.VOICE, "[语音]"],
      [MSG_TYPE.VIDEO, "[视频]"],
      [MSG_TYPE.EMOJI, "[动画表情]"],
      [MSG_TYPE.LOCATION, "[位置]"],
    ];
    let totalChanged = 0;
    const stmt = db.prepare(
      "UPDATE messages SET content = ? WHERE msg_type = ? AND trim(content) = ''"
    );
    for (const [msgType, placeholder] of updates) {
      const res = stmt.run(placeholder, msgType);
      totalChanged += Number(res.changes ?? 0);
    }
    if (totalChanged > 0) {
      const ver = db.prepare("SELECT v FROM account_meta WHERE k = 'data_version'").get() as
        | { v: string }
        | undefined;
      const nextVer = (ver ? Number(ver.v) || 1 : 1) + 1;
      db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('data_version', ?)").run(
        String(nextVer)
      );
    }
    db.prepare(
      "INSERT OR REPLACE INTO account_meta (k, v) VALUES ('empty_media_content_schema', '1')"
    ).run();
  });
}

/**
 * 为历史库回填 daily_stats 中仅由当前用户发出消息贡献的字数与媒体体积，
 * 避免群聊或对方发送的大量文本/媒体污染个人统计指标。
 */
function migrateDailyStatsSentMetrics(db: DatabaseSync): void {
  const verRow = db
    .prepare("SELECT v FROM account_meta WHERE k = 'daily_stats_sent_schema'")
    .get() as { v: string } | undefined;
  if (verRow?.v === "1") return;

  const hasDaily = db.prepare("SELECT 1 AS x FROM daily_stats LIMIT 1").get();
  if (!hasDaily) {
    db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('daily_stats_sent_schema', '1')").run();
    return;
  }

  const buckets = new Map<
    string,
    { sessWxid: string; ymd: string; hour: number; category: string; msgType: number; chars: number; mediaBytes: number }
  >();
  const iter = db
    .prepare(`
      SELECT m.sess_wxid, m.ymd, m.hour, m.category, m.msg_type, m.content, m.file_size, e.extra_json
      FROM messages m
      LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
      WHERE m.is_sent = 1
    `)
    .iterate() as IterableIterator<{
    sess_wxid: string;
    ymd: string;
    hour: number;
    category: string;
    msg_type: number;
    content: string;
    file_size: number;
    extra_json: string | null;
  }>;

  for (const r of iter) {
    const key = `${r.sess_wxid}|${r.ymd}|${r.hour}|${r.category}|${r.msg_type}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        sessWxid: r.sess_wxid,
        ymd: r.ymd,
        hour: Number(r.hour),
        category: r.category,
        msgType: Number(r.msg_type),
        chars: 0,
        mediaBytes: 0,
      };
      buckets.set(key, b);
    }
    const msgType = Number(r.msg_type);
    const content = r.content ?? "";
    if (msgType === MSG_TYPE.TEXT) {
      b.chars += content.length;
    }
    if (msgType !== MSG_TYPE.TEXT && msgType !== MSG_TYPE.SYSTEM) {
      let duration: number | undefined;
      if (r.extra_json) {
        try {
          const parsed = JSON.parse(r.extra_json) as { duration?: unknown };
          if (typeof parsed.duration === "number") duration = parsed.duration;
        } catch {
          // ignore malformed extra_json
        }
      }
      b.mediaBytes += estimateMessageSize({
        msg_type: msgType,
        content,
        file_size: Number(r.file_size || 0),
        duration,
      });
    }
  }

  withTransaction(db, () => {
    db.prepare("UPDATE daily_stats SET sent_char_count = 0, sent_media_bytes = 0").run();
    const updateStmt = db.prepare(`
      UPDATE daily_stats
      SET sent_char_count = ?, sent_media_bytes = ?
      WHERE sess_wxid = ? AND ymd = ? AND hour = ? AND category = ? AND msg_type = ?
    `);
    for (const b of buckets.values()) {
      updateStmt.run(b.chars, b.mediaBytes, b.sessWxid, b.ymd, b.hour, b.category, b.msgType);
    }
    db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('daily_stats_sent_schema', '1')").run();
  });
}

/**
 * 修复历史入库的群接龙消息误归类为 link 的问题，并清理群会话被 friend_list 污染的 member_count=2。
 */
function migrateChatDisplaySchema(db: DatabaseSync): void {
  const verRow = db
    .prepare("SELECT v FROM account_meta WHERE k = 'chat_display_schema'")
    .get() as { v: string } | undefined;
  if (verRow?.v === "1") return;

  const affectedSessions = db
    .prepare(`
      SELECT DISTINCT m.sess_wxid
      FROM messages m
      LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
      WHERE m.msg_type = 49
        AND m.sub_type = 'link'
        AND m.content LIKE '#接龙%'
        AND (e.extra_json IS NULL OR e.extra_json NOT LIKE '%"link_url":"http%')
    `)
    .all() as Array<{ sess_wxid: string }>;

  withTransaction(db, () => {
    let changed = false;
    if (affectedSessions.length > 0) {
      db.prepare(`
        UPDATE messages
        SET sub_type = '', category = 'text'
        WHERE rowid IN (
          SELECT m.rowid
          FROM messages m
          LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
          WHERE m.msg_type = 49
            AND m.sub_type = 'link'
            AND m.content LIKE '#接龙%'
            AND (e.extra_json IS NULL OR e.extra_json NOT LIKE '%"link_url":"http%')
        )
      `).run();

      const delDaily = db.prepare("DELETE FROM daily_stats WHERE sess_wxid = ?");
      const upsertDaily = db.prepare(`
        INSERT INTO daily_stats (
          sess_wxid, ymd, year, ym, hour, weekday, category, msg_type,
          total_count, sent_count, received_count, char_count, media_bytes,
          sent_char_count, sent_media_bytes, min_time, max_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sess_wxid, ymd, hour, category, msg_type) DO UPDATE SET
          total_count = daily_stats.total_count + excluded.total_count,
          sent_count = daily_stats.sent_count + excluded.sent_count,
          received_count = daily_stats.received_count + excluded.received_count,
          char_count = daily_stats.char_count + excluded.char_count,
          media_bytes = daily_stats.media_bytes + excluded.media_bytes,
          sent_char_count = daily_stats.sent_char_count + excluded.sent_char_count,
          sent_media_bytes = daily_stats.sent_media_bytes + excluded.sent_media_bytes,
          min_time = MIN(daily_stats.min_time, excluded.min_time),
          max_time = MAX(daily_stats.max_time, excluded.max_time)
      `);

      for (const { sess_wxid } of affectedSessions) {
        delDaily.run(sess_wxid);
        const rows = db
          .prepare(`
            SELECT m.category, m.msg_type, m.create_time, m.is_sent, m.speak, m.content, m.file_size, e.extra_json
            FROM messages m
            LEFT JOIN messages_extra e ON e.msg_rowid = m.rowid
            WHERE m.sess_wxid = ?
          `)
          .all(sess_wxid) as Array<{
          category: string;
          msg_type: number;
          create_time: number;
          is_sent: number;
          speak: string;
          content: string;
          file_size: number;
          extra_json: string | null;
        }>;
        const buckets = new Map<
          string,
          {
            ymd: string;
            year: number;
            ym: string;
            hour: number;
            weekday: number;
            category: string;
            msgType: number;
            total: number;
            sent: number;
            received: number;
            chars: number;
            mediaBytes: number;
            sentChars: number;
            sentMediaBytes: number;
            minTime: number;
            maxTime: number;
          }
        >();
        for (const r of rows) {
          const parts = getBjtParts(Number(r.create_time));
          const msgType = Number(r.msg_type);
          const isSent = Number(r.is_sent) ? 1 : 0;
          const isReceived = !isSent && r.speak !== "system" ? 1 : 0;
          let duration: number | undefined;
          if (r.extra_json) {
            try {
              const parsed = JSON.parse(r.extra_json) as { duration?: unknown };
              if (typeof parsed.duration === "number") duration = parsed.duration;
            } catch {
              // ignore
            }
          }
          const estSize = estimateMessageSize({
            msg_type: msgType,
            content: r.content ?? "",
            file_size: Number(r.file_size || 0),
            duration,
          });
          const key = `${parts.ymd}|${parts.hour}|${r.category}|${msgType}`;
          let b = buckets.get(key);
          if (!b) {
            b = {
              ymd: parts.ymd,
              year: parts.year,
              ym: parts.ym,
              hour: parts.hour,
              weekday: parts.weekday,
              category: r.category,
              msgType,
              total: 0,
              sent: 0,
              received: 0,
              chars: 0,
              mediaBytes: 0,
              sentChars: 0,
              sentMediaBytes: 0,
              minTime: Number(r.create_time),
              maxTime: Number(r.create_time),
            };
            buckets.set(key, b);
          }
          b.total += 1;
          b.sent += isSent;
          b.received += isReceived;
          if (msgType === MSG_TYPE.TEXT) {
            const len = (r.content ?? "").length;
            b.chars += len;
            if (isSent) b.sentChars += len;
          }
          if (msgType !== MSG_TYPE.TEXT && msgType !== MSG_TYPE.SYSTEM) {
            b.mediaBytes += estSize;
            if (isSent) b.sentMediaBytes += estSize;
          }
          if (Number(r.create_time) < b.minTime) b.minTime = Number(r.create_time);
          if (Number(r.create_time) > b.maxTime) b.maxTime = Number(r.create_time);
        }
        for (const b of buckets.values()) {
          upsertDaily.run(
            sess_wxid,
            b.ymd,
            b.year,
            b.ym,
            b.hour,
            b.weekday,
            b.category,
            b.msgType,
            b.total,
            b.sent,
            b.received,
            b.chars,
            b.mediaBytes,
            b.sentChars,
            b.sentMediaBytes,
            b.minTime,
            b.maxTime
          );
        }
      }
      changed = true;
    }

    const fixIsGroupFlag = db
      .prepare(`
        UPDATE sessions
        SET isgroup = 1
        WHERE isgroup = 0
          AND (${groupWxidSql()} OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.sess_wxid = sessions.wxid))
          AND NOT ${definitePersonalWxidSql()}
          AND NOT ${wecomAliasSql()}
      `)
      .run();
    const fixGroupMembersCount = db
      .prepare(`
        UPDATE sessions
        SET member_count = CASE
          WHEN member_count = 2 THEN COALESCE((SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid), 0)
          ELSE MAX(
            member_count,
            COALESCE((SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid), 0)
          )
        END
        WHERE isgroup = 1
          AND (
            member_count < COALESCE((SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid), 0)
            OR (
              member_count = 2
              AND COALESCE((SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid), 0) != 2
            )
          )
      `)
      .run();
    if (Number(fixIsGroupFlag.changes) > 0 || Number(fixGroupMembersCount.changes) > 0) {
      changed = true;
    }

    if (changed) {
      const ver = db.prepare("SELECT v FROM account_meta WHERE k = 'data_version'").get() as
        | { v: string }
        | undefined;
      const nextVer = (ver ? Number(ver.v) || 1 : 1) + 1;
      db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('data_version', ?)").run(
        String(nextVer)
      );
    }
    db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('chat_display_schema', '1')").run();
  });
}

/**
 * 校验并修复历史或异常同步写入的会话类型（个人 / 企微 / 公众号 / 群聊），
 * 清理误标为群聊的个人会话及漏标的 @im.chatroom / 真实群聊，并同步刷新 data_version 与分析缓存。
 */
export function reconcileSessionTypesInDb(db: DatabaseSync): number {
  let totalChanged = 0;

  withTransaction(db, () => {
    // 1. 明确群聊 wxid (@chatroom / @im.chatroom)
    const fixDefiniteGroups = db
      .prepare(`
        UPDATE sessions
        SET isgroup = 1,
            contact_type = CASE WHEN isquit = 1 OR contact_type = ${CONTACT_TYPE.QUIT_GROUP} THEN ${CONTACT_TYPE.QUIT_GROUP} ELSE ${CONTACT_TYPE.GROUP} END
        WHERE ${groupWxidSql()}
          AND (isgroup = 0 OR contact_type NOT IN (${CONTACT_TYPE.GROUP}, ${CONTACT_TYPE.QUIT_GROUP}))
      `)
      .run();
    totalChanged += Number(fixDefiniteGroups.changes ?? 0);

    // 2. 明确个人 / 企微 / 公众号 wxid
    const fixOpenIm = db
      .prepare(`
        UPDATE sessions
        SET isgroup = 0,
            isquit = 0,
            contact_type = ${CONTACT_TYPE.WECOM},
            member_count = 2
        WHERE NOT ${groupWxidSql()}
          AND (${wecomWxidSql()} OR ${wecomAliasSql()})
          AND (isgroup = 1 OR isquit = 1 OR contact_type != ${CONTACT_TYPE.WECOM})
      `)
      .run();
    totalChanged += Number(fixOpenIm.changes ?? 0);

    const aliases = officialServiceAliasesSqlList();
    const fixOfficialWxid = db
      .prepare(`
        UPDATE sessions
        SET isgroup = 0,
            isquit = 0,
            contact_type = CASE
              WHEN contact_type IN (${CONTACT_TYPE.OFFICIAL}, ${CONTACT_TYPE.OFFICIAL_LEGACY}) THEN contact_type
              ELSE ${CONTACT_TYPE.OFFICIAL}
            END,
            member_count = 2
        WHERE (LOWER(TRIM(wxid)) LIKE 'gh\\_%' ESCAPE '\\' OR LOWER(TRIM(wxid)) IN (${aliases}))
          AND (isgroup = 1 OR isquit = 1 OR contact_type IN (${CONTACT_TYPE.GROUP}, ${CONTACT_TYPE.QUIT_GROUP}))
      `)
      .run();
    totalChanged += Number(fixOfficialWxid.changes ?? 0);

    const fixPersonalWxid = db
      .prepare(`
        UPDATE sessions
        SET isgroup = 0,
            isquit = 0,
            contact_type = CASE
              WHEN LOWER(TRIM(wxid)) = 'filehelper' THEN ${CONTACT_TYPE.FRIEND}
              WHEN contact_type IN (${CONTACT_TYPE.GROUP}, ${CONTACT_TYPE.QUIT_GROUP})
                THEN CASE WHEN company != '' THEN ${CONTACT_TYPE.WECOM} ELSE ${CONTACT_TYPE.FRIEND} END
              ELSE contact_type
            END,
            member_count = 2
        WHERE ${definitePersonalWxidSql()}
          AND NOT ${groupWxidSql()}
          AND NOT ${wecomWxidSql()}
          AND NOT ${wecomAliasSql()}
          AND LOWER(TRIM(wxid)) NOT LIKE 'gh\\_%' ESCAPE '\\'
          AND LOWER(TRIM(wxid)) NOT IN (${aliases})
          AND (isgroup = 1 OR isquit = 1 OR contact_type IN (${CONTACT_TYPE.GROUP}, ${CONTACT_TYPE.QUIT_GROUP}))
      `)
      .run();
    totalChanged += Number(fixPersonalWxid.changes ?? 0);

    // 3. 既非明确群后缀也非明确个人前缀的会话（如自定义微信号、38位十六进制 hash）
    const ambiguousRows = db
      .prepare(`
        SELECT wxid, alias, company, gender, contact_type, isgroup, isquit, msg_count
        FROM sessions
        WHERE NOT ${groupWxidSql()}
          AND NOT ${definitePersonalWxidSql()}
          AND NOT ${wecomAliasSql()}
      `)
      .all() as Array<{
      wxid: string;
      alias: string;
      company: string;
      gender: number;
      contact_type: number;
      isgroup: number;
      isquit: number;
      msg_count: number;
    }>;

    const hasGmStmt = db.prepare("SELECT 1 AS x FROM group_members WHERE sess_wxid = ? LIMIT 1");
    const hasOtherSpeakerStmt = db.prepare(`
      SELECT 1 AS x
      FROM messages
      WHERE sess_wxid = ?
        AND is_sent = 0
        AND msg_type NOT IN (${MSG_TYPE.SYSTEM}, ${MSG_TYPE.RECALL_SYS})
        AND speak != ''
        AND speak != 'system'
        AND speak != ?
        AND (? = '' OR speak != ?)
      LIMIT 1
    `);
    const hasSelfSpeakerStmt = db.prepare(`
      SELECT 1 AS x
      FROM messages
      WHERE sess_wxid = ?
        AND is_sent = 0
        AND msg_type NOT IN (${MSG_TYPE.SYSTEM}, ${MSG_TYPE.RECALL_SYS})
        AND (speak = ? OR (? != '' AND speak = ?))
      LIMIT 1
    `);
    const recentSpeakersStmt = db.prepare(`
      SELECT DISTINCT speak FROM (
        SELECT speak, is_sent, msg_type
        FROM messages
        WHERE sess_wxid = ?
        ORDER BY create_time DESC, rowid DESC
        LIMIT 500
      )
      WHERE is_sent = 0
        AND msg_type NOT IN (${MSG_TYPE.SYSTEM}, ${MSG_TYPE.RECALL_SYS})
        AND speak != ''
        AND speak != 'system'
      LIMIT 2
    `);
    const demoteToPersonalStmt = db.prepare(`
      UPDATE sessions
      SET isgroup = 0,
          isquit = 0,
          contact_type = ?,
          member_count = 2
      WHERE wxid = ?
    `);
    const promoteToGroupStmt = db.prepare(`
      UPDATE sessions
      SET isgroup = 1,
          contact_type = ?
      WHERE wxid = ?
    `);

    for (const s of ambiguousRows) {
      const hasGm = Boolean(hasGmStmt.get(s.wxid));
      if (Number(s.isgroup) === 1) {
        if (hasGm) continue;
        const hasOtherSpeaker = Boolean(hasOtherSpeakerStmt.get(s.wxid, s.wxid, s.alias, s.alias));
        if (hasOtherSpeaker) continue;
        const hasSelfSpeaker = Boolean(hasSelfSpeakerStmt.get(s.wxid, s.wxid, s.alias, s.alias));
        const hasPersonalMeta = Boolean(
          (s.alias || "").trim() ||
            (s.company || "").trim() ||
            Number(s.gender) === 1 ||
            Number(s.gender) === 2
        );
        if (hasSelfSpeaker || hasPersonalMeta) {
          const isOfficial = isOfficialAccountSession({
            wxid: s.wxid,
            alias: s.alias,
            contact_type: Number(s.contact_type),
            isgroup: false,
          });
          const nextCt = isOfficial
            ? Number(s.contact_type) === CONTACT_TYPE.OFFICIAL_LEGACY
              ? CONTACT_TYPE.OFFICIAL_LEGACY
              : CONTACT_TYPE.OFFICIAL
            : (s.company || "").trim()
            ? CONTACT_TYPE.WECOM
            : CONTACT_TYPE.FRIEND;
          const res = demoteToPersonalStmt.run(nextCt, s.wxid);
          totalChanged += Number(res.changes ?? 0);
        }
      } else {
        if (
          isOfficialAccountSession({
            wxid: s.wxid,
            alias: s.alias,
            contact_type: Number(s.contact_type),
            isgroup: false,
          })
        ) {
          continue;
        }
        if (hasGm) {
          const nextCt =
            Number(s.contact_type) === CONTACT_TYPE.QUIT_GROUP || Number(s.isquit) === 1
              ? CONTACT_TYPE.QUIT_GROUP
              : CONTACT_TYPE.GROUP;
          const res = promoteToGroupStmt.run(nextCt, s.wxid);
          totalChanged += Number(res.changes ?? 0);
          continue;
        }
        if (
          Number(s.msg_count) > 0 &&
          !(s.alias || "").trim() &&
          !(s.company || "").trim() &&
          Number(s.gender) === 0
        ) {
          const speakers = recentSpeakersStmt.all(s.wxid) as Array<{ speak: string }>;
          if (
            speakers.length >= 2 ||
            (speakers.length === 1 && isOpaqueHexWxid(s.wxid) && speakers[0]?.speak !== s.wxid)
          ) {
            const res = promoteToGroupStmt.run(CONTACT_TYPE.GROUP, s.wxid);
            totalChanged += Number(res.changes ?? 0);
          }
        }
      }
    }

    // 4. 兜底清理 isgroup = 0 但 contact_type 仍为 2/10 的非群会话
    const fixResidualPersonalCt = db
      .prepare(`
        UPDATE sessions
        SET contact_type = CASE
              WHEN ${wecomWxidSql()} OR ${wecomAliasSql()} OR company != '' THEN ${CONTACT_TYPE.WECOM}
              ELSE ${CONTACT_TYPE.FRIEND}
            END,
            isquit = 0
        WHERE isgroup = 0
          AND contact_type IN (${CONTACT_TYPE.GROUP}, ${CONTACT_TYPE.QUIT_GROUP})
      `)
      .run();
    totalChanged += Number(fixResidualPersonalCt.changes ?? 0);

    // 4b. 清理非群聊会话下残留的异常 group_members 记录
    const purgeStrayMembers = db
      .prepare("DELETE FROM group_members WHERE sess_wxid IN (SELECT wxid FROM sessions WHERE isgroup = 0)")
      .run();
    totalChanged += Number(purgeStrayMembers.changes ?? 0);

    // 5. 若有变更，同步群人数并刷新数据版本与分析缓存
    if (totalChanged > 0) {
      db.prepare(`
        UPDATE sessions
        SET member_count = CASE
          WHEN member_count = 2 THEN COALESCE((SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid), 0)
          ELSE MAX(
            member_count,
            COALESCE((SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid), 0)
          )
        END
        WHERE isgroup = 1
          AND (
            member_count < COALESCE((SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid), 0)
            OR (
              member_count = 2
              AND COALESCE((SELECT COUNT(*) FROM group_members gm WHERE gm.sess_wxid = sessions.wxid), 0) != 2
            )
          )
      `).run();

      const ver = db.prepare("SELECT v FROM account_meta WHERE k = 'data_version'").get() as
        | { v: string }
        | undefined;
      const nextVer = (ver ? Number(ver.v) || 1 : 1) + 1;
      db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('data_version', ?)").run(
        String(nextVer)
      );
      db.exec("DELETE FROM analytics_cache");
    }
  });

  return totalChanged;
}

function migrateSessionTypeSchema(db: DatabaseSync): void {
  const verRow = db
    .prepare("SELECT v FROM account_meta WHERE k = 'session_type_schema'")
    .get() as { v: string } | undefined;
  if (verRow?.v === "2") return;

  reconcileSessionTypesInDb(db);
  db.prepare("INSERT OR REPLACE INTO account_meta (k, v) VALUES ('session_type_schema', '2')").run();
}
