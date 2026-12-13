import { exec } from 'node:child_process';
import net from 'node:net';
import type { ProbeResult } from '@gsm/core';

export function probeTcpPort(host: string, port: number, timeoutMs = 2500): Promise<ProbeResult> {
  return new Promise((resolve) => {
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
