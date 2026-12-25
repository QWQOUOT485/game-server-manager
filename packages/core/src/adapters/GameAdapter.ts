import type { AdapterKind, PlayerInfo, ServerProfile } from '../types/server.js';

export interface LaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

export interface ProbeResult {
  reachable: boolean;
  version?: string;
  motd?: string;
  players?: PlayerInfo[];
  playerCount?: number;
  maxPlayers?: number;
  latencyMs?: number;
  resolvedPort?: number;
  playerCountKnown?: boolean;
  error?: string;
}

export type ConsoleSignal =
  | { type: 'ready' }
  | { type: 'listening'; port: number }
  | { type: 'saved' }
  | { type: 'player_join'; playerName: string }
  | { type: 'player_leave'; playerName: string }
  | { type: 'fatal'; detail: string }
  | { type: 'none' };

export interface CommandChannel {
  /** 透過託管子程序的 stdin 送出主控台指令（若伺服器非由 App 啟動則可能回傳 false） */
  writeStdin(command: string): boolean;
  /** 依環境變數名稱安全讀取 .env 內的機密（密碼 / Token） */
  getSecret(secretRef: string): string | undefined;
}

export interface ShutdownRequest {
  countdownSec: number;
  message: string;
  isRestart: boolean;
  signal?: AbortSignal;
}

/**
 * 通用遊戲伺服器適配器契約
 * 任何新遊戲只需實作此介面，即可無縫接入桌面主控台、跨電腦節點協定、Discord 機器人與備份系統。
 */
export interface GameAdapter {
  readonly kind: AdapterKind;

  /** 建構啟動子程序的執行檔、參數與工作目錄 */
  buildLaunchSpec(profile: ServerProfile): LaunchSpec;

  /** 解析單行主控台輸出，辨識啟動完成、存檔完成、玩家進出或嚴重錯誤 */
  parseConsoleLine(profile: ServerProfile, line: string): ConsoleSignal;

  /** 探測伺服器網路可達性與即時狀態（TCP Ping / UDP / REST API） */
  probeStatus(profile: ServerProfile, channel: CommandChannel): Promise<ProbeResult>;

  /** 送出單一控制台指令 */
  sendCommand(profile: ServerProfile, channel: CommandChannel, command: string): Promise<void>;

  /** 向伺服器內全體玩家廣播訊息 */
  broadcast(profile: ServerProfile, channel: CommandChannel, message: string): Promise<void>;

  /** 觸發遊戲世界即時存檔 */
  saveWorld(profile: ServerProfile, channel: CommandChannel): Promise<void>;

  /** 執行安全倒數關服流程（廣播 -> 存檔 -> 送出優雅停機指令） */
  gracefulShutdown(
    profile: ServerProfile,
    channel: CommandChannel,
    request: ShutdownRequest
  ): Promise<void>;

  /** 偵測磁碟上已安裝的伺服器核心與版本（如 Fabric 1.21.1 / Forge 1.20.1 / Java 1.21.1） */
  detectInstalledVersion?(profile: ServerProfile): string | undefined;

  /** 熱備份前鉤子（例如 Minecraft 的 save-off + save-all flush） */
  beforeBackup?(profile: ServerProfile, channel: CommandChannel): Promise<void>;

  /** 熱備份後鉤子（例如 Minecraft 的 save-on） */
  afterBackup?(profile: ServerProfile, channel: CommandChannel): Promise<void>;
}
