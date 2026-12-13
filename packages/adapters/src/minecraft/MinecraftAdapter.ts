import type {
  CommandChannel,
  ConsoleSignal,
  GameAdapter,
  LaunchSpec,
  ProbeResult,
  ServerProfile,
  ShutdownRequest,
} from '@gsm/core';
import { pingMinecraftServer } from './mcPing.js';
import { sendRconCommand } from './rconClient.js';

interface MinecraftRconOptions {
  enabled?: boolean;
  port?: number;
  passwordSecretRef?: string;
}

interface MinecraftAdapterOptions {
  readyPattern?: string;
  rcon?: MinecraftRconOptions;
}

const DEFAULT_READY_REGEX = /Done \([^)]+\)! For help, type "help"/i;
const JOIN_REGEX = /:\s+([A-Za-z0-9_]{2,20})\s+joined the game\b/;
const LEAVE_REGEX = /:\s+([A-Za-z0-9_]{2,20})\s+left the game\b/;
const SAVED_REGEX = /\bSaved the (game|world)\b/i;

export class MinecraftAdapter implements GameAdapter {
  readonly kind = 'minecraft' as const;

  buildLaunchSpec(profile: ServerProfile): LaunchSpec {
    const baseArgs =
      profile.launch.args.length > 0 ? [...profile.launch.args] : ['-jar', 'server.jar', 'nogui'];
    const jarIdx = baseArgs.indexOf('-jar');
    if (jarIdx !== -1) {
      const utf8Flags = [
        '-Dfile.encoding=UTF-8',
        '-Dstdout.encoding=UTF-8',
        '-Dstderr.encoding=UTF-8',
      ].filter((flag) => !baseArgs.some((a) => a.startsWith(flag.split('=')[0]!)));
      if (utf8Flags.length > 0) {
        baseArgs.splice(jarIdx, 0, ...utf8Flags);
      }
    }
    return {
      command: profile.launch.executable || 'java',
      args: baseArgs,
      cwd: profile.launch.workingDir,
    };
  }

  parseConsoleLine(profile: ServerProfile, line: string): ConsoleSignal {
    const opts = profile.adapterOptions as MinecraftAdapterOptions;
    const readyRegex = opts.readyPattern ? safeRegex(opts.readyPattern, DEFAULT_READY_REGEX) : DEFAULT_READY_REGEX;

    if (readyRegex.test(line)) {
      return { type: 'ready' };
    }
    if (SAVED_REGEX.test(line)) {
      return { type: 'saved' };
    }

    const joinMatch = line.match(JOIN_REGEX);
    if (joinMatch?.[1]) {
      return { type: 'player_join', playerName: joinMatch[1] };
    }

    const leaveMatch = line.match(LEAVE_REGEX);
    if (leaveMatch?.[1]) {
      return { type: 'player_leave', playerName: leaveMatch[1] };
    }

    if (/\b(Encountered an unexpected exception|OutOfMemoryError|Crash report saved to)\b/i.test(line)) {
      return { type: 'fatal', detail: line };
    }

    return { type: 'none' };
  }

  async probeStatus(profile: ServerProfile): Promise<ProbeResult> {
    return pingMinecraftServer(profile.network.host || '127.0.0.1', profile.network.port || 25565, 3000);
  }

  async sendCommand(profile: ServerProfile, channel: CommandChannel, command: string): Promise<void> {
    const cleanCmd = command.replace(/^\/+/, '').trim();
    if (!cleanCmd) return;

    if (channel.writeStdin(cleanCmd)) {
      return;
    }

    const opts = profile.adapterOptions as MinecraftAdapterOptions;
    if (opts.rcon?.enabled) {
      const password = opts.rcon.passwordSecretRef ? channel.getSecret(opts.rcon.passwordSecretRef) : '';
      if (!password) {
        throw new Error(`已啟用 RCON 但未在 .env 找到密碼 (${opts.rcon.passwordSecretRef || '未設定'})`);
      }
      await sendRconCommand(
        profile.network.host || '127.0.0.1',
        opts.rcon.port || 25575,
        password,
        cleanCmd
      );
      return;
    }

    throw new Error('伺服器未由本程式託管啟動，且未啟用 RCON，無法送出控制台指令');
  }

  async broadcast(profile: ServerProfile, channel: CommandChannel, message: string): Promise<void> {
    await this.sendCommand(profile, channel, `say ${message}`);
  }

  async saveWorld(profile: ServerProfile, channel: CommandChannel): Promise<void> {
    await this.sendCommand(profile, channel, 'save-all flush');
  }

  async gracefulShutdown(
    profile: ServerProfile,
    channel: CommandChannel,
    request: ShutdownRequest
  ): Promise<void> {
    const { countdownSec, message, isRestart } = request;
    const actionLabel = isRestart ? '重啟' : '關閉';

    if (countdownSec > 0) {
      await this.broadcast(profile, channel, `[系統通知] ${message}（${countdownSec} 秒後${actionLabel}）`);

      // 分段倒數提醒，讓玩家有充裕時間收尾
      const checkpoints = [60, 30, 10, 5].filter((sec) => sec < countdownSec);
      let remaining = countdownSec;

      for (const nextMark of checkpoints) {
        await sleep((remaining - nextMark) * 1000);
        remaining = nextMark;
        await this.broadcast(profile, channel, `[系統通知] 距離伺服器${actionLabel}還剩 ${remaining} 秒！`);
      }

      if (remaining > 0) {
        await sleep(remaining * 1000);
      }
    }

    await this.broadcast(profile, channel, `[系統通知] 正在保存世界並安全${actionLabel}...`);
    await this.saveWorld(profile, channel);
    await sleep(2500);
    await this.sendCommand(profile, channel, 'stop');
  }

  async beforeBackup(profile: ServerProfile, channel: CommandChannel): Promise<void> {
    await this.broadcast(profile, channel, '[系統備份] 正在備份世界資料，可能會有短暫卡頓...');
    await this.sendCommand(profile, channel, 'save-off');
    await this.sendCommand(profile, channel, 'save-all flush');
    // 給區塊寫入磁碟一點緩衝時間
    await sleep(2500);
  }

  async afterBackup(profile: ServerProfile, channel: CommandChannel): Promise<void> {
    await this.sendCommand(profile, channel, 'save-on');
    await this.broadcast(profile, channel, '[系統備份] 世界備份已完成！');
  }
}

function safeRegex(pattern: string, fallback: RegExp): RegExp {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return fallback;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
