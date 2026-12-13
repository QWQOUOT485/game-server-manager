import { exec } from 'node:child_process';
import net from 'node:net';
import type {
  CommandChannel,
  ConsoleSignal,
  GameAdapter,
  LaunchSpec,
  ProbeResult,
  ServerProfile,
  ShutdownRequest,
} from '@gsm/core';

interface GenericAdapterOptions {
  stopCommand?: string;
  saveCommand?: string;
  broadcastCommandPrefix?: string;
  readyPattern?: string;
}

function probeTcpPort(host: string, port: number, timeoutMs = 2500): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable ? { reachable: true, latencyMs: Math.max(1, Date.now() - start) } : { reachable: false });
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

function probeUdpPortLocal(port: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const cmd =
      process.platform === 'win32'
        ? `netstat -ano -p UDP | findstr :${port}`
        : `ss -uln | grep :${port}`;

    exec(cmd, { windowsHide: true }, (error, stdout) => {
      if (error || !stdout) {
        resolve({ reachable: false });
        return;
      }
      const matched = stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .some((line) => line.split(/\s+/).some((p) => p.endsWith(`:${port}`)));
      resolve({ reachable: matched });
    });
  });
}

export class GenericAdapter implements GameAdapter {
  readonly kind = 'generic' as const;

  buildLaunchSpec(profile: ServerProfile): LaunchSpec {
    return {
      command: profile.launch.executable,
      args: profile.launch.args,
      cwd: profile.launch.workingDir,
    };
  }

  parseConsoleLine(profile: ServerProfile, line: string): ConsoleSignal {
    const opts = profile.adapterOptions as GenericAdapterOptions;
    if (opts.readyPattern) {
      try {
        if (new RegExp(opts.readyPattern, 'i').test(line)) {
          return { type: 'ready' };
        }
      } catch {
        // ignore invalid user regex
      }
    }
    return { type: 'none' };
  }

  async probeStatus(profile: ServerProfile): Promise<ProbeResult> {
    if (profile.network.protocol === 'udp') {
      return probeUdpPortLocal(profile.network.port);
    }
    return probeTcpPort(profile.network.host || '127.0.0.1', profile.network.port);
  }

  async sendCommand(_profile: ServerProfile, channel: CommandChannel, command: string): Promise<void> {
    if (!channel.writeStdin(command)) {
      throw new Error('伺服器未由本程式託管，無法送出標準輸入指令');
    }
  }

  async broadcast(profile: ServerProfile, channel: CommandChannel, message: string): Promise<void> {
    const opts = profile.adapterOptions as GenericAdapterOptions;
    const prefix = opts.broadcastCommandPrefix ?? 'say ';
    channel.writeStdin(`${prefix}${message}`);
  }

  async saveWorld(profile: ServerProfile, channel: CommandChannel): Promise<void> {
    const opts = profile.adapterOptions as GenericAdapterOptions;
    const cmd = opts.saveCommand || 'save';
    if (!channel.writeStdin(cmd)) {
      throw new Error('無法送出存檔指令：伺服器未由本程式託管');
    }
  }

  async gracefulShutdown(
    profile: ServerProfile,
    channel: CommandChannel,
    request: ShutdownRequest
  ): Promise<void> {
    const opts = profile.adapterOptions as GenericAdapterOptions;
    if (request.countdownSec > 0) {
      await this.broadcast(profile, channel, `${request.message} (${request.countdownSec}s)`);
      await new Promise((r) => setTimeout(r, request.countdownSec * 1000));
    }
    if (opts.saveCommand) {
      channel.writeStdin(opts.saveCommand);
      await new Promise((r) => setTimeout(r, 1500));
    }
    const stopCmd = opts.stopCommand || 'stop';
    if (!channel.writeStdin(stopCmd)) {
      throw new Error('無法送出關服指令：伺服器未由本程式託管');
    }
  }
}
