import { isGroupSession, isOfficialSession, isWecomContact } from "./utils.js";
import type { ContactItem } from "../types/amicite.js";

export const CONTACT_INDEX_LETTERS = [
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "I",
  "J",
  "K",
  "L",
  "M",
  "N",
  "O",
  "P",
  "Q",
  "R",
  "S",
  "T",
  "U",
  "V",
  "W",
  "X",
  "Y",
  "Z",
  "#",
] as const;

export type ContactCategoryKey = "personal" | "wecom" | "group" | "official";

const PINYIN_COLLATOR = new Intl.Collator("zh-Hans-CN", { sensitivity: "base" });

// 标准汉语拼音首字母锚点（无 I/U/V 声母）
const PINYIN_ANCHORS: ReadonlyArray<readonly [string, string]> = [
  ["A", "阿"],
  ["B", "芭"],
  ["C", "擦"],
  ["D", "搭"],
  ["E", "蛾"],
  ["F", "发"],
  ["G", "噶"],
  ["H", "哈"],
  ["J", "击"],
  ["K", "喀"],
  ["L", "垃"],
  ["M", "妈"],
  ["N", "拿"],
  ["O", "哦"],
  ["P", "啪"],
  ["Q", "期"],
  ["R", "然"],
  ["S", "撒"],
  ["T", "塌"],
  ["W", "挖"],
  ["X", "昔"],
  ["Y", "压"],
  ["Z", "匝"],
];

// 常见姓氏及多音字首字母修正
const POLYPHONE_INITIALS: Record<string, string> = {
  沈: "S",
  曾: "Z",
  单: "S",
  解: "X",
  区: "O",
  查: "Z",
  仇: "Q",
  朴: "P",
  翟: "Z",
  折: "S",
  繁: "P",
  盖: "G",
  乐: "Y",
  万: "W",
  纪: "J",
  尉: "Y",
  任: "R",
  华: "H",
  缪: "M",
  种: "C",
  阚: "K",
  贾: "J",
  宿: "S",
  乜: "N",
  秘: "B",
  冼: "X",
  召: "S",
  重: "C",
  长: "C",
  藏: "Z",
  称: "C",
  朝: "C",
  传: "C",
  都: "D",
  广: "G",
  哈: "H",
  盛: "S",
  兴: "X",
  行: "X",
  殷: "Y",
  应: "Y",
  仔: "Z",
};

export function getContactDisplayName(c: Pick<ContactItem, "remark" | "nickname" | "wxid">): string {
  return (c.remark || c.nickname || c.wxid || "").trim();
}

export function getContactInitialLetter(name: string, pyinitial?: string): string {
  const pyFirst = (pyinitial ?? "").trim()[0]?.toUpperCase();
  if (pyFirst && /^[A-Z]$/.test(pyFirst)) {
    return pyFirst;
  }

  const ch = name.trim()[0] ?? "";
  if (!ch) return "#";
  if (/^[a-zA-Z]$/.test(ch)) {
    return ch.toUpperCase();
  }
  if (POLYPHONE_INITIALS[ch]) {
    return POLYPHONE_INITIALS[ch];
  }
  if (!/[\u4e00-\u9fff]/.test(ch)) {
    return "#";
  }

  let matched = "#";
  for (const [letter, anchor] of PINYIN_ANCHORS) {
    if (PINYIN_COLLATOR.compare(ch, anchor) >= 0) {
      matched = letter;
    } else {
      break;
    }
  }
  return matched;
}

export function classifyContactGroup(
  c: Pick<ContactItem, "wxid" | "alias" | "contact_type" | "isgroup" | "company">
): ContactCategoryKey {
  if (isGroupSession(c)) {
    return "group";
  }
  if (isOfficialSession(c)) {
    return "official";
  }
  if (isWecomContact(c)) {
    return "wecom";
  }
  return "personal";
}

export interface LetterGroup<T> {
  letter: string;
  items: T[];
}

export function groupContactsByAlphabet<T extends Pick<ContactItem, "remark" | "nickname" | "wxid" | "pyinitial">>(
  items: T[]
): Array<LetterGroup<T>> {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const name = getContactDisplayName(item);
    const letter = getContactInitialLetter(name, item.pyinitial);
    const list = buckets.get(letter) ?? [];
    list.push(item);
    buckets.set(letter, list);
  }

  const result: Array<LetterGroup<T>> = [];
  for (const letter of CONTACT_INDEX_LETTERS) {
    const list = buckets.get(letter);
    if (!list || list.length === 0) continue;
    list.sort((a, b) =>
      PINYIN_COLLATOR.compare(getContactDisplayName(a), getContactDisplayName(b))
    );
    result.push({ letter, items: list });
  }
  return result;
}

export interface ContactCategorySection<T = ContactItem> {
  key: ContactCategoryKey;
  label: string;
  unit: string;
  letterGroups: Array<LetterGroup<T>>;
  total: number;
}

/** Clip visible alphabetical letter groups inside the currently expanded contact category. */
export function clipVisibleContactSections<T>(
  contactCategorySections: Array<ContactCategorySection<T>>,
  activeExpandedContactGroup: ContactCategoryKey | null,
  expandedContactSection: ContactCategorySection<T> | null,
  limit: number
): { sections: Array<ContactCategorySection<T>>; hasMore: boolean } {
  let remaining = limit;
  let renderedCount = 0;
  const sections = contactCategorySections.map((sec) => {
    if (sec.key !== activeExpandedContactGroup) {
      return { ...sec, letterGroups: [] as Array<LetterGroup<T>> };
    }
    const clippedGroups: Array<LetterGroup<T>> = [];
    for (const lg of sec.letterGroups) {
      if (remaining <= 0) break;
      if (lg.items.length <= remaining) {
        clippedGroups.push(lg);
        remaining -= lg.items.length;
        renderedCount += lg.items.length;
      } else {
        clippedGroups.push({ letter: lg.letter, items: lg.items.slice(0, remaining) });
        renderedCount += remaining;
        remaining = 0;
        break;
      }
    }
    return { ...sec, letterGroups: clippedGroups };
  });
  const totalInExpanded = expandedContactSection?.total ?? 0;
  return { sections, hasMore: renderedCount < totalInExpanded };
}

/** Smooth-scroll a contacts viewport to an alphabetical group accounting for sticky section headers. */
export function scrollToContactLetterElement(
  container: HTMLDivElement,
  sectionKey: ContactCategoryKey,
  letter: string
): boolean {
  const sectionEl = container.querySelector<HTMLElement>(
    `[data-contact-section="${sectionKey}"]`
  );
  const target = sectionEl?.querySelector<HTMLElement>(
    `[data-contact-letter="${letter}"]`
  );
  if (!target || !sectionEl) return false;
  const stickyHeader = sectionEl.querySelector<HTMLElement>("[data-contact-sticky-header]");
  const stickyHeight = stickyHeader?.offsetHeight ?? 0;
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const nextTop = container.scrollTop + (targetRect.top - containerRect.top) - stickyHeight;
  container.scrollTo({ top: Math.max(0, nextTop), behavior: "smooth" });
  return true;
}
