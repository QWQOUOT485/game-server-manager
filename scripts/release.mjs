import { execFileSync, spawnSync } from 'node:child_process';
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
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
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

function updateCargoWorkspaceVersion(cargoPath, newVersion) {
  const raw = fs.readFileSync(cargoPath, 'utf-8');
  const next = raw.replace(
    /(\[workspace\.package\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
    `$1${newVersion}$2`
  );
  fs.writeFileSync(cargoPath, next, 'utf-8');
}

function generateChangelog(root) {
  try {
    execFileSync('git', ['fetch', '--tags'], { cwd: root, stdio: 'ignore' });
  } catch {
    // ignore offline fetch error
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
      .map((l) => l.replace(/^(feat|fix|perf|docs|refactor|chore)(\([^)]+\))?:\s*/i, '').trim())
      .filter(Boolean)
      .map((l) => `- ${l}`);
    logText = lines.join('\n');
  } catch {
    logText = '';
  }
  return { prevTag, logText: logText || '- Regular maintenance and updates' };
}

function main() {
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
    console.error('Usage: npm run release -- <version> [--notes-file <path>] [--dry-run] [--skip-push] [--allow-dirty]');
    process.exit(1);
  }

  const tagName = `v${versionArg}`;
  if (!dryRun) {
    const currentBranch = captureCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], rootDir);
    if (currentBranch !== 'main') {
      throw new Error(`Switch to main branch before releasing (current: ${currentBranch})`);
    }
    if (!allowDirty) {
      const dirty = captureCmd('git', ['status', '-s'], rootDir);
      if (dirty) {
        throw new Error(`Working tree has uncommitted changes:\n${dirty}`);
      }
    }
  }

  let notesBody = '';
  if (notesFileArg) {
    if (!fs.existsSync(notesFileArg)) {
      throw new Error(`Release notes file not found: ${notesFileArg}`);
    }
    notesBody = fs.readFileSync(notesFileArg, 'utf-8');
  } else {
    const changelog = generateChangelog(rootDir);
    notesBody = [
      `# Game Server Manager ${tagName}`,
      '',
      changelog.prevTag ? `Changes since \`${changelog.prevTag}\`:` : 'Highlights:',
      '',
      changelog.logText,
      '',
      '---',
      '',
      '## Downloads (Windows x64 — Rust + Tauri v2)',
      `- \`GameServerManager-${versionArg}-win-x64.zip\`: Master Control Center (includes built-in Mobile HTML PWA)`,
      `- \`GSM-Agent-${versionArg}-win-x64.zip\`: Lightweight Receiver Node (includes built-in Mobile HTML PWA)`,
      `- \`GSM-Headless-${versionArg}-win-x64.zip\`: Standalone Headless CLI daemon`,
      '- `SHA256SUMS.txt`: SHA-256 integrity checksums',
      '',
    ].join('\n');
  }

  if (dryRun) {
    console.log(`[Release Dry-Run] Target version: ${tagName}`);
    console.log('[Release Dry-Run] Would bump package.json, rust/Cargo.toml, tauri.conf.json (master/agent), and index.html');
    console.log('[Release Dry-Run] Would run frontend i18n tests, cargo test --workspace, package-rust.mjs, push main, gh release create');
    console.log('\n' + notesBody);
    return;
  }

  console.log(`[Release] 1/5 Bumping versions to ${versionArg}...`);
  updateJsonVersion(path.join(rootDir, 'package.json'), versionArg);
  updateCargoWorkspaceVersion(path.join(rootDir, 'rust', 'Cargo.toml'), versionArg);
  updateJsonVersion(path.join(rootDir, 'rust', 'apps', 'gsm-master', 'tauri.conf.json'), versionArg);
  updateJsonVersion(path.join(rootDir, 'rust', 'apps', 'gsm-agent', 'tauri.conf.json'), versionArg);

  const indexHtmlPath = path.join(rootDir, 'apps', 'desktop', 'src', 'renderer', 'index.html');
  const html = fs.readFileSync(indexHtmlPath, 'utf-8');
  fs.writeFileSync(
    indexHtmlPath,
    html.replace(/(id="app-version-label"[^>]*>)v[^<]+(<\/span>)/, `$1${tagName}$2`),
    'utf-8'
  );

  console.log('[Release] 2/5 Running frontend i18n & Rust workspace tests...');
  runCmd('node', ['--test', 'tests/frontend-i18n.test.mjs']);
  runCmd('cargo', ['test', '--manifest-path', 'rust/Cargo.toml', '--workspace']);

  console.log('[Release] 3/5 Building & packaging Rust + Tauri v2 release zips...');
  runCmd('node', [path.join(rootDir, 'scripts', 'package-rust.mjs')]);

  const rustReleaseDir = path.join(rootDir, 'release-rust');
  const releaseAssets = [
    `GameServerManager-${versionArg}-win-x64.zip`,
    `GSM-Agent-${versionArg}-win-x64.zip`,
    `GSM-Headless-${versionArg}-win-x64.zip`,
  ].map((n) => path.join(rustReleaseDir, n));
  const sumsPath = path.join(rustReleaseDir, 'SHA256SUMS.txt');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `gsm-release-${versionArg}-`));
  try {
    if (!skipPush) {
      console.log(`[Release] 4/5 Committing and pushing ${tagName} to origin/main...`);
      runCmd('git', [
        'add',
        'package.json',
        'rust/Cargo.toml',
        'rust/apps/gsm-master/tauri.conf.json',
        'rust/apps/gsm-agent/tauri.conf.json',
        'apps/desktop/src/renderer/index.html',
      ]);
      const diffRes = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: rootDir });
      if (diffRes.status !== 0) {
        runCmd('git', ['commit', '-m', `chore(release): bump version to ${tagName}`]);
      }
      runCmd('git', ['push', 'origin', 'main']);
    }

    const notesPath = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(notesPath, notesBody, 'utf-8');

    if (skipPush) {
      console.log(`[Release] 5/5 --skip-push set, skipping GitHub Release ${tagName}.`);
    } else {
      console.log(`[Release] 5/5 Publishing GitHub Release ${tagName}...`);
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

  console.log(`\n[Release] Done! GitHub Release ${tagName} published.`);
}

main();
