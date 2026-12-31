use crate::events::{AlertKind, AlertSeverity, GsmEvent, ServerAlertEvent, ServerCrashedEvent};
use crate::path_utils::iso_now;
use crate::server_manager::ServerManager;
use crate::types::{ServerLifecycleState, ServerProfile, ServerSnapshot, StopOptions};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use sysinfo::Disks;
use tokio::task::JoinHandle;

const DEFAULT_COOLDOWN_MS: i64 = 10 * 60 * 1000;
const DISK_CHECK_INTERVAL_MS: i64 = 60_000;

fn default_disk_free_gb(target_dir: &Path) -> Option<f64> {
    if target_dir.as_os_str().is_empty() {
        return None;
    }
    let disks = Disks::new_with_refreshed_list();
    let target_norm = crate::path_utils::normalize_path_for_compare(target_dir);
    let target_path = Path::new(&target_norm);
    let mut best_match_len = 0usize;
    let mut best_free: Option<u64> = None;
    for disk in &disks {
        let mount_norm = crate::path_utils::normalize_path_for_compare(disk.mount_point());
        if crate::path_utils::is_same_or_parent(disk.mount_point(), target_path)
            && mount_norm.len() >= best_match_len
        {
            best_match_len = mount_norm.len();
            best_free = Some(disk.available_space());
        }
    }
    best_free.map(|bytes| (bytes as f64) / (1024.0 * 1024.0 * 1024.0))
}

struct GuardState {
    crash_timestamps: HashMap<String, Vec<i64>>,
    idle_accumulated_ms: HashMap<String, i64>,
    idle_last_tick_at: HashMap<String, i64>,
    idle_triggered: HashSet<String>,
    alert_cooldowns: HashMap<String, i64>,
    last_disk_check_at: HashMap<String, i64>,
    pending_restarts: HashMap<String, JoinHandle<()>>,
}

impl Default for GuardState {
    fn default() -> Self {
        Self {
            crash_timestamps: HashMap::new(),
            idle_accumulated_ms: HashMap::new(),
            idle_last_tick_at: HashMap::new(),
            idle_triggered: HashSet::new(),
            alert_cooldowns: HashMap::new(),
            last_disk_check_at: HashMap::new(),
            pending_restarts: HashMap::new(),
        }
    }
}

pub type NowFn = Arc<dyn Fn() -> i64 + Send + Sync>;
pub type DiskFreeFn = Arc<dyn Fn(&Path) -> Option<f64> + Send + Sync>;

pub struct SmartOpsGuard {
    manager: Arc<ServerManager>,
    now_fn: NowFn,
    disk_free_fn: Option<DiskFreeFn>,
    alert_cooldown_ms: i64,
    restart_delays_ms: Vec<u64>,
    state: Arc<Mutex<GuardState>>,
    loop_handle: Mutex<Option<JoinHandle<()>>>,
}

impl SmartOpsGuard {
    pub fn new(manager: Arc<ServerManager>) -> Self {
        Self {
            manager,
            now_fn: Arc::new(|| chrono::Utc::now().timestamp_millis()),
            disk_free_fn: None,
            alert_cooldown_ms: DEFAULT_COOLDOWN_MS,
            restart_delays_ms: vec![5_000, 15_000, 30_000],
            state: Arc::new(Mutex::new(GuardState::default())),
            loop_handle: Mutex::new(None),
        }
    }

    pub fn with_hooks(
        manager: Arc<ServerManager>,
        now_fn: NowFn,
        disk_free_fn: Option<DiskFreeFn>,
        alert_cooldown_ms: i64,
        restart_delays_ms: Vec<u64>,
    ) -> Self {
        Self {
            manager,
            now_fn,
            disk_free_fn,
            alert_cooldown_ms,
            restart_delays_ms,
            state: Arc::new(Mutex::new(GuardState::default())),
            loop_handle: Mutex::new(None),
        }
    }

    pub fn start(&self) {
        let Ok(mut guard) = self.loop_handle.lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }
        let mut rx = self.manager.events.subscribe();
        let mgr = self.manager.clone();
        let st = self.state.clone();
        let now_fn = self.now_fn.clone();
        let disk_fn = self.disk_free_fn.clone();
        let cooldown = self.alert_cooldown_ms;
        let delays = self.restart_delays_ms.clone();

        *guard = Some(tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(GsmEvent::ServerCrashed(evt)) => {
                        handle_crash(&mgr, &st, &now_fn, &delays, &evt);
                    }
                    Ok(GsmEvent::SnapshotUpdated(snap)) => {
                        handle_snapshot(&mgr, &st, &now_fn, &disk_fn, cooldown, &snap);
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        }));
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.loop_handle.lock() {
            if let Some(h) = guard.take() {
                h.abort();
            }
        }
        if let Ok(mut st) = self.state.lock() {
            for (_, h) in st.pending_restarts.drain() {
                h.abort();
            }
            st.idle_accumulated_ms.clear();
            st.idle_last_tick_at.clear();
            st.idle_triggered.clear();
            st.crash_timestamps.clear();
            st.alert_cooldowns.clear();
            st.last_disk_check_at.clear();
        }
    }
}

impl Drop for SmartOpsGuard {
    fn drop(&mut self) {
        self.stop();
    }
}

fn emit_alert(
    mgr: &Arc<ServerManager>,
    st: &Arc<Mutex<GuardState>>,
    now_fn: &NowFn,
    cooldown_ms: i64,
    profile: &ServerProfile,
    kind: AlertKind,
    severity: AlertSeverity,
    message: String,
    respect_cooldown: bool,
) {
    let now = now_fn();
    if respect_cooldown {
        let key = format!("{}:{kind:?}", profile.id);
        if let Ok(mut guard) = st.lock() {
            let until = guard.alert_cooldowns.get(&key).copied().unwrap_or(0);
            if now < until {
                return;
            }
            guard.alert_cooldowns.insert(key, now + cooldown_ms);
        }
    }
    mgr.events.emit(GsmEvent::ServerAlert(ServerAlertEvent {
        profile_id: profile.id.clone(),
        profile_name: profile.name.clone(),
        kind,
        severity,
        message,
        occurred_at: iso_now(),
    }));
}

fn handle_crash(
    mgr: &Arc<ServerManager>,
    st: &Arc<Mutex<GuardState>>,
    now_fn: &NowFn,
    delays_ms: &[u64],
    evt: &ServerCrashedEvent,
) {
    let Some(profile) = mgr.get_profile(&evt.profile_id) else {
        return;
    };
    let Some(ops) = profile.smart_ops.as_ref() else {
        return;
    };
    if !ops.auto_restart_on_crash {
        return;
    }

    let now = now_fn();
    let window_ms = (ops.crash_window_min.max(1) as i64) * 60_000;
    let max_restarts = ops.max_crash_restarts.max(1);

    let count_after = {
        let Ok(mut guard) = st.lock() else {
            return;
        };
        let recent = guard
            .crash_timestamps
            .entry(profile.id.clone())
            .or_default();
        recent.retain(|ts| now - *ts <= window_ms);
        if recent.len() >= max_restarts {
            None
        } else {
            recent.push(now);
            Some(recent.len())
        }
    };

    let Some(attempt_num) = count_after else {
        emit_alert(
            mgr,
            st,
            now_fn,
            DEFAULT_COOLDOWN_MS,
            &profile,
            AlertKind::CrashLimit,
            AlertSeverity::Error,
            format!(
                "在 {} 分鐘內已連續崩潰 {max_restarts} 次，已達到自動重啟上限，停止重試。",
                ops.crash_window_min
            ),
            false,
        );
        return;
    };

    let delay_ms = delays_ms
        .get(attempt_num.saturating_sub(1))
        .copied()
        .or_else(|| delays_ms.last().copied())
        .unwrap_or(5_000);
    let delay_sec = (delay_ms as f64 / 1000.0).round().max(1.0) as u64;

    emit_alert(
        mgr,
        st,
        now_fn,
        DEFAULT_COOLDOWN_MS,
        &profile,
        AlertKind::CrashRestart,
        AlertSeverity::Warn,
        format!(
            "伺服器異常終止 (code: {})，將於 {delay_sec} 秒後自動重啟（近期第 {attempt_num}/{max_restarts} 次）。",
            evt.exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        ),
        false,
    );

    let m = mgr.clone();
    let st_clone = st.clone();
    let now_clone = now_fn.clone();
    let pid = profile.id.clone();
    let handle = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        if let Ok(mut guard) = st_clone.lock() {
            guard.pending_restarts.remove(&pid);
        }
        let Some(fresh_profile) = m.get_profile(&pid) else {
            return;
        };
        let Some(fresh_snap) = m.get_snapshot(&pid) else {
            return;
        };
        if !fresh_profile.enabled
            || !fresh_profile
                .smart_ops
                .as_ref()
                .map(|o| o.auto_restart_on_crash)
                .unwrap_or(false)
            || fresh_snap.state != ServerLifecycleState::Offline
        {
            return;
        }
        if let Err(err) = m.start_server(&pid).await {
            emit_alert(
                &m,
                &st_clone,
                &now_clone,
                DEFAULT_COOLDOWN_MS,
                &fresh_profile,
                AlertKind::CrashLimit,
                AlertSeverity::Error,
                format!("崩潰自動重啟失敗：{err}"),
                false,
            );
        }
    });

    if let Ok(mut guard) = st.lock() {
        if let Some(old) = guard.pending_restarts.insert(profile.id.clone(), handle) {
            old.abort();
        }
    }
}

fn handle_snapshot(
    mgr: &Arc<ServerManager>,
    st: &Arc<Mutex<GuardState>>,
    now_fn: &NowFn,
    disk_fn: &Option<DiskFreeFn>,
    cooldown_ms: i64,
    snap: &ServerSnapshot,
) {
    let Some(profile) = mgr.get_profile(&snap.profile_id) else {
        return;
    };
    let Some(ops) = profile.smart_ops.as_ref() else {
        return;
    };

    if snap.state != ServerLifecycleState::Offline {
        if let Ok(mut guard) = st.lock() {
            if let Some(h) = guard.pending_restarts.remove(&profile.id) {
                h.abort();
            }
        }
    }

    let now = now_fn();

    // 1. Healthy-only accumulated idle shutdown
    let should_idle_shutdown = if ops.idle_shutdown_min > 0
        && snap.state == ServerLifecycleState::Online
        && snap.managed_by_app
    {
        if snap.probe_error.is_none() && snap.player_count_known != Some(false) {
            if snap.player_count == 0 {
                if let Ok(mut guard) = st.lock() {
                    let prev_tick = guard.idle_last_tick_at.get(&profile.id).copied();
                    let prev_acc = guard
                        .idle_accumulated_ms
                        .get(&profile.id)
                        .copied()
                        .unwrap_or(0);
                    let delta = prev_tick.map(|t| (now - t).max(0)).unwrap_or(0);
                    let next_acc = prev_acc + delta;
                    guard.idle_last_tick_at.insert(profile.id.clone(), now);
                    guard.idle_accumulated_ms.insert(profile.id.clone(), next_acc);
                    if !guard.idle_triggered.contains(&profile.id)
                        && next_acc >= (ops.idle_shutdown_min as i64) * 60_000
                    {
                        guard.idle_triggered.insert(profile.id.clone());
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            } else {
                if let Ok(mut guard) = st.lock() {
                    guard.idle_accumulated_ms.remove(&profile.id);
                    guard.idle_last_tick_at.remove(&profile.id);
                    guard.idle_triggered.remove(&profile.id);
                }
                false
            }
        } else {
            // Pause accumulation during probe outage or unknown player count
            if let Ok(mut guard) = st.lock() {
                guard.idle_last_tick_at.remove(&profile.id);
            }
            false
        }
    } else {
        if let Ok(mut guard) = st.lock() {
            guard.idle_accumulated_ms.remove(&profile.id);
            guard.idle_last_tick_at.remove(&profile.id);
            if snap.state == ServerLifecycleState::Offline {
                guard.idle_triggered.remove(&profile.id);
            }
        }
        false
    };

    if should_idle_shutdown {
        emit_alert(
            mgr,
            st,
            now_fn,
            cooldown_ms,
            &profile,
            AlertKind::IdleShutdown,
            AlertSeverity::Info,
            format!(
                "已連續 {} 分鐘無人上線，正在執行自動存檔與休眠關服。",
                ops.idle_shutdown_min
            ),
            false,
        );
        let m = mgr.clone();
        let st_c = st.clone();
        let now_c = now_fn.clone();
        let pid = profile.id.clone();
        tokio::spawn(async move {
            let res = m
                .stop_server(
                    &pid,
                    StopOptions {
                        countdown_sec: Some(30),
                        message: Some("連續無人上線，伺服器即將自動休眠關服".to_string()),
                        is_restart: Some(false),
                        skip_pre_shutdown_backup: None,
                    },
                )
                .await;
            if res.is_err() {
                if let Ok(mut guard) = st_c.lock() {
                    guard.idle_triggered.remove(&pid);
                    guard.idle_accumulated_ms.insert(pid.clone(), 0);
                    guard.idle_last_tick_at.insert(pid, now_c());
                }
            }
        });
    }

    // 2. Resource & disk alerts (always run even if probeError occurred!)
    if ops.alert_memory_threshold_mb > 0 {
        if let Some(mem) = snap.metrics.as_ref().and_then(|m| m.memory_mb) {
            if mem >= ops.alert_memory_threshold_mb {
                emit_alert(
                    mgr,
                    st,
                    now_fn,
                    cooldown_ms,
                    &profile,
                    AlertKind::Memory,
                    AlertSeverity::Warn,
                    format!(
                        "記憶體使用量達 {mem} MB，已超過警示門檻 ({} MB)。",
                        ops.alert_memory_threshold_mb
                    ),
                    true,
                );
            }
        }
    }

    if ops.alert_latency_threshold_ms > 0 && snap.state == ServerLifecycleState::Online {
        if let Some(lat) = snap.latency_ms {
            if lat >= ops.alert_latency_threshold_ms {
                emit_alert(
                    mgr,
                    st,
                    now_fn,
                    cooldown_ms,
                    &profile,
                    AlertKind::Latency,
                    AlertSeverity::Warn,
                    format!(
                        "伺服器回應延遲達 {lat} ms，已超過警示門檻 ({} ms)。",
                        ops.alert_latency_threshold_ms
                    ),
                    true,
                );
            }
        }
    }

    if ops.alert_disk_min_free_gb > 0.0 {
        let should_check = if let Ok(mut guard) = st.lock() {
            let cooldown_key = format!("{}:{:?}", profile.id, AlertKind::Disk);
            let until = guard.alert_cooldowns.get(&cooldown_key).copied().unwrap_or(0);
            if now < until {
                false
            } else if disk_fn.is_some() {
                true
            } else {
                let prev = guard.last_disk_check_at.get(&profile.id).copied().unwrap_or(0);
                if now - prev >= DISK_CHECK_INTERVAL_MS {
                    guard.last_disk_check_at.insert(profile.id.clone(), now);
                    true
                } else {
                    false
                }
            }
        } else {
            false
        };
        if should_check {
            let check_dir = mgr
                .backups
                .resolve_output_dir(&profile)
                .unwrap_or_else(|| Path::new(&profile.launch.working_dir).to_path_buf());
            let free_gb = if let Some(ref f) = disk_fn {
                f(&check_dir)
            } else {
                default_disk_free_gb(&check_dir)
            };
            if let Some(free) = free_gb {
                if free <= ops.alert_disk_min_free_gb {
                    emit_alert(
                        mgr,
                        st,
                        now_fn,
                        cooldown_ms,
                        &profile,
                        AlertKind::Disk,
                        AlertSeverity::Error,
                        format!(
                            "磁碟可用空間僅剩 {free:.1} GB，低於警戒下限 ({} GB)，請清理舊備份。",
                            ops.alert_disk_min_free_gb
                        ),
                        true,
                    );
                }
            }
        }
    }
}
