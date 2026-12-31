use crate::embeds::{
    build_alert_embed, build_announcement_embed, build_players_embed, build_stats_embed,
    build_status_embed, build_status_refresh_row, estimate_status_embed_len, resolve_embed_palette,
    AnnouncementKind, REFRESH_BUTTON_PREFIX,
};
use crate::i18n::{bt, format_discord_error};
use crate::rename_queue::{ChannelRenameQueue, ChannelRenameQueueOptions};
use async_trait::async_trait;
use gsm_core::{
    GlobalRuntimeConfig, GsmEvent, Locale, PlayerPlaytimeStats, ServerAlertEvent,
    ServerLifecycleState, ServerManager, ServerProfile, ServerSnapshot, StopOptions,
};
use serde::{Deserialize, Serialize};
use serenity::all::{
    ChannelId, Command, CommandInteraction, CommandOptionType, ComponentInteraction, Context,
    CreateCommand, CreateCommandOption, CreateEmbed, CreateInteractionResponse,
    CreateInteractionResponseFollowup, CreateInteractionResponseMessage, CreateMessage, EditChannel,
    EventHandler, GatewayIntents, Http, Interaction, Message, Ready, Timestamp,
};
use serenity::Client;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DiscordBotRuntimeInfo {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscordSyncResult {
    pub ok: bool,
    #[serde(rename = "channelName", skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[async_trait]
pub trait RemoteDiscordServerProvider: Send + Sync {
    fn get_profiles(&self) -> Vec<ServerProfile>;
    fn get_profile(&self, id: &str) -> Option<ServerProfile>;
    fn get_snapshots(&self, public_only: bool) -> Vec<ServerSnapshot>;
    fn get_snapshot(&self, id: &str) -> Option<ServerSnapshot>;
    async fn get_player_stats(&self, id: &str, limit: usize) -> Vec<PlayerPlaytimeStats>;
    async fn start_server(&self, id: &str) -> anyhow::Result<ServerSnapshot>;
    async fn stop_server(&self, id: &str, opts: StopOptions) -> anyhow::Result<ServerSnapshot>;
    async fn save_world(&self, id: &str) -> anyhow::Result<()>;
}

pub type BotStatusCallback = Arc<dyn Fn(DiscordBotRuntimeInfo) + Send + Sync>;

struct BotShared {
    manager: Arc<ServerManager>,
    config: RwLock<GlobalRuntimeConfig>,
    locale: RwLock<Locale>,
    remote_provider: Option<Arc<dyn RemoteDiscordServerProvider>>,
    on_status_change: Option<BotStatusCallback>,
    running: RwLock<bool>,
    stopping: std::sync::atomic::AtomicBool,
    rt_handle: RwLock<Option<tokio::runtime::Handle>>,
    bot_tag: RwLock<Option<String>>,
    last_error: RwLock<Option<String>>,
    http: RwLock<Option<Arc<Http>>>,
    rename_queue: RwLock<Option<Arc<ChannelRenameQueue>>>,
    last_remote_states: Mutex<HashMap<String, ServerLifecycleState>>,
}

impl BotShared {
    fn resolve_bot_locale(config: &GlobalRuntimeConfig) -> Locale {
        match config.discord_locale {
            gsm_core::LocaleSetting::Auto => config.app_locale.resolve(None),
            other => other.resolve(None),
        }
    }

    fn current_locale(&self) -> Locale {
        *self.locale.read().unwrap_or_else(|e| e.into_inner())
    }

    fn current_config(&self) -> GlobalRuntimeConfig {
        self.config.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn current_embed_theme(&self) -> gsm_core::DiscordEmbedTheme {
        self.config
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .discord_embed_theme
            .clone()
    }
    fn spawn_task<F>(&self, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let handle = tokio::runtime::Handle::try_current()
            .ok()
            .or_else(|| self.rt_handle.read().ok().and_then(|g| g.clone()));
        if let Some(h) = handle {
            h.spawn(fut);
        } else {
            tracing::warn!("[DiscordBot] Cannot spawn async task: no Tokio runtime handle");
        }
    }

    fn get_status(&self) -> DiscordBotRuntimeInfo {
        DiscordBotRuntimeInfo {
            running: *self.running.read().unwrap_or_else(|e| e.into_inner()),
            tag: self.bot_tag.read().unwrap_or_else(|e| e.into_inner()).clone(),
            error: self
                .last_error
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
        }
    }

    fn emit_status(&self) {
        if let Some(ref cb) = self.on_status_change {
            cb(self.get_status());
        }
    }

    fn find_profile(&self, profile_id: &str) -> Option<ServerProfile> {
        self.manager
            .get_profile(profile_id)
            .or_else(|| self.remote_provider.as_ref()?.get_profile(profile_id))
    }

    fn find_snapshot(&self, profile_id: &str) -> Option<ServerSnapshot> {
        self.manager
            .get_snapshot(profile_id)
            .or_else(|| self.remote_provider.as_ref()?.get_snapshot(profile_id))
    }

    fn get_all_snapshots(&self, public_only: bool) -> Vec<ServerSnapshot> {
        let mut all = self.manager.get_snapshots(public_only);
        if let Some(ref rp) = self.remote_provider {
            all.extend(rp.get_snapshots(public_only));
        }
        all
    }

    fn filter_public_snapshots(&self, profile_id: Option<&str>) -> Vec<ServerSnapshot> {
        let all = self.get_all_snapshots(true);
        let Some(id) = profile_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return all;
        };
        let exact: Vec<ServerSnapshot> = all.iter().filter(|s| s.profile_id == id).cloned().collect();
        if !exact.is_empty() {
            return exact;
        }
        all.into_iter().filter(|s| s.name.contains(id)).collect()
    }

    fn build_status_embeds(&self, profile_id: Option<&str>) -> Vec<CreateEmbed> {
        let loc = self.current_locale();
        let theme = self.current_embed_theme();
        let snaps = self.filter_public_snapshots(profile_id);
        if snaps.is_empty() {
            let palette = resolve_embed_palette(Some(&theme));
            return vec![CreateEmbed::new()
                .color(palette.empty)
                .title(bt(loc, "emptyTitle", &[]))
                .description(bt(loc, "emptyDesc", &[]))
                .timestamp(Timestamp::now())];
        }
        let mut embeds = Vec::new();
        let mut total_chars = 0usize;
        const MAX_TOTAL_CHARS: usize = 5800;
        for s in snaps.iter().take(10) {
            let est = estimate_status_embed_len(s, loc);
            if !embeds.is_empty() && total_chars + est > MAX_TOTAL_CHARS {
                break;
            }
            total_chars += est;
            embeds.push(build_status_embed(s, Some(&theme), loc));
        }
        embeds
    }

    fn is_authorized_admin(&self, user_id: &str, role_ids: &[String]) -> bool {
        let cfg = self.config.read().unwrap_or_else(|e| e.into_inner());
        if cfg.discord_admin_user_ids.iter().any(|id| id == user_id) {
            return true;
        }
        cfg.discord_admin_role_ids
            .iter()
            .any(|admin_r| role_ids.iter().any(|mr| mr == admin_r))
    }

    async fn send_announcement(&self, channel_id_str: &str, embed: CreateEmbed) {
        let Ok(cid_u64) = channel_id_str.trim().parse::<u64>() else {
            return;
        };
        let http = self.http.read().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(http) = http else {
            return;
        };
        let msg = CreateMessage::new().embed(embed);
        if let Err(err) = ChannelId::new(cid_u64).send_message(&http, msg).await {
            tracing::error!("[DiscordBot] send_announcement failed ({channel_id_str}): {err}");
        }
    }

    fn enqueue_channel_rename(&self, channel_id: &str, new_name: &str) {
        if let Some(ref rq) = *self.rename_queue.read().unwrap_or_else(|e| e.into_inner()) {
            rq.enqueue(channel_id, new_name);
        }
    }

    fn sync_all_channel_names(&self) {
        for snap in self.get_all_snapshots(false) {
            if let Some(profile) = self.find_profile(&snap.profile_id) {
                if let Some(ref dc) = profile.discord {
                    if let Some(ref cid) = dc.status_channel_id {
                        let target = dc.channel_names.for_state(snap.state);
                        if !cid.trim().is_empty() && !target.is_empty() {
                            self.enqueue_channel_rename(cid.trim(), target);
                        }
                    }
                }
            }
        }
    }
}

struct Handler {
    shared: Arc<BotShared>,
}

#[async_trait]
impl EventHandler for Handler {
    async fn ready(&self, ctx: Context, ready: Ready) {
        let tag = ready.user.tag();
        tracing::info!("[DiscordBot] Online as {tag}");
        if let Ok(mut h) = self.shared.http.write() {
            *h = Some(ctx.http.clone());
        }
        if let Ok(mut t) = self.shared.bot_tag.write() {
            *t = Some(tag);
        }
        if let Ok(mut r) = self.shared.running.write() {
            *r = true;
        }
        if let Ok(mut e) = self.shared.last_error.write() {
            *e = None;
        }
        if let Some(ref rp) = self.shared.remote_provider {
            if let Ok(mut map) = self.shared.last_remote_states.lock() {
                for s in rp.get_snapshots(false) {
                    map.insert(s.profile_id, s.state);
                }
            }
        }
        self.shared.emit_status();

        // Register global slash commands
        let cmds = vec![
            CreateCommand::new("status")
                .description("Check server status and online player count")
                .description_localized("zh-TW", "查詢伺服器目前開關狀態與線上人數")
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::String,
                        "server",
                        "Target server ID (optional)",
                    )
                    .description_localized("zh-TW", "指定伺服器 ID（可留空）")
                    .required(false),
                ),
            CreateCommand::new("players")
                .description("List currently online players")
                .description_localized("zh-TW", "查詢目前線上玩家名單")
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::String,
                        "server",
                        "Target server ID (optional)",
                    )
                    .description_localized("zh-TW", "指定伺服器 ID（可留空）")
                    .required(false),
                ),
            CreateCommand::new("stats")
                .description("Show player playtime and activity statistics")
                .description_localized("zh-TW", "查詢伺服器玩家累計遊玩時間與活躍統計")
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::String,
                        "server",
                        "Target server ID (optional)",
                    )
                    .description_localized("zh-TW", "指定伺服器 ID（可留空）")
                    .required(false),
                )
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::String,
                        "player",
                        "Specific player name (leave blank for leaderboard)",
                    )
                    .description_localized("zh-TW", "指定玩家名稱（可留空查看排行榜）")
                    .required(false),
                ),
            CreateCommand::new("start")
                .description("Start a server (admin or wake-enabled server)")
                .description_localized(
                    "zh-TW",
                    "啟動伺服器（支援管理員或已開啟 Discord 喚醒開服的伺服器）",
                )
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::String,
                        "server",
                        "Target server ID (optional)",
                    )
                    .description_localized("zh-TW", "目標伺服器 ID（可留空）")
                    .required(false),
                ),
            CreateCommand::new("save")
                .description("[Admin] Save world data immediately")
                .description_localized("zh-TW", "[管理員] 立即執行遊戲世界存檔")
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::String,
                        "server",
                        "Target server ID",
                    )
                    .description_localized("zh-TW", "目標伺服器 ID")
                    .required(true),
                ),
            CreateCommand::new("shutdown")
                .description("[Admin] Safely shut down server with countdown")
                .description_localized("zh-TW", "[管理員] 安全倒數關閉伺服器")
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::String,
                        "server",
                        "Target server ID",
                    )
                    .description_localized("zh-TW", "目標伺服器 ID")
                    .required(true),
                )
                .add_option(
                    CreateCommandOption::new(
                        CommandOptionType::Integer,
                        "seconds",
                        "Countdown seconds (default 30)",
                    )
                    .description_localized("zh-TW", "倒數秒數（預設 30）")
                    .min_int_value(5)
                    .max_int_value(300)
                    .required(false),
                ),
        ];
        if let Err(err) = Command::set_global_commands(&ctx.http, cmds).await {
            tracing::error!("[DiscordBot] register slash commands failed: {err}");
        }
        self.shared.sync_all_channel_names();
    }

    async fn interaction_create(&self, ctx: Context, interaction: Interaction) {
        match interaction {
            Interaction::Component(comp) => {
                if let Err(err) = self.handle_button(&ctx, &comp).await {
                    tracing::error!("[DiscordBot] button error: {err}");
                }
            }
            Interaction::Command(cmd) => {
                if let Err(err) = self.handle_slash_command(&ctx, &cmd).await {
                    tracing::error!("[DiscordBot] slash command error: {err}");
                    let _ = cmd
                        .create_response(
                            &ctx.http,
                            CreateInteractionResponse::Message(
                                CreateInteractionResponseMessage::new()
                                    .content(bt(
                                        self.shared.current_locale(),
                                        "interactionError",
                                        &[],
                                    ))
                                    .ephemeral(true),
                            ),
                        )
                        .await;
                }
            }
            _ => {}
        }
    }

    async fn message(&self, ctx: Context, msg: Message) {
        if msg.author.bot {
            return;
        }
        let bot_id = ctx.cache.current_user().id;
        if !msg.mentions.iter().any(|u| u.id == bot_id) {
            return;
        }
        let embeds = self.shared.build_status_embeds(None);
        let row = build_status_refresh_row(None, self.shared.current_locale());
        if let Err(err) = msg
            .channel_id
            .send_message(
                &ctx.http,
                CreateMessage::new()
                    .reference_message(&msg)
                    .embeds(embeds)
                    .components(vec![row]),
            )
            .await
        {
            tracing::error!("[DiscordBot] @mention reply failed: {err}");
        }
    }
}

impl Handler {
    async fn handle_button(
        &self,
        ctx: &Context,
        comp: &ComponentInteraction,
    ) -> anyhow::Result<()> {
        let cid = comp.data.custom_id.as_str();
        if !cid.starts_with(REFRESH_BUTTON_PREFIX) {
            return Ok(());
        }
        let prefix_colon = format!("{REFRESH_BUTTON_PREFIX}:");
        let profile_id = cid
            .strip_prefix(&prefix_colon)
            .filter(|s| !s.is_empty());
        let embeds = self.shared.build_status_embeds(profile_id);
        let row = build_status_refresh_row(profile_id, self.shared.current_locale());
        comp.create_response(
            &ctx.http,
            CreateInteractionResponse::UpdateMessage(
                CreateInteractionResponseMessage::new()
                    .embeds(embeds)
                    .components(vec![row]),
            ),
        )
        .await?;
        Ok(())
    }

    async fn handle_slash_command(
        &self,
        ctx: &Context,
        cmd: &CommandInteraction,
    ) -> anyhow::Result<()> {
        let server_arg = cmd
            .data
            .options
            .iter()
            .find(|o| o.name == "server")
            .and_then(|o| o.value.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let player_arg = cmd
            .data
            .options
            .iter()
            .find(|o| o.name == "player")
            .and_then(|o| o.value.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let seconds_arg = cmd
            .data
            .options
            .iter()
            .find(|o| o.name == "seconds")
            .and_then(|o| o.value.as_i64())
            .map(|n| n.clamp(5, 300) as u64)
            .unwrap_or(30);

        let user_id = cmd.user.id.get().to_string();
        let role_ids: Vec<String> = cmd
            .member
            .as_ref()
            .map(|m| m.roles.iter().map(|r| r.get().to_string()).collect())
            .unwrap_or_default();
        let is_admin = self.shared.is_authorized_admin(&user_id, &role_ids);
        let loc = self.shared.current_locale();
        let theme = self.shared.current_embed_theme();

        match cmd.data.name.as_str() {
            "status" => {
                let embeds = self.shared.build_status_embeds(server_arg);
                let matched_id = server_arg.and_then(|sa| {
                    self.shared
                        .filter_public_snapshots(Some(sa))
                        .into_iter()
                        .next()
                        .map(|s| s.profile_id)
                });
                let row = build_status_refresh_row(matched_id.as_deref(), loc);
                cmd.create_response(
                    &ctx.http,
                    CreateInteractionResponse::Message(
                        CreateInteractionResponseMessage::new()
                            .embeds(embeds)
                            .components(vec![row]),
                    ),
                )
                .await?;
            }
            "players" => {
                let snaps = self.shared.filter_public_snapshots(server_arg);
                if snaps.is_empty() {
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Message(
                            CreateInteractionResponseMessage::new()
                                .content(bt(loc, "noPublicData", &[]))
                                .ephemeral(true),
                        ),
                    )
                    .await?;
                    return Ok(());
                }
                let embed = build_players_embed(&snaps, Some(&theme), loc);
                cmd.create_response(
                    &ctx.http,
                    CreateInteractionResponse::Message(
                        CreateInteractionResponseMessage::new().embed(embed),
                    ),
                )
                .await?;
            }
            "stats" => {
                let snaps = self.shared.filter_public_snapshots(server_arg);
                let Some(target) = snaps.first() else {
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Message(
                            CreateInteractionResponseMessage::new()
                                .content(bt(loc, "noPublicData", &[]))
                                .ephemeral(true),
                        ),
                    )
                    .await?;
                    return Ok(());
                };
                let limit = if player_arg.is_some() { 500 } else { 20 };
                let is_local = self.shared.manager.get_profile(&target.profile_id).is_some();
                if !is_local {
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new()),
                    )
                    .await?;
                    let stats = match self.shared.remote_provider {
                        Some(ref rp) => rp.get_player_stats(&target.profile_id, limit).await,
                        None => Vec::new(),
                    };
                    let embed = build_stats_embed(
                        &target.name,
                        &stats,
                        player_arg,
                        Some(&theme),
                        loc,
                    );
                    cmd.edit_response(
                        &ctx.http,
                        serenity::all::EditInteractionResponse::new().embed(embed),
                    )
                    .await?;
                } else {
                    let stats = self
                        .shared
                        .manager
                        .telemetry
                        .get_player_stats(&target.profile_id, limit);
                    let embed = build_stats_embed(
                        &target.name,
                        &stats,
                        player_arg,
                        Some(&theme),
                        loc,
                    );
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Message(
                            CreateInteractionResponseMessage::new().embed(embed),
                        ),
                    )
                    .await?;
                }
            }
            "start" => {
                let exact_admin = if is_admin {
                    server_arg.and_then(|id| self.shared.find_profile(id))
                } else {
                    None
                };
                let snaps = self.shared.filter_public_snapshots(server_arg);
                let target_prof = exact_admin.or_else(|| {
                    snaps
                        .first()
                        .and_then(|s| self.shared.find_profile(&s.profile_id))
                });
                let Some(prof) = target_prof else {
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Message(
                            CreateInteractionResponseMessage::new()
                                .content(bt(loc, "noProfile", &[]))
                                .ephemeral(true),
                        ),
                    )
                    .await?;
                    return Ok(());
                };
                let allow_wake = prof
                    .smart_ops
                    .as_ref()
                    .map(|s| s.allow_discord_wake_start)
                    .unwrap_or(false);
                if !is_admin && !allow_wake {
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Message(
                            CreateInteractionResponseMessage::new()
                                .content(bt(loc, "wakeDenied", &[]))
                                .ephemeral(true),
                        ),
                    )
                    .await?;
                    return Ok(());
                }
                if let Some(snap) = self.shared.find_snapshot(&prof.id) {
                    if snap.state != ServerLifecycleState::Offline {
                        cmd.create_response(
                            &ctx.http,
                            CreateInteractionResponse::Message(
                                CreateInteractionResponseMessage::new()
                                    .content(bt(
                                        loc,
                                        "alreadyState",
                                        &[("name", &prof.name), ("state", snap.state.as_str())],
                                    ))
                                    .ephemeral(true),
                            ),
                        )
                        .await?;
                        return Ok(());
                    }
                }
                cmd.create_response(
                    &ctx.http,
                    CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new()),
                )
                .await?;
                let res = if self.shared.manager.get_profile(&prof.id).is_some() {
                    self.shared.manager.start_server(&prof.id).await
                } else if let Some(ref rp) = self.shared.remote_provider {
                    rp.start_server(&prof.id).await
                } else {
                    Err(anyhow::anyhow!("{}", bt(loc, "noProfile", &[])))
                };
                let reply_text = match res {
                    Ok(_) => bt(loc, "startedReply", &[("name", &prof.name), ("id", &prof.id)]),
                    Err(e) => {
                        let es = e.to_string();
                        bt(loc, "startFailed", &[("err", &es)])
                    }
                };
                cmd.edit_response(
                    &ctx.http,
                    serenity::all::EditInteractionResponse::new().content(reply_text),
                )
                .await?;
            }
            "save" | "shutdown" => {
                if !is_admin {
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Message(
                            CreateInteractionResponseMessage::new()
                                .content(bt(loc, "adminOnly", &[]))
                                .ephemeral(true),
                        ),
                    )
                    .await?;
                    return Ok(());
                }
                let Some(id) = server_arg else {
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Message(
                            CreateInteractionResponseMessage::new()
                                .content(bt(loc, "specifyServerId", &[]))
                                .ephemeral(true),
                        ),
                    )
                    .await?;
                    return Ok(());
                };
                let is_local = self.shared.manager.get_profile(id).is_some();
                let is_remote = !is_local
                    && self
                        .shared
                        .remote_provider
                        .as_ref()
                        .and_then(|rp| rp.get_profile(id))
                        .is_some();
                if !is_local && !is_remote {
                    cmd.create_response(
                        &ctx.http,
                        CreateInteractionResponse::Message(
                            CreateInteractionResponseMessage::new()
                                .content(bt(loc, "noProfileId", &[("id", id)]))
                                .ephemeral(true),
                        ),
                    )
                    .await?;
                    return Ok(());
                }
                cmd.create_response(
                    &ctx.http,
                    CreateInteractionResponse::Defer(
                        CreateInteractionResponseMessage::new().ephemeral(true),
                    ),
                )
                .await?;
                if cmd.data.name == "save" {
                    let res = if is_local {
                        self.shared.manager.save_world(id).await
                    } else if let Some(ref rp) = self.shared.remote_provider {
                        rp.save_world(id).await
                    } else {
                        Ok(())
                    };
                    let txt = match res {
                        Ok(()) => bt(loc, "saveSent", &[("id", id)]),
                        Err(e) => {
                            let es = e.to_string();
                            bt(loc, "actionFailed", &[("err", &es)])
                        }
                    };
                    cmd.edit_response(
                        &ctx.http,
                        serenity::all::EditInteractionResponse::new().content(txt),
                    )
                    .await?;
                } else {
                    let opts = StopOptions {
                        countdown_sec: Some(seconds_arg),
                        ..Default::default()
                    };
                    let mgr = self.shared.manager.clone();
                    let rp = self.shared.remote_provider.clone();
                    let http = ctx.http.clone();
                    let cmd_clone = cmd.clone();
                    let sid = id.to_string();
                    tokio::spawn(async move {
                        let res = if is_local {
                            mgr.stop_server(&sid, opts).await
                        } else if let Some(rp) = rp {
                            rp.stop_server(&sid, opts).await
                        } else {
                            return;
                        };
                        if let Err(err) = res {
                            let es = err.to_string();
                            let _ = cmd_clone
                                .create_followup(
                                    &http,
                                    CreateInteractionResponseFollowup::new()
                                        .content(bt(loc, "shutdownFailed", &[("err", &es)]))
                                        .ephemeral(true),
                                )
                                .await;
                        }
                    });
                    let sec_s = seconds_arg.to_string();
                    cmd.edit_response(
                        &ctx.http,
                        serenity::all::EditInteractionResponse::new()
                            .content(bt(loc, "shutdownStarted", &[("id", id), ("sec", &sec_s)])),
                    )
                    .await?;
                }
            }
            _ => {}
        }
        Ok(())
    }
}

pub struct DiscordBotService {
    shared: Arc<BotShared>,
    client_task: Mutex<Option<JoinHandle<()>>>,
    events_task: Mutex<Option<JoinHandle<()>>>,
    shard_manager: Mutex<Option<Arc<serenity::gateway::ShardManager>>>,
}

impl DiscordBotService {
    pub fn new(
        manager: Arc<ServerManager>,
        config: GlobalRuntimeConfig,
        remote_provider: Option<Arc<dyn RemoteDiscordServerProvider>>,
        on_status_change: Option<BotStatusCallback>,
    ) -> Arc<Self> {
        let locale = BotShared::resolve_bot_locale(&config);
        Arc::new(Self {
            shared: Arc::new(BotShared {
                manager,
                config: RwLock::new(config),
                locale: RwLock::new(locale),
                remote_provider,
                on_status_change,
                running: RwLock::new(false),
                stopping: std::sync::atomic::AtomicBool::new(false),
                rt_handle: RwLock::new(tokio::runtime::Handle::try_current().ok()),
                bot_tag: RwLock::new(None),
                last_error: RwLock::new(None),
                http: RwLock::new(None),
                rename_queue: RwLock::new(None),
                last_remote_states: Mutex::new(HashMap::new()),
            }),
            client_task: Mutex::new(None),
            events_task: Mutex::new(None),
            shard_manager: Mutex::new(None),
        })
    }

    pub fn set_locale(&self, locale: Locale) {
        if let Ok(mut g) = self.shared.locale.write() {
            *g = locale;
        }
    }

    pub fn current_locale(&self) -> Locale {
        self.shared.current_locale()
    }

    pub fn update_runtime_config(&self, config: GlobalRuntimeConfig) {
        let next_locale = BotShared::resolve_bot_locale(&config);
        if let Ok(mut c) = self.shared.config.write() {
            *c = config;
        }
        if let Ok(mut l) = self.shared.locale.write() {
            *l = next_locale;
        }
    }

    pub fn get_status(&self) -> DiscordBotRuntimeInfo {
        self.shared.get_status()
    }

    pub async fn start(self: &Arc<Self>) -> DiscordBotRuntimeInfo {
        if let Ok(h) = tokio::runtime::Handle::try_current() {
            if let Ok(mut g) = self.shared.rt_handle.write() {
                *g = Some(h);
            }
        }
        self.shared
            .stopping
            .store(false, std::sync::atomic::Ordering::SeqCst);
        if self.client_task.lock().map(|g| g.is_some()).unwrap_or(false) {
            return self.get_status();
        }
        let raw_token = self.shared.current_config().discord_token;
        let token = crate::bot_appearance::normalize_discord_bot_token(&raw_token);
        if token.is_empty() {
            if let Ok(mut e) = self.shared.last_error.write() {
                *e = Some(bt(self.shared.current_locale(), "missingToken", &[]));
            }
            self.shared.emit_status();
            return self.get_status();
        }

        if let Ok(mut e) = self.shared.last_error.write() {
            *e = None;
        }
        tracing::info!("[DiscordBot] Connecting to Discord...");
        let intents = GatewayIntents::GUILDS | GatewayIntents::GUILD_MESSAGES;
        let handler = Handler {
            shared: self.shared.clone(),
        };
        let mut client = match Client::builder(&token, intents).event_handler(handler).await {
            Ok(c) => c,
            Err(err) => {
                let friendly =
                    format_discord_error(&err.to_string(), self.shared.current_locale());
                tracing::error!("[DiscordBot] Client build failed: {err}");
                if let Ok(mut e) = self.shared.last_error.write() {
                    *e = Some(friendly);
                }
                self.shared.emit_status();
                return self.get_status();
            }
        };

        // Immediately validate token and Discord HTTPS reachability before opening the gateway.
        match client.http.get_current_user().await {
            Ok(user) => {
                tracing::info!(
                    "[DiscordBot] Token verified for {} (id={}); opening gateway...",
                    user.tag(),
                    user.id
                );
            }
            Err(err) => {
                let friendly =
                    format_discord_error(&err.to_string(), self.shared.current_locale());
                tracing::error!("[DiscordBot] Token/HTTP validation failed: {err}");
                if let Ok(mut e) = self.shared.last_error.write() {
                    *e = Some(friendly);
                }
                self.shared.emit_status();
                return self.get_status();
            }
        }

        let http = client.http.clone();
        if let Ok(mut h) = self.shared.http.write() {
            *h = Some(http.clone());
        }
        let rq = ChannelRenameQueue::new(
            Arc::new(move |channel_id, new_name| {
                let http = http.clone();
                Box::pin(async move {
                    let cid_u64: u64 = channel_id.trim().parse()?;
                    let cid = ChannelId::new(cid_u64);
                    let current = cid.to_channel(&http).await?;
                    let cur_name = current.guild().map(|g| g.name).unwrap_or_default();
                    if cur_name != new_name {
                        cid.edit(&http, EditChannel::new().name(&new_name)).await?;
                        return Ok(true);
                    }
                    Ok(false)
                })
            }),
            ChannelRenameQueueOptions::default(),
        );
        if let Ok(mut g) = self.shared.rename_queue.write() {
            *g = Some(rq);
        }

        let shard_mgr = client.shard_manager.clone();
        if let Ok(mut sm) = self.shard_manager.lock() {
            *sm = Some(shard_mgr);
        }

        // Subscribe to local ServerManager events
        let sh_ev = self.shared.clone();
        let mut rx = self.shared.manager.events.subscribe();
        let ev_task = tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(GsmEvent::StateChanged(evt)) => {
                        let Some(profile) = sh_ev.manager.get_profile(&evt.profile_id) else {
                            continue;
                        };
                        let Some(ref dc) = profile.discord else {
                            continue;
                        };
                        if let Some(ref cid) = dc.status_channel_id {
                            let target = dc.channel_names.for_state(evt.current_state);
                            if !cid.trim().is_empty() && !target.is_empty() {
                                sh_ev.enqueue_channel_rename(cid.trim(), target);
                            }
                        }
                        if let Some(ref acid) = dc.announce_channel_id {
                            if !acid.trim().is_empty() {
                                let theme = sh_ev.current_embed_theme();
                                let loc = sh_ev.current_locale();
                                if evt.current_state == ServerLifecycleState::Online
                                    && evt.previous_state != ServerLifecycleState::Online
                                    && dc.notify_on_start
                                {
                                    let em = build_announcement_embed(
                                        AnnouncementKind::Start,
                                        &profile.name,
                                        Some(&evt.snapshot),
                                        None,
                                        Some(&theme),
                                        loc,
                                    );
                                    sh_ev.send_announcement(acid, em).await;
                                } else if evt.current_state == ServerLifecycleState::Closing
                                    && dc.notify_on_shutdown
                                {
                                    let em = build_announcement_embed(
                                        AnnouncementKind::Closing,
                                        &profile.name,
                                        Some(&evt.snapshot),
                                        None,
                                        Some(&theme),
                                        loc,
                                    );
                                    sh_ev.send_announcement(acid, em).await;
                                } else if evt.current_state == ServerLifecycleState::Offline
                                    && evt.previous_state == ServerLifecycleState::Closing
                                    && dc.notify_on_shutdown
                                {
                                    let em = build_announcement_embed(
                                        AnnouncementKind::Stopped,
                                        &profile.name,
                                        Some(&evt.snapshot),
                                        None,
                                        Some(&theme),
                                        loc,
                                    );
                                    sh_ev.send_announcement(acid, em).await;
                                }
                            }
                        }
                    }
                    Ok(GsmEvent::ServerCrashed(evt)) => {
                        if let Some(profile) = sh_ev.manager.get_profile(&evt.profile_id) {
                            if let Some(ref dc) = profile.discord {
                                if dc.notify_on_crash {
                                    if let Some(ref acid) = dc.announce_channel_id {
                                        if !acid.trim().is_empty() {
                                            let theme = sh_ev.current_embed_theme();
                                            let loc = sh_ev.current_locale();
                                            let em = build_announcement_embed(
                                                AnnouncementKind::Crashed,
                                                &profile.name,
                                                None,
                                                evt.exit_code,
                                                Some(&theme),
                                                loc,
                                            );
                                            sh_ev.send_announcement(acid, em).await;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Ok(GsmEvent::ServerAlert(alert)) => {
                        if let Some(profile) = sh_ev.manager.get_profile(&alert.profile_id) {
                            if let Some(ref dc) = profile.discord {
                                if let Some(ref acid) = dc.announce_channel_id {
                                    if !acid.trim().is_empty() {
                                        let theme = sh_ev.current_embed_theme();
                                        let loc = sh_ev.current_locale();
                                        let em = build_alert_embed(&alert, Some(&theme), loc);
                                        sh_ev.send_announcement(acid, em).await;
                                    }
                                }
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
        if let Ok(mut et) = self.events_task.lock() {
            *et = Some(ev_task);
        }

        let sh_cl = self.shared.clone();
        let cl_task = tokio::spawn(async move {
            match client.start().await {
                Ok(()) => {
                    let is_stopping = sh_cl.stopping.load(std::sync::atomic::Ordering::SeqCst);
                    let was_running = sh_cl.running.read().map(|r| *r).unwrap_or(false);
                    let has_err = sh_cl
                        .last_error
                        .read()
                        .map(|e| e.is_some())
                        .unwrap_or(false);
                    if !is_stopping && !was_running && !has_err {
                        let msg = bt(sh_cl.current_locale(), "errGatewayClosed", &[]);
                        tracing::warn!("[DiscordBot] client exited before ready");
                        if let Ok(mut e) = sh_cl.last_error.write() {
                            *e = Some(msg);
                        }
                    }
                }
                Err(err) => {
                    if !sh_cl.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                        let friendly =
                            format_discord_error(&err.to_string(), sh_cl.current_locale());
                        tracing::error!("[DiscordBot] client stopped with error: {err}");
                        if let Ok(mut e) = sh_cl.last_error.write() {
                            *e = Some(friendly);
                        }
                    }
                }
            }
            if let Ok(mut r) = sh_cl.running.write() {
                *r = false;
            }
            if !sh_cl.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                sh_cl.emit_status();
            }
        });
        if let Ok(mut ct) = self.client_task.lock() {
            *ct = Some(cl_task);
        }

        // Wait briefly for initial ready or fast auth failure
        for _ in 0..20 {
            if *self.shared.running.read().unwrap_or_else(|e| e.into_inner())
                || self
                    .shared
                    .last_error
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .is_some()
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
        self.get_status()
    }

    pub async fn stop(&self) {
        self.shared
            .stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut et) = self.events_task.lock() {
            if let Some(t) = et.take() {
                t.abort();
            }
        }
        let rq_opt = self
            .shared
            .rename_queue
            .write()
            .ok()
            .and_then(|mut g| g.take());
        if let Some(rq) = rq_opt {
            rq.dispose();
        }
        let sm_opt = self.shard_manager.lock().ok().and_then(|mut g| g.take());
        if let Some(sm) = sm_opt {
            sm.shutdown_all().await;
        }
        if let Ok(mut ct) = self.client_task.lock() {
            if let Some(t) = ct.take() {
                t.abort();
            }
        }
        if let Ok(mut m) = self.shared.last_remote_states.lock() {
            m.clear();
        }
        if let Ok(mut h) = self.shared.http.write() {
            *h = None;
        }
        if let Ok(mut r) = self.shared.running.write() {
            *r = false;
        }
        if let Ok(mut t) = self.shared.bot_tag.write() {
            *t = None;
        }
        self.shared.emit_status();
    }

    pub fn handle_remote_snapshot(&self, snap: &ServerSnapshot) {
        let prev = {
            let Ok(mut map) = self.shared.last_remote_states.lock() else {
                return;
            };
            map.insert(snap.profile_id.clone(), snap.state)
        };
        let Some(profile) = self.shared.find_profile(&snap.profile_id) else {
            return;
        };
        let Some(ref dc) = profile.discord else {
            return;
        };
        if let Some(ref cid) = dc.status_channel_id {
            let target = dc.channel_names.for_state(snap.state);
            if !cid.trim().is_empty() && !target.is_empty() {
                self.shared.enqueue_channel_rename(cid.trim(), target);
            }
        }
        if let Some(prev_state) = prev {
            if prev_state != snap.state {
                if let Some(ref acid) = dc.announce_channel_id {
                    if !acid.trim().is_empty() {
                        let sh = self.shared.clone();
                        let acid = acid.clone();
                        let pname = profile.name.clone();
                        let snap_c = snap.clone();
                        let kind = if snap.state == ServerLifecycleState::Online && dc.notify_on_start
                        {
                            Some(AnnouncementKind::Start)
                        } else if snap.state == ServerLifecycleState::Closing
                            && dc.notify_on_shutdown
                        {
                            Some(AnnouncementKind::Closing)
                        } else if snap.state == ServerLifecycleState::Offline
                            && prev_state == ServerLifecycleState::Closing
                            && dc.notify_on_shutdown
                        {
                            Some(AnnouncementKind::Stopped)
                        } else {
                            None
                        };
                        if let Some(k) = kind {
                            self.shared.spawn_task(async move {
                                let theme = sh.current_embed_theme();
                                let loc = sh.current_locale();
                                let em = build_announcement_embed(
                                    k,
                                    &pname,
                                    Some(&snap_c),
                                    None,
                                    Some(&theme),
                                    loc,
                                );
                                sh.send_announcement(&acid, em).await;
                            });
                        }
                    }
                }
            }
        }
    }

    pub fn handle_remote_alert(&self, alert: &ServerAlertEvent) {
        let Some(profile) = self.shared.find_profile(&alert.profile_id) else {
            return;
        };
        let Some(acid) = profile
            .discord
            .as_ref()
            .and_then(|d| d.announce_channel_id.clone())
            .filter(|s| !s.trim().is_empty())
        else {
            return;
        };
        let sh = self.shared.clone();
        let alert_c = alert.clone();
        self.shared.spawn_task(async move {
            let theme = sh.current_embed_theme();
            let loc = sh.current_locale();
            let em = build_alert_embed(&alert_c, Some(&theme), loc);
            sh.send_announcement(&acid, em).await;
        });
    }

    pub fn handle_remote_crash(&self, profile_id: &str, exit_code: Option<i32>) {
        let Some(profile) = self.shared.find_profile(profile_id) else {
            return;
        };
        let Some(ref dc) = profile.discord else {
            return;
        };
        if !dc.notify_on_crash {
            return;
        }
        let Some(acid) = dc.announce_channel_id.clone().filter(|s| !s.trim().is_empty()) else {
            return;
        };
        let sh = self.shared.clone();
        let pname = profile.name.clone();
        self.shared.spawn_task(async move {
            let theme = sh.current_embed_theme();
            let loc = sh.current_locale();
            let em = build_announcement_embed(
                AnnouncementKind::Crashed,
                &pname,
                None,
                exit_code,
                Some(&theme),
                loc,
            );
            sh.send_announcement(&acid, em).await;
        });
    }

    pub fn sync_all_channel_names(&self) {
        self.shared.sync_all_channel_names();
    }

    pub async fn sync_profile_channel(
        &self,
        profile_id: &str,
        immediate: bool,
    ) -> DiscordSyncResult {
        let loc = self.shared.current_locale();
        let (Some(profile), Some(snap)) = (
            self.shared.find_profile(profile_id),
            self.shared.find_snapshot(profile_id),
        ) else {
            return DiscordSyncResult {
                ok: false,
                channel_name: None,
                error: Some(bt(loc, "syncMissingProfile", &[("id", profile_id)])),
            };
        };
        let channel_id = profile
            .discord
            .as_ref()
            .and_then(|d| d.status_channel_id.as_deref())
            .map(str::trim)
            .unwrap_or("");
        if channel_id.is_empty() {
            return DiscordSyncResult {
                ok: false,
                channel_name: None,
                error: Some(bt(loc, "syncMissingChannel", &[])),
            };
        }
        let target_name = profile
            .discord
            .as_ref()
            .map(|d| d.channel_names.for_state(snap.state))
            .unwrap_or("");
        if target_name.is_empty() {
            return DiscordSyncResult {
                ok: false,
                channel_name: None,
                error: Some(bt(loc, "syncMissingName", &[("state", snap.state.as_str())])),
            };
        }
        if !*self.shared.running.read().unwrap_or_else(|e| e.into_inner()) {
            let err = self
                .shared
                .last_error
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .unwrap_or_else(|| bt(loc, "botNotReady", &[]));
            return DiscordSyncResult {
                ok: false,
                channel_name: None,
                error: Some(err),
            };
        }
        if !immediate {
            self.shared.enqueue_channel_rename(channel_id, target_name);
            return DiscordSyncResult {
                ok: true,
                channel_name: Some(target_name.to_string()),
                error: None,
            };
        }
        let http = self
            .shared
            .http
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let Some(http) = http else {
            return DiscordSyncResult {
                ok: false,
                channel_name: None,
                error: Some(bt(loc, "botNotReady", &[])),
            };
        };
        let Ok(cid_u64) = channel_id.parse::<u64>() else {
            return DiscordSyncResult {
                ok: false,
                channel_name: None,
                error: Some(bt(loc, "syncUnsupportedChannel", &[])),
            };
        };
        let cid = ChannelId::new(cid_u64);
        match cid.to_channel(&http).await {
            Ok(ch) => {
                let cur_name = ch.guild().map(|g| g.name).unwrap_or_default();
                if cur_name != target_name {
                    if let Err(err) = cid.edit(&http, EditChannel::new().name(target_name)).await {
                        return DiscordSyncResult {
                            ok: false,
                            channel_name: None,
                            error: Some(format_discord_error(&err.to_string(), loc)),
                        };
                    }
                    if let Some(ref rq) = *self.shared.rename_queue.read().unwrap_or_else(|e| e.into_inner()) {
                        rq.record_manual_rename(channel_id, target_name);
                    }
                }
                DiscordSyncResult {
                    ok: true,
                    channel_name: Some(target_name.to_string()),
                    error: None,
                }
            }
            Err(err) => DiscordSyncResult {
                ok: false,
                channel_name: None,
                error: Some(format_discord_error(&err.to_string(), loc)),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hot_updates_locale_and_runtime_config_without_recreating_service() {
        let dir = std::env::temp_dir().join(format!(
            "gsm-dc-hot-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::create_dir_all(&dir);
        let mut cfg = gsm_core::load_global_config(&dir);
        cfg.app_locale = gsm_core::LocaleSetting::ZhTw;
        cfg.discord_locale = gsm_core::LocaleSetting::Auto;
        cfg.discord_admin_user_ids = vec!["111".to_string()];

        let mgr = ServerManager::new(cfg.clone());
        let bot = DiscordBotService::new(mgr, cfg.clone(), None, None);
        assert_eq!(bot.current_locale(), Locale::ZhTw);
        assert!(bot.shared.is_authorized_admin("111", &[]));
        assert!(!bot.shared.is_authorized_admin("222", &[]));

        // Hot-switch app locale without touching gateway state
        bot.set_locale(Locale::En);
        assert_eq!(bot.current_locale(), Locale::En);

        // Hot-update runtime config (admin IDs + embed theme + explicit locale)
        cfg.discord_locale = gsm_core::LocaleSetting::ZhTw;
        cfg.discord_admin_user_ids = vec!["222".to_string()];
        cfg.discord_embed_theme.online = "#112233".to_string();
        bot.update_runtime_config(cfg);
        assert_eq!(bot.current_locale(), Locale::ZhTw);
        assert_eq!(bot.shared.current_embed_theme().online, "#112233");
        assert!(!bot.shared.is_authorized_admin("111", &[]));
        assert!(bot.shared.is_authorized_admin("222", &[]));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
