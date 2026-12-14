import { execFileSync, spawnSync } from 'node:child_process';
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
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore transient Windows lock from detached updater cleanup
    }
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

    const dualAssets: GitHubReleaseAsset[] = [
      { name: 'GameServerManager-0.5.1-win-x64.zip', size: 200, downloadUrl: 'm1', apiUrl: 'ma1' },
      { name: 'GSM-Agent-0.5.1-win-x64.zip', size: 180, downloadUrl: 'a1', apiUrl: 'aa1' },
      { name: 'SHA256SUMS.txt', size: 50, downloadUrl: 's1', apiUrl: 'sa1' },
    ];
    expect(selectReleaseAsset(dualAssets, 'unpacked', 'GameServerManager').asset?.name).toBe(
      'GameServerManager-0.5.1-win-x64.zip'
    );
    expect(selectReleaseAsset(dualAssets, 'unpacked', 'GSM-Agent').asset?.name).toBe(
      'GSM-Agent-0.5.1-win-x64.zip'
    );

    // unpacked mode must NOT fall back to a portable .exe asset
    const exeOnlyAssets: GitHubReleaseAsset[] = [
      { name: 'GameServerManager-0.5.3-portable.exe', size: 100, downloadUrl: 'p1', apiUrl: 'pa1' },
    ];
    expect(selectReleaseAsset(exeOnlyAssets, 'unpacked').asset).toBeUndefined();

    // BUG-06: GSM-Agent must NOT fall back to Master zip when GSM-Agent zip is missing
    const masterOnlyAssets: GitHubReleaseAsset[] = [
      { name: 'GameServerManager-0.7.0-win-x64.zip', size: 200, downloadUrl: 'm2', apiUrl: 'ma2' },
    ];
    expect(selectReleaseAsset(masterOnlyAssets, 'unpacked', 'GSM-Agent').asset).toBeUndefined();

    expect(compareSemver('1.2.3+build.1', '1.2.3+build.2')).toBe(0);
    expect(compareSemver('1.2.3-rc.1+exp', '1.2.3')).toBe(-1);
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
      runningExeDir: 'C:\\Users\\test\\AppData\\Local\\Temp\\nsis-unpacked',
      workDir: 'C:\\Temp\\upd',
    });
    expect(portableScript).toContain('$targetPid = 12345');
    expect(portableScript).toContain("Bob''s Folder");
    expect(portableScript).toContain('gsm-last-update.log');
    expect(portableScript).toContain('Set-Location $env:TEMP');
    expect(portableScript).toContain('GSM-AppUpdater-Lock-');
    expect(portableScript).toContain('Unblock-File');

    const agentScript = buildWindowsUpdateScript({
      pid: 999998,
      installMode: 'unpacked',
      downloadedFile: 'C:\\tmp\\agent.zip',
      targetPath: 'C:\\Apps\\Agent',
      relaunchExe: 'C:\\Apps\\Agent\\GSM Agent.exe',
      workDir: 'C:\\tmp\\upd-agent',
      logFileName: 'gsm-last-update-agent.log',
    });
    expect(agentScript).toContain('gsm-last-update-agent.log');
    expect(agentScript).toContain('rollbackDir');
    expect(agentScript).not.toContain(portableScript.match(/GSM-AppUpdater-Lock-[a-f0-9]+/)?.[0] ?? 'NONE');
    expect(portableScript).toContain('WScript.Shell');
    expect(portableScript).toContain('nsis-unpacked');
    expect(portableScript).toContain('Start-Process -FilePath $exe');

    const unpackedScript = buildWindowsUpdateScript({
      pid: 54321,
      installMode: 'unpacked',
      downloadedFile: 'C:\\Temp\\update.zip',
      targetPath: 'D:\\Apps\\win-unpacked',
      relaunchExe: 'D:\\Apps\\win-unpacked\\GSM Agent.exe',
      workDir: 'C:\\Temp\\upd2',
    });
    expect(unpackedScript).toContain('ps-started.flag');
    expect(unpackedScript).toContain('GetFileNameWithoutExtension($exe)');
    expect(unpackedScript).toContain('$targetPrefix = $targetClean + "\\"');
    expect(unpackedScript).toContain('Unblock-File');
    expect(unpackedScript).toContain('ZipFile]::OpenRead');
    expect(unpackedScript).toContain('GetFullPath');
    expect(unpackedScript).toContain('Zip Slip detected');
    expect(unpackedScript).toContain('robocopy');
    expect(unpackedScript).toContain('"gsm-data", "profiles", "backups", "data", "logs", "crash-logs"');
    expect(unpackedScript).toContain('"/XD"');
    expect(unpackedScript).toContain('"/XF", (Join-Path $targetClean ".env")');
  });

  it('rejects missing SHA256SUMS.txt by default and invalid repo strings', async () => {
    const dir = makeTempDir('gsm-upd-sec-');
    const badRepoUpdater = new AppUpdater({ repo: 'owner/repo?foo=bar' });
    await expect(
      badRepoUpdater.checkForUpdates({ currentVersion: '0.5.0', installMode: 'unpacked' })
    ).rejects.toThrow();

    const traversalRepoUpdater = new AppUpdater({ repo: 'owner/..' });
    await expect(
      traversalRepoUpdater.checkForUpdates({ currentVersion: '0.5.0', installMode: 'unpacked' })
    ).rejects.toThrow();

    const updater = new AppUpdater({ repo: 'QWQOUOT485/game-server-manager' });
    const fakeCheck = {
      hasUpdate: true,
      skipped: false,
      currentVersion: '0.5.3',
      latestVersion: '0.5.4',
      tagName: 'v0.5.4',
      releaseName: 'v0.5.4',
      releaseNotes: '',
      releaseUrl: 'https://github.com/QWQOUOT485/game-server-manager/releases/tag/v0.5.4',
      publishedAt: new Date().toISOString(),
      installMode: 'unpacked' as const,
      asset: {
        name: 'GameServerManager-0.5.4-win-x64.zip',
        size: 4,
        downloadUrl: 'https://example.com/a.zip',
        apiUrl: 'https://example.com/a.zip',
      },
      checkedAt: new Date().toISOString(),
    };
    const fakeFetch = (async () => new Response('data', { status: 200 })) as typeof fetch;
    await expect(updater.downloadUpdateAsset(fakeCheck, dir, undefined, fakeFetch)).rejects.toThrow(
      'SHA256SUMS.txt'
    );
  });

  if (process.platform === 'win32') {
    it('executes unpacked Windows update end-to-end without nesting folders and preserves user data', () => {
      const root = makeTempDir('gsm-e2e-unpacked-');
      const targetDir = path.join(root, 'win-unpacked');
      const workDir = path.join(root, 'work');
      const srcNewDir = path.join(root, 'src-new');
      fs.mkdirSync(path.join(targetDir, 'resources'), { recursive: true });
      fs.mkdirSync(path.join(targetDir, 'gsm-data'), { recursive: true });
      fs.mkdirSync(path.join(srcNewDir, 'resources'), { recursive: true });
      fs.mkdirSync(workDir, { recursive: true });

      // Existing v0.2.1 files & private user data
      fs.writeFileSync(path.join(targetDir, 'resources', 'app.asar'), 'OLD-ASAR-0.2.1');
      fs.writeFileSync(path.join(targetDir, '.env'), 'DISCORD_TOKEN=secret');
      fs.writeFileSync(path.join(targetDir, 'gsm-data', 'keep.txt'), 'user-save');

      // New v0.3.0 zip payload
      fs.writeFileSync(path.join(srcNewDir, 'resources', 'app.asar'), 'NEW-ASAR-0.3.0');
      const relaunchCmd = path.join(targetDir, 'relaunch-marker.cmd');
      const markerOut = path.join(root, 'relaunched-unpacked.txt');
      const relaunchScriptContent = `@echo off\r\necho RELAUNCHED > "${markerOut}"\r\n`;
      fs.writeFileSync(relaunchCmd, relaunchScriptContent);
      fs.writeFileSync(path.join(srcNewDir, 'relaunch-marker.cmd'), relaunchScriptContent);

      const zipPath = path.join(workDir, 'update.zip');
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path '${srcNewDir}\\*' -DestinationPath '${zipPath}' -Force`,
        ],
        { stdio: 'pipe' }
      );

      const ps1 = path.join(workDir, 'apply-update.ps1');
      const content = buildWindowsUpdateScript({
        pid: 999999,
        installMode: 'unpacked',
        downloadedFile: zipPath,
        targetPath: targetDir,
        relaunchExe: relaunchCmd,
        workDir,
      });
      fs.writeFileSync(ps1, `\uFEFF${content}`, 'utf-8');

      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1],
        { encoding: 'utf-8', timeout: 30_000 }
      );
      expect(res.status).toBe(0);
      expect(fs.readFileSync(path.join(targetDir, 'resources', 'app.asar'), 'utf-8')).toBe('NEW-ASAR-0.3.0');
      expect(fs.existsSync(path.join(targetDir, 'resources', 'resources'))).toBe(false);
      expect(fs.readFileSync(path.join(targetDir, '.env'), 'utf-8')).toBe('DISCORD_TOKEN=secret');
      expect(fs.readFileSync(path.join(targetDir, 'gsm-data', 'keep.txt'), 'utf-8')).toBe('user-save');
      expect(fs.existsSync(markerOut)).toBe(true);
    });

    it('executes portable Windows update end-to-end and relaunches', () => {
      const root = makeTempDir('gsm-e2e-portable-');
      const workDir = path.join(root, 'work');
      fs.mkdirSync(workDir, { recursive: true });

      const targetExe = path.join(root, 'GameServerManager-portable.exe');
      const downloadedExe = path.join(workDir, 'GameServerManager-0.3.0-portable.exe');
      const markerOut = path.join(root, 'relaunched-portable.txt');
      const relaunchCmd = path.join(root, 'relaunch-marker.cmd');

      fs.writeFileSync(targetExe, 'OLD-PORTABLE-BINARY');
      fs.writeFileSync(downloadedExe, 'NEW-PORTABLE-BINARY-v0.3.0');
      fs.writeFileSync(relaunchCmd, `@echo off\r\necho OK > "${markerOut}"\r\n`);

      const ps1 = path.join(workDir, 'apply-update.ps1');
      const content = buildWindowsUpdateScript({
        pid: 999999,
        installMode: 'portable',
        downloadedFile: downloadedExe,
        targetPath: targetExe,
        relaunchExe: relaunchCmd,
        workDir,
      });
      fs.writeFileSync(ps1, `\uFEFF${content}`, 'utf-8');

      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1],
        { encoding: 'utf-8', timeout: 30_000 }
      );
      expect(res.status).toBe(0);
      expect(fs.readFileSync(targetExe, 'utf-8')).toBe('NEW-PORTABLE-BINARY-v0.3.0');
      expect(fs.existsSync(`${targetExe}.bak`)).toBe(false);
      expect(fs.existsSync(markerOut)).toBe(true);
    });

    it('launches detached updater helper reliably via UTF-16 wscript.exe', async () => {
      const root = makeTempDir('gsm-e2e-wscript-');
      const workDir = path.join(root, 'work');
      fs.mkdirSync(workDir, { recursive: true });

      const targetExe = path.join(root, 'GameServerManager-portable.exe');
      const downloadedExe = path.join(workDir, 'GameServerManager-0.4.2-portable.exe');
      const markerOut = path.join(root, 'relaunched-wscript.txt');
      const relaunchCmd = path.join(root, 'relaunch-marker.cmd');
      const logFile = path.join(os.tmpdir(), 'gsm-last-update.log');

      fs.writeFileSync(targetExe, 'OLD-WSCRIPT-BINARY');
      fs.writeFileSync(downloadedExe, 'NEW-WSCRIPT-BINARY-v0.4.2');
      fs.writeFileSync(relaunchCmd, `@echo off\r\necho OK > "${markerOut}"\r\n`);
      fs.writeFileSync(logFile, '=== wscript test start ===\r\n', 'utf-8');

      const updater = new AppUpdater({ repo: 'QWQOUOT485/game-server-manager' });
      const scriptPath = updater.spawnWindowsUpdateHelper({
        pid: 999999,
        installMode: 'portable',
        downloadedFile: downloadedExe,
        targetPath: targetExe,
        relaunchExe: relaunchCmd,
        workDir,
      });
      expect(fs.existsSync(scriptPath)).toBe(true);
      expect(fs.existsSync(path.join(workDir, 'launch-update.vbs'))).toBe(true);

      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf-8') : '';
        if (fs.existsSync(markerOut) && logText.includes('[PS] Portable update finished')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      expect(fs.existsSync(markerOut)).toBe(true);
      expect(fs.readFileSync(targetExe, 'utf-8')).toBe('NEW-WSCRIPT-BINARY-v0.4.2');
      expect(fs.readFileSync(logFile, 'utf-8')).toContain('[PS] Portable update finished');
    }, 20_000);

    it('verifies background updater startup via spawnAndVerifyWindowsUpdateHelper for unpacked Agent zip', async () => {
      const root = makeTempDir('gsm-e2e-agent-verify-');
      const targetDir = path.join(root, 'win-unpacked');
      const workDir = path.join(root, 'work');
      const srcNewDir = path.join(root, 'src-new');
      fs.mkdirSync(path.join(targetDir, 'resources'), { recursive: true });
      fs.mkdirSync(path.join(targetDir, 'gsm-data'), { recursive: true });
      fs.mkdirSync(path.join(srcNewDir, 'resources'), { recursive: true });
      fs.mkdirSync(workDir, { recursive: true });

      fs.writeFileSync(path.join(targetDir, 'resources', 'app.asar'), 'OLD-AGENT-0.5.0');
      fs.writeFileSync(path.join(targetDir, 'gsm-data', 'keep.txt'), 'agent-data');
      fs.writeFileSync(path.join(srcNewDir, 'resources', 'app.asar'), 'NEW-AGENT-0.5.2');
      const relaunchCmd = path.join(targetDir, 'relaunch-agent.cmd');
      const markerOut = path.join(root, 'relaunched-agent.txt');
      const cmdContent = `@echo off\r\necho AGENT_OK > "${markerOut}"\r\n`;
      fs.writeFileSync(relaunchCmd, cmdContent);
      fs.writeFileSync(path.join(srcNewDir, 'relaunch-agent.cmd'), cmdContent);

      const zipPath = path.join(workDir, 'GSM-Agent-0.5.2-win-x64.zip');
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path '${srcNewDir}\\*' -DestinationPath '${zipPath}' -Force`,
        ],
        { stdio: 'pipe' }
      );

      const updater = new AppUpdater({ repo: 'QWQOUOT485/game-server-manager', assetPrefix: 'GSM-Agent' });
      const { scriptPath, launcher } = await updater.spawnAndVerifyWindowsUpdateHelper({
        pid: 999999,
        installMode: 'unpacked',
        downloadedFile: zipPath,
        targetPath: targetDir,
        relaunchExe: relaunchCmd,
        runningExeDir: targetDir,
        workDir,
      });
      expect(fs.existsSync(scriptPath)).toBe(true);
      expect(['wscript', 'powershell', 'cmd']).toContain(launcher);

      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (
          fs.existsSync(markerOut) &&
          fs.readFileSync(path.join(targetDir, 'resources', 'app.asar'), 'utf-8') === 'NEW-AGENT-0.5.2'
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      expect(fs.existsSync(markerOut)).toBe(true);
      expect(fs.readFileSync(path.join(targetDir, 'resources', 'app.asar'), 'utf-8')).toBe('NEW-AGENT-0.5.2');
      expect(fs.readFileSync(path.join(targetDir, 'gsm-data', 'keep.txt'), 'utf-8')).toBe('agent-data');
    }, 25_000);
  }
});
