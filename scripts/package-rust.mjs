import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const rustDir = path.join(rootDir, 'rust');
const outRoot = path.join(rootDir, 'release-rust');

function readVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));
  return pkg.version || '0.8.0';
}

function copyTemplates(dstDir) {
  const tplDir = path.join(dstDir, 'templates');
  const profilesSrc = path.join(rootDir, 'profiles');
  const profilesDst = path.join(tplDir, 'profiles');
  fs.mkdirSync(profilesDst, { recursive: true });
  if (fs.existsSync(profilesSrc)) {
    for (const f of fs.readdirSync(profilesSrc)) {
      if (f.endsWith('.example.json')) {
        fs.copyFileSync(path.join(profilesSrc, f), path.join(profilesDst, f));
      }
    }
  }
  const envExample = path.join(rootDir, '.env.example');
  if (fs.existsSync(envExample)) {
    fs.copyFileSync(envExample, path.join(tplDir, '.env.example'));
  }
}

function zipDir(srcDir, outZip) {
  if (fs.existsSync(outZip)) fs.unlinkSync(outZip);
  const esc = (s) => String(s).replace(/'/g, "''");
  const cmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${esc(srcDir)}', '${esc(outZip)}')`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', cmd], { stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Failed to create zip: ${outZip}`);
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function main() {
  const args = process.argv.slice(2);
  const skipBuild = args.includes('--skip-build');
  const outIdx = args.indexOf('--out-dir');
  const targetOutRoot = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : outRoot;
  const version = readVersion();

  if (!skipBuild) {
    console.log('[package-rust] Building Rust release workspace...');
    const res = spawnSync('cargo', ['build', '--release', '--workspace'], {
      cwd: rustDir,
      stdio: 'inherit',
    });
    if (res.status !== 0) {
      throw new Error(`cargo build --release failed (${res.status})`);
    }
  }

  const binDir = path.join(rustDir, 'target', 'release');
  const targets = [
    {
      name: 'master',
      srcExe: path.join(binDir, 'gsm-master.exe'),
      dstExeName: 'Game Server Manager.exe',
      zipName: `GameServerManager-${version}-win-x64.zip`,
    },
    {
      name: 'agent',
      srcExe: path.join(binDir, 'gsm-agent.exe'),
      dstExeName: 'GSM Agent.exe',
      zipName: `GSM-Agent-${version}-win-x64.zip`,
    },
    {
      name: 'headless',
      srcExe: path.join(binDir, 'gsm-headless.exe'),
      dstExeName: 'gsm-headless.exe',
      zipName: `GSM-Headless-${version}-win-x64.zip`,
    },
  ];

  fs.rmSync(targetOutRoot, { recursive: true, force: true });
  fs.mkdirSync(targetOutRoot, { recursive: true });

  const sumLines = [];
  for (const t of targets) {
    if (!fs.existsSync(t.srcExe)) {
      throw new Error(`Missing release binary: ${t.srcExe}`);
    }
    const stageDir = path.join(targetOutRoot, t.name);
    fs.mkdirSync(stageDir, { recursive: true });
    const dstExe = path.join(stageDir, t.dstExeName);
    fs.copyFileSync(t.srcExe, dstExe);
    copyTemplates(stageDir);

    const outZip = path.join(targetOutRoot, t.zipName);
    zipDir(stageDir, outZip);

    const exeSize = fs.statSync(dstExe).size;
    const zipSize = fs.statSync(outZip).size;
    sumLines.push(`${sha256File(outZip)}  ${t.zipName}`);
    console.log(
      `[package-rust] ${t.name}: exe=${formatMB(exeSize)}, zip=${formatMB(zipSize)} -> ${t.zipName}`
    );
  }

  const sumsPath = path.join(targetOutRoot, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, `${sumLines.join('\n')}\n`, 'utf-8');
  console.log(`[package-rust] Done. Output directory: ${targetOutRoot}`);
}

main();
