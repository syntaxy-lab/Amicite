import { useEffect, useRef } from "react";
import {
  Check,
  HelpCircle,
  Home,
  MessageSquareText,
  Monitor,
  Moon,
  ScrollText,
  Settings,
  Sun,
} from "lucide-react";
import { AccountAvatarWithStatus } from "@/components/AccountAvatarWithStatus";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { isAccountOnline } from "@/lib/api";
import {
  BRAND_EN,
  BRAND_LOGO_PATH,
  BRAND_NAME,
  BRAND_ZH,
  TASK_STATUS,
  type ThemeMode,
} from "@/lib/constants";
import type { NavTab, WxAccount } from "@/types/amicite";

export type { NavTab };

interface AppShellProps {
  activeTab: NavTab;
  onChangeTab: (tab: NavTab) => void;
  accounts: WxAccount[];
  activeChatAccount: WxAccount | null;
  onSelectAccount: (acc: WxAccount) => void;
  onClearChat: () => void;
  themeMode: ThemeMode;
  darkMode: boolean;
  onChangeTheme: (mode: ThemeMode) => void;
  chatContent?: React.ReactNode;
  children: React.ReactNode;
}

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  mobileLabel: string;
  breadcrumbLabel: string;
  icon: typeof Home;
}> = [
  {
    id: "backup",
    label: "备份首页",
    mobileLabel: "首页",
    breadcrumbLabel: "账号与备份",
    icon: Home,
  },
  {
    id: "logs",
    label: "运行日志",
    mobileLabel: "日志",
    breadcrumbLabel: "运行日志",
    icon: ScrollText,
  },
  {
    id: "setting",
    label: "系统设置",
    mobileLabel: "设置",
    breadcrumbLabel: "路径与安全",
    icon: Settings,
  },
  {
    id: "help",
    label: "帮助指南",
    mobileLabel: "帮助",
    breadcrumbLabel: "版本与帮助",
    icon: HelpCircle,
  },
];

export function AppShell({
  activeTab,
  onChangeTab,
  accounts,
  activeChatAccount,
  onSelectAccount,
  onClearChat,
  themeMode,
  darkMode,
  onChangeTheme,
  chatContent,
  children,
}: AppShellProps) {
  const activeNavItem =
    NAV_ITEMS.find((item) => item.id === activeTab) ?? NAV_ITEMS[0];
  const isInChat = activeTab === "backup" && Boolean(activeChatAccount);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isInChat && mainScrollRef.current) {
      mainScrollRef.current.scrollTop = 0;
    }
  }, [activeTab, isInChat]);

  return (
    <SidebarProvider
      defaultOpen
      disableMobileSheet
      className="fixed inset-0 h-dvh w-full min-h-0 overflow-hidden overscroll-none"
    >
      <Sidebar variant="sidebar" collapsible="icon">
        <SidebarHeader className="h-14 shrink-0 justify-center border-b px-4 py-0 group-data-[collapsible=icon]:px-2">
          <div
            aria-label={BRAND_NAME}
            className="flex w-full items-center gap-2.5 select-none group-data-[collapsible=icon]:justify-center"
          >
            <img
              src={BRAND_LOGO_PATH}
              alt={BRAND_NAME}
              draggable={false}
              className="aspect-square size-8 shrink-0 rounded-lg shadow-xs pointer-events-none"
            />
            <div className="grid min-w-0 flex-1 text-left text-sm leading-tight group-data-[collapsible=icon]:hidden">
              <span className="truncate font-bold tracking-tight">
                {BRAND_ZH}
              </span>
              <span className="truncate text-[11px] text-muted-foreground">
                {BRAND_EN}
              </span>
            </div>
          </div>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>工作区</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active =
                    activeTab === item.id &&
                    !(item.id === "backup" && activeChatAccount);
                  return (
                    <SidebarMenuItem key={item.id}>
                      <SidebarMenuButton
                        isActive={active}
                        tooltip={item.label}
                        aria-label={item.label}
                        className="data-[active=true]:font-semibold"
                        onClick={() => onChangeTab(item.id)}
                      >
                        <Icon />
                        <span>{item.label}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>

          {accounts.length > 0 && (
            <SidebarGroup>
              <SidebarGroupLabel>快速查看聊天</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {accounts.map((acc) => {
                    const isSelected =
                      activeTab === "backup" &&
                      activeChatAccount?.wxid === acc.wxid;
                    const name = acc.nickname || acc.wxid;
                    const online = isAccountOnline(acc);
                    const needsRelogin = acc.conn_state === "reauth_required";
                    return (
                      <SidebarMenuItem key={acc.wxid}>
                        <SidebarMenuButton
                          isActive={isSelected}
                          tooltip={`${name}（查看聊天记录）`}
                          aria-label={`${name}（查看聊天记录）`}
                          className="h-10 gap-2.5 group-data-[collapsible=icon]:h-8 group-data-[collapsible=icon]:p-1!"
                          onClick={() => onSelectAccount(acc)}
                        >
                          <AccountAvatarWithStatus
                            src={acc.head}
                            name={name}
                            online={online}
                            needsRelogin={needsRelogin}
                            size="sm"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-medium leading-tight">
                              {name}
                            </p>
                            {acc.backup_status === TASK_STATUS.RUNNING ? (
                              <p className="truncate text-[10px] text-primary font-medium leading-tight mt-0.5 tabular-nums">
                                备份中{" "}
                                {Math.max(
                                  0,
                                  Math.min(100, Math.round((acc.backup_proc ?? 0) * 100))
                                )}
                                %
                              </p>
                            ) : (
                              <p className="truncate text-[10px] text-muted-foreground leading-tight mt-0.5">
                                {online ? "已登录" : needsRelogin ? "已掉线" : "离线可看"}
                              </p>
                            )}
                          </div>
                          <MessageSquareText className="size-3.5 text-muted-foreground/60 shrink-0 group-data-[collapsible=icon]:hidden" />
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </SidebarContent>
      </Sidebar>

      <SidebarInset className="h-full max-h-dvh min-h-0 min-w-0 overflow-hidden overscroll-none">
        <header className="relative z-30 flex h-14 shrink-0 items-center justify-between gap-2 border-b bg-background px-4 sm:px-6 select-none touch-none overscroll-none">
          <div className="flex items-center gap-2.5 min-w-0">
            <SidebarTrigger className="-ml-1.5 hidden md:inline-flex" />
            <Separator orientation="vertical" className="hidden h-4 md:block" />
            <div
              aria-label={BRAND_NAME}
              className="flex h-8 shrink-0 items-center gap-1.5 px-1 select-none md:hidden"
            >
              <img
                src={BRAND_LOGO_PATH}
                alt={BRAND_NAME}
                draggable={false}
                className="size-5 shrink-0 rounded-md shadow-xs pointer-events-none"
              />
              {!isInChat && (
                <span className="text-sm font-semibold tracking-tight">
                  {BRAND_EN}
                </span>
              )}
            </div>
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem className="hidden md:inline-flex">
                  <BreadcrumbLink asChild>
                    <button
                      type="button"
                      onClick={onClearChat}
                      className={buttonVariants({
                        variant: "link",
                        size: "xs",
                        className:
                          "h-auto p-0 text-sm font-normal text-muted-foreground hover:text-foreground hover:no-underline",
                      })}
                    >
                      {BRAND_NAME}
                    </button>
                  </BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator className="hidden md:inline-flex" />
                {isInChat && activeChatAccount ? (
                  <>
                    <BreadcrumbItem>
                      <BreadcrumbLink asChild>
                        <button
                          type="button"
                          onClick={onClearChat}
                          className={buttonVariants({
                            variant: "link",
                            size: "xs",
                            className:
                              "h-auto p-0 text-sm font-normal text-muted-foreground hover:text-foreground hover:no-underline",
                          })}
                        >
                          账号与备份
                        </button>
                      </BreadcrumbLink>
                    </BreadcrumbItem>
                    <BreadcrumbSeparator />
                    <BreadcrumbItem>
                      <BreadcrumbPage className="truncate max-w-[150px] sm:max-w-[260px]">
                        {activeChatAccount.nickname || activeChatAccount.wxid}
                      </BreadcrumbPage>
                    </BreadcrumbItem>
                  </>
                ) : (
                  <BreadcrumbItem>
                    <BreadcrumbPage>{activeNavItem.breadcrumbLabel}</BreadcrumbPage>
                  </BreadcrumbItem>
                )}
              </BreadcrumbList>
            </Breadcrumb>
          </div>

          <div className="flex items-center gap-1.5">
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      id="darkModeBtn"
                      variant="ghost"
                      size="icon"
                      className="size-9 -mr-2.5"
                      aria-label={
                        themeMode === "system"
                          ? `外观主题：跟随系统（当前${darkMode ? "深夜" : "日间"}）`
                          : themeMode === "dark"
                          ? "外观主题：深夜模式"
                          : "外观主题：日间模式"
                      }
                    >
                      {themeMode === "system" ? (
                        <Monitor className="size-4" />
                      ) : darkMode ? (
                        <Moon className="size-4" />
                      ) : (
                        <Sun className="size-4" />
                      )}
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>
                  {themeMode === "system"
                    ? `外观：跟随系统（当前${darkMode ? "深夜" : "日间"}）`
                    : themeMode === "dark"
                    ? "外观：深夜模式"
                    : "外观：日间模式"}
                </TooltipContent>
              </Tooltip>

              <DropdownMenuContent align="end" className="w-40">
                <DropdownMenuItem
                  onClick={() => onChangeTheme("system")}
                  className="justify-between"
                >
                  <span className="flex items-center gap-2">
                    <Monitor className="size-4" />
                    跟随系统
                  </span>
                  {themeMode === "system" && <Check className="size-4 text-primary" />}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => onChangeTheme("light")}
                  className="justify-between"
                >
                  <span className="flex items-center gap-2">
                    <Sun className="size-4" />
                    日间模式
                  </span>
                  {themeMode === "light" && <Check className="size-4 text-primary" />}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => onChangeTheme("dark")}
                  className="justify-between"
                >
                  <span className="flex items-center gap-2">
                    <Moon className="size-4" />
                    深夜模式
                  </span>
                  {themeMode === "dark" && <Check className="size-4 text-primary" />}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        <ScrollArea
          viewportRef={mainScrollRef}
          className={isInChat && chatContent !== undefined ? "hidden" : "flex-1 min-h-0"}
          viewportClassName="overscroll-contain px-4 pt-5 pb-24 sm:px-6 sm:pt-6 md:pb-8 focus-visible:ring-0 focus-visible:outline-none"
        >
          <div className="w-full">{children}</div>
        </ScrollArea>

        {chatContent !== undefined && (
          <div
            className={
              isInChat
                ? "flex flex-1 min-h-0 flex-col overflow-hidden px-4 py-4 sm:px-6 sm:py-5"
                : "hidden"
            }
          >
            {chatContent}
          </div>
        )}
      </SidebarInset>

      {!isInChat && (
        <nav
          aria-label="移动端底部导航"
          className="fixed inset-x-0 bottom-0 z-30 flex items-center justify-around border-t bg-card/95 px-2 pt-1.5 pb-[max(0.45rem,env(safe-area-inset-bottom))] backdrop-blur-md md:hidden"
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <Button
                key={item.id}
                type="button"
                variant={active ? "secondary" : "ghost"}
                aria-current={active ? "page" : undefined}
                onClick={() => onChangeTab(item.id)}
                className={`h-auto min-h-11 min-w-16 flex-col gap-1 rounded-lg px-3 py-1 text-xs ${
                  active
                    ? "bg-primary/10 text-primary hover:bg-primary/15 font-semibold"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="size-4" />
                <span>{item.mobileLabel}</span>
              </Button>
            );
          })}
        </nav>
      )}
    </SidebarProvider>
  );
}
