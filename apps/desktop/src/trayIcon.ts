import zlib from 'node:zlib';
import { nativeImage, type NativeImage } from 'electron';
import type { ServerLifecycleState } from '@gsm/core';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createCirclePng(r: number, g: number, b: number, size = 16): Buffer {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const center = (size - 1) / 2;
  const radius = size / 2 - 1.2;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < size; x += 1) {
      const dx = x - center;
      const dy = y - center;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const px = rowStart + 1 + x * 4;

      if (dist <= radius) {
        const edge = dist > radius - 1.0 ? Math.max(0, radius - dist) : 1;
        raw[px] = r;
        raw[px + 1] = g;
        raw[px + 2] = b;
        raw[px + 3] = Math.round(edge * 255);
      } else {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

const ICON_COLORS: Record<ServerLifecycleState, [number, number, number]> = {
  online: [52, 211, 153], // #34d399
  starting: [251, 146, 60], // #fb923c
  closing: [250, 204, 21], // #facc15
  offline: [248, 113, 113], // #f87171
};

const iconCache = new Map<ServerLifecycleState, NativeImage>();

export function getTrayIconForState(state: ServerLifecycleState): NativeImage {
  const cached = iconCache.get(state);
  if (cached) return cached;
  const [r, g, b] = ICON_COLORS[state];
  const img = nativeImage.createFromBuffer(createCirclePng(r, g, b, 16));
  iconCache.set(state, img);
  return img;
}
