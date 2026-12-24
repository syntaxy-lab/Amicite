import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import {
  decodeTextSmart,
  parseDelimitedText,
  parseDocxBufferAsync,
  parsePptxBufferAsync,
  parseXlsxBufferAsync,
  parseZipDirectory,
} from "../src/media/filePreview.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-file-preview-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 构造真实合法的最小 ZIP 二进制包（支持 STORED/DEFLATE 与自定义标志位）。
 */
function buildTestZip(
  entries: Array<{ name: string | Buffer; content: Buffer; flags?: number; deflate?: boolean }>
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf =
      typeof entry.name === "string" ? Buffer.from(entry.name, "utf8") : entry.name;
    const useDeflate = entry.deflate ?? true;
    const compressed = useDeflate ? zlib.deflateRawSync(entry.content) : entry.content;
    const method = useDeflate ? 8 : 0;
    const flags = entry.flags ?? (typeof entry.name === "string" ? 0x0800 : 0);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, compressed);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe("filePreview parsers & text decoding", () => {
  it("decodes UTF-8 across mid-character truncation boundaries and falls back to GB18030", () => {
    // 截断最后一个 3 字节中文字符的最后 1 字节，不应误判为 GB18030
    const utf8Full = Buffer.from("中文预览测试文档内容", "utf8");
    const utf8Split = utf8Full.subarray(0, utf8Full.length - 1);
    const resUtf8 = decodeTextSmart(utf8Split, true);
    assert.equal(resUtf8.isBinary, false);
    assert.equal(resUtf8.encoding, "UTF-8");
    assert.ok(resUtf8.text.startsWith("中文预览测试文档内"));

    // GBK/GB18030 字节序列："测试" (B2 E2 CA D4)
    const gbkBytes = Buffer.from([0xb2, 0xe2, 0xca, 0xd4]);
    const resGbk = decodeTextSmart(gbkBytes, false);
    assert.equal(resGbk.isBinary, false);
    assert.equal(resGbk.encoding, "GB18030");
    assert.equal(resGbk.text, "测试");

    // 含大量空字节应识别为二进制
    const binBuf = Buffer.alloc(128, 0);
    const resBin = decodeTextSmart(binBuf, false);
    assert.equal(resBin.isBinary, true);
  });

  it("parses DOCX headings, lists, tables, and ignores deleted text", async () => {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p>
            <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
            <w:r><w:t>项目总结报告</w:t></w:r>
          </w:p>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr>
            <w:r><w:t>要点一</w:t></w:r>
            <w:del><w:r><w:delText>已删除文字</w:delText></w:r></w:del>
          </w:p>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>分数</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>张三</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>98</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`;

    const zipBuf = buildTestZip([{ name: "word/document.xml", content: Buffer.from(docXml, "utf8") }]);
    const { blocks, truncated } = await parseDocxBufferAsync(zipBuf);
    assert.equal(truncated, false);
    assert.deepEqual(blocks, [
      { type: "heading", level: 1, text: "项目总结报告" },
      { type: "paragraph", text: "要点一", list: true },
      {
        type: "table",
        rows: [
          ["姓名", "分数"],
          ["张三", "98"],
        ],
      },
    ]);
  });

  it("parses XLSX sheets, shared strings (excluding phonetic runs), and sparse columns", async () => {
    const wbXml = `<workbook><sheets><sheet name="销售数据" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    const relsXml = `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
    const ssXml = `<sst><si><t>城市</t><rPh><t>chengshi</t></rPh></si><si><t>营收</t></si></sst>`;
    const sheetXml = `
      <worksheet><sheetData>
        <row r="1">
          <c r="A1" t="s"><v>0</v></c>
          <c r="C1" t="s"><v>1</v></c>
        </row>
        <row r="2">
          <c r="A2" t="inlineStr"><is><t>成都</t></is></c>
          <c r="C2"><v>123.5</v></c>
        </row>
      </sheetData></worksheet>`;

    const xlsxBuf = buildTestZip([
      { name: "xl/workbook.xml", content: Buffer.from(wbXml, "utf8") },
      { name: "xl/_rels/workbook.xml.rels", content: Buffer.from(relsXml, "utf8") },
      { name: "xl/sharedStrings.xml", content: Buffer.from(ssXml, "utf8") },
      { name: "xl/worksheets/sheet1.xml", content: Buffer.from(sheetXml, "utf8") },
    ]);

    const sheets = await parseXlsxBufferAsync(xlsxBuf);
    assert.equal(sheets.length, 1);
    assert.equal(sheets[0].name, "销售数据");
    assert.deepEqual(sheets[0].rows, [
      ["城市", "", "营收"],
      ["成都", "", "123.5"],
    ]);
  });

  it("parses PPTX slides in numeric order", async () => {
    const slide2 = `<p:sld><p:cSld><p:spTree>
      <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>第二页总结</a:t></a:r></a:p></p:txBody></p:sp>
      <p:sp><p:txBody><a:p><a:r><a:t>后续计划</a:t></a:r></a:p></p:txBody></p:sp>
    </p:spTree></p:cSld></p:sld>`;
    const slide1 = `<p:sld><p:cSld><p:spTree>
      <p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>开场封面</a:t></a:r></a:p></p:txBody></p:sp>
    </p:spTree></p:cSld></p:sld>`;

    const pptxBuf = buildTestZip([
      { name: "ppt/slides/slide2.xml", content: Buffer.from(slide2, "utf8") },
      { name: "ppt/slides/slide1.xml", content: Buffer.from(slide1, "utf8") },
    ]);

    const slides = await parsePptxBufferAsync(pptxBuf);
    assert.equal(slides.length, 2);
    assert.equal(slides[0].index, 1);
    assert.equal(slides[0].title, "开场封面");
    assert.equal(slides[1].index, 2);
    assert.equal(slides[1].title, "第二页总结");
    assert.deepEqual(slides[1].paragraphs, ["后续计划"]);
  });

  it("decodes GB18030 ZIP entry names and parses quoted CSV", () => {
    // GBK bytes for "中文目录/说明.txt"
    const gbkName = Buffer.concat([
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
      Buffer.from("/"),
      Buffer.from([0xcb, 0xb5, 0xc3, 0xf7]),
      Buffer.from(".txt"),
    ]);
    const zipBuf = buildTestZip([
      { name: gbkName, content: Buffer.from("hello"), flags: 0, deflate: false },
    ]);
    const dir = parseZipDirectory(zipBuf);
    assert.ok(dir);
    assert.equal(dir.entries[0].name, "中文/说明.txt");

    const csv = parseDelimitedText('Name,Note\n"Alice","Hello, ""World"""\nBob,Simple\n');
    assert.deepEqual(csv.rows, [
      ["Name", "Note"],
      ["Alice", 'Hello, "World"'],
      ["Bob", "Simple"],
    ]);
  });
});

describe("HTTP /api/msg/file_preview & /api/msg/file_raw", () => {
  it("enforces account auth, serves inline PDF ranges, isolates HTML downloads, and handles missing files", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const sharesDir = path.join(dir, "shares");
    const webDir = path.join(dir, "web");
    fs.mkdirSync(path.join(sharesDir, "WeChatFiles"), { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });

    const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8");
    const htmlBytes = Buffer.from("<!doctype html><html><script>alert(1)</script></html>", "utf8");
    fs.writeFileSync(path.join(sharesDir, "WeChatFiles", "sample.pdf"), pdfBytes);
    fs.writeFileSync(path.join(sharesDir, "WeChatFiles", "demo.html"), htmlBytes);

    const store = SqliteStore.open(dataDir);
    const wxid = "wxid_preview_test";
    const sess = "wxid_peer";
    store.upsertAccountProfile({
      wxid,
      nickname: "PreviewTester",
      alias: "pt",
      head: "",
      status: 1,
      created_at: "2026-01-01T00:00:00.000Z",
    });
    await store.setPasswordAsync(wxid, "", "secret123");

    const accDb = store.openAccountDb(wxid);
    assert.ok(accDb);
    accDb.upsertSessions([{ wxid: sess, nickname: "Peer", contact_type: 1, isgroup: false }]);
    accDb.upsertMessagesBatch(wxid, sess, [
      {
        id: "f_pdf",
        msg_type: 49,
        sub_type: "file",
        create_time: 1704038400,
        speak: sess,
        speak_name: "Peer",
        content: "[文件] 方案报告.pdf",
        file_name: "方案报告.pdf",
        file_size: pdfBytes.length,
        file_ext: "pdf",
        media_url: "/WeChatFiles/sample.pdf",
      },
      {
        id: "f_html",
        msg_type: 49,
        sub_type: "file",
        create_time: 1704038410,
        speak: sess,
        speak_name: "Peer",
        content: "[文件] 3D模型.html",
        file_name: "3D模型.html",
        file_size: htmlBytes.length,
        file_ext: "html",
        media_url: "/WeChatFiles/demo.html",
      },
      {
        id: "f_missing",
        msg_type: 49,
        sub_type: "file",
        create_time: 1704038420,
        speak: sess,
        speak_name: "Peer",
        content: "[文件] 未迁移.docx",
        file_name: "未迁移.docx",
        file_size: 2048,
        file_ext: "docx",
        media_url: "",
      },
    ]);

    const cfg: AppConfig = {
      addr: "127.0.0.1:0",
      host: "127.0.0.1",
      port: 0,
      webDir,
      dataDir,
      version: "1.0.0",
      localMediaDir: sharesDir,
      mediaCacheDir: path.join(dataDir, "media_cache"),
      mediaCacheMaxMb: 64,
    };

    const app = await buildServer(cfg, store, { enableAccessLog: false });
    try {
      // 1. Protected account rejects unauthenticated file preview/raw
      const unauth = await app.inject({
        method: "GET",
        url: `/api/msg/file_preview?w=${wxid}&sess=${sess}&id=f_pdf`,
      });
      assert.equal(unauth.statusCode, 401);

      // Protected account also rejects unauthenticated /WeChatFiles/*, /en/*, and /all/* media routes
      for (const mediaPath of [
        `/WeChatFiles/${wxid}/sample.pdf`,
        "/WeChatFiles/sample.pdf",
        "/en/media/test.jpg",
        "/all/media/test.jpg",
      ]) {
        const mediaUnauth = await app.inject({ method: "GET", url: mediaPath });
        assert.equal(mediaUnauth.statusCode, 401, `${mediaPath} should require unlock`);
      }

      const authRes = await app.inject({
        method: "POST",
        url: "/api/pwd",
        payload: { w: wxid, action: "valid", pwd: "secret123" },
      });
      assert.equal(authRes.statusCode, 200);
      const setCookie = authRes.headers["set-cookie"];
      const cookieHeader = Array.isArray(setCookie)
        ? setCookie[0].split(";")[0]
        : String(setCookie).split(";")[0];

      // 2. PDF preview metadata + inline Range raw delivery
      const pdfPrev = await app.inject({
        method: "GET",
        url: `/api/msg/file_preview?w=${wxid}&sess=${sess}&id=f_pdf`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(pdfPrev.statusCode, 200);
      const pdfBody = pdfPrev.json() as { available: boolean; preview_kind: string };
      assert.equal(pdfBody.available, true);
      assert.equal(pdfBody.preview_kind, "pdf");

      const pdfRaw = await app.inject({
        method: "GET",
        url: `/api/msg/file_raw?w=${wxid}&sess=${sess}&id=f_pdf`,
        headers: { cookie: cookieHeader, range: "bytes=0-7" },
      });
      assert.equal(pdfRaw.statusCode, 206);
      assert.equal(pdfRaw.headers["content-type"], "application/pdf");
      assert.equal(pdfRaw.headers["x-content-type-options"], "nosniff");
      assert.match(String(pdfRaw.headers["content-disposition"]), /^inline;/);
      assert.match(String(pdfRaw.headers["content-disposition"]), /filename\*=UTF-8''/);
      assert.equal(pdfRaw.body, "%PDF-1.7");

      // 3. HTML preview returns text for srcDoc iframe, while /file_raw forces attachment download
      const htmlPrev = await app.inject({
        method: "GET",
        url: `/api/msg/file_preview?w=${wxid}&sess=${sess}&id=f_html`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(htmlPrev.statusCode, 200);
      const htmlBody = htmlPrev.json() as {
        available: boolean;
        preview_kind: string;
        text?: string;
      };
      assert.equal(htmlBody.available, true);
      assert.equal(htmlBody.preview_kind, "html");
      assert.match(htmlBody.text ?? "", /alert\(1\)/);

      const htmlRaw = await app.inject({
        method: "GET",
        url: `/api/msg/file_raw?w=${wxid}&sess=${sess}&id=f_html`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(htmlRaw.statusCode, 200);
      assert.equal(htmlRaw.headers["x-content-type-options"], "nosniff");
      assert.match(String(htmlRaw.headers["content-disposition"]), /^attachment;/);

      // 4. Missing media_url returns available: false
      const missingPrev = await app.inject({
        method: "GET",
        url: `/api/msg/file_preview?w=${wxid}&sess=${sess}&id=f_missing`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(missingPrev.statusCode, 200);
      const missingBody = missingPrev.json() as { available: boolean };
      assert.equal(missingBody.available, false);
    } finally {
      await app.close();
      store.close();
    }
  });
});
