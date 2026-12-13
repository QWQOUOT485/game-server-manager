import {
  dialog,
  Menu,
  shell,
  Tray,
  type BrowserWindow,
  type MenuItemConstructorOptions,
} from 'electron';
import type { ServerLifecycleState, ServerManager } from '@gsm/core';
import type { StatusWebRuntimeInfo } from '@gsm/status-web';
import { getTrayIconForState } from './trayIcon.js';

export interface TrayDeps {
  manager: ServerManager;
  getWindow: () => BrowserWindow | null;
  showWindow: () => void;
  getWebStatus: () => StatusWebRuntimeInfo;
  onQuit: () => Promise<void>;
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

export class TrayController {
  private tray: Tray | null = null;
  private hasShownHint = false;

  constructor(private readonly deps: TrayDeps) {}

  init(): void {
    if (this.tray) return;
    this.tray = new Tray(getTrayIconForState(this.computeAggregateState()));
    this.tray.on('double-click', () => this.deps.showWindow());
    this.refresh();
  }

  refresh(): void {
    if (!this.tray) return;
    const agg = this.computeAggregateState();
    this.tray.setImage(getTrayIconForState(agg));

    const snaps = this.deps.manager.getSnapshots(false);
    const onlineCount = snaps.filter((s) => s.state === 'online').length;
    this.tray.setToolTip(`Game Server Manager (${onlineCount}/${snaps.length} 運行中)`);

    const serverSubmenus: MenuItemConstructorOptions[] = snaps.map((s) => ({
      label: `${stateEmoji(s.state)} ${s.name} (${s.playerCount}人)`,
      submenu: [
        {
          label: '開啟伺服器',
          enabled: s.state === 'offline',
          click: () => {
            void this.deps.manager.startServer(s.profileId).catch((err) => this.showError(err));
          },
        },
        {
          label: '立即存檔',
          enabled: s.state === 'online' || s.state === 'closing',
          click: () => {
            void this.deps.manager.saveWorld(s.profileId).catch((err) => this.showError(err));
          },
        },
        {
          label: '安全倒數關服 (30秒)',
          enabled: s.state === 'online' || s.state === 'starting',
          click: () => {
            void this.deps.manager
              .stopServer(s.profileId, { countdownSec: 30 })
              .catch((err) => this.showError(err));
          },
        },
      ],
    }));

    const webStatus = this.deps.getWebStatus();
    const menu = Menu.buildFromTemplate([
      {
        label: '打開桌面管理視窗',
        click: () => this.deps.showWindow(),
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
        click: () => void this.deps.onQuit(),
      },
    ]);

    this.tray.setContextMenu(menu);
  }

  showMinimizeHintOnce(): void {
    if (this.hasShownHint || !this.tray || process.platform !== 'win32') return;
    this.hasShownHint = true;
    this.tray.displayBalloon({
      title: 'Game Server Manager 仍在背景運作',
      content: '視窗已縮小至右下角系統匣，遊戲伺服器與機器人不會中斷。右鍵圖示可隨時操作或安全離開。',
    });
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }

  private computeAggregateState(): ServerLifecycleState {
    const snaps = this.deps.manager.getSnapshots(false);
    if (snaps.some((s) => s.state === 'closing')) return 'closing';
    if (snaps.some((s) => s.state === 'starting')) return 'starting';
    if (snaps.some((s) => s.state === 'online')) return 'online';
    return 'offline';
  }

  private showError(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    const win = this.deps.getWindow();
    if (win && !win.isDestroyed()) {
      dialog.showErrorBox('操作失敗', msg);
    }
  }
}
