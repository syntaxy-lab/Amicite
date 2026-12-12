import { useId, useMemo, useState } from "react";
import { Copy } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { copyTextWithToast } from "@/lib/browser";
import type {
  DocxPreviewBlock,
  FilePreviewKind,
  PptxPreviewSlide,
  SpreadsheetPreviewSheet,
} from "@/types/amicite";

function toExcelColName(index: number): string {
  let n = index + 1;
  let name = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** Renders an interactive spreadsheet grid for XLSX/CSV preview sheets. */
export function SheetTable({ sheet }: { sheet: SpreadsheetPreviewSheet }) {
  const colCount = useMemo(() => {
    let maxCols = sheet.rows[0]?.length ?? 0;
    for (const r of sheet.rows) {
      if (r.length > maxCols) maxCols = r.length;
    }
    return Math.max(1, maxCols);
  }, [sheet.rows]);

  if (sheet.rows.length === 0) {
    return (
      <Empty className="h-72 p-6">
        <EmptyHeader>
          <EmptyTitle className="text-sm">该工作表暂无数据</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums px-1">
        <span>
          共 {sheet.total_rows} 行 × {sheet.total_cols} 列
          {sheet.truncated ? `（当前仅展示前 ${sheet.rows.length} 行 × ${colCount} 列）` : ""}
        </span>
      </div>
      <div className="flex-1 min-h-0 overflow-auto rounded-lg border bg-background">
        <table className="w-full border-collapse text-xs tabular-nums">
          <thead className="sticky top-0 z-10 bg-muted text-muted-foreground">
            <tr>
              <th className="sticky left-0 z-20 w-12 border-b border-r bg-muted px-2 py-1.5 text-center font-mono text-[11px]">
                #
              </th>
              {Array.from({ length: colCount }).map((_, colIdx) => (
                <th
                  key={colIdx}
                  className="border-b border-r px-3 py-1.5 text-left font-mono text-[11px] font-medium whitespace-nowrap"
                >
                  {toExcelColName(colIdx)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, rowIdx) => (
              <tr
                key={rowIdx}
                className={rowIdx === 0 ? "bg-muted/35 font-medium" : "hover:bg-muted/20"}
              >
                <td className="sticky left-0 z-[1] border-b border-r bg-muted/60 px-2 py-1.5 text-center font-mono text-[11px] text-muted-foreground">
                  {rowIdx + 1}
                </td>
                {Array.from({ length: colCount }).map((_, colIdx) => (
                  <td
                    key={colIdx}
                    className="border-b border-r px-3 py-1.5 text-foreground whitespace-pre-wrap break-words max-w-[280px] align-top"
                  >
                    {row[colIdx] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Renders line-numbered plain text, markdown source, HTML, or pretty-printed JSON. */
export function TextCodeView({
  text,
  kind,
  encoding,
  truncated,
  showFormatJson = false,
}: {
  text: string;
  kind: FilePreviewKind;
  encoding?: string;
  truncated?: boolean;
  showFormatJson?: boolean;
}) {
  const wrapSwitchId = useId();
  const formatSwitchId = useId();
  const [wordWrap, setWordWrap] = useState(true);
  const [prettyJson, setPrettyJson] = useState(true);

  const displayText = useMemo(() => {
    if (showFormatJson && kind === "json" && prettyJson) {
      try {
        return JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        return text;
      }
    }
    return text;
  }, [text, showFormatJson, kind, prettyJson]);

  const lines = useMemo(() => displayText.split(/\r?\n/), [displayText]);

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2.5 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {encoding && (
            <Badge variant="secondary" className="text-[10px] font-mono">
              {encoding}
            </Badge>
          )}
          <span className="tabular-nums">{lines.length.toLocaleString()} 行</span>
          {truncated && (
            <Badge variant="outline" className="text-[10px] text-warning border-warning/40">
              内容较大，仅展示前段预览
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {showFormatJson && kind === "json" && (
            <div className="flex items-center gap-1.5">
              <Switch
                id={formatSwitchId}
                checked={prettyJson}
                onCheckedChange={setPrettyJson}
              />
              <Label htmlFor={formatSwitchId} className="text-xs cursor-pointer">
                格式化
              </Label>
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <Switch
              id={wrapSwitchId}
              checked={wordWrap}
              onCheckedChange={setWordWrap}
            />
            <Label htmlFor={wrapSwitchId} className="text-xs cursor-pointer">
              自动换行
            </Label>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void copyTextWithToast(displayText, "已复制文本内容")}
          >
            <Copy className="size-3.5" />
            复制内容
          </Button>
        </div>
      </div>

      <ScrollArea className="flex-1 min-h-0 rounded-lg border bg-card">
        <div className="p-3 font-mono text-xs leading-relaxed">
          {lines.map((line, idx) => (
            <div key={idx} className="flex gap-3 hover:bg-muted/40 px-1.5 rounded-xs">
              <span className="w-10 shrink-0 select-none text-right text-muted-foreground/60 tabular-nums">
                {idx + 1}
              </span>
              <span
                className={
                  wordWrap
                    ? "min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] select-text text-foreground"
                    : "flex-1 whitespace-pre select-text text-foreground"
                }
              >
                {line || " "}
              </span>
            </div>
          ))}
        </div>
      </ScrollArea>
    </div>
  );
}

/** Renders structured paragraphs, headings, and tables extracted from a DOCX document. */
export function DocxView({
  blocks,
  truncated,
}: {
  blocks: DocxPreviewBlock[];
  truncated?: boolean;
}) {
  const copyDocxPlain = () => {
    const plain = blocks
      .map((b) => {
        if (b.type === "table") {
          return b.rows.map((r) => r.join("\t")).join("\n");
        }
        return b.text;
      })
      .join("\n\n");
    void copyTextWithToast(plain, "已复制文档文本");
  };

  if (blocks.length === 0) {
    return (
      <Empty className="h-full p-6">
        <EmptyHeader>
          <EmptyTitle className="text-sm">文档正文为空或仅包含图片排版</EmptyTitle>
          <EmptyDescription className="text-xs">
            可点击下方「下载原文件」在本地 Office / WPS 中查看完整排版
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex items-center justify-between gap-2 border-b bg-muted/20 px-4 py-2 shrink-0">
        <span className="text-xs text-muted-foreground tabular-nums">
          共提取 {blocks.length} 个文档段落 / 表格
          {truncated ? "（内容较长，仅展示前段内容）" : ""}
        </span>
        <Button type="button" variant="outline" size="sm" onClick={copyDocxPlain}>
          <Copy className="size-3.5" />
          复制全文
        </Button>
      </div>
      <ScrollArea className="flex-1 min-h-0 p-4 sm:p-6 bg-muted/15">
        <article className="mx-auto max-w-3xl rounded-xl border bg-card p-6 sm:p-8 shadow-2xs space-y-3.5 text-sm leading-relaxed text-foreground select-text">
          {blocks.map((block, idx) => {
            if (block.type === "heading") {
              if (block.level === 1) {
                return (
                  <h1
                    key={idx}
                    className="text-xl font-bold tracking-tight pt-2 pb-1 border-b"
                  >
                    {block.text}
                  </h1>
                );
              }
              if (block.level === 2) {
                return (
                  <h2 key={idx} className="text-base font-semibold pt-2">
                    {block.text}
                  </h2>
                );
              }
              return (
                <h3 key={idx} className="text-sm font-semibold text-foreground/90 pt-1">
                  {block.text}
                </h3>
              );
            }

            if (block.type === "table") {
              return (
                <div key={idx} className="overflow-x-auto rounded-lg border my-2">
                  <table className="w-full border-collapse text-xs">
                    <tbody>
                      {block.rows.map((row, rIdx) => (
                        <tr
                          key={rIdx}
                          className={
                            rIdx === 0 ? "bg-muted/50 font-medium" : "hover:bg-muted/20"
                          }
                        >
                          {row.map((cell, cIdx) => (
                            <td
                              key={cIdx}
                              className="border-b border-r last:border-r-0 px-3 py-2 align-top whitespace-pre-wrap break-words"
                            >
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }

            return (
              <p
                key={idx}
                className={
                  block.list
                    ? "pl-4 relative before:content-['•'] before:absolute before:left-1 before:text-primary whitespace-pre-wrap break-words"
                    : "whitespace-pre-wrap break-words text-foreground/90"
                }
              >
                {block.text}
              </p>
            );
          })}
        </article>
      </ScrollArea>
    </div>
  );
}

/** Renders slide sidebar navigation and structured slide text/tables for PPTX files. */
export function PptxView({ slides }: { slides: PptxPreviewSlide[] }) {
  const [activeSlideIdx, setActiveSlideIdx] = useState(0);
  const currentSlide = slides[activeSlideIdx] ?? slides[0];

  const copyAllSlides = () => {
    const plain = slides
      .map(
        (s) =>
          `# 第 ${s.index} 页：${s.title}\n${s.paragraphs.join("\n")}${
            s.tables.length > 0
              ? "\n" +
                s.tables
                  .map((t) => t.map((r) => r.join("\t")).join("\n"))
                  .join("\n\n")
              : ""
          }`
      )
      .join("\n\n");
    void copyTextWithToast(plain, "已复制全部幻灯片讲稿");
  };

  if (slides.length === 0) {
    return (
      <Empty className="h-full p-6">
        <EmptyHeader>
          <EmptyTitle className="text-sm">未提取到可展示的幻灯片文字内容</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col md:flex-row flex-1 min-h-0 overflow-hidden">
      <ScrollArea className="md:w-64 shrink-0 border-b md:border-b-0 md:border-r bg-muted/20 max-h-40 md:max-h-none">
        <div className="p-2.5 space-y-1">
          {slides.map((s, idx) => {
            const active = idx === activeSlideIdx;
            return (
              <Button
                key={s.index}
                type="button"
                variant={active ? "secondary" : "ghost"}
                onClick={() => setActiveSlideIdx(idx)}
                className={`w-full justify-start gap-2 rounded-lg border px-2.5 py-2 h-auto text-left text-xs ${
                  active
                    ? "border-primary/40 bg-primary/10 text-foreground font-medium hover:bg-primary/15"
                    : "border-transparent text-muted-foreground"
                }`}
              >
                <Badge
                  variant={active ? "default" : "secondary"}
                  className="text-[10px] px-1.5 py-0 shrink-0 tabular-nums"
                >
                  {s.index}
                </Badge>
                <span className="truncate">{s.title}</span>
              </Button>
            );
          })}
        </div>
      </ScrollArea>

      <div className="flex flex-col flex-1 min-w-0 min-h-0">
        <div className="flex items-center justify-between gap-2 border-b bg-muted/15 px-4 py-2 shrink-0">
          <span className="text-xs text-muted-foreground tabular-nums">
            第 {currentSlide.index} / {slides.length} 页
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={activeSlideIdx <= 0}
              onClick={() => setActiveSlideIdx((i) => Math.max(0, i - 1))}
            >
              上一页
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={activeSlideIdx >= slides.length - 1}
              onClick={() => setActiveSlideIdx((i) => Math.min(slides.length - 1, i + 1))}
            >
              下一页
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={copyAllSlides}>
              <Copy className="size-3.5" />
              复制讲稿
            </Button>
          </div>
        </div>

        <ScrollArea className="flex-1 min-h-0 p-4 sm:p-6 bg-muted/10">
          <div className="mx-auto max-w-2xl rounded-xl border bg-card p-6 sm:p-8 shadow-2xs space-y-4 select-text">
            <div className="flex items-center gap-2 border-b pb-3">
              <Badge variant="secondary" className="tabular-nums">
                Slide {currentSlide.index}
              </Badge>
              <h2 className="text-lg font-bold text-foreground">
                {currentSlide.title}
              </h2>
            </div>

            {currentSlide.paragraphs.length === 0 && currentSlide.tables.length === 0 ? (
              <p className="text-xs text-muted-foreground py-4">
                本页为纯图片或装饰图形排版，未提取到正文文字
              </p>
            ) : (
              <div className="space-y-2.5 text-sm leading-relaxed">
                {currentSlide.paragraphs.map((p, pIdx) => (
                  <p
                    key={pIdx}
                    className="pl-4 relative before:content-['•'] before:absolute before:left-1 before:text-primary whitespace-pre-wrap break-words"
                  >
                    {p}
                  </p>
                ))}
                {currentSlide.tables.map((tbl, tIdx) => (
                  <div key={tIdx} className="overflow-x-auto rounded-lg border mt-3">
                    <table className="w-full border-collapse text-xs">
                      <tbody>
                        {tbl.map((row, rIdx) => (
                          <tr key={rIdx} className={rIdx === 0 ? "bg-muted/50 font-medium" : ""}>
                            {row.map((cell, cIdx) => (
                              <td
                                key={cIdx}
                                className="border-b border-r last:border-r-0 px-3 py-2 align-top whitespace-pre-wrap break-words"
                              >
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
            )}
          </div>
        </ScrollArea>
      </div>
    </div>
  );
}
