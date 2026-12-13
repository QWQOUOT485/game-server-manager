import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readMinecraftPlayerLists } from '@gsm/adapters';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('readMinecraftPlayerLists', () => {
  it('returns empty arrays when files are missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-mc-empty-'));
    tempDirs.push(dir);
    expect(readMinecraftPlayerLists(dir)).toEqual({
      whitelist: [],
      ops: [],
      banned: [],
    });
  });

  it('parses whitelist.json, ops.json, and banned-players.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-mc-lists-'));
    tempDirs.push(dir);

    fs.writeFileSync(
      path.join(dir, 'whitelist.json'),
      JSON.stringify([{ uuid: 'u1', name: 'Ash' }])
    );
    fs.writeFileSync(
      path.join(dir, 'ops.json'),
      JSON.stringify([{ uuid: 'u2', name: 'Admin', level: 4 }])
    );
    fs.writeFileSync(
      path.join(dir, 'banned-players.json'),
      JSON.stringify([{ uuid: 'u3', name: 'Griefer', reason: 'grief' }])
    );

    const lists = readMinecraftPlayerLists(dir);
    expect(lists.whitelist).toHaveLength(1);
    expect(lists.whitelist[0]!.name).toBe('Ash');
    expect(lists.ops[0]!.level).toBe(4);
    expect(lists.banned[0]!.name).toBe('Griefer');
  });
});
