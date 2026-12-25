import {
  type AdapterKind,
  type CommandChannel,
  type ConsoleSignal,
  type GameAdapter,
  type LaunchSpec,
  type ProbeResult,
  type ServerProfile,
  type ShutdownRequest,
} from '@gsm/core';
import { isLocalHost, probeTcpPort, probeUdpPortLocal, sleepWithSignal } from '../common/networkProbe.js';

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

  async broadcast(_profile: ServerProfile, channel: CommandChannel, message: string): Promise<void> {
    const prefix = this.spec.broadcastPrefix ?? 'say ';
    let cleanMsg = message.replace(/[\r\n]+/g, ' ').trim();
    if (!cleanMsg) return;
    if (prefix === '' && cleanMsg.startsWith('/')) {
      cleanMsg = `[公告] ${cleanMsg}`;
    }
    if (!channel.writeStdin(`${prefix}${cleanMsg}`)) {
      throw new Error('伺服器未由本程式託管，無法送出廣播訊息');
    }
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
    if (request.signal?.aborted) return;
    if (request.countdownSec > 0) {
      try {
        await this.broadcast(
          profile,
          channel,
          `${request.message.replace(/[\r\n]+/g, ' ').trim()} (${request.countdownSec}s)`
        );
      } catch (err) {
        if (request.signal?.aborted) return;
        throw err;
      }
      if (!(await sleepWithSignal(request.countdownSec * 1000, request.signal))) return;
    }
    if (request.signal?.aborted) return;
    channel.writeStdin(this.spec.saveCommand);
    if (!(await sleepWithSignal(1500, request.signal))) return;
    if (request.signal?.aborted) return;
    if (!channel.writeStdin(this.spec.stopCommand) && !request.signal?.aborted) {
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
  private readonly pendingSteamIds = new Map<string, string[]>();
  private readonly peerToCharacter = new Map<string, Map<string, string>>();

  constructor() {
    super({
      kind: 'valheim',
      defaultProtocol: 'udp',
      readyPatterns: [/Game server connected/i, /DungeonDB Start/i],
      joinPatterns: [/Got character ZDOID from (.+?) :/i],
      leavePatterns: [/Disconnected (.+?) :/i],
      saveCommand: 'save',
      stopCommand: 'exit',
      broadcastPrefix: 'say ',
    });
  }

  override parseConsoleLine(profile: ServerProfile, line: string): ConsoleSignal {
    const connMatch = /Got connection SteamID (\d+)/i.exec(line);
    if (connMatch?.[1]) {
      const queue = this.pendingSteamIds.get(profile.id) ?? [];
      queue.push(connMatch[1]);
      if (queue.length > 50) queue.shift();
      this.pendingSteamIds.set(profile.id, queue);
      return { type: 'none' };
    }

    const closeMatch = /Closing socket (\d+)/i.exec(line);
    if (closeMatch?.[1]) {
      const steamId = closeMatch[1];
      const peerMap = this.peerToCharacter.get(profile.id);
      const charName = peerMap?.get(steamId);
      if (peerMap) {
        peerMap.delete(steamId);
      }
      const q = this.pendingSteamIds.get(profile.id);
      if (q) {
        const idx = q.indexOf(steamId);
        if (idx >= 0) q.splice(idx, 1);
      }
      return charName ? { type: 'player_leave', playerName: charName } : { type: 'none' };
    }

    if (/Got character ZDOID from .+? :\s*0:0\b/i.test(line)) {
      return { type: 'none' };
    }

    const sig = super.parseConsoleLine(profile, line);
    if (sig.type === 'ready') {
      this.pendingSteamIds.delete(profile.id);
      this.peerToCharacter.delete(profile.id);
    } else if (sig.type === 'player_join') {
      let peerMap = this.peerToCharacter.get(profile.id);
      const alreadyMapped =
        peerMap !== undefined && Array.from(peerMap.values()).includes(sig.playerName);
      if (!alreadyMapped) {
        const queue = this.pendingSteamIds.get(profile.id);
        const steamId = queue?.shift();
        if (steamId) {
          if (!peerMap) {
            peerMap = new Map();
            this.peerToCharacter.set(profile.id, peerMap);
          }
          peerMap.set(steamId, sig.playerName);
        }
      }
    }
    return sig;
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
