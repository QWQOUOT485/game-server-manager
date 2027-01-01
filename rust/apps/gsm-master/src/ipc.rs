use crate::{get_open_at_login, open_in_shell, set_open_at_login, MasterAppState};
use base64::Engine;
use chrono::Local;
use gsm_adapters::{read_minecraft_player_lists, LanDiscoverySnapshot};
use gsm_core::{
    clear_app_runtime_logs, delete_log_file, delete_mod, detect_steamcmd,
    ensure_agent_pairing_key, get_default_quick_commands, import_mods, list_app_runtime_logs,
    list_log_files, list_mods, load_global_config, read_log_file, read_raw_log_file_bytes,
    read_server_properties, resolve_allowed_mod_extensions, resolve_mods_dir,
    sanitize_discord_embed_theme, spawn_zip_or_exe_self_update, toggle_mod, update_env_values,
    write_server_properties, AdapterKind, AppUpdater, BackupConfig, ClearAppLogsResult,
    ConsoleLogEvent, InstallMode, LaunchConfig, Locale, LocaleSetting, NetworkConfig,
    NetworkProtocol, ServerProfile, StopOptions, DEFAULT_APP_LOG_KEEP,
};
use gsm_discord::{
    fetch_discord_bot_profile, update_discord_bot_profile, DiscordBotAppearanceUpdate,
};
use gsm_protocol::parse_remote_server_id;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tauri::{Emitter, State};

fn sanitize_path_segment(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.');
    let clipped: String = trimmed.chars().take(80).collect();
    if clipped.is_empty() || clipped == "." || clipped == ".." {
        fallback.to_string()
    } else {
        clipped
    }
}

fn format_local_log_stamp() -> String {
    Local::now().format("%Y-%m-%d_%H-%M-%S").to_string()
}

fn resolve_pulled_logs_dir(st: &MasterAppState, profile_id: Option<&str>) -> PathBuf {
    let base = st.root_dir.join("remote-logs");
    let Some(pid) = profile_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return base;
    };
    if let Some((nid, rpid)) = parse_remote_server_id(pid) {
        let node_label = st
            .remote_nodes
            .get_node_statuses()
            .into_iter()
            .find(|n| n.id == nid)
            .map(|n| n.name)
            .unwrap_or_else(|| nid.clone());
        return base
            .join(sanitize_path_segment(&node_label, &nid))
            .join(sanitize_path_segment(&rpid, "server"));
    }
    base.join("local").join(sanitize_path_segment(pid, "server"))
}

fn build_pulled_log_filename(raw_name: &str) -> String {
    let base = Path::new(raw_name)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "server.log".to_string());
    let safe = sanitize_path_segment(&base, "server.log");
    if safe.eq_ignore_ascii_case("latest.log") {
        format!("latest_{}.log", format_local_log_stamp())
    } else {
        safe
    }
}

fn build_player_lists_payload(st: &MasterAppState, profile_id: &str) -> Result<serde_json::Value, String> {
    let profile = st
        .manager
        .get_profile(profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let snap = st.manager.get_snapshot(profile_id);
    let lists = if profile.adapter == AdapterKind::Minecraft {
        read_minecraft_player_lists(&profile.launch.working_dir)
    } else {
        Default::default()
    };
    Ok(serde_json::json!({
        "adapter": profile.adapter.as_str(),
        "onlinePlayers": snap.map(|s| s.players).unwrap_or_default(),
        "whitelist": lists.whitelist,
        "ops": lists.ops,
        "banned": lists.banned,
    }))
}

fn build_player_command(action: &str, player_name: &str, reason: Option<&str>) -> Result<String, String> {
    let clean = player_name.replace(['\r', '\n'], "").trim().to_string();
    if clean.is_empty() || clean.contains(char::is_whitespace) {
        return Err("請輸入有效的玩家名稱（不可包含空白）".to_string());
    }
    let clean_reason = reason
        .unwrap_or("")
        .replace(['\r', '\n'], "")
        .trim()
        .to_string();
    match action {
        "kick" => Ok(if clean_reason.is_empty() {
            format!("kick {clean}")
        } else {
            format!("kick {clean} {clean_reason}")
        }),
        "whitelist_add" => Ok(format!("whitelist add {clean}")),
        "whitelist_remove" => Ok(format!("whitelist remove {clean}")),
        "op" => Ok(format!("op {clean}")),
        "deop" => Ok(format!("deop {clean}")),
        "ban" => Ok(if clean_reason.is_empty() {
            format!("ban {clean}")
        } else {
            format!("ban {clean} {clean_reason}")
        }),
        "pardon" => Ok(format!("pardon {clean}")),
        _ => Err(format!("不支援的操作: {action}")),
    }
}

#[tauri::command]
pub fn gsm_get_initial_state(state: State<'_, Arc<MasterAppState>>) -> serde_json::Value {
    serde_json::json!({
        "profiles": state.manager.get_profiles(),
        "snapshots": state.manager.get_snapshots(false),
        "nodes": state.remote_nodes.get_node_statuses(),
        "remoteServers": state.remote_nodes.get_remote_servers(),
        "services": state.get_service_status_payload(),
        "locale": state.get_locale().as_str(),
        "rootDir": state.root_dir,
    })
}

#[tauri::command]
pub fn gsm_get_locale(state: State<'_, Arc<MasterAppState>>) -> String {
    state.get_locale().as_str().to_string()
}

#[tauri::command]
pub fn gsm_set_locale(state: State<'_, Arc<MasterAppState>>, locale: String) -> String {
    let setting = LocaleSetting::normalize(Some(&locale));
    let mut map = HashMap::new();
    map.insert("APP_LOCALE".to_string(), setting.as_str().to_string());
    let _ = update_env_values(&state.root_dir, &map);
    let resolved = setting.resolve(None);
    let auto_discord_locale = if let Ok(mut c) = state.config.write() {
        c.app_locale = setting;
        c.discord_locale == LocaleSetting::Auto
    } else {
        false
    };
    if auto_discord_locale {
        if let Some(bot) = state.get_discord_bot() {
            bot.set_locale(resolved);
        }
    }
    state.refresh_tray();
    resolved.as_str().to_string()
}

#[tauri::command]
pub async fn gsm_get_console_history(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<Vec<ConsoleLogEvent>, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .get_console_history(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    Ok(state.manager.get_console_history(&profile_id))
}

#[tauri::command]
pub async fn gsm_list_backups(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<Vec<gsm_core::BackupRecord>, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .list_backups(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    state.manager.list_backups(&profile_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_get_player_lists(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .get_player_lists(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    build_player_lists_payload(&state, &profile_id)
}

#[tauri::command]
pub async fn gsm_run_player_action(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    action: String,
    player_name: String,
    reason: Option<String>,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .run_player_action(&nid, &rpid, &action, &player_name, reason.as_deref())
            .await
            .map_err(|e| e.to_string());
    }
    let cmd = build_player_command(&action, &player_name, reason.as_deref())?;
    state
        .manager
        .send_command(&profile_id, &cmd)
        .await
        .map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_millis(400)).await;
    build_player_lists_payload(&state, &profile_id)
}

#[tauri::command]
pub fn gsm_get_default_quick_commands(adapter: String) -> Vec<gsm_core::QuickCommandItem> {
    let kind = AdapterKind::parse_str(&adapter).unwrap_or(AdapterKind::Generic);
    get_default_quick_commands(kind)
}

#[tauri::command]
pub fn gsm_get_global_settings(state: State<'_, Arc<MasterAppState>>) -> serde_json::Value {
    let fresh = load_global_config(&state.root_dir);
    let pairing_key = if fresh.agent_pairing_key.is_empty() {
        ensure_agent_pairing_key(&state.root_dir, false)
    } else {
        fresh.agent_pairing_key
    };
    let secret_mc = std::env::var("SECRET_MC_RCON_PASSWORD")
        .or_else(|_| std::env::var("SECRET_COBBLEMON_RCON_PASSWORD"))
        .unwrap_or_default();
    let secret_pw = std::env::var("SECRET_PALWORLD_REST_PASSWORD").unwrap_or_default();
    serde_json::json!({
        "enableAgentServer": fresh.enable_agent_server,
        "agentHost": fresh.agent_host,
        "agentPort": fresh.agent_port,
        "agentPairingKey": pairing_key,
        "agentTlsEnabled": fresh.agent_tls_enabled,
        "enableDiscordBot": fresh.enable_discord_bot,
        "discordToken": fresh.discord_token,
        "discordLocale": fresh.discord_locale.as_str(),
        "discordAdminUserIds": fresh.discord_admin_user_ids.join(","),
        "discordAdminRoleIds": fresh.discord_admin_role_ids.join(","),
        "discordEmbedTheme": fresh.discord_embed_theme,
        "secretMcRcon": secret_mc,
        "secretPalworldRest": secret_pw,
        "appLocale": fresh.app_locale.as_str(),
        "autoCheckUpdates": fresh.auto_check_updates,
        "updateRepo": fresh.update_repo,
        "githubUpdateToken": fresh.github_update_token,
    })
}

#[tauri::command]
pub fn gsm_get_login_item_setting() -> bool {
    get_open_at_login()
}

#[tauri::command]
pub fn gsm_set_login_item_setting(enabled: bool) -> bool {
    set_open_at_login(enabled)
}

#[tauri::command]
pub async fn gsm_start_server(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<gsm_core::ServerSnapshot, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .start_server(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    state
        .manager
        .start_server(&profile_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_stop_server(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    options: Option<StopOptions>,
) -> Result<gsm_core::ServerSnapshot, String> {
    let opts = options.unwrap_or_default();
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .stop_server(&nid, &rpid, opts)
            .await
            .map_err(|e| e.to_string());
    }
    state
        .manager
        .stop_server(&profile_id, opts)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_restart_server(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    options: Option<StopOptions>,
) -> Result<gsm_core::ServerSnapshot, String> {
    let opts = options.unwrap_or_default();
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .restart_server(&nid, &rpid, opts)
            .await
            .map_err(|e| e.to_string());
    }
    state
        .manager
        .restart_server(&profile_id, opts)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_save_world(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<(), String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .save_world(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    state
        .manager
        .save_world(&profile_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_send_command(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    command: String,
) -> Result<(), String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .send_command(&nid, &rpid, &command)
            .await
            .map_err(|e| e.to_string());
    }
    state
        .manager
        .send_command(&profile_id, &command)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_run_quick_command(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    lines: Vec<String>,
) -> Result<usize, String> {
    let clean: Vec<String> = lines
        .into_iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if clean.is_empty() {
        return Ok(0);
    }
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .run_quick_command(&nid, &rpid, clean)
            .await
            .map_err(|e| e.to_string());
    }
    for (i, line) in clean.iter().enumerate() {
        state
            .manager
            .send_command(&profile_id, line)
            .await
            .map_err(|e| e.to_string())?;
        if i + 1 < clean.len() {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }
    Ok(clean.len())
}

#[tauri::command]
pub async fn gsm_broadcast(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    message: String,
) -> Result<(), String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .broadcast(&nid, &rpid, &message)
            .await
            .map_err(|e| e.to_string());
    }
    state
        .manager
        .broadcast(&profile_id, &message)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_create_backup(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<gsm_core::BackupRecord, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .create_backup(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    state
        .manager
        .create_backup(&profile_id, gsm_core::BackupTrigger::Manual)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_delete_backup(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    file_name: String,
) -> Result<bool, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .delete_backup(&nid, &rpid, &file_name)
            .await
            .map_err(|e| e.to_string());
    }
    state
        .manager
        .delete_backup(&profile_id, &file_name)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn gsm_open_folder(
    state: State<'_, Arc<MasterAppState>>,
    target: serde_json::Value,
) -> Result<bool, String> {
    let kind = target.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let pid = target.get("profileId").and_then(|v| v.as_str());
    let resolved = match kind {
        "root" => Some(state.root_dir.clone()),
        "appLogs" => Some(state.app_logs_dir.clone()),
        "remoteLogs" => Some(resolve_pulled_logs_dir(&state, pid)),
        "backups" => {
            let pid = pid.ok_or_else(|| "Missing profileId".to_string())?;
            if parse_remote_server_id(pid).is_some() {
                return Ok(false);
            }
            let prof = state.manager.get_profile(pid);
            prof.and_then(|p| state.manager.backups.resolve_output_dir(&p))
        }
        "mods" => {
            let pid = pid.ok_or_else(|| "Missing profileId".to_string())?;
            if parse_remote_server_id(pid).is_some() {
                return Ok(false);
            }
            state
                .manager
                .get_profile(pid)
                .filter(|p| !p.launch.working_dir.is_empty())
                .map(|p| resolve_mods_dir(&p.launch.working_dir, p.adapter))
        }
        _ => None,
    };
    let Some(dir) = resolved else {
        return Err("不允許開啟未授權的資料夾路徑".to_string());
    };
    let _ = std::fs::create_dir_all(&dir);
    if !dir.is_dir() {
        return Ok(false);
    }
    Ok(open_in_shell(&dir.to_string_lossy()).is_ok())
}

#[tauri::command]
pub fn gsm_open_external_url(url: String) -> Result<bool, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("不允許開啟非 HTTP/HTTPS 協定".to_string());
    }
    open_in_shell(trimmed)?;
    Ok(true)
}

#[tauri::command]
pub async fn gsm_upsert_profile(
    state: State<'_, Arc<MasterAppState>>,
    profile: serde_json::Value,
) -> Result<ServerProfile, String> {
    let id = profile
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Some((nid, rpid)) = parse_remote_server_id(&id) {
        let mut cleaned = profile.clone();
        if let Some(m) = cleaned.as_object_mut() {
            m.remove("_remoteNode");
            m.insert("id".to_string(), serde_json::json!(rpid));
        }
        let parsed = gsm_core::validate_profile(&cleaned, "profile").map_err(|e| e.to_string())?;
        let saved = state
            .remote_nodes
            .upsert_profile(&nid, &parsed)
            .await
            .map_err(|e| e.to_string())?;
        if let Some(bot) = state.get_discord_bot() {
            let sid = saved.id.clone();
            tokio::spawn(async move {
                let _ = bot.sync_profile_channel(&sid, false).await;
            });
        }
        return Ok(saved);
    }
    let parsed = gsm_core::validate_profile(&profile, "profile").map_err(|e| e.to_string())?;
    let saved = state
        .manager
        .upsert_profile(parsed)
        .map_err(|e| e.to_string())?;
    state.scheduler.reload_profiles();
    if let Some(srv) = state.get_agent_server() {
        srv.notify_profiles_changed();
    }
    if let Some(bot) = state.get_discord_bot() {
        let sid = saved.id.clone();
        tokio::spawn(async move {
            let _ = bot.sync_profile_channel(&sid, false).await;
        });
    }
    {
        let mgr = state.manager.clone();
        let sid = saved.id.clone();
        tokio::spawn(async move {
            mgr.poll_single_server(&sid).await;
        });
    }
    state.refresh_tray();
    Ok(saved)
}

#[tauri::command]
pub async fn gsm_delete_profile(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    options: Option<serde_json::Value>,
) -> Result<bool, String> {
    let delete_files = options
        .as_ref()
        .and_then(|o| o.get("deleteFiles"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .delete_profile(&nid, &rpid, delete_files)
            .await
            .map_err(|e| e.to_string());
    }
    let ok = state
        .manager
        .remove_profile(&profile_id, delete_files)
        .map_err(|e| e.to_string())?;
    state.scheduler.reload_profiles();
    if let Some(srv) = state.get_agent_server() {
        srv.notify_profiles_changed();
    }
    state.refresh_tray();
    Ok(ok)
}

#[tauri::command]
pub async fn gsm_test_discord_channel_sync(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<serde_json::Value, String> {
    let Some(bot) = state.get_discord_bot() else {
        let is_en = state.get_locale() == Locale::En;
        return Ok(serde_json::json!({
            "ok": false,
            "error": if is_en {
                "Discord bot is not running. Enable it in Global Settings and configure a valid token first."
            } else {
                "Discord 機器人未啟動，請先到「全域整合設定」啟用並填入有效 Token"
            }
        }));
    };
    let res = bot.sync_profile_channel(&profile_id, true).await;
    Ok(serde_json::to_value(res).unwrap_or_default())
}

#[tauri::command]
pub async fn gsm_update_global_settings(
    state: State<'_, Arc<MasterAppState>>,
    settings: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let get_str = |k: &str| {
        settings
            .get(k)
            .and_then(|v| v.as_str())
            .map(str::to_string)
    };
    let get_bool = |k: &str| settings.get(k).and_then(|v| v.as_bool());
    let mut updates = HashMap::new();
    updates.insert(
        "ENABLE_AGENT_SERVER".to_string(),
        if get_bool("enableAgentServer").unwrap_or(true) {
            "true"
        } else {
            "false"
        }
        .to_string(),
    );
    updates.insert(
        "AGENT_HOST".to_string(),
        get_str("agentHost")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "0.0.0.0".to_string()),
    );
    updates.insert(
        "AGENT_PORT".to_string(),
        settings
            .get("agentPort")
            .and_then(|v| v.as_u64())
            .unwrap_or(3456)
            .to_string(),
    );
    if let Some(pk) = get_str("agentPairingKey") {
        updates.insert("AGENT_PAIRING_KEY".to_string(), pk.trim().to_string());
    }
    if let Some(tls) = get_bool("agentTlsEnabled") {
        updates.insert(
            "AGENT_TLS_ENABLED".to_string(),
            if tls { "true" } else { "false" }.to_string(),
        );
    }
    updates.insert(
        "ENABLE_DISCORD_BOT".to_string(),
        if get_bool("enableDiscordBot").unwrap_or(false) {
            "true"
        } else {
            "false"
        }
        .to_string(),
    );
    updates.insert("DISCORD_TOKEN".to_string(), get_str("discordToken").unwrap_or_default());
    updates.insert(
        "DISCORD_ADMIN_USER_IDS".to_string(),
        get_str("discordAdminUserIds").unwrap_or_default(),
    );
    updates.insert(
        "DISCORD_ADMIN_ROLE_IDS".to_string(),
        get_str("discordAdminRoleIds").unwrap_or_default(),
    );
    let mc_pw = get_str("secretMcRcon").unwrap_or_default();
    updates.insert("SECRET_MC_RCON_PASSWORD".to_string(), mc_pw.clone());
    if std::env::var("SECRET_COBBLEMON_RCON_PASSWORD").is_ok() {
        updates.insert("SECRET_COBBLEMON_RCON_PASSWORD".to_string(), mc_pw);
    }
    updates.insert(
        "SECRET_PALWORLD_REST_PASSWORD".to_string(),
        get_str("secretPalworldRest").unwrap_or_default(),
    );
    if let Some(theme_val) = settings.get("discordEmbedTheme").and_then(|v| v.as_object()) {
        let mut raw_map = HashMap::new();
        for (k, v) in theme_val {
            raw_map.insert(k.clone(), v.as_str().map(str::to_string));
        }
        let t = sanitize_discord_embed_theme(&raw_map);
        updates.insert("DISCORD_COLOR_ONLINE".to_string(), t.online);
        updates.insert("DISCORD_COLOR_STARTING".to_string(), t.starting);
        updates.insert("DISCORD_COLOR_CLOSING".to_string(), t.closing);
        updates.insert("DISCORD_COLOR_OFFLINE".to_string(), t.offline);
        updates.insert("DISCORD_COLOR_PLAYERS".to_string(), t.players);
        updates.insert("DISCORD_COLOR_CRASHED".to_string(), t.crashed);
        updates.insert("DISCORD_COLOR_EMPTY".to_string(), t.empty);
    }
    if let Some(dl) = get_str("discordLocale") {
        updates.insert(
            "DISCORD_LOCALE".to_string(),
            LocaleSetting::normalize(Some(&dl)).as_str().to_string(),
        );
    }
    if let Some(al) = get_str("appLocale") {
        let setting = LocaleSetting::normalize(Some(&al));
        updates.insert("APP_LOCALE".to_string(), setting.as_str().to_string());
        if let Ok(mut c) = state.config.write() {
            c.app_locale = setting;
        }
    }
    if let Some(ac) = get_bool("autoCheckUpdates") {
        updates.insert(
            "AUTO_CHECK_UPDATES".to_string(),
            if ac { "true" } else { "false" }.to_string(),
        );
    }
    if let Some(repo) = get_str("updateRepo") {
        let clean = repo.trim();
        updates.insert(
            "UPDATE_REPO".to_string(),
            if clean.is_empty() {
                "QWQOUOT485/game-server-manager".to_string()
            } else {
                clean.to_string()
            },
        );
    }
    if let Some(gh_tok) = get_str("githubUpdateToken") {
        updates.insert("GITHUB_UPDATE_TOKEN".to_string(), gh_tok.trim().to_string());
    }

    update_env_values(&state.root_dir, &updates).map_err(|e| e.to_string())?;
    state.inner().sync_integrations().await;
    Ok(state.get_service_status_payload())
}

#[tauri::command]
pub fn gsm_regenerate_agent_key(state: State<'_, Arc<MasterAppState>>) -> String {
    let next = ensure_agent_pairing_key(&state.root_dir, true);
    if let Ok(mut c) = state.config.write() {
        c.agent_pairing_key = next.clone();
    }
    if let Some(srv) = state.get_agent_server() {
        srv.set_pairing_key(&next);
    }
    if let Ok(mut sig) = state.active_agent_sig.write() {
        if let Some(ref mut s) = *sig {
            s.pairing_key = next.clone();
        }
    }
    state.refresh_tray();
    next
}

#[tauri::command]
pub async fn gsm_get_discord_bot_profile(
    state: State<'_, Arc<MasterAppState>>,
    token_override: Option<String>,
) -> Result<serde_json::Value, String> {
    let tok = token_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| load_global_config(&state.root_dir).discord_token);
    if tok.trim().is_empty() {
        return Ok(serde_json::json!({ "ok": false, "error": "尚未設定 Discord Bot Token" }));
    }
    Ok(match fetch_discord_bot_profile(&tok).await {
        Ok(profile) => serde_json::json!({ "ok": true, "profile": profile }),
        Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
    })
}

#[tauri::command]
pub async fn gsm_update_discord_bot_profile(
    state: State<'_, Arc<MasterAppState>>,
    update: DiscordBotAppearanceUpdate,
    token_override: Option<String>,
) -> Result<serde_json::Value, String> {
    let tok = token_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| load_global_config(&state.root_dir).discord_token);
    if tok.trim().is_empty() {
        return Ok(serde_json::json!({ "ok": false, "error": "尚未設定 Discord Bot Token" }));
    }
    Ok(match update_discord_bot_profile(&tok, update).await {
        Ok(profile) => serde_json::json!({ "ok": true, "profile": profile }),
        Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
    })
}

#[tauri::command]
pub async fn gsm_pick_image_data_uri(
    state: State<'_, Arc<MasterAppState>>,
) -> Result<serde_json::Value, String> {
    let is_en = state.get_locale() == Locale::En;
    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Select Image")
            .add_filter("Images", &["png", "jpg", "jpeg", "webp", "gif"])
            .pick_file()
    })
    .await
    .ok()
    .flatten();
    let Some(path) = picked else {
        return Ok(serde_json::json!({ "ok": false, "canceled": true }));
    };
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => {
            return Ok(serde_json::json!({
                "ok": false,
                "error": if is_en { "Only PNG, JPG, WEBP, or GIF images are supported." } else { "僅支援 PNG、JPG、WEBP 或 GIF 圖片" }
            }));
        }
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return Ok(serde_json::json!({ "ok": false, "error": "Failed to read image" }));
    };
    if bytes.len() > 8 * 1024 * 1024 {
        return Ok(serde_json::json!({
            "ok": false,
            "error": if is_en { "Image exceeds Discord size limit (max 8 MB)." } else { "圖片大小超過 Discord 限制（上限 8 MB）" }
        }));
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let fname = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    Ok(serde_json::json!({
        "ok": true,
        "fileName": fname,
        "dataUri": format!("data:{mime};base64,{b64}"),
    }))
}

#[tauri::command]
pub async fn gsm_read_server_properties(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .read_server_properties(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    let prof = state
        .manager
        .get_profile(&profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    Ok(serde_json::to_value(read_server_properties(&prof.launch.working_dir)).unwrap_or_default())
}

#[tauri::command]
pub async fn gsm_write_server_properties(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    updates: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .write_server_properties(&nid, &rpid, serde_json::to_value(updates).unwrap_or_default())
            .await
            .map_err(|e| e.to_string());
    }
    let mut prof = state
        .manager
        .get_profile(&profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let res = write_server_properties(&prof.launch.working_dir, &updates)
        .map_err(|e| e.to_string())?;
    let mut synced_port = None;
    if prof.adapter == AdapterKind::Minecraft && res.changed_keys.iter().any(|k| k == "server-port")
    {
        if let Some(p) = updates
            .get("server-port")
            .and_then(|s| gsm_core::parse_valid_port(s, None))
        {
            if p != prof.network.port {
                prof.network.port = p;
                if state.manager.upsert_profile(prof).is_ok() {
                    synced_port = Some(p);
                    state.scheduler.reload_profiles();
                    if let Some(srv) = state.get_agent_server() {
                        srv.notify_profiles_changed();
                    }
                    let mgr = state.manager.clone();
                    let sid = profile_id.clone();
                    tokio::spawn(async move {
                        mgr.poll_single_server(&sid).await;
                    });
                }
            }
        }
    }
    let mut v = serde_json::to_value(res).unwrap_or_default();
    if let (Some(sp), Some(m)) = (synced_port, v.as_object_mut()) {
        m.insert("syncedNetworkPort".to_string(), serde_json::json!(sp));
    }
    Ok(v)
}

#[tauri::command]
pub async fn gsm_list_mods(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .list_mods(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    let prof = state
        .manager
        .get_profile(&profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    Ok(serde_json::to_value(list_mods(&prof.launch.working_dir, prof.adapter)).unwrap_or_default())
}

#[tauri::command]
pub async fn gsm_toggle_mod(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    file_name: String,
    enable: bool,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .toggle_mod(&nid, &rpid, &file_name, enable)
            .await
            .map_err(|e| e.to_string());
    }
    let prof = state
        .manager
        .get_profile(&profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let res = toggle_mod(&prof.launch.working_dir, &file_name, enable, prof.adapter)
        .map_err(|e| e.to_string())?;
    Ok(serde_json::to_value(res).unwrap_or_default())
}

async fn import_or_upload_mods(
    st: &MasterAppState,
    profile_id: &str,
    source_paths: Vec<String>,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(profile_id) {
        let mut imported = Vec::new();
        let mut skipped = Vec::new();
        let mut errors = Vec::new();
        for src in source_paths {
            match st
                .remote_nodes
                .upload_mod(&nid, &rpid, Path::new(&src))
                .await
            {
                Ok(res) => {
                    let fname = res
                        .get("fileName")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&src)
                        .to_string();
                    imported.push(fname);
                }
                Err(err) => {
                    let b = Path::new(&src)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or(src);
                    skipped.push(b);
                    errors.push(err.to_string());
                }
            }
        }
        if imported.is_empty() && !errors.is_empty() {
            return Err(errors[0].clone());
        }
        return Ok(serde_json::json!({
            "imported": imported,
            "skipped": skipped,
            "errors": errors,
            "remote": true,
        }));
    }
    let prof = st
        .manager
        .get_profile(profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let res = import_mods(&prof.launch.working_dir, &source_paths, prof.adapter)
        .map_err(|e| e.to_string())?;
    let mut v = serde_json::to_value(res).unwrap_or_default();
    if let Some(m) = v.as_object_mut() {
        m.insert("errors".to_string(), serde_json::json!([]));
        m.insert("remote".to_string(), serde_json::json!(false));
    }
    Ok(v)
}

#[tauri::command]
pub async fn gsm_import_mods(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    source_paths: Vec<String>,
) -> Result<serde_json::Value, String> {
    import_or_upload_mods(&state, &profile_id, source_paths).await
}

#[tauri::command]
pub async fn gsm_pick_mod_files(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<serde_json::Value, String> {
    let remote = parse_remote_server_id(&profile_id);
    let prof = match remote {
        Some((ref nid, ref rpid)) => state.remote_nodes.get_remote_profile(nid, rpid),
        None => state.manager.get_profile(&profile_id),
    }
    .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let exts = resolve_allowed_mod_extensions(prof.adapter);
    let picked = tokio::task::spawn_blocking(move || {
        let mut dlg = rfd::FileDialog::new().set_title("Select Mod Files");
        if !exts.iter().any(|e| e == "*") {
            let clean: Vec<String> = exts
                .iter()
                .map(|e| e.trim_start_matches('.').to_string())
                .collect();
            let refs: Vec<&str> = clean.iter().map(String::as_str).collect();
            dlg = dlg.add_filter("Mod Files", &refs);
        }
        dlg.pick_files()
    })
    .await
    .ok()
    .flatten();
    let Some(paths) = picked else {
        return Ok(serde_json::json!({
            "canceled": true,
            "imported": [],
            "skipped": [],
            "errors": [],
            "remote": remote.is_some(),
        }));
    };
    let str_paths: Vec<String> = paths
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    let mut res = import_or_upload_mods(&state, &profile_id, str_paths).await?;
    if let Some(m) = res.as_object_mut() {
        m.insert("canceled".to_string(), serde_json::json!(false));
    }
    Ok(res)
}

#[tauri::command]
pub async fn gsm_delete_mod(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    file_name: String,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .delete_mod(&nid, &rpid, &file_name)
            .await
            .map_err(|e| e.to_string());
    }
    let prof = state
        .manager
        .get_profile(&profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let ok = delete_mod(&prof.launch.working_dir, &file_name, prof.adapter)
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": ok }))
}

#[tauri::command]
pub async fn gsm_list_log_files(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .list_log_files(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    let prof = state
        .manager
        .get_profile(&profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let crash_dir = load_global_config(&state.root_dir).crash_logs_dir;
    Ok(serde_json::to_value(list_log_files(&prof.launch.working_dir, Some(&crash_dir)))
        .unwrap_or_default())
}

#[tauri::command]
pub async fn gsm_read_log_file(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    file_path: String,
    opts: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let opts_v = opts.unwrap_or_else(|| serde_json::json!({}));
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .read_log_file(&nid, &rpid, &file_path, opts_v)
            .await
            .map_err(|e| e.to_string());
    }
    let prof = state
        .manager
        .get_profile(&profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let crash_dir = load_global_config(&state.root_dir).crash_logs_dir;
    let allowed = vec![
        PathBuf::from(&prof.launch.working_dir).join("logs"),
        PathBuf::from(&prof.launch.working_dir).join("crash-reports"),
        crash_dir,
    ];
    let errors_only = opts_v
        .get("errorsOnly")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let search = opts_v.get("search").and_then(|v| v.as_str()).unwrap_or("");
    let max_lines = opts_v
        .get("maxLines")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
        .unwrap_or(600);
    let res = read_log_file(&file_path, &allowed, errors_only, Some(search), Some(max_lines))
        .map_err(|e| e.to_string())?;
    Ok(serde_json::to_value(res).unwrap_or_default())
}

#[tauri::command]
pub async fn gsm_download_log_file(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    file_path: String,
    mode: Option<String>,
) -> Result<serde_json::Value, String> {
    let (file_name, bytes) = if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        state
            .remote_nodes
            .download_log_file(&nid, &rpid, &file_path)
            .await
            .map_err(|e| e.to_string())?
    } else {
        let prof = state
            .manager
            .get_profile(&profile_id)
            .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
        let crash_dir = load_global_config(&state.root_dir).crash_logs_dir;
        let allowed = vec![
            PathBuf::from(&prof.launch.working_dir).join("logs"),
            PathBuf::from(&prof.launch.working_dir).join("crash-reports"),
            crash_dir,
        ];
        read_raw_log_file_bytes(&file_path, &allowed).map_err(|e| e.to_string())?
    };

    let safe_name = build_pulled_log_filename(&file_name);
    let mode_str = mode.unwrap_or_else(|| "auto".to_string());
    if mode_str == "saveAs" {
        let def_dir = resolve_pulled_logs_dir(&state, Some(&profile_id));
        let fname_c = safe_name.clone();
        let saved = tokio::task::spawn_blocking(move || {
            rfd::FileDialog::new()
                .set_title("Save Log File")
                .set_directory(&def_dir)
                .set_file_name(&fname_c)
                .save_file()
        })
        .await
        .ok()
        .flatten();
        let Some(out_path) = saved else {
            return Ok(serde_json::json!({ "canceled": true }));
        };
        if let Some(p) = out_path.parent() {
            let _ = std::fs::create_dir_all(p);
        }
        std::fs::write(&out_path, &bytes).map_err(|e| e.to_string())?;
        return Ok(serde_json::json!({
            "canceled": false,
            "savedPath": out_path,
            "dirPath": out_path.parent(),
            "fileName": out_path.file_name().map(|n| n.to_string_lossy().to_string()),
            "sizeBytes": bytes.len(),
        }));
    }
    let dir_path = resolve_pulled_logs_dir(&state, Some(&profile_id));
    std::fs::create_dir_all(&dir_path).map_err(|e| e.to_string())?;
    let out_path = dir_path.join(&safe_name);
    std::fs::write(&out_path, &bytes).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "canceled": false,
        "savedPath": out_path,
        "dirPath": dir_path,
        "fileName": safe_name,
        "sizeBytes": bytes.len(),
    }))
}

#[tauri::command]
pub async fn gsm_pull_latest_log(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    count: Option<u32>,
) -> Result<serde_json::Value, String> {
    let limit = count.unwrap_or(3).clamp(1, 10) as usize;
    let remote = parse_remote_server_id(&profile_id);
    let files_val = if let Some((ref nid, ref rpid)) = remote {
        state
            .remote_nodes
            .list_log_files(nid, rpid)
            .await
            .map_err(|e| e.to_string())?
    } else {
        let prof = state
            .manager
            .get_profile(&profile_id)
            .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
        let crash_dir = load_global_config(&state.root_dir).crash_logs_dir;
        serde_json::to_value(list_log_files(&prof.launch.working_dir, Some(&crash_dir)))
            .unwrap_or_else(|_| serde_json::json!([]))
    };

    let arr = files_val.as_array().cloned().unwrap_or_default();
    let dir_path = resolve_pulled_logs_dir(&state, Some(&profile_id));
    std::fs::create_dir_all(&dir_path).map_err(|e| e.to_string())?;

    let server_logs: Vec<_> = arr
        .iter()
        .filter(|v| v.get("source").and_then(|s| s.as_str()) == Some("logs"))
        .cloned()
        .collect();
    let candidates: Vec<_> = if !server_logs.is_empty() {
        server_logs
    } else {
        arr
    }
    .into_iter()
    .take(limit)
    .collect();

    if !candidates.is_empty() {
        let local_allowed = if remote.is_none() {
            let prof = state.manager.get_profile(&profile_id);
            let crash_dir = load_global_config(&state.root_dir).crash_logs_dir;
            prof.map(|p| {
                vec![
                    PathBuf::from(&p.launch.working_dir).join("logs"),
                    PathBuf::from(&p.launch.working_dir).join("crash-reports"),
                    crash_dir,
                ]
            })
            .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut pulled = Vec::new();
        let mut total_size = 0usize;
        for item in candidates {
            let Some(fp) = item.get("filePath").and_then(|v| v.as_str()) else {
                continue;
            };
            let dl = if let Some((ref nid, ref rpid)) = remote {
                state.remote_nodes.download_log_file(nid, rpid, fp).await
            } else {
                read_raw_log_file_bytes(fp, &local_allowed)
            };
            if let Ok((raw_name, bytes)) = dl {
                let out_name = build_pulled_log_filename(&raw_name);
                let saved = dir_path.join(&out_name);
                if std::fs::write(&saved, &bytes).is_ok() {
                    total_size += bytes.len();
                    pulled.push(serde_json::json!({
                        "savedPath": saved,
                        "fileName": out_name,
                        "sizeBytes": bytes.len(),
                    }));
                }
            }
        }
        if pulled.is_empty() {
            return Err("拉回日誌檔案失敗".to_string());
        }
        return Ok(serde_json::json!({
            "files": pulled,
            "count": pulled.len(),
            "savedPath": pulled[0]["savedPath"],
            "dirPath": dir_path,
            "fileName": pulled[0]["fileName"],
            "sizeBytes": total_size,
            "source": "file",
        }));
    }

    let hist = if let Some((ref nid, ref rpid)) = remote {
        state
            .remote_nodes
            .get_console_history(nid, rpid)
            .await
            .map_err(|e| e.to_string())?
    } else {
        state.manager.get_console_history(&profile_id)
    };
    if hist.is_empty() {
        return Err("目前尚無可拉回的日誌檔案或主控台紀錄".to_string());
    }
    let mut text = String::new();
    for e in &hist {
        text.push_str(&format!("[{}] [{:?}] {}\n", e.timestamp, e.level, e.line));
    }
    let bytes = text.into_bytes();
    let out_name = format!("console_{}.log", format_local_log_stamp());
    let saved = dir_path.join(&out_name);
    std::fs::write(&saved, &bytes).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "files": [{ "savedPath": saved, "fileName": out_name, "sizeBytes": bytes.len() }],
        "count": 1,
        "savedPath": saved,
        "dirPath": dir_path,
        "fileName": out_name,
        "sizeBytes": bytes.len(),
        "source": "console",
    }))
}

#[tauri::command]
pub async fn gsm_delete_log_file(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    file_path: String,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .delete_server_log_file(&nid, &rpid, &file_path)
            .await
            .map_err(|e| e.to_string());
    }
    let prof = state
        .manager
        .get_profile(&profile_id)
        .ok_or_else(|| format!("找不到伺服器設定檔: {profile_id}"))?;
    let crash_dir = load_global_config(&state.root_dir).crash_logs_dir;
    let allowed = vec![
        PathBuf::from(&prof.launch.working_dir).join("logs"),
        PathBuf::from(&prof.launch.working_dir).join("crash-reports"),
        crash_dir,
    ];
    let res = delete_log_file(&file_path, &allowed).map_err(|e| e.to_string())?;
    Ok(serde_json::to_value(res).unwrap_or_default())
}

#[tauri::command]
pub fn gsm_clear_pulled_logs(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: Option<String>,
) -> serde_json::Value {
    let target = resolve_pulled_logs_dir(&state, profile_id.as_deref());
    let mut deleted = 0usize;
    if target.is_dir() {
        for entry in walkdir::WalkDir::new(&target).contents_first(true).into_iter().filter_map(|e| e.ok()) {
            let p = entry.path();
            if p.is_file() {
                let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
                if matches!(ext.as_str(), "log" | "txt" | "gz") && std::fs::remove_file(p).is_ok() {
                    deleted += 1;
                }
            }
        }
    }
    serde_json::json!({ "deletedCount": deleted })
}

#[tauri::command]
pub fn gsm_get_app_logs_info(state: State<'_, Arc<MasterAppState>>) -> serde_json::Value {
    let crash_dir = load_global_config(&state.root_dir).crash_logs_dir;
    let files = list_app_runtime_logs(&state.app_logs_dir, Some(&crash_dir));
    let total_bytes: u64 = files.iter().map(|f| f.size_bytes).sum();
    serde_json::json!({
        "logDir": state.app_logs_dir,
        "maxKeep": DEFAULT_APP_LOG_KEEP,
        "files": files,
        "count": files.len(),
        "totalBytes": total_bytes,
    })
}

#[tauri::command]
pub fn gsm_clear_app_logs(state: State<'_, Arc<MasterAppState>>) -> ClearAppLogsResult {
    let crash_dir = load_global_config(&state.root_dir).crash_logs_dir;
    clear_app_runtime_logs(
        &state.app_logs_dir,
        Some(&state.active_app_log_path),
        Some(&crash_dir),
    )
}

#[tauri::command]
pub async fn gsm_pull_agent_app_logs(
    state: State<'_, Arc<MasterAppState>>,
    node_id: String,
    count: Option<u32>,
) -> Result<serde_json::Value, String> {
    let limit = count.unwrap_or(5).clamp(1, 10) as usize;
    let (_, files) = state
        .remote_nodes
        .list_agent_app_logs(&node_id)
        .await
        .map_err(|e| e.to_string())?;
    let candidates: Vec<_> = files.into_iter().take(limit).collect();
    if candidates.is_empty() {
        return Err("遠端 Agent 目前沒有可拉回的除錯日誌".to_string());
    }
    let node_label = state
        .remote_nodes
        .get_node_statuses()
        .into_iter()
        .find(|n| n.id == node_id)
        .map(|n| n.name)
        .unwrap_or_else(|| node_id.clone());
    let dir_path = state
        .root_dir
        .join("remote-logs")
        .join(sanitize_path_segment(&node_label, &node_id))
        .join("agent-debug");
    std::fs::create_dir_all(&dir_path).map_err(|e| e.to_string())?;
    let mut pulled = Vec::new();
    for f in candidates {
        if let Ok((name, bytes)) = state
            .remote_nodes
            .download_agent_app_log(&node_id, &f.file_path)
            .await
        {
            let out_name = sanitize_path_segment(&name, "agent.log");
            let saved = dir_path.join(&out_name);
            if std::fs::write(&saved, &bytes).is_ok() {
                pulled.push(serde_json::json!({
                    "savedPath": saved,
                    "fileName": out_name,
                    "sizeBytes": bytes.len(),
                }));
            }
        }
    }
    if pulled.is_empty() {
        return Err("拉回遠端 Agent 除錯日誌失敗".to_string());
    }
    Ok(serde_json::json!({
        "count": pulled.len(),
        "dirPath": dir_path,
        "files": pulled,
    }))
}

#[tauri::command]
pub async fn gsm_clear_agent_app_logs(
    state: State<'_, Arc<MasterAppState>>,
    node_id: String,
) -> Result<ClearAppLogsResult, String> {
    state
        .remote_nodes
        .clear_agent_app_logs(&node_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_get_metrics_history(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
    range_hours: Option<u32>,
) -> Result<Vec<gsm_core::MetricsPoint>, String> {
    let rh = if range_hours == Some(24) { 24 } else { 1 };
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        let (metrics, _) = state
            .remote_nodes
            .get_telemetry(&nid, &rpid, rh)
            .await
            .map_err(|e| e.to_string())?;
        return Ok(metrics);
    }
    Ok(state.manager.telemetry.get_metrics_history(&profile_id, rh))
}

#[tauri::command]
pub async fn gsm_get_player_stats(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<Vec<gsm_core::PlayerPlaytimeStats>, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        let (_, stats) = state
            .remote_nodes
            .get_telemetry(&nid, &rpid, 24)
            .await
            .map_err(|e| e.to_string())?;
        return Ok(stats);
    }
    Ok(state.manager.telemetry.get_player_stats(&profile_id, 100))
}

#[tauri::command]
pub async fn gsm_detect_steam_cmd(
    state: State<'_, Arc<MasterAppState>>,
    custom_path: Option<String>,
    profile_id: Option<String>,
) -> Result<serde_json::Value, String> {
    if let Some(pid) = profile_id.as_deref() {
        if let Some((nid, _)) = parse_remote_server_id(pid) {
            return state
                .remote_nodes
                .detect_steamcmd(&nid, custom_path.as_deref())
                .await
                .map_err(|e| e.to_string());
        }
    }
    Ok(serde_json::to_value(detect_steamcmd(&state.root_dir, custom_path.as_deref()))
        .unwrap_or_default())
}

#[tauri::command]
pub async fn gsm_run_steam_update(
    state: State<'_, Arc<MasterAppState>>,
    profile_id: String,
) -> Result<serde_json::Value, String> {
    if let Some((nid, rpid)) = parse_remote_server_id(&profile_id) {
        return state
            .remote_nodes
            .run_steam_update(&nid, &rpid)
            .await
            .map_err(|e| e.to_string());
    }
    let res = state
        .manager
        .run_steam_update(&profile_id)
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::to_value(res).unwrap_or_default())
}

#[tauri::command]
pub fn gsm_get_app_update_state(state: State<'_, Arc<MasterAppState>>) -> serde_json::Value {
    let fresh = load_global_config(&state.root_dir);
    let last = state
        .latest_update_check
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    serde_json::json!({
        "currentVersion": state.app_version,
        "installMode": "portable",
        "lastCheck": last,
        "updateRepo": fresh.update_repo,
        "autoCheckUpdates": fresh.auto_check_updates,
        "hasRunningServers": state.manager.has_running_managed_servers(),
    })
}

#[tauri::command]
pub async fn gsm_check_for_updates(
    state: State<'_, Arc<MasterAppState>>,
) -> Result<serde_json::Value, String> {
    let fresh = load_global_config(&state.root_dir);
    let updater = AppUpdater::new(
        &fresh.update_repo,
        &fresh.github_update_token,
        "GameServerManager",
        Some(state.root_dir.join("data").join("updater-state.json")),
    );
    Ok(match updater
        .check_for_updates(&state.app_version, InstallMode::Portable, true)
        .await
    {
        Ok(res) => {
            if let Ok(mut g) = state.latest_update_check.write() {
                *g = Some(res.clone());
            }
            serde_json::json!({
                "ok": true,
                "result": res,
                "hasRunningServers": state.manager.has_running_managed_servers(),
            })
        }
        Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
    })
}

#[tauri::command]
pub async fn gsm_download_and_install_update(
    state: State<'_, Arc<MasterAppState>>,
) -> Result<serde_json::Value, String> {
    let fresh = load_global_config(&state.root_dir);
    let updater = AppUpdater::new(
        &fresh.update_repo,
        &fresh.github_update_token,
        "GameServerManager",
        Some(state.root_dir.join("data").join("updater-state.json")),
    );
    let cached = state
        .latest_update_check
        .read()
        .ok()
        .and_then(|g| g.clone());
    let check = match cached {
        Some(c) if c.has_update => c,
        _ => match updater
            .check_for_updates(&state.app_version, InstallMode::Portable, true)
            .await
        {
            Ok(c) => c,
            Err(e) => return Ok(serde_json::json!({ "ok": false, "error": e.to_string() })),
        },
    };
    if !check.has_update {
        return Ok(serde_json::json!({ "ok": false, "error": "目前已是最新版本，無需更新" }));
    }
    let work_dir = std::env::temp_dir().join(format!("gsm-master-upd-{}", std::process::id()));
    let app = state.app_handle.clone();
    let downloaded = match updater
        .download_update_asset(&check, &work_dir, move |evt| {
            let _ = app.emit("gsm:updateProgress", evt);
        })
        .await
    {
        Ok(d) => d,
        Err(e) => return Ok(serde_json::json!({ "ok": false, "error": e.to_string() })),
    };

    let lower_name = downloaded.file_name.to_ascii_lowercase();
    if lower_name.ends_with(".exe") || lower_name.ends_with(".zip") {
        if let Ok(exe) = std::env::current_exe() {
            let _ = state.app_handle.emit(
                "gsm:updateProgress",
                serde_json::json!({
                    "stage": "installing",
                    "percent": 100,
                    "transferredBytes": downloaded.size_bytes,
                    "totalBytes": downloaded.size_bytes,
                    "message": "Stopping servers & applying update...",
                }),
            );
            state.is_quitting.store(true, Ordering::SeqCst);
            state.smart_ops.stop();
            state.scheduler.stop();
            state.remote_nodes.stop();
            state.lan_discovery.stop();
            state.manager.stop_monitoring();
            if state.manager.has_running_managed_servers() {
                state.manager.shutdown_all_managed(5).await;
            }
            if let Some(bot) = state.get_discord_bot() {
                bot.stop().await;
            }
            if let Some(srv) = state.get_agent_server() {
                srv.stop().await;
            }
            if let Err(e) = spawn_zip_or_exe_self_update(
                &downloaded.file_path,
                &exe,
                std::process::id(),
                "gsm-last-update.log",
            ) {
                state.is_quitting.store(false, Ordering::SeqCst);
                state.manager.reset_shutting_down();
                state.manager.start_monitoring();
                state.scheduler.start();
                state.smart_ops.start();
                state.remote_nodes.start();
                state.lan_discovery.start();
                state.inner().sync_integrations().await;
                return Ok(serde_json::json!({ "ok": false, "error": e.to_string() }));
            }
            let st = state.inner().clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(350)).await;
                let h = *st.mutex_handle.lock().unwrap_or_else(|e| e.into_inner());
                crate::release_single_instance_mutex(h);
                st.app_handle.exit(0);
            });
            return Ok(serde_json::json!({ "ok": true, "installing": true, "filePath": downloaded.file_path }));
        }
    }
    Ok(serde_json::json!({ "ok": true, "devMode": true, "filePath": downloaded.file_path, "sha256": downloaded.sha256 }))
}

#[tauri::command]
pub fn gsm_skip_update_version(state: State<'_, Arc<MasterAppState>>, version: String) -> bool {
    let fresh = load_global_config(&state.root_dir);
    let u = AppUpdater::new(
        &fresh.update_repo,
        &fresh.github_update_token,
        "GameServerManager",
        Some(state.root_dir.join("data").join("updater-state.json")),
    );
    u.skip_version(&version);
    let clean = version.trim().trim_start_matches(['v', 'V']);
    if let Ok(mut g) = state.latest_update_check.write() {
        if let Some(ref mut cur) = *g {
            if cur.latest_version == clean {
                cur.has_update = false;
                cur.skipped = true;
            }
        }
    }
    true
}

#[tauri::command]
pub fn gsm_get_lan_discovery(state: State<'_, Arc<MasterAppState>>) -> LanDiscoverySnapshot {
    state.lan_discovery.get_snapshot()
}

#[tauri::command]
pub async fn gsm_scan_lan_subnet(
    state: State<'_, Arc<MasterAppState>>,
    ports: Option<Vec<u16>>,
) -> Result<LanDiscoverySnapshot, String> {
    Ok(state.lan_discovery.scan_subnet(ports).await)
}

#[tauri::command]
pub async fn gsm_probe_lan_host(
    state: State<'_, Arc<MasterAppState>>,
    host: String,
    port: Option<u16>,
) -> Result<serde_json::Value, String> {
    let res = state
        .lan_discovery
        .probe_host(&host, port.unwrap_or(25565))
        .await;
    Ok(serde_json::to_value(res).unwrap_or_default())
}

#[tauri::command]
pub fn gsm_get_nodes(state: State<'_, Arc<MasterAppState>>) -> serde_json::Value {
    serde_json::json!({
        "nodes": state.remote_nodes.get_node_statuses(),
        "remoteServers": state.remote_nodes.get_remote_servers(),
    })
}

#[tauri::command]
pub async fn gsm_add_node(
    state: State<'_, Arc<MasterAppState>>,
    payload: serde_json::Value,
) -> Result<gsm_protocol::RemoteNodeStatus, String> {
    let name = payload
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let host = payload
        .get("host")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let port = payload
        .get("port")
        .and_then(|v| v.as_u64())
        .map(|p| p as u16);
    let key = payload
        .get("pairingKey")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    state
        .remote_nodes
        .add_node(name, host, port, key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn gsm_disconnect_node(state: State<'_, Arc<MasterAppState>>, node_id: String) -> bool {
    state.remote_nodes.disconnect_node(&node_id)
}

#[tauri::command]
pub fn gsm_remove_node(state: State<'_, Arc<MasterAppState>>, node_id: String) -> bool {
    state.remote_nodes.remove_node(&node_id)
}

#[tauri::command]
pub async fn gsm_reconnect_node(state: State<'_, Arc<MasterAppState>>, node_id: String) -> Result<bool, String> {
    state.remote_nodes.reconnect_node(&node_id);
    Ok(true)
}

#[tauri::command]
pub async fn gsm_shutdown_all_on_node(
    state: State<'_, Arc<MasterAppState>>,
    node_id: String,
    countdown_sec: Option<u64>,
) -> Result<(), String> {
    state
        .remote_nodes
        .shutdown_all_on_node(&node_id, countdown_sec.unwrap_or(10))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_shutdown_all_nodes(
    state: State<'_, Arc<MasterAppState>>,
    countdown_sec: Option<u64>,
) -> Result<(), String> {
    state
        .remote_nodes
        .shutdown_all_nodes(countdown_sec.unwrap_or(10))
        .await;
    Ok(())
}

#[tauri::command]
pub async fn gsm_import_lan_server(
    state: State<'_, Arc<MasterAppState>>,
    target: serde_json::Value,
) -> Result<ServerProfile, String> {
    let host = target
        .get("host")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if host.is_empty() {
        return Err("無效的遠端主機位址".to_string());
    }
    let port = target
        .get("port")
        .and_then(|v| v.as_u64())
        .map(|p| p as u16)
        .unwrap_or(25565);
    if port == 0 {
        return Err("無效的連接埠".to_string());
    }
    let slug: String = host
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let slug = slug.trim_matches('-').to_string();
    let id = format!(
        "lan-{}-{port}",
        if slug.is_empty() { "remote" } else { &slug }
    );
    let adapter = target
        .get("adapter")
        .and_then(|v| v.as_str())
        .and_then(AdapterKind::parse_str)
        .unwrap_or(AdapterKind::Minecraft);
    let display_name = target
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{host}:{port}"));
    let prof = ServerProfile {
        id,
        name: display_name,
        adapter,
        enabled: true,
        public_visible: false,
        launch: LaunchConfig {
            working_dir: String::new(),
            executable: String::new(),
            args: Vec::new(),
            startup_timeout_sec: 180,
            shutdown_timeout_sec: 120,
        },
        network: NetworkConfig {
            host: host.to_string(),
            port,
            protocol: NetworkProtocol::Tcp,
        },
        adapter_options: HashMap::new(),
        backup: BackupConfig {
            max_keep: 5,
            ..Default::default()
        },
        discord: None,
        schedules: None,
        quick_commands: None,
        steam_update: None,
        smart_ops: None,
        public_info: None,
    };
    let saved = state
        .manager
        .upsert_profile(prof)
        .map_err(|e| e.to_string())?;
    state.scheduler.reload_profiles();
    if let Some(srv) = state.get_agent_server() {
        srv.notify_profiles_changed();
    }
    {
        let mgr = state.manager.clone();
        let sid = saved.id.clone();
        tokio::spawn(async move {
            mgr.poll_single_server(&sid).await;
        });
    }
    state.refresh_tray();
    Ok(saved)
}

#[tauri::command]
pub async fn gsm_window_ready(
    window: tauri::Window,
    state: State<'_, Arc<MasterAppState>>,
) -> Result<(), String> {
    if !state.window_revealed.swap(true, Ordering::SeqCst) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub async fn gsm_window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_window_toggle_maximize(window: tauri::Window) -> Result<bool, String> {
    let currently = window.is_maximized().map_err(|e| e.to_string())?;
    if currently {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    let next = window.is_maximized().unwrap_or(!currently);
    let _ = window.emit("gsm:windowState", serde_json::json!({ "maximized": next }));
    Ok(next)
}

#[tauri::command]
pub async fn gsm_window_is_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_window_close(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_window_start_drag(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_window_start_resize(
    window: tauri::Window,
    direction: String,
) -> Result<(), String> {
    let dir = match direction.trim().to_ascii_lowercase().as_str() {
        "n" => tauri_runtime::ResizeDirection::North,
        "s" => tauri_runtime::ResizeDirection::South,
        "e" => tauri_runtime::ResizeDirection::East,
        "w" => tauri_runtime::ResizeDirection::West,
        "ne" => tauri_runtime::ResizeDirection::NorthEast,
        "nw" => tauri_runtime::ResizeDirection::NorthWest,
        "se" => tauri_runtime::ResizeDirection::SouthEast,
        "sw" => tauri_runtime::ResizeDirection::SouthWest,
        other => return Err(format!("Unsupported resize direction: {other}")),
    };
    window
        .start_resize_dragging(dir)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gsm_window_set_zoom(
    window: tauri::WebviewWindow,
    scale: f64,
) -> Result<f64, String> {
    let clamped = if scale.is_finite() {
        scale.clamp(0.75, 1.50)
    } else {
        1.0
    };
    window.set_zoom(clamped).map_err(|e| e.to_string())?;
    Ok(clamped)
}
