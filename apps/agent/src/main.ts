import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, safeStorage, shell, Tray } from 'electron';
import { createDefaultAdapters, getLocalIpv4Interfaces, LanDiscoveryService } from '@gsm/adapters';
import { AgentServer } from '@gsm/agent-protocol';
import { DiscordBotService } from '@gsm/discord-bot';
import { AgentDiscordStandbyController } from './discordStandby.js';
import {
  AppUpdater,
  cleanupStaleUpdateWorkDirs,
  clearAppRuntimeLogs,
  DEFAULT_APP_LOG_KEEP,
  ENCRYPTED_SECRET_PREFIX,
  ensureAgentPairingKey,
  ensureNodeIdentity,
  initAppRuntimeLogger,
  listAppRuntimeLogs,
  loadGlobalConfig,
  normalizeLocaleSetting,
  registerCrashGuard,
  resolveLocale,
  Scheduler,
  ServerManager,
  setGlobalSecretCipher,
  SmartOpsGuard,
  updateEnvValues,
  type DownloadedUpdateInfo,
  type GlobalRuntimeConfig,
  type Locale,
  type SecretCipher,
  type ServerLifecycleState,
  type ServerProfile,
  type UpdateCheckResult,
} from '@gsm/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENT_UPDATE_LOG_FILE = 'gsm-last-update-agent.log';

function isDirWritable(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.gsm-agent-write-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function resolveRootDir(): string {
  if (process.env.GSM_ROOT_DIR) return path.resolve(process.env.GSM_ROOT_DIR);
  if (!app.isPackaged) return path.resolve(__dirname, '../../..');
  const exeDir = path.dirname(app.getPath('exe'));
  const hasExisting =
    fs.existsSync(path.join(exeDir, 'profiles')) || fs.existsSync(path.join(exeDir, '.env'));
  if (hasExisting && isDirWritable(exeDir)) return exeDir;
  const dataDir = path.join(exeDir, 'gsm-data');
  if (isDirWritable(dataDir)) return dataDir;
  return app.getPath('userData');
}

function ensureTemplates(targetRoot: string): void {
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
}

const rootDir = resolveRootDir();
ensureTemplates(rootDir);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const currentAppVersion = app.isPackaged ? app.getVersion() : (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8')) as {
      version?: string;
    };
    return pkg.version || app.getVersion();
  } catch {
    return app.getVersion();
  }
})();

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
  prefix: 'gsm-agent',
  appVersion: currentAppVersion,
  maxFiles: DEFAULT_APP_LOG_KEEP,
});

function getAgentLocale(): Locale {
  return resolveLocale(config.appLocale, app.getLocale());
}

const updater = new AppUpdater({
  repo: config.updateRepo,
  token: config.githubUpdateToken,
  assetPrefix: 'GSM-Agent',
  stateFilePath: path.join(rootDir, 'data', 'agent-updater-state.json'),
});

const manager = new ServerManager(config);
for (const adapter of createDefaultAdapters()) {
  manager.registerAdapter(adapter);
}
const scheduler = new Scheduler(manager);
const smartOpsGuard = new SmartOpsGuard(manager);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let quitPromptInFlight = false;
let latestUpdateCheck: UpdateCheckResult | null = null;
let updateStartupTimer: NodeJS.Timeout | null = null;
let updateIntervalTimer: NodeJS.Timeout | null = null;
let discordBot: DiscordBotService | null = null;
let tlsToggleInFlight: Promise<unknown> | null = null;

const discordController = new AgentDiscordStandbyController({
  delayMs: 15_000,
  startBot: async () => {
    const bot = new DiscordBotService(manager, config, {
      onStatusChange: () => {
        discordController.notifyBotStatusChange();
      },
    });
    discordBot = bot;
    return await bot.start();
  },
  stopBot: async () => {
    const bot = discordBot;
    discordBot = null;
    if (bot) {
      await bot.stop();
    }
  },
  getBotStatus: () => discordBot?.getStatus() ?? null,
  onStateChange: () => {
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    refreshTray();
  },
});

function syncAgentDiscord(opts?: { immediate?: boolean; forceRestart?: boolean }) {
  return discordController.sync({
    enabled: config.enableDiscordBot,
    hasToken: Boolean(config.discordToken.trim()),
    standbyEnabled: config.agentDiscordStandby,
    connectedClients: agentServer.getStatus().connectedClients,
    immediate: opts?.immediate,
    forceRestart: opts?.forceRestart,
  });
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function createAgentServer(tlsEnabled: boolean): AgentServer {
  return new AgentServer(manager, {
    host: config.agentHost,
    port: config.agentPort,
    pairingKey: config.agentPairingKey,
    role: 'agent',
    appVersion: currentAppVersion,
    rootDir,
    crashLogsDir: config.crashLogsDir,
    appLogsDir,
    activeAppLogPath: appLogger.getCurrentLogPath(),
    fingerprint: nodeIdentity.fingerprint,
    securityLock: config.agentSecurityLock,
    tlsEnabled,
    onClientsChange: () => {
      if (isQuitting) return;
      void syncAgentDiscord();
      sendToRenderer('agent:stateUpdated', getAgentUiState());
      refreshTray();
    },
    onProfilesChanged: () => {
      scheduler.reloadProfiles();
      sendToRenderer('agent:stateUpdated', getAgentUiState());
      refreshTray();
    },
  });
}

let agentServer = createAgentServer(config.agentTlsEnabled);

const lanDiscovery = new LanDiscoveryService({
  role: 'agent',
  getAppVersion: () => currentAppVersion,
  getAgentInfo: () => {
    const st = agentServer.getStatus();
    return { running: st.running, port: st.port };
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
});

function getAgentUiState() {
  const st = agentServer.getStatus();
  const appLogFiles = listAppRuntimeLogs(appLogsDir, config.crashLogsDir);
  const appLogsTotalBytes = appLogFiles.reduce((acc, f) => acc + (f.sizeBytes || 0), 0);
  return {
    appVersion: currentAppVersion,
    hostname: os.hostname(),
    localIps: getLocalIpv4Interfaces().map((i) => i.address),
    agentPort: st.port,
    agentRunning: st.running,
    connectedClients: st.connectedClients,
    pairingKey: config.agentPairingKey,
    fingerprint: nodeIdentity.fingerprint,
    securityLock: config.agentSecurityLock,
    tlsEnabled: Boolean(st.tlsEnabled),
    tlsFingerprint: st.tlsFingerprint || '',
    locale: getAgentLocale(),
    profiles: manager.getProfiles(),
    snapshots: manager.getSnapshots(false),
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    updateCheck: latestUpdateCheck,
    discord: discordController.getState(),
    discordSettings: {
      enabled: config.enableDiscordBot,
      token: config.discordToken,
      locale: config.discordLocale,
      adminUserIds: config.discordAdminUserIds.join(','),
      adminRoleIds: config.discordAdminRoleIds.join(','),
      standby: config.agentDiscordStandby,
    },
    appLogs: {
      count: appLogFiles.length,
      totalBytes: appLogsTotalBytes,
      maxKeep: DEFAULT_APP_LOG_KEEP,
    },
  };
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow(): void {
  const iconPath = path.join(__dirname, 'icon.png');
  mainWindow = new BrowserWindow({
    width: 820,
    height: 640,
    minWidth: 680,
    minHeight: 500,
    backgroundColor: '#0e1117',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    title: getAgentLocale() === 'en' ? 'GSM Agent Node' : 'GSM 接收器節點',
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
    }
  });
}

function refreshTray(): void {
  if (!tray) return;
  const isEn = getAgentLocale() === 'en';
  const st = agentServer.getStatus();
  const snaps = manager.getSnapshots(false);
  const onlineCount = snaps.filter((s) => s.state === 'online').length;
  const discordState = discordController.getState();
  const discordSuffix =
    discordState.mode === 'online'
      ? isEn
        ? ' · Discord Online'
        : ' · Discord 在線'
      : discordState.mode === 'standby' || discordState.mode === 'countdown'
        ? isEn
          ? ' · Discord Standby'
          : ' · Discord 待機中'
        : '';
  tray.setToolTip(
    isEn
      ? `GSM Agent (${onlineCount}/${snaps.length} running · ${st.connectedClients} client(s)${discordSuffix})`
      : `GSM 接收器節點 (${onlineCount}/${snaps.length} 運行中 · ${st.connectedClients} 個主控連線${discordSuffix})`
  );

  const menu = Menu.buildFromTemplate([
    { label: isEn ? 'Open Agent Window' : '打開接收器視窗', click: () => showWindow() },
    {
      label: isEn
        ? `Copy Pairing Key (${config.agentPairingKey})`
        : `複製配對金鑰 (${config.agentPairingKey})`,
      click: () => clipboard.writeText(config.agentPairingKey),
    },
    { type: 'separator' },
    {
      label: isEn ? 'Safely Exit Agent' : '安全離開節點',
      click: () => void handleSafeQuit(),
    },
  ]);
  tray.setContextMenu(menu);
}

function initTray(): void {
  const iconPath = path.join(__dirname, 'icon.png');
  const img = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath)
    : nativeImage.createEmpty();
  tray = new Tray(img);
  tray.on('double-click', () => showWindow());
  refreshTray();
}

async function runAutoUpdateCheck(includeSkipped = false): Promise<UpdateCheckResult | null> {
  try {
    const res = await updater.checkForUpdates({
      currentVersion: currentAppVersion,
      installMode: app.isPackaged ? 'unpacked' : 'dev',
      includeSkipped,
    });
    latestUpdateCheck = res;
    if (res.hasUpdate) {
      sendToRenderer('agent:updateAvailable', {
        result: res,
        hasRunningServers: manager.hasRunningManagedServers(),
      });
    }
    return res;
  } catch (err) {
    console.warn('[AgentUpdater] Check failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

async function handleSafeQuit(): Promise<void> {
  if (isQuitting || quitPromptInFlight) return;
  if (manager.hasRunningManagedServers()) {
    quitPromptInFlight = true;
    try {
      showWindow();
      const isEn = getAgentLocale() === 'en';
      const res = await dialog.showMessageBox(mainWindow!, {
        type: 'warning',
        buttons: isEn
          ? ['Save & Stop Servers Before Quitting', 'Minimize to Tray', 'Cancel']
          : ['安全存檔並關服後離開', '縮小至系統匣繼續運作', '取消'],
        defaultId: 0,
        cancelId: 2,
        title: isEn ? 'Servers Still Running' : '尚有伺服器正在運行',
        message: isEn ? 'Local game servers are currently running.' : '偵測到本機仍有遊戲伺服器運行中。',
        detail: isEn
          ? 'Exiting directly will interrupt save protection! Safe shutdown is recommended.'
          : '直接結束會中斷存檔保護！建議先安全存檔關服。',
      });
      if (res.response === 2) return;
      if (res.response === 1) {
        mainWindow?.hide();
        return;
      }
      await manager.shutdownAllManaged(10);
    } finally {
      quitPromptInFlight = false;
    }
  }
  isQuitting = true;
  if (updateStartupTimer) clearTimeout(updateStartupTimer);
  if (updateIntervalTimer) clearInterval(updateIntervalTimer);
  smartOpsGuard.stop();
  scheduler.stop();
  lanDiscovery.stop();
  manager.stopMonitoring();
  await agentServer.stop();
  await discordController.stopAll().catch(() => undefined);
  tray?.destroy();
  app.quit();
}

async function quitAndInstallUpdate(downloaded: DownloadedUpdateInfo): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;

  const logFile = path.join(app.getPath('temp'), AGENT_UPDATE_LOG_FILE);
  const writeNodeLog = (msg: string) => {
    try {
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] [Node] ${msg}\r\n`, 'utf-8');
    } catch {
      // ignore log error
    }
  };
  const withTimeout = (p: Promise<unknown>, ms = 3000) =>
    Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, ms))]).catch(() => undefined);

  let stoppedServices = false;
  try {
    const exePath = app.getPath('exe');
    const targetPath = path.dirname(exePath);
    const hasRunning = manager.hasRunningManagedServers();

    try {
      fs.writeFileSync(logFile, `=== Agent update started ${new Date().toISOString()} ===\r\n`, 'utf-8');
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
    lanDiscovery.stop();
    manager.stopMonitoring();
    stoppedServices = true;

    if (hasRunning) {
      sendToRenderer('agent:updateProgress', {
        stage: 'installing',
        percent: 100,
        transferredBytes: downloaded.sizeBytes,
        totalBytes: downloaded.sizeBytes,
        message: '正在安全存檔並倒數關閉執行中的伺服器...',
      });
      await withTimeout(manager.shutdownAllManaged(5), 45_000);
      writeNodeLog('Managed server shutdown phase completed');
    }

    sendToRenderer('agent:updateProgress', {
      stage: 'installing',
      percent: 100,
      transferredBytes: downloaded.sizeBytes,
      totalBytes: downloaded.sizeBytes,
      message: '正在啟動背景更新程序...',
    });

    // Verify background PowerShell updater ACTUALLY started BEFORE destroying UI and exiting
    const { launcher } = await updater.spawnAndVerifyWindowsUpdateHelper({
      pid: process.pid,
      installMode: 'unpacked',
      downloadedFile: downloaded.filePath,
      targetPath,
      relaunchExe: exePath,
      runningExeDir: targetPath,
      workDir: path.dirname(downloaded.filePath),
      logFileName: AGENT_UPDATE_LOG_FILE,
    });
    writeNodeLog(`Background updater verified started via launcher=${launcher}`);

    await withTimeout(agentServer.stop(), 3000);
    await withTimeout(discordController.stopAll(), 3000);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
      mainWindow = null;
    }
    tray?.destroy();

    try {
      app.releaseSingleInstanceLock();
      writeNodeLog('Released single instance lock');
    } catch (err) {
      writeNodeLog(`releaseSingleInstanceLock error: ${err instanceof Error ? err.message : String(err)}`);
    }

    setTimeout(() => {
      writeNodeLog('Calling app.exit(0)');
      app.exit(0);
    }, 250);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    writeNodeLog(`FATAL quitAndInstallUpdate: ${errMsg}`);
    isQuitting = false;
    if (stoppedServices) {
      manager.startMonitoring();
      scheduler.start();
      smartOpsGuard.start();
      lanDiscovery.start();
      void syncAgentDiscord();
    }
    sendToRenderer('agent:updateProgress', {
      stage: 'error',
      percent: 100,
      transferredBytes: downloaded.sizeBytes,
      totalBytes: downloaded.sizeBytes,
      message: `更新啟動失敗：${errMsg}`,
    });
    throw err;
  }
}

function registerIpc(): void {
  ipcMain.handle('agent:getState', () => getAgentUiState());
  ipcMain.handle('agent:copyKey', () => {
    clipboard.writeText(config.agentPairingKey);
    return true;
  });
  ipcMain.handle('agent:regenerateKey', () => {
    const next = ensureAgentPairingKey(rootDir, true);
    config.agentPairingKey = next;
    agentServer.setPairingKey(next);
    refreshTray();
    return getAgentUiState();
  });
  ipcMain.handle('agent:setOpenAtLogin', (_evt, enabled: boolean) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    return app.getLoginItemSettings().openAtLogin;
  });
  ipcMain.handle('agent:setSecurityLock', (_evt, enabled: boolean) => {
    const locked = Boolean(enabled);
    updateEnvValues(rootDir, { AGENT_SECURITY_LOCK: locked ? 'true' : 'false' });
    config.agentSecurityLock = locked;
    agentServer.setSecurityLock(locked);
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    return locked;
  });
  ipcMain.handle('agent:setTlsEnabled', async (_evt, enabled: boolean) => {
    if (tlsToggleInFlight) {
      await tlsToggleInFlight.catch(() => undefined);
    }
    const run = (async () => {
      const prevTls = config.agentTlsEnabled;
      const nextTls = Boolean(enabled);
      await agentServer.stop().catch(() => undefined);
      const nextServer = createAgentServer(nextTls);
      try {
        await nextServer.start();
        agentServer = nextServer;
        config.agentTlsEnabled = nextTls;
        updateEnvValues(rootDir, { AGENT_TLS_ENABLED: nextTls ? 'true' : 'false' });
      } catch (err) {
        const fallback = createAgentServer(prevTls);
        await fallback.start().catch(() => undefined);
        agentServer = fallback;
        throw err;
      } finally {
        if (!isQuitting) {
          void syncAgentDiscord();
          refreshTray();
        }
      }
      const uiState = getAgentUiState();
      sendToRenderer('agent:stateUpdated', uiState);
      return uiState;
    })();
    tlsToggleInFlight = run;
    try {
      return await run;
    } finally {
      if (tlsToggleInFlight === run) {
        tlsToggleInFlight = null;
      }
    }
  });
  ipcMain.handle('agent:copyTlsFingerprint', () => {
    const fp = agentServer.getStatus().tlsFingerprint || '';
    if (fp) clipboard.writeText(fp);
    return Boolean(fp);
  });
  ipcMain.handle('agent:setLocale', (_evt, raw: string) => {
    const setting = normalizeLocaleSetting(raw);
    config.appLocale = setting;
    updateEnvValues(rootDir, { APP_LOCALE: setting });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(getAgentLocale() === 'en' ? 'GSM Agent Node' : 'GSM 接收器節點');
    }
    refreshTray();
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    return getAgentLocale();
  });
  ipcMain.handle('agent:startServer', (_evt, id: string) => manager.startServer(id));
  ipcMain.handle('agent:stopServer', (_evt, id: string) => manager.stopServer(id, {}));
  ipcMain.handle('agent:restartServer', (_evt, id: string) => manager.restartServer(id, {}));
  ipcMain.handle('agent:saveWorld', (_evt, id: string) => manager.saveWorld(id));
  ipcMain.handle('agent:pickFolder', async () => {
    const res = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return res.canceled ? '' : res.filePaths[0] || '';
  });
  ipcMain.handle('agent:pickFile', async () => {
    const res = await dialog.showOpenDialog({ properties: ['openFile'] });
    return res.canceled ? '' : res.filePaths[0] || '';
  });
  ipcMain.handle('agent:upsertProfile', (_evt, partial: Partial<ServerProfile>) => {
    const id = String(partial.id || '').trim();
    const existing = manager.getProfile(id);
    const defaultBackupDir = path.join(rootDir, 'backups', id);
    const targetAdapter = partial.adapter || existing?.adapter || 'minecraft';
    const rawOutDir = existing?.backup?.outputDir?.trim() || '';
    const outDirValid =
      Boolean(rawOutDir) &&
      (process.platform !== 'win32' ||
        !/^[a-zA-Z]:[\\/]/.test(path.resolve(rawOutDir)) ||
        fs.existsSync(path.parse(path.resolve(rawOutDir)).root));
    const nextBackup = existing?.backup
      ? {
          ...existing.backup,
          outputDir: outDirValid ? rawOutDir : defaultBackupDir,
        }
      : targetAdapter === 'minecraft'
        ? {
            enabled: true,
            sourceDirs: ['world'],
            outputDir: defaultBackupDir,
            maxKeep: 10,
            backupBeforeShutdown: false,
          }
        : {
            enabled: false,
            sourceDirs: [],
            outputDir: defaultBackupDir,
            maxKeep: 10,
            backupBeforeShutdown: false,
          };
    const nextStatusChannelId =
      partial.discord?.statusChannelId !== undefined
        ? String(partial.discord.statusChannelId || '').trim()
        : existing?.discord?.statusChannelId || '';
    const nextAnnounceChannelId =
      partial.discord?.announceChannelId !== undefined
        ? String(partial.discord.announceChannelId || '').trim()
        : existing?.discord?.announceChannelId || '';
    const nextDiscord =
      existing?.discord || nextStatusChannelId || nextAnnounceChannelId
        ? {
            statusChannelId: nextStatusChannelId,
            announceChannelId: nextAnnounceChannelId,
            channelNames: existing?.discord?.channelNames || {
              online: `🟢開-${id}`,
              starting: `🟠啟動中-${id}`,
              closing: `🟡關閉中-${id}`,
              offline: `🔴關-${id}`,
            },
            notifyOnStart: existing?.discord?.notifyOnStart ?? true,
            notifyOnShutdown: existing?.discord?.notifyOnShutdown ?? true,
            notifyOnCrash: existing?.discord?.notifyOnCrash ?? true,
          }
        : undefined;
    const saved = manager.upsertProfile({
      id,
      name: String(partial.name || id).trim(),
      adapter: partial.adapter || existing?.adapter || 'minecraft',
      enabled: existing?.enabled ?? true,
      publicVisible: existing?.publicVisible ?? true,
      launch: {
        workingDir: String(partial.launch?.workingDir || '').trim(),
        executable: String(partial.launch?.executable || '').trim(),
        args: Array.isArray(partial.launch?.args) ? partial.launch.args : existing?.launch.args || [],
        startupTimeoutSec: existing?.launch.startupTimeoutSec ?? 300,
        shutdownTimeoutSec: existing?.launch.shutdownTimeoutSec ?? 180,
      },
      network: {
        host: String(partial.network?.host || existing?.network.host || '127.0.0.1').trim(),
        port: Number(partial.network?.port || existing?.network.port || 25565),
        protocol:
          partial.network?.protocol === 'udp' || partial.network?.protocol === 'tcp'
            ? partial.network.protocol
            : existing?.network.protocol || 'tcp',
      },
      adapterOptions: existing?.adapterOptions || {},
      backup: nextBackup,
      discord: nextDiscord,
      publicInfo: existing?.publicInfo,
      schedules: existing?.schedules,
      quickCommands: existing?.quickCommands,
      steamUpdate: existing?.steamUpdate,
      smartOps: existing?.smartOps,
    });
    scheduler.reloadProfiles();
    agentServer.notifyProfilesChanged();
    void discordBot?.syncProfileChannel(saved.id, false);
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    refreshTray();
    return saved;
  });
  ipcMain.handle('agent:deleteProfile', (_evt, id: string) => {
    const ok = manager.removeProfile(id);
    scheduler.reloadProfiles();
    agentServer.notifyProfilesChanged();
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    refreshTray();
    return ok;
  });
  ipcMain.handle(
    'agent:updateDiscordSettings',
    async (
      _evt,
      payload: {
        enabled?: boolean;
        token?: string;
        locale?: string;
        adminUserIds?: string;
        adminRoleIds?: string;
        standby?: boolean;
      }
    ) => {
      const pairingKey = config.agentPairingKey;
      updateEnvValues(rootDir, {
        ENABLE_DISCORD_BOT: payload?.enabled ? 'true' : 'false',
        DISCORD_TOKEN: String(payload?.token ?? '').trim(),
        DISCORD_LOCALE: normalizeLocaleSetting(payload?.locale),
        DISCORD_ADMIN_USER_IDS: String(payload?.adminUserIds ?? '').trim(),
        DISCORD_ADMIN_ROLE_IDS: String(payload?.adminRoleIds ?? '').trim(),
        AGENT_DISCORD_STANDBY: payload?.standby !== false ? 'true' : 'false',
      });
      config = loadGlobalConfig(rootDir);
      config.agentPairingKey = pairingKey;
      await syncAgentDiscord({ forceRestart: true, immediate: true });
      const uiState = getAgentUiState();
      sendToRenderer('agent:stateUpdated', uiState);
      refreshTray();
      return uiState;
    }
  );
  ipcMain.handle('agent:getUpdateState', () => ({
    currentVersion: currentAppVersion,
    installMode: app.isPackaged ? 'unpacked' : 'dev',
    lastCheck: latestUpdateCheck,
    hasRunningServers: manager.hasRunningManagedServers(),
    logPath: path.join(app.getPath('temp'), AGENT_UPDATE_LOG_FILE),
  }));
  ipcMain.handle('agent:checkUpdate', async () => {
    try {
      const res = await updater.checkForUpdates({
        currentVersion: currentAppVersion,
        installMode: app.isPackaged ? 'unpacked' : 'dev',
        includeSkipped: true,
      });
      latestUpdateCheck = res;
      return {
        ok: true,
        result: res,
        hasRunningServers: manager.hasRunningManagedServers(),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle('agent:skipUpdate', (_evt, version: string) => {
    updater.skipVersion(version);
    if (latestUpdateCheck?.latestVersion === String(version || '').replace(/^v/i, '')) {
      latestUpdateCheck = { ...latestUpdateCheck, hasUpdate: false, skipped: true };
    }
    return true;
  });
  ipcMain.handle('agent:openExternalUrl', async (_evt, url: string) => {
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
  ipcMain.handle('agent:openUpdateLog', async () => {
    const agentLogPath = path.join(app.getPath('temp'), AGENT_UPDATE_LOG_FILE);
    if (fs.existsSync(agentLogPath)) {
      await shell.openPath(agentLogPath);
      return true;
    }
    await shell.openPath(app.getPath('temp'));
    return false;
  });
  ipcMain.handle('agent:openAppLogsFolder', async () => {
    fs.mkdirSync(appLogsDir, { recursive: true });
    return (await shell.openPath(appLogsDir)) === '';
  });
  ipcMain.handle('agent:clearAppLogs', () => {
    const res = clearAppRuntimeLogs(appLogsDir, {
      activeLogPath: appLogger.getCurrentLogPath(),
      crashLogsDir: config.crashLogsDir,
    });
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    return res;
  });
  ipcMain.handle('agent:installUpdate', async () => {
    try {
      const check =
        latestUpdateCheck?.hasUpdate
          ? latestUpdateCheck
          : await updater.checkForUpdates({
              currentVersion: currentAppVersion,
              installMode: app.isPackaged ? 'unpacked' : 'dev',
              includeSkipped: true,
            });
      if (!check.hasUpdate) return { ok: false, error: '目前已是最新版本' };
      const updatesBase = path.join(app.getPath('userData'), 'updates');
      fs.mkdirSync(updatesBase, { recursive: true });
      const workDir = fs.mkdtempSync(path.join(updatesBase, 'upd-'));
      const downloaded = await updater.downloadUpdateAsset(check, workDir, (evt) => {
        sendToRenderer('agent:updateProgress', evt);
      });
      if (!app.isPackaged) {
        return { ok: true, devMode: true, filePath: downloaded.filePath };
      }
      await quitAndInstallUpdate(downloaded);
      return { ok: true, installing: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

app.on('second-instance', () => showWindow());
app.on('window-all-closed', () => {});
app.on('before-quit', (e) => {
  if (!isQuitting) {
    e.preventDefault();
    void handleSafeQuit();
  }
});

void app.whenReady().then(async () => {
  cleanupStaleUpdateWorkDirs(path.join(app.getPath('userData'), 'updates'));
  const secretCipher = createElectronSecretCipher();
  setGlobalSecretCipher(secretCipher);
  config = loadGlobalConfig(rootDir);
  config.agentPairingKey = ensureAgentPairingKey(rootDir, false);
  agentServer.setPairingKey(config.agentPairingKey);
  agentServer.setSecurityLock(config.agentSecurityLock);
  updater.updateSettings(config.updateRepo, config.githubUpdateToken);

  manager.loadAllProfiles();
  manager.startMonitoring();
  scheduler.start();
  smartOpsGuard.start();

  manager.events.on('server:snapshotUpdated', () => {
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    refreshTray();
  });
  manager.events.on('server:stateChanged', () => {
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    refreshTray();
  });

  registerIpc();
  createWindow();
  initTray();

  try {
    await agentServer.start();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[AgentServer] Failed to start:', msg);
    const isEn = getAgentLocale() === 'en';
    dialog.showErrorBox(
      isEn ? 'GSM Agent Startup Failed' : 'GSM 接收器啟動失敗',
      isEn
        ? `Failed to start Agent network service (Port ${config.agentPort}):\n${msg}`
        : `無法啟動 Agent 網路服務 (Port ${config.agentPort})：\n${msg}`
    );
  }
  lanDiscovery.start();
  void syncAgentDiscord({ immediate: !config.agentDiscordStandby });
  sendToRenderer('agent:stateUpdated', getAgentUiState());
  refreshTray();

  if (config.autoCheckUpdates !== false) {
    updateStartupTimer = setTimeout(() => void runAutoUpdateCheck(false), 6000);
    updateIntervalTimer = setInterval(() => void runAutoUpdateCheck(false), 4 * 60 * 60 * 1000);
  }
});

export type { ServerLifecycleState };
