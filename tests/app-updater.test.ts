import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AppUpdater,
  buildWindowsUpdateScript,
  compareSemver,
  parseSha256Sums,
  selectReleaseAsset,
  type GitHubReleaseAsset,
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

describe('AppUpdater framework', () => {
  it('compares semver strings and parses SHA256SUMS correctly', () => {
    expect(compareSemver('v0.2.1', '0.2.0')).toBe(1);
    expect(compareSemver('0.3.0', 'v0.2.9')).toBe(1);
    expect(compareSemver('v0.2.0', '0.2.0')).toBe(0);
    expect(compareSemver('0.2.0-beta.1', '0.2.0')).toBe(-1);
    expect(compareSemver('0.2.0-beta.2', '0.2.0-beta.1')).toBe(1);

    const hashA = 'a'.repeat(64);
    const hashB = 'B'.repeat(64);
    const sums = parseSha256Sums(
      `# comment\n${hashA}  GameServerManager-0.2.1-portable.exe\n${hashB} *folder/GameServerManager-0.2.1-win-x64.zip\n`
    );
    expect(sums['GameServerManager-0.2.1-portable.exe']).toBe(hashA);
    expect(sums['GameServerManager-0.2.1-win-x64.zip']).toBe(hashB.toLowerCase());
  });

  it('selects portable vs unpacked release assets accurately', () => {
    const assets: GitHubReleaseAsset[] = [
      { name: 'GameServerManager-0.2.1-portable.exe', size: 100, downloadUrl: 'u1', apiUrl: 'a1' },
      { name: 'GameServerManager-0.2.1-win-x64.zip', size: 200, downloadUrl: 'u2', apiUrl: 'a2' },
      { name: 'SHA256SUMS.txt', size: 50, downloadUrl: 'u3', apiUrl: 'a3' },
    ];

    const portablePick = selectReleaseAsset(assets, 'portable');
    expect(portablePick.asset?.name).toBe('GameServerManager-0.2.1-portable.exe');
    expect(portablePick.sha256Asset?.name).toBe('SHA256SUMS.txt');

    const unpackedPick = selectReleaseAsset(assets, 'unpacked');
    expect(unpackedPick.asset?.name).toBe('GameServerManager-0.2.1-win-x64.zip');
  });

  it('checks updates, handles skipped versions, and explains private repo 404', async () => {
    const dir = makeTempDir('gsm-updater-check-');
    const stateFile = path.join(dir, 'updater-state.json');
    const updater = new AppUpdater({ repo: 'QWQOUOT485/game-server-manager', stateFilePath: stateFile });

    const releasePayload = {
      tag_name: 'v0.3.0',
      name: 'Game Server Manager v0.3.0',
      body: '新增自動更新功能',
      html_url: 'https://github.com/QWQOUOT485/game-server-manager/releases/tag/v0.3.0',
      assets: [
        {
          name: 'GameServerManager-0.3.0-portable.exe',
          size: 12,
          browser_download_url: 'https://example.com/portable.exe',
          url: 'https://api.github.com/repos/QWQOUOT485/game-server-manager/releases/assets/1',
        },
      ],
    };

    const okFetch = (async () =>
      new Response(JSON.stringify(releasePayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const checkNew = await updater.checkForUpdates({
      currentVersion: '0.2.0',
      installMode: 'portable',
      fetchImpl: okFetch,
    });
    expect(checkNew.hasUpdate).toBe(true);
    expect(checkNew.latestVersion).toBe('0.3.0');
    expect(checkNew.asset?.name).toBe('GameServerManager-0.3.0-portable.exe');

    const checkSame = await updater.checkForUpdates({
      currentVersion: '0.3.0',
      installMode: 'portable',
      fetchImpl: okFetch,
    });
    expect(checkSame.hasUpdate).toBe(false);

    updater.skipVersion('0.3.0');
    const checkSkipped = await updater.checkForUpdates({
      currentVersion: '0.2.0',
      installMode: 'portable',
      includeSkipped: false,
      fetchImpl: okFetch,
    });
    expect(checkSkipped.hasUpdate).toBe(false);
    expect(checkSkipped.skipped).toBe(true);

    const notFoundFetch = (async () =>
      new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })) as typeof fetch;
    await expect(
      updater.checkForUpdates({
        currentVersion: '0.2.0',
        installMode: 'portable',
        fetchImpl: notFoundFetch,
      })
    ).rejects.toThrow('GITHUB_UPDATE_TOKEN');
  });

  it('downloads release assets with private token auth and enforces SHA-256 verification', async () => {
    const dir = makeTempDir('gsm-updater-dl-');
    const updater = new AppUpdater({ repo: 'QWQOUOT485/game-server-manager', token: 'ghp_secret' });

    const binaryPayload = Buffer.from('FAKE-EXE-BINARY-CONTENT-v0.3.0', 'utf-8');
    const validSha = crypto.createHash('sha256').update(binaryPayload).digest('hex');

    const check = await updater.checkForUpdates({
      currentVersion: '0.2.0',
      installMode: 'portable',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v0.3.0',
            assets: [
              {
                name: 'GameServerManager-0.3.0-portable.exe',
                size: binaryPayload.length,
                browser_download_url: 'https://github.com/dl/portable.exe',
                url: 'https://api.github.com/repos/QWQOUOT485/game-server-manager/releases/assets/10',
              },
              {
                name: 'SHA256SUMS.txt',
                size: 100,
                browser_download_url: 'https://github.com/dl/SHA256SUMS.txt',
                url: 'https://api.github.com/repos/QWQOUOT485/game-server-manager/releases/assets/11',
              },
            ],
          }),
          { status: 200 }
        )) as typeof fetch,
    });

    const authHeadersSeen: Array<Record<string, string>> = [];
    const progressStages: string[] = [];

    const validDownloadFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      authHeadersSeen.push((init?.headers as Record<string, string>) || {});
      if (url.endsWith('/assets/10')) {
        return new Response(binaryPayload, {
          status: 200,
          headers: { 'content-length': String(binaryPayload.length) },
        });
      }
      return new Response(`${validSha}  GameServerManager-0.3.0-portable.exe\n`, { status: 200 });
    }) as typeof fetch;

    const downloaded = await updater.downloadUpdateAsset(
      check,
      path.join(dir, 'ok'),
      (evt) => progressStages.push(evt.stage),
      validDownloadFetch
    );
    expect(downloaded.sha256).toBe(validSha);
    expect(downloaded.verifiedWithSums).toBe(true);
    expect(fs.existsSync(downloaded.filePath)).toBe(true);
    expect(progressStages).toContain('downloading');
    expect(progressStages).toContain('verifying');
    expect(progressStages).toContain('ready');
    expect(authHeadersSeen[0]?.Authorization).toBe('Bearer ghp_secret');
    expect(authHeadersSeen[0]?.Accept).toBe('application/octet-stream');

    const badSumFetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/assets/10')) {
        return new Response(binaryPayload, { status: 200 });
      }
      return new Response(`${'0'.repeat(64)}  GameServerManager-0.3.0-portable.exe\n`, { status: 200 });
    }) as typeof fetch;

    const badDir = path.join(dir, 'bad');
    await expect(
      updater.downloadUpdateAsset(check, badDir, undefined, badSumFetch)
    ).rejects.toThrow('SHA-256 校驗失敗');
    expect(fs.existsSync(path.join(badDir, 'GameServerManager-0.3.0-portable.exe'))).toBe(false);
  });

  it('builds safe Windows self-replacement scripts for portable and unpacked modes', () => {
    const portableScript = buildWindowsUpdateScript({
      pid: 12345,
      installMode: 'portable',
      downloadedFile: "C:\\Temp\\Bob's Folder\\new.exe",
      targetPath: 'D:\\Apps\\GameServerManager-0.2.0-portable.exe',
      relaunchExe: 'D:\\Apps\\GameServerManager-0.2.0-portable.exe',
      workDir: 'C:\\Temp\\upd',
    });
    expect(portableScript).toContain('$targetPid = 12345');
    expect(portableScript).toContain("Bob''s Folder");
    expect(portableScript).toContain('Start-Process -FilePath $relaunchExe');

    const unpackedScript = buildWindowsUpdateScript({
      pid: 54321,
      installMode: 'unpacked',
      downloadedFile: 'C:\\Temp\\update.zip',
      targetPath: 'D:\\Apps\\win-unpacked',
      relaunchExe: 'D:\\Apps\\win-unpacked\\Game Server Manager.exe',
      workDir: 'C:\\Temp\\upd2',
    });
    expect(unpackedScript).toContain('Expand-Archive');
    expect(unpackedScript).toContain('"gsm-data"');
    expect(unpackedScript).toContain('".env"');
    expect(unpackedScript).toContain('"profiles"');
  });
});
