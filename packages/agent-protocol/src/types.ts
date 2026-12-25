import type { ServerProfile, ServerSnapshot } from '@gsm/core';

export type NodeRole = 'master' | 'agent';

export interface AgentRuntimeInfo {
  running: boolean;
  host: string;
  port: number;
  pairingRequired: boolean;
  connectedClients: number;
  fingerprint?: string;
  securityLock?: boolean;
  tlsEnabled?: boolean;
  tlsFingerprint?: string;
}

export interface AgentHostInfo {
  hostname: string;
  platform: string;
  arch: string;
  role: NodeRole;
  appVersion: string;
  uptimeSec: number;
  cpuCount: number;
  memoryTotalMB: number;
  memoryUsedMB: number;
  memoryPercent: number;
  diskFreeGB?: number;
  diskTotalGB?: number;
  fingerprint?: string;
  securityLock?: boolean;
  tlsEnabled?: boolean;
  tlsFingerprint?: string;
}

export interface PairedNodeConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  pairingKey: string;
  fingerprint?: string;
  tlsEnabled?: boolean;
  tlsFingerprint?: string;
  addedAt: string;
}

export type RemoteNodeConnectionState = 'connecting' | 'online' | 'offline' | 'auth_failed';

export interface RemoteNodeStatus {
  id: string;
  name: string;
  host: string;
  port: number;
  state: RemoteNodeConnectionState;
  lastError?: string;
  latencyMs?: number;
  hostInfo?: AgentHostInfo;
  fingerprint?: string;
  tlsEnabled?: boolean;
  tlsFingerprint?: string;
  serverCount: number;
  onlineServerCount: number;
  lastConnectedAt?: string;
  lastSeenAt?: string;
}

export interface RemoteServerEntry {
  remoteId: string;
  nodeId: string;
  nodeName: string;
  nodeHost: string;
  nodePort: number;
  profile: ServerProfile;
  snapshot: ServerSnapshot;
}

export const REMOTE_ID_PREFIX = 'node::';

export function buildRemoteServerId(nodeId: string, profileId: string): string {
  return `${REMOTE_ID_PREFIX}${nodeId}::${profileId}`;
}

export function parseRemoteServerId(
  id: string | null | undefined
): { nodeId: string; profileId: string } | null {
  if (!id || !id.startsWith(REMOTE_ID_PREFIX)) return null;
  const rest = id.slice(REMOTE_ID_PREFIX.length);
  const sepIdx = rest.indexOf('::');
  if (sepIdx <= 0) return null;
  const nodeId = rest.slice(0, sepIdx);
  const profileId = rest.slice(sepIdx + 2);
  if (!nodeId || !profileId) return null;
  return { nodeId, profileId };
}
