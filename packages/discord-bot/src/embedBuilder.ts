import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import type { ServerLifecycleState, ServerSnapshot } from '@gsm/core';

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

export function buildStatusEmbed(snap: ServerSnapshot): EmbedBuilder {
  const isLive = snap.state === 'online' || snap.state === 'closing';
  const embed = new EmbedBuilder()
    .setColor(STATE_COLOR[snap.state])
    .setAuthor({ name: `Game Server Manager • ${snap.adapter.toUpperCase()}` })
    .setTitle(`${STATE_EMOJI[snap.state]} ${snap.name}`)
    .setFooter({ text: `ID: ${snap.profileId} • 即時探測` })
    .setTimestamp(new Date(snap.checkedAt));

  if (snap.state === 'closing' && snap.closing) {
    const unixSec = Math.floor(new Date(snap.closing.until).getTime() / 1000);
    const action = snap.closing.isRestart ? '重啟' : '關閉';
    const notice = snap.closing.message ? `\n> 📢 ${snap.closing.message}` : '';
    embed.setDescription(`⚠️ **預計 <t:${unixSec}:R> 安全${action}**${notice}`);
  } else if (snap.motd) {
    embed.setDescription(`> ✨ ${snap.motd}`);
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
    const shown = snap.players
      .slice(0, 20)
      .map((p) => (p.level != null ? `\`${p.name}\` (Lv.${p.level})` : `\`${p.name}\``));
    const extra = snap.players.length > 20 ? ` …等共 ${snap.players.length} 位` : '';
    embed.addFields({
      name: '🎮 在線玩家',
      value: `${shown.join('  ')}${extra}`,
      inline: false,
    });
  }

  return embed;
}

export function buildPlayersEmbed(snaps: ServerSnapshot[]): EmbedBuilder {
  const totalOnline = snaps.reduce((sum, s) => sum + (s.playerCount || 0), 0);
  const embed = new EmbedBuilder()
    .setColor(EMBED_ACCENT_COLOR.players)
    .setAuthor({ name: 'Game Server Manager • 玩家列表' })
    .setTitle(`👥 目前共有 ${totalOnline} 位玩家在線`)
    .setTimestamp();

  for (const s of snaps.slice(0, 10)) {
    const isLive = s.state === 'online' || s.state === 'closing';
    const latencyTag = isLive && s.latencyMs != null ? ` · ${formatLatencyBadge(s.latencyMs, true)}` : '';
    const countLabel = s.maxPlayers != null ? `${s.playerCount}/${s.maxPlayers}` : `${s.playerCount}`;
    const listText =
      s.players.length > 0
        ? s.players
            .slice(0, 25)
            .map((p) => (p.level != null ? `\`${p.name}\` (Lv.${p.level})` : `\`${p.name}\``))
            .join('  ')
        : s.state === 'online'
          ? '目前無人上線'
          : `（${STATE_LABEL[s.state]}）`;

    embed.addFields({
      name: `${STATE_EMOJI[s.state]} ${s.name} (${countLabel}${latencyTag})`,
      value: listText,
    });
  }

  return embed;
}

export function buildStatusRefreshRow(profileId?: string): ActionRowBuilder<ButtonBuilder> {
  const customId = profileId ? `${REFRESH_BUTTON_PREFIX}:${profileId}` : REFRESH_BUTTON_PREFIX;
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
  extra?: { exitCode?: number | null }
): EmbedBuilder {
  if (kind === 'start') {
    const embed = new EmbedBuilder()
      .setColor(STATE_COLOR.online)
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
      .setColor(STATE_COLOR.closing)
      .setAuthor({ name: '伺服器狀態通知' })
      .setTitle(`🟡 ${profileName} 即將${action}`)
      .setDescription(`預計 <t:${unixSec}:R> 執行${action}\n> 📢 ${msg}`)
      .setTimestamp();
  }

  if (kind === 'stopped') {
    return new EmbedBuilder()
      .setColor(STATE_COLOR.offline)
      .setAuthor({ name: '伺服器狀態通知' })
      .setTitle(`🔴 ${profileName} 已安全關閉`)
      .setDescription('世界存檔已完成並安全停止服務。')
      .setTimestamp();
  }

  return new EmbedBuilder()
    .setColor(EMBED_ACCENT_COLOR.crashed)
    .setAuthor({ name: '伺服器異常告警' })
    .setTitle(`⚠️ ${profileName} 異常終止`)
    .setDescription(
      `進程非預期結束 (exit code: \`${extra?.exitCode ?? 'unknown'}\`)，請管理員檢查 \`crash-logs/\` 崩潰紀錄。`
    )
    .setTimestamp();
}
