import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentServer, buildRemoteServerId, parseRemoteServerId, RemoteNodeManager } from '@gsm/agent-protocol';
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
});
