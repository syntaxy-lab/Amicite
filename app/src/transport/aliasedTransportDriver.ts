import type { AccountAliasDirectoryPort } from "../domain/ports.js";
import type {
  RemoteAccountDescriptor,
  WeChatTransportDriver,
} from "./types.js";

/**
 * 账号身份映射传输驱动装饰器：
 * 自动将协议网关分配的匿名/哈希 wxid（例如 38 位 hex ID）与本地微信原生 wxid_...（相同微信号 alias）
 * 双向绑定，确保扫码在线、增量备份、回传手机与微备份离线归档始终合入同一账号卡片与数据库。
 */
export function createAliasedTransportDriver(
  inner: WeChatTransportDriver,
  store: AccountAliasDirectoryPort
): WeChatTransportDriver {
  const remoteByCanonical = new Map<string, string>();
  const remoteOnlineByCanonical = new Map<string, boolean>();
  const allRemotesByCanonical = new Map<string, Set<string>>();

  const recordRemoteMapping = (
    canonical: string,
    cleanRemote: string,
    isOnline?: boolean
  ): void => {
    if (!canonical || !cleanRemote) return;
    let set = allRemotesByCanonical.get(canonical);
    if (!set) {
      set = new Set<string>();
      allRemotesByCanonical.set(canonical, set);
    }
    set.add(cleanRemote);

    const prevRemote = remoteByCanonical.get(canonical);
    const prevOnline = remoteOnlineByCanonical.get(canonical) ?? false;
    if (!prevRemote || isOnline === true || !prevOnline) {
      remoteByCanonical.set(canonical, cleanRemote);
      if (typeof isOnline === "boolean") {
        remoteOnlineByCanonical.set(canonical, isOnline);
      }
    }
  };

  const toCanonical = (remoteWxid: string, alias?: string, isOnline?: boolean): string => {
    const cleanRemote = (remoteWxid || "").trim();
    if (!cleanRemote) return "";

    let canonical = store.resolveCanonicalWxid(cleanRemote);
    const cleanAlias = (alias || "").trim();

    if (canonical === cleanRemote && cleanAlias) {
      const matched = store.findCanonicalByAlias(cleanAlias);
      if (matched && matched.wxid !== cleanRemote) {
        if (store.getUser(cleanRemote)) {
          store.mergeAccountInto(cleanRemote, matched.wxid);
        } else {
          store.linkAccountAlias(cleanRemote, matched.wxid, cleanAlias);
        }
        canonical = matched.wxid;
      }
    }

    recordRemoteMapping(canonical, cleanRemote, isOnline);
    return canonical;
  };

  const toRemote = (wxid: string): string => {
    const clean = (wxid || "").trim();
    if (!clean) return "";
    const observed = remoteByCanonical.get(clean);
    if (observed) return observed;
    const storedAliases = store.getRemoteAliasesForCanonical(clean);
    if (storedAliases.length > 0) {
      if (
        /^[0-9a-f]{24,}$/i.test(clean) &&
        storedAliases.every((a) => a.startsWith("wxid_"))
      ) {
        return clean;
      }
      return storedAliases[0] ?? clean;
    }
    return clean;
  };

  const getAllRemoteCandidates = (wxid: string): string[] => {
    const clean = (wxid || "").trim();
    if (!clean) return [];
    const primary = toRemote(clean);
    const observed = allRemotesByCanonical.get(clean);
    const stored = store.getRemoteAliasesForCanonical(clean);
    const all = new Set<string>();
    if (primary) all.add(primary);
    if (observed) {
      for (const r of observed) {
        if (r) all.add(r);
      }
    }
    for (const r of stored) {
      if (r) all.add(r);
    }
    all.add(clean);
    return [...all];
  };

  const mapRemoteAccount = (acc: RemoteAccountDescriptor): RemoteAccountDescriptor => {
    const isOnline = Number(acc.status) === 1;
    const canonical = toCanonical(acc.wxid, acc.alias, isOnline);
    return canonical === acc.wxid ? acc : { ...acc, wxid: canonical };
  };

  return {
    get driverName() {
      return inner.driverName;
    },
    isConfigured: () => inner.isConfigured(),
    isAvailable: () => inner.isAvailable(),
    getProtocolBaseUrl: inner.getProtocolBaseUrl
      ? () => inner.getProtocolBaseUrl!()
      : undefined,
    setProtocolResetGuard: inner.setProtocolResetGuard
      ? (guard) => inner.setProtocolResetGuard!(guard)
      : undefined,
    getCaptchaStatus: inner.getCaptchaStatus
      ? () => inner.getCaptchaStatus!()
      : undefined,
    stopCaptcha: inner.stopCaptcha
      ? (sessionId, opts) => inner.stopCaptcha!(sessionId, opts)
      : undefined,

    startQrLogin: (wxidHint, deviceName, opts) =>
      inner.startQrLogin(wxidHint ? toRemote(wxidHint) : undefined, deviceName, opts),

    pollQrLogin: async (sessionId) => {
      const res = await inner.pollQrLogin(sessionId);
      if (!res.account?.wxid) return res;
      const canonical = toCanonical(
        res.account.wxid,
        res.account.alias,
        res.accountOnline !== false
      );
      if (canonical === res.account.wxid) return res;
      return {
        ...res,
        account: {
          ...res.account,
          wxid: canonical,
        },
      };
    },

    listRemoteAccounts: inner.listRemoteAccounts
      ? async () => {
          const list = await inner.listRemoteAccounts!();
          const byCanonical = new Map<string, RemoteAccountDescriptor>();
          for (const raw of list) {
            const mapped = mapRemoteAccount(raw);
            if (!mapped.wxid) continue;
            const prev = byCanonical.get(mapped.wxid);
            if (!prev || (mapped.status === 1 && prev.status !== 1)) {
              byCanonical.set(mapped.wxid, mapped);
            }
          }
          return [...byCanonical.values()];
        }
      : undefined,

    getAccountConnection: async (wxid) => {
      const clean = (wxid || "").trim();
      const canonical = store.resolveCanonicalWxid(clean);
      if (inner.listRemoteAccounts) {
        const list = await inner.listRemoteAccounts();
        const candidates = new Set(getAllRemoteCandidates(canonical));
        if (clean) candidates.add(clean);
        for (const raw of list) {
          const mapped = mapRemoteAccount(raw);
          if (
            (mapped.wxid === canonical || candidates.has((raw.wxid || "").trim())) &&
            Number(raw.status) === 1
          ) {
            return { state: "online" };
          }
        }
        return { state: "offline" };
      }
      return inner.getAccountConnection(toRemote(wxid));
    },
    logout: async (wxid) => {
      const candidates = getAllRemoteCandidates(wxid);
      let firstErr: unknown = null;
      let succeeded = 0;
      for (const remote of candidates) {
        try {
          await inner.logout(remote);
          succeeded += 1;
        } catch (err) {
          if (firstErr === null) firstErr = err;
        }
      }
      remoteOnlineByCanonical.set((wxid || "").trim(), false);
      if (succeeded === 0 && firstErr) {
        throw firstErr;
      }
    },
    deleteAccount: inner.deleteAccount
      ? async (wxid) => {
          const candidates = getAllRemoteCandidates(wxid);
          remoteByCanonical.delete(wxid);
          remoteOnlineByCanonical.delete(wxid);
          allRemotesByCanonical.delete(wxid);
          for (const remote of candidates) {
            await inner.deleteAccount!(remote).catch(() => undefined);
          }
        }
      : undefined,

    prepareRemoteBackup: inner.prepareRemoteBackup
      ? (wxid, signal) => inner.prepareRemoteBackup!(toRemote(wxid), signal)
      : undefined,
    pollRemoteBackup: inner.pollRemoteBackup
      ? (wxid, signal) => inner.pollRemoteBackup!(toRemote(wxid), signal)
      : undefined,
    abortRemoteBackup: inner.abortRemoteBackup
      ? async (wxid) => {
          const candidates = getAllRemoteCandidates(wxid);
          await Promise.all(
            candidates.map((remote) => inner.abortRemoteBackup!(remote).catch(() => undefined))
          );
        }
      : undefined,

    listRemoteSessions: (wxid) => inner.listRemoteSessions(toRemote(wxid)),

    async *streamSessionMessages(wxid, sessWxid, cursor, signal) {
      const remote = toRemote(wxid);
      for await (const chunk of inner.streamSessionMessages(remote, sessWxid, cursor, signal)) {
        if (remote !== wxid && chunk.messages.length > 0) {
          yield {
            ...chunk,
            messages: chunk.messages.map((m) =>
              m.speak === remote ? { ...m, speak: wxid } : m
            ),
          };
        } else {
          yield chunk;
        }
      }
    },

    startRemoteRestore: (wxid, sessionIds, signal) =>
      inner.startRemoteRestore(toRemote(wxid), sessionIds, signal),
    pollRemoteRestore: (wxid, signal) =>
      inner.pollRemoteRestore(toRemote(wxid), signal),
    abortRemoteRestore: inner.abortRemoteRestore
      ? async (wxid) => {
          const candidates = getAllRemoteCandidates(wxid);
          await Promise.all(
            candidates.map((remote) => inner.abortRemoteRestore!(remote).catch(() => undefined))
          );
        }
      : undefined,
  };
}
