import {
  type CommandChannel,
  type ConsoleSignal,
  type GameAdapter,
  type LaunchSpec,
  type ProbeResult,
  type ServerProfile,
  type ShutdownRequest,
} from '@gsm/core';
import { isLocalHost, probeTcpPort, probeUdpPortLocal, sleepWithSignal } from '../common/networkProbe.js';

interface GenericAdapterOptions {
  stopCommand?: string;
  saveCommand?: string;
  broadcastCommandPrefix?: string;
  readyPattern?: string;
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
      if (!isLocalHost(profile.network.host)) {
        return { reachable: false, error: 'remote_udp_probe_unsupported' };
      }
      return probeUdpPortLocal(profile.network.port);
    }
    return probeTcpPort(profile.network.host || '127.0.0.1', profile.network.port);
  }

  async sendCommand(_profile: ServerProfile, channel: CommandChannel, command: string): Promise<void> {
    const clean = command.replace(/[\r\n]+/g, ' ').trim();
    if (!clean) return;
    if (!channel.writeStdin(clean)) {
      throw new Error('伺服器未由本程式託管，無法送出標準輸入指令');
    }
  }

  async broadcast(profile: ServerProfile, channel: CommandChannel, message: string): Promise<void> {
    const opts = profile.adapterOptions as GenericAdapterOptions;
    const prefix = opts.broadcastCommandPrefix ?? 'say ';
    const cleanMsg = message.replace(/[\r\n]+/g, ' ').trim();
    if (!cleanMsg) return;
    if (!channel.writeStdin(`${prefix}${cleanMsg}`)) {
      throw new Error('伺服器未由本程式託管，無法送出廣播訊息');
    }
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
    if (request.signal?.aborted) return;
    const opts = profile.adapterOptions as GenericAdapterOptions;
    const prefix = opts.broadcastCommandPrefix ?? 'say ';
    if (request.countdownSec > 0) {
      const ok = channel.writeStdin(
        `${prefix}${request.message.replace(/[\r\n]+/g, ' ').trim()} (${request.countdownSec}s)`
      );
      if (!ok) {
        if (request.signal?.aborted) return;
        throw new Error('無法送出關服倒數指令：伺服器未由本程式託管');
      }
      if (!(await sleepWithSignal(request.countdownSec * 1000, request.signal))) return;
    }
    if (request.signal?.aborted) return;
    if (opts.saveCommand) {
      channel.writeStdin(opts.saveCommand);
      if (!(await sleepWithSignal(1500, request.signal))) return;
    }
    if (request.signal?.aborted) return;
    const stopCmd = opts.stopCommand || 'stop';
    if (!channel.writeStdin(stopCmd) && !request.signal?.aborted) {
      throw new Error('無法送出關服指令：伺服器未由本程式託管');
    }
  }
}
