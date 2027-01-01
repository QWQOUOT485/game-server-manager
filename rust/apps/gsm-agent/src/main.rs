#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use gsm_adapters::{
    create_default_adapters, get_local_hostname, get_local_ipv4_interfaces, LanDiscoveryConfig,
    LanDiscoveryService, LanPeerServerSummary,
};
use gsm_core::{
    cleanup_stale_update_work_dirs, clear_app_runtime_logs, ensure_agent_pairing_key,
    ensure_data_templates, ensure_node_identity, list_app_runtime_logs, load_global_config,
    resolve_data_root_dir, set_global_secret_cipher, spawn_zip_or_exe_self_update,
    update_env_values, AdapterKind, AppRuntimeLogger, AppUpdater, BackupConfig,
    DiscordChannelNames, DiscordProfileConfig, GlobalRuntimeConfig, InstallMode, Locale,
    LocaleSetting, Scheduler, ServerLifecycleState, ServerManager, ServerProfile, SmartOpsGuard,
    StopOptions, UpdateCheckResult, WindowsDpapiCipher, DEFAULT_APP_LOG_KEEP,
};
use gsm_discord::{
    AgentDiscordStandbyController, AgentDiscordSyncInput, DiscordBotService,
};
use gsm_protocol::{ensure_rustls_ring_provider, AgentServer, AgentServerOptions, NodeRole};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tokio::sync::Mutex as AsyncMutex;

const AGENT_UPDATE_LOG_FILE: &str = "gsm-last-update-agent.log";
const WAKE_EVENT_NAME: &str = "Local\\GSM_Agent_Tauri_WakeEvent";
const RUN_REG_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE_NAME: &str = "GSM Agent";

#[cfg(windows)]
fn signal_wake_event(name: &str) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenEventW, SetEvent};
    const EVENT_MODIFY_STATE: u32 = 0x0002;
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let handle = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, wide.as_ptr()) };
    if !handle.is_null() {
        unsafe {
            SetEvent(handle);
            CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
fn signal_wake_event(_name: &str) {}

#[cfg(windows)]
fn spawn_wake_listener(name: &'static str, app_handle: AppHandle) {
    std::thread::spawn(move || {
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::{CreateEventW, WaitForSingleObject, INFINITE};
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe { CreateEventW(std::ptr::null(), 0, 0, wide.as_ptr()) };
        if handle.is_null() {
            return;
        }
        loop {
            let res = unsafe { WaitForSingleObject(handle, INFINITE) };
            if res == WAIT_OBJECT_0 {
                show_main_window(&app_handle);
            } else {
                break;
            }
        }
    });
}

#[cfg(not(windows))]
fn spawn_wake_listener(_name: &'static str, _app_handle: AppHandle) {}

#[cfg(windows)]
fn acquire_single_instance_mutex(name: &str) -> Option<isize> {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) };
    if handle.is_null() {
        return None;
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(handle);
        }
        return None;
    }
    Some(handle as isize)
}

#[cfg(not(windows))]
fn acquire_single_instance_mutex(_name: &str) -> Option<isize> {
    Some(1)
}

#[cfg(windows)]
fn release_single_instance_mutex(handle: isize) {
    if handle != 0 {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(handle as _);
        }
    }
}

#[cfg(not(windows))]
fn release_single_instance_mutex(_handle: isize) {}

#[cfg(windows)]
fn get_open_at_login() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(RUN_REG_KEY)
        .and_then(|k| k.get_value::<String, _>(RUN_VALUE_NAME))
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn get_open_at_login() -> bool {
    false
}

#[cfg(windows)]
fn set_open_at_login(enabled: bool) -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok((key, _)) = hkcu.create_subkey(RUN_REG_KEY) {
        if enabled {
            if let Ok(exe) = std::env::current_exe() {
                let val = format!("\"{}\"", exe.to_string_lossy());
                let _ = key.set_value(RUN_VALUE_NAME, &val);
            }
        } else {
            let _ = key.delete_value(RUN_VALUE_NAME);
        }
    }
    get_open_at_login()
}

#[cfg(not(windows))]
fn set_open_at_login(_enabled: bool) -> bool {
    false
}

fn open_in_shell(target: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let trimmed = target.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            std::process::Command::new("rundll32.exe")
                .args(["url.dll,FileProtocolHandler", trimmed])
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            std::process::Command::new("explorer.exe")
                .arg(trimmed)
                .spawn()
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = target;
        Ok(())
    }
}

struct AgentAppState {
    root_dir: PathBuf,
    app_logs_dir: PathBuf,
    active_app_log_path: PathBuf,
    app_version: String,
    fingerprint: String,
    config: Arc<RwLock<GlobalRuntimeConfig>>,
    manager: Arc<ServerManager>,
    scheduler: Arc<Scheduler>,
    smart_ops: Arc<SmartOpsGuard>,
    lan_discovery: Arc<LanDiscoveryService>,
    agent_server: RwLock<Arc<AgentServer>>,
    agent_server_error: RwLock<Option<String>>,
    bot_slot: Arc<Mutex<Option<Arc<DiscordBotService>>>>,
    discord_controller: Arc<AgentDiscordStandbyController>,
    updater: Mutex<AppUpdater>,
    latest_update_check: RwLock<Option<UpdateCheckResult>>,
    tls_lock: AsyncMutex<()>,
    is_quitting: AtomicBool,
    quit_prompt_in_flight: AtomicBool,
    window_revealed: AtomicBool,
    mutex_handle: Mutex<isize>,
    app_handle: AppHandle,
}

impl AgentAppState {
    fn get_locale(&self) -> Locale {
        self.config
            .read()
            .map(|c| c.app_locale.resolve(None))
            .unwrap_or(Locale::ZhTw)
    }

    fn current_server(&self) -> Arc<AgentServer> {
        self.agent_server
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn get_ui_state(&self) -> serde_json::Value {
        let cfg = self.config.read().unwrap_or_else(|e| e.into_inner()).clone();
        let st = self.current_server().get_status();
        let app_log_files = list_app_runtime_logs(&self.app_logs_dir, Some(&cfg.crash_logs_dir));
        let total_bytes: u64 = app_log_files.iter().map(|f| f.size_bytes).sum();
        let local_ips: Vec<String> = get_local_ipv4_interfaces()
            .into_iter()
            .map(|i| i.address)
            .collect();
        serde_json::json!({
            "appVersion": self.app_version,
            "hostname": get_local_hostname(),
            "localIps": local_ips,
            "agentPort": st.port,
            "agentRunning": st.running,
            "agentError": self.agent_server_error.read().unwrap_or_else(|e| e.into_inner()).clone(),
            "connectedClients": st.connected_clients,
            "pairingKey": cfg.agent_pairing_key,
            "fingerprint": self.fingerprint,
            "securityLock": cfg.agent_security_lock,
            "tlsEnabled": st.tls_enabled,
            "tlsFingerprint": st.tls_fingerprint.unwrap_or_default(),
            "locale": self.get_locale().as_str(),
            "profiles": self.manager.get_profiles(),
            "snapshots": self.manager.get_snapshots(false),
            "openAtLogin": get_open_at_login(),
            "updateCheck": *self.latest_update_check.read().unwrap_or_else(|e| e.into_inner()),
            "discord": self.discord_controller.get_state(),
            "discordSettings": {
                "enabled": cfg.enable_discord_bot,
                "token": cfg.discord_token,
                "locale": cfg.discord_locale.as_str(),
                "adminUserIds": cfg.discord_admin_user_ids.join(","),
                "adminRoleIds": cfg.discord_admin_role_ids.join(","),
                "standby": cfg.agent_discord_standby,
            },
            "appLogs": {
                "count": app_log_files.len(),
                "totalBytes": total_bytes,
                "maxKeep": DEFAULT_APP_LOG_KEEP,
            }
        })
    }

    fn emit_state(&self) {
        let _ = self.app_handle.emit("agent:stateUpdated", self.get_ui_state());
        self.refresh_tray();
    }

    fn refresh_tray(&self) {
        if let Some(tray) = self.app_handle.tray_by_id("main-tray") {
            let is_en = self.get_locale() == Locale::En;
            let st = self.current_server().get_status();
            let snaps = self.manager.get_snapshots(false);
            let online = snaps
                .iter()
                .filter(|s| s.state == ServerLifecycleState::Online)
                .count();
            let tip = if is_en {
                format!(
                    "GSM Agent ({online}/{} running · {} client(s))",
                    snaps.len(),
                    st.connected_clients
                )
            } else {
                format!(
                    "GSM 接收器節點 ({online}/{} 運行中 · {} 個主控連線)",
                    snaps.len(),
                    st.connected_clients
                )
            };
            let _ = tray.set_tooltip(Some(tip));
        }
    }

    fn build_agent_server(self: &Arc<Self>, tls_enabled: bool) -> Arc<AgentServer> {
        let cfg = self.config.read().unwrap_or_else(|e| e.into_inner()).clone();
        let st_clients = self.clone();
        let st_profs = self.clone();
        AgentServer::new(
            self.manager.clone(),
            AgentServerOptions {
                host: cfg.agent_host,
                port: cfg.agent_port,
                pairing_key: cfg.agent_pairing_key,
                role: NodeRole::Agent,
                app_version: self.app_version.clone(),
                root_dir: self.root_dir.clone(),
                crash_logs_dir: Some(cfg.crash_logs_dir),
                app_logs_dir: Some(self.app_logs_dir.clone()),
                active_app_log_path: Some(self.active_app_log_path.clone()),
                fingerprint: Some(self.fingerprint.clone()),
                security_lock: cfg.agent_security_lock,
                allow_legacy_bearer: false,
                tls_enabled,
                tls_cert_pem: None,
                tls_key_pem: None,
                remote_node_manager: None,
                on_clients_change: Some(Arc::new(move |_cnt| {
                    if st_clients.is_quitting.load(Ordering::SeqCst) {
                        return;
                    }
                    let sc = st_clients.clone();
                    tokio::spawn(async move {
                        sc.sync_discord(false, false).await;
                    });
                    st_clients.emit_state();
                })),
                on_profiles_changed: Some(Arc::new(move || {
                    st_profs.scheduler.reload_profiles();
                    st_profs.emit_state();
                })),
            },
        )
    }

    async fn sync_discord(&self, immediate: bool, force_restart: bool) {
        let cfg = self.config.read().unwrap_or_else(|e| e.into_inner()).clone();
        let connected = self.current_server().get_status().connected_clients;
        self.discord_controller
            .sync(AgentDiscordSyncInput {
                enabled: cfg.enable_discord_bot,
                has_token: !cfg.discord_token.trim().is_empty(),
                standby_enabled: cfg.agent_discord_standby,
                connected_clients: connected,
                immediate,
                force_restart,
            })
            .await;
    }

    async fn handle_safe_quit(self: &Arc<Self>) {
        if self.is_quitting.load(Ordering::SeqCst)
            || self.quit_prompt_in_flight.swap(true, Ordering::SeqCst)
        {
            return;
        }
        let has_running = self.manager.has_running_managed_servers();
        if has_running {
            show_main_window(&self.app_handle);
            let is_en = self.get_locale() == Locale::En;
            let choice = tokio::task::spawn_blocking(move || {
                rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Warning)
                    .set_title(if is_en {
                        "Servers Still Running"
                    } else {
                        "尚有伺服器正在運行"
                    })
                    .set_description(if is_en {
                        "Local game servers are currently running. Save & stop them before exiting?"
                    } else {
                        "偵測到本機仍有遊戲伺服器運行中。\n選擇「是」安全存檔關服後離開，「否」取消並繼續運行。"
                    })
                    .set_buttons(rfd::MessageButtons::YesNo)
                    .show()
            })
            .await
            .unwrap_or(rfd::MessageDialogResult::No);
            if choice != rfd::MessageDialogResult::Yes {
                self.quit_prompt_in_flight.store(false, Ordering::SeqCst);
                return;
            }
            self.manager.shutdown_all_managed(10).await;
        }
        self.is_quitting.store(true, Ordering::SeqCst);
        self.smart_ops.stop();
        self.scheduler.stop();
        self.lan_discovery.stop();
        self.manager.stop_monitoring();
        self.current_server().stop().await;
        self.discord_controller.stop_all().await;
        let h = *self.mutex_handle.lock().unwrap_or_else(|e| e.into_inner());
        release_single_instance_mutex(h);
        self.app_handle.exit(0);
    }
}

fn show_main_window(app: &AppHandle) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = app_clone.get_webview_window("main") {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_always_on_top(true);
            let _ = win.set_always_on_top(false);
            let _ = win.set_focus();
        }
    });
}

#[tauri::command]
fn agent_get_state(state: State<'_, Arc<AgentAppState>>) -> serde_json::Value {
    state.get_ui_state()
}

#[tauri::command]
fn agent_copy_key(state: State<'_, Arc<AgentAppState>>) -> bool {
    let key = state
        .config
        .read()
        .map(|c| c.agent_pairing_key.clone())
        .unwrap_or_default();
    if let Ok(mut cb) = arboard::Clipboard::new() {
        return cb.set_text(key).is_ok();
    }
    false
}

#[tauri::command]
fn agent_regenerate_key(state: State<'_, Arc<AgentAppState>>) -> serde_json::Value {
    let next = ensure_agent_pairing_key(&state.root_dir, true);
    if let Ok(mut c) = state.config.write() {
        c.agent_pairing_key = next.clone();
    }
    state.current_server().set_pairing_key(&next);
    state.refresh_tray();
    state.get_ui_state()
}

#[tauri::command]
fn agent_set_open_at_login(enabled: bool) -> bool {
    set_open_at_login(enabled)
}

#[tauri::command]
fn agent_set_security_lock(state: State<'_, Arc<AgentAppState>>, enabled: bool) -> bool {
    let mut map = HashMap::new();
    map.insert(
        "AGENT_SECURITY_LOCK".to_string(),
        if enabled { "true" } else { "false" }.to_string(),
    );
    let _ = update_env_values(&state.root_dir, &map);
    if let Ok(mut c) = state.config.write() {
        c.agent_security_lock = enabled;
    }
    state.current_server().set_security_lock(enabled);
    state.emit_state();
    enabled
}

#[tauri::command]
async fn agent_set_tls_enabled(
    state: State<'_, Arc<AgentAppState>>,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    let _guard = state.tls_lock.lock().await;
    let prev_tls = state
        .config
        .read()
        .map(|c| c.agent_tls_enabled)
        .unwrap_or(false);
    let old_srv = state.current_server();
    old_srv.stop().await;

    let next_srv = state.inner().build_agent_server(enabled);
    if let Err(err) = next_srv.start().await {
        // Rollback to previous TLS mode
        let fallback = state.inner().build_agent_server(prev_tls);
        let _ = fallback.start().await;
        if let Ok(mut g) = state.agent_server.write() {
            *g = fallback;
        }
        return Err(err.to_string());
    }
    if let Ok(mut g) = state.agent_server.write() {
        *g = next_srv;
    }
    if let Ok(mut e) = state.agent_server_error.write() {
        *e = None;
    }
    if let Ok(mut c) = state.config.write() {
        c.agent_tls_enabled = enabled;
    }
    let mut map = HashMap::new();
    map.insert(
        "AGENT_TLS_ENABLED".to_string(),
        if enabled { "true" } else { "false" }.to_string(),
    );
    let _ = update_env_values(&state.root_dir, &map);
    state.sync_discord(false, false).await;
    state.emit_state();
    Ok(state.get_ui_state())
}

#[tauri::command]
fn agent_copy_tls_fingerprint(state: State<'_, Arc<AgentAppState>>) -> bool {
    let fp = state
        .current_server()
        .get_status()
        .tls_fingerprint
        .unwrap_or_default();
    if fp.is_empty() {
        return false;
    }
    if let Ok(mut cb) = arboard::Clipboard::new() {
        return cb.set_text(fp).is_ok();
    }
    false
}

#[tauri::command]
fn agent_set_locale(state: State<'_, Arc<AgentAppState>>, locale: String) -> String {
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
        if let Some(bot) = state.bot_slot.lock().ok().and_then(|g| g.clone()) {
            bot.set_locale(resolved);
        }
    }
    if let Some(win) = state.app_handle.get_webview_window("main") {
        let _ = win.set_title(if resolved == Locale::En {
            "GSM Agent Node"
        } else {
            "GSM 接收器節點"
        });
    }
    state.emit_state();
    resolved.as_str().to_string()
}

#[tauri::command]
async fn agent_start_server(
    state: State<'_, Arc<AgentAppState>>,
    id: String,
) -> Result<gsm_core::ServerSnapshot, String> {
    state.manager.start_server(&id).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_stop_server(
    state: State<'_, Arc<AgentAppState>>,
    id: String,
) -> Result<gsm_core::ServerSnapshot, String> {
    state
        .manager
        .stop_server(&id, StopOptions::default())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_restart_server(
    state: State<'_, Arc<AgentAppState>>,
    id: String,
) -> Result<gsm_core::ServerSnapshot, String> {
    state
        .manager
        .restart_server(&id, StopOptions::default())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_save_world(state: State<'_, Arc<AgentAppState>>, id: String) -> Result<(), String> {
    state.manager.save_world(&id).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_pick_folder() -> String {
    tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .pick_folder()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
async fn agent_pick_file() -> String {
    tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .pick_file()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
fn agent_upsert_profile(
    state: State<'_, Arc<AgentAppState>>,
    profile: serde_json::Value,
) -> Result<ServerProfile, String> {
    let id = profile
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if id.is_empty() {
        return Err("Missing profile id".to_string());
    }
    let existing = state.manager.get_profile(&id);
    let default_backup_dir = state
        .root_dir
        .join("backups")
        .join(&id)
        .to_string_lossy()
        .to_string();
    let adapter = profile
        .get("adapter")
        .and_then(|v| v.as_str())
        .and_then(AdapterKind::parse_str)
        .or_else(|| existing.as_ref().map(|p| p.adapter))
        .unwrap_or(AdapterKind::Minecraft);

    let launch_obj = profile.get("launch");
    let net_obj = profile.get("network");
    let dc_obj = profile.get("discord");

    let args: Vec<String> = launch_obj
        .and_then(|l| l.get("args"))
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .or_else(|| existing.as_ref().map(|p| p.launch.args.clone()))
        .unwrap_or_default();

    let next_status_ch = dc_obj
        .and_then(|d| d.get("statusChannelId"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .or_else(|| {
            existing
                .as_ref()
                .and_then(|p| p.discord.as_ref()?.status_channel_id.clone())
        })
        .unwrap_or_default();
    let next_ann_ch = dc_obj
        .and_then(|d| d.get("announceChannelId"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .or_else(|| {
            existing
                .as_ref()
                .and_then(|p| p.discord.as_ref()?.announce_channel_id.clone())
        })
        .unwrap_or_default();

    let discord = if existing.as_ref().and_then(|p| p.discord.as_ref()).is_some()
        || !next_status_ch.is_empty()
        || !next_ann_ch.is_empty()
    {
        let ex_dc = existing.as_ref().and_then(|p| p.discord.as_ref());
        Some(DiscordProfileConfig {
            status_channel_id: Some(next_status_ch),
            announce_channel_id: Some(next_ann_ch),
            channel_names: ex_dc
                .map(|d| d.channel_names.clone())
                .unwrap_or_else(|| DiscordChannelNames::defaults_for(&id)),
            notify_on_start: ex_dc.map(|d| d.notify_on_start).unwrap_or(true),
            notify_on_shutdown: ex_dc.map(|d| d.notify_on_shutdown).unwrap_or(true),
            notify_on_crash: ex_dc.map(|d| d.notify_on_crash).unwrap_or(true),
        })
    } else {
        None
    };

    let backup = existing
        .as_ref()
        .map(|p| {
            let mut b = p.backup.clone();
            if b.output_dir.trim().is_empty() {
                b.output_dir = default_backup_dir.clone();
            }
            b
        })
        .unwrap_or_else(|| {
            if adapter == AdapterKind::Minecraft {
                BackupConfig {
                    enabled: true,
                    source_dirs: vec!["world".to_string()],
                    output_dir: default_backup_dir.clone(),
                    max_keep: 10,
                    backup_before_shutdown: false,
                    cron_schedule: Some(String::new()),
                }
            } else {
                BackupConfig {
                    output_dir: default_backup_dir.clone(),
                    ..Default::default()
                }
            }
        });

    let next_profile = ServerProfile {
        id: id.clone(),
        name: profile
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&id)
            .to_string(),
        adapter,
        enabled: existing.as_ref().map(|p| p.enabled).unwrap_or(true),
        public_visible: existing.as_ref().map(|p| p.public_visible).unwrap_or(true),
        launch: gsm_core::LaunchConfig {
            working_dir: launch_obj
                .and_then(|l| l.get("workingDir"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string(),
            executable: launch_obj
                .and_then(|l| l.get("executable"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string(),
            args,
            startup_timeout_sec: existing
                .as_ref()
                .map(|p| p.launch.startup_timeout_sec)
                .unwrap_or(300),
            shutdown_timeout_sec: existing
                .as_ref()
                .map(|p| p.launch.shutdown_timeout_sec)
                .unwrap_or(180),
        },
        network: gsm_core::NetworkConfig {
            host: net_obj
                .and_then(|n| n.get("host"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| existing.as_ref().map(|p| p.network.host.as_str()))
                .unwrap_or("127.0.0.1")
                .to_string(),
            port: net_obj
                .and_then(|n| n.get("port"))
                .and_then(|v| v.as_u64())
                .map(|p| p.clamp(1, 65535) as u16)
                .or_else(|| existing.as_ref().map(|p| p.network.port))
                .unwrap_or(adapter.default_port()),
            protocol: match net_obj.and_then(|n| n.get("protocol")).and_then(|v| v.as_str()) {
                Some("udp") => gsm_core::NetworkProtocol::Udp,
                Some("tcp") => gsm_core::NetworkProtocol::Tcp,
                _ => existing
                    .as_ref()
                    .map(|p| p.network.protocol)
                    .unwrap_or(adapter.default_protocol()),
            },
        },
        adapter_options: existing
            .as_ref()
            .map(|p| p.adapter_options.clone())
            .unwrap_or_default(),
        backup,
        discord,
        schedules: existing.as_ref().and_then(|p| p.schedules.clone()),
        quick_commands: existing.as_ref().and_then(|p| p.quick_commands.clone()),
        steam_update: existing.as_ref().and_then(|p| p.steam_update.clone()),
        smart_ops: existing.as_ref().and_then(|p| p.smart_ops.clone()),
        public_info: existing.as_ref().and_then(|p| p.public_info.clone()),
    };

    let saved = state
        .manager
        .upsert_profile(next_profile)
        .map_err(|e| e.to_string())?;
    state.scheduler.reload_profiles();
    state.current_server().notify_profiles_changed();
    if let Some(bot) = state.bot_slot.lock().ok().and_then(|g| g.clone()) {
        let sid = saved.id.clone();
        tauri::async_runtime::spawn(async move {
            let _ = bot.sync_profile_channel(&sid, false).await;
        });
    }
    {
        let mgr = state.manager.clone();
        let sid = saved.id.clone();
        tauri::async_runtime::spawn(async move {
            mgr.poll_single_server(&sid).await;
        });
    }
    state.emit_state();
    Ok(saved)
}

#[tauri::command]
fn agent_delete_profile(
    state: State<'_, Arc<AgentAppState>>,
    id: String,
) -> Result<bool, String> {
    let ok = state
        .manager
        .remove_profile(&id, false)
        .map_err(|e| e.to_string())?;
    state.scheduler.reload_profiles();
    state.current_server().notify_profiles_changed();
    state.emit_state();
    Ok(ok)
}

#[derive(Deserialize)]
struct DiscordSettingsPayload {
    enabled: Option<bool>,
    token: Option<String>,
    locale: Option<String>,
    #[serde(rename = "adminUserIds")]
    admin_user_ids: Option<String>,
    #[serde(rename = "adminRoleIds")]
    admin_role_ids: Option<String>,
    standby: Option<bool>,
}

#[tauri::command]
async fn agent_update_discord_settings(
    state: State<'_, Arc<AgentAppState>>,
    payload: DiscordSettingsPayload,
) -> Result<serde_json::Value, String> {
    let (pairing_key, prev_enabled, prev_standby, prev_norm_token) = state
        .config
        .read()
        .map(|c| {
            (
                c.agent_pairing_key.clone(),
                c.enable_discord_bot,
                c.agent_discord_standby,
                gsm_discord::normalize_discord_bot_token(&c.discord_token),
            )
        })
        .unwrap_or_default();
    let mut map = HashMap::new();
    map.insert(
        "ENABLE_DISCORD_BOT".to_string(),
        if payload.enabled.unwrap_or(false) {
            "true"
        } else {
            "false"
        }
        .to_string(),
    );
    map.insert(
        "DISCORD_TOKEN".to_string(),
        payload.token.unwrap_or_default().trim().to_string(),
    );
    map.insert(
        "DISCORD_LOCALE".to_string(),
        LocaleSetting::normalize(payload.locale.as_deref())
            .as_str()
            .to_string(),
    );
    map.insert(
        "DISCORD_ADMIN_USER_IDS".to_string(),
        payload.admin_user_ids.unwrap_or_default().trim().to_string(),
    );
    map.insert(
        "DISCORD_ADMIN_ROLE_IDS".to_string(),
        payload.admin_role_ids.unwrap_or_default().trim().to_string(),
    );
    map.insert(
        "AGENT_DISCORD_STANDBY".to_string(),
        if payload.standby.unwrap_or(true) {
            "true"
        } else {
            "false"
        }
        .to_string(),
    );
    update_env_values(&state.root_dir, &map).map_err(|e| e.to_string())?;
    let mut next_cfg = load_global_config(&state.root_dir);
    next_cfg.agent_pairing_key = pairing_key;
    let next_norm_token = gsm_discord::normalize_discord_bot_token(&next_cfg.discord_token);
    let token_changed = prev_norm_token != next_norm_token;
    let lifecycle_changed = prev_enabled != next_cfg.enable_discord_bot
        || prev_standby != next_cfg.agent_discord_standby
        || token_changed;
    if let Ok(mut c) = state.config.write() {
        *c = next_cfg.clone();
    }
    let hot_updated = if !lifecycle_changed {
        if let Some(bot) = state.bot_slot.lock().ok().and_then(|g| g.clone()) {
            if bot.get_status().running {
                bot.update_runtime_config(next_cfg);
                true
            } else {
                false
            }
        } else {
            false
        }
    } else {
        false
    };
    if !hot_updated {
        state.sync_discord(true, token_changed).await;
    }
    state.emit_state();
    Ok(state.get_ui_state())
}

#[tauri::command]
fn agent_get_update_state(state: State<'_, Arc<AgentAppState>>) -> serde_json::Value {
    let last = state
        .latest_update_check
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    serde_json::json!({
        "currentVersion": state.app_version,
        "installMode": "portable",
        "lastCheck": last,
        "hasRunningServers": state.manager.has_running_managed_servers(),
        "logPath": std::env::temp_dir().join(AGENT_UPDATE_LOG_FILE),
    })
}

#[tauri::command]
async fn agent_check_update(
    state: State<'_, Arc<AgentAppState>>,
) -> Result<serde_json::Value, String> {
    let (repo, token) = state
        .config
        .read()
        .map(|c| (c.update_repo.clone(), c.github_update_token.clone()))
        .unwrap_or_default();
    let updater = {
        let mut u = state.updater.lock().unwrap_or_else(|e| e.into_inner());
        u.update_settings(&repo, &token);
        AppUpdater::new(
            &repo,
            &token,
            "GSM-Agent",
            Some(state.root_dir.join("data").join("agent-updater-state.json")),
        )
    };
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
fn agent_skip_update(state: State<'_, Arc<AgentAppState>>, version: String) -> bool {
    if let Ok(u) = state.updater.lock() {
        u.skip_version(&version);
    }
    if let Ok(mut g) = state.latest_update_check.write() {
        if let Some(ref mut cur) = *g {
            if cur.latest_version == version.trim_start_matches(['v', 'V']) {
                cur.has_update = false;
                cur.skipped = true;
            }
        }
    }
    true
}

#[tauri::command]
async fn agent_install_update(
    state: State<'_, Arc<AgentAppState>>,
) -> Result<serde_json::Value, String> {
    let (repo, token) = state
        .config
        .read()
        .map(|c| (c.update_repo.clone(), c.github_update_token.clone()))
        .unwrap_or_default();
    let updater = AppUpdater::new(
        &repo,
        &token,
        "GSM-Agent",
        Some(state.root_dir.join("data").join("agent-updater-state.json")),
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
        return Ok(serde_json::json!({ "ok": false, "error": "目前已是最新版本" }));
    }
    let work_dir = std::env::temp_dir().join(format!("gsm-upd-{}", std::process::id()));
    let app = state.app_handle.clone();
    let downloaded = match updater
        .download_update_asset(&check, &work_dir, move |evt| {
            let _ = app.emit("agent:updateProgress", evt);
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
                "agent:updateProgress",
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
            state.lan_discovery.stop();
            state.manager.stop_monitoring();
            if state.manager.has_running_managed_servers() {
                state.manager.shutdown_all_managed(5).await;
            }
            state.current_server().stop().await;
            state.discord_controller.stop_all().await;
            if let Err(e) = spawn_zip_or_exe_self_update(
                &downloaded.file_path,
                &exe,
                std::process::id(),
                AGENT_UPDATE_LOG_FILE,
            ) {
                state.is_quitting.store(false, Ordering::SeqCst);
                state.manager.reset_shutting_down();
                state.manager.start_monitoring();
                state.scheduler.start();
                state.smart_ops.start();
                state.lan_discovery.start();
                if let Err(err) = state.current_server().start().await {
                    if let Ok(mut g) = state.agent_server_error.write() {
                        *g = Some(format!("Port {}: {err}", state.current_server().get_status().port));
                    }
                }
                state.sync_discord(false, false).await;
                state.emit_state();
                return Ok(serde_json::json!({ "ok": false, "error": e.to_string() }));
            }
            let st = state.inner().clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(350)).await;
                let h = *st.mutex_handle.lock().unwrap_or_else(|e| e.into_inner());
                release_single_instance_mutex(h);
                st.app_handle.exit(0);
            });
            return Ok(serde_json::json!({ "ok": true, "installing": true }));
        }
    }
    Ok(serde_json::json!({ "ok": true, "devMode": true, "filePath": downloaded.file_path }))
}

#[tauri::command]
fn agent_open_external_url(url: String) -> Result<bool, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("Only HTTP/HTTPS URLs are allowed".to_string());
    }
    open_in_shell(trimmed)?;
    Ok(true)
}

#[tauri::command]
fn agent_open_update_log() -> bool {
    let log_path = std::env::temp_dir().join(AGENT_UPDATE_LOG_FILE);
    if log_path.exists() {
        return open_in_shell(&log_path.to_string_lossy()).is_ok();
    }
    open_in_shell(&std::env::temp_dir().to_string_lossy()).is_ok()
}

#[tauri::command]
fn agent_open_app_logs_folder(state: State<'_, Arc<AgentAppState>>) -> bool {
    let _ = std::fs::create_dir_all(&state.app_logs_dir);
    open_in_shell(&state.app_logs_dir.to_string_lossy()).is_ok()
}

#[tauri::command]
fn agent_clear_app_logs(state: State<'_, Arc<AgentAppState>>) -> gsm_core::ClearAppLogsResult {
    let crash_dir = state
        .config
        .read()
        .ok()
        .map(|c| c.crash_logs_dir.clone());
    let res = clear_app_runtime_logs(
        &state.app_logs_dir,
        Some(&state.active_app_log_path),
        crash_dir.as_deref(),
    );
    state.emit_state();
    res
}

#[tauri::command]
async fn agent_window_ready(
    window: tauri::Window,
    state: State<'_, Arc<AgentAppState>>,
) -> Result<(), String> {
    if !state.window_revealed.swap(true, Ordering::SeqCst) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    Ok(())
}

#[tauri::command]
async fn agent_window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_window_toggle_maximize(window: tauri::Window) -> Result<bool, String> {
    let currently = window.is_maximized().map_err(|e| e.to_string())?;
    if currently {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    let next = window.is_maximized().unwrap_or(!currently);
    let _ = window.emit("agent:windowState", serde_json::json!({ "maximized": next }));
    Ok(next)
}

#[tauri::command]
async fn agent_window_is_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_window_close(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_window_start_drag(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_window_start_resize(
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
async fn agent_window_set_zoom(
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

fn main() {
    ensure_rustls_ring_provider();
    let Some(mutex_handle) = acquire_single_instance_mutex("Local\\GSM_Agent_Tauri_SingleInstance")
    else {
        signal_wake_event(WAKE_EVENT_NAME);
        return;
    };

    set_global_secret_cipher(Some(Arc::new(WindowsDpapiCipher)));
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let root_dir = resolve_data_root_dir("gsm-agent");
    let _ = std::fs::create_dir_all(&root_dir);
    ensure_data_templates(exe_dir.as_deref(), &root_dir);
    cleanup_stale_update_work_dirs(&std::env::temp_dir(), 86400);

    let app_version = env!("CARGO_PKG_VERSION").to_string();
    let node_identity = ensure_node_identity(&root_dir);
    let mut config = load_global_config(&root_dir);
    if config.agent_pairing_key.is_empty() {
        config.agent_pairing_key = ensure_agent_pairing_key(&root_dir, false);
    }

    let app_logs_dir = root_dir.join("logs").join("app");
    let app_logger = AppRuntimeLogger::init(
        &app_logs_dir,
        "gsm-agent",
        &app_version,
        DEFAULT_APP_LOG_KEEP,
    );
    app_logger.install_tracing(false);
    app_logger.install_panic_hook();
    tracing::info!("[Agent] Data root: {}", root_dir.display());

    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            spawn_wake_listener(WAKE_EVENT_NAME, handle.clone());
            let manager = ServerManager::new(config.clone());
            for adapter in create_default_adapters() {
                manager.register_adapter(adapter);
            }
            manager.load_all_profiles();
            let scheduler = Arc::new(Scheduler::new(manager.clone()));
            let smart_ops = Arc::new(SmartOpsGuard::new(manager.clone()));

            let initial_srv = AgentServer::new(
                manager.clone(),
                AgentServerOptions {
                    host: config.agent_host.clone(),
                    port: config.agent_port,
                    pairing_key: config.agent_pairing_key.clone(),
                    role: NodeRole::Agent,
                    app_version: app_version.clone(),
                    root_dir: root_dir.clone(),
                    crash_logs_dir: Some(config.crash_logs_dir.clone()),
                    app_logs_dir: Some(app_logs_dir.clone()),
                    active_app_log_path: Some(app_logger.current_log_path.clone()),
                    fingerprint: Some(node_identity.fingerprint.clone()),
                    security_lock: config.agent_security_lock,
                    allow_legacy_bearer: false,
                    tls_enabled: config.agent_tls_enabled,
                    tls_cert_pem: None,
                    tls_key_pem: None,
                    remote_node_manager: None,
                    on_clients_change: None,
                    on_profiles_changed: None,
                },
            );

            let mgr_lan = manager.clone();
            let ver_lan = app_version.clone();
            let fp_lan = node_identity.fingerprint.clone();
            let h_lan = handle.clone();
            let default_port = config.agent_port;
            let lan_discovery = LanDiscoveryService::new(LanDiscoveryConfig {
                role: "agent".to_string(),
                app_version: Arc::new(move || ver_lan.clone()),
                get_agent_info: Arc::new(move || {
                    if let Some(st) = h_lan.try_state::<Arc<AgentAppState>>() {
                        let info = st.current_server().get_status();
                        (info.running, info.port)
                    } else {
                        (false, default_port)
                    }
                }),
                get_fingerprint: Arc::new(move || Some(fp_lan.clone())),
                get_local_servers: Arc::new(move || {
                    mgr_lan
                        .get_profiles()
                        .into_iter()
                        .filter(|p| p.public_visible)
                        .map(|p| {
                            let snap = mgr_lan.get_snapshot(&p.id);
                            LanPeerServerSummary {
                                profile_id: p.id,
                                name: p.name,
                                adapter: p.adapter,
                                state: snap
                                    .as_ref()
                                    .map(|s| s.state)
                                    .unwrap_or(ServerLifecycleState::Offline),
                                port: snap.as_ref().and_then(|s| s.port).unwrap_or(p.network.port),
                                version: snap.as_ref().and_then(|s| s.version.clone()),
                                motd: snap.as_ref().and_then(|s| s.motd.clone()),
                                player_count: snap.as_ref().map(|s| s.player_count).unwrap_or(0),
                                max_players: snap.as_ref().and_then(|s| s.max_players),
                                latency_ms: snap.as_ref().and_then(|s| s.latency_ms),
                                cpu_percent: snap
                                    .as_ref()
                                    .and_then(|s| s.metrics.as_ref()?.cpu_percent),
                                memory_mb: snap
                                    .as_ref()
                                    .and_then(|s| s.metrics.as_ref()?.memory_mb),
                            }
                        })
                        .collect()
                }),
                on_update: None,
            });

            let bot_slot: Arc<Mutex<Option<Arc<DiscordBotService>>>> = Arc::new(Mutex::new(None));
            let ctrl_weak_slot: Arc<Mutex<Option<std::sync::Weak<AgentDiscordStandbyController>>>> =
                Arc::new(Mutex::new(None));
            let bs_start = bot_slot.clone();
            let bs_stop = bot_slot.clone();
            let bs_status = bot_slot.clone();
            let cw_cb = ctrl_weak_slot.clone();
            let mgr_dc = manager.clone();
            let cfg_shared = Arc::new(RwLock::new(config.clone()));
            let cfg_dc = cfg_shared.clone();
            let h_dc = handle.clone();
            let discord_controller = AgentDiscordStandbyController::new(
                Duration::from_secs(15),
                Arc::new(move || {
                    let bs = bs_start.clone();
                    let cw = cw_cb.clone();
                    let mgr = mgr_dc.clone();
                    let cfg = cfg_dc.read().unwrap_or_else(|e| e.into_inner()).clone();
                    Box::pin(async move {
                        let bot = DiscordBotService::new(
                            mgr,
                            cfg,
                            None,
                            Some(Arc::new(move |_bs| {
                                let weak = cw.lock().ok().and_then(|g| g.clone());
                                if let Some(ctrl) = weak.and_then(|w| w.upgrade()) {
                                    ctrl.notify_bot_status_change();
                                }
                            })),
                        );
                        if let Ok(mut g) = bs.lock() {
                            *g = Some(bot.clone());
                        }
                        Ok(bot.start().await)
                    })
                }),
                Arc::new(move || {
                    let bs = bs_stop.clone();
                    Box::pin(async move {
                        let old = bs.lock().ok().and_then(|mut g| g.take());
                        if let Some(b) = old {
                            b.stop().await;
                        }
                    })
                }),
                Arc::new(move || {
                    bs_status
                        .lock()
                        .ok()
                        .and_then(|g| g.as_ref().map(|b| b.get_status()))
                }),
                Some(Arc::new(move |_st| {
                    if let Some(app_st) = h_dc.try_state::<Arc<AgentAppState>>() {
                        app_st.emit_state();
                    }
                })),
            );
            if let Ok(mut g) = ctrl_weak_slot.lock() {
                *g = Some(Arc::downgrade(&discord_controller));
            }

            let updater = AppUpdater::new(
                &config.update_repo,
                &config.github_update_token,
                "GSM-Agent",
                Some(root_dir.join("data").join("agent-updater-state.json")),
            );

            let state = Arc::new(AgentAppState {
                root_dir,
                app_logs_dir,
                active_app_log_path: app_logger.current_log_path.clone(),
                app_version,
                fingerprint: node_identity.fingerprint,
                config: cfg_shared,
                manager: manager.clone(),
                scheduler: scheduler.clone(),
                smart_ops: smart_ops.clone(),
                lan_discovery: lan_discovery.clone(),
                agent_server: RwLock::new(initial_srv),
                agent_server_error: RwLock::new(None),
                bot_slot: bot_slot.clone(),
                discord_controller,
                updater: Mutex::new(updater),
                latest_update_check: RwLock::new(None),
                tls_lock: AsyncMutex::new(()),
                is_quitting: AtomicBool::new(false),
                quit_prompt_in_flight: AtomicBool::new(false),
                window_revealed: AtomicBool::new(false),
                mutex_handle: Mutex::new(mutex_handle),
                app_handle: handle.clone(),
            });

            // Rebuild AgentServer with live callbacks pointing to `state`
            let live_srv = state.build_agent_server(config.agent_tls_enabled);
            if let Ok(mut g) = state.agent_server.write() {
                *g = live_srv.clone();
            }

            app.manage(state.clone());

            // Fallback reveal in case frontend startup fails before invoking agent_window_ready
            let st_reveal = state.clone();
            let h_reveal = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                if !st_reveal.window_revealed.swap(true, Ordering::SeqCst) {
                    show_main_window(&h_reveal);
                }
            });

            // Build System Tray
            let open_i = MenuItemBuilder::with_id("open", "Open Agent Window").build(app)?;
            let copy_i = MenuItemBuilder::with_id("copy_key", "Copy Pairing Key").build(app)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_i = MenuItemBuilder::with_id("quit", "Safely Exit Agent").build(app)?;
            let menu = MenuBuilder::new(app)
                .items(&[&open_i, &copy_i, &sep, &quit_i])
                .build()?;

            let tray_state = state.clone();
            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .tooltip("GSM Agent")
                .show_menu_on_left_click(false)
                .menu(&menu)
                .on_menu_event(move |app, ev| match ev.id().as_ref() {
                    "open" => show_main_window(app),
                    "copy_key" => {
                        let k = tray_state
                            .config
                            .read()
                            .map(|c| c.agent_pairing_key.clone())
                            .unwrap_or_default();
                        if let Ok(mut cb) = arboard::Clipboard::new() {
                            let _ = cb.set_text(k);
                        }
                    }
                    "quit" => {
                        let s = tray_state.clone();
                        tauri::async_runtime::spawn(async move {
                            s.handle_safe_quit().await;
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| match ev {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => {
                        show_main_window(tray.app_handle());
                    }
                    _ => {}
                });
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
                .ok()
                .or_else(|| app.default_window_icon().cloned());
            if let Some(icon) = tray_icon {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            // Start backend services inside Tauri's Tokio runtime
            let st_boot = state.clone();
            tauri::async_runtime::spawn(async move {
                st_boot.manager.start_monitoring();
                st_boot.scheduler.start();
                st_boot.smart_ops.start();
                st_boot.lan_discovery.start();

                match st_boot.current_server().start().await {
                    Ok(()) => {
                        if let Ok(mut g) = st_boot.agent_server_error.write() {
                            *g = None;
                        }
                    }
                    Err(err) => {
                        tracing::error!("[Agent] AgentServer start failed: {err}");
                        if let Ok(mut g) = st_boot.agent_server_error.write() {
                            *g = Some(format!("Port {}: {err}", st_boot.current_server().get_status().port));
                        }
                    }
                }
                let immediate = st_boot
                    .config
                    .read()
                    .map(|c| !c.agent_discord_standby)
                    .unwrap_or(false);
                st_boot.sync_discord(immediate, false).await;
                st_boot.emit_state();

                // Forward ServerManager snapshot & state events to UI
                let mut rx = st_boot.manager.events.subscribe();
                let st_ev = st_boot.clone();
                tokio::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(gsm_core::GsmEvent::SnapshotUpdated(_))
                            | Ok(gsm_core::GsmEvent::StateChanged(_)) => {
                                st_ev.emit_state();
                            }
                            Ok(_) => {}
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                });

                // Optional auto-update check after 6s
                let auto_chk = st_boot
                    .config
                    .read()
                    .map(|c| c.auto_check_updates)
                    .unwrap_or(true);
                if auto_chk {
                    let st_upd = st_boot.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(6)).await;
                        let (repo, token) = st_upd
                            .config
                            .read()
                            .map(|c| (c.update_repo.clone(), c.github_update_token.clone()))
                            .unwrap_or_default();
                        let u = AppUpdater::new(
                            &repo,
                            &token,
                            "GSM-Agent",
                            Some(st_upd.root_dir.join("data").join("agent-updater-state.json")),
                        );
                        if let Ok(res) = u
                            .check_for_updates(&st_upd.app_version, InstallMode::Portable, false)
                            .await
                        {
                            if let Ok(mut g) = st_upd.latest_update_check.write() {
                                *g = Some(res.clone());
                            }
                            if res.has_update {
                                let _ = st_upd.app_handle.emit(
                                    "agent:updateAvailable",
                                    serde_json::json!({
                                        "result": res,
                                        "hasRunningServers": st_upd.manager.has_running_managed_servers(),
                                    }),
                                );
                            }
                        }
                    });
                }
            });

            Ok(())
        })
        .on_window_event(|win, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if let Some(st) = win.app_handle().try_state::<Arc<AgentAppState>>() {
                    if !st.is_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = win.hide();
                    }
                }
            }
            WindowEvent::Resized(_) => {
                let maximized = win.is_maximized().unwrap_or(false);
                let _ = win.emit(
                    "agent:windowState",
                    serde_json::json!({ "maximized": maximized }),
                );
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            agent_get_state,
            agent_copy_key,
            agent_regenerate_key,
            agent_set_open_at_login,
            agent_set_security_lock,
            agent_set_tls_enabled,
            agent_copy_tls_fingerprint,
            agent_set_locale,
            agent_start_server,
            agent_stop_server,
            agent_restart_server,
            agent_save_world,
            agent_pick_folder,
            agent_pick_file,
            agent_upsert_profile,
            agent_delete_profile,
            agent_update_discord_settings,
            agent_get_update_state,
            agent_check_update,
            agent_skip_update,
            agent_install_update,
            agent_open_external_url,
            agent_open_update_log,
            agent_open_app_logs_folder,
            agent_clear_app_logs,
            agent_window_ready,
            agent_window_minimize,
            agent_window_toggle_maximize,
            agent_window_is_maximized,
            agent_window_close,
            agent_window_start_drag,
            agent_window_start_resize,
            agent_window_set_zoom,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GSM Agent");
}
