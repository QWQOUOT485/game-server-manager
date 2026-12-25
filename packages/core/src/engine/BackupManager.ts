import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import type { BackupRecord, ServerProfile } from '../types/server.js';
import { isSameOrParent } from '../utils/path.js';

export interface BackupRunOptions {
  trigger: BackupRecord['trigger'];
  beforeArchive?: () => Promise<void>;
  afterArchive?: () => Promise<void>;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeBackupFileRegex(profileId: string): RegExp {
  return new RegExp(
    `^${escapeRegExp(profileId)}_\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}(?:-\\d{3})?_(manual|scheduled|pre-shutdown)\\.zip$`
  );
}

function isDriveRootAvailable(targetPath: string): boolean {
  if (process.platform !== 'win32') return true;
  const abs = path.resolve(targetPath);
  if (/^[a-zA-Z]:[\\/]/.test(abs)) {
    const root = path.parse(abs).root;
    return Boolean(root) && fs.existsSync(root);
  }
  return true;
}

export class BackupManager {
  private readonly activeBackups = new Set<string>();
  private readonly activeBackupPromises = new Map<string, Promise<unknown>>();

  constructor(private readonly defaultBackupRoot?: string) {}

  resolveOutputDir(profile: ServerProfile): string {
    const configured = profile.backup.outputDir?.trim();
    if (configured) {
      if (!this.defaultBackupRoot || isDriveRootAvailable(configured)) {
        return configured;
      }
      const fallback = path.join(this.defaultBackupRoot, profile.id);
      console.warn(
        `[BackupManager] Configured outputDir "${configured}" references an unavailable drive on this host; falling back to "${fallback}".`
      );
      return fallback;
    }
    if (this.defaultBackupRoot) {
      return path.join(this.defaultBackupRoot, profile.id);
    }
    return '';
  }

  isBackingUp(profileId: string): boolean {
    return this.activeBackups.has(profileId);
  }

  async waitForBackup(profileId: string): Promise<void> {
    const inflight = this.activeBackupPromises.get(profileId);
    if (inflight) {
      await inflight.catch(() => undefined);
    }
  }

  listBackups(profile: ServerProfile): BackupRecord[] {
    const outDir = this.resolveOutputDir(profile);
    if (!outDir || !fs.existsSync(outDir)) return [];

    const nameRe = makeBackupFileRegex(profile.id);
    const files = fs.readdirSync(outDir).filter((f) => nameRe.test(f));

    const records: BackupRecord[] = [];
    for (const fileName of files) {
      const filePath = path.join(outDir, fileName);
      try {
        const stat = fs.statSync(filePath);
        const match = nameRe.exec(fileName);
        const trigger = (match?.[1] as BackupRecord['trigger'] | undefined) ?? 'manual';
        records.push({
          id: fileName.replace(/\.zip$/, ''),
          profileId: profile.id,
          fileName,
          filePath,
          sizeBytes: stat.size,
          createdAt: stat.mtime.toISOString(),
          trigger,
        });
      } catch {
        // ignore unreadable entries
      }
    }

    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  deleteBackup(profile: ServerProfile, fileName: string): boolean {
    const outDir = this.resolveOutputDir(profile);
    if (!outDir) return false;
    const safeName = path.basename(fileName);
    if (!makeBackupFileRegex(profile.id).test(safeName)) {
      throw new Error('無效的備份檔名');
    }
    const target = path.join(outDir, safeName);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
      return true;
    }
    return false;
  }

  async createBackup(profile: ServerProfile, options: BackupRunOptions): Promise<BackupRecord> {
    if (this.activeBackups.has(profile.id)) {
      throw new Error(`伺服器 ${profile.name} 目前正在執行備份中`);
    }
    const resolvedOutputDir = this.resolveOutputDir(profile);
    if (!resolvedOutputDir) {
      throw new Error('尚未設定備份輸出資料夾 (backup.outputDir)');
    }
    if (!profile.backup.sourceDirs || profile.backup.sourceDirs.length === 0) {
      throw new Error('尚未設定要備份的來源目錄 (backup.sourceDirs)');
    }

    const absOutputDir = path.resolve(resolvedOutputDir);
    const seenArchiveNames = new Set<string>();
    const resolvedSources: Array<{ absPath: string; archiveName: string; isDir: boolean }> = [];
    for (const relOrAbs of profile.backup.sourceDirs) {
      const absPath = path.resolve(
        path.isAbsolute(relOrAbs) ? relOrAbs : path.join(profile.launch.workingDir, relOrAbs)
      );
      if (!fs.existsSync(absPath)) {
        throw new Error(`找不到要備份的目錄或檔案: ${absPath}`);
      }
      const stat = fs.statSync(absPath);
      if (stat.isDirectory() && isSameOrParent(absPath, absOutputDir)) {
        throw new Error(`備份輸出資料夾不可位於來源目錄內，避免遞迴備份：${absOutputDir}`);
      }
      const base = path.basename(absPath) || 'item';
      let archiveName = base;
      let counter = 2;
      while (seenArchiveNames.has(archiveName.toLowerCase())) {
        archiveName = `${base}_${counter}`;
        counter += 1;
      }
      seenArchiveNames.add(archiveName.toLowerCase());
      resolvedSources.push({ absPath, archiveName, isDir: stat.isDirectory() });
    }

    this.activeBackups.add(profile.id);
    let resolveDone!: () => void;
    const trackingPromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.activeBackupPromises.set(profile.id, trackingPromise);
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 23);
    const fileName = `${profile.id}_${stamp}_${options.trigger}.zip`;
    const filePath = path.join(absOutputDir, fileName);

    let hookedBefore = false;
    try {
      fs.mkdirSync(absOutputDir, { recursive: true });
      if (options.beforeArchive) {
        hookedBefore = true;
        await options.beforeArchive();
      }

      await zipSources(resolvedSources, filePath);

      const stat = fs.statSync(filePath);
      this.pruneOldBackups(profile);

      return {
        id: fileName.replace(/\.zip$/, ''),
        profileId: profile.id,
        fileName,
        filePath,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
        trigger: options.trigger,
      };
    } catch (err) {
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    } finally {
      if (hookedBefore && options.afterArchive) {
        try {
          await options.afterArchive();
        } catch (afterErr) {
          console.error('[BackupManager] afterArchive hook failed:', afterErr);
        }
      }
      this.activeBackups.delete(profile.id);
      this.activeBackupPromises.delete(profile.id);
      resolveDone();
    }
  }

  private pruneOldBackups(profile: ServerProfile): void {
    const maxKeep = Math.max(1, profile.backup.maxKeep || 10);
    const all = this.listBackups(profile);
    if (all.length <= maxKeep) return;
    for (const obsolete of all.slice(maxKeep)) {
      try {
        fs.unlinkSync(obsolete.filePath);
      } catch (err) {
        console.error(`[BackupManager] Failed to prune old backup ${obsolete.fileName}:`, err);
      }
    }
  }
}

function zipSources(
  sources: Array<{ absPath: string; archiveName: string; isDir: boolean }>,
  outputZipPath: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputZipPath);
    const archive = archiver('zip', { zlib: { level: 1 } });
    let failed = false;
    const STALL_TIMEOUT_MS = 120_000;
    let stallTimer: NodeJS.Timeout | null = null;

    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const fail = (err: unknown) => {
      if (failed) return;
      failed = true;
      clearStallTimer();
      try {
        archive.abort();
      } catch {
        // ignore
      }
      const finishReject = () => reject(err instanceof Error ? err : new Error(String(err)));
      if (!output.destroyed && !output.closed) {
        output.once('close', finishReject);
        output.destroy();
      } else {
        finishReject();
      }
    };

    const resetStallTimer = () => {
      clearStallTimer();
      stallTimer = setTimeout(() => {
        fail(new Error('備份壓縮長時間無回應，可能因檔案被鎖定，已中止備份'));
      }, STALL_TIMEOUT_MS);
      stallTimer.unref?.();
    };

    resetStallTimer();
    archive.on('progress', resetStallTimer);
    archive.on('entry', resetStallTimer);
    output.on('drain', resetStallTimer);

    output.on('close', () => {
      clearStallTimer();
      if (!failed) resolve();
    });
    output.on('error', fail);
    archive.on('error', fail);
    archive.on('warning', (warn) => {
      if (warn.code !== 'ENOENT') {
        console.warn('[BackupManager] archive warning:', warn.message);
      }
    });

    archive.pipe(output);

    try {
      for (const src of sources) {
        if (src.isDir) {
          // 忽略 lock 鎖檔避免 Windows 鎖檔造成備份中斷或卡死
          archive.glob(
            '**/*',
            {
              cwd: src.absPath,
              dot: true,
              ignore: ['**/session.lock', 'session.lock', '**/*.lock', '**/*.lck'],
            },
            { prefix: src.archiveName }
          );
        } else {
          archive.file(src.absPath, { name: src.archiveName });
        }
      }
    } catch (err) {
      fail(err);
      return;
    }

    archive.finalize().catch(fail);
  });
}
