import net from 'node:net';
import type { PlayerInfo, ProbeResult } from '@gsm/core';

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

function decodeVarInt(buf: Buffer, offset = 0): { value: number; bytesRead: number } | null {
  let numRead = 0;
  let result = 0;
  let read = 0;
  do {
    if (offset + numRead >= buf.length) return null;
    read = buf[offset + numRead]!;
    const value = read & 0x7f;
    result |= value << (7 * numRead);
    numRead += 1;
    if (numRead > 5) {
      throw new Error('VarInt too big');
    }
  } while ((read & 0x80) !== 0);
  return { value: result, bytesRead: numRead };
}

function packPacket(packetId: number, payload: Buffer): Buffer {
  const idBuf = encodeVarInt(packetId);
  const body = Buffer.concat([idBuf, payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

function extractMotd(description: unknown): string {
  if (typeof description === 'string') {
    return stripMcFormatting(description);
  }
  if (description && typeof description === 'object') {
    const obj = description as { text?: string; extra?: unknown[] };
    const parts: string[] = [];
    if (typeof obj.text === 'string') parts.push(obj.text);
    if (Array.isArray(obj.extra)) {
      for (const item of obj.extra) {
        parts.push(extractMotd(item));
      }
    }
    return stripMcFormatting(parts.join(''));
  }
  return '';
}

function stripMcFormatting(text: string): string {
  return text.replace(/§[0-9a-fk-or]/gi, '').trim();
}

/**
 * 原生 Minecraft Server List Ping (TCP)，免外部依賴。
 * 適用於 Minecraft 1.7 ~ 1.21.x（含 Vanilla / Fabric / Forge / Paper / Cobblemon）。
 */
export function pingMinecraftServer(
  host: string,
  port: number,
  timeoutMs = 3000
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;
    let recvBuffer: Buffer = Buffer.alloc(0);

    const finish = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => finish({ reachable: false }));
    socket.on('error', () => finish({ reachable: false }));

    socket.on('connect', () => {
      const hostBuf = Buffer.from(host, 'utf-8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);

      // Protocol 767 = Minecraft 1.21.1 (Status handshake works across versions)
      const handshakePayload = Buffer.concat([
        encodeVarInt(767),
        encodeVarInt(hostBuf.length),
        hostBuf,
        portBuf,
        encodeVarInt(1), // next state: Status
      ]);

      const handshakePacket = packPacket(0x00, handshakePayload);
      const statusRequestPacket = packPacket(0x00, Buffer.alloc(0));
      socket.write(Buffer.concat([handshakePacket, statusRequestPacket]));
    });

    socket.on('data', (chunk: Buffer) => {
      recvBuffer = Buffer.concat([recvBuffer, chunk]);
      try {
        const packetLen = decodeVarInt(recvBuffer, 0);
        if (!packetLen) return;
        const totalNeeded = packetLen.bytesRead + packetLen.value;
        if (recvBuffer.length < totalNeeded) return;

        let cursor = packetLen.bytesRead;
        const packetId = decodeVarInt(recvBuffer, cursor);
        if (!packetId || packetId.value !== 0x00) {
          finish({ reachable: false });
          return;
        }
        cursor += packetId.bytesRead;

        const jsonLen = decodeVarInt(recvBuffer, cursor);
        if (!jsonLen) return;
        cursor += jsonLen.bytesRead;
        if (recvBuffer.length < cursor + jsonLen.value) return;

        const jsonStr = recvBuffer.subarray(cursor, cursor + jsonLen.value).toString('utf-8');
        const parsed = JSON.parse(jsonStr) as {
          version?: { name?: string };
          players?: {
            max?: number;
            online?: number;
            sample?: Array<{ name?: string; id?: string }>;
          };
          description?: unknown;
        };

        const players: PlayerInfo[] = Array.isArray(parsed.players?.sample)
          ? parsed.players.sample
              .filter((p) => typeof p.name === 'string' && p.name.length > 0)
              .map((p) => ({ name: p.name!, id: p.id }))
          : [];

        finish({
          reachable: true,
          version: parsed.version?.name,
          motd: extractMotd(parsed.description),
          players,
          playerCount: parsed.players?.online ?? players.length,
          maxPlayers: parsed.players?.max,
          latencyMs: Math.max(1, Date.now() - startTime),
        });
      } catch {
        finish({ reachable: false });
      }
    });
  });
}
