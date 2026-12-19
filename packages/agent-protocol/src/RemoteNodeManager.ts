import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatHostForUrl,
  isEncryptedSecretValue,
  normalizeHostInput,
  parseValidPort,
  type AppRuntimeLogFile,
  type BackupRecord,
  type ClearAppLogsResult,
  type ConsoleLogEvent,
  type MetricsPoint,
  type ModDistributionTag,
  type ModSyncManifest,
  type ModSyncProfileConfig,
  type PlayerPlaytimeStats,
  type SecretCipher,
  type ServerAlertEvent,
  type ServerProfile,
  type ServerSnapshot,
  type StopOptions,
} from '@gsm/core';
import { signAgentRequest } from './AgentServer.js';
import {
  buildRemoteServerId,
  REMOTE_ID_PREFIX,
  type AgentHostInfo,
  type PairedNodeConfig,
  type RemoteNodeConnectionState,
  type RemoteNodeStatus,
  type RemoteServerEntry,
} from './types.js';

export interface RemoteNodeCallbacks {
  onNodesChanged?: (nodes: RemoteNodeStatus[]) => void;
  onRemoteSnapshot?: (snap: ServerSnapshot) => void;
  onRemoteConsoleLog?: (evt: ConsoleLogEvent) => void;
  onRemoteBackupCompleted?: (rec: BackupRecord) => void;
  onRemoteAlert?: (alert: ServerAlertEvent) => void;
  onRemoteCrash?: (evt: {
    profileId: string;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    crashLogPath?: string;
    occurredAt: string;
  }) => void;
}

interface NodeRuntime {
  config: PairedNodeConfig;
  state: RemoteNodeConnectionState;
  lastError?: string;
  latencyMs?: number;
  hostInfo?: AgentHostInfo;
  profiles: Map<string, ServerProfile>;
  snapshots: Map<string, ServerSnapshot>;
  lastConnectedAt?: string;
  lastSeenAt?: string;
  abortController: AbortController | null;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectAttempts: number;
  stopped: boolean;
}

const RECONNECT_BACKOFF_MS = [1500, 3000, 5000, 10_000];

export class RemoteNodeManager {
  private readonly nodes = new Map<string, NodeRuntime>();
  private started = false;
  private secretCipher: SecretCipher | null = null;

  constructor(
    private readonly storagePath: string,
    private readonly callbacks: RemoteNodeCallbacks = {},
    secretCipher?: SecretCipher | null
  ) {
    this.secretCipher = secretCipher ?? null;
    this.loadFromDisk();
  }

  setSecretCipher(cipher: SecretCipher | null): void {
    this.secretCipher = cipher;
    for (const rt of this.nodes.values()) {
      this.stopSingle(rt);
    }
    // Re-read encrypted keys cleanly once DPAPI is ready
    this.nodes.clear();
    this.loadFromDisk();
    if (this.nodes.size > 0) {
      this.saveToDisk();
    }
    if (this.started) {
      for (const rt of this.nodes.values()) {
        rt.stopped = false;
        this.connectNodeLoop(rt);
      }
    }
    this.emitNodesChanged();
  }

  private buildAuthHeaders(pairingKey: string, method: string, pathWithQuery: string): Record<string, string> {
    const ts = String(Date.now());
    const nonce = crypto.randomBytes(16).toString('hex');
    const sig = signAgentRequest(pairingKey, method, pathWithQuery, ts, nonce);
    return {
      'X-GSM-Auth-Ts': ts,
      'X-GSM-Auth-Nonce': nonce,
      'X-GSM-Auth-Sig': sig,
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const rt of this.nodes.values()) {
      rt.stopped = false;
      this.connectNodeLoop(rt);
    }
  }

  stop(): void {
    this.started = false;
    for (const rt of this.nodes.values()) {
      rt.stopped = true;
      if (rt.reconnectTimer) {
        clearTimeout(rt.reconnectTimer);
        rt.reconnectTimer = null;
      }
      if (rt.abortController) {
        rt.abortController.abort();
        rt.abortController = null;
      }
    }
  }

  getNodeStatuses(): RemoteNodeStatus[] {
    return Array.from(this.nodes.values()).map((rt) => {
      const snaps = Array.from(rt.snapshots.values());
      return {
        id: rt.config.id,
        name: rt.config.name,
        host: rt.config.host,
        port: rt.config.port,
        state: rt.state,
        lastError: rt.lastError,
        latencyMs: rt.latencyMs,
        hostInfo: rt.hostInfo,
        fingerprint: rt.config.fingerprint || rt.hostInfo?.fingerprint,
        serverCount: snaps.length,
        onlineServerCount: rt.state === 'online' ? snaps.filter((s) => s.state === 'online').length : 0,
        lastConnectedAt: rt.lastConnectedAt,
        lastSeenAt: rt.lastSeenAt,
      };
    });
  }

  getRemoteServers(): RemoteServerEntry[] {
    const out: RemoteServerEntry[] = [];
    for (const rt of this.nodes.values()) {
      const nodeLive = rt.state === 'online';
      for (const [origId, profile] of rt.profiles.entries()) {
        const remoteId = buildRemoteServerId(rt.config.id, origId);
        const snap = rt.snapshots.get(origId);
        if (!snap) continue;
        const effectiveSnap: ServerSnapshot = nodeLive
          ? { ...snap, profileId: remoteId }
          : {
              ...snap,
              profileId: remoteId,
              state: 'offline',
              managedByApp: false,
              pid: undefined,
              players: [],
              playerCount: 0,
              latencyMs: undefined,
              probeError: undefined,
              metrics: undefined,
              closing: undefined,
            };
        out.push({
          remoteId,
          nodeId: rt.config.id,
          nodeName: rt.config.name,
          nodeHost: rt.config.host,
          nodePort: rt.config.port,
          profile: { ...profile, id: remoteId },
          snapshot: effectiveSnap,
        });
      }
    }
    return out;
  }

  async addNode(input: {
    name?: string;
    host: string;
    port?: number;
    pairingKey: string;
  }): Promise<RemoteNodeStatus> {
    const rawHost = normalizeHostInput(input.host, false);
    let host = rawHost;
    let port = parseValidPort(input.port, 3456) ?? 3456;
    // Allow accidental "host:port" input for IPv4/hostnames
    if (rawHost.includes(':') && rawHost.indexOf(':') === rawHost.lastIndexOf(':')) {
      const colonIdx = rawHost.indexOf(':');
      const maybePort = parseValidPort(rawHost.slice(colonIdx + 1));
      if (maybePort) {
        host = rawHost.slice(0, colonIdx).trim();
        port = maybePort;
      }
    }
    const pairingKey = String(input.pairingKey || '').trim();
    if (!host) throw new Error('請輸入機台 IP 或主機名稱');
    if (!pairingKey) throw new Error('請輸入配對金鑰');

    // Verify connectivity and pairing key immediately via HMAC-SHA256 before persisting
    const start = Date.now();
    const res = await fetch(`http://${formatHostForUrl(host)}:${port}/api/v1/agent/info`, {
      headers: this.buildAuthHeaders(pairingKey, 'GET', '/api/v1/agent/info'),
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 401 || res.status === 429) {
      throw new Error('配對金鑰錯誤或被暫時鎖定，請確認對方節點顯示的配對金鑰');
    }
    if (!res.ok) {
      throw new Error(`無法連線至節點 (${host}:${port}, HTTP ${res.status})`);
    }
    const latencyMs = Math.max(1, Date.now() - start);
    const data = (await res.json()) as { hostInfo?: AgentHostInfo };
    const hostInfo = data.hostInfo;

    const existing = Array.from(this.nodes.values()).find(
      (n) => n.config.host === host && n.config.port === port
    );
    const nodeId = existing?.config.id || crypto.randomUUID().slice(0, 8);
    const config: PairedNodeConfig = {
      id: nodeId,
      name: String(input.name || hostInfo?.hostname || host).trim(),
      host,
      port,
      pairingKey,
      ...(hostInfo?.fingerprint ? { fingerprint: hostInfo.fingerprint } : {}),
      addedAt: existing?.config.addedAt || new Date().toISOString(),
    };

    if (existing) {
      this.stopSingle(existing);
    }

    const rt: NodeRuntime = {
      config,
      state: 'connecting',
      latencyMs,
      hostInfo,
      profiles: new Map(),
      snapshots: new Map(),
      lastSeenAt: new Date().toISOString(),
      abortController: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      stopped: false,
    };
    this.nodes.set(nodeId, rt);
    this.saveToDisk();
    this.emitNodesChanged();

    if (this.started) {
      this.connectNodeLoop(rt);
    }

    return this.getNodeStatuses().find((s) => s.id === nodeId)!;
  }

  disconnectNode(nodeId: string): boolean {
    const rt = this.nodes.get(nodeId);
    if (!rt) return false;
    this.stopSingle(rt);
    rt.state = 'offline';
    rt.lastError = '已手動斷開連線';
    rt.latencyMs = undefined;
    rt.profiles.clear();
    rt.snapshots.clear();
    this.emitNodesChanged();
    return true;
  }

  removeNode(nodeId: string): boolean {
    const rt = this.nodes.get(nodeId);
    if (!rt) return false;
    this.stopSingle(rt);
    this.nodes.delete(nodeId);
    this.saveToDisk();
    this.emitNodesChanged();
    return true;
  }

  reconnectNode(nodeId: string): void {
    const rt = this.nodes.get(nodeId);
    if (!rt) return;
    this.stopSingle(rt);
    rt.stopped = false;
    rt.reconnectAttempts = 0;
    this.connectNodeLoop(rt);
  }

  async shutdownAllOnNode(nodeId: string, countdownSec = 10): Promise<void> {
    const waitMs = (Math.max(0, countdownSec) + 180) * 1000;
    await this.request(nodeId, 'POST', '/api/v1/agent/shutdown-all', { countdownSec }, waitMs);
  }

  async detectSteamCmd(nodeId: string, customPath?: string) {
    const qs = customPath ? `?customPath=${encodeURIComponent(customPath)}` : '';
    return this.request(nodeId, 'GET', `/api/v1/agent/steamcmd${qs}`);
  }

  async shutdownAllNodes(countdownSec = 10): Promise<void> {
    const online = Array.from(this.nodes.values()).filter((rt) => rt.state === 'online');
    await Promise.allSettled(
      online.map((rt) => this.shutdownAllOnNode(rt.config.id, countdownSec))
    );
  }

  // ---- Proxied Server Actions ----
  async startServer(nodeId: string, profileId: string): Promise<ServerSnapshot> {
    const res = await this.request<{ snapshot: ServerSnapshot }>(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/start`
    );
    return { ...res.snapshot, profileId: buildRemoteServerId(nodeId, profileId) };
  }

  async stopServer(nodeId: string, profileId: string, options?: StopOptions): Promise<ServerSnapshot> {
    const waitMs = (Math.max(0, Number(options?.countdownSec ?? 30)) + 180) * 1000;
    const res = await this.request<{ snapshot: ServerSnapshot }>(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/stop`,
      options ?? {},
      waitMs
    );
    return { ...res.snapshot, profileId: buildRemoteServerId(nodeId, profileId) };
  }

  async restartServer(
    nodeId: string,
    profileId: string,
    options?: Omit<StopOptions, 'isRestart'>
  ): Promise<ServerSnapshot> {
    const waitMs = (Math.max(0, Number(options?.countdownSec ?? 30)) + 240) * 1000;
    const res = await this.request<{ snapshot: ServerSnapshot }>(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/restart`,
      options ?? {},
      waitMs
    );
    return { ...res.snapshot, profileId: buildRemoteServerId(nodeId, profileId) };
  }

  async saveWorld(nodeId: string, profileId: string): Promise<void> {
    await this.request(nodeId, 'POST', `/api/v1/servers/${encodeURIComponent(profileId)}/save`);
  }

  async sendCommand(nodeId: string, profileId: string, command: string): Promise<void> {
    await this.request(nodeId, 'POST', `/api/v1/servers/${encodeURIComponent(profileId)}/command`, {
      command,
    });
  }

  async runQuickCommand(nodeId: string, profileId: string, lines: string[]): Promise<number> {
    const res = await this.request<{ count?: number }>(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/command`,
      { lines }
    );
    return res.count ?? lines.length;
  }

  async broadcast(nodeId: string, profileId: string, message: string): Promise<void> {
    await this.request(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/broadcast`,
      { message }
    );
  }

  async getConsoleHistory(nodeId: string, profileId: string): Promise<ConsoleLogEvent[]> {
    const res = await this.request<{ entries: ConsoleLogEvent[] }>(
      nodeId,
      'GET',
      `/api/v1/servers/${encodeURIComponent(profileId)}/console`
    );
    const remoteId = buildRemoteServerId(nodeId, profileId);
    return (res.entries || []).map((e) => ({ ...e, profileId: remoteId }));
  }

  async listBackups(nodeId: string, profileId: string): Promise<BackupRecord[]> {
    const res = await this.request<{ backups: BackupRecord[] }>(
      nodeId,
      'GET',
      `/api/v1/servers/${encodeURIComponent(profileId)}/backups`
    );
    const remoteId = buildRemoteServerId(nodeId, profileId);
    return (res.backups || []).map((b) => ({ ...b, profileId: remoteId }));
  }

  async createBackup(nodeId: string, profileId: string): Promise<BackupRecord> {
    const res = await this.request<{ record: BackupRecord }>(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/backups`,
      undefined,
      600_000
    );
    return { ...res.record, profileId: buildRemoteServerId(nodeId, profileId) };
  }

  async deleteBackup(nodeId: string, profileId: string, fileName: string): Promise<boolean> {
    const res = await this.request<{ ok: boolean }>(
      nodeId,
      'DELETE',
      `/api/v1/servers/${encodeURIComponent(profileId)}/backups/${encodeURIComponent(fileName)}`
    );
    return Boolean(res.ok);
  }

  async getPlayerLists(nodeId: string, profileId: string) {
    return this.request(nodeId, 'GET', `/api/v1/servers/${encodeURIComponent(profileId)}/players`);
  }

  async runPlayerAction(nodeId: string, profileId: string, action: string, playerName: string, reason?: string) {
    return this.request(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/players/action`,
      { action, playerName, reason }
    );
  }

  async readServerProperties(nodeId: string, profileId: string) {
    return this.request(
      nodeId,
      'GET',
      `/api/v1/servers/${encodeURIComponent(profileId)}/properties`
    );
  }

  async writeServerProperties(nodeId: string, profileId: string, updates: Record<string, string>) {
    return this.request(
      nodeId,
      'PUT',
      `/api/v1/servers/${encodeURIComponent(profileId)}/properties`,
      { updates }
    );
  }

  getRemoteProfile(nodeId: string, profileId: string): ServerProfile | undefined {
    return this.nodes.get(nodeId)?.profiles.get(profileId);
  }

  async listMods(nodeId: string, profileId: string) {
    const res = await this.request<{
      modsDir?: string;
      relativeDir?: string;
      allowedExtensions?: string[];
      exists?: boolean;
      mods?: unknown[];
    }>(nodeId, 'GET', `/api/v1/servers/${encodeURIComponent(profileId)}/mods`);
    return {
      modsDir: res.modsDir || '',
      relativeDir: res.relativeDir || 'mods',
      allowedExtensions: Array.isArray(res.allowedExtensions) ? res.allowedExtensions : ['.jar'],
      exists: Boolean(res.exists),
      mods: Array.isArray(res.mods) ? res.mods : [],
    };
  }

  async uploadMod(
    nodeId: string,
    profileId: string,
    localFilePath: string
  ): Promise<{ fileName: string; sizeBytes: number; sha256: string }> {
    const rt = this.nodes.get(nodeId);
    if (!rt) throw new Error(`找不到遠端機台: ${nodeId}`);
    if (rt.state === 'auth_failed') {
      throw new Error(rt.lastError || '配對金鑰驗證失敗，請重新配對');
    }
    const cleanPath = String(localFilePath || '').trim();
    if (!cleanPath || !fs.existsSync(cleanPath)) {
      throw new Error(`找不到本機模組檔案: ${cleanPath}`);
    }
    const fileName = path.basename(cleanPath);
    const data = fs.readFileSync(cleanPath);
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    const urlPath = `/api/v1/servers/${encodeURIComponent(profileId)}/mods/upload`;
    const res = await fetch(`http://${formatHostForUrl(rt.config.host)}:${rt.config.port}${urlPath}`, {
      method: 'POST',
      headers: {
        ...this.buildAuthHeaders(rt.config.pairingKey, 'POST', urlPath),
        'Content-Type': 'application/octet-stream',
        'X-GSM-Filename': encodeURIComponent(fileName),
        'X-GSM-SHA256': sha256,
      },
      body: data,
      signal: AbortSignal.timeout(120_000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      fileName?: string;
      sizeBytes?: number;
      sha256?: string;
    };
    if (!res.ok || !json.ok) {
      throw new Error(json.error || `遠端上傳失敗 (HTTP ${res.status})`);
    }
    return {
      fileName: json.fileName || fileName,
      sizeBytes: json.sizeBytes ?? data.byteLength,
      sha256: json.sha256 || sha256,
    };
  }

  async setModDistributionTag(
    nodeId: string,
    profileId: string,
    fileName: string,
    tag: ModDistributionTag
  ): Promise<ModSyncProfileConfig | undefined> {
    const res = await this.request<{ ok: boolean; modSync?: ModSyncProfileConfig }>(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/mods/tag`,
      { fileName, tag }
    );
    const rt = this.nodes.get(nodeId);
    const prof = rt?.profiles.get(profileId);
    if (prof && res.modSync) {
      rt!.profiles.set(profileId, { ...prof, modSync: res.modSync });
      this.emitNodesChanged();
    }
    return res.modSync;
  }

  async updateModSyncConfig(
    nodeId: string,
    profileId: string,
    patch: Partial<ModSyncProfileConfig> & { regenerateToken?: boolean }
  ): Promise<ModSyncProfileConfig | undefined> {
    const res = await this.request<{ ok: boolean; modSync?: ModSyncProfileConfig }>(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/mods/sync-config`,
      patch
    );
    const rt = this.nodes.get(nodeId);
    const prof = rt?.profiles.get(profileId);
    if (prof && res.modSync) {
      rt!.profiles.set(profileId, { ...prof, modSync: res.modSync });
      this.emitNodesChanged();
    }
    return res.modSync;
  }

  async getModSyncManifest(nodeId: string, profileId: string): Promise<ModSyncManifest> {
    const res = await this.request<{ ok: boolean; manifest: ModSyncManifest }>(
      nodeId,
      'GET',
      `/api/v1/servers/${encodeURIComponent(profileId)}/mods/manifest`,
      undefined,
      30_000
    );
    return res.manifest;
  }

  async streamRemoteModFile(
    nodeId: string,
    profileId: string,
    sha256: string,
    targetRes: http.ServerResponse
  ): Promise<void> {
    const rt = this.nodes.get(nodeId);
    if (!rt) {
      targetRes.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      targetRes.end(JSON.stringify({ ok: false, error: '找不到遠端機台' }));
      return;
    }
    const urlPath = `/api/v1/servers/${encodeURIComponent(profileId)}/mods/file/${encodeURIComponent(sha256)}`;
    const headers = this.buildAuthHeaders(rt.config.pairingKey, 'GET', urlPath);
    await new Promise<void>((resolve) => {
      const upstream = http.request(
        {
          hostname: rt.config.host,
          port: rt.config.port,
          path: urlPath,
          method: 'GET',
          headers,
          timeout: 120_000,
        },
        (upRes) => {
          const status = upRes.statusCode || 502;
          if (status !== 200) {
            targetRes.writeHead(status, {
              'Content-Type': upRes.headers['content-type'] || 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            upRes.pipe(targetRes);
            upRes.on('end', () => resolve());
            return;
          }
          const outHeaders: http.OutgoingHttpHeaders = {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store',
          };
          if (upRes.headers['content-length']) outHeaders['Content-Length'] = upRes.headers['content-length'];
          if (upRes.headers['x-gsm-filename']) outHeaders['X-GSM-Filename'] = upRes.headers['x-gsm-filename'];
          if (upRes.headers['x-gsm-sha256']) outHeaders['X-GSM-SHA256'] = upRes.headers['x-gsm-sha256'];
          targetRes.writeHead(200, outHeaders);
          upRes.pipe(targetRes);
          upRes.on('end', () => resolve());
          upRes.on('error', () => {
            targetRes.destroy();
            resolve();
          });
        }
      );
      upstream.on('error', (err) => {
        if (!targetRes.headersSent) {
          targetRes.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          targetRes.end(JSON.stringify({ ok: false, error: err.message }));
        } else {
          targetRes.destroy();
        }
        resolve();
      });
      upstream.end();
    });
  }

  async toggleMod(nodeId: string, profileId: string, fileName: string, enable: boolean) {
    return this.request(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/mods/toggle`,
      { fileName, enable }
    );
  }

  async deleteMod(nodeId: string, profileId: string, fileName: string): Promise<boolean> {
    const res = await this.request<{ ok: boolean }>(
      nodeId,
      'DELETE',
      `/api/v1/servers/${encodeURIComponent(profileId)}/mods/${encodeURIComponent(fileName)}`
    );
    return Boolean(res.ok);
  }

  async listLogFiles(nodeId: string, profileId: string) {
    const res = await this.request<{ files: unknown[] }>(
      nodeId,
      'GET',
      `/api/v1/servers/${encodeURIComponent(profileId)}/logs`
    );
    return res.files || [];
  }

  async readLogFile(
    nodeId: string,
    profileId: string,
    filePath: string,
    opts?: { errorsOnly?: boolean; search?: string; maxLines?: number }
  ) {
    return this.request(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/logs/read`,
      { filePath, ...(opts ?? {}) }
    );
  }

  async downloadLogFile(
    nodeId: string,
    profileId: string,
    filePath: string
  ): Promise<{ fileName: string; buffer: Buffer }> {
    return this.fetchBinary(
      nodeId,
      `/api/v1/servers/${encodeURIComponent(profileId)}/logs/download`,
      { filePath },
      path.basename(filePath) || 'server.log'
    );
  }

  async deleteServerLogFile(
    nodeId: string,
    profileId: string,
    filePath: string
  ): Promise<{ deleted: boolean; truncated: boolean }> {
    const res = await this.request<{ ok: boolean; deleted: boolean; truncated: boolean }>(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/logs/delete`,
      { filePath }
    );
    return { deleted: Boolean(res.deleted), truncated: Boolean(res.truncated) };
  }

  async listAgentAppLogs(
    nodeId: string
  ): Promise<{ maxKeep: number; files: AppRuntimeLogFile[] }> {
    const res = await this.request<{ ok: boolean; maxKeep: number; files: AppRuntimeLogFile[] }>(
      nodeId,
      'GET',
      '/api/v1/agent/app-logs'
    );
    return {
      maxKeep: res.maxKeep || 5,
      files: Array.isArray(res.files) ? res.files : [],
    };
  }

  async downloadAgentAppLog(
    nodeId: string,
    filePath: string
  ): Promise<{ fileName: string; buffer: Buffer }> {
    return this.fetchBinary(
      nodeId,
      '/api/v1/agent/app-logs/download',
      { filePath },
      path.basename(filePath) || 'gsm-agent.log'
    );
  }

  async clearAgentAppLogs(nodeId: string): Promise<ClearAppLogsResult> {
    const res = await this.request<{ ok: boolean } & ClearAppLogsResult>(
      nodeId,
      'DELETE',
      '/api/v1/agent/app-logs'
    );
    return {
      deletedCount: Number(res.deletedCount || 0),
      truncatedCurrent: Boolean(res.truncatedCurrent),
      failedCount: Number(res.failedCount || 0),
    };
  }

  private async fetchBinary(
    nodeId: string,
    urlPath: string,
    body: unknown,
    fallbackName: string
  ): Promise<{ fileName: string; buffer: Buffer }> {
    const rt = this.nodes.get(nodeId);
    if (!rt) throw new Error(`找不到遠端機台: ${nodeId}`);
    if (rt.state === 'auth_failed') {
      throw new Error(rt.lastError || '配對金鑰驗證失敗，請重新配對');
    }
    const start = Date.now();
    const res = await fetch(`http://${formatHostForUrl(rt.config.host)}:${rt.config.port}${urlPath}`, {
      method: 'POST',
      headers: {
        ...this.buildAuthHeaders(rt.config.pairingKey, 'POST', urlPath),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    rt.latencyMs = Math.max(1, Date.now() - start);
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error || `遠端機台回應錯誤 (HTTP ${res.status})`);
    }
    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength > 25 * 1024 * 1024) {
      throw new Error('日誌檔案過大（超過 25 MB 傳輸上限）');
    }
    let fileName = '';
    const hdr = res.headers.get('x-gsm-filename') || '';
    if (hdr) {
      try {
        fileName = path.basename(decodeURIComponent(hdr));
      } catch {
        fileName = '';
      }
    }
    return { fileName: fileName || fallbackName, buffer: Buffer.from(arrBuf) };
  }

  async getTelemetry(
    nodeId: string,
    profileId: string,
    rangeHours: 1 | 24 = 1
  ): Promise<{ metrics: MetricsPoint[]; playerStats: PlayerPlaytimeStats[] }> {
    const res = await this.request<{
      metrics: MetricsPoint[];
      playerStats: PlayerPlaytimeStats[];
    }>(
      nodeId,
      'GET',
      `/api/v1/servers/${encodeURIComponent(profileId)}/telemetry?rangeHours=${rangeHours}`
    );
    return {
      metrics: res.metrics || [],
      playerStats: res.playerStats || [],
    };
  }

  async upsertProfile(nodeId: string, profile: ServerProfile): Promise<ServerProfile> {
    const res = await this.request<{ profile: ServerProfile }>(
      nodeId,
      'POST',
      '/api/v1/profiles',
      profile
    );
    const rt = this.nodes.get(nodeId);
    if (rt) {
      rt.profiles.set(res.profile.id, res.profile);
      this.emitNodesChanged();
    }
    return { ...res.profile, id: buildRemoteServerId(nodeId, res.profile.id) };
  }

  async deleteProfile(
    nodeId: string,
    profileId: string,
    options?: { deleteFiles?: boolean }
  ): Promise<boolean> {
    const deleteFiles = options?.deleteFiles === true;
    const qs = deleteFiles ? '?deleteFiles=1' : '';
    const res = await this.request<{ ok: boolean }>(
      nodeId,
      'DELETE',
      `/api/v1/servers/${encodeURIComponent(profileId)}${qs}`,
      undefined,
      deleteFiles ? 60_000 : 15_000
    );
    const rt = this.nodes.get(nodeId);
    if (rt && res.ok) {
      rt.profiles.delete(profileId);
      rt.snapshots.delete(profileId);
      this.emitNodesChanged();
    }
    return Boolean(res.ok);
  }

  async runSteamUpdate(nodeId: string, profileId: string) {
    return this.request(
      nodeId,
      'POST',
      `/api/v1/servers/${encodeURIComponent(profileId)}/steam-update`,
      undefined,
      600_000
    );
  }

  private async request<T = Record<string, unknown>>(
    nodeId: string,
    method: string,
    urlPath: string,
    body?: unknown,
    timeoutMs = 15_000
  ): Promise<T> {
    const rt = this.nodes.get(nodeId);
    if (!rt) throw new Error(`找不到遠端機台: ${nodeId}`);
    if (rt.state === 'auth_failed') {
      throw new Error(rt.lastError || '配對金鑰驗證失敗，請重新配對');
    }
    const start = Date.now();
    const res = await fetch(`http://${formatHostForUrl(rt.config.host)}:${rt.config.port}${urlPath}`, {
      method,
      headers: {
        ...this.buildAuthHeaders(rt.config.pairingKey, method, urlPath),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    rt.latencyMs = Math.max(1, Date.now() - start);
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `遠端機台回應錯誤 (HTTP ${res.status})`);
    }
    return data;
  }

  private connectNodeLoop(rt: NodeRuntime): void {
    if (rt.stopped) return;
    if (rt.abortController) {
      rt.abortController.abort();
      rt.abortController = null;
    }
    rt.state = 'connecting';
    this.emitNodesChanged();

    const ac = new AbortController();
    rt.abortController = ac;

    void (async () => {
      const connectTimer = setTimeout(() => ac.abort(), 10_000);
      connectTimer.unref?.();
      try {
        const start = Date.now();
        // TOFU fingerprint check before subscribing to SSE
        const infoRes = await fetch(
          `http://${formatHostForUrl(rt.config.host)}:${rt.config.port}/api/v1/agent/info`,
          {
            headers: this.buildAuthHeaders(rt.config.pairingKey, 'GET', '/api/v1/agent/info'),
            signal: ac.signal,
          }
        );
        if (rt.abortController !== ac) return;
        if (infoRes.status === 401 || infoRes.status === 429) {
          clearTimeout(connectTimer);
          rt.state = 'auth_failed';
          rt.lastError = '配對金鑰驗證失敗，請重新配對';
          this.emitNodesChanged();
          return;
        }
        if (!infoRes.ok) {
          throw new Error(`HTTP ${infoRes.status}`);
        }
        const infoData = (await infoRes.json().catch(() => ({}))) as { hostInfo?: AgentHostInfo };
        const remoteFp = infoData.hostInfo?.fingerprint;
        if (infoData.hostInfo) {
          rt.hostInfo = infoData.hostInfo;
        }
        if (rt.config.fingerprint && (!remoteFp || remoteFp !== rt.config.fingerprint)) {
          clearTimeout(connectTimer);
          rt.state = 'auth_failed';
          rt.lastError = '主機指紋變更（疑似 IP 異動或區網偽造），請核對後重新配對';
          this.emitNodesChanged();
          return;
        }
        if (remoteFp && !rt.config.fingerprint) {
          rt.config.fingerprint = remoteFp;
          this.saveToDisk();
        }

        const res = await fetch(
          `http://${formatHostForUrl(rt.config.host)}:${rt.config.port}/api/v1/events`,
          {
            headers: {
              ...this.buildAuthHeaders(rt.config.pairingKey, 'GET', '/api/v1/events'),
              Accept: 'text/event-stream',
            },
            signal: ac.signal,
          }
        );
        clearTimeout(connectTimer);
        if (rt.abortController !== ac) return;

        if (res.status === 401 || res.status === 429) {
          rt.state = 'auth_failed';
          rt.lastError = '配對金鑰驗證失敗，請重新配對';
          this.emitNodesChanged();
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status}`);
        }

        rt.latencyMs = Math.max(1, Date.now() - start);
        rt.state = 'online';
        rt.lastError = undefined;
        rt.reconnectAttempts = 0;
        rt.lastConnectedAt = new Date().toISOString();
        rt.lastSeenAt = rt.lastConnectedAt;
        this.emitNodesChanged();

        await this.consumeSseStream(rt, res.body, ac);
        if (!rt.stopped && rt.abortController === ac) {
          throw new Error('連線已中斷');
        }
      } catch (err) {
        clearTimeout(connectTimer);
        if (rt.stopped || rt.abortController !== ac) return;
        rt.state = 'offline';
        rt.lastError = err instanceof Error ? err.message : String(err);
        this.emitNodesChanged();
        this.scheduleReconnect(rt);
      }
    })();
  }

  private async consumeSseStream(
    rt: NodeRuntime,
    stream: ReadableStream<Uint8Array>,
    ac: AbortController
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const MAX_SSE_BUFFER = 2 * 1024 * 1024;
    let watchdog: NodeJS.Timeout | null = null;
    const resetWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => ac.abort(), 35_000);
      watchdog.unref?.();
    };

    try {
      resetWatchdog();
      while (!rt.stopped && rt.abortController === ac) {
        const { done, value } = await reader.read();
        if (done) break;
        resetWatchdog();
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER) {
          throw new Error('SSE buffer overflow');
        }

        let sepIdx = buffer.indexOf('\n\n');
        while (sepIdx >= 0) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          this.handleSseBlock(rt, block);
          sepIdx = buffer.indexOf('\n\n');
        }
      }
    } finally {
      if (watchdog) clearTimeout(watchdog);
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  private handleSseBlock(rt: NodeRuntime, block: string): void {
    let eventName = 'message';
    let dataLine = '';
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith(':')) continue;
      if (rawLine.startsWith('event:')) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith('data:')) {
        dataLine += rawLine.slice(5).trim();
      }
    }
    if (!dataLine) return;

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataLine) as Record<string, unknown>;
    } catch {
      return;
    }

    rt.lastSeenAt = new Date().toISOString();

    if (eventName === 'init' || eventName === 'profiles') {
      if (payload.hostInfo) {
        rt.hostInfo = payload.hostInfo as AgentHostInfo;
      }
      rt.profiles.clear();
      rt.snapshots.clear();
      if (Array.isArray(payload.profiles)) {
        for (const p of payload.profiles as ServerProfile[]) {
          if (p?.id && !p.id.startsWith(REMOTE_ID_PREFIX)) {
            rt.profiles.set(p.id, p);
          }
        }
      }
      if (Array.isArray(payload.snapshots)) {
        for (const s of payload.snapshots as ServerSnapshot[]) {
          if (!s?.profileId || s.profileId.startsWith(REMOTE_ID_PREFIX)) continue;
          rt.snapshots.set(s.profileId, s);
          this.callbacks.onRemoteSnapshot?.({
            ...s,
            profileId: buildRemoteServerId(rt.config.id, s.profileId),
          });
        }
      }
      this.emitNodesChanged();
      return;
    }

    if (eventName === 'heartbeat') {
      if (payload.hostInfo) {
        rt.hostInfo = payload.hostInfo as AgentHostInfo;
        this.emitNodesChanged();
      }
      return;
    }

    if (eventName === 'snapshot') {
      const snap = payload as unknown as ServerSnapshot;
      if (snap.profileId && !snap.profileId.startsWith(REMOTE_ID_PREFIX)) {
        rt.snapshots.set(snap.profileId, snap);
        this.callbacks.onRemoteSnapshot?.({
          ...snap,
          profileId: buildRemoteServerId(rt.config.id, snap.profileId),
        });
        this.emitNodesChanged();
      }
      return;
    }

    if (eventName === 'console') {
      const evt = payload as unknown as ConsoleLogEvent;
      if (evt.profileId && !evt.profileId.startsWith(REMOTE_ID_PREFIX)) {
        this.callbacks.onRemoteConsoleLog?.({
          ...evt,
          profileId: buildRemoteServerId(rt.config.id, evt.profileId),
        });
      }
      return;
    }

    if (eventName === 'backup') {
      const rec = payload as unknown as BackupRecord;
      if (rec.profileId && !rec.profileId.startsWith(REMOTE_ID_PREFIX)) {
        this.callbacks.onRemoteBackupCompleted?.({
          ...rec,
          profileId: buildRemoteServerId(rt.config.id, rec.profileId),
        });
      }
      return;
    }

    if (eventName === 'alert') {
      const alert = payload as unknown as ServerAlertEvent;
      if (alert.profileId && !alert.profileId.startsWith(REMOTE_ID_PREFIX)) {
        this.callbacks.onRemoteAlert?.({
          ...alert,
          profileId: buildRemoteServerId(rt.config.id, alert.profileId),
          profileName: `[${rt.config.name}] ${alert.profileName}`,
        });
      }
      return;
    }

    if (eventName === 'crash') {
      const evt = payload as unknown as {
        profileId?: string;
        exitCode?: number | null;
        signal?: NodeJS.Signals | null;
        crashLogPath?: string;
        occurredAt?: string;
      };
      if (evt.profileId && !evt.profileId.startsWith(REMOTE_ID_PREFIX)) {
        this.callbacks.onRemoteCrash?.({
          profileId: buildRemoteServerId(rt.config.id, evt.profileId),
          exitCode: evt.exitCode ?? null,
          signal: evt.signal ?? null,
          crashLogPath: evt.crashLogPath,
          occurredAt: evt.occurredAt || new Date().toISOString(),
        });
      }
    }
  }

  private scheduleReconnect(rt: NodeRuntime): void {
    if (rt.stopped) return;
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    const delay =
      RECONNECT_BACKOFF_MS[Math.min(rt.reconnectAttempts, RECONNECT_BACKOFF_MS.length - 1)] ?? 10_000;
    rt.reconnectAttempts += 1;
    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = null;
      this.connectNodeLoop(rt);
    }, delay);
    rt.reconnectTimer.unref?.();
  }

  private stopSingle(rt: NodeRuntime): void {
    rt.stopped = true;
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    if (rt.abortController) {
      rt.abortController.abort();
      rt.abortController = null;
    }
  }

  private emitNodesChanged(): void {
    this.callbacks.onNodesChanged?.(this.getNodeStatuses());
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.storagePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storagePath, 'utf-8')) as {
        nodes?: PairedNodeConfig[];
      };
      if (Array.isArray(raw.nodes)) {
        for (const cfg of raw.nodes) {
          if (!cfg?.id || !cfg.host || !cfg.pairingKey) continue;
          let pairingKey = String(cfg.pairingKey);
          if (this.secretCipher && isEncryptedSecretValue(pairingKey)) {
            try {
              pairingKey = this.secretCipher.decrypt(pairingKey);
            } catch {
              // Keep raw string if decryption fails (e.g. moved across PCs)
            }
          }
          this.nodes.set(cfg.id, {
            config: {
              ...cfg,
              pairingKey,
              port: Number(cfg.port || 3456),
            },
            state: 'offline',
            profiles: new Map(),
            snapshots: new Map(),
            abortController: null,
            reconnectTimer: null,
            reconnectAttempts: 0,
            stopped: true,
          });
        }
      }
    } catch {
      // ignore corrupted nodes.json
    }
  }

  private saveToDisk(): void {
    try {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
      const nodes = Array.from(this.nodes.values()).map((rt) => {
        const storedKey =
          this.secretCipher && rt.config.pairingKey && !isEncryptedSecretValue(rt.config.pairingKey)
            ? this.secretCipher.encrypt(rt.config.pairingKey)
            : rt.config.pairingKey;
        return { ...rt.config, pairingKey: storedKey };
      });
      fs.writeFileSync(this.storagePath, JSON.stringify({ version: 1, nodes }, null, 2), {
        encoding: 'utf-8',
        mode: 0o600,
      });
    } catch (err) {
      console.error('[RemoteNodeManager] Failed to save nodes.json:', err);
    }
  }
}
