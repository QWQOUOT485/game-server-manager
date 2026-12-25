import {
  formatHostForUrl,
  normalizeHostInput,
  sleep,
  type CommandChannel,
  type ConsoleSignal,
  type GameAdapter,
  type LaunchSpec,
  type PlayerInfo,
  type ProbeResult,
  type ServerProfile,
  type ShutdownRequest,
} from '@gsm/core';
import { isLocalHost, probeUdpPortLocal } from '../common/networkProbe.js';

interface PalworldRestOptions {
  host?: string;
  port?: number;
  user?: string;
  passwordSecretRef?: string;
}

interface PalworldAdapterOptions {
  restApi?: PalworldRestOptions;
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
    const rest = this.getRestConfig(profile, channel);
    const local = isLocalHost(profile.network.host);

    let udpReachable = false;
    if (local) {
      const udpProbe = await probeUdpPortLocal(profile.network.port || 8211);
      udpReachable = udpProbe.reachable;
      if (!udpReachable && !rest) {
        return { reachable: false };
      }
      if (!rest) {
        return { reachable: true, latencyMs: Math.max(1, Date.now() - start), playerCountKnown: false };
      }
    } else if (!rest) {
      return { reachable: false, error: 'remote_udp_requires_rest_api' };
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
    } catch (err) {
      if (local && udpReachable) {
        return { reachable: true, latencyMs: Math.max(1, Date.now() - start), playerCountKnown: false };
      }
      return { reachable: false, error: err instanceof Error ? err.message : 'rest_error' };
    }
  }

  async sendCommand(profile: ServerProfile, channel: CommandChannel, command: string): Promise<void> {
    const rest = this.requireRestConfig(profile, channel);
    const clean = command.replace(/[\r\n]+/g, ' ').trim();
    if (clean.startsWith('announce ') || clean.startsWith('say ')) {
      const msg = clean.replace(/^(announce|say)\s+/, '');
      await this.broadcast(profile, channel, msg);
      return;
    }
    if (clean === 'save') {
      await this.saveWorld(profile, channel);
      return;
    }
    if (clean.startsWith('kick ')) {
      const parts = clean.slice(5).trim().split(/\s+/);
      const userid = parts.shift() || '';
      await this.palFetch(rest, '/kick', 'POST', { userid, message: parts.join(' ') || 'Kicked by admin' });
      return;
    }
    if (clean.startsWith('ban ')) {
      const parts = clean.slice(4).trim().split(/\s+/);
      const userid = parts.shift() || '';
      await this.palFetch(rest, '/ban', 'POST', { userid, message: parts.join(' ') || 'Banned by admin' });
      return;
    }
    if (clean.startsWith('unban ') || clean.startsWith('pardon ')) {
      const userid = clean.replace(/^(unban|pardon)\s+/, '').trim();
      await this.palFetch(rest, '/unban', 'POST', { userid });
      return;
    }
    throw new Error(`Palworld REST API 不支援此指令：${clean}（支援：announce/say、save、kick、ban、unban）`);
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
    const waitSec = Math.max(1, request.countdownSec);
    await this.palFetch(rest, '/shutdown', 'POST', {
      waittime: waitSec,
      message: request.message,
    });
    if (request.countdownSec > 0) {
      await sleep(waitSec * 1000);
    }
  }

  private getRestConfig(
    profile: ServerProfile,
    channel: CommandChannel
  ): { baseUrl: string; authHeader: string } | null {
    const opts = (profile.adapterOptions as PalworldAdapterOptions).restApi;
    if (!opts) return null;
    const password = opts.passwordSecretRef ? channel.getSecret(opts.passwordSecretRef) : '';
    if (!password) return null;
    const rawHost = opts.host || profile.network.host || '127.0.0.1';
    let host = normalizeHostInput(rawHost, true) || '127.0.0.1';
    if (host.startsWith('[') && host.includes(']')) {
      host = host.slice(1, host.indexOf(']')).trim() || '127.0.0.1';
    } else if (host.includes(':') && host.indexOf(':') === host.lastIndexOf(':')) {
      const colonIdx = host.indexOf(':');
      if (/^\d{1,5}$/.test(host.slice(colonIdx + 1))) {
        host = host.slice(0, colonIdx).trim() || '127.0.0.1';
      }
    }
    const port = opts.port || 8212;
    const user = opts.user || 'admin';
    const token = Buffer.from(`${user}:${password}`).toString('base64');
    return {
      baseUrl: `http://${formatHostForUrl(host)}:${port}/v1/api`,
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
    const text = (await res.text()).trim();
    if (!text) return {} as T;
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json') || text.startsWith('{') || text.startsWith('[')) {
      try {
        return JSON.parse(text) as T;
      } catch {
        // Official Palworld REST API may return plain-text "OK" on POST actions
        return { raw: text } as T;
      }
    }
    return { raw: text } as T;
  }
}
