import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TelemetryStore, formatPlaytime, type ServerSnapshot } from '@gsm/core';
import { buildStatsEmbed } from '@gsm/discord-bot';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('TelemetryStore & /stats embed', () => {
  it('records 24h metrics buckets, accumulates player playtime safely, and persists across reloads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-telemetry-'));
    tempDirs.push(dir);
    const storeFile = path.join(dir, 'telemetry.json');

    const store = new TelemetryStore(storeFile);
    const t0 = new Date('2026-12-13T10:00:00.000Z').getTime();

    const makeSnap = (ts: number, players: string[], cpu = 25, latencyMs = 15): ServerSnapshot => ({
      profileId: 'cobblemon',
      name: 'Cobblemon 6.0.2',
      adapter: 'minecraft',
      state: 'online',
      managedByApp: true,
      players: players.map((name) => ({ name })),
      playerCount: players.length,
      latencyMs,
      metrics: { cpuPercent: cpu, memoryMB: 4096, uptimeSec: 100 },
      checkedAt: new Date(ts).toISOString(),
    });

    store.recordSnapshot(makeSnap(t0, ['Red', 'Blue'], 20, 12), t0);
    store.recordSnapshot(makeSnap(t0 + 60_000, ['Red', 'Blue'], 35, 18), t0 + 60_000);
    // Clamped gap (1000s > MAX_DELTA_SEC 300s) for Red only; Blue left before this tick
    store.recordSnapshot(makeSnap(t0 + 1_060_000, ['Red'], 40, 22), t0 + 1_060_000);
    store.flush();

    const history1h = store.getMetricsHistory('cobblemon', 1, t0 + 1_060_000);
    expect(history1h).toHaveLength(3);
    expect(history1h[2]!.cpuPercent).toBe(40);

    // Points older than 1h are filtered out of 1h window
    const future2h = t0 + 2 * 3_600_000;
    expect(store.getMetricsHistory('cobblemon', 1, future2h)).toHaveLength(0);
    expect(store.getMetricsHistory('cobblemon', 24, future2h)).toHaveLength(3);

    const reloaded = new TelemetryStore(storeFile);
    const stats = reloaded.getPlayerStats('cobblemon');
    expect(stats).toHaveLength(2);
    const red = stats.find((p) => p.name === 'Red')!;
    const blue = stats.find((p) => p.name === 'Blue')!;
    expect(red.totalPlaySeconds).toBe(360); // 60s + 300s clamped
    expect(red.sessions).toBe(1);
    expect(blue.totalPlaySeconds).toBe(60);
    expect(formatPlaytime(red.totalPlaySeconds)).toBe('6m');

    const leaderboardEmbed = buildStatsEmbed('Cobblemon 6.0.2', stats).toJSON();
    expect(leaderboardEmbed.title).toContain('玩家排行統計');
    expect(leaderboardEmbed.description).toContain('Red');

    const singlePlayerEmbed = buildStatsEmbed('Cobblemon 6.0.2', stats, 'red').toJSON();
    expect(singlePlayerEmbed.title).toContain('Red 的遊玩統計');
    expect(singlePlayerEmbed.fields?.some((f) => f.value.includes('6m'))).toBe(true);
  });

  it('ignores prototype-pollution keys on load and marks store dirty on player updates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-telemetry-proto-'));
    tempDirs.push(dir);
    const storeFile = path.join(dir, 'telemetry.json');
    fs.writeFileSync(
      storeFile,
      '{"version":1,"metrics":{},"players":{"__proto__":{"polluted":true},"srv-1":{"constructor":{"name":"bad","totalPlaySeconds":99,"sessions":1,"firstSeen":"2026-01-01T00:00:00.000Z","lastSeen":"2026-01-01T00:00:00.000Z","hourlyActivity":[]},"alice":{"name":"Alice","totalPlaySeconds":10,"sessions":1,"firstSeen":"2026-01-01T00:00:00.000Z","lastSeen":"2026-01-01T00:00:00.000Z","hourlyActivity":[]}}}}',
      'utf-8'
    );

    const store = new TelemetryStore(storeFile);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const initialStats = store.getPlayerStats('srv-1');
    expect(initialStats.map((s) => s.name)).toEqual(['Alice']);

    const ts = Date.now();
    store.recordSnapshot(
      {
        profileId: 'srv-1',
        name: 'S1',
        adapter: 'generic',
        state: 'online',
        managedByApp: true,
        players: [{ name: 'Bob' }],
        playerCount: 1,
        checkedAt: new Date(ts).toISOString(),
      },
      ts
    );
    store.flush();
    const reloaded = new TelemetryStore(storeFile);
    expect(reloaded.getPlayerStats('srv-1').map((s) => s.name)).toEqual(expect.arrayContaining(['Alice', 'Bob']));
  });
});
