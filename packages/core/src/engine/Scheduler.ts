import type { ServerProfile } from '../types/server.js';
import type { ServerManager } from './ServerManager.js';

const FIELD_BOUNDS: ReadonlyArray<[number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7],  // day of week (0 & 7 = Sunday)
];

function parseCronField(token: string, min: number, max: number, isDow = false): Set<number> | null {
  const result = new Set<number>();
  const parts = token.split(',');

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) return null;

    const slashIdx = trimmed.indexOf('/');
    const rangeStr = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
    const stepStr = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : undefined;

    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) return null;
      step = Number(stepStr);
      if (step <= 0) return null;
    }

    let start: number;
    let end: number;

    const stepMax = isDow ? 6 : max;
    if (rangeStr === '*') {
      start = min;
      end = stepMax;
    } else if (rangeStr.includes('-')) {
      const bounds = rangeStr.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        return null;
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) return null;
    } else {
      if (!/^\d+$/.test(rangeStr)) return null;
      start = Number(rangeStr);
      if (start < min || start > max) return null;
      end = slashIdx >= 0 ? stepMax : start;
    }

    for (let v = start; v <= end; v += step) {
      const normalized = isDow && v === 7 ? 0 : v;
      result.add(normalized);
    }
  }

  if (result.size === 0) return null;
  return result;
}

export function validateCronExpression(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  for (let i = 0; i < 5; i += 1) {
    const [min, max] = FIELD_BOUNDS[i]!;
    if (!parseCronField(fields[i]!, min, max, i === 4)) {
      return false;
    }
  }
  return true;
}

export function matchesCron(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;

  const values = [
    date.getMinutes(),
    date.getHours(),
    date.getDate(),
    date.getMonth() + 1,
    date.getDay(),
  ];

  for (let i = 0; i < 5; i += 1) {
    const [min, max] = FIELD_BOUNDS[i]!;
    const allowed = parseCronField(fields[i]!, min, max, i === 4);
    if (!allowed || !allowed.has(values[i]!)) {
      return false;
    }
  }
  return true;
}

function formatMinuteKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export interface SchedulerOptions {
  now?: () => Date;
  checkIntervalMs?: number;
}

/**
 * 通用排程引擎：支援定時存檔（分鐘間隔）、Cron 自動備份、Cron 自動重啟與 Cron 全服廣播
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private lastMinuteKey = '';
  private readonly lastAutoSaveAt = new Map<string, number>();
  private readonly now: () => Date;
  private readonly checkIntervalMs: number;

  constructor(
    private readonly manager: ServerManager,
    options: SchedulerOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.checkIntervalMs = options.checkIntervalMs ?? 15_000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.checkIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  reloadProfiles(): void {
    const validIds = new Set(this.manager.getProfiles().map((p) => p.id));
    for (const id of this.lastAutoSaveAt.keys()) {
      if (!validIds.has(id)) {
        this.lastAutoSaveAt.delete(id);
      }
    }
  }

  private tickInFlight = false;

  async tick(overrideDate?: Date): Promise<void> {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      const current = overrideDate ?? this.now();
      const minuteKey = formatMinuteKey(current);
      if (minuteKey === this.lastMinuteKey) return;
      this.lastMinuteKey = minuteKey;

      const currentMin = Math.floor(current.getTime() / 60_000);
      const profiles = this.manager.getProfiles();

      await Promise.allSettled(
        profiles.map(async (profile) => {
          await this.tickProfile(profile, current, currentMin);
        })
      );
    } finally {
      this.tickInFlight = false;
    }
  }

  private async tickProfile(
    profile: ServerProfile,
    current: Date,
    currentMin: number
  ): Promise<void> {
    if (!profile.enabled) return;
    const snap = this.manager.getSnapshot(profile.id);
    const state = snap?.state ?? 'offline';
    const sched = profile.schedules;

    if (state !== 'online') {
      this.lastAutoSaveAt.delete(profile.id);
    }

    // 1. 定時自動存檔（僅在運行中執行，以整分鐘計算避免秒數誤差漏觸發）
    const saveMin = sched?.autoSaveIntervalMin ?? 0;
    if (saveMin > 0 && state === 'online') {
      const prev = this.lastAutoSaveAt.get(profile.id);
      if (prev === undefined) {
        this.lastAutoSaveAt.set(profile.id, currentMin);
      } else if (currentMin - prev >= saveMin) {
        this.lastAutoSaveAt.set(profile.id, currentMin);
        try {
          await this.manager.saveWorld(profile.id);
          this.manager.events.emit('scheduler:taskExecuted', {
            profileId: profile.id,
            task: 'auto-save',
            occurredAt: current.toISOString(),
          });
        } catch (err) {
          this.emitFailure(profile.id, 'auto-save', err, current);
        }
      }
    }

    const restartCron = sched?.restartCron?.trim();
    const willRestartThisMinute =
      state === 'online' && Boolean(restartCron) && matchesCron(restartCron!, current);

    // 2. 定時自動備份 (Cron) — 若同一分鐘同時觸發重啟且已啟用「關服前自動備份」，避免重複衝突；否則鏈接在備份完成後重啟
      const backupCron = profile.backup?.cronSchedule?.trim();
      let scheduledBackupPromise: Promise<void> | null = null;
      const skipBackupForPreStop =
        willRestartThisMinute && profile.backup?.enabled && profile.backup?.backupBeforeShutdown;
      if (!skipBackupForPreStop && profile.backup?.enabled && backupCron && matchesCron(backupCron, current)) {
        const onlyWhenOnline = sched?.backupOnlyWhenOnline !== false;
        if (!onlyWhenOnline || state === 'online') {
          if (!this.manager.backups.isBackingUp(profile.id)) {
            scheduledBackupPromise = this.manager
              .createBackup(profile.id, 'scheduled')
              .then(() => {
                this.manager.events.emit('scheduler:taskExecuted', {
                  profileId: profile.id,
                  task: 'backup',
                  occurredAt: current.toISOString(),
                });
              })
              .catch((err) => {
                this.emitFailure(profile.id, 'backup', err, current);
              });
          }
        }
      }

      // 3. 定時廣播 (Cron)
      if (state === 'online' && sched?.broadcasts?.length) {
        for (const item of sched.broadcasts) {
          if (item.cron && item.message && matchesCron(item.cron, current)) {
            try {
              await this.manager.broadcast(profile.id, item.message);
              this.manager.events.emit('scheduler:taskExecuted', {
                profileId: profile.id,
                task: 'broadcast',
                detail: item.message,
                occurredAt: current.toISOString(),
              });
            } catch (err) {
              this.emitFailure(profile.id, 'broadcast', err, current);
            }
          }
        }
      }

      // 4. 定時自動重啟 (Cron)
      if (willRestartThisMinute) {
        try {
          const countdownSec = sched?.restartCountdownSec ?? 60;
          const message = sched?.restartMessage || '排程自動重啟，請盡快下線保存進度';
          const runRestart = async () => {
            if (scheduledBackupPromise) {
              await scheduledBackupPromise;
            }
            if (this.manager.backups.isBackingUp(profile.id)) {
              await this.manager.backups.waitForBackup(profile.id);
            }
            await this.manager.restartServer(profile.id, { countdownSec, message });
            this.manager.events.emit('scheduler:taskExecuted', {
              profileId: profile.id,
              task: 'restart',
              occurredAt: current.toISOString(),
            });
          };
          void runRestart().catch((err) => {
            this.emitFailure(profile.id, 'restart', err, current);
          });
        } catch (err) {
          this.emitFailure(profile.id, 'restart', err, current);
        }
      }
  }

  private emitFailure(
    profileId: string,
    task: 'auto-save' | 'backup' | 'restart' | 'broadcast',
    err: unknown,
    at: Date
  ): void {
    const error = err instanceof Error ? err.message : String(err);
    this.manager.events.emit('scheduler:taskFailed', {
      profileId,
      task,
      error,
      occurredAt: at.toISOString(),
    });
  }
}
