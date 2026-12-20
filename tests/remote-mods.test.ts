import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getDefaultModLocation,
  inspectModArchive,
  listMods,
  resolveModsDir,
  saveUploadedModBuffer,
  ServerManager,
  type ServerProfile,
} from '@gsm/core';
import { AgentServer, RemoteNodeManager } from '@gsm/agent-protocol';

function buildSyntheticZip(entries: Array<{ name: string; content: string; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf-8');
    const rawBuf = Buffer.from(e.content, 'utf-8');
    const compBuf = e.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = e.deflate ? 8 : 0;

    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(method, 8);
    loc.writeUInt32LE(compBuf.length, 18);
    loc.writeUInt32LE(rawBuf.length, 22);
    loc.writeUInt16LE(nameBuf.length, 26);
    localParts.push(loc, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createManager(rootDir: string): ServerManager {
  return new ServerManager({
    rootDir,
    profilesDir: path.join(rootDir, 'profiles'),
    crashLogsDir: path.join(rootDir, 'crash-logs'),
    enableDiscordBot: false,
    discordToken: '',
    discordLocale: 'auto',
    discordAdminRoleIds: [],
    discordAdminUserIds: [],
    discordEmbedTheme: {
      online: '#00f5a0',
      starting: '#ff7b00',
      closing: '#ffd60a',
      offline: '#ff2e63',
      players: '#00d9ff',
      crashed: '#d90429',
      empty: '#8b5cf6',
    },
    enableAgentServer: true,
    agentHost: '127.0.0.1',
    agentPort: 0,
    agentPairingKey: 'TEST-PAIR-KEY1-2345',
    agentSecurityLock: false,
    agentTlsEnabled: false,
    agentDiscordStandby: true,
    pollIntervalMs: 5000,
    appLocale: 'en',
    autoCheckUpdates: false,
    updateRepo: 'QWQOUOT485/game-server-manager',
    githubUpdateToken: '',
  });
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Cross-Game Remote Mod Upload & Metadata', () => {
  it('resolves cross-game mod directories', () => {
    const workDir = makeTempDir('gsm-modloc-');
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));

    expect(getDefaultModLocation('minecraft').relativeDir).toBe('mods');
    expect(getDefaultModLocation('palworld').relativeDir).toBe('Pal/Content/Paks');
    expect(getDefaultModLocation('valheim').relativeDir).toBe('BepInEx/plugins');
    expect(getDefaultModLocation('factorio').relativeDir).toBe('mods');
    expect(resolveModsDir(workDir, { adapter: 'palworld' })).toBe(path.join(workDir, 'Pal', 'Content', 'Paks'));
  });

  it('extracts metadata from Fabric, Forge, and Factorio archives', () => {
    const dir = makeTempDir('gsm-modmeta-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const fabricJar = path.join(dir, 'spark-server.jar');
    fs.writeFileSync(
      fabricJar,
      buildSyntheticZip([
        {
          name: 'fabric.mod.json',
          deflate: true,
          content: JSON.stringify({ id: 'spark', name: 'Spark', version: '1.10.5' }),
        },
      ])
    );
    expect(inspectModArchive(fabricJar, 'minecraft')).toEqual({
      modId: 'spark',
      modName: 'Spark',
      modVersion: '1.10.5',
    });

    const forgeJar = path.join(dir, 'jei.jar');
    fs.writeFileSync(
      forgeJar,
      buildSyntheticZip([
        {
          name: 'META-INF/mods.toml',
          deflate: false,
          content: '[[mods]]\nmodId="jei"\ndisplayName="Just Enough Items"\nversion="15.2.0"\n',
        },
      ])
    );
    expect(inspectModArchive(forgeJar, 'minecraft')).toEqual({
      modId: 'jei',
      modName: 'Just Enough Items',
      modVersion: '15.2.0',
    });

    const factorioZip = path.join(dir, 'space-age_1.2.0.zip');
    fs.writeFileSync(
      factorioZip,
      buildSyntheticZip([
        {
          name: 'space-age/info.json',
          deflate: true,
          content: JSON.stringify({ name: 'space-age', title: 'Space Age', version: '1.2.0' }),
        },
      ])
    );
    expect(inspectModArchive(factorioZip, 'factorio')).toEqual({
      modId: 'space-age',
      modName: 'Space Age',
      modVersion: '1.2.0',
    });
  });

  it('verifies SHA-256 on atomic buffer uploads', () => {
    const workDir = makeTempDir('gsm-upload-');
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));

    const buf = Buffer.from('fake-pak-content', 'utf-8');
    const goodHash = crypto.createHash('sha256').update(buf).digest('hex');
    const res = saveUploadedModBuffer(workDir, 'MyMod.pak', buf, goodHash, { adapter: 'palworld' });
    expect(res.fileName).toBe('MyMod.pak');
    expect(res.sha256).toBe(goodHash);
    expect(listMods(workDir, { adapter: 'palworld' }).mods).toHaveLength(1);

    expect(() =>
      saveUploadedModBuffer(workDir, 'MyMod.pak', buf, '0'.repeat(64), { adapter: 'palworld' })
    ).toThrow(/SHA-256/);
  });

  it('supports Master -> Agent remote mod upload, enforces securityLock, and does not expose /sync/v1/*', async () => {
    const agentRoot = makeTempDir('gsm-rmod-agent-');
    const masterRoot = makeTempDir('gsm-rmod-master-');
    const serverWorkDir = path.join(agentRoot, 'server');
    const modsDir = path.join(serverWorkDir, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(agentRoot, { recursive: true, force: true });
      fs.rmSync(masterRoot, { recursive: true, force: true });
    });

    const agentManager = createManager(agentRoot);
    agentManager.upsertProfile({
      id: 'mc-agent',
      name: 'Agent MC',
      adapter: 'minecraft',
      enabled: true,
      publicVisible: true,
      launch: { workingDir: serverWorkDir, executable: 'java', args: [], startupTimeoutSec: 60, shutdownTimeoutSec: 30 },
      network: { host: '127.0.0.1', port: 25565, protocol: 'tcp' },
      adapterOptions: {},
      backup: { enabled: false, sourceDirs: [], outputDir: path.join(agentRoot, 'backups'), maxKeep: 3, backupBeforeShutdown: false },
    } as ServerProfile);

    const agentServer = new AgentServer(agentManager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: 'AGENT-KEY-1234-5678',
      role: 'agent',
      rootDir: agentRoot,
      securityLock: false,
    });
    await agentServer.start();
    cleanups.push(() => agentServer.stop());
    const agentPort = agentServer.getStatus().port;

    const remoteNodes = new RemoteNodeManager(path.join(masterRoot, 'nodes.json'));
    remoteNodes.start();
    cleanups.push(() => remoteNodes.stop());
    const added = await remoteNodes.addNode({
      name: 'NodeA',
      host: '127.0.0.1',
      port: agentPort,
      pairingKey: 'AGENT-KEY-1234-5678',
    });
    for (let i = 0; i < 30; i += 1) {
      if (remoteNodes.getRemoteProfile(added.id, 'mc-agent')) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const localSrcMod = path.join(masterRoot, 'uploaded-1.0.0.jar');
    const uploadedBuf = buildSyntheticZip([
      { name: 'fabric.mod.json', content: JSON.stringify({ id: 'uploaded', name: 'Uploaded', version: '1.0.0' }) },
    ]);
    fs.writeFileSync(localSrcMod, uploadedBuf);

    const upRes = await remoteNodes.uploadMod(added.id, 'mc-agent', localSrcMod);
    expect(upRes.fileName).toBe('uploaded-1.0.0.jar');
    expect(fs.existsSync(path.join(modsDir, 'uploaded-1.0.0.jar'))).toBe(true);

    agentServer.setSecurityLock(true);
    await expect(remoteNodes.uploadMod(added.id, 'mc-agent', localSrcMod)).rejects.toThrow(/安全鎖定|403/);
    agentServer.setSecurityLock(false);

    // Verify removed /sync/v1/* endpoints are no longer exposed (now require normal admin auth -> 401)
    const syncRes = await fetch(`http://127.0.0.1:${agentPort}/sync/v1/mc-agent/manifest.json`);
    expect(syncRes.status).toBe(401);
  });
});
