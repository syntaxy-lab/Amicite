import { useCallback, useState } from "react";
import { formatUnixTime } from "@/lib/api";
import { copyTextWithToast } from "@/lib/browser";
import { getMessageSenderName } from "@/lib/utils";
import type { ChatMessage } from "@/types/amicite";

export function toggleSetMember(prev: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(prev);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}

export function formatSelectedMessagesText(
  messages: readonly ChatMessage[],
  selectedIds: ReadonlySet<string>
): { count: number; text: string } {
  const chosen = messages.filter((m) => selectedIds.has(String(m.id)));
  if (chosen.length === 0) {
    return { count: 0, text: "" };
  }
  const text = chosen
    .map((m) => `[${formatUnixTime(m.create_time)}] ${getMessageSenderName(m)}: ${m.content}`)
    .join("\n");
  return { count: chosen.length, text };
}

export function useSelection() {
  const [selectMode, setSelectMode] = useState(false);
  const [selectedMsgIds, setSelectedMsgIds] = useState<Set<string>>(() => new Set());

  const clearSelection = useCallback(() => {
    setSelectMode(false);
    setSelectedMsgIds(new Set());
  }, []);

  const toggleSelectMode = useCallback(() => {
    setSelectMode((v) => !v);
    setSelectedMsgIds(new Set());
  }, []);

  const toggleSelectMsg = useCallback((id: string) => {
    setSelectedMsgIds((prev) => toggleSetMember(prev, id));
  }, []);

  const copySelectedMessages = useCallback(
    (messages: readonly ChatMessage[]) => {
      const { count, text } = formatSelectedMessagesText(messages, selectedMsgIds);
      if (count === 0) return;
      void copyTextWithToast(text, `已复制 ${count} 条消息`);
    },
    [selectedMsgIds]
  );

  return {
    selectMode,
    selectedMsgIds,
    clearSelection,
    toggleSelectMode,
    toggleSelectMsg,
    copySelectedMessages,
  };
}
