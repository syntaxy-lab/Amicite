import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  useAccountBootstrapAndEvents,
  useDocumentTitleSync,
  useThemePreference,
} from "@/hooks/useAppEnvironment";
import { api } from "@/lib/api";
import {
  ACCOUNT_COUNT_STORAGE_KEY,
  ACCOUNT_UNLOCKED_EVENT,
  API_CODE,
  NEED_PWD_EVENT,
} from "@/lib/constants";
import { type ChatSubTab, useAppRouter } from "@/lib/router";
import { getErrorMessage } from "@/lib/utils";
import type {
  AppVersionResponse,
  LoginModalTarget,
  NavTab,
  PasswordDialogState,
  WxAccount,
} from "@/types/amicite";

const UNLOCK_KEY_PREFIX = "amicite-unlocked:";

export function isAccountUnlocked(wxid: string): boolean {
  try {
    return sessionStorage.getItem(`${UNLOCK_KEY_PREFIX}${wxid}`) === "1";
  } catch {
    return false;
  }
}

export function setAccountUnlocked(wxid: string, unlocked: boolean): void {
  try {
    const key = `${UNLOCK_KEY_PREFIX}${wxid}`;
    if (unlocked) sessionStorage.setItem(key, "1");
    else sessionStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

export type { PasswordDialogState };

export function useAppController() {
  const { route, navigate } = useAppRouter();
  const routeRef = useRef(route);
  routeRef.current = route;
  const activeTab: NavTab = route.page === "chat" ? "backup" : route.page;
  const [accounts, setAccounts] = useState<WxAccount[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listReady, setListReady] = useState(false);

  const [versionInfo, setVersionInfo] = useState<AppVersionResponse | null>(null);
  const [deviceName, setDeviceName] = useState<string>("");

  const { themeMode, setThemeMode, darkMode } = useThemePreference();

  const [loginOpen, setLoginOpen] = useState(false);
  const [loginTarget, setLoginTarget] = useState<LoginModalTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WxAccount | null>(null);
  const [backupTarget, setBackupTarget] = useState<WxAccount | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<WxAccount | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [importDialogPath, setImportDialogPath] = useState("");
  const [importDialogAutoScan, setImportDialogAutoScan] = useState(false);
  const [chatRefreshSignal, setChatRefreshSignal] = useState(0);
  const [unlockTick, setUnlockTick] = useState(0);
  const [keptChatWxid, setKeptChatWxid] = useState<string | null>(() =>
    route.page === "chat" ? route.wxid : null
  );
  const [lastChatSubTab, setLastChatSubTab] = useState<ChatSubTab>(() =>
    route.page === "chat" ? route.subTab : "messages"
  );
  const lastSessionByWxidRef = useRef<Record<string, string | undefined>>({});
  const fetchReqSeqRef = useRef(0);
  const inFlightNormalFetchRef = useRef<Promise<void> | null>(null);
  const lastNormalFetchDoneAtRef = useRef(0);
  const lastPrewarmAtByKeyRef = useRef<Record<string, number>>({});
  const [pwdDialog, setPwdDialog] = useState<PasswordDialogState>({
    open: false,
    account: null,
    purpose: "chat",
  });

  const resolvedChatAccount = useMemo(() => {
    if (route.page !== "chat") return null;
    return accounts.find((a) => a.wxid === route.wxid) ?? null;
  }, [accounts, route]);

  const chatUnlocked = useMemo(() => {
    void unlockTick;
    if (!resolvedChatAccount) return false;
    return !resolvedChatAccount.have_pwd || isAccountUnlocked(resolvedChatAccount.wxid);
  }, [resolvedChatAccount, unlockTick]);

  useEffect(() => {
    if (route.page === "chat" && resolvedChatAccount && chatUnlocked) {
      setKeptChatWxid(resolvedChatAccount.wxid);
      setLastChatSubTab(route.subTab);
      if (route.subTab === "messages" && route.sessionWxid) {
        lastSessionByWxidRef.current[resolvedChatAccount.wxid] = route.sessionWxid;
      }
    }
  }, [route, resolvedChatAccount, chatUnlocked]);

  const keptChatAccount = useMemo(() => {
    void unlockTick;
    if (!keptChatWxid) return null;
    const found = accounts.find((a) => a.wxid === keptChatWxid);
    if (!found) return null;
    if (found.have_pwd && !isAccountUnlocked(found.wxid)) return null;
    return found;
  }, [accounts, keptChatWxid, unlockTick]);

  const isChatViewVisible =
    route.page === "chat" && Boolean(resolvedChatAccount) && chatUnlocked;
  const activeRenderChatAccount = isChatViewVisible
    ? resolvedChatAccount
    : keptChatAccount;

  useDocumentTitleSync(route.page, resolvedChatAccount);

  useEffect(() => {
    const onNeedPwd = (evt: Event) => {
      const detail = (evt as CustomEvent<{ wxid?: string }>).detail;
      const targetWxid = detail?.wxid;
      if (!targetWxid) return;
      setAccountUnlocked(targetWxid, false);
      setUnlockTick((n) => n + 1);
      const acc = accounts.find((a) => a.wxid === targetWxid);
      if (acc) {
        setPwdDialog({
          open: true,
          account: acc,
          purpose: routeRef.current.page === "chat" ? "chat" : "unlock",
        });
      }
    };
    window.addEventListener(NEED_PWD_EVENT, onNeedPwd);
    return () => window.removeEventListener(NEED_PWD_EVENT, onNeedPwd);
  }, [accounts]);

  useEffect(() => {
    if (route.page !== "chat" || !listReady) return;
    if (!resolvedChatAccount) {
      navigate({ page: "backup" }, { replace: true });
      return;
    }
    if (resolvedChatAccount.have_pwd && !chatUnlocked) {
      setPwdDialog((prev) =>
        prev.open && prev.account?.wxid === resolvedChatAccount.wxid && prev.purpose === "chat"
          ? prev
          : { open: true, account: resolvedChatAccount, purpose: "chat" }
      );
    }
  }, [route, listReady, resolvedChatAccount, chatUnlocked, navigate]);

  const fetchAccounts = useCallback(
    async (opts?: { silent?: boolean; forceRefresh?: boolean }) => {
      const isForce = Boolean(opts?.forceRefresh);
      if (!isForce && opts?.silent) {
        if (inFlightNormalFetchRef.current) {
          return inFlightNormalFetchRef.current;
        }
        if (Date.now() - lastNormalFetchDoneAtRef.current < 120) {
          return;
        }
      }
      fetchReqSeqRef.current += 1;
      const reqSeq = fetchReqSeqRef.current;
      if (!opts?.silent) {
        setListLoading(true);
      }
      const run = (async () => {
        try {
          const res = await api.getWxList(isForce);
          if (reqSeq !== fetchReqSeqRef.current) {
            return;
          }
          if (res.code === 1) {
            const list = res.users ?? [];
            setAccounts(list);
            if (!isForce) {
              lastNormalFetchDoneAtRef.current = Date.now();
            }
            try {
              localStorage.setItem(ACCOUNT_COUNT_STORAGE_KEY, String(list.length));
            } catch {
              // ignore storage failure
            }
          }
        } catch {
          if (!opts?.silent && reqSeq === fetchReqSeqRef.current) {
            toast.error("获取微信账号列表失败");
          }
        } finally {
          if (!opts?.silent && reqSeq === fetchReqSeqRef.current) {
            setListLoading(false);
          }
          setListReady(true);
        }
      })();
      if (!isForce) {
        inFlightNormalFetchRef.current = run;
        void run.finally(() => {
          if (inFlightNormalFetchRef.current === run) {
            inFlightNormalFetchRef.current = null;
          }
        });
      }
      return run;
    },
    []
  );

  useAccountBootstrapAndEvents({
    fetchAccounts,
    setAccounts,
    setListLoading,
    setListReady,
    setVersionInfo,
    setDeviceName,
    setChatRefreshSignal,
  });

  const prewarmLogin = useCallback(
    (wxid?: string) => {
      const cleanWxid = wxid?.trim() || "";
      const key = cleanWxid || "__new__";
      const now = Date.now();
      if (now - (lastPrewarmAtByKeyRef.current[key] ?? 0) < 15_000) {
        return;
      }
      lastPrewarmAtByKeyRef.current[key] = now;
      void api.prewarmQrLogin(cleanWxid || undefined, deviceName || undefined).catch(() => null);
    },
    [deviceName]
  );

  // 仅在用户主动点击“扫码登录 / 新增微信号”时才向协议层申请二维码，
  // 禁止挂载或鼠标悬停时后台自动预热消耗微信二维码频控配额。

  const startNewAccountFlow = () => {
    setLoginTarget(null);
    setLoginOpen(true);
  };

  const startReloginFlow = (acc: WxAccount) => {
    setLoginTarget({ wxid: acc.wxid, nickname: acc.nickname, head: acc.head });
    setLoginOpen(true);
  };

  const openImportDialog = useCallback((suggestedPath?: string) => {
    const clean = typeof suggestedPath === "string" ? suggestedPath.trim() : "";
    if (clean) {
      setImportDialogPath(clean);
      setImportDialogAutoScan(true);
    } else {
      setImportDialogPath("");
      setImportDialogAutoScan(false);
    }
    setImportDialogOpen(true);
  }, []);

  const handleImportDialogOpenChange = useCallback((open: boolean) => {
    setImportDialogOpen(open);
    if (!open) {
      setImportDialogPath("");
      setImportDialogAutoScan(false);
    }
  }, []);

  const handleOpenChat = (acc: WxAccount) => {
    if (acc.have_pwd && !isAccountUnlocked(acc.wxid)) {
      setPwdDialog({ open: true, account: acc, purpose: "chat" });
      return;
    }
    navigate({ page: "chat", wxid: acc.wxid, subTab: "messages" });
  };

  const handleOpenDelete = (acc: WxAccount) => {
    setDeleteTarget(acc);
  };

  const handleRequestBackup = (acc: WxAccount) => {
    if (acc.have_pwd && !isAccountUnlocked(acc.wxid)) {
      setPwdDialog({ open: true, account: acc, purpose: "backup" });
      return;
    }
    setBackupTarget(acc);
  };

  const handleRequestRestore = (acc: WxAccount) => {
    if (acc.have_pwd && !isAccountUnlocked(acc.wxid)) {
      setPwdDialog({ open: true, account: acc, purpose: "restore" });
      return;
    }
    setRestoreTarget(acc);
  };

  const handleExitChat = useCallback(() => {
    setKeptChatWxid(null);
    navigate({ page: "backup" });
  }, [navigate]);

  const handleLogoutAccount = async (acc: WxAccount) => {
    try {
      const res = await api.wxLogout(acc.wxid);
      if (res.code === API_CODE.OK) {
        fetchReqSeqRef.current += 1;
        setAccountUnlocked(acc.wxid, false);
        setUnlockTick((n) => n + 1);
        setBackupTarget((prev) => (prev?.wxid === acc.wxid ? null : prev));
        setRestoreTarget((prev) => (prev?.wxid === acc.wxid ? null : prev));
        if (Array.isArray(res.users)) {
          setAccounts(
            res.users.map((item) =>
              item.wxid === acc.wxid
                ? {
                    ...item,
                    status: 0,
                    conn_state: "offline",
                    backup_status:
                      item.backup_stage === "wxbackup_import" ? item.backup_status : 0,
                    restore_status: 0,
                  }
                : item
            )
          );
        } else {
          setAccounts((prev) =>
            prev.map((item) =>
              item.wxid === acc.wxid
                ? {
                    ...item,
                    status: 0,
                    conn_state: "offline",
                    conn_reason: "用户主动退出登录",
                    backup_status:
                      item.backup_stage === "wxbackup_import" ? item.backup_status : 0,
                    restore_status: 0,
                  }
                : item
            )
          );
        }
        if (acc.have_pwd) {
          setKeptChatWxid((prev) => (prev === acc.wxid ? null : prev));
          if (routeRef.current.page === "chat" && routeRef.current.wxid === acc.wxid) {
            navigate({ page: "backup" }, { replace: true });
          }
        }
        toast.success(`已退出 ${acc.nickname || acc.wxid}`);
        await fetchAccounts({ forceRefresh: true, silent: true });
      } else {
        toast.error(res.msg || "退出登录失败");
      }
    } catch (err) {
      toast.error(getErrorMessage(err, "退出登录请求失败"));
    }
  };

  const runExportArchive = async (acc: WxAccount) => {
    try {
      const { filename } = await api.exportMigrationPackage(acc.wxid);
      toast.success(`迁移包已生成：${filename}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "导出迁移包失败");
    }
  };

  const handleExportArchive = async (acc: WxAccount) => {
    if (acc.have_pwd && !isAccountUnlocked(acc.wxid)) {
      setPwdDialog({ open: true, account: acc, purpose: "archive" });
      return;
    }
    await runExportArchive(acc);
  };

  const handlePasswordOpenChange = (open: boolean) => {
    setPwdDialog((prev) => ({ ...prev, open }));
    if (
      !open &&
      route.page === "chat" &&
      resolvedChatAccount &&
      resolvedChatAccount.have_pwd &&
      !isAccountUnlocked(resolvedChatAccount.wxid)
    ) {
      navigate({ page: "backup" });
    }
  };

  const handlePasswordVerified = () => {
    if (!pwdDialog.account) return;
    const unlockedWxid = pwdDialog.account.wxid;
    setAccountUnlocked(unlockedWxid, true);
    setUnlockTick((n) => n + 1);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(ACCOUNT_UNLOCKED_EVENT, { detail: { wxid: unlockedWxid } })
      );
    }
    if (pwdDialog.purpose === "chat") {
      if (route.page !== "chat" || route.wxid !== unlockedWxid) {
        navigate({
          page: "chat",
          wxid: unlockedWxid,
          subTab: "messages",
        });
      }
    } else if (pwdDialog.purpose === "backup") {
      setBackupTarget(pwdDialog.account);
    } else if (pwdDialog.purpose === "restore") {
      setRestoreTarget(pwdDialog.account);
    } else if (pwdDialog.purpose === "archive") {
      void runExportArchive(pwdDialog.account);
    }
  };

  const handleAccountDeleted = async ({
    wxid,
    scope,
  }: {
    wxid: string;
    scope: "index" | "all";
  }) => {
    setAccountUnlocked(wxid, false);
    delete lastSessionByWxidRef.current[wxid];
    setKeptChatWxid((prev) => (prev === wxid ? null : prev));
    if (scope === "all") {
      if (routeRef.current.page === "chat" && routeRef.current.wxid === wxid) {
        navigate({ page: "backup" }, { replace: true });
      }
      setDeleteTarget((prev) => (prev?.wxid === wxid ? null : prev));
      setAccounts((prev) => {
        const next = prev.filter((a) => a.wxid !== wxid);
        try {
          localStorage.setItem(ACCOUNT_COUNT_STORAGE_KEY, String(next.length));
        } catch {
          // ignore storage failure
        }
        return next;
      });
    } else {
      setAccounts((prev) =>
        prev.map((a) =>
          a.wxid === wxid
            ? {
                ...a,
                have_chat: false,
                last_time: 0,
                last_size: 0,
                backup_sessions_count: 0,
                backup_messages_count: 0,
              }
            : a
        )
      );
      setChatRefreshSignal((n) => n + 1);
    }
    await fetchAccounts({ forceRefresh: true, silent: true });
  };

  const resolvedBackupTarget = backupTarget
    ? accounts.find((a) => a.wxid === backupTarget.wxid) ?? backupTarget
    : null;
  const resolvedDeleteTarget = deleteTarget
    ? accounts.find((a) => a.wxid === deleteTarget.wxid) ?? deleteTarget
    : null;

  return {
    route,
    routeRef,
    navigate,
    activeTab,
    accounts,
    listLoading,
    listReady,
    versionInfo,
    deviceName,
    setDeviceName,
    themeMode,
    setThemeMode,
    darkMode,
    loginOpen,
    setLoginOpen,
    loginTarget,
    restoreTarget,
    setRestoreTarget,
    importDialogOpen,
    setImportDialogOpen,
    importDialogPath,
    importDialogAutoScan,
    openImportDialog,
    handleImportDialogOpenChange,
    chatRefreshSignal,
    setChatRefreshSignal,
    lastChatSubTab,
    lastSessionByWxidRef,
    pwdDialog,
    resolvedChatAccount,
    isChatViewVisible,
    activeRenderChatAccount,
    resolvedBackupTarget,
    setBackupTarget,
    resolvedDeleteTarget,
    setDeleteTarget,
    fetchAccounts,
    prewarmLogin,
    startNewAccountFlow,
    startReloginFlow,
    handleOpenChat,
    handleOpenDelete,
    handleRequestBackup,
    handleRequestRestore,
    handleExitChat,
    handleLogoutAccount,
    handleExportArchive,
    handlePasswordOpenChange,
    handlePasswordVerified,
    handleAccountDeleted,
  };
}
