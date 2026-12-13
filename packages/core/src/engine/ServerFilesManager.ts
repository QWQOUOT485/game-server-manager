import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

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

export interface ModItemInfo {
  fileName: string;
  displayName: string;
  enabled: boolean;
  sizeBytes: number;
  modifiedAt: string;
}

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

function isPathInside(targetPath: string, parentDir: string): boolean {
  if (!parentDir) return false;
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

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
    if (!key) continue;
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
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) return line;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) return line;
    const key = line.slice(0, eqIdx).trim();
    if (!remaining.has(key)) return line;
    const val = remaining.get(key) ?? '';
    remaining.delete(key);
    return `${key}=${val}`;
  });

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

function getModsDir(workingDir: string): string {
  if (!workingDir) {
    throw new Error('尚未設定伺服器工作目錄');
  }
  return path.join(workingDir, 'mods');
}

function assertSafeModFileName(modsDir: string, fileName: string): string {
  const clean = String(fileName || '').trim();
  if (!clean || path.basename(clean) !== clean) {
    throw new Error('非法的模組檔名');
  }
  if (!clean.endsWith('.jar') && !clean.endsWith('.jar.disabled')) {
    throw new Error('只支援 .jar 或 .jar.disabled 模組檔案');
  }
  const fullPath = path.join(modsDir, clean);
  if (!isPathInside(fullPath, modsDir)) {
    throw new Error('檔案路徑超出 mods 目錄範圍');
  }
  return fullPath;
}

export function listMods(workingDir: string): { modsDir: string; exists: boolean; mods: ModItemInfo[] } {
  if (!workingDir) {
    return { modsDir: '', exists: false, mods: [] };
  }
  const modsDir = getModsDir(workingDir);
  if (!fs.existsSync(modsDir)) {
    return { modsDir, exists: false, mods: [] };
  }

  const mods: ModItemInfo[] = [];
  for (const entry of fs.readdirSync(modsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith('.jar') && !lower.endsWith('.jar.disabled')) continue;
    const fullPath = path.join(modsDir, entry.name);
    const stat = fs.statSync(fullPath);
    const enabled = lower.endsWith('.jar');
    const displayName = enabled
      ? entry.name
      : entry.name.slice(0, entry.name.length - '.disabled'.length);

    mods.push({
      fileName: entry.name,
      displayName,
      enabled,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    });
  }

  mods.sort((a, b) => a.displayName.localeCompare(b.displayName, 'en'));
  return { modsDir, exists: true, mods };
}

export function toggleMod(workingDir: string, fileName: string, enable: boolean): ModItemInfo {
  const modsDir = getModsDir(workingDir);
  const srcPath = assertSafeModFileName(modsDir, fileName);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`找不到模組檔案：${fileName}`);
  }

  const isCurrentlyEnabled = fileName.toLowerCase().endsWith('.jar');
  let nextName = fileName;
  if (enable && !isCurrentlyEnabled) {
    nextName = fileName.slice(0, fileName.length - '.disabled'.length);
  } else if (!enable && isCurrentlyEnabled) {
    nextName = `${fileName}.disabled`;
  }

  const dstPath = assertSafeModFileName(modsDir, nextName);
  if (srcPath !== dstPath) {
    if (fs.existsSync(dstPath)) {
      throw new Error(`目標檔名已存在：${nextName}`);
    }
    fs.renameSync(srcPath, dstPath);
  }

  const stat = fs.statSync(dstPath);
  const enabled = nextName.toLowerCase().endsWith('.jar');
  return {
    fileName: nextName,
    displayName: enabled ? nextName : nextName.slice(0, nextName.length - '.disabled'.length),
    enabled,
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };
}

export function importMods(
  workingDir: string,
  sourcePaths: string[]
): { imported: string[]; skipped: string[] } {
  const modsDir = getModsDir(workingDir);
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
    if (!baseName.toLowerCase().endsWith('.jar')) {
      skipped.push(baseName);
      continue;
    }
    const dstPath = assertSafeModFileName(modsDir, baseName);
    fs.copyFileSync(cleanSrc, dstPath);
    imported.push(baseName);
  }

  return { imported, skipped };
}

export function deleteMod(workingDir: string, fileName: string): boolean {
  const modsDir = getModsDir(workingDir);
  const fullPath = assertSafeModFileName(modsDir, fileName);
  if (!fs.existsSync(fullPath)) return false;
  fs.unlinkSync(fullPath);
  return true;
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
      const stat = fs.statSync(fullPath);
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
  const allowed = allowedDirs.some((dir) => isPathInside(resolved, dir));
  if (!allowed) {
    throw new Error('拒絕存取：日誌檔案不在允許的伺服器目錄中');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到日誌檔案：${path.basename(resolved)}`);
  }

  const rawBuf = fs.readFileSync(resolved);
  const text = resolved.toLowerCase().endsWith('.gz')
    ? zlib.gunzipSync(rawBuf).toString('utf-8')
    : rawBuf.toString('utf-8');

  const allLines = text.split(/\r?\n/);
  const searchLower = opts.search?.trim().toLowerCase() || '';

  const filtered = allLines.filter((line) => {
    if (opts.errorsOnly && !ERROR_LINE_PATTERN.test(line)) return false;
    if (searchLower && !line.toLowerCase().includes(searchLower)) return false;
    return true;
  });

  const maxLines = Math.max(50, Math.min(5000, opts.maxLines ?? 800));
  const tail = filtered.length > maxLines ? filtered.slice(-maxLines) : filtered;

  return {
    filePath: resolved,
    content: tail.join('\n'),
    totalLines: allLines.length,
    matchedLines: filtered.length,
    errorSummary: extractErrorSummary(text),
  };
}
