import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { encode as encodeSilkPcm } from "silk-wasm";
import { buildServer } from "../src/api/server.js";
import type { AppConfig } from "../src/core/config.js";
import { parseWxBackupChatRow } from "../src/xb-parser/xbRowParser.js";
import { SqliteStore } from "../src/db/sqliteStore.js";
import {
  buildWavBufferFromPcmS16le,
  decodeSilkBufferToWav,
  sniffVoiceCodecFromBuffer,
} from "../src/media/voiceTranscoder.js";
import { normalizeProtocolMessage } from "../src/transport/protocolNormalizers.js";

const tempDirs: string[] = [];
const prevFfmpegPath = process.env.WX_FFMPEG_PATH;

function makeTempDir(prefix = "amicite-voice-decode-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWxenWrapped(payload: Buffer, hintLen = 128, extraPadLen = 24): Buffer {
  const header = Buffer.alloc(8 + hintLen + extraPadLen, 0x2b);
  header.write("wxen", 0, "ascii");
  header.writeUInt32LE(hintLen, 4);
  return Buffer.concat([header, payload]);
}

async function makeRealSilkBuffer(durationSec = 0.5): Promise<Buffer> {
  const sampleRate = 24_000;
  const samples = Math.floor(sampleRate * durationSec);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    pcm[i] = Math.round(Math.sin(i * 0.08) * 9000);
  }
  const encoded = await encodeSilkPcm(pcm, sampleRate);
  return Buffer.from(encoded.data);
}

function encodeWxBackupHex(str: string): string {
  const buf = Buffer.from(str, "utf8");
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (buf[i] ?? 0) ^ 0x61;
  }
  return buf.toString("hex");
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

describe("voiceTranscoder codec sniffing & SILK decoding", () => {
  it("sniffs SILK, AMR, WAV, MP3, OGG, M4A, and FLAC accurately", () => {
    assert.equal(
      sniffVoiceCodecFromBuffer(Buffer.from("\x02#!SILK_V3\x0c\x00", "latin1")),
      "silk"
    );
    assert.equal(
      sniffVoiceCodecFromBuffer(Buffer.from("#!SILK_V3\x0c\x00", "latin1")),
      "silk"
    );
    assert.equal(sniffVoiceCodecFromBuffer(Buffer.from("#!AMR\n1234", "latin1")), "amr");
    assert.equal(sniffVoiceCodecFromBuffer(Buffer.from("#!AMR-WB\n1234", "latin1")), "amr");
    assert.equal(
      sniffVoiceCodecFromBuffer(Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1")),
      "wav"
    );
    assert.equal(
      sniffVoiceCodecFromBuffer(Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1")),
      "mp3"
    );
    assert.equal(sniffVoiceCodecFromBuffer(Buffer.from("OggS\x00\x02", "latin1")), "ogg");
    assert.equal(sniffVoiceCodecFromBuffer(Buffer.from("fLaC\x00\x00", "latin1")), "flac");
    assert.equal(
      sniffVoiceCodecFromBuffer(Buffer.from("\x00\x00\x00\x18ftypM4A ", "latin1")),
      "m4a"
    );
  });

  it("decodes SILK v3 (with and without leading 0x02) into valid RIFF/WAV", async () => {
    const silkWith02 = await makeRealSilkBuffer(0.4);
    assert.equal(silkWith02[0], 0x02);
    const silkWithout02 = silkWith02.subarray(1);

    const res1 = await decodeSilkBufferToWav(silkWith02);
    assert.equal(res1.wavBuffer.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(res1.wavBuffer.subarray(8, 12).toString("ascii"), "WAVE");
    assert.ok(res1.wavBuffer.length > 1000);

    const res2 = await decodeSilkBufferToWav(silkWithout02);
    assert.equal(res2.wavBuffer.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(res2.wavBuffer.subarray(8, 12).toString("ascii"), "WAVE");
    assert.equal(res2.wavBuffer.length, res1.wavBuffer.length);

    const tinyWav = buildWavBufferFromPcmS16le(new Uint8Array(100), 24000);
    assert.equal(tinyWav.readUInt32LE(4), 36 + 100);
    assert.equal(tinyWav.readUInt32LE(40), 100);
  });
});

describe("voice ingestion parsers", () => {
  it("parses WxBackup voice XML voicelength/voice_text and normalizes protocol voice_src paths", () => {
    const wxid = "wxid_voice_parse";
    const parsedRow = parseWxBackupChatRow(
      {
        id: 1,
        session: "peer_1",
        speak: "peer_1",
        msg_type: 34,
        content: encodeWxBackupHex(
          JSON.stringify({
            voice_src: `/var/apps/WxBackup/shares/data/WeChatFiles/${wxid}/MigrationFiles/dev1/media/v.aud`,
            voice_text: "语音转文字内容",
          })
        ),
        xml: encodeWxBackupHex(`<msg><voicemsg voicelength="4600" /></msg>`),
        type: 0,
        status: 3,
        create_time: 1790000000000,
      },
      wxid,
      new Map(),
      new Map(),
      wxid
    );
    assert.equal(parsedRow.duration, 5);
    assert.equal(parsedRow.voice_text, "语音转文字内容");
    assert.equal(
      parsedRow.media_url,
      `/WeChatFiles/${wxid}/MigrationFiles/dev1/media/v.aud`
    );
    assert.equal(parsedRow.voice_src, parsedRow.media_url);

    const protoMsg = normalizeProtocolMessage(
      {
        msg_id: "p_v1",
        msg_type: 34,
        create_time: 1790000000,
        speak: "peer_1",
        content: "[语音]",
        voice_src: `/var/apps/WxBackup/shares/data/WeChatFiles/${wxid}/BackupFiles/dev1/media/p.aud`,
      },
      undefined,
      wxid
    );
    assert.equal(
      protoMsg.media_url,
      `/WeChatFiles/${wxid}/BackupFiles/dev1/media/p.aud`
    );
    assert.equal(protoMsg.voice_src, protoMsg.media_url);
  });
});

describe("HTTP /api/msg/convert_voice & /api/msg/voice_raw contracts", () => {
  it("decodes SILK .aud (plain & wxen), unwraps wxen MP3, transcodes AMR, falls back to upstream, and enforces auth", async () => {
    const root = makeTempDir();
    const dataDir = path.join(root, "data");
    const webDir = path.join(root, "web");
    const sharesDir = path.join(root, "shares");
    const wxid = "wxid_voice_u1";
    const sess = "peer_voice_1";
    const mediaRelDir = `/WeChatFiles/${wxid}/MigrationFiles/dev1/media/sub01`;
    const diskDir = path.join(sharesDir, "data", mediaRelDir.slice(1));
    fs.mkdirSync(diskDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, "index.html"), "<html></html>");

    const realSilk = await makeRealSilkBuffer(0.5);
    const silkPlainRel = `${mediaRelDir}/plain_silk.aud`;
    fs.writeFileSync(path.join(diskDir, "plain_silk.aud"), realSilk);

    const silkWxenRel = `${mediaRelDir}/wxen_silk.aud`;
    fs.writeFileSync(path.join(diskDir, "wxen_silk.aud"), makeWxenWrapped(realSilk.subarray(1)));

    const mp3Payload = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from("FAKE_MP3_FRAMES_0123456789", "ascii"),
    ]);
    const mp3WxenRel = `${mediaRelDir}/wxen_mp3.aud`;
    fs.writeFileSync(path.join(diskDir, "wxen_mp3.aud"), makeWxenWrapped(mp3Payload));

    const amrRel = `${mediaRelDir}/legacy.amr`;
    fs.writeFileSync(path.join(diskDir, "legacy.amr"), Buffer.from("#!AMR\nFAKE_AMR_BODY", "latin1"));

    // Mock ffmpeg for AMR -> WAV transcode
    const mockFfmpeg = path.join(root, "mock-ffmpeg.sh");
    fs.writeFileSync(
      mockFfmpeg,
      [
        "#!/bin/sh",
        'out=""',
        'for arg in "$@"; do out="$arg"; done',
        'printf "RIFF\\044\\000\\000\\000WAVEfmt \\020\\000\\000\\000\\001\\000\\001\\000\\300\\135\\000\\000\\200\\273\\000\\000\\002\\000\\020\\000data\\010\\000\\000\\00012345678" > "$out"',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    fs.chmodSync(mockFfmpeg, 0o755);
    process.env.WX_FFMPEG_PATH = mockFfmpeg;

    // Upstream mock for fallback voice recovery
    const upstreamSilk = await makeRealSilkBuffer(0.3);
    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/api/msg/convert_voice" && u.searchParams.get("id") === "v_upstream") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: 1,
            media_url: `${mediaRelDir}/remote_only.aud`,
          })
        );
        return;
      }
      if (u.pathname === `${mediaRelDir}/remote_only.aud`) {
        res.writeHead(200, { "Content-Type": "audio/silk" });
        res.end(upstreamSilk);
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    const store = SqliteStore.open(dataDir);
    store.upsertAccountProfile({
      wxid,
      nickname: "VoiceTester",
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
        id: "v_plain_silk",
        msg_type: 34,
        create_time: 1790000100,
        speak: sess,
        speak_name: "Peer",
        content: "[语音]",
        duration: 2,
        media_url: silkPlainRel,
      },
      {
        id: "v_wxen_silk",
        msg_type: 34,
        create_time: 1790000110,
        speak: sess,
        speak_name: "Peer",
        content: "[语音]",
        duration: 2,
        new_msg_ids: "nm_wxen_silk_1",
        media_url: "",
        voice_src: silkWxenRel,
      },
      {
        id: "v_wxen_mp3",
        msg_type: 34,
        create_time: 1790000120,
        speak: sess,
        speak_name: "Peer",
        content: "[语音]",
        duration: 3,
        media_url: mp3WxenRel,
      },
      {
        id: "v_amr",
        msg_type: 34,
        create_time: 1790000130,
        speak: sess,
        speak_name: "Peer",
        content: "[语音]",
        duration: 4,
        media_url: amrRel,
      },
      {
        id: "v_upstream",
        msg_type: 34,
        create_time: 1790000140,
        speak: sess,
        speak_name: "Peer",
        content: "[语音]",
        duration: 1,
        media_url: "",
      },
      {
        id: "v_missing",
        msg_type: 34,
        create_time: 1790000150,
        speak: sess,
        speak_name: "Peer",
        content: "[语音]",
        duration: 3,
        media_url: "",
      },
    ]);

    const cfg: AppConfig = {
      addr: "127.0.0.1:0",
      host: "127.0.0.1",
      port: 0,
      webDir,
      dataDir,
      version: "1.1.15",
      localMediaDir: sharesDir,
      mediaCacheDir: path.join(dataDir, "media_cache"),
      mediaCacheMaxMb: 64,
      protocolUrl: upstreamUrl,
    };

    const app = await buildServer(cfg, store, { enableAccessLog: false, remoteWatcherIntervalMs: 0 });
    try {
      // 1. Auth required
      const unauth = await app.inject({
        method: "GET",
        url: `/api/msg/convert_voice?w=${wxid}&sess=${sess}&id=v_plain_silk`,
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
        ? setCookie[0]!.split(";")[0]!
        : String(setCookie).split(";")[0]!;

      // 2. Plain SILK .aud -> WAV decode + disk cache hit + 206 Range streaming
      const silkMeta1 = await app.inject({
        method: "GET",
        url: `/api/msg/convert_voice?w=${wxid}&sess=${sess}&id=v_plain_silk`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(silkMeta1.statusCode, 200);
      const silkBody1 = silkMeta1.json() as {
        code: number;
        available: boolean;
        codec: string;
        format: string;
        transcoded: boolean;
        cached: boolean;
        play_url: string;
      };
      assert.equal(silkBody1.code, 1);
      assert.equal(silkBody1.available, true);
      assert.equal(silkBody1.codec, "silk");
      assert.equal(silkBody1.format, "wav");
      assert.equal(silkBody1.transcoded, true);
      assert.equal(silkBody1.cached, false);

      const silkMeta2 = await app.inject({
        method: "GET",
        url: `/api/msg/convert_voice?w=${wxid}&sess=${sess}&id=v_plain_silk`,
        headers: { cookie: cookieHeader },
      });
      assert.equal((silkMeta2.json() as { cached: boolean }).cached, true);

      const wavRes = await app.inject({
        method: "GET",
        url: silkBody1.play_url,
        headers: { cookie: cookieHeader },
      });
      assert.equal(wavRes.statusCode, 200);
      assert.equal(wavRes.headers["content-type"], "audio/wav");
      assert.equal(wavRes.rawPayload.subarray(0, 4).toString("ascii"), "RIFF");
      assert.equal(wavRes.rawPayload.subarray(8, 12).toString("ascii"), "WAVE");

      const wavRange = await app.inject({
        method: "GET",
        url: silkBody1.play_url,
        headers: { cookie: cookieHeader, range: "bytes=0-11" },
      });
      assert.equal(wavRange.statusCode, 206);
      assert.equal(wavRange.rawPayload.subarray(0, 4).toString("ascii"), "RIFF");
      assert.equal(wavRange.rawPayload.subarray(8, 12).toString("ascii"), "WAVE");

      // 3. wxen-wrapped SILK (without 0x02) + voice_src only + lookup by new_msg_ids
      const wxenSilkMeta = await app.inject({
        method: "GET",
        url: `/api/msg/convert_voice?w=${wxid}&sess=${sess}&id=nm_wxen_silk_1`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(wxenSilkMeta.statusCode, 200);
      const wxenSilkBody = wxenSilkMeta.json() as {
        available: boolean;
        codec: string;
        play_url: string;
      };
      assert.equal(wxenSilkBody.available, true);
      assert.equal(wxenSilkBody.codec, "silk");
      const wxenWav = await app.inject({
        method: "GET",
        url: wxenSilkBody.play_url,
        headers: { cookie: cookieHeader },
      });
      assert.equal(wxenWav.statusCode, 200);
      assert.equal(wxenWav.rawPayload.subarray(0, 4).toString("ascii"), "RIFF");

      // 4. wxen-wrapped MP3 (.aud extension) -> unwrapped direct MP3 without transcoding
      const mp3Meta = await app.inject({
        method: "GET",
        url: `/api/msg/convert_voice?w=${wxid}&sess=${sess}&id=v_wxen_mp3`,
        headers: { cookie: cookieHeader },
      });
      const mp3Body = mp3Meta.json() as {
        available: boolean;
        codec: string;
        format: string;
        transcoded: boolean;
        play_url: string;
      };
      assert.equal(mp3Body.available, true);
      assert.equal(mp3Body.codec, "mp3");
      assert.equal(mp3Body.format, "mp3");
      assert.equal(mp3Body.transcoded, false);
      const mp3Raw = await app.inject({
        method: "GET",
        url: mp3Body.play_url,
        headers: { cookie: cookieHeader },
      });
      assert.equal(mp3Raw.statusCode, 200);
      assert.equal(mp3Raw.headers["content-type"], "audio/mpeg");
      assert.deepEqual(mp3Raw.rawPayload, mp3Payload);

      // 5. AMR -> transcoded to WAV via ffmpeg
      const amrMeta = await app.inject({
        method: "GET",
        url: `/api/msg/convert_voice?w=${wxid}&sess=${sess}&id=v_amr`,
        headers: { cookie: cookieHeader },
      });
      const amrBody = amrMeta.json() as {
        available: boolean;
        codec: string;
        format: string;
        play_url: string;
      };
      assert.equal(amrBody.available, true);
      assert.equal(amrBody.codec, "amr");
      assert.equal(amrBody.format, "wav");
      const amrWav = await app.inject({
        method: "GET",
        url: amrBody.play_url,
        headers: { cookie: cookieHeader },
      });
      assert.equal(amrWav.statusCode, 200);
      assert.equal(amrWav.rawPayload.subarray(0, 4).toString("ascii"), "RIFF");

      // 6. Upstream protocol fallback when local media_url is empty
      const upMeta = await app.inject({
        method: "GET",
        url: `/api/msg/convert_voice?w=${wxid}&sess=${sess}&id=v_upstream`,
        headers: { cookie: cookieHeader },
      });
      const upBody = upMeta.json() as {
        available: boolean;
        codec: string;
        format: string;
        play_url: string;
      };
      assert.equal(upBody.available, true);
      assert.equal(upBody.codec, "silk");
      assert.equal(upBody.format, "wav");
      const upWav = await app.inject({
        method: "GET",
        url: upBody.play_url,
        headers: { cookie: cookieHeader },
      });
      assert.equal(upWav.statusCode, 200);
      assert.equal(upWav.rawPayload.subarray(0, 4).toString("ascii"), "RIFF");

      // 7. Missing audio -> available: false, voice_raw returns 404
      const missMeta = await app.inject({
        method: "GET",
        url: `/api/msg/convert_voice?w=${wxid}&sess=${sess}&id=v_missing`,
        headers: { cookie: cookieHeader },
      });
      const missBody = missMeta.json() as {
        code: number;
        available: boolean;
        unavailable_reason?: string;
      };
      assert.equal(missBody.code, 1);
      assert.equal(missBody.available, false);
      assert.match(missBody.unavailable_reason || "", /离线归档未包含可播放的音频文件/);

      const missRaw = await app.inject({
        method: "GET",
        url: `/api/msg/voice_raw?w=${wxid}&sess=${sess}&id=v_missing`,
        headers: { cookie: cookieHeader },
      });
      assert.equal(missRaw.statusCode, 404);
    } finally {
      await app.close();
      store.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
