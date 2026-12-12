import { useCallback, useEffect, useState } from "react";
import { Download, Film, Loader2, RotateCcw } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { api, detectPreferredVideoFormat } from "@/lib/api";
import { triggerFileDownload } from "@/lib/browser";
import { getErrorMessage } from "@/lib/utils";
import type { VideoConvertResponse } from "@/types/amicite";

type DecodeAttempt = "initial" | "forced" | "webm_forced";

interface DecodedVideoPlayerProps {
  accountWxid: string;
  sessionWxid: string;
  messageId: string;
  posterUrl?: string;
  width?: number;
  height?: number;
  duration?: number;
  autoPlay?: boolean;
  maxHeightClassName?: string;
  onResolved?: (res: VideoConvertResponse | null) => void;
}

export function DecodedVideoPlayer({
  accountWxid,
  sessionWxid,
  messageId,
  posterUrl = "",
  width,
  height,
  duration,
  autoPlay = true,
  maxHeightClassName = "max-h-[52svh]",
  onResolved,
}: DecodedVideoPlayerProps) {
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable" | "error">(
    "loading"
  );
  const [attempt, setAttempt] = useState<DecodeAttempt>("initial");
  const [result, setResult] = useState<VideoConvertResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [posterBroken, setPosterBroken] = useState(false);

  const loadVideo = useCallback(
    async (
      nextAttempt: DecodeAttempt,
      signal?: AbortSignal
    ): Promise<void> => {
      if (!accountWxid || !sessionWxid || !messageId) {
        setStatus("unavailable");
        setErrorMsg("缺少会话或消息标识，无法加载视频");
        onResolved?.(null);
        return;
      }

      setAttempt(nextAttempt);
      setStatus("loading");
      setErrorMsg("");

      const format =
        nextAttempt === "webm_forced" ? "webm" : detectPreferredVideoFormat();
      const force = nextAttempt !== "initial";

      try {
        const res = await api.convertVideo(
          {
            w: accountWxid,
            sess: sessionWxid,
            id: messageId,
            format,
            force,
          },
          signal
        );
        if (signal?.aborted) return;

        setResult(res);
        onResolved?.(res);

        if (res.code !== 1) {
          setStatus("error");
          setErrorMsg(res.unavailable_reason || res.msg || "视频解码失败");
          return;
        }

        if (!res.available || !res.play_url) {
          setStatus("unavailable");
          setErrorMsg(
            res.unavailable_reason || "当前备份仅保存了视频封面，未同步原始视频文件"
          );
          return;
        }

        setStatus("ready");
      } catch (err) {
        if (signal?.aborted) return;
        setStatus("error");
        setErrorMsg(getErrorMessage(err, "视频解码失败"));
        onResolved?.(null);
      }
    },
    [accountWxid, sessionWxid, messageId, onResolved]
  );

  useEffect(() => {
    setPosterBroken(false);
    setResult(null);
    onResolved?.(null);
    const controller = new AbortController();
    void loadVideo("initial", controller.signal);
    return () => controller.abort();
  }, [loadVideo, onResolved]);

  const prefersReducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const videoWidth = width && width > 0 ? Math.round(width) : 640;
  const videoHeight = height && height > 0 ? Math.round(height) : 360;
  const showPoster = Boolean(posterUrl && !posterBroken);

  if (status === "loading") {
    return (
      <div className="relative flex w-full items-center justify-center min-h-[240px]">
        {showPoster ? (
          <img
            src={posterUrl}
            alt="视频封面"
            onError={() => setPosterBroken(true)}
            className={`${maxHeightClassName} max-w-full rounded-lg object-contain opacity-65`}
          />
        ) : (
          <div className="flex h-56 w-full max-w-md items-center justify-center rounded-lg border border-border/40 bg-muted/20">
            <Film className="size-10 text-muted-foreground" />
          </div>
        )}
        <div className="absolute inset-0 flex items-center justify-center p-4">
          <div className="inline-flex items-center gap-2 rounded-full border border-border/60 bg-background/85 px-4 py-2 text-xs text-foreground shadow-lg backdrop-blur-xs">
            <Loader2 className="size-3.5 animate-spin text-primary" />
            <span>
              {attempt === "initial"
                ? "正在检测视频编码并准备播放..."
                : "正在自动转码为浏览器兼容格式..."}
            </span>
          </div>
        </div>
      </div>
    );
  }

  if (status === "unavailable") {
    return (
      <div className="relative flex w-full flex-col items-center justify-center gap-3 p-2">
        {showPoster ? (
          <div className="relative flex items-center justify-center">
            <img
              src={posterUrl}
              alt="视频封面"
              onError={() => setPosterBroken(true)}
              className={`${maxHeightClassName} max-w-full rounded-lg object-contain opacity-80 shadow-2xl`}
            />
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex max-w-[90%] items-center gap-1.5 rounded-full border border-border/60 bg-background/85 px-3 py-1.5 text-xs text-foreground shadow-md backdrop-blur-xs">
              <Film className="size-3.5 text-primary shrink-0" />
              <span className="truncate">
                {errorMsg}
                {duration ? ` · 时长 ${duration} 秒` : ""}
              </span>
            </div>
          </div>
        ) : (
          <Empty className="border border-border/40 bg-muted/15 py-10 max-w-md">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Film className="size-6 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle className="text-sm text-foreground">暂无原始视频文件</EmptyTitle>
              <EmptyDescription className="text-xs">{errorMsg}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
    );
  }

  if (status === "error") {
    return (
      <div className="flex w-full max-w-md flex-col items-center gap-3 p-4">
        <Alert variant="destructive">
          <AlertTitle>视频播放失败</AlertTitle>
          <AlertDescription className="text-xs">
            {errorMsg || "当前视频流无法在浏览器内解码"}
          </AlertDescription>
        </Alert>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void loadVideo("forced")}
          >
            <RotateCcw className="size-3.5" />
            重新转码
          </Button>
          {result?.download_url && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                triggerFileDownload(
                  result.download_url,
                  result.file_name || `video_${messageId}.mp4`
                )
              }
            >
              <Download className="size-3.5" />
              下载原视频
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <video
      key={result?.play_url}
      src={result?.play_url}
      poster={showPoster ? posterUrl : undefined}
      controls
      playsInline
      autoPlay={Boolean(autoPlay && !prefersReducedMotion)}
      preload="metadata"
      width={videoWidth}
      height={videoHeight}
      onLoadedMetadata={(e) => {
        const videoEl = e.currentTarget;
        if (videoEl.videoWidth === 0 && attempt === "initial") {
          void loadVideo("forced");
        }
      }}
      onError={() => {
        if (attempt === "initial") {
          void loadVideo("forced");
        } else if (attempt === "forced") {
          void loadVideo("webm_forced");
        } else {
          setStatus("error");
          setErrorMsg("当前浏览器无法解码该视频流，请下载原视频后使用本地播放器打开");
        }
      }}
      className={`${maxHeightClassName} w-auto max-w-full rounded-lg bg-background shadow-2xl outline-none object-contain`}
    />
  );
}
