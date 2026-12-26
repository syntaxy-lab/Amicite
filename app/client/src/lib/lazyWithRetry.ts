import { lazy, type LazyExoticComponent } from "react";

const CHUNK_RELOAD_KEY = "amicite-chunk-reload-ts";
const RELOAD_COOLDOWN_MS = 10_000;

type LazyComponentConstraint =
  Parameters<typeof lazy>[0] extends () => Promise<{ default: infer C }> ? C : never;

/**
 * 带版本更新自动刷新的 React.lazy 封装：
 * 当服务端重新构建导致旧页面持有的分片 JS 地址失效时，自动刷新一次页面以拉取最新入口资源。
 */
export function lazyWithRetry<T extends LazyComponentConstraint>(
  loader: () => Promise<{ default: T }>
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await loader();
    } catch (err) {
      if (typeof window !== "undefined") {
        let lastReload: number;
        try {
          lastReload = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0") || 0;
        } catch {
          lastReload = 0;
        }
        const now = Date.now();
        if (now - lastReload > RELOAD_COOLDOWN_MS) {
          try {
            sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
          } catch {
            // ignore storage errors
          }
          window.location.reload();
          return new Promise<{ default: T }>(() => undefined);
        }
      }
      throw err;
    }
  });
}
