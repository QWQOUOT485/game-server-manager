use crate::events::{GsmEvent, SchedulerTaskEvent};
use crate::path_utils::iso_now;
use crate::server_manager::ServerManager;
use crate::types::{BackupTrigger, ServerLifecycleState, StopOptions};
use chrono::{DateTime, Datelike, Local, Timelike};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::task::JoinHandle;

const FIELD_BOUNDS: [(u32, u32); 5] = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)];

fn parse_cron_field(token: &str, min: u32, max: u32, is_dow: bool) -> Option<HashSet<u32>> {
    let mut result = HashSet::new();
    for part in token.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            return None;
        }
        let (range_str, step_str) = match trimmed.split_once('/') {
            Some((r, s)) => (r, Some(s)),
            None => (trimmed, None),
        };
        let step = if let Some(s) = step_str {
            let n = s.parse::<u32>().ok()?;
            if n == 0 {
                return None;
            }
            n
        } else {
            1
        };
        let step_max = if is_dow { 6 } else { max };
        let (start, end) = if range_str == "*" {
            (min, step_max)
        } else if let Some((a, b)) = range_str.split_once('-') {
            let start = a.parse::<u32>().ok()?;
            let end = b.parse::<u32>().ok()?;
            if start < min || end > max || start > end {
                return None;
            }
            (start, end)
        } else {
            let start = range_str.parse::<u32>().ok()?;
            if start < min || start > max {
                return None;
            }
            let end = if step_str.is_some() { step_max } else { start };
            (start, end)
        };
        let mut v = start;
        while v <= end {
            result.insert(if is_dow && v == 7 { 0 } else { v });
            v = v.saturating_add(step);
        }
    }
    if result.is_empty() {
        None
    } else {
        Some(result)
    }
}

pub fn validate_cron_expression(expr: &str) -> bool {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    for (i, field) in fields.iter().enumerate() {
        let (min, max) = FIELD_BOUNDS[i];
        if parse_cron_field(field, min, max, i == 4).is_none() {
            return false;
        }
    }
    true
}

pub fn matches_cron(expr: &str, dt: DateTime<Local>) -> bool {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    let vals = [
        dt.minute(),
        dt.hour(),
        dt.day(),
        dt.month(),
        dt.weekday().num_days_from_sunday(),
    ];
    for (i, field) in fields.iter().enumerate() {
        let (min, max) = FIELD_BOUNDS[i];
        match parse_cron_field(field, min, max, i == 4) {
            Some(set) if set.contains(&vals[i]) => continue,
            _ => return false,
        }
    }
    true
}

struct SchedulerState {
    last_minute_key: String,
    last_save_at: HashMap<String, std::time::Instant>,
}

pub struct Scheduler {
    manager: Arc<ServerManager>,
    state: Arc<Mutex<SchedulerState>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl Scheduler {
    pub fn new(manager: Arc<ServerManager>) -> Self {
        Self {
            manager,
            state: Arc::new(Mutex::new(SchedulerState {
                last_minute_key: String::new(),
                last_save_at: HashMap::new(),
            })),
            handle: Mutex::new(None),
        }
    }

    pub fn reload_profiles(&self) {
        if let Ok(mut st) = self.state.lock() {
            st.last_save_at.clear();
        }
    }

    pub fn start(&self) {
        let Ok(mut guard) = self.handle.lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }
        let mgr = self.manager.clone();
        let st = self.state.clone();
        *guard = Some(tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(15));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                tick_scheduler(&mgr, &st).await;
            }
        }));
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.handle.lock() {
            if let Some(h) = guard.take() {
                h.abort();
            }
        }
    }
}

impl Drop for Scheduler {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn tick_scheduler(mgr: &Arc<ServerManager>, state: &Arc<Mutex<SchedulerState>>) {
    let now = Local::now();
    let minute_key = now.format("%Y-%m-%d %H:%M").to_string();
    let new_minute = if let Ok(mut st) = state.lock() {
        if st.last_minute_key != minute_key {
            st.last_minute_key = minute_key;
            true
        } else {
            false
        }
    } else {
        false
    };

    for profile in mgr.get_profiles() {
        if !profile.enabled {
            continue;
        }
        let Some(snap) = mgr.get_snapshot(&profile.id) else {
            continue;
        };
        let is_online = snap.state == ServerLifecycleState::Online;
        let sched = profile.schedules.clone().unwrap_or_default();

        // Auto-save interval check
        if !is_online {
            if let Ok(mut st) = state.lock() {
                st.last_save_at.remove(&profile.id);
            }
        } else if sched.auto_save_interval_min > 0 {
            let should_save = if let Ok(mut st) = state.lock() {
                if let Some(last) = st.last_save_at.get(&profile.id).copied() {
                    if last.elapsed().as_secs() >= sched.auto_save_interval_min * 60 {
                        st.last_save_at
                            .insert(profile.id.clone(), std::time::Instant::now());
                        true
                    } else {
                        false
                    }
                } else {
                    st.last_save_at
                        .insert(profile.id.clone(), std::time::Instant::now());
                    false
                }
            } else {
                false
            };
            if should_save {
                let m = mgr.clone();
                let pid = profile.id.clone();
                tokio::spawn(async move {
                    match m.save_world(&pid).await {
                        Ok(()) => m.events.emit(GsmEvent::SchedulerTaskExecuted(
                            SchedulerTaskEvent {
                                profile_id: pid,
                                task: "auto-save".to_string(),
                                detail: None,
                                occurred_at: iso_now(),
                                error: None,
                            },
                        )),
                        Err(e) => m.events.emit(GsmEvent::SchedulerTaskFailed(
                            SchedulerTaskEvent {
                                profile_id: pid,
                                task: "auto-save".to_string(),
                                detail: None,
                                occurred_at: iso_now(),
                                error: Some(e.to_string()),
                            },
                        )),
                    }
                });
            }
        }

        if !new_minute {
            continue;
        }

        // Scheduled backup cron
        if profile.backup.enabled {
            if let Some(ref expr) = profile.backup.cron_schedule {
                if !expr.trim().is_empty() && matches_cron(expr, now) {
                    if !sched.backup_only_when_online || is_online {
                        let m = mgr.clone();
                        let pid = profile.id.clone();
                        tokio::spawn(async move {
                            if let Err(e) = m.create_backup(&pid, BackupTrigger::Scheduled).await {
                                m.events.emit(GsmEvent::SchedulerTaskFailed(
                                    SchedulerTaskEvent {
                                        profile_id: pid,
                                        task: "backup".to_string(),
                                        detail: None,
                                        occurred_at: iso_now(),
                                        error: Some(e.to_string()),
                                    },
                                ));
                            } else {
                                m.events.emit(GsmEvent::SchedulerTaskExecuted(
                                    SchedulerTaskEvent {
                                        profile_id: pid,
                                        task: "backup".to_string(),
                                        detail: None,
                                        occurred_at: iso_now(),
                                        error: None,
                                    },
                                ));
                            }
                        });
                    }
                }
            }
        }

        // Scheduled broadcasts
        if is_online {
            for b in &sched.broadcasts {
                if matches_cron(&b.cron, now) {
                    let m = mgr.clone();
                    let pid = profile.id.clone();
                    let msg = b.message.clone();
                    tokio::spawn(async move {
                        let _ = m.broadcast(&pid, &msg).await;
                        m.events.emit(GsmEvent::SchedulerTaskExecuted(
                            SchedulerTaskEvent {
                                profile_id: pid,
                                task: "broadcast".to_string(),
                                detail: Some(msg),
                                occurred_at: iso_now(),
                                error: None,
                            },
                        ));
                    });
                }
            }
        }

        // Scheduled restart (awaits any active backup before restarting!)
        if !sched.restart_cron.trim().is_empty() && matches_cron(&sched.restart_cron, now) {
            if is_online && snap.managed_by_app {
                let m = mgr.clone();
                let pid = profile.id.clone();
                let countdown = sched.restart_countdown_sec;
                let msg = sched.restart_message.clone();
                tokio::spawn(async move {
                    if m.backups.is_backing_up(&pid) {
                        m.backups.wait_for_backup(&pid).await;
                    }
                    let opts = StopOptions {
                        countdown_sec: Some(countdown),
                        message: Some(msg),
                        is_restart: Some(true),
                        skip_pre_shutdown_backup: None,
                    };
                    match m.restart_server(&pid, opts).await {
                        Ok(_) => m.events.emit(GsmEvent::SchedulerTaskExecuted(
                            SchedulerTaskEvent {
                                profile_id: pid,
                                task: "restart".to_string(),
                                detail: None,
                                occurred_at: iso_now(),
                                error: None,
                            },
                        )),
                        Err(e) => m.events.emit(GsmEvent::SchedulerTaskFailed(
                            SchedulerTaskEvent {
                                profile_id: pid,
                                task: "restart".to_string(),
                                detail: None,
                                occurred_at: iso_now(),
                                error: Some(e.to_string()),
                            },
                        )),
                    }
                });
            }
        }
    }
}
