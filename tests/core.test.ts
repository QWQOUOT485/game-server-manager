import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BackupManager,
  buildSafeChildEnv,
  clearAppRuntimeLogs,
  ensureNodeIdentity,
  extractCommandPlaceholders,
  generatePairingKey,
  initAppRuntimeLogger,
  isPathInside,
  listAppRuntimeLogs,
  loadEnvFile,
  loadGlobalConfig,
  loadProfiles,
  saveProfile,
  ServerManager,
  setGlobalSecretCipher,
  TypedEventBus,
  updateEnvValues,
  validateDeletableWorkingDir,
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

  it('strips sensitive GSM env vars for child processes, generates 16-char pairing key, encrypts .env secrets, and persists node identity', () => {
    const prevDiscord = process.env.DISCORD_TOKEN;
    const prevGh = process.env.GITHUB_UPDATE_TOKEN;
    const prevAgent = process.env.AGENT_PAIRING_KEY;
    const prevSecret = process.env.SECRET_MC_RCON_PASSWORD;
    process.env.DISCORD_TOKEN = 'secret-discord';
    process.env.GITHUB_UPDATE_TOKEN = 'secret-gh';
    process.env.AGENT_PAIRING_KEY = 'secret-agent';
    process.env.SECRET_MC_RCON_PASSWORD = 'secret-rcon';
    try {
      const childEnv = buildSafeChildEnv({ CUSTOM_FLAG: '1' });
      expect(childEnv.DISCORD_TOKEN).toBeUndefined();
      expect(childEnv.GITHUB_UPDATE_TOKEN).toBeUndefined();
      expect(childEnv.AGENT_PAIRING_KEY).toBeUndefined();
      expect(childEnv.SECRET_MC_RCON_PASSWORD).toBeUndefined();
      expect(childEnv.CUSTOM_FLAG).toBe('1');
    } finally {
      if (prevDiscord === undefined) delete process.env.DISCORD_TOKEN;
      else process.env.DISCORD_TOKEN = prevDiscord;
      if (prevGh === undefined) delete process.env.GITHUB_UPDATE_TOKEN;
      else process.env.GITHUB_UPDATE_TOKEN = prevGh;
      if (prevAgent === undefined) delete process.env.AGENT_PAIRING_KEY;
      else process.env.AGENT_PAIRING_KEY = prevAgent;
      if (prevSecret === undefined) delete process.env.SECRET_MC_RCON_PASSWORD;
      else process.env.SECRET_MC_RCON_PASSWORD = prevSecret;
    }

    expect(generatePairingKey()).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);

    const rootDir = makeTempDir('gsm-sec-env-');
    const id1 = ensureNodeIdentity(rootDir);
    const id2 = ensureNodeIdentity(rootDir);
    expect(id1.nodeId).toBe(id2.nodeId);
    expect(id1.fingerprint).toMatch(/^[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);

    const mockCipher = {
      encrypt: (plain: string) => `enc:dpapi:${Buffer.from(plain, 'utf-8').toString('base64')}`,
      decrypt: (stored: string) => Buffer.from(stored.slice(10), 'base64').toString('utf-8'),
    };
    setGlobalSecretCipher(mockCipher);
    try {
      updateEnvValues(rootDir, { DISCORD_TOKEN: 'tok-123' });
      const rawFile = fs.readFileSync(path.join(rootDir, '.env'), 'utf-8');
      expect(rawFile).toContain('enc:dpapi:');
      expect(rawFile).not.toContain('tok-123');
      const loaded = loadEnvFile(rootDir);
      expect(loaded.DISCORD_TOKEN).toBe('tok-123');
    } finally {
      setGlobalSecretCipher(null);
      delete process.env.DISCORD_TOKEN;
    }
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

  it('auto-creates default backup outputDir when empty and rejects outputDir inside sourceDir', async () => {
    const rootDir = makeTempDir('gsm-bak-default-');
    const worldDir = path.join(rootDir, 'world');
    const defaultRoot = path.join(rootDir, 'default-backups');
    fs.mkdirSync(worldDir, { recursive: true });
    fs.writeFileSync(path.join(worldDir, 'level.dat'), 'data');

    const profile = validateProfile({
      id: 'auto-bak',
      name: 'Auto Backup',
      adapter: 'minecraft',
      launch: { workingDir: rootDir, executable: process.execPath, args: [] },
      backup: {
        enabled: true,
        sourceDirs: ['world'],
        outputDir: '',
        maxKeep: 3,
      },
    });

    const bm = new BackupManager(defaultRoot);
    const rec = await bm.createBackup(profile, { trigger: 'manual' });
    expect(rec.sizeBytes).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(defaultRoot, 'auto-bak', rec.fileName))).toBe(true);
    expect(bm.listBackups(profile)).toHaveLength(1);

    const badProfile = validateProfile({
      id: 'bad-bak',
      name: 'Bad Backup',
      adapter: 'minecraft',
      launch: { workingDir: rootDir, executable: process.execPath, args: [] },
      backup: {
        enabled: true,
        sourceDirs: ['world'],
        outputDir: path.join(worldDir, 'nested-out'),
        maxKeep: 3,
      },
    });
    await expect(bm.createBackup(badProfile, { trigger: 'manual' })).rejects.toThrow();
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

  it('removes profile with deleteFiles: true for safe standalone directory and rejects unsafe/shared/online targets', async () => {
    const rootDir = makeTempDir('gsm-del-root-');
    const safeSrvDir = makeTempDir('gsm-del-srv-');
    const sharedDir = makeTempDir('gsm-del-shared-');
    fs.writeFileSync(path.join(safeSrvDir, 'server.jar'), 'dummy');

    const cfg = loadGlobalConfig(rootDir);
    const manager = new ServerManager(cfg);
    let onlineIds = new Set<string>(['online-srv']);
    const adapter: GameAdapter = {
      kind: 'generic',
      displayName: 'Mock',
      buildLaunchSpec: () => ({ command: process.execPath, args: [], cwd: safeSrvDir }),
      parseConsoleLine: () => ({}),
      probeStatus: async (profile) => ({
        reachable: onlineIds.has(profile.id),
        latencyMs: 5,
      }),
      saveWorld: async () => {},
      gracefulShutdown: async () => {},
    };
    manager.registerAdapter(adapter);

    manager.upsertProfile(
      validateProfile({
        id: 'safe-srv',
        name: 'Safe Server',
        adapter: 'generic',
        launch: { workingDir: safeSrvDir, executable: process.execPath, args: [] },
      })
    );
    manager.upsertProfile(
      validateProfile({
        id: 'online-srv',
        name: 'Online Server',
        adapter: 'generic',
        launch: { workingDir: rootDir, executable: process.execPath, args: [] },
      })
    );
    manager.upsertProfile(
      validateProfile({
        id: 'shared-a',
        name: 'Shared A',
        adapter: 'generic',
        launch: { workingDir: sharedDir, executable: process.execPath, args: [] },
      })
    );
    manager.upsertProfile(
      validateProfile({
        id: 'shared-b',
        name: 'Shared B',
        adapter: 'generic',
        launch: { workingDir: path.join(sharedDir, 'sub'), executable: process.execPath, args: [] },
      })
    );

    // Reject rootDir and filesystem root
    expect(() =>
      validateDeletableWorkingDir(rootDir, rootDir, manager.getProfiles(), 'safe-srv')
    ).toThrow();
    expect(() =>
      validateDeletableWorkingDir(path.parse(rootDir).root, rootDir, manager.getProfiles(), 'safe-srv')
    ).toThrow();
    // Reject shared parent directory
    expect(() =>
      validateDeletableWorkingDir(sharedDir, rootDir, manager.getProfiles(), 'shared-a')
    ).toThrow();

    // Reject online server when deleteFiles: true
    await manager.pollAllServers();
    expect(manager.getSnapshot('online-srv')?.state).toBe('online');
    expect(() => manager.removeProfile('online-srv', { deleteFiles: true })).toThrow();

    // Disabling an online external server via upsertProfile immediately resets state to offline
    const onlineProfile = manager.getProfile('online-srv')!;
    manager.upsertProfile({ ...onlineProfile, enabled: false });
    expect(manager.getSnapshot('online-srv')?.state).toBe('offline');
    onlineIds.clear();

    // Safe standalone directory + profile JSON deleted cleanly
    expect(fs.existsSync(safeSrvDir)).toBe(true);
    expect(fs.existsSync(path.join(cfg.profilesDir, 'safe-srv.json'))).toBe(true);
    const removed = manager.removeProfile('safe-srv', { deleteFiles: true });
    expect(removed).toBe(true);
    expect(fs.existsSync(safeSrvDir)).toBe(false);
    expect(fs.existsSync(path.join(cfg.profilesDir, 'safe-srv.json'))).toBe(false);
  });

  it('handles EventBus.once unsubscription, env lossless round-trips, backup afterArchive cleanup, and path guards', async () => {
    const dir = makeTempDir('gsm-fixes-');
    const bus = new TypedEventBus();
    let onceCount = 0;
    bus.once('server:log', () => {
      onceCount += 1;
    });
    const logPayload = { profileId: 'p1', stream: 'stdout' as const, line: 'x', timestamp: '2026-01-01T00:00:00Z' };
    bus.emit('server:log', logPayload);
    bus.emit('server:log', logPayload);
    expect(onceCount).toBe(1);

    expect(extractCommandPlaceholders('tellraw @a {"text":"{msg}"}')).toEqual(['msg']);
    expect(isPathInside('', dir)).toBe(false);

    // Lossless .env round-trip with backslashes, spaces, and quotes
    updateEnvValues(dir, {
      TEST_PATH: 'D:\\Game Server\\"Cobblemon" #1',
      AGENT_PAIRING_KEY: 'enc:dpapi:BROKEN_CIPHERTEXT',
    });
    setGlobalSecretCipher({
      encrypt: (v) => v,
      decrypt: () => {
        throw new Error('DPAPI failure');
      },
    });
    try {
      const env = loadEnvFile(dir);
      expect(env.TEST_PATH).toBe('D:\\Game Server\\"Cobblemon" #1');
      expect(env.AGENT_PAIRING_KEY).toBe('');
      expect(process.env.AGENT_PAIRING_KEY).toBe('');
    } finally {
      setGlobalSecretCipher(null);
    }

    // BackupManager invokes afterArchive even when beforeArchive rejects
    const srvDir = path.join(dir, 'srv');
    const worldDir = path.join(srvDir, 'world');
    const outDir = path.join(dir, 'backups');
    fs.mkdirSync(worldDir, { recursive: true });
    fs.writeFileSync(path.join(worldDir, 'level.dat'), 'dat');
    const prof = validateProfile({
      id: 'bak-hook',
      name: 'Backup Hook',
      adapter: 'generic',
      launch: { workingDir: srvDir, executable: process.execPath, args: [] },
      backup: { enabled: true, sourceDirs: ['world'], outputDir: outDir, maxKeep: 3 },
    });
    const bm = new BackupManager();
    let afterCalled = false;
    await expect(
      bm.createBackup(prof, {
        beforeArchive: async () => {
          throw new Error('save-all flush failed');
        },
        afterArchive: async () => {
          afterCalled = true;
        },
      })
    ).rejects.toThrow('save-all flush failed');
    expect(afterCalled).toBe(true);

    // BackupManager falls back to defaultBackupRoot/<profileId> when configured drive does not exist (win32)
    if (process.platform === 'win32') {
      const missingDrive = 'ZYXWVUTSRQPONMLKJIHG'
        .split('')
        .find((l) => !fs.existsSync(`${l}:\\`));
      if (missingDrive) {
        const defaultRoot = path.join(dir, 'default-backups');
        const fallbackBm = new BackupManager(defaultRoot);
        const crossPcProf = validateProfile({
          ...prof,
          backup: {
            enabled: true,
            sourceDirs: ['world'],
            outputDir: `${missingDrive}:\\NonExistent\\backups\\bak-hook`,
            maxKeep: 3,
          },
        });
        const rec = await fallbackBm.createBackup(crossPcProf, { trigger: 'manual' });
        expect(rec.filePath.startsWith(path.join(defaultRoot, 'bak-hook'))).toBe(true);
        expect(fs.existsSync(rec.filePath)).toBe(true);
      }
    }

    // ServerManager.createBackup rejects while starting and emits backingUp: true -> false
    const smDir = makeTempDir('gsm-bak-guard-');
    const smWorld = path.join(smDir, 'world');
    fs.mkdirSync(smWorld, { recursive: true });
    fs.writeFileSync(path.join(smWorld, 'level.dat'), 'world-bytes');
    const hangScript = path.join(smDir, 'hang.cjs');
    fs.writeFileSync(hangScript, 'setTimeout(() => {}, 10000);');

    const sm = new ServerManager(loadGlobalConfig(smDir));
    const backingStates: Array<boolean | undefined> = [];
    sm.events.on('server:snapshotUpdated', (s) => {
      if (s.profileId === 'bak-state' && s.backingUp !== undefined) {
        backingStates.push(s.backingUp);
      }
    });
    sm.registerAdapter({
      kind: 'generic',
      buildLaunchSpec: (p) => ({ command: process.execPath, args: [hangScript], cwd: p.launch.workingDir }),
      parseConsoleLine: () => ({ type: 'none' }),
      probeStatus: async () => ({ reachable: false }),
      saveWorld: async () => {},
      gracefulShutdown: async () => {},
    });
    sm.upsertProfile(
      validateProfile({
        id: 'bak-state',
        name: 'Backup State Guard',
        adapter: 'generic',
        launch: { workingDir: smDir, executable: process.execPath, args: [hangScript] },
        backup: { enabled: true, sourceDirs: ['world'], outputDir: '', maxKeep: 3 },
      })
    );

    const recOk = await sm.createBackup('bak-state', 'manual');
    expect(fs.existsSync(recOk.filePath)).toBe(true);
    expect(backingStates).toEqual(expect.arrayContaining([true, false]));

    await sm.startServer('bak-state');
    try {
      expect(sm.getSnapshot('bak-state')?.state).toBe('starting');
      await expect(sm.createBackup('bak-state', 'manual')).rejects.toThrow('啟動中');
    } finally {
      await sm.stopServer('bak-state', { countdownSec: 0, message: 'cleanup' });
    }

    // AppRuntimeLogger creates rotating session logs, redacts secrets, lists, and clears safely
    const appLogDir = path.join(dir, 'app-logs');
    const crashDir = path.join(dir, 'crash-logs');
    fs.mkdirSync(appLogDir, { recursive: true });
    fs.mkdirSync(crashDir, { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      const oldPath = path.join(appLogDir, `gsm-master_2026-12-0${i}_00-00-00.log`);
      fs.writeFileSync(oldPath, `old-${i}\n`, 'utf-8');
      const oldTime = new Date(Date.now() - (10 - i) * 60_000);
      fs.utimesSync(oldPath, oldTime, oldTime);
    }
    const logger = initAppRuntimeLogger({
      logDir: appLogDir,
      prefix: 'gsm-master',
      appVersion: '0.6.4',
      maxFiles: 5,
      interceptConsole: false,
    });
    try {
      logger.write(
        'INFO',
        'Authorization: Bearer SECRET-TOKEN-XYZ Authorization: Basic dXNlcjpwYXNz {"password":"my-quoted-secret"} DISCORD_TOKEN=abc123 enc:dpapi:AABBCC=='
      );
      const content = fs.readFileSync(logger.getCurrentLogPath(), 'utf-8');
      expect(content).not.toContain('SECRET-TOKEN-XYZ');
      expect(content).not.toContain('dXNlcjpwYXNz');
      expect(content).not.toContain('my-quoted-secret');
      expect(content).not.toContain('abc123');
      expect(content).not.toContain('AABBCC==');
      expect(content).toContain('[REDACTED]');
      expect(content).toContain('[REDACTED_DPAPI]');

      const listed = listAppRuntimeLogs(appLogDir, crashDir);
      expect(listed).toHaveLength(5);

      fs.writeFileSync(path.join(crashDir, 'crash-1.log'), 'crash', 'utf-8');
      const cleared = clearAppRuntimeLogs(appLogDir, {
        activeLogPath: logger.getCurrentLogPath(),
        crashLogsDir: crashDir,
      });
      expect(cleared.truncatedCurrent).toBe(true);
      expect(cleared.deletedCount).toBe(5); // 4 old app logs + 1 crash log
      expect(fs.readFileSync(logger.getCurrentLogPath(), 'utf-8')).toContain('Log cleared at');
    } finally {
      logger.dispose();
    }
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
