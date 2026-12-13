import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog } from 'electron';
import { createDefaultAdapters } from '@gsm/adapters';
import {
  loadGlobalConfig,
  registerCrashGuard,
  Scheduler,
  ServerManager,
  type GlobalRuntimeConfig,
} from '@gsm/core';
import { DiscordBotService } from '@gsm/discord-bot';
import { StatusWebServer } from '@gsm/status-web';
import { registerIpcHandlers } from './ipc.js';
import { TrayController } from './tray.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isDirWritable(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probeFile = path.join(dir, `.gsm-write-test-${process.pid}`);
    fs.writeFileSync(probeFile, 'ok');
    fs.unlinkSync(probeFile);
    return true;
  } catch {
    return false;
  }
}

function resolveRootDir(): string {
  if (process.env.GSM_ROOT_DIR) {
    return path.resolve(process.env.GSM_ROOT_DIR);
  }
  if (!app.isPackaged) {
    return path.resolve(__dirname, '../../..');
  }
  const exeDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'));
  const hasExistingData =
    fs.existsSync(path.join(exeDir, 'profiles')) || fs.existsSync(path.join(exeDir, '.env'));
  if (hasExistingData && isDirWritable(exeDir)) {
    return exeDir;
  }
  const portableDataDir = path.join(exeDir, 'gsm-data');
  if (isDirWritable(portableDataDir)) {
    return portableDataDir;
  }
  return app.getPath('userData');
}

function ensurePackagedTemplates(targetRoot: string): void {
  if (!app.isPackaged) return;
  const templatesDir = path.resolve(__dirname, '../templates');
  if (!fs.existsSync(templatesDir)) return;

  const targetProfiles = path.join(targetRoot, 'profiles');
  if (!fs.existsSync(targetProfiles)) {
    fs.mkdirSync(targetProfiles, { recursive: true });
    const srcProfiles = path.join(templatesDir, 'profiles');
    if (fs.existsSync(srcProfiles)) {
      for (const file of fs.readdirSync(srcProfiles)) {
        fs.copyFileSync(path.join(srcProfiles, file), path.join(targetProfiles, file));
      }
    }
  }

  const targetEnvExample = path.join(targetRoot, '.env.example');
  const srcEnvExample = path.join(templatesDir, '.env.example');
  if (!fs.existsSync(targetEnvExample) && fs.existsSync(srcEnvExample)) {
    fs.copyFileSync(srcEnvExample, targetEnvExample);
  }
}

const rootDir = resolveRootDir();
ensurePackagedTemplates(rootDir);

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
let isQuitting = false;

function getWebStatus() {
  return statusWeb
    ? statusWeb.getStatus()
    : { running: false, host: config.statusWebHost, port: config.statusWebPort };
}

function getServiceStatusPayload() {
  return {
    statusWeb: getWebStatus(),
    discordBot: discordBot ? discordBot.getStatus() : { running: false },
  };
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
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

const trayController = new TrayController({
  manager,
  getWindow: () => mainWindow,
  showWindow: showMainWindow,
  getWebStatus,
  onQuit: handleSafeQuit,
});

function createMainWindow(): void {
  const iconPath = path.join(__dirname, 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0e1117',
    title: 'Game Server Manager - 通用遊戲伺服器管理中心',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const distHtml = path.join(__dirname, 'renderer', 'index.html');
  const srcHtml = path.resolve(__dirname, '../src/renderer/index.html');
  void mainWindow.loadFile(fs.existsSync(distHtml) ? distHtml : srcHtml);

  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow?.hide();
    trayController.showMinimizeHintOnce();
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

    if (res.response === 2) return;
    if (res.response === 1) {
      mainWindow?.hide();
      return;
    }
    await manager.shutdownAllManaged(10);
  }

  isQuitting = true;
  scheduler.stop();
  manager.stopMonitoring();
  if (discordBot) await discordBot.stop();
  if (statusWeb) await statusWeb.stop();
  trayController.destroy();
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
        trayController.refresh();
      },
    });
    await discordBot.start();
  }

  sendToRenderer('gsm:serviceStatus', getServiceStatusPayload());
  trayController.refresh();
}

app.on('second-instance', () => showMainWindow());
app.on('window-all-closed', () => {
  // 保持系統匣常駐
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

  manager.events.on('server:snapshotUpdated', (snap) => sendToRenderer('gsm:snapshotUpdated', snap));
  manager.events.on('server:stateChanged', (evt) => {
    sendToRenderer('gsm:stateChanged', evt);
    trayController.refresh();
  });
  manager.events.on('server:consoleLog', (evt) => sendToRenderer('gsm:consoleLog', evt));
  manager.events.on('backup:completed', (record) => sendToRenderer('gsm:backupCompleted', record));
  manager.events.on('server:crashed', (evt) => {
    sendToRenderer('gsm:serverCrashed', evt);
    trayController.refresh();
  });

  registerIpcHandlers({
    rootDir,
    manager,
    scheduler,
    getDiscordBot: () => discordBot,
    getServiceStatusPayload,
    syncIntegrations,
    refreshTray: () => trayController.refresh(),
  });

  createMainWindow();
  trayController.init();
  await syncIntegrations();
});
