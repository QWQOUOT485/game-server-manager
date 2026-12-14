import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface TlsCertMaterial {
  certPem: string;
  keyPem: string;
  fingerprint256: string;
  certPath: string;
  keyPath: string;
}

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derExplicit(tagNum: number, content: Buffer): Buffer {
  return derTag(0xa0 | tagNum, content);
}

function derInteger(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0 && (buf[start + 1]! & 0x80) === 0) {
    start++;
  }
  const trimmed = buf.subarray(start);
  const needsZero = (trimmed[0]! & 0x80) !== 0;
  return derTag(0x02, needsZero ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number(p));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!;
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>= 7;
    }
    for (let j = 0; j < enc.length - 1; j++) {
      enc[j] = enc[j]! | 0x80;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf-8'));
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derBoolean(val: boolean): Buffer {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derTime(date: Date): Buffer {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  if (yyyy >= 2050) {
    return derTag(0x18, Buffer.from(`${yyyy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
  }
  const yy = String(yyyy).slice(-2);
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derCommonName(cn: string): Buffer {
  return derSequence([
    derSet([
      derSequence([derOid('2.5.4.3'), derUtf8String(cn)]),
    ]),
  ]);
}

function parseIpv4Bytes(ip: string): Buffer | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(nums);
}

function buildSanExtension(dnsNames: string[], ipv4List: string[]): Buffer {
  const entries: Buffer[] = [];
  const seenDns = new Set<string>();
  for (const raw of dnsNames) {
    const d = raw.trim();
    if (!d || seenDns.has(d)) continue;
    seenDns.add(d);
    entries.push(derTag(0x82, Buffer.from(d, 'ascii')));
  }
  const seenIps = new Set<string>();
  for (const raw of ipv4List) {
    const ip = raw.trim();
    if (!ip || seenIps.has(ip)) continue;
    const b = parseIpv4Bytes(ip);
    if (!b) continue;
    seenIps.add(ip);
    entries.push(derTag(0x87, b));
  }
  const sanValue = derSequence(entries);
  return derSequence([derOid('2.5.29.17'), derOctetString(sanValue)]);
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export function computeCertFingerprint256(certPem: string): string {
  const x509 = new crypto.X509Certificate(certPem);
  return x509.fingerprint256.toUpperCase();
}

export function generateSelfSignedCert(
  commonName = 'GSM Agent Node',
  sanIps?: string[],
  sanDns?: string[]
): { certPem: string; keyPem: string; fingerprint256: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });

  const serial = crypto.randomBytes(16);
  serial[0] = serial[0]! & 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  // RFC 5758: ecdsa-with-SHA256 (1.2.840.10045.4.3.2) has absent parameters
  const sigAlg = derSequence([derOid('1.2.840.10045.4.3.2')]);

  const now = Date.now();
  const notBefore = new Date(now - 5 * 60_000);
  const notAfter = new Date(now + 3650 * 86_400_000);

  const hostName = os.hostname().replace(/[^a-zA-Z0-9._-]/g, '') || 'gsm-node';
  const defaultDns = ['localhost', hostName];
  const defaultIps = ['127.0.0.1'];
  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      if (!list) continue;
      for (const addr of list) {
        if (addr.family === 'IPv4' && !addr.internal && addr.address) {
          defaultIps.push(addr.address);
        }
      }
    }
  } catch {
    // ignore network interface enumeration failure
  }

  const basicConstraintsExt = derSequence([
    derOid('2.5.29.19'),
    derBoolean(true),
    derOctetString(derSequence([])),
  ]);
  const keyUsageExt = derSequence([
    derOid('2.5.29.15'),
    derBoolean(true),
    derOctetString(derBitString(Buffer.from([0x80]), 7)),
  ]);
  const extKeyUsageExt = derSequence([
    derOid('2.5.29.37'),
    derOctetString(derSequence([derOid('1.3.6.1.5.5.7.3.1')])),
  ]);
  const sanExt = buildSanExtension(
    sanDns && sanDns.length > 0 ? sanDns : defaultDns,
    sanIps && sanIps.length > 0 ? sanIps : defaultIps
  );

  const extensions = derExplicit(
    3,
    derSequence([basicConstraintsExt, keyUsageExt, extKeyUsageExt, sanExt])
  );

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const dn = derCommonName(commonName);

  const tbsCertificate = derSequence([
    derExplicit(0, derInteger(Buffer.from([0x02]))), // v3
    derInteger(serial),
    sigAlg,
    dn, // issuer
    derSequence([derTime(notBefore), derTime(notAfter)]),
    dn, // subject
    spkiDer,
    extensions,
  ]);

  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const certDer = derSequence([tbsCertificate, sigAlg, derBitString(signature, 0)]);

  const certPem = derToPem('CERTIFICATE', certDer);
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const fingerprint256 = computeCertFingerprint256(certPem);

  return { certPem, keyPem, fingerprint256 };
}

export function ensureSelfSignedTlsCert(dataDir: string): TlsCertMaterial {
  const certPath = path.join(dataDir, 'agent-tls.crt');
  const keyPath = path.join(dataDir, 'agent-tls.key');

  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    try {
      const certPem = fs.readFileSync(certPath, 'utf-8');
      const keyPem = fs.readFileSync(keyPath, 'utf-8');
      const x509 = new crypto.X509Certificate(certPem);
      const validToMs = new Date(x509.validTo).getTime();
      const privKey = crypto.createPrivateKey(keyPem);
      if (
        Number.isFinite(validToMs) &&
        validToMs > Date.now() + 7 * 86_400_000 &&
        x509.checkPrivateKey(privKey)
      ) {
        return {
          certPem,
          keyPem,
          fingerprint256: x509.fingerprint256.toUpperCase(),
          certPath,
          keyPath,
        };
      }
    } catch {
      // Regenerate if corrupted or expired
    }
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const generated = generateSelfSignedCert(`GSM-${os.hostname()}`);
  fs.writeFileSync(certPath, generated.certPem, 'utf-8');
  fs.writeFileSync(keyPath, generated.keyPem, { encoding: 'utf-8', mode: 0o600 });

  return {
    ...generated,
    certPath,
    keyPath,
  };
}
