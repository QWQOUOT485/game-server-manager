import { execFile } from 'node:child_process';
import net from 'node:net';
import { isValidPort, type ProbeResult } from '@gsm/core';

function normalizeTcpHost(host: string): string {
  let clean = String(host || '127.0.0.1').trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1).trim();
  } else if (clean.includes(':') && clean.indexOf(':') === clean.lastIndexOf(':')) {
    const colonIdx = clean.indexOf(':');
    const portPart = clean.slice(colonIdx + 1);
    if (/^\d{1,5}$/.test(portPart)) {
      clean = clean.slice(0, colonIdx).trim();
    }
  }
  const lower = clean.toLowerCase();
  if (!clean || lower === '0.0.0.0' || lower === '*' || lower === '::') {
    return '127.0.0.1';
  }
  return clean;
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function probeTcpPort(host: string, port: number, timeoutMs = 2500): Promise<ProbeResult> {
  return new Promise((resolve) => {
    if (!isValidPort(port)) {
      resolve({ reachable: false, error: 'invalid_port' });
      return;
    }
    const start = Date.now();
    const socket = net.createConnection({ host: normalizeTcpHost(host), port });
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(
        reachable
          ? { reachable: true, latencyMs: Math.max(1, Date.now() - start) }
          : { reachable: false }
      );
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

export function isLocalHost(host?: string): boolean {
  const clean = String(host || '127.0.0.1').trim().toLowerCase();
  const bare = clean.startsWith('[') && clean.endsWith(']') ? clean.slice(1, -1) : clean;
  return ['127.0.0.1', 'localhost', '0.0.0.0', '::1', '::', '*'].includes(bare);
}

export function probeUdpPortLocal(port: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    if (!isValidPort(port)) {
      resolve({ reachable: false, error: 'invalid_port' });
      return;
    }
    const isWin = process.platform === 'win32';
    const isMac = process.platform === 'darwin';
    const bin = isWin ? 'netstat' : isMac ? 'lsof' : 'ss';
    const args = isWin
      ? ['-ano']
      : isMac
        ? ['-nP', `-iUDP:${port}`]
        : ['-uln'];
    const suffix = `:${port}`;

    execFile(bin, args, { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      if (error || !stdout) {
        resolve({ reachable: false });
        return;
      }
      if (isMac) {
        const hasLine = stdout
          .split('\n')
          .slice(1)
          .some((l) => l.trim().length > 0);
        resolve({ reachable: hasLine });
        return;
      }
      const matched = stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .some((line) => {
          const cols = line.split(/\s+/);
          if (isWin && cols[0]?.toUpperCase() !== 'UDP') {
            return false;
          }
          // Match Local Address column (Windows netstat col 1; Linux ss col 3)
          const localCol = isWin ? cols[1] : cols[3];
          return typeof localCol === 'string' && localCol.endsWith(suffix);
        });
      resolve({ reachable: matched });
    });
  });
}
