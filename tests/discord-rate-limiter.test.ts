import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadGlobalConfig, ServerManager, validateProfile } from '@gsm/core';
import { ChannelRenameQueue, DiscordBotService } from '@gsm/discord-bot';

afterEach(() => {
  vi.useRealTimers();
});

describe('ChannelRenameQueue', () => {
  it('coalesces rapid state changes and enforces the 2-renames-per-window rate limit', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000_000;
    const applied: Array<{ channelId: string; newName: string; at: number }> = [];

    const queue = new ChannelRenameQueue(
      async (channelId, newName) => {
        applied.push({ channelId, newName, at: nowMs });
      },
      {
        windowMs: 600_000, // 10 minutes
        maxPerWindow: 2,
        debounceMs: 1000,
        now: () => nowMs,
      }
    );

    // Rapid offline -> starting -> online should coalesce into a single online rename
    queue.enqueue('ch-1', '🔴關-mc');
    queue.enqueue('ch-1', '🟠啟動中-mc');
    queue.enqueue('ch-1', '🟢開-mc');

    nowMs += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(applied.map((x) => x.newName)).toEqual(['🟢開-mc']);

    // Second rename within window is allowed
    queue.enqueue('ch-1', '🟡關閉中-mc');
    nowMs += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(applied.map((x) => x.newName)).toEqual(['🟢開-mc', '🟡關閉中-mc']);

    // Third & fourth renames exceed 2/10min limit -> must wait until window unlocks, then apply LATEST
    queue.enqueue('ch-1', '🔴關-mc');
    nowMs += 5000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(applied).toHaveLength(2);

    queue.enqueue('ch-1', '🟢開-mc');
    nowMs += 600_000;
    await vi.advanceTimersByTimeAsync(600_000);

    expect(applied.map((x) => x.newName)).toEqual(['🟢開-mc', '🟡關閉中-mc', '🟢開-mc']);
    queue.dispose();
  });

  it('does not cancel pending timer when identical desiredName is re-enqueued', async () => {
    vi.useFakeTimers();
    let nowMs = 2_000_000;
    const applied: string[] = [];
    const queue = new ChannelRenameQueue(
      async (_ch, name) => {
        applied.push(name);
      },
      { debounceMs: 500, now: () => nowMs }
    );

    queue.enqueue('ch-2', '🟢開-srv');
    nowMs += 400;
    await vi.advanceTimersByTimeAsync(400);
    queue.enqueue('ch-2', '🟢開-srv');
    nowMs += 150;
    await vi.advanceTimersByTimeAsync(150);
    expect(applied).toEqual(['🟢開-srv']);
    queue.dispose();
  });
});

describe('DiscordBotService.syncProfileChannel', () => {
  it('returns clear errors when statusChannelId is missing or bot is not ready', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-dc-'));
    try {
      const config = loadGlobalConfig(rootDir);
      const manager = new ServerManager(config);

      manager.upsertProfile(
        validateProfile({
          id: 'no-ch',
          name: 'No Channel',
          adapter: 'minecraft',
          launch: { workingDir: rootDir, executable: 'java', args: [] },
          discord: {
            statusChannelId: '',
            channelNames: {
              online: '🟢開',
              starting: '🟠啟動中',
              closing: '🟡關閉中',
              offline: '🔴關',
            },
          },
        })
      );

      manager.upsertProfile(
        validateProfile({
          id: 'with-ch',
          name: 'With Channel',
          adapter: 'minecraft',
          launch: { workingDir: rootDir, executable: 'java', args: [] },
          discord: {
            statusChannelId: '123456789012345678',
            channelNames: {
              online: '🟢開',
              starting: '🟠啟動中',
              closing: '🟡關閉中',
              offline: '🔴關',
            },
          },
        })
      );

      const bot = new DiscordBotService(manager, config);
      const res1 = await bot.syncProfileChannel('no-ch', true);
      expect(res1.ok).toBe(false);
      expect(res1.error).toContain('statusChannelId');

      const res2 = await bot.syncProfileChannel('with-ch', true);
      expect(res2.ok).toBe(false);
      expect(res2.error).toContain('尚未連線就緒');
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('resolves remote node:: profiles via remoteProvider instead of throwing missing profile error', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-dc-remote-'));
    try {
      const config = loadGlobalConfig(rootDir);
      const manager = new ServerManager(config);
      const baseProfile = validateProfile({
        id: 'cobblemon-602',
        name: 'Remote Cobblemon',
        adapter: 'minecraft',
        launch: { workingDir: '', executable: '', args: [] },
        discord: {
          statusChannelId: '123456789012345678',
          channelNames: {
            online: '🟢開',
            starting: '🟠啟動中',
            closing: '🟡關閉中',
            offline: '🔴關',
          },
        },
      });
      const remoteProfile = { ...baseProfile, id: 'node::3f751909::cobblemon-602' };

      const bot = new DiscordBotService(manager, config, {
        remoteProvider: {
          getProfiles: () => [remoteProfile],
          getProfile: (id) => (id === remoteProfile.id ? remoteProfile : undefined),
          getSnapshots: () => [
            {
              profileId: remoteProfile.id,
              name: remoteProfile.name,
              adapter: remoteProfile.adapter,
              state: 'online',
              managedByApp: true,
              playerCount: 0,
              players: [],
              port: 25565,
              updatedAt: new Date().toISOString(),
            },
          ],
          getSnapshot: (id) =>
            id === remoteProfile.id
              ? {
                  profileId: remoteProfile.id,
                  name: remoteProfile.name,
                  adapter: remoteProfile.adapter,
                  state: 'online',
                  managedByApp: true,
                  playerCount: 0,
                  players: [],
                  port: 25565,
                  updatedAt: new Date().toISOString(),
                }
              : undefined,
          startServer: async () => {},
          stopServer: async () => {},
          saveWorld: async () => {},
        },
      });

      const res = await bot.syncProfileChannel(remoteProfile.id, true);
      expect(res.ok).toBe(false);
      expect(res.error).not.toContain('找不到伺服器設定檔');
      expect(res.error).toContain('尚未連線就緒');
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
