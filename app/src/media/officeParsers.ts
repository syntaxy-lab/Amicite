import {
  extractZipEntryBuffer,
  extractZipEntryBufferAsync,
  type InternalZipEntry,
  normalizeZipPath,
  parseZipDirectory,
} from "./zipReader.js";

export type DocxPreviewBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string; list?: boolean }
  | { type: "table"; rows: string[][] };

export interface SpreadsheetPreviewSheet {
  name: string;
  rows: string[][];
  total_rows: number;
  total_cols: number;
  truncated?: boolean;
}

export interface PptxPreviewSlide {
  index: number;
  title: string;
  paragraphs: string[];
  tables: string[][][];
}

const MAX_SHEET_ROWS = 500;
const MAX_SHEET_COLS = 50;
const MAX_XLSX_SHEETS = 30;
const MAX_DOCX_BLOCKS = 800;
const MAX_PPTX_SLIDES = 200;

export function decodeXmlEntities(input: string): string {
  if (!input) return "";
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          const cp = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
        }
        if (entity.startsWith("#")) {
          const cp = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
        }
        return "";
      }
    }
  });
}

function getXmlAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = re.exec(attrs);
  if (!m) return undefined;
  return decodeXmlEntities(m[1] ?? m[2] ?? "");
}

export function decodeTextSmart(
  buf: Buffer,
  truncated = false
): { text: string; encoding: string; isBinary: boolean } {
  if (buf.length === 0) {
    return { text: "", encoding: "UTF-8", isBinary: false };
  }

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const body = buf.subarray(3);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(body, { stream: truncated });
      return { text, encoding: "UTF-8", isBinary: false };
    } catch {
      return {
        text: new TextDecoder("utf-8").decode(body, { stream: truncated }),
        encoding: "UTF-8",
        isBinary: false,
      };
    }
  }

  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length % 2);
    return {
      text: new TextDecoder("utf-16le").decode(body.subarray(0, evenLen)),
      encoding: "UTF-16LE",
      isBinary: false,
    };
  }

  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length % 2);
    const swapped = Buffer.allocUnsafe(evenLen);
    for (let i = 0; i < evenLen; i += 2) {
      swapped[i] = body[i + 1] ?? 0;
      swapped[i + 1] = body[i] ?? 0;
    }
    return {
      text: new TextDecoder("utf-16le").decode(swapped),
      encoding: "UTF-16BE",
      isBinary: false,
    };
  }

  const probeLen = Math.min(buf.length, 4096);
  let nullCount = 0;
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0x00) nullCount += 1;
  }
  if (nullCount > 0 && nullCount / probeLen > 0.02) {
    return { text: "", encoding: "binary", isBinary: true };
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf, { stream: truncated });
    return { text, encoding: "UTF-8", isBinary: false };
  } catch {
    try {
      const text = new TextDecoder("gb18030").decode(buf, { stream: truncated });
      return { text, encoding: "GB18030", isBinary: false };
    } catch {
      return {
        text: new TextDecoder("utf-8").decode(buf, { stream: truncated }),
        encoding: "UTF-8",
        isBinary: false,
      };
    }
  }
}

const TOKEN_XML_RE = /<(\/?)([A-Za-z0-9:_-]+)([^>]*)>|<([^>]+)>|([^<]+)/g;

function detectWordHeadingLevel(styleVal?: string, outlineLvl?: string): 1 | 2 | 3 | undefined {
  if (styleVal) {
    const clean = styleVal.trim();
    if (/^(?:heading\s*1|标题\s*1|title|1)$/i.test(clean)) return 1;
    if (/^(?:heading\s*2|标题\s*2|subtitle|2)$/i.test(clean)) return 2;
    if (/^(?:heading\s*[3-9]|标题\s*[3-9]|[3-9])$/i.test(clean)) return 3;
  }
  if (outlineLvl !== undefined) {
    const lvl = Number.parseInt(outlineLvl, 10);
    if (lvl === 0) return 1;
    if (lvl === 1) return 2;
    if (lvl >= 2 && lvl <= 5) return 3;
  }
  return undefined;
}

function parseDocxXml(xml: string): { blocks: DocxPreviewBlock[]; truncated: boolean } {
  const blocks: DocxPreviewBlock[] = [];
  let truncated = false;
  let tblDepth = 0;
  let currentTable: string[][] = [];
  let currentRow: string[] = [];
  let inCell = false;
  let cellParagraphs: string[] = [];

  let inParagraph = false;
  let inText = false;
  let delDepth = 0;
  let paraStyle: string | undefined;
  let outlineLvl: string | undefined;
  let isListItem = false;
  let paraText = "";

  const flushParagraph = () => {
    const trimmed = paraText.replace(/\n{3,}/g, "\n\n").trim();
    if (inCell && tblDepth > 0) {
      if (trimmed) cellParagraphs.push(trimmed);
    } else if (tblDepth === 0 && trimmed) {
      if (blocks.length >= MAX_DOCX_BLOCKS) {
        truncated = true;
      } else {
        const heading = detectWordHeadingLevel(paraStyle, outlineLvl);
        if (heading) {
          blocks.push({ type: "heading", level: heading, text: trimmed });
        } else {
          blocks.push({
            type: "paragraph",
            text: trimmed,
            ...(isListItem ? { list: true } : {}),
          });
        }
      }
    }
    inParagraph = false;
    inText = false;
    paraStyle = undefined;
    outlineLvl = undefined;
    isListItem = false;
    paraText = "";
  };

  TOKEN_XML_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_XML_RE.exec(xml)) !== null) {
    if (m[5] !== undefined) {
      if (inText && delDepth === 0) {
        paraText += decodeXmlEntities(m[5]);
      }
      continue;
    }

    const isClose = m[1] === "/";
    const tag = (m[2] ?? "").toLowerCase();
    const attrs = m[3] ?? "";
    const selfClosing = attrs.trimEnd().endsWith("/");

    if (!tag) continue;

    if (tag === "w:del" || tag === "w:deltext") {
      if (!isClose && !selfClosing) delDepth += 1;
      else if (isClose && delDepth > 0) delDepth -= 1;
      continue;
    }

    if (tag === "w:tbl") {
      if (!isClose && !selfClosing) {
        if (tblDepth === 0) currentTable = [];
        tblDepth += 1;
      } else if (isClose && tblDepth > 0) {
        tblDepth -= 1;
        if (tblDepth === 0 && currentTable.length > 0) {
          if (blocks.length >= MAX_DOCX_BLOCKS) {
            truncated = true;
          } else {
            blocks.push({ type: "table", rows: currentTable });
          }
          currentTable = [];
        }
      }
      continue;
    }

    if (tag === "w:tr" && tblDepth === 1) {
      if (!isClose && !selfClosing) {
        currentRow = [];
      } else if (isClose) {
        if (currentRow.length > 0) {
          currentTable.push(currentRow);
        }
        currentRow = [];
      }
      continue;
    }

    if (tag === "w:tc" && tblDepth === 1) {
      if (!isClose && !selfClosing) {
        inCell = true;
        cellParagraphs = [];
      } else if (isClose && inCell) {
        currentRow.push(cellParagraphs.join("\n"));
        inCell = false;
        cellParagraphs = [];
      }
      continue;
    }

    if (tag === "w:p") {
      if (!isClose && !selfClosing) {
        inParagraph = true;
        inText = false;
        paraStyle = undefined;
        outlineLvl = undefined;
        isListItem = false;
        paraText = "";
      } else if (isClose && inParagraph) {
        flushParagraph();
      }
      continue;
    }

    if (!inParagraph) continue;

    if (tag === "w:pstyle" && !isClose) {
      paraStyle = getXmlAttr(attrs, "w:val") ?? getXmlAttr(attrs, "val");
    } else if (tag === "w:outlinelvl" && !isClose) {
      outlineLvl = getXmlAttr(attrs, "w:val") ?? getXmlAttr(attrs, "val");
    } else if (tag === "w:numpr" && !isClose) {
      isListItem = true;
    } else if (tag === "w:br" || tag === "w:cr") {
      paraText += "\n";
    } else if (tag === "w:tab") {
      paraText += "\t";
    } else if (tag === "w:t") {
      if (!isClose && !selfClosing) inText = true;
      else if (isClose) inText = false;
    }
  }

  return { blocks, truncated };
}

export function parseDocxBuffer(buf: Buffer): { blocks: DocxPreviewBlock[]; truncated: boolean } {
  const zip = parseZipDirectory(buf);
  if (!zip) throw new Error("无效的 DOCX/ZIP 文件结构");
  const docEntry =
    zip.byName.get("word/document.xml") ??
    zip.entries.find((e) => e.name.toLowerCase() === "word/document.xml");
  if (!docEntry) throw new Error("DOCX 中未找到 word/document.xml");
  const docBuf = extractZipEntryBuffer(buf, docEntry);
  if (!docBuf) throw new Error("DOCX 正文解压失败");
  return parseDocxXml(docBuf.toString("utf8"));
}

export async function parseDocxBufferAsync(
  buf: Buffer
): Promise<{ blocks: DocxPreviewBlock[]; truncated: boolean }> {
  const zip = parseZipDirectory(buf);
  if (!zip) throw new Error("无效的 DOCX/ZIP 文件结构");
  const docEntry =
    zip.byName.get("word/document.xml") ??
    zip.entries.find((e) => e.name.toLowerCase() === "word/document.xml");
  if (!docEntry) throw new Error("DOCX 中未找到 word/document.xml");
  const docBuf = await extractZipEntryBufferAsync(buf, docEntry);
  if (!docBuf) throw new Error("DOCX 正文解压失败");
  return parseDocxXml(docBuf.toString("utf8"));
}

function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const bodyWithoutPhonetic = (m[1] ?? "").replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, "");
    let acc = "";
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(bodyWithoutPhonetic)) !== null) {
      acc += decodeXmlEntities(tm[1] ?? "");
    }
    strings.push(acc);
  }
  return strings;
}

function parseColLettersToIndex(cellRef: string | undefined): number {
  if (!cellRef) return -1;
  const match = /^([A-Za-z]+)/.exec(cellRef.trim());
  if (!match) return -1;
  const letters = (match[1] ?? "").toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function parseWorksheetXml(xml: string, sharedStrings: string[]): SpreadsheetPreviewSheet {
  const rows: string[][] = [];
  let totalRows = 0;
  let totalCols = 0;
  let truncated = false;

  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(xml)) !== null) {
    totalRows += 1;
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    const rowCells: string[] = [];
    let autoCol = 0;
    let maxColInRow = 0;
    let cm: RegExpExecArray | null;

    while ((cm = cellRe.exec(rm[1] ?? "")) !== null) {
      const attrs = cm[1] ?? "";
      const body = cm[2] ?? "";
      const ref = getXmlAttr(attrs, "r");
      const cellType = getXmlAttr(attrs, "t") ?? "";
      const parsedCol = parseColLettersToIndex(ref);
      const colIdx = parsedCol >= 0 ? parsedCol : autoCol;
      autoCol = colIdx + 1;
      maxColInRow = Math.max(maxColInRow, colIdx + 1);

      let value = "";
      if (cellType === "inlineStr") {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(body)) !== null) {
          value += decodeXmlEntities(tm[1] ?? "");
        }
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1] ?? "") : "";
        if (cellType === "s") {
          const idx = Number.parseInt(rawVal, 10);
          value =
            Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length
              ? (sharedStrings[idx] ?? "")
              : "";
        } else if (cellType === "b") {
          value = rawVal === "1" ? "TRUE" : rawVal === "0" ? "FALSE" : rawVal;
        } else {
          value = rawVal;
        }
      }

      if (colIdx < MAX_SHEET_COLS) {
        rowCells[colIdx] = value;
      } else {
        truncated = true;
      }
    }

    totalCols = Math.max(totalCols, maxColInRow);
    if (rows.length < MAX_SHEET_ROWS) {
      const normalizedRow: string[] = [];
      const rowLimit = Math.min(Math.max(rowCells.length, 0), MAX_SHEET_COLS);
      for (let c = 0; c < rowLimit; c++) {
        normalizedRow.push(rowCells[c] ?? "");
      }
      rows.push(normalizedRow);
    } else {
      truncated = true;
    }
  }

  const normalizedCols = Math.min(totalCols, MAX_SHEET_COLS);
  for (const r of rows) {
    while (r.length < normalizedCols) r.push("");
  }

  return {
    name: "",
    rows,
    total_rows: totalRows,
    total_cols: totalCols,
    truncated,
  };
}

function resolveWorkbookSheetTargets(
  zip: NonNullable<ReturnType<typeof parseZipDirectory>>,
  relsXml: string | null,
  wbXml: string | null
): Array<{ name: string; entryName: string }> {
  const relMap = new Map<string, string>();
  if (relsXml) {
    const relRe = /<Relationship\b([^>]+)\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = relRe.exec(relsXml)) !== null) {
      const relAttrs = m[1] ?? "";
      const id = getXmlAttr(relAttrs, "Id");
      const target = getXmlAttr(relAttrs, "Target");
      if (id && target) {
        relMap.set(id, normalizeZipPath(target, "xl"));
      }
    }
  }

  const sheetsToRead: Array<{ name: string; entryName: string }> = [];
  if (wbXml) {
    const sheetRe = /<sheet\b([^>]+)\/?>/gi;
    let sm: RegExpExecArray | null;
    while ((sm = sheetRe.exec(wbXml)) !== null) {
      const attrs = sm[1] ?? "";
      const name = getXmlAttr(attrs, "name") || `Sheet${sheetsToRead.length + 1}`;
      const rid = getXmlAttr(attrs, "r:id") || getXmlAttr(attrs, "id");
      const resolved = rid ? relMap.get(rid) : undefined;
      if (resolved) {
        sheetsToRead.push({ name, entryName: resolved });
      }
    }
  }

  if (sheetsToRead.length === 0) {
    const fallbackSheets = zip.entries
      .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name))
      .sort((a, b) => {
        const na = Number(/\d+/.exec(a.name)?.[0] ?? 0);
        const nb = Number(/\d+/.exec(b.name)?.[0] ?? 0);
        return na - nb;
      });
    fallbackSheets.forEach((e, idx) => {
      sheetsToRead.push({ name: `Sheet${idx + 1}`, entryName: e.name });
    });
  }

  return sheetsToRead.slice(0, MAX_XLSX_SHEETS);
}

export function parseXlsxBuffer(buf: Buffer): SpreadsheetPreviewSheet[] {
  const zip = parseZipDirectory(buf);
  if (!zip) throw new Error("无效的 XLSX/ZIP 文件结构");

  const sharedEntry = zip.entries.find((e) => e.name.toLowerCase() === "xl/sharedstrings.xml");
  let sharedStrings: string[] = [];
  if (sharedEntry) {
    const ssBuf = extractZipEntryBuffer(buf, sharedEntry);
    if (ssBuf) sharedStrings = parseSharedStringsXml(ssBuf.toString("utf8"));
  }

  const relsEntry = zip.entries.find((e) => e.name.toLowerCase() === "xl/_rels/workbook.xml.rels");
  const relsXml = relsEntry ? (extractZipEntryBuffer(buf, relsEntry)?.toString("utf8") ?? null) : null;

  const wbEntry = zip.entries.find((e) => e.name.toLowerCase() === "xl/workbook.xml");
  const wbXml = wbEntry ? (extractZipEntryBuffer(buf, wbEntry)?.toString("utf8") ?? null) : null;

  const sheetsToRead = resolveWorkbookSheetTargets(zip, relsXml, wbXml);
  const result: SpreadsheetPreviewSheet[] = [];
  for (const item of sheetsToRead) {
    const entry =
      zip.byName.get(item.entryName) ??
      zip.entries.find((e) => e.name.toLowerCase() === item.entryName.toLowerCase());
    if (!entry) continue;
    const sheetBuf = extractZipEntryBuffer(buf, entry);
    if (!sheetBuf) continue;
    const parsed = parseWorksheetXml(sheetBuf.toString("utf8"), sharedStrings);
    parsed.name = item.name;
    result.push(parsed);
  }

  if (result.length === 0) {
    throw new Error("XLSX 中未找到可读取的工作表");
  }
  return result;
}

export async function parseXlsxBufferAsync(buf: Buffer): Promise<SpreadsheetPreviewSheet[]> {
  const zip = parseZipDirectory(buf);
  if (!zip) throw new Error("无效的 XLSX/ZIP 文件结构");

  const sharedEntry = zip.entries.find((e) => e.name.toLowerCase() === "xl/sharedstrings.xml");
  let sharedStrings: string[] = [];
  if (sharedEntry) {
    const ssBuf = await extractZipEntryBufferAsync(buf, sharedEntry);
    if (ssBuf) sharedStrings = parseSharedStringsXml(ssBuf.toString("utf8"));
  }

  const relsEntry = zip.entries.find((e) => e.name.toLowerCase() === "xl/_rels/workbook.xml.rels");
  const relsXml = relsEntry
    ? ((await extractZipEntryBufferAsync(buf, relsEntry))?.toString("utf8") ?? null)
    : null;

  const wbEntry = zip.entries.find((e) => e.name.toLowerCase() === "xl/workbook.xml");
  const wbXml = wbEntry
    ? ((await extractZipEntryBufferAsync(buf, wbEntry))?.toString("utf8") ?? null)
    : null;

  const sheetsToRead = resolveWorkbookSheetTargets(zip, relsXml, wbXml);
  const result: SpreadsheetPreviewSheet[] = [];
  for (const item of sheetsToRead) {
    const entry =
      zip.byName.get(item.entryName) ??
      zip.entries.find((e) => e.name.toLowerCase() === item.entryName.toLowerCase());
    if (!entry) continue;
    const sheetBuf = await extractZipEntryBufferAsync(buf, entry);
    if (!sheetBuf) continue;
    const parsed = parseWorksheetXml(sheetBuf.toString("utf8"), sharedStrings);
    parsed.name = item.name;
    result.push(parsed);
  }

  if (result.length === 0) {
    throw new Error("XLSX 中未找到可读取的工作表");
  }
  return result;
}

function extractDrawingParagraphs(fragment: string): string[] {
  const paras: string[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(fragment)) !== null) {
    let text = "";
    const tokRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\s*\/?>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tokRe.exec(pm[1] ?? "")) !== null) {
      if (tm[1] !== undefined) text += decodeXmlEntities(tm[1]);
      else text += "\n";
    }
    const clean = text.trim();
    if (clean) paras.push(clean);
  }
  return paras;
}

function parseSlideXml(xml: string, index: number): PptxPreviewSlide {
  let title = "";
  const paragraphs: string[] = [];
  const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = spRe.exec(xml)) !== null) {
    const spBody = sm[1] ?? "";
    const phMatch = /<p:ph\b([^>]*)/i.exec(spBody);
    const phType = phMatch ? (getXmlAttr(phMatch[1] ?? "", "type") ?? "").toLowerCase() : "";
    const spParas = extractDrawingParagraphs(spBody);
    if (spParas.length === 0) continue;

    if (!title && (phType === "title" || phType === "ctrtitle")) {
      title = spParas.join(" ");
    } else {
      paragraphs.push(...spParas);
    }
  }

  const tables: string[][][] = [];
  const tblRe = /<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tblRe.exec(xml)) !== null) {
    const tableRows: string[][] = [];
    const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/gi;
    let trm: RegExpExecArray | null;
    while ((trm = trRe.exec(tm[1] ?? "")) !== null) {
      const rowCells: string[] = [];
      const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/gi;
      let tcm: RegExpExecArray | null;
      while ((tcm = tcRe.exec(trm[1] ?? "")) !== null) {
        rowCells.push(extractDrawingParagraphs(tcm[1] ?? "").join("\n"));
      }
      if (rowCells.length > 0) tableRows.push(rowCells);
    }
    if (tableRows.length > 0) tables.push(tableRows);
  }

  if (!title && paragraphs.length > 0) {
    title = paragraphs.shift() ?? "";
  }

  return {
    index,
    title: title || `第 ${index} 页`,
    paragraphs,
    tables,
  };
}

export function parsePptxBuffer(buf: Buffer): PptxPreviewSlide[] {
  const zip = parseZipDirectory(buf);
  if (!zip) throw new Error("无效的 PPTX/ZIP 文件结构");

  const slideEntries = zip.entries
    .map((e) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(e.name);
      return m ? { entry: e, index: Number.parseInt(m[1] ?? "0", 10) } : null;
    })
    .filter((v): v is { entry: InternalZipEntry; index: number } => Boolean(v))
    .sort((a, b) => a.index - b.index);

  if (slideEntries.length === 0) {
    throw new Error("PPTX 中未找到幻灯片页面");
  }

  const slides: PptxPreviewSlide[] = [];
  for (const { entry, index } of slideEntries.slice(0, MAX_PPTX_SLIDES)) {
    const slideBuf = extractZipEntryBuffer(buf, entry);
    if (!slideBuf) continue;
    slides.push(parseSlideXml(slideBuf.toString("utf8"), index));
  }

  return slides;
}

export async function parsePptxBufferAsync(buf: Buffer): Promise<PptxPreviewSlide[]> {
  const zip = parseZipDirectory(buf);
  if (!zip) throw new Error("无效的 PPTX/ZIP 文件结构");

  const slideEntries = zip.entries
    .map((e) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(e.name);
      return m ? { entry: e, index: Number.parseInt(m[1] ?? "0", 10) } : null;
    })
    .filter((v): v is { entry: InternalZipEntry; index: number } => Boolean(v))
    .sort((a, b) => a.index - b.index);

  if (slideEntries.length === 0) {
    throw new Error("PPTX 中未找到幻灯片页面");
  }

  const slides: PptxPreviewSlide[] = [];
  for (const { entry, index } of slideEntries.slice(0, MAX_PPTX_SLIDES)) {
    const slideBuf = await extractZipEntryBufferAsync(buf, entry);
    if (!slideBuf) continue;
    slides.push(parseSlideXml(slideBuf.toString("utf8"), index));
  }

  return slides;
}

export function parseDelimitedText(
  text: string,
  forcedDelimiter?: string
): SpreadsheetPreviewSheet {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  let delimiter = forcedDelimiter;
  if (!delimiter) {
    const tabCount = (firstLine.match(/\t/g) ?? []).length;
    const commaCount = (firstLine.match(/,/g) ?? []).length;
    const semiCount = (firstLine.match(/;/g) ?? []).length;
    if (tabCount > commaCount && tabCount >= semiCount) delimiter = "\t";
    else if (semiCount > commaCount) delimiter = ";";
    else delimiter = ",";
  }

  const allRows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      allRows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    allRows.push(row);
  }

  const lastRow = allRows[allRows.length - 1];
  const nonEmptyRows =
    allRows.length > 1 && lastRow?.length === 1 && lastRow[0] === ""
      ? allRows.slice(0, -1)
      : allRows;

  let maxCols = 0;
  for (const r of nonEmptyRows) {
    if (r.length > maxCols) maxCols = r.length;
  }

  const truncated = nonEmptyRows.length > MAX_SHEET_ROWS || maxCols > MAX_SHEET_COLS;
  const colLimit = Math.min(maxCols, MAX_SHEET_COLS);
  const slicedRows = nonEmptyRows.slice(0, MAX_SHEET_ROWS).map((r) => {
    const out = r.slice(0, colLimit);
    while (out.length < colLimit) out.push("");
    return out;
  });

  return {
    name: delimiter === "\t" ? "TSV" : "CSV",
    rows: slicedRows,
    total_rows: nonEmptyRows.length,
    total_cols: maxCols,
    truncated,
  };
}
