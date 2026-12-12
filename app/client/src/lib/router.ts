import { useCallback, useEffect, useState } from "react";

export type ChatSubTab = "messages" | "addressBook" | "statistics";

export type AppRoute =
  | { page: "backup" }
  | { page: "logs" }
  | { page: "setting" }
  | { page: "help" }
  | {
      page: "chat";
      wxid: string;
      subTab: ChatSubTab;
      sessionWxid?: string;
    };

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

export function parseRoute(pathname: string, search = ""): AppRoute {
  const path = normalizePathname(pathname);
  if (path === "/logs") {
    return { page: "logs" };
  }
  if (path === "/settings") {
    return { page: "setting" };
  }
  if (path === "/help") {
    return { page: "help" };
  }

  const chatMatch = path.match(/^\/chat\/([^/]+)(?:\/([^/]+))?$/);
  if (chatMatch) {
    const wxid = safeDecode(chatMatch[1] ?? "").trim();
    if (!wxid) return { page: "backup" };

    const seg = chatMatch[2] ?? "";
    let subTab: ChatSubTab = "messages";
    if (seg === "contacts") subTab = "addressBook";
    else if (seg === "stats") subTab = "statistics";

    const sp = new URLSearchParams(search);
    const sessionParam = sp.get("session")?.trim() || undefined;
    return {
      page: "chat",
      wxid,
      subTab,
      sessionWxid: subTab === "messages" ? sessionParam : undefined,
    };
  }

  return { page: "backup" };
}

export function formatRoute(route: AppRoute): string {
  if (route.page === "logs") return "/logs";
  if (route.page === "setting") return "/settings";
  if (route.page === "help") return "/help";
  if (route.page === "chat") {
    const encodedWxid = encodeURIComponent(route.wxid);
    if (route.subTab === "addressBook") return `/chat/${encodedWxid}/contacts`;
    if (route.subTab === "statistics") return `/chat/${encodedWxid}/stats`;
    if (route.sessionWxid) {
      return `/chat/${encodedWxid}?session=${encodeURIComponent(route.sessionWxid)}`;
    }
    return `/chat/${encodedWxid}`;
  }
  return "/";
}

export function useAppRouter() {
  const [route, setRoute] = useState<AppRoute>(() => {
    if (typeof window === "undefined") return { page: "backup" };
    return parseRoute(window.location.pathname, window.location.search);
  });

  useEffect(() => {
    const onPopState = () => {
      setRoute(parseRoute(window.location.pathname, window.location.search));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback(
    (next: AppRoute, options?: { replace?: boolean }) => {
      const targetUrl = formatRoute(next);
      if (typeof window !== "undefined") {
        const currentUrl = window.location.pathname + window.location.search;
        if (currentUrl !== targetUrl) {
          if (options?.replace) {
            window.history.replaceState(null, "", targetUrl);
          } else {
            window.history.pushState(null, "", targetUrl);
          }
        }
      }
      setRoute(next);
    },
    []
  );

  return { route, navigate };
}
