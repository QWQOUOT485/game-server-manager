import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Notification } from 'electron';
import { createDefaultAdapters, LanDiscoveryService } from '@gsm/adapters';
import { AgentServer, RemoteNodeManager, type AgentRuntimeInfo } from '@gsm/agent-protocol';
import {
  AppUpdater,
  ensureAgentPairingKey,
  loadGlobalConfig,
  registerCrashGuard,
  Scheduler,
  ServerManager,
  SmartOpsGuard,
  type DownloadedUpdateInfo,
  type GlobalRuntimeConfig,
  type InstallMode,
  type UpdateCheckResult,
} from '@gsm/core';
import { DiscordBotService } from '@gsm/discord-bot';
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

function resolveAppVersion(): string {
  if (app.isPackaged) {
    return app.getVersion();
  }
  try {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8')) as {
      version?: string;
    };
    if (rootPkg.version) return rootPkg.version;
  } catch {
    // fallback
  }
  return app.getVersion();
}

function resolveInstallMode(): InstallMode {
  if (!app.isPackaged) return 'dev';
  return 'unpacked';
}

const currentAppVersion = resolveAppVersion();
const currentInstallMode = resolveInstallMode();

let config: GlobalRuntimeConfig = loadGlobalConfig(rootDir);
config.agentPairingKey = ensureAgentPairingKey(rootDir, false);
registerCrashGuard({ logDir: config.crashLogsDir, exitOnFatal: false });

const updater = new AppUpdater({
  repo: config.updateRepo,
  token: config.githubUpdateToken,
  assetPrefix: 'GameServerManager',
  stateFilePath: path.join(rootDir, 'data', 'updater-state.json'),
});
let latestUpdateCheck: UpdateCheckResult | null = null;
let updateStartupTimer: NodeJS.Timeout | null = null;
let updateIntervalTimer: NodeJS.Timeout | null = null;

const manager = new ServerManager(config);
for (const adapter of createDefaultAdapters()) {
  manager.registerAdapter(adapter);
}
const scheduler = new Scheduler(manager);
const smartOpsGuard = new SmartOpsGuard(manager);

let agentServer: AgentServer | null = null;
let discordBot: DiscordBotService | null = null;
let mainWindow: BrowserWindow | null = null;
let isQuitting = false;

function getAgentStatus(): AgentRuntimeInfo {
  return agentServer
    ? agentServer.getStatus()
    : {
        running: false,
        host: config.agentHost,
        port: config.agentPort,
        pairingRequired: Boolean(config.agentPairingKey),
        connectedClients: 0,
      };
}

function getServiceStatusPayload() {
  return {
    agentServer: getAgentStatus(),
    discordBot: discordBot ? discordBot.getStatus() : { running: false },
  };
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

const remoteNodes = new RemoteNodeManager(path.join(rootDir, 'data', 'nodes.json'), {
  onNodesChanged: (nodes) => {
    sendToRenderer('gsm:nodesUpdated', {
      nodes,
      remoteServers: remoteNodes.getRemoteServers(),
    });
  },
  onRemoteSnapshot: (snap) => sendToRenderer('gsm:snapshotUpdated', snap),
  onRemoteConsoleLog: (evt) => sendToRenderer('gsm:consoleLog', evt),
  onRemoteBackupCompleted: (rec) => sendToRenderer('gsm:backupCompleted', rec),
  onRemoteAlert: (alert) => {
    sendToRenderer('gsm:serverAlert', alert);
    if (Notification.isSupported()) {
      new Notification({
        title: `遠端機台告警：${alert.profileName}`,
        body: alert.message,
      }).show();
    }
  },
});

const lanDiscovery = new LanDiscoveryService({
  role: 'master',
  getAppVersion: () => currentAppVersion,
  getAgentInfo: () => {
    const status = getAgentStatus();
    return { running: status.running, port: status.port };
  },
  getLocalServers: () =>
    manager
      .getProfiles()
      .filter((p) => p.publicVisible)
      .map((p) => {
        const snap = manager.getSnapshot(p.id);
        return {
          profileId: p.id,
          name: p.name,
          adapter: p.adapter,
          state: snap?.state ?? 'offline',
          port: snap?.port ?? p.network.port,
          version: snap?.version,
          motd: snap?.motd,
          playerCount: snap?.playerCount ?? 0,
          maxPlayers: snap?.maxPlayers,
          latencyMs: snap?.latencyMs,
          cpuPercent: snap?.metrics?.cpuPercent,
          memoryMB: snap?.metrics?.memoryMB,
        };
      }),
  onUpdate: (snap) => sendToRenderer('gsm:lanUpdated', snap),
});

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
  getAgentStatus,
  onQuit: handleSafeQuit,
});

function createMainWindow(): void {
  const iconPath = path.join(__dirname, 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0e1117',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    title: 'Game Server Manager',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
      trayController.showMinimizeHintOnce();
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
      message: '偵測到仍有本機遊戲伺服器由本程式託管運行中。',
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
  if (updateStartupTimer) clearTimeout(updateStartupTimer);
  if (updateIntervalTimer) clearInterval(updateIntervalTimer);
  smartOpsGuard.stop();
  scheduler.stop();
  remoteNodes.stop();
  lanDiscovery.stop();
  manager.stopMonitoring();
  if (discordBot) await discordBot.stop();
  if (agentServer) await agentServer.stop();
  trayController.destroy();
  app.quit();
}

async function runAutoUpdateCheck(includeSkipped = false): Promise<UpdateCheckResult | null> {
  try {
    const res = await updater.checkForUpdates({
      currentVersion: currentAppVersion,
      installMode: currentInstallMode,
      includeSkipped,
    });
    latestUpdateCheck = res;
    if (res.hasUpdate) {
      sendToRenderer('gsm:updateAvailable', res);
    }
    return res;
  } catch (err) {
    console.warn('[AppUpdater] Check failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

async function quitAndInstallUpdate(downloaded: DownloadedUpdateInfo): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;

  const logFile = path.join(app.getPath('temp'), 'gsm-last-update.log');
  const writeNodeLog = (msg: string) => {
    try {
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] [Node] ${msg}\r\n`, 'utf-8');
    } catch {
      // ignore log error
    }
  };

  try {
    const exePath = app.getPath('exe');
    const runningExeDir = path.dirname(exePath);
    const targetPath = path.dirname(exePath);
    const hasRunning = manager.hasRunningManagedServers();

    try {
      fs.writeFileSync(
        logFile,
        `=== Update started ${new Date().toISOString()} ===\r\n`,
        'utf-8'
      );
    } catch {
      // ignore
    }
    writeNodeLog(
      `quitAndInstallUpdate ver=${downloaded.version} mode=unpacked exePath=${exePath} hasRunningServers=${hasRunning}`
    );

    if (updateStartupTimer) clearTimeout(updateStartupTimer);
    if (updateIntervalTimer) clearInterval(updateIntervalTimer);
    smartOpsGuard.stop();
    scheduler.stop();
    remoteNodes.stop();
    lanDiscovery.stop();
    manager.stopMonitoring();

    const withTimeout = (p: Promise<unknown>, ms = 3000) =>
      Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, ms))]).catch(() => undefined);

    if (hasRunning) {
      sendToRenderer('gsm:updateProgress', {
        stage: 'installing',
        percent: 100,
        transferredBytes: downloaded.sizeBytes,
        totalBytes: downloaded.sizeBytes,
        message: '正在安全存檔並倒數關閉執行中的伺服器...',
      });
      await withTimeout(manager.shutdownAllManaged(5), 45_000);
      writeNodeLog('Managed server shutdown phase completed');
    }

    sendToRenderer('gsm:updateProgress', {
      stage: 'installing',
      percent: 100,
      transferredBytes: downloaded.sizeBytes,
      totalBytes: downloaded.sizeBytes,
      message: '正在啟動背景更新程序...',
    });

    const { launcher } = await updater.spawnAndVerifyWindowsUpdateHelper({
      pid: process.pid,
      installMode: 'unpacked',
      downloadedFile: downloaded.filePath,
      targetPath,
      relaunchExe: exePath,
      runningExeDir,
      workDir: path.dirname(downloaded.filePath),
    });
    writeNodeLog(`Background updater verified started via launcher=${launcher}`);

    await Promise.all([
      discordBot ? withTimeout(discordBot.stop()) : Promise.resolve(),
      agentServer ? withTimeout(agentServer.stop()) : Promise.resolve(),
    ]);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
      mainWindow = null;
    }
    trayController.destroy();

    try {
      app.releaseSingleInstanceLock();
      writeNodeLog('Released single instance lock');
    } catch (err) {
      writeNodeLog(`releaseSingleInstanceLock error: ${err instanceof Error ? err.message : String(err)}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
    writeNodeLog('Calling app.exit(0)');
    app.exit(0);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    writeNodeLog(`FATAL quitAndInstallUpdate: ${errMsg}`);
    sendToRenderer('gsm:updateProgress', {
      stage: 'installing',
      percent: 100,
      transferredBytes: downloaded.sizeBytes,
      totalBytes: downloaded.sizeBytes,
      message: `更新啟動失敗：${errMsg}`,
    });
    isQuitting = false;
  }
}

async function syncIntegrations(): Promise<void> {
  config = loadGlobalConfig(rootDir);
  if (!config.agentPairingKey) {
    config.agentPairingKey = ensureAgentPairingKey(rootDir, false);
  }
  updater.updateSettings(config.updateRepo, config.githubUpdateToken);

  if (agentServer) {
    await agentServer.stop();
    agentServer = null;
  }
  if (config.enableAgentServer) {
    agentServer = new AgentServer(manager, {
      host: config.agentHost,
      port: config.agentPort,
      pairingKey: config.agentPairingKey,
      role: 'master',
      appVersion: currentAppVersion,
      crashLogsDir: config.crashLogsDir,
      onClientsChange: () => {
        sendToRenderer('gsm:serviceStatus', getServiceStatusPayload());
        trayController.refresh();
      },
    });
    await agentServer.start();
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
  smartOpsGuard.start();
  remoteNodes.start();
  lanDiscovery.start();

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
  manager.events.on('server:alert', (alert) => {
    sendToRenderer('gsm:serverAlert', alert);
    if (Notification.isSupported()) {
      new Notification({
        title: `伺服器告警：${alert.profileName}`,
        body: alert.message,
      }).show();
    }
  });

  registerIpcHandlers({
    rootDir,
    manager,
    scheduler,
    updater,
    lanDiscovery,
    remoteNodes,
    currentVersion: currentAppVersion,
    installMode: currentInstallMode,
    getLastUpdateCheck: () => latestUpdateCheck,
    setLastUpdateCheck: (res) => {
      latestUpdateCheck = res;
    },
    quitAndInstallUpdate,
    sendToRenderer,
    getDiscordBot: () => discordBot,
    getAgentServer: () => agentServer,
    getServiceStatusPayload,
    syncIntegrations,
    refreshTray: () => trayController.refresh(),
  });

  createMainWindow();
  trayController.init();
  await syncIntegrations();

  if (config.autoCheckUpdates) {
    updateStartupTimer = setTimeout(() => {
      void runAutoUpdateCheck(false);
    }, 4000);
    updateIntervalTimer = setInterval(() => {
      if (config.autoCheckUpdates) {
        void runAutoUpdateCheck(false);
      }
    }, 6 * 60 * 60 * 1000);
    updateIntervalTimer.unref?.();
  }
});
