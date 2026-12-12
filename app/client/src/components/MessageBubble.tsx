import { memo, useState } from "react";
import {
  Copy,
  ExternalLink,
  Eye,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  Gift,
  Info,
  Link2,
  LocateFixed,
  MapPin,
  Play,
  Smile,
  Star,
  Trash2,
  Wallet,
} from "lucide-react";
import { RichMessageText } from "@/components/RichMessageText";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatBytes, formatClockOnly, formatUnixTime, resolveEmojiMediaUrl } from "@/lib/api";
import { copyTextWithToast } from "@/lib/browser";
import { MSG_TYPE } from "@/lib/constants";
import { VoiceMessageBody } from "@/components/chat/VoiceMessageBody";
import { getMessageSenderName } from "@/lib/utils";
import type { ChatMessage } from "@/types/amicite";

interface MessageBubbleProps {
  message: ChatMessage;
  isSelf: boolean;
  accountWxid?: string;
  sessionWxid?: string;
  highlightQuery?: string;
  highlighted?: boolean;
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (id: string) => void;
  onToggleStar?: (msg: ChatMessage) => void;
  onDeleteMessage?: (msg: ChatMessage) => void;
  onOpenMedia?: (msg: ChatMessage) => void;
  onInspectMessage?: (msg: ChatMessage) => void;
  onLocateInContext?: (msg: ChatMessage) => void;
  onPreviewFile?: (msg: ChatMessage) => void;
}

function renderHighlightedText(text: string, query?: string) {
  const q = (query ?? "").trim();
  if (!q) return text;
  const parts: React.ReactNode[] = [];
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  let start = 0;
  let idx = lowerText.indexOf(lowerQ, start);
  let key = 0;
  while (idx !== -1) {
    if (idx > start) parts.push(text.slice(start, idx));
    parts.push(
      <mark
        key={key++}
        className="rounded bg-highlight/55 dark:bg-highlight/40 px-0.5 text-foreground"
      >
        {text.slice(idx, idx + q.length)}
      </mark>
    );
    start = idx + q.length;
    idx = lowerText.indexOf(lowerQ, start);
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

const MESSAGE_CARD_WIDTH_CLASS = "w-72 sm:w-[300px] max-w-full";

function fileIconForExt(ext?: string) {
  const e = (ext ?? "").toLowerCase();
  if (e === "xlsx" || e === "xls" || e === "csv") {
    return { Icon: FileSpreadsheet, cls: "bg-success/12 text-success" };
  }
  if (e === "zip" || e === "rar" || e === "7z") {
    return { Icon: FileArchive, cls: "bg-warning/12 text-warning" };
  }
  return { Icon: FileText, cls: "bg-info/12 text-info" };
}

export const MessageBubble = memo(function MessageBubble({
  message: m,
  isSelf,
  accountWxid = "",
  sessionWxid = "",
  highlightQuery,
  highlighted = false,
  selectMode = false,
  selected = false,
  onToggleSelect,
  onToggleStar,
  onDeleteMessage,
  onOpenMedia,
  onInspectMessage,
  onLocateInContext,
  onPreviewFile,
}: MessageBubbleProps) {
  const [emojiBroken, setEmojiBroken] = useState(false);
  const [useThumbFallback, setUseThumbFallback] = useState(false);
  const [videoPosterBroken, setVideoPosterBroken] = useState(false);

  if (m.msg_type === MSG_TYPE.SYSTEM || m.msg_type === MSG_TYPE.RECALL_SYS) {
    const senderLabel = m.speak_display || m.speak_remark || m.speak_name;
    const sysText =
      m.msg_type === MSG_TYPE.RECALL_SYS && m.content === "拍一拍" && senderLabel
        ? `${senderLabel} 拍一拍`
        : m.content;
    return (
      <div
        id={`msg-${m.id}`}
        className={`flex justify-center py-1 ${
          highlighted ? "animate-pulse" : ""
        }`}
      >
        <span className="rounded-full bg-muted/80 px-3 py-1 text-[11px] text-muted-foreground">
          <RichMessageText text={sysText} highlightQuery={highlightQuery} compact />
        </span>
      </div>
    );
  }

  const sender = getMessageSenderName(m);

  const copyContent = () => {
    const textToCopy = m.voice_text ? `${m.content}\n${m.voice_text}` : m.content;
    void copyTextWithToast(textToCopy, "已复制消息内容");
  };

  const renderImageBody = () => {
    const src =
      useThumbFallback && m.thumb_url ? m.thumb_url : m.media_url || m.thumb_url;
    const caption = m.content.replace(/^\[图片\]\s*/, "").trim();
    const hasFileSize = Boolean(m.file_size && m.file_size > 0);
    const hasFooter = Boolean(caption) || hasFileSize;
    return (
      <button
        type="button"
        aria-label={caption ? `查看大图：${caption}` : "查看图片大图"}
        onClick={() => onOpenMedia?.(m)}
        className="group relative block w-fit max-w-[260px] overflow-hidden rounded-xl border bg-card text-left shadow-2xs transition-all hover:ring-2 hover:ring-primary/40 outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
      >
        {src ? (
          <img
            src={src}
            alt={m.content}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => {
              if (!useThumbFallback && m.thumb_url && src !== m.thumb_url) {
                setUseThumbFallback(true);
              }
            }}
            className="block max-w-[260px] max-h-[280px] w-auto h-auto object-contain bg-muted/20 transition-transform duration-300 group-hover:scale-[1.02]"
          />
        ) : (
          <div className="flex h-36 w-56 items-center justify-center bg-muted text-xs text-muted-foreground">
            [图片消息]
          </div>
        )}
        {hasFooter && (
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] bg-card/95 border-t">
            <span className="truncate font-medium text-foreground/90">{caption}</span>
            {hasFileSize && (
              <span className="shrink-0 text-muted-foreground tabular-nums">
                {formatBytes(m.file_size)}
              </span>
            )}
          </div>
        )}
      </button>
    );
  };

  const renderVideoBody = () => {
    const poster = m.thumb_url || "";
    return (
      <button
        type="button"
        aria-label={`播放视频：${m.file_name || "视频消息"}${m.duration ? `（${m.duration} 秒）` : ""}`}
        onClick={() => onOpenMedia?.(m)}
        className={`group relative block ${MESSAGE_CARD_WIDTH_CLASS} overflow-hidden rounded-xl border bg-card text-left shadow-2xs transition-all hover:ring-2 hover:ring-primary/40 outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer`}
      >
        <div className="dark relative w-full h-[165px] bg-background">
          {poster && !videoPosterBroken ? (
            <img
              src={poster}
              alt={m.content}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onError={() => setVideoPosterBroken(true)}
              className="size-full object-cover opacity-85 transition-transform duration-300 group-hover:scale-[1.03]"
            />
          ) : (
            <div className="flex size-full items-center justify-center bg-muted/15">
              <Film className="size-8 text-muted-foreground/70" />
            </div>
          )}
          <div className="absolute inset-0 flex items-center justify-center bg-background/25">
            <div className="flex size-11 items-center justify-center rounded-full bg-background/70 text-foreground ring-2 ring-foreground/30 backdrop-blur-xs group-hover:bg-primary group-hover:text-primary-foreground transition-colors">
              <Play className="size-5 fill-current ml-0.5" />
            </div>
          </div>
          <div className="absolute bottom-2 right-2 rounded-md bg-background/75 px-1.5 py-0.5 text-[10px] text-foreground tabular-nums">
            {m.duration ? `${m.duration}s` : "视频"}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] bg-card border-t">
          <span className="inline-flex items-center gap-1 truncate font-medium">
            <Film className="size-3 text-primary shrink-0" />
            {m.file_name || m.content}
          </span>
          {m.file_size && (
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {formatBytes(m.file_size)}
            </span>
          )}
        </div>
      </button>
    );
  };

  const renderFileBody = () => {
    const { Icon, cls } = fileIconForExt(m.file_ext);
    return (
      <button
        type="button"
        aria-label={`预览文件：${m.file_name || m.content}`}
        onClick={() => (onPreviewFile ?? onInspectMessage)?.(m)}
        className={`group/file flex ${MESSAGE_CARD_WIDTH_CLASS} items-center gap-3 rounded-xl border bg-card p-3 text-left shadow-2xs hover:border-primary/40 outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors cursor-pointer`}
      >
        <div className={`flex size-10 shrink-0 items-center justify-center rounded-lg ${cls}`}>
          <Icon className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold truncate text-foreground">
            {renderHighlightedText(m.file_name || m.content, highlightQuery)}
          </p>
          <div className="flex h-4 items-center gap-2 mt-1 text-[11px] text-muted-foreground">
            {m.file_ext && (
              <Badge variant="secondary" className="text-[10px] uppercase px-1.5 py-0 h-4">
                {m.file_ext}
              </Badge>
            )}
            <span className="tabular-nums">{formatBytes(m.file_size)}</span>
          </div>
        </div>
        {onPreviewFile && (
          <Eye className="size-3.5 shrink-0 text-muted-foreground/60 group-hover/file:text-primary transition-colors" />
        )}
      </button>
    );
  };

  const renderLinkCardBody = () => {
    const safeLink =
      m.link_url && /^https?:\/\//i.test(m.link_url.trim()) ? m.link_url.trim() : "";
    const rawTitle = (m.link_title || m.content || "").trim() || "分享链接";
    const isChatRecord = !safeLink && rawTitle.endsWith("的聊天记录");
    const fallbackSource =
      m.sub_type === "miniprogram"
        ? "小程序"
        : isChatRecord
          ? "聊天记录"
          : "分享链接";

    let hostLabel = "";
    if (safeLink) {
      try {
        hostLabel = new URL(safeLink).hostname.replace(/^www\./i, "");
      } catch {
        hostLabel = "";
      }
    }

    const normalizedDesc = (m.link_desc ?? "").replace(/\s+/g, " ").trim();
    const displayDesc =
      normalizedDesc && normalizedDesc !== rawTitle
        ? normalizedDesc
        : m.sub_type === "miniprogram"
          ? "微信小程序分享"
          : isChatRecord
            ? "合并转发的聊天记录"
            : hostLabel
              ? `来自 ${hostLabel}`
              : "点击查看分享详情";

    return (
      <article className={`flex ${MESSAGE_CARD_WIDTH_CLASS} flex-col rounded-xl border bg-card p-3 text-left shadow-2xs transition-colors hover:border-primary/40`}>
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1 space-y-1">
            <h3
              title={rawTitle}
              className="text-xs font-semibold leading-snug text-foreground line-clamp-2 break-words"
            >
              {safeLink ? (
                <a
                  href={safeLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-primary transition-colors"
                >
                  {renderHighlightedText(rawTitle, highlightQuery)}
                </a>
              ) : onInspectMessage ? (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  onClick={() => onInspectMessage(m)}
                  className="h-auto min-w-0 p-0 text-left text-xs font-semibold leading-snug text-foreground hover:text-primary hover:no-underline whitespace-normal line-clamp-2 break-words"
                >
                  {renderHighlightedText(rawTitle, highlightQuery)}
                </Button>
              ) : (
                renderHighlightedText(rawTitle, highlightQuery)
              )}
            </h3>
            <p className="text-[11px] leading-snug text-muted-foreground line-clamp-2 break-words">
              {normalizedDesc && normalizedDesc !== rawTitle
                ? renderHighlightedText(displayDesc, highlightQuery)
                : displayDesc}
            </p>
          </div>
          <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Link2 className="size-4" />
          </div>
        </div>

        <footer className="mt-2 flex items-center justify-between gap-2 border-t pt-1.5 text-[10px] leading-4 text-muted-foreground">
          <span className="min-w-0 truncate">{m.link_source || fallbackSource}</span>
          {safeLink ? (
            <a
              href={safeLink}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 text-primary hover:underline shrink-0"
            >
              <ExternalLink className="size-2.5" />
              查看链接
              <span className="sr-only">：{rawTitle}</span>
            </a>
          ) : onInspectMessage ? (
            <Button
              type="button"
              variant="link"
              size="xs"
              onClick={() => onInspectMessage(m)}
              className="h-auto p-0 text-[10px] leading-4 shrink-0"
            >
              查看详情
              <span className="sr-only">：{rawTitle}</span>
            </Button>
          ) : null}
        </footer>
      </article>
    );
  };

  const renderTransferCardBody = () => {
    const isRedPacket = m.sub_type === "redpacket";
    return (
      <div
        className={`overflow-hidden rounded-xl border ${MESSAGE_CARD_WIDTH_CLASS} text-left shadow-2xs ${
          isRedPacket ? "border-destructive/40" : "border-warning/45"
        }`}
      >
        <div
          className={`flex items-center gap-3 px-3.5 py-3 ${
            isRedPacket
              ? "bg-destructive text-destructive-foreground"
              : "bg-warning text-warning-foreground"
          }`}
        >
          <div
            className={`flex size-9 shrink-0 items-center justify-center rounded-full ${
              isRedPacket
                ? "bg-destructive-foreground/20 text-destructive-foreground"
                : "bg-warning-foreground/15 text-warning-foreground"
            }`}
          >
            {isRedPacket ? <Gift className="size-5" /> : <Wallet className="size-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-bold truncate">{m.amount || m.content}</p>
            <p className="text-[11px] opacity-90 truncate">
              {m.transfer_status || (isRedPacket ? "微信红包" : "微信转账")}
            </p>
          </div>
        </div>
        <div className="bg-card px-3 py-1.5 text-[10px] text-muted-foreground border-t border-border/30">
          {isRedPacket ? "微信红包" : "微信转账"}
        </div>
      </div>
    );
  };

  const renderLocationBody = () => (
    <button
      type="button"
      aria-label={`查看位置详情：${m.location_label || m.content}`}
      onClick={() => onInspectMessage?.(m)}
      className={`flex ${MESSAGE_CARD_WIDTH_CLASS} h-[152px] flex-col overflow-hidden rounded-xl border bg-card text-left shadow-2xs hover:border-primary/40 outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors cursor-pointer`}
    >
      <div className="relative h-20 w-full shrink-0 bg-gradient-to-br from-success/15 via-info/15 to-primary/10 flex items-center justify-center">
        <div className="flex size-9 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm">
          <MapPin className="size-4" />
        </div>
        {m.location_lat !== undefined && m.location_lng !== undefined && (
          <span className="absolute bottom-1.5 right-2 rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
            {m.location_lat.toFixed(3)}, {m.location_lng.toFixed(3)}
          </span>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col justify-center p-2.5 space-y-0.5">
        <p className="text-xs font-semibold text-foreground truncate">
          {renderHighlightedText(m.location_label || m.content, highlightQuery)}
        </p>
        <p className="text-[11px] text-muted-foreground line-clamp-2">
          {m.location_address
            ? renderHighlightedText(m.location_address, highlightQuery)
            : "点击查看位置详情"}
        </p>
      </div>
    </button>
  );

  const renderAnimatedEmojiBody = () => {
    const rawEmojiSrc =
      m.media_url ||
      m.thumb_url ||
      (/^https?:\/\//i.test(m.content.trim()) ? m.content.trim() : "");
    const emojiSrc = resolveEmojiMediaUrl(rawEmojiSrc, accountWxid);
    if (emojiSrc && !emojiBroken) {
      return (
        <img
          src={emojiSrc}
          alt="动画表情"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setEmojiBroken(true)}
          className="max-h-32 max-w-32 rounded-xl border bg-card/70 object-contain p-1 shadow-2xs"
        />
      );
    }
    return (
      <div className="inline-flex items-center gap-2 rounded-2xl border bg-card px-3.5 py-2.5 text-xs text-foreground shadow-2xs">
        <Smile className="size-4 text-warning" />
        <span>
          <RichMessageText
            text={m.content || "[动画表情]"}
            highlightQuery={highlightQuery}
            compact
          />
        </span>
      </div>
    );
  };

  const renderTextOrQuoteBody = () => (
    <div
      className={`inline-block max-w-full rounded-2xl border px-3.5 py-2 text-sm text-left whitespace-pre-wrap break-words [overflow-wrap:anywhere] shadow-2xs ${
        isSelf
          ? "rounded-tr-xs bg-primary/14 border-primary/25 text-foreground"
          : "rounded-tl-xs bg-card text-card-foreground"
      }`}
    >
      {m.sub_type === "quote" && m.quote_content && (
        <div className="mb-2 rounded-lg border-l-2 border-primary bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground">
          <span className="font-semibold text-foreground/80">
            {m.quote_sender || "引用消息"}：
          </span>
          <span className="line-clamp-2">
            <RichMessageText text={m.quote_content} highlightQuery={highlightQuery} compact />
          </span>
        </div>
      )}
      <div>
        <RichMessageText
          text={m.content}
          highlightQuery={highlightQuery}
          enlargeStandalone={!(m.sub_type === "quote" && m.quote_content)}
        />
      </div>
    </div>
  );

  const renderBody = () => {
    if (m.msg_type === MSG_TYPE.IMAGE) return renderImageBody();
    if (m.msg_type === MSG_TYPE.VIDEO) return renderVideoBody();
    if (m.msg_type === MSG_TYPE.VOICE) {
      return (
        <VoiceMessageBody
          message={m}
          isSelf={isSelf}
          accountWxid={accountWxid}
          sessionWxid={sessionWxid}
          highlightQuery={highlightQuery}
        />
      );
    }
    if (m.msg_type === MSG_TYPE.APP && m.sub_type === "file") return renderFileBody();
    if (
      m.msg_type === MSG_TYPE.APP &&
      m.sub_type === "link" &&
      !m.link_url &&
      m.content.startsWith("#接龙")
    ) {
      return renderTextOrQuoteBody();
    }
    if (m.msg_type === MSG_TYPE.APP && (m.sub_type === "link" || m.sub_type === "miniprogram")) {
      return renderLinkCardBody();
    }
    if (m.msg_type === MSG_TYPE.APP && (m.sub_type === "transfer" || m.sub_type === "redpacket")) {
      return renderTransferCardBody();
    }
    if (m.msg_type === MSG_TYPE.LOCATION) return renderLocationBody();
    if (m.msg_type === MSG_TYPE.EMOJI) return renderAnimatedEmojiBody();
    return renderTextOrQuoteBody();
  };

  return (
    <div
      id={`msg-${m.id}`}
      className={`group flex items-start gap-2.5 rounded-xl px-2 py-1.5 transition-colors ${
        highlighted
          ? "bg-highlight/20 ring-1 ring-warning/50"
          : selected
          ? "bg-primary/10"
          : "hover:bg-muted/35"
      } ${isSelf ? "flex-row-reverse" : ""}`}
    >
      {selectMode && (
        <Checkbox
          checked={selected}
          onCheckedChange={() => onToggleSelect?.(String(m.id))}
          className="mt-2 shrink-0"
          aria-label="选择消息"
        />
      )}

      <Avatar className="size-8 rounded-lg shrink-0 border mt-0.5">
        <AvatarImage src={m.speak_head} />
        <AvatarFallback className="rounded-lg text-xs font-medium">
          {sender.slice(0, 1)}
        </AvatarFallback>
      </Avatar>

      <div
        className={`min-w-0 max-w-[82%] flex flex-col gap-1 ${
          isSelf ? "items-end" : "items-start"
        }`}
      >
        <div
          className={`flex items-center gap-2 text-[11px] text-muted-foreground ${
            isSelf ? "flex-row-reverse" : ""
          }`}
        >
          <span className="font-medium text-foreground/85 truncate max-w-[160px]">{sender}</span>
          <span
            className="tabular-nums"
            title={formatUnixTime(m.create_time)}
          >
            {formatClockOnly(m.create_time)}
          </span>
          {m.starred && (
            <Star className="size-3 fill-warning text-warning" />
          )}

          {/* 悬浮快捷操作条 */}
          <div className="inline-flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={copyContent}
                  aria-label="复制内容"
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Copy />
                </Button>
              </TooltipTrigger>
              <TooltipContent>复制内容</TooltipContent>
            </Tooltip>
            {onLocateInContext && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => onLocateInContext(m)}
                    aria-label="在全部记录中定位此消息"
                    className="text-muted-foreground hover:text-primary"
                  >
                    <LocateFixed />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>在全部记录中定位</TooltipContent>
              </Tooltip>
            )}
            {onInspectMessage && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => onInspectMessage(m)}
                    aria-label="查看消息详情"
                    className="text-muted-foreground hover:text-primary"
                  >
                    <Info />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>查看消息详情</TooltipContent>
              </Tooltip>
            )}
            {onToggleStar && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => onToggleStar(m)}
                    aria-label={m.starred ? "取消收藏" : "收藏此消息"}
                    className="text-muted-foreground hover:text-warning"
                  >
                    <Star
                      className={m.starred ? "fill-warning text-warning" : ""}
                    />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{m.starred ? "取消收藏" : "收藏此消息"}</TooltipContent>
              </Tooltip>
            )}
            {onDeleteMessage && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => onDeleteMessage(m)}
                    aria-label="删除此消息"
                    className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>删除此消息</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {renderBody()}
      </div>
    </div>
  );
});
