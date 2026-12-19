import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { computeCertFingerprint256, ensureSelfSignedTlsCert } from './selfSignedTls.js';
import { readMinecraftPlayerLists } from '@gsm/adapters';
import {
  assertSafeModFileName,
  buildModSyncManifest,
  clearAppRuntimeLogs,
  DEFAULT_APP_LOG_KEEP,
  deleteLogFile,
  deleteMod,
  detectSteamCmd,
  generateSyncToken,
  isValidProfileId,
  listAppRuntimeLogs,
  listLogFiles,
  listMods,
  MAX_MOD_UPLOAD_BYTES,
  parseValidPort,
  readLogFile,
  readRawLogFileBytes,
  readServerProperties,
  resolveAllowedModExtensions,
  resolveManifestModFileByHash,
  resolveModsDir,
  sleep,
  stripDisabledSuffix,
  writeServerProperties,
  toggleMod,
  type ConsoleLogEvent,
  type ModDistributionTag,
  type ServerManager,
  type ServerProfile,
  type ServerSnapshot,
  type StopOptions,
} from '@gsm/core';
import {
  parseRemoteServerId,
  REMOTE_ID_PREFIX,
  type AgentHostInfo,
  type AgentRuntimeInfo,
  type NodeRole,
  type RemoteNodeStatus,
} from './types.js';
import type { RemoteNodeManager } from './RemoteNodeManager.js';

export interface AgentServerOptions {
  host?: string;
  port?: number;
  pairingKey: string;
  role?: NodeRole;
  appVersion?: string;
  rootDir?: string;
  crashLogsDir?: string;
  appLogsDir?: string;
  activeAppLogPath?: string;
  fingerprint?: string;
  securityLock?: boolean;
  allowLegacyBearer?: boolean;
  tlsEnabled?: boolean;
  tlsCertPem?: string;
  tlsKeyPem?: string;
  remoteNodeManager?: RemoteNodeManager;
  onClientsChange?: (count: number) => void;
  onProfilesChanged?: () => void;
}

interface AuthFailRecord {
  count: number;
  lockedUntilMs: number;
}

interface PingRateRecord {
  count: number;
  resetAtMs: number;
}

const MAX_AUTH_FAILURES = 5;
const AUTH_LOCK_MS = 60_000;
const MAX_AUTH_RECORDS = 1024;
const MAX_SSE_CLIENTS = 16;
const HMAC_MAX_SKEW_MS = 120_000;
const NONCE_TTL_MS = 260_000;
const MAX_SEEN_NONCES = 1024;
const PING_RATE_WINDOW_MS = 10_000;
const PING_RATE_MAX = 30;
const SYNC_RATE_WINDOW_MS = 60_000;
const SYNC_RATE_MAX = 180;
const MAX_SYNC_AUTH_FAILURES = 10;
const MAX_BODY_BYTES = 1024 * 1024;
const BODY_TIMEOUT_MS = 15_000;

export function normalizePairingKey(raw: string): string {
  return String(raw || '').trim().toUpperCase();
}

export function signAgentRequest(
  pairingKey: string,
  method: string,
  pathWithQuery: string,
  timestamp: string,
  nonce: string
): string {
  const canonical = `${method.toUpperCase()}\n${pathWithQuery}\n${timestamp}\n${nonce}`;
  return crypto.createHmac('sha256', normalizePairingKey(pairingKey)).update(canonical, 'utf-8').digest('hex');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timer: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      req.destroy(new Error('Request body read timeout'));
      reject(new Error('Request body read timeout'));
    }, BODY_TIMEOUT_MS);
    timer.unref?.();
  });
  const readPromise = (async () => {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        throw new Error('Request body too large');
      }
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString('utf-8').trim();
    if (!text) return {};
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  })();
  try {
    return await Promise.race([readPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getDiskSpaceInfo(targetPath: string): { freeGB?: number; totalGB?: number } {
  try {
    const stat = fs.statfsSync(targetPath);
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return {};
    return {
      freeGB: Math.round((freeBytes / (1024 ** 3)) * 10) / 10,
      totalGB: Math.round((totalBytes / (1024 ** 3)) * 10) / 10,
    };
  } catch {
    return {};
  }
}

function collectHostInfo(
  role: NodeRole,
  appVersion: string,
  diskPath: string,
  fingerprint?: string,
  securityLock?: boolean,
  tlsEnabled?: boolean,
  tlsFingerprint?: string
): AgentHostInfo {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);
  const disk = getDiskSpaceInfo(diskPath);
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    role,
    appVersion,
    uptimeSec: Math.round(os.uptime()),
    cpuCount: Math.max(1, os.cpus().length),
    memoryTotalMB: Math.round(totalMem / (1024 * 1024)),
    memoryUsedMB: Math.round(usedMem / (1024 * 1024)),
    memoryPercent: totalMem > 0 ? Math.round((usedMem / totalMem) * 1000) / 10 : 0,
    diskFreeGB: disk.freeGB,
    diskTotalGB: disk.totalGB,
    ...(fingerprint ? { fingerprint } : {}),
    securityLock: Boolean(securityLock),
    tlsEnabled: Boolean(tlsEnabled),
    ...(tlsFingerprint ? { tlsFingerprint } : {}),
  };
}

function buildPlayerCommand(action: string, playerName: string, reason?: string): string {
  const cleanName = String(playerName || '').replace(/[\r\n]/g, '').trim();
  if (!cleanName || /\s/.test(cleanName)) {
    throw new Error('玩家名稱格式不正確（不可為空或包含空白）');
  }
  const cleanReason = String(reason || '').replace(/[\r\n]/g, '').trim();
  switch (action) {
    case 'kick':
      return cleanReason ? `kick ${cleanName} ${cleanReason}` : `kick ${cleanName}`;
    case 'whitelist_add':
      return `whitelist add ${cleanName}`;
    case 'whitelist_remove':
      return `whitelist remove ${cleanName}`;
    case 'op':
      return `op ${cleanName}`;
    case 'deop':
      return `deop ${cleanName}`;
    case 'ban':
      return cleanReason ? `ban ${cleanName} ${cleanReason}` : `ban ${cleanName}`;
    case 'pardon':
      return `pardon ${cleanName}`;
    default:
      throw new Error(`不支援的玩家操作: ${action}`);
  }
}

export class AgentServer {
  private server: http.Server | https.Server | null = null;
  private readonly host: string;
  private readonly port: number;
  private readonly role: NodeRole;
  private readonly appVersion: string;
  private readonly rootDir: string;
  private readonly crashLogsDir: string;
  private readonly appLogsDir: string;
  private readonly activeAppLogPath?: string;
  private readonly fingerprint: string;
  private securityLock: boolean;
  private readonly allowLegacyBearer: boolean;
  private readonly tlsEnabled: boolean;
  private tlsFingerprint?: string;
  private pairingKey: string;
  private readonly remoteNodeManager?: RemoteNodeManager;

  private readonly sseClients = new Map<http.ServerResponse, { hubScope: boolean }>();
  private readonly authFailures = new Map<string, AuthFailRecord>();
  private readonly seenNonces = new Map<string, number>();
  private readonly pingRates = new Map<string, PingRateRecord>();
  private readonly syncRates = new Map<string, PingRateRecord>();
  private readonly syncAuthFailures = new Map<string, AuthFailRecord>();
  private readonly cleanups: Array<() => void> = [];
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly manager: ServerManager,
    private readonly opts: AgentServerOptions
  ) {
    this.host = opts.host || '0.0.0.0';
    this.port = opts.port ?? 3456;
    this.role = opts.role ?? 'agent';
    this.appVersion = opts.appVersion || '0.5.4';
    this.pairingKey = normalizePairingKey(opts.pairingKey || '');
    this.rootDir = opts.rootDir || process.cwd();
    this.crashLogsDir = opts.crashLogsDir || '';
    this.appLogsDir = opts.appLogsDir || (this.rootDir ? path.join(this.rootDir, 'logs', 'app') : '');
    this.activeAppLogPath = opts.activeAppLogPath;
    this.fingerprint = String(opts.fingerprint || '').trim();
    this.securityLock = Boolean(opts.securityLock);
    this.allowLegacyBearer = opts.allowLegacyBearer !== false;
    this.tlsEnabled = Boolean(opts.tlsEnabled);
    this.remoteNodeManager = opts.remoteNodeManager;
  }

  setSecurityLock(locked: boolean): void {
    this.securityLock = Boolean(locked);
  }

  setPairingKey(nextKey: string): void {
    this.pairingKey = normalizePairingKey(nextKey || '');
    // Disconnect existing SSE clients so they must re-authenticate with the new key
    for (const client of this.sseClients.keys()) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    this.opts.onClientsChange?.(0);
  }

  getStatus(): AgentRuntimeInfo {
    const addr = this.server?.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : this.port;
    return {
      running: this.server !== null,
      host: this.host,
      port: activePort,
      pairingRequired: Boolean(this.pairingKey),
      connectedClients: this.sseClients.size,
      ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}),
      securityLock: this.securityLock,
      tlsEnabled: this.tlsEnabled,
      ...(this.tlsFingerprint ? { tlsFingerprint: this.tlsFingerprint } : {}),
    };
  }

  async start(): Promise<void> {
    if (this.server) return;

    const requestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      void this.handleRequest(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: msg });
        } else {
          res.end();
        }
      });
    };

    let srv: http.Server | https.Server;
    if (this.tlsEnabled) {
      let certPem = this.opts.tlsCertPem;
      let keyPem = this.opts.tlsKeyPem;
      if (certPem && keyPem) {
        this.tlsFingerprint = computeCertFingerprint256(certPem);
      } else {
        const material = ensureSelfSignedTlsCert(path.join(this.rootDir, 'data'));
        certPem = material.certPem;
        keyPem = material.keyPem;
        this.tlsFingerprint = material.fingerprint256;
      }
      srv = https.createServer({ key: keyPem, cert: certPem, minVersion: 'TLSv1.2' }, requestHandler);
    } else {
      this.tlsFingerprint = undefined;
      srv = http.createServer(requestHandler);
    }

    this.bindEvents();

    srv.headersTimeout = 15_000;
    srv.requestTimeout = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(this.port, this.host, () => {
          srv.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      for (const cleanup of this.cleanups) cleanup();
      this.cleanups.length = 0;
      throw err;
    }

    this.server = srv;
    this.heartbeatTimer = setInterval(() => {
      this.broadcastEvent('heartbeat', {
        ts: Date.now(),
        hostInfo: collectHostInfo(
          this.role,
          this.appVersion,
          this.rootDir,
          this.fingerprint,
          this.securityLock,
          this.tlsEnabled,
          this.tlsFingerprint
        ),
      });
    }, 10_000);
    this.heartbeatTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups.length = 0;

    for (const client of this.sseClients.keys()) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    this.opts.onClientsChange?.(0);

    if (!this.server) return;
    const srv = this.server;
    this.server = null;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        srv.closeAllConnections?.();
        resolve();
      }, 1500);
      timer.unref?.();
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
      srv.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private bindEvents(): void {
    this.cleanups.push(
      this.manager.events.on('server:snapshotUpdated', (snap) => this.broadcastEvent('snapshot', snap)),
      this.manager.events.on('server:stateChanged', (evt) => this.broadcastEvent('state', evt)),
      this.manager.events.on('server:consoleLog', (evt) => this.broadcastEvent('console', evt)),
      this.manager.events.on('backup:completed', (rec) => this.broadcastEvent('backup', rec)),
      this.manager.events.on('server:crashed', (evt) => this.broadcastEvent('crash', evt)),
      this.manager.events.on('server:alert', (alert) => this.broadcastEvent('alert', alert))
    );
  }

  public notifyProfilesChanged(): void {
    this.broadcastProfilesChanged();
  }

  public publishRemoteSnapshot(snap: ServerSnapshot): void {
    this.broadcastEvent('snapshot', snap, true);
  }

  public publishRemoteConsoleLog(evt: ConsoleLogEvent): void {
    this.broadcastEvent('console', evt, true);
  }

  public publishRemoteCrash(evt: {
    profileId: string;
    exitCode?: number | null;
    signal?: string | null;
    crashLogPath?: string;
    occurredAt?: string;
  }): void {
    this.broadcastEvent('crash', evt, true);
  }

  public publishRemoteNodesChanged(): void {
    if (this.sseClients.size === 0) return;
    const hubPayload = `event: profiles\ndata: ${JSON.stringify(this.getAggregatedState(true))}\n\n`;
    for (const [client, meta] of Array.from(this.sseClients.entries())) {
      if (!meta.hubScope) continue;
      if (client.writableEnded || client.destroyed) {
        this.removeSseClient(client);
        continue;
      }
      try {
        client.write(hubPayload);
      } catch {
        this.removeSseClient(client);
      }
    }
  }

  private getAggregatedState(hubScope: boolean): {
    profiles: Array<ServerProfile & { isRemote?: boolean; nodeId?: string; nodeName?: string; nodeHost?: string }>;
    snapshots: ServerSnapshot[];
    remoteNodes?: RemoteNodeStatus[];
  } {
    const localProfiles = this.manager.getProfiles().map((p) => ({ ...p, isRemote: false }));
    const localSnapshots = this.manager.getSnapshots(false);
    if (!hubScope || !this.remoteNodeManager) {
      return { profiles: localProfiles, snapshots: localSnapshots };
    }

    const remoteEntries = this.remoteNodeManager.getRemoteServers();
    const remoteProfiles: Array<
      ServerProfile & { isRemote?: boolean; nodeId?: string; nodeName?: string; nodeHost?: string }
    > = [];
    const remoteSnapshots: ServerSnapshot[] = [];
    for (const entry of remoteEntries) {
      const inner = parseRemoteServerId(entry.remoteId);
      if (!inner || inner.profileId.startsWith(REMOTE_ID_PREFIX)) continue;
      remoteProfiles.push({
        ...entry.profile,
        id: entry.remoteId,
        isRemote: true,
        nodeId: entry.nodeId,
        nodeName: entry.nodeName,
        nodeHost: entry.nodeHost,
      });
      remoteSnapshots.push({
        ...entry.snapshot,
        profileId: entry.remoteId,
      });
    }

    return {
      profiles: [...localProfiles, ...remoteProfiles],
      snapshots: [...localSnapshots, ...remoteSnapshots],
      remoteNodes: this.remoteNodeManager.getNodeStatuses(),
    };
  }

  private broadcastProfilesChanged(): void {
    this.opts.onProfilesChanged?.();
    if (this.sseClients.size === 0) return;
    const localPayload = `event: profiles\ndata: ${JSON.stringify(this.getAggregatedState(false))}\n\n`;
    const hubPayload = `event: profiles\ndata: ${JSON.stringify(this.getAggregatedState(true))}\n\n`;
    for (const [client, meta] of Array.from(this.sseClients.entries())) {
      if (client.writableEnded || client.destroyed) {
        this.removeSseClient(client);
        continue;
      }
      try {
        client.write(meta.hubScope ? hubPayload : localPayload);
      } catch {
        this.removeSseClient(client);
      }
    }
  }

  private removeSseClient(client: http.ServerResponse): void {
    if (this.sseClients.delete(client)) {
      this.opts.onClientsChange?.(this.sseClients.size);
    }
  }

  private broadcastEvent(event: string, data: unknown, hubOnly = false): void {
    if (this.sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [client, meta] of Array.from(this.sseClients.entries())) {
      if (hubOnly && !meta.hubScope) continue;
      if (client.writableEnded || client.destroyed) {
        this.removeSseClient(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        this.removeSseClient(client);
      }
    }
  }

  private checkSyncRate(ip: string): boolean {
    const now = Date.now();
    if (this.syncRates.size > 256) {
      for (const [k, v] of this.syncRates.entries()) {
        if (v.resetAtMs <= now) this.syncRates.delete(k);
      }
    }
    const existing = this.syncRates.get(ip);
    if (!existing || existing.resetAtMs <= now) {
      this.syncRates.set(ip, { count: 1, resetAtMs: now + SYNC_RATE_WINDOW_MS });
      return true;
    }
    if (existing.count >= SYNC_RATE_MAX) return false;
    existing.count += 1;
    return true;
  }

  private recordSyncAuthFailure(ip: string, record: AuthFailRecord | undefined, now: number): void {
    const prevCount = record && record.lockedUntilMs > 0 && record.lockedUntilMs <= now ? 0 : (record?.count ?? 0);
    const nextCount = prevCount + 1;
    this.syncAuthFailures.set(ip, {
      count: nextCount,
      lockedUntilMs: nextCount >= MAX_SYNC_AUTH_FAILURES ? now + AUTH_LOCK_MS : 0,
    });
  }

  private streamLocalFile(
    target: { filePath: string; fileName: string; sizeBytes: number; sha256: string },
    res: http.ServerResponse
  ): void {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(target.sizeBytes),
      'X-GSM-Filename': encodeURIComponent(target.fileName),
      'X-GSM-SHA256': target.sha256,
      'Cache-Control': 'no-store',
    });
    const rs = fs.createReadStream(target.filePath);
    rs.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: '讀取模組檔案失敗' });
      } else {
        res.destroy();
      }
    });
    rs.pipe(res);
  }

  private async handleSyncRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    pathname: string
  ): Promise<void> {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: '同步端點僅支援 GET 唯讀存取' });
      return;
    }
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const lockRec = this.syncAuthFailures.get(ip);
    if (lockRec && lockRec.lockedUntilMs > now) {
      sendJson(res, 429, { ok: false, error: '同步金鑰錯誤次數過多，請稍後再試' });
      return;
    }
    if (!this.checkSyncRate(ip)) {
      sendJson(res, 429, { ok: false, error: '請求過於頻繁，請稍後再試' });
      return;
    }

    const m = pathname.match(/^\/sync\/v1\/([^/]+)\/(manifest\.json|files\/([a-fA-F0-9]{64}))$/);
    if (!m?.[1] || !m[2]) {
      sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }
    let profileId = '';
    try {
      profileId = decodeURIComponent(m[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: '無效的 URL 編碼' });
      return;
    }
    const action = m[2];
    const requestedHash = m[3]?.toLowerCase();

    const headerToken = String(req.headers['x-gsm-sync-token'] || '').trim();
    const authHeader = String(req.headers.authorization || '').trim();
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const providedToken = headerToken || bearerToken;

    if (!providedToken) {
      this.recordSyncAuthFailure(ip, lockRec, now);
      sendJson(res, 401, { ok: false, error: '缺少唯讀同步金鑰' });
      return;
    }
    // Hard isolation invariant: admin pairing key MUST NEVER work on player sync endpoints
    if (this.pairingKey && constantTimeEquals(providedToken.toUpperCase(), this.pairingKey)) {
      this.recordSyncAuthFailure(ip, lockRec, now);
      sendJson(res, 403, { ok: false, error: '禁止使用管理員配對金鑰存取玩家同步端點' });
      return;
    }

    const remoteRef = parseRemoteServerId(profileId);
    if (remoteRef) {
      if (!this.remoteNodeManager) {
        sendJson(res, 404, { ok: false, error: '此節點未啟用遠端中繼代理' });
        return;
      }
      const remoteProfile = this.remoteNodeManager.getRemoteProfile(remoteRef.nodeId, remoteRef.profileId);
      const expectedToken = remoteProfile?.modSync?.enabled ? remoteProfile.modSync.syncToken || '' : '';
      if (!remoteProfile || !expectedToken) {
        sendJson(res, 404, { ok: false, error: '此伺服器尚未啟用玩家模組同步' });
        return;
      }
      if (!constantTimeEquals(providedToken, expectedToken)) {
        this.recordSyncAuthFailure(ip, lockRec, now);
        sendJson(res, 401, { ok: false, error: '同步金鑰驗證失敗' });
        return;
      }
      this.syncAuthFailures.delete(ip);
      if (action === 'manifest.json') {
        const manifest = await this.remoteNodeManager.getModSyncManifest(remoteRef.nodeId, remoteRef.profileId);
        const encodedFullId = encodeURIComponent(profileId);
        sendJson(res, 200, {
          ...manifest,
          profileId,
          files: manifest.files.map((f) => ({
            ...f,
            hostPath: `/sync/v1/${encodedFullId}/files/${f.sha256}`,
          })),
        });
        return;
      }
      if (requestedHash) {
        await this.remoteNodeManager.streamRemoteModFile(
          remoteRef.nodeId,
          remoteRef.profileId,
          requestedHash,
          res
        );
        return;
      }
      return;
    }

    const profile = this.manager.getProfile(profileId);
    const expectedToken = profile?.modSync?.enabled ? profile.modSync.syncToken || '' : '';
    if (!profile || !expectedToken) {
      sendJson(res, 404, { ok: false, error: '此伺服器尚未啟用玩家模組同步' });
      return;
    }
    if (!constantTimeEquals(providedToken, expectedToken)) {
      this.recordSyncAuthFailure(ip, lockRec, now);
      sendJson(res, 401, { ok: false, error: '同步金鑰驗證失敗' });
      return;
    }
    this.syncAuthFailures.delete(ip);

    if (action === 'manifest.json') {
      const manifest = await buildModSyncManifest(profile, {
        rootDir: this.rootDir,
        enableModrinthLookup: profile.modSync?.enableModrinthLookup !== false,
        downloadBasePath: `/sync/v1/${encodeURIComponent(profile.id)}/files`,
      });
      sendJson(res, 200, manifest);
      return;
    }
    if (requestedHash) {
      const target = await resolveManifestModFileByHash(profile, requestedHash);
      if (!target) {
        sendJson(res, 404, { ok: false, error: '找不到對應的允許分發模組檔案' });
        return;
      }
      this.streamLocalFile(target, res);
    }
  }

  private checkPingRate(ip: string): boolean {
    const now = Date.now();
    if (this.pingRates.size > 256) {
      for (const [k, v] of this.pingRates.entries()) {
        if (v.resetAtMs <= now) this.pingRates.delete(k);
      }
    }
    const existing = this.pingRates.get(ip);
    if (!existing || existing.resetAtMs <= now) {
      this.pingRates.set(ip, { count: 1, resetAtMs: now + PING_RATE_WINDOW_MS });
      return true;
    }
    if (existing.count >= PING_RATE_MAX) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  private recordAuthFailure(ip: string, record: AuthFailRecord | undefined, now: number): void {
    const prevCount = record && record.lockedUntilMs > 0 && record.lockedUntilMs <= now ? 0 : (record?.count ?? 0);
    const nextCount = prevCount + 1;
    if (this.authFailures.size >= MAX_AUTH_RECORDS && !this.authFailures.has(ip)) {
      for (const [k, rec] of this.authFailures.entries()) {
        if (rec.lockedUntilMs > 0 && rec.lockedUntilMs <= now) {
          this.authFailures.delete(k);
        }
      }
      if (this.authFailures.size >= MAX_AUTH_RECORDS) {
        const oldestKey = this.authFailures.keys().next().value;
        if (oldestKey) this.authFailures.delete(oldestKey);
      }
    }
    this.authFailures.set(ip, {
      count: nextCount,
      lockedUntilMs: nextCount >= MAX_AUTH_FAILURES ? now + AUTH_LOCK_MS : 0,
    });
  }

  private checkAuth(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    pathWithQuery: string
  ): boolean {
    // Fail-closed: never allow unauthenticated control when pairingKey is empty
    if (!this.pairingKey) {
      sendJson(res, 503, { ok: false, error: '節點尚未設定配對金鑰，已拒絕未授權連線' });
      return false;
    }

    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    // Prune expired lockout entries opportunistically
    if (this.authFailures.size > 64) {
      for (const [k, rec] of this.authFailures.entries()) {
        if (rec.lockedUntilMs > 0 && rec.lockedUntilMs <= now) {
          this.authFailures.delete(k);
        }
      }
    }
    const record = this.authFailures.get(ip);
    if (record && record.lockedUntilMs > now) {
      sendJson(res, 429, { ok: false, error: '配對金鑰錯誤次數過多，請稍後再試' });
      return false;
    }

    // Preferred: HMAC-SHA256 signed headers (never transmits pairingKey over HTTP)
    const hmacTs = String(req.headers['x-gsm-auth-ts'] || '').trim();
    const hmacNonce = String(req.headers['x-gsm-auth-nonce'] || '').trim();
    const hmacSig = String(req.headers['x-gsm-auth-sig'] || '').trim().toLowerCase();
    if (hmacTs || hmacNonce || hmacSig) {
      const tsNum = Number(hmacTs);
      if (
        !hmacTs ||
        !hmacNonce ||
        hmacNonce.length > 128 ||
        !hmacSig ||
        !Number.isFinite(tsNum) ||
        Math.abs(now - tsNum) > HMAC_MAX_SKEW_MS
      ) {
        this.recordAuthFailure(ip, record, now);
        sendJson(res, 401, { ok: false, error: '配對簽章格式無效或時間戳已過期' });
        return false;
      }
      // Prune expired nonces
      if (this.seenNonces.size > 128) {
        for (const [k, exp] of this.seenNonces.entries()) {
          if (exp <= now) this.seenNonces.delete(k);
        }
      }
      const nonceKey = `${ip}:${hmacNonce}`;
      const existingExp = this.seenNonces.get(nonceKey);
      if (existingExp && existingExp > now) {
        this.recordAuthFailure(ip, record, now);
        sendJson(res, 401, { ok: false, error: '偵測到重放請求 (nonce 已使用)' });
        return false;
      }
      const expectedSig = signAgentRequest(this.pairingKey, method, pathWithQuery, hmacTs, hmacNonce);
      if (!constantTimeEquals(hmacSig, expectedSig)) {
        this.recordAuthFailure(ip, record, now);
        sendJson(res, 401, { ok: false, error: '配對金鑰簽章驗證失敗' });
        return false;
      }
      if (this.seenNonces.size >= MAX_SEEN_NONCES) {
        const oldestNonce = this.seenNonces.keys().next().value;
        if (oldestNonce) this.seenNonces.delete(oldestNonce);
      }
      this.seenNonces.set(nonceKey, now + NONCE_TTL_MS);
      this.authFailures.delete(ip);
      return true;
    }

    // Legacy Bearer token fallback (for older v0.5.3 clients during upgrade)
    if (this.allowLegacyBearer) {
      const authHeader = String(req.headers.authorization || '').trim();
      const token = authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : '';

      if (token && constantTimeEquals(normalizePairingKey(token), this.pairingKey)) {
        this.authFailures.delete(ip);
        return true;
      }
    }

    this.recordAuthFailure(ip, record, now);
    sendJson(res, 401, { ok: false, error: '配對金鑰驗證失敗' });
    return false;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Reject browser cross-origin / DNS-rebinding requests
    if (req.headers.origin) {
      sendJson(res, 403, { ok: false, error: '拒絕跨來源瀏覽器請求' });
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname;
    const pathWithQuery = `${pathname}${reqUrl.search}`;
    const method = (req.method || 'GET').toUpperCase();

    // Public discovery ping (rate-limited; never leaks pairing key or sensitive paths)
    if (method === 'GET' && pathname === '/api/v1/agent/ping') {
      const ip = req.socket.remoteAddress || 'unknown';
      if (!this.checkPingRate(ip)) {
        sendJson(res, 429, { ok: false, error: '請求過於頻繁，請稍後再試' });
        return;
      }
      const snaps = this.manager.getSnapshots(false);
      sendJson(res, 200, {
        ok: true,
        protocol: 'gsm-agent-v1',
        hostname: os.hostname(),
        role: this.role,
        appVersion: this.appVersion,
        pairingRequired: Boolean(this.pairingKey),
        ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}),
        securityLock: this.securityLock,
        tlsEnabled: this.tlsEnabled,
        ...(this.tlsFingerprint ? { tlsFingerprint: this.tlsFingerprint } : {}),
        serverCount: snaps.length,
        onlineServerCount: snaps.filter((s) => s.state === 'online').length,
      });
      return;
    }

    // Read-only Player Mod Sync endpoints (/sync/v1/:profileId/manifest.json & /files/:sha256)
    // Strictly isolated: accepts ONLY per-server read-only syncToken, NEVER admin pairingKey.
    if (pathname.startsWith('/sync/v1/')) {
      await this.handleSyncRequest(req, res, method, pathname);
      return;
    }

    // All other routes require HMAC-SHA256 or legacy Bearer pairing key auth
    if (!this.checkAuth(req, res, method, pathWithQuery)) {
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/agent/info') {
      const hubScope = reqUrl.searchParams.get('scope') === 'hub';
      const aggregated = this.getAggregatedState(hubScope);
      sendJson(res, 200, {
        ok: true,
        hostInfo: collectHostInfo(
          this.role,
          this.appVersion,
          this.rootDir,
          this.fingerprint,
          this.securityLock,
          this.tlsEnabled,
          this.tlsFingerprint
        ),
        ...aggregated,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/agent/steamcmd') {
      const customPath = reqUrl.searchParams.get('customPath') || undefined;
      sendJson(res, 200, { ok: true, ...detectSteamCmd(this.rootDir, customPath) });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/agent/shutdown-all') {
      const body = await readJsonBody(req);
      const rawCountdown = Number(body.countdownSec ?? 10);
      const countdownSec = Number.isFinite(rawCountdown) ? Math.max(0, Math.min(300, Math.floor(rawCountdown))) : 10;
      await this.manager.shutdownAllManaged(countdownSec);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/agent/app-logs') {
      sendJson(res, 200, {
        ok: true,
        maxKeep: DEFAULT_APP_LOG_KEEP,
        files: this.appLogsDir ? listAppRuntimeLogs(this.appLogsDir, this.crashLogsDir) : [],
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/agent/app-logs/download') {
      const body = await readJsonBody(req);
      const allowedDirs = [this.appLogsDir, this.crashLogsDir].filter(Boolean);
      const raw = readRawLogFileBytes(String(body.filePath || ''), allowedDirs);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(raw.buffer.byteLength),
        'X-GSM-Filename': encodeURIComponent(raw.fileName),
        'Cache-Control': 'no-store',
      });
      res.end(raw.buffer);
      return;
    }

    if (method === 'DELETE' && pathname === '/api/v1/agent/app-logs') {
      const result = this.appLogsDir
        ? clearAppRuntimeLogs(this.appLogsDir, {
            activeLogPath: this.activeAppLogPath,
            crashLogsDir: this.crashLogsDir,
          })
        : { deletedCount: 0, truncatedCurrent: false, failedCount: 0 };
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/events') {
      if (this.sseClients.size >= MAX_SSE_CLIENTS) {
        sendJson(res, 503, { ok: false, error: '節點即時事件連線數已達上限' });
        return;
      }
      const hubScope = reqUrl.searchParams.get('scope') === 'hub';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      this.sseClients.set(res, { hubScope });
      this.opts.onClientsChange?.(this.sseClients.size);

      // Push initial snapshot & host info immediately
      const aggregated = this.getAggregatedState(hubScope);
      const initPayload = {
        hostInfo: collectHostInfo(
          this.role,
          this.appVersion,
          this.rootDir,
          this.fingerprint,
          this.securityLock,
          this.tlsEnabled,
          this.tlsFingerprint
        ),
        ...aggregated,
      };
      res.write(`event: init\ndata: ${JSON.stringify(initPayload)}\n\n`);

      res.on('error', () => this.removeSseClient(res));
      req.on('close', () => this.removeSseClient(res));
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/profiles') {
      const body = await readJsonBody(req);
      if (this.securityLock) {
        const incoming = body as Partial<ServerProfile>;
        const existing = incoming.id ? this.manager.getProfile(String(incoming.id)) : undefined;
        const incomingDir = String(incoming.launch?.workingDir || '').trim();
        const incomingExe = String(incoming.launch?.executable || '').trim();
        const incomingArgs = incoming.launch?.args !== undefined ? incoming.launch.args : existing?.launch?.args;
        const incomingSteamCmd =
          incoming.steamUpdate?.steamCmdPath !== undefined
            ? String(incoming.steamUpdate.steamCmdPath || '').trim()
            : String(existing?.steamUpdate?.steamCmdPath || '').trim();
        const incomingSteamInstall =
          incoming.steamUpdate?.installDir !== undefined
            ? String(incoming.steamUpdate.installDir || '').trim()
            : String(existing?.steamUpdate?.installDir || '').trim();
        const incomingBackupSources =
          incoming.backup?.sourceDirs !== undefined
            ? incoming.backup.sourceDirs
            : existing?.backup?.sourceDirs;
        const incomingBackupDir =
          incoming.backup?.outputDir !== undefined
            ? String(incoming.backup.outputDir || '').trim()
            : String(existing?.backup?.outputDir || '').trim();
        if (
          !existing ||
          incomingDir !== String(existing.launch?.workingDir || '').trim() ||
          incomingExe !== String(existing.launch?.executable || '').trim() ||
          JSON.stringify(incomingArgs ?? []) !== JSON.stringify(existing.launch?.args ?? []) ||
          incomingSteamCmd !== String(existing.steamUpdate?.steamCmdPath || '').trim() ||
          incomingSteamInstall !== String(existing.steamUpdate?.installDir || '').trim() ||
          JSON.stringify(incomingBackupSources ?? []) !== JSON.stringify(existing.backup?.sourceDirs ?? []) ||
          (incomingBackupDir !== '' && incomingBackupDir !== String(existing.backup?.outputDir || '').trim())
        ) {
          sendJson(res, 403, {
            ok: false,
            error: '此節點已開啟安全鎖定，禁止遠端新增設定檔或修改執行檔／工作目錄',
          });
          return;
        }
      }
      const saved = this.manager.upsertProfile(body as unknown as ServerProfile);
      this.broadcastProfilesChanged();
      sendJson(res, 200, { ok: true, profile: saved });
      return;
    }

    // Route: /api/v1/servers/:id/...
    const match = pathname.match(/^\/api\/v1\/servers\/([^/]+)(?:\/(.+))?$/);
    if (!match?.[1]) {
      sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }

    let profileId = '';
    try {
      profileId = decodeURIComponent(match[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: '無效的 URL 編碼' });
      return;
    }
    const sub = match[2] || '';
    const remoteRef = parseRemoteServerId(profileId);
    if (remoteRef) {
      if (!this.remoteNodeManager) {
        sendJson(res, 404, { ok: false, error: '此節點未啟用遠端中繼代理' });
        return;
      }
      if (!isValidProfileId(remoteRef.nodeId) || !isValidProfileId(remoteRef.profileId)) {
        sendJson(res, 400, { ok: false, error: '無效的遠端伺服器 ID' });
        return;
      }
      const { nodeId, profileId: remoteProfileId } = remoteRef;
      if (method === 'POST' && sub === 'start') {
        const snap = await this.remoteNodeManager.startServer(nodeId, remoteProfileId);
        sendJson(res, 200, { ok: true, snapshot: snap });
        return;
      }
      if (method === 'POST' && sub === 'stop') {
        const body = await readJsonBody(req);
        const snap = await this.remoteNodeManager.stopServer(nodeId, remoteProfileId, body as StopOptions);
        sendJson(res, 200, { ok: true, snapshot: snap });
        return;
      }
      if (method === 'POST' && sub === 'restart') {
        const body = await readJsonBody(req);
        const snap = await this.remoteNodeManager.restartServer(
          nodeId,
          remoteProfileId,
          body as Omit<StopOptions, 'isRestart'>
        );
        sendJson(res, 200, { ok: true, snapshot: snap });
        return;
      }
      if (method === 'POST' && sub === 'save') {
        await this.remoteNodeManager.saveWorld(nodeId, remoteProfileId);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && sub === 'command') {
        const body = await readJsonBody(req);
        if (Array.isArray(body.lines)) {
          const lines = body.lines.map((l) => String(l || '').trim()).filter(Boolean);
          const count = await this.remoteNodeManager.runQuickCommand(nodeId, remoteProfileId, lines);
          sendJson(res, 200, { ok: true, count });
          return;
        }
        const command = String(body.command || '').trim();
        if (!command) {
          sendJson(res, 400, { ok: false, error: 'Missing command' });
          return;
        }
        await this.remoteNodeManager.sendCommand(nodeId, remoteProfileId, command);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && sub === 'broadcast') {
        const body = await readJsonBody(req);
        await this.remoteNodeManager.broadcast(nodeId, remoteProfileId, String(body.message || ''));
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'GET' && sub === 'console') {
        const all = await this.remoteNodeManager.getConsoleHistory(nodeId, remoteProfileId);
        const rawLimit = Number(reqUrl.searchParams.get('limit'));
        const entries =
          Number.isFinite(rawLimit) && rawLimit > 0
            ? all.slice(-Math.min(1000, Math.floor(rawLimit)))
            : all;
        sendJson(res, 200, { ok: true, entries });
        return;
      }
      sendJson(res, 403, { ok: false, error: 'Hub 代理僅支援開關服與控制台指令操作' });
      return;
    }

    if (!isValidProfileId(profileId)) {
      sendJson(res, 400, { ok: false, error: '無效的伺服器設定檔 ID' });
      return;
    }

    if (method === 'DELETE' && !sub) {
      const deleteFiles =
        reqUrl.searchParams.get('deleteFiles') === '1' ||
        reqUrl.searchParams.get('deleteFiles') === 'true';
      if (deleteFiles && this.securityLock) {
        sendJson(res, 403, {
          ok: false,
          error: '此節點已開啟安全鎖定，禁止遠端刪除伺服器檔案',
        });
        return;
      }
      const removed = this.manager.removeProfile(profileId, { deleteFiles });
      this.broadcastProfilesChanged();
      sendJson(res, 200, { ok: removed, deletedFiles: deleteFiles });
      return;
    }

    if (method === 'POST' && sub === 'start') {
      const snap = await this.manager.startServer(profileId);
      sendJson(res, 200, { ok: true, snapshot: snap });
      return;
    }

    if (method === 'POST' && sub === 'stop') {
      const body = await readJsonBody(req);
      const snap = await this.manager.stopServer(profileId, body as StopOptions);
      sendJson(res, 200, { ok: true, snapshot: snap });
      return;
    }

    if (method === 'POST' && sub === 'restart') {
      const body = await readJsonBody(req);
      const snap = await this.manager.restartServer(profileId, body as Omit<StopOptions, 'isRestart'>);
      sendJson(res, 200, { ok: true, snapshot: snap });
      return;
    }

    if (method === 'POST' && sub === 'save') {
      await this.manager.saveWorld(profileId);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && sub === 'command') {
      const body = await readJsonBody(req);
      if (Array.isArray(body.lines)) {
        const lines = body.lines.map((l) => String(l || '').trim()).filter(Boolean);
        for (let i = 0; i < lines.length; i += 1) {
          await this.manager.sendCommand(profileId, lines[i]!);
          if (i < lines.length - 1) await sleep(150);
        }
        sendJson(res, 200, { ok: true, count: lines.length });
        return;
      }
      const command = String(body.command || '').trim();
      if (!command) {
        sendJson(res, 400, { ok: false, error: 'Missing command' });
        return;
      }
      await this.manager.sendCommand(profileId, command);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && sub === 'broadcast') {
      const body = await readJsonBody(req);
      await this.manager.broadcast(profileId, String(body.message || ''));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && sub === 'console') {
      const all = this.manager.getConsoleHistory(profileId);
      const rawLimit = Number(reqUrl.searchParams.get('limit'));
      const entries =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? all.slice(-Math.min(1000, Math.floor(rawLimit)))
          : all;
      sendJson(res, 200, { ok: true, entries });
      return;
    }

    if (method === 'GET' && sub === 'backups') {
      sendJson(res, 200, { ok: true, backups: this.manager.listBackups(profileId) });
      return;
    }

    if (method === 'POST' && sub === 'backups') {
      const record = await this.manager.createBackup(profileId, 'manual');
      sendJson(res, 200, { ok: true, record });
      return;
    }

    if (method === 'DELETE' && sub.startsWith('backups/')) {
      let fileName = '';
      try {
        fileName = decodeURIComponent(sub.slice('backups/'.length));
      } catch {
        sendJson(res, 400, { ok: false, error: '無效的 URL 編碼' });
        return;
      }
      const deleted = this.manager.deleteBackup(profileId, fileName);
      sendJson(res, 200, { ok: deleted });
      return;
    }

    if (method === 'GET' && sub === 'players') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const snap = this.manager.getSnapshot(profileId);
      const lists =
        profile.adapter === 'minecraft'
          ? readMinecraftPlayerLists(profile.launch.workingDir)
          : { whitelist: [], ops: [], banned: [] };
      sendJson(res, 200, {
        ok: true,
        adapter: profile.adapter,
        onlinePlayers: snap?.players ?? [],
        ...lists,
      });
      return;
    }

    if (method === 'POST' && sub === 'players/action') {
      const body = await readJsonBody(req);
      const cmd = buildPlayerCommand(
        String(body.action || ''),
        String(body.playerName || ''),
        body.reason ? String(body.reason) : undefined
      );
      await this.manager.sendCommand(profileId, cmd);
      await sleep(350);
      const profile = this.manager.getProfile(profileId);
      const snap = this.manager.getSnapshot(profileId);
      const lists =
        profile && profile.adapter === 'minecraft'
          ? readMinecraftPlayerLists(profile.launch.workingDir)
          : { whitelist: [], ops: [], banned: [] };
      sendJson(res, 200, {
        ok: true,
        adapter: profile?.adapter ?? 'generic',
        onlinePlayers: snap?.players ?? [],
        ...lists,
      });
      return;
    }

    if (method === 'GET' && sub === 'properties') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      sendJson(res, 200, { ok: true, ...readServerProperties(profile.launch.workingDir) });
      return;
    }

    if (method === 'PUT' && sub === 'properties') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const body = await readJsonBody(req);
      const updates = (body.updates && typeof body.updates === 'object'
        ? body.updates
        : body) as Record<string, string>;
      const result = writeServerProperties(profile.launch.workingDir, updates);
      let syncedNetworkPort: number | undefined;
      if (profile.adapter === 'minecraft' && result.changedKeys.includes('server-port')) {
        const nextPort = parseValidPort(updates['server-port']);
        if (nextPort && nextPort !== profile.network.port) {
          this.manager.upsertProfile({
            ...profile,
            network: { ...profile.network, port: nextPort },
          });
          syncedNetworkPort = nextPort;
          this.broadcastProfilesChanged();
        }
      }
      sendJson(res, 200, { ...result, ...(syncedNetworkPort ? { syncedNetworkPort } : {}) });
      return;
    }

    if (method === 'GET' && sub === 'mods') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        ...listMods(profile.launch.workingDir, { adapter: profile.adapter, modSync: profile.modSync }),
      });
      return;
    }

    if (method === 'POST' && sub === 'mods/toggle') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const body = await readJsonBody(req);
      const result = toggleMod(
        profile.launch.workingDir,
        String(body.fileName || ''),
        Boolean(body.enable),
        { adapter: profile.adapter, modSync: profile.modSync }
      );
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'POST' && sub === 'mods/upload') {
      if (this.securityLock) {
        sendJson(res, 403, { ok: false, error: '此節點已開啟安全鎖定，禁止遠端上傳模組檔案' });
        return;
      }
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      let rawFileName = '';
      try {
        rawFileName = decodeURIComponent(String(req.headers['x-gsm-filename'] || '')).trim();
      } catch {
        sendJson(res, 400, { ok: false, error: '無效的模組檔名編碼' });
        return;
      }
      if (!rawFileName || rawFileName.toLowerCase().endsWith('.disabled')) {
        sendJson(res, 400, { ok: false, error: '無效的上傳模組檔名' });
        return;
      }
      const locationOpts = { adapter: profile.adapter, modSync: profile.modSync };
      const modsDir = resolveModsDir(profile.launch.workingDir, locationOpts);
      const allowedExts = resolveAllowedModExtensions(locationOpts);
      let dstPath: string;
      try {
        dstPath = assertSafeModFileName(modsDir, rawFileName, allowedExts);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const expectedSha256 = String(req.headers['x-gsm-sha256'] || '').trim().toLowerCase();
      fs.mkdirSync(modsDir, { recursive: true });
      const tmpPath = path.join(modsDir, `.gsm-upload-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
      const ws = fs.createWriteStream(tmpPath);
      const hash = crypto.createHash('sha256');
      let totalBytes = 0;
      let aborted = false;
      try {
        await new Promise<void>((resolve, reject) => {
          const fail = (err: Error) => {
            if (aborted) return;
            aborted = true;
            ws.destroy();
            reject(err);
          };
          req.on('data', (chunk: Buffer) => {
            if (aborted) return;
            totalBytes += chunk.byteLength;
            if (totalBytes > MAX_MOD_UPLOAD_BYTES) {
              fail(new Error('PAYLOAD_TOO_LARGE'));
              return;
            }
            hash.update(chunk);
            if (!ws.write(chunk)) {
              req.pause();
              ws.once('drain', () => req.resume());
            }
          });
          req.on('error', (err) => fail(err));
          req.on('end', () => {
            if (aborted) return;
            ws.end(() => resolve());
          });
          ws.on('error', (err) => fail(err));
        });
        const actualSha256 = hash.digest('hex');
        if (expectedSha256 && expectedSha256 !== actualSha256) {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          sendJson(res, 400, { ok: false, error: '模組 SHA-256 校驗失敗' });
          return;
        }
        fs.renameSync(tmpPath, dstPath);
        sendJson(res, 200, { ok: true, fileName: rawFileName, sizeBytes: totalBytes, sha256: actualSha256 });
      } catch (err) {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
          sendJson(res, 413, { ok: false, error: '模組檔案超過 256 MB 上限' });
        } else {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return;
    }

    if (method === 'POST' && sub === 'mods/tag') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const body = await readJsonBody(req);
      const rawName = stripDisabledSuffix(String(body.fileName || '').trim());
      if (!rawName || path.basename(rawName) !== rawName || rawName.startsWith('.')) {
        sendJson(res, 400, { ok: false, error: '非法的模組檔名' });
        return;
      }
      const tag = String(body.tag || '').trim() as ModDistributionTag;
      if (tag !== 'required' && tag !== 'server-only' && tag !== 'optional') {
        sendJson(res, 400, { ok: false, error: '無效的分發標籤' });
        return;
      }
      const currentSync = profile.modSync || { enabled: false };
      const nextTags: Record<string, ModDistributionTag> = { ...(currentSync.fileTags || {}) };
      if (tag === 'required') {
        delete nextTags[rawName];
      } else {
        nextTags[rawName] = tag;
      }
      const saved = this.manager.upsertProfile({
        ...profile,
        modSync: {
          ...currentSync,
          fileTags: nextTags,
        },
      });
      this.broadcastProfilesChanged();
      sendJson(res, 200, { ok: true, modSync: saved.modSync });
      return;
    }

    if (method === 'POST' && sub === 'mods/sync-config') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const body = await readJsonBody(req);
      const current = profile.modSync || { enabled: false };
      const incomingRelDir =
        body.relativeDir !== undefined ? String(body.relativeDir || '').trim() : current.relativeDir;
      if (this.securityLock && (incomingRelDir || '') !== (current.relativeDir || '')) {
        sendJson(res, 403, { ok: false, error: '此節點已開啟安全鎖定，禁止遠端變更模組目錄路徑' });
        return;
      }
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : current.enabled;
      const shouldRegen = Boolean(body.regenerateToken) || (enabled && !current.syncToken);
      const nextToken = shouldRegen ? generateSyncToken() : current.syncToken;
      const nextExts =
        body.allowedExtensions !== undefined
          ? Array.isArray(body.allowedExtensions)
            ? body.allowedExtensions.map(String)
            : String(body.allowedExtensions || '')
                .split(/[\s,;]+/)
                .filter(Boolean)
          : current.allowedExtensions;
      const saved = this.manager.upsertProfile({
        ...profile,
        modSync: {
          ...current,
          enabled,
          syncToken: nextToken,
          relativeDir: incomingRelDir || undefined,
          allowedExtensions: nextExts && nextExts.length > 0 ? nextExts : undefined,
          enableModrinthLookup:
            body.enableModrinthLookup !== undefined
              ? Boolean(body.enableModrinthLookup)
              : current.enableModrinthLookup !== false,
          publicBaseUrl:
            body.publicBaseUrl !== undefined
              ? String(body.publicBaseUrl || '').trim().replace(/\/+$/, '') || undefined
              : current.publicBaseUrl,
        },
      });
      this.broadcastProfilesChanged();
      sendJson(res, 200, { ok: true, modSync: saved.modSync });
      return;
    }

    if (method === 'GET' && sub === 'mods/manifest') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const manifest = await buildModSyncManifest(profile, {
        rootDir: this.rootDir,
        enableModrinthLookup: profile.modSync?.enableModrinthLookup !== false,
        downloadBasePath: `/sync/v1/${encodeURIComponent(profile.id)}/files`,
      });
      sendJson(res, 200, { ok: true, manifest });
      return;
    }

    if (method === 'GET' && sub.startsWith('mods/file/')) {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const sha256 = sub.slice('mods/file/'.length).trim().toLowerCase();
      const target = await resolveManifestModFileByHash(profile, sha256);
      if (!target) {
        sendJson(res, 404, { ok: false, error: '找不到對應的允許分發模組檔案' });
        return;
      }
      this.streamLocalFile(target, res);
      return;
    }

    if (method === 'DELETE' && sub.startsWith('mods/')) {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      let fileName = '';
      try {
        fileName = decodeURIComponent(sub.slice('mods/'.length));
      } catch {
        sendJson(res, 400, { ok: false, error: '無效的模組檔名編碼' });
        return;
      }
      sendJson(res, 200, {
        ok: deleteMod(profile.launch.workingDir, fileName, {
          adapter: profile.adapter,
          modSync: profile.modSync,
        }),
      });
      return;
    }

    if (method === 'GET' && sub === 'logs') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      sendJson(res, 200, { ok: true, files: listLogFiles(profile.launch.workingDir, this.crashLogsDir) });
      return;
    }

    if (method === 'POST' && sub === 'logs/read') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const body = await readJsonBody(req);
      const allowedDirs = [
        path.join(profile.launch.workingDir, 'logs'),
        path.join(profile.launch.workingDir, 'crash-reports'),
        this.crashLogsDir,
      ].filter(Boolean);
      const result = readLogFile(String(body.filePath || ''), allowedDirs, {
        errorsOnly: Boolean(body.errorsOnly),
        search: body.search ? String(body.search) : undefined,
        maxLines: body.maxLines ? Number(body.maxLines) : undefined,
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'POST' && sub === 'logs/download') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const body = await readJsonBody(req);
      const allowedDirs = [
        path.join(profile.launch.workingDir, 'logs'),
        path.join(profile.launch.workingDir, 'crash-reports'),
        this.crashLogsDir,
      ].filter(Boolean);
      const raw = readRawLogFileBytes(String(body.filePath || ''), allowedDirs);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(raw.buffer.byteLength),
        'X-GSM-Filename': encodeURIComponent(raw.fileName),
        'Cache-Control': 'no-store',
      });
      res.end(raw.buffer);
      return;
    }

    if (method === 'POST' && sub === 'logs/delete') {
      const profile = this.manager.getProfile(profileId);
      if (!profile) {
        sendJson(res, 404, { ok: false, error: '找不到伺服器設定檔' });
        return;
      }
      const body = await readJsonBody(req);
      const allowedDirs = [
        path.join(profile.launch.workingDir, 'logs'),
        path.join(profile.launch.workingDir, 'crash-reports'),
        this.crashLogsDir,
      ].filter(Boolean);
      const result = deleteLogFile(String(body.filePath || ''), allowedDirs);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === 'GET' && sub === 'telemetry') {
      const rangeParam = Number(reqUrl.searchParams.get('rangeHours') || 1);
      const rangeHours: 1 | 24 = rangeParam === 24 ? 24 : 1;
      sendJson(res, 200, {
        ok: true,
        metrics: this.manager.telemetry.getMetricsHistory(profileId, rangeHours),
        playerStats: this.manager.telemetry.getPlayerStats(profileId, 100),
      });
      return;
    }

    if (method === 'POST' && sub === 'steam-update') {
      const result = await this.manager.runSteamUpdate(profileId);
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Unknown endpoint' });
  }
}
