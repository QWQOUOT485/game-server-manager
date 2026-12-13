import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import type { BackupRecord, ServerProfile } from '../types/server.js';

export interface BackupRunOptions {
  trigger: BackupRecord['trigger'];
  beforeArchive?: () => Promise<void>;
  afterArchive?: () => Promise<void>;
}

export class BackupManager {
  private readonly activeBackups = new Set<string>();

  isBackingUp(profileId: string): boolean {
    return this.activeBackups.has(profileId);
  }

  listBackups(profile: ServerProfile): BackupRecord[] {
    const outDir = profile.backup.outputDir;
    if (!outDir || !fs.existsSync(outDir)) return [];

    const files = fs
      .readdirSync(outDir)
      .filter((f) => f.endsWith('.zip') && f.startsWith(`${profile.id}_`));

    const records: BackupRecord[] = [];
    for (const fileName of files) {
      const filePath = path.join(outDir, fileName);
      try {
        const stat = fs.statSync(filePath);
        const triggerMatch = fileName.match(/_(manual|scheduled|pre-shutdown)\.zip$/);
        const trigger = (triggerMatch?.[1] as BackupRecord['trigger'] | undefined) ?? 'manual';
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
    const outDir = profile.backup.outputDir;
    if (!outDir) return false;
    const safeName = path.basename(fileName);
    if (!safeName.startsWith(`${profile.id}_`) || !safeName.endsWith('.zip')) {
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
    if (!profile.backup.outputDir) {
      throw new Error('尚未設定備份輸出資料夾 (backup.outputDir)');
    }
    if (!profile.backup.sourceDirs || profile.backup.sourceDirs.length === 0) {
      throw new Error('尚未設定要備份的來源目錄 (backup.sourceDirs)');
    }

    const resolvedSources: Array<{ absPath: string; archiveName: string }> = [];
    for (const relOrAbs of profile.backup.sourceDirs) {
      const absPath = path.isAbsolute(relOrAbs)
        ? relOrAbs
        : path.join(profile.launch.workingDir, relOrAbs);
      if (!fs.existsSync(absPath)) {
        throw new Error(`找不到要備份的目錄或檔案: ${absPath}`);
      }
      resolvedSources.push({ absPath, archiveName: path.basename(absPath) });
    }

    this.activeBackups.add(profile.id);
    fs.mkdirSync(profile.backup.outputDir, { recursive: true });

    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `${profile.id}_${stamp}_${options.trigger}.zip`;
    const filePath = path.join(profile.backup.outputDir, fileName);

    let hookedBefore = false;
    try {
      if (options.beforeArchive) {
        await options.beforeArchive();
        hookedBefore = true;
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
  sources: Array<{ absPath: string; archiveName: string }>,
  outputZipPath: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputZipPath);
    const archive = archiver('zip', { zlib: { level: 5 } });

    output.on('close', () => resolve());
    output.on('error', (err) => reject(err));
    archive.on('error', (err) => reject(err));

    archive.pipe(output);

    for (const src of sources) {
      const stat = fs.statSync(src.absPath);
      if (stat.isDirectory()) {
        // 忽略 session.lock 避免 Windows 鎖檔造成備份中斷
        archive.glob('**/*', {
          cwd: src.absPath,
          dot: true,
          ignore: ['**/session.lock', 'session.lock'],
        }, { prefix: src.archiveName });
      } else {
        archive.file(src.absPath, { name: src.archiveName });
      }
    }

    void archive.finalize();
  });
}
