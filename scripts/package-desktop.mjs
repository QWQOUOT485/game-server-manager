import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import * as esbuild from 'esbuild';
import { build as electronBuild } from 'electron-builder';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const releaseDir = path.join(rootDir, 'release');

const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));
const electronPkg = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'node_modules', 'electron', 'package.json'), 'utf-8')
);

// ---- Pure Node 256x256 App Icon Generator (PNG + ICO) ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generateIconPng(variant = 'master', size = 256) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const radius = size * 0.22;
  const c1 = variant === 'agent' ? [16, 185, 129] : variant === 'mod-sync' ? [99, 102, 241] : [59, 130, 246];
  const c2 = variant === 'agent' ? [6, 182, 212] : variant === 'mod-sync' ? [6, 182, 212] : [16, 185, 129];

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      const px = rowStart + 1 + x * 4;
      const dx = Math.max(0, radius - x, x - (size - 1 - radius));
      const dy = Math.max(0, radius - y, y - (size - 1 - radius));
      if (Math.sqrt(dx * dx + dy * dy) > radius) {
        raw[px] = raw[px + 1] = raw[px + 2] = raw[px + 3] = 0;
        continue;
      }
      const t = (x + y) / (2 * size);
      let r = Math.round(c1[0] * (1 - t) + c2[0] * t);
      let g = Math.round(c1[1] * (1 - t) + c2[1] * t);
      let b = Math.round(c1[2] * (1 - t) + c2[2] * t);

      const cx = x - size / 2;
      const cy = y - size / 2;
      const dist = Math.sqrt(cx * cx + cy * cy);
      if (dist < size * 0.28 && dist > size * 0.19) {
        r = g = b = 255;
      } else if (dist <= size * 0.12) {
        r = 52; g = 211; b = 153;
      }
      raw[px] = r; raw[px + 1] = g; raw[px + 2] = b; raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function wrapPngAsIco(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = 0; entry[1] = 0; entry[2] = 0; entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pngBuf]);
}

function copyTemplates(targetTemplatesDir) {
  fs.mkdirSync(path.join(targetTemplatesDir, 'profiles'), { recursive: true });
  fs.copyFileSync(path.join(rootDir, '.env.example'), path.join(targetTemplatesDir, '.env.example'));
  for (const file of fs.readdirSync(path.join(rootDir, 'profiles'))) {
    if (file.endsWith('.example.json')) {
      fs.copyFileSync(
        path.join(rootDir, 'profiles', file),
        path.join(targetTemplatesDir, 'profiles', file)
      );
    }
  }
}

async function bundleAndPackageApp({
  appName,
  productName,
  appId,
  appDir,
  outDir,
  variant,
  includeDiscord,
  includeTemplates = true,
}) {
  const stageDir = path.join(appDir, 'stage');
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, 'dist'), { recursive: true });

  try {
    console.log(`[Package] 正在打包 ${productName} (${appName})...`);
    const iconPng = generateIconPng(variant, 256);
    fs.writeFileSync(path.join(stageDir, 'dist', 'icon.png'), iconPng);
    fs.writeFileSync(path.join(stageDir, 'icon.ico'), wrapPngAsIco(iconPng));

    const alias = {
      '@gsm/core': path.join(rootDir, 'packages', 'core', 'src', 'index.ts'),
      '@gsm/adapters': path.join(rootDir, 'packages', 'adapters', 'src', 'index.ts'),
      '@gsm/agent-protocol': path.join(rootDir, 'packages', 'agent-protocol', 'src', 'index.ts'),
    };
    if (includeDiscord) {
      alias['@gsm/discord-bot'] = path.join(rootDir, 'packages', 'discord-bot', 'src', 'index.ts');
    }

    await esbuild.build({
      entryPoints: [path.join(appDir, 'src', 'main.ts')],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'cjs',
      outfile: path.join(stageDir, 'dist', 'main.cjs'),
      alias,
      banner: {
        js: 'const __gsm_meta_url = require("node:url").pathToFileURL(__filename).href;',
      },
      define: {
        'import.meta.url': '__gsm_meta_url',
      },
      external: ['electron', 'zlib-sync', 'bufferutil', 'utf-8-validate', 'erlpack'],
      logLevel: 'info',
    });

    fs.copyFileSync(path.join(appDir, 'src', 'preload.cjs'), path.join(stageDir, 'dist', 'preload.cjs'));
    fs.cpSync(path.join(appDir, 'src', 'renderer'), path.join(stageDir, 'dist', 'renderer'), {
      recursive: true,
    });
    if (includeTemplates) {
      copyTemplates(path.join(stageDir, 'templates'));
    }

    fs.writeFileSync(
      path.join(stageDir, 'package.json'),
      JSON.stringify(
        {
          name: appName,
          productName,
          version: rootPkg.version,
          description: rootPkg.description,
          author: 'Game Server Manager',
          main: 'dist/main.cjs',
          devDependencies: {
            electron: electronPkg.version,
          },
        },
        null,
        2
      )
    );

    fs.rmSync(outDir, { recursive: true, force: true });
    await electronBuild({
      projectDir: stageDir,
      config: {
        appId,
        productName,
        electronVersion: electronPkg.version,
        electronDist: path.join(rootDir, 'node_modules', 'electron', 'dist'),
        npmRebuild: false,
        nodeGypRebuild: false,
        directories: { output: outDir },
        files: ['dist/**/*', 'templates/**/*', 'package.json'],
        asar: true,
        win: {
          icon: path.join(stageDir, 'icon.ico'),
          signAndEditExecutable: false,
          target: [{ target: 'dir', arch: ['x64'] }],
        },
      },
    });
    fs.rmSync(path.join(outDir, 'builder-debug.yml'), { force: true });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

async function main() {
  // Backup existing local gsm-data and root-level user data entries so packaging never wipes user data
  const backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-pkg-data-bak-'));
  const userDataEntries = ['gsm-data', '.env', 'profiles', 'data', 'backups', 'logs', 'crash-logs'];
  const dataTargets = [
    { key: 'legacy-master', root: path.join(releaseDir, 'win-unpacked') },
    { key: 'master', root: path.join(releaseDir, 'master', 'win-unpacked') },
    { key: 'agent', root: path.join(releaseDir, 'agent', 'win-unpacked') },
  ];
  const saved = [];

  let succeeded = false;
  try {
    for (const t of dataTargets) {
      for (const entry of userDataEntries) {
        const srcPath = path.join(t.root, entry);
        if (fs.existsSync(srcPath)) {
          const bakPath = path.join(backupRoot, t.key, entry);
          fs.mkdirSync(path.dirname(bakPath), { recursive: true });
          fs.cpSync(srcPath, bakPath, { recursive: true });
          saved.push({ key: t.key, entry, bakPath });
        }
      }
    }

    await bundleAndPackageApp({
      appName: 'game-server-manager',
      productName: 'Game Server Manager',
      appId: 'com.gsm.gameservermanager',
      appDir: path.join(rootDir, 'apps', 'desktop'),
      outDir: path.join(releaseDir, 'master'),
      variant: 'master',
      includeDiscord: true,
    });

    await bundleAndPackageApp({
      appName: 'gsm-agent',
      productName: 'GSM Agent',
      appId: 'com.gsm.agent',
      appDir: path.join(rootDir, 'apps', 'agent'),
      outDir: path.join(releaseDir, 'agent'),
      variant: 'agent',
      includeDiscord: true,
    });

    await bundleAndPackageApp({
      appName: 'gsm-mod-sync',
      productName: 'GSM ModSync',
      appId: 'com.gsm.modsync',
      appDir: path.join(rootDir, 'apps', 'mod-sync'),
      outDir: path.join(releaseDir, 'mod-sync'),
      variant: 'mod-sync',
      includeDiscord: false,
      includeTemplates: false,
    });

    // Restore backed-up user data AFTER packaging (prioritize new master dir over legacy-master)
    const restoreOrder = [...saved].sort((a, b) => {
      const rank = (k) => (k === 'master' ? 0 : k === 'agent' ? 1 : 2);
      return rank(a.key) - rank(b.key);
    });
    for (const item of restoreOrder) {
      const targetBase =
        item.key === 'agent'
          ? path.join(releaseDir, 'agent', 'win-unpacked')
          : path.join(releaseDir, 'master', 'win-unpacked');
      const targetPath = path.join(targetBase, item.entry);
      if (!fs.existsSync(targetPath)) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.cpSync(item.bakPath, targetPath, { recursive: true });
      }
    }

    succeeded = true;
    console.log('\n[Package] 三版本綠色免安裝封裝完成！');
    console.log(`  主控端: ${path.join(releaseDir, 'master', 'win-unpacked')}`);
    console.log(`  接收器: ${path.join(releaseDir, 'agent', 'win-unpacked')}`);
    console.log(`  同步器: ${path.join(releaseDir, 'mod-sync', 'win-unpacked')}`);
  } catch (err) {
    console.error(`[Package] 封裝失敗，已保留 gsm-data 備份於：${backupRoot}`);
    throw err;
  } finally {
    if (succeeded) {
      fs.rmSync(backupRoot, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('[Package] 封裝失敗:', err);
  process.exit(1);
});
