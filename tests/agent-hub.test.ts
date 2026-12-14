import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentServer,
  RemoteNodeManager,
  signAgentRequest,
} from '@gsm/agent-protocol';
import { createDefaultAdapters } from '@gsm/adapters';
import { loadGlobalConfig, ServerManager } from '@gsm/core';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSignedHeaders(pairingKey: string, method: string, pathWithQuery: string): Record<string, string> {
  const ts = String(Date.now());
  const nonce = `n-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const sig = signAgentRequest(pairingKey, method, pathWithQuery, ts, nonce);
  return {
    'X-GSM-Auth-Ts': ts,
    'X-GSM-Auth-Nonce': nonce,
    'X-GSM-Auth-Sig': sig,
  };
}

describe('Master Hub Proxy Mode', () => {
  it('aggregates local + paired remote servers on ?scope=hub and proxies console/actions', async () => {
    const agentRoot = makeTempDir('gsm-hub-agent-');
    const masterRoot = makeTempDir('gsm-hub-master-');

    const agentCfg = loadGlobalConfig(agentRoot);
    const agentMgr = new ServerManager(agentCfg);
    for (const a of createDefaultAdapters()) agentMgr.registerAdapter(a);
    agentMgr.upsertProfile({
      id: 'agent-mc',
      name: 'Agent Cobblemon',
      adapter: 'minecraft',
      enabled: true,
      publicVisible: true,
      launch: {
        workingDir: agentRoot,
        executable: 'java',
        args: ['-version'],
        startupTimeoutSec: 30,
        shutdownTimeoutSec: 15,
      },
      network: { host: '127.0.0.1', port: 25566, protocol: 'tcp' },
      adapterOptions: {},
      backup: {
        enabled: false,
        sourceDirs: [],
        outputDir: path.join(agentRoot, 'backups'),
        maxKeep: 3,
        backupBeforeShutdown: false,
      },
    });

    const agentKey = 'AGNT-1111-2222-3333';
    const agentServer = new AgentServer(agentMgr, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: agentKey,
      role: 'agent',
      appVersion: '0.6.6',
      rootDir: agentRoot,
    });
    await agentServer.start();
    const agentPort = agentServer.getStatus().port;

    const masterCfg = loadGlobalConfig(masterRoot);
    const masterMgr = new ServerManager(masterCfg);
    for (const a of createDefaultAdapters()) masterMgr.registerAdapter(a);
    masterMgr.upsertProfile({
      id: 'master-mc',
      name: 'Main PC SMP',
      adapter: 'minecraft',
      enabled: true,
      publicVisible: true,
      launch: {
        workingDir: masterRoot,
        executable: 'java',
        args: ['-version'],
        startupTimeoutSec: 30,
        shutdownTimeoutSec: 15,
      },
      network: { host: '127.0.0.1', port: 25565, protocol: 'tcp' },
      adapterOptions: {},
      backup: {
        enabled: false,
        sourceDirs: [],
        outputDir: path.join(masterRoot, 'backups'),
        maxKeep: 3,
        backupBeforeShutdown: false,
      },
    });

    const remoteNodes = new RemoteNodeManager(path.join(masterRoot, 'nodes.json'));
    remoteNodes.start();
    const paired = await remoteNodes.addNode({
      name: 'MSI-PC',
      host: '127.0.0.1',
      port: agentPort,
      pairingKey: agentKey,
    });

    const masterKey = 'MAST-4444-5555-6666';
    const masterServer = new AgentServer(masterMgr, {
      host: '127.0.0.1',
      port: 0,
      pairingKey: masterKey,
      role: 'master',
      appVersion: '0.6.6',
      rootDir: masterRoot,
      remoteNodeManager: remoteNodes,
    });
    await masterServer.start();
    const masterPort = masterServer.getStatus().port;

    try {
      // Wait briefly for RemoteNodeManager SSE init to populate remote profiles
      await new Promise((r) => setTimeout(r, 250));

      // 1. Default /info (no scope=hub) returns ONLY local master-mc
      const plainRes = await fetch(`http://127.0.0.1:${masterPort}/api/v1/agent/info`, {
        headers: makeSignedHeaders(masterKey, 'GET', '/api/v1/agent/info'),
      });
      expect(plainRes.status).toBe(200);
      const plainJson = (await plainRes.json()) as {
        profiles: Array<{ id: string }>;
        remoteNodes?: unknown[];
      };
      expect(plainJson.profiles.map((p) => p.id)).toEqual(['master-mc']);
      expect(plainJson.remoteNodes).toBeUndefined();

      // 2. ?scope=hub returns BOTH local master-mc AND remote node::<id>::agent-mc
      const hubPath = '/api/v1/agent/info?scope=hub';
      const hubRes = await fetch(`http://127.0.0.1:${masterPort}${hubPath}`, {
        headers: makeSignedHeaders(masterKey, 'GET', hubPath),
      });
      expect(hubRes.status).toBe(200);
      const hubJson = (await hubRes.json()) as {
        profiles: Array<{ id: string; isRemote?: boolean; nodeName?: string }>;
        remoteNodes?: Array<{ id: string; name: string }>;
      };
      const expectedRemoteId = `node::${paired.id}::agent-mc`;
      expect(hubJson.profiles.map((p) => p.id)).toContain('master-mc');
      expect(hubJson.profiles.map((p) => p.id)).toContain(expectedRemoteId);
      const remoteProf = hubJson.profiles.find((p) => p.id === expectedRemoteId);
      expect(remoteProf?.isRemote).toBe(true);
      expect(remoteProf?.nodeName).toBe('MSI-PC');
      expect(hubJson.remoteNodes?.length).toBe(1);

      // 3. Proxy remote console history through Master
      const consolePath = `/api/v1/servers/${encodeURIComponent(expectedRemoteId)}/console?limit=10`;
      const consoleRes = await fetch(`http://127.0.0.1:${masterPort}${consolePath}`, {
        headers: makeSignedHeaders(masterKey, 'GET', consolePath),
      });
      expect(consoleRes.status).toBe(200);
      const consoleJson = (await consoleRes.json()) as { ok: boolean; entries: unknown[] };
      expect(consoleJson.ok).toBe(true);
      expect(Array.isArray(consoleJson.entries)).toBe(true);
    } finally {
      await masterServer.stop();
      remoteNodes.stop();
      await agentServer.stop();
      fs.rmSync(agentRoot, { recursive: true, force: true });
      fs.rmSync(masterRoot, { recursive: true, force: true });
    }
  });
});
