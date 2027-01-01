import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

function loadDesktopDicts() {
  const zhCode = fs.readFileSync(
    path.join(root, 'apps', 'desktop', 'src', 'renderer', 'js', 'locales', 'zh-TW.js'),
    'utf-8'
  );
  const enCode = fs.readFileSync(
    path.join(root, 'apps', 'desktop', 'src', 'renderer', 'js', 'locales', 'en.js'),
    'utf-8'
  );
  const ctx = { window: {} };
  vm.runInNewContext(zhCode, ctx);
  vm.runInNewContext(enCode, ctx);
  return ctx.window.GSM_LOCALES;
}

function loadAgentDicts() {
  const agentCode = fs.readFileSync(
    path.join(root, 'apps', 'agent', 'src', 'renderer', 'i18n.js'),
    'utf-8'
  );
  const ctx = {
    window: {},
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { language: 'en-US' },
    document: {
      documentElement: { lang: '' },
      title: '',
      querySelectorAll: () => [],
      getElementById: () => null,
    },
  };
  vm.runInNewContext(agentCode, ctx);
  return ctx.window.GSM_AGENT_I18N.DICTS;
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function checkHtml(htmlPath, zhDict, enDict, label) {
  const raw = fs.readFileSync(htmlPath, 'utf-8');
  const html = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');

  const attrRe = /data-i18n(?:-(?:placeholder|title|aria))?="([^"]+)"/g;
  const missingKeys = [];
  let m;
  while ((m = attrRe.exec(html)) !== null) {
    const key = m[1];
    if (!(key in zhDict) || !(key in enDict)) missingKeys.push(key);
  }
  assert.deepEqual(missingKeys, [], `${label} missing i18n keys`);

  const simulated = html
    .replace(/(<[^>]*\bdata-i18n="([^"]+)"[^>]*>)([^<]*)(<\/)/g, (_all, open, key, _txt, close) => {
      return `${open}${enDict[key] ?? ''}${close}`;
    })
    .replace(/\bdata-i18n-placeholder="([^"]+)"([^>]*?)\bplaceholder="[^"]*"/g, (_all, key, mid) => {
      return `data-i18n-placeholder="${key}"${mid}placeholder="${enDict[key] ?? ''}"`;
    });

  const textLeaks = [];
  const textRe = />([^<]+)</g;
  while ((m = textRe.exec(simulated)) !== null) {
    const txt = m[1].trim();
    if (!txt) continue;
    if (txt === '繁中' || txt === '繁體中文 (zh-TW)') continue;
    if (CJK_RE.test(txt)) textLeaks.push(txt);
  }
  assert.deepEqual(textLeaks, [], `${label} CJK text leaks in EN mode`);

  const phLeaks = [];
  const phRe = /\bplaceholder="([^"]*)"/g;
  while ((m = phRe.exec(simulated)) !== null) {
    const val = m[1].trim();
    if (CJK_RE.test(val)) phLeaks.push(val);
  }
  assert.deepEqual(phLeaks, [], `${label} CJK placeholder leaks in EN mode`);
}

describe('Frontend i18n & zero-CJK guard', () => {
  it('maintains 100% key parity across Desktop and Agent locale dictionaries', () => {
    const desktopDicts = loadDesktopDicts();
    const zhKeys = Object.keys(desktopDicts['zh-TW']).sort();
    const enKeys = Object.keys(desktopDicts.en).sort();
    assert.ok(zhKeys.length > 100, 'Expected >100 Desktop locale keys');
    assert.deepEqual(enKeys, zhKeys);

    const agentDicts = loadAgentDicts();
    const aZh = Object.keys(agentDicts['zh-TW']).sort();
    const aEn = Object.keys(agentDicts.en).sort();
    assert.ok(aZh.length > 50, 'Expected >50 Agent locale keys');
    assert.deepEqual(aEn, aZh);
  });

  it('has zero missing data-i18n keys and zero CJK leaks in English HTML', () => {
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
  });

  it('has zero hardcoded CJK in non-locale renderer JS files (including vfx/, agent intro, and tauri-bridge.js)', () => {
    function collectJsFiles(dir) {
      const results = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'locales') continue;
          results.push(...collectJsFiles(full));
        } else if (entry.name.endsWith('.js') && entry.name !== 'i18n.js') {
          results.push(full);
        }
      }
      return results;
    }

    const desktopJsDir = path.join(root, 'apps', 'desktop', 'src', 'renderer', 'js');
    const jsFiles = collectJsFiles(desktopJsDir);
    jsFiles.push(
      path.join(root, 'apps', 'agent', 'src', 'renderer', 'agent.js'),
      path.join(root, 'apps', 'agent', 'src', 'renderer', 'intro.js'),
      path.join(root, 'apps', 'agent', 'src', 'renderer', 'tauri-bridge.js')
    );

    const jsLeaks = [];
    for (const file of jsFiles) {
      const cleaned = stripComments(fs.readFileSync(file, 'utf-8'));
      const lines = cleaned.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (CJK_RE.test(line)) {
          jsLeaks.push(`${path.basename(file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    assert.deepEqual(jsLeaks, [], 'Hardcoded CJK found in renderer JS');
  });
});
