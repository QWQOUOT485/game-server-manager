import { execFile } from 'node:child_process';
import net from 'node:net';
import { isValidPort, type ProbeResult } from '@gsm/core';

export function probeTcpPort(host: string, port: number, timeoutMs = 2500): Promise<ProbeResult> {
  return new Promise((resolve) => {
    if (!isValidPort(port)) {
      resolve({ reachable: false, error: 'invalid_port' });
      return;
    }
    const start = Date.now();
    const socket = net.createConnection({ host, port });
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

export function probeUdpPortLocal(port: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    if (!isValidPort(port)) {
      resolve({ reachable: false, error: 'invalid_port' });
      return;
    }
    const bin = process.platform === 'win32' ? 'netstat' : 'ss';
    const args = process.platform === 'win32' ? ['-ano', '-p', 'UDP'] : ['-uln'];
    const suffix = `:${port}`;

    execFile(bin, args, { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      if (error || !stdout) {
        resolve({ reachable: false });
        return;
      }
      const matched = stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .some((line) => {
          const cols = line.split(/\s+/);
          // Match Local Address column only (Windows netstat col 1; Linux ss col 3)
          const localCol = process.platform === 'win32' ? cols[1] : cols[3];
          return typeof localCol === 'string' && localCol.endsWith(suffix);
        });
      resolve({ reachable: matched });
    });
  });
}
