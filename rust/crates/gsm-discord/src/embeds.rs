use crate::i18n::{bot_state_label, bt};
use chrono::DateTime;
use gsm_core::{
    format_playtime, AlertSeverity, DiscordEmbedTheme, Locale, PlayerInfo, PlayerPlaytimeStats,
    ServerAlertEvent, ServerLifecycleState, ServerSnapshot,
};
use serenity::all::{
    ButtonStyle, CreateActionRow, CreateButton, CreateEmbed, CreateEmbedAuthor, CreateEmbedFooter,
    Timestamp,
};

pub const REFRESH_BUTTON_PREFIX: &str = "gsm_refresh_status";

pub fn state_emoji(state: ServerLifecycleState) -> &'static str {
    match state {
        ServerLifecycleState::Online => "🟢",
        ServerLifecycleState::Starting => "🟠",
        ServerLifecycleState::Closing => "🟡",
        ServerLifecycleState::Offline => "🔴",
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ResolvedEmbedPalette {
    pub online: u32,
    pub starting: u32,
    pub closing: u32,
    pub offline: u32,
    pub players: u32,
    pub crashed: u32,
    pub empty: u32,
}

impl ResolvedEmbedPalette {
    pub fn for_state(&self, state: ServerLifecycleState) -> u32 {
        match state {
            ServerLifecycleState::Online => self.online,
            ServerLifecycleState::Starting => self.starting,
            ServerLifecycleState::Closing => self.closing,
            ServerLifecycleState::Offline => self.offline,
        }
    }
}

pub fn hex_color_to_int(hex: &str, fallback: u32) -> u32 {
    let clean = hex.trim().trim_start_matches('#');
    if clean.len() == 6 && clean.chars().all(|c| c.is_ascii_hexdigit()) {
        u32::from_str_radix(clean, 16).unwrap_or(fallback)
    } else {
        fallback
    }
}

pub fn resolve_embed_palette(theme: Option<&DiscordEmbedTheme>) -> ResolvedEmbedPalette {
    let def = DiscordEmbedTheme::default();
    let t = theme.unwrap_or(&def);
    ResolvedEmbedPalette {
        online: hex_color_to_int(&t.online, 0x00f5a0),
        starting: hex_color_to_int(&t.starting, 0xff7b00),
        closing: hex_color_to_int(&t.closing, 0xffd60a),
        offline: hex_color_to_int(&t.offline, 0xff2e63),
        players: hex_color_to_int(&t.players, 0x00d9ff),
        crashed: hex_color_to_int(&t.crashed, 0xd90429),
        empty: hex_color_to_int(&t.empty, 0x8b5cf6),
    }
}

pub fn format_latency_badge(latency_ms: Option<u64>, is_online: bool) -> String {
    if !is_online {
        return "—".to_string();
    }
    let Some(ms) = latency_ms else {
        return "—".to_string();
    };
    if ms < 50 {
        format!("🟢 {ms} ms")
    } else if ms < 150 {
        format!("🟡 {ms} ms")
    } else {
        format!("🔴 {ms} ms")
    }
}

pub fn format_uptime(uptime_sec: Option<u64>) -> String {
    let Some(sec) = uptime_sec else {
        return "—".to_string();
    };
    if sec < 60 {
        return "< 1m".to_string();
    }
    let days = sec / 86400;
    let hours = (sec % 86400) / 3600;
    let mins = (sec % 3600) / 60;
    if days > 0 {
        format!("{days}d {hours}h")
    } else if hours > 0 {
        format!("{hours}h {mins}m")
    } else {
        format!("{mins}m")
    }
}

pub fn build_capacity_bar(current: usize, max: usize, width: usize) -> String {
    if max == 0 {
        return String::new();
    }
    let ratio = (current as f64 / max as f64).clamp(0.0, 1.0);
    let filled = (ratio * width as f64).round() as usize;
    let empty = width.saturating_sub(filled);
    let pct = (ratio * 100.0).round() as usize;
    format!("`[{}{}]` {pct}%", "█".repeat(filled), "░".repeat(empty))
}

fn truncate(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_string();
    }
    let mut out: String = chars.into_iter().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn safe_timestamp(raw: &str) -> Option<Timestamp> {
    let dt = DateTime::parse_from_rfc3339(raw).ok()?;
    Timestamp::from_unix_timestamp(dt.timestamp()).ok()
}

fn format_number_commas(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, ch) in s.chars().rev().enumerate() {
        if i > 0 && i % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out.chars().rev().collect()
}

fn format_player_tokens(players: &[PlayerInfo], max_chars: usize, locale: Locale) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut len = 0usize;
    for p in players {
        let token = match p.level {
            Some(lv) => format!("`{}` (Lv.{lv})", p.name),
            None => format!("`{}`", p.name),
        };
        let next_len = len + if parts.is_empty() { 0 } else { 2 } + token.chars().count();
        if next_len > max_chars {
            let cnt = players.len().to_string();
            parts.push(bt(locale, "morePlayers", &[("count", &cnt)]));
            break;
        }
        parts.push(token);
        len = next_len;
    }
    parts.join("  ")
}

pub fn estimate_status_embed_len(snap: &ServerSnapshot, locale: Locale) -> usize {
    let author = format!("Game Server Manager • {}", snap.adapter.as_str().to_ascii_uppercase());
    let title = format!("{} {}", state_emoji(snap.state), snap.name);
    let footer = bt(locale, "statusFooter", &[("id", &snap.profile_id)]);
    let desc_len = snap.motd.as_ref().map(|m| m.chars().count() + 6).unwrap_or(0)
        + snap.closing.as_ref().map(|c| c.message.chars().count() + 80).unwrap_or(0);
    let players_len = if !snap.players.is_empty() {
        format_player_tokens(&snap.players, 960, locale).chars().count() + 20
    } else {
        0
    };
    author.chars().count() + title.chars().count() + footer.chars().count() + desc_len + players_len + 180
}

pub fn build_status_embed(
    snap: &ServerSnapshot,
    theme: Option<&DiscordEmbedTheme>,
    locale: Locale,
) -> CreateEmbed {
    let palette = resolve_embed_palette(theme);
    let is_live = matches!(snap.state, ServerLifecycleState::Online | ServerLifecycleState::Closing);
    let author = truncate(
        &format!("Game Server Manager • {}", snap.adapter.as_str().to_ascii_uppercase()),
        256,
    );
    let title = truncate(&format!("{} {}", state_emoji(snap.state), snap.name), 256);
    let footer = truncate(&bt(locale, "statusFooter", &[("id", &snap.profile_id)]), 2048);

    let mut embed = CreateEmbed::new()
        .color(palette.for_state(snap.state))
        .author(CreateEmbedAuthor::new(author))
        .title(title)
        .footer(CreateEmbedFooter::new(footer));

    if let Some(ts) = safe_timestamp(&snap.checked_at) {
        embed = embed.timestamp(ts);
    }

    if snap.state == ServerLifecycleState::Closing {
        if let Some(ref closing) = snap.closing {
            let action = bt(
                locale,
                if closing.is_restart {
                    "actionRestart"
                } else {
                    "actionShutdown"
                },
                &[],
            );
            let notice = if closing.message.is_empty() {
                String::new()
            } else {
                format!("\n> 📢 {}", truncate(&closing.message, 400))
            };
            let when = safe_timestamp(&closing.until)
                .map(|t| format!("<t:{}:R>", t.unix_timestamp()))
                .unwrap_or_else(|| bt(locale, "soon", &[]));
            let desc = bt(
                locale,
                "closingDesc",
                &[("when", &when), ("action", &action), ("notice", &notice)],
            );
            embed = embed.description(truncate(&desc, 4096));
        }
    } else if let Some(ref motd) = snap.motd {
        if !motd.is_empty() {
            embed = embed.description(truncate(&format!("> ✨ {motd}"), 4096));
        }
    }

    let players_val = match snap.max_players {
        Some(max) if max > 0 => format!(
            "**{} / {}**\n{}",
            snap.player_count,
            max,
            build_capacity_bar(snap.player_count, max, 10)
        ),
        _ => format!("**{}**", snap.player_count),
    };

    let uptime_val = if let Some(u) = snap.metrics.as_ref().and_then(|m| m.uptime_sec) {
        format_uptime(Some(u))
    } else if is_live && !snap.managed_by_app {
        bt(locale, "externalRunning", &[])
    } else {
        "—".to_string()
    };

    let version_val = format!(
        "`{}`",
        snap.version
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&snap.adapter.as_str().to_ascii_uppercase())
    );

    embed = embed
        .field(bt(locale, "fieldState", &[]), bot_state_label(locale, snap.state), true)
        .field(bt(locale, "fieldLatency", &[]), format_latency_badge(snap.latency_ms, is_live), true)
        .field(bt(locale, "fieldVersion", &[]), version_val, true)
        .field(bt(locale, "fieldPlayers", &[]), players_val, true)
        .field(bt(locale, "fieldUptime", &[]), uptime_val, true);

    if let Some(mem) = snap.metrics.as_ref().and_then(|m| m.memory_mb) {
        let cpu_part = snap
            .metrics
            .as_ref()
            .and_then(|m| m.cpu_percent)
            .map(|c| format!(" · {c}% CPU"))
            .unwrap_or_default();
        embed = embed.field(
            bt(locale, "fieldResources", &[]),
            format!("{} MB{cpu_part}", format_number_commas(mem)),
            true,
        );
    }

    if !snap.players.is_empty() {
        embed = embed.field(
            bt(locale, "fieldOnlinePlayers", &[]),
            format_player_tokens(&snap.players, 960, locale),
            false,
        );
    }

    embed
}

pub fn build_players_embed(
    snaps: &[ServerSnapshot],
    theme: Option<&DiscordEmbedTheme>,
    locale: Locale,
) -> CreateEmbed {
    let palette = resolve_embed_palette(theme);
    let total_online: usize = snaps.iter().map(|s| s.player_count).sum();
    let author_name = bt(locale, "playersAuthor", &[]);
    let total_str = total_online.to_string();
    let title_text = bt(locale, "playersTitle", &[("count", &total_str)]);

    let mut embed = CreateEmbed::new()
        .color(palette.players)
        .author(CreateEmbedAuthor::new(&author_name))
        .title(&title_text)
        .timestamp(Timestamp::now());

    // Discord enforces a 6,000-character total across all embed text fields.
    let mut total_chars = author_name.chars().count() + title_text.chars().count();
    const MAX_EMBED_CHARS: usize = 5800;

    for s in snaps.iter().take(10) {
        let is_live = matches!(s.state, ServerLifecycleState::Online | ServerLifecycleState::Closing);
        let latency_tag = if is_live && s.latency_ms.is_some() {
            format!(" · {}", format_latency_badge(s.latency_ms, true))
        } else {
            String::new()
        };
        let count_label = match s.max_players {
            Some(max) => format!("{}/{max}", s.player_count),
            None => s.player_count.to_string(),
        };
        let list_text = if !s.players.is_empty() {
            format_player_tokens(&s.players, 960, locale)
        } else if s.state == ServerLifecycleState::Online {
            bt(locale, "noPlayersOnline", &[])
        } else {
            format!("({})", bot_state_label(locale, s.state))
        };

        let field_name = truncate(&format!("{} {} ({count_label}{latency_tag})", state_emoji(s.state), s.name), 256);
        let field_val = truncate(&list_text, 1024);
        let add = field_name.chars().count() + field_val.chars().count();
        if total_chars + add > MAX_EMBED_CHARS {
            break;
        }
        total_chars += add;
        embed = embed.field(field_name, field_val, false);
    }

    embed
}

pub fn build_status_refresh_row(profile_id: Option<&str>, locale: Locale) -> CreateActionRow {
    let raw = match profile_id {
        Some(id) if !id.is_empty() => format!("{REFRESH_BUTTON_PREFIX}:{id}"),
        _ => REFRESH_BUTTON_PREFIX.to_string(),
    };
    let custom_id = if raw.len() <= 100 {
        raw
    } else {
        REFRESH_BUTTON_PREFIX.to_string()
    };
    CreateActionRow::Buttons(vec![CreateButton::new(custom_id)
        .label(bt(locale, "refreshButton", &[]))
        .style(ButtonStyle::Primary)])
}

#[derive(Debug, Clone, Copy)]
pub enum AnnouncementKind {
    Start,
    Closing,
    Stopped,
    Crashed,
}

pub fn build_announcement_embed(
    kind: AnnouncementKind,
    profile_name: &str,
    snapshot: Option<&ServerSnapshot>,
    exit_code: Option<i32>,
    theme: Option<&DiscordEmbedTheme>,
    locale: Locale,
) -> CreateEmbed {
    let palette = resolve_embed_palette(theme);
    match kind {
        AnnouncementKind::Start => {
            let mut embed = CreateEmbed::new()
                .color(palette.online)
                .author(CreateEmbedAuthor::new(bt(locale, "notifyAuthor", &[])))
                .title(bt(locale, "startTitle", &[("name", profile_name)]))
                .description(bt(locale, "startDesc", &[]))
                .timestamp(Timestamp::now());
            if let Some(s) = snapshot {
                if let Some(ref v) = s.version {
                    embed = embed.field(bt(locale, "fieldVersion", &[]), format!("`{v}`"), true);
                }
                if s.latency_ms.is_some() {
                    embed = embed.field(
                        bt(locale, "fieldLatency", &[]),
                        format_latency_badge(s.latency_ms, true),
                        true,
                    );
                }
                if let Some(max) = s.max_players {
                    let max_s = max.to_string();
                    embed = embed.field(
                        bt(locale, "maxPlayersLabel", &[]),
                        bt(locale, "maxPlayersVal", &[("count", &max_s)]),
                        true,
                    );
                }
            }
            embed
        }
        AnnouncementKind::Closing => {
            let is_restart = snapshot
                .and_then(|s| s.closing.as_ref())
                .map(|c| c.is_restart)
                .unwrap_or(false);
            let action = bt(
                locale,
                if is_restart {
                    "actionRestart"
                } else {
                    "actionShutdown"
                },
                &[],
            );
            let unix = snapshot
                .and_then(|s| s.closing.as_ref())
                .and_then(|c| safe_timestamp(&c.until))
                .map(|t| t.unix_timestamp())
                .unwrap_or_else(|| chrono::Utc::now().timestamp())
                .to_string();
            let msg = snapshot
                .and_then(|s| s.closing.as_ref())
                .map(|c| c.message.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| bt(locale, "closingDefaultMsg", &[("action", &action)]));
            CreateEmbed::new()
                .color(palette.closing)
                .author(CreateEmbedAuthor::new(bt(locale, "notifyAuthor", &[])))
                .title(bt(locale, "closingTitle", &[("name", profile_name), ("action", &action)]))
                .description(bt(
                    locale,
                    "closingAnnounceDesc",
                    &[("unix", &unix), ("action", &action), ("msg", &msg)],
                ))
                .timestamp(Timestamp::now())
        }
        AnnouncementKind::Stopped => CreateEmbed::new()
            .color(palette.offline)
            .author(CreateEmbedAuthor::new(bt(locale, "notifyAuthor", &[])))
            .title(bt(locale, "stoppedTitle", &[("name", profile_name)]))
            .description(bt(locale, "stoppedDesc", &[]))
            .timestamp(Timestamp::now()),
        AnnouncementKind::Crashed => {
            let code_s = exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".to_string());
            CreateEmbed::new()
                .color(palette.crashed)
                .author(CreateEmbedAuthor::new(bt(locale, "crashedAuthor", &[])))
                .title(bt(locale, "crashedTitle", &[("name", profile_name)]))
                .description(bt(locale, "crashedDesc", &[("code", &code_s)]))
                .timestamp(Timestamp::now())
        }
    }
}

pub fn build_stats_embed(
    profile_name: &str,
    stats: &[PlayerPlaytimeStats],
    target_player: Option<&str>,
    theme: Option<&DiscordEmbedTheme>,
    locale: Locale,
) -> CreateEmbed {
    let palette = resolve_embed_palette(theme);
    let embed = CreateEmbed::new()
        .color(palette.players)
        .author(CreateEmbedAuthor::new(bt(locale, "statsAuthor", &[])))
        .timestamp(Timestamp::now());

    if let Some(target) = target_player.map(str::trim).filter(|s| !s.is_empty()) {
        let q = target.to_ascii_lowercase();
        let matched = stats
            .iter()
            .find(|s| s.name.to_ascii_lowercase() == q)
            .or_else(|| stats.iter().find(|s| s.name.to_ascii_lowercase().contains(&q)));
        let Some(m) = matched else {
            return embed
                .title(bt(locale, "statsNotFoundTitle", &[("name", profile_name)]))
                .description(bt(locale, "statsNotFoundDesc", &[("player", target)]));
        };
        let last_val = safe_timestamp(&m.last_seen)
            .map(|t| format!("<t:{}:R>", t.unix_timestamp()))
            .unwrap_or_else(|| "—".to_string());
        let sess_s = m.sessions.to_string();
        return embed
            .title(bt(locale, "statsPlayerTitle", &[("player", &m.name)]))
            .description(format!(
                "{} · {}",
                bt(locale, if m.is_online { "statsOnline" } else { "statsOffline" }, &[]),
                bt(locale, "statsServer", &[("name", profile_name)])
            ))
            .field(bt(locale, "statsTotalTime", &[]), format!("**{}**", format_playtime(m.total_play_seconds)), true)
            .field(bt(locale, "statsSessions", &[]), bt(locale, "statsSessionsVal", &[("count", &sess_s)]), true)
            .field(bt(locale, "statsPeakHour", &[]), format!("{:02}:00", m.peak_hour), true)
            .field(bt(locale, "statsLastSeen", &[]), last_val, true);
    }

    let embed = embed.title(bt(locale, "statsRankTitle", &[("name", profile_name)]));
    if stats.is_empty() {
        return embed.description(bt(locale, "statsEmpty", &[]));
    }
    let medals = ["🥇", "🥈", "🥉"];
    let lines: Vec<String> = stats
        .iter()
        .take(12)
        .enumerate()
        .map(|(idx, s)| {
            let prefix = medals
                .get(idx)
                .map(|m| m.to_string())
                .unwrap_or_else(|| format!("`#{}`", idx + 1));
            let online_tag = if s.is_online { "🟢" } else { "" };
            let last_val = safe_timestamp(&s.last_seen)
                .map(|t| format!("<t:{}:R>", t.unix_timestamp()))
                .unwrap_or_else(|| "—".to_string());
            let sess_s = s.sessions.to_string();
            format!(
                "{prefix} {online_tag}`{}` · **{}** · {} · `{:02}:00` · {last_val}",
                s.name,
                format_playtime(s.total_play_seconds),
                bt(locale, "statsSessionsVal", &[("count", &sess_s)]),
                s.peak_hour
            )
        })
        .collect();
    embed.description(lines.join("\n"))
}

pub fn build_alert_embed(
    alert: &ServerAlertEvent,
    theme: Option<&DiscordEmbedTheme>,
    locale: Locale,
) -> CreateEmbed {
    let palette = resolve_embed_palette(theme);
    let (color, icon) = match alert.severity {
        AlertSeverity::Error => (palette.crashed, "🚨"),
        AlertSeverity::Warn => (palette.closing, "⚠️"),
        AlertSeverity::Info => (palette.players, "ℹ️"),
    };
    let mut embed = CreateEmbed::new()
        .color(color)
        .author(CreateEmbedAuthor::new(bt(locale, "alertAuthor", &[])))
        .title(format!("{icon} {}", alert.profile_name))
        .description(&alert.message);
    if let Some(ts) = safe_timestamp(&alert.occurred_at) {
        embed = embed.timestamp(ts);
    }
    embed
}
