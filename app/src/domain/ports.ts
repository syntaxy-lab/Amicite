import type {
  BackupHistoryItem,
  StoredGroupMember,
  StoredMessage,
  UpsertSessionInput,
  User,
} from "./entities.js";

/**
 * Minimal account-alias directory port required by `transport` so `transport`
 * does not depend on concrete SQLite infrastructure (`db/sqliteStore.ts`).
 */
export interface AccountAliasDirectoryPort {
  resolveCanonicalWxid(wxid: string): string;
  resolveAccountIdentity(
    idOrDirName: string,
    aliasHint?: string,
    opts?: { linkOrMerge?: boolean }
  ): string;
  findCanonicalByAlias(alias: string): User | null | undefined;
  getUser(wxid: string): User | null | undefined;
  mergeAccountInto(sourceWxid: string, targetWxid: string): boolean;
  linkAccountAlias(remoteWxid: string, canonicalWxid: string, alias?: string): void;
  getRemoteAliasesForCanonical(canonicalWxid: string): string[];
}

export interface AccountSummaryPort {
  getSummary(): {
    sessions_count: number;
    messages_count: number;
    last_time: number;
    last_size: number;
  };
}

/**
 * Minimal store lookup port required by `.xb` backup directory scanners.
 */
export interface XbAccountLookupPort {
  resolveCanonicalWxid(wxid: string): string;
  resolveAccountIdentity(
    idOrDirName: string,
    aliasHint?: string,
    opts?: { linkOrMerge?: boolean }
  ): string;
  findCanonicalByAlias(alias: string): User | null | undefined;
  getUser(wxid: string): User | null | undefined;
  findAccountDb(wxid: string): AccountSummaryPort | null | undefined;
  linkAccountAlias(remoteWxid: string, canonicalWxid: string, alias?: string): void;
  upsertAccountProfile(input: {
    wxid: string;
    nickname?: string;
    alias?: string;
    head?: string;
    status?: number;
  }): string;
}

export interface AccountIngestPort extends AccountSummaryPort {
  upsertSessions(inputs: UpsertSessionInput[]): void;
  upsertGroupMembers(sessWxid: string, members: StoredGroupMember[]): void;
  upsertMessagesBatch(
    accountWxid: string,
    sessWxid: string,
    messages: StoredMessage[],
    opts?: { repairMediaAndMeta?: boolean | "media_only"; repairGarbledContent?: boolean }
  ): number;
  setMetaEntries(entries: Record<string, string | undefined>): void;
  addBackupHistory(item: BackupHistoryItem): void;
}

export interface MediaResolveOptions {
  preferredDirs?: string[];
  preferredCacheDir?: string;
}

export interface MediaStoragePort {
  setExtraStorageDirs(dirs: string[]): void;
  ensureCachedFilePath(rawUrl: string, opts?: MediaResolveOptions): Promise<string | null>;
  resolveReadableLocalOrCachedFilePath(
    rawUrl: string,
    opts?: MediaResolveOptions
  ): Promise<string | null>;
  clearCache(): Promise<number>;
  getCacheBytes(): number;
}
