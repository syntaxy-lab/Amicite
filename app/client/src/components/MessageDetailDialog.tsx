import {
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Film,
  Gift,
  Hash,
  Image as ImageIcon,
  Info,
  Link2,
  Loader2,
  MapPin,
  Mic,
  Pause,
  Play,
  Quote,
  Star,
  Tag,
  Trash2,
  User,
  Wallet,
} from "lucide-react";
import { RichMessageText } from "@/components/RichMessageText";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  buildMessageFileRawUrl,
  formatBytes,
  formatUnixTimeWithSeconds,
} from "@/lib/api";
import { copyTextWithToast } from "@/lib/browser";
import { MSG_TYPE, isVisualMediaMsgType } from "@/lib/constants";
import { getMessageSenderName } from "@/lib/utils";
import { makeVoiceKey, toggleVoicePlayback, useVoicePlayer } from "@/lib/voicePlayer";
import type { ChatMessage } from "@/types/amicite";

interface MessageDetailDialogProps {
  open: boolean;
  message: ChatMessage | null;
  accountWxid?: string;
  sessionWxid?: string;
  sessionName?: string;
  isSelf?: boolean;
  onOpenChange: (open: boolean) => void;
  onToggleStar?: (msg: ChatMessage) => void;
  onDeleteMessage?: (msg: ChatMessage) => void;
  onOpenMedia?: (msg: ChatMessage) => void;
  onPreviewFile?: (msg: ChatMessage) => void;
}

function getMessageTypeLabel(m: ChatMessage): string {
  if (m.msg_type === MSG_TYPE.TEXT) return "文本消息";
  if (m.msg_type === MSG_TYPE.IMAGE) return "图片消息";
  if (m.msg_type === MSG_TYPE.VOICE) return "语音消息";
  if (m.msg_type === MSG_TYPE.CARD) return "个人名片";
  if (m.msg_type === MSG_TYPE.VIDEO) return "视频消息";
  if (m.msg_type === MSG_TYPE.EMOJI) return "动画表情";
  if (m.msg_type === MSG_TYPE.LOCATION) return "位置消息";
  if (m.msg_type === MSG_TYPE.SYSTEM || m.msg_type === MSG_TYPE.RECALL_SYS) return "系统消息";
  if (m.msg_type === MSG_TYPE.APP) {
    if (m.sub_type === "file") return "文件附件";
    if (m.sub_type === "link") {
      if (!m.link_url && m.content.startsWith("#接龙")) return "群接龙";
      if (m.link_source === "微信视频号") return "微信视频号";
      if (m.link_source === "聊天记录" || (!m.link_url && m.link_title?.endsWith("的聊天记录"))) {
        return "聊天记录";
      }
      return "链接 / 文章";
    }
    if (m.sub_type === "miniprogram") return "小程序卡片";
    if (m.sub_type === "quote") return "引用回复";
    if (m.sub_type === "transfer") return "微信转账";
    if (m.sub_type === "redpacket") return "微信红包";
    return "富文本卡片";
  }
  return `消息类型 #${m.msg_type}`;
}

export function MessageDetailDialog({
  open,
  message: m,
  accountWxid = "",
  sessionWxid = "",
  sessionName,
  isSelf = false,
  onOpenChange,
  onToggleStar,
  onDeleteMessage,
  onOpenMedia,
  onPreviewFile,
}: MessageDetailDialogProps) {
  const voicePlayer = useVoicePlayer();
  if (!m) return null;
  const resolvedSess = (sessionWxid || m.session_wxid || "").trim();
  const voiceKey = makeVoiceKey(accountWxid, resolvedSess, m.id);
  const voiceActive = voicePlayer.activeKey === voiceKey;
  const voiceLoading = voiceActive && voicePlayer.status === "loading";
  const voicePlaying = voiceActive && voicePlayer.status === "playing";

  const sender = getMessageSenderName(m);
  const typeLabel = getMessageTypeLabel(m);
  const exactTime = formatUnixTimeWithSeconds(m.create_time);
  const safeLink =
    m.link_url && /^https?:\/\//i.test(m.link_url.trim()) ? m.link_url.trim() : "";
  const isVisualMedia = isVisualMediaMsgType(m.msg_type);
  const hasFileInfo = Boolean(m.file_name || m.file_size || m.file_ext);
  const hasLocationInfo =
    m.msg_type === MSG_TYPE.LOCATION ||
    Boolean(
      m.location_label ||
        m.location_address ||
        (m.location_lat !== undefined && m.location_lng !== undefined)
    );
  const hasLinkInfo = Boolean(m.link_title || m.link_url || m.link_desc || m.link_source);
  const hasVoiceInfo = m.msg_type === MSG_TYPE.VOICE || Boolean(m.voice_text);
  const hasTransferInfo = Boolean(m.amount || m.transfer_status);
  const hasQuoteInfo = Boolean(m.quote_content);

  const copyText = (text: string, label: string) => {
    void copyTextWithToast(text, `已复制${label}`);
  };

  const copyFullSummary = () => {
    const lines = [
      `发送者: ${sender}${m.speak ? ` (${m.speak})` : ""}`,
      ...(sessionName ? [`所属会话: ${sessionName}`] : []),
      `精确时间: ${exactTime}`,
      `消息 ID: ${m.id}`,
      `消息类型: ${typeLabel} (type=${m.msg_type}${m.sub_type ? `/${m.sub_type}` : ""})`,
      `消息正文: ${m.content}`,
    ];
    if (m.voice_text) lines.push(`语音转文字: ${m.voice_text}`);
    if (m.file_name) {
      lines.push(
        `文件信息: ${m.file_name}${m.file_ext ? ` (.${m.file_ext})` : ""}${
          m.file_size ? ` · ${formatBytes(m.file_size)}` : ""
        }`
      );
    }
    if (m.location_label || m.location_address) {
      lines.push(
        `位置: ${[m.location_label, m.location_address].filter(Boolean).join(" - ")}${
          m.location_lat !== undefined && m.location_lng !== undefined
            ? ` (${m.location_lat}, ${m.location_lng})`
            : ""
        }`
      );
    }
    if (m.link_url) lines.push(`链接地址: ${m.link_url}`);
    copyText(lines.join("\n"), "消息完整详情");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
        className="sm:max-w-[580px] p-0 overflow-hidden gap-0 bg-card"
      >
        <div className="px-5 pt-5 pb-3.5 border-b bg-card">
          <DialogHeader>
            <div className="flex items-center gap-3 pr-8">
              <Avatar className="size-10 rounded-xl border shrink-0">
                <AvatarImage src={m.speak_head} />
                <AvatarFallback className="rounded-xl text-sm font-semibold bg-primary/10 text-primary">
                  {sender.slice(0, 1)}
                </AvatarFallback>
              </Avatar>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <DialogTitle className="text-base truncate">消息与附件详情</DialogTitle>
                  <Badge variant="secondary" className="text-[10px]">
                    {typeLabel}
                  </Badge>
                  {m.starred && (
                    <Badge
                      variant="warning"
                      className="text-[10px] gap-0.5"
                    >
                      <Star className="size-2.5 fill-current" />
                      已收藏
                    </Badge>
                  )}
                </div>
                <DialogDescription className="text-xs truncate mt-0.5">
                  {sessionName ? `${sessionName} · ` : ""}
                  {sender} · {exactTime}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
        </div>

        <ScrollArea className="max-h-[62svh]">
          <div className="p-5 space-y-4">
            {/* 基础元数据 */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
              <div className="rounded-xl border bg-muted/25 p-3 space-y-1">
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <User className="size-3 text-primary" />
                  <span>发送者</span>
                  <Badge variant="outline" className="ml-auto text-[10px] py-0 h-4">
                    {m.speak === "system" ? "系统" : isSelf ? "我发出" : "对方"}
                  </Badge>
                </div>
                <p className="font-medium text-foreground truncate">{sender}</p>
                {m.speak_name && m.speak_name !== sender && (
                  <p className="text-[11px] text-muted-foreground truncate">
                    原昵称：{m.speak_name}
                  </p>
                )}
              </div>

              <div className="rounded-xl border bg-muted/25 p-3 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Info className="size-3 text-primary" />
                    微信号 / ID
                  </span>
                  {m.speak && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => copyText(m.speak ?? "", "微信号")}
                          className="size-5 text-muted-foreground hover:text-foreground"
                          aria-label="复制微信号"
                        >
                          <Copy className="size-3" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>复制微信号</TooltipContent>
                    </Tooltip>
                  )}
                </div>
                <p className="font-mono text-foreground truncate">
                  {m.speak || "未知"}
                </p>
              </div>

              <div className="rounded-xl border bg-muted/25 p-3 space-y-1">
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Clock className="size-3 text-primary" />
                  <span>精确时间</span>
                </div>
                <p className="font-medium tabular-nums text-foreground">{exactTime}</p>
              </div>

              <div className="rounded-xl border bg-muted/25 p-3 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Hash className="size-3 text-primary" />
                    消息 ID / 类型
                  </span>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => copyText(String(m.id), "消息 ID")}
                        className="size-5 text-muted-foreground hover:text-foreground"
                        aria-label="复制消息 ID"
                      >
                        <Copy className="size-3" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>复制消息 ID</TooltipContent>
                  </Tooltip>
                </div>
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-mono text-foreground truncate">{String(m.id)}</span>
                  <Badge variant="secondary" className="text-[10px] shrink-0 font-mono">
                    <Tag className="size-2.5 mr-0.5" />
                    {m.msg_type}
                    {m.sub_type ? `:${m.sub_type}` : ""}
                  </Badge>
                </div>
              </div>
            </div>

            {/* 媒体预览 */}
            {isVisualMedia && (m.thumb_url || m.media_url) && (
              <div className="rounded-xl border bg-muted/20 overflow-hidden">
                <div className="flex items-center justify-between px-3 py-2 border-b text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    {m.msg_type === MSG_TYPE.VIDEO ? (
                      <Film className="size-3.5 text-primary" />
                    ) : (
                      <ImageIcon className="size-3.5 text-primary" />
                    )}
                    {m.msg_type === MSG_TYPE.VIDEO ? "视频预览" : "图片预览"}
                  </span>
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                    {m.media_width && m.media_height && (
                      <span>
                        {m.media_width} × {m.media_height}
                      </span>
                    )}
                    {m.duration ? <span>{m.duration}s</span> : null}
                    {onOpenMedia && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5"
                        onClick={() => {
                          onOpenChange(false);
                          onOpenMedia(m);
                        }}
                      >
                        {m.msg_type === MSG_TYPE.VIDEO ? "播放视频" : "打开灯箱"}
                      </Button>
                    )}
                  </div>
                </div>
                <div className="dark p-3 flex justify-center bg-background text-foreground">
                  {m.msg_type === MSG_TYPE.VIDEO ? (
                    m.thumb_url ? (
                      <img
                        src={m.thumb_url}
                        alt={m.content}
                        className="max-h-48 rounded-lg object-contain"
                      />
                    ) : (
                      <div className="flex flex-col items-center gap-1.5 py-6 text-xs text-muted-foreground">
                        <Film className="size-7 text-primary/70" />
                        <span>点击「播放视频」在线解码播放</span>
                      </div>
                    )
                  ) : (
                    <img
                      src={m.media_url || m.thumb_url}
                      alt={m.content}
                      className="max-h-48 rounded-lg object-contain"
                    />
                  )}
                </div>
              </div>
            )}

            {/* 文件元数据 */}
            {hasFileInfo && (
              <div className="rounded-xl border bg-muted/20 p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                    <FileText className="size-3.5 text-info" />
                    文件附件信息
                  </span>
                  {m.file_ext && (
                    <Badge variant="secondary" className="text-[10px] uppercase">
                      .{m.file_ext}
                    </Badge>
                  )}
                </div>
                <div className="space-y-1.5 text-xs">
                  {m.file_name && (
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-muted-foreground shrink-0">文件名</span>
                      <span className="font-medium text-right break-all">{m.file_name}</span>
                    </div>
                  )}
                  {m.file_size !== undefined && m.file_size > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">文件大小</span>
                      <span className="font-medium tabular-nums">
                        {formatBytes(m.file_size)} ({m.file_size.toLocaleString()} B)
                      </span>
                    </div>
                  )}
                  {m.file_ext && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">扩展名</span>
                      <span className="font-mono uppercase">{m.file_ext}</span>
                    </div>
                  )}
                </div>
                {m.sub_type === "file" && accountWxid && resolvedSess && (
                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t">
                    {onPreviewFile && (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          onOpenChange(false);
                          onPreviewFile(m);
                        }}
                      >
                        <Eye className="size-3.5" />
                        在线预览
                      </Button>
                    )}
                    <Button asChild type="button" variant="outline" size="sm">
                      <a
                        href={buildMessageFileRawUrl({
                          w: accountWxid,
                          sess: resolvedSess,
                          id: String(m.id),
                          download: true,
                        })}
                        download={m.file_name || undefined}
                      >
                        <Download className="size-3.5" />
                        下载文件
                      </a>
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* 位置元数据 */}
            {hasLocationInfo && (
              <div className="rounded-xl border bg-muted/20 p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                    <MapPin className="size-3.5 text-success" />
                    位置详情
                  </span>
                  {m.location_lat !== undefined && m.location_lng !== undefined && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2"
                      onClick={() =>
                        copyText(`${m.location_lat}, ${m.location_lng}`, "经纬度坐标")
                      }
                    >
                      <Copy className="size-3" />
                      复制坐标
                    </Button>
                  )}
                </div>
                <div className="space-y-1.5">
                  {m.location_label && (
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-muted-foreground shrink-0">地点名称</span>
                      <span className="font-medium text-right">{m.location_label}</span>
                    </div>
                  )}
                  {m.location_address && (
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-muted-foreground shrink-0">详细地址</span>
                      <span className="text-right break-words">{m.location_address}</span>
                    </div>
                  )}
                  {m.location_lat !== undefined && m.location_lng !== undefined && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">经纬度坐标</span>
                      <span className="font-mono tabular-nums">
                        {m.location_lat.toFixed(6)}, {m.location_lng.toFixed(6)}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* 链接元数据 */}
            {hasLinkInfo && (
              <div className="rounded-xl border bg-muted/20 p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                    <Link2 className="size-3.5 text-primary" />
                    链接 / 文章信息
                  </span>
                  {m.link_source && (
                    <Badge variant="secondary" className="text-[10px]">
                      {m.link_source}
                    </Badge>
                  )}
                </div>
                {m.link_title && <p className="font-semibold text-foreground">{m.link_title}</p>}
                {m.link_desc && (
                  <p className="text-muted-foreground leading-relaxed">{m.link_desc}</p>
                )}
                {m.link_url && (
                  <div className="flex items-center justify-between gap-2 rounded-lg border bg-background px-2.5 py-1.5">
                    <span className="font-mono text-[11px] text-muted-foreground truncate">
                      {m.link_url}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label="复制链接地址"
                            onClick={() => copyText(m.link_url ?? "", "链接地址")}
                          >
                            <Copy className="size-3" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>复制链接地址</TooltipContent>
                      </Tooltip>
                      {safeLink && (
                        <a
                          href={safeLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-primary hover:bg-primary/10"
                        >
                          <ExternalLink className="size-3" />
                          打开
                        </a>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 语音信息与转文字 */}
            {hasVoiceInfo && (
              <div className="rounded-xl border bg-muted/20 p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                    <Mic className="size-3.5 text-success" />
                    语音与转文字
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {m.duration !== undefined && (
                      <Badge variant="secondary" className="text-[10px] tabular-nums">
                        时长 {m.duration} 秒
                      </Badge>
                    )}
                    {m.msg_type === MSG_TYPE.VOICE && (
                      <Button
                        type="button"
                        variant={voicePlaying ? "default" : "outline"}
                        size="sm"
                        className="px-2.5 whitespace-nowrap shrink-0"
                        disabled={voiceLoading}
                        onClick={() =>
                          void toggleVoicePlayback({
                            accountWxid,
                            sessionWxid: resolvedSess,
                            message: m,
                          })
                        }
                      >
                        {voiceLoading ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : voicePlaying ? (
                          <Pause className="size-3.5" />
                        ) : (
                          <Play className="size-3.5" />
                        )}
                        {voiceLoading ? "解码中" : voicePlaying ? "暂停" : "播放语音"}
                      </Button>
                    )}
                    {m.voice_text && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="px-2.5 whitespace-nowrap shrink-0"
                        onClick={() => copyText(m.voice_text ?? "", "语音转文字")}
                      >
                        <Copy className="size-3.5" />
                        复制转写
                      </Button>
                    )}
                  </div>
                </div>
                {m.voice_text ? (
                  <p className="rounded-lg border bg-background p-2.5 leading-relaxed text-foreground whitespace-pre-wrap break-words">
                    {m.voice_text}
                  </p>
                ) : (
                  <p className="text-muted-foreground">该语音消息暂无转文字记录</p>
                )}
              </div>
            )}

            {/* 引用信息 */}
            {hasQuoteInfo && (
              <div className="rounded-xl border bg-muted/20 p-3.5 space-y-1.5 text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <Quote className="size-3.5 text-primary" />
                  引用原消息
                </span>
                <div className="rounded-lg border-l-2 border-primary bg-background px-3 py-2">
                  {m.quote_sender && (
                    <p className="font-medium text-foreground/85 mb-0.5">{m.quote_sender}</p>
                  )}
                  <p className="text-muted-foreground whitespace-pre-wrap break-words">
                    <RichMessageText text={m.quote_content ?? ""} compact />
                  </p>
                </div>
              </div>
            )}

            {/* 转账 / 红包 */}
            {hasTransferInfo && (
              <div
                className={`rounded-xl border p-3.5 space-y-1.5 text-xs ${
                  m.sub_type === "redpacket"
                    ? "border-destructive/30 bg-destructive/8"
                    : "border-warning/30 bg-warning/8"
                }`}
              >
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  {m.sub_type === "redpacket" ? (
                    <Gift className="size-3.5 text-destructive" />
                  ) : (
                    <Wallet className="size-3.5 text-warning" />
                  )}
                  {m.sub_type === "redpacket" ? "微信红包记录" : "微信转账记录"}
                </span>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">金额 / 摘要</span>
                  <span className="font-bold text-sm">{m.amount || m.content}</span>
                </div>
                {m.transfer_status && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">状态</span>
                    <span>{m.transfer_status}</span>
                  </div>
                )}
              </div>
            )}

            {/* 原始正文内容 */}
            <div className="rounded-xl border bg-muted/20 p-3.5 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-foreground">归档消息内容</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2"
                  onClick={() => copyText(m.content, "消息内容")}
                >
                  <Copy className="size-3" />
                  复制正文
                </Button>
              </div>
              <p className="rounded-lg border bg-background p-2.5 text-xs text-foreground leading-relaxed whitespace-pre-wrap break-words select-text">
                <RichMessageText text={m.content} compact />
              </p>
            </div>
          </div>
        </ScrollArea>

        <DialogFooter className="border-t bg-muted/25 px-5 py-3 flex-row flex-wrap items-center justify-between gap-2 sm:justify-between">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={copyFullSummary}
            >
              <Copy className="size-3.5" />
              复制详情
            </Button>
            {onToggleStar && m.msg_type !== MSG_TYPE.SYSTEM && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onToggleStar(m)}
              >
                <Star
                  className={`size-3.5 ${
                    m.starred ? "fill-warning text-warning" : ""
                  }`}
                />
                {m.starred ? "取消收藏" : "收藏"}
              </Button>
            )}
            {onDeleteMessage && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => onDeleteMessage(m)}
              >
                <Trash2 className="size-3.5" />
                删除
              </Button>
            )}
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onOpenChange(false)}
          >
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
