import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentServer,
  buildRemoteServerId,
  parseRemoteServerId,
  RemoteNodeManager,
  signAgentRequest,
} from '@gsm/agent-protocol';
import { createDefaultAdapters } from '@gsm/adapters';
import { loadGlobalConfig, ServerManager, validateProfile } from '@gsm/core';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('agent-protocol (AgentServer + RemoteNodeManager)', () => {
  it('builds and parses composite remote server IDs', () => {
    const rid = buildRemoteServerId('node-abc', 'cobblemon-602');
    expect(rid).toBe('node::node-abc::cobblemon-602');
    expect(parseRemoteServerId(rid)).toEqual({ nodeId: 'node-abc', profileId: 'cobblemon-602' });
    expect(parseRemoteServerId('local-server')).toBeNull();
  });

  it('enforces Bearer pairing key authentication and brute-force lockout', async () => {
    const rootDir = makeTempDir('gsm-agent-auth-');
    const cfg = loadGlobalConfig(rootDir);
    const manager = new ServerManager(cfg);
    for (const a of createDefaultAdapters()) manager.registerAdapter(a);

    const server = new AgentServer(manager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: 'TEST-9999',
      role: 'agent',
      appVersion: '0.5.0',
    });
    await server.start();
    const { port } = server.getStatus();

    try {
      // Discovery ping is public and never leaks pairing key
      const pingRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent/ping`);
      expect(pingRes.status).toBe(200);
      const pingJson = (await pingRes.json()) as { ok: boolean; pairingRequired: boolean };
      expect(pingJson.ok).toBe(true);
      expect(pingJson.pairingRequired).toBe(true);

      // Missing/invalid key -> 401
      for (let i = 0; i < 5; i += 1) {
        const badRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent/info`, {
          headers: { Authorization: 'Bearer WRONG' },
        });
        expect(badRes.status).toBe(401);
      }

      // 6th attempt -> locked out 429
      const lockRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent/info`, {
        headers: { Authorization: 'Bearer TEST-9999' },
      });
      expect(lockRes.status).toBe(429);
    } finally {
      await server.stop();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('pairs via RemoteNodeManager, receives initial SSE state, and proxies server queries', async () => {
    const agentRoot = makeTempDir('gsm-agent-node-');
    const masterRoot = makeTempDir('gsm-master-node-');
    const cfg = loadGlobalConfig(agentRoot);
    fs.mkdirSync(cfg.profilesDir, { recursive: true });
    const manager = new ServerManager(cfg);
    for (const a of createDefaultAdapters()) manager.registerAdapter(a);
    manager.upsertProfile(
      validateProfile({
        id: 'mc-test',
        name: 'MC Test Node',
        adapter: 'minecraft',
        launch: { workingDir: agentRoot, executable: 'java', args: [] },
        network: { host: '127.0.0.1', port: 25565, protocol: 'tcp' },
      })
    );

    const server = new AgentServer(manager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: 'PAIR-1234',
      role: 'agent',
      appVersion: '0.5.0',
    });
    await server.start();
    const { port } = server.getStatus();

    const remoteMgr = new RemoteNodeManager(path.join(masterRoot, 'nodes.json'));
    try {
      remoteMgr.start();
      const added = await remoteMgr.addNode({
        name: 'MSI-NODE',
        host: '127.0.0.1',
        port,
        pairingKey: 'PAIR-1234',
      });
      expect(added.name).toBe('MSI-NODE');

      // Wait briefly for SSE init event
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && remoteMgr.getRemoteServers().length === 0) {
        await new Promise((r) => setTimeout(r, 100));
      }

      const remoteServers = remoteMgr.getRemoteServers();
      expect(remoteServers).toHaveLength(1);
      expect(remoteServers[0]?.profile.name).toBe('MC Test Node');

      const backups = await remoteMgr.listBackups(added.id, 'mc-test');
      expect(Array.isArray(backups)).toBe(true);

      const telemetry = await remoteMgr.getTelemetry(added.id, 'mc-test', 1);
      expect(Array.isArray(telemetry.metrics)).toBe(true);
    } finally {
      remoteMgr.stop();
      await server.stop();
      fs.rmSync(agentRoot, { recursive: true, force: true });
      fs.rmSync(masterRoot, { recursive: true, force: true });
    }
  });

  it('supports disconnectNode, remote upsertProfile args update, and deleteProfile with deleteFiles: true', async () => {
    const agentRoot = makeTempDir('gsm-agent-ops-');
    const remoteSrvDir = makeTempDir('gsm-agent-srvdir-');
    const masterRoot = makeTempDir('gsm-master-ops-');
    fs.writeFileSync(path.join(remoteSrvDir, 'world.dat'), 'remote-data');

    const cfg = loadGlobalConfig(agentRoot);
    fs.mkdirSync(cfg.profilesDir, { recursive: true });
    const manager = new ServerManager(cfg);
    for (const a of createDefaultAdapters()) manager.registerAdapter(a);
    manager.upsertProfile(
      validateProfile({
        id: 'mc-ops',
        name: 'MC Ops Node',
        adapter: 'minecraft',
        launch: { workingDir: remoteSrvDir, executable: 'java', args: ['-Xmx4G'] },
        network: { host: '127.0.0.1', port: 25566, protocol: 'tcp' },
      })
    );

    const server = new AgentServer(manager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: 'OPS-5678',
      role: 'agent',
      appVersion: '0.5.0',
    });
    await server.start();
    const { port } = server.getStatus();

    const remoteMgr = new RemoteNodeManager(path.join(masterRoot, 'nodes.json'));
    try {
      remoteMgr.start();
      const added = await remoteMgr.addNode({
        name: 'OPS-NODE',
        host: '127.0.0.1',
        port,
        pairingKey: 'OPS-5678',
      });

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && remoteMgr.getRemoteServers().length === 0) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(remoteMgr.getRemoteServers()).toHaveLength(1);

      // Update launch args remotely via upsertProfile
      const current = remoteMgr.getRemoteServers()[0]!.profile;
      const updated = await remoteMgr.upsertProfile(added.id, {
        ...current,
        id: 'mc-ops',
        launch: { ...current.launch, args: ['-Xms2G', '-Xmx8G', '-jar', 'server.jar', 'nogui'] },
      });
      expect(updated.id).toBe(`node::${added.id}::mc-ops`);
      expect(updated.launch.args).toEqual(['-Xms2G', '-Xmx8G', '-jar', 'server.jar', 'nogui']);
      expect(manager.getProfile('mc-ops')?.launch.args).toEqual([
        '-Xms2G',
        '-Xmx8G',
        '-jar',
        'server.jar',
        'nogui',
      ]);

      // Manual disconnect pauses SSE & clears remote server list while keeping paired node
      expect(remoteMgr.disconnectNode(added.id)).toBe(true);
      expect(remoteMgr.getRemoteServers()).toHaveLength(0);
      expect(remoteMgr.getNodeStatuses()).toHaveLength(1);
      expect(remoteMgr.getNodeStatuses()[0]?.state).toBe('offline');

      // Reconnect restores remote server list
      remoteMgr.reconnectNode(added.id);
      const deadline2 = Date.now() + 5000;
      while (Date.now() < deadline2 && remoteMgr.getRemoteServers().length === 0) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(remoteMgr.getRemoteServers()).toHaveLength(1);

      // Delete remote server files & profile
      expect(fs.existsSync(remoteSrvDir)).toBe(true);
      const deleted = await remoteMgr.deleteProfile(added.id, 'mc-ops', { deleteFiles: true });
      expect(deleted).toBe(true);
      expect(fs.existsSync(remoteSrvDir)).toBe(false);
      expect(fs.existsSync(path.join(cfg.profilesDir, 'mc-ops.json'))).toBe(false);
      expect(remoteMgr.getRemoteServers()).toHaveLength(0);
    } finally {
      remoteMgr.stop();
      await server.stop();
      fs.rmSync(agentRoot, { recursive: true, force: true });
      fs.rmSync(remoteSrvDir, { recursive: true, force: true });
      fs.rmSync(masterRoot, { recursive: true, force: true });
    }
  });

  it('fails closed without pairing key, rejects traversal IDs, fixes mods shape, and supports remote backup with empty outputDir', async () => {
    const agentRoot = makeTempDir('gsm-agent-sec-');
    const masterRoot = makeTempDir('gsm-master-sec-');
    const srvDir = path.join(agentRoot, 'srv');
    fs.mkdirSync(path.join(srvDir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(srvDir, 'world', 'level.dat'), 'remote-world');
    fs.mkdirSync(path.join(srvDir, 'mods'), { recursive: true });
    fs.writeFileSync(path.join(srvDir, 'mods', 'example.jar'), 'jar-stub');

    const cfg = loadGlobalConfig(agentRoot);
    const manager = new ServerManager(cfg);
    for (const a of createDefaultAdapters()) manager.registerAdapter(a);

    // Fail closed (503) when pairingKey is empty
    const openServer = new AgentServer(manager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: '',
      role: 'agent',
      appVersion: '0.5.3',
    });
    await openServer.start();
    try {
      const openPort = openServer.getStatus().port;
      const res = await fetch(`http://127.0.0.1:${openPort}/api/v1/agent/info`);
      expect(res.status).toBe(503);
    } finally {
      await openServer.stop();
    }

    manager.upsertProfile(
      validateProfile({
        id: 'rem-bak',
        name: 'Remote Backup Test',
        adapter: 'minecraft',
        launch: { workingDir: srvDir, executable: 'java', args: [] },
        network: { host: '127.0.0.1', port: 25567, protocol: 'tcp' },
        backup: { enabled: true, sourceDirs: ['world'], outputDir: '', maxKeep: 5 },
      })
    );

    const server = new AgentServer(manager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: 'SEC-1234',
      role: 'agent',
      appVersion: '0.5.3',
    });
    await server.start();
    const { port } = server.getStatus();
    const remoteMgr = new RemoteNodeManager(path.join(masterRoot, 'nodes.json'));
    try {
      // Traversal / invalid ID -> 400
      const badIdRes = await fetch(`http://127.0.0.1:${port}/api/v1/servers/..%2Fetc/mods`, {
        headers: { Authorization: 'Bearer SEC-1234' },
      });
      expect(badIdRes.status).toBe(400);

      // GET /mods returns flat { ok, modsDir, mods }
      const modsRes = await fetch(`http://127.0.0.1:${port}/api/v1/servers/rem-bak/mods`, {
        headers: { Authorization: 'Bearer SEC-1234' },
      });
      expect(modsRes.status).toBe(200);
      const modsJson = (await modsRes.json()) as { ok: boolean; mods: Array<{ fileName: string }> };
      expect(modsJson.ok).toBe(true);
      expect(Array.isArray(modsJson.mods)).toBe(true);
      expect(modsJson.mods[0]?.fileName).toBe('example.jar');

      remoteMgr.start();
      const added = await remoteMgr.addNode({
        name: 'SEC-NODE',
        host: '127.0.0.1',
        port,
        pairingKey: 'SEC-1234',
      });
      const remoteMods = await remoteMgr.listMods(added.id, 'rem-bak');
      expect(remoteMods.mods).toHaveLength(1);

      const created = await remoteMgr.createBackup(added.id, 'rem-bak');
      expect(created.profileId).toBe(buildRemoteServerId(added.id, 'rem-bak'));
      const listed = await remoteMgr.listBackups(added.id, 'rem-bak');
      expect(listed).toHaveLength(1);
      expect(listed[0]!.profileId).toBe(buildRemoteServerId(added.id, 'rem-bak'));
    } finally {
      remoteMgr.stop();
      await server.stop();
      fs.rmSync(agentRoot, { recursive: true, force: true });
      fs.rmSync(masterRoot, { recursive: true, force: true });
    }
  });

  it('enforces HMAC-SHA256 replay protection, rejects browser Origin, enforces securityLock, and detects fingerprint mismatch', async () => {
    const agentRoot = makeTempDir('gsm-agent-hmac-');
    const masterRoot = makeTempDir('gsm-master-hmac-');
    const cfg = loadGlobalConfig(agentRoot);
    const manager = new ServerManager(cfg);
    for (const a of createDefaultAdapters()) manager.registerAdapter(a);
    manager.upsertProfile(
      validateProfile({
        id: 'locked-srv',
        name: 'Locked Server',
        adapter: 'minecraft',
        launch: { workingDir: agentRoot, executable: 'java', args: ['-Xmx2G'] },
        network: { host: '127.0.0.1', port: 25568, protocol: 'tcp' },
      })
    );

    const server = new AgentServer(manager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: 'HMAC-AAAA-BBBB-CCCC',
      role: 'agent',
      appVersion: '0.5.4',
      rootDir: agentRoot,
      fingerprint: '1111-2222-3333',
      securityLock: true,
      allowLegacyBearer: false,
    });
    await server.start();
    const { port } = server.getStatus();

    try {
      // Browser Origin header -> 403
      const corsRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent/ping`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(corsRes.status).toBe(403);

      // Legacy Bearer rejected when allowLegacyBearer: false
      const bearerRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent/info`, {
        headers: { Authorization: 'Bearer HMAC-AAAA-BBBB-CCCC' },
      });
      expect(bearerRes.status).toBe(401);

      // Valid HMAC request succeeds; replaying same nonce fails with 401
      const ts = String(Date.now());
      const nonce = 'nonce-replay-test';
      const sig = signAgentRequest('HMAC-AAAA-BBBB-CCCC', 'GET', '/api/v1/agent/info', ts, nonce);
      const hmacHeaders = {
        'X-GSM-Auth-Ts': ts,
        'X-GSM-Auth-Nonce': nonce,
        'X-GSM-Auth-Sig': sig,
      };
      const okRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent/info`, { headers: hmacHeaders });
      expect(okRes.status).toBe(200);
      const replayRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent/info`, { headers: hmacHeaders });
      expect(replayRes.status).toBe(401);

      // Expired HMAC timestamp -> 401
      const oldTs = String(Date.now() - 300_000);
      const oldSig = signAgentRequest('HMAC-AAAA-BBBB-CCCC', 'GET', '/api/v1/agent/info', oldTs, 'nonce-old');
      const expRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent/info`, {
        headers: { 'X-GSM-Auth-Ts': oldTs, 'X-GSM-Auth-Nonce': 'nonce-old', 'X-GSM-Auth-Sig': oldSig },
      });
      expect(expRes.status).toBe(401);

      // securityLock blocks remote deleteFiles=true and changing executable
      const delTs = String(Date.now());
      const delNonce = 'nonce-del-lock';
      const delPath = '/api/v1/servers/locked-srv?deleteFiles=true';
      const delRes = await fetch(`http://127.0.0.1:${port}${delPath}`, {
        method: 'DELETE',
        headers: {
          'X-GSM-Auth-Ts': delTs,
          'X-GSM-Auth-Nonce': delNonce,
          'X-GSM-Auth-Sig': signAgentRequest('HMAC-AAAA-BBBB-CCCC', 'DELETE', delPath, delTs, delNonce),
        },
      });
      expect(delRes.status).toBe(403);

      const upTs = String(Date.now());
      const upNonce = 'nonce-up-lock';
      const upRes = await fetch(`http://127.0.0.1:${port}/api/v1/profiles`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GSM-Auth-Ts': upTs,
          'X-GSM-Auth-Nonce': upNonce,
          'X-GSM-Auth-Sig': signAgentRequest('HMAC-AAAA-BBBB-CCCC', 'POST', '/api/v1/profiles', upTs, upNonce),
        },
        body: JSON.stringify({
          id: 'locked-srv',
          name: 'Locked Server',
          adapter: 'minecraft',
          launch: { workingDir: agentRoot, executable: 'cmd.exe', args: [] },
        }),
      });
      expect(upRes.status).toBe(403);

      // Existing profile securityLock blocks changing launch.args, steamUpdate paths, or backup paths (403)
      const argsUpTs = String(Date.now());
      const argsUpNonce = 'nonce-lock-args';
      const argsUpRes = await fetch(`http://127.0.0.1:${port}/api/v1/profiles`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer HMAC-AAAA-BBBB-CCCC',
          'X-GSM-Auth-Ts': argsUpTs,
          'X-GSM-Auth-Nonce': argsUpNonce,
          'X-GSM-Auth-Sig': signAgentRequest('HMAC-AAAA-BBBB-CCCC', 'POST', '/api/v1/profiles', argsUpTs, argsUpNonce),
        },
        body: JSON.stringify({
          id: 'locked-srv',
          name: 'Safe Rename',
          adapter: 'minecraft',
          launch: { workingDir: agentRoot, executable: 'java', args: ['-e', 'bad()'] },
        }),
      });
      expect(argsUpRes.status).toBe(403);

      // securityLock blocks changing backup.outputDir to another non-empty path (403)
      const badBakTs = String(Date.now());
      const badBakNonce = 'nonce-lock-bakdir';
      const badBakRes = await fetch(`http://127.0.0.1:${port}/api/v1/profiles`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GSM-Auth-Ts': badBakTs,
          'X-GSM-Auth-Nonce': badBakNonce,
          'X-GSM-Auth-Sig': signAgentRequest('HMAC-AAAA-BBBB-CCCC', 'POST', '/api/v1/profiles', badBakTs, badBakNonce),
        },
        body: JSON.stringify({
          id: 'locked-srv',
          name: 'Locked Server',
          adapter: 'minecraft',
          launch: { workingDir: agentRoot, executable: 'java', args: ['-Xmx2G'] },
          backup: { enabled: true, outputDir: 'Z:\\evil\\path', maxKeep: 5 },
        }),
      });
      expect(badBakRes.status).toBe(403);

      // securityLock allows resetting backup.outputDir to empty "" (200)
      const clrBakTs = String(Date.now());
      const clrBakNonce = 'nonce-clr-bakdir';
      const clrBakRes = await fetch(`http://127.0.0.1:${port}/api/v1/profiles`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GSM-Auth-Ts': clrBakTs,
          'X-GSM-Auth-Nonce': clrBakNonce,
          'X-GSM-Auth-Sig': signAgentRequest('HMAC-AAAA-BBBB-CCCC', 'POST', '/api/v1/profiles', clrBakTs, clrBakNonce),
        },
        body: JSON.stringify({
          id: 'locked-srv',
          name: 'Locked Server',
          adapter: 'minecraft',
          launch: { workingDir: agentRoot, executable: 'java', args: ['-Xmx2G'] },
          backup: { enabled: true, outputDir: '', maxKeep: 5 },
        }),
      });
      expect(clrBakRes.status).toBe(200);

      // RemoteNodeManager.downloadLogFile pulls allowed logs and rejects disallowed paths
      fs.mkdirSync(path.join(agentRoot, 'logs'), { recursive: true });
      const sampleLog = path.join(agentRoot, 'logs', 'latest.log');
      fs.writeFileSync(sampleLog, '[INFO] remote log line 1\n[ERROR] sample boom\n', 'utf-8');
      const outsideLog = path.join(agentRoot, 'secret.log');
      fs.writeFileSync(outsideLog, 'forbidden', 'utf-8');

      const dlNodesPath = path.join(masterRoot, 'nodes-dl.json');
      const dlMgr = new RemoteNodeManager(dlNodesPath);
      try {
        const added = await dlMgr.addNode({
          name: 'DL Agent',
          host: '127.0.0.1',
          port,
          pairingKey: 'HMAC-AAAA-BBBB-CCCC',
        });
        const dl = await dlMgr.downloadLogFile(added.id, 'locked-srv', sampleLog);
        expect(dl.fileName).toBe('latest.log');
        expect(dl.buffer.toString('utf-8')).toContain('[ERROR] sample boom');
        await expect(dlMgr.downloadLogFile(added.id, 'locked-srv', outsideLog)).rejects.toThrow();

        // deleteServerLogFile deletes allowed log and blocks outside path
        await expect(dlMgr.deleteServerLogFile(added.id, 'locked-srv', outsideLog)).rejects.toThrow();
        const delLogRes = await dlMgr.deleteServerLogFile(added.id, 'locked-srv', sampleLog);
        expect(delLogRes.deleted).toBe(true);
        expect(fs.existsSync(sampleLog)).toBe(false);

        // Agent debug app logs: list, download, clear
        const agentAppLogDir = path.join(agentRoot, 'logs', 'app');
        fs.mkdirSync(agentAppLogDir, { recursive: true });
        const appLog1 = path.join(agentAppLogDir, 'gsm-agent_2026-12-14_01-00-00.log');
        const appLog2 = path.join(agentAppLogDir, 'gsm-agent_2026-12-14_02-00-00.log');
        fs.writeFileSync(appLog1, 'agent debug 1\n', 'utf-8');
        fs.writeFileSync(appLog2, 'agent debug 2\n', 'utf-8');

        const listedAppLogs = await dlMgr.listAgentAppLogs(added.id);
        expect(listedAppLogs.files.length).toBeGreaterThanOrEqual(2);

        const dlAppLog = await dlMgr.downloadAgentAppLog(added.id, appLog2);
        expect(dlAppLog.buffer.toString('utf-8')).toContain('agent debug 2');

        const clrAppLogs = await dlMgr.clearAgentAppLogs(added.id);
        expect(clrAppLogs.deletedCount).toBeGreaterThanOrEqual(2);
      } finally {
        dlMgr.stop();
      }

      // Malformed %ZZ in backup delete returns 400 instead of crashing
      const badDelTs = String(Date.now());
      const badDelNonce = 'nonce-bad-del';
      const badDelPath = '/api/v1/servers/ok-srv/backups/%ZZ';
      const badDelRes = await fetch(`http://127.0.0.1:${port}${badDelPath}`, {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer HMAC-AAAA-BBBB-CCCC',
          'X-GSM-Auth-Ts': badDelTs,
          'X-GSM-Auth-Nonce': badDelNonce,
          'X-GSM-Auth-Sig': signAgentRequest('HMAC-AAAA-BBBB-CCCC', 'DELETE', badDelPath, badDelTs, badDelNonce),
        },
      });
      expect(badDelRes.status).toBe(400);

      // TOFU fingerprint mismatch puts RemoteNodeManager into auth_failed
      const nodesPath = path.join(masterRoot, 'nodes.json');
      fs.writeFileSync(
        nodesPath,
        JSON.stringify({
          version: 1,
          nodes: [
            {
              id: 'spoof-test',
              name: 'Spoof Node',
              host: '127.0.0.1',
              port,
              pairingKey: 'HMAC-AAAA-BBBB-CCCC',
              fingerprint: 'AAAA-BBBB-CCCC',
              addedAt: new Date().toISOString(),
            },
          ],
        })
      );
      const remoteMgr = new RemoteNodeManager(nodesPath);
      try {
        remoteMgr.start();
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline && remoteMgr.getNodeStatuses()[0]?.state !== 'auth_failed') {
          await new Promise((r) => setTimeout(r, 80));
        }
        expect(remoteMgr.getNodeStatuses()[0]?.state).toBe('auth_failed');
        expect(remoteMgr.getNodeStatuses()[0]?.lastError).toContain('指紋');
      } finally {
        remoteMgr.stop();
      }
    } finally {
      await server.stop();
      fs.rmSync(agentRoot, { recursive: true, force: true });
      fs.rmSync(masterRoot, { recursive: true, force: true });
    }
  });
});
