/**
 * 統一四態伺服器生命週期狀態
 */
export type ServerLifecycleState = 'offline' | 'starting' | 'online' | 'closing';

export type AdapterKind =
  | 'minecraft'
  | 'palworld'
  | 'terraria'
  | 'valheim'
  | 'satisfactory'
  | '7dtd'
  | 'factorio'
  | 'generic';

export type NetworkProtocol = 'tcp' | 'udp';

export interface PlayerInfo {
  name: string;
  id?: string;
  level?: number;
}

export interface ServerMetrics {
  cpuPercent?: number;
  memoryMB?: number;
  uptimeSec?: number;
}

export interface ClosingInfo {
  until: string; // ISO-8601 timestamp
  message: string;
  isRestart: boolean;
}

export interface ServerSnapshot {
  profileId: string;
  name: string;
  adapter: AdapterKind;
  state: ServerLifecycleState;
  managedByApp: boolean;
  pid?: number;
  version?: string;
  motd?: string;
  players: PlayerInfo[];
  playerCount: number;
  maxPlayers?: number;
  latencyMs?: number;
  probeError?: string;
  port?: number;
  metrics?: ServerMetrics;
  closing?: ClosingInfo;
  backingUp?: boolean;
  checkedAt: string; // ISO-8601 timestamp
}

export interface BackupRecord {
  id: string;
  profileId: string;
  fileName: string;
  filePath: string;
  sizeBytes: number;
  createdAt: string; // ISO-8601 timestamp
  trigger: 'manual' | 'scheduled' | 'pre-shutdown';
}

export interface LaunchConfig {
  workingDir: string;
  executable: string;
  args: string[];
  startupTimeoutSec: number;
  shutdownTimeoutSec: number;
}

export interface NetworkConfig {
  host: string;
  port: number;
  protocol: NetworkProtocol;
}

export interface BackupConfig {
  enabled: boolean;
  sourceDirs: string[];
  outputDir: string;
  maxKeep: number;
  backupBeforeShutdown: boolean;
  cronSchedule?: string;
}

export interface DiscordProfileConfig {
  statusChannelId?: string;
  announceChannelId?: string;
  channelNames: Record<ServerLifecycleState, string>;
  notifyOnStart: boolean;
  notifyOnShutdown: boolean;
  notifyOnCrash: boolean;
}

export interface ScheduledBroadcast {
  cron: string;
  message: string;
}

export interface ScheduleConfig {
  autoSaveIntervalMin: number;
  restartCron: string;
  restartCountdownSec: number;
  restartMessage: string;
  backupOnlyWhenOnline: boolean;
  broadcasts: ScheduledBroadcast[];
}

export interface QuickCommandItem {
  id: string;
  label: string;
  command: string;
  category?: string;
  confirm?: boolean;
  fillOnly?: boolean;
}

export interface SteamUpdateConfig {
  enabled: boolean;
  appId: string;
  branch?: string;
  installDir?: string;
  backupBeforeUpdate: boolean;
  validate?: boolean;
  steamCmdPath?: string;
}

export interface SmartOpsConfig {
  autoRestartOnCrash: boolean;
  maxCrashRestarts: number;
  crashWindowMin: number;
  idleShutdownMin: number;
  allowDiscordWakeStart: boolean;
  alertMemoryThresholdMB: number;
  alertLatencyThresholdMs: number;
  alertDiskMinFreeGB: number;
}

export interface PublicInfoConfig {
  connectAddress?: string;
  modpackUrl?: string;
  modpackLabel?: string;
}

export type ModDistributionTag = 'required' | 'server-only' | 'optional';

export interface ModSyncProfileConfig {
  enabled: boolean;
  syncToken?: string;
  relativeDir?: string;
  allowedExtensions?: string[];
  enableModrinthLookup?: boolean;
  publicBaseUrl?: string;
  fileTags?: Record<string, ModDistributionTag>;
}

export interface ServerProfile {
  id: string;
  name: string;
  adapter: AdapterKind;
  enabled: boolean;
  publicVisible: boolean;
  launch: LaunchConfig;
  network: NetworkConfig;
  adapterOptions: Record<string, unknown>;
  backup: BackupConfig;
  discord?: DiscordProfileConfig;
  schedules?: ScheduleConfig;
  quickCommands?: QuickCommandItem[];
  steamUpdate?: SteamUpdateConfig;
  smartOps?: SmartOpsConfig;
  publicInfo?: PublicInfoConfig;
  modSync?: ModSyncProfileConfig;
}
