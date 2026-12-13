import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelRenameQueue } from '@gsm/discord-bot';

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
