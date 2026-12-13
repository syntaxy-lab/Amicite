import type { DatabaseSync } from "node:sqlite";
import type { StoredGroupMember, UpsertSessionInput } from "../domain/entities.js";
import { CONTACT_TYPE } from "../shared/constants.js";
import {
  formatSessionDisplayName,
  isDefinitePersonalWxid,
  isGroupWxid,
  normalizeSessionClassification,
} from "../shared/wxidClassifier.js";
import {
  normalizeWxBackupMediaUrl,
  toSafeNumber,
  type WxBackupFriendRecord,
  type WxBackupGroupMemberRecord,
  type WxBackupGroupRecord,
} from "./xbTypes.js";

export interface LoadedXbDirectoryMetadata {
  tables: Set<string>;
  friendsMap: Map<string, WxBackupFriendRecord>;
  groupsMap: Map<string, WxBackupGroupRecord>;
  groupMembersMap: Map<string, Map<string, WxBackupGroupMemberRecord>>;
}

/**
 * Load `wx_friend`, `wx_group`, and `wx_group_member` tables once from an opened `.xb` SQLite DB.
 */
export function loadXbContactsAndGroups(xbDb: DatabaseSync): LoadedXbDirectoryMetadata {
  const tableRows = xbDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  const tables = new Set(tableRows.map((r) => r.name));

  const friendsMap = new Map<string, WxBackupFriendRecord>();
  if (tables.has("wx_friend")) {
    const friendRows = xbDb
      .prepare(`
        SELECT friend_id, nickname, small_head, remark, contact_type, alias,
               country, provice, city, sex, status
        FROM wx_friend
      `)
      .all() as unknown as WxBackupFriendRecord[];
    for (const f of friendRows) {
      if (!f.friend_id) continue;
      friendsMap.set(f.friend_id, {
        ...f,
        contact_type: toSafeNumber(f.contact_type),
        sex: toSafeNumber(f.sex),
        status: toSafeNumber(f.status),
      });
    }
  }

  const groupsMap = new Map<string, WxBackupGroupRecord>();
  if (tables.has("wx_group")) {
    const gRows = xbDb
      .prepare(`
        SELECT groupid, nickName, remark, memberCount, smallHeadImgUrl, chatroomStatus, chatRoomOwner
        FROM wx_group
      `)
      .all() as Array<{
      groupid: string;
      nickName: string;
      remark: string;
      memberCount: number | bigint;
      smallHeadImgUrl: string;
      chatroomStatus: number | bigint;
      chatRoomOwner: string;
    }>;
    for (const g of gRows) {
      if (g.groupid) {
        groupsMap.set(g.groupid, {
          ...g,
          memberCount: toSafeNumber(g.memberCount),
          chatroomStatus: toSafeNumber(g.chatroomStatus),
        });
      }
    }
  }

  const groupMembersMap = new Map<string, Map<string, WxBackupGroupMemberRecord>>();
  if (tables.has("wx_group_member")) {
    const gmRows = xbDb
      .prepare(`
        SELECT groupid, member, nickname, displayName, smallHeadImgUrl, status, chatroomMemberFlag
        FROM wx_group_member
      `)
      .all() as unknown as WxBackupGroupMemberRecord[];
    for (const gm of gmRows) {
      if (!gm.groupid || !gm.member) continue;
      let byMember = groupMembersMap.get(gm.groupid);
      if (!byMember) {
        byMember = new Map<string, WxBackupGroupMemberRecord>();
        groupMembersMap.set(gm.groupid, byMember);
      }
      byMember.set(gm.member, {
        ...gm,
        status: toSafeNumber(gm.status),
        chatroomMemberFlag: toSafeNumber(gm.chatroomMemberFlag),
      });
    }
  }

  return { tables, friendsMap, groupsMap, groupMembersMap };
}

export function buildXbGroupMemberList(
  gmMap: Map<string, WxBackupGroupMemberRecord>,
  grp: WxBackupGroupRecord | undefined,
  targetWxid: string
): StoredGroupMember[] {
  return [...gmMap.values()].map((gm) => ({
    wxid: gm.member,
    nickname: gm.nickname || gm.member,
    display_name: gm.displayName || undefined,
    head:
      normalizeWxBackupMediaUrl(gm.smallHeadImgUrl, targetWxid) ||
      gm.smallHeadImgUrl ||
      undefined,
    role: grp?.chatRoomOwner && grp.chatRoomOwner === gm.member ? "owner" : "member",
  }));
}

/**
 * Build normalized `UpsertSessionInput[]` from distinct `wx_chat` session IDs and `.xb` directory maps.
 */
export function buildXbSessionInputs(params: {
  distinctChatSessions: Iterable<string>;
  targetWxid: string;
  friendsMap: Map<string, WxBackupFriendRecord>;
  groupsMap: Map<string, WxBackupGroupRecord>;
  groupMembersMap: Map<string, Map<string, WxBackupGroupMemberRecord>>;
  filterSet?: Set<string> | null;
  includeDirectoryOnlyFriends?: boolean;
}): UpsertSessionInput[] {
  const {
    distinctChatSessions,
    targetWxid,
    friendsMap,
    groupsMap,
    groupMembersMap,
    filterSet = null,
    includeDirectoryOnlyFriends = false,
  } = params;

  const sessionInputs: UpsertSessionInput[] = [];
  const knownSessionIds = new Set<string>();

  for (const rawSess of distinctChatSessions) {
    const sessWxid = rawSess.trim();
    if (!sessWxid || (filterSet && !filterSet.has(sessWxid)) || knownSessionIds.has(sessWxid)) {
      continue;
    }
    knownSessionIds.add(sessWxid);

    const grp = groupsMap.get(sessWxid);
    const fr = friendsMap.get(sessWxid);
    const gmMap = groupMembersMap.get(sessWxid);
    const hasGroupMeta = Boolean(grp) || Boolean(gmMap && gmMap.size > 0);
    const classified = normalizeSessionClassification({
      wxid: sessWxid,
      isgroup: !isDefinitePersonalWxid(sessWxid) && (isGroupWxid(sessWxid) || hasGroupMeta),
      contact_type: grp
        ? grp.chatroomStatus === 1
          ? CONTACT_TYPE.QUIT_GROUP
          : CONTACT_TYPE.GROUP
        : fr?.contact_type,
      isquit: Boolean(grp?.chatroomStatus === 1),
      alias: fr?.alias,
      gender: fr?.sex || 0,
      hasGroupMeta,
    });
    const isgroup = classified.isgroup;
    const displayNick = formatSessionDisplayName({
      talker: sessWxid,
      rawNick: isgroup ? grp?.nickName || fr?.nickname : fr?.nickname,
      matchedNickname: fr?.nickname,
      matchedRemark: isgroup ? grp?.remark || fr?.remark : fr?.remark,
      matchedWxid: sessWxid,
      isgroup,
    });
    const members: StoredGroupMember[] | undefined =
      isgroup && gmMap ? buildXbGroupMemberList(gmMap, grp, targetWxid) : undefined;
    const rawHead = isgroup ? grp?.smallHeadImgUrl || fr?.small_head : fr?.small_head;
    const smallHead = normalizeWxBackupMediaUrl(rawHead, targetWxid) || (rawHead || "").trim();
    const region = [fr?.country, fr?.provice, fr?.city].filter(Boolean).join(" ").trim();

    sessionInputs.push({
      wxid: sessWxid,
      nickname: displayNick,
      remark: (isgroup ? grp?.remark || fr?.remark : fr?.remark) || undefined,
      small_head: smallHead || undefined,
      alias: fr?.alias || undefined,
      contact_type: classified.contact_type,
      isgroup,
      isquit: classified.isquit,
      gender: fr?.sex || 0,
      region: region || undefined,
      gateway_member_count: isgroup ? grp?.memberCount || members?.length || 0 : 2,
      members,
    });
  }

  if (includeDirectoryOnlyFriends) {
    for (const fr of friendsMap.values()) {
      if (fr.friend_id === targetWxid) continue;
      if (knownSessionIds.has(fr.friend_id)) continue;
      if (filterSet && !filterSet.has(fr.friend_id)) continue;
      knownSessionIds.add(fr.friend_id);

      const grp = groupsMap.get(fr.friend_id);
      const gmMap = groupMembersMap.get(fr.friend_id);
      const hasGroupMeta = Boolean(grp) || Boolean(gmMap && gmMap.size > 0);
      const classified = normalizeSessionClassification({
        wxid: fr.friend_id,
        isgroup:
          !isDefinitePersonalWxid(fr.friend_id) &&
          (isGroupWxid(fr.friend_id) || hasGroupMeta),
        contact_type: grp
          ? grp.chatroomStatus === 1
            ? CONTACT_TYPE.QUIT_GROUP
            : CONTACT_TYPE.GROUP
          : fr.contact_type,
        isquit: Boolean(grp?.chatroomStatus === 1),
        alias: fr.alias,
        gender: fr.sex || 0,
        hasGroupMeta,
      });
      const isgroup = classified.isgroup;
      const region = [fr.country, fr.provice, fr.city].filter(Boolean).join(" ").trim();
      const rawHead = isgroup ? grp?.smallHeadImgUrl || fr.small_head : fr.small_head;
      sessionInputs.push({
        wxid: fr.friend_id,
        nickname: (isgroup ? grp?.nickName : undefined) || fr.nickname || fr.friend_id,
        remark: ((isgroup ? grp?.remark : undefined) || fr.remark) || undefined,
        small_head:
          normalizeWxBackupMediaUrl(rawHead, targetWxid) || rawHead || undefined,
        alias: fr.alias || undefined,
        contact_type: classified.contact_type,
        isgroup,
        isquit: classified.isquit,
        gender: fr.sex || 0,
        region: region || undefined,
        gateway_member_count: isgroup ? grp?.memberCount || gmMap?.size || 0 : 2,
      });
    }
  }

  return sessionInputs;
}
