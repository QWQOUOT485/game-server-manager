import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  AppError,
  formatCoreError,
  normalizeLocaleSetting,
  resolveLocale,
  translateBackendError,
} from '@gsm/core';
import {
  buildAlertEmbed,
  buildAnnouncementEmbed,
  buildPlayersEmbed,
  buildStatsEmbed,
  buildStatusEmbed,
} from '@gsm/discord-bot';

describe('i18n engine & bilingual parity', () => {
  it('normalizes and resolves locales accurately', () => {
    expect(normalizeLocaleSetting('en-US')).toBe('en');
    expect(normalizeLocaleSetting('zh-TW')).toBe('zh-TW');
    expect(normalizeLocaleSetting('zh-Hant')).toBe('zh-TW');
    expect(normalizeLocaleSetting('invalid')).toBe('auto');
    expect(resolveLocale('auto', 'zh-TW')).toBe('zh-TW');
    expect(resolveLocale('auto', 'en-US')).toBe('en');
    expect(resolveLocale('en', 'zh-TW')).toBe('en');
    expect(resolveLocale('zh-TW', 'en-US')).toBe('zh-TW');
  });

  it('formats AppError and translates backend errors for English locale', () => {
    const err = new AppError('ERR_PROFILE_NOT_FOUND', 'fallback', { id: 'mc-1' });
    expect(translateBackendError(err, 'en')).toBe('Server profile not found (mc-1)');
    expect(translateBackendError(err, 'zh-TW')).toBe('找不到伺服器設定檔 (mc-1)');
    expect(formatCoreError('ERR_SECURITY_LOCK_DELETE', 'en')).toContain('Security Lock');
    expect(
      translateBackendError(
        "Error invoking remote method 'gsm:openFolder': Error: 不允許開啟未授權的資料夾路徑",
        'en'
      )
    ).toBe('Opening unauthorized folder path is not allowed.');
  });

  it('renders Discord embeds in English when locale is en', () => {
    const snap = {
      profileId: 'mc-en',
      name: 'Survival SMP',
      adapter: 'minecraft' as const,
      state: 'online' as const,
      managedByApp: true,
      playerCount: 1,
      maxPlayers: 20,
      players: [{ name: 'Alex' }],
      port: 25565,
      latencyMs: 18,
      version: 'Fabric 1.21.1',
      checkedAt: new Date().toISOString(),
    };

    const statusJson = buildStatusEmbed(snap, undefined, 'en').toJSON();
    expect(statusJson.footer?.text).toContain('Live Probe');
    expect(statusJson.fields?.some((f) => f.name.includes('Status') && f.value.includes('Online'))).toBe(true);

    const playersJson = buildPlayersEmbed([snap], undefined, 'en').toJSON();
    expect(playersJson.title).toContain('1 player(s) currently online');

    const announceJson = buildAnnouncementEmbed('start', 'Survival SMP', snap, undefined, undefined, 'en').toJSON();
    expect(announceJson.title).toContain('is Online');

    const statsJson = buildStatsEmbed('Survival SMP', [], undefined, undefined, 'en').toJSON();
    expect(statsJson.title).toContain('Leaderboard');

    const alertJson = buildAlertEmbed(
      {
        profileId: 'mc-en',
        profileName: 'Survival SMP',
        kind: 'memory',
        severity: 'warn',
        message: 'High RAM',
        occurredAt: new Date().toISOString(),
      },
      undefined,
      'en'
    ).toJSON();
    expect(alertJson.author?.name).toBe('Smart Ops Alert');
  });

  it('maintains 100% key parity across Desktop and Agent frontend locale dictionaries', () => {
    const root = path.resolve(__dirname, '..');
    const zhCode = fs.readFileSync(
      path.join(root, 'apps', 'desktop', 'src', 'renderer', 'js', 'locales', 'zh-TW.js'),
      'utf-8'
    );
    const enCode = fs.readFileSync(
      path.join(root, 'apps', 'desktop', 'src', 'renderer', 'js', 'locales', 'en.js'),
      'utf-8'
    );
    const desktopCtx = { window: {} as { GSM_LOCALES?: Record<string, Record<string, string>> } };
    vm.runInNewContext(zhCode, desktopCtx);
    vm.runInNewContext(enCode, desktopCtx);

    const zhKeys = Object.keys(desktopCtx.window.GSM_LOCALES?.['zh-TW'] ?? {}).sort();
    const enKeys = Object.keys(desktopCtx.window.GSM_LOCALES?.en ?? {}).sort();
    expect(zhKeys.length).toBeGreaterThan(100);
    expect(enKeys).toEqual(zhKeys);

    const agentCode = fs.readFileSync(
      path.join(root, 'apps', 'agent', 'src', 'renderer', 'i18n.js'),
      'utf-8'
    );
    const agentCtx = {
      window: {} as { GSM_AGENT_I18N?: { DICTS: Record<string, Record<string, string>> } },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { language: 'en-US' },
      document: { documentElement: { lang: '' }, title: '', querySelectorAll: () => [], getElementById: () => null },
    };
    vm.runInNewContext(agentCode, agentCtx);
    const aZh = Object.keys(agentCtx.window.GSM_AGENT_I18N?.DICTS['zh-TW'] ?? {}).sort();
    const aEn = Object.keys(agentCtx.window.GSM_AGENT_I18N?.DICTS.en ?? {}).sort();
    expect(aZh.length).toBeGreaterThan(50);
    expect(aEn).toEqual(aZh);
  });
});
