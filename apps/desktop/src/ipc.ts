import fs from 'node:fs';
import path from 'node:path';
import { app, dialog, ipcMain, shell } from 'electron';
import { getLocalIpv4Interfaces, readMinecraftPlayerLists, type LanDiscoveryService } from '@gsm/adapters';
import {
  parseRemoteServerId,
  type AgentServer,
  type RemoteNodeManager,
} from '@gsm/agent-protocol';
import {
  AppUpdater,
  clearAppRuntimeLogs,
  DEFAULT_APP_LOG_KEEP,
  deleteLogFile,
  deleteMod,
  detectSteamCmd,
  encodeSyncInviteCode,
  ensureAgentPairingKey,
  generateSyncToken,
  getDefaultModLocation,
  getDefaultQuickCommands,
  importMods,
  listAppRuntimeLogs,
  listLogFiles,
  listMods,
  loadGlobalConfig,
  normalizeLocaleSetting,
  readLogFile,
  readRawLogFileBytes,
  readServerProperties,
  resolveAllowedModExtensions,
  resolveLocale,
  resolveModsDir,
  sanitizeDiscordEmbedTheme,
  sleep,
  stripDisabledSuffix,
  toggleMod,
  updateEnvValues,
  writeServerProperties,
  type AdapterKind,
  type DiscordEmbedTheme,
  type DownloadedUpdateInfo,
  type InstallMode,
  type Locale,
  type LocaleSetting,
  type ModDistributionTag,
  type ModSyncProfileConfig,
  type Scheduler,
  type ServerManager,
  type ServerProfile,
  type StopOptions,
  type UpdateCheckResult,
} from '@gsm/core';
import {
  fetchDiscordBotProfile,
  updateDiscordBotProfile,
  type DiscordBotAppearanceUpdate,
  type DiscordBotService,
} from '@gsm/discord-bot';

export type PlayerActionKind =
  | 'kick'
  | 'whitelist_add'
  | 'whitelist_remove'
  | 'op'
  | 'deop'
  | 'ban'
  | 'pardon';

export interface GlobalSettingsPayload {
  enableAgentServer: boolean;
  agentHost: string;
  agentPort: number;
  agentPairingKey?: string;
  agentTlsEnabled?: boolean;
  enableDiscordBot: boolean;
  discordToken: string;
  discordLocale?: LocaleSetting;
  discordAdminUserIds: string;
  discordAdminRoleIds: string;
  discordEmbedTheme?: Partial<DiscordEmbedTheme>;
  secretMcRcon: string;
  secretPalworldRest: string;
  appLocale?: LocaleSetting;
  autoCheckUpdates?: boolean;
  updateRepo?: string;
  githubUpdateToken?: string;
}

export interface IpcDeps {
  rootDir: string;
  appLogsDir: string;
  getActiveAppLogPath: () => string;
  manager: ServerManager;
  scheduler: Scheduler;
  updater: AppUpdater;
  lanDiscovery: LanDiscoveryService;
  remoteNodes: RemoteNodeManager;
  currentVersion: string;
  installMode: InstallMode;
  getLastUpdateCheck: () => UpdateCheckResult | null;
  setLastUpdateCheck: (res: UpdateCheckResult) => void;
  quitAndInstallUpdate: (downloaded: DownloadedUpdateInfo) => Promise<void>;
  sendToRenderer: (channel: string, payload: unknown) => void;
  getDiscordBot: () => DiscordBotService | null;
  getAgentServer: () => AgentServer | null;
  getServiceStatusPayload: () => unknown;
  syncIntegrations: () => Promise<void>;
  getActiveLocale?: () => Locale;
  setLocaleSetting?: (setting: LocaleSetting) => void;
  refreshTray: () => void;
}

function buildPlayerListsPayload(manager: ServerManager, profileId: string) {
  const profile = manager.getProfile(profileId);
  if (!profile) {
    throw new Error(`找不到伺服器設定檔: ${profileId}`);
  }
  const snap = manager.getSnapshot(profileId);
  const lists =
    profile.adapter === 'minecraft'
      ? readMinecraftPlayerLists(profile.launch.workingDir)
      : { whitelist: [], ops: [], banned: [] };
  return {
    adapter: profile.adapter,
    onlinePlayers: snap?.players ?? [],
    ...lists,
  };
}

function buildPlayerCommand(action: PlayerActionKind, playerName: string, reason?: string): string {
  const cleanName = String(playerName || '').replace(/[\r\n]/g, '').trim();
  if (!cleanName || /\s/.test(cleanName)) {
    throw new Error('請輸入有效的玩家名稱（不可包含空白）');
  }
  const cleanReason = String(reason || '').replace(/[\r\n]/g, '').trim();

  switch (action) {
    case 'kick':
      return cleanReason ? `kick ${cleanName} ${cleanReason}` : `kick ${cleanName}`;
    case 'whitelist_add':
      return `whitelist add ${cleanName}`;
    case 'whitelist_remove':
      return `whitelist remove ${cleanName}`;
    case 'op':
      return `op ${cleanName}`;
    case 'deop':
      return `deop ${cleanName}`;
    case 'ban':
      return cleanReason ? `ban ${cleanName} ${cleanReason}` : `ban ${cleanName}`;
    case 'pardon':
      return `pardon ${cleanName}`;
    default:
      throw new Error(`不支援的操作: ${String(action)}`);
  }
}

function sanitizePathSegment(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

function formatLocalLogStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function resolvePulledLogsDir(
  rootDir: string,
  remoteNodes: RemoteNodeManager,
  profileId?: string
): string {
  const base = path.join(rootDir, 'remote-logs');
  if (!profileId) return base;
  const remote = parseRemoteServerId(profileId);
  if (remote) {
    const nodeLabel =
      remoteNodes.getNodeStatuses().find((n) => n.id === remote.nodeId)?.name || remote.nodeId;
    return path.join(
      base,
      sanitizePathSegment(nodeLabel, remote.nodeId),
      sanitizePathSegment(remote.profileId, 'server')
    );
  }
  return path.join(base, 'local', sanitizePathSegment(profileId, 'server'));
}

function buildPulledLogFilename(rawName: string): string {
  const safe = sanitizePathSegment(path.basename(rawName || 'server.log'), 'server.log');
  if (safe.toLowerCase() === 'latest.log') {
    return `latest_${formatLocalLogStamp()}.log`;
  }
  return safe;
}

export function registerIpcHandlers(deps: IpcDeps): void {
  const { rootDir, manager, scheduler, remoteNodes } = deps;

  ipcMain.handle('gsm:getInitialState', () => ({
    profiles: manager.getProfiles(),
    snapshots: manager.getSnapshots(false),
    nodes: remoteNodes.getNodeStatuses(),
    remoteServers: remoteNodes.getRemoteServers(),
    services: deps.getServiceStatusPayload(),
    locale: deps.getActiveLocale ? deps.getActiveLocale() : resolveLocale(loadGlobalConfig(rootDir).appLocale, app.getLocale()),
    rootDir,
  }));

  ipcMain.handle('gsm:getLocale', () =>
    deps.getActiveLocale ? deps.getActiveLocale() : resolveLocale(loadGlobalConfig(rootDir).appLocale, app.getLocale())
  );

  ipcMain.handle('gsm:setLocale', (_evt, raw: string) => {
    const setting = normalizeLocaleSetting(raw);
    updateEnvValues(rootDir, { APP_LOCALE: setting });
    deps.setLocaleSetting?.(setting);
    return resolveLocale(setting, app.getLocale());
  });

  ipcMain.handle('gsm:getConsoleHistory', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.getConsoleHistory(remote.nodeId, remote.profileId);
    return manager.getConsoleHistory(profileId);
  });

  ipcMain.handle('gsm:listBackups', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.listBackups(remote.nodeId, remote.profileId);
    return manager.listBackups(profileId);
  });

  ipcMain.handle('gsm:getPlayerLists', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.getPlayerLists(remote.nodeId, remote.profileId);
    return buildPlayerListsPayload(manager, profileId);
  });

  ipcMain.handle(
    'gsm:runPlayerAction',
    async (_evt, profileId: string, action: PlayerActionKind, playerName: string, reason?: string) => {
      const remote = parseRemoteServerId(profileId);
      if (remote) {
        return remoteNodes.runPlayerAction(remote.nodeId, remote.profileId, action, playerName, reason);
      }
      const cmd = buildPlayerCommand(action, playerName, reason);
      await manager.sendCommand(profileId, cmd);
      await sleep(400);
      return buildPlayerListsPayload(manager, profileId);
    }
  );

  ipcMain.handle('gsm:getGlobalSettings', () => {
    const fresh = loadGlobalConfig(rootDir);
    return {
      enableAgentServer: fresh.enableAgentServer,
      agentHost: fresh.agentHost,
      agentPort: fresh.agentPort,
      agentPairingKey: fresh.agentPairingKey || ensureAgentPairingKey(rootDir, false),
      agentTlsEnabled: fresh.agentTlsEnabled,
      enableDiscordBot: fresh.enableDiscordBot,
      discordToken: fresh.discordToken,
      discordLocale: fresh.discordLocale,
      discordAdminUserIds: fresh.discordAdminUserIds.join(','),
      discordAdminRoleIds: fresh.discordAdminRoleIds.join(','),
      discordEmbedTheme: fresh.discordEmbedTheme,
      secretMcRcon:
        process.env.SECRET_MC_RCON_PASSWORD || process.env.SECRET_COBBLEMON_RCON_PASSWORD || '',
      secretPalworldRest: process.env.SECRET_PALWORLD_REST_PASSWORD || '',
      appLocale: fresh.appLocale,
      autoCheckUpdates: fresh.autoCheckUpdates,
      updateRepo: fresh.updateRepo,
      githubUpdateToken: fresh.githubUpdateToken,
    };
  });

  ipcMain.handle('gsm:getLoginItemSetting', () => app.getLoginItemSettings().openAtLogin);

  ipcMain.handle('gsm:setLoginItemSetting', (_evt, enabled: boolean) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle('gsm:startServer', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.startServer(remote.nodeId, remote.profileId);
    return manager.startServer(profileId);
  });

  ipcMain.handle('gsm:stopServer', (_evt, profileId: string, options?: StopOptions) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.stopServer(remote.nodeId, remote.profileId, options);
    return manager.stopServer(profileId, options);
  });

  ipcMain.handle(
    'gsm:restartServer',
    (_evt, profileId: string, options?: Omit<StopOptions, 'isRestart'>) => {
      const remote = parseRemoteServerId(profileId);
      if (remote) return remoteNodes.restartServer(remote.nodeId, remote.profileId, options);
      return manager.restartServer(profileId, options);
    }
  );

  ipcMain.handle('gsm:saveWorld', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.saveWorld(remote.nodeId, remote.profileId);
    return manager.saveWorld(profileId);
  });

  ipcMain.handle('gsm:sendCommand', (_evt, profileId: string, command: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.sendCommand(remote.nodeId, remote.profileId, command);
    return manager.sendCommand(profileId, command);
  });

  ipcMain.handle('gsm:getDefaultQuickCommands', (_evt, adapter: AdapterKind) =>
    getDefaultQuickCommands(adapter)
  );

  ipcMain.handle('gsm:runQuickCommand', async (_evt, profileId: string, lines: string[]) => {
    const cleanLines = (Array.isArray(lines) ? lines : [])
      .map((l) => String(l || '').trim())
      .filter(Boolean);
    if (cleanLines.length === 0) return 0;

    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.runQuickCommand(remote.nodeId, remote.profileId, cleanLines);

    for (let i = 0; i < cleanLines.length; i += 1) {
      await manager.sendCommand(profileId, cleanLines[i]!);
      if (i < cleanLines.length - 1) {
        await sleep(150);
      }
    }
    return cleanLines.length;
  });

  ipcMain.handle('gsm:broadcast', (_evt, profileId: string, message: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.broadcast(remote.nodeId, remote.profileId, message);
    return manager.broadcast(profileId, message);
  });

  ipcMain.handle('gsm:createBackup', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.createBackup(remote.nodeId, remote.profileId);
    return manager.createBackup(profileId, 'manual');
  });

  ipcMain.handle('gsm:deleteBackup', (_evt, profileId: string, fileName: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.deleteBackup(remote.nodeId, remote.profileId, fileName);
    return manager.deleteBackup(profileId, fileName);
  });

  ipcMain.handle(
    'gsm:openFolder',
    async (
      _evt,
      target: { kind: 'root' | 'backups' | 'mods' | 'remoteLogs' | 'appLogs'; profileId?: string } | string
    ) => {
      let resolved = '';
      if (target && typeof target === 'object') {
        if (target.kind === 'root') {
          resolved = rootDir;
        } else if (target.kind === 'backups' && target.profileId) {
          if (parseRemoteServerId(target.profileId)) return false;
          const profile = manager.getProfile(target.profileId);
          if (!profile) return false;
          resolved =
            manager.backups.resolveOutputDir(profile) || path.join(rootDir, 'backups', profile.id);
          fs.mkdirSync(resolved, { recursive: true });
        } else if (target.kind === 'mods' && target.profileId) {
          if (parseRemoteServerId(target.profileId)) return false;
          const profile = manager.getProfile(target.profileId);
          if (!profile?.launch?.workingDir) return false;
          resolved = resolveModsDir(profile.launch.workingDir, {
            adapter: profile.adapter,
            modSync: profile.modSync,
          });
          fs.mkdirSync(resolved, { recursive: true });
        } else if (target.kind === 'remoteLogs') {
          resolved = resolvePulledLogsDir(rootDir, remoteNodes, target.profileId);
          fs.mkdirSync(resolved, { recursive: true });
        } else if (target.kind === 'appLogs') {
          resolved = deps.appLogsDir;
          fs.mkdirSync(resolved, { recursive: true });
        }
      }
      if (!resolved) {
        throw new Error('不允許開啟未授權的資料夾路徑');
      }
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        return false;
      }
      return (await shell.openPath(resolved)) === '';
    }
  );

  ipcMain.handle('gsm:openExternalUrl', async (_evt, url: string) => {
    let parsed: URL;
    try {
      parsed = new URL(String(url || ''));
    } catch {
      throw new Error('無效的網址格式');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`不允許開啟非 HTTP/HTTPS 協定：${parsed.protocol}`);
    }
    await shell.openExternal(parsed.toString());
    return true;
  });

  ipcMain.handle('gsm:upsertProfile', async (_evt, profile: ServerProfile) => {
    const remote = parseRemoteServerId(profile.id);
    if (remote) {
      const cleaned = { ...(profile as ServerProfile & { _remoteNode?: unknown }) };
      delete cleaned._remoteNode;
      const saved = await remoteNodes.upsertProfile(remote.nodeId, { ...cleaned, id: remote.profileId });
      void deps.getDiscordBot()?.syncProfileChannel(saved.id, false);
      return saved;
    }
    const saved = manager.upsertProfile(profile);
    scheduler.reloadProfiles();
    deps.getAgentServer()?.notifyProfilesChanged();
    void deps.getDiscordBot()?.syncProfileChannel(saved.id, false);
    deps.refreshTray();
    if (saved.enabled) {
      void manager.pollAllServers();
    }
    return saved;
  });

  ipcMain.handle(
    'gsm:deleteProfile',
    (_evt, profileId: string, options?: { deleteFiles?: boolean }) => {
      const deleteFiles = Boolean(options?.deleteFiles);
      const remote = parseRemoteServerId(profileId);
      if (remote) {
        return remoteNodes.deleteProfile(remote.nodeId, remote.profileId, { deleteFiles });
      }
      const ok = manager.removeProfile(profileId, { deleteFiles });
      scheduler.reloadProfiles();
      deps.getAgentServer()?.notifyProfilesChanged();
      deps.refreshTray();
      return ok;
    }
  );

  ipcMain.handle('gsm:testDiscordChannelSync', async (_evt, profileId: string) => {
    const bot = deps.getDiscordBot();
    if (!bot) {
      return {
        ok: false,
        error:
          deps.getActiveLocale?.() === 'en'
            ? 'Discord bot is not running. Enable it in Global Settings and configure a valid token first.'
            : 'Discord 機器人未啟動，請先到「全域整合設定」啟用並填入有效 Token',
      };
    }
    return bot.syncProfileChannel(profileId, true);
  });

  ipcMain.handle('gsm:updateGlobalSettings', async (_evt, settings: GlobalSettingsPayload) => {
    const updates: Record<string, string> = {
      ENABLE_AGENT_SERVER: settings.enableAgentServer ? 'true' : 'false',
      AGENT_HOST: settings.agentHost || '0.0.0.0',
      AGENT_PORT: String(settings.agentPort || 3456),
      ...(settings.agentPairingKey !== undefined
        ? { AGENT_PAIRING_KEY: String(settings.agentPairingKey || '').trim() }
        : {}),
      ...(settings.agentTlsEnabled !== undefined
        ? { AGENT_TLS_ENABLED: settings.agentTlsEnabled ? 'true' : 'false' }
        : {}),
      ENABLE_DISCORD_BOT: settings.enableDiscordBot ? 'true' : 'false',
      DISCORD_TOKEN: settings.discordToken || '',
      DISCORD_ADMIN_USER_IDS: settings.discordAdminUserIds || '',
      DISCORD_ADMIN_ROLE_IDS: settings.discordAdminRoleIds || '',
      SECRET_MC_RCON_PASSWORD: settings.secretMcRcon || '',
      SECRET_PALWORLD_REST_PASSWORD: settings.secretPalworldRest || '',
    };
    if (process.env.SECRET_COBBLEMON_RCON_PASSWORD !== undefined) {
      updates.SECRET_COBBLEMON_RCON_PASSWORD = settings.secretMcRcon || '';
    }
    if (settings.discordEmbedTheme) {
      const theme = sanitizeDiscordEmbedTheme(settings.discordEmbedTheme);
      updates.DISCORD_COLOR_ONLINE = theme.online;
      updates.DISCORD_COLOR_STARTING = theme.starting;
      updates.DISCORD_COLOR_CLOSING = theme.closing;
      updates.DISCORD_COLOR_OFFLINE = theme.offline;
      updates.DISCORD_COLOR_PLAYERS = theme.players;
      updates.DISCORD_COLOR_CRASHED = theme.crashed;
      updates.DISCORD_COLOR_EMPTY = theme.empty;
    }
    if (settings.discordLocale !== undefined) {
      updates.DISCORD_LOCALE = normalizeLocaleSetting(settings.discordLocale);
    }
    if (settings.appLocale !== undefined) {
      const nextAppLocale = normalizeLocaleSetting(settings.appLocale);
      updates.APP_LOCALE = nextAppLocale;
      deps.setLocaleSetting?.(nextAppLocale);
    }
    if (settings.autoCheckUpdates !== undefined) {
      updates.AUTO_CHECK_UPDATES = settings.autoCheckUpdates ? 'true' : 'false';
    }
    if (settings.updateRepo !== undefined) {
      updates.UPDATE_REPO = String(settings.updateRepo || '').trim() || 'QWQOUOT485/game-server-manager';
    }
    if (settings.githubUpdateToken !== undefined) {
      updates.GITHUB_UPDATE_TOKEN = String(settings.githubUpdateToken || '').trim();
    }

    updateEnvValues(rootDir, updates);
    await deps.syncIntegrations();
    return deps.getServiceStatusPayload();
  });

  ipcMain.handle('gsm:regenerateAgentKey', () => {
    const next = ensureAgentPairingKey(rootDir, true);
    deps.getAgentServer()?.setPairingKey(next);
    deps.refreshTray();
    return next;
  });

  // ---- Discord Bot Appearance ----
  ipcMain.handle('gsm:getDiscordBotProfile', async (_evt, tokenOverride?: string) => {
    const token = (tokenOverride || loadGlobalConfig(rootDir).discordToken || '').trim();
    if (!token) {
      return { ok: false, error: '尚未設定 Discord Bot Token' };
    }
    try {
      const profile = await fetchDiscordBotProfile(token);
      return { ok: true, profile };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'gsm:updateDiscordBotProfile',
    async (_evt, update: DiscordBotAppearanceUpdate, tokenOverride?: string) => {
      const token = (tokenOverride || loadGlobalConfig(rootDir).discordToken || '').trim();
      if (!token) {
        return { ok: false, error: '尚未設定 Discord Bot Token' };
      }
      try {
        const profile = await updateDiscordBotProfile(token, update);
        return { ok: true, profile };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  ipcMain.handle('gsm:pickImageDataUri', async () => {
    const result = await dialog.showOpenDialog({
      title: '選擇圖片檔案',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }
    const filePath = result.filePaths[0]!;
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
    };
    const mime = mimeMap[ext];
    const isEn = deps.getActiveLocale?.() === 'en';
    if (!mime) {
      return {
        ok: false,
        error: isEn ? 'Only PNG, JPG, WEBP, or GIF images are supported.' : '僅支援 PNG、JPG、WEBP 或 GIF 圖片',
      };
    }
    const buf = fs.readFileSync(filePath);
    if (buf.byteLength > 8 * 1024 * 1024) {
      return {
        ok: false,
        error: isEn
          ? 'Image exceeds Discord size limit (max 8 MB).'
          : '圖片大小超過 Discord 限制（上限 8 MB）',
      };
    }
    return {
      ok: true,
      fileName: path.basename(filePath),
      dataUri: `data:${mime};base64,${buf.toString('base64')}`,
    };
  });

  // ---- server.properties / Mods / Logs ----
  ipcMain.handle('gsm:readServerProperties', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.readServerProperties(remote.nodeId, remote.profileId);
    const profile = manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    return readServerProperties(profile.launch.workingDir);
  });

  ipcMain.handle(
    'gsm:writeServerProperties',
    (_evt, profileId: string, updates: Record<string, string>) => {
      const remote = parseRemoteServerId(profileId);
      if (remote) return remoteNodes.writeServerProperties(remote.nodeId, remote.profileId, updates);
      const profile = manager.getProfile(profileId);
      if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
      const result = writeServerProperties(profile.launch.workingDir, updates);
      let syncedNetworkPort: number | undefined;
      if (profile.adapter === 'minecraft' && result.changedKeys.includes('server-port')) {
        const parsedPort = Number.parseInt(String(updates['server-port'] ?? '').trim(), 10);
        if (
          Number.isInteger(parsedPort) &&
          parsedPort >= 1 &&
          parsedPort <= 65535 &&
          parsedPort !== profile.network.port
        ) {
          manager.upsertProfile({
            ...profile,
            network: { ...profile.network, port: parsedPort },
          });
          syncedNetworkPort = parsedPort;
        }
      }
      return {
        ...result,
        ...(syncedNetworkPort !== undefined ? { syncedNetworkPort } : {}),
      };
    }
  );

  const buildModSyncInfoPayload = (profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    const profile = remote
      ? remoteNodes.getRemoteProfile(remote.nodeId, remote.profileId)
      : manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    const defaults = getDefaultModLocation(profile.adapter);
    const agentStatus = deps.getAgentServer()?.getStatus();
    const firstIp = getLocalIpv4Interfaces()[0]?.address || '127.0.0.1';
    const scheme = agentStatus?.tlsEnabled ? 'https' : 'http';
    const port = agentStatus?.port || loadGlobalConfig(rootDir).agentPort || 3456;
    const suggestedBaseUrl = `${scheme}://${firstIp}:${port}`;
    const modSync: ModSyncProfileConfig = profile.modSync || { enabled: false };
    const effectiveUrl = (modSync.publicBaseUrl || suggestedBaseUrl).replace(/\/+$/, '');
    const inviteCode =
      modSync.enabled && modSync.syncToken
        ? encodeSyncInviteCode({
            v: 1,
            name: profile.name,
            url: effectiveUrl,
            profileId,
            token: modSync.syncToken,
            ...(agentStatus?.tlsEnabled && agentStatus.tlsFingerprint
              ? { tlsFingerprint: agentStatus.tlsFingerprint }
              : {}),
          })
        : '';
    return {
      profileId,
      isRemote: Boolean(remote),
      adapter: profile.adapter,
      defaultDir: defaults.relativeDir,
      defaultExtensions: defaults.allowedExtensions,
      modSync,
      suggestedBaseUrl,
      tlsEnabled: Boolean(agentStatus?.tlsEnabled),
      tlsFingerprint: agentStatus?.tlsFingerprint || '',
      inviteCode,
    };
  };

  ipcMain.handle('gsm:listMods', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.listMods(remote.nodeId, remote.profileId);
    const profile = manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    return listMods(profile.launch.workingDir, {
      adapter: profile.adapter,
      modSync: profile.modSync,
    });
  });

  ipcMain.handle('gsm:toggleMod', (_evt, profileId: string, fileName: string, enable: boolean) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.toggleMod(remote.nodeId, remote.profileId, fileName, enable);
    const profile = manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    return toggleMod(profile.launch.workingDir, fileName, enable, {
      adapter: profile.adapter,
      modSync: profile.modSync,
    });
  });

  const importOrUploadMods = async (profileId: string, sourcePaths: string[]) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) {
      const imported: string[] = [];
      const skipped: string[] = [];
      const errors: string[] = [];
      for (const src of sourcePaths) {
        try {
          const uploaded = await remoteNodes.uploadMod(remote.nodeId, remote.profileId, src);
          imported.push(uploaded.fileName);
        } catch (err) {
          skipped.push(path.basename(src || '') || src);
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (imported.length === 0 && errors.length > 0) {
        throw new Error(errors[0]!);
      }
      return { imported, skipped, errors, remote: true };
    }
    const profile = manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    return {
      ...importMods(profile.launch.workingDir, sourcePaths, {
        adapter: profile.adapter,
        modSync: profile.modSync,
      }),
      errors: [] as string[],
      remote: false,
    };
  };

  ipcMain.handle('gsm:importMods', (_evt, profileId: string, sourcePaths: string[]) => {
    return importOrUploadMods(profileId, sourcePaths);
  });

  ipcMain.handle('gsm:pickModFiles', async (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    const profile = remote
      ? remoteNodes.getRemoteProfile(remote.nodeId, remote.profileId)
      : manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    const allowedExts = resolveAllowedModExtensions({
      adapter: profile.adapter,
      modSync: profile.modSync,
    });
    const filters = allowedExts.includes('*')
      ? [{ name: 'All Files', extensions: ['*'] }]
      : [
          {
            name: `Mod Files (${allowedExts.join(', ')})`,
            extensions: allowedExts.map((e) => e.replace(/^\./, '')),
          },
          { name: 'All Files', extensions: ['*'] },
        ];
    const result = await dialog.showOpenDialog({
      title: '選擇要安裝／上傳的模組檔案',
      properties: ['openFile', 'multiSelections'],
      filters,
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, imported: [], skipped: [], errors: [], remote: Boolean(remote) };
    }
    return {
      canceled: false,
      ...(await importOrUploadMods(profileId, result.filePaths)),
    };
  });

  ipcMain.handle('gsm:deleteMod', (_evt, profileId: string, fileName: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.deleteMod(remote.nodeId, remote.profileId, fileName);
    const profile = manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    return deleteMod(profile.launch.workingDir, fileName, {
      adapter: profile.adapter,
      modSync: profile.modSync,
    });
  });

  ipcMain.handle(
    'gsm:setModDistributionTag',
    async (_evt, profileId: string, fileName: string, tag: ModDistributionTag) => {
      const remote = parseRemoteServerId(profileId);
      if (remote) {
        return remoteNodes.setModDistributionTag(remote.nodeId, remote.profileId, fileName, tag);
      }
      const profile = manager.getProfile(profileId);
      if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
      if (tag !== 'required' && tag !== 'server-only' && tag !== 'optional') {
        throw new Error('無效的分發標籤');
      }
      const cleanName = stripDisabledSuffix(path.basename(String(fileName || '').trim()));
      const current = profile.modSync || { enabled: false };
      const nextTags: Record<string, ModDistributionTag> = { ...(current.fileTags || {}) };
      if (tag === 'required') {
        delete nextTags[cleanName];
      } else {
        nextTags[cleanName] = tag;
      }
      const saved = manager.upsertProfile({
        ...profile,
        modSync: {
          ...current,
          fileTags: nextTags,
        },
      });
      deps.getAgentServer()?.notifyProfilesChanged();
      return saved.modSync;
    }
  );

  ipcMain.handle('gsm:getModSyncInfo', (_evt, profileId: string) => {
    return buildModSyncInfoPayload(profileId);
  });

  ipcMain.handle(
    'gsm:updateModSyncConfig',
    async (
      _evt,
      profileId: string,
      patch: Partial<ModSyncProfileConfig> & { regenerateToken?: boolean }
    ) => {
      const remote = parseRemoteServerId(profileId);
      if (remote) {
        await remoteNodes.updateModSyncConfig(remote.nodeId, remote.profileId, patch);
        return buildModSyncInfoPayload(profileId);
      }
      const profile = manager.getProfile(profileId);
      if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
      const current = profile.modSync || { enabled: false };
      const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
      const shouldRegen = Boolean(patch.regenerateToken) || (enabled && !current.syncToken);
      const nextToken = shouldRegen ? generateSyncToken() : current.syncToken;
      manager.upsertProfile({
        ...profile,
        modSync: {
          ...current,
          enabled,
          syncToken: nextToken,
          relativeDir:
            patch.relativeDir !== undefined
              ? String(patch.relativeDir || '').trim() || undefined
              : current.relativeDir,
          allowedExtensions:
            patch.allowedExtensions !== undefined
              ? patch.allowedExtensions.length > 0
                ? patch.allowedExtensions
                : undefined
              : current.allowedExtensions,
          enableModrinthLookup:
            patch.enableModrinthLookup !== undefined
              ? Boolean(patch.enableModrinthLookup)
              : current.enableModrinthLookup !== false,
          publicBaseUrl:
            patch.publicBaseUrl !== undefined
              ? String(patch.publicBaseUrl || '').trim().replace(/\/+$/, '') || undefined
              : current.publicBaseUrl,
        },
      });
      deps.getAgentServer()?.notifyProfilesChanged();
      return buildModSyncInfoPayload(profileId);
    }
  );

  ipcMain.handle('gsm:announceModUpdate', async (_evt, profileId: string, note?: string) => {
    const bot = deps.getDiscordBot();
    if (!bot) {
      return {
        ok: false,
        error:
          deps.getActiveLocale?.() === 'en'
            ? 'Discord bot is not running. Enable it in Global Settings first.'
            : 'Discord 機器人尚未啟動，請先到「全域整合設定」啟用並填入 Token',
      };
    }
    const remote = parseRemoteServerId(profileId);
    const listRes = remote
      ? await remoteNodes.listMods(remote.nodeId, remote.profileId)
      : (() => {
          const p = manager.getProfile(profileId);
          if (!p) throw new Error(`找不到伺服器設定檔: ${profileId}`);
          return listMods(p.launch.workingDir, { adapter: p.adapter, modSync: p.modSync });
        })();
    const profile = remote
      ? remoteNodes.getRemoteProfile(remote.nodeId, remote.profileId)
      : manager.getProfile(profileId);
    const totalEnabled = (listRes.mods as Array<{ enabled?: boolean }>).filter((m) => m?.enabled !== false).length;
    return bot.announceModUpdate(profileId, {
      totalEnabled,
      note: String(note || '').trim() || undefined,
      syncEnabled: Boolean(profile?.modSync?.enabled),
    });
  });

  ipcMain.handle('gsm:listLogFiles', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.listLogFiles(remote.nodeId, remote.profileId);
    const profile = manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    const crashLogsDir = loadGlobalConfig(rootDir).crashLogsDir;
    return listLogFiles(profile.launch.workingDir, crashLogsDir);
  });

  ipcMain.handle(
    'gsm:readLogFile',
    (
      _evt,
      profileId: string,
      filePath: string,
      opts?: { errorsOnly?: boolean; search?: string; maxLines?: number }
    ) => {
      const remote = parseRemoteServerId(profileId);
      if (remote) return remoteNodes.readLogFile(remote.nodeId, remote.profileId, filePath, opts);
      const profile = manager.getProfile(profileId);
      if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
      const crashLogsDir = loadGlobalConfig(rootDir).crashLogsDir;
      const allowedDirs = [
        path.join(profile.launch.workingDir, 'logs'),
        path.join(profile.launch.workingDir, 'crash-reports'),
        crashLogsDir,
      ].filter(Boolean);
      return readLogFile(filePath, allowedDirs, opts);
    }
  );

  ipcMain.handle(
    'gsm:downloadLogFile',
    async (
      _evt,
      profileId: string,
      filePath: string,
      mode: 'auto' | 'saveAs' = 'auto'
    ) => {
      const remote = parseRemoteServerId(profileId);
      let fileName = '';
      let buffer: Buffer;
      if (remote) {
        const res = await remoteNodes.downloadLogFile(remote.nodeId, remote.profileId, filePath);
        fileName = res.fileName;
        buffer = res.buffer;
      } else {
        const profile = manager.getProfile(profileId);
        if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
        const crashLogsDir = loadGlobalConfig(rootDir).crashLogsDir;
        const allowedDirs = [
          path.join(profile.launch.workingDir, 'logs'),
          path.join(profile.launch.workingDir, 'crash-reports'),
          crashLogsDir,
        ].filter(Boolean);
        const raw = readRawLogFileBytes(filePath, allowedDirs);
        fileName = raw.fileName;
        buffer = raw.buffer;
      }

      const safeName = sanitizePathSegment(path.basename(fileName || 'server.log'), 'server.log');
      if (mode === 'saveAs') {
        const res = await dialog.showSaveDialog({
          title:
            deps.getActiveLocale?.() === 'en' ? 'Save Log File' : '另存伺服器日誌檔案',
          defaultPath: path.join(resolvePulledLogsDir(rootDir, remoteNodes, profileId), safeName),
        });
        if (res.canceled || !res.filePath) {
          return { canceled: true };
        }
        fs.mkdirSync(path.dirname(res.filePath), { recursive: true });
        fs.writeFileSync(res.filePath, buffer);
        return {
          canceled: false,
          savedPath: res.filePath,
          dirPath: path.dirname(res.filePath),
          fileName: path.basename(res.filePath),
          sizeBytes: buffer.byteLength,
        };
      }

      const dirPath = resolvePulledLogsDir(rootDir, remoteNodes, profileId);
      fs.mkdirSync(dirPath, { recursive: true });
      const outName = buildPulledLogFilename(safeName);
      const savedPath = path.join(dirPath, outName);
      fs.writeFileSync(savedPath, buffer);
      return {
        canceled: false,
        savedPath,
        dirPath,
        fileName: outName,
        sizeBytes: buffer.byteLength,
      };
    }
  );

  ipcMain.handle('gsm:pullLatestLog', async (_evt, profileId: string, count = 3) => {
    const limit = Math.max(1, Math.min(10, Math.floor(Number(count) || 3)));
    const remote = parseRemoteServerId(profileId);
    let files: Array<{ name: string; filePath: string; source?: string }> = [];
    if (remote) {
      files = (await remoteNodes.listLogFiles(remote.nodeId, remote.profileId)) as Array<{
        name: string;
        filePath: string;
        source?: string;
      }>;
    } else {
      const profile = manager.getProfile(profileId);
      if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
      const crashLogsDir = loadGlobalConfig(rootDir).crashLogsDir;
      files = listLogFiles(profile.launch.workingDir, crashLogsDir);
    }

    const dirPath = resolvePulledLogsDir(rootDir, remoteNodes, profileId);
    fs.mkdirSync(dirPath, { recursive: true });

    const serverLogs = files.filter((f) => f.source === 'logs');
    const candidates = (serverLogs.length > 0 ? serverLogs : files).slice(0, limit);

    if (candidates.length > 0) {
      const pulled: Array<{ savedPath: string; fileName: string; sizeBytes: number }> = [];
      let lastErr: unknown = null;
      const localProfile = remote ? null : manager.getProfile(profileId);
      const crashLogsDir = remote ? '' : loadGlobalConfig(rootDir).crashLogsDir;
      const localAllowedDirs = localProfile
        ? [
            path.join(localProfile.launch.workingDir, 'logs'),
            path.join(localProfile.launch.workingDir, 'crash-reports'),
            crashLogsDir,
          ].filter(Boolean)
        : [];

      for (const item of candidates) {
        if (!item?.filePath) continue;
        try {
          let fileName = '';
          let buffer: Buffer;
          if (remote) {
            const res = await remoteNodes.downloadLogFile(
              remote.nodeId,
              remote.profileId,
              item.filePath
            );
            fileName = res.fileName;
            buffer = res.buffer;
          } else {
            const raw = readRawLogFileBytes(item.filePath, localAllowedDirs);
            fileName = raw.fileName;
            buffer = raw.buffer;
          }
          const outName = buildPulledLogFilename(fileName || item.name);
          const savedPath = path.join(dirPath, outName);
          fs.writeFileSync(savedPath, buffer);
          pulled.push({ savedPath, fileName: outName, sizeBytes: buffer.byteLength });
        } catch (err) {
          lastErr = err;
        }
      }

      if (pulled.length === 0) {
        throw lastErr instanceof Error ? lastErr : new Error('拉回日誌檔案失敗');
      }

      return {
        files: pulled,
        count: pulled.length,
        savedPath: pulled[0]!.savedPath,
        dirPath,
        fileName: pulled[0]!.fileName,
        sizeBytes: pulled.reduce((acc, f) => acc + f.sizeBytes, 0),
        source: 'file' as const,
      };
    }

    const history = remote
      ? await remoteNodes.getConsoleHistory(remote.nodeId, remote.profileId)
      : manager.getConsoleHistory(profileId);
    if (!history || history.length === 0) {
      throw new Error('目前尚無可拉回的日誌檔案或主控台紀錄');
    }
    const text = history.map((e) => `[${e.timestamp}] [${e.level}] ${e.line}`).join('\n') + '\n';
    const buffer = Buffer.from(text, 'utf-8');
    const outName = `console_${formatLocalLogStamp()}.log`;
    const savedPath = path.join(dirPath, outName);
    fs.writeFileSync(savedPath, buffer);
    return {
      files: [{ savedPath, fileName: outName, sizeBytes: buffer.byteLength }],
      count: 1,
      savedPath,
      dirPath,
      fileName: outName,
      sizeBytes: buffer.byteLength,
      source: 'console' as const,
    };
  });

  ipcMain.handle('gsm:deleteLogFile', (_evt, profileId: string, filePath: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.deleteServerLogFile(remote.nodeId, remote.profileId, filePath);
    const profile = manager.getProfile(profileId);
    if (!profile) throw new Error(`找不到伺服器設定檔: ${profileId}`);
    const crashLogsDir = loadGlobalConfig(rootDir).crashLogsDir;
    const allowedDirs = [
      path.join(profile.launch.workingDir, 'logs'),
      path.join(profile.launch.workingDir, 'crash-reports'),
      crashLogsDir,
    ].filter(Boolean);
    return deleteLogFile(filePath, allowedDirs);
  });

  ipcMain.handle('gsm:clearPulledLogs', (_evt, profileId?: string) => {
    const baseDir = path.resolve(path.join(rootDir, 'remote-logs'));
    const targetDir = path.resolve(resolvePulledLogsDir(rootDir, remoteNodes, profileId));
    if (targetDir !== baseDir && !targetDir.startsWith(`${baseDir}${path.sep}`)) {
      throw new Error('不允許清理未授權的日誌資料夾');
    }
    let deletedCount = 0;
    const walkClean = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkClean(full);
          try {
            if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
          } catch {
            // ignore
          }
        } else if (/\.(log|txt|gz)$/i.test(entry.name)) {
          try {
            fs.unlinkSync(full);
            deletedCount += 1;
          } catch {
            // ignore
          }
        }
      }
    };
    walkClean(targetDir);
    return { deletedCount };
  });

  ipcMain.handle('gsm:getAppLogsInfo', () => {
    const crashLogsDir = loadGlobalConfig(rootDir).crashLogsDir;
    const files = listAppRuntimeLogs(deps.appLogsDir, crashLogsDir);
    const totalBytes = files.reduce((acc, f) => acc + (f.sizeBytes || 0), 0);
    return {
      logDir: deps.appLogsDir,
      maxKeep: DEFAULT_APP_LOG_KEEP,
      files,
      count: files.length,
      totalBytes,
    };
  });

  ipcMain.handle('gsm:clearAppLogs', () => {
    const crashLogsDir = loadGlobalConfig(rootDir).crashLogsDir;
    return clearAppRuntimeLogs(deps.appLogsDir, {
      activeLogPath: deps.getActiveAppLogPath(),
      crashLogsDir,
    });
  });

  ipcMain.handle('gsm:pullAgentAppLogs', async (_evt, nodeId: string, count = 5) => {
    const limit = Math.max(1, Math.min(10, Math.floor(Number(count) || 5)));
    const listed = await remoteNodes.listAgentAppLogs(nodeId);
    const candidates = listed.files.slice(0, limit);
    if (candidates.length === 0) {
      throw new Error('遠端 Agent 目前沒有可拉回的除錯日誌');
    }
    const nodeLabel = remoteNodes.getNodeStatuses().find((n) => n.id === nodeId)?.name || nodeId;
    const dirPath = path.join(
      rootDir,
      'remote-logs',
      sanitizePathSegment(nodeLabel, nodeId),
      'agent-debug'
    );
    fs.mkdirSync(dirPath, { recursive: true });
    const pulled: Array<{ savedPath: string; fileName: string; sizeBytes: number }> = [];
    for (const f of candidates) {
      const dl = await remoteNodes.downloadAgentAppLog(nodeId, f.filePath);
      const outName = sanitizePathSegment(path.basename(dl.fileName || f.name), 'agent.log');
      const savedPath = path.join(dirPath, outName);
      fs.writeFileSync(savedPath, dl.buffer);
      pulled.push({ savedPath, fileName: outName, sizeBytes: dl.buffer.byteLength });
    }
    return { count: pulled.length, dirPath, files: pulled };
  });

  ipcMain.handle('gsm:clearAgentAppLogs', (_evt, nodeId: string) =>
    remoteNodes.clearAgentAppLogs(nodeId)
  );

  // ---- Telemetry & Player Stats ----
  ipcMain.handle('gsm:getMetricsHistory', async (_evt, profileId: string, rangeHours: 1 | 24 = 1) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) {
      const data = await remoteNodes.getTelemetry(remote.nodeId, remote.profileId, rangeHours);
      return data.metrics;
    }
    return manager.telemetry.getMetricsHistory(profileId, rangeHours);
  });

  ipcMain.handle('gsm:getPlayerStats', async (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) {
      const data = await remoteNodes.getTelemetry(remote.nodeId, remote.profileId, 24);
      return data.playerStats;
    }
    return manager.telemetry.getPlayerStats(profileId, 100);
  });

  // ---- SteamCMD Detection & Update ----
  ipcMain.handle('gsm:detectSteamCmd', (_evt, customPath?: string, profileId?: string) => {
    const remote = profileId ? parseRemoteServerId(profileId) : null;
    if (remote) {
      return remoteNodes.detectSteamCmd(remote.nodeId, customPath);
    }
    return detectSteamCmd(rootDir, customPath);
  });

  ipcMain.handle('gsm:runSteamUpdate', (_evt, profileId: string) => {
    const remote = parseRemoteServerId(profileId);
    if (remote) return remoteNodes.runSteamUpdate(remote.nodeId, remote.profileId);
    return manager.runSteamUpdate(profileId);
  });

  // ---- App Auto-Updater ----
  ipcMain.handle('gsm:getAppUpdateState', () => {
    const fresh = loadGlobalConfig(rootDir);
    return {
      currentVersion: deps.currentVersion,
      installMode: deps.installMode,
      lastCheck: deps.getLastUpdateCheck(),
      updateRepo: fresh.updateRepo,
      autoCheckUpdates: fresh.autoCheckUpdates,
      hasRunningServers: manager.hasRunningManagedServers(),
    };
  });

  ipcMain.handle('gsm:checkForUpdates', async () => {
    try {
      const fresh = loadGlobalConfig(rootDir);
      deps.updater.updateSettings(fresh.updateRepo, fresh.githubUpdateToken);
      const result = await deps.updater.checkForUpdates({
        currentVersion: deps.currentVersion,
        installMode: deps.installMode,
        includeSkipped: true,
      });
      deps.setLastUpdateCheck(result);
      return {
        ok: true,
        result,
        hasRunningServers: manager.hasRunningManagedServers(),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('gsm:downloadAndInstallUpdate', async () => {
    try {
      const fresh = loadGlobalConfig(rootDir);
      deps.updater.updateSettings(fresh.updateRepo, fresh.githubUpdateToken);
      const cached = deps.getLastUpdateCheck();
      const check =
        cached?.hasUpdate
          ? cached
          : await deps.updater.checkForUpdates({
              currentVersion: deps.currentVersion,
              installMode: deps.installMode,
              includeSkipped: true,
            });
      deps.setLastUpdateCheck(check);

      if (!check.hasUpdate) {
        return { ok: false, error: '目前已是最新版本，無需更新' };
      }

      const updatesBase = path.join(app.getPath('userData'), 'updates');
      fs.mkdirSync(updatesBase, { recursive: true });
      const workDir = fs.mkdtempSync(path.join(updatesBase, 'upd-'));
      const downloaded = await deps.updater.downloadUpdateAsset(check, workDir, (evt) => {
        deps.sendToRenderer('gsm:updateProgress', evt);
      });

      if (deps.installMode === 'dev') {
        return {
          ok: true,
          devMode: true,
          filePath: downloaded.filePath,
          sha256: downloaded.sha256,
        };
      }

      deps.sendToRenderer('gsm:updateProgress', {
        stage: 'installing',
        percent: 100,
        transferredBytes: downloaded.sizeBytes,
        totalBytes: downloaded.sizeBytes,
        message:
          deps.getActiveLocale?.() === 'en'
            ? 'Closing app and applying latest update...'
            : '正在關閉應用程式並套用最新版本...',
      });
      setTimeout(() => {
        void deps.quitAndInstallUpdate(downloaded);
      }, 250);

      return { ok: true, installing: true, filePath: downloaded.filePath };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('gsm:skipUpdateVersion', (_evt, version: string) => {
    deps.updater.skipVersion(version);
    return true;
  });

  // ---- LAN Cross-PC Discovery & Cybercafe Node Management ----
  ipcMain.handle('gsm:getLanDiscovery', () => deps.lanDiscovery.getSnapshot());

  ipcMain.handle('gsm:scanLanSubnet', (_evt, ports?: number[]) =>
    deps.lanDiscovery.scanSubnet(ports)
  );

  ipcMain.handle('gsm:probeLanHost', (_evt, host: string, port?: number) =>
    deps.lanDiscovery.probeRemoteHost(host, port)
  );

  ipcMain.handle('gsm:getNodes', () => ({
    nodes: remoteNodes.getNodeStatuses(),
    remoteServers: remoteNodes.getRemoteServers(),
  }));

  ipcMain.handle(
    'gsm:addNode',
    (_evt, payload: { name?: string; host: string; port?: number; pairingKey: string }) =>
      remoteNodes.addNode(payload)
  );

  ipcMain.handle('gsm:disconnectNode', (_evt, nodeId: string) => remoteNodes.disconnectNode(nodeId));

  ipcMain.handle('gsm:removeNode', (_evt, nodeId: string) => remoteNodes.removeNode(nodeId));

  ipcMain.handle('gsm:reconnectNode', (_evt, nodeId: string) => {
    remoteNodes.reconnectNode(nodeId);
    return true;
  });

  ipcMain.handle('gsm:shutdownAllOnNode', (_evt, nodeId: string, countdownSec?: number) =>
    remoteNodes.shutdownAllOnNode(nodeId, countdownSec)
  );

  ipcMain.handle('gsm:shutdownAllNodes', (_evt, countdownSec?: number) =>
    remoteNodes.shutdownAllNodes(countdownSec)
  );

  ipcMain.handle(
    'gsm:importLanServer',
    (
      _evt,
      target: { host: string; port: number; name?: string; adapter?: AdapterKind }
    ) => {
      const host = String(target.host || '').trim();
      const port = Number.parseInt(String(target.port || 25565), 10);
      if (!host) throw new Error('無效的遠端主機位址');
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('無效的連接埠');
      }
      const slugHost = host.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
      const id = `lan-${slugHost || 'remote'}-${port}`;
      const adapter: AdapterKind = target.adapter || 'minecraft';
      const displayName = String(target.name || `${host}:${port}`).trim();
      const saved = manager.upsertProfile({
        id,
        name: displayName,
        adapter,
        enabled: true,
        publicVisible: false,
        launch: {
          workingDir: '',
          executable: '',
          args: [],
          startupTimeoutSec: 180,
          shutdownTimeoutSec: 120,
        },
        network: {
          host,
          port,
          protocol: 'tcp',
        },
        adapterOptions: {},
        backup: {
          enabled: false,
          sourceDirs: [],
          outputDir: '',
          maxKeep: 5,
          backupBeforeShutdown: false,
        },
      });
      scheduler.reloadProfiles();
      deps.refreshTray();
      void manager.pollAllServers();
      return saved;
    }
  );
}
