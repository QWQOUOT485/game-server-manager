import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';

export const DEFAULT_APP_LOG_KEEP = 5;
export const DEFAULT_APP_LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface AppRuntimeLogFile {
  name: string;
  filePath: string;
  sizeBytes: number;
  modifiedAt: string;
  source: 'app-runtime' | 'app-crash';
}

export interface ClearAppLogsResult {
  deletedCount: number;
  truncatedCurrent: boolean;
  failedCount: number;
}

export interface AppRuntimeLoggerOptions {
  logDir: string;
  prefix: 'gsm-master' | 'gsm-agent' | 'gsm-headless';
  appVersion?: string;
  maxFiles?: number;
  maxFileBytes?: number;
  interceptConsole?: boolean;
}

export function redactLogSecrets(text: string): string {
  return String(text ?? '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]')
    .replace(/enc:dpapi:[A-Za-z0-9+/=]+/gi, '[REDACTED_DPAPI]')
    .replace(
      /(["']?\b(?:DISCORD_TOKEN|AGENT_PAIRING_KEY|GITHUB_UPDATE_TOKEN|SECRET_[A-Z0-9_]+|X-GSM-Auth-Sig|password|pairingKey|discordToken|githubUpdateToken)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}\]]+)/gi,
      '$1[REDACTED]'
    );
}

const activeLoggers = new Map<string, AppRuntimeLogger>();

function formatFileTimestamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

export class AppRuntimeLogger {
  private readonly logDir: string;
  private readonly prefix: string;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly currentLogPath: string;
  private currentBytes = 0;
  private capped = false;
  private disposed = false;
  private origConsole: {
    log: typeof console.log;
    info: typeof console.info;
    warn: typeof console.warn;
    error: typeof console.error;
  } | null = null;

  constructor(opts: AppRuntimeLoggerOptions) {
    this.logDir = path.resolve(opts.logDir);
    this.prefix = opts.prefix;
    this.maxFiles = Math.max(1, Math.floor(opts.maxFiles ?? DEFAULT_APP_LOG_KEEP));
    this.maxFileBytes = Math.max(64 * 1024, Math.floor(opts.maxFileBytes ?? DEFAULT_APP_LOG_MAX_BYTES));

    fs.mkdirSync(this.logDir, { recursive: true });

    const baseName = `${this.prefix}_${formatFileTimestamp()}`;
    let candidate = path.join(this.logDir, `${baseName}.log`);
    if (fs.existsSync(candidate)) {
      candidate = path.join(this.logDir, `${baseName}_${process.pid}.log`);
    }
    this.currentLogPath = candidate;

    const header =
      `=== ${this.prefix} started at ${new Date().toISOString()} (v${opts.appVersion || 'unknown'}, pid=${process.pid}, platform=${process.platform}/${process.arch}) ===\n`;
    fs.writeFileSync(this.currentLogPath, header, 'utf-8');
    this.currentBytes = Buffer.byteLength(header, 'utf-8');

    const mapKey = process.platform === 'win32' ? this.currentLogPath.toLowerCase() : this.currentLogPath;
    activeLoggers.set(mapKey, this);

    this.pruneOldLogs();

    if (opts.interceptConsole !== false) {
      this.installConsoleHook();
    }
  }

  getCurrentLogPath(): string {
    return this.currentLogPath;
  }

  getLogDir(): string {
    return this.logDir;
  }

  resetAfterTruncate(newBytes: number): void {
    this.currentBytes = Math.max(0, newBytes);
    this.capped = false;
  }

  write(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
    if (this.disposed || this.capped) return;
    const clean = redactLogSecrets(message).replace(/\r?\n$/, '');
    const line = `[${new Date().toISOString()}] [${level}] ${clean}\n`;
    const bytes = Buffer.byteLength(line, 'utf-8');
    if (this.currentBytes + bytes > this.maxFileBytes) {
      this.capped = true;
      try {
        const notice = `[${new Date().toISOString()}] [WARN] [TRUNCATED] Max runtime log size reached (${this.maxFileBytes} bytes).\n`;
        fs.appendFileSync(this.currentLogPath, notice, 'utf-8');
      } catch {
        // ignore write failure
      }
      return;
    }
    try {
      fs.appendFileSync(this.currentLogPath, line, 'utf-8');
      this.currentBytes += bytes;
    } catch {
      // ignore log append errors so app never crashes on logging
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.origConsole) {
      console.log = this.origConsole.log;
      console.info = this.origConsole.info;
      console.warn = this.origConsole.warn;
      console.error = this.origConsole.error;
      this.origConsole = null;
    }
  }

  private installConsoleHook(): void {
    const orig = {
      log: console.log.bind(console),
      info: console.info.bind(console),
      warn: console.warn.bind(console),
      error: console.error.bind(console),
    };
    this.origConsole = orig;

    console.log = (...args: unknown[]) => {
      orig.log(...args);
      this.write('INFO', util.format(...args));
    };
    console.info = (...args: unknown[]) => {
      orig.info(...args);
      this.write('INFO', util.format(...args));
    };
    console.warn = (...args: unknown[]) => {
      orig.warn(...args);
      this.write('WARN', util.format(...args));
    };
    console.error = (...args: unknown[]) => {
      orig.error(...args);
      this.write('ERROR', util.format(...args));
    };
  }

  private pruneOldLogs(): void {
    try {
      const files = fs
        .readdirSync(this.logDir, { withFileTypes: true })
        .filter(
          (d) =>
            d.isFile() &&
            d.name.startsWith(`${this.prefix}_`) &&
            d.name.toLowerCase().endsWith('.log')
        )
        .map((d) => {
          const full = path.join(this.logDir, d.name);
          const stat = fs.statSync(full);
          return { full, name: d.name, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

      const currentNorm = path.resolve(this.currentLogPath).toLowerCase();
      for (const obsolete of files.slice(this.maxFiles)) {
        if (path.resolve(obsolete.full).toLowerCase() === currentNorm) continue;
        try {
          fs.unlinkSync(obsolete.full);
        } catch {
          // ignore locked/unreadable file during prune
        }
      }
    } catch {
      // ignore prune error
    }
  }
}

export function initAppRuntimeLogger(opts: AppRuntimeLoggerOptions): AppRuntimeLogger {
  return new AppRuntimeLogger(opts);
}

export function listAppRuntimeLogs(logDir: string, crashLogsDir?: string): AppRuntimeLogFile[] {
  const seen = new Set<string>();
  const results: Array<AppRuntimeLogFile & { mtimeMs: number }> = [];

  const scanDir = (dir: string | undefined, source: AppRuntimeLogFile['source']) => {
    if (!dir || !fs.existsSync(dir)) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith('.log') && !lower.endsWith('.txt')) continue;
        const full = path.resolve(path.join(dir, entry.name));
        const key = process.platform === 'win32' ? full.toLowerCase() : full;
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const stat = fs.statSync(full);
          results.push({
            name: entry.name,
            filePath: full,
            sizeBytes: stat.size,
            modifiedAt: stat.mtime.toISOString(),
            source,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          // ignore unreadable entry
        }
      }
    } catch {
      // ignore unreadable directory
    }
  };

  scanDir(logDir, 'app-runtime');
  if (crashLogsDir) {
    scanDir(crashLogsDir, 'app-crash');
  }

  return results
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
    .map(({ mtimeMs: _m, ...rest }) => rest);
}

export function clearAppRuntimeLogs(
  logDir: string,
  opts: { activeLogPath?: string; crashLogsDir?: string } = {}
): ClearAppLogsResult {
  const activeResolved = opts.activeLogPath ? path.resolve(opts.activeLogPath) : '';
  const activeKey = activeResolved
    ? process.platform === 'win32'
      ? activeResolved.toLowerCase()
      : activeResolved
    : '';

  let deletedCount = 0;
  let truncatedCurrent = false;
  let failedCount = 0;

  const cleanDir = (dir: string | undefined) => {
    if (!dir || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith('.log') && !lower.endsWith('.txt')) continue;
      const full = path.resolve(path.join(dir, entry.name));
      const key = process.platform === 'win32' ? full.toLowerCase() : full;
      try {
        if (activeKey && key === activeKey) {
          const header = `=== Log cleared at ${new Date().toISOString()} ===\n`;
          fs.writeFileSync(full, header, 'utf-8');
          activeLoggers.get(key)?.resetAfterTruncate(Buffer.byteLength(header, 'utf-8'));
          truncatedCurrent = true;
        } else {
          fs.unlinkSync(full);
          deletedCount += 1;
        }
      } catch {
        failedCount += 1;
      }
    }
  };

  cleanDir(logDir);
  if (opts.crashLogsDir) {
    cleanDir(opts.crashLogsDir);
  }

  return { deletedCount, truncatedCurrent, failedCount };
}
