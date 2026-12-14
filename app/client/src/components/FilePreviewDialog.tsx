import { useEffect, useState } from "react";
import {
  Archive,
  Code2,
  Download,
  ExternalLink,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  Globe,
  Image as ImageIcon,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  Music,
  Presentation,
  ShieldCheck,
} from "lucide-react";
import { DecodedVideoPlayer } from "@/components/DecodedVideoPlayer";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  api,
  buildMessageFileRawUrl,
  formatBytes,
  formatUnixTime,
} from "@/lib/api";
import {
  DocxView,
  PptxView,
  SheetTable,
  TextCodeView,
} from "@/components/preview/FilePreviewRenderers";
import { getErrorMessage } from "@/lib/utils";
import type {
  ChatMessage,
  FilePreviewKind,
  FilePreviewResponse,
} from "@/types/amicite";

interface FilePreviewDialogProps {
  open: boolean;
  message: ChatMessage | null;
  accountWxid: string;
  sessionWxid?: string;
  onOpenChange: (open: boolean) => void;
  onInspectMessage?: (msg: ChatMessage) => void;
}

function previewKindLabel(kind: FilePreviewKind, ext: string): string {
  switch (kind) {
    case "pdf":
      return "PDF 文档";
    case "docx":
      return "Word 文档";
    case "xlsx":
      return "Excel 表格";
    case "pptx":
      return "PPT 演示文稿";
    case "csv":
      return ext === "tsv" ? "TSV 表格" : "CSV 表格";
    case "html":
      return "HTML 网页";
    case "markdown":
      return "Markdown 文档";
    case "json":
      return "JSON 数据";
    case "text":
      return "文本 / 代码";
    case "zip":
      return "ZIP 压缩包";
    case "image":
      return "图片文件";
    case "video":
      return "视频文件";
    case "audio":
      return "音频文件";
    default:
      return ext ? `${ext.toUpperCase()} 文件` : "文件附件";
  }
}

function PreviewKindIcon({ kind }: { kind: FilePreviewKind }) {
  switch (kind) {
    case "xlsx":
    case "csv":
      return <FileSpreadsheet className="size-4 text-success" />;
    case "pptx":
      return <Presentation className="size-4 text-warning" />;
    case "html":
      return <Globe className="size-4 text-primary" />;
    case "json":
    case "markdown":
    case "text":
      return <FileCode2 className="size-4 text-info" />;
    case "zip":
      return <Archive className="size-4 text-warning" />;
    case "image":
      return <ImageIcon className="size-4 text-primary" />;
    case "video":
      return <Film className="size-4 text-primary" />;
    case "audio":
      return <Music className="size-4 text-primary" />;
    default:
      return <FileText className="size-4 text-info" />;
  }
}

export function FilePreviewDialog({
  open,
  message,
  accountWxid,
  sessionWxid,
  onOpenChange,
  onInspectMessage,
}: FilePreviewDialogProps) {
  const [maximized, setMaximized] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<FilePreviewResponse | null>(null);

  const effectiveSess = (message?.session_wxid || sessionWxid || "").trim();
  const msgId = message ? String(message.id) : "";

  useEffect(() => {
    if (!open || !message || !effectiveSess || !msgId) {
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setData(null);

    api
      .getFilePreview(
        { w: accountWxid, sess: effectiveSess, id: msgId },
        controller.signal
      )
      .then((res) => {
        if (!controller.signal.aborted) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(getErrorMessage(err, "文件预览加载失败"));
        setLoading(false);
      });

    return () => controller.abort();
  }, [open, message, accountWxid, effectiveSess, msgId]);

  if (!message) return null;

  const fileName = data?.file_name || message.file_name || message.content || "文件预览";
  const fileExt = (data?.file_ext || message.file_ext || "").toLowerCase();
  const fileSize = data?.file_size || message.file_size || 0;
  const previewKind: FilePreviewKind = data?.preview_kind ?? "unsupported";

  const fallbackDownloadUrl = effectiveSess
    ? buildMessageFileRawUrl({
        w: accountWxid,
        sess: effectiveSess,
        id: msgId,
        download: true,
      })
    : "";
  const downloadUrl = data?.download_url || fallbackDownloadUrl;
  const rawUrl = data?.raw_url || "";
  const canOpenInlineNewTab =
    Boolean(data?.available && rawUrl) &&
    (previewKind === "pdf" ||
      previewKind === "image" ||
      previewKind === "video" ||
      previewKind === "audio");

  const renderContent = () => {
    if (loading) {
      return (
        <div className="flex-1 min-h-0 p-6 space-y-4">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            <span>正在加载并解析文件内容...</span>
          </div>
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-64 w-full rounded-xl" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      );
    }

    if (error) {
      return (
        <div className="flex-1 min-h-0 flex items-center justify-center p-6">
          <Alert variant="destructive" className="max-w-lg">
            <AlertTitle>文件预览加载失败</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </div>
      );
    }

    if (!data) return null;

    if (!data.available) {
      return (
        <Empty className="flex-1 p-6">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FileText className="size-6 text-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle className="text-base">暂无法在线预览该文件</EmptyTitle>
            <EmptyDescription className="max-w-md text-xs leading-relaxed">
              {data.unavailable_reason || "当前归档数据中未找到该文件的实体内容。"}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    }

    if (previewKind === "pdf") {
      return (
        <div className="flex-1 min-h-0 bg-muted/20">
          <iframe
            title={fileName}
            src={`${rawUrl}#toolbar=1`}
            className="size-full border-0 bg-background"
          />
        </div>
      );
    }

    if (previewKind === "docx") {
      return <DocxView blocks={data.blocks ?? []} truncated={data.truncated} />;
    }

    if (previewKind === "xlsx") {
      const sheets = data.sheets ?? [];
      if (sheets.length === 0) {
        return (
          <Empty className="flex-1 p-6">
            <EmptyHeader>
              <EmptyTitle className="text-sm">未在工作簿中读取到工作表</EmptyTitle>
            </EmptyHeader>
          </Empty>
        );
      }
      return (
        <Tabs defaultValue="0" className="flex flex-col flex-1 min-h-0 p-4 gap-3">
          {sheets.length > 1 && (
            <TabsList className="w-fit max-w-full overflow-x-auto">
              {sheets.map((s, idx) => (
                <TabsTrigger key={idx} value={String(idx)} className="text-xs">
                  {s.name}
                </TabsTrigger>
              ))}
            </TabsList>
          )}
          {sheets.map((s, idx) => (
            <TabsContent
              key={idx}
              value={String(idx)}
              className="flex flex-col flex-1 min-h-0 mt-0"
            >
              <SheetTable sheet={s} />
            </TabsContent>
          ))}
        </Tabs>
      );
    }

    if (previewKind === "csv") {
      const sheet = data.sheets?.[0];
      return (
        <Tabs defaultValue="table" className="flex flex-col flex-1 min-h-0 p-4 gap-3">
          <div className="flex items-center justify-between gap-2 shrink-0">
            <TabsList>
              <TabsTrigger value="table" className="text-xs gap-1.5">
                <FileSpreadsheet className="size-3.5" />
                表格视图
              </TabsTrigger>
              <TabsTrigger value="raw" className="text-xs gap-1.5">
                <Code2 className="size-3.5" />
                原始文本
              </TabsTrigger>
            </TabsList>
            {data.encoding && (
              <Badge variant="secondary" className="text-[10px] font-mono">
                {data.encoding}
              </Badge>
            )}
          </div>
          <TabsContent value="table" className="flex flex-col flex-1 min-h-0 mt-0">
            {sheet ? (
              <SheetTable sheet={sheet} />
            ) : (
              <Empty className="h-64">
                <EmptyHeader>
                  <EmptyTitle className="text-sm">无法解析表格数据</EmptyTitle>
                </EmptyHeader>
              </Empty>
            )}
          </TabsContent>
          <TabsContent value="raw" className="flex flex-col flex-1 min-h-0 mt-0 -m-4">
            <TextCodeView
              text={data.text ?? ""}
              kind="text"
              encoding={data.encoding}
              truncated={data.truncated}
            />
          </TabsContent>
        </Tabs>
      );
    }

    if (previewKind === "pptx") {
      return <PptxView slides={data.slides ?? []} />;
    }

    if (previewKind === "html") {
      const cspMeta =
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; media-src \'none\'; connect-src \'none\'; form-action \'none\'; base-uri \'none\'">';
      const rawHtml = data.text ?? "";
      const sandboxedHtml = /<head[\s>]/i.test(rawHtml)
        ? rawHtml.replace(/<head(\s[^>]*)?>/i, (m) => `${m}${cspMeta}`)
        : `${cspMeta}${rawHtml}`;
      return (
        <Tabs defaultValue="sandbox" className="flex flex-col flex-1 min-h-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-4 py-2 shrink-0">
            <TabsList>
              <TabsTrigger value="sandbox" className="text-xs gap-1.5">
                <Globe className="size-3.5" />
                静态预览
              </TabsTrigger>
              <TabsTrigger value="source" className="text-xs gap-1.5">
                <Code2 className="size-3.5" />
                源代码
              </TabsTrigger>
            </TabsList>
            <Badge variant="outline" className="text-[10px] gap-1 text-success border-success/40">
              <ShieldCheck className="size-3" />
              离线沙箱隔离（禁用脚本与外联）
            </Badge>
          </div>
          <TabsContent value="sandbox" className="flex-1 min-h-0 mt-0 bg-background">
            <iframe
              title={fileName}
              sandbox=""
              referrerPolicy="no-referrer"
              srcDoc={sandboxedHtml}
              className="size-full border-0 bg-background"
            />
          </TabsContent>
          <TabsContent value="source" className="flex flex-col flex-1 min-h-0 mt-0">
            <TextCodeView
              text={rawHtml}
              kind="text"
              encoding={data.encoding}
              truncated={data.truncated}
            />
          </TabsContent>
        </Tabs>
      );
    }

    if (previewKind === "text" || previewKind === "markdown" || previewKind === "json") {
      return (
        <TextCodeView
          text={data.text ?? ""}
          kind={previewKind}
          encoding={data.encoding}
          truncated={data.truncated}
          showFormatJson={previewKind === "json"}
        />
      );
    }

    if (previewKind === "zip") {
      const entries = data.entries ?? [];
      const stats = data.zip_stats;
      return (
        <div className="flex flex-col flex-1 min-h-0 p-4 gap-3">
          {stats && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/25 px-3.5 py-2 text-xs text-muted-foreground tabular-nums shrink-0">
              <span>
                共 {stats.total_files} 个文件、{stats.total_dirs} 个目录，解压总大小{" "}
                <strong className="text-foreground">
                  {formatBytes(stats.total_uncompressed_bytes)}
                </strong>
              </span>
              {stats.truncated && (
                <Badge variant="outline" className="text-[10px] text-warning border-warning/40">
                  仅展示前 {entries.length} 条目录
                </Badge>
              )}
            </div>
          )}
          <ScrollArea className="flex-1 min-h-0 rounded-lg border bg-background">
            <table className="w-full border-collapse text-xs tabular-nums">
              <thead className="sticky top-0 z-10 bg-muted text-muted-foreground">
                <tr>
                  <th className="border-b px-3 py-2 text-left font-medium">文件路径</th>
                  <th className="border-b px-3 py-2 text-right font-medium w-28">原始大小</th>
                  <th className="border-b px-3 py-2 text-right font-medium w-28">压缩后</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry, idx) => (
                  <tr key={idx} className="hover:bg-muted/25">
                    <td className="border-b px-3 py-1.5 font-mono text-foreground break-all">
                      <span className="inline-flex items-center gap-1.5">
                        {entry.is_dir ? (
                          <Folder className="size-3.5 text-warning shrink-0" />
                        ) : (
                          <FileText className="size-3.5 text-muted-foreground shrink-0" />
                        )}
                        {entry.name}
                      </span>
                    </td>
                    <td className="border-b px-3 py-1.5 text-right text-muted-foreground">
                      {entry.is_dir ? "—" : formatBytes(entry.size)}
                    </td>
                    <td className="border-b px-3 py-1.5 text-right text-muted-foreground">
                      {entry.is_dir ? "—" : formatBytes(entry.compressed_size)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        </div>
      );
    }

    if (previewKind === "image") {
      return (
        <div className="dark flex-1 min-h-0 flex items-center justify-center bg-background text-foreground p-4">
          <img
            src={rawUrl}
            alt={fileName}
            className="max-h-full max-w-full rounded-lg object-contain"
          />
        </div>
      );
    }

    if (previewKind === "video") {
      return (
        <div className="dark flex-1 min-h-0 flex items-center justify-center bg-background text-foreground p-4">
          <DecodedVideoPlayer
            accountWxid={accountWxid}
            sessionWxid={effectiveSess}
            messageId={msgId}
            posterUrl={message.thumb_url || ""}
            width={message.media_width}
            height={message.media_height}
            duration={message.duration}
            autoPlay={false}
            maxHeightClassName="max-h-full"
          />
        </div>
      );
    }

    if (previewKind === "audio") {
      return (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-4 p-6 bg-muted/15">
          <div className="flex size-16 items-center justify-center rounded-2xl border bg-card shadow-xs">
            <Music className="size-8 text-primary" />
          </div>
          <p className="text-sm font-semibold text-foreground">{fileName}</p>
          <audio src={rawUrl} controls className="w-full max-w-md" />
        </div>
      );
    }

    return (
      <Empty className="flex-1 p-6">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileText className="size-6 text-info" />
          </EmptyMedia>
          <EmptyTitle className="text-base">
            暂不支持直接在线预览 {fileExt ? `.${fileExt}` : "此"} 格式
          </EmptyTitle>
          <EmptyDescription className="max-w-md text-xs leading-relaxed">
            {data.unavailable_reason ||
              "该文件属于二进制或专用格式，可直接下载原始文件后使用对应桌面软件打开。"}
          </EmptyDescription>
        </EmptyHeader>
        {downloadUrl && (
          <EmptyContent>
            <Button asChild size="sm">
              <a href={downloadUrl} download={fileName}>
                <Download className="size-4" />
                下载原文件（{formatBytes(fileSize)}）
              </a>
            </Button>
          </EmptyContent>
        )}
      </Empty>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
        className={`flex flex-col gap-0 overflow-hidden p-0 transition-all ${
          maximized
            ? "sm:max-w-[95vw] h-[93svh]"
            : "sm:max-w-4xl h-[82svh]"
        }`}
      >
        <DialogHeader className="border-b bg-muted/25 px-5 py-3.5 pr-12 text-left shrink-0">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border bg-background">
                <PreviewKindIcon kind={previewKind} />
              </div>
              <div className="min-w-0 space-y-1">
                <DialogTitle className="text-sm sm:text-base font-semibold leading-snug break-all pr-2">
                  {fileName}
                </DialogTitle>
                <DialogDescription className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
                  <span>{previewKindLabel(previewKind, fileExt)}</span>
                  {fileSize > 0 && <span>· {formatBytes(fileSize)}</span>}
                  {message.create_time > 0 && (
                    <span>· {formatUnixTime(message.create_time)}</span>
                  )}
                </DialogDescription>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => setMaximized((v) => !v)}
                    aria-label={maximized ? "还原预览窗口大小" : "最大化预览窗口"}
                  >
                    {maximized ? (
                      <Minimize2 className="size-4" />
                    ) : (
                      <Maximize2 className="size-4" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {maximized ? "还原窗口大小" : "最大化预览"}
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
        </DialogHeader>

        <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
          {renderContent()}
        </div>

        <DialogFooter className="border-t bg-muted/25 px-5 py-3 flex-row flex-wrap items-center justify-between gap-2 sm:justify-between shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            {onInspectMessage && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  onOpenChange(false);
                  onInspectMessage(message);
                }}
              >
                <Info className="size-3.5" />
                消息详情
              </Button>
            )}
            {canOpenInlineNewTab && (
              <Button asChild type="button" variant="outline" size="sm">
                <a href={rawUrl} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="size-3.5" />
                  新窗口打开
                </a>
              </Button>
            )}
            {data?.available && downloadUrl && (
              <Button asChild type="button" size="sm">
                <a href={downloadUrl} download={fileName}>
                  <Download className="size-3.5" />
                  下载原文件
                </a>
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
