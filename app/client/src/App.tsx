import { Loader2 } from "lucide-react";
import { Suspense } from "react";
import { AppErrorBoundary } from "@/components/AppErrorBoundary";
import { AppGlobalDialogs } from "@/components/AppGlobalDialogs";
import { AppShell } from "@/components/AppShell";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppController } from "@/hooks/useAppController";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSubTab } from "@/lib/router";
import { HelpPage } from "@/pages/HelpPage";
import { HomePage } from "@/pages/HomePage";
import { LogsPage } from "@/pages/LogsPage";
import { SettingsPage } from "@/pages/SettingsPage";

const loadChatViewer = () => import("@/components/ChatViewer");

const ChatViewer = lazyWithRetry(() =>
  loadChatViewer().then((m) => ({ default: m.ChatViewer }))
);

if (typeof window !== "undefined" && window.location.pathname.startsWith("/chat/")) {
  void loadChatViewer();
}

export function App() {
  const {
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
  } = useAppController();

  return (
    <TooltipProvider delayDuration={0}>
      <AppShell
        activeTab={activeTab}
        onChangeTab={(tab) => navigate({ page: tab })}
        accounts={accounts}
        activeChatAccount={resolvedChatAccount}
        onSelectAccount={handleOpenChat}
        onClearChat={handleExitChat}
        themeMode={themeMode}
        darkMode={darkMode}
        onChangeTheme={setThemeMode}
        chatContent={
          <>
            {route.page === "chat" && listReady && resolvedChatAccount && !isChatViewVisible && (
              <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
                等待验证访问密码...
              </div>
            )}

            {activeRenderChatAccount && (
              <div className={isChatViewVisible ? "flex flex-1 min-h-0 flex-col" : "hidden"}>
                <AppErrorBoundary
                  key={activeRenderChatAccount.wxid}
                  onResetToHome={handleExitChat}
                >
                  <Suspense
                    fallback={
                      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
                        <Loader2 className="size-4 animate-spin text-primary" />
                        正在打开聊天工作台...
                      </div>
                    }
                  >
                    <ChatViewer
                      key={activeRenderChatAccount.wxid}
                      account={activeRenderChatAccount}
                      isActivePage={isChatViewVisible}
                      activeSubTab={
                        isChatViewVisible && route.page === "chat"
                          ? route.subTab
                          : lastChatSubTab
                      }
                      onChangeSubTab={(subTab: ChatSubTab) => {
                        const targetSession =
                          subTab === "messages"
                            ? (route.page === "chat" && route.sessionWxid) ||
                              lastSessionByWxidRef.current[activeRenderChatAccount.wxid]
                            : undefined;
                        navigate({
                          page: "chat",
                          wxid: activeRenderChatAccount.wxid,
                          subTab,
                          sessionWxid: targetSession,
                        });
                      }}
                      initialSessionWxid={
                        route.page === "chat" && route.wxid === activeRenderChatAccount.wxid
                          ? route.sessionWxid
                          : lastSessionByWxidRef.current[activeRenderChatAccount.wxid]
                      }
                      onSessionChange={(sessionWxid) => {
                        lastSessionByWxidRef.current[activeRenderChatAccount.wxid] = sessionWxid;
                        if (
                          routeRef.current.page === "chat" &&
                          routeRef.current.wxid === activeRenderChatAccount.wxid
                        ) {
                          navigate(
                            {
                              page: "chat",
                              wxid: activeRenderChatAccount.wxid,
                              subTab: "messages",
                              sessionWxid,
                            },
                            { replace: true }
                          );
                        }
                      }}
                      onBack={handleExitChat}
                      onRequestLogin={startReloginFlow}
                      onRequestLogout={handleLogoutAccount}
                      onRequestBackup={handleRequestBackup}
                      onRequestRestore={handleRequestRestore}
                      onRequestImport={() => openImportDialog()}
                      onDataChanged={fetchAccounts}
                      refreshSignal={chatRefreshSignal}
                    />
                  </Suspense>
                </AppErrorBoundary>
              </div>
            )}
          </>
        }
      >
        {route.page === "chat" && !listReady && (
          <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            正在加载账号信息...
          </div>
        )}

        {route.page !== "chat" && activeTab === "backup" && (
          <HomePage
            accounts={accounts}
            loading={listLoading}
            listReady={listReady}
            deviceName={deviceName}
            onRefresh={() => fetchAccounts({ forceRefresh: true })}
            onPrewarmLogin={prewarmLogin}
            onStartAddAccount={startNewAccountFlow}
            onStartBackup={handleRequestBackup}
            onStartRestore={handleRequestRestore}
            onReloginAccount={startReloginFlow}
            onLogoutAccount={handleLogoutAccount}
            onStartImport={openImportDialog}
            onOpenChat={handleOpenChat}
            onOpenDelete={handleOpenDelete}
          />
        )}

        {activeTab === "logs" && <LogsPage />}

        {activeTab === "setting" && (
          <SettingsPage
            accounts={accounts}
            onRefreshAccounts={fetchAccounts}
            onStartAddAccount={startNewAccountFlow}
            onStartImport={openImportDialog}
            onExportArchive={handleExportArchive}
            onStartRestore={handleRequestRestore}
            onReloginAccount={startReloginFlow}
            onDeviceNameChange={(info) => setDeviceName(info.device_name || "")}
          />
        )}

        {activeTab === "help" && <HelpPage versionInfo={versionInfo} />}
      </AppShell>

      <AppGlobalDialogs
        accounts={accounts}
        deviceName={deviceName}
        loginOpen={loginOpen}
        loginTarget={loginTarget}
        pwdDialog={pwdDialog}
        resolvedBackupTarget={resolvedBackupTarget}
        restoreTarget={restoreTarget}
        importDialogOpen={importDialogOpen}
        importDialogPath={importDialogPath}
        importDialogAutoScan={importDialogAutoScan}
        resolvedDeleteTarget={resolvedDeleteTarget}
        onLoginOpenChange={setLoginOpen}
        onDeviceNameChange={(next) => setDeviceName(next)}
        onOpenImportDialog={() => openImportDialog()}
        onImportDialogOpenChange={handleImportDialogOpenChange}
        onPasswordOpenChange={handlePasswordOpenChange}
        onPasswordVerified={handlePasswordVerified}
        onClearBackupTarget={() => setBackupTarget(null)}
        onClearRestoreTarget={() => setRestoreTarget(null)}
        onClearDeleteTarget={() => setDeleteTarget(null)}
        onFetchAccounts={fetchAccounts}
        onBumpChatRefresh={() => setChatRefreshSignal((n) => n + 1)}
        onOpenChat={handleOpenChat}
        onReloginAccount={startReloginFlow}
        onRequestBackup={handleRequestBackup}
        onAccountDeleted={handleAccountDeleted}
      />

      <Toaster position="top-center" richColors theme={darkMode ? "dark" : "light"} />
    </TooltipProvider>
  );
}

export default App;
