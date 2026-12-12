import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { getErrorMessage } from "@/lib/utils";
import type { ChatMessage } from "@/types/amicite";

export type VoicePlayerStatus = "idle" | "loading" | "playing" | "paused" | "error";

export interface VoicePlayerState {
  activeKey: string | null;
  status: VoicePlayerStatus;
  currentTime: number;
  duration: number;
  errorKey: string | null;
  errorMsg: string | null;
  resolvedUrls: Record<string, string>;
}

let state: VoicePlayerState = {
  activeKey: null,
  status: "idle",
  currentTime: 0,
  duration: 0,
  errorKey: null,
  errorMsg: null,
  resolvedUrls: {},
};

const listeners = new Set<() => void>();
let audioEl: HTMLAudioElement | null = null;
let opSeq = 0;
let suppressAudioError = false;
let pendingConvertController: AbortController | null = null;

function emit() {
  for (const l of listeners) {
    l();
  }
}

function setState(patch: Partial<VoicePlayerState>) {
  state = { ...state, ...patch };
  emit();
}

function getAudio(): HTMLAudioElement | null {
  if (typeof Audio === "undefined") return null;
  if (!audioEl) {
    audioEl = new Audio();
    audioEl.preload = "auto";
    audioEl.addEventListener("timeupdate", () => {
      if (!audioEl) return;
      const nextTime = Math.floor(audioEl.currentTime || 0);
      const nextDur =
        Number.isFinite(audioEl.duration) && audioEl.duration > 0
          ? Math.round(audioEl.duration)
          : state.duration;
      if (nextTime !== state.currentTime || nextDur !== state.duration) {
        setState({ currentTime: nextTime, duration: nextDur });
      }
    });
    audioEl.addEventListener("playing", () => {
      if (state.status !== "playing") {
        setState({ status: "playing", errorKey: null, errorMsg: null });
      }
    });
    audioEl.addEventListener("pause", () => {
      if (audioEl && !audioEl.ended && state.status === "playing") {
        setState({ status: "paused" });
      }
    });
    audioEl.addEventListener("ended", () => {
      setState({
        activeKey: null,
        status: "idle",
        currentTime: 0,
      });
    });
    audioEl.addEventListener("error", () => {
      if (suppressAudioError || !state.activeKey || state.status === "error") return;
      const msg = "语音文件无法加载";
      toast.error(msg);
      setState({
        status: "error",
        errorKey: state.activeKey,
        errorMsg: msg,
      });
    });
  }
  return audioEl;
}

export function makeVoiceKey(
  accountWxid: string,
  sessionWxid: string,
  msgId: string | number
): string {
  return `${accountWxid}::${sessionWxid}::${String(msgId)}`;
}

export function getPlayableVoiceUrl(
  message: Pick<ChatMessage, "media_url" | "voice_src">,
  cachedUrl?: string
): string {
  if (cachedUrl) return cachedUrl;
  const url = (message.media_url || message.voice_src || "").trim();
  if (!url || /\.(?:aud|silk|amr)($|\?)/i.test(url)) return "";
  if (
    url.startsWith("/") &&
    !url.startsWith("/api/msg/voice_raw") &&
    !/\.(?:mp3|wav|m4a|aac|ogg|flac|webm)($|\?)/i.test(url)
  ) {
    return "";
  }
  return url;
}

export function stopVoicePlayback() {
  opSeq += 1;
  suppressAudioError = false;
  pendingConvertController?.abort();
  pendingConvertController = null;
  if (audioEl) {
    audioEl.pause();
    audioEl.removeAttribute("src");
  }
  setState({
    activeKey: null,
    status: "idle",
    currentTime: 0,
    duration: 0,
    errorKey: null,
    errorMsg: null,
  });
}

async function resolveVoiceFromServer(params: {
  accountWxid: string;
  sessionWxid: string;
  msgId: string;
  force?: boolean;
  signal: AbortSignal;
}): Promise<{ ok: boolean; playUrl?: string; duration?: number; errorMsg?: string }> {
  try {
    const res = await api.convertVoice(
      {
        w: params.accountWxid,
        sess: params.sessionWxid,
        id: params.msgId,
        force: params.force,
      },
      params.signal
    );
    if (res.code !== 1 || !res.available || !res.play_url) {
      return {
        ok: false,
        errorMsg: res.unavailable_reason || res.msg || "离线归档未包含可播放的音频文件",
      };
    }
    return { ok: true, playUrl: res.play_url, duration: res.duration };
  } catch (err) {
    return {
      ok: false,
      errorMsg: getErrorMessage(err, "语音解码失败"),
    };
  }
}

export async function toggleVoicePlayback(opts: {
  accountWxid?: string;
  sessionWxid?: string;
  message: ChatMessage;
}): Promise<void> {
  const accountWxid = opts.accountWxid?.trim() ?? "";
  const sessionWxid = (opts.sessionWxid ?? opts.message.session_wxid ?? "").trim();
  const msgId = String(opts.message.id);
  const key = makeVoiceKey(accountWxid, sessionWxid, msgId);
  const audio = getAudio();
  if (!audio) return;

  if (state.activeKey === key) {
    if (state.status === "playing") {
      audio.pause();
      setState({ status: "paused" });
      return;
    }
    if (state.status === "paused") {
      try {
        suppressAudioError = true;
        await audio.play();
        suppressAudioError = false;
        setState({ status: "playing" });
      } catch {
        suppressAudioError = false;
        const msg = "音频播放被浏览器阻止或失败";
        toast.error(msg);
        setState({ status: "error", errorKey: key, errorMsg: msg });
      }
      return;
    }
    if (state.status === "loading") {
      return;
    }
  }

  const seq = ++opSeq;
  pendingConvertController?.abort();
  const controller = new AbortController();
  pendingConvertController = controller;

  suppressAudioError = true;
  audio.pause();
  suppressAudioError = false;

  setState({
    activeKey: key,
    status: "loading",
    currentTime: 0,
    duration: opts.message.duration ?? 0,
    errorKey: null,
    errorMsg: null,
  });

  const cachedUrl = state.resolvedUrls[key];
  let finalUrl = getPlayableVoiceUrl(opts.message, cachedUrl);
  let resolvedFromServer = Boolean(cachedUrl);

  if (!finalUrl) {
    if (!accountWxid || !sessionWxid || !msgId) {
      const msg = "离线归档未包含可播放的音频文件";
      toast.error(msg);
      setState({ status: "error", errorKey: key, errorMsg: msg });
      return;
    }

    const decoded = await resolveVoiceFromServer({
      accountWxid,
      sessionWxid,
      msgId,
      signal: controller.signal,
    });
    if (seq !== opSeq || controller.signal.aborted) return;

    if (!decoded.ok || !decoded.playUrl) {
      const msg = decoded.errorMsg || "离线归档未包含可播放的音频文件";
      toast.error(msg);
      setState({ status: "error", errorKey: key, errorMsg: msg });
      return;
    }

    finalUrl = decoded.playUrl;
    resolvedFromServer = true;
    setState({
      duration: opts.message.duration || decoded.duration || state.duration,
      resolvedUrls: { ...state.resolvedUrls, [key]: finalUrl },
    });
  }

  if (seq !== opSeq) return;

  const tryPlay = async (urlToPlay: string): Promise<void> => {
    suppressAudioError = true;
    try {
      audio.src = urlToPlay;
      audio.currentTime = 0;
      await audio.play();
    } finally {
      suppressAudioError = false;
    }
  };

  try {
    await tryPlay(finalUrl);
    if (seq === opSeq) {
      setState({ status: "playing", errorKey: null, errorMsg: null });
    }
  } catch {
    if (seq !== opSeq || controller.signal.aborted) return;

    // Fallback to forced WAV transcode if direct URL or container failed in the browser (e.g. Safari OGG or wxen)
    if (accountWxid && sessionWxid && msgId && (!resolvedFromServer || !finalUrl.includes("force=1"))) {
      const forced = await resolveVoiceFromServer({
        accountWxid,
        sessionWxid,
        msgId,
        force: true,
        signal: controller.signal,
      });
      if (seq !== opSeq || controller.signal.aborted) return;
      if (forced.ok && forced.playUrl) {
        setState({
          resolvedUrls: { ...state.resolvedUrls, [key]: forced.playUrl },
        });
        try {
          await tryPlay(forced.playUrl);
          if (seq === opSeq) {
            setState({ status: "playing", errorKey: null, errorMsg: null });
          }
          return;
        } catch {
          // fall through to error state below
        }
      }
    }

    if (seq === opSeq) {
      const msg = "语音文件加载或播放失败";
      toast.error(msg);
      setState({ status: "error", errorKey: key, errorMsg: msg });
    }
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): VoicePlayerState {
  return state;
}

export function useVoicePlayer() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
