import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function runCmd(cmd, args, cwd = rootDir) {
  const isWinCmd = process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx');
  const res = isWinCmd
    ? spawnSync('cmd.exe', ['/c', cmd, ...args], { cwd, stdio: 'inherit' })
    : spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`指令執行失敗 (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function captureCmd(cmd, args, cwd = rootDir) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function updateJsonVersion(filePath, newVersion) {
  const json = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  json.version = newVersion;
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`, 'utf-8');
}

function updatePackageLockVersions(lockPath, newVersion) {
  if (!fs.existsSync(lockPath)) return;
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
  lock.version = newVersion;
  if (lock.packages && typeof lock.packages === 'object') {
    for (const key of ['', 'apps/desktop', 'apps/agent']) {
      if (lock.packages[key] && typeof lock.packages[key] === 'object') {
        lock.packages[key].version = newVersion;
      }
    }
  }
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf-8');
}

function updateAndroidGradleVersion(gradlePath, newVersion) {
  if (!fs.existsSync(gradlePath)) return false;
  const parts = newVersion.split('-')[0].split('.').map((n) => Number(n) || 0);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  if (minor < 0 || minor >= 100 || patch < 0 || patch >= 100) {
    throw new Error(`Invalid SemVer minor/patch for Android versionCode (<100 required): ${newVersion}`);
  }
  const code = Math.max(1, major * 10000 + minor * 100 + patch);
  let src = fs.readFileSync(gradlePath, 'utf-8');
  src = src.replace(/versionCode\s*=\s*\d+/, `versionCode = ${code}`);
  src = src.replace(/versionName\s*=\s*"[^"]+"/, `versionName = "${newVersion}"`);
  fs.writeFileSync(gradlePath, src, 'utf-8');
  return true;
}

function resolveAndroidBuildEnv() {
  const env = { ...process.env };
  if (!env.JAVA_HOME && process.platform === 'win32') {
    const adoptiumDir = 'C:\\Program Files\\Eclipse Adoptium';
    if (fs.existsSync(adoptiumDir)) {
      const jdk = fs
        .readdirSync(adoptiumDir)
        .find((d) => /^jdk-17/i.test(d) && fs.existsSync(path.join(adoptiumDir, d, 'bin', 'javac.exe')));
      if (jdk) env.JAVA_HOME = path.join(adoptiumDir, jdk);
    }
  }
  if (!env.ANDROID_HOME && process.platform === 'win32' && env.LOCALAPPDATA) {
    const sdk = path.join(env.LOCALAPPDATA, 'Android', 'Sdk');
    if (fs.existsSync(sdk)) env.ANDROID_HOME = sdk;
  }
  return env;
}

function hasValidAndroidReleaseSigning(androidDir) {
  let props = {};
  const propsPath = path.join(androidDir, 'keystore.properties');
  if (fs.existsSync(propsPath)) {
    const content = fs.readFileSync(propsPath, 'utf-8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const idx = line.indexOf('=');
      props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  const storeFile = process.env.GSM_ANDROID_KEYSTORE_PATH || props.storeFile || '';
  const storePassword = process.env.GSM_ANDROID_KEYSTORE_PASSWORD || props.storePassword || '';
  const keyAlias = process.env.GSM_ANDROID_KEY_ALIAS || props.keyAlias || '';
  const keyPassword = process.env.GSM_ANDROID_KEY_PASSWORD || props.keyPassword || '';
  if (!storeFile || !storePassword || !keyAlias || !keyPassword) {
    return false;
  }
  const resolvedStore = path.isAbsolute(storeFile)
    ? storeFile
    : path.resolve(androidDir, storeFile);
  return fs.existsSync(resolvedStore);
}

function buildAndroidApk(androidDir) {
  const hasReleaseSigning = hasValidAndroidReleaseSigning(androidDir);
  const task = hasReleaseSigning ? 'assembleRelease' : 'assembleDebug';
  const apkRelPath = hasReleaseSigning
    ? path.join('app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
    : path.join('app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');

  const isWin = process.platform === 'win32';
  const gradlew = path.join(androidDir, isWin ? 'gradlew.bat' : 'gradlew');
  if (!fs.existsSync(gradlew)) {
    throw new Error(`找不到 Gradle Wrapper：${gradlew}`);
  }

  console.log(`[Release] 正在建置 Android APK (${task})...`);
  const res = isWin
    ? spawnSync('cmd.exe', ['/c', gradlew, task, '--no-daemon'], {
        cwd: androidDir,
        env: resolveAndroidBuildEnv(),
        stdio: 'inherit',
      })
    : spawnSync(gradlew, [task, '--no-daemon'], {
        cwd: androidDir,
        env: resolveAndroidBuildEnv(),
        stdio: 'inherit',
      });
  if (res.status !== 0) {
    throw new Error(`Android APK 建置失敗 (${res.status})`);
  }

  const outApk = path.join(androidDir, apkRelPath);
  if (!fs.existsSync(outApk)) {
    throw new Error(`Android 建置完成但找不到輸出檔案：${outApk}`);
  }
  return outApk;
}

function generateChangelog(root) {
  try {
    execFileSync('git', ['fetch', '--tags'], { cwd: root, stdio: 'ignore' });
  } catch {
    // ignore fetch error when offline
  }
  let prevTag = '';
  try {
    prevTag = captureCmd('git', ['describe', '--tags', '--abbrev=0'], root);
  } catch {
    prevTag = '';
  }

  let range = prevTag ? `${prevTag}..HEAD` : 'HEAD';
  if (!prevTag) {
    try {
      const count = Number(captureCmd('git', ['rev-list', '--count', 'HEAD'], root));
      if (count > 15) range = 'HEAD~15..HEAD';
    } catch {
      range = 'HEAD';
    }
  }

  let logText = '';
  try {
    const raw = captureCmd('git', ['log', range, '--pretty=format:%s'], root);
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^chore\(release\):/i.test(l))
      .map((l) =>
        l
          .replace(/^(feat|fix|perf|docs|refactor|chore)(\([^)]+\))?:\s*/i, '')
          .replace(/\bcomplete\s+Phase\s*\d+(\.\d+)?\s*/gi, '')
          .replace(/\bPhase\s*\d+(\.\d+)?\b/gi, '')
          .replace(/^\((.+)\)$/, '$1')
          .trim()
      )
      .filter(Boolean)
      .map((l) => `- ${l}`);
    logText = lines.join('\n');
  } catch {
    logText = '';
  }
  return { prevTag, logText: logText || '- 定期維護與功能更新' };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const skipPush = args.includes('--skip-push');
  const allowDirty = args.includes('--allow-dirty');

  let notesFileArg = '';
  const notesIdx = args.indexOf('--notes-file');
  if (notesIdx >= 0 && args[notesIdx + 1]) {
    notesFileArg = path.resolve(args[notesIdx + 1]);
  }
  const versionArg = args.find((a, idx) => !a.startsWith('-') && idx !== (notesIdx >= 0 ? notesIdx + 1 : -1));

  if (!versionArg || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(versionArg)) {
    console.error(
      '用法: npm run release -- <version> [--notes-file <path>] [--dry-run] [--skip-push] [--allow-dirty]'
    );
    console.error('範例: npm run release -- 0.3.1 --notes-file ./notes.md');
    process.exit(1);
  }

  const tagName = `v${versionArg}`;
  if (!dryRun) {
    const currentBranch = captureCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], rootDir);
    if (currentBranch !== 'main') {
      throw new Error(`請切換至 main 分支後再執行發布（目前分支：${currentBranch}）`);
    }
    if (!allowDirty) {
      const dirty = captureCmd('git', ['status', '-s'], rootDir);
      if (dirty) {
        throw new Error(`工作區尚有未提交變更，請先處理或加上 --allow-dirty：\n${dirty}`);
      }
    }
  }

  let notesBody = '';
  if (notesFileArg) {
    if (!fs.existsSync(notesFileArg)) {
      throw new Error(`找不到更新說明檔：${notesFileArg}`);
    }
    notesBody = fs.readFileSync(notesFileArg, 'utf-8');
  } else {
    console.warn('[Release] 提示：未提供 --notes-file，將由 Git 提交紀錄產生基本說明。');
    const changelog = generateChangelog(rootDir);
    notesBody = [
      `# Game Server Manager ${tagName}`,
      '',
      changelog.prevTag ? `自 \`${changelog.prevTag}\` 以來的更新內容：` : '本次發布具體更新項目：',
      '',
      changelog.logText,
      '',
      '---',
      '',
      '## 下載說明（Windows x64）',
      `- \`GameServerManager-${versionArg}-win-x64.zip\`：主控端綠色免安裝版`,
      `- \`GSM-Agent-${versionArg}-win-x64.zip\`：接收器節點綠色免安裝版`,
      '- `SHA256SUMS.txt`：SHA-256 檔案完整性校驗碼',
      '',
    ].join('\n');
  }

  if (dryRun) {
    console.log(`[Release Dry-Run] 目標版本: ${tagName}`);
    console.log(`[Release Dry-Run] 將更新 package.json、apps/desktop/package.json 與 index.html`);
    console.log(`[Release Dry-Run] 將執行: build -> typecheck -> test -> git push -> package:win -> gh release create ${tagName}`);
    console.log('\n--- 預計產生的 Release Notes ---\n' + notesBody);
    return;
  }

  console.log(`[Release] 1/5 更新版本號為 ${versionArg}...`);
  updateJsonVersion(path.join(rootDir, 'package.json'), versionArg);
  updateJsonVersion(path.join(rootDir, 'apps', 'desktop', 'package.json'), versionArg);
  updateJsonVersion(path.join(rootDir, 'apps', 'agent', 'package.json'), versionArg);

  const indexHtmlPath = path.join(rootDir, 'apps', 'desktop', 'src', 'renderer', 'index.html');
  const html = fs.readFileSync(indexHtmlPath, 'utf-8');
  fs.writeFileSync(
    indexHtmlPath,
    html.replace(/(id="app-version-label"[^>]*>)v[^<]+(<\/span>)/, `$1${tagName}$2`),
    'utf-8'
  );
  updatePackageLockVersions(path.join(rootDir, 'package-lock.json'), versionArg);
  const androidGradlePath = path.join(rootDir, 'apps', 'android', 'app', 'build.gradle.kts');
  const androidUpdated = updateAndroidGradleVersion(androidGradlePath, versionArg);

  console.log('[Release] 2/5 執行建置、型別檢查與全部測試...');
  runCmd('npm', ['run', 'build']);
  runCmd('npm', ['run', 'typecheck']);
  runCmd('npm', ['test']);

  console.log('[Release] 3/5 封裝 Windows 雙版本綠色免安裝執行檔（Master + Agent）...');
  runCmd('npm', ['run', 'package:win']);

  const releaseDir = path.join(rootDir, 'release');
  const masterDir = path.join(releaseDir, 'master', 'win-unpacked');
  const agentDir = path.join(releaseDir, 'agent', 'win-unpacked');
  if (!fs.existsSync(masterDir) || !fs.existsSync(agentDir)) {
    throw new Error('找不到封裝產物 release/master/win-unpacked 或 release/agent/win-unpacked');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `gsm-release-${versionArg}-`));
  try {
    const masterZip = path.join(tmpDir, `GameServerManager-${versionArg}-win-x64.zip`);
    const agentZip = path.join(tmpDir, `GSM-Agent-${versionArg}-win-x64.zip`);
    const notesPath = path.join(tmpDir, 'notes.md');
    const sumsPath = path.join(tmpDir, 'SHA256SUMS.txt');

    // Exclude any local gsm-data directory when creating release archives
    const escPs = (s) => String(s).replace(/'/g, "''");
    const zipCmd = (srcDir, outZip) =>
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; $tmpStage = Join-Path ([System.IO.Path]::GetTempPath()) ('gsm-zip-' + [guid]::NewGuid().ToString('N')); try { robocopy '${escPs(srcDir)}' $tmpStage /E /NP /NFL /NDL /XD gsm-data profiles backups data logs crash-logs remote-logs /XF .env | Out-Null; if ($LASTEXITCODE -ge 8) { exit $LASTEXITCODE }; [System.IO.Compression.ZipFile]::CreateFromDirectory($tmpStage, '${escPs(outZip)}') } finally { if (Test-Path -LiteralPath $tmpStage) { Remove-Item -LiteralPath $tmpStage -Recurse -Force -ErrorAction SilentlyContinue } }`;

    runCmd('powershell.exe', ['-NoProfile', '-Command', zipCmd(masterDir, masterZip)]);
    runCmd('powershell.exe', ['-NoProfile', '-Command', zipCmd(agentDir, agentZip)]);

    const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const releaseAssets = [masterZip, agentZip];
    const sumsLines = [
      `${sha(masterZip)}  ${path.basename(masterZip)}`,
      `${sha(agentZip)}  ${path.basename(agentZip)}`,
    ];

    const androidDir = path.join(rootDir, 'apps', 'android');
    if (fs.existsSync(androidDir)) {
      const builtApk = buildAndroidApk(androidDir);
      const releaseApk = path.join(tmpDir, `GSM-Mobile-${versionArg}.apk`);
      fs.copyFileSync(builtApk, releaseApk);
      releaseAssets.push(releaseApk);
      sumsLines.push(`${sha(releaseApk)}  ${path.basename(releaseApk)}`);
    }
    sumsLines.push('');

    if (!skipPush) {
      console.log(`[Release] 4/5 提交並推送 ${tagName} 至 GitHub main...`);
      const stageFiles = [
        'package.json',
        'apps/desktop/package.json',
        'apps/agent/package.json',
        'apps/desktop/src/renderer/index.html',
      ];
      if (fs.existsSync(path.join(rootDir, 'package-lock.json'))) {
        stageFiles.push('package-lock.json');
      }
      if (androidUpdated) {
        stageFiles.push('apps/android/app/build.gradle.kts');
      }
      runCmd('git', ['add', ...stageFiles]);
      const diffRes = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: rootDir });
      if (diffRes.status !== 0) {
        runCmd('git', ['commit', '-m', `chore(release): bump version to ${tagName}`]);
      }
      runCmd('git', ['push', 'origin', 'main']);
    }

    fs.writeFileSync(sumsPath, sumsLines.join('\n'), 'utf-8');
    fs.writeFileSync(notesPath, notesBody, 'utf-8');

    if (skipPush) {
      console.log(`[Release] 5/5 已指定 --skip-push，略過建立 GitHub Release ${tagName}。`);
    } else {
      console.log(`[Release] 5/5 發布 GitHub Release ${tagName}...`);
      runCmd('gh', [
        'release',
        'create',
        tagName,
        ...releaseAssets,
        sumsPath,
        '--target',
        'main',
        '--title',
        `Game Server Manager ${tagName}`,
        '--notes-file',
        notesPath,
      ]);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n[Release] 完成！GitHub Release ${tagName} 已成功發布！`);
}

main().catch((err) => {
  console.error('[Release] 失敗:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
