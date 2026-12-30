import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../core/config.js";
import { appLogStore } from "../core/logger.js";
import { DirectProtocolDriver } from "./directProtocolDriver.js";
import type { WeChatTransportDriver } from "./types.js";

export interface AllInOneProtocolResetOptions {
  /** 等 helper 删除请求文件（ack）的最长时长，默认 10s */
  ackTimeoutMs?: number;
  /** ack 后等旧 protocol 进程退出（探活转失败）的最长时长，默认 5s */
  downTimeoutMs?: number;
  /** 等新 protocol 就绪的最长时长，默认 20s */
  readyTimeoutMs?: number;
  /** ack 轮询间隔，默认 150ms */
  pollIntervalMs?: number;
}

/**
 * 单容器模式下请求 s6 重启 protocol 子进程：
 * app 以非 root 运行，无权直接 s6-svc，故写入控制文件，
 * 由 root 运行的 protocol-restart-helper 服务监听并执行 s6-svc -r。
 *
 * 防假就绪竞态：helper 删除请求文件即 ack，app 先等 ack 再探活，
 * 否则可能探到重启前旧进程的响应、误判已就绪（1104 锁仍在）。
 * ack 后再等旧进程退出（探活转失败，封顶 downTimeoutMs，避免 s6-svc
 * 失败时死等），最后轮询 /api/wx/list 等新进程就绪。
 */
export function createAllInOneProtocolReset(
  protocolUrl: string,
  requestFile: string,
  opts: AllInOneProtocolResetOptions = {}
): () => Promise<boolean> {
  const ackTimeoutMs = opts.ackTimeoutMs ?? 10_000;
  const downTimeoutMs = opts.downTimeoutMs ?? 5_000;
  const readyTimeoutMs = opts.readyTimeoutMs ?? 20_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 150;
  const listUrl = `${protocolUrl.replace(/\/+$/, "")}/api/wx/list`;
  const probe = async (): Promise<boolean> => {
    try {
      const res = await fetch(listUrl, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
      return res.ok;
    } catch {
      return false;
    }
  };
  return async () => {
    try {
      fs.mkdirSync(path.dirname(requestFile), { recursive: true });
      fs.writeFileSync(requestFile, `${Date.now()}\n`, "utf8");
    } catch (err) {
      appLogStore.error(
        "app",
        `写入 protocol 重启请求文件失败 (${requestFile}): ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
    // 等 helper ack（删除请求文件）；超时说明 helper 未运行，
    // 撤回请求文件避免它日后突然重启，并明确失败而非假就绪。
    const ackDeadline = Date.now() + ackTimeoutMs;
    while (fs.existsSync(requestFile)) {
      if (Date.now() >= ackDeadline) {
        try {
          fs.rmSync(requestFile, { force: true });
        } catch {
          // best-effort 撤回
        }
        appLogStore.error(
          "app",
          `protocol 重启请求未被 helper 确认（${Math.round(ackTimeoutMs / 1000)}s 内请求文件未被删除），请检查 protocol-restart-helper 服务`
        );
        return false;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    // ack 后旧进程可能尚未退出：先等探活转失败，确认重启真正发生；
    // 若始终成功（重启极快或 s6-svc 失败），封顶后按就绪处理，不死等。
    const downDeadline = Date.now() + downTimeoutMs;
    while (Date.now() < downDeadline) {
      if (!(await probe())) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const readyDeadline = Date.now() + readyTimeoutMs;
    while (Date.now() < readyDeadline) {
      if (await probe()) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  };
}

/**
 * 统一传输驱动工厂：
 * 1. 配置了协议服务地址（WX_PROTOCOL_URL / PROTOCOL_URL）时启用直连驱动
 * 2. 单容器模式（AMICITE_ALLINONE=1）注入 s6 子进程重启实现，
 *    1104 自愈与看门狗共用同一条重启路径，不再依赖 docker.sock
 * 3. 未配置时返回未激活驱动，进入纯本地归档浏览模式
 */
export function createTransportDriver(
  cfg: Pick<
    AppConfig,
    | "protocolUrl"
    | "allInOne"
    | "protocolRestartRequestFile"
    | "protocolProbeTimeoutMs"
    | "protocolLoginTimeoutMs"
    | "qrCancelledGraceMs"
  >
): WeChatTransportDriver {
  const protocolUrl = (cfg.protocolUrl || "").trim();
  const timeoutOpts = {
    probeTimeoutMs: cfg.protocolProbeTimeoutMs,
    loginTimeoutMs: cfg.protocolLoginTimeoutMs,
    qrCancelledGraceMs: cfg.qrCancelledGraceMs,
  };
  if (cfg.allInOne && protocolUrl) {
    const s6Reset = createAllInOneProtocolReset(
      protocolUrl,
      cfg.protocolRestartRequestFile || "/run/amicite/protocol-restart.request"
    );
    const fastCoreOrS6Reset = async (): Promise<boolean> => {
      try {
        const restartUrl = `${protocolUrl.replace(/\/+$/, "")}/api/app/restart`;
        const res = await fetch(restartUrl, {
          method: "GET",
          signal: AbortSignal.timeout(25_000),
        });
        if (res.ok) {
          const body = (await res.json().catch(() => null)) as { code?: number } | null;
          if (body?.code === 1) return true;
        }
      } catch {
        // Go supervisor unreachable -> fall back to s6 service restart
      }
      return s6Reset();
    };
    return new DirectProtocolDriver(protocolUrl, {
      ...timeoutOpts,
      resetProtocolProcess: fastCoreOrS6Reset,
    });
  }
  return new DirectProtocolDriver(protocolUrl, timeoutOpts);
}
