import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { LaunchSpec } from '../adapters/GameAdapter.js';
import type { ConsoleLogEvent, LogLevel } from '../events/EventBus.js';
import { buildSafeChildEnv } from '../utils/path.js';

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
  private lastExit: { code: number | null; signal: NodeJS.Signals | null } = { code: 0, signal: null };

  constructor(
    private readonly profileId: string,
    maxBufferLines = 600
  ) {
    this.maxBufferLines = maxBufferLines;
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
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

    const isWinBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(spec.command);
    let child;
    if (isWinBatch) {
      for (const token of [spec.command, ...spec.args]) {
        if (/[\r\n\0"%]/.test(token)) {
          throw new Error('批次檔啟動路徑或參數包含無效字元（禁止換行、雙引號或 % 環境變數展開）');
        }
      }
      const quoteArg = (v: string) => (/[\s&|<>^()!=,;]/.test(v) || v === '' ? `"${v}"` : v);
      const batchCmdLine = `"${[`"${spec.command}"`, ...spec.args.map(quoteArg)].join(' ')}"`;
      child = spawn('cmd.exe', ['/d', '/s', '/c', batchCmdLine], {
        cwd: spec.cwd || undefined,
        env: buildSafeChildEnv(spec.env),
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd || undefined,
        env: buildSafeChildEnv(spec.env),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }

    this.child = child;
    this.startedAt = Date.now();
    this.lastExit = { code: null, signal: null };

    // Prevent unhandled EPIPE crash if server exits while stdin.write is in flight
    child.stdin.on('error', () => {});

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutRemainder = '';
    let stderrRemainder = '';
    let settled = false;

    const emitFinalLine = (raw: string, isStderr: boolean) => {
      const clean = stripAnsi(raw).trimEnd();
      if (!clean) return;
      const evt: ConsoleLogEvent = {
        profileId: this.profileId,
        timestamp: new Date().toISOString(),
        level: classifyLogLevel(clean, isStderr),
        line: clean,
      };
      this.recordLine(evt);
      callbacks.onLine(evt);
    };

    const emitLines = (chunk: Buffer, isStderr: boolean) => {
      const text = isStderr ? stderrDecoder.write(chunk) : stdoutDecoder.write(chunk);
      const combined = (isStderr ? stderrRemainder : stdoutRemainder) + text;
      const parts = combined.split(/\r?\n/);
      const tail = parts.pop() ?? '';
      if (isStderr) {
        stderrRemainder = tail;
      } else {
        stdoutRemainder = tail;
      }

      for (const rawLine of parts) {
        emitFinalLine(rawLine, isStderr);
      }
    };

    child.stdout.on('data', (chunk: Buffer) => emitLines(chunk, false));
    child.stderr.on('data', (chunk: Buffer) => emitLines(chunk, true));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (this.child === child) {
        this.child = null;
        this.startedAt = null;
        this.lastExit = { code: null, signal: null };
        this.flushExitWaiters(null, null);
        callbacks.onSpawnError(err);
      }
    });

    // Listen on 'close' so stdout/stderr pipes finish draining final crash stack traces
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      stdoutRemainder += stdoutDecoder.end();
      stderrRemainder += stderrDecoder.end();
      if (stdoutRemainder.trim()) emitFinalLine(stdoutRemainder, false);
      if (stderrRemainder.trim()) emitFinalLine(stderrRemainder, true);
      stdoutRemainder = '';
      stderrRemainder = '';
      if (this.child === child) {
        this.child = null;
        this.startedAt = null;
        this.lastExit = { code, signal };
        this.flushExitWaiters(code, signal);
        callbacks.onExit(code, signal);
      }
    });

    return child.pid ?? 0;
  }

  writeStdin(command: string): boolean {
    if (!this.isRunning || !this.child || !this.child.stdin.writable) {
      return false;
    }
    try {
      this.child.stdin.write(`${command}\n`, 'utf-8');
      return true;
    } catch {
      return false;
    }
  }

  waitForExit(timeoutMs: number): Promise<{ exited: boolean; code: number | null; signal: NodeJS.Signals | null }> {
    if (!this.isRunning && this.child === null) {
      return Promise.resolve({ exited: true, code: this.lastExit.code, signal: this.lastExit.signal });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((w) => w !== onExit);
        resolve({ exited: false, code: null, signal: null });
      }, timeoutMs);
      timer.unref?.();

      const onExit = (result: { code: number | null; signal: NodeJS.Signals | null }) => {
        clearTimeout(timer);
        resolve({ exited: true, code: result.code, signal: result.signal });
      };
      this.exitWaiters.push(onExit);
    });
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
