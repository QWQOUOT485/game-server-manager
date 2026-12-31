use crate::adapter::{CommandChannel, ConsoleSignal, GameAdapter, ShutdownRequest};
use crate::app_logger::write_crash_log;
use crate::backup_manager::BackupManager;
use crate::config_loader::{delete_profile_file, load_profiles, save_profile};
use crate::events::{ConsoleLogEvent, EventBus, GsmEvent, LogLevel, ServerCrashedEvent, StateChangedEvent};
use crate::metrics_probe::{clear_process_metric_sample, probe_process_metrics};
use crate::path_utils::{is_same_or_parent, iso_now, normalize_lexical_path, normalize_path_for_compare, path_root_string};
use crate::process_runner::{
    has_live_child_processes, is_press_any_key_prompt, is_strong_post_stop_prompt, ProcessRunner,
};
use crate::steamcmd::{build_steamcmd_args, detect_steamcmd, run_steamcmd_process, SteamUpdateResult};
use crate::telemetry_store::TelemetryStore;
use crate::types::{
    AdapterKind, BackupRecord, BackupTrigger, ClosingInfo, GlobalRuntimeConfig, PlayerInfo,
    ServerLifecycleState, ServerProfile, ServerSnapshot, StopOptions,
};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

struct ManagedRuntime {
    profile: ServerProfile,
    runner: ProcessRunner,
    state: ServerLifecycleState,
    snapshot: ServerSnapshot,
    detected_port: Option<u16>,
    last_probe_error: Option<String>,
    closing: Option<ClosingInfo>,
    tracked_players: HashMap<String, PlayerInfo>,
    stop_cancel: Option<CancellationToken>,
    closing_until_epoch: Option<std::time::Instant>,
    is_operation_busy: bool,
    generation: u64,
    ready_in_flight: bool,
    post_stop_dismiss_gen: Option<u64>,
}

struct RunnerChannel {
    runner: ProcessRunner,
}

impl CommandChannel for RunnerChannel {
    fn write_stdin(&self, command: &str) -> bool {
        self.runner.write_stdin(command)
    }

    fn get_secret(&self, secret_ref: &str) -> Option<String> {
        let trimmed = secret_ref.trim();
        if trimmed.len() <= 7
            || !trimmed[..7].eq_ignore_ascii_case("SECRET_")
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return None;
        }
        std::env::var(trimmed).ok().filter(|s| !s.is_empty())
    }
}

pub fn validate_deletable_working_dir(
    working_dir: &str,
    root_dir: &Path,
    all_profiles: &[ServerProfile],
    target_profile_id: &str,
) -> anyhow::Result<PathBuf> {
    let trimmed = working_dir.trim();
    if trimmed.is_empty() {
        anyhow::bail!("此伺服器設定檔未設定工作目錄路徑，無法刪除伺服器檔案");
    }
    let resolved_lex = normalize_lexical_path(Path::new(trimmed));
    if !resolved_lex.exists() {
        anyhow::bail!("找不到伺服器資料夾：{}", resolved_lex.display());
    }
    if !resolved_lex.is_dir() {
        anyhow::bail!("指定的工作目錄不是資料夾：{}", resolved_lex.display());
    }
    let resolved = fs::canonicalize(&resolved_lex)
        .map_err(|_| anyhow::anyhow!("無法解析伺服器資料夾實際路徑：{}", resolved_lex.display()))?;
    let root = path_root_string(&resolved);
    if normalize_path_for_compare(&resolved) == normalize_path_for_compare(Path::new(&root)) {
        anyhow::bail!("拒絕刪除磁碟根目錄：{}", resolved.display());
    }
    let mut protected = vec![root_dir.to_path_buf(), std::env::temp_dir()];
    if let Ok(cwd) = std::env::current_dir() {
        protected.push(cwd);
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        protected.push(PathBuf::from(home));
    }
    for pd in protected {
        let pd_real = fs::canonicalize(&pd).unwrap_or(pd);
        if is_same_or_parent(&resolved, &pd_real) {
            anyhow::bail!("安全防護已拒絕刪除系統或程式重要目錄：{}", resolved.display());
        }
    }
    let subtrees: Vec<PathBuf> = if cfg!(windows) {
        vec![
            Path::new(&root).join("Windows"),
            Path::new(&root).join("Program Files"),
            Path::new(&root).join("Program Files (x86)"),
            Path::new(&root).join("ProgramData"),
            Path::new(&root).join("Boot"),
            Path::new(&root).join("Recovery"),
        ]
    } else {
        vec![
            PathBuf::from("/usr"),
            PathBuf::from("/etc"),
            PathBuf::from("/var"),
            PathBuf::from("/bin"),
            PathBuf::from("/sbin"),
        ]
    };
    for sd in subtrees {
        if is_same_or_parent(&sd, &resolved) {
            anyhow::bail!("安全防護已拒絕刪除系統目錄：{}", resolved.display());
        }
    }
    let exact_sys: Vec<PathBuf> = if cfg!(windows) {
        vec![Path::new(&root).join("Users")]
    } else {
        vec![PathBuf::from("/home"), PathBuf::from("/root")]
    };
    for sd in exact_sys {
        if normalize_path_for_compare(&resolved) == normalize_path_for_compare(&sd) {
            anyhow::bail!("安全防護已拒絕刪除系統目錄：{}", resolved.display());
        }
    }
    for p in all_profiles {
        if p.id == target_profile_id {
            continue;
        }
        let other = p.launch.working_dir.trim();
        if other.is_empty() {
            continue;
        }
        let other_real = fs::canonicalize(other).unwrap_or_else(|_| PathBuf::from(other));
        if is_same_or_parent(&resolved, &other_real) || is_same_or_parent(&other_real, &resolved) {
            anyhow::bail!(
                "此資料夾與其他伺服器「{}」共用或互為上下層目錄，已拒絕刪除以避免誤刪",
                p.name
            );
        }
    }
    Ok(resolved)
}

pub struct ServerManager {
    pub config: GlobalRuntimeConfig,
    pub events: EventBus,
    pub backups: BackupManager,
    pub telemetry: Arc<TelemetryStore>,
    adapters: RwLock<HashMap<AdapterKind, Arc<dyn GameAdapter>>>,
    servers: Mutex<HashMap<String, ManagedRuntime>>,
    poll_handle: Mutex<Option<JoinHandle<()>>>,
    is_polling: AtomicBool,
    shutting_down: AtomicBool,
}

impl ServerManager {
    pub fn new(config: GlobalRuntimeConfig) -> Arc<Self> {
        let backups = BackupManager::new(Some(config.root_dir.join("backups")));
        let telemetry = Arc::new(TelemetryStore::new(Some(
            config.root_dir.join("data").join("telemetry.json"),
        )));
        Arc::new(Self {
            config,
            events: EventBus::new(512),
            backups,
            telemetry,
            adapters: RwLock::new(HashMap::new()),
            servers: Mutex::new(HashMap::new()),
            poll_handle: Mutex::new(None),
            is_polling: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
        })
    }

    pub fn register_adapter(&self, adapter: Arc<dyn GameAdapter>) {
        if let Ok(mut map) = self.adapters.write() {
            map.insert(adapter.kind(), adapter);
        }
    }

    pub fn get_adapter(&self, kind: AdapterKind) -> anyhow::Result<Arc<dyn GameAdapter>> {
        self.adapters
            .read()
            .ok()
            .and_then(|m| m.get(&kind).cloned())
            .ok_or_else(|| anyhow::anyhow!("找不到適配器: {}", kind.as_str()))
    }

    fn detect_version(&self, profile: &ServerProfile) -> Option<String> {
        self.adapters
            .read()
            .ok()
            .and_then(|m| m.get(&profile.adapter).cloned())
            .and_then(|a| a.detect_installed_version(profile))
    }

    fn create_runtime(&self, profile: ServerProfile) -> ManagedRuntime {
        let version = self.detect_version(&profile);
        let snap = ServerSnapshot {
            profile_id: profile.id.clone(),
            name: profile.name.clone(),
            adapter: profile.adapter,
            state: ServerLifecycleState::Offline,
            managed_by_app: false,
            pid: None,
            version,
            motd: None,
            players: Vec::new(),
            player_count: 0,
            player_count_known: None,
            max_players: None,
            latency_ms: None,
            probe_error: None,
            port: Some(profile.network.port),
            metrics: None,
            closing: None,
            backing_up: None,
            checked_at: iso_now(),
        };
        let runner = ProcessRunner::new(profile.id.clone(), 600);
        ManagedRuntime {
            profile,
            runner,
            state: ServerLifecycleState::Offline,
            snapshot: snap,
            detected_port: None,
            last_probe_error: None,
            closing: None,
            tracked_players: HashMap::new(),
            stop_cancel: None,
            closing_until_epoch: None,
            is_operation_busy: false,
            generation: 0,
            ready_in_flight: false,
            post_stop_dismiss_gen: None,
        }
    }

    pub fn load_all_profiles(&self) -> Vec<ServerProfile> {
        let profiles = load_profiles(&self.config.profiles_dir);
        let mut loaded_ids = std::collections::HashSet::new();
        if let Ok(mut servers) = self.servers.lock() {
            for p in &profiles {
                loaded_ids.insert(p.id.clone());
                if let Some(existing) = servers.get_mut(&p.id) {
                    let launch_changed = existing.profile.adapter != p.adapter
                        || existing.profile.launch.working_dir != p.launch.working_dir
                        || existing.profile.launch.executable != p.launch.executable;
                    if existing.profile.network.port != p.network.port {
                        existing.detected_port = None;
                    }
                    existing.profile = p.clone();
                    existing.generation += 1;
                    existing.ready_in_flight = false;
                    let ver = if launch_changed {
                        self.detect_version(p)
                    } else {
                        existing
                            .snapshot
                            .version
                            .clone()
                            .or_else(|| self.detect_version(p))
                    };
                    existing.snapshot.name = p.name.clone();
                    existing.snapshot.adapter = p.adapter;
                    existing.snapshot.version = ver;
                    existing.snapshot.port = Some(existing.detected_port.unwrap_or(p.network.port));
                } else {
                    let rt = self.create_runtime(p.clone());
                    servers.insert(p.id.clone(), rt);
                }
            }
            servers.retain(|id, rt| loaded_ids.contains(id) || rt.runner.is_running());
        }
        profiles
    }

    pub fn get_profiles(&self) -> Vec<ServerProfile> {
        let mut list: Vec<ServerProfile> = self
            .servers
            .lock()
            .map(|m| m.values().map(|rt| rt.profile.clone()).collect())
            .unwrap_or_default();
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }

    pub fn get_profile(&self, profile_id: &str) -> Option<ServerProfile> {
        self.servers
            .lock()
            .ok()
            .and_then(|m| m.get(profile_id).map(|rt| rt.profile.clone()))
    }

    pub fn upsert_profile(&self, profile: ServerProfile) -> anyhow::Result<ServerProfile> {
        let saved = save_profile(&self.config.profiles_dir, &profile)?;
        let mut emit_snap = None;
        let mut emit_state = None;
        if let Ok(mut servers) = self.servers.lock() {
            if let Some(existing) = servers.get_mut(&saved.id) {
                let port_changed = existing.profile.network.port != saved.network.port;
                let launch_changed = existing.profile.adapter != saved.adapter
                    || existing.profile.launch.working_dir != saved.launch.working_dir
                    || existing.profile.launch.executable != saved.launch.executable;
                existing.profile = saved.clone();
                existing.generation += 1;
                existing.ready_in_flight = false;
                if port_changed {
                    existing.detected_port = None;
                }
                if !saved.enabled && !existing.runner.is_running() {
                    let prev = existing.state;
                    existing.closing = None;
                    existing.closing_until_epoch = None;
                    existing.tracked_players.clear();
                    existing.last_probe_error = None;
                    existing.state = ServerLifecycleState::Offline;
                    existing.snapshot.name = saved.name.clone();
                    existing.snapshot.adapter = saved.adapter;
                    existing.snapshot.state = ServerLifecycleState::Offline;
                    existing.snapshot.managed_by_app = false;
                    existing.snapshot.pid = None;
                    existing.snapshot.players.clear();
                    existing.snapshot.player_count = 0;
                    existing.snapshot.latency_ms = None;
                    existing.snapshot.probe_error = None;
                    existing.snapshot.metrics = None;
                    existing.snapshot.closing = None;
                    existing.snapshot.port = Some(saved.network.port);
                    existing.snapshot.checked_at = iso_now();
                    if prev != ServerLifecycleState::Offline {
                        emit_state = Some(StateChangedEvent {
                            profile_id: saved.id.clone(),
                            previous_state: prev,
                            current_state: ServerLifecycleState::Offline,
                            snapshot: existing.snapshot.clone(),
                        });
                    }
                    emit_snap = Some(existing.snapshot.clone());
                } else {
                    let ver = if launch_changed {
                        self.detect_version(&saved)
                    } else {
                        existing
                            .snapshot
                            .version
                            .clone()
                            .or_else(|| self.detect_version(&saved))
                    };
                    existing.snapshot.name = saved.name.clone();
                    existing.snapshot.adapter = saved.adapter;
                    existing.snapshot.version = ver;
                    existing.snapshot.port =
                        Some(existing.detected_port.unwrap_or(saved.network.port));
                    emit_snap = Some(existing.snapshot.clone());
                }
            } else {
                let rt = self.create_runtime(saved.clone());
                emit_snap = Some(rt.snapshot.clone());
                servers.insert(saved.id.clone(), rt);
            }
        }
        if let Some(st) = emit_state {
            self.events.emit(GsmEvent::StateChanged(st));
        }
        if let Some(s) = emit_snap {
            self.events.emit(GsmEvent::SnapshotUpdated(s));
        }
        Ok(saved)
    }

    pub fn remove_profile(&self, profile_id: &str, delete_files: bool) -> anyhow::Result<bool> {
        let all_profiles = self.get_profiles();
        let working_dir = {
            let servers = self
                .servers
                .lock()
                .map_err(|_| anyhow::anyhow!("server lock poisoned"))?;
            if let Some(rt) = servers.get(profile_id) {
                if rt.runner.is_running() {
                    anyhow::bail!("伺服器仍在執行中，請先安全關服再刪除設定檔");
                }
                if rt.is_operation_busy {
                    anyhow::bail!("伺服器正在執行其他作業中，請稍候再刪除");
                }
                if delete_files
                    && matches!(
                        rt.state,
                        ServerLifecycleState::Online
                            | ServerLifecycleState::Starting
                            | ServerLifecycleState::Closing
                    )
                {
                    anyhow::bail!("偵測到伺服器仍在運行中，請先完全關服再刪除伺服器檔案");
                }
                Some(rt.profile.launch.working_dir.clone())
            } else {
                None
            }
        };
        if self.backups.is_backing_up(profile_id) {
            anyhow::bail!("伺服器正在執行備份中，請待備份完成後再刪除");
        }
        if delete_files {
            let dir = working_dir.unwrap_or_default();
            let resolved =
                validate_deletable_working_dir(&dir, &self.config.root_dir, &all_profiles, profile_id)?;
            fs::remove_dir_all(resolved)?;
        }
        if let Ok(mut servers) = self.servers.lock() {
            servers.remove(profile_id);
        }
        delete_profile_file(&self.config.profiles_dir, profile_id)
    }

    pub fn get_snapshots(&self, public_only: bool) -> Vec<ServerSnapshot> {
        let mut list: Vec<ServerSnapshot> = self
            .servers
            .lock()
            .map(|m| {
                m.values()
                    .filter(|rt| !public_only || rt.profile.public_visible)
                    .map(|rt| rt.snapshot.clone())
                    .collect()
            })
            .unwrap_or_default();
        list.sort_by(|a, b| a.profile_id.cmp(&b.profile_id));
        list
    }

    pub fn get_snapshot(&self, profile_id: &str) -> Option<ServerSnapshot> {
        self.servers
            .lock()
            .ok()
            .and_then(|m| m.get(profile_id).map(|rt| rt.snapshot.clone()))
    }

    pub fn get_console_history(&self, profile_id: &str) -> Vec<ConsoleLogEvent> {
        self.servers
            .lock()
            .ok()
            .and_then(|m| m.get(profile_id).map(|rt| rt.runner.get_history()))
            .unwrap_or_default()
    }

    pub fn has_running_managed_servers(&self) -> bool {
        self.servers
            .lock()
            .map(|m| m.values().any(|rt| rt.runner.is_running()))
            .unwrap_or(false)
    }

    pub fn start_monitoring(self: &Arc<Self>) {
        let Ok(mut guard) = self.poll_handle.lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }
        let mgr = self.clone();
        let interval_ms = self.config.poll_interval_ms.max(3000);
        *guard = Some(tokio::spawn(async move {
            mgr.poll_all_servers().await;
            let mut ticker = tokio::time::interval(std::time::Duration::from_millis(interval_ms));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                mgr.poll_all_servers().await;
            }
        }));
    }

    pub fn stop_monitoring(&self) {
        if let Ok(mut guard) = self.poll_handle.lock() {
            if let Some(h) = guard.take() {
                h.abort();
            }
        }
        self.telemetry.flush();
    }

    fn push_system_log(&self, profile_id: &str, line: &str, level: LogLevel) {
        let evt = {
            self.servers
                .lock()
                .ok()
                .and_then(|m| m.get(profile_id).map(|rt| rt.runner.push_system_log(line, level)))
        };
        if let Some(e) = evt {
            self.events.emit(GsmEvent::ConsoleLog(e));
        }
    }

    fn transition_state(
        &self,
        profile_id: &str,
        next: ServerLifecycleState,
    ) -> Option<ServerSnapshot> {
        let (evt, snap) = {
            let mut servers = self.servers.lock().ok()?;
            let rt = servers.get_mut(profile_id)?;
            let prev = rt.state;
            rt.state = next;
            rt.snapshot.state = next;
            rt.snapshot.checked_at = iso_now();
            let s = rt.snapshot.clone();
            if prev != next {
                (
                    Some(StateChangedEvent {
                        profile_id: profile_id.to_string(),
                        previous_state: prev,
                        current_state: next,
                        snapshot: s.clone(),
                    }),
                    s,
                )
            } else {
                (None, s)
            }
        };
        if let Some(e) = evt {
            self.events.emit(GsmEvent::StateChanged(e));
        }
        self.events.emit(GsmEvent::SnapshotUpdated(snap.clone()));
        Some(snap)
    }

    fn acquire_busy(&self, profile_id: &str) -> anyhow::Result<(ServerProfile, ProcessRunner)> {
        let mut servers = self
            .servers
            .lock()
            .map_err(|_| anyhow::anyhow!("server lock poisoned"))?;
        let rt = servers
            .get_mut(profile_id)
            .ok_or_else(|| anyhow::anyhow!("找不到伺服器設定檔 ({profile_id})"))?;
        if rt.is_operation_busy {
            anyhow::bail!("伺服器「{}」正在執行其他作業中，請稍候再試", rt.profile.name);
        }
        rt.is_operation_busy = true;
        Ok((rt.profile.clone(), rt.runner.clone()))
    }

    fn release_busy(&self, profile_id: &str) {
        if let Ok(mut servers) = self.servers.lock() {
            if let Some(rt) = servers.get_mut(profile_id) {
                rt.is_operation_busy = false;
            }
        }
    }

    pub async fn start_server(self: &Arc<Self>, profile_id: &str) -> anyhow::Result<ServerSnapshot> {
        if self.shutting_down.load(Ordering::SeqCst) {
            anyhow::bail!("管理程式正在關閉中，已拒絕啟動伺服器");
        }
        let (profile, runner) = self.acquire_busy(profile_id)?;
        let res = self.execute_start_server(&profile, &runner).await;
        self.release_busy(profile_id);
        res
    }

    async fn execute_start_server(
        self: &Arc<Self>,
        profile: &ServerProfile,
        runner: &ProcessRunner,
    ) -> anyhow::Result<ServerSnapshot> {
        let state = self
            .get_snapshot(&profile.id)
            .map(|s| s.state)
            .unwrap_or(ServerLifecycleState::Offline);
        if runner.is_running()
            || matches!(
                state,
                ServerLifecycleState::Starting | ServerLifecycleState::Closing
            )
        {
            anyhow::bail!("伺服器「{}」目前狀態為 {}，無法重複啟動", profile.name, state.as_str());
        }

        let adapter = self.get_adapter(profile.adapter)?;
        let channel = RunnerChannel {
            runner: runner.clone(),
        };

        let pre_probe = adapter.probe_status(profile, &channel).await;
        if pre_probe.reachable {
            if let Ok(mut servers) = self.servers.lock() {
                if let Some(rt) = servers.get_mut(&profile.id) {
                    rt.snapshot.managed_by_app = false;
                    rt.snapshot.version = pre_probe.version.or(rt.snapshot.version.take());
                    rt.snapshot.motd = pre_probe.motd;
                    let players = pre_probe.players.unwrap_or_default();
                    rt.snapshot.player_count = pre_probe.player_count.unwrap_or(players.len());
                    rt.snapshot.player_count_known = pre_probe.player_count_known;
                    rt.snapshot.players = players;
                    rt.snapshot.max_players = pre_probe.max_players;
                    rt.snapshot.latency_ms = pre_probe.latency_ms;
                }
            }
            self.transition_state(&profile.id, ServerLifecycleState::Online);
            anyhow::bail!(
                "偵測到伺服器「{}」已在 Port {} 運行中（外部啟動），不重複啟動",
                profile.name,
                profile.network.port
            );
        }

        if profile.launch.executable.trim().is_empty()
            || profile.launch.working_dir.trim().is_empty()
        {
            anyhow::bail!(
                "此設定檔未設定本機執行檔路徑（純監控模式），請在伺服器主機端或透過「機台看板」配對接收器節點後啟動。"
            );
        }

        let spec = adapter.build_launch_spec(profile);
        let start_gen = {
            if let Ok(mut servers) = self.servers.lock() {
                if let Some(rt) = servers.get_mut(&profile.id) {
                    rt.tracked_players.clear();
                    rt.closing = None;
                    rt.closing_until_epoch = None;
                    rt.detected_port = None;
                    rt.last_probe_error = None;
                    rt.ready_in_flight = false;
                    rt.generation += 1;
                    rt.generation
                } else {
                    0
                }
            } else {
                0
            }
        };

        self.push_system_log(
            &profile.id,
            &format!("正在啟動「{}」({})", profile.name, spec.command),
            LogLevel::System,
        );

        let mgr_line = self.clone();
        let pid_line = profile.id.clone();
        let adapter_line = adapter.clone();
        let profile_line = profile.clone();
        let mgr_exit = self.clone();
        let pid_exit = profile.id.clone();

        let pid = runner.start(
            &spec,
            move |evt| {
                let line = evt.line.clone();
                mgr_line.events.emit(GsmEvent::ConsoleLog(evt));
                mgr_line.handle_console_line(&pid_line, &adapter_line, &profile_line, &line);
            },
            move |code, signal| {
                mgr_exit.handle_process_exit(&pid_exit, code, signal);
            },
        )?;

        let fast_exit_snap = {
            if let Ok(mut servers) = self.servers.lock() {
                if let Some(rt) = servers.get_mut(&profile.id) {
                    if rt.generation == start_gen && runner.is_running() {
                        rt.snapshot.managed_by_app = true;
                        rt.snapshot.pid = Some(pid);
                        rt.snapshot.players.clear();
                        rt.snapshot.player_count = 0;
                        rt.snapshot.closing = None;
                        rt.snapshot.probe_error = None;
                        None
                    } else {
                        Some(rt.snapshot.clone())
                    }
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(snap) = fast_exit_snap {
            return Ok(snap);
        }
        Ok(self
            .transition_state(&profile.id, ServerLifecycleState::Starting)
            .unwrap())
    }

    fn handle_console_line(
        self: &Arc<Self>,
        profile_id: &str,
        adapter: &Arc<dyn GameAdapter>,
        profile: &ServerProfile,
        line: &str,
    ) {
        match adapter.parse_console_line(profile, line) {
            ConsoleSignal::Ready => {
                let (should_probe, gen) = {
                    let Ok(mut servers) = self.servers.lock() else {
                        return;
                    };
                    let Some(rt) = servers.get_mut(profile_id) else {
                        return;
                    };
                    if rt.state == ServerLifecycleState::Starting && !rt.ready_in_flight {
                        rt.ready_in_flight = true;
                        (true, rt.generation)
                    } else {
                        (false, rt.generation)
                    }
                };
                if should_probe {
                    let mgr = self.clone();
                    let pid = profile_id.to_string();
                    tokio::spawn(async move {
                        mgr.poll_single_server(&pid).await;
                        let mut mark_online = false;
                        if let Ok(mut servers) = mgr.servers.lock() {
                            if let Some(rt) = servers.get_mut(&pid) {
                                if rt.generation == gen {
                                    rt.ready_in_flight = false;
                                    if rt.state == ServerLifecycleState::Starting
                                        && rt.runner.is_running()
                                    {
                                        mark_online = true;
                                    }
                                }
                            }
                        }
                        if mark_online {
                            mgr.transition_state(&pid, ServerLifecycleState::Online);
                        }
                    });
                }
            }
            ConsoleSignal::Listening { port } => {
                if let Ok(mut servers) = self.servers.lock() {
                    if let Some(rt) = servers.get_mut(profile_id) {
                        rt.detected_port = Some(port);
                        rt.snapshot.port = Some(port);
                    }
                }
            }
            ConsoleSignal::Saved => {
                self.push_system_log(profile_id, "偵測到遊戲世界存檔完成", LogLevel::System);
            }
            ConsoleSignal::PlayerJoin { player_name } => {
                let key = player_name.to_ascii_lowercase();
                if let Ok(mut servers) = self.servers.lock() {
                    if let Some(rt) = servers.get_mut(profile_id) {
                        rt.tracked_players.insert(
                            key,
                            PlayerInfo {
                                name: player_name,
                                id: None,
                                level: None,
                            },
                        );
                        rt.snapshot.players = rt.tracked_players.values().cloned().collect();
                        rt.snapshot.player_count = rt.snapshot.players.len();
                    }
                }
            }
            ConsoleSignal::PlayerLeave { player_name } => {
                let key = player_name.to_ascii_lowercase();
                if let Ok(mut servers) = self.servers.lock() {
                    if let Some(rt) = servers.get_mut(profile_id) {
                        rt.tracked_players.remove(&key);
                        rt.snapshot.players = rt.tracked_players.values().cloned().collect();
                        rt.snapshot.player_count = rt.snapshot.players.len();
                    }
                }
            }
            ConsoleSignal::Fatal { detail } => {
                self.push_system_log(
                    profile_id,
                    &format!("偵測到嚴重錯誤：{detail}"),
                    LogLevel::Error,
                );
            }
            ConsoleSignal::None => {}
        }

        if is_press_any_key_prompt(line) {
            let dismiss_info = {
                if let Ok(mut servers) = self.servers.lock() {
                    if let Some(rt) = servers.get_mut(profile_id) {
                        let is_closing = rt.state == ServerLifecycleState::Closing;
                        let strong = is_strong_post_stop_prompt(line);
                        if rt.runner.is_running()
                            && (is_closing || strong || rt.runner.is_win_batch())
                            && rt.post_stop_dismiss_gen != Some(rt.generation)
                        {
                            rt.post_stop_dismiss_gen = Some(rt.generation);
                            Some((rt.runner.clone(), rt.generation, is_closing, strong))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some((runner, gen, was_closing, strong)) = dismiss_info {
                self.push_system_log(
                    profile_id,
                    "偵測到啟動腳本停留在「按任意鍵關閉」提示，已自動送出按鍵結束外殼程序",
                    LogLevel::System,
                );
                runner.write_stdin("");
                let mgr = self.clone();
                let pid_str = profile_id.to_string();
                tokio::spawn(async move {
                    let wait1 = runner
                        .wait_for_exit(std::time::Duration::from_millis(1500))
                        .await;
                    if wait1.exited || !runner.is_running() {
                        return;
                    }
                    let same_gen = mgr
                        .servers
                        .lock()
                        .ok()
                        .and_then(|s| s.get(&pid_str).map(|rt| rt.generation == gen))
                        .unwrap_or(false);
                    if !same_gen {
                        return;
                    }
                    runner.write_stdin("");
                    runner.close_stdin();
                    let wait2 = runner
                        .wait_for_exit(std::time::Duration::from_millis(2000))
                        .await;
                    if wait2.exited || !runner.is_running() {
                        return;
                    }
                    let (still_same, still_closing) = mgr
                        .servers
                        .lock()
                        .ok()
                        .and_then(|s| {
                            s.get(&pid_str).map(|rt| {
                                (
                                    rt.generation == gen,
                                    rt.state == ServerLifecycleState::Closing,
                                )
                            })
                        })
                        .unwrap_or((false, false));
                    if !still_same {
                        return;
                    }
                    let no_children = runner
                        .pid()
                        .and_then(has_live_child_processes)
                        .map(|has| !has)
                        .unwrap_or(false);
                    if was_closing || still_closing || strong || no_children {
                        mgr.push_system_log(
                            &pid_str,
                            "外殼程序仍停留在關閉提示，已安全結束外殼程序",
                            LogLevel::System,
                        );
                        runner.force_kill();
                    }
                });
            }
        }
    }

    fn handle_process_exit(&self, profile_id: &str, code: Option<i32>, signal: Option<String>) {
        let (was_closing, old_pid, history_tail, profile_name) = {
            let Ok(mut servers) = self.servers.lock() else {
                return;
            };
            let Some(rt) = servers.get_mut(profile_id) else {
                return;
            };
            if let Some(cancel) = rt.stop_cancel.take() {
                cancel.cancel();
            }
            let was_closing = rt.state == ServerLifecycleState::Closing;
            let old_pid = rt.snapshot.pid;
            let history: String = rt
                .runner
                .get_history()
                .iter()
                .rev()
                .take(80)
                .rev()
                .map(|e| format!("[{}] {}", e.timestamp, e.line))
                .collect::<Vec<_>>()
                .join("\n");
            let name = rt.profile.name.clone();
            rt.closing = None;
            rt.closing_until_epoch = None;
            rt.tracked_players.clear();
            rt.detected_port = None;
            rt.last_probe_error = None;
            rt.ready_in_flight = false;
            rt.post_stop_dismiss_gen = None;
            rt.generation += 1;
            rt.snapshot.managed_by_app = false;
            rt.snapshot.pid = None;
            rt.snapshot.players.clear();
            rt.snapshot.player_count = 0;
            rt.snapshot.latency_ms = None;
            rt.snapshot.probe_error = None;
            rt.snapshot.metrics = None;
            rt.snapshot.closing = None;
            (was_closing, old_pid, history, name)
        };

        if let Some(p) = old_pid {
            clear_process_metric_sample(p);
        }

        if was_closing || code == Some(0) {
            self.push_system_log(
                profile_id,
                &format!(
                    "伺服器「{profile_name}」已安全關閉 (exit={})",
                    code.map(|c| c.to_string()).unwrap_or_else(|| "null".into())
                ),
                LogLevel::System,
            );
            self.transition_state(profile_id, ServerLifecycleState::Offline);
        } else {
            let crash_path = write_crash_log(
                &self.config.crash_logs_dir,
                profile_id,
                &format!(
                    "Server: {profile_name} ({profile_id})\nExit code: {code:?}\nSignal: {signal:?}\n\n--- Last Console Output ---\n{history_tail}"
                ),
            )
            .map(|p| p.to_string_lossy().to_string());
            self.push_system_log(
                profile_id,
                &format!(
                    "伺服器「{profile_name}」異常終止 (exit={code:?}, signal={signal:?})"
                ),
                LogLevel::Error,
            );
            self.transition_state(profile_id, ServerLifecycleState::Offline);
            self.events.emit(GsmEvent::ServerCrashed(ServerCrashedEvent {
                profile_id: profile_id.to_string(),
                exit_code: code,
                signal,
                crash_log_path: crash_path,
                occurred_at: iso_now(),
            }));
        }
    }

    pub async fn stop_server(
        self: &Arc<Self>,
        profile_id: &str,
        options: StopOptions,
    ) -> anyhow::Result<ServerSnapshot> {
        let (profile, runner) = self.acquire_busy(profile_id)?;
        let res = self.execute_stop_server(&profile, &runner, options).await;
        self.release_busy(profile_id);
        res
    }

    async fn execute_stop_server(
        self: &Arc<Self>,
        profile: &ServerProfile,
        runner: &ProcessRunner,
        options: StopOptions,
    ) -> anyhow::Result<ServerSnapshot> {
        let prev_state = self
            .get_snapshot(&profile.id)
            .map(|s| s.state)
            .unwrap_or(ServerLifecycleState::Offline);
        if prev_state == ServerLifecycleState::Offline && !runner.is_running() {
            return Ok(self.get_snapshot(&profile.id).unwrap());
        }

        let adapter = self.get_adapter(profile.adapter)?;
        let channel = RunnerChannel {
            runner: runner.clone(),
        };
        let is_restart = options.is_restart == Some(true);
        let default_countdown = profile
            .adapter_options
            .get("defaultShutdownCountdownSec")
            .and_then(|v| v.as_u64())
            .unwrap_or(30);
        let default_msg = profile
            .adapter_options
            .get("defaultShutdownMessage")
            .and_then(|v| v.as_str())
            .unwrap_or(if is_restart {
                "伺服器即將重啟，請注意保存進度"
            } else {
                "伺服器即將關閉，請注意保存進度"
            });

        let countdown_sec = options.countdown_sec.unwrap_or(default_countdown);
        let message = options
            .message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_msg)
            .to_string();

        let until = (chrono::Utc::now() + chrono::Duration::seconds(countdown_sec as i64))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let closing = ClosingInfo {
            until,
            message: message.clone(),
            is_restart,
        };
        if let Ok(mut servers) = self.servers.lock() {
            if let Some(rt) = servers.get_mut(&profile.id) {
                rt.generation += 1;
                rt.closing = Some(closing.clone());
                rt.snapshot.closing = Some(closing);
            }
        }
        self.transition_state(&profile.id, ServerLifecycleState::Closing);
        self.push_system_log(
            &profile.id,
            &format!(
                "{}流程已啟動（倒數 {countdown_sec} 秒）：{message}",
                if is_restart { "重啟" } else { "關閉" }
            ),
            LogLevel::System,
        );

        if options.skip_pre_shutdown_backup != Some(true)
            && profile.backup.enabled
            && profile.backup.backup_before_shutdown
        {
            self.push_system_log(&profile.id, "正在執行關服前自動備份...", LogLevel::System);
            if let Err(err) = self
                .create_backup(&profile.id, BackupTrigger::PreShutdown)
                .await
            {
                self.push_system_log(
                    &profile.id,
                    &format!("關服前自動備份失敗，仍繼續安全關服: {err}"),
                    LogLevel::Warn,
                );
            }
            let refreshed = (chrono::Utc::now() + chrono::Duration::seconds(countdown_sec as i64))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            if let Ok(mut servers) = self.servers.lock() {
                if let Some(rt) = servers.get_mut(&profile.id) {
                    if let Some(ref mut c) = rt.closing {
                        c.until = refreshed;
                    }
                    rt.snapshot.closing = rt.closing.clone();
                }
            }
        }

        let cancel_token = CancellationToken::new();
        if let Ok(mut servers) = self.servers.lock() {
            if let Some(rt) = servers.get_mut(&profile.id) {
                rt.stop_cancel = Some(cancel_token.clone());
            }
        }

        let stop_res = adapter
            .graceful_shutdown(
                profile,
                &channel,
                ShutdownRequest {
                    countdown_sec,
                    message,
                    is_restart,
                    cancel_token: cancel_token.clone(),
                },
            )
            .await;

        if let Ok(mut servers) = self.servers.lock() {
            if let Some(rt) = servers.get_mut(&profile.id) {
                rt.stop_cancel = None;
            }
        }

        if let Err(err) = stop_res {
            if cancel_token.is_cancelled() && !runner.is_running() {
                return Ok(self.get_snapshot(&profile.id).unwrap());
            }
            if let Ok(mut servers) = self.servers.lock() {
                if let Some(rt) = servers.get_mut(&profile.id) {
                    if rt.state == ServerLifecycleState::Closing {
                        rt.closing = None;
                        rt.snapshot.closing = None;
                    }
                }
            }
            let restore = if prev_state == ServerLifecycleState::Starting {
                ServerLifecycleState::Starting
            } else {
                ServerLifecycleState::Online
            };
            self.transition_state(&profile.id, restore);
            return Err(err);
        }

        if runner.is_running() {
            let stop_gen = self
                .servers
                .lock()
                .ok()
                .and_then(|s| s.get(&profile.id).map(|rt| rt.generation));
            let batch_watcher = if runner.is_win_batch() {
                let mgr_w = self.clone();
                let pid_w = profile.id.clone();
                let runner_w = runner.clone();
                Some(tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                    let mut zero_child_streak = 0u8;
                    while runner_w.is_running() {
                        let same = mgr_w
                            .servers
                            .lock()
                            .ok()
                            .and_then(|s| {
                                s.get(&pid_w).map(|rt| {
                                    Some(rt.generation) == stop_gen
                                        && rt.state == ServerLifecycleState::Closing
                                })
                            })
                            .unwrap_or(false);
                        if !same {
                            break;
                        }
                        if runner_w.pid().and_then(has_live_child_processes) == Some(false) {
                            zero_child_streak = zero_child_streak.saturating_add(1);
                            if zero_child_streak >= 2 {
                                mgr_w.push_system_log(
                                    &pid_w,
                                    "偵測到遊戲程序已結束但批次外殼仍在等待輸入，正在自動關閉外殼...",
                                    LogLevel::System,
                                );
                                runner_w.write_stdin("");
                                let w1 = runner_w
                                    .wait_for_exit(std::time::Duration::from_millis(1200))
                                    .await;
                                if w1.exited || !runner_w.is_running() {
                                    break;
                                }
                                runner_w.close_stdin();
                                let w2 = runner_w
                                    .wait_for_exit(std::time::Duration::from_millis(2000))
                                    .await;
                                if !w2.exited
                                    && runner_w.is_running()
                                    && runner_w.pid().and_then(has_live_child_processes)
                                        == Some(false)
                                {
                                    runner_w.force_kill();
                                }
                                break;
                            }
                        } else {
                            zero_child_streak = 0;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                    }
                }))
            } else {
                None
            };

            let wait = runner
                .wait_for_exit(std::time::Duration::from_secs(
                    profile.launch.shutdown_timeout_sec,
                ))
                .await;
            if let Some(w) = batch_watcher {
                w.abort();
            }
            if !wait.exited && runner.is_running() {
                self.push_system_log(
                    &profile.id,
                    &format!(
                        "警告：等待程序自然結束超過 {} 秒，已恢復為運行狀態（不會自動強制殺程序以防損檔）",
                        profile.launch.shutdown_timeout_sec
                    ),
                    LogLevel::Warn,
                );
                if let Ok(mut servers) = self.servers.lock() {
                    if let Some(rt) = servers.get_mut(&profile.id) {
                        rt.closing = None;
                        rt.snapshot.closing = None;
                    }
                }
                let restore = if prev_state == ServerLifecycleState::Starting {
                    ServerLifecycleState::Starting
                } else {
                    ServerLifecycleState::Online
                };
                self.transition_state(&profile.id, restore);
            }
        } else {
            // External server: set grace window before polling reverts closing -> online
            if let Ok(mut servers) = self.servers.lock() {
                if let Some(rt) = servers.get_mut(&profile.id) {
                    rt.closing_until_epoch = Some(
                        std::time::Instant::now()
                            + std::time::Duration::from_secs(countdown_sec + 15),
                    );
                }
            }
        }

        Ok(self.get_snapshot(&profile.id).unwrap())
    }

    pub async fn restart_server(
        self: &Arc<Self>,
        profile_id: &str,
        mut options: StopOptions,
    ) -> anyhow::Result<ServerSnapshot> {
        let (profile, runner) = self.acquire_busy(profile_id)?;
        let cur_state = self
            .get_snapshot(profile_id)
            .map(|s| s.state)
            .unwrap_or(ServerLifecycleState::Offline);
        if !runner.is_running() && cur_state != ServerLifecycleState::Offline {
            self.release_busy(profile_id);
            anyhow::bail!("外部啟動的伺服器不支援自動重啟，請先執行安全關服後再手動啟動");
        }
        options.is_restart = Some(true);
        let res = async {
            if cur_state != ServerLifecycleState::Offline || runner.is_running() {
                self.execute_stop_server(&profile, &runner, options).await?;
            }
            if runner.is_running() {
                anyhow::bail!("舊程序尚未完全結束，已中止自動重啟以確保安全");
            }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if self.shutting_down.load(Ordering::SeqCst) {
                anyhow::bail!("管理程式正在關閉中，已取消自動重啟");
            }
            self.execute_start_server(&profile, &runner).await
        }
        .await;
        self.release_busy(profile_id);
        res
    }

    pub async fn save_world(&self, profile_id: &str) -> anyhow::Result<()> {
        let (profile, runner, state) = {
            let servers = self
                .servers
                .lock()
                .map_err(|_| anyhow::anyhow!("server lock poisoned"))?;
            let rt = servers
                .get(profile_id)
                .ok_or_else(|| anyhow::anyhow!("找不到伺服器設定檔 ({profile_id})"))?;
            (rt.profile.clone(), rt.runner.clone(), rt.state)
        };
        if state == ServerLifecycleState::Offline {
            anyhow::bail!("伺服器「{}」目前為離線狀態，無法執行存檔", profile.name);
        }
        let adapter = self.get_adapter(profile.adapter)?;
        let channel = RunnerChannel { runner };
        adapter.save_world(&profile, &channel).await?;
        self.push_system_log(profile_id, "已送出世界存檔指令", LogLevel::System);
        Ok(())
    }

    pub async fn send_command(&self, profile_id: &str, command: &str) -> anyhow::Result<()> {
        let trimmed = command.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let (profile, runner) = {
            let servers = self
                .servers
                .lock()
                .map_err(|_| anyhow::anyhow!("server lock poisoned"))?;
            let rt = servers
                .get(profile_id)
                .ok_or_else(|| anyhow::anyhow!("找不到伺服器設定檔 ({profile_id})"))?;
            (rt.profile.clone(), rt.runner.clone())
        };
        let adapter = self.get_adapter(profile.adapter)?;
        let channel = RunnerChannel { runner };
        self.push_system_log(profile_id, &format!("> {trimmed}"), LogLevel::System);
        adapter.send_command(&profile, &channel, trimmed).await
    }

    pub async fn broadcast(&self, profile_id: &str, message: &str) -> anyhow::Result<()> {
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let (profile, runner) = {
            let servers = self
                .servers
                .lock()
                .map_err(|_| anyhow::anyhow!("server lock poisoned"))?;
            let rt = servers
                .get(profile_id)
                .ok_or_else(|| anyhow::anyhow!("找不到伺服器設定檔 ({profile_id})"))?;
            (rt.profile.clone(), rt.runner.clone())
        };
        let adapter = self.get_adapter(profile.adapter)?;
        let channel = RunnerChannel { runner };
        adapter.broadcast(&profile, &channel, trimmed).await?;
        self.push_system_log(profile_id, &format!("[廣播] {trimmed}"), LogLevel::System);
        Ok(())
    }

    pub async fn create_backup(
        &self,
        profile_id: &str,
        trigger: BackupTrigger,
    ) -> anyhow::Result<BackupRecord> {
        let (profile, runner, state) = {
            let servers = self
                .servers
                .lock()
                .map_err(|_| anyhow::anyhow!("server lock poisoned"))?;
            let rt = servers
                .get(profile_id)
                .ok_or_else(|| anyhow::anyhow!("找不到伺服器設定檔 ({profile_id})"))?;
            (rt.profile.clone(), rt.runner.clone(), rt.state)
        };
        if state == ServerLifecycleState::Starting {
            anyhow::bail!("伺服器正在啟動中，請等待開服完成或離線後再執行備份");
        }
        if state == ServerLifecycleState::Closing && trigger != BackupTrigger::PreShutdown {
            anyhow::bail!("伺服器正在關閉倒數中，無法同時手動備份");
        }
        let adapter = self.get_adapter(profile.adapter)?;
        let channel = RunnerChannel { runner };
        let is_live = matches!(
            state,
            ServerLifecycleState::Online | ServerLifecycleState::Closing
        );

        self.push_system_log(
            profile_id,
            &format!("開始建立世界備份 ({})...", trigger.as_str()),
            LogLevel::System,
        );
        self.set_backing_up(profile_id, true);

        let before = if is_live {
            let a = adapter.clone();
            let p = profile.clone();
            let ch = &channel;
            Some(async move { a.before_backup(&p, ch).await })
        } else {
            None
        };
        let after = if is_live {
            let a = adapter.clone();
            let p = profile.clone();
            let ch = &channel;
            Some(async move { a.after_backup(&p, ch).await })
        } else {
            None
        };

        let result = self
            .backups
            .create_backup(&profile, trigger, before, after)
            .await;
        self.set_backing_up(profile_id, false);

        match result {
            Ok(rec) => {
                self.push_system_log(
                    profile_id,
                    &format!(
                        "備份完成：{} ({:.1} MB)",
                        rec.file_name,
                        (rec.size_bytes as f64) / (1024.0 * 1024.0)
                    ),
                    LogLevel::System,
                );
                self.events.emit(GsmEvent::BackupCompleted(rec.clone()));
                Ok(rec)
            }
            Err(err) => {
                let msg = err.to_string();
                self.push_system_log(profile_id, &format!("備份失敗：{msg}"), LogLevel::Error);
                self.events
                    .emit(GsmEvent::BackupFailed(crate::events::BackupFailedEvent {
                        profile_id: profile_id.to_string(),
                        error: msg,
                        occurred_at: iso_now(),
                    }));
                Err(err)
            }
        }
    }

    fn set_backing_up(&self, profile_id: &str, backing_up: bool) {
        let snap = {
            let Ok(mut servers) = self.servers.lock() else {
                return;
            };
            let Some(rt) = servers.get_mut(profile_id) else {
                return;
            };
            rt.snapshot.backing_up = Some(backing_up);
            rt.snapshot.checked_at = iso_now();
            rt.snapshot.clone()
        };
        self.events.emit(GsmEvent::SnapshotUpdated(snap));
    }

    pub fn list_backups(&self, profile_id: &str) -> anyhow::Result<Vec<BackupRecord>> {
        let p = self
            .get_profile(profile_id)
            .ok_or_else(|| anyhow::anyhow!("找不到伺服器設定檔 ({profile_id})"))?;
        Ok(self.backups.list_backups(&p))
    }

    pub fn delete_backup(&self, profile_id: &str, file_name: &str) -> anyhow::Result<bool> {
        let p = self
            .get_profile(profile_id)
            .ok_or_else(|| anyhow::anyhow!("找不到伺服器設定檔 ({profile_id})"))?;
        self.backups.delete_backup(&p, file_name)
    }

    pub async fn run_steam_update(
        self: &Arc<Self>,
        profile_id: &str,
    ) -> anyhow::Result<SteamUpdateResult> {
        let (profile, runner) = self.acquire_busy(profile_id)?;
        let res = async {
            let steam_cfg = profile
                .steam_update
                .as_ref()
                .filter(|c| !c.app_id.trim().is_empty())
                .ok_or_else(|| {
                    anyhow::anyhow!("此設定檔尚未設定 Steam AppID，無法執行 SteamCMD 更新")
                })?;
            let detected =
                detect_steamcmd(&self.config.root_dir, steam_cfg.steam_cmd_path.as_deref());
            if !detected.found {
                anyhow::bail!(
                    "找不到 SteamCMD 執行檔。請先安裝至 tools/steamcmd/steamcmd.exe 或指定路徑 ({})",
                    detected.download_url
                );
            }
            let install_dir = steam_cfg
                .install_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&profile.launch.working_dir)
                .to_string();
            if install_dir.is_empty() {
                anyhow::bail!("請先設定伺服器工作目錄或 Steam 安裝目錄");
            }
            let state = self
                .get_snapshot(profile_id)
                .map(|s| s.state)
                .unwrap_or(ServerLifecycleState::Offline);
            if !runner.is_running() && state != ServerLifecycleState::Offline {
                anyhow::bail!(
                    "偵測到伺服器「{}」正在外部運行中，請先關閉伺服器再執行 SteamCMD 更新",
                    profile.name
                );
            }
            if runner.is_running() {
                self.push_system_log(
                    profile_id,
                    "SteamCMD 更新前，正在安全倒數關閉伺服器...",
                    LogLevel::System,
                );
                self.execute_stop_server(
                    &profile,
                    &runner,
                    StopOptions {
                        countdown_sec: Some(15),
                        message: Some(
                            "伺服器即將進行 SteamCMD 版本更新，請先下線保存進度".to_string(),
                        ),
                        is_restart: Some(false),
                        skip_pre_shutdown_backup: Some(true),
                    },
                )
                .await?;
                if runner.is_running() {
                    anyhow::bail!("伺服器尚未完全關閉，已中止 SteamCMD 更新以避免覆寫執行中檔案");
                }
            }
            if steam_cfg.backup_before_update && profile.backup.enabled {
                self.push_system_log(
                    profile_id,
                    "SteamCMD 更新前，正在自動備份世界檔案...",
                    LogLevel::System,
                );
                self.create_backup(profile_id, BackupTrigger::PreShutdown)
                    .await?;
            }
            let args = build_steamcmd_args(steam_cfg, &install_dir)?;
            self.push_system_log(
                profile_id,
                &format!("開始執行 SteamCMD 更新 (AppID: {})...", steam_cfg.app_id),
                LogLevel::System,
            );
            let mgr = self.clone();
            let pid_log = profile_id.to_string();
            let (ok, exit_code, output) =
                run_steamcmd_process(&detected.executable_path, &args, move |line| {
                    mgr.push_system_log(&pid_log, &format!("[SteamCMD] {line}"), LogLevel::Info);
                })
                .await?;
            Ok(SteamUpdateResult {
                ok,
                exit_code,
                executable_path: detected.executable_path,
                app_id: steam_cfg.app_id.clone(),
                install_dir,
                output,
            })
        }
        .await;
        self.release_busy(profile_id);
        res
    }

    pub fn reset_shutting_down(&self) {
        self.shutting_down.store(false, Ordering::SeqCst);
    }

    pub async fn stop_all_managed(self: &Arc<Self>, countdown_sec: u64) {
        let running: Vec<(String, ProcessRunner, u64)> = self
            .servers
            .lock()
            .map(|m| {
                m.values()
                    .filter(|rt| rt.runner.is_running())
                    .map(|rt| {
                        (
                            rt.profile.id.clone(),
                            rt.runner.clone(),
                            rt.profile.launch.shutdown_timeout_sec.max(15),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();

        let mut handles = Vec::new();
        for (pid, runner, timeout_sec) in running {
            let m = self.clone();
            handles.push(tokio::spawn(async move {
                let busy_or_closing = m
                    .servers
                    .lock()
                    .ok()
                    .and_then(|s| s.get(&pid).map(|rt| rt.is_operation_busy || rt.state == ServerLifecycleState::Closing))
                    .unwrap_or(false);
                if busy_or_closing {
                    let _ = runner
                        .wait_for_exit(std::time::Duration::from_secs(timeout_sec))
                        .await;
                } else {
                    let _ = m
                        .stop_server(
                            &pid,
                            StopOptions {
                                countdown_sec: Some(countdown_sec),
                                message: Some("管理程式即將關閉，伺服器正在安全存檔與關機".to_string()),
                                is_restart: Some(false),
                                skip_pre_shutdown_backup: None,
                            },
                        )
                        .await;
                }
            }));
        }
        for h in handles {
            let _ = h.await;
        }
    }

    pub async fn shutdown_all_managed(self: &Arc<Self>, countdown_sec: u64) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.stop_all_managed(countdown_sec).await;
    }

    pub async fn poll_all_servers(&self) {
        if self.is_polling.swap(true, Ordering::SeqCst) {
            return;
        }
        let ids: Vec<String> = self
            .servers
            .lock()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        for id in ids {
            self.poll_single_server(&id).await;
        }
        self.is_polling.store(false, Ordering::SeqCst);
    }

    pub async fn poll_single_server(&self, profile_id: &str) {
        let (profile, runner, gen, cur_state, closing_expired) = {
            let Ok(servers) = self.servers.lock() else {
                return;
            };
            let Some(rt) = servers.get(profile_id) else {
                return;
            };
            if !rt.profile.enabled && !rt.runner.is_running() {
                return;
            }
            let expired = rt
                .closing_until_epoch
                .map(|t| std::time::Instant::now() >= t)
                .unwrap_or(true);
            (
                rt.profile.clone(),
                rt.runner.clone(),
                rt.generation,
                rt.state,
                expired,
            )
        };

        let Ok(adapter) = self.get_adapter(profile.adapter) else {
            return;
        };
        let channel = RunnerChannel {
            runner: runner.clone(),
        };
        let probe = adapter.probe_status(&profile, &channel).await;
        let metrics = runner
            .pid()
            .map(|pid| probe_process_metrics(pid, runner.uptime_sec()));

        let (emit_state, emit_snap) = {
            let Ok(mut servers) = self.servers.lock() else {
                return;
            };
            let Some(rt) = servers.get_mut(profile_id) else {
                return;
            };
            if rt.generation != gen {
                return;
            }
            let prev = rt.state;
            rt.snapshot.checked_at = iso_now();
            rt.snapshot.metrics = metrics;
            rt.snapshot.pid = runner.pid();
            rt.snapshot.managed_by_app = runner.is_running();

            if probe.reachable {
                rt.last_probe_error = None;
                rt.snapshot.probe_error = None;
                rt.snapshot.latency_ms = probe.latency_ms;
                rt.snapshot.port = probe
                    .resolved_port
                    .or(rt.detected_port)
                    .or(Some(rt.profile.network.port));
                if let Some(v) = probe.version {
                    rt.snapshot.version = Some(v);
                }
                if let Some(m) = probe.motd {
                    rt.snapshot.motd = Some(m);
                }
                if let Some(max) = probe.max_players {
                    rt.snapshot.max_players = Some(max);
                }
                rt.snapshot.player_count_known = probe.player_count_known;
                if let Some(players) = probe.players {
                    rt.snapshot.players = players;
                    rt.snapshot.player_count =
                        probe.player_count.unwrap_or(rt.snapshot.players.len());
                } else if let Some(pc) = probe.player_count {
                    rt.snapshot.player_count = pc;
                } else if probe.player_count_known == Some(false) {
                    rt.snapshot.players = rt.tracked_players.values().cloned().collect();
                    rt.snapshot.player_count = rt.snapshot.players.len();
                }

                if rt.state == ServerLifecycleState::Offline
                    || rt.state == ServerLifecycleState::Starting
                    || (rt.state == ServerLifecycleState::Closing
                        && !rt.runner.is_running()
                        && closing_expired)
                {
                    rt.closing = None;
                    rt.closing_until_epoch = None;
                    rt.snapshot.closing = None;
                    rt.state = ServerLifecycleState::Online;
                    rt.snapshot.state = ServerLifecycleState::Online;
                }
            } else {
                rt.last_probe_error = probe.error.clone();
                rt.snapshot.probe_error = probe.error;
                rt.snapshot.latency_ms = None;
                if !rt.runner.is_running() {
                    rt.snapshot.players.clear();
                    rt.snapshot.player_count = 0;
                    rt.snapshot.player_count_known = None;
                    if rt.state != ServerLifecycleState::Offline {
                        rt.closing = None;
                        rt.closing_until_epoch = None;
                        rt.snapshot.closing = None;
                        rt.state = ServerLifecycleState::Offline;
                        rt.snapshot.state = ServerLifecycleState::Offline;
                    }
                }
            }

            let state_evt = if prev != rt.state {
                Some(StateChangedEvent {
                    profile_id: profile_id.to_string(),
                    previous_state: prev,
                    current_state: rt.state,
                    snapshot: rt.snapshot.clone(),
                })
            } else {
                None
            };
            let _ = cur_state;
            (state_evt, rt.snapshot.clone())
        };

        self.telemetry.record_snapshot(&emit_snap);
        if let Some(st) = emit_state {
            self.events.emit(GsmEvent::StateChanged(st));
        }
        self.events.emit(GsmEvent::SnapshotUpdated(emit_snap));
    }
}
