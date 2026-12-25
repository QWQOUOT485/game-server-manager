import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type InstallMode = 'portable' | 'unpacked' | 'dev';

export interface GitHubReleaseAsset {
  name: string;
  size: number;
  downloadUrl: string;
  apiUrl: string;
  contentType?: string;
}

export interface UpdateCheckResult {
  hasUpdate: boolean;
  skipped: boolean;
  currentVersion: string;
  latestVersion: string;
  tagName: string;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  publishedAt: string;
  installMode: InstallMode;
  asset?: GitHubReleaseAsset;
  sha256Asset?: GitHubReleaseAsset;
  checkedAt: string;
}

export interface UpdateProgressEvent {
  stage: 'downloading' | 'verifying' | 'ready' | 'installing' | 'error';
  percent: number;
  transferredBytes: number;
  totalBytes: number;
  message?: string;
}

export interface DownloadedUpdateInfo {
  version: string;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  verifiedWithSums: boolean;
  installMode: InstallMode;
}

export interface WindowsUpdateScriptOptions {
  pid: number;
  installMode: 'portable' | 'unpacked';
  downloadedFile: string;
  targetPath: string;
  relaunchExe: string;
  runningExeDir?: string;
  workDir: string;
  logFileName?: string;
}

export function cleanupStaleUpdateWorkDirs(updatesRootDir: string, maxAgeMs = 24 * 3600_000): number {
  let removed = 0;
  try {
    if (!fs.existsSync(updatesRootDir)) return 0;
    const cutoff = Date.now() - maxAgeMs;
    for (const entry of fs.readdirSync(updatesRootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('upd-')) continue;
      const fullPath = path.join(updatesRootDir, entry.name);
      try {
        const st = fs.statSync(fullPath);
        if (st.mtimeMs < cutoff) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // ignore individual cleanup errors
      }
    }
  } catch {
    // ignore
  }
  return removed;
}

export interface AppUpdaterOptions {
  repo: string;
  token?: string;
  stateFilePath?: string;
  assetPrefix?: string;
}

interface PersistedUpdaterState {
  skippedVersion?: string;
  lastCheckedAt?: string;
}

interface GitHubReleaseApiAsset {
  name?: string;
  size?: number;
  browser_download_url?: string;
  url?: string;
  content_type?: string;
}

interface GitHubReleaseApiResponse {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  assets?: GitHubReleaseApiAsset[];
  message?: string;
}

export type FetchLike = typeof fetch;

const DEFAULT_USER_AGENT = 'GameServerManager-Updater/1.0';

function parseSemverParts(raw: string): { major: number; minor: number; patch: number; pre: string[] } {
  const withoutBuild = String(raw || '').trim().replace(/^v/i, '').split('+', 1)[0] ?? '';
  const dashIdx = withoutBuild.indexOf('-');
  const corePart = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const prePart = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : '';
  const nums = corePart.split('.').map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  return {
    major: nums[0] ?? 0,
    minor: nums[1] ?? 0,
    patch: nums[2] ?? 0,
    pre: prePart ? prePart.split('.').filter(Boolean) : [],
  };
}

/**
 * Compare two semver strings: returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  if (pa.pre.length === 0 && pb.pre.length > 0) return 1;
  if (pa.pre.length > 0 && pb.pre.length === 0) return -1;

  const maxLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1;
    }
  }
  return 0;
}

export function parseSha256Sums(content: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (match?.[1] && match[2]) {
      map[path.basename(match[2].trim())] = match[1].toLowerCase();
    }
  }
  return map;
}

export function selectReleaseAsset(
  assets: GitHubReleaseAsset[],
  installMode: InstallMode,
  assetPrefix = 'GameServerManager'
): { asset?: GitHubReleaseAsset; sha256Asset?: GitHubReleaseAsset } {
  const sha256Asset = assets.find((a) => a.name.toLowerCase() === 'sha256sums.txt');
  const escaped = assetPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefixedZipRe = new RegExp(`^${escaped}-.*-win-x64\\.zip$`, 'i');
  const prefixedPortableRe = new RegExp(`^${escaped}-.*-portable\\.exe$`, 'i');

  const strictPrefixedOnly = assetPrefix !== 'GameServerManager';
  const isAgentAsset = (name: string) => /^GSM-Agent-/i.test(name);
  const unpackedAsset =
    assets.find((a) => prefixedZipRe.test(a.name)) ??
    (strictPrefixedOnly
      ? undefined
      : assets.find((a) => /-win-x64\.zip$/i.test(a.name) && !isAgentAsset(a.name)) ??
        assets.find((a) => /\.zip$/i.test(a.name) && !isAgentAsset(a.name)));
  const portableAsset =
    assets.find((a) => prefixedPortableRe.test(a.name)) ??
    (strictPrefixedOnly
      ? undefined
      : assets.find((a) => /-portable\.exe$/i.test(a.name) && !isAgentAsset(a.name)) ??
        assets.find((a) => /\.exe$/i.test(a.name) && !isAgentAsset(a.name)));

  if (installMode === 'unpacked') {
    return { asset: unpackedAsset, sha256Asset };
  }
  return { asset: portableAsset ?? unpackedAsset, sha256Asset };
}

function escapePsSingle(value: string): string {
  return String(value).replace(/[\r\n]/g, '').replace(/'/g, "''");
}

function buildCleanUpdaterEnv(): NodeJS.ProcessEnv {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  return cleanEnv;
}

function resolveWindowsUpdaterBinaries(): { psExe: string; wscriptExe: string } {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const systemPs = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const systemWscript = path.join(sysRoot, 'System32', 'wscript.exe');
  return {
    psExe: fs.existsSync(systemPs) ? systemPs : 'powershell.exe',
    wscriptExe: fs.existsSync(systemWscript) ? systemWscript : 'wscript.exe',
  };
}

function appendUpdaterLog(msg: string, logFileName = 'gsm-last-update.log'): void {
  try {
    const safeName = path.basename(logFileName || 'gsm-last-update.log');
    const logFile = path.join(os.tmpdir(), safeName);
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] [Node] ${msg}\r\n`, 'utf-8');
  } catch {
    // ignore log error
  }
}

export function buildWindowsUpdateScript(opts: WindowsUpdateScriptOptions): string {
  const safePid = Number.isInteger(opts.pid) && opts.pid > 0 ? opts.pid : 0;
  const targetPs = escapePsSingle(opts.targetPath.replace(/[\\/]+$/, ''));
  const downloadedPs = escapePsSingle(opts.downloadedFile);
  const relaunchPs = escapePsSingle(opts.relaunchExe);
  const runningDirPs = escapePsSingle((opts.runningExeDir || '').replace(/[\\/]+$/, ''));
  const workDirPs = escapePsSingle(opts.workDir.replace(/[\\/]+$/, ''));
  const logFileNamePs = escapePsSingle(path.basename(opts.logFileName || 'gsm-last-update.log'));
  const targetHash = crypto
    .createHash('sha256')
    .update(opts.targetPath.toLowerCase(), 'utf-8')
    .digest('hex')
    .slice(0, 12);
  const mutexName = `Global\\GSM-AppUpdater-Lock-${targetHash}`;

  const sharedHeader = [
    "$ErrorActionPreference = 'Stop'",
    'try { Set-Location $env:TEMP } catch {}',
    `$targetPid = ${safePid}`,
    `$relaunchExe = '${relaunchPs}'`,
    `$runningExeDir = '${runningDirPs}'`,
    `$workDir = '${workDirPs}'`,
    `$logFile = Join-Path $env:TEMP '${logFileNamePs}'`,
    "$startedFlag = Join-Path $workDir 'ps-started.flag'",
    'try { Set-Content -LiteralPath $startedFlag -Value $PID -ErrorAction SilentlyContinue } catch {}',
    'function Write-UpdLog([string]$msg) { Add-Content -LiteralPath $logFile -Value ("[" + (Get-Date -Format "s") + "] [PS] " + $msg) -ErrorAction SilentlyContinue }',
    `$mutex = New-Object System.Threading.Mutex($false, "${mutexName}")`,
    '$hasLock = $false',
    'try { $hasLock = $mutex.WaitOne(0, $false) } catch [System.Threading.AbandonedMutexException] { $hasLock = $true } catch { $hasLock = $true }',
    'if (-not $hasLock) {',
    `  Write-UpdLog "Another updater instance already holds ${mutexName}; exiting duplicate PID=$PID"`,
    '  exit 0',
    '}',
    'Write-UpdLog "=== PowerShell updater started (PID=$PID) ==="',
    'function Invoke-Relaunch([string]$exe, [string]$wd) {',
    '  Start-Sleep -Milliseconds 1200',
    '  Unblock-File -LiteralPath $exe -ErrorAction SilentlyContinue',
    '  $expectedProcName = [System.IO.Path]::GetFileNameWithoutExtension($exe)',
    '  Write-UpdLog "Relaunching: $exe (cwd=$wd procName=$expectedProcName)"',
    '  $launched = $false',
    '  try {',
    '    $shell = New-Object -ComObject WScript.Shell',
    '    $shell.CurrentDirectory = $wd',
    '    [void]$shell.Run((' + "'\"' + $exe + '\"'" + '), 1, $false)',
    '    $launched = $true',
    '    Write-UpdLog "Relaunch invoked via WScript.Shell"',
    '  } catch {',
    '    Write-UpdLog ("WScript.Shell relaunch failed: " + $_.Exception.Message)',
    '  }',
    '  if (-not $launched) {',
    '    try {',
    '      $p = Start-Process -FilePath $exe -WorkingDirectory $wd -WindowStyle Normal -PassThru',
    '      $launched = $true',
    '      Write-UpdLog ("Relaunch started via Start-Process PID=" + $p.Id)',
    '    } catch {',
    '      Write-UpdLog ("Start-Process fallback via cmd.exe: " + $_.Exception.Message)',
    '      Start-Process -FilePath "cmd.exe" -ArgumentList (\'/d /c start "" "\' + $exe + \'"\') -WorkingDirectory $wd -WindowStyle Hidden',
    '    }',
    '  }',
    '  if ($exe.EndsWith(".exe", [System.StringComparison]::OrdinalIgnoreCase)) {',
    '    Start-Sleep -Milliseconds 2500',
    '    $alive = Get-Process -ErrorAction SilentlyContinue | Where-Object { ($_.Path -and $_.Path.Equals($exe, [System.StringComparison]::OrdinalIgnoreCase)) -or ($expectedProcName -and $_.ProcessName -eq $expectedProcName) }',
    '    if (-not $alive) {',
    '      Write-UpdLog "Target process not detected after 2.5s; retrying relaunch via Start-Process"',
    '      try {',
    '        $p2 = Start-Process -FilePath $exe -WorkingDirectory $wd -WindowStyle Normal -PassThru',
    '        Write-UpdLog ("Retry relaunch started PID=" + $p2.Id)',
    '      } catch {',
    '        Write-UpdLog ("Retry relaunch failed: " + $_.Exception.Message)',
    '      }',
    '    } else {',
    '      Write-UpdLog "Relaunch verified alive"',
    '    }',
    '  }',
    '}',
  ];

  if (opts.installMode === 'portable') {
    return [
      ...sharedHeader,
      `$targetExe = '${targetPs}'`,
      `$downloadedExe = '${downloadedPs}'`,
      '$bakExe = "$targetExe.bak"',
      '',
      'try {',
      '  Write-UpdLog "Portable update target=$targetExe src=$downloadedExe pid=$targetPid runningDir=$runningExeDir"',
      '  for ($i = 0; $i -lt 90; $i++) {',
      '    $mainAlive = Get-Process -Id $targetPid -ErrorAction SilentlyContinue',
      '    $stubAlive = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $targetExe }',
      '    $childAlive = if ($runningExeDir) { Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($runningExeDir, [System.StringComparison]::OrdinalIgnoreCase) } } else { $null }',
      '    if (-not $mainAlive -and -not $stubAlive -and -not $childAlive) { break }',
      '    Start-Sleep -Milliseconds 500',
      '  }',
      '  Start-Sleep -Milliseconds 600',
      '',
      '  $bakCreated = $false',
      '  if (Test-Path -LiteralPath $targetExe) {',
      '    for ($r = 0; $r -lt 20; $r++) {',
      '      try {',
      '        Move-Item -LiteralPath $targetExe -Destination $bakExe -Force',
      '        $bakCreated = $true',
      '        break',
      '      } catch {',
      '        Start-Sleep -Milliseconds 500',
      '      }',
      '    }',
      '    if (-not $bakCreated) {',
      '      Copy-Item -LiteralPath $targetExe -Destination $bakExe -Force -ErrorAction SilentlyContinue',
      '    }',
      '  }',
      '',
      '  $copied = $false',
      '  for ($retry = 0; $retry -lt 30; $retry++) {',
      '    try {',
      '      Copy-Item -LiteralPath $downloadedExe -Destination $targetExe -Force',
      '      $srcSize = (Get-Item -LiteralPath $downloadedExe).Length',
      '      $dstSize = (Get-Item -LiteralPath $targetExe).Length',
      '      if ($srcSize -eq $dstSize -and $dstSize -gt 0) {',
      '        $copied = $true',
      '        break',
      '      }',
      '    } catch {',
      '      Write-UpdLog ("Copy retry " + $retry + ": " + $_.Exception.Message)',
      '      Start-Sleep -Milliseconds 500',
      '    }',
      '  }',
      '',
      '  if (-not $copied) {',
      '    Write-UpdLog "Copy failed; restoring backup"',
      '    if (Test-Path -LiteralPath $bakExe) {',
      '      Move-Item -LiteralPath $bakExe -Destination $targetExe -Force -ErrorAction SilentlyContinue',
      '    }',
      '    exit 1',
      '  }',
      '',
      '  Remove-Item -LiteralPath $bakExe -Force -ErrorAction SilentlyContinue',
      '  Unblock-File -LiteralPath $targetExe -ErrorAction SilentlyContinue',
      '  $launchDir = Split-Path -Parent $relaunchExe',
      '  Invoke-Relaunch $relaunchExe $launchDir',
      '  Start-Sleep -Milliseconds 500',
      '  Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue',
      '  Write-UpdLog "Portable update finished"',
      '} catch {',
      '  Write-UpdLog ("FATAL: " + $_.Exception.Message)',
      '  exit 1',
      '}',
      '',
    ].join('\r\n');
  }

  return [
    ...sharedHeader,
    `$targetDir = '${targetPs}'`,
    `$zipFile = '${downloadedPs}'`,
    '$extractDir = Join-Path $workDir "extracted"',
    '$targetClean = $targetDir.TrimEnd("\\")',
    '$targetPrefix = $targetClean + "\\"',
    '',
    'try {',
    '  Write-UpdLog "Unpacked update targetDir=$targetClean zip=$zipFile pid=$targetPid"',
    '  for ($i = 0; $i -lt 20; $i++) {',
    '    $mainAlive = Get-Process -Id $targetPid -ErrorAction SilentlyContinue',
    '    $treeAlive = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($targetPrefix, [System.StringComparison]::OrdinalIgnoreCase) }',
    '    if (-not $mainAlive -and -not $treeAlive) { break }',
    '    Start-Sleep -Milliseconds 500',
    '  }',
    '  $staleMain = Get-Process -Id $targetPid -ErrorAction SilentlyContinue',
    '  $staleTree = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($targetPrefix, [System.StringComparison]::OrdinalIgnoreCase) })',
    '  if ($staleMain -or $staleTree.Count -gt 0) {',
    '    $stalePids = @()',
    '    if ($staleMain) { $stalePids += $staleMain.Id }',
    '    foreach ($sp in $staleTree) { if ($stalePids -notcontains $sp.Id) { $stalePids += $sp.Id } }',
    '    Write-UpdLog ("Force-stopping leftover processes locking targetDir: " + ($stalePids -join ", "))',
    '    foreach ($spid in $stalePids) { Stop-Process -Id $spid -Force -ErrorAction SilentlyContinue }',
    '    Start-Sleep -Milliseconds 1000',
    '  }',
    '  Start-Sleep -Milliseconds 400',
    '',
    '  Unblock-File -LiteralPath $zipFile -ErrorAction SilentlyContinue',
    '  if (Test-Path -LiteralPath $extractDir) {',
    '    Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue',
    '  }',
    '  Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '  $extractClean = $extractDir.TrimEnd("\\")',
    '  $extractPrefix = $extractClean + "\\"',
    '  New-Item -ItemType Directory -Path $extractClean -Force | Out-Null',
    '  $zipArchive = [System.IO.Compression.ZipFile]::OpenRead($zipFile)',
    '  try {',
    '    foreach ($entry in $zipArchive.Entries) {',
    '      $destPath = [System.IO.Path]::GetFullPath((Join-Path $extractClean $entry.FullName))',
    '      if (-not $destPath.StartsWith($extractPrefix, [System.StringComparison]::OrdinalIgnoreCase) -and -not $destPath.Equals($extractClean, [System.StringComparison]::OrdinalIgnoreCase)) {',
    '        throw ("FATAL: Zip Slip detected for entry " + $entry.FullName)',
    '      }',
    '      if ([string]::IsNullOrEmpty($entry.Name)) {',
    '        New-Item -ItemType Directory -Path $destPath -Force | Out-Null',
    '      } else {',
    '        $parentDir = Split-Path -Parent $destPath',
    '        if ($parentDir -and -not (Test-Path -LiteralPath $parentDir)) { New-Item -ItemType Directory -Path $parentDir -Force | Out-Null }',
    '        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destPath, $true)',
    '      }',
    '    }',
    '    Write-UpdLog "Extracted update zip safely via .NET ZipFile; running robocopy"',
    '  } finally {',
    '    $zipArchive.Dispose()',
    '  }',
    '',
    '  $extractClean = $extractDir.TrimEnd("\\")',
    '  $rollbackDir = Join-Path $workDir "rollback"',
    '  if (Test-Path -LiteralPath $rollbackDir) { Remove-Item -LiteralPath $rollbackDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  New-Item -ItemType Directory -Path $rollbackDir -Force | Out-Null',
    '  $coreExeName = [System.IO.Path]::GetFileName($relaunchExe)',
    '  $oldExe = Join-Path $targetClean $coreExeName',
    '  if (Test-Path -LiteralPath $oldExe) { Copy-Item -LiteralPath $oldExe -Destination (Join-Path $rollbackDir $coreExeName) -Force -ErrorAction SilentlyContinue }',
    '  $oldAsar = Join-Path $targetClean "resources\\app.asar"',
    '  if (Test-Path -LiteralPath $oldAsar) {',
    '    New-Item -ItemType Directory -Path (Join-Path $rollbackDir "resources") -Force | Out-Null',
    '    Copy-Item -LiteralPath $oldAsar -Destination (Join-Path $rollbackDir "resources\\app.asar") -Force -ErrorAction SilentlyContinue',
    '  }',
    '',
    '  $excludeDirs = @("gsm-data", "profiles", "backups", "data", "logs", "crash-logs") | ForEach-Object { Join-Path $targetClean $_ }',
    '  $roboArgs = @($extractClean, $targetClean, "/E", "/IS", "/IT", "/R:20", "/W:1", "/NP", "/NFL", "/NDL", "/XD") + $excludeDirs + @("/XF", (Join-Path $targetClean ".env"))',
    '  $roboOut = & robocopy @roboArgs',
    '  $rc = $LASTEXITCODE',
    '  Write-UpdLog ("robocopy exit=" + $rc)',
    '  if ($rc -ge 8) {',
    '    Write-UpdLog ("robocopy output: " + ($roboOut -join " | "))',
    '    Write-UpdLog "Attempting rollback of core files..."',
    '    $rbExe = Join-Path $rollbackDir $coreExeName',
    '    if (Test-Path -LiteralPath $rbExe) { Copy-Item -LiteralPath $rbExe -Destination $oldExe -Force -ErrorAction SilentlyContinue }',
    '    $rbAsar = Join-Path $rollbackDir "resources\\app.asar"',
    '    if (Test-Path -LiteralPath $rbAsar) { Copy-Item -LiteralPath $rbAsar -Destination $oldAsar -Force -ErrorAction SilentlyContinue }',
    '    try { if (Test-Path -LiteralPath $relaunchExe) { Invoke-Relaunch $relaunchExe $targetClean } } catch {}',
    '    throw ("robocopy failed with exit code " + $rc)',
    '  }',
    '',
    '  Get-ChildItem -LiteralPath $targetClean -File -Recurse -ErrorAction SilentlyContinue | ForEach-Object { Unblock-File -LiteralPath $_.FullName -ErrorAction SilentlyContinue }',
    '  Unblock-File -LiteralPath $relaunchExe -ErrorAction SilentlyContinue',
    '  Invoke-Relaunch $relaunchExe $targetClean',
    '  Start-Sleep -Milliseconds 500',
    '  Write-UpdLog "Unpacked update finished"',
    '} catch {',
    '  Write-UpdLog ("FATAL: " + $_.Exception.Message)',
    '  exit 1',
    '} finally {',
    '  try { Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}',
    '  if ($hasLock -and $mutex) { try { $mutex.ReleaseMutex() } catch {} }',
    '}',
    '',
  ].join('\r\n');
}

export class AppUpdater {
  private repo: string;
  private token: string;
  private state: PersistedUpdaterState = {};

  constructor(private readonly options: AppUpdaterOptions) {
    this.repo = String(options.repo || '').trim();
    this.token = String(options.token || '').trim();
    this.loadState();
  }

  updateSettings(repo: string, token?: string): void {
    this.repo = String(repo || '').trim();
    this.token = String(token || '').trim();
  }

  getSkippedVersion(): string | undefined {
    return this.state.skippedVersion;
  }

  skipVersion(version: string): void {
    this.state.skippedVersion = String(version || '').trim().replace(/^v/i, '');
    this.saveState();
  }

  clearSkippedVersion(): void {
    delete this.state.skippedVersion;
    this.saveState();
  }

  private loadState(): void {
    if (!this.options.stateFilePath || !fs.existsSync(this.options.stateFilePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.stateFilePath, 'utf-8')) as PersistedUpdaterState;
      if (parsed && typeof parsed === 'object') {
        this.state = parsed;
      }
    } catch {
      this.state = {};
    }
  }

  private saveState(): void {
    if (!this.options.stateFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.options.stateFilePath), { recursive: true });
      fs.writeFileSync(this.options.stateFilePath, JSON.stringify(this.state, null, 2), 'utf-8');
    } catch {
      // ignore non-critical state write errors
    }
  }

  private buildGitHubHeaders(accept = 'application/vnd.github+json'): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: accept,
      'User-Agent': DEFAULT_USER_AGENT,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  async checkForUpdates(opts: {
    currentVersion: string;
    installMode: InstallMode;
    includeSkipped?: boolean;
    fetchImpl?: FetchLike;
  }): Promise<UpdateCheckResult> {
    if (
      !this.repo ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(this.repo) ||
      this.repo.split('/').some((seg) => seg === '.' || seg === '..')
    ) {
      throw new Error('更新倉庫格式不正確，請使用「擁有者/倉庫名」（例如 QWQOUOT485/game-server-manager）');
    }

    const fetchImpl = opts.fetchImpl ?? fetch;
    const url = `https://api.github.com/repos/${this.repo}/releases/latest`;
    const res = await fetchImpl(url, {
      headers: this.buildGitHubHeaders(),
      signal: AbortSignal.timeout(15_000),
    });

    let data: GitHubReleaseApiResponse = {};
    try {
      data = (await res.json()) as GitHubReleaseApiResponse;
    } catch {
      data = {};
    }

    if (!res.ok) {
      if (res.status === 404) {
        throw new Error(
          this.token
            ? `找不到 ${this.repo} 的 Release，請確認 Token 是否有 repo 讀取權限且已建立 Release`
            : `找不到 ${this.repo} 的公開 Release；若此為私人倉庫，請在「全域整合設定」填入 GITHUB_UPDATE_TOKEN`
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error('GitHub 更新檢查授權失敗或達連線上限，請確認 GITHUB_UPDATE_TOKEN 是否有效');
      }
      throw new Error(`檢查更新失敗 (HTTP ${res.status})：${data.message || res.statusText}`);
    }

    const tagName = String(data.tag_name || '').trim();
    const latestVersion = tagName.replace(/^v/i, '');
    const currentClean = String(opts.currentVersion || '0.0.0').trim().replace(/^v/i, '');
    const assets: GitHubReleaseAsset[] = (Array.isArray(data.assets) ? data.assets : [])
      .filter((a) => !!a.name && !!(a.browser_download_url || a.url))
      .map((a) => ({
        name: String(a.name),
        size: Number(a.size || 0),
        downloadUrl: String(a.browser_download_url || a.url),
        apiUrl: String(a.url || a.browser_download_url),
        contentType: a.content_type ? String(a.content_type) : undefined,
      }));

    const { asset, sha256Asset } = selectReleaseAsset(
      assets,
      opts.installMode,
      this.options.assetPrefix || 'GameServerManager'
    );
    const isNewer = Boolean(latestVersion) && compareSemver(latestVersion, currentClean) > 0;
    const isSkipped =
      !opts.includeSkipped &&
      Boolean(this.state.skippedVersion) &&
      compareSemver(latestVersion, this.state.skippedVersion!) === 0;

    const checkedAt = new Date().toISOString();
    this.state.lastCheckedAt = checkedAt;
    this.saveState();

    return {
      hasUpdate: isNewer && !isSkipped,
      skipped: isNewer && isSkipped,
      currentVersion: currentClean,
      latestVersion,
      tagName: tagName || `v${latestVersion}`,
      releaseName: String(data.name || tagName || `v${latestVersion}`),
      releaseNotes: String(data.body || ''),
      releaseUrl: String(data.html_url || `https://github.com/${this.repo}/releases/latest`),
      publishedAt: String(data.published_at || checkedAt),
      installMode: opts.installMode,
      asset,
      sha256Asset,
      checkedAt,
    };
  }

  private getAssetRequestTarget(asset: GitHubReleaseAsset): { url: string; headers: Record<string, string> } {
    if (this.token && asset.apiUrl) {
      return {
        url: asset.apiUrl,
        headers: this.buildGitHubHeaders('application/octet-stream'),
      };
    }
    return {
      url: asset.downloadUrl || asset.apiUrl,
      headers: { 'User-Agent': DEFAULT_USER_AGENT },
    };
  }

  async downloadUpdateAsset(
    check: UpdateCheckResult,
    destDir: string,
    onProgress?: (evt: UpdateProgressEvent) => void,
    fetchImpl: FetchLike = fetch,
    opts?: { requireSha256Sums?: boolean }
  ): Promise<DownloadedUpdateInfo> {
    if (!check.asset) {
      throw new Error('該 Release 找不到適合目前 Windows 版本的安裝檔資產');
    }

    fs.mkdirSync(destDir, { recursive: true });
    const filePath = path.join(destDir, path.basename(check.asset.name));
    const req = this.getAssetRequestTarget(check.asset);
    const controller = new AbortController();
    let stallTimer: NodeJS.Timeout | null = null;
    const armTimeout = (ms: number, reason: string) => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        controller.abort(new Error(reason));
      }, ms);
      stallTimer.unref?.();
    };
    armTimeout(30_000, '連線更新伺服器逾時 (30s)');

    let res: Response;
    try {
      res = await fetchImpl(req.url, {
        headers: req.headers,
        signal: controller.signal,
      });
    } catch (err) {
      if (stallTimer) clearTimeout(stallTimer);
      throw err;
    }
    if (!res.ok || !res.body) {
      if (stallTimer) clearTimeout(stallTimer);
      throw new Error(`下載更新檔失敗 (HTTP ${res.status})`);
    }

    const totalBytes = Number(res.headers.get('content-length') || check.asset.size || 0);
    const hash = crypto.createHash('sha256');
    let transferredBytes = 0;

    const writeStream = fs.createWriteStream(filePath);
    let streamError: Error | null = null;
    writeStream.on('error', (err) => {
      streamError = err instanceof Error ? err : new Error(String(err));
    });
    const reader = res.body.getReader();

    try {
      armTimeout(45_000, '下載更新檔逾時（連續 45 秒無新資料）');
      while (true) {
        if (streamError) throw streamError;
        const { done, value } = await reader.read();
        if (done) break;
        armTimeout(45_000, '下載更新檔逾時（連續 45 秒無新資料）');
        if (value && value.byteLength > 0) {
          hash.update(value);
          transferredBytes += value.byteLength;
          if (!writeStream.write(value)) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onErr = (err: Error) => {
                cleanup();
                reject(err);
              };
              const onClose = () => {
                cleanup();
                resolve();
              };
              const cleanup = () => {
                writeStream.off('drain', onDrain);
                writeStream.off('error', onErr);
                writeStream.off('close', onClose);
              };
              writeStream.once('drain', onDrain);
              writeStream.once('error', onErr);
              writeStream.once('close', onClose);
            });
          }
          const percent =
            totalBytes > 0 ? Math.min(99, Math.round((transferredBytes / totalBytes) * 100)) : 0;
          const gotMB = (transferredBytes / (1024 * 1024)).toFixed(1);
          const sizeLabel =
            totalBytes > 0 ? `${gotMB} / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB` : `${gotMB} MB`;
          onProgress?.({
            stage: 'downloading',
            percent,
            transferredBytes,
            totalBytes,
            message: `正在下載 ${check.asset.name} (${sizeLabel})...`,
          });
        }
      }
      if (stallTimer) clearTimeout(stallTimer);
      if (streamError) throw streamError;
      await new Promise<void>((resolve, reject) => {
        writeStream.once('error', reject);
        writeStream.once('close', resolve);
        writeStream.end();
      });
    } catch (err) {
      if (stallTimer) clearTimeout(stallTimer);
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      if (!writeStream.destroyed && !writeStream.closed) {
        await new Promise<void>((resolve) => {
          writeStream.once('close', resolve);
          writeStream.destroy();
        });
      }
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    const actualSha256 = hash.digest('hex').toLowerCase();
    let verifiedWithSums = false;
    const requireSha256Sums = opts?.requireSha256Sums !== false;

    if (!check.sha256Asset) {
      if (requireSha256Sums) {
        try {
          fs.rmSync(filePath, { force: true });
        } catch {
          // ignore
        }
        throw new Error('Release 缺少 SHA256SUMS.txt 完整性校驗檔，已基於安全考量取消更新');
      }
    } else {
      onProgress?.({
        stage: 'verifying',
        percent: 100,
        transferredBytes,
        totalBytes: totalBytes || transferredBytes,
        message: '正在驗證 SHA-256 檔案完整性...',
      });
      try {
        const sumReq = this.getAssetRequestTarget(check.sha256Asset);
        const sumRes = await fetchImpl(sumReq.url, {
          headers: sumReq.headers,
          signal: AbortSignal.timeout(15_000),
        });
        if (!sumRes.ok) {
          throw new Error(`無法下載校驗檔 SHA256SUMS.txt (HTTP ${sumRes.status})`);
        }
        const sums = parseSha256Sums(await sumRes.text());
        const expected = sums[path.basename(check.asset.name)];
        if (!expected) {
          throw new Error(`SHA256SUMS.txt 缺少 ${path.basename(check.asset.name)} 的校驗碼`);
        }
        if (expected !== actualSha256) {
          throw new Error(`SHA-256 校驗失敗，更新檔可能已毀損 (預期 ${expected.slice(0, 12)}...)`);
        }
        verifiedWithSums = true;
      } catch (err) {
        try {
          fs.rmSync(filePath, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }
    }

    onProgress?.({
      stage: 'ready',
      percent: 100,
      transferredBytes,
      totalBytes: totalBytes || transferredBytes,
      message: '下載與校驗完成，準備安裝重啟...',
    });

    return {
      version: check.latestVersion,
      filePath,
      fileName: check.asset.name,
      sizeBytes: transferredBytes,
      sha256: actualSha256,
      verifiedWithSums,
      installMode: check.installMode,
    };
  }

  spawnWindowsUpdateHelper(opts: WindowsUpdateScriptOptions): string {
    fs.mkdirSync(opts.workDir, { recursive: true });
    const startedFlag = path.join(opts.workDir, 'ps-started.flag');
    fs.rmSync(startedFlag, { force: true });
    const scriptPath = path.join(opts.workDir, 'apply-update.ps1');
    const scriptContent = buildWindowsUpdateScript(opts);
    fs.writeFileSync(scriptPath, `\uFEFF${scriptContent}`, 'utf-8');

    const cleanEnv = buildCleanUpdaterEnv();
    const { psExe, wscriptExe } = resolveWindowsUpdaterBinaries();
    appendUpdaterLog(
      `Spawning updater helper mode=${opts.installMode} pid=${opts.pid} target=${opts.targetPath} relaunch=${opts.relaunchExe} script=${scriptPath}`,
      opts.logFileName
    );

    const psCmd = `"${psExe}" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`;
    const vbsEscaped = psCmd.replace(/"/g, '""');
    const vbsContent = `CreateObject("WScript.Shell").Run "${vbsEscaped}", 0, False\r\n`;
    const vbsPath = path.join(opts.workDir, 'launch-update.vbs');
    fs.writeFileSync(
      vbsPath,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vbsContent, 'utf16le')])
    );

    const child = spawn(wscriptExe, ['//B', '//Nologo', vbsPath], {
      cwd: os.tmpdir(),
      env: cleanEnv,
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', (err) => appendUpdaterLog(`Helper spawn error: ${err.message}`, opts.logFileName));
    appendUpdaterLog(
      `Helper spawned wscript=${wscriptExe} vbs=${vbsPath} pid=${child.pid ?? 'unknown'}`,
      opts.logFileName
    );
    child.unref();
    return scriptPath;
  }

  async spawnAndVerifyWindowsUpdateHelper(
    opts: WindowsUpdateScriptOptions,
    timeoutMs = 3500
  ): Promise<{ scriptPath: string; launcher: 'wscript' | 'powershell' | 'cmd' }> {
    const startedFlag = path.join(opts.workDir, 'ps-started.flag');
    const waitForStartedFlag = async (limitMs: number): Promise<boolean> => {
      const deadline = Date.now() + limitMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(startedFlag)) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return fs.existsSync(startedFlag);
    };

    const { psExe } = resolveWindowsUpdaterBinaries();
    const cleanEnv = buildCleanUpdaterEnv();

    const scriptPath = this.spawnWindowsUpdateHelper(opts);
    if (await waitForStartedFlag(timeoutMs)) {
      appendUpdaterLog('Verified background PowerShell updater started via wscript', opts.logFileName);
      return { scriptPath, launcher: 'wscript' };
    }

    appendUpdaterLog(
      'wscript launcher did not create ps-started.flag in time; trying direct powershell.exe',
      opts.logFileName
    );
    try {
      const psChild = spawn(
        psExe,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
        {
          cwd: os.tmpdir(),
          env: cleanEnv,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        }
      );
      psChild.on('error', (err) => appendUpdaterLog(`powershell fallback error: ${err.message}`, opts.logFileName));
      psChild.unref();
      if (await waitForStartedFlag(timeoutMs)) {
        appendUpdaterLog('Verified background PowerShell updater started via powershell', opts.logFileName);
        return { scriptPath, launcher: 'powershell' };
      }
    } catch (err) {
      appendUpdaterLog(
        `powershell fallback threw: ${err instanceof Error ? err.message : String(err)}`,
        opts.logFileName
      );
    }

    appendUpdaterLog(
      'powershell fallback did not create ps-started.flag in time; trying cmd.exe start',
      opts.logFileName
    );
    try {
      const cmdLine = `/d /c start "" /min "${psExe}" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`;
      const cmdChild = spawn('cmd.exe', [cmdLine], {
        cwd: os.tmpdir(),
        env: cleanEnv,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      cmdChild.on('error', (err) => appendUpdaterLog(`cmd fallback error: ${err.message}`, opts.logFileName));
      cmdChild.unref();
      if (await waitForStartedFlag(timeoutMs)) {
        appendUpdaterLog('Verified background PowerShell updater started via cmd', opts.logFileName);
        return { scriptPath, launcher: 'cmd' };
      }
    } catch (err) {
      appendUpdaterLog(
        `cmd fallback threw: ${err instanceof Error ? err.message : String(err)}`,
        opts.logFileName
      );
    }

    appendUpdaterLog(
      'ERROR: All updater launchers (wscript/powershell/cmd) failed to start PowerShell',
      opts.logFileName
    );
    throw new Error(
      '無法啟動背景更新程序（已嘗試 wscript / powershell / cmd），請點「查看更新日誌」或「前往 GitHub」手動下載更新'
    );
  }
}
