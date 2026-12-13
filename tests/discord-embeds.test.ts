import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DISCORD_EMBED_THEME,
  sanitizeDiscordEmbedTheme,
  type ServerSnapshot,
} from '@gsm/core';
import {
  EMBED_ACCENT_COLOR,
  STATE_COLOR,
  buildAnnouncementEmbed,
  buildCapacityBar,
  buildPlayersEmbed,
  buildStatusEmbed,
  buildStatusRefreshRow,
  fetchDiscordBotProfile,
  formatLatencyBadge,
  formatUptime,
  updateDiscordBotProfile,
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

  it('sanitizes and applies custom Discord embed theme colors', () => {
    const sanitized = sanitizeDiscordEmbedTheme({
      online: '12ABEF',
      players: '#ABCDEF',
      offline: 'not-a-color',
    });
    expect(sanitized.online).toBe('#12abef');
    expect(sanitized.players).toBe('#abcdef');
    expect(sanitized.offline).toBe(DEFAULT_DISCORD_EMBED_THEME.offline);

    const onlineSnap: ServerSnapshot = {
      profileId: 'test',
      name: 'Test Server',
      adapter: 'minecraft',
      state: 'online',
      managedByApp: true,
      players: [],
      playerCount: 0,
      checkedAt: '2026-12-13T06:00:00.000Z',
    };

    expect(buildStatusEmbed(onlineSnap, sanitized).toJSON().color).toBe(0x12abef);
    expect(buildPlayersEmbed([onlineSnap], sanitized).toJSON().color).toBe(0xabcdef);
    expect(
      buildAnnouncementEmbed('crashed', 'Test Server', undefined, { exitCode: 1 }, { crashed: '#ff00aa' }).toJSON()
        .color
    ).toBe(0xff00aa);
  });

  it('fetches and updates Discord bot appearance via REST API', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    let currentUsername = '伺服器狀態';
    let currentDescription = '舊簡介';
    let currentBanner: string | null = 'hash_banner';

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith('/users/@me')) {
        if (method === 'PATCH' && body) {
          if (typeof body.username === 'string') currentUsername = body.username;
          if ('banner' in body) currentBanner = body.banner === null ? null : 'hash_banner_new';
        }
        return new Response(
          JSON.stringify({
            id: '1536025472973013012',
            username: currentUsername,
            avatar: 'hash_avatar',
            banner: currentBanner,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/applications/@me')) {
        if (method === 'PATCH' && body && typeof body.description === 'string') {
          currentDescription = body.description;
        }
        return new Response(
          JSON.stringify({
            id: '1536025472973013012',
            name: '伺服器狀態',
            description: currentDescription,
            icon: 'hash_icon',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
    }) as typeof fetch;

    const initial = await fetchDiscordBotProfile('fake-token', mockFetch);
    expect(initial.username).toBe('伺服器狀態');
    expect(initial.avatarUrl).toContain('cdn.discordapp.com/avatars/1536025472973013012/hash_avatar.png');
    expect(initial.bannerUrl).toContain('cdn.discordapp.com/banners/1536025472973013012/hash_banner.png');

    const updated = await updateDiscordBotProfile(
      'fake-token',
      {
        username: '喵管家',
        description: '新貓咪簡介',
        avatarDataUri: 'data:image/png;base64,AAA=',
        syncAppIcon: true,
        bannerDataUri: null,
      },
      mockFetch
    );

    const userPatch = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/users/@me'));
    const appPatch = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/applications/@me'));
    expect(userPatch?.body).toEqual({
      username: '喵管家',
      avatar: 'data:image/png;base64,AAA=',
      banner: null,
    });
    expect(appPatch?.body).toEqual({
      description: '新貓咪簡介',
      icon: 'data:image/png;base64,AAA=',
    });
    expect(updated.username).toBe('喵管家');
    expect(updated.description).toBe('新貓咪簡介');
    expect(updated.bannerUrl).toBeNull();

    const rateLimitedFetch = (async () =>
      new Response(JSON.stringify({ message: 'You are being rate limited.' }), { status: 429 })) as typeof fetch;
    await expect(fetchDiscordBotProfile('fake-token', rateLimitedFetch)).rejects.toThrow('Rate Limit');
  });

  it('enforces Discord 6000-char cumulative limit in buildPlayersEmbed for large player counts', () => {
    const players = Array.from({ length: 120 }, (_, i) => ({
      name: `VeryLongPlayerNameNumber_${String(i + 1).padStart(3, '0')}`,
      level: 50,
    }));
    const snap: ServerSnapshot = {
      profileId: 'mega',
      name: 'Mega Server',
      adapter: 'minecraft',
      state: 'online',
      managedByApp: true,
      players,
      playerCount: 120,
      maxPlayers: 200,
      latencyMs: 12,
      checkedAt: '2026-12-14T00:00:00.000Z',
    };
    const json = buildPlayersEmbed([snap, snap, snap, snap, snap, snap, snap, snap]).toJSON();
    const totalLen =
      (json.title?.length ?? 0) +
      (json.description?.length ?? 0) +
      (json.footer?.text?.length ?? 0) +
      (json.fields ?? []).reduce((acc, f) => acc + f.name.length + f.value.length, 0);
    expect(totalLen).toBeLessThanOrEqual(6000);
    expect((json.fields?.length ?? 0)).toBeLessThan(8);
    expect(json.fields?.some((f) => f.value.includes('…等共 120 位'))).toBe(true);
  });
});
