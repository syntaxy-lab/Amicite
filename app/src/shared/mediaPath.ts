/**
 * 规范化微备份中的媒体路径，提取 `/WeChatFiles/...` 相对基准或保留 HTTP(S) URL。
 */
export function normalizeWxBackupMediaUrl(
  raw: string | null | undefined,
  accountWxid?: string
): string {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const normalizedSlashes = trimmed.replace(/\\/g, "/");
  const idx = normalizedSlashes.indexOf("/WeChatFiles/");
  if (idx !== -1) {
    return normalizedSlashes.slice(idx);
  }
  const wechatFilesRel = normalizedSlashes.replace(/^\/+/, "");
  if (wechatFilesRel.startsWith("WeChatFiles/")) {
    return `/${wechatFilesRel}`;
  }
  const bucketWithAccount = /^[^/]+\/(?:BackupFiles|MigrationFiles)\//.exec(wechatFilesRel);
  if (bucketWithAccount) {
    return `/WeChatFiles/${wechatFilesRel}`;
  }
  if (
    accountWxid &&
    (wechatFilesRel.startsWith("BackupFiles/") || wechatFilesRel.startsWith("MigrationFiles/"))
  ) {
    return `/WeChatFiles/${accountWxid}/${wechatFilesRel}`;
  }
  return "";
}
