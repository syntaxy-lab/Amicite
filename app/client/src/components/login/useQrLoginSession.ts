import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { API_CODE } from "@/lib/constants";
import type { LoginQrState, WxLoginResponse } from "@/types/amicite";
import { normalizeQrSrc, type LoginModalTarget } from "./loginTypes";

function resolveLoginStatusMessage(
  state: LoginQrState,
  msg: string | undefined,
  pushLogin: boolean,
  hasTarget: boolean
): string {
  const clean = msg?.trim();
  if (clean && clean.toLowerCase() !== "ok") {
    return clean;
  }
  switch (state) {
    case "scanned":
      return pushLogin
        ? "已向手机微信发送登录确认通知，请在手机端点击确认登录"
        : "已扫码，请在手机微信上点击确认登录";
    case "confirming":
      return "手机端已确认，正在同步登录状态...";
    case "cancelled":
      return "已在手机端取消登录，请重新获取二维码";
    case "expired":
      return "二维码已过期，请刷新重试";
    case "timeout":
      return "登录超时，请刷新二维码重试";
    case "error":
      return "登录未完成，请点击刷新重试";
    case "lan_verify":
      return "请在手机微信上点击「开始验证」完成局域网确认";
    case "captcha_required":
      return "请在下方实时投屏画面中完成滑块安全验证";
    default:
      return hasTarget
        ? "请使用手机微信扫码确认重新登录"
        : "请使用手机微信扫描二维码接入账号";
  }
}

const rateLimitedUntilByTarget = new Map<string, { until: number; msg: string }>();

interface UseQrLoginSessionOptions {
  open: boolean;
  target: LoginModalTarget | null;
  deviceName?: string;
  onOpenChange: (open: boolean) => void;
  onSuccess: (opts?: { silent?: boolean; forceRefresh?: boolean }) => Promise<void> | void;
  onDeviceNameChange?: (name: string) => void;
}

export function useQrLoginSession({
  open,
  target,
  deviceName,
  onOpenChange,
  onSuccess,
  onDeviceNameChange,
}: UseQrLoginSessionOptions) {
  const [state, setState] = useState<LoginQrState>("init");
  const [sessionId, setSessionId] = useState("");
  const [qrSrc, setQrSrc] = useState("");
  const [pushLogin, setPushLogin] = useState(false);
  const [resolvedDeviceName, setResolvedDeviceName] = useState(() => deviceName?.trim() || "");
  const [deviceResolvedOnce, setDeviceResolvedOnce] = useState(() => Boolean(deviceName?.trim()));
  const [statusMsg, setStatusMsg] = useState("正在请求登录二维码...");
  const [bridgeMissing, setBridgeMissing] = useState(false);
  const [scannedProfile, setScannedProfile] = useState<{
    nickname?: string;
    head?: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [expiresAt, setExpiresAt] = useState(0);
  const [nextRefreshAt, setNextRefreshAt] = useState(0);
  const [rateLimited, setRateLimited] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pollEpoch, setPollEpoch] = useState(0);

  const pollTimerRef = useRef<number | null>(null);
  const recheckRef = useRef<number | null>(null);
  const startsRef = useRef(new Map<string, Promise<WxLoginResponse>>());
  const activeRunRef = useRef(0);
  const stateRef = useRef<LoginQrState>("init");
  const sessionIdRef = useRef("");
  const pushLoginRef = useRef(false);
  const autoReacquiredRef = useRef(false);
  const deviceNameRef = useRef(deviceName);
  const autoOpenedKeyRef = useRef<string | null>(null);
  const onSuccessRef = useRef(onSuccess);
  const onOpenChangeRef = useRef(onOpenChange);
  const onDeviceNameChangeRef = useRef(onDeviceNameChange);

  deviceNameRef.current = deviceName;
  stateRef.current = state;
  sessionIdRef.current = sessionId;
  pushLoginRef.current = pushLogin;
  onSuccessRef.current = onSuccess;
  onOpenChangeRef.current = onOpenChange;
  onDeviceNameChangeRef.current = onDeviceNameChange;

  const targetWxid = target?.wxid;
  const hasTarget = Boolean(target);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const clean = deviceName?.trim() || "";
    if (clean) {
      setResolvedDeviceName(clean);
      setDeviceResolvedOnce(true);
    }
  }, [deviceName]);

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  const fetchQrSession = useCallback(
    async (force = false) => {
      if (force) {
        autoReacquiredRef.current = false;
      }
      const runId = ++activeRunRef.current;
      if (recheckRef.current !== null) window.clearTimeout(recheckRef.current);
      clearPollTimer();
      const targetKey = targetWxid || "__new__";
      setSessionId("");
      setNextRefreshAt(0);
      setScannedProfile(null);
      setPushLogin(false);

      if (!force) {
        const rl = rateLimitedUntilByTarget.get(targetKey);
        if (rl && rl.until > Date.now()) {
          setLoading(false);
          setBridgeMissing(false);
          setQrSrc("");
          setExpiresAt(0);
          setRateLimited(true);
          setNextRefreshAt(rl.until);
          setNowMs(Date.now());
          setState("error");
          setStatusMsg(rl.msg);
          return;
        }
      }
      if (stateRef.current === "captcha_required" && sessionIdRef.current) {
        void api.stopCaptcha(sessionIdRef.current).catch(() => undefined);
      }
      setLoading(true);
      setState("init");
      setBridgeMissing(false);
      setRateLimited(false);
      setQrSrc("");
      setExpiresAt(0);
      setStatusMsg(hasTarget ? "正在发起账号重新连接..." : "正在生成扫码接入会话...");

      try {
        const currentDeviceName = deviceNameRef.current?.trim() || undefined;
        const inflightKey = `${targetKey}:${force ? "1" : "0"}`;
        let pending = startsRef.current.get(inflightKey);
        if (!pending) {
          pending = api
            .startQrLogin(targetWxid, currentDeviceName, force)
            .finally(() => startsRef.current.delete(inflightKey));
          startsRef.current.set(inflightKey, pending);
        }
        const res = await pending;
        if (runId !== activeRunRef.current) return;

        setDeviceResolvedOnce(true);
        if (res.device_name?.trim()) {
          const cleanDev = res.device_name.trim();
          setResolvedDeviceName(cleanDev);
          if (cleanDev !== currentDeviceName) {
            onDeviceNameChangeRef.current?.(cleanDev);
          }
        }

        if (res.code === API_CODE.BRIDGE_UNAVAILABLE) {
          setBridgeMissing(true);
          setState("error");
          setStatusMsg(res.msg || "尚未连接本地微信接入驱动");
          return;
        }
        if (res.code === 429 || res.rate_limited) {
          setRateLimited(true);
          setState("error");
          const until =
            res.next_refresh_at ??
            Date.now() + Math.max(1, Number(res.retry_after_sec || 60)) * 1000;
          const msg = res.msg || "请求二维码过于频繁";
          rateLimitedUntilByTarget.set(targetKey, { until, msg });
          setNextRefreshAt(until);
          setNowMs(Date.now());
          setStatusMsg(msg);
          return;
        }
        if (res.code !== API_CODE.OK || !res.session_id) {
          setState("error");
          setStatusMsg(res.msg || "获取二维码失败");
          return;
        }

        rateLimitedUntilByTarget.delete(targetKey);

        if (
          (res.state === "confirmed" || res.state === "already_online") &&
          (res.account || hasTarget)
        ) {
          if (res.account) {
            setScannedProfile({ nickname: res.account.nickname, head: res.account.head });
          }
          toast.success(hasTarget ? "账号重新连接成功" : "微信号接入成功");
          await onSuccessRef.current();
          if (runId === activeRunRef.current) {
            onOpenChangeRef.current(false);
          }
          return;
        }

        const isPush = Boolean(res.push_login || (res.state === "scanned" && !res.qr));
        setPushLogin(isPush);
        setSessionId(res.session_id);
        setState(res.state);
        setQrSrc(res.qr ? normalizeQrSrc(res.qr) : "");
        setExpiresAt(res.expires_at ?? 0);
        if (res.next_refresh_at) {
          setNextRefreshAt(res.next_refresh_at);
        }
        setNowMs(Date.now());
        setPollEpoch((n) => n + 1);
        setStatusMsg(resolveLoginStatusMessage(res.state, res.msg, isPush, hasTarget));
      } catch (err) {
        if (runId !== activeRunRef.current) return;
        setDeviceResolvedOnce(true);
        setState("error");
        setStatusMsg(err instanceof Error ? err.message : "发起扫码登录失败");
      } finally {
        if (runId === activeRunRef.current) {
          setLoading(false);
        }
      }
    },
    [clearPollTimer, targetWxid, hasTarget]
  );

  useEffect(() => {
    if (!open) {
      if (recheckRef.current !== null) window.clearTimeout(recheckRef.current);
      setLoading(false);
      autoOpenedKeyRef.current = null;
      activeRunRef.current += 1;
      autoReacquiredRef.current = false;
      clearPollTimer();
      if (stateRef.current === "captcha_required" && sessionIdRef.current) {
        void api.stopCaptcha(sessionIdRef.current).catch(() => undefined);
      }
      setSessionId("");
      setQrSrc("");
      setPushLogin(false);
      setExpiresAt(0);
      setRateLimited(false);
      setState("init");
      return;
    }
    const openKey = targetWxid || "__new__";
    if (autoOpenedKeyRef.current === openKey) {
      return;
    }
    autoReacquiredRef.current = false;
    autoOpenedKeyRef.current = openKey;
    void fetchQrSession(false);
  }, [open, targetWxid, fetchQrSession, clearPollTimer]);

  useEffect(
    () => () => {
      autoOpenedKeyRef.current = null;
      activeRunRef.current += 1;
      if (stateRef.current === "captcha_required" && sessionIdRef.current) {
        void api.stopCaptcha(sessionIdRef.current).catch(() => undefined);
      }
      if (recheckRef.current !== null) window.clearTimeout(recheckRef.current);
      clearPollTimer();
    },
    [clearPollTimer]
  );

  useEffect(() => {
    const initialState = stateRef.current;
    if (!open || !sessionId) return;
    if (
      initialState === "confirmed" ||
      initialState === "already_online" ||
      initialState === "cancelled" ||
      initialState === "expired" ||
      initialState === "timeout" ||
      initialState === "error"
    ) {
      return;
    }

    const runId = activeRunRef.current;
    let cancelled = false;
    let inFlight = false;
    let consecutiveErrors = 0;
    let currentState: LoginQrState = initialState;

    const scheduleNext = (delayMs: number) => {
      if (cancelled || runId !== activeRunRef.current) return;
      clearPollTimer();
      pollTimerRef.current = window.setTimeout(tick, delayMs);
    };

    const tick = async () => {
      if (cancelled || inFlight || runId !== activeRunRef.current) return;
      clearPollTimer();
      inFlight = true;
      try {
        const res = await api.pollQrLogin(sessionId);
        if (cancelled || runId !== activeRunRef.current) return;
        consecutiveErrors = 0;
        currentState = res.state;
        if (res.device_name?.trim()) {
          setResolvedDeviceName(res.device_name.trim());
          setDeviceResolvedOnce(true);
        }
        const nextPush = Boolean(res.push_login || pushLoginRef.current);
        if (res.push_login) {
          setPushLogin(true);
        } else if (res.qr) {
          setPushLogin(false);
        }
        setState(res.state);
        if (res.qr) setQrSrc(normalizeQrSrc(res.qr));
        if (res.expires_at) setExpiresAt(res.expires_at);
        if (res.next_refresh_at) setNextRefreshAt(res.next_refresh_at);
        setStatusMsg(
          resolveLoginStatusMessage(
            res.state,
            res.msg,
            res.qr ? false : nextPush,
            hasTarget
          )
        );
        if (res.account) {
          setScannedProfile({ nickname: res.account.nickname, head: res.account.head });
        }
        if (
          res.state === "error" &&
          (res.session_missing || res.msg?.includes("会话不存在"))
        ) {
          setNextRefreshAt(0);
          setQrSrc("");
          setExpiresAt(0);
          if (!autoReacquiredRef.current) {
            autoReacquiredRef.current = true;
            void fetchQrSession(false);
            return;
          }
        }
        if (res.state === "error" && res.account) {
          await onSuccessRef.current();
        }

        if (res.state === "confirmed" || res.state === "already_online") {
          cancelled = true;
          if (res.account_online === false) {
            toast.info(res.msg || "已关联离线账号，请从账号列表重新登录");
          } else {
            toast.success(hasTarget ? "账号重新连接成功" : "微信号接入成功");
          }
          await onSuccessRef.current();
          if (runId === activeRunRef.current) onOpenChangeRef.current(false);
          return;
        }
        if (
          res.state === "cancelled" ||
          res.state === "expired" ||
          res.state === "timeout" ||
          res.state === "error"
        ) {
          cancelled = true;
          if (res.state === "cancelled") {
            recheckRef.current = window.setTimeout(() => {
              recheckRef.current = null;
              if (runId === activeRunRef.current) {
                void Promise.resolve(
                  onSuccessRef.current({ silent: true, forceRefresh: true })
                ).catch(() => undefined);
              }
            }, 10_000);
          }
          return;
        }
        scheduleNext(
          currentState === "scanned" || currentState === "confirming"
            ? 800
            : currentState === "captcha_required" || currentState === "lan_verify"
            ? 1000
            : 1500
        );
      } catch {
        consecutiveErrors += 1;
        const backoff = Math.min(6000, Math.round(1500 * Math.pow(1.6, consecutiveErrors - 1)));
        scheduleNext(backoff);
      } finally {
        inFlight = false;
      }
    };

    const handleVisibility = () => {
      if (!cancelled && !document.hidden) {
        void tick();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    scheduleNext(
      initialState === "scanned" || initialState === "confirming"
        ? 800
        : initialState === "captcha_required" || initialState === "lan_verify"
        ? 1000
        : 1200
    );
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      clearPollTimer();
    };
  }, [open, sessionId, pollEpoch, hasTarget, clearPollTimer, fetchQrSession]);

  const isTerminalRetryable =
    state === "expired" || state === "timeout" || state === "cancelled" || state === "error";
  const refreshRemainingSec =
    nextRefreshAt > nowMs ? Math.max(1, Math.ceil((nextRefreshAt - nowMs) / 1000)) : 0;
  const qrExpiryRemainingSec =
    expiresAt > nowMs ? Math.max(0, Math.ceil((expiresAt - nowMs) / 1000)) : 0;

  return {
    state,
    qrSrc,
    pushLogin,
    resolvedDeviceName,
    deviceResolvedOnce,
    statusMsg,
    bridgeMissing,
    scannedProfile,
    loading,
    expiresAt,
    rateLimited,
    isTerminalRetryable,
    refreshRemainingSec,
    qrExpiryRemainingSec,
    fetchQrSession,
  };
}
