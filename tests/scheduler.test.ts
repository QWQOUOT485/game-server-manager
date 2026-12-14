import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadGlobalConfig,
  matchesCron,
  Scheduler,
  ServerManager,
  validateCronExpression,
  validateProfile,
  type GameAdapter,
} from '@gsm/core';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Cron expression matching', () => {
  it('validates and matches 5-field cron expressions accurately', () => {
    expect(validateCronExpression('0 4 * * *')).toBe(true);
    expect(validateCronExpression('*/15 8-18 * * 1-5')).toBe(true);
    expect(validateCronExpression('61 * * * *')).toBe(false);
    expect(validateCronExpression('* * *')).toBe(false);
    expect(validateCronExpression('0 0 * * 7/2')).toBe(false);

    const mondayMorning = new Date(2026, 11, 14, 4, 0, 0); // 2026-12-14 04:00 (Monday)
    const sundayMorning = new Date(2026, 11, 13, 4, 0, 0); // 2026-12-13 04:00 (Sunday)
    expect(matchesCron('0 4 * * *', mondayMorning)).toBe(true);
    expect(matchesCron('0 4 * * 1', mondayMorning)).toBe(true);
    expect(matchesCron('0 4 * * 2', mondayMorning)).toBe(false);
    expect(matchesCron('*/30 4 * * *', mondayMorning)).toBe(true);
    expect(matchesCron('0 4 * * */2', sundayMorning)).toBe(true);
    expect(matchesCron('0 4 * * */2', mondayMorning)).toBe(false);
  });
});

describe('Scheduler', () => {
  it('runs auto-save, scheduled backup (online only), and scheduled broadcast with minute deduplication', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-sched-'));
    tempDirs.push(rootDir);
    const worldDir = path.join(rootDir, 'world');
    const backupDir = path.join(rootDir, 'backups');
    fs.mkdirSync(worldDir, { recursive: true });
    fs.writeFileSync(path.join(worldDir, 'level.dat'), 'data');

    const commands: string[] = [];
    const manager = new ServerManager(loadGlobalConfig(rootDir));

    let reachable = true;
    const mockAdapter: GameAdapter = {
      kind: 'generic',
      buildLaunchSpec: () => ({ command: process.execPath, args: ['-v'], cwd: rootDir }),
      parseConsoleLine: () => ({ type: 'none' }),
      probeStatus: async () => ({ reachable }),
      sendCommand: async (_p, _ch, cmd) => {
        commands.push(cmd);
      },
      broadcast: async (_p, _ch, msg) => {
        commands.push(`say:${msg}`);
      },
      saveWorld: async () => {
        commands.push('save');
      },
      gracefulShutdown: async () => {
        commands.push('stop');
      },
    };
    manager.registerAdapter(mockAdapter);

    manager.upsertProfile(
      validateProfile({
        id: 'sched-srv',
        name: 'Scheduled Server',
        adapter: 'generic',
        launch: { workingDir: rootDir, executable: process.execPath, args: [] },
        backup: {
          enabled: true,
          sourceDirs: ['world'],
          outputDir: backupDir,
          maxKeep: 5,
          cronSchedule: '30 4 * * *',
        },
        schedules: {
          autoSaveIntervalMin: 15,
          backupOnlyWhenOnline: true,
          broadcasts: [{ cron: '30 4 * * *', message: '即將備份' }],
        },
      })
    );

    // Poll once so state transitions to online
    await manager.pollAllServers();
    expect(manager.getSnapshot('sched-srv')?.state).toBe('online');

    const scheduler = new Scheduler(manager);

    // First tick at 04:15 initializes autoSave baseline without firing
    await scheduler.tick(new Date(2026, 11, 14, 4, 15, 10));
    expect(commands).toEqual([]);

    // Same minute deduplication -> should not fire
    await scheduler.tick(new Date(2026, 11, 14, 4, 15, 45));
    expect(commands).toEqual([]);

    // Tick at 04:30 -> fires auto-save (15m elapsed), backup (async), and broadcast
    await scheduler.tick(new Date(2026, 11, 14, 4, 30, 5));
    expect(commands).toContain('save');
    expect(commands).toContain('say:即將備份');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && manager.listBackups('sched-srv').length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(manager.listBackups('sched-srv')).toHaveLength(1);

    // When offline and backupOnlyWhenOnline=true, backup cron should skip
    reachable = false;
    await manager.pollAllServers();
    expect(manager.getSnapshot('sched-srv')?.state).toBe('offline');
    await scheduler.tick(new Date(2026, 11, 15, 4, 30, 5));
    expect(manager.listBackups('sched-srv')).toHaveLength(1);
  });
});
