import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  shell,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import { createDefaultAdapters, readMinecraftPlayerLists } from '@gsm/adapters';
import {
  loadGlobalConfig,
  registerCrashGuard,
  Scheduler,
  ServerManager,
  updateEnvValues,
  type GlobalRuntimeConfig,
  type ServerLifecycleState,
  type ServerProfile,
  type StopOptions,
} from '@gsm/core';
import { DiscordBotService } from '@gsm/discord-bot';
import { StatusWebServer } from '@gsm/status-web';
import { getTrayIconForState } from './trayIcon.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.GSM_ROOT_DIR || path.resolve(__dirname, '../../..');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let config: GlobalRuntimeConfig = loadGlobalConfig(rootDir);
registerCrashGuard({ logDir: config.crashLogsDir, exitOnFatal: false });

const manager = new ServerManager(config);
for (const adapter of createDefaultAdapters()) {
  manager.registerAdapter(adapter);
}
const scheduler = new Scheduler(manager);

let statusWeb: StatusWebServer | null = null;
let discordBot: DiscordBotService | null = null;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let hasShownTrayHint = false;

function getServiceStatusPayload() {
  return {
    statusWeb: statusWeb
      ? statusWeb.getStatus()
      : { running: false, host: config.statusWebHost, port: config.statusWebPort },
    discordBot: discordBot ? discordBot.getStatus() : { running: false },
  };
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function computeAggregateState(): ServerLifecycleState {
  const snaps = manager.getSnapshots(false);
  if (snaps.some((s) => s.state === 'closing')) return 'closing';
  if (snaps.some((s) => s.state === 'starting')) return 'starting';
  if (snaps.some((s) => s.state === 'online')) return 'online';
  return 'offline';
}

function refreshTray(): void {
  if (!tray) return;
  const agg = computeAggregateState();
  tray.setImage(getTrayIconForState(agg));

  const snaps = manager.getSnapshots(false);
  const onlineCount = snaps.filter((s) => s.state === 'online').length;
  tray.setToolTip(`Game Server Manager (${onlineCount}/${snaps.length} 運行中)`);

  const serverSubmenus: MenuItemConstructorOptions[] = snaps.map((s) => ({
    label: `${stateEmoji(s.state)} ${s.name} (${s.playerCount}人)`,
    submenu: [
      {
        label: '開啟伺服器',
        enabled: s.state === 'offline',
        click: () => {
          void manager.startServer(s.profileId).catch((err) => showTrayError(err));
        },
      },
      {
        label: '立即存檔',
        enabled: s.state === 'online' || s.state === 'closing',
        click: () => {
          void manager.saveWorld(s.profileId).catch((err) => showTrayError(err));
        },
      },
      {
        label: '安全倒數關服 (30秒)',
        enabled: s.state === 'online' || s.state === 'starting',
        click: () => {
          void manager.stopServer(s.profileId, { countdownSec: 30 }).catch((err) => showTrayError(err));
        },
      },
    ],
  }));

  const webStatus = getServiceStatusPayload().statusWeb;
  const menu = Menu.buildFromTemplate([
    {
      label: '打開桌面管理視窗',
      click: () => showMainWindow(),
    },
    { type: 'separator' },
    ...(serverSubmenus.length > 0
      ? serverSubmenus
      : [{ label: '尚未設定任何伺服器', enabled: false }]),
    { type: 'separator' },
    {
      label: `開啟狀態查詢網頁 (Port ${webStatus.port})`,
      enabled: webStatus.running,
      click: () => {
        void shell.openExternal(`http://127.0.0.1:${webStatus.port}`);
      },
    },
    {
      label: '安全離開管理中心',
      click: () => void handleSafeQuit(),
    },
  ]);

  tray.setContextMenu(menu);
}

function stateEmoji(state: ServerLifecycleState): string {
  switch (state) {
    case 'online':
      return '🟢';
    case 'starting':
      return '🟠';
    case 'closing':
      return '🟡';
    default:
      return '🔴';
  }
}

function showTrayError(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (mainWindow && !mainWindow.isDestroyed()) {
    dialog.showErrorBox('操作失敗', msg);
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0e1117',
    title: 'Game Server Manager - 通用遊戲伺服器管理中心',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const distHtml = path.join(__dirname, 'renderer', 'index.html');
  const srcHtml = path.resolve(__dirname, '../src/renderer/index.html');
  const htmlPath = fs.existsSync(distHtml) ? distHtml : srcHtml;
  void mainWindow.loadFile(htmlPath);

  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow?.hide();
    if (!hasShownTrayHint && tray && process.platform === 'win32') {
      hasShownTrayHint = true;
      tray.displayBalloon({
        title: 'Game Server Manager 仍在背景運作',
        content: '視窗已縮小至右下角系統匣，遊戲伺服器與機器人不會中斷。右鍵圖示可隨時操作或安全離開。',
      });
    }
  });
}

async function handleSafeQuit(): Promise<void> {
  if (isQuitting) return;

  if (manager.hasRunningManagedServers()) {
    showMainWindow();
    const res = await dialog.showMessageBox(mainWindow!, {
      type: 'warning',
      buttons: ['安全存檔並關服後離開', '縮小至系統匣繼續背景運作', '取消'],
      defaultId: 0,
      cancelId: 2,
      title: '尚有伺服器正在運行',
      message: '偵測到仍有遊戲伺服器由本程式託管運行中。',
      detail: '直接結束會中斷存檔保護！建議先安全倒數存檔關服，或縮小至系統匣在背景繼續運作。',
    });

    if (res.response === 2) {
      return;
    }
    if (res.response === 1) {
      mainWindow?.hide();
      return;
    }
    // 0: 安全關服後離開
    await manager.shutdownAllManaged(10);
  }

  isQuitting = true;
  scheduler.stop();
  manager.stopMonitoring();
  if (discordBot) await discordBot.stop();
  if (statusWeb) await statusWeb.stop();
  tray?.destroy();
  tray = null;
  app.quit();
}

async function syncIntegrations(): Promise<void> {
  config = loadGlobalConfig(rootDir);

  if (statusWeb) {
    await statusWeb.stop();
    statusWeb = null;
  }
  if (config.enableStatusWeb) {
    statusWeb = new StatusWebServer(manager, {
      host: config.statusWebHost,
      port: config.statusWebPort,
    });
    await statusWeb.start();
  }

  if (discordBot) {
    await discordBot.stop();
    discordBot = null;
  }
  if (config.enableDiscordBot && config.discordToken) {
    discordBot = new DiscordBotService(manager, config, {
      onStatusChange: () => {
        sendToRenderer('gsm:serviceStatus', getServiceStatusPayload());
        refreshTray();
      },
    });
    await discordBot.start();
  }

  sendToRenderer('gsm:serviceStatus', getServiceStatusPayload());
  refreshTray();
}

function registerIpcHandlers(): void {
  ipcMain.handle('gsm:getInitialState', () => ({
    profiles: manager.getProfiles(),
    snapshots: manager.getSnapshots(false),
    services: getServiceStatusPayload(),
    rootDir,
  }));

  ipcMain.handle('gsm:getConsoleHistory', (_evt, profileId: string) =>
    manager.getConsoleHistory(profileId)
  );

  ipcMain.handle('gsm:listBackups', (_evt, profileId: string) =>
    manager.listBackups(profileId)
  );

  ipcMain.handle('gsm:getPlayerLists', (_evt, profileId: string) => {
    const profile = manager.getProfile(profileId);
    const snap = manager.getSnapshot(profileId);
    if (!profile) {
      throw new Error(`找不到伺服器設定檔: ${profileId}`);
    }
    const lists =
      profile.adapter === 'minecraft'
        ? readMinecraftPlayerLists(profile.launch.workingDir)
        : { whitelist: [], ops: [], banned: [] };
    return {
      adapter: profile.adapter,
      onlinePlayers: snap?.players ?? [],
      ...lists,
    };
  });

  ipcMain.handle(
    'gsm:runPlayerAction',
    async (
      _evt,
      profileId: string,
      action: 'kick' | 'whitelist_add' | 'whitelist_remove' | 'op' | 'deop' | 'ban' | 'pardon',
      playerName: string,
      reason?: string
    ) => {
      const cleanName = String(playerName || '').replace(/[\r\n]/g, '').trim();
      if (!cleanName || /\s/.test(cleanName)) {
        throw new Error('請輸入有效的玩家名稱（不可包含空白）');
      }
      const cleanReason = String(reason || '').replace(/[\r\n]/g, '').trim();
      let cmd = '';
      switch (action) {
        case 'kick':
          cmd = cleanReason ? `kick ${cleanName} ${cleanReason}` : `kick ${cleanName}`;
          break;
        case 'whitelist_add':
          cmd = `whitelist add ${cleanName}`;
          break;
        case 'whitelist_remove':
          cmd = `whitelist remove ${cleanName}`;
          break;
        case 'op':
          cmd = `op ${cleanName}`;
          break;
        case 'deop':
          cmd = `deop ${cleanName}`;
          break;
        case 'ban':
          cmd = cleanReason ? `ban ${cleanName} ${cleanReason}` : `ban ${cleanName}`;
          break;
        case 'pardon':
          cmd = `pardon ${cleanName}`;
          break;
        default:
          throw new Error(`不支援的操作: ${String(action)}`);
      }

      await manager.sendCommand(profileId, cmd);
      await new Promise((r) => setTimeout(r, 400));

      const profile = manager.getProfile(profileId);
      const snap = manager.getSnapshot(profileId);
      const lists =
        profile?.adapter === 'minecraft'
          ? readMinecraftPlayerLists(profile.launch.workingDir)
          : { whitelist: [], ops: [], banned: [] };
      return {
        adapter: profile?.adapter ?? 'generic',
        onlinePlayers: snap?.players ?? [],
        ...lists,
      };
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
      secretCobblemonRcon: process.env.SECRET_COBBLEMON_RCON_PASSWORD || '',
      secretPalworldRest: process.env.SECRET_PALWORLD_REST_PASSWORD || '',
    };
  });

  ipcMain.handle('gsm:getLoginItemSetting', () => {
    const settings = app.getLoginItemSettings();
    return settings.openAtLogin;
  });

  ipcMain.handle('gsm:setLoginItemSetting', (_evt, enabled: boolean) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle('gsm:startServer', (_evt, profileId: string) => manager.startServer(profileId));

  ipcMain.handle('gsm:stopServer', (_evt, profileId: string, options?: StopOptions) =>
    manager.stopServer(profileId, options)
  );

  ipcMain.handle('gsm:restartServer', (_evt, profileId: string, options?: Omit<StopOptions, 'isRestart'>) =>
    manager.restartServer(profileId, options)
  );

  ipcMain.handle('gsm:saveWorld', (_evt, profileId: string) => manager.saveWorld(profileId));

  ipcMain.handle('gsm:sendCommand', (_evt, profileId: string, command: string) =>
    manager.sendCommand(profileId, command)
  );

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
    const err = await shell.openPath(targetPath);
    return err === '';
  });

  ipcMain.handle('gsm:openExternalUrl', async (_evt, url: string) => {
    await shell.openExternal(url);
    return true;
  });

  ipcMain.handle('gsm:upsertProfile', (_evt, profile: ServerProfile) => {
    const saved = manager.upsertProfile(profile);
    scheduler.reloadProfiles();
    void discordBot?.syncProfileChannel(saved.id, false);
    refreshTray();
    return saved;
  });

  ipcMain.handle('gsm:deleteProfile', (_evt, profileId: string) => {
    const ok = manager.removeProfile(profileId);
    scheduler.reloadProfiles();
    refreshTray();
    return ok;
  });

  ipcMain.handle('gsm:testDiscordChannelSync', async (_evt, profileId: string) => {
    if (!discordBot) {
      return {
        ok: false,
        error: 'Discord 機器人未啟動，請先到「全域整合設定」啟用並填入有效 Token',
      };
    }
    return discordBot.syncProfileChannel(profileId, true);
  });

  ipcMain.handle(
    'gsm:updateGlobalSettings',
    async (
      _evt,
      settings: {
        enableStatusWeb: boolean;
        statusWebHost: string;
        statusWebPort: number;
        enableDiscordBot: boolean;
        discordToken: string;
        discordAdminUserIds: string;
        discordAdminRoleIds: string;
        secretCobblemonRcon: string;
        secretPalworldRest: string;
      }
    ) => {
      updateEnvValues(rootDir, {
        ENABLE_STATUS_WEB: settings.enableStatusWeb ? 'true' : 'false',
        STATUS_WEB_HOST: settings.statusWebHost || '0.0.0.0',
        STATUS_WEB_PORT: String(settings.statusWebPort || 3000),
        ENABLE_DISCORD_BOT: settings.enableDiscordBot ? 'true' : 'false',
        DISCORD_TOKEN: settings.discordToken || '',
        DISCORD_ADMIN_USER_IDS: settings.discordAdminUserIds || '',
        DISCORD_ADMIN_ROLE_IDS: settings.discordAdminRoleIds || '',
        SECRET_COBBLEMON_RCON_PASSWORD: settings.secretCobblemonRcon || '',
        SECRET_PALWORLD_REST_PASSWORD: settings.secretPalworldRest || '',
      });
      await syncIntegrations();
      return getServiceStatusPayload();
    }
  );
}

app.on('second-instance', () => {
  showMainWindow();
});

app.on('window-all-closed', () => {
  // 保持系統匣常駐，不退出應用程式
});

app.on('before-quit', (event) => {
  if (!isQuitting) {
    event.preventDefault();
    void handleSafeQuit();
  }
});

void app.whenReady().then(async () => {
  manager.loadAllProfiles();
  manager.startMonitoring();
  scheduler.start();

  manager.events.on('server:snapshotUpdated', (snap) => {
    sendToRenderer('gsm:snapshotUpdated', snap);
  });
  manager.events.on('server:stateChanged', (evt) => {
    sendToRenderer('gsm:stateChanged', evt);
    refreshTray();
  });
  manager.events.on('server:consoleLog', (evt) => {
    sendToRenderer('gsm:consoleLog', evt);
  });
  manager.events.on('backup:completed', (record) => {
    sendToRenderer('gsm:backupCompleted', record);
  });
  manager.events.on('server:crashed', (evt) => {
    sendToRenderer('gsm:serverCrashed', evt);
    refreshTray();
  });

  registerIpcHandlers();
  createMainWindow();

  tray = new Tray(getTrayIconForState(computeAggregateState()));
  tray.on('double-click', () => showMainWindow());
  refreshTray();

  await syncIntegrations();
});
