import type { AdapterKind, QuickCommandItem } from '../types/server.js';

const MINECRAFT_DEFAULTS: QuickCommandItem[] = [
  { id: 'mc-list', label: '查看在線', command: 'list', category: '常用' },
  { id: 'mc-save', label: '強制存檔', command: 'save-all flush', category: '常用' },
  { id: 'mc-say', label: '全服廣播', command: 'say {公告內容}', category: '常用' },
  { id: 'mc-tps', label: '效能 TPS', command: 'tick query', category: '常用' },
  { id: 'mc-day', label: '切換白天', command: 'time set day', category: '世界' },
  { id: 'mc-clear-weather', label: '天氣放晴', command: 'weather clear', category: '世界' },
  {
    id: 'mc-keep-inv',
    label: '死亡不掉落',
    command: 'gamerule keepInventory true',
    category: '世界',
  },
  {
    id: 'mc-clear-items',
    label: '清除掉落物',
    command: 'kill @e[type=item]',
    category: '世界',
    confirm: true,
  },
  { id: 'mc-tp', label: '傳送玩家', command: 'tp {玩家} {目標玩家}', category: '玩家' },
  {
    id: 'mc-gamemode',
    label: '切換模式',
    command: 'gamemode {模式} {玩家}',
    category: '玩家',
  },
  {
    id: 'mc-give',
    label: '給予物品',
    command: 'give {玩家} {物品ID} {數量}',
    category: '玩家',
  },
];

const PALWORLD_DEFAULTS: QuickCommandItem[] = [
  { id: 'pal-announce', label: '全服廣播', command: 'announce {公告內容}', category: '常用' },
  { id: 'pal-save', label: '立即存檔', command: 'save', category: '常用' },
];

const GENERIC_DEFAULTS: QuickCommandItem[] = [
  { id: 'gen-say', label: '全服廣播', command: 'say {公告內容}', category: '常用' },
  { id: 'gen-save', label: '立即存檔', command: 'save', category: '常用' },
];

const ADAPTER_DEFAULTS: Partial<Record<AdapterKind, QuickCommandItem[]>> = {
  minecraft: MINECRAFT_DEFAULTS,
  palworld: PALWORLD_DEFAULTS,
  terraria: [
    { id: 'tr-save', label: '儲存世界', command: 'save', category: '常用' },
    { id: 'tr-playing', label: '在線玩家', command: 'playing', category: '常用' },
    { id: 'tr-say', label: '全服廣播', command: 'say {公告內容}', category: '常用' },
    { id: 'tr-dawn', label: '切換黎明', command: 'dawn', category: '世界' },
    { id: 'tr-settle', label: '結算液體', command: 'settle', category: '世界' },
  ],
  valheim: [
    { id: 'vh-save', label: '保存世界', command: 'save', category: '常用' },
    { id: 'vh-info', label: '狀態資訊', command: 'info', category: '常用' },
  ],
  satisfactory: [
    { id: 'sf-save', label: '儲存存檔', command: 'server.SaveGame {存檔名稱}', category: '常用' },
  ],
  '7dtd': [
    { id: '7d-lp', label: '在線玩家', command: 'listplayers', category: '常用' },
    { id: '7d-save', label: '儲存世界', command: 'saveworld', category: '常用' },
    { id: '7d-say', label: '全服廣播', command: 'say "{公告內容}"', category: '常用' },
  ],
  factorio: [
    { id: 'fac-save', label: '立即存檔', command: '/server-save', category: '常用' },
    { id: 'fac-players', label: '在線玩家', command: '/players online', category: '常用' },
    { id: 'fac-shout', label: '全服公告', command: '{公告內容}', category: '常用' },
  ],
};

export function getDefaultQuickCommands(adapter: AdapterKind): QuickCommandItem[] {
  const source = ADAPTER_DEFAULTS[adapter] ?? GENERIC_DEFAULTS;
  return source.map((item) => ({ ...item }));
}

export function sanitizeQuickCommands(raw: unknown): QuickCommandItem[] {
  if (!Array.isArray(raw)) return [];
  const result: QuickCommandItem[] = [];
  raw.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const item = entry as Record<string, unknown>;
    const label = String(item.label || '').trim();
    const command = String(item.command || '').trim();
    if (!label || !command) return;
    const id = String(item.id || `qc-${idx + 1}`).trim() || `qc-${idx + 1}`;
    const category = item.category ? String(item.category).trim() : undefined;
    result.push({
      id,
      label,
      command,
      ...(category ? { category } : {}),
      ...(item.confirm === true ? { confirm: true } : {}),
      ...(item.fillOnly === true ? { fillOnly: true } : {}),
    });
  });
  return result;
}

const PLACEHOLDER_REGEX = /\{([^{}\r\n]+)\}/g;

export function extractCommandPlaceholders(template: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const match of String(template || '').matchAll(PLACEHOLDER_REGEX)) {
    const name = match[1]?.trim();
    if (!name || name.includes(':')) continue;
    if (!seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  }
  return ordered;
}

export function renderCommandLines(template: string, values: Record<string, string> = {}): string[] {
  const substituted = String(template || '').replace(PLACEHOLDER_REGEX, (match, rawKey: string) => {
    const key = rawKey.trim();
    if (!Object.hasOwn(values, key)) {
      // Preserve JSON/SNBT braces like {"text":"hi"} when not supplied
      return key.includes(':') ? match : '';
    }
    return String(values[key] ?? '').replace(/[\r\n]+/g, ' ');
  });
  return substituted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}
