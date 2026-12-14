import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Notification, safeStorage } from 'electron';
import { createDefaultAdapters, LanDiscoveryService } from '@gsm/adapters';
import { AgentServer, parseRemoteServerId, RemoteNodeManager, type AgentRuntimeInfo } from '@gsm/agent-protocol';
import {
  AppUpdater,
  cleanupStaleUpdateWorkDirs,
  DEFAULT_APP_LOG_KEEP,
  ENCRYPTED_SECRET_PREFIX,
  ensureAgentPairingKey,
  ensureNodeIdentity,
  initAppRuntimeLogger,
  loadGlobalConfig,
  registerCrashGuard,
  resolveLocale,
  Scheduler,
  ServerManager,
  setGlobalSecretCipher,
  SmartOpsGuard,
  type DownloadedUpdateInfo,
  type GlobalRuntimeConfig,
  type InstallMode,
  type Locale,
  type SecretCipher,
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

const nodeIdentity = ensureNodeIdentity(rootDir);

function createElectronSecretCipher(): SecretCipher {
  return {
    encrypt(plain: string): string {
      if (!plain || !app.isReady() || !safeStorage.isEncryptionAvailable()) return plain;
      return `${ENCRYPTED_SECRET_PREFIX}${safeStorage.encryptString(plain).toString('base64')}`;
    },
    decrypt(stored: string): string {
      if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX) || !app.isReady() || !safeStorage.isEncryptionAvailable()) {
        return stored;
      }
      return safeStorage.decryptString(Buffer.from(stored.slice(ENCRYPTED_SECRET_PREFIX.length), 'base64'));
    },
  };
}

let config: GlobalRuntimeConfig = loadGlobalConfig(rootDir);
registerCrashGuard({ logDir: config.crashLogsDir, exitOnFatal: false });
const appLogsDir = path.join(rootDir, 'logs', 'app');
const appLogger = initAppRuntimeLogger({
  logDir: appLogsDir,
  prefix: 'gsm-master',
  appVersion: currentAppVersion,
  maxFiles: DEFAULT_APP_LOG_KEEP,
});

function getActiveLocale(): Locale {
  return resolveLocale(config.appLocale, app.getLocale());
}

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
    discordBot?.syncAllChannelNames();
    agentServer?.publishRemoteNodesChanged();
  },
  onRemoteSnapshot: (snap) => {
    sendToRenderer('gsm:snapshotUpdated', snap);
    discordBot?.handleRemoteSnapshot(snap);
    agentServer?.publishRemoteSnapshot(snap);
  },
  onRemoteConsoleLog: (evt) => {
    sendToRenderer('gsm:consoleLog', evt);
    agentServer?.publishRemoteConsoleLog(evt);
  },
  onRemoteBackupCompleted: (rec) => sendToRenderer('gsm:backupCompleted', rec),
  onRemoteAlert: (alert) => {
    sendToRenderer('gsm:serverAlert', alert);
    discordBot?.handleRemoteAlert(alert);
    if (Notification.isSupported()) {
      const isEn = getActiveLocale() === 'en';
      new Notification({
        title: isEn ? `Remote Node Alert: ${alert.profileName}` : `遠端機台告警：${alert.profileName}`,
        body: alert.message,
      }).show();
    }
  },
  onRemoteCrash: (evt) => {
    sendToRenderer('gsm:serverCrashed', evt);
    discordBot?.handleRemoteCrash(evt);
    agentServer?.publishRemoteCrash(evt);
    if (Notification.isSupported()) {
      const isEn = getActiveLocale() === 'en';
      const remoteName =
        remoteNodes.getRemoteServers().find((r) => r.remoteId === evt.profileId)?.profile.name || evt.profileId;
      new Notification({
        title: isEn ? `Remote Server Crashed: ${remoteName}` : `遠端伺服器異常終止：${remoteName}`,
        body: isEn
          ? `Exit code: ${evt.exitCode ?? 'unknown'}`
          : `結束碼：${evt.exitCode ?? '未知'}`,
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
  getFingerprint: () => nodeIdentity.fingerprint,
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
  getLocale: getActiveLocale,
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
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, navUrl) => {
    if (!navUrl.startsWith('file://')) {
      event.preventDefault();
    }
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

let quitPromptInFlight = false;

async function handleSafeQuit(): Promise<void> {
  if (isQuitting || quitPromptInFlight) return;
  quitPromptInFlight = true;

  try {
    if (manager.hasRunningManagedServers()) {
      showMainWindow();
      const isEn = getActiveLocale() === 'en';
      const res = await dialog.showMessageBox(mainWindow!, {
        type: 'warning',
        buttons: isEn
          ? ['Save & Shutdown Then Exit', 'Minimize to Tray', 'Cancel']
          : ['安全存檔並關服後離開', '縮小至系統匣繼續背景運作', '取消'],
        defaultId: 0,
        cancelId: 2,
        title: isEn ? 'Servers Still Running' : '尚有伺服器正在運行',
        message: isEn
          ? 'One or more managed game servers are still running.'
          : '偵測到仍有本機遊戲伺服器由本程式託管運行中。',
        detail: isEn
          ? 'Closing directly may interrupt world saves. Choose safe shutdown or minimize to tray.'
          : '直接結束會中斷存檔保護！建議先安全倒數存檔關服，或縮小至系統匣在背景繼續運作。',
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
    const withTimeout = (p: Promise<unknown>, ms = 3000) =>
      Promise.race([p, new Promise<void>((r) => setTimeout(r, ms))]).catch(() => undefined);
    await Promise.all([
      discordBot ? withTimeout(discordBot.stop()) : Promise.resolve(),
      agentServer ? withTimeout(agentServer.stop()) : Promise.resolve(),
    ]);
    trayController.destroy();
    app.quit();
  } finally {
    quitPromptInFlight = false;
  }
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
      const isEn = getActiveLocale() === 'en';
      sendToRenderer('gsm:updateProgress', {
        stage: 'installing',
        percent: 100,
        transferredBytes: downloaded.sizeBytes,
        totalBytes: downloaded.sizeBytes,
        message: isEn
          ? 'Saving worlds and safely stopping running servers...'
          : '正在安全存檔並倒數關閉執行中的伺服器...',
      });
      await withTimeout(manager.shutdownAllManaged(5), 45_000);
      writeNodeLog('Managed server shutdown phase completed');
    }

    sendToRenderer('gsm:updateProgress', {
      stage: 'installing',
      percent: 100,
      transferredBytes: downloaded.sizeBytes,
      totalBytes: downloaded.sizeBytes,
      message: getActiveLocale() === 'en' ? 'Launching background updater...' : '正在啟動背景更新程序...',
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
    isQuitting = false;
    manager.startMonitoring();
    scheduler.start();
    smartOpsGuard.start();
    remoteNodes.start();
    lanDiscovery.start();
    sendToRenderer('gsm:updateProgress', {
      stage: 'error',
      percent: 100,
      transferredBytes: downloaded.sizeBytes,
      totalBytes: downloaded.sizeBytes,
      message:
        getActiveLocale() === 'en'
          ? `Failed to launch updater: ${errMsg}`
          : `更新啟動失敗：${errMsg}`,
    });
  }
}

let syncPromise: Promise<void> = Promise.resolve();

function scheduleUpdateTimers(): void {
  if (updateStartupTimer) {
    clearTimeout(updateStartupTimer);
    updateStartupTimer = null;
  }
  if (updateIntervalTimer) {
    clearInterval(updateIntervalTimer);
    updateIntervalTimer = null;
  }
  if (config.autoCheckUpdates) {
    updateStartupTimer = setTimeout(() => void runAutoUpdateCheck(false), 4000);
    updateIntervalTimer = setInterval(() => void runAutoUpdateCheck(false), 4 * 60 * 60 * 1000);
    updateIntervalTimer.unref?.();
  }
}

async function syncIntegrations(): Promise<void> {
  syncPromise = syncPromise
    .catch(() => undefined)
    .then(async () => {
      config = loadGlobalConfig(rootDir);
      if (!config.agentPairingKey) {
        config.agentPairingKey = ensureAgentPairingKey(rootDir, false);
      }
      updater.updateSettings(config.updateRepo, config.githubUpdateToken);
      scheduleUpdateTimers();

      if (agentServer) {
        await agentServer.stop().catch(() => undefined);
        agentServer = null;
      }
      if (config.enableAgentServer) {
        const srv = new AgentServer(manager, {
          host: config.agentHost,
          port: config.agentPort,
          pairingKey: config.agentPairingKey,
          role: 'master',
          appVersion: currentAppVersion,
          rootDir,
          crashLogsDir: config.crashLogsDir,
          appLogsDir,
          activeAppLogPath: appLogger.getCurrentLogPath(),
          fingerprint: nodeIdentity.fingerprint,
          securityLock: config.agentSecurityLock,
          tlsEnabled: config.agentTlsEnabled,
          remoteNodeManager: remoteNodes,
          onClientsChange: () => {
            sendToRenderer('gsm:serviceStatus', getServiceStatusPayload());
            trayController.refresh();
          },
          onProfilesChanged: () => {
            scheduler.reloadProfiles();
            trayController.refresh();
            sendToRenderer('gsm:profilesUpdated', {
              profiles: manager.getProfiles(),
              snapshots: manager.getSnapshots(false),
            });
          },
        });
        try {
          await srv.start();
          agentServer = srv;
        } catch (err) {
          console.error('[AgentServer] Failed to start:', err);
          await srv.stop().catch(() => undefined);
          agentServer = null;
        }
      }

      if (discordBot) {
        await discordBot.stop().catch(() => undefined);
        discordBot = null;
      }
      if (config.enableDiscordBot && config.discordToken) {
        const bot = new DiscordBotService(manager, config, {
          onStatusChange: () => {
            sendToRenderer('gsm:serviceStatus', getServiceStatusPayload());
            trayController.refresh();
          },
          remoteProvider: {
            getProfiles: () => remoteNodes.getRemoteServers().map((r) => r.profile),
            getProfile: (id) => remoteNodes.getRemoteServers().find((r) => r.remoteId === id)?.profile,
            getSnapshots: (publicOnly) =>
              remoteNodes
                .getRemoteServers()
                .filter((r) => !publicOnly || r.profile.publicVisible !== false)
                .map((r) => r.snapshot),
            getSnapshot: (id) => remoteNodes.getRemoteServers().find((r) => r.remoteId === id)?.snapshot,
            getPlayerStats: async (id, limit) => {
              const parsed = parseRemoteServerId(id);
              if (!parsed) return [];
              const data = await remoteNodes.getTelemetry(parsed.nodeId, parsed.profileId, 24);
              const stats = Array.isArray(data?.playerStats) ? data.playerStats : [];
              return stats.slice(0, limit || 20);
            },
            startServer: async (id) => {
              const parsed = parseRemoteServerId(id);
              if (!parsed) throw new Error(`無效的遠端伺服器 ID: ${id}`);
              return remoteNodes.startServer(parsed.nodeId, parsed.profileId);
            },
            stopServer: async (id, opts) => {
              const parsed = parseRemoteServerId(id);
              if (!parsed) throw new Error(`無效的遠端伺服器 ID: ${id}`);
              return remoteNodes.stopServer(parsed.nodeId, parsed.profileId, opts);
            },
            saveWorld: async (id) => {
              const parsed = parseRemoteServerId(id);
              if (!parsed) throw new Error(`無效的遠端伺服器 ID: ${id}`);
              return remoteNodes.saveWorld(parsed.nodeId, parsed.profileId);
            },
          },
        });
        discordBot = bot;
        try {
          await bot.start();
        } catch (err) {
          console.error('[DiscordBot] Failed to start:', err);
          await bot.stop().catch(() => undefined);
          discordBot = null;
        }
      }

      sendToRenderer('gsm:serviceStatus', getServiceStatusPayload());
      trayController.refresh();
    });
  return syncPromise;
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
  cleanupStaleUpdateWorkDirs(path.join(app.getPath('userData'), 'updates'));
  const secretCipher = createElectronSecretCipher();
  setGlobalSecretCipher(secretCipher);
  config = loadGlobalConfig(rootDir);
  config.agentPairingKey = ensureAgentPairingKey(rootDir, false);
  updater.updateSettings(config.updateRepo, config.githubUpdateToken);
  remoteNodes.setSecretCipher(secretCipher);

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
      const isEn = getActiveLocale() === 'en';
      new Notification({
        title: isEn ? `Server Alert: ${alert.profileName}` : `伺服器告警：${alert.profileName}`,
        body: alert.message,
      }).show();
    }
  });

  registerIpcHandlers({
    rootDir,
    appLogsDir,
    getActiveAppLogPath: () => appLogger.getCurrentLogPath(),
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
    getActiveLocale,
    setLocaleSetting: (setting) => {
      config.appLocale = setting;
      trayController.refresh();
    },
    refreshTray: () => trayController.refresh(),
  });

  createMainWindow();
  trayController.init();
  await syncIntegrations();
});
