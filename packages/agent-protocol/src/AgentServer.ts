import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readMinecraftPlayerLists } from '@gsm/adapters';
import {
  deleteMod,
  detectSteamCmd,
  isValidProfileId,
  listLogFiles,
  listMods,
  parseValidPort,
  readLogFile,
  readServerProperties,
  sleep,
  writeServerProperties,
  toggleMod,
  type ServerManager,
  type ServerProfile,
  type StopOptions,
} from '@gsm/core';
import type { AgentHostInfo, AgentRuntimeInfo, NodeRole } from './types.js';

export interface AgentServerOptions {
  host?: string;
  port?: number;
  pairingKey: string;
  role?: NodeRole;
  appVersion?: string;
  rootDir?: string;
  crashLogsDir?: string;
  onClientsChange?: (count: number) => void;
  onProfilesChanged?: () => void;
}

interface AuthFailRecord {
  count: number;
  lockedUntilMs: number;
}

const MAX_AUTH_FAILURES = 5;
const AUTH_LOCK_MS = 60_000;
const MAX_BODY_BYTES = 1024 * 1024;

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

function collectHostInfo(role: NodeRole, appVersion: string, diskPath: string): AgentHostInfo {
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
  private server: http.Server | null = null;
  private readonly host: string;
  private readonly port: number;
  private readonly role: NodeRole;
  private readonly appVersion: string;
  private readonly rootDir: string;
  private readonly crashLogsDir: string;
  private pairingKey: string;

  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly authFailures = new Map<string, AuthFailRecord>();
  private readonly cleanups: Array<() => void> = [];
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly manager: ServerManager,
    private readonly opts: AgentServerOptions
  ) {
    this.host = opts.host || '0.0.0.0';
    this.port = opts.port ?? 3456;
    this.role = opts.role ?? 'agent';
    this.appVersion = opts.appVersion || '0.5.3';
    this.pairingKey = String(opts.pairingKey || '').trim();
    this.rootDir = opts.rootDir || process.cwd();
    this.crashLogsDir = opts.crashLogsDir || '';
  }

  setPairingKey(nextKey: string): void {
    this.pairingKey = String(nextKey || '').trim();
    // Disconnect existing SSE clients so they must re-authenticate with the new key
    for (const client of this.sseClients) {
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
    };
  }

  async start(): Promise<void> {
    if (this.server) return;

    this.bindEvents();
    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: msg });
        } else {
          res.end();
        }
      });
    });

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
        hostInfo: collectHostInfo(this.role, this.appVersion, process.cwd()),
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

    for (const client of this.sseClients) {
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

  private broadcastProfilesChanged(): void {
    this.opts.onProfilesChanged?.();
    this.broadcastEvent('profiles', {
      profiles: this.manager.getProfiles(),
      snapshots: this.manager.getSnapshots(false),
    });
  }

  private removeSseClient(client: http.ServerResponse): void {
    if (this.sseClients.delete(client)) {
      this.opts.onClientsChange?.(this.sseClients.size);
    }
  }

  private broadcastEvent(event: string, data: unknown): void {
    if (this.sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(this.sseClients)) {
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

  private checkAuth(req: http.IncomingMessage, res: http.ServerResponse): boolean {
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

    const authHeader = String(req.headers.authorization || '').trim();
    const token = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';

    if (token && constantTimeEquals(token, this.pairingKey)) {
      this.authFailures.delete(ip);
      return true;
    }

    const prevCount = record && record.lockedUntilMs > 0 && record.lockedUntilMs <= now ? 0 : (record?.count ?? 0);
    const nextCount = prevCount + 1;
    this.authFailures.set(ip, {
      count: nextCount,
      lockedUntilMs: nextCount >= MAX_AUTH_FAILURES ? now + AUTH_LOCK_MS : 0,
    });
    sendJson(res, 401, { ok: false, error: '配對金鑰驗證失敗' });
    return false;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Public discovery ping (never leaks pairing key or sensitive paths)
    if (method === 'GET' && pathname === '/api/v1/agent/ping') {
      const snaps = this.manager.getSnapshots(false);
      sendJson(res, 200, {
        ok: true,
        protocol: 'gsm-agent-v1',
        hostname: os.hostname(),
        role: this.role,
        appVersion: this.appVersion,
        pairingRequired: Boolean(this.pairingKey),
        serverCount: snaps.length,
        onlineServerCount: snaps.filter((s) => s.state === 'online').length,
      });
      return;
    }

    // All other routes require Bearer pairing key
    if (!this.checkAuth(req, res)) {
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/agent/info') {
      sendJson(res, 200, {
        ok: true,
        hostInfo: collectHostInfo(this.role, this.appVersion, process.cwd()),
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

    if (method === 'GET' && pathname === '/api/v1/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      this.sseClients.add(res);
      this.opts.onClientsChange?.(this.sseClients.size);

      // Push initial snapshot & host info immediately
      const initPayload = {
        hostInfo: collectHostInfo(this.role, this.appVersion, process.cwd()),
        profiles: this.manager.getProfiles(),
        snapshots: this.manager.getSnapshots(false),
      };
      res.write(`event: init\ndata: ${JSON.stringify(initPayload)}\n\n`);

      res.on('error', () => this.removeSseClient(res));
      req.on('close', () => this.removeSseClient(res));
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/profiles') {
      const body = await readJsonBody(req);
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
    if (!isValidProfileId(profileId)) {
      sendJson(res, 400, { ok: false, error: '無效的伺服器設定檔 ID' });
      return;
    }
    const sub = match[2] || '';

    if (method === 'DELETE' && !sub) {
      const deleteFiles =
        reqUrl.searchParams.get('deleteFiles') === '1' ||
        reqUrl.searchParams.get('deleteFiles') === 'true';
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
      sendJson(res, 200, { ok: true, entries: this.manager.getConsoleHistory(profileId) });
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
      const fileName = decodeURIComponent(sub.slice('backups/'.length));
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
      sendJson(res, 200, { ok: true, ...listMods(profile.launch.workingDir) });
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
        Boolean(body.enable)
      );
      sendJson(res, 200, { ok: true, ...result });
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
      sendJson(res, 200, { ok: deleteMod(profile.launch.workingDir, fileName) });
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
