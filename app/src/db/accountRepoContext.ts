import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type { RawMessageRow } from "./helpers.js";
import type { StoredMessage } from "./types.js";

export interface KeywordSearchFilter {
  useFts: boolean;
  clause: string;
  params: SQLInputValue[];
}

export interface SessionRowSummary {
  wxid: string;
  nickname: string;
  remark: string;
  small_head: string;
  alias: string;
  contact_type: number;
  isgroup: number;
  isquit: number;
  gender: number;
  region: string;
  signature: string;
  pinned: number;
  member_count: number;
  msg_count: number;
  gateway_total: number;
  size_bytes: number;
  first_msg_time: number;
  last_msg_time: number;
  last_msg_content: string;
  last_msg_type: number;
  starred_count: number;
}

/**
 * Shared database execution and row-hydration context passed to AccountDb
 * repository modules so queries and mutations stay decoupled from the facade.
 */
export interface AccountRepoContext {
  readonly db: DatabaseSync;
  stmt(sql: string): StatementSync;
  createRowHydrator(): (row: RawMessageRow) => StoredMessage;
  bumpDataVersion(): number;
  isBulkIngestActive?(): boolean;
  markBulkIngestDirty?(): void;
  hasBulkLegacyShortIds?(): boolean;
  hasBulkCanonicalIds?(): boolean;
  markBulkLegacyShortIdSeen?(): void;
  markBulkCanonicalIdSeen?(): void;
  getMetaNumber(key: string): number;
  setMetaNumber(key: string, val: number): void;
  buildKeywordSearchClause(
    keyword: string,
    extraLikeColumns?: string[]
  ): KeywordSearchFilter;
  safeParseStringArray(raw: string | null | undefined): string[];
  activeSessionSql: string;
  enrichedSpeakSelectSql: string;
  enrichedSpeakJoinSql: string;
}
