import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/core/config.js";
import { createAllInOneProtocolReset } from "../src/transport/createDriver.js";
import { DirectProtocolDriver } from "../src/transport/directProtocolDriver.js";
import { ProtocolWatchdog } from "../src/transport/protocolWatchdog.js";
import { BridgeUnavailableError } from "../src/transport/resilientHttpClient.js";

describe("单容器协议看门狗", () => {
  it("连续失败达到阈值才重启，健康时清零", async () => {
    let available = false;
    let resets = 0;
    const wd = new ProtocolWatchdog({
      failureThreshold: 3,
      minRestartIntervalMs: 0,
      isAvailable: async () => available,
      resetProtocol: async () => {
        resets += 1;
        available = true;
        return true;
      },
    });
    assert.equal(await wd.tick(), "failing");
    assert.equal(await wd.tick(), "failing");
    assert.equal(resets, 0);
    assert.equal(await wd.tick(), "restarted");
    assert.equal(resets, 1);
    assert.equal(await wd.tick(), "healthy");
  });

  it("备份保护期间暂缓重启", async () => {
    let resets = 0;
    const wd = new ProtocolWatchdog({
      failureThreshold: 1,
      minRestartIntervalMs: 0,
      isAvailable: async () => false,
      canReset: () => false,
      resetProtocol: async () => {
        resets += 1;
        return true;
      },
    });
    assert.equal(await wd.tick(), "skipped");
    assert.equal(resets, 0);
  });

  it("重启次数上限与退避生效", async () => {
    let now = 1_000_000;
    let resets = 0;
    const wd = new ProtocolWatchdog({
      failureThreshold: 1,
      maxRestarts: 2,
      minRestartIntervalMs: 60_000,
      now: () => now,
      isAvailable: async () => false,
      resetProtocol: async () => {
        resets += 1;
        return true;
      },
    });
    assert.equal(await wd.tick(), "restarted");
    // 退避期内不重复重启
    assert.equal(await wd.tick(), "skipped");
    now += 121_000;
    assert.equal(await wd.tick(), "restarted");
    now += 10 * 60_000;
    // 窗口内已达上限
    assert.equal(await wd.tick(), "skipped");
    assert.equal(resets, 2);
  });
});

describe("单容器配置与重启通道", () => {
  it("AMICITE_ALLINONE=1 时默认协议地址为本机 20365", () => {
    const cfg = loadConfig({ AMICITE_ALLINONE: "1" } as NodeJS.ProcessEnv);
    assert.equal(cfg.allInOne, true);
    assert.equal(cfg.protocolUrl, "http://127.0.0.1:20365");
    const plain = loadConfig({} as NodeJS.ProcessEnv);
    assert.equal(plain.allInOne, false);
  });

  it("重启请求等 helper ack 后才探活就绪（防假就绪）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-allinone-"));
    const reqFile = path.join(dir, "protocol-restart.request");
    let deletedAt = 0;
    let firstProbeAt = 0;
    const server = http.createServer((req, res) => {
      if (!firstProbeAt) firstProbeAt = Date.now();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 1, users: [] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    try {
      const reset = createAllInOneProtocolReset(
        `http://127.0.0.1:${addr.port}`,
        reqFile,
        { ackTimeoutMs: 3000, downTimeoutMs: 400, readyTimeoutMs: 3000, pollIntervalMs: 20 }
      );
      // 模拟 helper：400ms 后删除请求文件（ack）再重启
      const helper = setTimeout(() => {
        deletedAt = Date.now();
        fs.rmSync(reqFile, { force: true });
      }, 400);
      assert.equal(await reset(), true);
      clearTimeout(helper);
      assert.equal(fs.existsSync(reqFile), false);
      // ack 之前绝不探活，否则会探到旧进程响应假就绪
      assert.ok(deletedAt > 0 && firstProbeAt >= deletedAt);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("helper 未 ack 时超时失败并撤回请求，不假就绪", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-allinone-"));
    const reqFile = path.join(dir, "protocol-restart.request");
    let probes = 0;
    const server = http.createServer((req, res) => {
      probes += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 1, users: [] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    try {
      const reset = createAllInOneProtocolReset(
        `http://127.0.0.1:${addr.port}`,
        reqFile,
        { ackTimeoutMs: 400, downTimeoutMs: 200, readyTimeoutMs: 1000, pollIntervalMs: 20 }
      );
      // 无人删除请求文件：即使旧网关一直 200，也必须失败而非假就绪
      assert.equal(await reset(), false);
      assert.equal(probes, 0);
      assert.equal(fs.existsSync(reqFile), false);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ack 后等旧进程退出再等新进程就绪", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicite-allinone-"));
    const reqFile = path.join(dir, "protocol-restart.request");
    let phase: "old" | "down" | "new" = "old";
    const server = http.createServer((req, res) => {
      if (phase === "down") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "restarting" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 1, users: [] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    try {
      const reset = createAllInOneProtocolReset(
        `http://127.0.0.1:${addr.port}`,
        reqFile,
        { ackTimeoutMs: 3000, downTimeoutMs: 3000, readyTimeoutMs: 5000, pollIntervalMs: 20 }
      );
      const started = Date.now();
      // helper 100ms 后 ack；旧进程再撑 300ms 才退出，down 600ms 后新进程就绪
      setTimeout(() => fs.rmSync(reqFile, { force: true }), 100);
      setTimeout(() => { phase = "down"; }, 400);
      setTimeout(() => { phase = "new"; }, 1000);
      assert.equal(await reset(), true);
      // 不能在旧进程仍应答时就返回，必须等到新进程就绪之后
      assert.ok(Date.now() - started >= 950);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("并发 resetProtocol 复用同一 in-flight，不双重启", async () => {
    let resets = 0;
    const driver = new DirectProtocolDriver("http://127.0.0.1:9", {
      resetProtocolProcess: async () => {
        resets += 1;
        await new Promise((r) => setTimeout(r, 250));
        return true;
      },
    });
    const results = await Promise.all([
      driver.resetProtocol(),
      driver.resetProtocol(),
      driver.resetProtocol(),
    ]);
    assert.deepEqual(results, [true, true, true]);
    assert.equal(resets, 1);
    // 完成后可再次重启
    assert.equal(await driver.resetProtocol(), true);
    assert.equal(resets, 2);
  });

  it("isAvailable 把 4xx 视为存活、5xx 视为不可用", async () => {
    let status = 404;
    const server = http.createServer((req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "x" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    try {
      const driver = new DirectProtocolDriver(`http://127.0.0.1:${addr.port}`);
      assert.equal(await driver.isAvailable(), true);
      status = 500;
      assert.equal(await driver.isAvailable(), false);
    } finally {
      server.close();
    }
  });

  it("登录前预检：协议端无响应时快速失败并给出明确文案", async () => {
    const server = http.createServer(() => {
      // 永不响应，模拟 protocol 挂起
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    try {
      const driver = new DirectProtocolDriver(`http://127.0.0.1:${addr.port}`, {
        probeTimeoutMs: 1000,
      });
      const started = Date.now();
      await assert.rejects(
        () => driver.startQrLogin(),
        (err: unknown) =>
          err instanceof BridgeUnavailableError &&
          err.message.includes("20365") &&
          err.reason === "timeout"
      );
      // 预检按 probeTimeoutMs 超时，远小于登录接口超时
      assert.ok(Date.now() - started < 10_000);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});
