import {
  dialog,
  Menu,
  Tray,
  type BrowserWindow,
  type MenuItemConstructorOptions,
} from 'electron';
import type { AgentRuntimeInfo } from '@gsm/agent-protocol';
import type { Locale, ServerLifecycleState, ServerManager } from '@gsm/core';
import { getTrayIconForState } from './trayIcon.js';

export interface TrayDeps {
  manager: ServerManager;
  getWindow: () => BrowserWindow | null;
  showWindow: () => void;
  getAgentStatus: () => AgentRuntimeInfo;
  getLocale: () => Locale;
  onQuit: () => Promise<void>;
}

const TRAY_I18N: Record<Locale, Record<string, string>> = {
  'zh-TW': {
    tooltip: 'Game Server Manager ({online}/{total} 運行中)',
    playerUnit: '人',
    start: '開啟伺服器',
    save: '立即存檔',
    stop: '安全倒數關服 (30秒)',
    openWindow: '打開桌面主控視窗',
    noServers: '尚未設定任何本機伺服器',
    agentRunning: '節點服務運行中 (Port {port} · {clients} 連線)',
    agentStopped: '節點服務未啟用',
    quit: '安全離開管理中心',
    bgTitle: 'Game Server Manager 仍在背景運作',
    bgContent: '視窗已縮小至右下角系統匣，遊戲伺服器與機器人不會中斷。右鍵圖示可隨時操作或安全離開。',
    errTitle: '操作失敗',
  },
  en: {
    tooltip: 'Game Server Manager ({online}/{total} running)',
    playerUnit: ' online',
    start: 'Start Server',
    save: 'Save World Now',
    stop: 'Safe Shutdown (30s)',
    openWindow: 'Open Control Center',
    noServers: 'No local servers configured',
    agentRunning: 'Agent Service Running (Port {port} · {clients} client(s))',
    agentStopped: 'Agent Service Stopped',
    quit: 'Safely Exit',
    bgTitle: 'Game Server Manager is still running',
    bgContent: 'Minimized to system tray. Servers and bots keep running. Right-click tray icon to manage or exit.',
    errTitle: 'Action Failed',
  },
};

function fmt(locale: Locale, key: string, params?: Record<string, string | number>): string {
  let text = TRAY_I18N[locale]?.[key] ?? TRAY_I18N['zh-TW'][key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v));
    }
  }
  return text;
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
    const locale = this.deps.getLocale();
    const agg = this.computeAggregateState();
    this.tray.setImage(getTrayIconForState(agg));

    const snaps = this.deps.manager.getSnapshots(false);
    const onlineCount = snaps.filter((s) => s.state === 'online').length;
    this.tray.setToolTip(fmt(locale, 'tooltip', { online: onlineCount, total: snaps.length }));

    const serverSubmenus: MenuItemConstructorOptions[] = snaps.map((s) => ({
      label: `${stateEmoji(s.state)} ${s.name.replace(/&/g, '&&')} (${s.playerCount}${fmt(locale, 'playerUnit')})`,
      submenu: [
        {
          label: fmt(locale, 'start'),
          enabled: s.state === 'offline',
          click: () => {
            void this.deps.manager.startServer(s.profileId).catch((err) => this.showError(err));
          },
        },
        {
          label: fmt(locale, 'save'),
          enabled: s.state === 'online' || s.state === 'closing',
          click: () => {
            void this.deps.manager.saveWorld(s.profileId).catch((err) => this.showError(err));
          },
        },
        {
          label: fmt(locale, 'stop'),
          enabled: s.state === 'online' || s.state === 'starting',
          click: () => {
            void this.deps.manager
              .stopServer(s.profileId, { countdownSec: 30 })
              .catch((err) => this.showError(err));
          },
        },
      ],
    }));

    const agentStatus = this.deps.getAgentStatus();
    const menu = Menu.buildFromTemplate([
      {
        label: fmt(locale, 'openWindow'),
        click: () => this.deps.showWindow(),
      },
      { type: 'separator' },
      ...(serverSubmenus.length > 0
        ? serverSubmenus
        : [{ label: fmt(locale, 'noServers'), enabled: false }]),
      { type: 'separator' },
      {
        label: agentStatus.running
          ? fmt(locale, 'agentRunning', { port: agentStatus.port, clients: agentStatus.connectedClients })
          : fmt(locale, 'agentStopped'),
        enabled: false,
      },
      {
        label: fmt(locale, 'quit'),
        click: () => void this.deps.onQuit(),
      },
    ]);

    this.tray.setContextMenu(menu);
  }

  showMinimizeHintOnce(): void {
    if (this.hasShownHint || !this.tray || process.platform !== 'win32') return;
    this.hasShownHint = true;
    const locale = this.deps.getLocale();
    this.tray.displayBalloon({
      title: fmt(locale, 'bgTitle'),
      content: fmt(locale, 'bgContent'),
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
    dialog.showErrorBox(fmt(this.deps.getLocale(), 'errTitle'), msg);
  }
}
