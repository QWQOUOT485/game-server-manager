import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SteamUpdateConfig } from '../types/server.js';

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
  for (const dir of rawPath.split(path.delimiter).filter(Boolean)) {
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

export function buildSteamCmdArgs(cfg: SteamUpdateConfig, targetDir: string): string[] {
  const appId = String(cfg.appId || '').trim();
  if (!/^\d+$/.test(appId)) {
    throw new Error('Steam AppID 必須為純數字（例如 Palworld 為 2394010、Valheim 為 896660）');
  }

  const args = ['+force_install_dir', targetDir, '+login', 'anonymous', '+app_update', appId];
  if (cfg.branch?.trim()) {
    args.push('-beta', cfg.branch.trim());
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
  onLine?: (line: string) => void
): Promise<{ ok: boolean; exitCode: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const lines: string[] = [];
    const collect = (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trimEnd();
        if (!line) continue;
        lines.push(line);
        if (lines.length > 500) lines.shift();
        onLine?.(line);
      }
    };

    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      resolve({
        ok: code === 0,
        exitCode: code,
        output: lines.join('\n'),
      });
    });
  });
}
