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
import type { GlobalRuntimeConfig, ServerLifecycleState, ServerManager, ServerSnapshot } from '@gsm/core';
import { ChannelRenameQueue } from './ChannelRenameQueue.js';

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

const STATE_LABEL: Record<ServerLifecycleState, string> = {
  online: '🟢 運行中',
  starting: '🟠 啟動載入中',
  closing: '🟡 關閉倒數中',
  offline: '🔴 離線',
};

const STATE_COLOR: Record<ServerLifecycleState, number> = {
  online: 0x34d399,
  starting: 0xfb923c,
  closing: 0xfacc15,
  offline: 0xf87171,
};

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
      if (!interaction.isChatInputCommand()) return;
      try {
        await this.handleSlashCommand(interaction);
      } catch (err) {
        console.error('[DiscordBot] 處理 Slash 指令時發生錯誤:', err);
      }
    });

    client.on(Events.MessageCreate, async (message) => {
      if (message.author.bot || !client.user) return;
      if (!message.mentions.has(client.user.id)) return;
      try {
        const embeds = this.buildStatusEmbeds();
        await message.reply({ embeds });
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
            new EmbedBuilder()
              .setColor(STATE_COLOR.online)
              .setTitle(`🟢 ${profile.name} 已開服`)
              .setDescription('伺服器已就緒，歡迎連線遊玩！')
              .setTimestamp()
          );
        } else if (evt.currentState === 'closing' && profile.discord.notifyOnShutdown) {
          const action = evt.snapshot.closing?.isRestart ? '重啟' : '關閉';
          void this.sendAnnouncement(
            profile.discord.announceChannelId,
            new EmbedBuilder()
              .setColor(STATE_COLOR.closing)
              .setTitle(`🟡 ${profile.name} 即將${action}`)
              .setDescription(evt.snapshot.closing?.message || `伺服器正在倒數${action}，請盡快下線保存進度。`)
              .setTimestamp()
          );
        } else if (
          evt.currentState === 'offline' &&
          evt.previousState === 'closing' &&
          profile.discord.notifyOnShutdown
        ) {
          void this.sendAnnouncement(
            profile.discord.announceChannelId,
            new EmbedBuilder()
              .setColor(STATE_COLOR.offline)
              .setTitle(`🔴 ${profile.name} 已安全關閉`)
              .setTimestamp()
          );
        }
      }
    });

    const unsubCrash = this.manager.events.on('server:crashed', (evt) => {
      const profile = this.manager.getProfile(evt.profileId);
      if (!profile?.discord?.announceChannelId || !profile.discord.notifyOnCrash) return;
      void this.sendAnnouncement(
        profile.discord.announceChannelId,
        new EmbedBuilder()
          .setColor(STATE_COLOR.offline)
          .setTitle(`⚠️ ${profile.name} 異常終止`)
          .setDescription(`進程非預期結束 (exit code: \`${evt.exitCode ?? 'unknown'}\`)，請管理員檢查崩潰紀錄。`)
          .setTimestamp()
      );
    });

    this.unsubscribers = [unsubState, unsubCrash];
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
      await interaction.reply({ embeds });
      return;
    }

    if (interaction.commandName === 'players') {
      const snaps = this.filterPublicSnapshots(serverArg);
      if (snaps.length === 0) {
        await interaction.reply({ content: '找不到公開的伺服器資料。', ephemeral: true });
        return;
      }
      const embed = new EmbedBuilder().setTitle('線上玩家名單').setColor(0x60a5fa).setTimestamp();
      for (const s of snaps) {
        const list =
          s.players.length > 0
            ? s.players.map((p) => (p.level != null ? `${p.name} (Lv.${p.level})` : p.name)).join('、')
            : s.state === 'online'
              ? '目前無人上線'
              : `（${STATE_LABEL[s.state]}）`;
        embed.addFields({
          name: `${s.name} (${s.playerCount}${s.maxPlayers ? `/${s.maxPlayers}` : ''})`,
          value: list,
        });
      }
      await interaction.reply({ embeds: [embed] });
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
          .setColor(0x94a3b8)
          .setTitle('伺服器狀態')
          .setDescription('目前沒有設定任何公開伺服器。')
          .setTimestamp(),
      ];
    }

    return snaps.slice(0, 10).map((s) => {
      const embed = new EmbedBuilder()
        .setColor(STATE_COLOR[s.state])
        .setTitle(`${s.name}`)
        .addFields(
          { name: '狀態', value: STATE_LABEL[s.state], inline: true },
          {
            name: '線上人數',
            value: `${s.playerCount}${s.maxPlayers != null ? ` / ${s.maxPlayers}` : ''}`,
            inline: true,
          }
        )
        .setTimestamp(new Date(s.checkedAt));

      if (s.version) {
        embed.addFields({ name: '版本', value: s.version, inline: true });
      }
      if (s.state === 'closing' && s.closing) {
        const secs = Math.max(0, Math.ceil((new Date(s.closing.until).getTime() - Date.now()) / 1000));
        embed.setDescription(`預計 ${secs} 秒後${s.closing.isRestart ? '重啟' : '關閉'}：${s.closing.message}`);
      }
      return embed;
    });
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
