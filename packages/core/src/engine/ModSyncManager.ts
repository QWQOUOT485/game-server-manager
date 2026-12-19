import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AdapterKind, ModDistributionTag, ServerProfile } from '../types/server.js';
import {
  getDefaultModLocation,
  isAllowedModFileName,
  resolveAllowedModExtensions,
  resolveModsDir,
  stripDisabledSuffix,
} from './ServerFilesManager.js';

export interface ModArchiveMetadata {
  modId?: string;
  modName?: string;
  modVersion?: string;
  suggestedTag?: ModDistributionTag;
}

export interface ModSyncManifestFile {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  modId?: string;
  modName?: string;
  modVersion?: string;
  tag: 'required' | 'optional';
  cdnUrl?: string;
  modrinthProjectId?: string;
  hostPath: string;
}

export interface ModSyncManifest {
  version: 1;
  profileId: string;
  serverName: string;
  adapter: AdapterKind;
  relativeDir: string;
  generatedAt: string;
  revision: string;
  files: ModSyncManifestFile[];
}

export interface SyncInvitePayload {
  v: 1;
  name: string;
  url: string;
  profileId: string;
  token: string;
  tlsFingerprint?: string;
}

export interface ModrinthLookupResult {
  projectId: string;
  versionNumber: string;
  downloadUrl: string;
  fileName: string;
}

interface ModrinthCacheEntry {
  checkedAtMs: number;
  result: ModrinthLookupResult | null;
}

const SYNC_INVITE_PREFIX = 'GSM-SYNC:';
const CACHE_TTL_FOUND_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_TTL_MISS_MS = 24 * 60 * 60 * 1000;
const MODRINTH_BATCH_SIZE = 100;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const MOD_META_CACHE = new Map<string, ModArchiveMetadata>();

export function generateSyncToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function encodeSyncInviteCode(payload: SyncInvitePayload): string {
  const normalized: SyncInvitePayload = {
    v: 1,
    name: String(payload.name || '').trim(),
    url: String(payload.url || '').trim().replace(/\/+$/, ''),
    profileId: String(payload.profileId || '').trim(),
    token: String(payload.token || '').trim(),
    ...(payload.tlsFingerprint?.trim() ? { tlsFingerprint: payload.tlsFingerprint.trim() } : {}),
  };
  return `${SYNC_INVITE_PREFIX}${Buffer.from(JSON.stringify(normalized), 'utf-8').toString('base64url')}`;
}

export function decodeSyncInviteCode(raw: string): SyncInvitePayload {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('邀請碼不可為空');
  }
  const body = trimmed.startsWith(SYNC_INVITE_PREFIX)
    ? trimmed.slice(SYNC_INVITE_PREFIX.length).trim()
    : trimmed;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as Record<string, unknown>;
  } catch {
    throw new Error('邀請碼格式無效');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('邀請碼內容無效');
  }
  const rawUrl = String(parsed.url || '').trim().replace(/\/+$/, '');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('邀請碼中的伺服器網址格式無效');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('邀請碼只支援 HTTP 或 HTTPS 協定');
  }
  const profileId = String(parsed.profileId || '').trim();
  const token = String(parsed.token || '').trim();
  if (!profileId || !token) {
    throw new Error('邀請碼缺少伺服器 ID 或同步金鑰');
  }
  const tlsFingerprint =
    typeof parsed.tlsFingerprint === 'string' && parsed.tlsFingerprint.trim()
      ? parsed.tlsFingerprint.trim()
      : undefined;
  return {
    v: 1,
    name: String(parsed.name || profileId).trim(),
    url: `${parsedUrl.origin}${parsedUrl.pathname}`.replace(/\/+$/, ''),
    profileId,
    token,
    ...(tlsFingerprint ? { tlsFingerprint } : {}),
  };
}

/**
 * Pure-Node ZIP central-directory reader for small metadata entries inside .jar / .zip archives.
 */
export function readZipEntryText(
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
    const tailBuf = Buffer.allocUnsafe(tailSize);
    fs.readSync(fd, tailBuf, 0, tailSize, tailOffset);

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
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || cdOffset + cdSize > stat.size) {
      return null;
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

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

      const locBuf = Buffer.allocUnsafe(30);
      fs.readSync(fd, locBuf, 0, 30, localHeaderOffset);
      if (locBuf.readUInt32LE(0) !== ZIP_LOC_SIG) continue;
      const locNameLen = locBuf.readUInt16LE(26);
      const locExtraLen = locBuf.readUInt16LE(28);
      const dataOffset = localHeaderOffset + 30 + locNameLen + locExtraLen;
      if (dataOffset + compSize > stat.size) continue;

      const compBuf = Buffer.allocUnsafe(compSize);
      fs.readSync(fd, compBuf, 0, compSize, dataOffset);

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
        const env = String(parsed.environment || '').trim().toLowerCase();
        meta = {
          ...(parsed.id ? { modId: String(parsed.id).trim() } : {}),
          ...(parsed.name ? { modName: String(parsed.name).trim() } : {}),
          ...(parsed.version ? { modVersion: String(parsed.version).trim() } : {}),
          ...(env === 'server' ? { suggestedTag: 'server-only' as const } : {}),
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
        const displayTest = parseTomlField(modSection, 'displayTest');
        if (modVersion === '${file.jarVersion}') {
          const mf = readZipEntryText(filePath, (n) => n.toUpperCase() === 'META-INF/MANIFEST.MF');
          if (mf) {
            const implVer = /^Implementation-Version:\s*(.+)$/im.exec(mf.text);
            modVersion = implVer?.[1]?.trim() || undefined;
          } else {
            modVersion = undefined;
          }
        }
        const serverOnlyHint =
          displayTest === 'IGNORE_SERVER_VERSION'
            ? undefined
            : /side\s*=\s*["']SERVER["']/i.test(toml.text) && !/side\s*=\s*["'](BOTH|CLIENT)["']/i.test(toml.text)
              ? ('server-only' as const)
              : undefined;
        meta = {
          ...(modId ? { modId } : {}),
          ...(displayName ? { modName: displayName } : {}),
          ...(modVersion ? { modVersion } : {}),
          ...(serverOnlyHint ? { suggestedTag: serverOnlyHint } : {}),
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

export async function computeFileHashes(filePath: string): Promise<{ sha256: string; sha512: string }> {
  return new Promise((resolve, reject) => {
    const h256 = crypto.createHash('sha256');
    const h512 = crypto.createHash('sha512');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      h256.update(chunk);
      h512.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => {
      resolve({
        sha256: h256.digest('hex'),
        sha512: h512.digest('hex'),
      });
    });
  });
}

function loadModrinthCache(cacheFilePath: string): Record<string, ModrinthCacheEntry> {
  try {
    if (!fs.existsSync(cacheFilePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cacheFilePath, 'utf-8')) as Record<string, ModrinthCacheEntry>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveModrinthCache(cacheFilePath: string, cache: Record<string, ModrinthCacheEntry>): void {
  try {
    fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
    const tmp = `${cacheFilePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf-8');
    fs.renameSync(tmp, cacheFilePath);
  } catch {
    // non-fatal cache write error
  }
}

export async function lookupModrinthHashes(
  sha512List: string[],
  cacheFilePath: string,
  fetchFn: typeof fetch = fetch
): Promise<Map<string, ModrinthLookupResult>> {
  const out = new Map<string, ModrinthLookupResult>();
  const unique = Array.from(new Set(sha512List.map((h) => h.toLowerCase()).filter((h) => /^[a-f0-9]{128}$/.test(h))));
  if (unique.length === 0) return out;

  const now = Date.now();
  const cache = loadModrinthCache(cacheFilePath);
  const toQuery: string[] = [];

  for (const hash of unique) {
    const entry = cache[hash];
    if (entry) {
      const ttl = entry.result ? CACHE_TTL_FOUND_MS : CACHE_TTL_MISS_MS;
      if (now - entry.checkedAtMs < ttl) {
        if (entry.result) out.set(hash, entry.result);
        continue;
      }
    }
    toQuery.push(hash);
  }

  let dirty = false;
  for (let i = 0; i < toQuery.length; i += MODRINTH_BATCH_SIZE) {
    const batch = toQuery.slice(i, i + MODRINTH_BATCH_SIZE);
    try {
      const res = await fetchFn('https://api.modrinth.com/v2/version_files', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'GameServerManager/ModSync (https://github.com/QWQOUOT485/game-server-manager)',
        },
        body: JSON.stringify({
          hashes: batch,
          algorithm: 'sha512',
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as Record<
        string,
        {
          project_id?: string;
          version_number?: string;
          files?: Array<{ url?: string; filename?: string; primary?: boolean; hashes?: { sha512?: string } }>;
        }
      >;
      for (const hash of batch) {
        const hit = data[hash];
        if (!hit || !Array.isArray(hit.files) || hit.files.length === 0) {
          cache[hash] = { checkedAtMs: now, result: null };
          dirty = true;
          continue;
        }
        const fileObj =
          hit.files.find((f) => f.hashes?.sha512?.toLowerCase() === hash) ||
          hit.files.find((f) => f.primary) ||
          hit.files[0];
        if (fileObj?.url && /^https:\/\//i.test(fileObj.url)) {
          const record: ModrinthLookupResult = {
            projectId: String(hit.project_id || ''),
            versionNumber: String(hit.version_number || ''),
            downloadUrl: fileObj.url,
            fileName: String(fileObj.filename || ''),
          };
          cache[hash] = { checkedAtMs: now, result: record };
          out.set(hash, record);
        } else {
          cache[hash] = { checkedAtMs: now, result: null };
        }
        dirty = true;
      }
    } catch {
      // Offline or Modrinth API unavailable: silently fall back to GSM host streaming
    }
  }

  if (dirty) {
    saveModrinthCache(cacheFilePath, cache);
  }
  return out;
}

export async function buildModSyncManifest(
  profile: ServerProfile,
  opts: {
    rootDir?: string;
    enableModrinthLookup?: boolean;
    downloadBasePath?: string;
    fetchFn?: typeof fetch;
  } = {}
): Promise<ModSyncManifest> {
  const locationOpts = { adapter: profile.adapter, modSync: profile.modSync };
  const defaults = getDefaultModLocation(profile.adapter);
  const relativeDir = profile.modSync?.relativeDir?.trim() || defaults.relativeDir;
  const modsDir = resolveModsDir(profile.launch.workingDir, locationOpts);
  const allowedExts = resolveAllowedModExtensions(locationOpts);
  const fileTags = profile.modSync?.fileTags || {};
  const downloadBasePath = (opts.downloadBasePath || `/sync/v1/${encodeURIComponent(profile.id)}/files`).replace(
    /\/+$/,
    ''
  );

  interface RawEntry {
    fileName: string;
    sizeBytes: number;
    sha256: string;
    sha512: string;
    meta: ModArchiveMetadata;
    tag: 'required' | 'optional';
  }

  const rawEntries: RawEntry[] = [];
  if (fs.existsSync(modsDir)) {
    for (const entry of fs.readdirSync(modsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('.')) continue;
      if (entry.name.toLowerCase().endsWith('.disabled')) continue;
      if (!isAllowedModFileName(entry.name, allowedExts)) continue;
      const tag = fileTags[entry.name] || 'required';
      if (tag === 'server-only') continue;

      const fullPath = path.join(modsDir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }
      const { sha256, sha512 } = await computeFileHashes(fullPath);
      const meta = inspectModArchive(fullPath, profile.adapter);
      rawEntries.push({
        fileName: entry.name,
        sizeBytes: stat.size,
        sha256,
        sha512,
        meta,
        tag,
      });
    }
  }

  rawEntries.sort((a, b) => a.fileName.localeCompare(b.fileName, 'en'));

  const shouldLookup =
    opts.enableModrinthLookup !== false &&
    profile.modSync?.enableModrinthLookup !== false &&
    Boolean(opts.rootDir) &&
    profile.adapter === 'minecraft';

  const modrinthMap = shouldLookup
    ? await lookupModrinthHashes(
        rawEntries.map((r) => r.sha512),
        path.join(opts.rootDir!, 'data', 'mod-hash-cache.json'),
        opts.fetchFn
      )
    : new Map<string, ModrinthLookupResult>();

  const files: ModSyncManifestFile[] = rawEntries.map((entry) => {
    const cdn = modrinthMap.get(entry.sha512.toLowerCase());
    return {
      fileName: entry.fileName,
      sizeBytes: entry.sizeBytes,
      sha256: entry.sha256,
      ...(entry.meta.modId ? { modId: entry.meta.modId } : {}),
      ...(entry.meta.modName ? { modName: entry.meta.modName } : {}),
      ...(entry.meta.modVersion || cdn?.versionNumber
        ? { modVersion: entry.meta.modVersion || cdn?.versionNumber }
        : {}),
      tag: entry.tag,
      ...(cdn?.downloadUrl ? { cdnUrl: cdn.downloadUrl } : {}),
      ...(cdn?.projectId ? { modrinthProjectId: cdn.projectId } : {}),
      hostPath: `${downloadBasePath}/${entry.sha256}`,
    };
  });

  const revisionInput = files.map((f) => `${f.fileName}:${f.sha256}:${f.tag}`).join('\n');
  const revision = crypto.createHash('sha256').update(revisionInput, 'utf-8').digest('hex').slice(0, 16);

  return {
    version: 1,
    profileId: profile.id,
    serverName: profile.name,
    adapter: profile.adapter,
    relativeDir,
    generatedAt: new Date().toISOString(),
    revision,
    files,
  };
}

export async function resolveManifestModFileByHash(
  profile: ServerProfile,
  sha256: string
): Promise<{ filePath: string; fileName: string; sizeBytes: number; sha256: string } | null> {
  const cleanHash = String(sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanHash)) return null;

  const locationOpts = { adapter: profile.adapter, modSync: profile.modSync };
  const modsDir = resolveModsDir(profile.launch.workingDir, locationOpts);
  if (!fs.existsSync(modsDir)) return null;
  const allowedExts = resolveAllowedModExtensions(locationOpts);
  const fileTags = profile.modSync?.fileTags || {};

  for (const entry of fs.readdirSync(modsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    if (entry.name.toLowerCase().endsWith('.disabled')) continue;
    if (!isAllowedModFileName(entry.name, allowedExts)) continue;
    const tag = fileTags[entry.name] || 'required';
    if (tag === 'server-only') continue;

    const fullPath = path.join(modsDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }
    const hashes = await computeFileHashes(fullPath);
    if (hashes.sha256 === cleanHash) {
      return {
        filePath: fullPath,
        fileName: entry.name,
        sizeBytes: stat.size,
        sha256: hashes.sha256,
      };
    }
  }
  return null;
}
