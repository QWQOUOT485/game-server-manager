export type RenameExecutor = (channelId: string, newName: string) => Promise<void>;

export interface ChannelRenameQueueOptions {
  /** 視窗時間（預設 10 分鐘，符合 Discord 單頻道 10 分鐘最多 2 次改名限制） */
  windowMs?: number;
  /** 視窗內最多允許改名次數（預設 2 次） */
  maxPerWindow?: number;
  /** 短時間連續狀態變動的合併延遲（預設 3000ms） */
  debounceMs?: number;
  /** 可注入時鐘供單元測試使用 */
  now?: () => number;
}

interface ChannelBucket {
  desiredName: string | null;
  lastAppliedName: string | null;
  historyTimestamps: number[];
  timer: NodeJS.Timeout | null;
  inFlight: boolean;
}

/**
 * 單頻道改名 Rate-Limit 與合併排程佇列：
 * 1. 短時間內多次狀態跳動（如 offline -> starting -> online）自動合併為最終名稱。
 * 2. 嚴格遵守每 10 分鐘最多 2 次改名；超額時自動延後到視窗解鎖後套用最新目標名稱。
 */
export class ChannelRenameQueue {
  private readonly windowMs: number;
  private readonly maxPerWindow: number;
  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, ChannelBucket>();
  private disposed = false;

  constructor(
    private readonly executor: RenameExecutor,
    options: ChannelRenameQueueOptions = {}
  ) {
    this.windowMs = options.windowMs ?? 10 * 60 * 1000;
    this.maxPerWindow = options.maxPerWindow ?? 2;
    this.debounceMs = options.debounceMs ?? 3000;
    this.now = options.now ?? (() => Date.now());
  }

  enqueue(channelId: string, newName: string): void {
    if (this.disposed || !channelId || !newName) return;

    let bucket = this.buckets.get(channelId);
    if (!bucket) {
      bucket = {
        desiredName: null,
        lastAppliedName: null,
        historyTimestamps: [],
        timer: null,
        inFlight: false,
      };
      this.buckets.set(channelId, bucket);
    }

    bucket.desiredName = newName;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }

    if (bucket.desiredName === bucket.lastAppliedName) {
      return;
    }

    this.scheduleFlush(channelId, bucket, this.debounceMs);
  }

  /**
   * 外部直接完成一次改名（例如測試按鈕立即同步）時，同步更新快取與視窗紀錄，避免重複改名撞限流
   */
  recordManualRename(channelId: string, appliedName: string): void {
    if (this.disposed || !channelId || !appliedName) return;
    let bucket = this.buckets.get(channelId);
    if (!bucket) {
      bucket = {
        desiredName: appliedName,
        lastAppliedName: appliedName,
        historyTimestamps: [],
        timer: null,
        inFlight: false,
      };
      this.buckets.set(channelId, bucket);
    } else {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      bucket.desiredName = appliedName;
      bucket.lastAppliedName = appliedName;
    }
    const currentTime = this.now();
    bucket.historyTimestamps = bucket.historyTimestamps.filter((ts) => currentTime - ts < this.windowMs);
    bucket.historyTimestamps.push(currentTime);
  }

  dispose(): void {
    this.disposed = true;
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
    }
    this.buckets.clear();
  }

  private scheduleFlush(channelId: string, bucket: ChannelBucket, delayMs: number): void {
    if (this.disposed) return;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
    }
    bucket.timer = setTimeout(() => {
      bucket.timer = null;
      void this.tryFlush(channelId, bucket);
    }, Math.max(0, delayMs));
  }

  private async tryFlush(channelId: string, bucket: ChannelBucket): Promise<void> {
    if (this.disposed || bucket.inFlight) return;
    const targetName = bucket.desiredName;
    if (!targetName || targetName === bucket.lastAppliedName) return;

    const currentTime = this.now();
    bucket.historyTimestamps = bucket.historyTimestamps.filter((ts) => currentTime - ts < this.windowMs);

    if (bucket.historyTimestamps.length >= this.maxPerWindow) {
      const oldest = bucket.historyTimestamps[0]!;
      const waitMs = Math.max(100, oldest + this.windowMs - currentTime + 50);
      this.scheduleFlush(channelId, bucket, waitMs);
      return;
    }

    bucket.inFlight = true;
    try {
      await this.executor(channelId, targetName);
      bucket.lastAppliedName = targetName;
      bucket.historyTimestamps.push(this.now());
    } catch (err) {
      console.error(`[ChannelRenameQueue] 改名頻道 ${channelId} 失敗:`, err);
    } finally {
      bucket.inFlight = false;
      // 若執行期間又有更新的目標名稱，立刻再排一次
      if (!this.disposed && bucket.desiredName && bucket.desiredName !== bucket.lastAppliedName) {
        this.scheduleFlush(channelId, bucket, this.debounceMs);
      }
    }
  }
}
