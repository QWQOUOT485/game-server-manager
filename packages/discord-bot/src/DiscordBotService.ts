import {
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
} from 'discord.js';
import type { GlobalRuntimeConfig, ServerManager, ServerSnapshot } from '@gsm/core';
import { ChannelRenameQueue } from './ChannelRenameQueue.js';
import {
  buildAlertEmbed,
  buildAnnouncementEmbed,
  buildPlayersEmbed,
  buildStatsEmbed,
  buildStatusEmbed,
  buildStatusRefreshRow,
  REFRESH_BUTTON_PREFIX,
  resolveEmbedPalette,
} from './embedBuilder.js';

export interface DiscordBotRuntimeInfo {
  running: boolean;
  tag?: string;
  error?: string;
}

export interface DiscordSyncResult {
  ok: boolean;
  channelName?: string;
  error?: string;
}

export interface DiscordBotOptions {
  onStatusChange?: (status: DiscordBotRuntimeInfo) => void;
}

export class DiscordBotService {
  private client: Client | null = null;
  private renameQueue: ChannelRenameQueue | null = null;
  private unsubscribers: Array<() => void> = [];
  private botTag?: string;
  private lastError?: string;

  constructor(
    private readonly manager: ServerManager,
    private readonly config: GlobalRuntimeConfig,
    private readonly options: DiscordBotOptions = {}
  ) {}

  getStatus(): DiscordBotRuntimeInfo {
    return {
      running: this.client !== null && this.client.isReady(),
      tag: this.botTag,
      error: this.lastError,
    };
  }

  async start(): Promise<DiscordBotRuntimeInfo> {
    if (this.client) return this.getStatus();
    if (!this.config.discordToken) {
      this.lastError = '尚未設定 DISCORD_TOKEN';
      return this.getStatus();
    }

    this.lastError = undefined;
    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    });
    this.client = client;

    this.renameQueue = new ChannelRenameQueue(async (channelId, newName) => {
      const ch = await client.channels.fetch(channelId);
      if (ch && 'setName' in ch && typeof ch.setName === 'function') {
        const currentName = 'name' in ch ? String(ch.name) : '';
        if (currentName !== newName) {
          await ch.setName(newName);
          console.log(`[DiscordBot] 頻道 ${channelId} 名稱已同步為 ${newName}`);
        }
      }
    });

    client.once(Events.ClientReady, async (readyClient) => {
      this.botTag = readyClient.user.tag;
      this.lastError = undefined;
      console.log(`[DiscordBot] 已上線: ${this.botTag}`);
      this.options.onStatusChange?.(this.getStatus());
      await this.registerSlashCommands(readyClient.user.id);
      this.syncAllChannelNames();
    });

    client.on(Events.InteractionCreate, async (interaction) => {
      try {
        if (interaction.isButton() && interaction.customId.startsWith(REFRESH_BUTTON_PREFIX)) {
          const profileId = interaction.customId.includes(':')
            ? interaction.customId.split(':')[1]
            : undefined;
          const embeds = this.buildStatusEmbeds(profileId);
          await interaction.update({
            embeds,
            components: [buildStatusRefreshRow(profileId)],
          });
          return;
        }
        if (interaction.isChatInputCommand()) {
          await this.handleSlashCommand(interaction);
        }
      } catch (err) {
        console.error('[DiscordBot] 處理互動事件時發生錯誤:', err);
      }
    });

    client.on(Events.MessageCreate, async (message) => {
      if (message.author.bot || !client.user) return;
      if (!message.mentions.has(client.user.id)) return;
      try {
        const embeds = this.buildStatusEmbeds();
        await message.reply({
          embeds,
          components: [buildStatusRefreshRow()],
        });
      } catch (err) {
        console.error('[DiscordBot] 回覆 @mention 訊息時發生錯誤:', err);
      }
    });

    this.subscribeCoreEvents();

    try {
      await client.login(this.config.discordToken);
    } catch (err) {
      this.lastError = formatDiscordError(err);
      console.error(`[DiscordBot] 登入失敗: ${this.lastError}`);
      await this.stop();
      this.options.onStatusChange?.(this.getStatus());
    }

    return this.getStatus();
  }

  async stop(): Promise<void> {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];

    if (this.renameQueue) {
      this.renameQueue.dispose();
      this.renameQueue = null;
    }

    if (this.client) {
      const c = this.client;
      this.client = null;
      this.botTag = undefined;
      await c.destroy();
    }
    this.options.onStatusChange?.(this.getStatus());
  }

  private subscribeCoreEvents(): void {
    const unsubState = this.manager.events.on('server:stateChanged', (evt) => {
      const profile = this.manager.getProfile(evt.profileId);
      if (!profile?.discord) return;

      if (profile.discord.statusChannelId && this.renameQueue) {
        const targetName = profile.discord.channelNames[evt.currentState];
        if (targetName) {
          this.renameQueue.enqueue(profile.discord.statusChannelId, targetName);
        }
      }

      if (profile.discord.announceChannelId) {
        if (evt.currentState === 'online' && evt.previousState !== 'online' && profile.discord.notifyOnStart) {
          void this.sendAnnouncement(
            profile.discord.announceChannelId,
            buildAnnouncementEmbed('start', profile.name, evt.snapshot, undefined, this.config.discordEmbedTheme)
          );
        } else if (evt.currentState === 'closing' && profile.discord.notifyOnShutdown) {
          void this.sendAnnouncement(
            profile.discord.announceChannelId,
            buildAnnouncementEmbed('closing', profile.name, evt.snapshot, undefined, this.config.discordEmbedTheme)
          );
        } else if (
          evt.currentState === 'offline' &&
          evt.previousState === 'closing' &&
          profile.discord.notifyOnShutdown
        ) {
          void this.sendAnnouncement(
            profile.discord.announceChannelId,
            buildAnnouncementEmbed('stopped', profile.name, evt.snapshot, undefined, this.config.discordEmbedTheme)
          );
        }
      }
    });

    const unsubCrash = this.manager.events.on('server:crashed', (evt) => {
      const profile = this.manager.getProfile(evt.profileId);
      if (!profile?.discord?.announceChannelId || !profile.discord.notifyOnCrash) return;
      void this.sendAnnouncement(
        profile.discord.announceChannelId,
        buildAnnouncementEmbed('crashed', profile.name, undefined, { exitCode: evt.exitCode }, this.config.discordEmbedTheme)
      );
    });

    const unsubAlert = this.manager.events.on('server:alert', (alert) => {
      const profile = this.manager.getProfile(alert.profileId);
      if (!profile?.discord?.announceChannelId) return;
      void this.sendAnnouncement(
        profile.discord.announceChannelId,
        buildAlertEmbed(alert, this.config.discordEmbedTheme)
      );
    });

    this.unsubscribers = [unsubState, unsubCrash, unsubAlert];
  }

  syncAllChannelNames(): void {
    if (!this.renameQueue) return;
    for (const snap of this.manager.getSnapshots(false)) {
      const profile = this.manager.getProfile(snap.profileId);
      if (profile?.discord?.statusChannelId) {
        const target = profile.discord.channelNames[snap.state];
        if (target) {
          this.renameQueue.enqueue(profile.discord.statusChannelId, target);
        }
      }
    }
  }

  async syncProfileChannel(profileId: string, immediate = false): Promise<DiscordSyncResult> {
    const profile = this.manager.getProfile(profileId);
    const snap = this.manager.getSnapshot(profileId);
    if (!profile || !snap) {
      return { ok: false, error: `找不到伺服器設定檔 (${profileId})` };
    }
    const channelId = profile.discord?.statusChannelId?.trim();
    if (!channelId) {
      return { ok: false, error: '尚未填寫狀態同步頻道 ID (statusChannelId)' };
    }
    const targetName = profile.discord?.channelNames?.[snap.state];
    if (!targetName) {
      return { ok: false, error: `狀態 ${snap.state} 尚未設定對應的頻道名稱` };
    }
    if (!this.client?.isReady()) {
      return {
        ok: false,
        error: this.lastError || 'Discord 機器人尚未連線就緒（請先在全域整合設定啟用並填入有效 Token）',
      };
    }

    if (!immediate) {
      this.renameQueue?.enqueue(channelId, targetName);
      return { ok: true, channelName: targetName };
    }

    try {
      const ch = await this.client.channels.fetch(channelId);
      if (!ch || !('setName' in ch) || typeof ch.setName !== 'function') {
        return { ok: false, error: '目標頻道不支援更改名稱（請確認為文字或語音頻道 ID）' };
      }
      const currentName = 'name' in ch ? String(ch.name) : '';
      if (currentName !== targetName) {
        await ch.setName(targetName);
        this.renameQueue?.recordManualRename(channelId, targetName);
        console.log(`[DiscordBot] 頻道 ${channelId} 名稱已立即同步為 ${targetName}`);
      }
      return { ok: true, channelName: targetName };
    } catch (err) {
      const friendly = formatDiscordError(err);
      console.error(`[DiscordBot] 立即同步頻道 ${channelId} 失敗:`, err);
      return { ok: false, error: friendly };
    }
  }

  private async sendAnnouncement(channelId: string, embed: EmbedBuilder): Promise<void> {
    if (!this.client?.isReady()) return;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (channel && 'send' in channel && typeof channel.send === 'function') {
        await channel.send({ embeds: [embed] });
      }
    } catch (err) {
      console.error(`[DiscordBot] 發送公告失敗 (${channelId}):`, err);
    }
  }

  private async registerSlashCommands(applicationId: string): Promise<void> {
    const commands = [
      new SlashCommandBuilder()
        .setName('status')
        .setDescription('查詢伺服器目前開關狀態與線上人數')
        .addStringOption((opt) => opt.setName('server').setDescription('指定伺服器 ID（可留空）').setRequired(false)),
      new SlashCommandBuilder()
        .setName('players')
        .setDescription('查詢目前線上玩家名單')
        .addStringOption((opt) => opt.setName('server').setDescription('指定伺服器 ID（可留空）').setRequired(false)),
      new SlashCommandBuilder()
        .setName('stats')
        .setDescription('查詢伺服器玩家累計遊玩時間與活躍統計')
        .addStringOption((opt) => opt.setName('server').setDescription('指定伺服器 ID（可留空）').setRequired(false))
        .addStringOption((opt) => opt.setName('player').setDescription('指定玩家名稱（可留空查看排行榜）').setRequired(false)),
      new SlashCommandBuilder()
        .setName('start')
        .setDescription('啟動伺服器（支援管理員或已開啟 Discord 喚醒開服的伺服器）')
        .addStringOption((opt) => opt.setName('server').setDescription('目標伺服器 ID（可留空）').setRequired(false)),
      new SlashCommandBuilder()
        .setName('save')
        .setDescription('[管理員] 立即執行遊戲世界存檔')
        .addStringOption((opt) => opt.setName('server').setDescription('目標伺服器 ID').setRequired(true)),
      new SlashCommandBuilder()
        .setName('shutdown')
        .setDescription('[管理員] 安全倒數關閉伺服器')
        .addStringOption((opt) => opt.setName('server').setDescription('目標伺服器 ID').setRequired(true))
        .addIntegerOption((opt) =>
          opt.setName('seconds').setDescription('倒數秒數（預設 30）').setMinValue(5).setMaxValue(300)
        ),
    ].map((c) => c.toJSON());

    try {
      const rest = new REST({ version: '10' }).setToken(this.config.discordToken);
      await rest.put(Routes.applicationCommands(applicationId), { body: commands });
    } catch (err) {
      console.error('[DiscordBot] 註冊 Slash 指令失敗:', err);
    }
  }

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const serverArg = interaction.options.getString('server')?.trim();

    if (interaction.commandName === 'status') {
      const embeds = this.buildStatusEmbeds(serverArg);
      await interaction.reply({
        embeds,
        components: [buildStatusRefreshRow(serverArg)],
      });
      return;
    }

    if (interaction.commandName === 'players') {
      const snaps = this.filterPublicSnapshots(serverArg);
      if (snaps.length === 0) {
        await interaction.reply({ content: '找不到公開的伺服器資料。', ephemeral: true });
        return;
      }
      await interaction.reply({ embeds: [buildPlayersEmbed(snaps, this.config.discordEmbedTheme)] });
      return;
    }

    if (interaction.commandName === 'stats') {
      const snaps = this.filterPublicSnapshots(serverArg);
      if (snaps.length === 0) {
        await interaction.reply({ content: '找不到公開的伺服器資料。', ephemeral: true });
        return;
      }
      const targetSnap = snaps[0]!;
      const playerArg = interaction.options.getString('player')?.trim();
      const stats = this.manager.telemetry.getPlayerStats(targetSnap.profileId, 20);
      await interaction.reply({
        embeds: [buildStatsEmbed(targetSnap.name, stats, playerArg, this.config.discordEmbedTheme)],
      });
      return;
    }

    if (interaction.commandName === 'start') {
      const snaps = this.filterPublicSnapshots(serverArg);
      const targetProfile = snaps[0]
        ? this.manager.getProfile(snaps[0].profileId)
        : serverArg
          ? this.manager.getProfile(serverArg)
          : undefined;
      if (!targetProfile) {
        await interaction.reply({ content: '找不到目標伺服器設定檔。', ephemeral: true });
        return;
      }

      const isAdmin = this.isAuthorizedAdmin(interaction);
      const allowWake = targetProfile.smartOps?.allowDiscordWakeStart === true;
      if (!isAdmin && !allowWake) {
        await interaction.reply({
          content: '權限不足：此伺服器未開啟「允許 Discord 喚醒開服」，請聯繫管理員啟動。',
          ephemeral: true,
        });
        return;
      }

      const snap = this.manager.getSnapshot(targetProfile.id);
      if (snap && snap.state !== 'offline') {
        await interaction.reply({
          content: `伺服器「${targetProfile.name}」目前狀態為 **${snap.state}**，無需重複啟動。`,
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply();
      try {
        await this.manager.startServer(targetProfile.id);
        await interaction.editReply(`🚀 已啟動伺服器 **${targetProfile.name}**（\`${targetProfile.id}\`），請稍候伺服器載入完成！`);
      } catch (err) {
        await interaction.editReply(`啟動失敗：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    if (interaction.commandName === 'save' || interaction.commandName === 'shutdown') {
      if (!this.isAuthorizedAdmin(interaction)) {
        await interaction.reply({ content: '權限不足：只有指定管理員可使用此指令。', ephemeral: true });
        return;
      }
      if (!serverArg) {
        await interaction.reply({ content: '請指定伺服器 ID。', ephemeral: true });
        return;
      }

      await interaction.deferReply({ ephemeral: true });
      try {
        if (interaction.commandName === 'save') {
          await this.manager.saveWorld(serverArg);
          await interaction.editReply(`已送出 \`${serverArg}\` 存檔指令。`);
        } else {
          const seconds = interaction.options.getInteger('seconds') ?? 30;
          void this.manager.stopServer(serverArg, { countdownSec: seconds });
          await interaction.editReply(`已啟動 \`${serverArg}\` 安全關服倒數（${seconds} 秒）。`);
        }
      } catch (err) {
        await interaction.editReply(`操作失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private isAuthorizedAdmin(interaction: ChatInputCommandInteraction): boolean {
    if (this.config.discordAdminUserIds.includes(interaction.user.id)) {
      return true;
    }
    const member = interaction.member as GuildMember | null;
    if (member?.roles && 'cache' in member.roles) {
      return this.config.discordAdminRoleIds.some((roleId) => member.roles.cache.has(roleId));
    }
    return false;
  }

  private filterPublicSnapshots(profileId?: string): ServerSnapshot[] {
    const all = this.manager.getSnapshots(true);
    if (!profileId) return all;
    return all.filter((s) => s.profileId === profileId || s.name.includes(profileId));
  }

  private buildStatusEmbeds(profileId?: string): EmbedBuilder[] {
    const snaps = this.filterPublicSnapshots(profileId);
    if (snaps.length === 0) {
      return [
        new EmbedBuilder()
          .setColor(resolveEmbedPalette(this.config.discordEmbedTheme).empty)
          .setTitle('伺服器狀態')
          .setDescription('目前沒有設定任何公開伺服器。')
          .setTimestamp(),
      ];
    }

    return snaps.slice(0, 10).map((s) => buildStatusEmbed(s, this.config.discordEmbedTheme));
  }
}

function formatDiscordError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/Missing Permissions/i.test(msg)) {
    return '權限不足：請確認 Discord 機器人擁有該頻道的「管理頻道 (Manage Channels)」權限';
  }
  if (/Unknown Channel/i.test(msg)) {
    return '找不到頻道：請確認頻道 ID 是否正確，且機器人已加入該 Discord 伺服器';
  }
  if (/Missing Access/i.test(msg)) {
    return '無法存取該頻道：請確認機器人有權檢視與管理該頻道';
  }
  if (/Invalid Form Body|400 Bad Request/i.test(msg)) {
    return `頻道名稱格式不合 Discord 規範: ${msg}`;
  }
  return msg;
}
