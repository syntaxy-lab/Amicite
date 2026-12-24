import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { getErrorMessage, mergeUniqueByKey } from "@/lib/utils";
import type { ChatMessage } from "@/types/amicite";

export interface UseDebouncedMessageSearchOptions {
  enabled: boolean;
  wxid?: string;
  query?: string;
  category?: string;
  sess?: string;
  dateStart?: string;
  dateEnd?: string;
  pageSize?: number;
  debounceMs?: number;
  loadMoreErrorToast?: boolean;
}

export function useDebouncedMessageSearch({
  enabled,
  wxid,
  query,
  category,
  sess,
  dateStart,
  dateEnd,
  pageSize = 20,
  debounceMs = 180,
  loadMoreErrorToast = true,
}: UseDebouncedMessageSearchOptions) {
  const [results, setResults] = useState<ChatMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const reqSeqRef = useRef(0);

  const trimmedQuery = (query ?? "").trim();

  useEffect(() => {
    if (!enabled || !wxid) {
      reqSeqRef.current += 1;
      setLoading(false);
      setLoadingMore(false);
      setResults([]);
      setTotal(0);
      setPage(1);
      return;
    }

    const controller = new AbortController();
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadingMore(false);

    const timer = window.setTimeout(async () => {
      setPage(1);
      try {
        const res = await api.searchMessages(wxid, {
          q: trimmedQuery || undefined,
          category,
          sess,
          dateStart,
          dateEnd,
          page: 1,
          size: pageSize,
          signal: controller.signal,
        });
        if (reqSeqRef.current === seq) {
          setResults(res.chats ?? []);
          setTotal(res.total ?? 0);
        }
      } catch {
        if (!controller.signal.aborted && reqSeqRef.current === seq) {
          setResults([]);
          setTotal(0);
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setLoading(false);
        }
      }
    }, debounceMs);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [enabled, wxid, trimmedQuery, category, sess, dateStart, dateEnd, pageSize, debounceMs]);

  const loadMore = useCallback(async () => {
    if (!enabled || !wxid || loading || loadingMore || results.length >= total) {
      return;
    }
    const seq = reqSeqRef.current;
    const nextPage = page + 1;
    setLoadingMore(true);
    try {
      const res = await api.searchMessages(wxid, {
        q: trimmedQuery || undefined,
        category,
        sess,
        dateStart,
        dateEnd,
        page: nextPage,
        size: pageSize,
      });
      if (reqSeqRef.current !== seq) return;
      const more = res.chats ?? [];
      setResults((prev) =>
        mergeUniqueByKey(prev, more, (item) => `${item.session_wxid}::${item.id}`)
      );
      setTotal(res.total ?? total);
      setPage(nextPage);
    } catch (err) {
      if (reqSeqRef.current === seq && loadMoreErrorToast) {
        toast.error(getErrorMessage(err, "加载更多搜索结果失败"));
      }
    } finally {
      if (reqSeqRef.current === seq) {
        setLoadingMore(false);
      }
    }
  }, [
    enabled,
    wxid,
    loading,
    loadingMore,
    results.length,
    total,
    page,
    trimmedQuery,
    category,
    sess,
    dateStart,
    dateEnd,
    pageSize,
    loadMoreErrorToast,
  ]);

  return {
    results,
    total,
    page,
    loading,
    loadingMore,
    loadMore,
  };
}
