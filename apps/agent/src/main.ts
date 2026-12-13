import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Tray } from 'electron';
import { createDefaultAdapters, getLocalIpv4Interfaces, LanDiscoveryService } from '@gsm/adapters';
import { AgentServer } from '@gsm/agent-protocol';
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
  type ServerLifecycleState,
  type ServerProfile,
  type UpdateCheckResult,
} from '@gsm/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

let config: GlobalRuntimeConfig = loadGlobalConfig(rootDir);
const pairingKey = ensureAgentPairingKey(rootDir, false);
config.agentPairingKey = pairingKey;
registerCrashGuard({ logDir: config.crashLogsDir, exitOnFatal: false });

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
let latestUpdateCheck: UpdateCheckResult | null = null;

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

const agentServer = new AgentServer(manager, {
  host: config.agentHost,
  port: config.agentPort,
  pairingKey,
  role: 'agent',
  appVersion: currentAppVersion,
  crashLogsDir: config.crashLogsDir,
  onClientsChange: () => {
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    refreshTray();
  },
});

const lanDiscovery = new LanDiscoveryService({
  role: 'agent',
  getAppVersion: () => currentAppVersion,
  getAgentInfo: () => {
    const st = agentServer.getStatus();
    return { running: st.running, port: st.port };
  },
  getLocalServers: () =>
    manager.getProfiles().map((p) => {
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
  return {
    appVersion: currentAppVersion,
    hostname: os.hostname(),
    localIps: getLocalIpv4Interfaces().map((i) => i.address),
    agentPort: st.port,
    agentRunning: st.running,
    connectedClients: st.connectedClients,
    pairingKey: config.agentPairingKey,
    profiles: manager.getProfiles(),
    snapshots: manager.getSnapshots(false),
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    updateCheck: latestUpdateCheck,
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
    title: 'GSM 接收器節點',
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
    }
  });
}

function refreshTray(): void {
  if (!tray) return;
  const st = agentServer.getStatus();
  const snaps = manager.getSnapshots(false);
  const onlineCount = snaps.filter((s) => s.state === 'online').length;
  tray.setToolTip(`GSM 接收器節點 (${onlineCount}/${snaps.length} 運行中 · ${st.connectedClients} 個主控連線)`);

  const menu = Menu.buildFromTemplate([
    { label: '打開接收器視窗', click: () => showWindow() },
    { label: `複製配對金鑰 (${config.agentPairingKey})`, click: () => clipboard.writeText(config.agentPairingKey) },
    { type: 'separator' },
    {
      label: '安全離開節點',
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

async function handleSafeQuit(): Promise<void> {
  if (isQuitting) return;
  if (manager.hasRunningManagedServers()) {
    showWindow();
    const res = await dialog.showMessageBox(mainWindow!, {
      type: 'warning',
      buttons: ['安全存檔並關服後離開', '縮小至系統匣繼續運作', '取消'],
      defaultId: 0,
      cancelId: 2,
      title: '尚有伺服器正在運行',
      message: '偵測到本機仍有遊戲伺服器運行中。',
      detail: '直接結束會中斷存檔保護！建議先安全存檔關服。',
    });
    if (res.response === 2) return;
    if (res.response === 1) {
      mainWindow?.hide();
      return;
    }
    await manager.shutdownAllManaged(10);
  }
  isQuitting = true;
  smartOpsGuard.stop();
  scheduler.stop();
  lanDiscovery.stop();
  manager.stopMonitoring();
  await agentServer.stop();
  tray?.destroy();
  app.quit();
}

async function quitAndInstallUpdate(downloaded: DownloadedUpdateInfo): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;
  smartOpsGuard.stop();
  scheduler.stop();
  lanDiscovery.stop();
  manager.stopMonitoring();
  if (manager.hasRunningManagedServers()) {
    await Promise.race([
      manager.shutdownAllManaged(5),
      new Promise<void>((r) => setTimeout(r, 45_000)),
    ]);
  }
  await Promise.race([agentServer.stop(), new Promise<void>((r) => setTimeout(r, 3000))]);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
    mainWindow = null;
  }
  tray?.destroy();
  app.releaseSingleInstanceLock();

  const exePath = app.getPath('exe');
  updater.spawnWindowsUpdateHelper({
    pid: process.pid,
    installMode: 'unpacked',
    downloadedFile: downloaded.filePath,
    targetPath: path.dirname(exePath),
    relaunchExe: exePath,
    runningExeDir: path.dirname(exePath),
    workDir: path.dirname(downloaded.filePath),
  });
  await new Promise((r) => setTimeout(r, 300));
  app.exit(0);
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
  ipcMain.handle('agent:startServer', (_evt, id: string) => manager.startServer(id));
  ipcMain.handle('agent:stopServer', (_evt, id: string) => manager.stopServer(id, { countdownSec: 30 }));
  ipcMain.handle('agent:restartServer', (_evt, id: string) => manager.restartServer(id, { countdownSec: 30 }));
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
    const saved = manager.upsertProfile({
      id,
      name: String(partial.name || id).trim(),
      adapter: partial.adapter || existing?.adapter || 'minecraft',
      enabled: true,
      publicVisible: true,
      launch: {
        workingDir: String(partial.launch?.workingDir || '').trim(),
        executable: String(partial.launch?.executable || '').trim(),
        args: Array.isArray(partial.launch?.args) ? partial.launch.args : existing?.launch.args || [],
        startupTimeoutSec: existing?.launch.startupTimeoutSec ?? 300,
        shutdownTimeoutSec: existing?.launch.shutdownTimeoutSec ?? 180,
      },
      network: {
        host: String(partial.network?.host || '127.0.0.1').trim(),
        port: Number(partial.network?.port || 25565),
        protocol: partial.network?.protocol === 'udp' ? 'udp' : 'tcp',
      },
      adapterOptions: existing?.adapterOptions || {},
      backup: existing?.backup || {
        enabled: true,
        sourceDirs: ['world'],
        outputDir: '',
        maxKeep: 10,
        backupBeforeShutdown: false,
      },
      schedules: existing?.schedules,
      quickCommands: existing?.quickCommands,
      steamUpdate: existing?.steamUpdate,
      smartOps: existing?.smartOps,
    });
    scheduler.reloadProfiles();
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    refreshTray();
    return saved;
  });
  ipcMain.handle('agent:deleteProfile', (_evt, id: string) => {
    const ok = manager.removeProfile(id);
    scheduler.reloadProfiles();
    sendToRenderer('agent:stateUpdated', getAgentUiState());
    refreshTray();
    return ok;
  });
  ipcMain.handle('agent:checkUpdate', async () => {
    try {
      const res = await updater.checkForUpdates({
        currentVersion: currentAppVersion,
        installMode: app.isPackaged ? 'unpacked' : 'dev',
        includeSkipped: true,
      });
      latestUpdateCheck = res;
      return { ok: true, result: res };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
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
      const workDir = path.join(app.getPath('temp'), `gsm-agent-update-${check.latestVersion}`);
      const downloaded = await updater.downloadUpdateAsset(check, workDir, (evt) => {
        sendToRenderer('agent:updateProgress', evt);
      });
      if (!app.isPackaged) {
        return { ok: true, devMode: true, filePath: downloaded.filePath };
      }
      setTimeout(() => void quitAndInstallUpdate(downloaded), 250);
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
  manager.loadAllProfiles();
  manager.startMonitoring();
  scheduler.start();
  smartOpsGuard.start();
  await agentServer.start();
  lanDiscovery.start();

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
});

export type { ServerLifecycleState };
