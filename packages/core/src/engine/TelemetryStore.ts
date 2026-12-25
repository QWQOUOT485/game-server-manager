import fs from 'node:fs';
import path from 'node:path';
import type { ServerLifecycleState, ServerSnapshot } from '../types/server.js';

export interface MetricsPoint {
  ts: number; // epoch ms
  state: ServerLifecycleState;
  cpuPercent?: number;
  memoryMB?: number;
  latencyMs?: number;
  playerCount: number;
}

export interface PlayerPlaytimeRecord {
  name: string;
  totalPlaySeconds: number;
  sessions: number;
  firstSeen: string;
  lastSeen: string;
  hourlyActivity: number[]; // length 24, accumulated seconds by hour of day (0-23)
}

export interface PlayerPlaytimeStats extends PlayerPlaytimeRecord {
  peakHour: number;
  isOnline: boolean;
}

interface PersistedTelemetryData {
  version: 1;
  metrics: Record<string, MetricsPoint[]>;
  players: Record<string, Record<string, PlayerPlaytimeRecord>>;
}

const RETENTION_MS = 24 * 60 * 60 * 1000;
const BUCKET_MS = 60 * 1000;
const MAX_DELTA_SEC = 300;
const SAVE_DEBOUNCE_MS = 15_000;

export function formatPlaytime(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  if (sec < 60) return `${sec}s`;
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export class TelemetryStore {
  private data: PersistedTelemetryData = { version: 1, metrics: {}, players: {} };
  private readonly activePlayers = new Map<string, Map<string, number>>();
  private readonly liveNames = new Map<string, Set<string>>();
  private dirty = false;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly filePath?: string) {
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as Partial<PersistedTelemetryData>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const sanitizedMetrics: Record<string, MetricsPoint[]> = Object.create(null);
        if (parsed.metrics && typeof parsed.metrics === 'object' && !Array.isArray(parsed.metrics)) {
          for (const [pid, pts] of Object.entries(parsed.metrics)) {
            if (pid === '__proto__' || pid === 'constructor' || pid === 'prototype') continue;
            if (Array.isArray(pts)) sanitizedMetrics[pid] = pts;
          }
        }
        const sanitizedPlayers: Record<string, Record<string, PlayerPlaytimeRecord>> = Object.create(null);
        if (parsed.players && typeof parsed.players === 'object' && !Array.isArray(parsed.players)) {
          for (const [pid, pmap] of Object.entries(parsed.players)) {
            if (pid === '__proto__' || pid === 'constructor' || pid === 'prototype') continue;
            if (!pmap || typeof pmap !== 'object' || Array.isArray(pmap)) continue;
            const cleanMap: Record<string, PlayerPlaytimeRecord> = Object.create(null);
            for (const [k, rec] of Object.entries(pmap)) {
              if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
              if (rec && typeof rec === 'object') cleanMap[k] = rec;
            }
            sanitizedPlayers[pid] = cleanMap;
          }
        }
        this.data = {
          version: 1,
          metrics: sanitizedMetrics,
          players: sanitizedPlayers,
        };
      }
    } catch {
      this.data = { version: 1, metrics: Object.create(null), players: Object.create(null) };
    }
  }

  private scheduleSave(): void {
    if (!this.filePath || !this.dirty) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.filePath || !this.dirty) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.data), 'utf-8');
      fs.renameSync(tmpPath, this.filePath);
      this.dirty = false;
    } catch (err) {
      console.error('[TelemetryStore] Failed to persist telemetry:', err);
    }
  }

  recordSnapshot(snap: ServerSnapshot, nowMs = Date.now()): void {
    const profileId = snap.profileId;
    if (!profileId) return;

    const cutoff = nowMs - RETENTION_MS;
    if (!Object.hasOwn(this.data.metrics, profileId)) {
      this.data.metrics[profileId] = [];
    }
    const list = this.data.metrics[profileId]!;
    const point: MetricsPoint = {
      ts: nowMs,
      state: snap.state,
      cpuPercent: snap.metrics?.cpuPercent,
      memoryMB: snap.metrics?.memoryMB,
      latencyMs: snap.latencyMs,
      playerCount: snap.playerCount || 0,
    };

    const last = list[list.length - 1];
    let changed = false;
    if (last && Math.floor(last.ts / BUCKET_MS) === Math.floor(nowMs / BUCKET_MS)) {
      const merged: MetricsPoint = {
        ts: nowMs,
        state: point.state,
        cpuPercent: point.cpuPercent ?? last.cpuPercent,
        memoryMB: point.memoryMB ?? last.memoryMB,
        latencyMs: point.latencyMs ?? last.latencyMs,
        playerCount: point.playerCount,
      };
      changed =
        last.state !== merged.state ||
        last.cpuPercent !== merged.cpuPercent ||
        last.memoryMB !== merged.memoryMB ||
        last.latencyMs !== merged.latencyMs ||
        last.playerCount !== merged.playerCount;
      list[list.length - 1] = merged;
    } else {
      list.push(point);
      changed = true;
    }

    while (list.length > 0 && list[0]!.ts < cutoff) {
      list.shift();
      changed = true;
    }
    if (changed) {
      this.dirty = true;
    }

    const isLive = snap.state === 'online' || snap.state === 'closing';
    if (!Object.hasOwn(this.data.players, profileId)) {
      this.data.players[profileId] = Object.create(null) as Record<string, PlayerPlaytimeRecord>;
    }
    const profilePlayers = this.data.players[profileId]!;
    let activeMap = this.activePlayers.get(profileId);
    if (!activeMap) {
      activeMap = new Map();
      this.activePlayers.set(profileId, activeMap);
    }

    const currentOnlineKeys = new Set<string>();
    const isoNow = new Date(nowMs).toISOString();
    const hour = new Date(nowMs).getHours();
    let playerChanged = false;

    if (isLive) {
      for (const player of snap.players) {
        const displayName = String(player.name || '').trim();
        if (!displayName) continue;
        const key = displayName.toLowerCase();
        currentOnlineKeys.add(key);

        let rec = Object.hasOwn(profilePlayers, key) ? profilePlayers[key] : undefined;
        if (!rec) {
          rec = {
            name: displayName,
            totalPlaySeconds: 0,
            sessions: 0,
            firstSeen: isoNow,
            lastSeen: isoNow,
            hourlyActivity: new Array<number>(24).fill(0),
          };
          profilePlayers[key] = rec;
          playerChanged = true;
        } else {
          if (rec.name !== displayName) {
            rec.name = displayName;
            playerChanged = true;
          }
          if (!Array.isArray(rec.hourlyActivity) || rec.hourlyActivity.length !== 24) {
            rec.hourlyActivity = new Array<number>(24).fill(0);
            playerChanged = true;
          }
        }

        const prevSeenMs = activeMap.get(key);
        if (prevSeenMs === undefined) {
          rec.sessions += 1;
          activeMap.set(key, nowMs);
          playerChanged = true;
        } else {
          const deltaSec = Math.min(MAX_DELTA_SEC, Math.max(0, (nowMs - prevSeenMs) / 1000));
          if (deltaSec > 0) {
            rec.totalPlaySeconds += deltaSec;
            rec.hourlyActivity[hour] = (rec.hourlyActivity[hour] ?? 0) + deltaSec;
            playerChanged = true;
          }
          activeMap.set(key, nowMs);
        }
        if (rec.lastSeen !== isoNow) {
          rec.lastSeen = isoNow;
          playerChanged = true;
        }
      }
    }

    if (playerChanged) {
      this.dirty = true;
    }

    const skipEviction =
      isLive &&
      (Boolean(snap.probeError) ||
        snap.playerCountKnown === false ||
        snap.playerCount > snap.players.length);
    const EVICT_GRACE_MS = 90_000;
    for (const [prevKey, lastSeenMs] of Array.from(activeMap.entries())) {
      if (!currentOnlineKeys.has(prevKey)) {
        if (!isLive || (!skipEviction && nowMs - lastSeenMs >= EVICT_GRACE_MS)) {
          activeMap.delete(prevKey);
        }
      }
    }
    if (skipEviction) {
      this.liveNames.set(profileId, new Set(activeMap.keys()));
    } else {
      this.liveNames.set(profileId, currentOnlineKeys);
    }
    this.scheduleSave();
  }

  getMetricsHistory(profileId: string, rangeHours: 1 | 24 = 1, nowMs = Date.now()): MetricsPoint[] {
    const list = Object.hasOwn(this.data.metrics, profileId) ? this.data.metrics[profileId]! : [];
    const since = nowMs - rangeHours * 60 * 60 * 1000;
    return list.filter((p) => p.ts >= since);
  }

  getPlayerStats(profileId: string, limit = 50): PlayerPlaytimeStats[] {
    const profilePlayers = Object.hasOwn(this.data.players, profileId)
      ? this.data.players[profileId]!
      : {};
    const onlineKeys = this.liveNames.get(profileId) ?? new Set<string>();

    return Object.entries(profilePlayers)
      .map(([key, rec]) => {
        const hours = Array.isArray(rec.hourlyActivity) && rec.hourlyActivity.length === 24
          ? rec.hourlyActivity
          : new Array<number>(24).fill(0);
        let peakHour = 0;
        let peakVal = -1;
        for (let h = 0; h < 24; h += 1) {
          if ((hours[h] ?? 0) > peakVal) {
            peakVal = hours[h] ?? 0;
            peakHour = h;
          }
        }
        return {
          ...rec,
          totalPlaySeconds: Math.round(rec.totalPlaySeconds),
          hourlyActivity: hours.map((v) => Math.round(v)),
          peakHour,
          isOnline: onlineKeys.has(key),
        };
      })
      .sort((a, b) => {
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return b.totalPlaySeconds - a.totalPlaySeconds;
      })
      .slice(0, limit);
  }
}
