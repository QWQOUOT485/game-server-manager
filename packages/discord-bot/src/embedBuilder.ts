import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import {
  formatPlaytime,
  type DiscordEmbedTheme,
  type Locale,
  type PlayerPlaytimeStats,
  type ServerAlertEvent,
  type ServerLifecycleState,
  type ServerSnapshot,
} from '@gsm/core';
import { BOT_STATE_LABEL, bt } from './i18n.js';

export const STATE_EMOJI: Record<ServerLifecycleState, string> = {
  online: '🟢',
  starting: '🟠',
  closing: '🟡',
  offline: '🔴',
};

export const STATE_LABEL: Record<ServerLifecycleState, string> = {
  online: '🟢 運行中',
  starting: '🟠 啟動載入中',
  closing: '🟡 關閉倒數中',
  offline: '🔴 離線',
};

export const STATE_COLOR: Record<ServerLifecycleState, number> = {
  online: 0x00f5a0,
  starting: 0xff7b00,
  closing: 0xffd60a,
  offline: 0xff2e63,
};

export const EMBED_ACCENT_COLOR = {
  players: 0x00d9ff,
  crashed: 0xd90429,
  empty: 0x8b5cf6,
} as const;

export interface ResolvedEmbedPalette {
  online: number;
  starting: number;
  closing: number;
  offline: number;
  players: number;
  crashed: number;
  empty: number;
}

export function hexColorToInt(hex: string | undefined, fallback: number): number {
  const clean = String(hex ?? '').trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback;
  return Number.parseInt(clean, 16);
}

export function resolveEmbedPalette(theme?: Partial<DiscordEmbedTheme>): ResolvedEmbedPalette {
  return {
    online: hexColorToInt(theme?.online, STATE_COLOR.online),
    starting: hexColorToInt(theme?.starting, STATE_COLOR.starting),
    closing: hexColorToInt(theme?.closing, STATE_COLOR.closing),
    offline: hexColorToInt(theme?.offline, STATE_COLOR.offline),
    players: hexColorToInt(theme?.players, EMBED_ACCENT_COLOR.players),
    crashed: hexColorToInt(theme?.crashed, EMBED_ACCENT_COLOR.crashed),
    empty: hexColorToInt(theme?.empty, EMBED_ACCENT_COLOR.empty),
  };
}

export const REFRESH_BUTTON_PREFIX = 'gsm_refresh_status';

export function formatLatencyBadge(latencyMs?: number, isOnline = true): string {
  if (!isOnline || latencyMs == null) return '—';
  if (latencyMs < 50) return `🟢 ${latencyMs} ms`;
  if (latencyMs < 150) return `🟡 ${latencyMs} ms`;
  return `🔴 ${latencyMs} ms`;
}

export function formatUptime(uptimeSec?: number): string {
  if (uptimeSec == null || uptimeSec < 0) return '—';
  if (uptimeSec < 60) return '< 1m';
  const days = Math.floor(uptimeSec / 86400);
  const hours = Math.floor((uptimeSec % 86400) / 3600);
  const mins = Math.floor((uptimeSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function buildCapacityBar(current: number, max: number, width = 10): string {
  if (max <= 0) return '';
  const ratio = Math.max(0, Math.min(1, current / max));
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const pct = Math.round(ratio * 100);
  return `\`[${'█'.repeat(filled)}${'░'.repeat(empty)}]\` ${pct}%`;
}

function truncate(text: string, max: number): string {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function safeTimestampDate(raw?: string): Date | null {
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function formatPlayerTokens(
  players: Array<{ name: string; level?: number }>,
  maxChars = 980,
  locale: Locale = 'zh-TW'
): string {
  const parts: string[] = [];
  let len = 0;
  for (let i = 0; i < players.length; i += 1) {
    const p = players[i]!;
    const token = p.level != null ? `\`${p.name}\` (Lv.${p.level})` : `\`${p.name}\``;
    const nextLen = len + (parts.length > 0 ? 2 : 0) + token.length;
    if (nextLen > maxChars) {
      parts.push(bt(locale, 'morePlayers', { count: players.length }));
      break;
    }
    parts.push(token);
    len = nextLen;
  }
  return parts.join('  ');
}

export function buildStatusEmbed(
  snap: ServerSnapshot,
  theme?: Partial<DiscordEmbedTheme>,
  locale: Locale = 'zh-TW'
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  const isLive = snap.state === 'online' || snap.state === 'closing';
  const embed = new EmbedBuilder()
    .setColor(palette[snap.state])
    .setAuthor({ name: truncate(`Game Server Manager • ${snap.adapter.toUpperCase()}`, 256) })
    .setTitle(truncate(`${STATE_EMOJI[snap.state]} ${snap.name}`, 256))
    .setFooter({ text: truncate(bt(locale, 'statusFooter', { id: snap.profileId }), 2048) });

  const checkedDate = safeTimestampDate(snap.checkedAt);
  if (checkedDate) embed.setTimestamp(checkedDate);

  if (snap.state === 'closing' && snap.closing) {
    const untilDate = safeTimestampDate(snap.closing.until);
    const action = bt(locale, snap.closing.isRestart ? 'actionRestart' : 'actionShutdown');
    const notice = snap.closing.message ? `\n> 📢 ${truncate(snap.closing.message, 400)}` : '';
    const whenText = untilDate
      ? `<t:${Math.floor(untilDate.getTime() / 1000)}:R>`
      : bt(locale, 'soon');
    embed.setDescription(truncate(bt(locale, 'closingDesc', { when: whenText, action, notice }), 4096));
  } else if (snap.motd) {
    embed.setDescription(truncate(`> ✨ ${snap.motd}`, 4096));
  }

  const playersValue =
    snap.maxPlayers != null && snap.maxPlayers > 0
      ? `**${snap.playerCount} / ${snap.maxPlayers}**\n${buildCapacityBar(snap.playerCount, snap.maxPlayers)}`
      : `**${snap.playerCount}**`;

  const uptimeValue =
    snap.metrics?.uptimeSec != null
      ? formatUptime(snap.metrics.uptimeSec)
      : isLive && !snap.managedByApp
        ? bt(locale, 'externalRunning')
        : '—';

  embed.addFields(
    { name: bt(locale, 'fieldState'), value: BOT_STATE_LABEL[locale][snap.state], inline: true },
    { name: bt(locale, 'fieldLatency'), value: formatLatencyBadge(snap.latencyMs, isLive), inline: true },
    { name: bt(locale, 'fieldVersion'), value: `\`${snap.version || snap.adapter.toUpperCase()}\``, inline: true },
    { name: bt(locale, 'fieldPlayers'), value: playersValue, inline: true },
    { name: bt(locale, 'fieldUptime'), value: uptimeValue, inline: true }
  );

  if (snap.metrics?.memoryMB != null) {
    const cpuPart = snap.metrics.cpuPercent != null ? ` · ${snap.metrics.cpuPercent}% CPU` : '';
    embed.addFields({
      name: bt(locale, 'fieldResources'),
      value: `${snap.metrics.memoryMB.toLocaleString('en-US')} MB${cpuPart}`,
      inline: true,
    });
  }

  if (snap.players.length > 0) {
    embed.addFields({
      name: bt(locale, 'fieldOnlinePlayers'),
      value: formatPlayerTokens(snap.players, 960, locale),
      inline: false,
    });
  }

  return embed;
}

export function buildPlayersEmbed(
  snaps: ServerSnapshot[],
  theme?: Partial<DiscordEmbedTheme>,
  locale: Locale = 'zh-TW'
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  const totalOnline = snaps.reduce((sum, s) => sum + (s.playerCount || 0), 0);
  const authorName = bt(locale, 'playersAuthor');
  const titleText = bt(locale, 'playersTitle', { count: totalOnline });
  const embed = new EmbedBuilder()
    .setColor(palette.players)
    .setAuthor({ name: authorName })
    .setTitle(titleText)
    .setTimestamp();

  // Discord enforces a 6,000-character total across all embed text fields
  let totalChars = authorName.length + titleText.length;
  const MAX_EMBED_CHARS = 5800;

  for (const s of snaps.slice(0, 10)) {
    const isLive = s.state === 'online' || s.state === 'closing';
    const latencyTag = isLive && s.latencyMs != null ? ` · ${formatLatencyBadge(s.latencyMs, true)}` : '';
    const countLabel = s.maxPlayers != null ? `${s.playerCount}/${s.maxPlayers}` : `${s.playerCount}`;
    const listText =
      s.players.length > 0
        ? formatPlayerTokens(s.players, 960, locale)
        : s.state === 'online'
          ? bt(locale, 'noPlayersOnline')
          : `(${BOT_STATE_LABEL[locale][s.state]})`;

    const fieldName = truncate(`${STATE_EMOJI[s.state]} ${s.name} (${countLabel}${latencyTag})`, 256);
    const fieldValue = truncate(listText, 1024);
    if (totalChars + fieldName.length + fieldValue.length > MAX_EMBED_CHARS) {
      break;
    }
    totalChars += fieldName.length + fieldValue.length;

    embed.addFields({
      name: fieldName,
      value: fieldValue,
    });
  }

  return embed;
}

export function buildStatusRefreshRow(
  profileId?: string,
  locale: Locale = 'zh-TW'
): ActionRowBuilder<ButtonBuilder> {
  const rawCustomId = profileId ? `${REFRESH_BUTTON_PREFIX}:${profileId}` : REFRESH_BUTTON_PREFIX;
  const customId = rawCustomId.length <= 100 ? rawCustomId : REFRESH_BUTTON_PREFIX;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(customId)
      .setLabel(bt(locale, 'refreshButton'))
      .setStyle(ButtonStyle.Primary)
  );
}

export function buildAnnouncementEmbed(
  kind: 'start' | 'closing' | 'stopped' | 'crashed',
  profileName: string,
  snapshot?: ServerSnapshot,
  extra?: { exitCode?: number | null },
  theme?: Partial<DiscordEmbedTheme>,
  locale: Locale = 'zh-TW'
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  if (kind === 'start') {
    const embed = new EmbedBuilder()
      .setColor(palette.online)
      .setAuthor({ name: bt(locale, 'notifyAuthor') })
      .setTitle(bt(locale, 'startTitle', { name: profileName }))
      .setDescription(bt(locale, 'startDesc'))
      .setTimestamp();

    const fields: Array<{ name: string; value: string; inline: boolean }> = [];
    if (snapshot?.version) {
      fields.push({ name: bt(locale, 'fieldVersion'), value: `\`${snapshot.version}\``, inline: true });
    }
    if (snapshot?.latencyMs != null) {
      fields.push({ name: bt(locale, 'fieldLatency'), value: formatLatencyBadge(snapshot.latencyMs, true), inline: true });
    }
    if (snapshot?.maxPlayers != null) {
      fields.push({ name: bt(locale, 'maxPlayersLabel'), value: bt(locale, 'maxPlayersVal', { count: snapshot.maxPlayers }), inline: true });
    }
    if (fields.length > 0) embed.addFields(fields);
    return embed;
  }

  if (kind === 'closing') {
    const action = bt(locale, snapshot?.closing?.isRestart ? 'actionRestart' : 'actionShutdown');
    const untilMs = snapshot?.closing?.until ? new Date(snapshot.closing.until).getTime() : Date.now();
    const unixSec = Math.floor(untilMs / 1000);
    const msg = snapshot?.closing?.message || bt(locale, 'closingDefaultMsg', { action });
    return new EmbedBuilder()
      .setColor(palette.closing)
      .setAuthor({ name: bt(locale, 'notifyAuthor') })
      .setTitle(bt(locale, 'closingTitle', { name: profileName, action }))
      .setDescription(bt(locale, 'closingAnnounceDesc', { unix: unixSec, action, msg }))
      .setTimestamp();
  }

  if (kind === 'stopped') {
    return new EmbedBuilder()
      .setColor(palette.offline)
      .setAuthor({ name: bt(locale, 'notifyAuthor') })
      .setTitle(bt(locale, 'stoppedTitle', { name: profileName }))
      .setDescription(bt(locale, 'stoppedDesc'))
      .setTimestamp();
  }

  return new EmbedBuilder()
    .setColor(palette.crashed)
    .setAuthor({ name: bt(locale, 'crashedAuthor') })
    .setTitle(bt(locale, 'crashedTitle', { name: profileName }))
    .setDescription(bt(locale, 'crashedDesc', { code: extra?.exitCode ?? 'unknown' }))
    .setTimestamp();
}

export function buildStatsEmbed(
  profileName: string,
  stats: PlayerPlaytimeStats[],
  targetPlayer?: string,
  theme?: Partial<DiscordEmbedTheme>,
  locale: Locale = 'zh-TW'
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  const embed = new EmbedBuilder()
    .setColor(palette.players)
    .setAuthor({ name: bt(locale, 'statsAuthor') })
    .setTimestamp();

  const query = targetPlayer?.trim().toLowerCase();
  if (query) {
    const matched = stats.find((s) => s.name.toLowerCase() === query) ||
      stats.find((s) => s.name.toLowerCase().includes(query));
    if (!matched) {
      return embed
        .setTitle(bt(locale, 'statsNotFoundTitle', { name: profileName }))
        .setDescription(bt(locale, 'statsNotFoundDesc', { player: targetPlayer || '' }));
    }
    const lastTs = Math.floor(new Date(matched.lastSeen).getTime() / 1000);
    return embed
      .setTitle(bt(locale, 'statsPlayerTitle', { player: matched.name }))
      .setDescription(
        `${bt(locale, matched.isOnline ? 'statsOnline' : 'statsOffline')} · ${bt(locale, 'statsServer', { name: profileName })}`
      )
      .addFields(
        { name: bt(locale, 'statsTotalTime'), value: `**${formatPlaytime(matched.totalPlaySeconds)}**`, inline: true },
        { name: bt(locale, 'statsSessions'), value: bt(locale, 'statsSessionsVal', { count: matched.sessions }), inline: true },
        { name: bt(locale, 'statsPeakHour'), value: `${String(matched.peakHour).padStart(2, '0')}:00`, inline: true },
        { name: bt(locale, 'statsLastSeen'), value: `<t:${lastTs}:R>`, inline: true }
      );
  }

  embed.setTitle(bt(locale, 'statsRankTitle', { name: profileName }));
  if (stats.length === 0) {
    return embed.setDescription(bt(locale, 'statsEmpty'));
  }

  const medals = ['🥇', '🥈', '🥉'];
  const lines = stats.slice(0, 12).map((s, idx) => {
    const prefix = medals[idx] ?? `\`#${idx + 1}\``;
    const onlineTag = s.isOnline ? '🟢' : '';
    const lastTs = Math.floor(new Date(s.lastSeen).getTime() / 1000);
    return `${prefix} ${onlineTag}\`${s.name}\` · **${formatPlaytime(s.totalPlaySeconds)}** · ${bt(locale, 'statsSessionsVal', { count: s.sessions })} · \`${String(s.peakHour).padStart(2, '0')}:00\` · <t:${lastTs}:R>`;
  });

  return embed.setDescription(lines.join('\n'));
}

export function buildAlertEmbed(
  alert: ServerAlertEvent,
  theme?: Partial<DiscordEmbedTheme>,
  locale: Locale = 'zh-TW'
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  const color =
    alert.severity === 'error'
      ? palette.crashed
      : alert.severity === 'warn'
        ? palette.closing
        : palette.players;
  const icon = alert.severity === 'error' ? '🚨' : alert.severity === 'warn' ? '⚠️' : 'ℹ️';

  return new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: bt(locale, 'alertAuthor') })
    .setTitle(`${icon} ${alert.profileName}`)
    .setDescription(alert.message)
    .setTimestamp(new Date(alert.occurredAt));
}

export interface ModUpdateSummary {
  totalEnabled: number;
  note?: string;
  added?: string[];
  updated?: string[];
  removed?: string[];
  syncEnabled?: boolean;
}

export function buildModUpdateEmbed(
  serverName: string,
  summary: ModUpdateSummary,
  theme?: Partial<DiscordEmbedTheme>,
  locale: Locale = 'zh-TW'
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  const isEn = locale === 'en';
  const lines: string[] = [];
  if (summary.note?.trim()) {
    lines.push(summary.note.trim());
    lines.push('');
  }
  lines.push(
    isEn
      ? `Total active mods: **${summary.totalEnabled}**`
      : `目前啟用模組數：**${summary.totalEnabled}**`
  );
  if (summary.syncEnabled) {
    lines.push(
      isEn
        ? 'Run **GSM ModSync** to download the latest changes automatically.'
        : '請打開 **GSM ModSync** 小視窗一鍵同步最新模組。'
    );
  }
  const embed = new EmbedBuilder()
    .setColor(palette.players)
    .setAuthor({ name: isEn ? 'Mod Update Notice' : '模組更新公告' })
    .setTitle(`📦 ${serverName}`)
    .setDescription(truncate(lines.join('\n'), 3900))
    .setTimestamp();

  const fmtList = (items?: string[]) =>
    items && items.length > 0 ? truncate(items.slice(0, 15).map((x) => `• \`${x}\``).join('\n'), 1000) : '';
  if (fmtList(summary.added)) {
    embed.addFields({ name: isEn ? 'Added' : '新增', value: fmtList(summary.added), inline: false });
  }
  if (fmtList(summary.updated)) {
    embed.addFields({ name: isEn ? 'Updated' : '更新', value: fmtList(summary.updated), inline: false });
  }
  if (fmtList(summary.removed)) {
    embed.addFields({ name: isEn ? 'Removed' : '移除', value: fmtList(summary.removed), inline: false });
  }
  return embed;
}
