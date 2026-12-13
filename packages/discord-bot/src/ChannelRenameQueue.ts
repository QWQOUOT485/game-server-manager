export type RenameExecutor = (channelId: string, newName: string) => Promise<boolean | void>;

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
  failures: number;
  generation: number;
  halted: boolean;
}

const MAX_RENAME_RETRIES = 4;

function isPermanentDiscordRenameError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Missing Permissions|Unknown Channel|Missing Access|Invalid Form Body|400 Bad Request|403 Forbidden|404 Not Found/i.test(
    msg
  );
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
        failures: 0,
        generation: 0,
        halted: false,
      };
      this.buckets.set(channelId, bucket);
    }

    const nameChanged = bucket.desiredName !== newName;
    if (nameChanged) {
      bucket.halted = false;
      bucket.failures = 0;
      bucket.desiredName = newName;
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
    }

    if (bucket.halted || bucket.desiredName === bucket.lastAppliedName) {
      return;
    }

    if (!nameChanged && (bucket.timer !== null || bucket.inFlight)) {
      return;
    }

    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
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
        failures: 0,
        generation: 1,
        halted: false,
      };
      this.buckets.set(channelId, bucket);
    } else {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      bucket.desiredName = appliedName;
      bucket.lastAppliedName = appliedName;
      bucket.failures = 0;
      bucket.halted = false;
      bucket.generation += 1;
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
    const runGen = bucket.generation;
    let shouldRetry = false;
    let retryDelayMs = this.debounceMs;
    try {
      const changed = await this.executor(channelId, targetName);
      if (bucket.generation === runGen) {
        bucket.lastAppliedName = targetName;
        bucket.failures = 0;
        bucket.halted = false;
        if (changed !== false) {
          bucket.historyTimestamps.push(this.now());
        }
      }
    } catch (err) {
      console.error(`[ChannelRenameQueue] 改名頻道 ${channelId} 失敗:`, err);
      if (bucket.generation === runGen) {
        if (isPermanentDiscordRenameError(err)) {
          bucket.halted = true;
        } else {
          bucket.failures += 1;
          if (bucket.failures >= MAX_RENAME_RETRIES) {
            bucket.halted = true;
          } else {
            shouldRetry = true;
            retryDelayMs = Math.min(120_000, this.debounceMs * 2 ** bucket.failures);
          }
        }
      }
    } finally {
      bucket.inFlight = false;
      if (
        !this.disposed &&
        !bucket.halted &&
        bucket.desiredName &&
        bucket.desiredName !== bucket.lastAppliedName
      ) {
        this.scheduleFlush(channelId, bucket, shouldRetry ? retryDelayMs : this.debounceMs);
      }
    }
  }
}
