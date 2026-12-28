import type { AccountDb } from "../db/accountDb.js";
import { BRAND_EN, BRAND_LOGO_SVG, BRAND_NAME, getBrandLogoDataUri } from "../shared/brand.js";
import {
  formatDateTimeCN,
  formatDateYMD,
  isOpaqueHexWxid,
  messageTypeLabel,
} from "../db/helpers.js";
import { readCachedMediaDataUri } from "../media/mediaServer.js";
import type { ExportOptions } from "./exportTypes.js";

export type ExportSessionSummary = {
  wxid: string;
  name: string;
  nickname: string;
  remark: string;
  isgroup: boolean;
  message_count: number;
};

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeCsvCell(input: string): string {
  let str = String(input ?? "");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function isSafeHttpUrl(url: string | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim());
}

function isSafeImageSrc(src: string | undefined): src is string {
  if (typeof src !== "string") return false;
  const trimmed = src.trim();
  return (
    /^(data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);base64,)/i.test(trimmed) ||
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith("/WeChatFiles/") ||
    trimmed.startsWith("/all/") ||
    trimmed.startsWith("/en/") ||
    trimmed.startsWith("/api/msg/src")
  );
}

export function formatExportSenderName(m: {
  speak_display?: string;
  speak_remark?: string;
  speak_name?: string;
  speak?: string;
}): string {
  const named = m.speak_display || m.speak_remark || m.speak_name;
  if (named) return named;
  const rawSpeak = (m.speak ?? "").trim();
  if (!rawSpeak) return "未知";
  if (isOpaqueHexWxid(rawSpeak)) return `群成员 (${rawSpeak.slice(-4)})`;
  return rawSpeak;
}

export async function* streamJsonExport(
  db: AccountDb,
  opts: ExportOptions,
  accountName: string,
  sessions: ExportSessionSummary[],
  totalMessages: number,
  includeWxid: boolean
): AsyncGenerator<string> {
  const headerObj = {
    exported_at: new Date().toISOString(),
    generator: BRAND_EN,
    brand: BRAND_NAME,
    account: { wxid: opts.wxid, nickname: accountName },
    filter: {
      date_start: opts.dateStart || null,
      date_end: opts.dateEnd || null,
      msg_types: opts.msgTypes ?? null,
      keyword: opts.keyword || null,
      order: opts.order ?? "asc",
    },
    summary: {
      session_count: sessions.length,
      message_count: totalMessages,
    },
  };
  const headerStr = JSON.stringify(headerObj, null, 2);
  yield `${headerStr.slice(0, -2)},\n  "sessions": [\n`;

  for (let sIdx = 0; sIdx < sessions.length; sIdx += 1) {
    if (sIdx && sIdx % 32 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const sess = sessions[sIdx];
    if (!sess) continue;
    yield `    {\n      "wxid": ${JSON.stringify(sess.wxid)},\n      "nickname": ${JSON.stringify(sess.nickname)},\n      "remark": ${JSON.stringify(sess.remark)},\n      "isgroup": ${sess.isgroup},\n      "message_count": ${sess.message_count},\n      "messages": [`;
    let firstMsg = true;
    let buf: string[] = [];
    for (const m of db.iterateExportSessionMessages(sess.wxid, opts)) {
      const obj = {
        id: m.id,
        time: formatDateTimeCN(m.create_time),
        timestamp: m.create_time,
        sender: formatExportSenderName(m),
        ...(includeWxid ? { sender_wxid: m.speak } : {}),
        direction: m.speak === opts.wxid ? "sent" : m.speak === "system" ? "system" : "received",
        msg_type: m.msg_type,
        type_label: messageTypeLabel(m),
        content: m.content,
        ...(m.voice_text ? { voice_text: m.voice_text, duration: m.duration } : {}),
        ...(m.file_name ? { file_name: m.file_name, file_size: m.file_size } : {}),
        ...(m.link_title
          ? { link_title: m.link_title, link_url: m.link_url, link_desc: m.link_desc }
          : {}),
        ...(m.location_label
          ? { location_label: m.location_label, location_address: m.location_address }
          : {}),
        ...(m.quote_content
          ? { quote_sender: m.quote_sender, quote_content: m.quote_content }
          : {}),
      };
      buf.push(`${firstMsg ? "\n        " : ",\n        "}${JSON.stringify(obj)}`);
      firstMsg = false;
      if (buf.length >= 200) {
        yield buf.join("");
        buf = [];
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (buf.length > 0) yield buf.join("");
    yield `${firstMsg ? "" : "\n      "}\n      ]\n    }${sIdx < sessions.length - 1 ? "," : ""}\n`;
  }
  yield `  ]\n}`;
}

export async function* streamCsvExport(
  db: AccountDb,
  opts: ExportOptions,
  sessions: ExportSessionSummary[],
  includeWxid: boolean
): AsyncGenerator<string> {
  const headers = [
    "会话名称",
    "会话ID",
    "消息ID",
    "发送时间",
    "发送者",
    ...(includeWxid ? ["发送者ID"] : []),
    "收发方向",
    "消息类型",
    "消息内容",
    "附加信息",
  ];
  yield `\uFEFF${headers.map(escapeCsvCell).join(",")}`;
  for (const [sIdx, sess] of sessions.entries()) {
    if (sIdx && sIdx % 32 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    let buf: string[] = [];
    for (const m of db.iterateExportSessionMessages(sess.wxid, opts)) {
      const sender = formatExportSenderName(m);
      const dir = m.speak === opts.wxid ? "我发送" : m.speak === "system" ? "系统" : "对方发送";
      const extra = [
        m.voice_text ? `语音转文字: ${m.voice_text}` : "",
        m.file_name ? `文件: ${m.file_name}` : "",
        m.link_url ? `链接: ${m.link_url}` : "",
        m.location_address ? `地址: ${m.location_address}` : "",
        m.quote_content ? `引用(${m.quote_sender ?? ""}): ${m.quote_content}` : "",
      ]
        .filter(Boolean)
        .join(" | ");
      const cells = [
        sess.name,
        sess.wxid,
        m.id,
        formatDateTimeCN(m.create_time),
        sender,
        ...(includeWxid ? [m.speak] : []),
        dir,
        messageTypeLabel(m),
        m.content,
        extra,
      ];
      buf.push(`\r\n${cells.map(escapeCsvCell).join(",")}`);
      if (buf.length >= 300) {
        yield buf.join("");
        buf = [];
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (buf.length > 0) yield buf.join("");
  }
}

export async function* streamTxtExport(
  db: AccountDb,
  opts: ExportOptions,
  accountName: string,
  sessions: ExportSessionSummary[],
  totalMessages: number,
  includeWxid: boolean
): AsyncGenerator<string> {
  yield [
    `============================================================`,
    `${BRAND_NAME} 聊天记录导出`,
    `账号：${accountName}${includeWxid ? ` (${opts.wxid})` : ""}`,
    `导出时间：${formatDateTimeCN(Math.floor(Date.now() / 1000))}`,
    `包含会话：${sessions.length} 个 · 共 ${totalMessages} 条消息`,
    `============================================================`,
    "",
  ].join("\n");

  for (const [sIdx, sess] of sessions.entries()) {
    if (sIdx && sIdx % 32 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    yield `\n【会话】${sess.name}${includeWxid ? ` (${sess.wxid})` : ""} — ${sess.message_count} 条\n------------------------------------------------------------\n`;
    let prevDate = "";
    let buf: string[] = [];
    for (const m of db.iterateExportSessionMessages(sess.wxid, opts)) {
      const curDate = formatDateYMD(m.create_time);
      if (curDate !== prevDate) {
        buf.push(`\n--- ${curDate} ---`);
        prevDate = curDate;
      }
      const sender = formatExportSenderName(m);
      const timeStr = formatDateTimeCN(m.create_time);
      const idTag = includeWxid && m.speak !== "system" ? `(${m.speak})` : "";
      buf.push(`[${timeStr}] ${sender}${idTag} [${messageTypeLabel(m)}]: ${m.content}`);
      if (m.voice_text) buf.push(`    ↳ 语音转文字: ${m.voice_text}`);
      if (m.quote_content) buf.push(`    ↳ 引用 ${m.quote_sender ?? ""}: ${m.quote_content}`);
      if (m.link_url) buf.push(`    ↳ 链接: ${m.link_url}`);
      if (m.location_address) buf.push(`    ↳ 地址: ${m.location_address}`);
      if (buf.length >= 300) {
        yield `${buf.join("\n")}\n`;
        buf = [];
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (buf.length > 0) yield `${buf.join("\n")}\n`;
  }
}

function buildHtmlExportHeader(
  accountName: string,
  sessions: ExportSessionSummary[],
  totalMessages: number
): string {
  const navHtml = sessions
    .map(
      (s, idx) =>
        `<a href="#sess-${idx}" class="nav-item"><span>${escapeHtml(s.name)}</span><span class="pill">${s.message_count}</span></a>`
    )
    .join("");
  const brandIcon = BRAND_LOGO_SVG.replace(
    "<svg ",
    '<svg class="brand-logo" width="38" height="38" '
  );
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<link rel="icon" type="image/svg+xml" href="${getBrandLogoDataUri()}" />
<title>${BRAND_NAME} · 聊天记录归档 - ${escapeHtml(accountName)}</title>
<style>
  :root { --bg:#f6f7f9; --card:#ffffff; --fg:#18181b; --muted:#6b7280; --border:#e5e7eb; --primary:#07c160; --self:#dcfce7; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1419; --card:#171d24; --fg:#f3f4f6; --muted:#9ca3af; --border:#26303d; --primary:#10b981; --self:#064e3b; }
  }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--fg); line-height:1.55; }
  header { position:sticky; top:0; z-index:10; background:var(--card); border-bottom:1px solid var(--border); padding:14px 20px; display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; }
  .brand-head { display:flex; align-items:center; gap:12px; min-width:0; }
  .brand-logo { width:38px; height:38px; border-radius:10px; flex-shrink:0; box-shadow:0 1px 3px rgba(0,0,0,0.08); }
  header h1 { margin:0; font-size:17px; }
  header p { margin:2px 0 0; font-size:12px; color:var(--muted); }
  #searchInput { padding:8px 12px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--fg); min-width:240px; }
  .layout { max-width:1120px; margin:20px auto; padding:0 16px; display:grid; grid-template-columns:240px 1fr; gap:16px; }
  @media (max-width:780px) { .layout { grid-template-columns:1fr; } }
  aside { position:sticky; top:76px; align-self:start; background:var(--card); border:1px solid var(--border); border-radius:12px; padding:10px; }
  .nav-item { display:flex; justify-content:space-between; align-items:center; padding:8px 10px; border-radius:8px; text-decoration:none; color:var(--fg); font-size:13px; }
  .nav-item:hover { background:var(--bg); }
  .pill { font-size:11px; color:var(--muted); background:var(--bg); padding:2px 7px; border-radius:99px; }
  .session-card { background:var(--card); border:1px solid var(--border); border-radius:14px; margin-bottom:16px; overflow:hidden; }
  .session-head { padding:14px 18px; border-bottom:1px solid var(--border); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; }
  .session-head h2 { margin:0; font-size:16px; }
  .session-head span { font-size:12px; color:var(--muted); }
  .timeline { padding:16px 18px; display:flex; flex-direction:column; gap:12px; }
  .date-sep { text-align:center; margin:8px 0; }
  .date-sep span { font-size:11px; color:var(--muted); background:var(--bg); padding:3px 10px; border-radius:99px; }
  .sys-msg { text-align:center; font-size:12px; color:var(--muted); }
  .msg-row { display:flex; flex-direction:column; align-items:flex-start; align-self:flex-start; max-width:82%; }
  .msg-row.self { align-self:flex-end; align-items:flex-end; }
  .meta { font-size:11px; color:var(--muted); margin-bottom:4px; }
  .wxid { font-family:monospace; opacity:0.75; }
  .type-tag { background:var(--bg); border:1px solid var(--border); border-radius:4px; padding:0 5px; font-size:10px; }
  .bubble { background:var(--bg); border:1px solid var(--border); border-radius:12px; padding:9px 13px; font-size:14px; width:fit-content; max-width:100%; white-space:pre-wrap; word-break:break-word; }
  .msg-row.self .bubble { background:var(--self); border-color:transparent; }
  .quote-box { border-left:3px solid var(--primary); padding:4px 8px; margin-bottom:6px; font-size:12px; color:var(--muted); background:rgba(0,0,0,0.03); border-radius:4px; }
  .extra { font-size:12px; color:var(--muted); margin-bottom:4px; }
  .media-img { display:block; max-width:260px; width:100%; height:auto; border-radius:8px; margin-bottom:6px; border:1px solid var(--border); }
  .msg-link { color:var(--primary); text-decoration:underline; word-break:break-all; }
  .hidden { display:none !important; }
</style>
</head>
<body>
<header>
  <div class="brand-head">
    ${brandIcon}
    <div>
      <h1>${BRAND_NAME} · 离线聊天记录归档</h1>
      <p>账号：${escapeHtml(accountName)} · ${sessions.length} 个会话 · ${totalMessages} 条消息 · 导出于 ${escapeHtml(formatDateTimeCN(Math.floor(Date.now() / 1000)))}</p>
    </div>
  </div>
  <input id="searchInput" type="search" placeholder="在当前归档中筛选消息..." />
</header>
<div class="layout">
  <aside>${navHtml}</aside>
  <main>`;
}

async function renderHtmlMessageRow(
  m: ReturnType<AccountDb["iterateExportSessionMessages"]> extends IterableIterator<infer T> ? T : never,
  accountWxid: string,
  includeWxid: boolean,
  dateSep: string,
  mediaCacheDir?: string
): Promise<string> {
  if (m.msg_type === 10000 || m.msg_type === 10002) {
    const namedSender = m.speak_display || m.speak_remark || m.speak_name;
    const sysText =
      m.msg_type === 10002 && m.content === "拍一拍" && namedSender
        ? `${namedSender} 拍一拍`
        : m.content;
    return `${dateSep}<div class="sys-msg" data-text="${escapeHtml(sysText.toLowerCase())}">${escapeHtml(sysText)}</div>`;
  }
  const isSelf = m.speak === accountWxid;
  const senderRaw = formatExportSenderName(m);
  const sender = escapeHtml(senderRaw);
  const senderSub = includeWxid ? ` <span class="wxid">${escapeHtml(m.speak)}</span>` : "";
  const timeStr = escapeHtml(formatDateTimeCN(m.create_time).slice(11, 16));
  const typeBadge =
    m.msg_type !== 1
      ? `<span class="type-tag">${escapeHtml(messageTypeLabel(m))}</span>`
      : "";
  const extras: string[] = [];
  if (m.msg_type === 3 || m.msg_type === 43) {
    const rawCandidate = m.thumb_url || m.media_url;
    const inlineUri = await readCachedMediaDataUri(mediaCacheDir, rawCandidate);
    const resolvedSrc = inlineUri ?? (isSafeImageSrc(rawCandidate) ? rawCandidate : null);
    if (resolvedSrc) {
      extras.push(`<img class="media-img" src="${escapeHtml(resolvedSrc)}" alt="${escapeHtml(m.content)}" loading="lazy" />`);
    }
  }
  if (m.quote_content) {
    extras.push(`<div class="quote-box"><strong>${escapeHtml(m.quote_sender || "引用")}：</strong>${escapeHtml(m.quote_content)}</div>`);
  }
  if (m.voice_text) extras.push(`<div class="extra">语音转文字：${escapeHtml(m.voice_text)}</div>`);
  if (m.file_name) extras.push(`<div class="extra">附件：${escapeHtml(m.file_name)}</div>`);
  if (m.link_url) {
    extras.push(
      isSafeHttpUrl(m.link_url)
        ? `<div class="extra">链接：<a class="msg-link" href="${escapeHtml(m.link_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(m.link_title || m.link_url)}</a></div>`
        : `<div class="extra">链接：${escapeHtml(m.link_title || m.link_url)}</div>`
    );
  }
  if (m.location_address) {
    extras.push(`<div class="extra">位置：${escapeHtml(m.location_label || "")} (${escapeHtml(m.location_address)})</div>`);
  }
  const searchData = escapeHtml(
    `${senderRaw} ${m.content} ${m.voice_text ?? ""} ${m.file_name ?? ""} ${m.link_title ?? ""}`.toLowerCase()
  );
  return `${dateSep}<div class="msg-row ${isSelf ? "self" : "other"}" data-text="${searchData}">
    <div class="meta"><strong>${sender}</strong>${senderSub} · <span>${timeStr}</span> ${typeBadge}</div>
    <div class="bubble">${extras.join("")}<div>${escapeHtml(m.content)}</div></div>
  </div>`;
}

export async function* streamHtmlExport(
  db: AccountDb,
  opts: ExportOptions,
  accountName: string,
  sessions: ExportSessionSummary[],
  totalMessages: number,
  includeWxid: boolean,
  mediaCacheDir?: string
): AsyncGenerator<string> {
  yield buildHtmlExportHeader(accountName, sessions, totalMessages);
  for (let sIdx = 0; sIdx < sessions.length; sIdx += 1) {
    if (sIdx && sIdx % 32 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const sess = sessions[sIdx];
    if (!sess) continue;
    const sMeta = includeWxid ? ` · ${escapeHtml(sess.wxid)}` : "";
    yield `<section id="sess-${sIdx}" class="session-card">
      <div class="session-head">
        <h2>${escapeHtml(sess.name)}</h2>
        <span>${sess.isgroup ? "群聊" : "单聊"}${sMeta} · ${sess.message_count} 条消息</span>
      </div>
      <div class="timeline">`;

    let lastDate = "";
    let buf: string[] = [];
    for (const m of db.iterateExportSessionMessages(sess.wxid, opts)) {
      const d = formatDateYMD(m.create_time);
      const dateSep = d !== lastDate ? `<div class="date-sep"><span>${escapeHtml(d)}</span></div>` : "";
      lastDate = d;
      buf.push(await renderHtmlMessageRow(m, opts.wxid, includeWxid, dateSep, mediaCacheDir));
      if (buf.length >= 250) {
        yield buf.join("");
        buf = [];
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (buf.length > 0) yield buf.join("");
    yield `</div></section>`;
  }
  yield `</main>
</div>
<script>
  const input = document.getElementById('searchInput');
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    document.querySelectorAll('.session-card').forEach((card) => {
      let visibleInCard = 0;
      let currentDateSep = null;
      let visibleUnderDate = 0;
      card.querySelectorAll('.timeline > *').forEach((child) => {
        if (child.classList.contains('date-sep')) {
          if (currentDateSep) {
            currentDateSep.classList.toggle('hidden', Boolean(q) && visibleUnderDate === 0);
          }
          currentDateSep = child;
          visibleUnderDate = 0;
          return;
        }
        const txt = child.getAttribute('data-text') || '';
        const hide = Boolean(q) && !txt.includes(q);
        child.classList.toggle('hidden', hide);
        if (!hide) {
          visibleUnderDate += 1;
          visibleInCard += 1;
        }
      });
      if (currentDateSep) {
        currentDateSep.classList.toggle('hidden', Boolean(q) && visibleUnderDate === 0);
      }
      card.classList.toggle('hidden', Boolean(q) && visibleInCard === 0);
    });
  });
</script>
</body>
</html>`;
}
