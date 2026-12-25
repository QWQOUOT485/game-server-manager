import { execFile } from 'node:child_process';
import os from 'node:os';
import type { ServerMetrics } from '../types/server.js';

interface CpuSample {
  cpuSeconds: number;
  sampledAtMs: number;
}

const lastSamples = new Map<number, CpuSample>();

/**
 * 輕量進程資源探測（免 C++ 原生編譯）：
 * Windows 透過 PowerShell 讀取 WorkingSet64 / TotalProcessorTime；
 * Linux/macOS 透過 ps 讀取 RSS 與 CPU%。
 */
export async function probeProcessMetrics(pid: number, uptimeSec?: number): Promise<ServerMetrics> {
  if (!Number.isInteger(pid) || pid <= 0) return { uptimeSec };

  // Prune stale PID samples older than 2 minutes to prevent memory leak
  const pruneCutoff = Date.now() - 120_000;
  for (const [samplePid, sample] of lastSamples.entries()) {
    if (sample.sampledAtMs < pruneCutoff) {
      lastSamples.delete(samplePid);
    }
  }

  if (process.platform === 'win32') {
    return probeWindowsProcess(pid, uptimeSec);
  }
  return probePosixProcess(pid, uptimeSec);
}

export function clearProcessMetricSample(pid: number): void {
  lastSamples.delete(pid);
}

function probeWindowsProcess(pid: number, uptimeSec?: number): Promise<ServerMetrics> {
  return new Promise((resolve) => {
    const script = [
      `$root = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
      `if (-not $root) { exit 0 }`,
      `$ids = @(${pid})`,
      `if ($root.ProcessName -ieq 'cmd') {`,
      `  try {`,
      `    $all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId -ErrorAction Stop`,
      `    $queue = New-Object System.Collections.Generic.Queue[int]`,
      `    $queue.Enqueue(${pid})`,
      `    while ($queue.Count -gt 0) {`,
      `      $cur = $queue.Dequeue()`,
      `      foreach ($c in $all | Where-Object { $_.ParentProcessId -eq $cur }) {`,
      `        if ($ids -notcontains [int]$c.ProcessId) { $ids += [int]$c.ProcessId; $queue.Enqueue([int]$c.ProcessId) }`,
      `      }`,
      `    }`,
      `  } catch {}`,
      `}`,
      `$mem = 0; $cpu = 0; $hasMem = $false; $hasCpu = $false`,
      `foreach ($id in $ids) {`,
      `  $p = Get-Process -Id $id -ErrorAction SilentlyContinue`,
      `  if ($p) {`,
      `    if ($null -ne $p.WorkingSet64) { $mem += [double]$p.WorkingSet64; $hasMem = $true }`,
      `    try { if ($null -ne $p.TotalProcessorTime) { $cpu += [double]$p.TotalProcessorTime.TotalSeconds; $hasCpu = $true } } catch {}`,
      `  }`,
      `}`,
      `$mOut = if ($hasMem) { [string][math]::Round($mem) } else { '' }`,
      `$cOut = if ($hasCpu) { [string]$cpu } else { '' }`,
      `Write-Output "$mOut,$cOut"`,
    ].join('; ');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve({ uptimeSec });
          return;
        }
        const [memStr = '', cpuStr = ''] = stdout.trim().split(',');
        const trimmedMem = memStr.trim();
        const trimmedCpu = cpuStr.trim();
        const workingSetBytes = trimmedMem !== '' ? Number(trimmedMem) : NaN;
        const cpuSeconds = trimmedCpu !== '' ? Number(trimmedCpu) : NaN;
        const memoryMB = Number.isFinite(workingSetBytes)
          ? Math.round(workingSetBytes / (1024 * 1024))
          : undefined;

        let cpuPercent: number | undefined;
        const now = Date.now();
        if (Number.isFinite(cpuSeconds)) {
          const prev = lastSamples.get(pid);
          if (prev && now > prev.sampledAtMs) {
            const deltaCpu = Math.max(0, cpuSeconds - prev.cpuSeconds);
            const deltaWallSec = (now - prev.sampledAtMs) / 1000;
            const cores = Math.max(1, os.cpus().length);
            cpuPercent = Math.min(100, Math.round(((deltaCpu / deltaWallSec) / cores) * 1000) / 10);
          }
          lastSamples.set(pid, { cpuSeconds, sampledAtMs: now });
        }

        resolve({ cpuPercent, memoryMB, uptimeSec });
      }
    );
  });
}

function probePosixProcess(pid: number, uptimeSec?: number): Promise<ServerMetrics> {
  return new Promise((resolve) => {
    execFile('ps', ['-p', String(pid), '-o', 'rss=,%cpu='], { timeout: 3000 }, (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve({ uptimeSec });
        return;
      }
      const parts = stdout.trim().split(/\s+/);
      const rssKb = Number(parts[0]);
      const cpu = Number(parts[1]);
      resolve({
        memoryMB: Number.isFinite(rssKb) ? Math.round(rssKb / 1024) : undefined,
        cpuPercent: Number.isFinite(cpu) ? Math.round(cpu * 10) / 10 : undefined,
        uptimeSec,
      });
    });
  });
}
