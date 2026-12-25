import fs from 'node:fs';
import path from 'node:path';
import type { ServerAlertEvent, ServerCrashedEvent } from '../events/EventBus.js';
import type { ServerProfile, ServerSnapshot } from '../types/server.js';
import type { ServerManager } from './ServerManager.js';

export interface SmartOpsGuardOptions {
  nowFn?: () => number;
  diskFreeGbFn?: (targetDir: string) => number | null;
  alertCooldownMs?: number;
  restartDelaysMs?: number[];
}

const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
const DEFAULT_RESTART_DELAYS_MS = [5_000, 15_000, 30_000];
const DISK_CHECK_INTERVAL_MS = 60_000;

function findNearestExistingDir(targetDir: string): string | null {
  let curr = path.resolve(targetDir);
  for (let i = 0; i < 8; i += 1) {
    if (fs.existsSync(curr)) return curr;
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return null;
}

async function defaultDiskFreeGbAsync(targetDir: string): Promise<number | null> {
  try {
    if (!targetDir) return null;
    const check = findNearestExistingDir(targetDir);
    if (!check) return null;
    const stat = await fs.promises.statfs(check);
    return (stat.bavail * stat.bsize) / (1024 * 1024 * 1024);
  } catch {
    return null;
  }
}

export class SmartOpsGuard {
  private readonly nowFn: () => number;
  private readonly diskFreeGbFn?: (targetDir: string) => number | null;
  private readonly alertCooldownMs: number;
  private readonly restartDelaysMs: number[];

  private readonly crashTimestamps = new Map<string, number[]>();
  private readonly idleAccumulatedMs = new Map<string, number>();
  private readonly idleLastTickAt = new Map<string, number>();
  private readonly idleTriggered = new Set<string>();
  private readonly alertCooldowns = new Map<string, number>();
  private readonly lastDiskCheckAt = new Map<string, number>();
  private readonly pendingRestarts = new Map<string, NodeJS.Timeout>();
  private unsubscribers: Array<() => void> = [];
  private started = false;

  constructor(
    private readonly manager: ServerManager,
    options: SmartOpsGuardOptions = {}
  ) {
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.diskFreeGbFn = options.diskFreeGbFn;
    this.alertCooldownMs = options.alertCooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.restartDelaysMs = options.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    const unsubCrash = this.manager.events.on('server:crashed', (evt) => {
      this.handleCrash(evt);
    });
    const unsubSnap = this.manager.events.on('server:snapshotUpdated', (snap) => {
      this.handleSnapshot(snap);
    });
    this.unsubscribers = [unsubCrash, unsubSnap];
  }

  stop(): void {
    this.started = false;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];
    for (const timer of this.pendingRestarts.values()) {
      clearTimeout(timer);
    }
    this.pendingRestarts.clear();
    this.idleTriggered.clear();
    this.idleAccumulatedMs.clear();
    this.idleLastTickAt.clear();
    this.crashTimestamps.clear();
    this.alertCooldowns.clear();
    this.lastDiskCheckAt.clear();
  }

  private emitAlert(
    profile: ServerProfile,
    kind: ServerAlertEvent['kind'],
    severity: ServerAlertEvent['severity'],
    message: string,
    respectCooldown = true
  ): void {
    const now = this.nowFn();
    const cooldownKey = `${profile.id}:${kind}`;
    if (respectCooldown) {
      const until = this.alertCooldowns.get(cooldownKey) ?? 0;
      if (now < until) return;
      this.alertCooldowns.set(cooldownKey, now + this.alertCooldownMs);
    }

    this.manager.events.emit('server:alert', {
      profileId: profile.id,
      profileName: profile.name,
      kind,
      severity,
      message,
      occurredAt: new Date(now).toISOString(),
    });
  }

  private handleCrash(evt: ServerCrashedEvent): void {
    const profile = this.manager.getProfile(evt.profileId);
    const ops = profile?.smartOps;
    if (!profile || !ops?.autoRestartOnCrash) return;

    const now = this.nowFn();
    const windowMs = Math.max(1, ops.crashWindowMin || 10) * 60_000;
    const recent = (this.crashTimestamps.get(profile.id) ?? []).filter((ts) => now - ts <= windowMs);

    if (recent.length >= Math.max(1, ops.maxCrashRestarts || 3)) {
      this.crashTimestamps.set(profile.id, recent);
      this.emitAlert(
        profile,
        'crash-limit',
        'error',
        `在 ${ops.crashWindowMin} 分鐘內已連續崩潰 ${recent.length} 次，已達到自動重啟上限，停止重試。`,
        false
      );
      return;
    }

    recent.push(now);
    this.crashTimestamps.set(profile.id, recent);

    const existingTimer = this.pendingRestarts.get(profile.id);
    if (existingTimer) clearTimeout(existingTimer);

    const delayMs = this.restartDelaysMs[Math.min(recent.length - 1, this.restartDelaysMs.length - 1)] ?? 5000;
    const delaySec = Math.max(1, Math.round(delayMs / 1000));
    this.emitAlert(
      profile,
      'crash-restart',
      'warn',
      `伺服器異常終止 (code: ${evt.exitCode ?? 'unknown'})，將於 ${delaySec} 秒後自動重啟（近期第 ${recent.length}/${ops.maxCrashRestarts} 次）。`,
      false
    );

    const timer = setTimeout(() => {
      this.pendingRestarts.delete(profile.id);
      if (!this.started) return;
      const freshProfile = this.manager.getProfile(profile.id);
      const freshSnap = this.manager.getSnapshot(profile.id);
      if (
        !freshProfile ||
        !freshProfile.enabled ||
        !freshProfile.smartOps?.autoRestartOnCrash ||
        freshSnap?.state !== 'offline'
      ) {
        return;
      }
      void this.manager.startServer(profile.id).catch((err) => {
        this.emitAlert(
          freshProfile,
          'crash-limit',
          'error',
          `崩潰自動重啟失敗：${err instanceof Error ? err.message : String(err)}`,
          false
        );
      });
    }, delayMs);
    timer.unref?.();
    this.pendingRestarts.set(profile.id, timer);
  }

  private handleSnapshot(snap: ServerSnapshot): void {
    const profile = this.manager.getProfile(snap.profileId);
    const ops = profile?.smartOps;
    if (!profile || !ops) return;

    // Cancel pending crash-restart if server came back online manually
    if (snap.state !== 'offline') {
      const pending = this.pendingRestarts.get(profile.id);
      if (pending) {
        clearTimeout(pending);
        this.pendingRestarts.delete(profile.id);
      }
    }

    const now = this.nowFn();

    // 1. 無人自動休眠關服（僅在健康且人數已知為 0 的區間內累計閒置時間）
    if (ops.idleShutdownMin > 0 && snap.state === 'online' && snap.managedByApp) {
      if (!snap.probeError && snap.playerCountKnown !== false) {
        if ((snap.playerCount || 0) === 0) {
          const prevTick = this.idleLastTickAt.get(profile.id);
          const prevAcc = this.idleAccumulatedMs.get(profile.id) ?? 0;
          const delta = prevTick !== undefined ? Math.max(0, now - prevTick) : 0;
          const nextAcc = prevAcc + delta;
          this.idleLastTickAt.set(profile.id, now);
          this.idleAccumulatedMs.set(profile.id, nextAcc);
          if (!this.idleTriggered.has(profile.id) && nextAcc >= ops.idleShutdownMin * 60_000) {
            this.idleTriggered.add(profile.id);
            this.emitAlert(
              profile,
              'idle-shutdown',
              'info',
              `已連續 ${ops.idleShutdownMin} 分鐘無人上線，正在執行自動存檔與休眠關服。`,
              false
            );
            void this.manager
              .stopServer(profile.id, {
                countdownSec: 30,
                message: '連續無人上線，伺服器即將自動休眠關服',
                isRestart: false,
              })
              .catch(() => {
                this.idleTriggered.delete(profile.id);
                this.idleAccumulatedMs.set(profile.id, 0);
                this.idleLastTickAt.set(profile.id, this.nowFn());
              });
          }
        } else {
          this.idleAccumulatedMs.delete(profile.id);
          this.idleLastTickAt.delete(profile.id);
          this.idleTriggered.delete(profile.id);
        }
      } else {
        // Pause idle accumulation during probe outage or unknown player count
        this.idleLastTickAt.delete(profile.id);
      }
    } else {
      this.idleAccumulatedMs.delete(profile.id);
      this.idleLastTickAt.delete(profile.id);
      if (snap.state === 'offline') {
        this.idleTriggered.delete(profile.id);
      }
    }

    // 2. 資源與磁碟告警
    if (
      ops.alertMemoryThresholdMB > 0 &&
      snap.metrics?.memoryMB != null &&
      snap.metrics.memoryMB >= ops.alertMemoryThresholdMB
    ) {
      this.emitAlert(
        profile,
        'memory',
        'warn',
        `記憶體使用量達 ${snap.metrics.memoryMB} MB，已超過警示門檻 (${ops.alertMemoryThresholdMB} MB)。`
      );
    }

    if (
      ops.alertLatencyThresholdMs > 0 &&
      snap.state === 'online' &&
      snap.latencyMs != null &&
      snap.latencyMs >= ops.alertLatencyThresholdMs
    ) {
      this.emitAlert(
        profile,
        'latency',
        'warn',
        `伺服器回應延遲達 ${snap.latencyMs} ms，已超過警示門檻 (${ops.alertLatencyThresholdMs} ms)。`
      );
    }

    if (ops.alertDiskMinFreeGB > 0) {
      const cooldownUntil = this.alertCooldowns.get(`${profile.id}:disk`) ?? 0;
      if (now >= cooldownUntil) {
        const checkDir =
          this.manager.backups.resolveOutputDir(profile) || profile.launch.workingDir;
        if (this.diskFreeGbFn) {
          const freeGb = this.diskFreeGbFn(checkDir);
          if (freeGb !== null && freeGb <= ops.alertDiskMinFreeGB) {
            this.emitAlert(
              profile,
              'disk',
              'error',
              `磁碟可用空間僅剩 ${freeGb.toFixed(1)} GB，低於警戒下限 (${ops.alertDiskMinFreeGB} GB)，請清理舊備份。`
            );
          }
        } else {
          const prevCheck = this.lastDiskCheckAt.get(profile.id) ?? 0;
          if (now - prevCheck >= DISK_CHECK_INTERVAL_MS) {
            this.lastDiskCheckAt.set(profile.id, now);
            void defaultDiskFreeGbAsync(checkDir).then((freeGb) => {
              if (!this.started) return;
              if (freeGb !== null && freeGb <= ops.alertDiskMinFreeGB) {
                this.emitAlert(
                  profile,
                  'disk',
                  'error',
                  `磁碟可用空間僅剩 ${freeGb.toFixed(1)} GB，低於警戒下限 (${ops.alertDiskMinFreeGB} GB)，請清理舊備份。`
                );
              }
            });
          }
        }
      }
    }
  }
}
