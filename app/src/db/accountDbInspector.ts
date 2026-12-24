import { DatabaseSync } from "node:sqlite";

export interface InferredAccountDbProfile {
  wxid: string;
  nickname: string;
  alias: string;
  head: string;
  lastBackupTime: number;
  lastBackupSize: number;
  sessionsCount: number;
  messagesCount: number;
}

export interface InferAccountProfileOptions {
  fallbackWxid?: string;
  /**
   * Run `PRAGMA quick_check(1)` before querying user tables (enabled by default for untrusted
   * external `.db` / `.tar.gz` imports; disabled for fast startup orphan-DB discovery).
   */
  runQuickCheck?: boolean;
}

/**
 * 单一权威账号数据库画像推断器（SSOT）：
 * 统一供跨设备迁移包导入（`archivePackage.ts`）与孤立 `accounts/*.db` 自动挂载（`metaStorageOps.ts`）调用。
 */
export function inferAccountProfileFromDb(
  dbPath: string,
  fallbackOrOpts?: string | InferAccountProfileOptions
): InferredAccountDbProfile {
  const opts: InferAccountProfileOptions =
    typeof fallbackOrOpts === "string"
      ? { fallbackWxid: fallbackOrOpts, runQuickCheck: true }
      : { runQuickCheck: true, ...fallbackOrOpts };

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tables = new Set(tableRows.map((r) => r.name));
    if (!tables.has("sessions") || !tables.has("messages")) {
      throw new Error("无效的兰言备份数据库：缺少 sessions 或 messages 表");
    }

    if (opts.runQuickCheck !== false) {
      const integrity = db.prepare("PRAGMA quick_check(1)").get() as
        | { quick_check?: string }
        | undefined;
      if (integrity?.quick_check && integrity.quick_check !== "ok") {
        throw new Error(`数据库完整性校验失败: ${integrity.quick_check}`);
      }
    }

    const meta = new Map<string, string>();
    if (tables.has("account_meta")) {
      const metaRows = db.prepare("SELECT k, v FROM account_meta").all() as Array<{
        k: string;
        v: string;
      }>;
      for (const r of metaRows) {
        meta.set(r.k, r.v);
      }
    }

    let wxid = (opts.fallbackWxid || meta.get("account_wxid") || meta.get("wxid") || "").trim();
    if (!wxid) {
      const guessRow = db
        .prepare(`
          SELECT sub.speak AS wxid, COUNT(*) AS cnt
          FROM (
            SELECT m.speak
            FROM messages m
            INNER JOIN sessions s ON s.wxid = m.sess_wxid
            WHERE s.isgroup = 0
              AND m.speak != ''
              AND m.speak != 'system'
              AND m.speak != m.sess_wxid
            LIMIT 2000
          ) sub
          GROUP BY sub.speak
          ORDER BY cnt DESC
          LIMIT 1
        `)
        .get() as { wxid: string; cnt: number } | undefined;
      wxid = (guessRow?.wxid || "").trim();
    }
    if (!wxid) {
      const anySender = db
        .prepare(`
          SELECT sub.speak AS wxid, COUNT(*) AS cnt
          FROM (
            SELECT m.speak
            FROM messages m
            WHERE m.speak != '' AND m.speak != 'system' AND m.speak != m.sess_wxid
            LIMIT 2000
          ) sub
          GROUP BY sub.speak
          ORDER BY cnt DESC
          LIMIT 1
        `)
        .get() as { wxid: string; cnt: number } | undefined;
      wxid = (anySender?.wxid || "").trim();
    }
    if (!wxid) {
      throw new Error("无法从数据库识别账号 wxid，请在导入时指定账号或使用完整迁移包");
    }

    const statsRow = db
      .prepare(`
        SELECT COUNT(*) AS cnt,
               MAX(last_msg_time) AS max_t,
               COALESCE(SUM(size_bytes), 0) AS total_sz,
               COALESCE(SUM(MAX(msg_count, gateway_total)), 0) AS msg_sum
        FROM sessions
      `)
      .get() as { cnt: number; max_t: number | null; total_sz: number; msg_sum: number };
    const messagesCount =
      Number(statsRow.msg_sum ?? 0) > 0
        ? Number(statsRow.msg_sum)
        : Number(
            (db.prepare("SELECT COUNT(*) AS cnt FROM messages").get() as { cnt: number }).cnt ?? 0
          );

    let nickname = (meta.get("account_nickname") || "").trim();
    if (!nickname) {
      const selfSpeak = db
        .prepare(
          "SELECT COALESCE(NULLIF(speak_display, ''), speak_name) AS name FROM messages WHERE speak = ? AND speak_name != '' LIMIT 1"
        )
        .get(wxid) as { name?: string } | undefined;
      nickname = (selfSpeak?.name || "").trim() || wxid;
    }

    return {
      wxid,
      nickname,
      alias: (meta.get("account_alias") || "").trim(),
      head: (meta.get("account_head") || "").trim(),
      lastBackupTime: Number(meta.get("last_time") || statsRow.max_t || 0) || 0,
      lastBackupSize: Number(meta.get("last_size") || statsRow.total_sz || 0) || 0,
      sessionsCount: Number(statsRow.cnt ?? 0),
      messagesCount,
    };
  } finally {
    db.close();
  }
}
