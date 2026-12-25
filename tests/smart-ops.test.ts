import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadGlobalConfig,
  ServerManager,
  SmartOpsGuard,
  validateProfile,
  type ServerAlertEvent,
  type ServerSnapshot,
} from '@gsm/core';
import { buildAlertEmbed } from '@gsm/discord-bot';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SmartOpsGuard & Discord alerts', () => {
  it('auto-restarts on crash up to maxCrashRestarts within window and then emits crash-limit alert', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-ops-crash-'));
    tempDirs.push(dir);
    const manager = new ServerManager(loadGlobalConfig(dir));

    manager.upsertProfile(
      validateProfile({
        id: 'cobble',
        name: 'Cobblemon',
        adapter: 'minecraft',
        launch: { workingDir: dir, executable: 'java', args: [] },
        smartOps: {
          autoRestartOnCrash: true,
          maxCrashRestarts: 2,
          crashWindowMin: 10,
          idleShutdownMin: 0,
          allowDiscordWakeStart: true,
          alertMemoryThresholdMB: 0,
          alertLatencyThresholdMs: 0,
          alertDiskMinFreeGB: 0,
        },
      })
    );

    const startSpy = vi.spyOn(manager, 'startServer').mockResolvedValue(manager.getSnapshot('cobble')!);
    const alerts: ServerAlertEvent[] = [];
    manager.events.on('server:alert', (a) => alerts.push(a));

    let fakeNow = 1_000_000;
    const guard = new SmartOpsGuard(manager, {
      nowFn: () => fakeNow,
      restartDelaysMs: [10, 10],
    });
    guard.start();

    try {
      manager.events.emit('server:crashed', {
        profileId: 'cobble',
        exitCode: 1,
        signal: null,
        occurredAt: new Date(fakeNow).toISOString(),
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(alerts[0]?.kind).toBe('crash-restart');

      fakeNow += 5000;
      manager.events.emit('server:crashed', {
        profileId: 'cobble',
        exitCode: 1,
        signal: null,
        occurredAt: new Date(fakeNow).toISOString(),
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(startSpy).toHaveBeenCalledTimes(2);

      // 3rd crash within window exceeds maxCrashRestarts=2
      fakeNow += 5000;
      manager.events.emit('server:crashed', {
        profileId: 'cobble',
        exitCode: 1,
        signal: null,
        occurredAt: new Date(fakeNow).toISOString(),
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(alerts.at(-1)?.kind).toBe('crash-limit');
      expect(alerts.at(-1)?.severity).toBe('error');

      const embedJson = buildAlertEmbed(alerts.at(-1)!).toJSON();
      expect(embedJson.title).toContain('Cobblemon');
      expect(embedJson.description).toContain('上限');
    } finally {
      guard.stop();
    }
  });

  it('triggers idle shutdown, memory, latency, and disk alerts with cooldown', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-ops-idle-'));
    tempDirs.push(dir);
    const manager = new ServerManager(loadGlobalConfig(dir));

    manager.upsertProfile(
      validateProfile({
        id: 'cobble',
        name: 'Cobblemon',
        adapter: 'minecraft',
        launch: { workingDir: dir, executable: 'java', args: [] },
        smartOps: {
          autoRestartOnCrash: false,
          maxCrashRestarts: 3,
          crashWindowMin: 10,
          idleShutdownMin: 5,
          allowDiscordWakeStart: false,
          alertMemoryThresholdMB: 8000,
          alertLatencyThresholdMs: 200,
          alertDiskMinFreeGB: 10,
        },
      })
    );

    const stopSpy = vi.spyOn(manager, 'stopServer').mockResolvedValue();
    const alerts: ServerAlertEvent[] = [];
    manager.events.on('server:alert', (a) => alerts.push(a));

    let fakeNow = 2_000_000;
    const guard = new SmartOpsGuard(manager, {
      nowFn: () => fakeNow,
      diskFreeGbFn: () => 5.2,
      alertCooldownMs: 600_000,
    });
    guard.start();

    const emitSnap = (players: number, memoryMB = 2000, latencyMs = 20) => {
      const snap: ServerSnapshot = {
        profileId: 'cobble',
        name: 'Cobblemon',
        adapter: 'minecraft',
        state: 'online',
        managedByApp: true,
        players: players > 0 ? [{ name: 'Red' }] : [],
        playerCount: players,
        latencyMs,
        metrics: { cpuPercent: 10, memoryMB, uptimeSec: 60 },
        checkedAt: new Date(fakeNow).toISOString(),
      };
      manager.events.emit('server:snapshotUpdated', snap);
    };

    try {
      emitSnap(0, 8500, 250);
      expect(alerts.map((a) => a.kind)).toEqual(['memory', 'latency', 'disk']);
      expect(stopSpy).not.toHaveBeenCalled();

      // Cooldown prevents duplicate alerts 60s later, idle timer still running
      fakeNow += 60_000;
      emitSnap(0, 8600, 300);
      expect(alerts).toHaveLength(3);

      // Player joins -> resets idle timer
      fakeNow += 120_000;
      emitSnap(1);
      // Player leaves -> restarts 5-minute idle timer
      fakeNow += 10_000;
      emitSnap(0);
      fakeNow += 3 * 60_000;
      emitSnap(0);
      expect(stopSpy).not.toHaveBeenCalled();

      // probeError during idle window pauses accumulation (does NOT reset or count outage time)
      fakeNow += 60_000;
      manager.events.emit('server:snapshotUpdated', {
        profileId: 'cobble',
        name: 'Cobblemon',
        adapter: 'minecraft',
        state: 'online',
        managedByApp: true,
        players: [],
        playerCount: 0,
        probeError: 'temporary timeout',
        checkedAt: new Date(fakeNow).toISOString(),
      });
      expect(stopSpy).not.toHaveBeenCalled();

      // Resumes after outage: still only 3 min of healthy idle accumulated
      fakeNow += 65_000;
      emitSnap(0);
      expect(stopSpy).not.toHaveBeenCalled();

      // 2+ more healthy idle minutes -> total >= 5 min triggers shutdown
      fakeNow += 125_000;
      emitSnap(0);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(alerts.some((a) => a.kind === 'idle-shutdown')).toBe(true);
    } finally {
      guard.stop();
    }
  });

  it('BUG-19: emits memory alert even when probeError occurs with idleShutdownMin > 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-ops-probe-mem-'));
    tempDirs.push(dir);
    const manager = new ServerManager(loadGlobalConfig(dir));
    manager.upsertProfile(
      validateProfile({
        id: 'cobble-mem',
        name: 'Cobblemon Mem',
        adapter: 'minecraft',
        launch: { workingDir: dir, executable: 'java', args: [] },
        smartOps: {
          autoRestartOnCrash: false,
          maxCrashRestarts: 3,
          crashWindowMin: 10,
          idleShutdownMin: 5,
          allowDiscordWakeStart: false,
          alertMemoryThresholdMB: 8000,
          alertLatencyThresholdMs: 0,
          alertDiskMinFreeGB: 0,
        },
      })
    );

    const alerts: ServerAlertEvent[] = [];
    manager.events.on('server:alert', (a) => alerts.push(a));
    const guard = new SmartOpsGuard(manager, { nowFn: () => 2_000_000 });
    guard.start();

    try {
      manager.events.emit('server:snapshotUpdated', {
        profileId: 'cobble-mem',
        name: 'Cobblemon Mem',
        adapter: 'minecraft',
        state: 'online',
        managedByApp: true,
        players: [],
        playerCount: 0,
        metrics: { memoryMB: 9000 },
        probeError: 'temporary timeout',
        checkedAt: new Date(2_000_000).toISOString(),
      });
      expect(alerts.some((a) => a.kind === 'memory')).toBe(true);
    } finally {
      guard.stop();
    }
  });
});
