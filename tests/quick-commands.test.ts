import { describe, expect, it } from 'vitest';
import {
  extractCommandPlaceholders,
  getDefaultQuickCommands,
  renderCommandLines,
  validateProfile,
} from '@gsm/core';

describe('QuickCommands helpers & profile validation', () => {
  it('provides adapter-specific default quick commands', () => {
    const mc = getDefaultQuickCommands('minecraft');
    const pal = getDefaultQuickCommands('palworld');
    const gen = getDefaultQuickCommands('generic');

    expect(mc.length).toBeGreaterThanOrEqual(8);
    expect(mc.some((c) => c.command === 'list')).toBe(true);
    expect(pal.some((c) => c.command.startsWith('announce'))).toBe(true);
    expect(gen.some((c) => c.command.startsWith('say'))).toBe(true);
  });

  it('extracts unique placeholders in order and renders multi-line macros', () => {
    const template = 'say 即將傳送 {玩家} 到 {目標玩家}\ntp {玩家} {目標玩家}\n';
    expect(extractCommandPlaceholders(template)).toEqual(['玩家', '目標玩家']);
    expect(extractCommandPlaceholders('list')).toEqual([]);

    const lines = renderCommandLines(template, {
      玩家: 'Ash',
      目標玩家: 'Red',
    });
    expect(lines).toEqual(['say 即將傳送 Ash 到 Red', 'tp Ash Red']);
  });

  it('populates default quickCommands when omitted and preserves custom or empty lists', () => {
    const withDefaults = validateProfile({
      id: 'mc-default',
      name: 'MC Default',
      adapter: 'minecraft',
      launch: { workingDir: '.', executable: 'java', args: [] },
    });
    expect(withDefaults.quickCommands?.length).toBeGreaterThan(0);

    const withEmpty = validateProfile({
      id: 'mc-empty',
      name: 'MC Empty',
      adapter: 'minecraft',
      launch: { workingDir: '.', executable: 'java', args: [] },
      quickCommands: [],
    });
    expect(withEmpty.quickCommands).toEqual([]);

    const withCustom = validateProfile({
      id: 'mc-custom',
      name: 'MC Custom',
      adapter: 'minecraft',
      launch: { workingDir: '.', executable: 'java', args: [] },
      quickCommands: [
        { id: 'c1', label: '自訂巨集', command: 'say hi\nlist', category: '自訂', confirm: true },
      ],
    });
    expect(withCustom.quickCommands).toEqual([
      { id: 'c1', label: '自訂巨集', command: 'say hi\nlist', category: '自訂', confirm: true },
    ]);
  });
});
