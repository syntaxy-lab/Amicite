import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import {
  classifyContactGroup,
  clipVisibleContactSections,
  groupContactsByAlphabet,
  scrollToContactLetterElement,
  type ContactCategoryKey,
  type LetterGroup,
} from "@/lib/contactIndex";
import type { ChatSubTab } from "@/lib/router";
import { useDownwardScrollLoad } from "@/lib/useDownwardScrollLoad";
import type { ContactItem } from "@/types/amicite";

interface UseContactsDirectoryOptions {
  accountWxid: string;
  tab: ChatSubTab;
  refreshSignal: number;
}

export function useContactsDirectory({
  accountWxid,
  tab,
  refreshSignal,
}: UseContactsDirectoryOptions) {
  const [contacts, setContacts] = useState<ContactItem[]>([]);
  const [loadingContacts, setLoadingContacts] = useState(false);
  const [contactsLoaded, setContactsLoaded] = useState(false);
  const [contactsViewportEl, setContactsViewportEl] = useState<HTMLDivElement | null>(null);
  const [contactsSentinelEl, setContactsSentinelEl] = useState<HTMLDivElement | null>(null);
  const [contactQuery, setContactQuery] = useState("");
  const [contactRenderLimit, setContactRenderLimit] = useState(80);
  const [selectedContact, setSelectedContact] = useState<ContactItem | null>(null);
  const [expandedContactGroup, setExpandedContactGroup] =
    useState<ContactCategoryKey | null>("personal");
  const [activeContactLetter, setActiveContactLetter] = useState<string | null>(null);

  const contactsReqSeqRef = useRef(0);
  const contactsLoadedRef = useRef(false);
  const prevContactsRefreshSignalRef = useRef(refreshSignal);
  const contactsScrollRef = useRef<HTMLDivElement | null>(null);

  const setContactsViewportRef = useCallback((el: HTMLDivElement | null) => {
    contactsScrollRef.current = el;
    setContactsViewportEl(el);
  }, []);

  const loadContacts = useCallback(async () => {
    const seq = ++contactsReqSeqRef.current;
    setLoadingContacts(true);
    try {
      const pageSize = 500;
      const byWxid = new Map<string, ContactItem>();
      let page = 1;
      let total = 0;
      while (page <= 100) {
        const res = await api.getFriendList(accountWxid, 0, page, pageSize);
        if (contactsReqSeqRef.current !== seq) return;
        const batch = res.friends ?? [];
        total = res.total ?? batch.length;
        for (const item of batch) {
          byWxid.set(item.wxid, item);
        }
        if (batch.length === 0 || batch.length < pageSize || byWxid.size >= total) break;
        page += 1;
      }
      const allContacts = [...byWxid.values()];
      setContacts(allContacts);
      setSelectedContact((prev) =>
        prev && allContacts.some((c) => c.wxid === prev.wxid)
          ? prev
          : allContacts[0] ?? null
      );
      contactsLoadedRef.current = true;
      setContactsLoaded(true);
    } catch {
      if (contactsReqSeqRef.current === seq) {
        contactsLoadedRef.current = true;
        setContactsLoaded(true);
        toast.error("加载通讯录失败");
      }
    } finally {
      if (contactsReqSeqRef.current === seq) {
        setLoadingContacts(false);
      }
    }
  }, [accountWxid]);

  useEffect(() => {
    if (prevContactsRefreshSignalRef.current !== refreshSignal) {
      prevContactsRefreshSignalRef.current = refreshSignal;
      contactsLoadedRef.current = false;
      setContactsLoaded(false);
    }
    if (tab === "addressBook" && !contactsLoadedRef.current) {
      void loadContacts();
    }
  }, [tab, loadContacts, refreshSignal]);

  const filteredContacts = useMemo(() => {
    const kw = contactQuery.trim().toLowerCase();
    if (!kw) return contacts;
    return contacts.filter(
      (c) =>
        (c.remark ?? "").toLowerCase().includes(kw) ||
        (c.nickname ?? "").toLowerCase().includes(kw) ||
        (c.alias ?? "").toLowerCase().includes(kw) ||
        (c.company ?? "").toLowerCase().includes(kw) ||
        c.wxid.toLowerCase().includes(kw)
    );
  }, [contacts, contactQuery]);

  const contactCategorySections = useMemo(() => {
    const buckets: Record<ContactCategoryKey, ContactItem[]> = {
      personal: [],
      wecom: [],
      group: [],
      official: [],
    };
    for (const c of filteredContacts) {
      buckets[classifyContactGroup(c)].push(c);
    }
    const defs: Array<{
      key: ContactCategoryKey;
      label: string;
      unit: string;
      letterGroups: Array<LetterGroup<ContactItem>>;
      total: number;
    }> = [
      {
        key: "personal",
        label: "联系人",
        unit: "人",
        total: buckets.personal.length,
        letterGroups: groupContactsByAlphabet(buckets.personal),
      },
      {
        key: "wecom",
        label: "企业微信",
        unit: "人",
        total: buckets.wecom.length,
        letterGroups: groupContactsByAlphabet(buckets.wecom),
      },
      {
        key: "group",
        label: "群聊",
        unit: "个",
        total: buckets.group.length,
        letterGroups: groupContactsByAlphabet(buckets.group),
      },
      {
        key: "official",
        label: "公众号",
        unit: "个",
        total: buckets.official.length,
        letterGroups: groupContactsByAlphabet(buckets.official),
      },
    ];
    return defs.filter((d) => d.total > 0);
  }, [filteredContacts]);

  useEffect(() => {
    setContactRenderLimit(80);
    setActiveContactLetter(null);
  }, [contactQuery, accountWxid]);

  const activeExpandedContactGroup = useMemo<ContactCategoryKey | null>(() => {
    if (expandedContactGroup === null) return null;
    if (contactCategorySections.some((sec) => sec.key === expandedContactGroup)) {
      return expandedContactGroup;
    }
    return contactCategorySections[0]?.key ?? null;
  }, [expandedContactGroup, contactCategorySections]);

  const expandedContactSection = useMemo(
    () =>
      activeExpandedContactGroup
        ? contactCategorySections.find((sec) => sec.key === activeExpandedContactGroup) ?? null
        : null,
    [contactCategorySections, activeExpandedContactGroup]
  );

  const availableContactLetters = useMemo(() => {
    const set = new Set<string>();
    if (!expandedContactSection) return set;
    for (const lg of expandedContactSection.letterGroups) {
      set.add(lg.letter);
    }
    return set;
  }, [expandedContactSection]);

  const visibleContactSections = useMemo(
    () =>
      clipVisibleContactSections<ContactItem>(
        contactCategorySections,
        activeExpandedContactGroup,
        expandedContactSection,
        contactRenderLimit
      ),
    [
      contactCategorySections,
      activeExpandedContactGroup,
      expandedContactSection,
      contactRenderLimit,
    ]
  );

  const loadMoreContacts = useCallback(() => {
    setContactRenderLimit((prev) => prev + 80);
  }, []);

  useDownwardScrollLoad({
    viewportEl: contactsViewportEl,
    sentinelEl: contactsSentinelEl,
    enabled: tab === "addressBook" && visibleContactSections.hasMore,
    thresholdPx: 260,
    recheckKey: `${contactRenderLimit}:${contactQuery}:${activeExpandedContactGroup ?? "none"}`,
    onLoadMore: loadMoreContacts,
  });

  const handleToggleCategoryCollapse = useCallback(
    (key: ContactCategoryKey, open: boolean) => {
      setExpandedContactGroup(open ? key : null);
      setContactRenderLimit(80);
      setActiveContactLetter(null);
      if (contactsScrollRef.current) {
        contactsScrollRef.current.scrollTop = 0;
      }
    },
    []
  );

  const jumpToContactLetter = useCallback(
    (letter: string) => {
      const container = contactsScrollRef.current;
      if (!container || !expandedContactSection) return;
      if (!expandedContactSection.letterGroups.some((lg) => lg.letter === letter)) return;
      if (scrollToContactLetterElement(container, expandedContactSection.key, letter)) {
        setActiveContactLetter(letter);
        return;
      }
      setContactRenderLimit((prev) => Math.max(prev, expandedContactSection.total));
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const c = contactsScrollRef.current;
          if (c && scrollToContactLetterElement(c, expandedContactSection.key, letter)) {
            setActiveContactLetter(letter);
          }
        });
      });
    },
    [expandedContactSection]
  );

  return {
    contacts,
    filteredContactsCount: filteredContacts.length,
    loadingContacts,
    contactsLoaded,
    contactQuery,
    setContactQuery,
    visibleContactSections,
    activeExpandedContactGroup,
    handleToggleCategoryCollapse,
    selectedContact,
    setSelectedContact,
    availableContactLetters,
    activeContactLetter,
    jumpToContactLetter,
    loadMoreContacts,
    setContactsViewportRef,
    setContactsSentinelEl,
    loadContacts,
  };
}
