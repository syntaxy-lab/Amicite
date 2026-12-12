import { useState } from "react";
import { Loader2, Pause, RotateCcw, Volume2 } from "lucide-react";
import { RichMessageText } from "@/components/RichMessageText";
import { Button } from "@/components/ui/button";
import {
  getPlayableVoiceUrl,
  makeVoiceKey,
  toggleVoicePlayback,
  useVoicePlayer,
} from "@/lib/voicePlayer";
import type { ChatMessage } from "@/types/amicite";

interface VoiceMessageBodyProps {
  message: ChatMessage;
  isSelf: boolean;
  accountWxid: string;
  sessionWxid: string;
  highlightQuery?: string;
}

/** Renders an interactive WeChat voice bubble with on-demand decode playback and transcript toggle. */
export function VoiceMessageBody({
  message: m,
  isSelf,
  accountWxid,
  sessionWxid,
  highlightQuery,
}: VoiceMessageBodyProps) {
  const [showTranscript, setShowTranscript] = useState(Boolean(m.voice_text));
  const voicePlayer = useVoicePlayer();
  const resolvedSess = (sessionWxid || m.session_wxid || "").trim();
  const voiceKey = makeVoiceKey(accountWxid, resolvedSess, m.id);
  const isActive = voicePlayer.activeKey === voiceKey;
  const isLoading = isActive && voicePlayer.status === "loading";
  const isPlaying = isActive && voicePlayer.status === "playing";
  const isPaused = isActive && voicePlayer.status === "paused";
  const isError = voicePlayer.errorKey === voiceKey && voicePlayer.status === "error";
  const playableUrl = getPlayableVoiceUrl(m, voicePlayer.resolvedUrls[voiceKey]);
  const dur =
    isActive && voicePlayer.duration > 0 ? voicePlayer.duration : m.duration ?? 0;
  const elapsed = isActive ? voicePlayer.currentTime : 0;
  const progressPct =
    isActive && dur > 0 ? Math.min(100, Math.round((elapsed / dur) * 100)) : 0;
  const barWidth = Math.min(240, Math.max(128, 108 + dur * 5));

  return (
    <div className="space-y-1.5 text-left">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={isLoading}
          onClick={() =>
            void toggleVoicePlayback({
              accountWxid,
              sessionWxid: resolvedSess,
              message: m,
            })
          }
          aria-label={
            isPlaying
              ? `暂停播放语音（${dur} 秒）`
              : isPaused
              ? `继续播放语音（${dur} 秒）`
              : `播放语音（${dur} 秒）`
          }
          title={
            isPlaying
              ? "暂停播放"
              : isPaused
              ? "继续播放"
              : playableUrl
              ? "点击播放语音"
              : "点击解码并播放语音"
          }
          style={{ width: `${barWidth}px` }}
          className={`relative overflow-hidden flex h-9 items-center justify-between gap-2.5 rounded-2xl border px-3 text-xs transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-75 disabled:cursor-wait ${
            isError
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : isActive
              ? isSelf
                ? "rounded-tr-xs bg-primary/20 border-primary/50 text-foreground"
                : "rounded-tl-xs bg-primary/10 border-primary/40 text-foreground"
              : isSelf
              ? "rounded-tr-xs bg-primary/14 border-primary/25 text-foreground hover:bg-primary/20"
              : "rounded-tl-xs bg-card hover:border-primary/40"
          }`}
        >
          {(isPlaying || isPaused) && progressPct > 0 && (
            <span
              aria-hidden="true"
              style={{ width: `${progressPct}%` }}
              className="pointer-events-none absolute inset-y-0 left-0 bg-primary/12 transition-[width] duration-200"
            />
          )}
          <span className="relative z-10 inline-flex items-center gap-2 min-w-0">
            {isLoading ? (
              <Loader2 className="size-3.5 animate-spin text-primary shrink-0" />
            ) : isPlaying ? (
              <Pause className="size-3.5 fill-current text-primary shrink-0" />
            ) : isError ? (
              <RotateCcw className="size-3.5 text-destructive shrink-0" />
            ) : (
              <Volume2 className="size-4 text-primary shrink-0" />
            )}
            <span className="truncate text-[11px] text-muted-foreground">
              {isLoading
                ? "解码中..."
                : isPlaying
                ? "播放中"
                : isPaused
                ? "已暂停"
                : isError
                ? "重试"
                : "语音"}
            </span>
          </span>
          <span className="relative z-10 tabular-nums font-medium shrink-0">
            {(isPlaying || isPaused) && dur > 0 ? `${elapsed}/${dur}"` : `${dur}"`}
          </span>
        </button>
        {m.voice_text && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowTranscript((v) => !v)}
            className="px-2.5 text-[11px] text-muted-foreground hover:text-foreground whitespace-nowrap shrink-0"
          >
            {showTranscript ? "收起文字" : "转文字"}
          </Button>
        )}
      </div>
      {isError && voicePlayer.errorMsg && (
        <p className="text-[11px] text-destructive/90 px-1">{voicePlayer.errorMsg}</p>
      )}
      {showTranscript && m.voice_text && (
        <div className="max-w-[340px] rounded-xl border bg-card/85 px-3 py-2 text-xs text-muted-foreground leading-relaxed">
          <span className="text-[10px] uppercase tracking-wider text-primary font-semibold block mb-0.5">
            语音转文字
          </span>
          <span className="text-foreground/90">
            <RichMessageText text={m.voice_text} highlightQuery={highlightQuery} compact />
          </span>
        </div>
      )}
    </div>
  );
}
