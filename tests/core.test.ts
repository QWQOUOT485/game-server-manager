import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BackupManager,
  loadGlobalConfig,
  loadProfiles,
  saveProfile,
  ServerManager,
  TypedEventBus,
  validateProfile,
  type GameAdapter,
  type ServerLifecycleState,
  type ServerProfile,
} from '@gsm/core';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'gsm-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

describe('ConfigLoader & TypedEventBus', () => {
  it('validates and persists profiles while skipping .example.json files', () => {
    const rootDir = makeTempDir();
    const profilesDir = path.join(rootDir, 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    fs.writeFileSync(path.join(profilesDir, 'sample.example.json'), JSON.stringify({ id: 'ignored' }));

    const profile = validateProfile({
      id: 'mc-test',
      name: 'Test MC',
      adapter: 'minecraft',
      launch: {
        workingDir: rootDir,
        executable: process.execPath,
        args: ['-v'],
      },
      network: { host: '127.0.0.1', port: 25565, protocol: 'tcp' },
    });

    saveProfile(profilesDir, profile);
    const loaded = loadProfiles(profilesDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe('mc-test');
    expect(loaded[0]!.discord).toBeUndefined();
  });

  it('emits typed events and unsubscribes cleanly', () => {
    const bus = new TypedEventBus();
    const seen: string[] = [];
    const unsub = bus.on('backup:failed', (evt) => seen.push(evt.profileId));
    bus.emit('backup:failed', { profileId: 's1', error: 'disk full', occurredAt: new Date().toISOString() });
    unsub();
    bus.emit('backup:failed', { profileId: 's2', error: 'disk full', occurredAt: new Date().toISOString() });
    expect(seen).toEqual(['s1']);
  });
});

describe('BackupManager', () => {
  it('creates zip archives, invokes hooks, and rotates backups by maxKeep', async () => {
    const rootDir = makeTempDir();
    const worldDir = path.join(rootDir, 'world');
    const outDir = path.join(rootDir, 'backups');
    fs.mkdirSync(worldDir, { recursive: true });
    fs.writeFileSync(path.join(worldDir, 'level.dat'), 'cobblemon-world-data');
    fs.writeFileSync(path.join(worldDir, 'session.lock'), 'locked');

    const profile = validateProfile({
      id: 'bak-test',
      name: 'Backup Test',
      adapter: 'minecraft',
      launch: { workingDir: rootDir, executable: process.execPath, args: [] },
      backup: {
        enabled: true,
        sourceDirs: ['world'],
        outputDir: outDir,
        maxKeep: 2,
      },
    });

    const bm = new BackupManager();
    const hooks: string[] = [];

    for (let i = 0; i < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 1100));
      await bm.createBackup(profile, {
        trigger: 'manual',
        beforeArchive: async () => {
          hooks.push('before');
        },
        afterArchive: async () => {
          hooks.push('after');
        },
      });
    }

    const list = bm.listBackups(profile);
    expect(list.length).toBeLessThanOrEqual(2);
    expect(list.every((b) => b.sizeBytes > 0)).toBe(true);
    expect(hooks).toEqual(['before', 'after', 'before', 'after', 'before', 'after']);
  });
});

describe('ServerManager 4-state lifecycle', () => {
  it('transitions offline -> starting -> online -> closing -> offline using a mock child process', async () => {
    const rootDir = makeTempDir();
    const mockScript = path.join(rootDir, 'mock-server.js');
    fs.writeFileSync(
      mockScript,
      `
      const readline = require('node:readline');
      let ready = false;
      setTimeout(() => {
        ready = true;
        console.log('Done (1.2s)! For help, type "help"');
      }, 150);
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (line.trim() === 'save-all flush') {
          console.log('Saved the game');
        }
        if (line.trim() === 'stop') {
          console.log('Stopping server');
          setTimeout(() => process.exit(0), 100);
        }
      });
      `
    );

    const config = loadGlobalConfig(rootDir);
    const manager = new ServerManager(config);

    let mockReachable = false;
    const mockAdapter: GameAdapter = {
      kind: 'generic',
      buildLaunchSpec: (p) => ({
        command: process.execPath,
        args: [mockScript],
        cwd: p.launch.workingDir,
      }),
      parseConsoleLine: (_p, line) => {
        if (line.includes('Done (')) {
          mockReachable = true;
          return { type: 'ready' };
        }
        if (line.includes('Saved the game')) return { type: 'saved' };
        return { type: 'none' };
      },
      probeStatus: async () => ({ reachable: mockReachable, playerCount: 0 }),
      sendCommand: async (_p, channel, cmd) => {
        channel.writeStdin(cmd);
      },
      broadcast: async (_p, channel, msg) => {
        channel.writeStdin(`say ${msg}`);
      },
      saveWorld: async (_p, channel) => {
        channel.writeStdin('save-all flush');
      },
      gracefulShutdown: async (_p, channel) => {
        mockReachable = false;
        channel.writeStdin('save-all flush');
        setTimeout(() => channel.writeStdin('stop'), 60);
      },
    };

    manager.registerAdapter(mockAdapter);
    const profile: ServerProfile = validateProfile({
      id: 'mock-srv',
      name: 'Mock Server',
      adapter: 'generic',
      launch: { workingDir: rootDir, executable: process.execPath, args: [mockScript] },
    });
    manager.upsertProfile(profile);

    const states: ServerLifecycleState[] = [];
    manager.events.on('server:stateChanged', (evt) => {
      states.push(evt.currentState);
    });

    await manager.startServer('mock-srv');
    await waitFor(() => manager.getSnapshot('mock-srv')?.state === 'online', 4000);
    await manager.saveWorld('mock-srv');
    await manager.stopServer('mock-srv', { countdownSec: 0, message: 'bye' });
    await waitFor(() => manager.getSnapshot('mock-srv')?.state === 'offline', 4000);

    expect(states).toEqual(['starting', 'online', 'closing', 'offline']);
  });

  it('reverts an external server from closing back to online if still reachable after grace window', async () => {
    const rootDir = makeTempDir();
    const manager = new ServerManager(loadGlobalConfig(rootDir));

    const extAdapter: GameAdapter = {
      kind: 'generic',
      buildLaunchSpec: () => ({ command: process.execPath, args: ['-v'], cwd: rootDir }),
      parseConsoleLine: () => ({ type: 'none' }),
      probeStatus: async () => ({ reachable: true, playerCount: 1 }),
      sendCommand: async () => {},
      broadcast: async () => {},
      saveWorld: async () => {},
      gracefulShutdown: async () => {},
    };
    manager.registerAdapter(extAdapter);
    manager.upsertProfile(
      validateProfile({
        id: 'ext-srv',
        name: 'External Server',
        adapter: 'generic',
        launch: { workingDir: rootDir, executable: process.execPath, args: [] },
      })
    );

    await manager.pollAllServers();
    expect(manager.getSnapshot('ext-srv')?.state).toBe('online');

    await manager.stopServer('ext-srv', { countdownSec: 0, message: 'test' });
    expect(manager.getSnapshot('ext-srv')?.state).toBe('closing');

    const realNow = Date.now;
    Date.now = () => realNow() + 20_000;
    try {
      await manager.pollAllServers();
    } finally {
      Date.now = realNow;
    }

    expect(manager.getSnapshot('ext-srv')?.state).toBe('online');
  });
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}
