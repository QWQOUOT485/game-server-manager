import { exec } from 'node:child_process';
import type {
  CommandChannel,
  ConsoleSignal,
  GameAdapter,
  LaunchSpec,
  PlayerInfo,
  ProbeResult,
  ServerProfile,
  ShutdownRequest,
} from '@gsm/core';

interface PalworldRestOptions {
  host?: string;
  port?: number;
  user?: string;
  passwordSecretRef?: string;
}

interface PalworldAdapterOptions {
  restApi?: PalworldRestOptions;
}

function checkUdpPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const cmd =
      process.platform === 'win32'
        ? `netstat -ano -p UDP | findstr :${port}`
        : `ss -uln | grep :${port}`;

    exec(cmd, { windowsHide: true }, (error, stdout) => {
      if (error || !stdout) {
        resolve(false);
        return;
      }
      const matched = stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .some((line) => {
          const parts = line.split(/\s+/);
          return parts.some((p) => p.endsWith(`:${port}`));
        });
      resolve(matched);
    });
  });
}

export class PalworldAdapter implements GameAdapter {
  readonly kind = 'palworld' as const;

  buildLaunchSpec(profile: ServerProfile): LaunchSpec {
    return {
      command: profile.launch.executable,
      args: profile.launch.args,
      cwd: profile.launch.workingDir,
    };
  }

  parseConsoleLine(_profile: ServerProfile, line: string): ConsoleSignal {
    if (/Fatal error|Unhandled Exception/i.test(line)) {
      return { type: 'fatal', detail: line };
    }
    return { type: 'none' };
  }

  async probeStatus(profile: ServerProfile, channel: CommandChannel): Promise<ProbeResult> {
    const start = Date.now();
    const udpOpen = await checkUdpPortListening(profile.network.port || 8211);
    if (!udpOpen) {
      return { reachable: false };
    }

    const rest = this.getRestConfig(profile, channel);
    if (!rest) {
      return { reachable: true, latencyMs: Date.now() - start };
    }

    try {
      const [info, playersData] = await Promise.all([
        this.palFetch<{ servername?: string; version?: string }>(rest, '/info', 'GET'),
        this.palFetch<{ players?: Array<{ name?: string; level?: number }> }>(rest, '/players', 'GET'),
      ]);

      const players: PlayerInfo[] = Array.isArray(playersData.players)
        ? playersData.players
            .filter((p) => typeof p.name === 'string' && p.name.length > 0)
            .map((p) => ({ name: p.name!, level: p.level }))
        : [];

      return {
        reachable: true,
        motd: info.servername,
        version: info.version,
        players,
        playerCount: players.length,
        latencyMs: Math.max(1, Date.now() - start),
      };
    } catch {
      return { reachable: true, latencyMs: Date.now() - start };
    }
  }

  async sendCommand(profile: ServerProfile, channel: CommandChannel, command: string): Promise<void> {
    const rest = this.requireRestConfig(profile, channel);
    if (command.startsWith('announce ') || command.startsWith('say ')) {
      const msg = command.replace(/^(announce|say)\s+/, '');
      await this.broadcast(profile, channel, msg);
      return;
    }
    if (command === 'save') {
      await this.saveWorld(profile, channel);
      return;
    }
    await this.palFetch(rest, '/announce', 'POST', { message: command });
  }

  async broadcast(profile: ServerProfile, channel: CommandChannel, message: string): Promise<void> {
    const rest = this.requireRestConfig(profile, channel);
    await this.palFetch(rest, '/announce', 'POST', { message });
  }

  async saveWorld(profile: ServerProfile, channel: CommandChannel): Promise<void> {
    const rest = this.requireRestConfig(profile, channel);
    await this.palFetch(rest, '/save', 'POST', {});
  }

  async gracefulShutdown(
    profile: ServerProfile,
    channel: CommandChannel,
    request: ShutdownRequest
  ): Promise<void> {
    const rest = this.requireRestConfig(profile, channel);
    await this.palFetch(rest, '/shutdown', 'POST', {
      waittime: Math.max(1, request.countdownSec),
      message: request.message,
    });
  }

  private getRestConfig(
    profile: ServerProfile,
    channel: CommandChannel
  ): { baseUrl: string; authHeader: string } | null {
    const opts = (profile.adapterOptions as PalworldAdapterOptions).restApi;
    if (!opts) return null;
    const password = opts.passwordSecretRef ? channel.getSecret(opts.passwordSecretRef) : '';
    if (!password) return null;
    const host = opts.host || '127.0.0.1';
    const port = opts.port || 8212;
    const user = opts.user || 'admin';
    const token = Buffer.from(`${user}:${password}`).toString('base64');
    return {
      baseUrl: `http://${host}:${port}/v1/api`,
      authHeader: `Basic ${token}`,
    };
  }

  private requireRestConfig(
    profile: ServerProfile,
    channel: CommandChannel
  ): { baseUrl: string; authHeader: string } {
    const rest = this.getRestConfig(profile, channel);
    if (!rest) {
      throw new Error('尚未設定 Palworld REST API 或 .env 密碼，無法執行管理指令');
    }
    return rest;
  }

  private async palFetch<T = unknown>(
    rest: { baseUrl: string; authHeader: string },
    endpoint: string,
    method: 'GET' | 'POST',
    body?: Record<string, unknown>
  ): Promise<T> {
    const res = await fetch(`${rest.baseUrl}${endpoint}`, {
      method,
      headers: {
        Authorization: rest.authHeader,
        'Content-Type': 'application/json',
      },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new Error(`Palworld REST API 回傳 HTTP ${res.status}`);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }
}
