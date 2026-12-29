import { appLogStore } from "../core/logger.js";

export interface ProtocolWatchdogOptions {
  /** 健康检查间隔，默认 30s */
  intervalMs?: number;
  /** 连续失败多少次触发重启，默认 5（慢 NAS 探活偶发超时不能误杀） */
  failureThreshold?: number;
  /** 重启次数上限（窗口内），默认 5 */
  maxRestarts?: number;
  /** 重启计数窗口，默认 30 分钟 */
  restartWindowMs?: number;
  /** 两次重启最小间隔（退避基数），默认 180s，之后指数退避 */
  minRestartIntervalMs?: number;
  hasActiveQrLogin?: () => boolean;
  isAvailable: () => Promise<boolean>;
  /** 备份/解密进行中返回 false 时禁止重启 */
  canReset?: () => boolean | Promise<boolean>;
  resetProtocol: () => Promise<boolean>;
  now?: () => number;
}

/**
 * 单容器模式协议看门狗：
 * 定时复用 driver.isAvailable() 探活，连续失败达到阈值且无备份保护时
 * 请求 s6 重启 protocol 子进程；带重启次数上限与指数退避，避免崩溃循环。
 * 双容器模式不启用（由 compose restart 策略与 1104 自愈负责）。
 */
export class ProtocolWatchdog {
  private readonly intervalMs: number;
  private readonly failureThreshold: number;
  private readonly maxRestarts: number;
  private readonly restartWindowMs: number;
  private readonly minRestartIntervalMs: number;
  private readonly opts: ProtocolWatchdogOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private consecutiveFailures = 0;
  private restartTimestamps: number[] = [];
  private lastRestartAt = 0;
  private backoffLevel = 0;

  constructor(opts: ProtocolWatchdogOptions) {
    this.opts = opts;
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.failureThreshold = opts.failureThreshold ?? 5;
    this.maxRestarts = opts.maxRestarts ?? 5;
    this.restartWindowMs = opts.restartWindowMs ?? 30 * 60_000;
    this.minRestartIntervalMs = opts.minRestartIntervalMs ?? 180_000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
    appLogStore.info(
      "app",
      `单容器协议看门狗已启动（间隔 ${Math.round(this.intervalMs / 1000)}s，连续失败 ${this.failureThreshold} 次自动重启 protocol）`
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 单次探活；返回本轮动作，便于测试。 */
  async tick(): Promise<"healthy" | "failing" | "restarted" | "skipped"> {
    if (this.inFlight) return "skipped";
    if (this.opts.hasActiveQrLogin?.()) {
      this.consecutiveFailures = 0;
      return "skipped";
    }
    this.inFlight = true;
    try {
      const now = (this.opts.now ?? Date.now)();
      const available = await this.opts.isAvailable().catch(() => false);
      if (available) {
        if (this.consecutiveFailures > 0) {
          appLogStore.info("app", "协议网关已恢复可用，看门狗失败计数清零");
        }
        this.consecutiveFailures = 0;
        this.backoffLevel = 0;
        return "healthy";
      }
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures < this.failureThreshold) return "failing";

      if ((this.opts.canReset && !(await this.opts.canReset())) || this.opts.hasActiveQrLogin?.()) {
        // 让行期间的探活失败多半是登录/备份抢资源所致，不累计：
        // 否则让行刚结束、单次超时就立即重启，正好打在同步高峰上。
        this.consecutiveFailures = 0;
        appLogStore.warn(
          "app",
          "协议网关持续不可用，但备份/解密或扫码登录进行中，看门狗暂缓重启 protocol 以保护数据与登录会话"
        );
        return "skipped";
      }
      this.restartTimestamps = this.restartTimestamps.filter(
        (t) => now - t < this.restartWindowMs
      );
      if (this.restartTimestamps.length >= this.maxRestarts) {
        appLogStore.error(
          "app",
          `协议网关在 ${Math.round(this.restartWindowMs / 60000)} 分钟内已自动重启 ${this.maxRestarts} 次仍不可用，看门狗停止重启，请检查 protocol 日志或 20365 端口占用（飞牛原生「微备份」）`
        );
        return "skipped";
      }
      const requiredGap = this.minRestartIntervalMs * 2 ** this.backoffLevel;
      if (this.lastRestartAt > 0 && now - this.lastRestartAt < requiredGap) {
        return "skipped";
      }
      appLogStore.warn(
        "app",
        `协议网关连续 ${this.consecutiveFailures} 次探活失败，看门狗正在重启 protocol 子进程...`
      );
      const ok = await this.opts.resetProtocol().catch(() => false);
      this.lastRestartAt = now;
      this.restartTimestamps.push(now);
      this.backoffLevel = Math.min(this.backoffLevel + 1, 4);
      this.consecutiveFailures = 0;
      appLogStore[ok ? "info" : "error"](
        "app",
        ok
          ? "看门狗已重启 protocol 子进程，等待网关就绪"
          : "看门狗重启 protocol 子进程失败，请检查 s6 服务与 protocol 日志"
      );
      return "restarted";
    } finally {
      this.inFlight = false;
    }
  }
}
