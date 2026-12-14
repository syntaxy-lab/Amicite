import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import {
  ACCOUNT_COUNT_STORAGE_KEY,
  ACCOUNT_UNLOCKED_EVENT,
  API_CODE,
  ARCHIVE_IMPORT_PROGRESS_EVENT,
  BRAND_NAME,
  TASK_STATUS,
  THEME_STORAGE_KEY,
  WXBACKUP_IMPORT_COMPLETED_EVENT,
  type ThemeMode,
} from "@/lib/constants";
import type { AppRoute } from "@/lib/router";
import type {
  AppVersionResponse,
  ArchiveImportProgressEvent,
  BackupProgressSseEvent,
  WxAccount,
} from "@/types/amicite";

export { ARCHIVE_IMPORT_PROGRESS_EVENT };

export function useThemePreference() {
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === "light" || saved === "dark" || saved === "system") {
        return saved;
      }
    } catch {
      // ignore storage errors
    }
    return "system";
  });
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    } catch {
      return false;
    }
  });
  const darkMode = themeMode === "system" ? systemDark : themeMode === "dark";

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const update = () => setSystemDark(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", darkMode);
    root.style.colorScheme = darkMode ? "dark" : "light";
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // ignore storage errors
    }
  }, [darkMode, themeMode]);

  return { themeMode, setThemeMode, darkMode };
}

export function useDocumentTitleSync(
  page: AppRoute["page"],
  resolvedChatAccount: WxAccount | null
) {
  useEffect(() => {
    if (page === "logs") {
      document.title = `运行日志 · ${BRAND_NAME}`;
    } else if (page === "setting") {
      document.title = `系统设置 · ${BRAND_NAME}`;
    } else if (page === "help") {
      document.title = `帮助指南 · ${BRAND_NAME}`;
    } else if (page === "chat" && resolvedChatAccount) {
      document.title = `${resolvedChatAccount.nickname || resolvedChatAccount.wxid} · ${BRAND_NAME}`;
    } else {
      document.title = BRAND_NAME;
    }
  }, [page, resolvedChatAccount]);
}

interface UseAccountBootstrapAndEventsOptions {
  fetchAccounts: (opts?: { silent?: boolean; forceRefresh?: boolean }) => Promise<void>;
  setAccounts: Dispatch<SetStateAction<WxAccount[]>>;
  setListLoading: Dispatch<SetStateAction<boolean>>;
  setListReady: Dispatch<SetStateAction<boolean>>;
  setVersionInfo: Dispatch<SetStateAction<AppVersionResponse | null>>;
  setDeviceName: Dispatch<SetStateAction<string>>;
  setChatRefreshSignal: Dispatch<SetStateAction<number>>;
}

export function useAccountBootstrapAndEvents({
  fetchAccounts,
  setAccounts,
  setListLoading,
  setListReady,
  setVersionInfo,
  setDeviceName,
  setChatRefreshSignal,
}: UseAccountBootstrapAndEventsOptions) {
  const shownNoticeIdsRef = useRef<Set<string>>(new Set());

  const showNoticeOnce = useCallback(
    (notice?: { id?: string; level?: "warning" | "info"; title?: string; message?: string }) => {
      if (!notice?.id || !notice.title) return;
      if (shownNoticeIdsRef.current.has(notice.id)) return;
      const storageKey = "amicite_seen_notices";
      try {
        const raw = localStorage.getItem(storageKey);
        const list = raw ? (JSON.parse(raw) as string[]) : [];
        if (Array.isArray(list) && list.includes(notice.id)) {
          shownNoticeIdsRef.current.add(notice.id);
          return;
        }
        const next = [...(Array.isArray(list) ? list : []), notice.id].slice(-20);
        localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      shownNoticeIdsRef.current.add(notice.id);
      const ack = () => {
        if (notice.id) {
          void api.ackNotice(notice.id).catch(() => null);
        }
      };
      if (notice.level === "info") {
        toast.info(notice.title, {
          description: notice.message,
          duration: 10000,
          onAutoClose: ack,
          onDismiss: ack,
        });
      } else {
        toast.warning(notice.title, {
          description: notice.message,
          duration: 12000,
          onAutoClose: ack,
          onDismiss: ack,
        });
      }
      ack();
    },
    []
  );

  useEffect(() => {
    const bootstrap = async () => {
      setListLoading(true);
      try {
        const res = await api.getBootstrap();
        if (res.code === API_CODE.OK) {
          setVersionInfo({ code: res.code, msg: res.msg, version: res.version });
          setDeviceName(res.device?.device_name || "");
          showNoticeOnce(res.notice);
          const list = res.users ?? [];
          setAccounts(list);
          try {
            localStorage.setItem(ACCOUNT_COUNT_STORAGE_KEY, String(list.length));
          } catch {
            // ignore storage failure
          }
        }
      } catch {
        toast.error("初始化应用数据失败");
      } finally {
        setListLoading(false);
        setListReady(true);
      }
    };
    void bootstrap();
  }, [
    showNoticeOnce,
    setAccounts,
    setDeviceName,
    setListLoading,
    setListReady,
    setVersionInfo,
  ]);

  const [sseEpoch, setSseEpoch] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUnlocked = () => {
      setSseEpoch((n) => n + 1);
      void fetchAccounts({ silent: true });
    };
    window.addEventListener(ACCOUNT_UNLOCKED_EVENT, onUnlocked);
    return () => window.removeEventListener(ACCOUNT_UNLOCKED_EVENT, onUnlocked);
  }, [fetchAccounts]);

  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    let refreshTimer: number | null = null;
    let refreshTimerDelay = Infinity;
    const scheduleRefresh = (delayMs = 250) => {
      if (refreshTimer !== null) {
        if (delayMs >= refreshTimerDelay) return;
        window.clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      refreshTimerDelay = delayMs;
      if (delayMs <= 0) {
        refreshTimerDelay = Infinity;
        void fetchAccounts({ silent: true });
        return;
      }
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        refreshTimerDelay = Infinity;
        void fetchAccounts({ silent: true });
      }, delayMs);
    };

    let hasConnectedOnce = false;
    const es = new EventSource("/api/events/stream");
    es.onmessage = (ev) => {
      try {
        const evt = JSON.parse(ev.data) as {
          type?: string;
          wxid?: string;
          reason?: string;
          id?: string;
          level?: "warning" | "info";
          title?: string;
          message?: string;
        };
        if (evt.type === "notice") {
          showNoticeOnce(evt);
          return;
        }
        if (evt.type === "connected") {
          if (hasConnectedOnce) {
            scheduleRefresh(250);
            setChatRefreshSignal((n) => n + 1);
          }
          hasConnectedOnce = true;
          return;
        }
        if (evt.type === "archive_import_progress") {
          const progressEvt = evt as unknown as ArchiveImportProgressEvent;
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent<ArchiveImportProgressEvent>(ARCHIVE_IMPORT_PROGRESS_EVENT, {
                detail: progressEvt,
              })
            );
          }
          if (progressEvt.status === "completed" || progressEvt.status === "error") {
            scheduleRefresh(0);
            if (progressEvt.status === "completed") {
              setChatRefreshSignal((n) => n + 1);
            }
          }
          return;
        }
        if (evt.type === "backup_progress") {
          const bp = evt as unknown as BackupProgressSseEvent;
          if (bp.wxid) {
            setAccounts((prev) => {
              let changed = false;
              const next = prev.map((item) => {
                if (item.wxid !== bp.wxid) return item;
                changed = true;
                return {
                  ...item,
                  backup_status:
                    typeof bp.status === "number" ? bp.status : item.backup_status,
                  backup_stage:
                    typeof bp.stage === "string" ? bp.stage : item.backup_stage,
                  remote_phase:
                    typeof bp.remote_phase === "string" ? bp.remote_phase : item.remote_phase,
                  backup_proc:
                    typeof bp.proc === "number" ? bp.proc : item.backup_proc,
                  stage_fetch_proc:
                    typeof bp.stage_fetch_proc === "number"
                      ? bp.stage_fetch_proc
                      : item.stage_fetch_proc,
                  stage_transfer_proc:
                    typeof bp.stage_transfer_proc === "number"
                      ? bp.stage_transfer_proc
                      : item.stage_transfer_proc,
                  stage_parse_proc:
                    typeof bp.stage_parse_proc === "number"
                      ? bp.stage_parse_proc
                      : item.stage_parse_proc,
                  stage_sync_proc:
                    typeof bp.stage_sync_proc === "number"
                      ? bp.stage_sync_proc
                      : item.stage_sync_proc,
                  stage_index_proc:
                    typeof bp.stage_index_proc === "number"
                      ? bp.stage_index_proc
                      : item.stage_index_proc,
                  backup_msg:
                    typeof bp.msg === "string" ? bp.msg : item.backup_msg,
                  speed_bps:
                    typeof bp.speed_bps === "number" ? bp.speed_bps : item.speed_bps,
                  eta_ms:
                    typeof bp.eta_ms === "number" ? bp.eta_ms : item.eta_ms,
                  backup_sessions_count:
                    typeof bp.session_count === "number" && bp.session_count > 0
                      ? bp.session_count
                      : item.backup_sessions_count,
                  backup_messages_count:
                    typeof bp.message_count === "number" && bp.message_count > 0
                      ? bp.message_count
                      : item.backup_messages_count,
                  last_size:
                    typeof bp.size_bytes === "number" && bp.size_bytes > 0
                      ? bp.size_bytes
                      : item.last_size,
                };
              });
              return changed ? next : prev;
            });
          }
          if (bp.status === TASK_STATUS.RUNNING) {
            scheduleRefresh(2000);
          } else {
            scheduleRefresh(0);
            if (bp.status === TASK_STATUS.COMPLETED) {
              setChatRefreshSignal((n) => n + 1);
            }
          }
          return;
        }
        if (evt.type === "account_changed" || evt.type === "restore_progress") {
          if (
            evt.type === "account_changed" &&
            evt.wxid &&
            (evt.reason === "logged_out" || evt.reason === "disconnected")
          ) {
            const nextConn =
              evt.reason === "logged_out" ? "offline" : "reauth_required";
            setAccounts((prev) =>
              prev.map((item) =>
                item.wxid === evt.wxid
                  ? {
                      ...item,
                      status: 0,
                      conn_state: nextConn,
                      backup_status:
                        item.backup_stage === "wxbackup_import"
                          ? item.backup_status
                          : 0,
                      restore_status: 0,
                    }
                  : item
              )
            );
          }
          scheduleRefresh(evt.type === "account_changed" ? 0 : 250);
          if (
            evt.type === "account_changed" &&
            (evt.reason === "backup_completed" || evt.reason === "wxbackup_import_completed")
          ) {
            setChatRefreshSignal((n) => n + 1);
            if (evt.reason === "wxbackup_import_completed" && typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent(WXBACKUP_IMPORT_COMPLETED_EVENT, {
                  detail: { wxid: evt.wxid },
                })
              );
            }
          }
        }
      } catch {
        // ignore malformed sse chunk
      }
    };

    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      es.close();
    };
  }, [fetchAccounts, setAccounts, setChatRefreshSignal, showNoticeOnce, sseEpoch]);
}
