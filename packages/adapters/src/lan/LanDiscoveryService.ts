import crypto from 'node:crypto';
import dgram from 'node:dgram';
import https from 'node:https';
import os from 'node:os';
import { formatHostForUrl, type AdapterKind, type ServerLifecycleState } from '@gsm/core';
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
  role: 'master' | 'agent';
  appVersion: string;
  agentRunning: boolean;
  agentPort: number;
  fingerprint?: string;
  cpuPercent?: number;
  memoryUsedMB?: number;
  memoryTotalMB?: number;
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
  agentReachable: boolean;
  discovered: LanDiscoveredServer[];
  error?: string;
}

export interface LanDiscoveryOptions {
  role?: 'master' | 'agent';
  getAppVersion: () => string;
  getAgentInfo: () => { running: boolean; port: number };
  getFingerprint?: () => string;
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
  role?: 'master' | 'agent';
  appVersion: string;
  agentRunning: boolean;
  agentPort: number;
  fingerprint?: string;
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
  private readonly manualPeers = new Map<string, LanPeerNode>();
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
    if (!this.beaconSocket) {
      this.startBeaconSocket();
    }
    if (!this.opts.disableMulticast && !this.mcLanSocket) {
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
    const peerByEndpoint = new Map<string, LanPeerNode>();
    for (const { lastSeenMs: _ignored, ...rest } of this.peers.values()) {
      peerByEndpoint.set(`${rest.ip}:${rest.agentPort}`, rest);
    }
    for (const mp of this.manualPeers.values()) {
      const ep = `${mp.ip}:${mp.agentPort}`;
      if (!peerByEndpoint.has(ep)) {
        peerByEndpoint.set(ep, mp);
      }
    }
    const peersList: LanPeerNode[] = Array.from(peerByEndpoint.values()).sort((a, b) =>
      a.hostname.localeCompare(b.hostname)
    );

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

    const agentInfo = this.opts.getAgentInfo();
    const fp = this.opts.getFingerprint?.();
    const packet: LanBeaconPacket = {
      magic: 'GSM_LAN_V1',
      nodeId: this.nodeId,
      hostname: os.hostname(),
      role: this.opts.role ?? 'master',
      appVersion: this.opts.getAppVersion(),
      agentRunning: agentInfo.running,
      agentPort: agentInfo.port || 3456,
      ...(fp ? { fingerprint: fp } : {}),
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

        const mc = await pingMinecraftServer(host, port, 2000, { allowTcpFallback: false });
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
   * 手動探測指定遠端主機（同時嘗試 Minecraft TCP Ping 與 GSM Agent 心跳）。
   */
  async probeRemoteHost(host: string, port = 25565, agentPort = 3456): Promise<LanProbeResult> {
    const targetHost = normalizeRemoteHost(host);
    const targetPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 25565;
    if (!targetHost) {
      return {
        host: '',
        port: targetPort,
        mcReachable: false,
        agentReachable: false,
        discovered: [],
        error: '請輸入有效的 IP 或主機名稱',
      };
    }

    const discovered: LanDiscoveredServer[] = [];
    const nowIso = new Date().toISOString();

    const [mcRes, agentRes] = await Promise.all([
      pingMinecraftServer(targetHost, targetPort, 3000, { allowTcpFallback: false }),
      this.fetchRemoteAgentPing(targetHost, agentPort),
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

    if (agentRes.ok) {
      const nodeId = `manual-${targetHost}:${agentPort}`;
      const peer: LanPeerNode = {
        nodeId,
        hostname: agentRes.hostname || targetHost,
        ip: targetHost,
        role: agentRes.role || 'agent',
        appVersion: agentRes.appVersion || '',
        agentRunning: true,
        agentPort,
        ...(agentRes.fingerprint ? { fingerprint: agentRes.fingerprint } : {}),
        peerLatencyMs: agentRes.latencyMs,
        servers: [],
        lastSeenAt: nowIso,
      };
      this.manualPeers.set(nodeId, peer);
    }

    if (discovered.length > 0 || agentRes.ok) {
      this.emitUpdate(true);
    }

    return {
      host: targetHost,
      port: targetPort,
      mcReachable: mcRes.reachable,
      agentReachable: agentRes.ok,
      discovered,
      error: !mcRes.reachable && !agentRes.ok ? mcRes.error || '無法連線至該主機' : undefined,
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
      if (this.beaconSocket !== socket) return;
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
        if (this.beaconSocket !== socket || this.broadcastActive) return;
        try {
          socket.close();
        } catch {
          // ignore
        }
        try {
          const fallback = dgram.createSocket({ type: 'udp4', reuseAddr: true });
          this.beaconSocket = fallback;
          fallback.on('error', () => {});
          fallback.bind(0, () => {
            if (this.beaconSocket !== fallback) return;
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
        if (!existing && this.mcLanServers.size >= 64) return;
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
        if (this.mcLanSocket !== socket) return;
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
    const agentPort =
      typeof parsed.agentPort === 'number' &&
      Number.isInteger(parsed.agentPort) &&
      parsed.agentPort >= 1 &&
      parsed.agentPort <= 65535
        ? parsed.agentPort
        : 3456;
    const servers = Array.isArray(parsed.servers)
      ? parsed.servers.slice(0, 6).map((s) => {
          const rawPort = Number(s.port);
          const safePort =
            Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 25565;
          return {
            profileId: String(s.profileId || ''),
            name: String(s.name || 'Server'),
            adapter: (s.adapter || 'minecraft') as AdapterKind,
            state: (s.state || 'offline') as ServerLifecycleState,
            port: safePort,
            version: s.version,
            motd: s.motd,
            playerCount: Number.isFinite(Number(s.playerCount)) ? Number(s.playerCount) : 0,
            maxPlayers: s.maxPlayers,
            latencyMs: s.latencyMs,
            cpuPercent: s.cpuPercent,
            memoryMB: s.memoryMB,
          };
        })
      : [];

    // Cap peer map against spoofed nodeId floods
    if (!this.peers.has(parsed.nodeId) && this.peers.size >= 64) {
      return;
    }

    const peer: LanPeerNode & { lastSeenMs: number } = {
      nodeId: parsed.nodeId,
      hostname: String(parsed.hostname || senderIp),
      ip: senderIp,
      role: parsed.role === 'master' ? 'master' : 'agent',
      appVersion: String(parsed.appVersion || ''),
      agentRunning: Boolean(parsed.agentRunning),
      agentPort,
      ...(parsed.fingerprint ? { fingerprint: String(parsed.fingerprint).slice(0, 32) } : {}),
      peerLatencyMs: prev?.peerLatencyMs,
      servers,
      lastSeenAt: new Date(nowMs).toISOString(),
      lastSeenMs: nowMs,
    };
    this.peers.set(parsed.nodeId, peer);
    this.emitUpdate(false);

    const probePort = peer.agentRunning
      ? peer.agentPort
      : peer.servers.find((s) => s.state === 'online')?.port;
    if (
      probePort &&
      Number.isInteger(probePort) &&
      probePort >= 1 &&
      probePort <= 65535 &&
      (!prev || nowMs - prev.lastSeenMs > 4_000)
    ) {
      void probeTcpPort(senderIp, probePort, 1200)
        .then((res) => {
          if (!res.reachable || res.latencyMs == null) return;
          const current = this.peers.get(peer.nodeId);
          if (!current) return;
          current.peerLatencyMs = res.latencyMs;
          this.emitUpdate(false);
        })
        .catch(() => {});
    }
  }

  private async fetchRemoteAgentPing(
    host: string,
    port: number
  ): Promise<{
    ok: boolean;
    latencyMs?: number;
    hostname?: string;
    role?: 'master' | 'agent';
    appVersion?: string;
    fingerprint?: string;
  }> {
    const start = Date.now();
    const parsePing = (data: unknown) => {
      const obj = data as {
        ok?: boolean;
        protocol?: string;
        hostname?: string;
        role?: 'master' | 'agent';
        appVersion?: string;
        fingerprint?: string;
      };
      if (obj?.ok !== true || obj?.protocol !== 'gsm-agent-v1') {
        return { ok: false as const };
      }
      return {
        ok: true as const,
        latencyMs: Math.max(1, Date.now() - start),
        hostname: obj.hostname,
        role: (obj.role === 'master' ? 'master' : 'agent') as 'master' | 'agent',
        appVersion: obj.appVersion,
        ...(obj.fingerprint ? { fingerprint: String(obj.fingerprint).slice(0, 32) } : {}),
      };
    };

    try {
      const res = await fetch(`http://${formatHostForUrl(host)}:${port}/api/v1/agent/ping`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const parsed = parsePing(await res.json());
        if (parsed.ok) return parsed;
      }
    } catch {
      // fall through to self-signed HTTPS discovery
    }

    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname: formatHostForUrl(host).replace(/^\[|\]$/g, ''),
          port,
          path: '/api/v1/agent/ping',
          method: 'GET',
          rejectUnauthorized: false,
          timeout: 1500,
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            resolve({ ok: false });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > 64 * 1024) {
              req.destroy();
              resolve({ ok: false });
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            try {
              const json = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
              resolve(parsePing(json));
            } catch {
              resolve({ ok: false });
            }
          });
          res.on('error', () => resolve({ ok: false }));
        }
      );
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false });
      });
      req.on('error', () => resolve({ ok: false }));
      req.end();
    });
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
