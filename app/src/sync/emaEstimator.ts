/**
 * 指数滑动平均 (EMA) 吞吐率与剩余耗时估算器：
 * 消除分片入库瞬时毛刺导致的进度条速度与 ETA 剧烈抖动。
 */
export class EmaThroughputEstimator {
  private readonly alpha: number;
  private lastUnits = 0;
  private lastBytes = 0;
  private lastSampleAt: number;
  private emaBytesPerSec = 0;
  private emaUnitsPerSec = 0;

  constructor(alpha = 0.3, nowMs = Date.now()) {
    this.alpha = Math.max(0.05, Math.min(0.95, alpha));
    this.lastSampleAt = nowMs;
  }

  sample(
    totalUnitsProcessed: number,
    totalBytesProcessed: number,
    remainingUnits: number,
    nowMs = Date.now()
  ): { bytesPerSec: number; unitsPerSec: number; etaMs: number } {
    const dtSec = Math.max(0.05, (nowMs - this.lastSampleAt) / 1000);
    const deltaUnits = Math.max(0, totalUnitsProcessed - this.lastUnits);
    const deltaBytes = Math.max(0, totalBytesProcessed - this.lastBytes);

    if (deltaUnits > 0 || deltaBytes > 0) {
      const instUnits = deltaUnits / dtSec;
      const instBytes = deltaBytes / dtSec;

      this.emaUnitsPerSec =
        this.emaUnitsPerSec === 0
          ? instUnits
          : this.alpha * instUnits + (1 - this.alpha) * this.emaUnitsPerSec;
      this.emaBytesPerSec =
        this.emaBytesPerSec === 0
          ? instBytes
          : this.alpha * instBytes + (1 - this.alpha) * this.emaBytesPerSec;

      this.lastUnits = totalUnitsProcessed;
      this.lastBytes = totalBytesProcessed;
      this.lastSampleAt = nowMs;
    }

    const etaMs =
      remainingUnits > 0 && this.emaUnitsPerSec > 0
        ? Math.round((remainingUnits / this.emaUnitsPerSec) * 1000)
        : 0;

    return {
      bytesPerSec: Math.round(this.emaBytesPerSec),
      unitsPerSec: Math.round(this.emaUnitsPerSec * 10) / 10,
      etaMs,
    };
  }
}

/**
 * 有界循环去重滑动窗口：
 * 以 O(1) 时间对流式分片内的重叠消息 ID 去重，同时将内存严格限制在 capacity 个元素以内。
 */
export class BoundedDedupeWindow {
  private readonly capacity: number;
  private readonly ring: Array<string | undefined>;
  private readonly members = new Set<string>();
  private cursor = 0;

  constructor(capacity = 4096) {
    this.capacity = Math.max(64, capacity);
    this.ring = new Array(this.capacity);
  }

  /** 若键尚未在近期窗口出现则记录并返回 true；否则返回 false。 */
  tryAccept(id: string): boolean {
    if (this.members.has(id)) return false;
    const evicted = this.ring[this.cursor];
    if (evicted !== undefined) {
      this.members.delete(evicted);
    }
    this.ring[this.cursor] = id;
    this.members.add(id);
    this.cursor = (this.cursor + 1) % this.capacity;
    return true;
  }

  get size(): number {
    return this.members.size;
  }
}
