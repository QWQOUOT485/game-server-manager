import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deleteLogFile,
  deleteMod,
  importMods,
  listLogFiles,
  listMods,
  readLogFile,
  readRawLogFileBytes,
  readServerProperties,
  toggleMod,
  writeServerProperties,
} from '@gsm/core';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ServerFilesManager', () => {
  it('reads and updates server.properties while preserving comments and detecting restart keys', () => {
    const dir = makeTempDir('gsm-props-');
    fs.writeFileSync(
      path.join(dir, 'server.properties'),
      [
        '#Minecraft server properties',
        'motd=Hello Cobblemon',
        'max-players=20',
        'difficulty=normal',
        'pvp=true',
      ].join('\n'),
      'utf-8'
    );

    const readRes = readServerProperties(dir);
    expect(readRes.exists).toBe(true);
    expect(readRes.rawMap['max-players']).toBe('20');
    expect(readRes.entries.find((e) => e.key === 'max-players')?.requiresRestart).toBe(true);
    expect(readRes.entries.find((e) => e.key === 'difficulty')?.requiresRestart).toBe(false);

    const writeRes = writeServerProperties(dir, {
      'max-players': '30',
      difficulty: 'hard',
      'custom-key': 'alpha',
    });
    expect(writeRes.changedKeys).toEqual(['max-players', 'difficulty', 'custom-key']);
    expect(writeRes.requiresRestartKeys).toEqual(['max-players', 'custom-key']);

    const updatedText = fs.readFileSync(path.join(dir, 'server.properties'), 'utf-8');
    expect(updatedText).toContain('#Minecraft server properties');
    expect(updatedText).toContain('max-players=30');
    expect(updatedText).toContain('difficulty=hard');
    expect(updatedText).toContain('custom-key=alpha');
  });

  it('lists, toggles, imports, deletes mods safely and blocks path traversal', () => {
    const workDir = makeTempDir('gsm-mods-work-');
    const srcDir = makeTempDir('gsm-mods-src-');
    const modJar = path.join(srcDir, 'cobblemon.jar');
    const badTxt = path.join(srcDir, 'readme.txt');
    fs.writeFileSync(modJar, 'fake-jar-bytes');
    fs.writeFileSync(badTxt, 'ignored');

    const imported = importMods(workDir, [modJar, badTxt]);
    expect(imported.imported).toEqual(['cobblemon.jar']);
    expect(imported.skipped).toEqual(['readme.txt']);

    let listed = listMods(workDir);
    expect(listed.mods).toHaveLength(1);
    expect(listed.mods[0]!.enabled).toBe(true);

    const disabled = toggleMod(workDir, 'cobblemon.jar', false);
    expect(disabled.fileName).toBe('cobblemon.jar.disabled');
    expect(disabled.enabled).toBe(false);

    const reEnabled = toggleMod(workDir, 'cobblemon.jar.disabled', true);
    expect(reEnabled.fileName).toBe('cobblemon.jar');
    expect(reEnabled.enabled).toBe(true);

    expect(() => toggleMod(workDir, '../evil.jar', false)).toThrow();
    expect(deleteMod(workDir, 'cobblemon.jar')).toBe(true);
    listed = listMods(workDir);
    expect(listed.mods).toHaveLength(0);
  });

  it('reads plain and gzipped logs, filters errors, and blocks traversal outside allowed directories', () => {
    const workDir = makeTempDir('gsm-logs-work-');
    const crashDir = makeTempDir('gsm-logs-appcrash-');
    const outsideDir = makeTempDir('gsm-logs-outside-');
    fs.mkdirSync(path.join(workDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(workDir, 'crash-reports'), { recursive: true });

    const latestLog = path.join(workDir, 'logs', 'latest.log');
    fs.writeFileSync(
      latestLog,
      [
        '[10:00:00] [Server thread/INFO]: Starting server',
        '[10:00:01] [Server thread/ERROR]: Failed to bind to port',
        '[10:00:02] [Server thread/INFO]: Shutting down',
      ].join('\n'),
      'utf-8'
    );

    const gzLog = path.join(workDir, 'logs', '2026-12-12.log.gz');
    fs.writeFileSync(gzLog, zlib.gzipSync(Buffer.from('INFO boot\nException: NullPointer\n', 'utf-8')));

    const appCrash = path.join(crashDir, 'crash-1.log');
    fs.writeFileSync(appCrash, 'FATAL crash dump', 'utf-8');

    const outsideSecret = path.join(outsideDir, 'secret.log');
    fs.writeFileSync(outsideSecret, 'top-secret');

    const files = listLogFiles(workDir, crashDir);
    expect(files.map((f) => f.name).sort()).toEqual([
      '2026-12-12.log.gz',
      'crash-1.log',
      'latest.log',
    ]);

    const allowedDirs = [
      path.join(workDir, 'logs'),
      path.join(workDir, 'crash-reports'),
      crashDir,
    ];
    const errView = readLogFile(latestLog, allowedDirs, { errorsOnly: true });
    expect(errView.matchedLines).toBe(1);
    expect(errView.errorSummary).toContain('Failed to bind to port');

    const gzView = readLogFile(gzLog, allowedDirs, { search: 'NullPointer' });
    expect(gzView.content).toContain('Exception: NullPointer');

    const rawPlain = readRawLogFileBytes(latestLog, allowedDirs);
    expect(rawPlain.fileName).toBe('latest.log');
    expect(rawPlain.buffer.toString('utf-8')).toContain('Failed to bind to port');

    const rawGz = readRawLogFileBytes(gzLog, allowedDirs);
    expect(rawGz.fileName).toBe('2026-12-12.log.gz');
    expect(zlib.gunzipSync(rawGz.buffer).toString('utf-8')).toContain('NullPointer');

    expect(() => readLogFile(outsideSecret, allowedDirs)).toThrow();
    expect(() => readRawLogFileBytes(outsideSecret, allowedDirs)).toThrow();
    expect(() => deleteLogFile(outsideSecret, allowedDirs)).toThrow();
    expect(deleteLogFile(gzLog, allowedDirs)).toEqual({ deleted: true, truncated: false });
    expect(fs.existsSync(gzLog)).toBe(false);
  });
});
