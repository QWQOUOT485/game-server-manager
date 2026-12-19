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

    const modSyncCode = fs.readFileSync(
      path.join(root, 'apps', 'mod-sync', 'src', 'renderer', 'i18n.js'),
      'utf-8'
    );
    const modSyncCtx = {
      window: {} as { GSM_SYNC_I18N?: { DICTS: Record<string, Record<string, string>> } },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { language: 'en-US' },
      document: { documentElement: { lang: '' }, title: '', querySelectorAll: () => [], getElementById: () => null },
    };
    vm.runInNewContext(modSyncCode, modSyncCtx);
    const sZh = Object.keys(modSyncCtx.window.GSM_SYNC_I18N?.DICTS['zh-TW'] ?? {}).sort();
    const sEn = Object.keys(modSyncCtx.window.GSM_SYNC_I18N?.DICTS.en ?? {}).sort();
    expect(sZh.length).toBeGreaterThan(25);
    expect(sEn).toEqual(sZh);
  });

  it('guarantees zero missing data-i18n keys and zero CJK leaks in English HTML & renderer JS', () => {
    const root = path.resolve(__dirname, '..');
    const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

    const loadDesktopDicts = () => {
      const zhCode = fs.readFileSync(
        path.join(root, 'apps', 'desktop', 'src', 'renderer', 'js', 'locales', 'zh-TW.js'),
        'utf-8'
      );
      const enCode = fs.readFileSync(
        path.join(root, 'apps', 'desktop', 'src', 'renderer', 'js', 'locales', 'en.js'),
        'utf-8'
      );
      const ctx = { window: {} as { GSM_LOCALES?: Record<string, Record<string, string>> } };
      vm.runInNewContext(zhCode, ctx);
      vm.runInNewContext(enCode, ctx);
      return ctx.window.GSM_LOCALES!;
    };

    const loadAgentDicts = () => {
      const agentCode = fs.readFileSync(
        path.join(root, 'apps', 'agent', 'src', 'renderer', 'i18n.js'),
        'utf-8'
      );
      const ctx = {
        window: {} as { GSM_AGENT_I18N?: { DICTS: Record<string, Record<string, string>> } },
        localStorage: { getItem: () => null, setItem: () => {} },
        navigator: { language: 'en-US' },
        document: { documentElement: { lang: '' }, title: '', querySelectorAll: () => [], getElementById: () => null },
      };
      vm.runInNewContext(agentCode, ctx);
      return ctx.window.GSM_AGENT_I18N!.DICTS;
    };

    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');

    const checkHtml = (
      htmlPath: string,
      zhDict: Record<string, string>,
      enDict: Record<string, string>,
      label: string
    ) => {
      const raw = fs.readFileSync(htmlPath, 'utf-8');
      const html = raw
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '');

      // 1. Every data-i18n* key exists in both dicts
      const attrRe = /data-i18n(?:-(?:placeholder|title|aria))?="([^"]+)"/g;
      const missingKeys: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = attrRe.exec(html)) !== null) {
        const key = m[1];
        if (!(key in zhDict) || !(key in enDict)) missingKeys.push(key);
      }
      expect(missingKeys, `${label} missing i18n keys`).toEqual([]);

      // 2. Simulate applying English dictionary to elements with data-i18n / data-i18n-placeholder
      const simulated = html
        .replace(/(<[^>]*\bdata-i18n="([^"]+)"[^>]*>)([^<]*)(<\/)/g, (_all, open, key, _txt, close) => {
          return `${open}${enDict[key] ?? ''}${close}`;
        })
        .replace(/\bdata-i18n-placeholder="([^"]+)"([^>]*?)\bplaceholder="[^"]*"/g, (_all, key, mid) => {
          return `data-i18n-placeholder="${key}"${mid}placeholder="${enDict[key] ?? ''}"`;
        });

      // Check visible text nodes between > and <
      const textLeaks: string[] = [];
      const textRe = />([^<]+)</g;
      while ((m = textRe.exec(simulated)) !== null) {
        const txt = m[1].trim();
        if (!txt) continue;
        if (txt === '繁中' || txt === '繁體中文 (zh-TW)') continue;
        if (CJK_RE.test(txt)) textLeaks.push(txt);
      }
      expect(textLeaks, `${label} CJK text leaks in EN mode`).toEqual([]);

      // Check placeholder attributes
      const phLeaks: string[] = [];
      const phRe = /\bplaceholder="([^"]*)"/g;
      while ((m = phRe.exec(simulated)) !== null) {
        const val = m[1].trim();
        if (CJK_RE.test(val)) phLeaks.push(val);
      }
      expect(phLeaks, `${label} CJK placeholder leaks in EN mode`).toEqual([]);
    };

    const desktopDicts = loadDesktopDicts();
    const agentDicts = loadAgentDicts();
    checkHtml(
      path.join(root, 'apps', 'desktop', 'src', 'renderer', 'index.html'),
      desktopDicts['zh-TW'],
      desktopDicts.en,
      'Desktop index.html'
    );
    checkHtml(
      path.join(root, 'apps', 'agent', 'src', 'renderer', 'index.html'),
      agentDicts['zh-TW'],
      agentDicts.en,
      'Agent index.html'
    );

    const modSyncCode = fs.readFileSync(
      path.join(root, 'apps', 'mod-sync', 'src', 'renderer', 'i18n.js'),
      'utf-8'
    );
    const modSyncCtx = {
      window: {} as { GSM_SYNC_I18N?: { DICTS: Record<string, Record<string, string>> } },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { language: 'en-US' },
      document: { documentElement: { lang: '' }, title: '', querySelectorAll: () => [], getElementById: () => null },
    };
    vm.runInNewContext(modSyncCode, modSyncCtx);
    const modSyncDicts = modSyncCtx.window.GSM_SYNC_I18N!.DICTS;
    checkHtml(
      path.join(root, 'apps', 'mod-sync', 'src', 'renderer', 'index.html'),
      modSyncDicts['zh-TW'],
      modSyncDicts.en,
      'ModSync index.html'
    );

    // 3. Zero hardcoded CJK in non-locale renderer JS files
    const desktopJsDir = path.join(root, 'apps', 'desktop', 'src', 'renderer', 'js');
    const jsFiles = fs
      .readdirSync(desktopJsDir)
      .filter((f) => f.endsWith('.js') && f !== 'i18n.js')
      .map((f) => path.join(desktopJsDir, f));
    jsFiles.push(path.join(root, 'apps', 'agent', 'src', 'renderer', 'agent.js'));
    jsFiles.push(path.join(root, 'apps', 'mod-sync', 'src', 'renderer', 'app.js'));

    const jsLeaks: string[] = [];
    for (const file of jsFiles) {
      const cleaned = stripComments(fs.readFileSync(file, 'utf-8'));
      const lines = cleaned.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (CJK_RE.test(line)) {
          jsLeaks.push(`${path.basename(file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(jsLeaks, 'Hardcoded CJK found in renderer JS').toEqual([]);
  });
});
