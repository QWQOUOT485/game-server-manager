#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ipc;

use async_trait::async_trait;
use gsm_adapters::{
    create_default_adapters, LanDiscoveryConfig, LanDiscoveryService, LanPeerServerSummary,
};
use gsm_core::{
    cleanup_stale_update_work_dirs, ensure_agent_pairing_key, ensure_data_templates,
    ensure_node_identity, load_global_config, resolve_data_root_dir, set_global_secret_cipher,
    AppRuntimeLogger, AppUpdater, GlobalRuntimeConfig, GsmEvent, InstallMode, Locale,
    PlayerPlaytimeStats, Scheduler, ServerLifecycleState, ServerManager, ServerProfile,
    ServerSnapshot, SmartOpsGuard, StopOptions, UpdateCheckResult, WindowsDpapiCipher,
    DEFAULT_APP_LOG_KEEP,
};
use gsm_discord::{DiscordBotService, RemoteDiscordServerProvider};
use gsm_protocol::{
    ensure_rustls_ring_provider, parse_remote_server_id, AgentRuntimeInfo, AgentServer,
    AgentServerOptions, NodeRole, RemoteNodeEvent, RemoteNodeManager,
};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tokio::sync::Mutex as AsyncMutex;

const WAKE_EVENT_NAME: &str = "Local\\GSM_Master_Tauri_WakeEvent";
const RUN_REG_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE_NAME: &str = "Game Server Manager";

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
pub fn release_single_instance_mutex(handle: isize) {
    if handle != 0 {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(handle as _);
        }
    }
}

#[cfg(not(windows))]
pub fn release_single_instance_mutex(_handle: isize) {}

#[cfg(windows)]
pub fn get_open_at_login() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(RUN_REG_KEY)
        .and_then(|k| k.get_value::<String, _>(RUN_VALUE_NAME))
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
}

#[cfg(not(windows))]
pub fn get_open_at_login() -> bool {
    false
}

#[cfg(windows)]
pub fn set_open_at_login(enabled: bool) -> bool {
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
pub fn set_open_at_login(_enabled: bool) -> bool {
    false
}

pub fn open_in_shell(target: &str) -> Result<(), String> {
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

struct RemoteDiscordBridge {
    remote_nodes: Arc<RemoteNodeManager>,
}

#[async_trait]
impl RemoteDiscordServerProvider for RemoteDiscordBridge {
    fn get_profiles(&self) -> Vec<ServerProfile> {
        self.remote_nodes
            .get_remote_servers()
            .into_iter()
            .map(|r| r.profile)
            .collect()
    }

    fn get_profile(&self, id: &str) -> Option<ServerProfile> {
        self.remote_nodes
            .get_remote_servers()
            .into_iter()
            .find(|r| r.remote_id == id)
            .map(|r| r.profile)
    }

    fn get_snapshots(&self, public_only: bool) -> Vec<ServerSnapshot> {
        self.remote_nodes
            .get_remote_servers()
            .into_iter()
            .filter(|r| !public_only || r.profile.public_visible)
            .map(|r| r.snapshot)
            .collect()
    }

    fn get_snapshot(&self, id: &str) -> Option<ServerSnapshot> {
        self.remote_nodes
            .get_remote_servers()
            .into_iter()
            .find(|r| r.remote_id == id)
            .map(|r| r.snapshot)
    }

    async fn get_player_stats(&self, id: &str, limit: usize) -> Vec<PlayerPlaytimeStats> {
        let Some((nid, rpid)) = parse_remote_server_id(id) else {
            return Vec::new();
        };
        let Ok((_, mut stats)) = self.remote_nodes.get_telemetry(&nid, &rpid, 24).await else {
            return Vec::new();
        };
        stats.truncate(limit);
        stats
    }

    async fn start_server(&self, id: &str) -> anyhow::Result<ServerSnapshot> {
        let (nid, rpid) =
            parse_remote_server_id(id).ok_or_else(|| anyhow::anyhow!("無效的遠端伺服器 ID: {id}"))?;
        self.remote_nodes.start_server(&nid, &rpid).await
    }

    async fn stop_server(&self, id: &str, opts: StopOptions) -> anyhow::Result<ServerSnapshot> {
        let (nid, rpid) =
            parse_remote_server_id(id).ok_or_else(|| anyhow::anyhow!("無效的遠端伺服器 ID: {id}"))?;
        self.remote_nodes.stop_server(&nid, &rpid, opts).await
    }

    async fn save_world(&self, id: &str) -> anyhow::Result<()> {
        let (nid, rpid) =
            parse_remote_server_id(id).ok_or_else(|| anyhow::anyhow!("無效的遠端伺服器 ID: {id}"))?;
        self.remote_nodes.save_world(&nid, &rpid).await
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveAgentSignature {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub tls_enabled: bool,
    pub security_lock: bool,
    pub pairing_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveDiscordSignature {
    pub enabled: bool,
    pub token: String,
}

pub struct MasterAppState {
    pub root_dir: PathBuf,
    pub app_logs_dir: PathBuf,
    pub active_app_log_path: PathBuf,
    pub app_version: String,
    pub fingerprint: String,
    pub config: RwLock<GlobalRuntimeConfig>,
    pub manager: Arc<ServerManager>,
    pub scheduler: Arc<Scheduler>,
    pub smart_ops: Arc<SmartOpsGuard>,
    pub remote_nodes: Arc<RemoteNodeManager>,
    pub lan_discovery: Arc<LanDiscoveryService>,
    pub agent_server: RwLock<Option<Arc<AgentServer>>>,
    pub agent_server_error: RwLock<Option<String>>,
    pub active_agent_sig: RwLock<Option<ActiveAgentSignature>>,
    pub discord_bot: RwLock<Option<Arc<DiscordBotService>>>,
    pub active_discord_sig: RwLock<Option<ActiveDiscordSignature>>,
    pub latest_update_check: RwLock<Option<UpdateCheckResult>>,
    pub sync_lock: AsyncMutex<()>,
    pub is_quitting: AtomicBool,
    pub quit_prompt_in_flight: AtomicBool,
    pub window_revealed: AtomicBool,
    pub mutex_handle: Mutex<isize>,
    pub app_handle: AppHandle,
}

impl MasterAppState {
    pub fn get_locale(&self) -> Locale {
        self.config
            .read()
            .map(|c| c.app_locale.resolve(None))
            .unwrap_or(Locale::ZhTw)
    }

    pub fn get_agent_server(&self) -> Option<Arc<AgentServer>> {
        self.agent_server
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn get_discord_bot(&self) -> Option<Arc<DiscordBotService>> {
        self.discord_bot
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn get_agent_status(&self) -> AgentRuntimeInfo {
        if let Some(srv) = self.get_agent_server() {
            return srv.get_status();
        }
        let cfg = self.config.read().unwrap_or_else(|e| e.into_inner());
        let error = self
            .agent_server_error
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        AgentRuntimeInfo {
            running: false,
            host: cfg.agent_host.clone(),
            port: cfg.agent_port,
            pairing_required: !cfg.agent_pairing_key.is_empty(),
            connected_clients: 0,
            fingerprint: Some(self.fingerprint.clone()),
            security_lock: cfg.agent_security_lock,
            tls_enabled: cfg.agent_tls_enabled,
            tls_fingerprint: None,
            error,
        }
    }

    pub fn get_service_status_payload(&self) -> serde_json::Value {
        let dc = self
            .get_discord_bot()
            .map(|b| serde_json::to_value(b.get_status()).unwrap_or_default())
            .unwrap_or_else(|| serde_json::json!({ "running": false }));
        serde_json::json!({
            "agentServer": self.get_agent_status(),
            "discordBot": dc,
        })
    }

    pub fn refresh_tray(&self) {
        if let Some(tray) = self.app_handle.tray_by_id("main-tray") {
            let is_en = self.get_locale() == Locale::En;
            let snaps = self.manager.get_snapshots(false);
            let online = snaps
                .iter()
                .filter(|s| s.state == ServerLifecycleState::Online)
                .count();
            let ast = self.get_agent_status();
            let tip = if is_en {
                format!(
                    "Game Server Manager ({online}/{} running · {} client(s))",
                    snaps.len(),
                    ast.connected_clients
                )
            } else {
                format!(
                    "Game Server Manager ({online}/{} 運行中 · {} 裝置連線)",
                    snaps.len(),
                    ast.connected_clients
                )
            };
            let _ = tray.set_tooltip(Some(tip));
        }
    }

    pub async fn sync_integrations(self: &Arc<Self>) {
        let _guard = self.sync_lock.lock().await;
        let mut cfg = load_global_config(&self.root_dir);
        if cfg.agent_pairing_key.is_empty() {
            cfg.agent_pairing_key = ensure_agent_pairing_key(&self.root_dir, false);
        }
        if let Ok(mut c) = self.config.write() {
            *c = cfg.clone();
        }

        // Smart-diff AgentServer / Master Hub (with embedded Mobile HTML Web UI)
        let next_agent_sig = ActiveAgentSignature {
            enabled: cfg.enable_agent_server,
            host: cfg.agent_host.clone(),
            port: cfg.agent_port,
            tls_enabled: cfg.agent_tls_enabled,
            security_lock: cfg.agent_security_lock,
            pairing_key: cfg.agent_pairing_key.clone(),
        };
        let prev_agent_sig = self
            .active_agent_sig
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let current_srv = self.get_agent_server();

        if !cfg.enable_agent_server {
            let old_srv = self
                .agent_server
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            if let Some(s) = old_srv {
                s.stop().await;
            }
            if let Ok(mut g) = self.active_agent_sig.write() {
                *g = None;
            }
            if let Ok(mut e) = self.agent_server_error.write() {
                *e = None;
            }
        } else if let (Some(srv), Some(prev)) = (current_srv, prev_agent_sig) {
            let needs_restart = prev.enabled != next_agent_sig.enabled
                || prev.host != next_agent_sig.host
                || prev.port != next_agent_sig.port
                || prev.tls_enabled != next_agent_sig.tls_enabled
                || prev.security_lock != next_agent_sig.security_lock;
            if !needs_restart {
                if prev.pairing_key != next_agent_sig.pairing_key {
                    srv.set_pairing_key(&cfg.agent_pairing_key);
                    if let Ok(mut g) = self.active_agent_sig.write() {
                        *g = Some(next_agent_sig);
                    }
                }
            } else {
                let old_srv = self
                    .agent_server
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                if let Some(s) = old_srv {
                    s.stop().await;
                }
                if let Ok(mut e) = self.agent_server_error.write() {
                    *e = None;
                }
                self.start_agent_server(&cfg, next_agent_sig).await;
            }
        } else {
            let old_srv = self
                .agent_server
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            if let Some(s) = old_srv {
                s.stop().await;
            }
            if let Ok(mut e) = self.agent_server_error.write() {
                *e = None;
            }
            self.start_agent_server(&cfg, next_agent_sig).await;
        }

        // Smart-diff Discord Bot (gateway identity only — locale/admins/embed theme hot-update live!)
        let norm_token = gsm_discord::normalize_discord_bot_token(&cfg.discord_token);
        let next_discord_sig = ActiveDiscordSignature {
            enabled: cfg.enable_discord_bot && !norm_token.is_empty(),
            token: norm_token.clone(),
        };
        let prev_discord_sig = self
            .active_discord_sig
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        if !next_discord_sig.enabled {
            let old_bot = self
                .discord_bot
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            if let Some(b) = old_bot {
                b.stop().await;
            }
            if let Ok(mut g) = self.active_discord_sig.write() {
                *g = None;
            }
        } else if let Some(bot) = self.get_discord_bot().filter(|_| {
            prev_discord_sig.as_ref() == Some(&next_discord_sig)
        }) {
            // Keep existing gateway connection alive and hot-update runtime settings in place.
            bot.update_runtime_config(cfg.clone());
        } else {
            let old_bot = self
                .discord_bot
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            if let Some(b) = old_bot {
                b.stop().await;
            }
            let st_d = self.clone();
            let rp = Arc::new(RemoteDiscordBridge {
                remote_nodes: self.remote_nodes.clone(),
            });
            let bot = DiscordBotService::new(
                self.manager.clone(),
                cfg.clone(),
                Some(rp),
                Some(Arc::new(move |_bs| {
                    let _ = st_d
                        .app_handle
                        .emit("gsm:serviceStatus", st_d.get_service_status_payload());
                    st_d.refresh_tray();
                })),
            );
            if let Ok(mut g) = self.discord_bot.write() {
                *g = Some(bot.clone());
            }
            if let Ok(mut g) = self.active_discord_sig.write() {
                *g = Some(next_discord_sig);
            }
            bot.start().await;
        }

        let _ = self
            .app_handle
            .emit("gsm:serviceStatus", self.get_service_status_payload());
        self.refresh_tray();
    }

    async fn start_agent_server(
        self: &Arc<Self>,
        cfg: &GlobalRuntimeConfig,
        sig: ActiveAgentSignature,
    ) {
        let st_c = self.clone();
        let st_p = self.clone();
        let srv = AgentServer::new(
            self.manager.clone(),
            AgentServerOptions {
                host: cfg.agent_host.clone(),
                port: cfg.agent_port,
                pairing_key: cfg.agent_pairing_key.clone(),
                role: NodeRole::Master,
                app_version: self.app_version.clone(),
                root_dir: self.root_dir.clone(),
                crash_logs_dir: Some(cfg.crash_logs_dir.clone()),
                app_logs_dir: Some(self.app_logs_dir.clone()),
                active_app_log_path: Some(self.active_app_log_path.clone()),
                fingerprint: Some(self.fingerprint.clone()),
                security_lock: cfg.agent_security_lock,
                allow_legacy_bearer: false,
                tls_enabled: cfg.agent_tls_enabled,
                tls_cert_pem: None,
                tls_key_pem: None,
                remote_node_manager: Some(self.remote_nodes.clone()),
                on_clients_change: Some(Arc::new(move |_cnt| {
                    let _ = st_c
                        .app_handle
                        .emit("gsm:serviceStatus", st_c.get_service_status_payload());
                    st_c.refresh_tray();
                })),
                on_profiles_changed: Some(Arc::new(move || {
                    st_p.scheduler.reload_profiles();
                    st_p.refresh_tray();
                    let _ = st_p.app_handle.emit(
                        "gsm:profilesUpdated",
                        serde_json::json!({
                            "profiles": st_p.manager.get_profiles(),
                            "snapshots": st_p.manager.get_snapshots(false),
                        }),
                    );
                })),
            },
        );
        match srv.start().await {
            Ok(()) => {
                if let Ok(mut g) = self.agent_server.write() {
                    *g = Some(srv);
                }
                if let Ok(mut g) = self.active_agent_sig.write() {
                    *g = Some(sig);
                }
            }
            Err(err) => {
                tracing::error!("[Master] AgentServer start failed: {err}");
                if let Ok(mut e) = self.agent_server_error.write() {
                    *e = Some(format!("Port {}: {err}", cfg.agent_port));
                }
                if let Ok(mut g) = self.active_agent_sig.write() {
                    *g = None;
                }
                srv.stop().await;
            }
        }
    }

    async fn handle_safe_quit(self: &Arc<Self>) {
        if self.is_quitting.load(Ordering::SeqCst)
            || self.quit_prompt_in_flight.swap(true, Ordering::SeqCst)
        {
            return;
        }
        if self.manager.has_running_managed_servers() {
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
                        "Managed game servers are still running. Save & shut them down before exiting?"
                    } else {
                        "偵測到仍有本機遊戲伺服器由本程式託管運行中。\n選擇「是」安全倒數存檔關服後離開，「否」取消。"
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
        self.remote_nodes.stop();
        self.lan_discovery.stop();
        self.manager.stop_monitoring();
        if let Some(bot) = self.get_discord_bot() {
            bot.stop().await;
        }
        if let Some(srv) = self.get_agent_server() {
            srv.stop().await;
        }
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

fn main() {
    ensure_rustls_ring_provider();
    let Some(mutex_handle) = acquire_single_instance_mutex("Local\\GSM_Master_Tauri_SingleInstance")
    else {
        signal_wake_event(WAKE_EVENT_NAME);
        return;
    };

    set_global_secret_cipher(Some(Arc::new(WindowsDpapiCipher)));
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let root_dir = resolve_data_root_dir("game-server-manager");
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
        "gsm-master",
        &app_version,
        DEFAULT_APP_LOG_KEEP,
    );
    app_logger.install_tracing(false);
    app_logger.install_panic_hook();
    tracing::info!("[Master] Data root: {}", root_dir.display());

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
            let remote_nodes = RemoteNodeManager::new(root_dir.join("data").join("nodes.json"));

            let mgr_lan = manager.clone();
            let ver_lan = app_version.clone();
            let fp_lan = node_identity.fingerprint.clone();
            let h_lan = handle.clone();
            let lan_discovery = LanDiscoveryService::new(LanDiscoveryConfig {
                role: "master".to_string(),
                app_version: Arc::new(move || ver_lan.clone()),
                get_agent_info: Arc::new({
                    let h = handle.clone();
                    move || {
                        if let Some(st) = h.try_state::<Arc<MasterAppState>>() {
                            let info = st.get_agent_status();
                            (info.running, info.port)
                        } else {
                            (false, 3456)
                        }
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
                on_update: Some(Arc::new(move |snap| {
                    let _ = h_lan.emit("gsm:lanUpdated", snap);
                })),
            });

            let state = Arc::new(MasterAppState {
                root_dir,
                app_logs_dir,
                active_app_log_path: app_logger.current_log_path.clone(),
                app_version,
                fingerprint: node_identity.fingerprint,
                config: RwLock::new(config.clone()),
                manager,
                scheduler,
                smart_ops,
                remote_nodes,
                lan_discovery,
                agent_server: RwLock::new(None),
                agent_server_error: RwLock::new(None),
                active_agent_sig: RwLock::new(None),
                discord_bot: RwLock::new(None),
                active_discord_sig: RwLock::new(None),
                latest_update_check: RwLock::new(None),
                sync_lock: AsyncMutex::new(()),
                is_quitting: AtomicBool::new(false),
                quit_prompt_in_flight: AtomicBool::new(false),
                window_revealed: AtomicBool::new(false),
                mutex_handle: Mutex::new(mutex_handle),
                app_handle: handle.clone(),
            });

            app.manage(state.clone());

            // Fallback reveal in case frontend startup fails before invoking gsm_window_ready
            let st_reveal = state.clone();
            let h_reveal = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                if !st_reveal.window_revealed.swap(true, Ordering::SeqCst) {
                    show_main_window(&h_reveal);
                }
            });

            // System Tray
            let open_i = MenuItemBuilder::with_id("open", "Open Game Server Manager").build(app)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_i = MenuItemBuilder::with_id("quit", "Safely Exit").build(app)?;
            let menu = MenuBuilder::new(app)
                .items(&[&open_i, &sep, &quit_i])
                .build()?;

            let tray_state = state.clone();
            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .tooltip("Game Server Manager")
                .show_menu_on_left_click(false)
                .menu(&menu)
                .on_menu_event(move |app, ev| match ev.id().as_ref() {
                    "open" => show_main_window(app),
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

            // Start backend services & wire event forwarding
            let st_boot = state.clone();
            tauri::async_runtime::spawn(async move {
                st_boot.manager.start_monitoring();
                st_boot.scheduler.start();
                st_boot.smart_ops.start();
                st_boot.remote_nodes.start();
                st_boot.lan_discovery.start();

                // Forward local ServerManager events to webview
                let st_ev = st_boot.clone();
                let mut rx = st_boot.manager.events.subscribe();
                tokio::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(GsmEvent::SnapshotUpdated(snap)) => {
                                let _ = st_ev.app_handle.emit("gsm:snapshotUpdated", snap);
                            }
                            Ok(GsmEvent::StateChanged(evt)) => {
                                let _ = st_ev.app_handle.emit("gsm:stateChanged", evt);
                                st_ev.refresh_tray();
                            }
                            Ok(GsmEvent::ConsoleLog(evt)) => {
                                let _ = st_ev.app_handle.emit("gsm:consoleLog", evt);
                            }
                            Ok(GsmEvent::BackupCompleted(rec)) => {
                                let _ = st_ev.app_handle.emit("gsm:backupCompleted", rec);
                            }
                            Ok(GsmEvent::ServerCrashed(evt)) => {
                                let _ = st_ev.app_handle.emit("gsm:serverCrashed", evt);
                                st_ev.refresh_tray();
                            }
                            Ok(GsmEvent::ServerAlert(alert)) => {
                                let _ = st_ev.app_handle.emit("gsm:serverAlert", alert);
                            }
                            Ok(_) => {}
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                });

                // Forward RemoteNodeManager events to webview, Discord bot, and Hub SSE
                let st_rn = st_boot.clone();
                let mut rn_rx = st_boot.remote_nodes.subscribe();
                tokio::spawn(async move {
                    loop {
                        match rn_rx.recv().await {
                            Ok(RemoteNodeEvent::NodesChanged(nodes)) => {
                                let _ = st_rn.app_handle.emit(
                                    "gsm:nodesUpdated",
                                    serde_json::json!({
                                        "nodes": nodes,
                                        "remoteServers": st_rn.remote_nodes.get_remote_servers(),
                                    }),
                                );
                                if let Some(bot) = st_rn.get_discord_bot() {
                                    bot.sync_all_channel_names();
                                }
                                if let Some(srv) = st_rn.get_agent_server() {
                                    srv.publish_remote_nodes_changed();
                                }
                            }
                            Ok(RemoteNodeEvent::Snapshot(snap)) => {
                                let _ = st_rn.app_handle.emit("gsm:snapshotUpdated", &snap);
                                if let Some(bot) = st_rn.get_discord_bot() {
                                    bot.handle_remote_snapshot(&snap);
                                }
                                if let Some(srv) = st_rn.get_agent_server() {
                                    srv.publish_remote_snapshot(&snap);
                                }
                            }
                            Ok(RemoteNodeEvent::ConsoleLog(evt)) => {
                                let _ = st_rn.app_handle.emit("gsm:consoleLog", &evt);
                                if let Some(srv) = st_rn.get_agent_server() {
                                    srv.publish_remote_console_log(&evt);
                                }
                            }
                            Ok(RemoteNodeEvent::BackupCompleted(rec)) => {
                                let _ = st_rn.app_handle.emit("gsm:backupCompleted", rec);
                            }
                            Ok(RemoteNodeEvent::Alert(alert)) => {
                                let _ = st_rn.app_handle.emit("gsm:serverAlert", &alert);
                                if let Some(bot) = st_rn.get_discord_bot() {
                                    bot.handle_remote_alert(&alert);
                                }
                            }
                            Ok(RemoteNodeEvent::Crash {
                                profile_id,
                                exit_code,
                                signal,
                                crash_log_path,
                                occurred_at,
                            }) => {
                                let payload = serde_json::json!({
                                    "profileId": profile_id,
                                    "exitCode": exit_code,
                                    "signal": signal,
                                    "crashLogPath": crash_log_path,
                                    "occurredAt": occurred_at,
                                });
                                let _ = st_rn.app_handle.emit("gsm:serverCrashed", &payload);
                                if let Some(bot) = st_rn.get_discord_bot() {
                                    bot.handle_remote_crash(&profile_id, exit_code);
                                }
                                if let Some(srv) = st_rn.get_agent_server() {
                                    srv.publish_remote_crash(payload);
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                });

                st_boot.sync_integrations().await;

                // Optional auto-update check after 4s
                let auto_chk = st_boot
                    .config
                    .read()
                    .map(|c| c.auto_check_updates)
                    .unwrap_or(true);
                if auto_chk {
                    let st_upd = st_boot.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(4)).await;
                        let (repo, token) = st_upd
                            .config
                            .read()
                            .map(|c| (c.update_repo.clone(), c.github_update_token.clone()))
                            .unwrap_or_default();
                        let u = AppUpdater::new(
                            &repo,
                            &token,
                            "GameServerManager",
                            Some(st_upd.root_dir.join("data").join("updater-state.json")),
                        );
                        if let Ok(res) = u
                            .check_for_updates(&st_upd.app_version, InstallMode::Portable, false)
                            .await
                        {
                            if let Ok(mut g) = st_upd.latest_update_check.write() {
                                *g = Some(res.clone());
                            }
                            if res.has_update {
                                let _ = st_upd.app_handle.emit("gsm:updateAvailable", res);
                            }
                        }
                    });
                }
            });

            Ok(())
        })
        .on_window_event(|win, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if let Some(st) = win.app_handle().try_state::<Arc<MasterAppState>>() {
                    if !st.is_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = win.hide();
                    }
                }
            }
            WindowEvent::Resized(_) => {
                let maximized = win.is_maximized().unwrap_or(false);
                let _ = win.emit(
                    "gsm:windowState",
                    serde_json::json!({ "maximized": maximized }),
                );
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            ipc::gsm_get_initial_state,
            ipc::gsm_get_locale,
            ipc::gsm_set_locale,
            ipc::gsm_get_console_history,
            ipc::gsm_list_backups,
            ipc::gsm_get_player_lists,
            ipc::gsm_run_player_action,
            ipc::gsm_get_default_quick_commands,
            ipc::gsm_get_global_settings,
            ipc::gsm_get_login_item_setting,
            ipc::gsm_set_login_item_setting,
            ipc::gsm_start_server,
            ipc::gsm_stop_server,
            ipc::gsm_restart_server,
            ipc::gsm_save_world,
            ipc::gsm_send_command,
            ipc::gsm_run_quick_command,
            ipc::gsm_broadcast,
            ipc::gsm_create_backup,
            ipc::gsm_delete_backup,
            ipc::gsm_open_folder,
            ipc::gsm_open_external_url,
            ipc::gsm_upsert_profile,
            ipc::gsm_delete_profile,
            ipc::gsm_test_discord_channel_sync,
            ipc::gsm_update_global_settings,
            ipc::gsm_regenerate_agent_key,
            ipc::gsm_get_discord_bot_profile,
            ipc::gsm_update_discord_bot_profile,
            ipc::gsm_pick_image_data_uri,
            ipc::gsm_read_server_properties,
            ipc::gsm_write_server_properties,
            ipc::gsm_list_mods,
            ipc::gsm_toggle_mod,
            ipc::gsm_import_mods,
            ipc::gsm_pick_mod_files,
            ipc::gsm_delete_mod,
            ipc::gsm_list_log_files,
            ipc::gsm_read_log_file,
            ipc::gsm_download_log_file,
            ipc::gsm_pull_latest_log,
            ipc::gsm_delete_log_file,
            ipc::gsm_clear_pulled_logs,
            ipc::gsm_get_app_logs_info,
            ipc::gsm_clear_app_logs,
            ipc::gsm_pull_agent_app_logs,
            ipc::gsm_clear_agent_app_logs,
            ipc::gsm_get_metrics_history,
            ipc::gsm_get_player_stats,
            ipc::gsm_detect_steam_cmd,
            ipc::gsm_run_steam_update,
            ipc::gsm_get_app_update_state,
            ipc::gsm_check_for_updates,
            ipc::gsm_download_and_install_update,
            ipc::gsm_skip_update_version,
            ipc::gsm_get_lan_discovery,
            ipc::gsm_scan_lan_subnet,
            ipc::gsm_probe_lan_host,
            ipc::gsm_get_nodes,
            ipc::gsm_add_node,
            ipc::gsm_disconnect_node,
            ipc::gsm_remove_node,
            ipc::gsm_reconnect_node,
            ipc::gsm_shutdown_all_on_node,
            ipc::gsm_shutdown_all_nodes,
            ipc::gsm_import_lan_server,
            ipc::gsm_window_ready,
            ipc::gsm_window_minimize,
            ipc::gsm_window_toggle_maximize,
            ipc::gsm_window_is_maximized,
            ipc::gsm_window_close,
            ipc::gsm_window_start_drag,
            ipc::gsm_window_start_resize,
            ipc::gsm_window_set_zoom,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Game Server Manager");
}
