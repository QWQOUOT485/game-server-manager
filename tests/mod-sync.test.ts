import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildModSyncManifest,
  decodeSyncInviteCode,
  encodeSyncInviteCode,
  generateSyncToken,
  getDefaultModLocation,
  inspectModArchive,
  listMods,
  resolveModsDir,
  saveUploadedModBuffer,
  ServerManager,
  type ServerProfile,
} from '@gsm/core';
import { AgentServer, RemoteNodeManager, buildRemoteServerId } from '@gsm/agent-protocol';
import {
  computeModSyncPlan,
  executeModSyncPlan,
  fetchModSyncManifest,
  loadLocalSyncState,
  scanLocalTargetDir,
} from '../apps/mod-sync/src/syncClient.js';

/** Minimal pure-Node ZIP builder (stored + deflate entries) for synthetic .jar / .zip tests. */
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

describe('Phase 11: Universal Remote Mod Upload & Visual Player Mod Sync', () => {
  it('resolves cross-game mod directories and rejects path traversal', () => {
    const workDir = makeTempDir('gsm-modloc-');
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));

    expect(getDefaultModLocation('minecraft').relativeDir).toBe('mods');
    expect(getDefaultModLocation('palworld').relativeDir).toBe('Pal/Content/Paks');
    expect(getDefaultModLocation('valheim').relativeDir).toBe('BepInEx/plugins');
    expect(getDefaultModLocation('factorio').relativeDir).toBe('mods');

    expect(resolveModsDir(workDir, { adapter: 'palworld' })).toBe(path.join(workDir, 'Pal', 'Content', 'Paks'));
    expect(() => resolveModsDir(workDir, { modSync: { enabled: true, relativeDir: '../escape' } })).toThrow();
    expect(() => resolveModsDir(workDir, { modSync: { enabled: true, relativeDir: 'C:/Windows' } })).toThrow();
  });

  it('extracts metadata and server-only hints from Fabric, Forge, and Factorio archives', () => {
    const dir = makeTempDir('gsm-modmeta-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const fabricJar = path.join(dir, 'spark-server.jar');
    fs.writeFileSync(
      fabricJar,
      buildSyntheticZip([
        {
          name: 'fabric.mod.json',
          deflate: true,
          content: JSON.stringify({ id: 'spark', name: 'Spark', version: '1.10.5', environment: 'server' }),
        },
      ])
    );
    expect(inspectModArchive(fabricJar, 'minecraft')).toEqual({
      modId: 'spark',
      modName: 'Spark',
      modVersion: '1.10.5',
      suggestedTag: 'server-only',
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

  it('verifies SHA-256 on atomic buffer uploads and encodes/decodes invite codes', () => {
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

    const code = encodeSyncInviteCode({
      v: 1,
      name: 'Test Server',
      url: 'https://example.com:3456/',
      profileId: 'mc-1',
      token: 'tok-abc',
      tlsFingerprint: 'AA:BB:CC',
    });
    expect(code.startsWith('GSM-SYNC:')).toBe(true);
    expect(decodeSyncInviteCode(code)).toEqual({
      v: 1,
      name: 'Test Server',
      url: 'https://example.com:3456',
      profileId: 'mc-1',
      token: 'tok-abc',
      tlsFingerprint: 'AA:BB:CC',
    });
  });

  it('enforces upload securityLock, read-only /sync/v1 token isolation, and Master Hub proxy streaming', async () => {
    const agentRoot = makeTempDir('gsm-sync-agent-');
    const masterRoot = makeTempDir('gsm-sync-master-');
    const serverWorkDir = path.join(agentRoot, 'server');
    const modsDir = path.join(serverWorkDir, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(agentRoot, { recursive: true, force: true });
      fs.rmSync(masterRoot, { recursive: true, force: true });
    });

    const syncToken = generateSyncToken();
    const sharedMod = buildSyntheticZip([
      {
        name: 'fabric.mod.json',
        content: JSON.stringify({ id: 'coolmod', name: 'Cool Mod', version: '1.0.0' }),
      },
    ]);
    const serverOnlyMod = buildSyntheticZip([
      {
        name: 'fabric.mod.json',
        content: JSON.stringify({ id: 'adminonly', name: 'Admin Only', version: '2.0.0', environment: 'server' }),
      },
    ]);
    fs.writeFileSync(path.join(modsDir, 'coolmod-1.0.0.jar'), sharedMod);
    fs.writeFileSync(path.join(modsDir, 'adminonly-2.0.0.jar'), serverOnlyMod);
    fs.writeFileSync(path.join(modsDir, 'disabled.jar.disabled'), Buffer.from('disabled'));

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
      modSync: {
        enabled: true,
        syncToken,
        enableModrinthLookup: false,
        fileTags: { 'adminonly-2.0.0.jar': 'server-only' },
      },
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

    const masterManager = createManager(masterRoot);
    const remoteNodes = new RemoteNodeManager(path.join(masterRoot, 'nodes.json'));
    remoteNodes.start();
    cleanups.push(() => remoteNodes.stop());
    const added = await remoteNodes.addNode({
      name: 'NodeA',
      host: '127.0.0.1',
      port: agentPort,
      pairingKey: 'AGENT-KEY-1234-5678',
    });
    // Wait briefly for SSE init to populate remote profile
    for (let i = 0; i < 30; i += 1) {
      if (remoteNodes.getRemoteProfile(added.id, 'mc-agent')) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const masterServer = new AgentServer(masterManager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: 'MASTER-KEY-1234-5678',
      role: 'master',
      rootDir: masterRoot,
      remoteNodeManager: remoteNodes,
    });
    await masterServer.start();
    cleanups.push(() => masterServer.stop());
    const masterPort = masterServer.getStatus().port;

    // 1. Master -> Agent remote mod upload succeeds
    const localSrcMod = path.join(masterRoot, 'uploaded-1.0.0.jar');
    const uploadedBuf = buildSyntheticZip([
      { name: 'fabric.mod.json', content: JSON.stringify({ id: 'uploaded', name: 'Uploaded', version: '1.0.0' }) },
    ]);
    fs.writeFileSync(localSrcMod, uploadedBuf);
    const upRes = await remoteNodes.uploadMod(added.id, 'mc-agent', localSrcMod);
    expect(upRes.fileName).toBe('uploaded-1.0.0.jar');
    expect(fs.existsSync(path.join(modsDir, 'uploaded-1.0.0.jar'))).toBe(true);

    // 2. Security Lock blocks remote upload with 403
    agentServer.setSecurityLock(true);
    await expect(remoteNodes.uploadMod(added.id, 'mc-agent', localSrcMod)).rejects.toThrow(/安全鎖定|403/);
    agentServer.setSecurityLock(false);

    // 3. Hard isolation: admin pairing key MUST be rejected on /sync/v1/*
    const fullRemoteId = buildRemoteServerId(added.id, 'mc-agent');
    const badPairingRes = await fetch(
      `http://127.0.0.1:${masterPort}/sync/v1/${encodeURIComponent(fullRemoteId)}/manifest.json`,
      { headers: { 'X-GSM-Sync-Token': 'MASTER-KEY-1234-5678' } }
    );
    expect(badPairingRes.status).toBe(403);

    // 4. Hard isolation: read-only syncToken MUST be rejected on /api/v1/*
    const badAdminRes = await fetch(`http://127.0.0.1:${agentPort}/api/v1/servers`, {
      headers: { Authorization: `Bearer ${syncToken}` },
    });
    expect(badAdminRes.status).toBe(401);

    // 5. Master Hub proxies manifest & excludes server-only + disabled mods
    const invite = {
      v: 1 as const,
      name: 'Agent MC',
      url: `http://127.0.0.1:${masterPort}`,
      profileId: fullRemoteId,
      token: syncToken,
    };
    const manifest = await fetchModSyncManifest(invite);
    expect(manifest.files.map((f) => f.fileName).sort()).toEqual(['coolmod-1.0.0.jar', 'uploaded-1.0.0.jar']);

    // 6. Player sync client downloads via Hub proxy, updates by modId, and NEVER deletes player-installed mod
    const playerDir = makeTempDir('gsm-player-');
    cleanups.push(() => fs.rmSync(playerDir, { recursive: true, force: true }));
    // Pre-existing player custom minimap mod (must be preserved!)
    fs.writeFileSync(path.join(playerDir, 'my-minimap.jar'), Buffer.from('local-minimap'));
    // Pre-existing OLD version of coolmod (should be detected as Update and replaced!)
    const oldCoolMod = buildSyntheticZip([
      { name: 'fabric.mod.json', content: JSON.stringify({ id: 'coolmod', name: 'Cool Mod', version: '0.9.0' }) },
    ]);
    fs.writeFileSync(path.join(playerDir, 'coolmod-0.9.0.jar'), oldCoolMod);

    const scan1 = await scanLocalTargetDir(playerDir, 'minecraft');
    const plan1 = computeModSyncPlan(manifest, scan1);
    expect(plan1.add.map((x) => x.file.fileName)).toEqual(['uploaded-1.0.0.jar']);
    expect(plan1.update).toHaveLength(1);
    expect(plan1.update[0]?.oldFileName).toBe('coolmod-0.9.0.jar');
    expect(plan1.update[0]?.oldVersion).toBe('0.9.0');
    expect(plan1.update[0]?.newVersion).toBe('1.0.0');
    expect(plan1.localKeep.map((x) => x.fileName)).toEqual(['my-minimap.jar']);

    const execRes = await executeModSyncPlan(invite, playerDir, plan1);
    expect(execRes.ok).toBe(true);
    expect(execRes.downloaded).toBe(2);
    expect(fs.existsSync(path.join(playerDir, 'coolmod-1.0.0.jar'))).toBe(true);
    expect(fs.existsSync(path.join(playerDir, 'coolmod-0.9.0.jar'))).toBe(false);
    expect(fs.existsSync(path.join(playerDir, 'uploaded-1.0.0.jar'))).toBe(true);
    expect(fs.existsSync(path.join(playerDir, 'my-minimap.jar'))).toBe(true);

    // Server removes uploaded-1.0.0.jar -> next sync removes ONLY tracked file, keeps my-minimap.jar
    fs.unlinkSync(path.join(modsDir, 'uploaded-1.0.0.jar'));
    const manifest2 = await fetchModSyncManifest(invite);
    const scan2 = await scanLocalTargetDir(playerDir, 'minecraft');
    const plan2 = computeModSyncPlan(manifest2, scan2);
    expect(plan2.remove.map((r) => r.fileName)).toEqual(['uploaded-1.0.0.jar']);
    expect(plan2.localKeep.map((k) => k.fileName)).toEqual(['my-minimap.jar']);
    const execRes2 = await executeModSyncPlan(invite, playerDir, plan2);
    expect(execRes2.removed).toBe(1);
    expect(fs.existsSync(path.join(playerDir, 'uploaded-1.0.0.jar'))).toBe(false);
    expect(fs.existsSync(path.join(playerDir, 'my-minimap.jar'))).toBe(true);
    expect(Object.keys(loadLocalSyncState(playerDir)?.files || {})).toEqual(['coolmod-1.0.0.jar']);

    // Verify CDN fallback works when cdnUrl fails (e.g. bad host/404)
    const fallbackFileBuf = Buffer.from('direct-host-file');
    const fallbackHash = crypto.createHash('sha256').update(fallbackFileBuf).digest('hex');
    const localHost = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(fallbackFileBuf);
    });
    await new Promise<void>((r) => localHost.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => localHost.close(() => r())));
    const hostPort = (localHost.address() as { port: number }).port;
    const fbDir = makeTempDir('gsm-fb-');
    cleanups.push(() => fs.rmSync(fbDir, { recursive: true, force: true }));
    const fbRes = await executeModSyncPlan(
      { v: 1, name: 'FB', url: `http://127.0.0.1:${hostPort}`, profileId: 'fb', token: 't' },
      fbDir,
      {
        manifestRevision: 'rev1',
        targetDir: fbDir,
        add: [
          {
            kind: 'add',
            file: {
              fileName: 'fallback.jar',
              sizeBytes: fallbackFileBuf.byteLength,
              sha256: fallbackHash,
              tag: 'required',
              cdnUrl: 'https://127.0.0.1:1/unreachable.jar',
              hostPath: '/sync/v1/fb/files/' + fallbackHash,
            },
          },
        ],
        update: [],
        remove: [],
        optional: [],
        unchanged: [],
        localKeep: [],
      }
    );
    expect(fbRes.ok).toBe(true);
    expect(fbRes.hostFallbacks).toBe(1);
    expect(fs.readFileSync(path.join(fbDir, 'fallback.jar')).equals(fallbackFileBuf)).toBe(true);

    // Ensure buildModSyncManifest ignores server-only directly too
    const directManifest = await buildModSyncManifest(agentManager.getProfile('mc-agent')!, {
      enableModrinthLookup: false,
    });
    expect(directManifest.files.some((f) => f.fileName === 'adminonly-2.0.0.jar')).toBe(false);
  });
});
