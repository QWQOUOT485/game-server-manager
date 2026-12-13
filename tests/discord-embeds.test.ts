import { describe, expect, it } from 'vitest';
import type { ServerSnapshot } from '@gsm/core';
import {
  EMBED_ACCENT_COLOR,
  STATE_COLOR,
  buildAnnouncementEmbed,
  buildCapacityBar,
  buildPlayersEmbed,
  buildStatusEmbed,
  buildStatusRefreshRow,
  formatLatencyBadge,
  formatUptime,
} from '@gsm/discord-bot';

describe('Discord embed builders & formatters', () => {
  it('formats latency badges, uptime, and capacity progress bars', () => {
    expect(formatLatencyBadge(12, true)).toBe('🟢 12 ms');
    expect(formatLatencyBadge(85, true)).toBe('🟡 85 ms');
    expect(formatLatencyBadge(210, true)).toBe('🔴 210 ms');
    expect(formatLatencyBadge(12, false)).toBe('—');
    expect(formatLatencyBadge(undefined, true)).toBe('—');

    expect(formatUptime(45)).toBe('< 1m');
    expect(formatUptime(3900)).toBe('1h 5m');
    expect(formatUptime(90_000)).toBe('1d 1h');

    expect(buildCapacityBar(5, 20, 10)).toBe('`[███░░░░░░░]` 25%');
  });

  it('builds rich status embeds for online, closing, and offline snapshots', () => {
    const onlineSnap: ServerSnapshot = {
      profileId: 'cobblemon',
      name: 'Cobblemon 6.0.2',
      adapter: 'minecraft',
      state: 'online',
      managedByApp: true,
      version: 'Fabric 1.21.1',
      motd: '歡迎來到方可夢伺服器',
      players: [{ name: 'Red' }, { name: 'Blue', level: 50 }],
      playerCount: 2,
      maxPlayers: 20,
      latencyMs: 18,
      metrics: { cpuPercent: 12.5, memoryMB: 4096, uptimeSec: 7260 },
      checkedAt: '2026-12-13T06:00:00.000Z',
    };

    const json = buildStatusEmbed(onlineSnap).toJSON();
    expect(json.color).toBe(STATE_COLOR.online);
    expect(json.title).toContain('🟢 Cobblemon 6.0.2');
    expect(json.description).toContain('歡迎來到方可夢伺服器');
    expect(json.fields?.some((f) => f.name.includes('延遲') && f.value === '🟢 18 ms')).toBe(true);
    expect(json.fields?.some((f) => f.name.includes('運行時間') && f.value === '2h 1m')).toBe(true);
    expect(json.fields?.some((f) => f.name.includes('資源使用') && f.value.includes('4,096 MB'))).toBe(true);
    expect(json.fields?.some((f) => f.name.includes('在線玩家') && f.value.includes('`Red`'))).toBe(true);

    const closingSnap: ServerSnapshot = {
      ...onlineSnap,
      state: 'closing',
      closing: {
        until: '2026-12-13T06:05:00.000Z',
        message: '例行重啟',
        isRestart: true,
      },
    };
    const closingJson = buildStatusEmbed(closingSnap).toJSON();
    expect(closingJson.color).toBe(STATE_COLOR.closing);
    expect(closingJson.description).toContain('<t:');
    expect(closingJson.description).toContain('例行重啟');

    const playersJson = buildPlayersEmbed([onlineSnap]).toJSON();
    expect(playersJson.color).toBe(EMBED_ACCENT_COLOR.players);
    expect(playersJson.title).toContain('2 位玩家在線');
    expect(playersJson.fields?.[0]?.name).toContain('🟢 18 ms');

    const crashedJson = buildAnnouncementEmbed('crashed', 'Cobblemon 6.0.2', undefined, { exitCode: 1 }).toJSON();
    expect(crashedJson.color).toBe(EMBED_ACCENT_COLOR.crashed);

    const rowJson = buildStatusRefreshRow('cobblemon').toJSON();
    expect(rowJson.components[0]).toMatchObject({ style: 1, custom_id: 'gsm_refresh_status:cobblemon' });
  });
});
