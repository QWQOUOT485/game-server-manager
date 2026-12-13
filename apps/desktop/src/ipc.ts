import fs from 'node:fs';
import { app, ipcMain, shell } from 'electron';
import { readMinecraftPlayerLists } from '@gsm/adapters';
import {
  getDefaultQuickCommands,
  loadGlobalConfig,
  sleep,
  updateEnvValues,
  type AdapterKind,
  type Scheduler,
  type ServerManager,
  type ServerProfile,
  type StopOptions,
} from '@gsm/core';
import type { DiscordBotService } from '@gsm/discord-bot';

export type PlayerActionKind =
  | 'kick'
  | 'whitelist_add'
  | 'whitelist_remove'
  | 'op'
  | 'deop'
  | 'ban'
  | 'pardon';

export interface GlobalSettingsPayload {
  enableStatusWeb: boolean;
  statusWebHost: string;
  statusWebPort: number;
  enableDiscordBot: boolean;
  discordToken: string;
  discordAdminUserIds: string;
  discordAdminRoleIds: string;
  secretMcRcon: string;
  secretPalworldRest: string;
}

export interface IpcDeps {
  rootDir: string;
  manager: ServerManager;
  scheduler: Scheduler;
  getDiscordBot: () => DiscordBotService | null;
  getServiceStatusPayload: () => unknown;
  syncIntegrations: () => Promise<void>;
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

export function registerIpcHandlers(deps: IpcDeps): void {
  const { rootDir, manager, scheduler } = deps;

  ipcMain.handle('gsm:getInitialState', () => ({
    profiles: manager.getProfiles(),
    snapshots: manager.getSnapshots(false),
    services: deps.getServiceStatusPayload(),
    rootDir,
  }));

  ipcMain.handle('gsm:getConsoleHistory', (_evt, profileId: string) =>
    manager.getConsoleHistory(profileId)
  );

  ipcMain.handle('gsm:listBackups', (_evt, profileId: string) =>
    manager.listBackups(profileId)
  );

  ipcMain.handle('gsm:getPlayerLists', (_evt, profileId: string) =>
    buildPlayerListsPayload(manager, profileId)
  );

  ipcMain.handle(
    'gsm:runPlayerAction',
    async (_evt, profileId: string, action: PlayerActionKind, playerName: string, reason?: string) => {
      const cmd = buildPlayerCommand(action, playerName, reason);
      await manager.sendCommand(profileId, cmd);
      await sleep(400);
      return buildPlayerListsPayload(manager, profileId);
    }
  );

  ipcMain.handle('gsm:getGlobalSettings', () => {
    const fresh = loadGlobalConfig(rootDir);
    return {
      enableStatusWeb: fresh.enableStatusWeb,
      statusWebHost: fresh.statusWebHost,
      statusWebPort: fresh.statusWebPort,
      enableDiscordBot: fresh.enableDiscordBot,
      discordToken: fresh.discordToken,
      discordAdminUserIds: fresh.discordAdminUserIds.join(','),
      discordAdminRoleIds: fresh.discordAdminRoleIds.join(','),
      secretMcRcon:
        process.env.SECRET_MC_RCON_PASSWORD || process.env.SECRET_COBBLEMON_RCON_PASSWORD || '',
      secretPalworldRest: process.env.SECRET_PALWORLD_REST_PASSWORD || '',
    };
  });

  ipcMain.handle('gsm:getLoginItemSetting', () => app.getLoginItemSettings().openAtLogin);

  ipcMain.handle('gsm:setLoginItemSetting', (_evt, enabled: boolean) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle('gsm:startServer', (_evt, profileId: string) => manager.startServer(profileId));
  ipcMain.handle('gsm:stopServer', (_evt, profileId: string, options?: StopOptions) =>
    manager.stopServer(profileId, options)
  );
  ipcMain.handle(
    'gsm:restartServer',
    (_evt, profileId: string, options?: Omit<StopOptions, 'isRestart'>) =>
      manager.restartServer(profileId, options)
  );
  ipcMain.handle('gsm:saveWorld', (_evt, profileId: string) => manager.saveWorld(profileId));
  ipcMain.handle('gsm:sendCommand', (_evt, profileId: string, command: string) =>
    manager.sendCommand(profileId, command)
  );
  ipcMain.handle('gsm:getDefaultQuickCommands', (_evt, adapter: AdapterKind) =>
    getDefaultQuickCommands(adapter)
  );
  ipcMain.handle('gsm:runQuickCommand', async (_evt, profileId: string, lines: string[]) => {
    const cleanLines = (Array.isArray(lines) ? lines : [])
      .map((l) => String(l || '').trim())
      .filter(Boolean);
    if (cleanLines.length === 0) return 0;

    for (let i = 0; i < cleanLines.length; i += 1) {
      await manager.sendCommand(profileId, cleanLines[i]!);
      if (i < cleanLines.length - 1) {
        await sleep(150);
      }
    }
    return cleanLines.length;
  });
  ipcMain.handle('gsm:broadcast', (_evt, profileId: string, message: string) =>
    manager.broadcast(profileId, message)
  );
  ipcMain.handle('gsm:createBackup', (_evt, profileId: string) =>
    manager.createBackup(profileId, 'manual')
  );
  ipcMain.handle('gsm:deleteBackup', (_evt, profileId: string, fileName: string) =>
    manager.deleteBackup(profileId, fileName)
  );

  ipcMain.handle('gsm:openFolder', async (_evt, targetPath: string) => {
    if (!targetPath) return false;
    fs.mkdirSync(targetPath, { recursive: true });
    return (await shell.openPath(targetPath)) === '';
  });

  ipcMain.handle('gsm:openExternalUrl', async (_evt, url: string) => {
    await shell.openExternal(url);
    return true;
  });

  ipcMain.handle('gsm:upsertProfile', (_evt, profile: ServerProfile) => {
    const saved = manager.upsertProfile(profile);
    scheduler.reloadProfiles();
    void deps.getDiscordBot()?.syncProfileChannel(saved.id, false);
    deps.refreshTray();
    return saved;
  });

  ipcMain.handle('gsm:deleteProfile', (_evt, profileId: string) => {
    const ok = manager.removeProfile(profileId);
    scheduler.reloadProfiles();
    deps.refreshTray();
    return ok;
  });

  ipcMain.handle('gsm:testDiscordChannelSync', async (_evt, profileId: string) => {
    const bot = deps.getDiscordBot();
    if (!bot) {
      return {
        ok: false,
        error: 'Discord 機器人未啟動，請先到「全域整合設定」啟用並填入有效 Token',
      };
    }
    return bot.syncProfileChannel(profileId, true);
  });

  ipcMain.handle('gsm:updateGlobalSettings', async (_evt, settings: GlobalSettingsPayload) => {
    const updates: Record<string, string> = {
      ENABLE_STATUS_WEB: settings.enableStatusWeb ? 'true' : 'false',
      STATUS_WEB_HOST: settings.statusWebHost || '0.0.0.0',
      STATUS_WEB_PORT: String(settings.statusWebPort || 3000),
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
    updateEnvValues(rootDir, updates);
    await deps.syncIntegrations();
    return deps.getServiceStatusPayload();
  });
}
