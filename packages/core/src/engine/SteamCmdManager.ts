import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { SteamUpdateConfig } from '../types/server.js';
import { buildSafeChildEnv } from '../utils/path.js';

export interface SteamCmdDetectResult {
  found: boolean;
  executablePath: string;
  searchedPaths: string[];
  downloadUrl: string;
}

export interface SteamUpdateResult {
  ok: boolean;
  exitCode: number | null;
  executablePath: string;
  appId: string;
  installDir: string;
  output: string;
}

export const STEAMCMD_DOWNLOAD_URL = 'https://developer.valvesoftware.com/wiki/SteamCMD';

function findInPath(binaryNames: string[]): string | null {
  const rawPath = process.env.PATH || '';
  for (const rawDir of rawPath.split(path.delimiter).filter(Boolean)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '');
    if (!dir) continue;
    for (const name of binaryNames) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore unreadable PATH entry
      }
    }
  }
  return null;
}

export function detectSteamCmd(rootDir: string, configuredPath?: string): SteamCmdDetectResult {
  const searched: string[] = [];
  const isWin = process.platform === 'win32';
  const exeName = isWin ? 'steamcmd.exe' : 'steamcmd.sh';

  if (configuredPath?.trim()) {
    searched.push(configuredPath.trim());
  }

  searched.push(path.join(rootDir, 'tools', 'steamcmd', exeName));
  if (isWin) {
    searched.push('C:\\steamcmd\\steamcmd.exe');
    searched.push('C:\\Program Files (x86)\\SteamCMD\\steamcmd.exe');
    searched.push('C:\\Program Files\\SteamCMD\\steamcmd.exe');
  } else {
    searched.push('/usr/games/steamcmd');
    searched.push('/usr/local/bin/steamcmd');
  }

  for (const candidate of searched) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return {
          found: true,
          executablePath: candidate,
          searchedPaths: searched,
          downloadUrl: STEAMCMD_DOWNLOAD_URL,
        };
      }
    } catch {
      // ignore
    }
  }

  const fromPath = findInPath(isWin ? ['steamcmd.exe', 'steamcmd.bat'] : ['steamcmd', 'steamcmd.sh']);
  if (fromPath) {
    return {
      found: true,
      executablePath: fromPath,
      searchedPaths: [...searched, fromPath],
      downloadUrl: STEAMCMD_DOWNLOAD_URL,
    };
  }

  return {
    found: false,
    executablePath: '',
    searchedPaths: searched,
    downloadUrl: STEAMCMD_DOWNLOAD_URL,
  };
}

const BRANCH_PATTERN = /^[A-Za-z0-9._-]+$/;

function assertSafeBatchToken(token: string, label: string): void {
  if (/[\r\n\0"%&|<>^!]/.test(token)) {
    throw new Error(`${label} 包含不安全的字元`);
  }
}

export function buildWindowsBatchCommandLine(exe: string, args: string[]): string {
  for (const part of [exe, ...args]) {
    if (/[\r\n\0"%]/.test(part)) {
      throw new Error('SteamCMD 路徑或參數包含無效字元');
    }
  }
  const quoteArg = (v: string) => (/[\s&|<>^()!%]/.test(v) || v === '' ? `"${v}"` : v);
  const inner = [`"${exe}"`, ...args.map(quoteArg)].join(' ');
  return `"${inner}"`;
}

export function buildSteamCmdArgs(cfg: SteamUpdateConfig, targetDir: string): string[] {
  const appId = String(cfg.appId || '').trim();
  if (!/^\d+$/.test(appId)) {
    throw new Error('Steam AppID 必須為純數字（例如 Palworld 為 2394010、Valheim 為 896660）');
  }
  if (/[\r\n\0"]/.test(targetDir)) {
    throw new Error('SteamCMD 安裝目錄路徑包含不允許的字元');
  }

  const cleanTarget = path.resolve(targetDir).replace(/([\\/])+$/, (m, _c, offset, str) => {
    // Keep drive root backslash like "C:\"
    return offset <= 2 && /^[a-zA-Z]:[\\/]$/.test(str) ? m : '';
  });
  assertSafeBatchToken(cleanTarget, 'SteamCMD 安裝目錄');
  const args = ['+force_install_dir', cleanTarget, '+login', 'anonymous', '+app_update', appId];
  if (cfg.branch?.trim()) {
    const branch = cfg.branch.trim();
    if (!BRANCH_PATTERN.test(branch)) {
      throw new Error('Steam 分支名稱僅允許英數字、底線 (_)、連字號 (-) 與點 (.)');
    }
    args.push('-beta', branch);
  }
  if (cfg.validate) {
    args.push('validate');
  }
  args.push('+quit');
  return args;
}

export async function runSteamCmdProcess(
  executablePath: string,
  args: string[],
  onLine?: (line: string) => void,
  opts?: { idleTimeoutMs?: number; totalTimeoutMs?: number }
): Promise<{ ok: boolean; exitCode: number | null; output: string }> {
  const idleTimeoutMs = opts?.idleTimeoutMs ?? 5 * 60_000;
  const totalTimeoutMs = opts?.totalTimeoutMs ?? 30 * 60_000;

  return new Promise((resolve, reject) => {
    const isWinBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(executablePath);
    const safeEnv = buildSafeChildEnv();
    let child: ReturnType<typeof spawn>;
    try {
      child = isWinBatch
        ? spawn('cmd.exe', ['/d', '/s', '/c', buildWindowsBatchCommandLine(executablePath, args)], {
            env: safeEnv,
            windowsHide: true,
            windowsVerbatimArguments: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(executablePath, args, {
            env: safeEnv,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    let idleTimer: NodeJS.Timeout | null = null;
    let totalTimer: NodeJS.Timeout | null = null;
    const clearTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
    };
    const killAndReject = (reason: string) => {
      if (settled) return;
      settled = true;
      clearTimers();
      try {
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {});
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore kill error
      }
      reject(new Error(reason));
    };
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          killAndReject(`SteamCMD 執行逾時（超過 ${Math.round(idleTimeoutMs / 1000)} 秒無輸出）`);
        }, idleTimeoutMs);
        idleTimer.unref?.();
      }
    };
    armIdleTimer();
    if (totalTimeoutMs > 0) {
      totalTimer = setTimeout(() => {
        killAndReject(`SteamCMD 總執行時間逾時（超過 ${Math.round(totalTimeoutMs / 1000)} 秒）`);
      }, totalTimeoutMs);
      totalTimer.unref?.();
    }

    const lines: string[] = [];
    const pushLine = (raw: string) => {
      const line = raw.trimEnd();
      if (!line) return;
      lines.push(line);
      if (lines.length > 500) lines.shift();
      onLine?.(line);
    };

    const makeCollector = () => {
      const decoder = new StringDecoder('utf8');
      let rem = '';
      return {
        push(chunk: Buffer) {
          armIdleTimer();
          rem += decoder.write(chunk);
          const parts = rem.split(/\r?\n/);
          rem = parts.pop() ?? '';
          for (const part of parts) pushLine(part);
        },
        flush() {
          rem += decoder.end();
          if (rem.trim()) pushLine(rem);
          rem = '';
        },
      };
    };

    const outCol = makeCollector();
    const errCol = makeCollector();
    child.stdout?.on('data', (c: Buffer) => outCol.push(c));
    child.stderr?.on('data', (c: Buffer) => errCol.push(c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      outCol.flush();
      errCol.flush();
      resolve({
        ok: code === 0,
        exitCode: code,
        output: lines.join('\n'),
      });
    });
  });
}
