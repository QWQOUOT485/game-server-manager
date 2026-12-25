import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeHostInput,
  sleep,
  type CommandChannel,
  type ConsoleSignal,
  type GameAdapter,
  type LaunchSpec,
  type ProbeResult,
  type ServerProfile,
  type ShutdownRequest,
} from '@gsm/core';
import { pingMinecraftServer } from './mcPing.js';
import { sendRconCommand } from './rconClient.js';
import { sleepWithSignal } from '../common/networkProbe.js';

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
const LISTENING_REGEX = /Starting Minecraft server on \S*:(\d{1,5})\b/i;
const JOIN_REGEX = /:\s+([A-Za-z0-9_]{2,20})\s+joined the game\b/;
const LEAVE_REGEX = /:\s+([A-Za-z0-9_]{2,20})\s+left the game\b/;
const SAVED_REGEX = /\bSaved the (game|world)\b/i;

function readMinecraftNetworkFromProperties(workingDir?: string): { port?: number; ip?: string } {
  if (!workingDir) return {};
  const filePath = path.join(workingDir, 'server.properties');
  if (!fs.existsSync(filePath)) return {};
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    let port: number | undefined;
    let ip: string | undefined;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim();
      if (key === 'server-port') {
        const parsed = Number.parseInt(val, 10);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
          port = parsed;
        }
      } else if (key === 'server-ip') {
        if (val && val !== '0.0.0.0' && val !== '*' && val !== '::') {
          ip = val;
        }
      }
    }
    return { port, ip };
  } catch {
    return {};
  }
}

export function detectMinecraftVersionFromDisk(workingDir?: string): string | undefined {
  if (!workingDir || !fs.existsSync(workingDir)) return undefined;

  const latestLog = path.join(workingDir, 'logs', 'latest.log');
  if (fs.existsSync(latestLog)) {
    try {
      const fd = fs.openSync(latestLog, 'r');
      const buf = Buffer.alloc(16 * 1024);
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      const head = buf.subarray(0, bytesRead).toString('utf-8');

      const fabricMatch = head.match(/Loading Minecraft\s+([\d.]+(?:-[\w.]+)?)\s+with Fabric Loader/i);
      if (fabricMatch?.[1]) return `Fabric ${fabricMatch[1]}`;

      const quiltMatch = head.match(/Loading Minecraft\s+([\d.]+(?:-[\w.]+)?)\s+with Quilt Loader/i);
      if (quiltMatch?.[1]) return `Quilt ${quiltMatch[1]}`;

      const neoMatch = head.match(/NeoForge[^\r\n]*?(?:for Minecraft|mcVersion=?)\s*([\d.]+)/i);
      if (neoMatch?.[1]) return `NeoForge ${neoMatch[1]}`;

      const forgeMatch = head.match(/Forge(?: Mod Loader)?[^\r\n]*?(?:Minecraft|mcVersion=?)\s*([\d.]+)/i);
      if (forgeMatch?.[1]) return `Forge ${forgeMatch[1]}`;

      const paperMatch = head.match(/Starting minecraft server version\s+([\d.]+)/i);
      if (paperMatch?.[1]) {
        if (/\bPurpur\b/i.test(head)) return `Purpur ${paperMatch[1]}`;
        if (/\bPaper\b/i.test(head)) return `Paper ${paperMatch[1]}`;
        if (/\bSpigot\b/i.test(head)) return `Spigot ${paperMatch[1]}`;
        if (/\bNeoForge\b/i.test(head)) return `NeoForge ${paperMatch[1]}`;
        if (/\bForge\b/i.test(head)) return `Forge ${paperMatch[1]}`;
        if (/\bFabric\b/i.test(head)) return `Fabric ${paperMatch[1]}`;
        return `Java ${paperMatch[1]}`;
      }
    } catch {
      // ignore unreadable log
    }
  }

  try {
    const entries = fs.readdirSync(workingDir);
    const jars = entries.filter((f) => f.toLowerCase().endsWith('.jar'));
    for (const jar of jars) {
      const lower = jar.toLowerCase();
      if (lower.includes('fabric')) return 'Fabric';
      if (lower.includes('neoforge')) return 'NeoForge';
      if (lower.includes('forge')) return 'Forge';
      if (lower.includes('paper')) return 'Paper';
      if (lower.includes('purpur')) return 'Purpur';
      if (lower.includes('spigot')) return 'Spigot';
      if (lower.includes('quilt')) return 'Quilt';
    }
    if (jars.some((j) => j.toLowerCase() === 'server.jar')) {
      return 'Minecraft Java';
    }
  } catch {
    // ignore unreadable directory
  }

  return undefined;
}

export class MinecraftAdapter implements GameAdapter {
  readonly kind = 'minecraft' as const;

  detectInstalledVersion(profile: ServerProfile): string | undefined {
    return detectMinecraftVersionFromDisk(profile.launch?.workingDir);
  }

  buildLaunchSpec(profile: ServerProfile): LaunchSpec {
    const command = profile.launch.executable || 'java';
    const cmdBase = path.win32.basename(command);
    const isJava = !profile.launch.executable || /^javaw?(\.exe)?$/i.test(cmdBase);
    const baseArgs =
      profile.launch.args.length > 0
        ? [...profile.launch.args]
        : isJava
          ? ['-jar', 'server.jar', 'nogui']
          : [];
    if (isJava) {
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
    }
    return {
      command,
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
    const listenMatch = line.match(LISTENING_REGEX);
    if (listenMatch?.[1]) {
      const port = Number.parseInt(listenMatch[1], 10);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return { type: 'listening', port };
      }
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
    const configuredHost = (profile.network.host || '127.0.0.1').trim() || '127.0.0.1';
    const configuredPort = profile.network.port || 25565;

    const candidates: Array<{ host: string; port: number }> = [];
    const seen = new Set<string>();
    const addCandidate = (host: string, port: number) => {
      const h = (host || '127.0.0.1').trim() || '127.0.0.1';
      if (!Number.isInteger(port) || port < 1 || port > 65535) return;
      const key = `${h.toLowerCase()}:${port}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ host: h, port });
    };

    addCandidate(configuredHost, configuredPort);

    const workingDir = profile.launch?.workingDir;
    const propsNet = readMinecraftNetworkFromProperties(workingDir);
    if (propsNet.ip) {
      addCandidate(propsNet.ip, propsNet.port || configuredPort);
    }
    if (propsNet.port && (propsNet.port !== configuredPort || propsNet.ip)) {
      addCandidate(propsNet.ip || configuredHost, propsNet.port);
      addCandidate('127.0.0.1', propsNet.port);
    }
    // If workingDir exists locally, always try loopback as a final fallback (avoids NAT loopback failures)
    if (workingDir && fs.existsSync(workingDir)) {
      addCandidate('127.0.0.1', configuredPort);
      if (propsNet.port) {
        addCandidate('127.0.0.1', propsNet.port);
      }
    }

    let lastError: string | undefined;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i]!;
      const timeoutMs = i === 0 ? 3500 : 1200;
      const res = await pingMinecraftServer(cand.host, cand.port, timeoutMs);
      if (res.reachable) {
        return {
          ...res,
          resolvedPort: res.resolvedPort ?? cand.port,
        };
      }
      if (res.error) {
        lastError = res.error;
      }
    }

    return lastError ? { reachable: false, error: lastError } : { reachable: false };
  }

  async sendCommand(profile: ServerProfile, channel: CommandChannel, command: string): Promise<void> {
    const cleanCmd = command.replace(/[\r\n]+/g, ' ').replace(/^\/+/, '').trim();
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
      let rawHost = normalizeHostInput(profile.network.host || '127.0.0.1', true) || '127.0.0.1';
      if (rawHost.startsWith('[') && rawHost.includes(']')) {
        rawHost = rawHost.slice(1, rawHost.indexOf(']'));
      } else if (rawHost.includes(':') && rawHost.indexOf(':') === rawHost.lastIndexOf(':')) {
        rawHost = rawHost.slice(0, rawHost.indexOf(':'));
      }
      await sendRconCommand(rawHost || '127.0.0.1', opts.rcon.port || 25575, password, cleanCmd);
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
    const { countdownSec, message, isRestart, signal } = request;
    const actionLabel = isRestart ? '重啟' : '關閉';
    if (signal?.aborted) return;

    if (countdownSec > 0) {
      try {
        await this.broadcast(profile, channel, `[系統通知] ${message}（${countdownSec} 秒後${actionLabel}）`);
      } catch (err) {
        if (signal?.aborted) return;
        throw err;
      }

      // 分段倒數提醒，讓玩家有充裕時間收尾
      const checkpoints = [60, 30, 10, 5].filter((sec) => sec < countdownSec);
      let remaining = countdownSec;

      for (const nextMark of checkpoints) {
        if (!(await sleepWithSignal((remaining - nextMark) * 1000, signal))) return;
        remaining = nextMark;
        try {
          await this.broadcast(profile, channel, `[系統通知] 距離伺服器${actionLabel}還剩 ${remaining} 秒！`);
        } catch (err) {
          if (signal?.aborted) return;
          throw err;
        }
      }

      if (remaining > 0) {
        if (!(await sleepWithSignal(remaining * 1000, signal))) return;
      }
    }

    if (signal?.aborted) return;
    try {
      await this.broadcast(profile, channel, `[系統通知] 正在保存世界並安全${actionLabel}...`);
      await this.saveWorld(profile, channel);
    } catch (err) {
      if (signal?.aborted) return;
      throw err;
    }
    if (!(await sleepWithSignal(2500, signal))) return;
    if (signal?.aborted) return;
    try {
      await this.sendCommand(profile, channel, 'stop');
    } catch (err) {
      if (signal?.aborted) return;
      throw err;
    }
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
