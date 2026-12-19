import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import type { AdapterKind, ModDistributionTag, ServerLifecycleState, ServerProfile } from '../types/server.js';
import { normalizeLocaleSetting, type LocaleSetting } from '../i18n/index.js';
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
  discordLocale: LocaleSetting;
  discordAdminRoleIds: string[];
  discordAdminUserIds: string[];
  discordEmbedTheme: DiscordEmbedTheme;
  enableAgentServer: boolean;
  agentHost: string;
  agentPort: number;
  agentPairingKey: string;
  agentSecurityLock: boolean;
  agentTlsEnabled: boolean;
  agentDiscordStandby: boolean;
  pollIntervalMs: number;
  appLocale: LocaleSetting;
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

export const SENSITIVE_ENV_KEYS: ReadonlySet<string> = new Set([
  'DISCORD_TOKEN',
  'AGENT_PAIRING_KEY',
  'GITHUB_UPDATE_TOKEN',
  'SECRET_MC_RCON_PASSWORD',
  'SECRET_COBBLEMON_RCON_PASSWORD',
  'SECRET_PALWORLD_REST_PASSWORD',
]);

let globalSecretCipher: SecretCipher | null = null;

export function setGlobalSecretCipher(cipher: SecretCipher | null): void {
  globalSecretCipher = cipher;
}

export function loadEnvFile(rootDir: string): Record<string, string> {
  const envPath = path.join(rootDir, '.env');
  const parsed: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    const result = dotenv.config({ path: envPath, override: true });
    if (result.parsed) {
      for (const [k, v] of Object.entries(result.parsed)) {
        if (isEncryptedSecretValue(v)) {
          if (globalSecretCipher) {
            try {
              const plain = globalSecretCipher.decrypt(v);
              parsed[k] = plain;
              process.env[k] = plain;
              continue;
            } catch {
              console.warn(`[ConfigLoader] Failed to decrypt secret key "${k}" (clearing ciphertext from active env).`);
              parsed[k] = '';
              process.env[k] = '';
              continue;
            }
          }
        }
        parsed[k] = v;
      }
    }
  }
  return parsed;
}

import {
  isEncryptedSecretValue,
  isPathInside,
  isValidProfileId,
  parseValidPort,
  type SecretCipher,
} from '../utils/path.js';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function toFiniteNumber(raw: unknown, fallback: number, min?: number, max?: number): number {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return fallback;
  }
  const n = typeof raw === 'number' ? raw : Number(raw);
  let val = Number.isFinite(n) ? n : fallback;
  if (min !== undefined && val < min) val = min;
  if (max !== undefined && val > max) val = max;
  return val;
}

export function updateEnvValues(rootDir: string, updates: Record<string, string>): void {
  fs.mkdirSync(rootDir, { recursive: true });
  const envPath = path.join(rootDir, '.env');
  let lines: string[] = [];
  if (fs.existsSync(envPath)) {
    const raw = fs.readFileSync(envPath, 'utf-8');
    lines = raw ? raw.split(/\r?\n/) : [];
  }

  const remaining = new Map<string, string>(Object.entries(updates));
  const seenUpdated = new Set<string>();
  const nextLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      nextLines.push(line);
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      nextLines.push(line);
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    if (remaining.has(key)) {
      const value = remaining.get(key) ?? '';
      remaining.delete(key);
      seenUpdated.add(key);
      process.env[key] = value;
      const stored =
        globalSecretCipher && SENSITIVE_ENV_KEYS.has(key) && value && !isEncryptedSecretValue(value)
          ? globalSecretCipher.encrypt(value)
          : value;
      nextLines.push(`${key}=${formatEnvValue(stored)}`);
    } else if (seenUpdated.has(key)) {
      // Drop duplicate older occurrences so dotenv reads the updated value
      continue;
    } else {
      nextLines.push(line);
    }
  }

  for (const [key, value] of remaining.entries()) {
    process.env[key] = value;
    const stored =
      globalSecretCipher && SENSITIVE_ENV_KEYS.has(key) && value && !isEncryptedSecretValue(value)
        ? globalSecretCipher.encrypt(value)
        : value;
    nextLines.push(`${key}=${formatEnvValue(stored)}`);
  }

  const content = `${nextLines.join('\n').replace(/\n+$/, '')}\n`;
  const tmpPath = `${envPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, envPath);
}

function formatEnvValue(value: string): string {
  if (!value) return '';
  if (!/[\s#"'`\\]/.test(value)) {
    return value;
  }
  // Prefer single or backtick quotes so dotenv@16 preserves backslashes and double quotes literally
  if (!/[\r\n']/.test(value)) {
    return `'${value}'`;
  }
  if (!/[\r\n`]/.test(value)) {
    return `\`${value}\``;
  }
  return `"${value.replace(/\r?\n/g, '\\n').replace(/"/g, '')}"`;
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
  const bytes = crypto.randomBytes(16);
  const pick = (i: number) => chars[bytes[i]! % chars.length]!;
  return [
    `${pick(0)}${pick(1)}${pick(2)}${pick(3)}`,
    `${pick(4)}${pick(5)}${pick(6)}${pick(7)}`,
    `${pick(8)}${pick(9)}${pick(10)}${pick(11)}`,
    `${pick(12)}${pick(13)}${pick(14)}${pick(15)}`,
  ].join('-');
}

export interface NodeIdentity {
  nodeId: string;
  fingerprint: string;
}

export function ensureNodeIdentity(rootDir: string): NodeIdentity {
  const filePath = path.join(rootDir, 'data', 'node-identity.json');
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { nodeId?: string };
      if (raw.nodeId && /^[a-f0-9]{32}$/i.test(raw.nodeId)) {
        const nodeId = raw.nodeId.toLowerCase();
        const fingerprint = crypto
          .createHash('sha256')
          .update(nodeId)
          .digest('hex')
          .slice(0, 12)
          .toUpperCase()
          .replace(/(.{4})(?=.)/g, '$1-');
        return { nodeId, fingerprint };
      }
    }
  } catch {
    // Regenerate on corrupt file
  }
  const nodeId = crypto.randomBytes(16).toString('hex');
  const fingerprint = crypto
    .createHash('sha256')
    .update(nodeId)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase()
    .replace(/(.{4})(?=.)/g, '$1-');
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ nodeId, createdAt: new Date().toISOString() }, null, 2), 'utf-8');
  } catch {
    // ignore read-only dir error
  }
  return { nodeId, fingerprint };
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
    discordLocale: normalizeLocaleSetting(process.env.DISCORD_LOCALE),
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
    agentSecurityLock: process.env.AGENT_SECURITY_LOCK === 'true',
    agentTlsEnabled: process.env.AGENT_TLS_ENABLED === 'true',
    agentDiscordStandby: process.env.AGENT_DISCORD_STANDBY !== 'false',
    pollIntervalMs: toFiniteNumber(process.env.STATUS_POLL_INTERVAL_MS, 5000, 3000),
    appLocale: normalizeLocaleSetting(process.env.APP_LOCALE),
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

  const launchRaw = isPlainObject(obj.launch) ? obj.launch : {};
  const networkRaw = isPlainObject(obj.network) ? obj.network : {};
  const backupRaw = isPlainObject(obj.backup) ? obj.backup : {};
  const discordRaw = isPlainObject(obj.discord) ? obj.discord : undefined;
  const schedulesRaw = isPlainObject(obj.schedules) ? obj.schedules : {};
  const steamRaw = isPlainObject(obj.steamUpdate) ? obj.steamUpdate : undefined;
  const smartOpsRaw = isPlainObject(obj.smartOps) ? obj.smartOps : undefined;
  const publicInfoRaw = isPlainObject(obj.publicInfo) ? obj.publicInfo : undefined;
  const modSyncRaw = isPlainObject(obj.modSync) ? obj.modSync : undefined;

  const channelNamesRaw = isPlainObject(discordRaw?.channelNames) ? discordRaw.channelNames : {};
  const defaults = DEFAULT_CHANNEL_NAMES(id);

  const broadcasts = Array.isArray(schedulesRaw.broadcasts)
    ? schedulesRaw.broadcasts
        .filter((b): b is Record<string, unknown> => isPlainObject(b))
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
      startupTimeoutSec: toFiniteNumber(launchRaw.startupTimeoutSec, 180, 15),
      shutdownTimeoutSec: toFiniteNumber(launchRaw.shutdownTimeoutSec, 120, 15),
    },
    network: {
      host: String(networkRaw.host || '127.0.0.1').trim() || '127.0.0.1',
      port: parseValidPort(networkRaw.port, DEFAULT_ADAPTER_PORT[adapter]) ?? DEFAULT_ADAPTER_PORT[adapter],
      protocol: networkRaw.protocol === 'udp' ? 'udp' : 'tcp',
    },
    adapterOptions: isPlainObject(obj.adapterOptions) ? obj.adapterOptions : {},
    backup: {
      enabled: backupRaw.enabled === true,
      sourceDirs: Array.isArray(backupRaw.sourceDirs) ? backupRaw.sourceDirs.map(String) : [],
      outputDir: String(backupRaw.outputDir || ''),
      maxKeep: Math.floor(toFiniteNumber(backupRaw.maxKeep, 10, 1)),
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
      autoSaveIntervalMin: Math.floor(toFiniteNumber(schedulesRaw.autoSaveIntervalMin, 0, 0)),
      restartCron: schedulesRaw.restartCron ? String(schedulesRaw.restartCron).trim() : '',
      restartCountdownSec: Math.floor(toFiniteNumber(schedulesRaw.restartCountdownSec, 60, 5)),
      restartMessage: String(
        schedulesRaw.restartMessage || '排程自動重啟，請盡快下線保存進度'
      ).trim(),
      backupOnlyWhenOnline: schedulesRaw.backupOnlyWhenOnline !== false,
      broadcasts,
    },
    quickCommands: Array.isArray(obj.quickCommands)
      ? sanitizeQuickCommands(obj.quickCommands)
      : getDefaultQuickCommands(adapter),
    ...(steamRaw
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
    ...(smartOpsRaw
      ? {
          smartOps: {
            autoRestartOnCrash: smartOpsRaw.autoRestartOnCrash === true,
            maxCrashRestarts: Math.floor(toFiniteNumber(smartOpsRaw.maxCrashRestarts, 3, 1)),
            crashWindowMin: Math.floor(toFiniteNumber(smartOpsRaw.crashWindowMin, 10, 1)),
            idleShutdownMin: Math.floor(toFiniteNumber(smartOpsRaw.idleShutdownMin, 0, 0)),
            allowDiscordWakeStart: smartOpsRaw.allowDiscordWakeStart === true,
            alertMemoryThresholdMB: Math.floor(toFiniteNumber(smartOpsRaw.alertMemoryThresholdMB, 0, 0)),
            alertLatencyThresholdMs: Math.floor(toFiniteNumber(smartOpsRaw.alertLatencyThresholdMs, 0, 0)),
            alertDiskMinFreeGB: toFiniteNumber(smartOpsRaw.alertDiskMinFreeGB, 0, 0),
          },
        }
      : {}),
    ...(publicInfoRaw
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
    ...(modSyncRaw
      ? {
          modSync: sanitizeModSyncConfig(modSyncRaw),
        }
      : {}),
  };
}

function sanitizeModSyncConfig(raw: Record<string, unknown>): NonNullable<ServerProfile['modSync']> {
  let relativeDir: string | undefined;
  if (typeof raw.relativeDir === 'string') {
    const cleaned = raw.relativeDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (cleaned) {
      const hasTraversal = cleaned.split('/').some((seg) => seg === '..' || seg === '');
      const isAbs = /^[a-zA-Z]:/.test(cleaned) || path.isAbsolute(raw.relativeDir.trim());
      if (!hasTraversal && !isAbs) {
        relativeDir = cleaned;
      }
    }
  }
  let allowedExtensions: string[] | undefined;
  if (Array.isArray(raw.allowedExtensions)) {
    const exts = Array.from(
      new Set(
        raw.allowedExtensions
          .map((item) => String(item ?? '').trim().toLowerCase())
          .filter(Boolean)
          .map((ext) => (ext === '*' ? '*' : ext.startsWith('.') ? ext : `.${ext}`))
          .filter((ext) => ext === '*' || /^\.[a-z0-9]{1,12}$/.test(ext))
      )
    );
    if (exts.length > 0) allowedExtensions = exts;
  }
  let fileTags: Record<string, ModDistributionTag> | undefined;
  if (isPlainObject(raw.fileTags)) {
    const map: Record<string, ModDistributionTag> = {};
    for (const [k, v] of Object.entries(raw.fileTags)) {
      const trimmed = String(k || '').trim();
      const cleanKey = path.basename(trimmed);
      if (!cleanKey || cleanKey !== trimmed) continue;
      if (v === 'required' || v === 'server-only' || v === 'optional') {
        map[cleanKey] = v;
      }
    }
    if (Object.keys(map).length > 0) fileTags = map;
  }
  const publicBaseUrl =
    typeof raw.publicBaseUrl === 'string' && raw.publicBaseUrl.trim()
      ? raw.publicBaseUrl.trim().replace(/\/+$/, '')
      : undefined;
  const syncToken =
    typeof raw.syncToken === 'string' && raw.syncToken.trim()
      ? raw.syncToken.trim()
      : undefined;
  return {
    enabled: raw.enabled === true,
    ...(syncToken ? { syncToken } : {}),
    ...(relativeDir ? { relativeDir } : {}),
    ...(allowedExtensions ? { allowedExtensions } : {}),
    enableModrinthLookup: raw.enableModrinthLookup !== false,
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ...(fileTags ? { fileTags } : {}),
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

  const byId = new Map<string, { profile: ServerProfile; isCanonical: boolean }>();
  for (const file of files) {
    const fullPath = path.join(profilesDir, file);
    try {
      const content = fs.readFileSync(fullPath, 'utf-8');
      const parsed = JSON.parse(content);
      const profile = validateProfile(parsed, file);
      const isCanonical = file === `${profile.id}.json`;
      const prev = byId.get(profile.id);
      if (prev) {
        console.warn(`[ConfigLoader] Duplicate profile id "${profile.id}" found in ${file}`);
        if (!prev.isCanonical && isCanonical) {
          byId.set(profile.id, { profile, isCanonical });
        }
      } else {
        byId.set(profile.id, { profile, isCanonical });
      }
    } catch (err) {
      console.error(`[ConfigLoader] Failed to load profile ${file}:`, err);
    }
  }
  return Array.from(byId.values()).map((entry) => entry.profile);
}

export function saveProfile(profilesDir: string, profile: ServerProfile): ServerProfile {
  const validated = validateProfile(profile, `${profile.id}.json`);
  fs.mkdirSync(profilesDir, { recursive: true });
  const target = path.join(profilesDir, `${validated.id}.json`);
  fs.writeFileSync(target, `${JSON.stringify(validated, null, 2)}\n`, 'utf-8');
  return validated;
}

export function deleteProfileFile(profilesDir: string, profileId: string): boolean {
  if (!isValidProfileId(profileId)) {
    throw new Error(`無效的設定檔 ID: ${profileId}`);
  }
  const target = path.resolve(profilesDir, `${profileId}.json`);
  if (!isPathInside(target, profilesDir, false)) {
    throw new Error(`不安全的設定檔路徑: ${profileId}`);
  }
  if (fs.existsSync(target)) {
    fs.unlinkSync(target);
    return true;
  }
  return false;
}
