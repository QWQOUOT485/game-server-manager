import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { describe, expect, it } from 'vitest';
import {
  AgentServer,
  ensureSelfSignedTlsCert,
  RemoteNodeManager,
  signAgentRequest,
} from '@gsm/agent-protocol';
import { createDefaultAdapters } from '@gsm/adapters';
import { loadGlobalConfig, ServerManager, validateProfile } from '@gsm/core';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpsRequestJson(
  port: number,
  pathWithQuery: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: Record<string, unknown>; peerFingerprint256: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path: pathWithQuery,
        method: 'GET',
        rejectUnauthorized: false,
        headers,
      },
      (res) => {
        const tlsSocket = res.socket as TLSSocket;
        const peer = tlsSocket.getPeerCertificate();
        const fp = String(peer.fingerprint256 || '').toUpperCase();
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
            resolve({ status: res.statusCode ?? 0, body: parsed, peerFingerprint256: fp });
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('AgentServer self-signed TLS & HMAC-only mode (Stage 10.0)', () => {
  it('generates and persists a valid self-signed X.509 certificate with stable SHA-256 fingerprint', () => {
    const dataDir = makeTempDir('gsm-tls-cert-');
    try {
      const first = ensureSelfSignedTlsCert(dataDir);
      expect(first.certPem).toContain('-----BEGIN CERTIFICATE-----');
      expect(first.keyPem).toContain('-----BEGIN PRIVATE KEY-----');
      expect(first.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

      const x509 = new crypto.X509Certificate(first.certPem);
      expect(x509.fingerprint256.toUpperCase()).toBe(first.fingerprint256);

      const second = ensureSelfSignedTlsCert(dataDir);
      expect(second.fingerprint256).toBe(first.fingerprint256);
      expect(second.certPem).toBe(first.certPem);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('serves HTTPS with matching tlsFingerprint, HMAC-only auth, and console ?limit=', async () => {
    const rootDir = makeTempDir('gsm-agent-https-');
    const cfg = loadGlobalConfig(rootDir);
    const manager = new ServerManager(cfg);
    for (const a of createDefaultAdapters()) manager.registerAdapter(a);

    const pairingKey = 'ABCD-1234-EFGH-5678';
    const server = new AgentServer(manager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey,
      role: 'agent',
      appVersion: '0.6.4',
      rootDir,
      tlsEnabled: true,
      allowLegacyBearer: false,
    });
    await server.start();

    try {
      const status = server.getStatus();
      expect(status.running).toBe(true);
      expect(status.tlsEnabled).toBe(true);
      expect(status.tlsFingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

      // 1. Public ping exposes tlsEnabled & tlsFingerprint matching peer cert
      const ping = await httpsRequestJson(status.port, '/api/v1/agent/ping');
      expect(ping.status).toBe(200);
      expect(ping.body.ok).toBe(true);
      expect(ping.body.tlsEnabled).toBe(true);
      expect(ping.body.tlsFingerprint).toBe(status.tlsFingerprint);
      expect(ping.peerFingerprint256).toBe(status.tlsFingerprint);

      // 2. Legacy Bearer is rejected when allowLegacyBearer=false
      const bearerRes = await httpsRequestJson(status.port, '/api/v1/agent/info', {
        Authorization: `Bearer ${pairingKey}`,
      });
      expect(bearerRes.status).toBe(401);

      // 3. HMAC-only request succeeds and returns hostInfo + profiles + snapshots
      const ts = String(Date.now());
      const nonce = 'nonce-test-001';
      const sig = signAgentRequest(pairingKey, 'GET', '/api/v1/agent/info', ts, nonce);
      const infoRes = await httpsRequestJson(status.port, '/api/v1/agent/info', {
        'X-GSM-Auth-Ts': ts,
        'X-GSM-Auth-Nonce': nonce,
        'X-GSM-Auth-Sig': sig,
      });
      expect(infoRes.status).toBe(200);
      expect(infoRes.body.ok).toBe(true);
      expect(Array.isArray(infoRes.body.profiles)).toBe(true);
      expect(Array.isArray(infoRes.body.snapshots)).toBe(true);
      const hostInfo = infoRes.body.hostInfo as Record<string, unknown>;
      expect(hostInfo.tlsEnabled).toBe(true);
      expect(hostInfo.tlsFingerprint).toBe(status.tlsFingerprint);

      // 4. Console ?limit= parameter is accepted with canonical query signature
      const ts2 = String(Date.now());
      const nonce2 = 'nonce-test-002';
      const consolePath = '/api/v1/servers/mc-demo/console?limit=2';
      const sig2 = signAgentRequest(pairingKey, 'GET', consolePath, ts2, nonce2);
      const consoleRes = await httpsRequestJson(status.port, consolePath, {
        'X-GSM-Auth-Ts': ts2,
        'X-GSM-Auth-Nonce': nonce2,
        'X-GSM-Auth-Sig': sig2,
      });
      expect(consoleRes.status).toBe(200);
      expect(consoleRes.body.ok).toBe(true);
      expect(Array.isArray(consoleRes.body.entries)).toBe(true);

      // 5. Lowercase pairing key produces identical HMAC signature and succeeds
      const ts3 = String(Date.now());
      const nonce3 = 'nonce-test-003';
      const sig3 = signAgentRequest(pairingKey.toLowerCase(), 'GET', '/api/v1/agent/info', ts3, nonce3);
      expect(sig3).toBe(signAgentRequest(pairingKey, 'GET', '/api/v1/agent/info', ts3, nonce3));
      const lowerRes = await httpsRequestJson(status.port, '/api/v1/agent/info', {
        'X-GSM-Auth-Ts': ts3,
        'X-GSM-Auth-Nonce': nonce3,
        'X-GSM-Auth-Sig': sig3,
      });
      expect(lowerRes.status).toBe(200);
      expect(lowerRes.body.ok).toBe(true);

      // 6. RemoteNodeManager.addNode auto-discovers HTTPS and pins tlsFingerprint
      const nodesPath = path.join(rootDir, 'nodes.json');
      const rnm = new RemoteNodeManager(nodesPath);
      try {
        const added = await rnm.addNode({
          name: 'TLS Node',
          host: '127.0.0.1',
          port: status.port,
          pairingKey,
        });
        expect(added.tlsEnabled).toBe(true);
        expect(added.tlsFingerprint).toBe(status.tlsFingerprint);
      } finally {
        rnm.stop();
      }
    } finally {
      await server.stop();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('securityLock blocks profile adapter/backup.outputDir/steamUpdate changes and mod toggle/delete', async () => {
    const rootDir = makeTempDir('gsm-agent-lock-');
    const cfg = loadGlobalConfig(rootDir);
    const manager = new ServerManager(cfg);
    for (const a of createDefaultAdapters()) manager.registerAdapter(a);
    const existing = validateProfile({
      id: 'locked-srv',
      name: 'Locked',
      adapter: 'minecraft',
      launch: { workingDir: rootDir, executable: 'java', args: ['-jar', 'server.jar'] },
      backup: { enabled: true, sourceDirs: ['world'], outputDir: path.join(rootDir, 'bak'), maxKeep: 5 },
    });
    manager.upsertProfile(existing);

    const pairingKey = 'LOCK-1234-EFGH-5678';
    const server = new AgentServer(manager, {
      host: '127.0.0.1',
      port: 0,
      pairingKey,
      rootDir,
      securityLock: true,
    });
    await server.start();
    try {
      const { port } = server.getStatus();
      const post = async (method: string, urlPath: string, body?: unknown) => {
        const ts = String(Date.now());
        const nonce = crypto.randomBytes(8).toString('hex');
        const sig = signAgentRequest(pairingKey, method, urlPath, ts, nonce);
        const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
          method,
          headers: {
            'X-GSM-Auth-Ts': ts,
            'X-GSM-Auth-Nonce': nonce,
            'X-GSM-Auth-Sig': sig,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return res.status;
      };

      expect(
        await post('POST', '/api/v1/profiles', {
          ...existing,
          backup: { ...existing.backup, outputDir: '' },
        })
      ).toBe(403);
      expect(
        await post('POST', '/api/v1/profiles', {
          ...existing,
          adapter: 'palworld',
        })
      ).toBe(403);
      expect(
        await post('POST', '/api/v1/profiles', {
          ...existing,
          steamUpdate: { enabled: true, appId: '2394010', branch: 'public', installDir: '', steamCmdPath: '' },
        })
      ).toBe(403);
      expect(await post('POST', '/api/v1/servers/locked-srv/mods/toggle', { fileName: 'a.jar', enable: false })).toBe(403);
      expect(await post('DELETE', '/api/v1/servers/locked-srv/mods/a.jar')).toBe(403);
    } finally {
      await server.stop();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
