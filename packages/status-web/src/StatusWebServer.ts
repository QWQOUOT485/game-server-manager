import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type Response } from 'express';
import type { ServerManager } from '@gsm/core';

export interface StatusWebOptions {
  host: string;
  port: number;
}

export interface StatusWebRuntimeInfo {
  running: boolean;
  host: string;
  port: number;
  error?: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class StatusWebServer {
  private readonly app: Express;
  private server: http.Server | null = null;
  private readonly sseClients = new Set<Response>();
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
    this.setupRoutes();
  }

  private setupRoutes(): void {
    const distPublic = path.join(__dirname, 'public');
    const srcPublic = path.resolve(__dirname, '../src/public');
    const publicDir = fs.existsSync(distPublic) ? distPublic : srcPublic;

    this.app.use(express.static(publicDir));

    this.app.get('/api/servers', (_req, res) => {
      res.json({
        servers: this.manager.getSnapshots(true),
        updatedAt: new Date().toISOString(),
      });
    });

    this.app.get('/api/events', (req, res) => {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      this.sseClients.add(res);

      // 連線建立立刻推播最新完整清單
      const initialPayload = JSON.stringify({
        type: 'init',
        servers: this.manager.getSnapshots(true),
        updatedAt: new Date().toISOString(),
      });
      res.write(`data: ${initialPayload}\n\n`);

      req.on('close', () => {
        this.sseClients.delete(res);
      });
    });
  }

  async start(): Promise<StatusWebRuntimeInfo> {
    if (this.server) {
      return this.getStatus();
    }

    this.lastError = undefined;
    const pushSnapshot = () => {
      const payload = JSON.stringify({
        type: 'update',
        servers: this.manager.getSnapshots(true),
        updatedAt: new Date().toISOString(),
      });
      for (const client of this.sseClients) {
        try {
          client.write(`data: ${payload}\n\n`);
        } catch {
          this.sseClients.delete(client);
        }
      }
    };

    this.unsubscribers = [
      this.manager.events.on('server:snapshotUpdated', pushSnapshot),
      this.manager.events.on('server:stateChanged', pushSnapshot),
    ];

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          client.write(': ping\n\n');
        } catch {
          this.sseClients.delete(client);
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

    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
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
