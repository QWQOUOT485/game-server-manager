import fs from 'node:fs';
import path from 'node:path';

export function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSameOrParent(candidate: string, target: string): boolean {
  const cand = normalizePathForCompare(candidate);
  const tgt = normalizePathForCompare(target);
  if (cand === tgt) return true;
  const rel = path.relative(cand, tgt);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isPathInside(
  targetPath: string,
  allowedDir: string,
  resolveRealpath = true
): boolean {
  let targetResolved = path.resolve(targetPath);
  let allowedResolved = path.resolve(allowedDir);

  if (resolveRealpath) {
    try {
      if (fs.existsSync(allowedResolved)) {
        allowedResolved = fs.realpathSync(allowedResolved);
      }
      if (fs.existsSync(targetResolved)) {
        targetResolved = fs.realpathSync(targetResolved);
      }
    } catch {
      return false;
    }
  }

  return isSameOrParent(allowedResolved, targetResolved);
}

export function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parseValidPort(raw: unknown, fallback?: number): number | undefined {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  return fallback;
}

export function normalizeHostInput(raw: string, mapBindAllToLoopback = false): string {
  let host = String(raw ?? '').trim().replace(/^https?:\/\//i, '').split('/')[0] ?? '';
  if (!host) return '';
  if (/[\s@?#\\]/.test(host)) {
    throw new Error(`無效的主機位址格式：${raw}`);
  }
  // Strip IPv6 brackets for bind-all check
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (mapBindAllToLoopback && (bare === '0.0.0.0' || bare === '*' || bare === '::')) {
    return '127.0.0.1';
  }
  return bare;
}

export function formatHostForUrl(host: string): string {
  const clean = String(host || '').trim();
  if (clean.includes(':') && !(clean.startsWith('[') && clean.endsWith(']'))) {
    return `[${clean}]`;
  }
  return clean;
}

export function isValidProfileId(id: string): boolean {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id);
}
