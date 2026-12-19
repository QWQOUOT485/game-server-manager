import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type tls from 'node:tls';
import {
  computeFileHashes,
  inspectModArchive,
  type AdapterKind,
  type ModSyncManifest,
  type ModSyncManifestFile,
  type SyncInvitePayload,
} from '@gsm/core';

export const SYNC_STATE_FILE = '.gsm-sync-state.json';

export interface LocalModStateFile {
  version: 1;
  profileId: string;
  revision?: string;
  updatedAt: string;
  files: Record<string, { sha256: string; modId?: string; modVersion?: string; tag: 'required' | 'optional' }>;
}

export interface LocalScannedMod {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  modId?: string;
  modName?: string;
  modVersion?: string;
}

export interface LocalTargetScan {
  targetDir: string;
  files: LocalScannedMod[];
  state: LocalModStateFile | null;
}

export interface ModSyncDiffAdd {
  kind: 'add';
  file: ModSyncManifestFile;
}

export interface ModSyncDiffUpdate {
  kind: 'update';
  file: ModSyncManifestFile;
  oldFileName: string;
  oldVersion?: string;
  newVersion?: string;
}

export interface ModSyncDiffRemove {
  kind: 'remove';
  fileName: string;
  reason: 'server-removed' | 'optional-unselected';
}

export interface ModSyncOptionalItem {
  file: ModSyncManifestFile;
  installed: boolean;
  selected: boolean;
}

export interface ModSyncPlan {
  manifestRevision: string;
  targetDir: string;
  add: ModSyncDiffAdd[];
  update: ModSyncDiffUpdate[];
  remove: ModSyncDiffRemove[];
  optional: ModSyncOptionalItem[];
  unchanged: ModSyncManifestFile[];
  localKeep: LocalScannedMod[];
}

export interface ModSyncProgressEvent {
  fileName: string;
  source: 'cdn' | 'host' | 'remove';
  phase: 'downloading' | 'verifying' | 'done' | 'fallback' | 'error';
  completed: number;
  total: number;
  percent: number;
  message?: string;
}

export interface ModSyncExecutionResult {
  ok: boolean;
  downloaded: number;
  removed: number;
  cdnHits: number;
  hostFallbacks: number;
  lockedFiles: string[];
  errors: string[];
}

function normalizeFingerprint(fp: string): string {
  return String(fp || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
}

function getCertSha256Fingerprint(socket: tls.TLSSocket): string {
  const cert = socket.getPeerCertificate();
  if (!cert || !cert.raw || cert.raw.length === 0) return '';
  return crypto.createHash('sha256').update(cert.raw).digest('hex').toLowerCase();
}

function requestWithOptionalPin(
  urlStr: string,
  headers: Record<string, string>,
  tlsFingerprint?: string,
  timeoutMs = 20_000,
  redirectsLeft = 5
): Promise<{ status: number; headers: http.IncomingHttpHeaders; res: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      reject(new Error(`Invalid URL: ${urlStr}`));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error(`Unsupported protocol: ${parsed.protocol}`));
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const expectedPin = normalizeFingerprint(tlsFingerprint || '');
    const client = isHttps ? https : http;

    const req = client.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
        timeout: timeoutMs,
        ...(isHttps && expectedPin ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        if (isHttps && expectedPin) {
          const tlsSock = res.socket as tls.TLSSocket;
          const actualPin = getCertSha256Fingerprint(tlsSock);
          if (!actualPin || actualPin !== expectedPin) {
            res.destroy();
            reject(new Error('TLS certificate fingerprint mismatch (possible MITM or cert changed)'));
            return;
          }
        }
        const status = res.statusCode || 0;
        const loc = res.headers.location;
        if (status >= 300 && status < 400 && loc && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(loc, parsed).toString();
          resolve(requestWithOptionalPin(nextUrl, headers, tlsFingerprint, timeoutMs, redirectsLeft - 1));
          return;
        }
        resolve({ status, headers: res.headers, res });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function readResponseBuffer(res: http.IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error('Response exceeded maximum allowed size');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function fetchModSyncManifest(invite: SyncInvitePayload): Promise<ModSyncManifest> {
  const url = `${invite.url.replace(/\/+$/, '')}/sync/v1/${encodeURIComponent(invite.profileId)}/manifest.json`;
  const { status, res } = await requestWithOptionalPin(
    url,
    { 'X-GSM-Sync-Token': invite.token, Accept: 'application/json' },
    invite.tlsFingerprint,
    15_000
  );
  const bodyBuf = await readResponseBuffer(res, 10 * 1024 * 1024);
  if (status !== 200) {
    let msg = `HTTP ${status}`;
    try {
      const errJson = JSON.parse(bodyBuf.toString('utf-8')) as { error?: string };
      if (errJson.error) msg = errJson.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  const manifest = JSON.parse(bodyBuf.toString('utf-8')) as ModSyncManifest;
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files)) {
    throw new Error('Invalid manifest payload from server');
  }
  return manifest;
}

export function loadLocalSyncState(targetDir: string): LocalModStateFile | null {
  const statePath = path.join(targetDir, SYNC_STATE_FILE);
  try {
    if (!fs.existsSync(statePath)) return null;
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as LocalModStateFile;
    if (!raw || typeof raw !== 'object' || !raw.files || typeof raw.files !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

export function saveLocalSyncState(targetDir: string, state: LocalModStateFile): void {
  fs.mkdirSync(targetDir, { recursive: true });
  const statePath = path.join(targetDir, SYNC_STATE_FILE);
  const tmp = `${statePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  fs.renameSync(tmp, statePath);
}

export async function scanLocalTargetDir(
  targetDir: string,
  adapter?: AdapterKind
): Promise<LocalTargetScan> {
  const state = loadLocalSyncState(targetDir);
  if (!targetDir || !fs.existsSync(targetDir)) {
    return { targetDir, files: [], state };
  }
  const files: LocalScannedMod[] = [];
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    if (entry.name.toLowerCase().endsWith('.tmp')) continue;
    const fullPath = path.join(targetDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }
    const { sha256 } = await computeFileHashes(fullPath);
    const meta = inspectModArchive(fullPath, adapter);
    files.push({
      fileName: entry.name,
      sizeBytes: stat.size,
      sha256,
      ...(meta.modId ? { modId: meta.modId } : {}),
      ...(meta.modName ? { modName: meta.modName } : {}),
      ...(meta.modVersion ? { modVersion: meta.modVersion } : {}),
    });
  }
  files.sort((a, b) => a.fileName.localeCompare(b.fileName, 'en'));
  return { targetDir, files, state };
}

export function computeModSyncPlan(
  manifest: ModSyncManifest,
  localScan: LocalTargetScan,
  selectedOptionalFiles?: Set<string>
): ModSyncPlan {
  const trackedNames = new Set(Object.keys(localScan.state?.files || {}));
  const localByName = new Map(localScan.files.map((f) => [f.fileName, f]));
  const localByHash = new Map(localScan.files.map((f) => [f.sha256, f]));
  const localByModId = new Map<string, LocalScannedMod>();
  for (const f of localScan.files) {
    if (f.modId && !localByModId.has(f.modId)) {
      localByModId.set(f.modId, f);
    }
  }

  const matchedLocalNames = new Set<string>();
  const add: ModSyncDiffAdd[] = [];
  const update: ModSyncDiffUpdate[] = [];
  const remove: ModSyncDiffRemove[] = [];
  const optional: ModSyncOptionalItem[] = [];
  const unchanged: ModSyncManifestFile[] = [];

  for (const remote of manifest.files) {
    const exactByName = localByName.get(remote.fileName);
    const exactByHash = localByHash.get(remote.sha256);
    const installedMatch = exactByName?.sha256 === remote.sha256 ? exactByName : exactByHash;

    if (remote.tag === 'optional') {
      const wasSelected = selectedOptionalFiles
        ? selectedOptionalFiles.has(remote.fileName)
        : Boolean(installedMatch);
      optional.push({
        file: remote,
        installed: Boolean(installedMatch),
        selected: wasSelected,
      });
      if (installedMatch) {
        matchedLocalNames.add(installedMatch.fileName);
      }
      if (!wasSelected) {
        if (installedMatch && trackedNames.has(installedMatch.fileName)) {
          remove.push({ kind: 'remove', fileName: installedMatch.fileName, reason: 'optional-unselected' });
        }
        continue;
      }
    }

    if (installedMatch && installedMatch.sha256 === remote.sha256) {
      matchedLocalNames.add(installedMatch.fileName);
      unchanged.push(remote);
      continue;
    }

    // Match update candidate by exact filename OR same modId
    const byName = exactByName && !matchedLocalNames.has(exactByName.fileName) ? exactByName : undefined;
    const byModId =
      remote.modId && localByModId.get(remote.modId) && !matchedLocalNames.has(localByModId.get(remote.modId)!.fileName)
        ? localByModId.get(remote.modId)
        : undefined;
    const oldMatch = byName || byModId;

    if (oldMatch) {
      matchedLocalNames.add(oldMatch.fileName);
      update.push({
        kind: 'update',
        file: remote,
        oldFileName: oldMatch.fileName,
        oldVersion: oldMatch.modVersion,
        newVersion: remote.modVersion,
      });
    } else {
      add.push({ kind: 'add', file: remote });
    }
  }

  const localKeep: LocalScannedMod[] = [];
  for (const local of localScan.files) {
    if (matchedLocalNames.has(local.fileName)) continue;
    if (trackedNames.has(local.fileName)) {
      remove.push({ kind: 'remove', fileName: local.fileName, reason: 'server-removed' });
    } else {
      localKeep.push(local);
    }
  }

  return {
    manifestRevision: manifest.revision,
    targetDir: localScan.targetDir,
    add,
    update,
    remove,
    optional,
    unchanged,
    localKeep,
  };
}

function isFileLockedError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

async function downloadToFileAndVerify(
  url: string,
  headers: Record<string, string>,
  tmpPath: string,
  expectedSha256: string,
  tlsFingerprint?: string
): Promise<void> {
  const { status, res } = await requestWithOptionalPin(url, headers, tlsFingerprint, 60_000);
  if (status !== 200) {
    res.resume();
    throw new Error(`HTTP ${status}`);
  }
  const hash = crypto.createHash('sha256');
  const ws = fs.createWriteStream(tmpPath);
  try {
    await new Promise<void>((resolve, reject) => {
      res.on('data', (chunk: Buffer) => {
        hash.update(chunk);
        if (!ws.write(chunk)) {
          res.pause();
          ws.once('drain', () => res.resume());
        }
      });
      res.on('error', reject);
      ws.on('error', reject);
      res.on('end', () => ws.end(() => resolve()));
    });
  } catch (err) {
    ws.destroy();
    throw err;
  }
  const actual = hash.digest('hex');
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(`SHA-256 mismatch (expected ${expectedSha256.slice(0, 12)}, got ${actual.slice(0, 12)})`);
  }
}

export async function executeModSyncPlan(
  invite: SyncInvitePayload,
  targetDir: string,
  plan: ModSyncPlan,
  onProgress?: (evt: ModSyncProgressEvent) => void
): Promise<ModSyncExecutionResult> {
  fs.mkdirSync(targetDir, { recursive: true });
  const prevState = loadLocalSyncState(targetDir);
  const nextTracked: LocalModStateFile['files'] = { ...(prevState?.files || {}) };

  const tasks: Array<ModSyncDiffAdd | ModSyncDiffUpdate> = [...plan.add, ...plan.update];
  const totalSteps = tasks.length + plan.remove.length;
  let completed = 0;
  let downloaded = 0;
  let removed = 0;
  let cdnHits = 0;
  let hostFallbacks = 0;
  const lockedFiles: string[] = [];
  const errors: string[] = [];

  const emit = (
    fileName: string,
    source: 'cdn' | 'host' | 'remove',
    phase: ModSyncProgressEvent['phase'],
    message?: string
  ) => {
    const pct = totalSteps > 0 ? Math.min(100, Math.round((completed / totalSteps) * 100)) : 100;
    onProgress?.({ fileName, source, phase, completed, total: totalSteps, percent: pct, message });
  };

  const runDownloadTask = async (task: ModSyncDiffAdd | ModSyncDiffUpdate) => {
    const file = task.file;
    const cleanName = path.basename(file.fileName);
    if (!cleanName || cleanName !== file.fileName || cleanName.startsWith('.')) {
      errors.push(`Invalid remote filename: ${file.fileName}`);
      completed += 1;
      return;
    }
    const dstPath = path.join(targetDir, cleanName);
    const tmpPath = path.join(targetDir, `.gsm-sync-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    let usedSource: 'cdn' | 'host' = 'host';
    try {
      let ok = false;
      if (file.cdnUrl && /^https:\/\//i.test(file.cdnUrl)) {
        emit(cleanName, 'cdn', 'downloading');
        try {
          await downloadToFileAndVerify(file.cdnUrl, {}, tmpPath, file.sha256);
          usedSource = 'cdn';
          cdnHits += 1;
          ok = true;
        } catch {
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch {
            // ignore
          }
          emit(cleanName, 'host', 'fallback');
        }
      }
      if (!ok) {
        const hostUrl = `${invite.url.replace(/\/+$/, '')}${file.hostPath}`;
        emit(cleanName, 'host', 'downloading');
        await downloadToFileAndVerify(
          hostUrl,
          { 'X-GSM-Sync-Token': invite.token },
          tmpPath,
          file.sha256,
          invite.tlsFingerprint
        );
        usedSource = 'host';
        if (file.cdnUrl) hostFallbacks += 1;
      }

      fs.renameSync(tmpPath, dstPath);
      if (task.kind === 'update' && task.oldFileName && task.oldFileName !== cleanName) {
        const oldPath = path.join(targetDir, path.basename(task.oldFileName));
        if (fs.existsSync(oldPath)) {
          try {
            fs.unlinkSync(oldPath);
            delete nextTracked[task.oldFileName];
          } catch (unlinkErr) {
            if (isFileLockedError(unlinkErr)) lockedFiles.push(task.oldFileName);
          }
        }
      }
      nextTracked[cleanName] = {
        sha256: file.sha256,
        ...(file.modId ? { modId: file.modId } : {}),
        ...(file.modVersion ? { modVersion: file.modVersion } : {}),
        tag: file.tag,
      };
      downloaded += 1;
      completed += 1;
      emit(cleanName, usedSource, 'done');
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      if (isFileLockedError(err)) {
        lockedFiles.push(cleanName);
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${cleanName}: ${msg}`);
      completed += 1;
      emit(cleanName, usedSource, 'error', msg);
    }
  };

  // Bounded concurrency (3 parallel downloads)
  let cursor = 0;
  const workerCount = Math.min(3, tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < tasks.length) {
        const idx = cursor;
        cursor += 1;
        await runDownloadTask(tasks[idx]!);
      }
    })
  );

  for (const rem of plan.remove) {
    const cleanName = path.basename(rem.fileName);
    const fullPath = path.join(targetDir, cleanName);
    try {
      if (fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
      }
      delete nextTracked[cleanName];
      removed += 1;
      completed += 1;
      emit(cleanName, 'remove', 'done');
    } catch (err) {
      if (isFileLockedError(err)) lockedFiles.push(cleanName);
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${cleanName}: ${msg}`);
      completed += 1;
      emit(cleanName, 'remove', 'error', msg);
    }
  }

  for (const unc of plan.unchanged) {
    nextTracked[unc.fileName] = {
      sha256: unc.sha256,
      ...(unc.modId ? { modId: unc.modId } : {}),
      ...(unc.modVersion ? { modVersion: unc.modVersion } : {}),
      tag: unc.tag,
    };
  }

  saveLocalSyncState(targetDir, {
    version: 1,
    profileId: invite.profileId,
    revision: plan.manifestRevision,
    updatedAt: new Date().toISOString(),
    files: nextTracked,
  });

  return {
    ok: errors.length === 0 && lockedFiles.length === 0,
    downloaded,
    removed,
    cdnHits,
    hostFallbacks,
    lockedFiles,
    errors,
  };
}
