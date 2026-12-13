import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import type { AdapterKind, ServerLifecycleState, ServerProfile } from '../types/server.js';
import { getDefaultQuickCommands, sanitizeQuickCommands } from './quickCommands.js';

export interface DiscordEmbedTheme {
  online: string;
  starting: string;
  closing: string;
  offline: string;
  players: string;
  crashed: string;
  empty: string;
}

export const DEFAULT_DISCORD_EMBED_THEME: DiscordEmbedTheme = {
  online: '#00f5a0',
  starting: '#ff7b00',
  closing: '#ffd60a',
  offline: '#ff2e63',
  players: '#00d9ff',
  crashed: '#d90429',
  empty: '#8b5cf6',
};

export interface GlobalRuntimeConfig {
  rootDir: string;
  profilesDir: string;
  crashLogsDir: string;
  enableDiscordBot: boolean;
  discordToken: string;
  discordAdminRoleIds: string[];
  discordAdminUserIds: string[];
  discordEmbedTheme: DiscordEmbedTheme;
  enableAgentServer: boolean;
  agentHost: string;
  agentPort: number;
  agentPairingKey: string;
  pollIntervalMs: number;
  autoCheckUpdates: boolean;
  updateRepo: string;
  githubUpdateToken: string;
}

export function sanitizeHexColor(raw: unknown, fallback: string): string {
  const str = String(raw ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(str)) {
    return `#${str.toLowerCase()}`;
  }
  return fallback;
}

export function sanitizeDiscordEmbedTheme(
  raw?: Partial<Record<keyof DiscordEmbedTheme, unknown>>
): DiscordEmbedTheme {
  return {
    online: sanitizeHexColor(raw?.online, DEFAULT_DISCORD_EMBED_THEME.online),
    starting: sanitizeHexColor(raw?.starting, DEFAULT_DISCORD_EMBED_THEME.starting),
    closing: sanitizeHexColor(raw?.closing, DEFAULT_DISCORD_EMBED_THEME.closing),
    offline: sanitizeHexColor(raw?.offline, DEFAULT_DISCORD_EMBED_THEME.offline),
    players: sanitizeHexColor(raw?.players, DEFAULT_DISCORD_EMBED_THEME.players),
    crashed: sanitizeHexColor(raw?.crashed, DEFAULT_DISCORD_EMBED_THEME.crashed),
    empty: sanitizeHexColor(raw?.empty, DEFAULT_DISCORD_EMBED_THEME.empty),
  };
}

const VALID_ADAPTERS: ReadonlySet<AdapterKind> = new Set([
  'minecraft',
  'palworld',
  'terraria',
  'valheim',
  'satisfactory',
  '7dtd',
  'factorio',
  'generic',
]);

const DEFAULT_ADAPTER_PORT: Record<AdapterKind, number> = {
  minecraft: 25565,
  palworld: 8211,
  terraria: 7777,
  valheim: 2456,
  satisfactory: 7777,
  '7dtd': 26900,
  factorio: 34197,
  generic: 8211,
};
const DEFAULT_CHANNEL_NAMES = (id: string): Record<ServerLifecycleState, string> => ({
  online: `🟢開-${id}`,
  starting: `🟠啟動中-${id}`,
  closing: `🟡關閉中-${id}`,
  offline: `🔴關-${id}`,
});

export function loadEnvFile(rootDir: string): Record<string, string> {
  const envPath = path.join(rootDir, '.env');
  const parsed: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    const result = dotenv.config({ path: envPath, override: true });
    if (result.parsed) {
      Object.assign(parsed, result.parsed);
    }
  }
  return parsed;
}

export function updateEnvValues(rootDir: string, updates: Record<string, string>): void {
  const envPath = path.join(rootDir, '.env');
  let lines: string[] = [];
  if (fs.existsSync(envPath)) {
    lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
  }

  const remaining = new Map<string, string>(Object.entries(updates));
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return line;
    const key = trimmed.slice(0, eqIdx).trim();
    if (remaining.has(key)) {
      const value = remaining.get(key) ?? '';
      remaining.delete(key);
      process.env[key] = value;
      return `${key}=${formatEnvValue(value)}`;
    }
    return line;
  });

  for (const [key, value] of remaining.entries()) {
    process.env[key] = value;
    nextLines.push(`${key}=${formatEnvValue(value)}`);
  }

  fs.writeFileSync(envPath, nextLines.join('\n').replace(/\n+$/, '\n'), 'utf-8');
}

function formatEnvValue(value: string): string {
  if (/[\s#"'`]/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function generatePairingKey(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  const pick = (i: number) => chars[bytes[i]! % chars.length]!;
  return `${pick(0)}${pick(1)}${pick(2)}${pick(3)}-${pick(4)}${pick(5)}${pick(6)}${pick(7)}`;
}

export function ensureAgentPairingKey(rootDir: string, forceRegenerate = false): string {
  loadEnvFile(rootDir);
  const existing = (process.env.AGENT_PAIRING_KEY || '').trim();
  if (existing && !forceRegenerate) {
    return existing;
  }
  const next = generatePairingKey();
  updateEnvValues(rootDir, { AGENT_PAIRING_KEY: next });
  return next;
}

export function loadGlobalConfig(rootDir: string): GlobalRuntimeConfig {
  loadEnvFile(rootDir);
  const agentPortRaw = Number(process.env.AGENT_PORT || 3456);
  const agentPort =
    Number.isInteger(agentPortRaw) && agentPortRaw >= 1 && agentPortRaw <= 65535
      ? agentPortRaw
      : 3456;
  return {
    rootDir,
    profilesDir: path.join(rootDir, 'profiles'),
    crashLogsDir: path.join(rootDir, 'crash-logs'),
    enableDiscordBot: process.env.ENABLE_DISCORD_BOT !== 'false',
    discordToken: process.env.DISCORD_TOKEN || '',
    discordAdminRoleIds: parseCsvList(process.env.DISCORD_ADMIN_ROLE_IDS),
    discordAdminUserIds: parseCsvList(process.env.DISCORD_ADMIN_USER_IDS),
    discordEmbedTheme: sanitizeDiscordEmbedTheme({
      online: process.env.DISCORD_COLOR_ONLINE,
      starting: process.env.DISCORD_COLOR_STARTING,
      closing: process.env.DISCORD_COLOR_CLOSING,
      offline: process.env.DISCORD_COLOR_OFFLINE,
      players: process.env.DISCORD_COLOR_PLAYERS,
      crashed: process.env.DISCORD_COLOR_CRASHED,
      empty: process.env.DISCORD_COLOR_EMPTY,
    }),
    enableAgentServer: process.env.ENABLE_AGENT_SERVER !== 'false',
    agentHost: (process.env.AGENT_HOST || '0.0.0.0').trim() || '0.0.0.0',
    agentPort,
    agentPairingKey: (process.env.AGENT_PAIRING_KEY || '').trim(),
    pollIntervalMs: Math.max(3000, Number(process.env.STATUS_POLL_INTERVAL_MS || 5000)),
    autoCheckUpdates: process.env.AUTO_CHECK_UPDATES !== 'false',
    updateRepo: (process.env.UPDATE_REPO || 'QWQOUOT485/game-server-manager').trim(),
    githubUpdateToken: (process.env.GITHUB_UPDATE_TOKEN || '').trim(),
  };
}

export function validateProfile(raw: unknown, fileLabel = 'profile'): ServerProfile {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`${fileLabel}: profile must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  const id = String(obj.id || '').trim();
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(`${fileLabel}: invalid profile "id" (only letters, numbers, -, _)`);
  }
  const name = String(obj.name || id).trim();
  const adapter = String(obj.adapter || 'generic') as AdapterKind;
  if (!VALID_ADAPTERS.has(adapter)) {
    throw new Error(`${fileLabel}: unsupported adapter "${adapter}"`);
  }

  const launchRaw = (obj.launch ?? {}) as Record<string, unknown>;
  const networkRaw = (obj.network ?? {}) as Record<string, unknown>;
  const backupRaw = (obj.backup ?? {}) as Record<string, unknown>;
  const discordRaw = obj.discord as Record<string, unknown> | undefined;
  const schedulesRaw = (obj.schedules ?? {}) as Record<string, unknown>;
  const steamRaw = obj.steamUpdate as Record<string, unknown> | undefined;
  const smartOpsRaw = obj.smartOps as Record<string, unknown> | undefined;
  const publicInfoRaw = obj.publicInfo as Record<string, unknown> | undefined;

  const channelNamesRaw = (discordRaw?.channelNames ?? {}) as Record<string, unknown>;
  const defaults = DEFAULT_CHANNEL_NAMES(id);

  const broadcasts = Array.isArray(schedulesRaw.broadcasts)
    ? schedulesRaw.broadcasts
        .filter((b): b is Record<string, unknown> => !!b && typeof b === 'object')
        .map((b) => ({
          cron: String(b.cron || '').trim(),
          message: String(b.message || '').trim(),
        }))
        .filter((b) => b.cron && b.message)
    : [];

  return {
    id,
    name,
    adapter,
    enabled: obj.enabled !== false,
    publicVisible: obj.publicVisible !== false,
    launch: {
      workingDir: String(launchRaw.workingDir || ''),
      executable: String(launchRaw.executable || ''),
      args: Array.isArray(launchRaw.args) ? launchRaw.args.map(String) : [],
      startupTimeoutSec: Math.max(15, Number(launchRaw.startupTimeoutSec || 180)),
      shutdownTimeoutSec: Math.max(15, Number(launchRaw.shutdownTimeoutSec || 120)),
    },
    network: {
      host: String(networkRaw.host || '127.0.0.1'),
      port: Number(networkRaw.port || DEFAULT_ADAPTER_PORT[adapter]),
      protocol: networkRaw.protocol === 'udp' ? 'udp' : 'tcp',
    },
    adapterOptions:
      obj.adapterOptions && typeof obj.adapterOptions === 'object'
        ? (obj.adapterOptions as Record<string, unknown>)
        : {},
    backup: {
      enabled: backupRaw.enabled === true,
      sourceDirs: Array.isArray(backupRaw.sourceDirs) ? backupRaw.sourceDirs.map(String) : [],
      outputDir: String(backupRaw.outputDir || ''),
      maxKeep: Math.max(1, Number(backupRaw.maxKeep || 10)),
      backupBeforeShutdown: backupRaw.backupBeforeShutdown === true,
      cronSchedule: backupRaw.cronSchedule ? String(backupRaw.cronSchedule).trim() : '',
    },
    discord: discordRaw
      ? {
          statusChannelId: discordRaw.statusChannelId ? String(discordRaw.statusChannelId).trim() : '',
          announceChannelId: discordRaw.announceChannelId ? String(discordRaw.announceChannelId).trim() : '',
          channelNames: {
            online: String(channelNamesRaw.online || defaults.online),
            starting: String(channelNamesRaw.starting || defaults.starting),
            closing: String(channelNamesRaw.closing || defaults.closing),
            offline: String(channelNamesRaw.offline || defaults.offline),
          },
          notifyOnStart: discordRaw.notifyOnStart !== false,
          notifyOnShutdown: discordRaw.notifyOnShutdown !== false,
          notifyOnCrash: discordRaw.notifyOnCrash !== false,
        }
      : undefined,
    schedules: {
      autoSaveIntervalMin: Math.max(0, Math.floor(Number(schedulesRaw.autoSaveIntervalMin || 0))),
      restartCron: schedulesRaw.restartCron ? String(schedulesRaw.restartCron).trim() : '',
      restartCountdownSec: Math.max(5, Math.floor(Number(schedulesRaw.restartCountdownSec || 60))),
      restartMessage: String(
        schedulesRaw.restartMessage || '排程自動重啟，請盡快下線保存進度'
      ).trim(),
      backupOnlyWhenOnline: schedulesRaw.backupOnlyWhenOnline !== false,
      broadcasts,
    },
    quickCommands: Array.isArray(obj.quickCommands)
      ? sanitizeQuickCommands(obj.quickCommands)
      : getDefaultQuickCommands(adapter),
    ...(steamRaw && typeof steamRaw === 'object'
      ? {
          steamUpdate: {
            enabled: steamRaw.enabled === true,
            appId: String(steamRaw.appId || '').trim(),
            ...(steamRaw.branch ? { branch: String(steamRaw.branch).trim() } : {}),
            ...(steamRaw.installDir ? { installDir: String(steamRaw.installDir).trim() } : {}),
            backupBeforeUpdate: steamRaw.backupBeforeUpdate !== false,
            validate: steamRaw.validate === true,
            ...(steamRaw.steamCmdPath ? { steamCmdPath: String(steamRaw.steamCmdPath).trim() } : {}),
          },
        }
      : {}),
    ...(smartOpsRaw && typeof smartOpsRaw === 'object'
      ? {
          smartOps: {
            autoRestartOnCrash: smartOpsRaw.autoRestartOnCrash === true,
            maxCrashRestarts: Math.max(1, Math.floor(Number(smartOpsRaw.maxCrashRestarts || 3))),
            crashWindowMin: Math.max(1, Math.floor(Number(smartOpsRaw.crashWindowMin || 10))),
            idleShutdownMin: Math.max(0, Math.floor(Number(smartOpsRaw.idleShutdownMin || 0))),
            allowDiscordWakeStart: smartOpsRaw.allowDiscordWakeStart === true,
            alertMemoryThresholdMB: Math.max(0, Math.floor(Number(smartOpsRaw.alertMemoryThresholdMB || 0))),
            alertLatencyThresholdMs: Math.max(0, Math.floor(Number(smartOpsRaw.alertLatencyThresholdMs || 0))),
            alertDiskMinFreeGB: Math.max(0, Number(smartOpsRaw.alertDiskMinFreeGB || 0)),
          },
        }
      : {}),
    ...(publicInfoRaw && typeof publicInfoRaw === 'object'
      ? {
          publicInfo: {
            ...(publicInfoRaw.connectAddress
              ? { connectAddress: String(publicInfoRaw.connectAddress).trim() }
              : {}),
            ...(publicInfoRaw.modpackUrl ? { modpackUrl: String(publicInfoRaw.modpackUrl).trim() } : {}),
            ...(publicInfoRaw.modpackLabel
              ? { modpackLabel: String(publicInfoRaw.modpackLabel).trim() }
              : {}),
          },
        }
      : {}),
  };
}

export function loadProfiles(profilesDir: string): ServerProfile[] {
  if (!fs.existsSync(profilesDir)) {
    fs.mkdirSync(profilesDir, { recursive: true });
    return [];
  }

  const files = fs
    .readdirSync(profilesDir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.example.json'))
    .sort();

  const profiles: ServerProfile[] = [];
  for (const file of files) {
    const fullPath = path.join(profilesDir, file);
    try {
      const content = fs.readFileSync(fullPath, 'utf-8');
      const parsed = JSON.parse(content);
      profiles.push(validateProfile(parsed, file));
    } catch (err) {
      console.error(`[ConfigLoader] Failed to load profile ${file}:`, err);
    }
  }
  return profiles;
}

export function saveProfile(profilesDir: string, profile: ServerProfile): ServerProfile {
  const validated = validateProfile(profile, `${profile.id}.json`);
  fs.mkdirSync(profilesDir, { recursive: true });
  const target = path.join(profilesDir, `${validated.id}.json`);
  fs.writeFileSync(target, `${JSON.stringify(validated, null, 2)}\n`, 'utf-8');
  return validated;
}

export function deleteProfileFile(profilesDir: string, profileId: string): boolean {
  const target = path.join(profilesDir, `${profileId}.json`);
  if (fs.existsSync(target)) {
    fs.unlinkSync(target);
    return true;
  }
  return false;
}
