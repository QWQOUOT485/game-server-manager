import {
  sleep,
  type AdapterKind,
  type CommandChannel,
  type ConsoleSignal,
  type GameAdapter,
  type LaunchSpec,
  type ProbeResult,
  type ServerProfile,
  type ShutdownRequest,
} from '@gsm/core';
import { probeTcpPort, probeUdpPortLocal } from '../common/networkProbe.js';

interface SteamAdapterSpec {
  kind: AdapterKind;
  defaultProtocol: 'tcp' | 'udp';
  readyPatterns: RegExp[];
  joinPatterns: RegExp[];
  leavePatterns: RegExp[];
  saveCommand: string;
  stopCommand: string;
  broadcastPrefix?: string;
}

export class ConfigurableSteamAdapter implements GameAdapter {
  readonly kind: AdapterKind;

  constructor(private readonly spec: SteamAdapterSpec) {
    this.kind = spec.kind;
  }

  buildLaunchSpec(profile: ServerProfile): LaunchSpec {
    return {
      command: profile.launch.executable,
      args: profile.launch.args,
      cwd: profile.launch.workingDir,
    };
  }

  parseConsoleLine(_profile: ServerProfile, line: string): ConsoleSignal {
    for (const re of this.spec.readyPatterns) {
      if (re.test(line)) {
        return { type: 'ready' };
      }
    }
    for (const re of this.spec.joinPatterns) {
      const m = re.exec(line);
      const name = m?.[1]?.trim();
      if (name) return { type: 'player_join', playerName: name };
    }
    for (const re of this.spec.leavePatterns) {
      const m = re.exec(line);
      const name = m?.[1]?.trim();
      if (name) return { type: 'player_leave', playerName: name };
    }
    return { type: 'none' };
  }

  async probeStatus(profile: ServerProfile): Promise<ProbeResult> {
    const protocol = profile.network.protocol || this.spec.defaultProtocol;
    if (protocol === 'udp') {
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

  async broadcast(_profile: ServerProfile, channel: CommandChannel, message: string): Promise<void> {
    const prefix = this.spec.broadcastPrefix ?? 'say ';
    const cleanMsg = message.replace(/[\r\n]+/g, ' ').trim();
    channel.writeStdin(`${prefix}${cleanMsg}`);
  }

  async saveWorld(_profile: ServerProfile, channel: CommandChannel): Promise<void> {
    if (!channel.writeStdin(this.spec.saveCommand)) {
      throw new Error('無法送出存檔指令：伺服器未由本程式託管');
    }
  }

  async gracefulShutdown(
    profile: ServerProfile,
    channel: CommandChannel,
    request: ShutdownRequest
  ): Promise<void> {
    if (request.countdownSec > 0) {
      const ok = channel.writeStdin(
        `${this.spec.broadcastPrefix ?? 'say '}${request.message.replace(/[\r\n]+/g, ' ').trim()} (${request.countdownSec}s)`
      );
      if (!ok) {
        throw new Error('無法送出關服倒數指令：伺服器未由本程式託管');
      }
      await sleep(request.countdownSec * 1000);
    }
    channel.writeStdin(this.spec.saveCommand);
    await sleep(1500);
    if (!channel.writeStdin(this.spec.stopCommand)) {
      throw new Error('無法送出關服指令：伺服器未由本程式託管');
    }
  }
}

export class TerrariaAdapter extends ConfigurableSteamAdapter {
  constructor() {
    super({
      kind: 'terraria',
      defaultProtocol: 'tcp',
      readyPatterns: [/Listening on port \d+/i, /Type 'help' for a list of commands/i],
      joinPatterns: [/^(.+?) has joined\.$/i],
      leavePatterns: [/^(.+?) has left\.$/i],
      saveCommand: 'save',
      stopCommand: 'exit',
      broadcastPrefix: 'say ',
    });
  }
}

export class ValheimAdapter extends ConfigurableSteamAdapter {
  constructor() {
    super({
      kind: 'valheim',
      defaultProtocol: 'udp',
      readyPatterns: [/Game server connected/i, /DungeonDB Start/i],
      joinPatterns: [/Got character ZDOID from (.+?) :/i],
      leavePatterns: [/Closing socket (\d+)/i, /Disconnected (.+?) :/i],
      saveCommand: 'save',
      stopCommand: 'exit',
      broadcastPrefix: 'say ',
    });
  }
}

export class SatisfactoryAdapter extends ConfigurableSteamAdapter {
  constructor() {
    super({
      kind: 'satisfactory',
      defaultProtocol: 'udp',
      readyPatterns: [/Server initialized/i, /Game world loaded/i, /Listening on port \d+/i],
      joinPatterns: [/Join succeeded: (.+)$/i],
      leavePatterns: [/UNetConnection::Close:.*Name:\s*(.+?)(?:,|$)/i],
      saveCommand: 'server.SaveGame autosave',
      stopCommand: 'quit',
      broadcastPrefix: 'say ',
    });
  }
}

export class SevenDaysAdapter extends ConfigurableSteamAdapter {
  constructor() {
    super({
      kind: '7dtd',
      defaultProtocol: 'udp',
      readyPatterns: [/GameServer\.Init successful/i, /StartGame done/i],
      joinPatterns: [/Player connected, entityid=\d+, name=([^,]+)/i],
      leavePatterns: [/Player disconnected: .*?name=([^,]+)/i],
      saveCommand: 'saveworld',
      stopCommand: 'shutdown',
      broadcastPrefix: 'say ',
    });
  }
}

export class FactorioAdapter extends ConfigurableSteamAdapter {
  constructor() {
    super({
      kind: 'factorio',
      defaultProtocol: 'udp',
      readyPatterns: [/Hosting game at/i, /Changing state from\(CreatingGame\) to\(InGame\)/i],
      joinPatterns: [/\[JOIN\]\s+(.+?) joined the game/i],
      leavePatterns: [/\[LEAVE\]\s+(.+?) left the game/i],
      saveCommand: '/server-save',
      stopCommand: '/quit',
      broadcastPrefix: '',
    });
  }
}
