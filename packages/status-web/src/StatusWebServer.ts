import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import type { ServerManager } from '@gsm/core';

export interface StatusWebOptions {
  host: string;
  port: number;
  adminPassword?: string;
}

export interface StatusWebRuntimeInfo {
  running: boolean;
  host: string;
  port: number;
  error?: string;
}

interface AdminSession {
  token: string;
  expiresAt: number;
}

interface LoginAttemptInfo {
  failures: number;
  lockedUntil: number;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_COOKIE_NAME = 'gsm_admin_sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function parseCookieValue(rawCookie: string | undefined, name: string): string | null {
  if (!rawCookie) return null;
  for (const part of rawCookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf-8').digest();
}

function downsampleHistory(
  points: Array<{ ts: number; playerCount: number; latencyMs?: number }>,
  maxPoints = 36
): Array<{ ts: number; playerCount: number; latencyMs?: number }> {
  if (points.length <= maxPoints) {
    return points.map((p) => ({
      ts: p.ts,
      playerCount: p.playerCount,
      latencyMs: p.latencyMs,
    }));
  }
  const step = points.length / maxPoints;
  const sampled: Array<{ ts: number; playerCount: number; latencyMs?: number }> = [];
  for (let i = 0; i < maxPoints; i += 1) {
    const p = points[Math.min(points.length - 1, Math.floor(i * step))]!;
    sampled.push({
      ts: p.ts,
      playerCount: p.playerCount,
      latencyMs: p.latencyMs,
    });
  }
  return sampled;
}

export class StatusWebServer {
  private readonly app: Express;
  private server: http.Server | null = null;
  private readonly sseClients = new Set<Response>();
  private readonly adminSseClients = new Set<Response>();
  private readonly sessions = new Map<string, AdminSession>();
  private readonly loginAttempts = new Map<string, LoginAttemptInfo>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private unsubscribers: Array<() => void> = [];
  private actualPort: number;
  private lastError?: string;

  constructor(
    private readonly manager: ServerManager,
    private readonly options: StatusWebOptions
  ) {
    this.actualPort = options.port;
    this.app = express();
    this.app.use(express.json({ limit: '64kb' }));
    this.setupRoutes();
  }

  private getAdminPassword(): string {
    return String(this.options.adminPassword || '').trim();
  }

  private isAdminEnabled(): boolean {
    return this.getAdminPassword().length > 0;
  }

  private hasValidSession(req: Request): boolean {
    if (!this.isAdminEnabled()) return false;
    const token = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
    if (!token) return false;
    const session = this.sessions.get(token);
    if (!session) return false;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  private buildPublicServers() {
    return this.manager.getSnapshots(true).map((snap) => {
      const profile = this.manager.getProfile(snap.profileId);
      const history24h = downsampleHistory(
        this.manager.telemetry.getMetricsHistory(snap.profileId, 24),
        36
      );
      return {
        ...snap,
        ...(profile?.publicInfo?.connectAddress ? { connectAddress: profile.publicInfo.connectAddress } : {}),
        ...(profile?.publicInfo?.modpackUrl ? { modpackUrl: profile.publicInfo.modpackUrl } : {}),
        ...(profile?.publicInfo?.modpackLabel ? { modpackLabel: profile.publicInfo.modpackLabel } : {}),
        history24h,
      };
    });
  }

  private buildAdminServers() {
    return this.manager.getSnapshots(false).map((snap) => {
      const profile = this.manager.getProfile(snap.profileId);
      return {
        snapshot: snap,
        quickCommands: profile?.quickCommands ?? [],
      };
    });
  }

  private setupRoutes(): void {
    const distPublic = path.join(__dirname, 'public');
    const srcPublic = path.resolve(__dirname, '../src/public');
    const publicDir = fs.existsSync(distPublic) ? distPublic : srcPublic;

    this.app.use(express.static(publicDir));

    this.app.get('/api/public-meta', (_req, res) => {
      res.json({ adminEnabled: this.isAdminEnabled() });
    });

    this.app.get('/api/servers', (_req, res) => {
      res.json({
        servers: this.buildPublicServers(),
        updatedAt: new Date().toISOString(),
      });
    });

    this.app.get('/api/events', (req, res) => {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      this.sseClients.add(res);
      const initialPayload = JSON.stringify({
        type: 'init',
        servers: this.buildPublicServers(),
        updatedAt: new Date().toISOString(),
      });
      res.write(`data: ${initialPayload}\n\n`);

      req.on('close', () => {
        this.sseClients.delete(res);
      });
    });

    // ---- Optional Remote Admin Endpoints ----
    this.app.post('/api/admin/login', (req, res) => {
      const configuredPw = this.getAdminPassword();
      if (!configuredPw) {
        res.status(404).json({ error: '尚未啟用網頁管理員功能' });
        return;
      }

      const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
      const now = Date.now();
      const attempt = this.loginAttempts.get(clientIp);
      if (attempt && attempt.lockedUntil > now) {
        res.status(429).json({ error: '登入嘗試次數過多，請稍後 60 秒再試' });
        return;
      }

      const provided = String((req.body as Record<string, unknown> | undefined)?.password ?? '');
      const valid = crypto.timingSafeEqual(sha256Digest(provided), sha256Digest(configuredPw));
      if (!valid) {
        const nextFailures = (attempt?.failures ?? 0) + 1;
        this.loginAttempts.set(clientIp, {
          failures: nextFailures,
          lockedUntil: nextFailures >= 5 ? now + 60_000 : 0,
        });
        res.status(401).json({ error: '管理員密碼不正確' });
        return;
      }

      this.loginAttempts.delete(clientIp);
      const token = crypto.randomBytes(32).toString('hex');
      this.sessions.set(token, { token, expiresAt: now + SESSION_TTL_MS });
      res.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
      );
      res.json({ ok: true });
    });

    this.app.post('/api/admin/logout', (req, res) => {
      const token = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
      if (token) this.sessions.delete(token);
      res.setHeader('Set-Cookie', `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      res.json({ ok: true });
    });

    this.app.get('/api/admin/me', (req, res) => {
      if (!this.isAdminEnabled()) {
        res.status(404).json({ error: '尚未啟用網頁管理員功能' });
        return;
      }
      res.json({ authenticated: this.hasValidSession(req) });
    });

    this.app.use('/api/admin', (req, res, next) => {
      if (!this.isAdminEnabled()) {
        res.status(404).json({ error: '尚未啟用網頁管理員功能' });
        return;
      }
      if (!this.hasValidSession(req)) {
        res.status(401).json({ error: '未登入或連線階段已過期' });
        return;
      }
      next();
    });

    this.app.get('/api/admin/servers', (_req, res) => {
      res.json({ servers: this.buildAdminServers() });
    });

    this.app.get('/api/admin/servers/:id/console', (req, res) => {
      const id = String(req.params.id || '');
      res.json({ logs: this.manager.getConsoleHistory(id) });
    });

    this.app.get('/api/admin/events', (req, res) => {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      this.adminSseClients.add(res);
      res.write(`data: ${JSON.stringify({ type: 'admin:init', servers: this.buildAdminServers() })}\n\n`);

      req.on('close', () => {
        this.adminSseClients.delete(res);
      });
    });

    this.app.post('/api/admin/servers/:id/start', async (req, res) => {
      try {
        const snap = await this.manager.startServer(String(req.params.id || ''));
        res.json({ ok: true, snapshot: snap });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    this.app.post('/api/admin/servers/:id/stop', (req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const countdownSec = Math.max(0, Math.min(300, Number(body.countdownSec ?? 30)));
      const message = body.message ? String(body.message) : undefined;
      void this.manager.stopServer(String(req.params.id || ''), { countdownSec, message });
      res.json({ ok: true });
    });

    this.app.post('/api/admin/servers/:id/restart', (req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const countdownSec = Math.max(0, Math.min(300, Number(body.countdownSec ?? 30)));
      const message = body.message ? String(body.message) : undefined;
      void this.manager.restartServer(String(req.params.id || ''), { countdownSec, message });
      res.json({ ok: true });
    });

    this.app.post('/api/admin/servers/:id/save', async (req, res) => {
      try {
        await this.manager.saveWorld(String(req.params.id || ''));
        res.json({ ok: true });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    this.app.post('/api/admin/servers/:id/backup', async (req, res) => {
      try {
        const record = await this.manager.createBackup(String(req.params.id || ''), 'manual');
        res.json({ ok: true, backup: record });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    this.app.post('/api/admin/servers/:id/command', async (req, res) => {
      try {
        const command = String((req.body as Record<string, unknown> | undefined)?.command || '').trim();
        if (!command) {
          res.status(400).json({ error: '指令不可為空' });
          return;
        }
        await this.manager.sendCommand(String(req.params.id || ''), command);
        res.json({ ok: true });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  async start(): Promise<StatusWebRuntimeInfo> {
    if (this.server) {
      return this.getStatus();
    }

    this.lastError = undefined;
    const pushSnapshot = () => {
      const publicPayload = JSON.stringify({
        type: 'update',
        servers: this.buildPublicServers(),
        updatedAt: new Date().toISOString(),
      });
      for (const client of this.sseClients) {
        try {
          client.write(`data: ${publicPayload}\n\n`);
        } catch {
          this.sseClients.delete(client);
        }
      }

      if (this.adminSseClients.size > 0) {
        const adminPayload = JSON.stringify({
          type: 'admin:update',
          servers: this.buildAdminServers(),
        });
        for (const client of this.adminSseClients) {
          try {
            client.write(`data: ${adminPayload}\n\n`);
          } catch {
            this.adminSseClients.delete(client);
          }
        }
      }
    };

    const pushConsole = (evt: unknown) => {
      if (this.adminSseClients.size === 0) return;
      const payload = JSON.stringify({ type: 'admin:console', event: evt });
      for (const client of this.adminSseClients) {
        try {
          client.write(`data: ${payload}\n\n`);
        } catch {
          this.adminSseClients.delete(client);
        }
      }
    };

    this.unsubscribers = [
      this.manager.events.on('server:snapshotUpdated', pushSnapshot),
      this.manager.events.on('server:stateChanged', pushSnapshot),
      this.manager.events.on('server:consoleLog', pushConsole),
    ];

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          client.write(': ping\n\n');
        } catch {
          this.sseClients.delete(client);
        }
      }
      for (const client of this.adminSseClients) {
        try {
          client.write(': ping\n\n');
        } catch {
          this.adminSseClients.delete(client);
        }
      }
    }, 25_000);

    try {
      await new Promise<void>((resolve, reject) => {
        const srv = this.app.listen(this.options.port, this.options.host, () => {
          const addr = srv.address();
          if (addr && typeof addr === 'object') {
            this.actualPort = addr.port;
          }
          resolve();
        });
        srv.once('error', (err: NodeJS.ErrnoException) => {
          reject(err);
        });
        this.server = srv;
      });
      console.log(`[StatusWeb] 唯讀狀態查詢頁已啟動: http://${this.options.host}:${this.actualPort}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg =
        code === 'EADDRINUSE'
          ? `連接埠 ${this.options.port} 已被其他程式佔用，請更換 STATUS_WEB_PORT`
          : err instanceof Error
            ? err.message
            : String(err);
      this.lastError = msg;
      this.cleanupListeners();
      this.server = null;
      console.error(`[StatusWeb] 啟動失敗: ${msg}`);
    }

    return this.getStatus();
  }

  async stop(): Promise<void> {
    this.cleanupListeners();

    for (const client of [...this.sseClients, ...this.adminSseClients]) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    this.adminSseClients.clear();
    this.sessions.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        srv.close(() => {
          clearTimeout(timer);
          resolve();
        });
        srv.closeIdleConnections?.();
        srv.closeAllConnections?.();
      });
    }
  }

  getPort(): number {
    return this.actualPort;
  }

  getStatus(): StatusWebRuntimeInfo {
    return {
      running: this.server !== null,
      host: this.options.host,
      port: this.actualPort,
      error: this.lastError,
    };
  }

  private cleanupListeners(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
