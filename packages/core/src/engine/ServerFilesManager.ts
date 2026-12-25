import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AdapterKind } from '../types/server.js';
import { isPathInside, normalizePathForCompare } from '../utils/path.js';

export interface ServerPropertySchema {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  options?: string[];
  requiresRestart: boolean;
  description?: string;
}

export interface ServerPropertyEntry {
  key: string;
  value: string;
  label: string;
  type: ServerPropertySchema['type'];
  options?: string[];
  requiresRestart: boolean;
  known: boolean;
}

export interface ReadPropertiesResult {
  exists: boolean;
  filePath: string;
  entries: ServerPropertyEntry[];
  rawMap: Record<string, string>;
}

export interface WritePropertiesResult {
  ok: boolean;
  filePath: string;
  changedKeys: string[];
  requiresRestartKeys: string[];
}

export interface ModLocationOptions {
  adapter?: AdapterKind;
}

export interface ModArchiveMetadata {
  modId?: string;
  modName?: string;
  modVersion?: string;
}

export interface ModItemInfo {
  fileName: string;
  displayName: string;
  enabled: boolean;
  sizeBytes: number;
  modifiedAt: string;
  modId?: string;
  modName?: string;
  modVersion?: string;
}

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const MAX_ZIP_CD_BYTES = 16 * 1024 * 1024;
const MOD_META_CACHE = new Map<string, ModArchiveMetadata>();

function readExactSync(fd: number, size: number, position: number): Buffer | null {
  if (size < 0) return null;
  const buf = Buffer.alloc(size);
  let total = 0;
  while (total < size) {
    const read = fs.readSync(fd, buf, total, size - total, position + total);
    if (read <= 0) return null;
    total += read;
  }
  return buf;
}

function readZipEntryText(
  filePath: string,
  matcher: (entryName: string) => boolean,
  maxUncompressedBytes = 256 * 1024
): { entryName: string; text: string } | null {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 22) return null;
    fd = fs.openSync(filePath, 'r');

    const tailSize = Math.min(stat.size, 65536 + 22);
    const tailOffset = stat.size - tailSize;
    const tailBuf = readExactSync(fd, tailSize, tailOffset);
    if (!tailBuf) return null;

    let eocdPos = -1;
    for (let i = tailSize - 22; i >= 0; i -= 1) {
      if (tailBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailSize) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos < 0) return null;

    const totalEntries = tailBuf.readUInt16LE(eocdPos + 10);
    const cdSize = tailBuf.readUInt32LE(eocdPos + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdPos + 16);
    if (
      cdOffset === 0xffffffff ||
      cdSize === 0xffffffff ||
      cdSize > MAX_ZIP_CD_BYTES ||
      cdOffset + cdSize > stat.size
    ) {
      return null;
    }

    const cdBuf = readExactSync(fd, cdSize, cdOffset);
    if (!cdBuf) return null;

    let ptr = 0;
    for (let i = 0; i < totalEntries && ptr + 46 <= cdBuf.length; i += 1) {
      if (cdBuf.readUInt32LE(ptr) !== ZIP_CEN_SIG) break;
      const compressionMethod = cdBuf.readUInt16LE(ptr + 10);
      const compSize = cdBuf.readUInt32LE(ptr + 20);
      const uncompSize = cdBuf.readUInt32LE(ptr + 24);
      const fileNameLen = cdBuf.readUInt16LE(ptr + 28);
      const extraLen = cdBuf.readUInt16LE(ptr + 30);
      const commentLen = cdBuf.readUInt16LE(ptr + 32);
      const localHeaderOffset = cdBuf.readUInt32LE(ptr + 42);
      const nameEnd = ptr + 46 + fileNameLen;
      if (nameEnd > cdBuf.length) break;

      const entryName = cdBuf.toString('utf-8', ptr + 46, nameEnd).replace(/\\/g, '/');
      ptr = nameEnd + extraLen + commentLen;

      if (!matcher(entryName)) continue;
      if (uncompSize > maxUncompressedBytes || compSize > maxUncompressedBytes * 2) continue;
      if (localHeaderOffset + 30 > stat.size) continue;

      const locBuf = readExactSync(fd, 30, localHeaderOffset);
      if (!locBuf || locBuf.readUInt32LE(0) !== ZIP_LOC_SIG) continue;
      const locNameLen = locBuf.readUInt16LE(26);
      const locExtraLen = locBuf.readUInt16LE(28);
      const dataOffset = localHeaderOffset + 30 + locNameLen + locExtraLen;
      if (dataOffset + compSize > stat.size) continue;

      const compBuf = readExactSync(fd, compSize, dataOffset);
      if (!compBuf) continue;

      let outBuf: Buffer;
      if (compressionMethod === 0) {
        outBuf = compBuf;
      } else if (compressionMethod === 8) {
        outBuf = zlib.inflateRawSync(compBuf, { maxOutputLength: maxUncompressedBytes });
      } else {
        continue;
      }
      return {
        entryName,
        text: outBuf.toString('utf-8').replace(/^\uFEFF/, ''),
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function parseTomlField(section: string, key: string): string | undefined {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"'\\r\\n]+)["']`, 'm');
  const m = re.exec(section);
  return m?.[1]?.trim() || undefined;
}

export function inspectModArchive(filePath: string, adapter?: AdapterKind): ModArchiveMetadata {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return {};
  } catch {
    return {};
  }

  const cacheKey = `${filePath}:${stat.mtimeMs}:${stat.size}:${adapter || ''}`;
  const cached = MOD_META_CACHE.get(cacheKey);
  if (cached) return cached;

  const baseName = stripDisabledSuffix(path.basename(filePath)).toLowerCase();
  let meta: ModArchiveMetadata = {};

  if (baseName.endsWith('.jar')) {
    const fabric = readZipEntryText(filePath, (n) => n === 'fabric.mod.json');
    if (fabric) {
      try {
        const parsed = JSON.parse(fabric.text) as Record<string, unknown>;
        meta = {
          ...(parsed.id ? { modId: String(parsed.id).trim() } : {}),
          ...(parsed.name ? { modName: String(parsed.name).trim() } : {}),
          ...(parsed.version ? { modVersion: String(parsed.version).trim() } : {}),
        };
      } catch {
        // ignore malformed json
      }
    }

    if (!meta.modId) {
      const quilt = readZipEntryText(filePath, (n) => n === 'quilt.mod.json');
      if (quilt) {
        try {
          const parsed = JSON.parse(quilt.text) as { quilt_loader?: Record<string, unknown> };
          const ql = parsed.quilt_loader;
          const qMeta = (ql?.metadata && typeof ql.metadata === 'object'
            ? (ql.metadata as Record<string, unknown>)
            : {}) as Record<string, unknown>;
          if (ql) {
            meta = {
              ...(ql.id ? { modId: String(ql.id).trim() } : {}),
              ...(qMeta.name ? { modName: String(qMeta.name).trim() } : {}),
              ...(ql.version ? { modVersion: String(ql.version).trim() } : {}),
            };
          }
        } catch {
          // ignore malformed json
        }
      }
    }

    if (!meta.modId) {
      const toml = readZipEntryText(
        filePath,
        (n) => n === 'META-INF/neoforge.mods.toml' || n === 'META-INF/mods.toml'
      );
      if (toml) {
        const modSectionMatch = /\[\[mods\]\]([\s\S]*?)(?:\[\[|$)/.exec(toml.text);
        const modSection = modSectionMatch?.[1] || toml.text;
        const modId = parseTomlField(modSection, 'modId');
        const displayName = parseTomlField(modSection, 'displayName');
        let modVersion = parseTomlField(modSection, 'version');
        if (modVersion === '${file.jarVersion}') {
          const mf = readZipEntryText(filePath, (n) => n.toUpperCase() === 'META-INF/MANIFEST.MF');
          if (mf) {
            const implVer = /^Implementation-Version:\s*(.+)$/im.exec(mf.text);
            modVersion = implVer?.[1]?.trim() || undefined;
          } else {
            modVersion = undefined;
          }
        }
        meta = {
          ...(modId ? { modId } : {}),
          ...(displayName ? { modName: displayName } : {}),
          ...(modVersion ? { modVersion } : {}),
        };
      }
    }
  } else if (baseName.endsWith('.zip') && (!adapter || adapter === 'factorio')) {
    const infoEntry = readZipEntryText(filePath, (n) => n === 'info.json' || /^[^/]+\/info\.json$/.test(n));
    if (infoEntry) {
      try {
        const parsed = JSON.parse(infoEntry.text) as Record<string, unknown>;
        meta = {
          ...(parsed.name ? { modId: String(parsed.name).trim() } : {}),
          ...(parsed.title || parsed.name ? { modName: String(parsed.title || parsed.name).trim() } : {}),
          ...(parsed.version ? { modVersion: String(parsed.version).trim() } : {}),
        };
      } catch {
        // ignore malformed json
      }
    }
  }

  if (MOD_META_CACHE.size > 1000) {
    MOD_META_CACHE.clear();
  }
  MOD_META_CACHE.set(cacheKey, meta);
  return meta;
}

export const MAX_MOD_UPLOAD_BYTES = 256 * 1024 * 1024;

export const DEFAULT_MOD_LOCATIONS: Record<AdapterKind, { relativeDir: string; allowedExtensions: string[] }> = {
  minecraft: { relativeDir: 'mods', allowedExtensions: ['.jar'] },
  palworld: { relativeDir: 'Pal/Content/Paks', allowedExtensions: ['.pak'] },
  valheim: { relativeDir: 'BepInEx/plugins', allowedExtensions: ['.dll'] },
  factorio: { relativeDir: 'mods', allowedExtensions: ['.zip'] },
  '7dtd': { relativeDir: 'Mods', allowedExtensions: ['.zip', '.xml', '.dll'] },
  terraria: { relativeDir: 'Mods', allowedExtensions: ['.tmod'] },
  satisfactory: { relativeDir: 'FactoryGame/Mods', allowedExtensions: ['.smod', '.pak', '.zip'] },
  generic: { relativeDir: 'mods', allowedExtensions: ['*'] },
};

export interface LogFileInfo {
  id: string;
  name: string;
  source: 'logs' | 'crash-reports' | 'app-crash';
  filePath: string;
  sizeBytes: number;
  modifiedAt: string;
  compressed: boolean;
}

export interface ReadLogResult {
  filePath: string;
  content: string;
  totalLines: number;
  matchedLines: number;
  errorSummary: string;
}

export const KNOWN_MC_PROPERTIES: ServerPropertySchema[] = [
  { key: 'motd', label: '伺服器簡介 (MOTD)', type: 'string', requiresRestart: true },
  { key: 'max-players', label: '最大玩家人數', type: 'number', requiresRestart: true },
  {
    key: 'difficulty',
    label: '遊戲難度',
    type: 'select',
    options: ['peaceful', 'easy', 'normal', 'hard'],
    requiresRestart: false,
  },
  {
    key: 'gamemode',
    label: '預設遊戲模式',
    type: 'select',
    options: ['survival', 'creative', 'adventure', 'spectator'],
    requiresRestart: false,
  },
  { key: 'pvp', label: '允許玩家對戰 (PvP)', type: 'boolean', requiresRestart: true },
  { key: 'view-distance', label: '伺服器視距 (Chunks)', type: 'number', requiresRestart: true },
  { key: 'simulation-distance', label: '模擬距離 (Chunks)', type: 'number', requiresRestart: true },
  { key: 'online-mode', label: '正版驗證 (online-mode)', type: 'boolean', requiresRestart: true },
  { key: 'white-list', label: '啟用白名單 (white-list)', type: 'boolean', requiresRestart: false },
  { key: 'allow-flight', label: '允許飛行 (allow-flight)', type: 'boolean', requiresRestart: true },
  { key: 'spawn-protection', label: '重生點保護半徑', type: 'number', requiresRestart: true },
  { key: 'server-port', label: '伺服器連接埠', type: 'number', requiresRestart: true },
  { key: 'enable-rcon', label: '啟用 RCON 遠端控制', type: 'boolean', requiresRestart: true },
  { key: 'rcon.port', label: 'RCON 連接埠', type: 'number', requiresRestart: true },
];

const SCHEMA_MAP = new Map<string, ServerPropertySchema>(
  KNOWN_MC_PROPERTIES.map((s) => [s.key, s])
);

const ERROR_LINE_PATTERN = /(ERROR|FATAL|Exception|Caused by:|Traceback|Crash)/i;
const MAX_LOG_READ_BYTES = 16 * 1024 * 1024;
const VALID_PROP_KEY = /^[a-zA-Z0-9._-]+$/;

function unescapePropValue(raw: string): string {
  return raw.replace(/\\:/g, ':').replace(/\\=/g, '=');
}

function escapePropValue(val: string): string {
  return val.replace(/[\r\n]+/g, ' ');
}

function parsePropertiesText(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = unescapePropValue(line.slice(eqIdx + 1).trim());
    if (key) map[key] = val;
  }
  return map;
}

export function readServerProperties(workingDir: string): ReadPropertiesResult {
  if (!workingDir) {
    return { exists: false, filePath: '', entries: [], rawMap: {} };
  }
  const filePath = path.join(workingDir, 'server.properties');
  if (!fs.existsSync(filePath)) {
    return { exists: false, filePath, entries: [], rawMap: {} };
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const rawMap = parsePropertiesText(content);
  const entries: ServerPropertyEntry[] = [];
  const seen = new Set<string>();

  for (const schema of KNOWN_MC_PROPERTIES) {
    if (schema.key in rawMap) {
      seen.add(schema.key);
      entries.push({
        key: schema.key,
        value: rawMap[schema.key] ?? '',
        label: schema.label,
        type: schema.type,
        options: schema.options,
        requiresRestart: schema.requiresRestart,
        known: true,
      });
    }
  }

  for (const key of Object.keys(rawMap).sort()) {
    if (seen.has(key)) continue;
    entries.push({
      key,
      value: rawMap[key] ?? '',
      label: key,
      type: 'string',
      requiresRestart: true,
      known: false,
    });
  }

  return { exists: true, filePath, entries, rawMap };
}

export function writeServerProperties(
  workingDir: string,
  updates: Record<string, string>
): WritePropertiesResult {
  if (!workingDir) {
    throw new Error('尚未設定伺服器工作目錄 (workingDir)');
  }
  const filePath = path.join(workingDir, 'server.properties');
  const existingText = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
  const prevMap = parsePropertiesText(existingText);
  const lines = existingText ? existingText.split(/\r?\n/) : ['#Minecraft server properties'];

  const cleanUpdates = new Map<string, string>();
  const changedKeys: string[] = [];
  const requiresRestartKeys: string[] = [];

  for (const [rawKey, rawVal] of Object.entries(updates)) {
    const key = rawKey.trim();
    if (!key || !VALID_PROP_KEY.test(key)) continue;
    const nextVal = escapePropValue(String(rawVal ?? ''));
    cleanUpdates.set(key, nextVal);
    if ((prevMap[key] ?? '') !== nextVal) {
      changedKeys.push(key);
      const schema = SCHEMA_MAP.get(key);
      if (schema ? schema.requiresRestart : true) {
        requiresRestartKeys.push(key);
      }
    }
  }

  const remaining = new Map(cleanUpdates);
  const seenUpdated = new Set<string>();
  const nextLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
      nextLines.push(line);
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      nextLines.push(line);
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    if (remaining.has(key)) {
      const val = remaining.get(key) ?? '';
      remaining.delete(key);
      seenUpdated.add(key);
      nextLines.push(`${key}=${val}`);
    } else if (seenUpdated.has(key)) {
      continue;
    } else {
      nextLines.push(line);
    }
  }

  for (const [key, val] of remaining.entries()) {
    nextLines.push(`${key}=${val}`);
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${nextLines.join('\n').replace(/\n+$/, '')}\n`, 'utf-8');

  return {
    ok: true,
    filePath,
    changedKeys,
    requiresRestartKeys,
  };
}

export function getDefaultModLocation(adapter?: AdapterKind): { relativeDir: string; allowedExtensions: string[] } {
  return DEFAULT_MOD_LOCATIONS[adapter || 'minecraft'] || DEFAULT_MOD_LOCATIONS.generic;
}

export function stripDisabledSuffix(fileName: string): string {
  return fileName.toLowerCase().endsWith('.disabled')
    ? fileName.slice(0, fileName.length - '.disabled'.length)
    : fileName;
}

export function resolveAllowedModExtensions(opts?: ModLocationOptions): string[] {
  return [...getDefaultModLocation(opts?.adapter).allowedExtensions];
}

export function isAllowedModFileName(fileName: string, allowedExtensions: string[]): boolean {
  const clean = stripDisabledSuffix(fileName).toLowerCase();
  if (!clean || clean.startsWith('.')) return false;
  if (allowedExtensions.includes('*')) return true;
  return allowedExtensions.some((ext) => clean.endsWith(ext));
}

export function resolveModsDir(workingDir: string, opts?: ModLocationOptions): string {
  if (!workingDir) {
    throw new Error('尚未設定伺服器工作目錄');
  }
  const baseRoot = path.resolve(workingDir);
  const relRaw = String(getDefaultModLocation(opts?.adapter).relativeDir)
    .trim()
    .replace(/\\/g, '/');
  if (!relRaw || path.isAbsolute(relRaw) || /^[a-zA-Z]:/.test(relRaw)) {
    throw new Error('模組目錄必須是位於伺服器工作目錄內的相對路徑');
  }
  const parts = relRaw.split('/').filter(Boolean);
  if (parts.some((seg) => seg === '..')) {
    throw new Error('模組目錄路徑不可包含 ..');
  }
  const resolved = path.resolve(baseRoot, ...parts);
  if (!isPathInside(resolved, baseRoot, true)) {
    throw new Error('模組目錄路徑超出伺服器工作目錄範圍');
  }
  return resolved;
}

export function assertSafeModFileName(
  modsDir: string,
  fileName: string,
  allowedExtensions: string[] = ['.jar']
): string {
  const clean = String(fileName || '').trim();
  if (!clean || path.basename(clean) !== clean || clean.startsWith('.') || /[\\/]/.test(clean)) {
    throw new Error('非法的模組檔名');
  }
  if (!isAllowedModFileName(clean, allowedExtensions)) {
    const label = allowedExtensions.includes('*') ? '任意一般檔案' : allowedExtensions.join(' / ');
    throw new Error(`只支援 ${label}（或 .disabled）模組檔案`);
  }
  const fullPath = path.join(modsDir, clean);
  if (!isPathInside(fullPath, modsDir, true)) {
    throw new Error('檔案路徑超出 mods 目錄範圍');
  }
  return fullPath;
}

export function listMods(
  workingDir: string,
  opts?: ModLocationOptions
): {
  modsDir: string;
  relativeDir: string;
  allowedExtensions: string[];
  exists: boolean;
  mods: ModItemInfo[];
} {
  const defaults = getDefaultModLocation(opts?.adapter);
  const relativeDir = defaults.relativeDir;
  const allowedExtensions = resolveAllowedModExtensions(opts);
  if (!workingDir) {
    return { modsDir: '', relativeDir, allowedExtensions, exists: false, mods: [] };
  }
  const modsDir = resolveModsDir(workingDir, opts);
  if (!fs.existsSync(modsDir)) {
    return { modsDir, relativeDir, allowedExtensions, exists: false, mods: [] };
  }

  const mods: ModItemInfo[] = [];
  for (const entry of fs.readdirSync(modsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    if (!isAllowedModFileName(entry.name, allowedExtensions)) continue;
    const fullPath = path.join(modsDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    const enabled = !entry.name.toLowerCase().endsWith('.disabled');
    const displayName = enabled ? entry.name : stripDisabledSuffix(entry.name);
    const meta = inspectModArchive(fullPath, opts?.adapter);

    mods.push({
      fileName: entry.name,
      displayName,
      enabled,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      ...(meta.modId ? { modId: meta.modId } : {}),
      ...(meta.modName ? { modName: meta.modName } : {}),
      ...(meta.modVersion ? { modVersion: meta.modVersion } : {}),
    });
  }

  mods.sort((a, b) => (a.modName || a.displayName).localeCompare(b.modName || b.displayName, 'en'));
  return { modsDir, relativeDir, allowedExtensions, exists: true, mods };
}

export function toggleMod(
  workingDir: string,
  fileName: string,
  enable: boolean,
  opts?: ModLocationOptions
): ModItemInfo {
  const modsDir = resolveModsDir(workingDir, opts);
  const allowedExtensions = resolveAllowedModExtensions(opts);
  const srcPath = assertSafeModFileName(modsDir, fileName, allowedExtensions);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`找不到模組檔案：${fileName}`);
  }

  const isCurrentlyEnabled = !fileName.toLowerCase().endsWith('.disabled');
  let nextName = fileName;
  if (enable && !isCurrentlyEnabled) {
    nextName = stripDisabledSuffix(fileName);
  } else if (!enable && isCurrentlyEnabled) {
    nextName = `${fileName}.disabled`;
  }

  const dstPath = assertSafeModFileName(modsDir, nextName, allowedExtensions);
  if (srcPath !== dstPath) {
    if (fs.existsSync(dstPath)) {
      throw new Error(`目標檔名已存在：${nextName}`);
    }
    fs.renameSync(srcPath, dstPath);
  }

  const stat = fs.statSync(dstPath);
  const enabled = !nextName.toLowerCase().endsWith('.disabled');
  const displayName = enabled ? nextName : stripDisabledSuffix(nextName);
  const meta = inspectModArchive(dstPath, opts?.adapter);
  return {
    fileName: nextName,
    displayName,
    enabled,
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    ...(meta.modId ? { modId: meta.modId } : {}),
    ...(meta.modName ? { modName: meta.modName } : {}),
    ...(meta.modVersion ? { modVersion: meta.modVersion } : {}),
  };
}

export function importMods(
  workingDir: string,
  sourcePaths: string[],
  opts?: ModLocationOptions
): { imported: string[]; skipped: string[] } {
  const modsDir = resolveModsDir(workingDir, opts);
  const allowedExtensions = resolveAllowedModExtensions(opts);
  fs.mkdirSync(modsDir, { recursive: true });

  const imported: string[] = [];
  const skipped: string[] = [];

  for (const src of sourcePaths) {
    const cleanSrc = String(src || '').trim();
    if (!cleanSrc || !fs.existsSync(cleanSrc)) {
      skipped.push(cleanSrc || '(empty)');
      continue;
    }
    const baseName = path.basename(cleanSrc);
    if (!isAllowedModFileName(baseName, allowedExtensions) || baseName.toLowerCase().endsWith('.disabled')) {
      skipped.push(baseName);
      continue;
    }
    try {
      if (!fs.statSync(cleanSrc).isFile()) {
        skipped.push(baseName);
        continue;
      }
    } catch {
      skipped.push(baseName);
      continue;
    }
    const dstPath = assertSafeModFileName(modsDir, baseName, allowedExtensions);
    if (normalizePathForCompare(cleanSrc) === normalizePathForCompare(dstPath)) {
      skipped.push(baseName);
      continue;
    }
    fs.copyFileSync(cleanSrc, dstPath);
    imported.push(baseName);
  }

  return { imported, skipped };
}

export function deleteMod(workingDir: string, fileName: string, opts?: ModLocationOptions): boolean {
  const modsDir = resolveModsDir(workingDir, opts);
  const allowedExtensions = resolveAllowedModExtensions(opts);
  const fullPath = assertSafeModFileName(modsDir, fileName, allowedExtensions);
  if (!fs.existsSync(fullPath)) return false;
  fs.unlinkSync(fullPath);
  return true;
}

export function saveUploadedModBuffer(
  workingDir: string,
  fileName: string,
  data: Buffer,
  expectedSha256?: string,
  opts?: ModLocationOptions
): { fileName: string; sizeBytes: number; sha256: string } {
  const modsDir = resolveModsDir(workingDir, opts);
  const allowedExtensions = resolveAllowedModExtensions(opts);
  fs.mkdirSync(modsDir, { recursive: true });
  const cleanName = path.basename(String(fileName || '').trim());
  if (cleanName.toLowerCase().endsWith('.disabled')) {
    throw new Error('上傳模組檔案不可為 .disabled 副檔名');
  }
  const dstPath = assertSafeModFileName(modsDir, cleanName, allowedExtensions);
  if (data.byteLength > MAX_MOD_UPLOAD_BYTES) {
    throw new Error(`模組檔案超過上限（${Math.round(MAX_MOD_UPLOAD_BYTES / 1024 / 1024)} MB）`);
  }
  const actualSha256 = crypto.createHash('sha256').update(data).digest('hex');
  if (expectedSha256 && expectedSha256.trim().toLowerCase() !== actualSha256) {
    throw new Error('模組 SHA-256 校驗失敗');
  }
  const tmpPath = path.join(modsDir, `.gsm-upload-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, dstPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return { fileName: cleanName, sizeBytes: data.byteLength, sha256: actualSha256 };
}

export function listLogFiles(workingDir: string, crashLogsDir?: string): LogFileInfo[] {
  const sources: Array<{ dir: string; source: LogFileInfo['source'] }> = [];
  if (workingDir) {
    sources.push({ dir: path.join(workingDir, 'logs'), source: 'logs' });
    sources.push({ dir: path.join(workingDir, 'crash-reports'), source: 'crash-reports' });
  }
  if (crashLogsDir) {
    sources.push({ dir: crashLogsDir, source: 'app-crash' });
  }

  const files: LogFileInfo[] = [];
  for (const { dir, source } of sources) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      const compressed = lower.endsWith('.log.gz') || lower.endsWith('.gz');
      if (!lower.endsWith('.log') && !lower.endsWith('.txt') && !compressed) continue;
      const fullPath = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      files.push({
        id: `${source}:${entry.name}`,
        name: entry.name,
        source,
        filePath: fullPath,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        compressed,
      });
    }
  }

  files.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
  return files;
}

export function extractErrorSummary(text: string, maxLines = 60): string {
  const lines = text.split(/\r?\n/);
  const picked: string[] = [];
  for (const line of lines) {
    if (ERROR_LINE_PATTERN.test(line)) {
      picked.push(line);
      if (picked.length >= maxLines) break;
    }
  }
  return picked.join('\n');
}

export function readLogFile(
  filePath: string,
  allowedDirs: string[],
  opts: { errorsOnly?: boolean; search?: string; maxLines?: number } = {}
): ReadLogResult {
  const resolved = path.resolve(filePath);
  const validAllowedDirs = allowedDirs.filter((dir) => typeof dir === 'string' && dir.trim().length > 0);
  const allowed = validAllowedDirs.some((dir) => isPathInside(resolved, dir));
  if (!allowed) {
    throw new Error('拒絕存取：日誌檔案不在允許的伺服器目錄中');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到日誌檔案：${path.basename(resolved)}`);
  }

  let text: string;
  if (resolved.toLowerCase().endsWith('.gz')) {
    const stat = fs.statSync(resolved);
    if (stat.size > MAX_LOG_READ_BYTES) {
      throw new Error('壓縮日誌檔案過大（超過 16 MB 上限），請直接開啟檔案檢視');
    }
    const rawBuf = fs.readFileSync(resolved);
    if (rawBuf.byteLength > MAX_LOG_READ_BYTES) {
      throw new Error('壓縮日誌檔案過大（超過 16 MB 上限），請直接開啟檔案檢視');
    }
    text = zlib.gunzipSync(rawBuf, { maxOutputLength: MAX_LOG_READ_BYTES }).toString('utf-8');
  } else {
    const stat = fs.statSync(resolved);
    if (stat.size > MAX_LOG_READ_BYTES) {
      const fd = fs.openSync(resolved, 'r');
      try {
        const buf = Buffer.alloc(MAX_LOG_READ_BYTES);
        const startPos = Math.max(0, stat.size - MAX_LOG_READ_BYTES);
        const bytesRead = fs.readSync(fd, buf, 0, MAX_LOG_READ_BYTES, startPos);
        text = buf.subarray(0, bytesRead).toString('utf-8');
      } finally {
        fs.closeSync(fd);
      }
    } else {
      text = fs.readFileSync(resolved, 'utf-8');
    }
  }

  const allLines = text.split(/\r?\n/);
  const searchLower = opts.search?.trim().toLowerCase() || '';

  const filtered = allLines.filter((line) => {
    if (opts.errorsOnly && !ERROR_LINE_PATTERN.test(line)) return false;
    if (searchLower && !line.toLowerCase().includes(searchLower)) return false;
    return true;
  });

  const rawMax = Number(opts.maxLines);
  const maxLines = Number.isFinite(rawMax) ? Math.max(50, Math.min(5000, Math.floor(rawMax))) : 800;
  const tail = filtered.length > maxLines ? filtered.slice(-maxLines) : filtered;

  return {
    filePath: resolved,
    content: tail.join('\n'),
    totalLines: allLines.length,
    matchedLines: filtered.length,
    errorSummary: extractErrorSummary(text),
  };
}

export const MAX_LOG_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export interface RawLogFilePayload {
  fileName: string;
  filePath: string;
  buffer: Buffer;
  sizeBytes: number;
}

export function readRawLogFileBytes(
  filePath: string,
  allowedDirs: string[],
  maxBytes = MAX_LOG_DOWNLOAD_BYTES
): RawLogFilePayload {
  const resolved = path.resolve(filePath);
  const validAllowedDirs = allowedDirs.filter((dir) => typeof dir === 'string' && dir.trim().length > 0);
  const allowed = validAllowedDirs.some((dir) => isPathInside(resolved, dir));
  if (!allowed) {
    throw new Error('拒絕存取：日誌檔案不在允許的伺服器目錄中');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到日誌檔案：${path.basename(resolved)}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`目標不是有效的日誌檔案：${path.basename(resolved)}`);
  }
  if (stat.size > maxBytes) {
    throw new Error('日誌檔案過大（超過 20 MB 傳輸上限）');
  }
  const buffer = fs.readFileSync(resolved);
  return {
    fileName: path.basename(resolved),
    filePath: resolved,
    buffer,
    sizeBytes: buffer.byteLength,
  };
}

export function deleteLogFile(
  filePath: string,
  allowedDirs: string[]
): { deleted: boolean; truncated: boolean } {
  const resolved = path.resolve(filePath);
  const validAllowedDirs = allowedDirs.filter((dir) => typeof dir === 'string' && dir.trim().length > 0);
  const allowed = validAllowedDirs.some((dir) => isPathInside(resolved, dir));
  if (!allowed) {
    throw new Error('拒絕存取：日誌檔案不在允許的伺服器目錄中');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到日誌檔案：${path.basename(resolved)}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`目標不是有效的日誌檔案：${path.basename(resolved)}`);
  }
  try {
    fs.unlinkSync(resolved);
    return { deleted: true, truncated: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
      try {
        fs.truncateSync(resolved, 0);
        return { deleted: false, truncated: true };
      } catch {
        throw new Error('此日誌檔案正由伺服器佔用中，無法刪除；請先關閉伺服器或選擇其他歷史日誌');
      }
    }
    throw err;
  }
}
