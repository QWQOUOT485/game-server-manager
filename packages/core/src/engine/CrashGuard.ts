import fs from 'node:fs';
import path from 'node:path';

export interface CrashGuardOptions {
  logDir: string;
  onCrash?: (type: string, err: unknown, logPath: string) => void;
  exitOnFatal?: boolean;
}

export function writeCrashLog(logDir: string, type: string, err: unknown): string {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const file = path.join(logDir, `crash-${stamp}.log`);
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
    console.error(`[CrashGuard] Recorded ${type} -> ${file}`);
    return file;
  } catch (logErr) {
    console.error('[CrashGuard] Failed to write crash log:', logErr);
    console.error('[CrashGuard] Original error:', err);
    return '';
  }
}

export function registerCrashGuard(options: CrashGuardOptions): void {
  const { logDir, onCrash, exitOnFatal = false } = options;

  process.on('uncaughtException', (err) => {
    const logPath = writeCrashLog(logDir, 'uncaughtException', err);
    onCrash?.('uncaughtException', err, logPath);
    if (exitOnFatal) {
      process.exit(1);
    }
  });

  process.on('unhandledRejection', (reason) => {
    const logPath = writeCrashLog(logDir, 'unhandledRejection', reason);
    onCrash?.('unhandledRejection', reason, logPath);
    if (exitOnFatal) {
      process.exit(1);
    }
  });
}
