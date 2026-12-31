use crate::path_utils::{
    is_encrypted_secret_value, is_legacy_encrypted_secret_value, is_path_inside, is_valid_profile_id,
    iso_now, parse_valid_port,
};
use crate::quick_commands::{get_default_quick_commands, sanitize_quick_commands};
use crate::secret_cipher::SecretCipher;
use crate::types::{
    AdapterKind, BackupConfig, DiscordChannelNames, DiscordEmbedTheme, DiscordProfileConfig,
    GlobalRuntimeConfig, LaunchConfig, LocaleSetting, NetworkConfig, NetworkProtocol,
    PublicInfoConfig, ScheduleConfig, ScheduledBroadcast, ServerProfile, SmartOpsConfig,
    SteamUpdateConfig,
};
use rand::RngCore;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};

static SECRET_ENV_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^SECRET_[A-Z0-9_]+$").expect("valid regex"));

static GLOBAL_CIPHER: LazyLock<RwLock<Option<std::sync::Arc<dyn SecretCipher>>>> =
    LazyLock::new(|| RwLock::new(None));

pub fn set_global_secret_cipher(cipher: Option<std::sync::Arc<dyn SecretCipher>>) {
    if let Ok(mut guard) = GLOBAL_CIPHER.write() {
        *guard = cipher;
    }
}

pub fn get_global_secret_cipher() -> Option<std::sync::Arc<dyn SecretCipher>> {
    GLOBAL_CIPHER.read().ok().and_then(|g| g.clone())
}

pub fn is_sensitive_env_key(key: &str) -> bool {
    matches!(
        key,
        "DISCORD_TOKEN"
            | "AGENT_PAIRING_KEY"
            | "GITHUB_UPDATE_TOKEN"
            | "SECRET_MC_RCON_PASSWORD"
            | "SECRET_COBBLEMON_RCON_PASSWORD"
            | "SECRET_PALWORLD_REST_PASSWORD"
    ) || SECRET_ENV_RE.is_match(key)
}

pub fn sanitize_hex_color(raw: Option<&str>, fallback: &str) -> String {
    let s = raw.unwrap_or("").trim().trim_start_matches('#');
    if s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        format!("#{}", s.to_ascii_lowercase())
    } else {
        fallback.to_string()
    }
}

pub fn sanitize_discord_embed_theme(
    raw: &HashMap<String, Option<String>>,
) -> DiscordEmbedTheme {
    let def = DiscordEmbedTheme::default();
    let get = |k: &str| raw.get(k).and_then(|v| v.as_deref());
    DiscordEmbedTheme {
        online: sanitize_hex_color(get("online"), &def.online),
        starting: sanitize_hex_color(get("starting"), &def.starting),
        closing: sanitize_hex_color(get("closing"), &def.closing),
        offline: sanitize_hex_color(get("offline"), &def.offline),
        players: sanitize_hex_color(get("players"), &def.players),
        crashed: sanitize_hex_color(get("crashed"), &def.crashed),
        empty: sanitize_hex_color(get("empty"), &def.empty),
    }
}

fn unquote_env_value(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 {
        let bytes = trimmed.as_bytes();
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if first == b'\'' && last == b'\'' {
            return trimmed[1..trimmed.len() - 1].to_string();
        }
        if first == b'`' && last == b'`' {
            return trimmed[1..trimmed.len() - 1].to_string();
        }
        if first == b'"' && last == b'"' {
            let inner = &trimmed[1..trimmed.len() - 1];
            let mut out = String::with_capacity(inner.len());
            let mut chars = inner.chars();
            while let Some(c) = chars.next() {
                if c == '\\' {
                    match chars.next() {
                        Some('n') => out.push('\n'),
                        Some('r') => out.push('\r'),
                        Some('t') => out.push('\t'),
                        Some('"') => out.push('"'),
                        Some('\\') => out.push('\\'),
                        Some(other) => {
                            out.push('\\');
                            out.push(other);
                        }
                        None => out.push('\\'),
                    }
                } else {
                    out.push(c);
                }
            }
            return out;
        }
    }
    // Strip inline comment if unquoted
    if let Some(pos) = trimmed.find(" #") {
        trimmed[..pos].trim_end().to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn format_env_value(value: &str) -> String {
    if value.is_empty() {
        return String::new();
    }
    let needs_quote = value
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '#' | '"' | '\'' | '`' | '\\'));
    if !needs_quote {
        return value.to_string();
    }
    if !value.contains(['\r', '\n', '\'']) {
        return format!("'{value}'");
    }
    if !value.contains(['\r', '\n', '`']) {
        return format!("`{value}`");
    }
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace("\r\n", "\\n")
        .replace('\n', "\\n")
        .replace('\r', "\\n");
    format!("\"{escaped}\"")
}

pub fn parse_env_content(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        map.insert(key.to_string(), unquote_env_value(v));
    }
    map
}

pub fn load_env_file(root_dir: &Path) -> HashMap<String, String> {
    let env_path = root_dir.join(".env");
    let mut parsed = HashMap::new();
    if !env_path.exists() {
        return parsed;
    }
    let Ok(content) = fs::read_to_string(&env_path) else {
        return parsed;
    };
    let cipher = get_global_secret_cipher();
    for (k, v) in parse_env_content(&content) {
        if is_encrypted_secret_value(&v) {
            if is_legacy_encrypted_secret_value(&v) {
                tracing::warn!(
                    "Legacy Electron enc:dpapi: secret \"{k}\" detected; clearing from active env"
                );
                parsed.insert(k.clone(), String::new());
                std::env::set_var(&k, "");
                continue;
            }
            if let Some(ref c) = cipher {
                match c.decrypt(&v) {
                    Ok(plain) => {
                        std::env::set_var(&k, &plain);
                        parsed.insert(k, plain);
                        continue;
                    }
                    Err(_) => {
                        tracing::warn!(
                            "Failed to decrypt secret key \"{k}\"; clearing ciphertext from active env"
                        );
                        parsed.insert(k.clone(), String::new());
                        std::env::set_var(&k, "");
                        continue;
                    }
                }
            } else {
                tracing::warn!(
                    "Encrypted secret key \"{k}\" encountered without active cipher; clearing"
                );
                parsed.insert(k.clone(), String::new());
                std::env::set_var(&k, "");
                continue;
            }
        }
        std::env::set_var(&k, &v);
        parsed.insert(k, v);
    }
    parsed
}

static ENV_FILE_LOCK: LazyLock<std::sync::Mutex<()>> =
    LazyLock::new(|| std::sync::Mutex::new(()));

pub fn update_env_values(root_dir: &Path, updates: &HashMap<String, String>) -> anyhow::Result<()> {
    let _env_guard = ENV_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(root_dir)?;
    let env_path = root_dir.join(".env");
    let existing_lines: Vec<String> = if env_path.exists() {
        let raw = fs::read_to_string(&env_path)?;
        if raw.is_empty() {
            Vec::new()
        } else {
            raw.lines().map(str::to_string).collect()
        }
    } else {
        Vec::new()
    };

    let cipher = get_global_secret_cipher();
    let mut remaining: HashMap<String, String> = updates.clone();
    let mut seen_updated: HashSet<String> = HashSet::new();
    let mut next_lines: Vec<String> = Vec::with_capacity(existing_lines.len() + updates.len());

    let encode_value = |k: &str, v: &str| -> String {
        if is_sensitive_env_key(k) && !v.is_empty() && !is_encrypted_secret_value(v) {
            if let Some(ref c) = cipher {
                if let Ok(enc) = c.encrypt(v) {
                    return enc;
                }
            }
        }
        v.to_string()
    };

    for line in existing_lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            next_lines.push(line);
            continue;
        }
        let Some((k, _)) = trimmed.split_once('=') else {
            next_lines.push(line);
            continue;
        };
        let key = k.trim();
        if let Some(val) = remaining.remove(key) {
            seen_updated.insert(key.to_string());
            std::env::set_var(key, &val);
            let stored = encode_value(key, &val);
            next_lines.push(format!("{key}={}", format_env_value(&stored)));
        } else if seen_updated.contains(key) {
            continue;
        } else {
            next_lines.push(line);
        }
    }

    let mut remaining_keys: Vec<_> = remaining.into_iter().collect();
    remaining_keys.sort_by(|a, b| a.0.cmp(&b.0));
    for (key, val) in remaining_keys {
        std::env::set_var(&key, &val);
        let stored = encode_value(&key, &val);
        next_lines.push(format!("{key}={}", format_env_value(&stored)));
    }

    let mut content = next_lines.join("\n");
    while content.ends_with('\n') {
        content.pop();
    }
    content.push('\n');

    let tmp_path = root_dir.join(format!(".env.tmp-{}", std::process::id()));
    fs::write(&tmp_path, content)?;
    fs::rename(&tmp_path, &env_path)?;
    Ok(())
}

fn parse_csv_list(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

pub fn generate_pairing_key() -> String {
    const CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut out = String::with_capacity(19);
    for (i, b) in bytes.iter().enumerate() {
        if i > 0 && i % 4 == 0 {
            out.push('-');
        }
        out.push(CHARS[(*b as usize) % CHARS.len()] as char);
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeIdentity {
    pub node_id: String,
    pub fingerprint: String,
}

fn compute_node_fingerprint(node_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(node_id.as_bytes());
    let digest = hex::encode(hasher.finalize());
    let short = digest[..12].to_ascii_uppercase();
    format!("{}-{}-{}", &short[0..4], &short[4..8], &short[8..12])
}

pub fn ensure_node_identity(root_dir: &Path) -> NodeIdentity {
    let file_path = root_dir.join("data").join("node-identity.json");
    if let Ok(raw_text) = fs::read_to_string(&file_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw_text) {
            if let Some(id) = val.get("nodeId").and_then(|v| v.as_str()) {
                if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
                    let node_id = id.to_ascii_lowercase();
                    let fingerprint = compute_node_fingerprint(&node_id);
                    return NodeIdentity {
                        node_id,
                        fingerprint,
                    };
                }
            }
        }
    }
    let mut raw = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut raw);
    let node_id = hex::encode(raw);
    let fingerprint = compute_node_fingerprint(&node_id);
    if let Some(parent) = file_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let json = serde_json::json!({
        "nodeId": node_id,
        "createdAt": iso_now(),
    });
    let _ = fs::write(
        &file_path,
        serde_json::to_string_pretty(&json).unwrap_or_default(),
    );
    NodeIdentity {
        node_id,
        fingerprint,
    }
}

pub fn ensure_agent_pairing_key(root_dir: &Path, force_regenerate: bool) -> String {
    let env_map = load_env_file(root_dir);
    let existing = env_map
        .get("AGENT_PAIRING_KEY")
        .map(String::as_str)
        .or_else(|| std::env::var("AGENT_PAIRING_KEY").ok().as_deref().map(|_| ""))
        .unwrap_or("")
        .trim()
        .to_string();
    let existing = if existing.is_empty() {
        std::env::var("AGENT_PAIRING_KEY")
            .unwrap_or_default()
            .trim()
            .to_string()
    } else {
        existing
    };
    if !existing.is_empty() && !force_regenerate {
        return existing;
    }
    let next = generate_pairing_key();
    let mut map = HashMap::new();
    map.insert("AGENT_PAIRING_KEY".to_string(), next.clone());
    let _ = update_env_values(root_dir, &map);
    next
}

pub fn load_global_config(root_dir: &Path) -> GlobalRuntimeConfig {
    let file_env = load_env_file(root_dir);
    let get = |k: &str| -> Option<String> {
        file_env
            .get(k)
            .cloned()
            .or_else(|| std::env::var(k).ok())
    };
    let agent_port = get("AGENT_PORT")
        .as_deref()
        .and_then(|s| parse_valid_port(s, Some(3456)))
        .unwrap_or(3456);
    let poll_interval_ms = get("STATUS_POLL_INTERVAL_MS")
        .and_then(|s| s.parse::<u64>().ok())
        .map(|n| n.max(3000))
        .unwrap_or(5000);
    let mut theme_map = HashMap::new();
    theme_map.insert("online".to_string(), get("DISCORD_COLOR_ONLINE"));
    theme_map.insert("starting".to_string(), get("DISCORD_COLOR_STARTING"));
    theme_map.insert("closing".to_string(), get("DISCORD_COLOR_CLOSING"));
    theme_map.insert("offline".to_string(), get("DISCORD_COLOR_OFFLINE"));
    theme_map.insert("players".to_string(), get("DISCORD_COLOR_PLAYERS"));
    theme_map.insert("crashed".to_string(), get("DISCORD_COLOR_CRASHED"));
    theme_map.insert("empty".to_string(), get("DISCORD_COLOR_EMPTY"));

    GlobalRuntimeConfig {
        root_dir: root_dir.to_path_buf(),
        profiles_dir: root_dir.join("profiles"),
        crash_logs_dir: root_dir.join("crash-logs"),
        enable_discord_bot: get("ENABLE_DISCORD_BOT").as_deref() == Some("true"),
        discord_token: get("DISCORD_TOKEN").unwrap_or_default(),
        discord_locale: LocaleSetting::normalize(get("DISCORD_LOCALE").as_deref()),
        discord_admin_role_ids: parse_csv_list(get("DISCORD_ADMIN_ROLE_IDS").as_deref()),
        discord_admin_user_ids: parse_csv_list(get("DISCORD_ADMIN_USER_IDS").as_deref()),
        discord_embed_theme: sanitize_discord_embed_theme(&theme_map),
        enable_agent_server: get("ENABLE_AGENT_SERVER").as_deref() != Some("false"),
        agent_host: {
            let h = get("AGENT_HOST").unwrap_or_else(|| "0.0.0.0".to_string());
            let t = h.trim();
            if t.is_empty() {
                "0.0.0.0".to_string()
            } else {
                t.to_string()
            }
        },
        agent_port,
        agent_pairing_key: get("AGENT_PAIRING_KEY")
            .unwrap_or_default()
            .trim()
            .to_string(),
        agent_security_lock: get("AGENT_SECURITY_LOCK").as_deref() == Some("true"),
        agent_tls_enabled: get("AGENT_TLS_ENABLED").as_deref() == Some("true"),
        agent_discord_standby: get("AGENT_DISCORD_STANDBY").as_deref() != Some("false"),
        poll_interval_ms,
        app_locale: LocaleSetting::normalize(get("APP_LOCALE").as_deref()),
        auto_check_updates: get("AUTO_CHECK_UPDATES").as_deref() != Some("false"),
        update_repo: get("UPDATE_REPO")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "QWQOUOT485/game-server-manager".to_string()),
        github_update_token: get("GITHUB_UPDATE_TOKEN")
            .unwrap_or_default()
            .trim()
            .to_string(),
    }
}

fn as_f64(v: Option<&serde_json::Value>, fallback: f64, min: Option<f64>, max: Option<f64>) -> f64 {
    let mut n = match v {
        Some(serde_json::Value::Number(num)) => num.as_f64().unwrap_or(fallback),
        Some(serde_json::Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                fallback
            } else {
                t.parse::<f64>().unwrap_or(fallback)
            }
        }
        _ => fallback,
    };
    if !n.is_finite() {
        n = fallback;
    }
    if let Some(lo) = min {
        if n < lo {
            n = lo;
        }
    }
    if let Some(hi) = max {
        if n > hi {
            n = hi;
        }
    }
    n
}

fn as_opt_trimmed(v: Option<&serde_json::Value>) -> Option<String> {
    v.and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn validate_profile(raw: &serde_json::Value, file_label: &str) -> anyhow::Result<ServerProfile> {
    let obj = raw
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("{file_label}: profile must be a JSON object"))?;
    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !is_valid_profile_id(&id) {
        anyhow::bail!("{file_label}: invalid profile \"id\" (only letters, numbers, -, _)");
    }
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&id)
        .to_string();
    let adapter_str = obj
        .get("adapter")
        .and_then(|v| v.as_str())
        .unwrap_or("generic");
    let adapter = AdapterKind::parse_str(adapter_str)
        .ok_or_else(|| anyhow::anyhow!("{file_label}: unsupported adapter \"{adapter_str}\""))?;

    let launch_obj = obj.get("launch").and_then(|v| v.as_object());
    let network_obj = obj.get("network").and_then(|v| v.as_object());
    let backup_obj = obj.get("backup").and_then(|v| v.as_object());
    let discord_obj = obj.get("discord").and_then(|v| v.as_object());
    let schedules_obj = obj.get("schedules").and_then(|v| v.as_object());
    let steam_obj = obj.get("steamUpdate").and_then(|v| v.as_object());
    let smart_obj = obj.get("smartOps").and_then(|v| v.as_object());
    let pub_obj = obj.get("publicInfo").and_then(|v| v.as_object());

    let port = network_obj
        .and_then(|m| m.get("port"))
        .and_then(|v| match v {
            serde_json::Value::Number(n) => n.as_u64().and_then(|x| {
                if (1..=65535).contains(&x) {
                    Some(x as u16)
                } else {
                    None
                }
            }),
            serde_json::Value::String(s) => parse_valid_port(s, None),
            _ => None,
        })
        .unwrap_or_else(|| adapter.default_port());

    let protocol = match network_obj
        .and_then(|m| m.get("protocol"))
        .and_then(|v| v.as_str())
    {
        Some("udp") => NetworkProtocol::Udp,
        Some("tcp") => NetworkProtocol::Tcp,
        _ => adapter.default_protocol(),
    };

    let host = network_obj
        .and_then(|m| m.get("host"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1")
        .to_string();

    let adapter_options = obj
        .get("adapterOptions")
        .and_then(|v| v.as_object())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();

    let defaults = DiscordChannelNames::defaults_for(&id);
    let discord = discord_obj.map(|d| {
        let ch_names = d.get("channelNames").and_then(|v| v.as_object());
        let name_or = |key: &str, fallback: &str| {
            ch_names
                .and_then(|m| m.get(key))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback)
                .to_string()
        };
        DiscordProfileConfig {
            status_channel_id: Some(
                d.get("statusChannelId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            ),
            announce_channel_id: Some(
                d.get("announceChannelId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            ),
            channel_names: DiscordChannelNames {
                online: name_or("online", &defaults.online),
                starting: name_or("starting", &defaults.starting),
                closing: name_or("closing", &defaults.closing),
                offline: name_or("offline", &defaults.offline),
            },
            notify_on_start: d.get("notifyOnStart").and_then(|v| v.as_bool()) != Some(false),
            notify_on_shutdown: d.get("notifyOnShutdown").and_then(|v| v.as_bool()) != Some(false),
            notify_on_crash: d.get("notifyOnCrash").and_then(|v| v.as_bool()) != Some(false),
        }
    });

    let broadcasts = schedules_obj
        .and_then(|s| s.get("broadcasts"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let m = item.as_object()?;
                    let cron = m.get("cron")?.as_str()?.trim().to_string();
                    let message = m.get("message")?.as_str()?.trim().to_string();
                    if cron.is_empty() || message.is_empty() {
                        None
                    } else {
                        Some(ScheduledBroadcast { cron, message })
                    }
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let schedules = Some(ScheduleConfig {
        auto_save_interval_min: as_f64(
            schedules_obj.and_then(|m| m.get("autoSaveIntervalMin")),
            0.0,
            Some(0.0),
            None,
        )
        .floor() as u64,
        restart_cron: schedules_obj
            .and_then(|m| m.get("restartCron"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
        restart_countdown_sec: as_f64(
            schedules_obj.and_then(|m| m.get("restartCountdownSec")),
            60.0,
            Some(5.0),
            None,
        )
        .floor() as u64,
        restart_message: schedules_obj
            .and_then(|m| m.get("restartMessage"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("排程自動重啟，請盡快下線保存進度")
            .to_string(),
        backup_only_when_online: schedules_obj
            .and_then(|m| m.get("backupOnlyWhenOnline"))
            .and_then(|v| v.as_bool())
            != Some(false),
        broadcasts,
    });

    let quick_commands = match obj.get("quickCommands").and_then(|v| v.as_array()) {
        Some(arr) => Some(sanitize_quick_commands(arr)),
        None => Some(get_default_quick_commands(adapter)),
    };

    let steam_update = steam_obj.map(|s| SteamUpdateConfig {
        enabled: s.get("enabled").and_then(|v| v.as_bool()) == Some(true),
        app_id: s
            .get("appId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
        branch: as_opt_trimmed(s.get("branch")),
        install_dir: as_opt_trimmed(s.get("installDir")),
        backup_before_update: s.get("backupBeforeUpdate").and_then(|v| v.as_bool()) != Some(false),
        validate: Some(s.get("validate").and_then(|v| v.as_bool()) == Some(true)),
        steam_cmd_path: as_opt_trimmed(s.get("steamCmdPath")),
    });

    let smart_ops = smart_obj.map(|s| SmartOpsConfig {
        auto_restart_on_crash: s.get("autoRestartOnCrash").and_then(|v| v.as_bool()) == Some(true),
        max_crash_restarts: as_f64(s.get("maxCrashRestarts"), 3.0, Some(1.0), None).floor()
            as usize,
        crash_window_min: as_f64(s.get("crashWindowMin"), 10.0, Some(1.0), None).floor() as u64,
        idle_shutdown_min: as_f64(s.get("idleShutdownMin"), 0.0, Some(0.0), None).floor() as u64,
        allow_discord_wake_start: s.get("allowDiscordWakeStart").and_then(|v| v.as_bool())
            == Some(true),
        alert_memory_threshold_mb: as_f64(s.get("alertMemoryThresholdMB"), 0.0, Some(0.0), None)
            .floor() as u64,
        alert_latency_threshold_ms: as_f64(
            s.get("alertLatencyThresholdMs"),
            0.0,
            Some(0.0),
            None,
        )
        .floor() as u64,
        alert_disk_min_free_gb: as_f64(s.get("alertDiskMinFreeGB"), 0.0, Some(0.0), None),
    });

    let public_info = pub_obj.map(|p| PublicInfoConfig {
        connect_address: as_opt_trimmed(p.get("connectAddress")),
        modpack_url: as_opt_trimmed(p.get("modpackUrl")),
        modpack_label: as_opt_trimmed(p.get("modpackLabel")),
    });

    Ok(ServerProfile {
        id,
        name,
        adapter,
        enabled: obj.get("enabled").and_then(|v| v.as_bool()) != Some(false),
        public_visible: obj.get("publicVisible").and_then(|v| v.as_bool()) != Some(false),
        launch: LaunchConfig {
            working_dir: launch_obj
                .and_then(|m| m.get("workingDir"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            executable: launch_obj
                .and_then(|m| m.get("executable"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            args: launch_obj
                .and_then(|m| m.get("args"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|x| match x {
                            serde_json::Value::String(s) => s.clone(),
                            other => other.to_string(),
                        })
                        .collect()
                })
                .unwrap_or_default(),
            startup_timeout_sec: as_f64(
                launch_obj.and_then(|m| m.get("startupTimeoutSec")),
                180.0,
                Some(15.0),
                None,
            ) as u64,
            shutdown_timeout_sec: as_f64(
                launch_obj.and_then(|m| m.get("shutdownTimeoutSec")),
                120.0,
                Some(15.0),
                None,
            ) as u64,
        },
        network: NetworkConfig {
            host,
            port,
            protocol,
        },
        adapter_options,
        backup: BackupConfig {
            enabled: backup_obj
                .and_then(|m| m.get("enabled"))
                .and_then(|v| v.as_bool())
                == Some(true),
            source_dirs: backup_obj
                .and_then(|m| m.get("sourceDirs"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
            output_dir: backup_obj
                .and_then(|m| m.get("outputDir"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            max_keep: as_f64(
                backup_obj.and_then(|m| m.get("maxKeep")),
                10.0,
                Some(1.0),
                None,
            )
            .floor() as usize,
            backup_before_shutdown: backup_obj
                .and_then(|m| m.get("backupBeforeShutdown"))
                .and_then(|v| v.as_bool())
                == Some(true),
            cron_schedule: Some(
                backup_obj
                    .and_then(|m| m.get("cronSchedule"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            ),
        },
        discord,
        schedules,
        quick_commands,
        steam_update,
        smart_ops,
        public_info,
    })
}

pub fn load_profiles(profiles_dir: &Path) -> Vec<ServerProfile> {
    if !profiles_dir.exists() {
        let _ = fs::create_dir_all(profiles_dir);
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(profiles_dir) else {
        return Vec::new();
    };
    let mut files: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.ends_with(".json") && !name.ends_with(".example.json"))
        .collect();
    files.sort();

    let mut by_id: HashMap<String, (ServerProfile, bool)> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for file in files {
        let full = profiles_dir.join(&file);
        let Ok(content) = fs::read_to_string(&full) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&content) else {
            tracing::error!("Failed to parse profile JSON {file}");
            continue;
        };
        match validate_profile(&parsed, &file) {
            Ok(profile) => {
                let is_canonical = file == format!("{}.json", profile.id);
                if let Some((_, prev_canon)) = by_id.get(&profile.id) {
                    tracing::warn!("Duplicate profile id \"{}\" found in {file}", profile.id);
                    if !prev_canon && is_canonical {
                        by_id.insert(profile.id.clone(), (profile, is_canonical));
                    }
                } else {
                    order.push(profile.id.clone());
                    by_id.insert(profile.id.clone(), (profile, is_canonical));
                }
            }
            Err(err) => {
                tracing::error!("Failed to validate profile {file}: {err}");
            }
        }
    }

    order
        .into_iter()
        .filter_map(|id| by_id.remove(&id).map(|(p, _)| p))
        .collect()
}

pub fn save_profile(profiles_dir: &Path, profile: &ServerProfile) -> anyhow::Result<ServerProfile> {
    let val = serde_json::to_value(profile)?;
    let validated = validate_profile(&val, &format!("{}.json", profile.id))?;
    fs::create_dir_all(profiles_dir)?;
    let target = profiles_dir.join(format!("{}.json", validated.id));
    let json = format!("{}\n", serde_json::to_string_pretty(&validated)?);
    fs::write(target, json)?;
    Ok(validated)
}

pub fn delete_profile_file(profiles_dir: &Path, profile_id: &str) -> anyhow::Result<bool> {
    if !is_valid_profile_id(profile_id) {
        anyhow::bail!("無效的設定檔 ID: {profile_id}");
    }
    let target = profiles_dir.join(format!("{profile_id}.json"));
    if !is_path_inside(&target, profiles_dir, false) {
        anyhow::bail!("不安全的設定檔路徑: {profile_id}");
    }
    if target.exists() {
        fs::remove_file(target)?;
        return Ok(true);
    }
    Ok(false)
}

pub fn has_real_user_data(dir: &Path) -> bool {
    if dir.join(".env").is_file() {
        return true;
    }
    let profiles_dir = dir.join("profiles");
    if let Ok(entries) = fs::read_dir(&profiles_dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name.ends_with(".json") && !name.ends_with(".example.json") && entry.path().is_file()
            {
                return true;
            }
        }
    }
    false
}

pub fn is_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".gsm-write-probe-{}", std::process::id()));
    if fs::write(&probe, b"ok").is_ok() {
        let _ = fs::remove_file(&probe);
        true
    } else {
        false
    }
}

pub fn resolve_data_root_dir_for_exe(
    exe_dir: Option<&Path>,
    env_override: Option<&str>,
    fallback_app_name: &str,
) -> PathBuf {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(dir) = exe_dir {
        let data_dir = dir.join("gsm-data");
        // Existing gsm-data/ always takes priority over bundled example files beside the executable.
        if data_dir.is_dir() && is_dir_writable(&data_dir) {
            return data_dir;
        }
        // Only reuse the flat executable directory when it holds a real .env or non-example profile JSON.
        if has_real_user_data(dir) && is_dir_writable(dir) {
            return dir.to_path_buf();
        }
        if is_dir_writable(&data_dir) {
            return data_dir;
        }
    }
    std::env::var("APPDATA")
        .map(|a| PathBuf::from(a).join(fallback_app_name))
        .unwrap_or_else(|_| PathBuf::from("gsm-data"))
}

pub fn resolve_data_root_dir(fallback_app_name: &str) -> PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let env_override = std::env::var("GSM_ROOT_DIR").ok();
    resolve_data_root_dir_for_exe(exe_dir.as_deref(), env_override.as_deref(), fallback_app_name)
}

pub fn ensure_data_templates(exe_dir: Option<&Path>, root_dir: &Path) {
    let Some(dir) = exe_dir else {
        return;
    };
    let templates_dir = dir.join("templates");
    let src_profiles = if templates_dir.join("profiles").is_dir() {
        templates_dir.join("profiles")
    } else if dir.join("profiles").is_dir() {
        dir.join("profiles")
    } else {
        return;
    };
    let target_profiles = root_dir.join("profiles");
    if !target_profiles.exists() {
        let _ = fs::create_dir_all(&target_profiles);
        if let Ok(entries) = fs::read_dir(&src_profiles) {
            for entry in entries.filter_map(|e| e.ok()) {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.ends_with(".example.json") && entry.path().is_file() {
                    let _ = fs::copy(entry.path(), target_profiles.join(&name));
                }
            }
        }
    }
    let src_env = if templates_dir.join(".env.example").is_file() {
        templates_dir.join(".env.example")
    } else {
        dir.join(".env.example")
    };
    let target_env = root_dir.join(".env.example");
    if !target_env.exists() && src_env.is_file() {
        let _ = fs::create_dir_all(root_dir);
        let _ = fs::copy(&src_env, &target_env);
    }
}
