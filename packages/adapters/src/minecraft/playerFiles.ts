import fs from 'node:fs';
import path from 'node:path';

export interface MinecraftWhitelistEntry {
  uuid: string;
  name: string;
}

export interface MinecraftOpEntry {
  uuid: string;
  name: string;
  level: number;
  bypassesPlayerLimit?: boolean;
}

export interface MinecraftBanEntry {
  uuid: string;
  name: string;
  created?: string;
  source?: string;
  expires?: string;
  reason?: string;
}

export interface MinecraftPlayerLists {
  whitelist: MinecraftWhitelistEntry[];
  ops: MinecraftOpEntry[];
  banned: MinecraftBanEntry[];
}

function readJsonArray<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function readMinecraftPlayerLists(workingDir: string): MinecraftPlayerLists {
  if (!workingDir) {
    return { whitelist: [], ops: [], banned: [] };
  }
  return {
    whitelist: readJsonArray<MinecraftWhitelistEntry>(path.join(workingDir, 'whitelist.json')),
    ops: readJsonArray<MinecraftOpEntry>(path.join(workingDir, 'ops.json')),
    banned: readJsonArray<MinecraftBanEntry>(path.join(workingDir, 'banned-players.json')),
  };
}
