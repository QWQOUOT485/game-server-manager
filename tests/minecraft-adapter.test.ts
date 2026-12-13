import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectMinecraftVersionFromDisk, MinecraftAdapter, pingMinecraftServer } from '@gsm/adapters';
import { validateProfile } from '@gsm/core';

function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

describe('MinecraftAdapter', () => {
  it('parses console lines for ready, join, leave, saved, and fatal events', () => {
    const adapter = new MinecraftAdapter();
    const profile = validateProfile({
      id: 'mc',
      name: 'MC',
      adapter: 'minecraft',
      launch: { workingDir: '.', executable: 'java', args: [] },
    });

    expect(
      adapter.parseConsoleLine(profile, '[12:00:01] [Server thread/INFO]: Done (18.421s)! For help, type "help"')
    ).toEqual({ type: 'ready' });
    expect(
      adapter.parseConsoleLine(profile, '[12:01:00] [Server thread/INFO]: AshKetchum joined the game')
    ).toEqual({ type: 'player_join', playerName: 'AshKetchum' });
    expect(
      adapter.parseConsoleLine(profile, '[12:02:00] [Server thread/INFO]: AshKetchum left the game')
    ).toEqual({ type: 'player_leave', playerName: 'AshKetchum' });
    expect(
      adapter.parseConsoleLine(profile, '[12:03:00] [Server thread/INFO]: Saved the game')
    ).toEqual({ type: 'saved' });
    expect(
      adapter.parseConsoleLine(profile, '[12:04:00] [Server thread/ERROR]: Encountered an unexpected exception')
        .type
    ).toBe('fatal');
  });

  it('parses listening port from Minecraft startup console line', () => {
    const adapter = new MinecraftAdapter();
    const profile = validateProfile({
      id: 'mc',
      name: 'MC',
      adapter: 'minecraft',
      launch: { workingDir: '.', executable: 'java', args: [] },
    });

    expect(
      adapter.parseConsoleLine(profile, '[12:00:00] [Server thread/INFO]: Starting Minecraft server on *:25566')
    ).toEqual({ type: 'listening', port: 25566 });
  });

  it('falls back to TCP RTT when server accepts connection without SLP JSON', async () => {
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;

    try {
      const result = await pingMinecraftServer('127.0.0.1', addr.port, 1500);
      expect(result.reachable).toBe(true);
      expect(result.latencyMs).toBeGreaterThanOrEqual(1);
      expect(result.resolvedPort).toBe(addr.port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const closedResult = await pingMinecraftServer('127.0.0.1', addr.port, 500);
    expect(closedResult.reachable).toBe(false);
  });

  it('falls back to server-port from server.properties when profile port does not match', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-mc-port-'));
    const payloadJson = JSON.stringify({
      version: { name: 'Fabric 1.21.1', protocol: 767 },
      players: { max: 10, online: 0, sample: [] },
      description: { text: 'Port Fallback Test' },
    });

    const server = net.createServer((socket) => {
      socket.once('data', () => {
        const jsonBuf = Buffer.from(payloadJson, 'utf-8');
        const body = Buffer.concat([encodeVarInt(0x00), encodeVarInt(jsonBuf.length), jsonBuf]);
        const packet = Buffer.concat([encodeVarInt(body.length), body]);
        socket.write(packet);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;

    try {
      fs.writeFileSync(path.join(tempDir, 'server.properties'), `server-port=${addr.port}\n`, 'utf-8');
      const adapter = new MinecraftAdapter();
      const profile = validateProfile({
        id: 'mc-fallback',
        name: 'MC Fallback',
        adapter: 'minecraft',
        launch: { workingDir: tempDir, executable: 'java', args: [] },
        network: { host: '127.0.0.1', port: addr.port === 25565 ? 25566 : 25565, protocol: 'tcp' },
      });

      const result = await adapter.probeStatus(profile);
      expect(result.reachable).toBe(true);
      expect(result.version).toBe('Fabric 1.21.1');
      expect(result.latencyMs).toBeGreaterThanOrEqual(1);
      expect(result.resolvedPort).toBe(addr.port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('pings a mock Minecraft TCP Server List Ping endpoint and parses players & MOTD', async () => {
    const payloadJson = JSON.stringify({
      version: { name: 'Fabric 1.21.1', protocol: 767 },
      players: {
        max: 20,
        online: 2,
        sample: [
          { name: 'Red', id: '1' },
          { name: 'Blue', id: '2' },
        ],
      },
      description: { text: '§b方可夢 6.0.2fix' },
    });

    const server = net.createServer((socket) => {
      socket.once('data', () => {
        const jsonBuf = Buffer.from(payloadJson, 'utf-8');
        const body = Buffer.concat([encodeVarInt(0x00), encodeVarInt(jsonBuf.length), jsonBuf]);
        const packet = Buffer.concat([encodeVarInt(body.length), body]);
        socket.write(packet);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;

    try {
      const result = await pingMinecraftServer('127.0.0.1', addr.port, 3000);
      expect(result.reachable).toBe(true);
      expect(result.version).toBe('Fabric 1.21.1');
      expect(result.motd).toBe('方可夢 6.0.2fix');
      expect(result.playerCount).toBe(2);
      expect(result.maxPlayers).toBe(20);
      expect(result.players?.map((p) => p.name)).toEqual(['Red', 'Blue']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('normalizes 0.0.0.0:port host and falls back to 127.0.0.1 when workingDir exists locally', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-mc-loopback-'));
    const payloadJson = JSON.stringify({
      version: { name: 'Fabric 1.21.1', protocol: 767 },
      players: { max: 20, online: 1, sample: [{ name: 'Red', id: '1' }] },
      description: { text: 'Loopback Fallback' },
    });

    const server = net.createServer((socket) => {
      socket.once('data', () => {
        const jsonBuf = Buffer.from(payloadJson, 'utf-8');
        const body = Buffer.concat([encodeVarInt(0x00), encodeVarInt(jsonBuf.length), jsonBuf]);
        const packet = Buffer.concat([encodeVarInt(body.length), body]);
        socket.write(packet);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;

    try {
      const normalizedRes = await pingMinecraftServer(`0.0.0.0:${addr.port}`, addr.port, 1500);
      expect(normalizedRes.reachable).toBe(true);
      expect(normalizedRes.version).toBe('Fabric 1.21.1');

      const adapter = new MinecraftAdapter();
      const profile = validateProfile({
        id: 'mc-loopback',
        name: 'MC Loopback',
        adapter: 'minecraft',
        launch: { workingDir: tempDir, executable: 'java', args: [] },
        network: { host: '192.0.2.1', port: addr.port, protocol: 'tcp' },
      });

      const fallbackRes = await adapter.probeStatus(profile);
      expect(fallbackRes.reachable).toBe(true);
      expect(fallbackRes.version).toBe('Fabric 1.21.1');
      expect(fallbackRes.latencyMs).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('detects installed Minecraft core and version from logs/latest.log', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-mc-ver-'));
    try {
      fs.mkdirSync(path.join(tempDir, 'logs'), { recursive: true });
      fs.writeFileSync(
        path.join(tempDir, 'logs', 'latest.log'),
        '[14:47:42] [main/INFO]: Loading Minecraft 1.21.1 with Fabric Loader 0.19.1\n',
        'utf-8'
      );
      expect(detectMinecraftVersionFromDisk(tempDir)).toBe('Fabric 1.21.1');

      fs.writeFileSync(
        path.join(tempDir, 'logs', 'latest.log'),
        '[14:47:42] [main/INFO]: Starting minecraft server version 1.20.4\n',
        'utf-8'
      );
      expect(detectMinecraftVersionFromDisk(tempDir)).toBe('Java 1.20.4');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
