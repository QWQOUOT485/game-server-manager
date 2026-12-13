import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import {
  formatPlaytime,
  type DiscordEmbedTheme,
  type PlayerPlaytimeStats,
  type ServerAlertEvent,
  type ServerLifecycleState,
  type ServerSnapshot,
} from '@gsm/core';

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

function formatPlayerTokens(players: Array<{ name: string; level?: number }>, maxChars = 980): string {
  const parts: string[] = [];
  let len = 0;
  for (let i = 0; i < players.length; i += 1) {
    const p = players[i]!;
    const token = p.level != null ? `\`${p.name}\` (Lv.${p.level})` : `\`${p.name}\``;
    const nextLen = len + (parts.length > 0 ? 2 : 0) + token.length;
    if (nextLen > maxChars) {
      parts.push(`…等共 ${players.length} 位`);
      break;
    }
    parts.push(token);
    len = nextLen;
  }
  return parts.join('  ');
}

export function buildStatusEmbed(
  snap: ServerSnapshot,
  theme?: Partial<DiscordEmbedTheme>
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  const isLive = snap.state === 'online' || snap.state === 'closing';
  const embed = new EmbedBuilder()
    .setColor(palette[snap.state])
    .setAuthor({ name: truncate(`Game Server Manager • ${snap.adapter.toUpperCase()}`, 256) })
    .setTitle(truncate(`${STATE_EMOJI[snap.state]} ${snap.name}`, 256))
    .setFooter({ text: truncate(`ID: ${snap.profileId} • 即時探測`, 2048) });

  const checkedDate = safeTimestampDate(snap.checkedAt);
  if (checkedDate) embed.setTimestamp(checkedDate);

  if (snap.state === 'closing' && snap.closing) {
    const untilDate = safeTimestampDate(snap.closing.until);
    const action = snap.closing.isRestart ? '重啟' : '關閉';
    const notice = snap.closing.message ? `\n> 📢 ${truncate(snap.closing.message, 400)}` : '';
    const whenText = untilDate
      ? `<t:${Math.floor(untilDate.getTime() / 1000)}:R>`
      : '即將';
    embed.setDescription(truncate(`⚠️ **預計 ${whenText} 安全${action}**${notice}`, 4096));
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
        ? '外部運行中'
        : '—';

  embed.addFields(
    { name: '📡 狀態', value: STATE_LABEL[snap.state], inline: true },
    { name: '📶 延遲', value: formatLatencyBadge(snap.latencyMs, isLive), inline: true },
    { name: '🏷️ 版本', value: `\`${snap.version || snap.adapter.toUpperCase()}\``, inline: true },
    { name: '👥 線上人數', value: playersValue, inline: true },
    { name: '⏱️ 運行時間', value: uptimeValue, inline: true }
  );

  if (snap.metrics?.memoryMB != null) {
    const cpuPart = snap.metrics.cpuPercent != null ? ` · ${snap.metrics.cpuPercent}% CPU` : '';
    embed.addFields({
      name: '💾 資源使用',
      value: `${snap.metrics.memoryMB.toLocaleString('en-US')} MB${cpuPart}`,
      inline: true,
    });
  }

  if (snap.players.length > 0) {
    embed.addFields({
      name: '🎮 在線玩家',
      value: formatPlayerTokens(snap.players.slice(0, 40), 960),
      inline: false,
    });
  }

  return embed;
}

export function buildPlayersEmbed(
  snaps: ServerSnapshot[],
  theme?: Partial<DiscordEmbedTheme>
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  const totalOnline = snaps.reduce((sum, s) => sum + (s.playerCount || 0), 0);
  const embed = new EmbedBuilder()
    .setColor(palette.players)
    .setAuthor({ name: 'Game Server Manager • 玩家列表' })
    .setTitle(`👥 目前共有 ${totalOnline} 位玩家在線`)
    .setTimestamp();

  for (const s of snaps.slice(0, 10)) {
    const isLive = s.state === 'online' || s.state === 'closing';
    const latencyTag = isLive && s.latencyMs != null ? ` · ${formatLatencyBadge(s.latencyMs, true)}` : '';
    const countLabel = s.maxPlayers != null ? `${s.playerCount}/${s.maxPlayers}` : `${s.playerCount}`;
    const listText =
      s.players.length > 0
        ? formatPlayerTokens(s.players.slice(0, 40), 960)
        : s.state === 'online'
          ? '目前無人上線'
          : `（${STATE_LABEL[s.state]}）`;

    embed.addFields({
      name: truncate(`${STATE_EMOJI[s.state]} ${s.name} (${countLabel}${latencyTag})`, 256),
      value: truncate(listText, 1024),
    });
  }

  return embed;
}

export function buildStatusRefreshRow(profileId?: string): ActionRowBuilder<ButtonBuilder> {
  const rawCustomId = profileId ? `${REFRESH_BUTTON_PREFIX}:${profileId}` : REFRESH_BUTTON_PREFIX;
  const customId = rawCustomId.length <= 100 ? rawCustomId : REFRESH_BUTTON_PREFIX;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(customId)
      .setLabel('🔄 重新整理狀態')
      .setStyle(ButtonStyle.Primary)
  );
}

export function buildAnnouncementEmbed(
  kind: 'start' | 'closing' | 'stopped' | 'crashed',
  profileName: string,
  snapshot?: ServerSnapshot,
  extra?: { exitCode?: number | null },
  theme?: Partial<DiscordEmbedTheme>
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  if (kind === 'start') {
    const embed = new EmbedBuilder()
      .setColor(palette.online)
      .setAuthor({ name: '伺服器狀態通知' })
      .setTitle(`🟢 ${profileName} 已開服`)
      .setDescription('伺服器已就緒，歡迎連線遊玩！')
      .setTimestamp();

    const fields: Array<{ name: string; value: string; inline: boolean }> = [];
    if (snapshot?.version) {
      fields.push({ name: '🏷️ 版本', value: `\`${snapshot.version}\``, inline: true });
    }
    if (snapshot?.latencyMs != null) {
      fields.push({ name: '📶 延遲', value: formatLatencyBadge(snapshot.latencyMs, true), inline: true });
    }
    if (snapshot?.maxPlayers != null) {
      fields.push({ name: '👥 上限人數', value: `${snapshot.maxPlayers} 人`, inline: true });
    }
    if (fields.length > 0) embed.addFields(fields);
    return embed;
  }

  if (kind === 'closing') {
    const action = snapshot?.closing?.isRestart ? '重啟' : '關閉';
    const untilMs = snapshot?.closing?.until ? new Date(snapshot.closing.until).getTime() : Date.now();
    const unixSec = Math.floor(untilMs / 1000);
    const msg = snapshot?.closing?.message || `伺服器正在倒數${action}，請盡快下線保存進度。`;
    return new EmbedBuilder()
      .setColor(palette.closing)
      .setAuthor({ name: '伺服器狀態通知' })
      .setTitle(`🟡 ${profileName} 即將${action}`)
      .setDescription(`預計 <t:${unixSec}:R> 執行${action}\n> 📢 ${msg}`)
      .setTimestamp();
  }

  if (kind === 'stopped') {
    return new EmbedBuilder()
      .setColor(palette.offline)
      .setAuthor({ name: '伺服器狀態通知' })
      .setTitle(`🔴 ${profileName} 已安全關閉`)
      .setDescription('世界存檔已完成並安全停止服務。')
      .setTimestamp();
  }

  return new EmbedBuilder()
    .setColor(palette.crashed)
    .setAuthor({ name: '伺服器異常告警' })
    .setTitle(`⚠️ ${profileName} 異常終止`)
    .setDescription(
      `進程非預期結束 (exit code: \`${extra?.exitCode ?? 'unknown'}\`)，請管理員檢查 \`crash-logs/\` 崩潰紀錄。`
    )
    .setTimestamp();
}

export function buildStatsEmbed(
  profileName: string,
  stats: PlayerPlaytimeStats[],
  targetPlayer?: string,
  theme?: Partial<DiscordEmbedTheme>
): EmbedBuilder {
  const palette = resolveEmbedPalette(theme);
  const embed = new EmbedBuilder()
    .setColor(palette.players)
    .setAuthor({ name: 'Game Server Manager • 玩家遊玩統計' })
    .setTimestamp();

  const query = targetPlayer?.trim().toLowerCase();
  if (query) {
    const matched = stats.find((s) => s.name.toLowerCase() === query) ||
      stats.find((s) => s.name.toLowerCase().includes(query));
    if (!matched) {
      return embed
        .setTitle(`📊 ${profileName} - 找不到玩家紀錄`)
        .setDescription(`目前尚未累積到 \`${targetPlayer}\` 的上線紀錄。`);
    }
    const lastTs = Math.floor(new Date(matched.lastSeen).getTime() / 1000);
    return embed
      .setTitle(`📊 ${matched.name} 的遊玩統計`)
      .setDescription(`${matched.isOnline ? '🟢 目前在線中' : '⚪ 目前離線'} · 所屬伺服器：**${profileName}**`)
      .addFields(
        { name: '⏱️ 累計遊玩時長', value: `**${formatPlaytime(matched.totalPlaySeconds)}**`, inline: true },
        { name: '🔁 登入次數', value: `${matched.sessions} 次`, inline: true },
        { name: '🌟 最常出沒時段', value: `${String(matched.peakHour).padStart(2, '0')}:00`, inline: true },
        { name: '🕒 最後上線', value: `<t:${lastTs}:R>`, inline: true }
      );
  }

  embed.setTitle(`📊 ${profileName} 玩家排行統計`);
  if (stats.length === 0) {
    return embed.setDescription('目前尚未累積任何玩家在線紀錄，待玩家登入後會自動統計！');
  }

  const medals = ['🥇', '🥈', '🥉'];
  const lines = stats.slice(0, 12).map((s, idx) => {
    const prefix = medals[idx] ?? `\`#${idx + 1}\``;
    const onlineTag = s.isOnline ? '🟢' : '';
    const lastTs = Math.floor(new Date(s.lastSeen).getTime() / 1000);
    return `${prefix} ${onlineTag}\`${s.name}\` · **${formatPlaytime(s.totalPlaySeconds)}** · ${s.sessions} 次 · 活躍 \`${String(s.peakHour).padStart(2, '0')}:00\` · <t:${lastTs}:R>`;
  });

  return embed.setDescription(lines.join('\n'));
}

export function buildAlertEmbed(
  alert: ServerAlertEvent,
  theme?: Partial<DiscordEmbedTheme>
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
    .setAuthor({ name: '智慧顧服告警 (Smart Ops)' })
    .setTitle(`${icon} ${alert.profileName}`)
    .setDescription(alert.message)
    .setTimestamp(new Date(alert.occurredAt));
}
