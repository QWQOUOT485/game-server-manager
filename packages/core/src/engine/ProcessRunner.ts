import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import type { LaunchSpec } from '../adapters/GameAdapter.js';
import type { ConsoleLogEvent, LogLevel } from '../events/EventBus.js';

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

export function classifyLogLevel(line: string, isStderr = false): LogLevel {
  if (isStderr) return 'error';
  if (/\b(FATAL|ERROR|Exception|SEVERE)\b/i.test(line)) return 'error';
  if (/\bWARN(ING)?\b/i.test(line)) return 'warn';
  return 'info';
}

export interface ProcessRunnerCallbacks {
  onLine: (event: ConsoleLogEvent) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  onSpawnError: (err: Error) => void;
}

export class ProcessRunner {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startedAt: number | null = null;
  private readonly maxBufferLines: number;
  private readonly logHistory: ConsoleLogEvent[] = [];
  private exitWaiters: Array<(result: { code: number | null; signal: NodeJS.Signals | null }) => void> = [];

  constructor(
    private readonly profileId: string,
    maxBufferLines = 600
  ) {
    this.maxBufferLines = maxBufferLines;
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  get pid(): number | undefined {
    return this.isRunning ? this.child?.pid : undefined;
  }

  get uptimeSec(): number | undefined {
    if (!this.isRunning || this.startedAt === null) return undefined;
    return Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
  }

  getHistory(): ConsoleLogEvent[] {
    return [...this.logHistory];
  }

  pushSystemLog(line: string, level: LogLevel = 'system', onLine?: (event: ConsoleLogEvent) => void): ConsoleLogEvent {
    const evt: ConsoleLogEvent = {
      profileId: this.profileId,
      timestamp: new Date().toISOString(),
      level,
      line,
    };
    this.recordLine(evt);
    onLine?.(evt);
    return evt;
  }

  start(spec: LaunchSpec, callbacks: ProcessRunnerCallbacks): number {
    if (this.isRunning) {
      throw new Error(`伺服器 ${this.profileId} 程序已在執行中 (PID: ${this.child?.pid})`);
    }
    if (!spec.command) {
      throw new Error('未設定啟動執行檔路徑 (executable)');
    }
    if (spec.cwd && !fs.existsSync(spec.cwd)) {
      throw new Error(`找不到伺服器工作目錄: ${spec.cwd}`);
    }
    if (spec.command.includes('\\') || spec.command.includes('/')) {
      if (!fs.existsSync(spec.command)) {
        throw new Error(`找不到啟動執行檔: ${spec.command}`);
      }
    }

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd || undefined,
      env: { ...process.env, ...(spec.env || {}) },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child = child;
    this.startedAt = Date.now();

    let stdoutRemainder = '';
    let stderrRemainder = '';

    const emitLines = (chunk: Buffer, isStderr: boolean) => {
      const text = chunk.toString('utf-8');
      const combined = (isStderr ? stderrRemainder : stdoutRemainder) + text;
      const parts = combined.split(/\r?\n/);
      const tail = parts.pop() ?? '';
      if (isStderr) {
        stderrRemainder = tail;
      } else {
        stdoutRemainder = tail;
      }

      for (const rawLine of parts) {
        const clean = stripAnsi(rawLine).trimEnd();
        if (!clean) continue;
        const evt: ConsoleLogEvent = {
          profileId: this.profileId,
          timestamp: new Date().toISOString(),
          level: classifyLogLevel(clean, isStderr),
          line: clean,
        };
        this.recordLine(evt);
        callbacks.onLine(evt);
      }
    };

    child.stdout.on('data', (chunk: Buffer) => emitLines(chunk, false));
    child.stderr.on('data', (chunk: Buffer) => emitLines(chunk, true));

    child.on('error', (err) => {
      this.child = null;
      this.startedAt = null;
      this.flushExitWaiters(null, null);
      callbacks.onSpawnError(err);
    });

    child.on('exit', (code, signal) => {
      if (stdoutRemainder.trim()) {
        const clean = stripAnsi(stdoutRemainder).trimEnd();
        const evt: ConsoleLogEvent = {
          profileId: this.profileId,
          timestamp: new Date().toISOString(),
          level: classifyLogLevel(clean, false),
          line: clean,
        };
        this.recordLine(evt);
        callbacks.onLine(evt);
      }
      if (stderrRemainder.trim()) {
        const clean = stripAnsi(stderrRemainder).trimEnd();
        const evt: ConsoleLogEvent = {
          profileId: this.profileId,
          timestamp: new Date().toISOString(),
          level: 'error',
          line: clean,
        };
        this.recordLine(evt);
        callbacks.onLine(evt);
      }
      stdoutRemainder = '';
      stderrRemainder = '';
      this.child = null;
      this.startedAt = null;
      this.flushExitWaiters(code, signal);
      callbacks.onExit(code, signal);
    });

    return child.pid ?? 0;
  }

  writeStdin(command: string): boolean {
    if (!this.isRunning || !this.child || !this.child.stdin.writable) {
      return false;
    }
    this.child.stdin.write(`${command}\n`, 'utf-8');
    return true;
  }

  waitForExit(timeoutMs: number): Promise<{ exited: boolean; code: number | null; signal: NodeJS.Signals | null }> {
    if (!this.isRunning) {
      return Promise.resolve({ exited: true, code: 0, signal: null });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((w) => w !== onExit);
        resolve({ exited: false, code: null, signal: null });
      }, timeoutMs);

      const onExit = (result: { code: number | null; signal: NodeJS.Signals | null }) => {
        clearTimeout(timer);
        resolve({ exited: true, code: result.code, signal: result.signal });
      };
      this.exitWaiters.push(onExit);
    });
  }

  /**
   * 僅在安全關服逾時且使用者明確要求強制終止時才呼叫
   */
  forceKill(): boolean {
    if (!this.isRunning || !this.child) return false;
    try {
      return this.child.kill('SIGKILL');
    } catch {
      return false;
    }
  }

  private recordLine(evt: ConsoleLogEvent): void {
    this.logHistory.push(evt);
    if (this.logHistory.length > this.maxBufferLines) {
      this.logHistory.splice(0, this.logHistory.length - this.maxBufferLines);
    }
  }

  private flushExitWaiters(code: number | null, signal: NodeJS.Signals | null): void {
    const waiters = this.exitWaiters;
    this.exitWaiters = [];
    for (const waiter of waiters) {
      waiter({ code, signal });
    }
  }
}
