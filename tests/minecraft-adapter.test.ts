import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { MinecraftAdapter, pingMinecraftServer } from '@gsm/adapters';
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
});
