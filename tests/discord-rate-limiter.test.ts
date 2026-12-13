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
});
