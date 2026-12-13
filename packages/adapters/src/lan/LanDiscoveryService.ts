import crypto from 'node:crypto';
import dgram from 'node:dgram';
import os from 'node:os';
import type { AdapterKind, ServerLifecycleState } from '@gsm/core';
import { probeTcpPort } from '../common/networkProbe.js';
import { pingMinecraftServer } from '../minecraft/mcPing.js';

export interface LanPeerServerSummary {
  profileId: string;
  name: string;
  adapter: AdapterKind;
  state: ServerLifecycleState;
  port: number;
  version?: string;
  motd?: string;
  playerCount: number;
  maxPlayers?: number;
  latencyMs?: number;
  cpuPercent?: number;
  memoryMB?: number;
}

export interface LanPeerNode {
  nodeId: string;
  hostname: string;
  ip: string;
  appVersion: string;
  statusWebRunning: boolean;
  statusWebPort: number;
  peerLatencyMs?: number;
  servers: LanPeerServerSummary[];
  lastSeenAt: string;
}

export type LanServerSource = 'mc-lan' | 'subnet-scan' | 'gsm-peer';

export interface LanDiscoveredServer {
  key: string;
  source: LanServerSource;
  host: string;
  port: number;
  name: string;
  adapter: AdapterKind;
  state: ServerLifecycleState;
  version?: string;
  motd?: string;
  playerCount?: number;
  maxPlayers?: number;
  latencyMs?: number;
  hostLabel?: string;
  lastSeenAt: string;
}

export interface LanDiscoverySnapshot {
  localHostname: string;
  localIps: string[];
  broadcastActive: boolean;
  mcLanListening: boolean;
  peers: LanPeerNode[];
  discoveredServers: LanDiscoveredServer[];
  lastScanAt: string | null;
  scanning: boolean;
}

export interface LanProbeResult {
  host: string;
  port: number;
  mcReachable: boolean;
  statusWebReachable: boolean;
  discovered: LanDiscoveredServer[];
  error?: string;
}

export interface LanDiscoveryOptions {
  getAppVersion: () => string;
  getStatusWebInfo: () => { running: boolean; port: number };
  getLocalServers: () => LanPeerServerSummary[];
  onUpdate?: (snapshot: LanDiscoverySnapshot) => void;
  beaconPort?: number;
  mcLanPort?: number;
  disableMulticast?: boolean;
  heartbeatIntervalMs?: number;
}

interface LanBeaconPacket {
  magic: 'GSM_LAN_V1';
  nodeId: string;
  hostname: string;
  appVersion: string;
  statusWebRunning: boolean;
  statusWebPort: number;
  servers: LanPeerServerSummary[];
}

interface LocalIpv4Info {
  address: string;
  netmask: string;
  broadcast: string;
}

const DEFAULT_BEACON_PORT = 41234;
const DEFAULT_MC_LAN_PORT = 4445;
const MC_MULTICAST_ADDR = '224.0.2.60';
const PEER_TTL_MS = 20_000;
const MC_LAN_TTL_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 5_000;

export function parseMinecraftLanPacket(raw: string): { motd: string; port: number } | null {
  const motdMatch = raw.match(/\[MOTD\]([\s\S]*?)\[\/MOTD\]/i);
  const portMatch = raw.match(/\[AD\](\d{1,5})\[\/AD\]/i);
  if (!motdMatch || !portMatch?.[1]) return null;
  const port = Number.parseInt(portMatch[1], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    motd: motdMatch[1]!.trim(),
    port,
  };
}

export function computeBroadcastAddress(ip: string, netmask: string): string {
  const ipParts = ip.split('.').map((p) => Number.parseInt(p, 10));
  const maskParts = netmask.split('.').map((p) => Number.parseInt(p, 10));
  if (
    ipParts.length !== 4 ||
    maskParts.length !== 4 ||
    ipParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255) ||
    maskParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return '255.255.255.255';
  }
  const bcast = ipParts.map((octet, idx) => (octet | (~maskParts[idx]! & 255)) & 255);
  return bcast.join('.');
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function getLocalIpv4Interfaces(): LocalIpv4Info[] {
  const ifaces = os.networkInterfaces();
  const list: LocalIpv4Info[] = [];
  const seen = new Set<string>();

  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (seen.has(info.address)) continue;
      seen.add(info.address);
      list.push({
        address: info.address,
        netmask: info.netmask,
        broadcast: computeBroadcastAddress(info.address, info.netmask),
      });
    }
  }
  return list;
}

function normalizeRemoteHost(host: string): string {
  let cleaned = String(host ?? '').trim();
  cleaned = cleaned.replace(/^https?:\/\//i, '').split('/')[0] ?? '';
  if (cleaned.includes(':') && cleaned.indexOf(':') === cleaned.lastIndexOf(':')) {
    const colonIdx = cleaned.indexOf(':');
    const portPart = cleaned.slice(colonIdx + 1);
    if (/^\d{1,5}$/.test(portPart)) {
      cleaned = cleaned.slice(0, colonIdx).trim();
    }
  }
  return cleaned;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      if (current !== undefined) {
        await worker(current);
      }
    }
  });
  await Promise.all(runners);
}

export class LanDiscoveryService {
  private readonly nodeId = crypto.randomUUID();
  private readonly beaconPort: number;
  private readonly mcLanPort: number;
  private readonly heartbeatIntervalMs: number;

  private beaconSocket: dgram.Socket | null = null;
  private mcLanSocket: dgram.Socket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;

  private broadcastActive = false;
  private mcLanListening = false;
  private scanning = false;
  private lastScanAt: string | null = null;

  private readonly peers = new Map<string, LanPeerNode & { lastSeenMs: number }>();
  private readonly mcLanServers = new Map<string, LanDiscoveredServer & { lastSeenMs: number }>();
  private readonly scannedServers = new Map<string, LanDiscoveredServer>();
  private readonly manualServers = new Map<string, LanDiscoveredServer>();

  private lastEmitMs = 0;

  constructor(private readonly opts: LanDiscoveryOptions) {
    this.beaconPort = opts.beaconPort ?? DEFAULT_BEACON_PORT;
    this.mcLanPort = opts.mcLanPort ?? DEFAULT_MC_LAN_PORT;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
  }

  start(): void {
    this.startBeaconSocket();
    if (!this.opts.disableMulticast) {
      this.startMcLanSocket();
    }

    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        this.sendBeacon();
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    }

    if (!this.pruneTimer) {
      this.pruneTimer = setInterval(() => {
        if (this.pruneExpired()) {
          this.emitUpdate(true);
        }
      }, 5_000);
      this.pruneTimer.unref?.();
    }
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.beaconSocket) {
      try {
        this.beaconSocket.close();
      } catch {
        // ignore close error
      }
      this.beaconSocket = null;
    }
    if (this.mcLanSocket) {
      try {
        this.mcLanSocket.close();
      } catch {
        // ignore close error
      }
      this.mcLanSocket = null;
    }
    this.broadcastActive = false;
    this.mcLanListening = false;
  }

  getNodeId(): string {
    return this.nodeId;
  }

  getSnapshot(): LanDiscoverySnapshot {
    const localIfaces = getLocalIpv4Interfaces();
    const peersList: LanPeerNode[] = Array.from(this.peers.values())
      .map(({ lastSeenMs: _ignored, ...rest }) => rest)
      .sort((a, b) => a.hostname.localeCompare(b.hostname));

    const merged = new Map<string, LanDiscoveredServer>();
    for (const s of this.scannedServers.values()) {
      merged.set(s.key, s);
    }
    for (const s of this.manualServers.values()) {
      merged.set(s.key, s);
    }
    for (const { lastSeenMs: _ignored, ...s } of this.mcLanServers.values()) {
      merged.set(s.key, s);
    }
    for (const peer of peersList) {
      for (const srv of peer.servers) {
        const key = `${peer.ip}:${srv.port}`;
        merged.set(key, {
          key,
          source: 'gsm-peer',
          host: peer.ip,
          port: srv.port,
          name: srv.name,
          adapter: srv.adapter,
          state: srv.state,
          version: srv.version,
          motd: srv.motd,
          playerCount: srv.playerCount,
          maxPlayers: srv.maxPlayers,
          latencyMs: peer.peerLatencyMs ?? srv.latencyMs,
          hostLabel: `${peer.hostname} (${peer.ip})`,
          lastSeenAt: peer.lastSeenAt,
        });
      }
    }

    const discoveredServers = Array.from(merged.values()).sort((a, b) => {
      if (a.state === 'online' && b.state !== 'online') return -1;
      if (b.state === 'online' && a.state !== 'online') return 1;
      return a.host.localeCompare(b.host) || a.port - b.port;
    });

    return {
      localHostname: os.hostname(),
      localIps: localIfaces.map((i) => i.address),
      broadcastActive: this.broadcastActive,
      mcLanListening: this.mcLanListening,
      peers: peersList,
      discoveredServers,
      lastScanAt: this.lastScanAt,
      scanning: this.scanning,
    };
  }

  /**
   * 立即廣播一則本機節點心跳（可供外部或測試主動觸發）。
   */
  sendBeacon(overrideTargets?: string[]): void {
    if (!this.beaconSocket || !this.broadcastActive) return;

    const webInfo = this.opts.getStatusWebInfo();
    const packet: LanBeaconPacket = {
      magic: 'GSM_LAN_V1',
      nodeId: this.nodeId,
      hostname: os.hostname(),
      appVersion: this.opts.getAppVersion(),
      statusWebRunning: webInfo.running,
      statusWebPort: webInfo.port || 3000,
      servers: this.opts.getLocalServers().slice(0, 6),
    };
    const payload = Buffer.from(JSON.stringify(packet), 'utf-8');

    const targets = new Set<string>(overrideTargets ?? []);
    if (targets.size === 0) {
      targets.add('255.255.255.255');
      for (const iface of getLocalIpv4Interfaces()) {
        targets.add(iface.broadcast);
      }
    }

    for (const addr of targets) {
      try {
        this.beaconSocket.send(payload, 0, payload.length, this.beaconPort, addr, () => {
          // ignore per-target send errors (e.g. unreachable virtual adapters)
        });
      } catch {
        // ignore send errors
      }
    }
  }

  /**
   * 主動掃描本機私有 /24 網段內開啟指定連接埠的遊戲伺服器。
   */
  async scanSubnet(ports?: number[]): Promise<LanDiscoverySnapshot> {
    if (this.scanning) {
      return this.getSnapshot();
    }

    const cleanPorts = Array.from(
      new Set(
        (Array.isArray(ports) && ports.length > 0 ? ports : [25565])
          .map((p) => Number.parseInt(String(p), 10))
          .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535)
      )
    ).slice(0, 5);
    if (cleanPorts.length === 0) {
      cleanPorts.push(25565);
    }

    this.scanning = true;
    this.emitUpdate(true);

    try {
      const localIfaces = getLocalIpv4Interfaces();
      const localIpSet = new Set(localIfaces.map((i) => i.address));
      const subnets = new Set<string>();
      for (const iface of localIfaces) {
        if (!isPrivateIpv4(iface.address)) continue;
        const parts = iface.address.split('.');
        subnets.add(`${parts[0]}.${parts[1]}.${parts[2]}`);
      }

      const targets: Array<{ host: string; port: number }> = [];
      for (const prefix of subnets) {
        for (let last = 1; last <= 254; last += 1) {
          const ip = `${prefix}.${last}`;
          if (localIpSet.has(ip)) continue;
          for (const port of cleanPorts) {
            targets.push({ host: ip, port });
          }
        }
      }

      const found = new Map<string, LanDiscoveredServer>();
      const nowIso = new Date().toISOString();

      await runWithConcurrency(targets, 48, async ({ host, port }) => {
        const tcp = await probeTcpPort(host, port, 450);
        if (!tcp.reachable) return;

        const mc = await pingMinecraftServer(host, port, 2000);
        if (!mc.reachable) return;

        const key = `${host}:${port}`;
        found.set(key, {
          key,
          source: 'subnet-scan',
          host,
          port,
          name: mc.motd || `Minecraft ${host}:${port}`,
          adapter: 'minecraft',
          state: 'online',
          version: mc.version,
          motd: mc.motd,
          playerCount: mc.playerCount,
          maxPlayers: mc.maxPlayers,
          latencyMs: mc.latencyMs ?? tcp.latencyMs,
          lastSeenAt: nowIso,
        });
      });

      this.scannedServers.clear();
      for (const [k, v] of found.entries()) {
        this.scannedServers.set(k, v);
      }
      this.lastScanAt = new Date().toISOString();
    } finally {
      this.scanning = false;
      this.emitUpdate(true);
    }

    return this.getSnapshot();
  }

  /**
   * 手動探測指定遠端主機（同時嘗試 Minecraft TCP Ping 與 GSM StatusWeb API）。
   */
  async probeRemoteHost(host: string, port = 25565, statusWebPort = 3000): Promise<LanProbeResult> {
    const targetHost = normalizeRemoteHost(host);
    const targetPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 25565;
    if (!targetHost) {
      return {
        host: '',
        port: targetPort,
        mcReachable: false,
        statusWebReachable: false,
        discovered: [],
        error: '請輸入有效的 IP 或主機名稱',
      };
    }

    const discovered: LanDiscoveredServer[] = [];
    const nowIso = new Date().toISOString();

    const [mcRes, webRes] = await Promise.all([
      pingMinecraftServer(targetHost, targetPort, 3000),
      this.fetchRemoteStatusWeb(targetHost, statusWebPort),
    ]);

    if (mcRes.reachable) {
      const key = `${targetHost}:${targetPort}`;
      const entry: LanDiscoveredServer = {
        key,
        source: 'subnet-scan',
        host: targetHost,
        port: targetPort,
        name: mcRes.motd || `Minecraft ${targetHost}:${targetPort}`,
        adapter: 'minecraft',
        state: 'online',
        version: mcRes.version,
        motd: mcRes.motd,
        playerCount: mcRes.playerCount,
        maxPlayers: mcRes.maxPlayers,
        latencyMs: mcRes.latencyMs,
        lastSeenAt: nowIso,
      };
      this.manualServers.set(key, entry);
      discovered.push(entry);
    }

    if (webRes.ok && webRes.servers.length > 0) {
      for (const srv of webRes.servers) {
        const srvPort =
          typeof srv.port === 'number' && Number.isInteger(srv.port) && srv.port > 0
            ? srv.port
            : targetPort;
        const key = `${targetHost}:${srvPort}`;
        const entry: LanDiscoveredServer = {
          key,
          source: 'gsm-peer',
          host: targetHost,
          port: srvPort,
          name: srv.name || `${targetHost}:${srvPort}`,
          adapter: srv.adapter || 'minecraft',
          state: srv.state || 'offline',
          version: srv.version,
          motd: srv.motd,
          playerCount: srv.playerCount,
          maxPlayers: srv.maxPlayers,
          latencyMs: srv.latencyMs ?? webRes.latencyMs,
          hostLabel: `遠端 StatusWeb (${targetHost}:${statusWebPort})`,
          lastSeenAt: nowIso,
        };
        this.manualServers.set(key, entry);
        discovered.push(entry);
      }
    }

    if (discovered.length > 0) {
      this.emitUpdate(true);
    }

    return {
      host: targetHost,
      port: targetPort,
      mcReachable: mcRes.reachable,
      statusWebReachable: webRes.ok,
      discovered,
      error: !mcRes.reachable && !webRes.ok ? mcRes.error || '無法連線至該主機' : undefined,
    };
  }

  private startBeaconSocket(): void {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.beaconSocket = socket;

    socket.on('error', () => {
      // keep non-fatal
    });

    socket.on('message', (msg, rinfo) => {
      this.handleBeaconMessage(msg, rinfo.address);
    });

    const onBound = () => {
      try {
        socket.setBroadcast(true);
        this.broadcastActive = true;
        this.sendBeacon();
        this.emitUpdate(true);
      } catch {
        this.broadcastActive = false;
      }
    };

    try {
      socket.bind(this.beaconPort, () => onBound());
      socket.once('error', () => {
        // Fallback to ephemeral port for send-only broadcast if default port is busy
        if (this.broadcastActive) return;
        try {
          const fallback = dgram.createSocket({ type: 'udp4', reuseAddr: true });
          this.beaconSocket = fallback;
          fallback.on('error', () => {});
          fallback.bind(0, () => {
            try {
              fallback.setBroadcast(true);
              this.broadcastActive = true;
              this.sendBeacon();
              this.emitUpdate(true);
            } catch {
              this.broadcastActive = false;
            }
          });
        } catch {
          this.broadcastActive = false;
        }
      });
    } catch {
      this.broadcastActive = false;
    }
  }

  private startMcLanSocket(): void {
    try {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.mcLanSocket = socket;

      socket.on('error', () => {
        this.mcLanListening = false;
      });

      socket.on('message', (msg, rinfo) => {
        const parsed = parseMinecraftLanPacket(msg.toString('utf-8'));
        if (!parsed) return;
        const localIps = new Set(getLocalIpv4Interfaces().map((i) => i.address));
        if (localIps.has(rinfo.address)) return;

        const key = `${rinfo.address}:${parsed.port}`;
        const existing = this.mcLanServers.get(key);
        const nowMs = Date.now();
        this.mcLanServers.set(key, {
          key,
          source: 'mc-lan',
          host: rinfo.address,
          port: parsed.port,
          name: parsed.motd || `Minecraft LAN (${rinfo.address})`,
          adapter: 'minecraft',
          state: 'online',
          version: existing?.version,
          motd: parsed.motd,
          playerCount: existing?.playerCount,
          maxPlayers: existing?.maxPlayers,
          latencyMs: existing?.latencyMs,
          lastSeenAt: new Date(nowMs).toISOString(),
          lastSeenMs: nowMs,
        });
        this.emitUpdate(false);

        if (!existing || nowMs - existing.lastSeenMs > 4_000) {
          void pingMinecraftServer(rinfo.address, parsed.port, 2500).then((res) => {
            if (!res.reachable) return;
            const current = this.mcLanServers.get(key);
            if (!current) return;
            current.version = res.version ?? current.version;
            current.motd = res.motd ?? current.motd;
            current.playerCount = res.playerCount ?? current.playerCount;
            current.maxPlayers = res.maxPlayers ?? current.maxPlayers;
            current.latencyMs = res.latencyMs ?? current.latencyMs;
            this.emitUpdate(false);
          });
        }
      });

      socket.bind(this.mcLanPort, () => {
        try {
          socket.addMembership(MC_MULTICAST_ADDR);
          this.mcLanListening = true;
          this.emitUpdate(true);
        } catch {
          this.mcLanListening = false;
        }
      });
    } catch {
      this.mcLanListening = false;
    }
  }

  private handleBeaconMessage(msg: Buffer, senderIp: string): void {
    let parsed: Partial<LanBeaconPacket>;
    try {
      parsed = JSON.parse(msg.toString('utf-8')) as Partial<LanBeaconPacket>;
    } catch {
      return;
    }
    if (parsed.magic !== 'GSM_LAN_V1' || !parsed.nodeId || parsed.nodeId === this.nodeId) {
      return;
    }

    const nowMs = Date.now();
    const prev = this.peers.get(parsed.nodeId);
    const statusWebPort =
      typeof parsed.statusWebPort === 'number' && parsed.statusWebPort > 0
        ? parsed.statusWebPort
        : 3000;
    const servers = Array.isArray(parsed.servers)
      ? parsed.servers.slice(0, 6).map((s) => ({
          profileId: String(s.profileId || ''),
          name: String(s.name || 'Server'),
          adapter: (s.adapter || 'minecraft') as AdapterKind,
          state: (s.state || 'offline') as ServerLifecycleState,
          port: Number(s.port || 25565),
          version: s.version,
          motd: s.motd,
          playerCount: Number(s.playerCount || 0),
          maxPlayers: s.maxPlayers,
          latencyMs: s.latencyMs,
          cpuPercent: s.cpuPercent,
          memoryMB: s.memoryMB,
        }))
      : [];

    const peer: LanPeerNode & { lastSeenMs: number } = {
      nodeId: parsed.nodeId,
      hostname: String(parsed.hostname || senderIp),
      ip: senderIp,
      appVersion: String(parsed.appVersion || ''),
      statusWebRunning: Boolean(parsed.statusWebRunning),
      statusWebPort,
      peerLatencyMs: prev?.peerLatencyMs,
      servers,
      lastSeenAt: new Date(nowMs).toISOString(),
      lastSeenMs: nowMs,
    };
    this.peers.set(parsed.nodeId, peer);
    this.emitUpdate(false);

    const probePort = peer.statusWebRunning
      ? peer.statusWebPort
      : peer.servers.find((s) => s.state === 'online')?.port;
    if (probePort && (!prev || nowMs - prev.lastSeenMs > 4_000)) {
      void probeTcpPort(senderIp, probePort, 1200).then((res) => {
        if (!res.reachable || res.latencyMs == null) return;
        const current = this.peers.get(peer.nodeId);
        if (!current) return;
        current.peerLatencyMs = res.latencyMs;
        this.emitUpdate(false);
      });
    }
  }

  private async fetchRemoteStatusWeb(
    host: string,
    port: number
  ): Promise<{
    ok: boolean;
    latencyMs?: number;
    servers: Array<{
      name?: string;
      adapter?: AdapterKind;
      state?: ServerLifecycleState;
      port?: number;
      version?: string;
      motd?: string;
      playerCount?: number;
      maxPlayers?: number;
      latencyMs?: number;
    }>;
  }> {
    const start = Date.now();
    try {
      const res = await fetch(`http://${host}:${port}/api/servers`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return { ok: false, servers: [] };
      const data = (await res.json()) as {
        servers?: Array<{
          name?: string;
          adapter?: AdapterKind;
          state?: ServerLifecycleState;
          port?: number;
          version?: string;
          motd?: string;
          playerCount?: number;
          maxPlayers?: number;
          latencyMs?: number;
        }>;
      };
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - start),
        servers: Array.isArray(data.servers) ? data.servers : [],
      };
    } catch {
      return { ok: false, servers: [] };
    }
  }

  private pruneExpired(): boolean {
    const now = Date.now();
    let changed = false;
    for (const [id, peer] of this.peers.entries()) {
      if (now - peer.lastSeenMs > PEER_TTL_MS) {
        this.peers.delete(id);
        changed = true;
      }
    }
    for (const [key, srv] of this.mcLanServers.entries()) {
      if (now - srv.lastSeenMs > MC_LAN_TTL_MS) {
        this.mcLanServers.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  private emitUpdate(force: boolean): void {
    if (!this.opts.onUpdate) return;
    const now = Date.now();
    if (!force && now - this.lastEmitMs < 1000) return;
    this.lastEmitMs = now;
    this.opts.onUpdate(this.getSnapshot());
  }
}
