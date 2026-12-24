import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import { inspectMp4VideoCodecAsync } from "../src/media/videoTranscoder.js";

const tempDirs: string[] = [];
const prevFfmpegPath = process.env.WX_FFMPEG_PATH;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-video-decode-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevFfmpegPath === undefined) {
    delete process.env.WX_FFMPEG_PATH;
  } else {
    process.env.WX_FFMPEG_PATH = prevFfmpegPath;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildAvcSample(profileIdc: number): Buffer {
  // 模拟 ftyp + moov + avc1 + [size][avcC][version=1][profile_idc]
  const head = Buffer.from("\x00\x00\x00\x14ftypisom\x00\x00\x02\x00isomavc1");
  const avccPayload = Buffer.from([
    0x00, 0x00, 0x00, 0x10,
    0x61, 0x76, 0x63, 0x43, // "avcC"
    0x01, // configurationVersion
    profileIdc, // AVCProfileIndication
    0x00,
    0x1f,
  ]);
  return Buffer.concat([head, Buffer.from("moov....avc1...."), avccPayload]);
}

function buildHevcSample(tag: "hvc1" | "hev1", padMiddleBytes = 0): Buffer {
  const head = Buffer.from("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom");
  const middle = padMiddleBytes > 0 ? Buffer.alloc(padMiddleBytes, 0x11) : Buffer.alloc(0);
  const tail = Buffer.from(`moov....trak....mdia....minf....stbl....${tag}....hvcC`);
  return Buffer.concat([head, middle, tail]);
}

describe("videoTranscoder codec inspection", () => {
  it("distinguishes 8-bit H.264, 10-bit H.264, HEVC (head & tail), and WebM", async () => {
    const dir = makeTempDir();

    const h264Path = path.join(dir, "h264.mp4");
    fs.writeFileSync(h264Path, buildAvcSample(100));
    assert.equal(await inspectMp4VideoCodecAsync(h264Path), "h264");

    const high10Path = path.join(dir, "high10.mp4");
    fs.writeFileSync(high10Path, buildAvcSample(110));
    assert.equal(await inspectMp4VideoCodecAsync(high10Path), "h264_high10");

    const hevcHeadPath = path.join(dir, "hevc_head.mp4");
    fs.writeFileSync(hevcHeadPath, buildHevcSample("hvc1"));
    assert.equal(await inspectMp4VideoCodecAsync(hevcHeadPath), "hevc");

    // 验证超过 512KB 时也能探测尾部 moov 中的 hev1
    const hevcTailPath = path.join(dir, "hevc_tail.mp4");
    fs.writeFileSync(hevcTailPath, buildHevcSample("hev1", 600 * 1024));
    assert.equal(await inspectMp4VideoCodecAsync(hevcTailPath), "hevc");

    const webmPath = path.join(dir, "clip.webm");
    fs.writeFileSync(webmPath, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]));
    assert.equal(await inspectMp4VideoCodecAsync(webmPath), "other");
  });
});

describe("video decode & range streaming HTTP contracts", () => {
  it("serves H.264 directly, transcodes HEVC with disk cache, handles thumb-only, and enforces auth", async () => {
    const dataDir = makeTempDir();
    const webDir = makeTempDir();
    const sharesDir = path.join(dataDir, "protocol-shares");
    const videoDir = path.join(sharesDir, "WeChatFiles", "videos");
    fs.mkdirSync(videoDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, "index.html"), "<html></html>");

    const h264Bytes = buildAvcSample(100);
    const hevcBytes = buildHevcSample("hvc1");
    fs.writeFileSync(path.join(videoDir, "h264_ok.mp4"), h264Bytes);
    fs.writeFileSync(path.join(videoDir, "hevc_raw.mp4"), hevcBytes);

    // 构造 mock ffmpeg，将输出写入最后一个参数，并记录调用次数
    const counterFile = path.join(dataDir, "ffmpeg_calls.txt");
    const mockFfmpeg = path.join(dataDir, "mock-ffmpeg.sh");
    fs.writeFileSync(
      mockFfmpeg,
      [
        "#!/bin/sh",
        `echo "call" >> "${counterFile}"`,
        'out=""',
        'for arg in "$@"; do out="$arg"; done',
        'printf "TRANSCODED_VIDEO:%s" "$out" > "$out"',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    fs.chmodSync(mockFfmpeg, 0o755);
    process.env.WX_FFMPEG_PATH = mockFfmpeg;

    const store = SqliteStore.open(dataDir);
    const wxid = "wxid_video_test";
    const sess = "wxid_peer";
    store.upsertAccountProfile({
      wxid,
      nickname: "VideoTester",
      alias: "vt",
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
        id: "v_h264",
        msg_type: 43,
        sub_type: "",
        create_time: 1704038400,
        speak: sess,
        speak_name: "Peer",
        content: "[视频]",
        file_name: "h264_ok.mp4",
        file_size: h264Bytes.length,
        duration: 8,
        thumb_url: "/WeChatFiles/videos/h264_ok.jpg",
        media_url: "/WeChatFiles/videos/h264_ok.mp4",
      },
      {
        id: "v_hevc",
        msg_type: 43,
        sub_type: "",
        create_time: 1704038410,
        speak: sess,
        speak_name: "Peer",
        content: "[视频]",
        file_name: "hevc_raw.mp4",
        file_size: hevcBytes.length,
        duration: 12,
        thumb_url: "/WeChatFiles/videos/hevc_raw.jpg",
        media_url: "/WeChatFiles/videos/hevc_raw.mp4",
      },
      {
        id: "v_thumb_only",
        msg_type: 43,
        sub_type: "",
        create_time: 1704038420,
        speak: sess,
        speak_name: "Peer",
        content: "[视频]",
        duration: 5,
        thumb_url: "/WeChatFiles/videos/only_thumb.jpg",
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
      // 1. 未鉴权访问返回 401
      const unauth = await app.inject({
        method: "GET",
        url: `/api/msg/convert_video?w=${wxid}&sess=${sess}&id=v_hevc`,
      });
      assert.equal(unauth.statusCode, 401);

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

      // 2. H.264 8-bit 视频直出，不触发 ffmpeg，并支持 206 Range 流式传输
      const h264Meta = await app.inject({
        method: "GET",
        url: `/api/msg/convert_video?w=${wxid}&sess=${sess}&id=v_h264`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(h264Meta.statusCode, 200);
      const h264Body = h264Meta.json() as {
        code: number;
        available: boolean;
        codec: string;
        transcoded: boolean;
        play_url: string;
      };
      assert.equal(h264Body.code, 1);
      assert.equal(h264Body.available, true);
      assert.equal(h264Body.codec, "h264");
      assert.equal(h264Body.transcoded, false);
      assert.equal(fs.existsSync(counterFile), false);

      const h264Range = await app.inject({
        method: "GET",
        url: h264Body.play_url,
        headers: { cookie: cookieHeader, range: "bytes=0-7" },
      });
      assert.equal(h264Range.statusCode, 206);
      assert.equal(h264Range.headers["x-content-type-options"], "nosniff");
      assert.match(String(h264Range.headers["content-disposition"]), /^inline;/);
      assert.deepEqual(h264Range.rawPayload, h264Bytes.subarray(0, 8));

      // 3. HEVC 视频触发一次转码，第二次命中磁盘缓存不重复转码
      const hevcMeta1 = await app.inject({
        method: "GET",
        url: `/api/msg/convert_video?w=${wxid}&sess=${sess}&id=v_hevc`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(hevcMeta1.statusCode, 200);
      const hevcBody1 = hevcMeta1.json() as {
        available: boolean;
        codec: string;
        transcoded: boolean;
        cached: boolean;
        play_url: string;
        download_url: string;
      };
      assert.equal(hevcBody1.available, true);
      assert.equal(hevcBody1.codec, "hevc");
      assert.equal(hevcBody1.transcoded, true);
      assert.equal(hevcBody1.cached, false);

      const callsAfterFirst = fs.readFileSync(counterFile, "utf8").trim().split("\n");
      assert.equal(callsAfterFirst.length, 1);

      const hevcMeta2 = await app.inject({
        method: "GET",
        url: `/api/msg/convert_video?w=${wxid}&sess=${sess}&id=v_hevc`,
        headers: { cookie: cookieHeader },
      });
      const hevcBody2 = hevcMeta2.json() as { cached: boolean; transcoded: boolean };
      assert.equal(hevcBody2.transcoded, true);
      assert.equal(hevcBody2.cached, true);
      assert.equal(fs.readFileSync(counterFile, "utf8").trim().split("\n").length, 1);

      const hevcRawStream = await app.inject({
        method: "GET",
        url: hevcBody1.play_url,
        headers: { cookie: cookieHeader },
      });
      assert.equal(hevcRawStream.statusCode, 200);
      assert.ok(hevcRawStream.body.startsWith("TRANSCODED_VIDEO:"));

      // download=1 返回原始视频文件及 attachment 头
      const hevcDownload = await app.inject({
        method: "GET",
        url: hevcBody1.download_url,
        headers: { cookie: cookieHeader },
      });
      assert.equal(hevcDownload.statusCode, 200);
      assert.match(String(hevcDownload.headers["content-disposition"]), /^attachment;/);
      assert.deepEqual(hevcDownload.rawPayload, hevcBytes);

      // 4. force=1 & format=webm 强制走 WebM 转码分支
      const webmMeta = await app.inject({
        method: "GET",
        url: `/api/msg/convert_video?w=${wxid}&sess=${sess}&id=v_h264&format=webm&force=1`,
        headers: { cookie: cookieHeader },
      });
      const webmBody = webmMeta.json() as { available: boolean; format: string; transcoded: boolean };
      assert.equal(webmBody.available, true);
      assert.equal(webmBody.format, "webm");
      assert.equal(webmBody.transcoded, true);
      assert.equal(fs.readFileSync(counterFile, "utf8").trim().split("\n").length, 2);

      // 5. 仅含封面图、无 media_url 时返回 available=false 并附带 thumb_url
      const thumbOnly = await app.inject({
        method: "GET",
        url: `/api/msg/convert_video?w=${wxid}&sess=${sess}&id=v_thumb_only`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(thumbOnly.statusCode, 200);
      const thumbBody = thumbOnly.json() as {
        available: boolean;
        thumb_url: string;
        duration?: number;
      };
      assert.equal(thumbBody.available, false);
      assert.equal(thumbBody.thumb_url, "/WeChatFiles/videos/only_thumb.jpg");
      assert.equal(thumbBody.duration, 5);
    } finally {
      await app.close();
      store.close();
    }
  });
});
