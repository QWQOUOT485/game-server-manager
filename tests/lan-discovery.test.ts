import net from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  computeBroadcastAddress,
  LanDiscoveryService,
  parseMinecraftLanPacket,
} from '@gsm/adapters';

function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

describe('LanDiscoveryService', () => {
  it('parses valid Minecraft LAN multicast packets and rejects invalid payloads', () => {
    expect(parseMinecraftLanPacket('[MOTD]Cobblemon LAN World[/MOTD][AD]25565[/AD]')).toEqual({
      motd: 'Cobblemon LAN World',
      port: 25565,
    });
    expect(parseMinecraftLanPacket('invalid data')).toBeNull();
    expect(parseMinecraftLanPacket('[MOTD]Bad Port[/MOTD][AD]99999[/AD]')).toBeNull();
  });

  it('computes subnet broadcast address correctly', () => {
    expect(computeBroadcastAddress('192.168.0.199', '255.255.255.0')).toBe('192.168.0.255');
    expect(computeBroadcastAddress('10.0.12.5', '255.255.0.0')).toBe('10.0.255.255');
  });

  it('probes a remote Minecraft TCP host and records it in discoveredServers', async () => {
    const payloadJson = JSON.stringify({
      version: { name: 'Fabric 1.21.1', protocol: 767 },
      players: { max: 20, online: 1, sample: [{ name: 'Red', id: '1' }] },
      description: { text: 'LAN Radar Mock' },
    });

    const server = net.createServer((socket) => {
      socket.once('data', () => {
        const jsonBuf = Buffer.from(payloadJson, 'utf-8');
        const body = Buffer.concat([encodeVarInt(0x00), encodeVarInt(jsonBuf.length), jsonBuf]);
        const packet = Buffer.concat([encodeVarInt(body.length), body]);
        socket.write(packet);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;

    const svc = new LanDiscoveryService({
      role: 'master',
      getAppVersion: () => '0.5.0',
      getAgentInfo: () => ({ running: false, port: 3456 }),
      getLocalServers: () => [],
      disableMulticast: true,
      beaconPort: 0,
    });

    try {
      const res = await svc.probeRemoteHost('127.0.0.1', addr.port, 1);
      expect(res.mcReachable).toBe(true);
      expect(res.discovered.length).toBeGreaterThanOrEqual(1);
      expect(res.discovered[0]?.version).toBe('Fabric 1.21.1');
      expect(res.discovered[0]?.motd).toBe('LAN Radar Mock');
      expect(res.discovered[0]?.latencyMs).toBeGreaterThanOrEqual(1);

      const snap = svc.getSnapshot();
      expect(snap.discoveredServers.some((s) => s.host === '127.0.0.1' && s.port === addr.port)).toBe(
        true
      );
    } finally {
      svc.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('handles incoming UDP GSM beacon packets cleanly via peer discovery', async () => {
    const svc = new LanDiscoveryService({
      role: 'master',
      getAppVersion: () => '0.5.0',
      getAgentInfo: () => ({ running: true, port: 3456 }),
      getLocalServers: () => [
        {
          profileId: 'cobblemon-602',
          name: 'Cobblemon 6.0.2fix',
          adapter: 'minecraft',
          state: 'online',
          port: 25565,
          version: 'Fabric 1.21.1',
          playerCount: 1,
          maxPlayers: 20,
          latencyMs: 5,
        },
      ],
      disableMulticast: true,
      beaconPort: 45987,
    });

    try {
      svc.start();
      // Inject a synthetic peer beacon payload to verify parsing & snapshot merging without OS firewall flakiness
      const handleFn = (
        svc as unknown as {
          handleBeaconMessage: (msg: Buffer, senderIp: string) => void;
        }
      ).handleBeaconMessage.bind(svc);

      const fakeBeacon = Buffer.from(
        JSON.stringify({
          magic: 'GSM_LAN_V1',
          nodeId: 'remote-node-test-1',
          hostname: 'SERVER-PC',
          role: 'agent',
          appVersion: '0.5.0',
          agentRunning: true,
          agentPort: 3456,
          servers: [
            {
              profileId: 'cobblemon-602',
              name: 'Remote Cobblemon',
              adapter: 'minecraft',
              state: 'online',
              port: 25565,
              version: 'Fabric 1.21.1',
              playerCount: 2,
              maxPlayers: 20,
              latencyMs: 4,
            },
          ],
        }),
        'utf-8'
      );

      handleFn(fakeBeacon, '192.168.0.50');
      const snap = svc.getSnapshot();
      expect(snap.peers).toHaveLength(1);
      expect(snap.peers[0]?.hostname).toBe('SERVER-PC');
      expect(snap.peers[0]?.ip).toBe('192.168.0.50');
      expect(
        snap.discoveredServers.some(
          (s) => s.source === 'gsm-peer' && s.host === '192.168.0.50' && s.port === 25565
        )
      ).toBe(true);
    } finally {
      svc.stop();
    }
  });
});
