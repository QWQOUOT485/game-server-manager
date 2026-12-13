import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import * as esbuild from 'esbuild';
import { build as electronBuild } from 'electron-builder';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const desktopDir = path.join(rootDir, 'apps', 'desktop');
const stageDir = path.join(desktopDir, 'stage');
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

function generateGsmIconPng(size = 256) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const radius = size * 0.22;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      const px = rowStart + 1 + x * 4;
      // Rounded square mask
      const dx = Math.max(0, radius - x, x - (size - 1 - radius));
      const dy = Math.max(0, radius - y, y - (size - 1 - radius));
      const cornerDist = Math.sqrt(dx * dx + dy * dy);
      if (cornerDist > radius) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Gradient blue (#3b82f6) -> emerald (#10b981)
      const t = (x + y) / (2 * size);
      let r = Math.round(59 * (1 - t) + 16 * t);
      let g = Math.round(130 * (1 - t) + 185 * t);
      let b = Math.round(246 * (1 - t) + 129 * t);

      // Inner dark badge circle + glowing status ring
      const cx = x - size / 2;
      const cy = y - size / 2;
      const distCenter = Math.sqrt(cx * cx + cy * cy);
      if (distCenter < size * 0.28 && distCenter > size * 0.19) {
        r = 255;
        g = 255;
        b = 255;
      } else if (distCenter <= size * 0.12) {
        r = 52;
        g = 211;
        b = 153;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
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
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(1, 4); // 1 image

  const entry = Buffer.alloc(16);
  entry[0] = 0; // 0 => 256px
  entry[1] = 0; // 0 => 256px
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12); // offset = 6 + 16

  return Buffer.concat([header, entry, pngBuf]);
}

async function main() {
  console.log('[Package] 1/4 準備 stage 目錄...');
  try {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(stageDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(stageDir, 'templates', 'profiles'), { recursive: true });

    console.log('[Package] 2/4 產生應用程式圖示與打包 Electron 主程序...');
    const iconPng = generateGsmIconPng(256);
    fs.writeFileSync(path.join(stageDir, 'dist', 'icon.png'), iconPng);
    fs.writeFileSync(path.join(stageDir, 'icon.ico'), wrapPngAsIco(iconPng));

    await esbuild.build({
      entryPoints: [path.join(desktopDir, 'src', 'main.ts')],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'cjs',
      outfile: path.join(stageDir, 'dist', 'main.cjs'),
      alias: {
        '@gsm/core': path.join(rootDir, 'packages', 'core', 'src', 'index.ts'),
        '@gsm/adapters': path.join(rootDir, 'packages', 'adapters', 'src', 'index.ts'),
        '@gsm/discord-bot': path.join(rootDir, 'packages', 'discord-bot', 'src', 'index.ts'),
        '@gsm/status-web': path.join(rootDir, 'packages', 'status-web', 'src', 'index.ts'),
      },
      banner: {
        js: 'const __gsm_meta_url = require("node:url").pathToFileURL(__filename).href;',
      },
      define: {
        'import.meta.url': '__gsm_meta_url',
      },
      external: ['electron', 'zlib-sync', 'bufferutil', 'utf-8-validate', 'erlpack'],
      logLevel: 'info',
    });

    console.log('[Package] 3/4 複製前端頁面、Preload、StatusWeb 與設定範本...');
    fs.copyFileSync(path.join(desktopDir, 'src', 'preload.cjs'), path.join(stageDir, 'dist', 'preload.cjs'));
    fs.cpSync(path.join(desktopDir, 'src', 'renderer'), path.join(stageDir, 'dist', 'renderer'), {
      recursive: true,
    });
    fs.cpSync(
      path.join(rootDir, 'packages', 'status-web', 'src', 'public'),
      path.join(stageDir, 'dist', 'public'),
      { recursive: true }
    );

    // Copy only *.example.json & .env.example (never private .env or local profiles)
    fs.copyFileSync(path.join(rootDir, '.env.example'), path.join(stageDir, 'templates', '.env.example'));
    for (const file of fs.readdirSync(path.join(rootDir, 'profiles'))) {
      if (file.endsWith('.example.json')) {
        fs.copyFileSync(
          path.join(rootDir, 'profiles', file),
          path.join(stageDir, 'templates', 'profiles', file)
        );
      }
    }

    fs.writeFileSync(
      path.join(stageDir, 'package.json'),
      JSON.stringify(
        {
          name: 'game-server-manager',
          productName: 'Game Server Manager',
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

    console.log('[Package] 4/4 使用 electron-builder 封裝 Windows 執行檔...');
    await electronBuild({
      projectDir: stageDir,
      config: {
        appId: 'com.gsm.gameservermanager',
        productName: 'Game Server Manager',
        electronVersion: electronPkg.version,
        electronDist: path.join(rootDir, 'node_modules', 'electron', 'dist'),
        npmRebuild: false,
        nodeGypRebuild: false,
        directories: {
          output: releaseDir,
        },
        files: ['dist/**/*', 'templates/**/*', 'package.json'],
        asar: true,
        win: {
          icon: path.join(stageDir, 'icon.ico'),
          signAndEditExecutable: false,
          target: [
            { target: 'portable', arch: ['x64'] },
            { target: 'dir', arch: ['x64'] },
          ],
        },
        portable: {
          artifactName: `GameServerManager-${rootPkg.version}-portable.exe`,
        },
      },
    });

    fs.rmSync(path.join(releaseDir, 'builder-debug.yml'), { force: true });
    console.log('\n[Package] 封裝完成！輸出檔案位於：' + releaseDir);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[Package] 封裝失敗:', err);
  process.exit(1);
});
