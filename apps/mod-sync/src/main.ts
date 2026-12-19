import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { decodeSyncInviteCode, type ModSyncManifest } from '@gsm/core';
import {
  computeModSyncPlan,
  executeModSyncPlan,
  fetchModSyncManifest,
  scanLocalTargetDir,
} from './syncClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface SavedSyncProfile {
  id: string;
  label: string;
  inviteCode: string;
  targetDir: string;
  lastSyncedAt?: string;
}

interface StoredData {
  locale: 'zh-TW' | 'en';
  profiles: SavedSyncProfile[];
}

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return undefined;
}

async function runHeadlessCli(): Promise<void> {
  const code = getArgValue('--code');
  const dir = getArgValue('--dir');
  if (!code || !dir) {
    console.error('[GSM ModSync] Usage: --headless --code <GSM-SYNC:...> --dir <target-folder>');
    process.exit(1);
  }
  try {
    const invite = decodeSyncInviteCode(code);
    console.log(`[GSM ModSync] Fetching manifest for ${invite.name}...`);
    const manifest = await fetchModSyncManifest(invite);
    const localScan = await scanLocalTargetDir(path.resolve(dir), manifest.adapter);
    const plan = computeModSyncPlan(manifest, localScan);
    console.log(
      `[GSM ModSync] Plan: +${plan.add.length} add, ~${plan.update.length} update, -${plan.remove.length} remove, =${plan.unchanged.length} unchanged, keep ${plan.localKeep.length} local.`
    );
    const result = await executeModSyncPlan(invite, path.resolve(dir), plan, (evt) => {
      if (evt.phase === 'done' || evt.phase === 'error') {
        console.log(`[GSM ModSync] [${evt.source.toUpperCase()}] ${evt.fileName}: ${evt.phase}${evt.message ? ` (${evt.message})` : ''}`);
      }
    });
    if (!result.ok) {
      console.error('[GSM ModSync] Finished with warnings/errors:', {
        lockedFiles: result.lockedFiles,
        errors: result.errors,
      });
      process.exit(1);
    }
    console.log(
      `[GSM ModSync] Done! Downloaded=${result.downloaded} (CDN=${result.cdnHits}, Fallback=${result.hostFallbacks}), Removed=${result.removed}`
    );
    process.exit(0);
  } catch (err) {
    console.error('[GSM ModSync] Fatal:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (process.argv.includes('--headless')) {
  void runHeadlessCli();
} else {
  const isDirWritable = (dir: string): boolean => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `.gsm-sync-w-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return true;
    } catch {
      return false;
    }
  };

  const resolveDataDir = (): string => {
    if (!app.isPackaged) return path.join(path.resolve(__dirname, '../../..'), 'data', 'mod-sync');
    const exeDir = path.dirname(app.getPath('exe'));
    const portableDir = path.join(exeDir, 'gsm-sync-data');
    if (isDirWritable(portableDir)) return portableDir;
    return app.getPath('userData');
  };

  const dataDir = resolveDataDir();
  const storePath = path.join(dataDir, 'profiles.json');

  const loadStore = (): StoredData => {
    try {
      if (fs.existsSync(storePath)) {
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as Partial<StoredData>;
        return {
          locale: parsed.locale === 'en' ? 'en' : 'zh-TW',
          profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
        };
      }
    } catch {
      // fallback default
    }
    return {
      locale: String(app.getLocale() || '').toLowerCase().startsWith('zh') ? 'zh-TW' : 'en',
      profiles: [],
    };
  };

  const saveStore = (store: StoredData): void => {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${storePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf-8');
    fs.renameSync(tmp, storePath);
  };

  let store = loadStore();
  let mainWindow: BrowserWindow | null = null;
  let lastChecked: {
    inviteCode: string;
    targetDir: string;
    manifest: ModSyncManifest;
  } | null = null;

  const sendToRenderer = (channel: string, payload: unknown) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(channel, payload);
    }
  };

  const createWindow = () => {
    const iconPath = path.join(__dirname, 'icon.png');
    mainWindow = new BrowserWindow({
      width: 820,
      height: 680,
      minWidth: 680,
      minHeight: 540,
      backgroundColor: '#0b101b',
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
      title: store.locale === 'en' ? 'GSM ModSync' : 'GSM 玩家模組同步器',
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
    mainWindow.webContents.on('will-navigate', (evt, navUrl) => {
      if (!navUrl.startsWith('file://')) evt.preventDefault();
    });
    mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  };

  const registerIpc = () => {
    ipcMain.handle('sync:getState', () => ({
      appVersion: app.getVersion(),
      locale: store.locale,
      profiles: store.profiles,
    }));

    ipcMain.handle('sync:setLocale', (_evt, raw: string) => {
      store.locale = raw === 'en' ? 'en' : 'zh-TW';
      saveStore(store);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setTitle(store.locale === 'en' ? 'GSM ModSync' : 'GSM 玩家模組同步器');
      }
      return store.locale;
    });

    ipcMain.handle('sync:pickDir', async () => {
      const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
      return res.canceled ? '' : res.filePaths[0] || '';
    });

    ipcMain.handle('sync:openDir', async (_evt, targetDir: string) => {
      const clean = String(targetDir || '').trim();
      if (!clean || !fs.existsSync(clean)) return false;
      return (await shell.openPath(clean)) === '';
    });

    ipcMain.handle('sync:saveProfile', (_evt, payload: { id?: string; inviteCode: string; targetDir: string; label?: string }) => {
      const invite = decodeSyncInviteCode(payload.inviteCode);
      const id = payload.id || `${invite.profileId}-${Date.now().toString(36)}`;
      const entry: SavedSyncProfile = {
        id,
        label: String(payload.label || invite.name || invite.profileId).trim(),
        inviteCode: String(payload.inviteCode || '').trim(),
        targetDir: String(payload.targetDir || '').trim(),
      };
      const idx = store.profiles.findIndex((p) => p.id === id);
      if (idx >= 0) store.profiles[idx] = entry;
      else store.profiles.push(entry);
      saveStore(store);
      return { profile: entry, profiles: store.profiles };
    });

    ipcMain.handle('sync:deleteProfile', (_evt, id: string) => {
      store.profiles = store.profiles.filter((p) => p.id !== id);
      saveStore(store);
      return store.profiles;
    });

    ipcMain.handle(
      'sync:checkDiff',
      async (_evt, payload: { inviteCode: string; targetDir: string; selectedOptionalFiles?: string[] }) => {
        const invite = decodeSyncInviteCode(payload.inviteCode);
        const targetDir = path.resolve(String(payload.targetDir || '').trim());
        const manifest = await fetchModSyncManifest(invite);
        const localScan = await scanLocalTargetDir(targetDir, manifest.adapter);
        const selectedSet = Array.isArray(payload.selectedOptionalFiles)
          ? new Set(payload.selectedOptionalFiles)
          : undefined;
        const plan = computeModSyncPlan(manifest, localScan, selectedSet);
        lastChecked = { inviteCode: payload.inviteCode, targetDir, manifest };
        return {
          inviteName: invite.name,
          manifest: {
            serverName: manifest.serverName,
            adapter: manifest.adapter,
            relativeDir: manifest.relativeDir,
            revision: manifest.revision,
            totalFiles: manifest.files.length,
          },
          plan,
        };
      }
    );

    ipcMain.handle(
      'sync:runSync',
      async (_evt, payload: { profileId?: string; inviteCode: string; targetDir: string; selectedOptionalFiles?: string[] }) => {
        const invite = decodeSyncInviteCode(payload.inviteCode);
        const targetDir = path.resolve(String(payload.targetDir || '').trim());
        const manifest =
          lastChecked && lastChecked.inviteCode === payload.inviteCode && lastChecked.targetDir === targetDir
            ? lastChecked.manifest
            : await fetchModSyncManifest(invite);
        const localScan = await scanLocalTargetDir(targetDir, manifest.adapter);
        const selectedSet = Array.isArray(payload.selectedOptionalFiles)
          ? new Set(payload.selectedOptionalFiles)
          : undefined;
        const plan = computeModSyncPlan(manifest, localScan, selectedSet);
        const result = await executeModSyncPlan(invite, targetDir, plan, (evt) => {
          sendToRenderer('sync:progress', evt);
        });
        if (payload.profileId) {
          const idx = store.profiles.findIndex((p) => p.id === payload.profileId);
          if (idx >= 0) {
            store.profiles[idx]!.lastSyncedAt = new Date().toISOString();
            saveStore(store);
          }
        }
        return result;
      }
    );
  };

  void app.whenReady().then(() => {
    registerIpc();
    createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
