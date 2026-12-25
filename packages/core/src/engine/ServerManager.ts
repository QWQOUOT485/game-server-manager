import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandChannel, GameAdapter } from '../adapters/GameAdapter.js';
import {
  deleteProfileFile,
  loadProfiles,
  saveProfile,
  type GlobalRuntimeConfig,
} from '../config/ConfigLoader.js';
import { TypedEventBus, type ConsoleLogEvent } from '../events/EventBus.js';
import type {
  AdapterKind,
  BackupRecord,
  ClosingInfo,
  PlayerInfo,
  ServerLifecycleState,
  ServerProfile,
  ServerSnapshot,
} from '../types/server.js';
import { BackupManager } from './BackupManager.js';
import { writeCrashLog } from './CrashGuard.js';
import { clearProcessMetricSample, probeProcessMetrics } from './MetricsProbe.js';
import { ProcessRunner } from './ProcessRunner.js';
import {
  buildSteamCmdArgs,
  detectSteamCmd,
  runSteamCmdProcess,
  type SteamUpdateResult,
} from './SteamCmdManager.js';
import { TelemetryStore } from './TelemetryStore.js';
import { isSameOrParent, normalizePathForCompare } from '../utils/path.js';
import { sleep } from '../utils/time.js';

interface ManagedServerRuntime {
  profile: ServerProfile;
  runner: ProcessRunner;
  state: ServerLifecycleState;
  snapshot: ServerSnapshot;
  detectedPort?: number;
  lastProbeError?: string;
  closing?: ClosingInfo;
  trackedPlayers: Map<string, PlayerInfo>;
  startupTimer?: NodeJS.Timeout;
  closingTimer?: NodeJS.Timeout;
  stopAbortController?: AbortController;
  isOperationBusy: boolean;
  generation: number;
  readyInFlight: boolean;
}

export interface StopOptions {
  countdownSec?: number;
  message?: string;
  isRestart?: boolean;
  skipPreShutdownBackup?: boolean;
}

export interface RemoveProfileOptions {
  deleteFiles?: boolean;
}

export function validateDeletableWorkingDir(
  workingDir: string,
  rootDir: string,
  allProfiles: ServerProfile[],
  targetProfileId: string
): string {
  const trimmed = String(workingDir || '').trim();
  if (!trimmed) {
    throw new Error('此伺服器設定檔未設定工作目錄路徑，無法刪除伺服器檔案');
  }

  let resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到伺服器資料夾：${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`指定的工作目錄不是資料夾：${resolved}`);
  }
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    throw new Error(`無法解析伺服器資料夾實際路徑：${resolved}`);
  }

  const root = path.parse(resolved).root;
  if (normalizePathForCompare(resolved) === normalizePathForCompare(root)) {
    throw new Error(`拒絕刪除磁碟根目錄：${resolved}`);
  }

  const protectedDirs = [os.homedir(), os.tmpdir(), process.cwd(), rootDir].filter(Boolean);
  for (const pd of protectedDirs) {
    let resolvedPd = path.resolve(pd);
    try {
      if (fs.existsSync(resolvedPd)) resolvedPd = fs.realpathSync(resolvedPd);
    } catch {
      // keep resolvedPd
    }
    if (isSameOrParent(resolved, resolvedPd)) {
      throw new Error(`安全防護已拒絕刪除系統或程式重要目錄：${resolved}`);
    }
  }

  const criticalOsSubtrees =
    process.platform === 'win32'
      ? [
          path.join(root, 'Windows'),
          path.join(root, 'Program Files'),
          path.join(root, 'Program Files (x86)'),
          path.join(root, 'ProgramData'),
          path.join(root, 'Boot'),
          path.join(root, 'Recovery'),
        ]
      : ['/usr', '/etc', '/var', '/bin', '/sbin'];

  for (const sd of criticalOsSubtrees) {
    if (
      normalizePathForCompare(resolved) === normalizePathForCompare(sd) ||
      isSameOrParent(sd, resolved)
    ) {
      throw new Error(`安全防護已拒絕刪除系統目錄：${resolved}`);
    }
  }

  const exactSystemDirs = process.platform === 'win32' ? [path.join(root, 'Users')] : ['/home', '/root'];
  for (const sd of exactSystemDirs) {
    if (normalizePathForCompare(resolved) === normalizePathForCompare(sd)) {
      throw new Error(`安全防護已拒絕刪除系統目錄：${resolved}`);
    }
  }

  for (const p of allProfiles) {
    if (p.id === targetProfileId) continue;
    const otherDir = p.launch?.workingDir?.trim();
    if (!otherDir) continue;
    let otherResolved = path.resolve(otherDir);
    try {
      if (fs.existsSync(otherResolved)) otherResolved = fs.realpathSync(otherResolved);
    } catch {
      // keep resolved path
    }
    if (isSameOrParent(resolved, otherResolved) || isSameOrParent(otherResolved, resolved)) {
      throw new Error(
        `此資料夾與其他伺服器「${p.name}」共用或互為上下層目錄，已拒絕刪除以避免誤刪`
      );
    }
  }

  return resolved;
}

export class ServerManager {
  public readonly events = new TypedEventBus();
  public readonly backups: BackupManager;
  public readonly telemetry: TelemetryStore;

  private readonly adapters = new Map<AdapterKind, GameAdapter>();
  private readonly servers = new Map<string, ManagedServerRuntime>();
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private shuttingDown = false;

  constructor(private readonly config: GlobalRuntimeConfig) {
    this.backups = new BackupManager(path.join(config.rootDir, 'backups'));
    this.telemetry = new TelemetryStore(path.join(config.rootDir, 'data', 'telemetry.json'));
  }

  registerAdapter(adapter: GameAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  getAdapter(kind: AdapterKind): GameAdapter {
    const adapter = this.adapters.get(kind);
    if (!adapter) {
      throw new Error(`找不到適配器: ${kind}`);
    }
    return adapter;
  }

  loadAllProfiles(): ServerProfile[] {
    const profiles = loadProfiles(this.config.profilesDir);
    const loadedIds = new Set<string>();

    for (const profile of profiles) {
      loadedIds.add(profile.id);
      const existing = this.servers.get(profile.id);
      if (existing) {
        const launchChanged =
          existing.profile.adapter !== profile.adapter ||
          existing.profile.launch.workingDir !== profile.launch.workingDir ||
          existing.profile.launch.executable !== profile.launch.executable;
        if (existing.profile.network.port !== profile.network.port) {
          existing.detectedPort = undefined;
        }
        existing.profile = profile;
        existing.generation += 1;
        existing.readyInFlight = false;
        const detectedVersion = launchChanged
          ? this.adapters.get(profile.adapter)?.detectInstalledVersion?.(profile)
          : existing.snapshot.version || this.adapters.get(profile.adapter)?.detectInstalledVersion?.(profile);
        existing.snapshot = {
          ...existing.snapshot,
          name: profile.name,
          adapter: profile.adapter,
          version: detectedVersion,
          port: existing.detectedPort ?? profile.network.port,
        };
      } else {
        this.servers.set(profile.id, this.createRuntime(profile));
      }
    }

    // 只移除未在執行中的已刪除 profile
    for (const [id, rt] of this.servers.entries()) {
      if (!loadedIds.has(id) && !rt.runner.isRunning) {
        this.clearTimers(rt);
        this.servers.delete(id);
      }
    }

    return profiles;
  }

  getProfiles(): ServerProfile[] {
    return Array.from(this.servers.values()).map((rt) => rt.profile);
  }

  getProfile(profileId: string): ServerProfile | undefined {
    return this.servers.get(profileId)?.profile;
  }

  upsertProfile(profile: ServerProfile): ServerProfile {
    const saved = saveProfile(this.config.profilesDir, profile);
    const existing = this.servers.get(saved.id);
    if (existing) {
      const portChanged = existing.profile.network.port !== saved.network.port;
      const launchChanged =
        existing.profile.adapter !== saved.adapter ||
        existing.profile.launch.workingDir !== saved.launch.workingDir ||
        existing.profile.launch.executable !== saved.launch.executable;
      existing.profile = saved;
      existing.generation += 1;
      existing.readyInFlight = false;
      if (portChanged) {
        existing.detectedPort = undefined;
      }
      if (!saved.enabled && !existing.runner.isRunning) {
        this.clearTimers(existing);
        existing.closing = undefined;
        existing.trackedPlayers.clear();
        existing.lastProbeError = undefined;
        const offlinePatch: Partial<ServerSnapshot> = {
          name: saved.name,
          adapter: saved.adapter,
          state: 'offline',
          managedByApp: false,
          pid: undefined,
          players: [],
          playerCount: 0,
          latencyMs: undefined,
          probeError: undefined,
          metrics: undefined,
          closing: undefined,
          port: saved.network.port,
        };
        if (existing.state !== 'offline') {
          this.updateSnapshot(existing, offlinePatch);
          this.transitionState(existing, 'offline');
        } else {
          this.updateSnapshot(existing, offlinePatch);
          this.events.emit('server:snapshotUpdated', existing.snapshot);
        }
      } else {
        const detectedVersion = launchChanged
          ? this.adapters.get(saved.adapter)?.detectInstalledVersion?.(saved)
          : existing.snapshot.version || this.adapters.get(saved.adapter)?.detectInstalledVersion?.(saved);
        existing.snapshot = {
          ...existing.snapshot,
          name: saved.name,
          adapter: saved.adapter,
          version: detectedVersion,
          port: existing.detectedPort ?? saved.network.port,
        };
        this.events.emit('server:snapshotUpdated', existing.snapshot);
      }
    } else {
      const rt = this.createRuntime(saved);
      this.servers.set(saved.id, rt);
      this.events.emit('server:snapshotUpdated', rt.snapshot);
    }
    return saved;
  }

  removeProfile(profileId: string, options?: RemoveProfileOptions): boolean {
    const rt = this.servers.get(profileId);
    if (rt && rt.runner.isRunning) {
      throw new Error('伺服器仍在執行中，請先安全關服再刪除設定檔');
    }
    if (rt && rt.isOperationBusy) {
      throw new Error('伺服器正在執行其他作業中，請稍候再刪除');
    }
    if (this.backups.isBackingUp(profileId)) {
      throw new Error('伺服器正在執行備份中，請待備份完成後再刪除');
    }
    if (options?.deleteFiles === true) {
      if (rt && (rt.state === 'online' || rt.state === 'starting' || rt.state === 'closing')) {
        throw new Error('偵測到伺服器仍在運行中，請先完全關服再刪除伺服器檔案');
      }
      const workingDir = rt?.profile.launch.workingDir ?? '';
      const resolvedDir = validateDeletableWorkingDir(
        workingDir,
        this.config.rootDir,
        this.getProfiles(),
        profileId
      );
      fs.rmSync(resolvedDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
    }
    this.clearTimers(rt);
    this.servers.delete(profileId);
    return deleteProfileFile(this.config.profilesDir, profileId);
  }

  getSnapshots(publicOnly = false): ServerSnapshot[] {
    const list: ServerSnapshot[] = [];
    for (const rt of this.servers.values()) {
      if (publicOnly && !rt.profile.publicVisible) continue;
      list.push(rt.snapshot);
    }
    return list;
  }

  getSnapshot(profileId: string): ServerSnapshot | undefined {
    return this.servers.get(profileId)?.snapshot;
  }

  getConsoleHistory(profileId: string): ConsoleLogEvent[] {
    return this.servers.get(profileId)?.runner.getHistory() ?? [];
  }

  hasRunningManagedServers(): boolean {
    for (const rt of this.servers.values()) {
      if (rt.runner.isRunning) return true;
    }
    return false;
  }

  startMonitoring(): void {
    if (this.pollTimer) return;
    void this.pollAllServers();
    this.pollTimer = setInterval(() => {
      void this.pollAllServers();
    }, this.config.pollIntervalMs);
  }

  stopMonitoring(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.telemetry.flush();
  }

  async startServer(profileId: string): Promise<ServerSnapshot> {
    if (this.shuttingDown) {
      throw new Error('管理程式正在關閉中，已拒絕啟動伺服器');
    }
    const rt = this.requireRuntime(profileId);
    if (rt.isOperationBusy) {
      throw new Error(`伺服器「${rt.profile.name}」正在執行其他作業中，請稍候再試`);
    }
    if (rt.runner.isRunning || rt.state === 'starting' || rt.state === 'closing') {
      throw new Error(`伺服器「${rt.profile.name}」目前狀態為 ${rt.state}，無法重複啟動`);
    }

    rt.isOperationBusy = true;
    try {
      return await this.executeStartServer(rt);
    } finally {
      rt.isOperationBusy = false;
    }
  }

  private async executeStartServer(rt: ManagedServerRuntime): Promise<ServerSnapshot> {
    const adapter = this.getAdapter(rt.profile.adapter);
    const channel = this.makeCommandChannel(rt);

    // 啟動前先確認是不是已經被外部手動啟動了
    const preProbe = await adapter.probeStatus(rt.profile, channel);
    if (preProbe.reachable) {
      this.updateSnapshot(rt, {
        managedByApp: false,
        version: preProbe.version,
        motd: preProbe.motd,
        players: preProbe.players ?? [],
        playerCount: preProbe.playerCount ?? (preProbe.players?.length ?? 0),
        maxPlayers: preProbe.maxPlayers,
        latencyMs: preProbe.latencyMs,
      });
      this.transitionState(rt, 'online');
      throw new Error(`偵測到伺服器「${rt.profile.name}」已在 Port ${rt.profile.network.port} 運行中（外部啟動），不重複啟動`);
    }

    if (!rt.profile.launch.executable || !rt.profile.launch.workingDir) {
      throw new Error(
        '此設定檔未設定本機執行檔路徑（純監控模式），請在伺服器主機端或透過「機台看板」配對接收器節點後啟動。'
      );
    }

    const spec = adapter.buildLaunchSpec(rt.profile);
    rt.trackedPlayers.clear();
    rt.closing = undefined;
    rt.detectedPort = undefined;
    rt.lastProbeError = undefined;
    rt.readyInFlight = false;
    rt.generation += 1;

    this.pushSystemLog(rt, `正在啟動「${rt.profile.name}」(${spec.command})`);

    const pid = rt.runner.start(spec, {
      onLine: (evt) => {
        this.events.emit('server:consoleLog', evt);
        this.handleConsoleLine(rt, adapter, evt.line);
      },
      onSpawnError: (err) => {
        this.pushSystemLog(rt, `啟動失敗: ${err.message}`, 'error');
        this.clearTimers(rt);
        rt.closing = undefined;
        rt.generation += 1;
        this.updateSnapshot(rt, {
          managedByApp: false,
          pid: undefined,
          metrics: undefined,
          closing: undefined,
          probeError: undefined,
        });
        this.transitionState(rt, 'offline');
      },
      onExit: (code, signal) => {
        this.handleProcessExit(rt, code, signal);
      },
    });

    this.updateSnapshot(rt, {
      managedByApp: true,
      pid,
      players: [],
      playerCount: 0,
      closing: undefined,
      probeError: undefined,
    });
    this.transitionState(rt, 'starting');

    // 啟動逾時防護
    rt.startupTimer = setTimeout(() => {
      if (rt.state === 'starting') {
        this.pushSystemLog(
          rt,
          `啟動等待已超過 ${rt.profile.launch.startupTimeoutSec} 秒，將持續透過網路探測確認狀態`,
          'warn'
        );
      }
    }, rt.profile.launch.startupTimeoutSec * 1000);
    rt.startupTimer.unref?.();

    return rt.snapshot;
  }

  async stopServer(profileId: string, options: StopOptions = {}): Promise<ServerSnapshot> {
    const rt = this.requireRuntime(profileId);
    if (rt.isOperationBusy) {
      throw new Error(`伺服器「${rt.profile.name}」正在執行其他關服/重啟作業中`);
    }
    if (rt.state === 'offline' && !rt.runner.isRunning) {
      return rt.snapshot;
    }

    rt.isOperationBusy = true;
    try {
      return await this.executeStopServer(rt, options);
    } finally {
      rt.isOperationBusy = false;
    }
  }

  private async executeStopServer(rt: ManagedServerRuntime, options: StopOptions = {}): Promise<ServerSnapshot> {
    if (rt.state === 'offline' && !rt.runner.isRunning) {
      return rt.snapshot;
    }

    const adapter = this.getAdapter(rt.profile.adapter);
    const channel = this.makeCommandChannel(rt);

    const defaultCountdown = Number(rt.profile.adapterOptions.defaultShutdownCountdownSec ?? 30);
    const defaultMessage = String(
      rt.profile.adapterOptions.defaultShutdownMessage ??
        (options.isRestart ? '伺服器即將重啟，請注意保存進度' : '伺服器即將關閉，請注意保存進度')
    );

    const countdownSec = Math.max(0, Math.floor(options.countdownSec ?? defaultCountdown));
    const message = (options.message ?? defaultMessage).trim() || defaultMessage;
    const isRestart = options.isRestart === true;

    this.clearTimers(rt);
    rt.generation += 1;
    const prevState = rt.state;
    const until = new Date(Date.now() + countdownSec * 1000).toISOString();
    rt.closing = { until, message, isRestart };
    this.updateSnapshot(rt, { closing: rt.closing });
    this.transitionState(rt, 'closing');

    this.pushSystemLog(
      rt,
      `${isRestart ? '重啟' : '關閉'}流程已啟動（倒數 ${countdownSec} 秒）：${message}`
    );

    if (!options.skipPreShutdownBackup && rt.profile.backup.enabled && rt.profile.backup.backupBeforeShutdown) {
      this.pushSystemLog(rt, '正在執行關服前自動備份...');
      try {
        await this.createBackup(rt.profile.id, 'pre-shutdown');
      } catch (backupErr) {
        this.pushSystemLog(
          rt,
          `關服前自動備份失敗，仍繼續安全關服: ${backupErr instanceof Error ? backupErr.message : String(backupErr)}`,
          'warn'
        );
      }
      // 備份結束後重算倒數結束時間，避免備份耗時吃掉關服倒數
      const refreshedUntil = new Date(Date.now() + countdownSec * 1000).toISOString();
      rt.closing = { until: refreshedUntil, message, isRestart };
      this.updateSnapshot(rt, { closing: rt.closing });
    }

    const stopAc = new AbortController();
    rt.stopAbortController = stopAc;
    try {
      await adapter.gracefulShutdown(rt.profile, channel, {
        countdownSec,
        message,
        isRestart,
        signal: stopAc.signal,
      });
    } catch (err) {
      if (stopAc.signal.aborted && !rt.runner.isRunning) {
        return rt.snapshot;
      }
      if (rt.state === 'closing') {
        rt.closing = undefined;
        this.updateSnapshot(rt, { closing: undefined });
        this.transitionState(rt, prevState === 'starting' ? 'starting' : 'online');
      }
      throw err;
    } finally {
      if (rt.stopAbortController === stopAc) {
        rt.stopAbortController = undefined;
      }
    }

    if (rt.runner.isRunning) {
      const waitMs = rt.profile.launch.shutdownTimeoutSec * 1000;
      const result = await rt.runner.waitForExit(waitMs);
      if (!result.exited && rt.runner.isRunning) {
        this.pushSystemLog(
          rt,
          `警告：等待程序自然結束超過 ${rt.profile.launch.shutdownTimeoutSec} 秒，已恢復為運行狀態（不會自動強制殺程序以防損檔）`,
          'warn'
        );
        rt.closing = undefined;
        this.updateSnapshot(rt, { closing: undefined });
        this.transitionState(rt, prevState === 'starting' ? 'starting' : 'online');
      }
    } else {
      // 外部啟動的伺服器：設定倒數自動清除保護
      rt.closingTimer = setTimeout(() => {
        void this.pollSingleServer(rt);
      }, (countdownSec + 15) * 1000);
      rt.closingTimer.unref?.();
    }

    return rt.snapshot;
  }

  async restartServer(profileId: string, options: Omit<StopOptions, 'isRestart'> = {}): Promise<ServerSnapshot> {
    const rt = this.requireRuntime(profileId);
    if (rt.isOperationBusy) {
      throw new Error(`伺服器「${rt.profile.name}」正在執行其他作業中`);
    }
    if (!rt.runner.isRunning && rt.state !== 'offline') {
      throw new Error('外部啟動的伺服器不支援自動重啟，請先執行安全關服後再手動啟動');
    }

    rt.isOperationBusy = true;
    try {
      if (rt.state !== 'offline' || rt.runner.isRunning) {
        await this.executeStopServer(rt, { ...options, isRestart: true });
      }

      // 確認真的已經完全關閉才重啟
      if (rt.runner.isRunning) {
        throw new Error('舊程序尚未完全結束，已中止自動重啟以確保安全');
      }

      // 等待一下讓 Port 釋放
      await sleep(2000);
      if (this.shuttingDown) {
        throw new Error('管理程式正在關閉中，已取消自動重啟');
      }
      return await this.executeStartServer(rt);
    } finally {
      rt.isOperationBusy = false;
    }
  }

  async saveWorld(profileId: string): Promise<void> {
    const rt = this.requireRuntime(profileId);
    if (rt.state === 'offline') {
      throw new Error(`伺服器「${rt.profile.name}」目前為離線狀態，無法執行存檔`);
    }
    const adapter = this.getAdapter(rt.profile.adapter);
    const channel = this.makeCommandChannel(rt);
    await adapter.saveWorld(rt.profile, channel);
    this.pushSystemLog(rt, '已送出世界存檔指令');
  }

  async sendCommand(profileId: string, command: string): Promise<void> {
    const trimmed = command.trim();
    if (!trimmed) return;
    const rt = this.requireRuntime(profileId);
    const adapter = this.getAdapter(rt.profile.adapter);
    const channel = this.makeCommandChannel(rt);
    this.pushSystemLog(rt, `> ${trimmed}`);
    await adapter.sendCommand(rt.profile, channel, trimmed);
  }

  async broadcast(profileId: string, message: string): Promise<void> {
    const trimmed = message.trim();
    if (!trimmed) return;
    const rt = this.requireRuntime(profileId);
    const adapter = this.getAdapter(rt.profile.adapter);
    const channel = this.makeCommandChannel(rt);
    await adapter.broadcast(rt.profile, channel, trimmed);
    this.pushSystemLog(rt, `[廣播] ${trimmed}`);
  }

  async createBackup(
    profileId: string,
    trigger: BackupRecord['trigger'] = 'manual'
  ): Promise<BackupRecord> {
    const rt = this.requireRuntime(profileId);
    if (rt.state === 'starting') {
      throw new Error('伺服器正在啟動中，請等待開服完成或離線後再執行備份');
    }
    if (rt.state === 'closing' && trigger !== 'pre-shutdown') {
      throw new Error('伺服器正在關閉倒數中，無法同時手動備份');
    }

    const adapter = this.getAdapter(rt.profile.adapter);
    const channel = this.makeCommandChannel(rt);
    const isLive = rt.state === 'online' || rt.state === 'closing';

    this.pushSystemLog(rt, `開始建立世界備份 (${trigger})...`);
    this.updateSnapshot(rt, { backingUp: true });
    this.events.emit('server:snapshotUpdated', rt.snapshot);
    try {
      const record = await this.backups.createBackup(rt.profile, {
        trigger,
        beforeArchive: isLive && adapter.beforeBackup ? () => adapter.beforeBackup!(rt.profile, channel) : undefined,
        afterArchive: isLive && adapter.afterBackup ? () => adapter.afterBackup!(rt.profile, channel) : undefined,
      });
      this.pushSystemLog(
        rt,
        `備份完成：${record.fileName} (${(record.sizeBytes / (1024 * 1024)).toFixed(1)} MB)`
      );
      this.events.emit('backup:completed', record);
      return record;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.pushSystemLog(rt, `備份失敗：${message}`, 'error');
      this.events.emit('backup:failed', {
        profileId,
        error: message,
        occurredAt: new Date().toISOString(),
      });
      throw err;
    } finally {
      this.updateSnapshot(rt, { backingUp: false });
      this.events.emit('server:snapshotUpdated', rt.snapshot);
    }
  }

  listBackups(profileId: string): BackupRecord[] {
    const rt = this.requireRuntime(profileId);
    return this.backups.listBackups(rt.profile);
  }

  deleteBackup(profileId: string, fileName: string): boolean {
    const rt = this.requireRuntime(profileId);
    return this.backups.deleteBackup(rt.profile, fileName);
  }

  async runSteamUpdate(
    profileId: string,
    onLine?: (line: string) => void
  ): Promise<SteamUpdateResult> {
    const rt = this.requireRuntime(profileId);
    const steamCfg = rt.profile.steamUpdate;
    if (!steamCfg?.appId) {
      throw new Error('此設定檔尚未設定 Steam AppID，無法執行 SteamCMD 更新');
    }

    const detected = detectSteamCmd(this.config.rootDir, steamCfg.steamCmdPath);
    if (!detected.found) {
      throw new Error(
        `找不到 SteamCMD 執行檔。請先安裝至 tools/steamcmd/steamcmd.exe 或指定路徑 (${detected.downloadUrl})`
      );
    }

    const installDir = steamCfg.installDir?.trim() || rt.profile.launch.workingDir;
    if (!installDir) {
      throw new Error('請先設定伺服器工作目錄或 Steam 安裝目錄');
    }

    if (rt.isOperationBusy) {
      throw new Error(`伺服器「${rt.profile.name}」正在執行其他作業中，無法同時執行 SteamCMD 更新`);
    }

    if (!rt.runner.isRunning && rt.state !== 'offline') {
      throw new Error(`偵測到伺服器「${rt.profile.name}」正在外部運行中，請先關閉伺服器再執行 SteamCMD 更新`);
    }

    rt.isOperationBusy = true;
    try {
      if (rt.runner.isRunning) {
        this.pushSystemLog(rt, 'SteamCMD 更新前，正在安全倒數關閉伺服器...');
        await this.executeStopServer(rt, {
          countdownSec: 15,
          message: '伺服器即將進行 SteamCMD 版本更新，請先下線保存進度',
          isRestart: false,
          skipPreShutdownBackup: true,
        });
        if (rt.runner.isRunning) {
          throw new Error('伺服器尚未完全關閉，已中止 SteamCMD 更新以避免覆寫執行中檔案');
        }
      }

      if (steamCfg.backupBeforeUpdate && rt.profile.backup.enabled) {
        this.pushSystemLog(rt, 'SteamCMD 更新前，正在自動備份世界檔案...');
        await this.createBackup(profileId, 'pre-shutdown');
      }

      const args = buildSteamCmdArgs(steamCfg, installDir);
      this.pushSystemLog(rt, `開始執行 SteamCMD 更新 (AppID: ${steamCfg.appId})...`);
      const result = await runSteamCmdProcess(detected.executablePath, args, (line) => {
        this.pushSystemLog(rt, `[SteamCMD] ${line}`);
        onLine?.(line);
      });

      if (result.ok) {
        this.pushSystemLog(rt, `SteamCMD 更新完成 (AppID: ${steamCfg.appId})`);
      } else {
        this.pushSystemLog(rt, `SteamCMD 更新結束但回傳錯誤碼 (${result.exitCode ?? 'null'})`, 'error');
      }

      return {
        ...result,
        executablePath: detected.executablePath,
        appId: steamCfg.appId,
        installDir,
      };
    } finally {
      rt.isOperationBusy = false;
    }
  }

  /**
   * 關閉應用程式前呼叫：依序安全關閉所有由 App 託管的伺服器
   */
  async shutdownAllManaged(countdownSec = 10): Promise<void> {
    this.shuttingDown = true;
    const running = Array.from(this.servers.values()).filter((rt) => rt.runner.isRunning);
    await Promise.allSettled(
      running.map(async (rt) => {
        if (rt.isOperationBusy || rt.state === 'closing') {
          await rt.runner.waitForExit(Math.max(15, rt.profile.launch.shutdownTimeoutSec || 120) * 1000);
          return rt.snapshot;
        }
        return this.stopServer(rt.profile.id, {
          countdownSec,
          message: '管理程式即將關閉，伺服器正在安全存檔與關機',
          isRestart: false,
        });
      })
    );
  }

  async pollAllServers(): Promise<void> {
    if (this.isPolling) return;
    this.isPolling = true;
    try {
      const runtimes = Array.from(this.servers.values()).filter(
        (rt) => rt.profile.enabled || rt.runner.isRunning
      );
      await Promise.allSettled(runtimes.map((rt) => this.pollSingleServer(rt)));
    } finally {
      this.isPolling = false;
    }
  }

  private async pollSingleServer(rt: ManagedServerRuntime): Promise<void> {
    const adapter = this.adapters.get(rt.profile.adapter);
    if (!adapter) return;
    const pollGen = rt.generation;

    const channel = this.makeCommandChannel(rt);
    const effectiveProfile = this.getEffectiveProfile(rt);
    const probe = await adapter.probeStatus(effectiveProfile, channel);
    if (rt.generation !== pollGen) return;

    if (probe.reachable) {
      rt.lastProbeError = undefined;
    }

    if (probe.reachable && probe.resolvedPort && probe.resolvedPort !== rt.profile.network.port) {
      if (rt.detectedPort !== probe.resolvedPort) {
        rt.detectedPort = probe.resolvedPort;
        this.pushSystemLog(
          rt,
          `已自動改用實際連接埠 ${probe.resolvedPort}（原設定為 ${rt.profile.network.port}）`
        );
      }
    }

    const pid = rt.runner.pid;
    const metrics = pid ? await probeProcessMetrics(pid, rt.runner.uptimeSec) : undefined;
    if (rt.generation !== pollGen) return;
    const livePid = rt.runner.isRunning ? pid : undefined;
    const liveMetrics = rt.runner.isRunning ? metrics : undefined;

    // 合併玩家列表：若探測回傳 0 人則清除追蹤名單，有回傳名單則優先採用，否則保留主控台即時追蹤名單
    if (probe.reachable && probe.playerCount === 0) {
      rt.trackedPlayers.clear();
    }
    const trackedList = Array.from(rt.trackedPlayers.values());
    const players =
      probe.reachable && probe.playerCount === 0
        ? []
        : probe.players && probe.players.length > 0
          ? probe.players
          : trackedList;
    const playerCount = probe.playerCount ?? players.length;

    // 計算目標狀態
    let nextState: ServerLifecycleState = rt.state;
    if (rt.state === 'closing') {
      const closingExpired =
        rt.closing && new Date(rt.closing.until).getTime() + 15_000 < Date.now();
      if (!probe.reachable && !rt.runner.isRunning) {
        nextState = 'offline';
        rt.closing = undefined;
      } else if (!rt.runner.isRunning && !rt.isOperationBusy && closingExpired && probe.reachable) {
        // 外部伺服器關服倒數逾時但仍在線，回復為 online 避免永遠卡在 closing
        nextState = 'online';
        rt.closing = undefined;
      }
    } else if (rt.runner.isRunning) {
      if (probe.reachable) {
        nextState = 'online';
      } else if (rt.state === 'offline') {
        nextState = 'starting';
      }
    } else {
      // 未由 App 託管：依據網路探測判定是否為外部啟動
      if (probe.reachable) {
        nextState = 'online';
      } else {
        nextState = 'offline';
        rt.trackedPlayers.clear();
        rt.closing = undefined;
      }
    }

    if (nextState === 'online' && !probe.reachable) {
      const errDetail = probe.error || 'unreachable';
      if (rt.lastProbeError !== errDetail) {
        rt.lastProbeError = errDetail;
        this.pushSystemLog(
          rt,
          `伺服器狀態探測失敗 (${effectiveProfile.network.host}:${effectiveProfile.network.port} -> ${errDetail})，將持續重試`,
          'warn'
        );
      }
    }

    const playerCountKnown =
      nextState === 'offline'
        ? true
        : probe.playerCountKnown === false
          ? trackedList.length > 0
          : probe.playerCount !== undefined || trackedList.length > 0 || probe.reachable;
    this.updateSnapshot(rt, {
      managedByApp: rt.runner.isRunning,
      pid: livePid,
      version: probe.version ?? rt.snapshot.version,
      motd: probe.motd ?? rt.snapshot.motd,
      players: nextState === 'offline' ? [] : players,
      playerCount: nextState === 'offline' ? 0 : playerCount,
      playerCountKnown,
      maxPlayers: probe.maxPlayers ?? rt.snapshot.maxPlayers,
      latencyMs: probe.reachable ? probe.latencyMs : undefined,
      probeError:
        nextState === 'online' && !probe.reachable ? probe.error || 'unreachable' : undefined,
      port:
        nextState === 'offline'
          ? rt.profile.network.port
          : (probe.resolvedPort ?? rt.detectedPort ?? rt.profile.network.port),
      metrics: liveMetrics,
      closing: rt.closing,
    });

    if (nextState !== rt.state) {
      this.transitionState(rt, nextState);
    } else {
      this.events.emit('server:snapshotUpdated', rt.snapshot);
    }
  }

  private handleConsoleLine(rt: ManagedServerRuntime, adapter: GameAdapter, line: string): void {
    const signal = adapter.parseConsoleLine(rt.profile, line);
    switch (signal.type) {
      case 'ready':
        if (rt.state === 'starting') {
          void this.handleServerReady(rt);
        }
        break;
      case 'listening':
        if (rt.detectedPort !== signal.port) {
          rt.detectedPort = signal.port;
          this.updateSnapshot(rt, { port: signal.port });
          this.events.emit('server:snapshotUpdated', rt.snapshot);
          if (signal.port !== rt.profile.network.port) {
            this.pushSystemLog(
              rt,
              `偵測到伺服器實際監聽連接埠 ${signal.port}（原設定為 ${rt.profile.network.port}），已自動改用 ${signal.port} 探測延遲`
            );
          }
        }
        break;
      case 'saved':
        this.pushSystemLog(rt, '世界存檔已完成');
        break;
      case 'player_join':
        rt.trackedPlayers.set(signal.playerName, { name: signal.playerName });
        this.updateSnapshot(rt, {
          players: Array.from(rt.trackedPlayers.values()),
          playerCount: rt.trackedPlayers.size,
        });
        this.events.emit('server:snapshotUpdated', rt.snapshot);
        break;
      case 'player_leave':
        rt.trackedPlayers.delete(signal.playerName);
        this.updateSnapshot(rt, {
          players: Array.from(rt.trackedPlayers.values()),
          playerCount: rt.trackedPlayers.size,
        });
        this.events.emit('server:snapshotUpdated', rt.snapshot);
        break;
      case 'fatal':
        this.pushSystemLog(rt, `偵測到伺服器嚴重錯誤：${signal.detail}`, 'error');
        break;
      case 'none':
        break;
    }
  }

  private handleProcessExit(
    rt: ManagedServerRuntime,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    const prevPid = rt.snapshot.pid;
    if (prevPid) clearProcessMetricSample(prevPid);

    const wasExpected = rt.state === 'closing' || code === 0;
    if (rt.stopAbortController) {
      rt.stopAbortController.abort();
      rt.stopAbortController = undefined;
    }
    this.clearTimers(rt);
    rt.trackedPlayers.clear();
    rt.closing = undefined;
    rt.detectedPort = undefined;
    rt.lastProbeError = undefined;
    rt.readyInFlight = false;
    rt.generation += 1;

    this.updateSnapshot(rt, {
      managedByApp: false,
      pid: undefined,
      players: [],
      playerCount: 0,
      latencyMs: undefined,
      probeError: undefined,
      port: rt.profile.network.port,
      metrics: undefined,
      closing: undefined,
    });

    if (!wasExpected) {
      const tailLogs = rt.runner
        .getHistory()
        .slice(-30)
        .map((e) => `[${e.timestamp}] ${e.line}`)
        .join('\n');
      const crashLogPath = writeCrashLog(
        this.config.crashLogsDir,
        `server-crash:${rt.profile.id} (code=${code}, signal=${signal})`,
        tailLogs || 'No console output captured'
      );
      this.pushSystemLog(
        rt,
        `伺服器異常終止 (exit code: ${code ?? 'null'}, signal: ${signal ?? 'null'})，已寫入崩潰日誌`,
        'error'
      );
      this.transitionState(rt, 'offline');
      this.events.emit('server:crashed', {
        profileId: rt.profile.id,
        exitCode: code,
        signal,
        crashLogPath,
        occurredAt: new Date().toISOString(),
      });
    } else {
      this.pushSystemLog(rt, '伺服器已安全關閉');
      this.transitionState(rt, 'offline');
    }
  }

  private async handleServerReady(rt: ManagedServerRuntime): Promise<void> {
    if (rt.state !== 'starting' || rt.readyInFlight) return;
    const readyGen = rt.generation;
    rt.readyInFlight = true;
    try {
      this.clearTimers(rt);
      this.pushSystemLog(rt, `伺服器「${rt.profile.name}」啟動完成！`);

      const adapter = this.adapters.get(rt.profile.adapter);
      if (adapter) {
        const channel = this.makeCommandChannel(rt);
        const effectiveProfile = this.getEffectiveProfile(rt);
        try {
          const probe = await adapter.probeStatus(effectiveProfile, channel);
          if (rt.generation !== readyGen || rt.state !== 'starting') return;
          const pid = rt.runner.pid;
          const metrics = pid ? await probeProcessMetrics(pid, rt.runner.uptimeSec) : undefined;
          if (rt.generation !== readyGen || rt.state !== 'starting') return;
          const trackedList = Array.from(rt.trackedPlayers.values());
          const players = probe.players && probe.players.length > 0 ? probe.players : trackedList;
          this.updateSnapshot(rt, {
            managedByApp: rt.runner.isRunning,
            pid,
            version: probe.version ?? rt.snapshot.version,
            motd: probe.motd ?? rt.snapshot.motd,
            players,
            playerCount: probe.playerCount ?? players.length,
            maxPlayers: probe.maxPlayers ?? rt.snapshot.maxPlayers,
            latencyMs: probe.reachable ? probe.latencyMs : undefined,
            port: probe.resolvedPort ?? rt.detectedPort ?? rt.profile.network.port,
            metrics,
          });
        } catch {
          // Ignore probe errors during transition to online; regular polling will retry.
        }
      }

      if (rt.generation !== readyGen || rt.state !== 'starting') return;
      this.transitionState(rt, 'online');
    } finally {
      if (rt.generation === readyGen) {
        rt.readyInFlight = false;
      }
    }
  }

  private getEffectiveProfile(rt: ManagedServerRuntime): ServerProfile {
    return rt.detectedPort && rt.detectedPort !== rt.profile.network.port
      ? { ...rt.profile, network: { ...rt.profile.network, port: rt.detectedPort } }
      : rt.profile;
  }

  private createRuntime(profile: ServerProfile): ManagedServerRuntime {
    const detectedVersion = this.adapters.get(profile.adapter)?.detectInstalledVersion?.(profile);
    return {
      profile,
      runner: new ProcessRunner(profile.id),
      state: 'offline',
      trackedPlayers: new Map(),
      isOperationBusy: false,
      generation: 0,
      readyInFlight: false,
      snapshot: {
        profileId: profile.id,
        name: profile.name,
        adapter: profile.adapter,
        state: 'offline',
        managedByApp: false,
        version: detectedVersion,
        players: [],
        playerCount: 0,
        port: profile.network.port,
        checkedAt: new Date().toISOString(),
      },
    };
  }

  private requireRuntime(profileId: string): ManagedServerRuntime {
    const rt = this.servers.get(profileId);
    if (!rt) {
      throw new Error(`找不到伺服器設定檔: ${profileId}`);
    }
    return rt;
  }

  private makeCommandChannel(rt: ManagedServerRuntime): CommandChannel {
    return {
      writeStdin: (cmd) => rt.runner.writeStdin(cmd),
      getSecret: (ref) => {
        if (!ref || !/^SECRET_[A-Z0-9_]+$/i.test(ref)) return undefined;
        return process.env[ref];
      },
    };
  }

  private updateSnapshot(rt: ManagedServerRuntime, patch: Partial<ServerSnapshot>): void {
    rt.snapshot = {
      ...rt.snapshot,
      ...patch,
      checkedAt: new Date().toISOString(),
    };
    this.telemetry.recordSnapshot(rt.snapshot);
  }

  private transitionState(rt: ManagedServerRuntime, nextState: ServerLifecycleState): void {
    const previousState = rt.state;
    rt.state = nextState;
    rt.snapshot = {
      ...rt.snapshot,
      state: nextState,
      checkedAt: new Date().toISOString(),
    };
    this.telemetry.recordSnapshot(rt.snapshot);
    this.events.emit('server:stateChanged', {
      profileId: rt.profile.id,
      previousState,
      currentState: nextState,
      snapshot: rt.snapshot,
    });
    this.events.emit('server:snapshotUpdated', rt.snapshot);
  }

  private pushSystemLog(rt: ManagedServerRuntime, message: string, level: 'system' | 'warn' | 'error' = 'system'): void {
    rt.runner.pushSystemLog(message, level, (evt) => {
      this.events.emit('server:consoleLog', evt);
    });
  }

  private clearTimers(rt?: ManagedServerRuntime): void {
    if (!rt) return;
    if (rt.startupTimer) {
      clearTimeout(rt.startupTimer);
      rt.startupTimer = undefined;
    }
    if (rt.closingTimer) {
      clearTimeout(rt.closingTimer);
      rt.closingTimer = undefined;
    }
  }
}
