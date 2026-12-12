import { useCallback, useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Film,
  RotateCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { DecodedVideoPlayer } from "@/components/DecodedVideoPlayer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatBytes, formatUnixTime } from "@/lib/api";
import { triggerFileDownload } from "@/lib/browser";
import { MSG_TYPE } from "@/lib/constants";
import { getMessageSenderName } from "@/lib/utils";
import type { ChatMessage, VideoConvertResponse } from "@/types/amicite";

interface MediaLightboxProps {
  open: boolean;
  items: ChatMessage[];
  currentIndex: number;
  accountWxid?: string;
  sessionWxid?: string;
  onIndexChange: (index: number) => void;
  onOpenChange: (open: boolean) => void;
  onJumpToMessage?: (msg: ChatMessage) => void;
}

export function MediaLightbox({
  open,
  items,
  currentIndex,
  accountWxid = "",
  sessionWxid = "",
  onIndexChange,
  onOpenChange,
  onJumpToMessage,
}: MediaLightboxProps) {
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [videoResult, setVideoResult] = useState<VideoConvertResponse | null>(null);

  const handleVideoResolved = useCallback((res: VideoConvertResponse | null) => {
    setVideoResult(res);
  }, []);

  const current = items[currentIndex] ?? null;
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < items.length - 1;

  useEffect(() => {
    setZoom(1);
    setRotation(0);
    setVideoResult(null);
  }, [currentIndex, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (
        document.activeElement?.tagName === "VIDEO" ||
        targetEl?.tagName === "VIDEO" ||
        targetEl?.closest?.("video")
      ) {
        return;
      }
      if (e.key === "ArrowLeft" && hasPrev) {
        onIndexChange(currentIndex - 1);
      } else if (e.key === "ArrowRight" && hasNext) {
        onIndexChange(currentIndex + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, hasPrev, hasNext, currentIndex, onIndexChange]);

  if (!current) return null;

  const isVideo = current.msg_type === MSG_TYPE.VIDEO;
  const effectiveSess = (current.session_wxid || sessionWxid || "").trim();
  const posterSrc = current.thumb_url || "";
  const imgSrc = isVideo ? "" : current.media_url || current.thumb_url || "";
  const sender = getMessageSenderName(current);

  const fallbackVideoDownloadUrl =
    isVideo && accountWxid && effectiveSess
      ? `/api/msg/video_raw?${new URLSearchParams({
          w: accountWxid,
          sess: effectiveSess,
          id: String(current.id),
          download: "1",
        }).toString()}`
      : current.media_url || "";

  const downloadTargetUrl = isVideo
    ? videoResult?.download_url || fallbackVideoDownloadUrl
    : imgSrc;

  const handleDownload = () => {
    if (!downloadTargetUrl) return;
    const fallbackExt = isVideo ? ".mp4" : "";
    const dlName =
      videoResult?.file_name ||
      current.file_name ||
      `amicite_media_${current.id}${fallbackExt}`;
    triggerFileDownload(downloadTargetUrl, dlName);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
        className="sm:max-w-[880px] p-0 overflow-hidden gap-0 bg-card"
      >
        <div className="px-5 py-3.5 border-b flex items-center justify-between gap-3 pr-11">
          <DialogHeader className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <DialogTitle className="text-sm truncate">
                {current.file_name || current.content}
              </DialogTitle>
              <Badge variant="secondary" className="text-[10px] shrink-0">
                {isVideo ? "视频" : "图片"} {currentIndex + 1}/{items.length}
              </Badge>
              {isVideo && videoResult?.available && (
                <Badge variant="outline" className="text-[10px] shrink-0">
                  {videoResult.transcoded
                    ? `已解码 (${videoResult.format.toUpperCase()})`
                    : `${videoResult.codec.toUpperCase()} 直出`}
                </Badge>
              )}
            </div>
            <DialogDescription className="text-xs truncate">
              {sender} · {formatUnixTime(current.create_time)}
              {current.media_width && current.media_height
                ? ` · ${current.media_width} × ${current.media_height}`
                : ""}
              {current.file_size ? ` · ${formatBytes(current.file_size)}` : ""}
              {current.duration ? ` · 时长 ${current.duration}s` : ""}
            </DialogDescription>
          </DialogHeader>
        </div>

        <div className="dark relative flex items-center justify-center bg-background text-foreground min-h-[360px] max-h-[60svh] overflow-hidden select-none p-4">
          {isVideo ? (
            <DecodedVideoPlayer
              accountWxid={accountWxid}
              sessionWxid={effectiveSess}
              messageId={String(current.id)}
              posterUrl={posterSrc}
              width={current.media_width}
              height={current.media_height}
              duration={current.duration}
              onResolved={handleVideoResolved}
            />
          ) : imgSrc ? (
            <div className="relative flex items-center justify-center">
              <img
                src={imgSrc}
                alt={current.content}
                style={{
                  transform: `scale(${zoom}) rotate(${rotation}deg)`,
                }}
                className="max-h-[52svh] max-w-full rounded-lg object-contain transition-transform duration-200 shadow-2xl"
              />
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">暂无可预览媒体内容</p>
          )}

          {hasPrev && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  onClick={() => onIndexChange(currentIndex - 1)}
                  className="absolute left-3 top-1/2 -translate-y-1/2 size-9 rounded-full bg-background/80 hover:bg-background shadow-md"
                  aria-label="上一项"
                >
                  <ChevronLeft className="size-5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>上一项</TooltipContent>
            </Tooltip>
          )}
          {hasNext && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  onClick={() => onIndexChange(currentIndex + 1)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 size-9 rounded-full bg-background/80 hover:bg-background shadow-md"
                  aria-label="下一项"
                >
                  <ChevronRight className="size-5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>下一项</TooltipContent>
            </Tooltip>
          )}
        </div>

        <div className="px-5 py-3 border-t bg-muted/25 flex flex-wrap items-center justify-between gap-2">
          {isVideo ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Film className="size-3.5 text-primary shrink-0" />
              <span>
                {videoResult?.available
                  ? videoResult.transcoded
                    ? `原编码 ${videoResult.codec.toUpperCase()} 已自动转码为 ${videoResult.format.toUpperCase()}`
                    : "原生兼容编码直出播放"
                  : "自动检测并适配浏览器视频编码"}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label="缩小"
                    onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                  >
                    <ZoomOut className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>缩小</TooltipContent>
              </Tooltip>
              <span className="text-xs tabular-nums w-12 text-center text-muted-foreground">
                {Math.round(zoom * 100)}%
              </span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label="放大"
                    onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.25).toFixed(2))))}
                  >
                    <ZoomIn className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>放大</TooltipContent>
              </Tooltip>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="px-2.5 ml-1"
                onClick={() => setRotation((r) => (r + 90) % 360)}
              >
                <RotateCw className="size-3.5" />
                旋转
              </Button>
            </div>
          )}

          <div className="flex items-center gap-2">
            {onJumpToMessage && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  onOpenChange(false);
                  onJumpToMessage(current);
                }}
              >
                <ExternalLink className="size-3.5" />
                定位到原消息
              </Button>
            )}
            {downloadTargetUrl && (
              <Button type="button" size="sm" onClick={handleDownload}>
                <Download className="size-3.5" />
                {isVideo ? "保存视频" : "保存原图"}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
