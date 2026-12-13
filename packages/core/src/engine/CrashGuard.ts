import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface CrashGuardOptions {
  logDir: string;
  onCrash?: (type: string, err: unknown, logPath: string) => void;
  exitOnFatal?: boolean;
}

const MAX_CRASH_LOGS = 100;
let registered = false;

function pruneCrashLogs(logDir: string): void {
  try {
    const entries = fs
      .readdirSync(logDir)
      .filter((f) => f.startsWith('crash-') && f.endsWith('.log'))
      .sort();
    if (entries.length <= MAX_CRASH_LOGS) return;
    for (const old of entries.slice(0, entries.length - MAX_CRASH_LOGS)) {
      try {
        fs.unlinkSync(path.join(logDir, old));
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

export function writeCrashLog(logDir: string, type: string, err: unknown): string {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const suffix = crypto.randomBytes(3).toString('hex');
    const file = path.join(logDir, `crash-${stamp}-${suffix}.log`);
    const detail = err instanceof Error && err.stack ? err.stack : String(err);
    const content = [
      `Time: ${now.toISOString()}`,
      `LocalTime: ${now.toLocaleString('zh-TW')}`,
      `Type: ${type}`,
      '',
      detail,
      '',
    ].join('\n');
    fs.writeFileSync(file, content, 'utf-8');
    pruneCrashLogs(logDir);
    console.error(`[CrashGuard] Recorded ${type} -> ${file}`);
    return file;
  } catch (logErr) {
    console.error('[CrashGuard] Failed to write crash log:', logErr);
    console.error('[CrashGuard] Original error:', err);
    return '';
  }
}

export function registerCrashGuard(options: CrashGuardOptions): void {
  if (registered) return;
  registered = true;
  const { logDir, onCrash, exitOnFatal = false } = options;

  const notify = (type: string, err: unknown, logPath: string) => {
    try {
      onCrash?.(type, err, logPath);
    } catch (cbErr) {
      console.error('[CrashGuard] onCrash callback threw:', cbErr);
    }
  };

  process.on('uncaughtException', (err) => {
    const logPath = writeCrashLog(logDir, 'uncaughtException', err);
    notify('uncaughtException', err, logPath);
    if (exitOnFatal) {
      process.exit(1);
    }
  });

  process.on('unhandledRejection', (reason) => {
    const logPath = writeCrashLog(logDir, 'unhandledRejection', reason);
    notify('unhandledRejection', reason, logPath);
    if (exitOnFatal) {
      process.exit(1);
    }
  });
}
