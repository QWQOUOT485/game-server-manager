use crate::path_utils::{iso_now, unix_ms_now};
use crate::types::{ServerLifecycleState, ServerSnapshot};
use chrono::{Local, Timelike};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

const RETENTION_MS: i64 = 24 * 60 * 60 * 1000;
const BUCKET_MS: i64 = 60 * 1000;
const MAX_DELTA_SEC: f64 = 300.0;
const EVICT_GRACE_MS: i64 = 90_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetricsPoint {
    pub ts: i64,
    pub state: ServerLifecycleState,
    #[serde(rename = "cpuPercent", skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<f64>,
    #[serde(rename = "memoryMB", skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u64>,
    #[serde(rename = "latencyMs", skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(rename = "playerCount")]
    pub player_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerPlaytimeRecord {
    pub name: String,
    #[serde(rename = "totalPlaySeconds")]
    pub total_play_seconds: f64,
    pub sessions: u64,
    #[serde(rename = "firstSeen")]
    pub first_seen: String,
    #[serde(rename = "lastSeen")]
    pub last_seen: String,
    #[serde(rename = "hourlyActivity")]
    pub hourly_activity: Vec<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerPlaytimeStats {
    pub name: String,
    #[serde(rename = "totalPlaySeconds")]
    pub total_play_seconds: u64,
    pub sessions: u64,
    #[serde(rename = "firstSeen")]
    pub first_seen: String,
    #[serde(rename = "lastSeen")]
    pub last_seen: String,
    #[serde(rename = "hourlyActivity")]
    pub hourly_activity: Vec<f64>,
    #[serde(rename = "peakHour")]
    pub peak_hour: usize,
    #[serde(rename = "isOnline")]
    pub is_online: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedTelemetryData {
    version: u32,
    metrics: HashMap<String, Vec<MetricsPoint>>,
    players: HashMap<String, HashMap<String, PlayerPlaytimeRecord>>,
}

impl Default for PersistedTelemetryData {
    fn default() -> Self {
        Self {
            version: 1,
            metrics: HashMap::new(),
            players: HashMap::new(),
        }
    }
}

struct ActivePlayerEntry {
    last_tick_ms: i64,
    missing_since_ms: Option<i64>,
}

struct Inner {
    data: PersistedTelemetryData,
    active_players: HashMap<String, HashMap<String, ActivePlayerEntry>>,
    live_names: HashMap<String, HashSet<String>>,
    dirty: bool,
    last_flush_at: std::time::Instant,
}

pub fn format_playtime(total_seconds: u64) -> String {
    if total_seconds < 60 {
        return format!("{total_seconds}s");
    }
    let hours = total_seconds / 3600;
    let mins = (total_seconds % 3600) / 60;
    if hours > 0 {
        format!("{hours}h {mins}m")
    } else {
        format!("{mins}m")
    }
}

pub struct TelemetryStore {
    file_path: Option<PathBuf>,
    inner: Mutex<Inner>,
}

impl TelemetryStore {
    pub fn new(file_path: Option<PathBuf>) -> Self {
        let data = file_path
            .as_ref()
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<PersistedTelemetryData>(&s).ok())
            .unwrap_or_default();
        Self {
            file_path,
            inner: Mutex::new(Inner {
                data,
                active_players: HashMap::new(),
                live_names: HashMap::new(),
                dirty: false,
                last_flush_at: std::time::Instant::now(),
            }),
        }
    }

    pub fn record_snapshot(&self, snap: &ServerSnapshot) {
        self.record_snapshot_at(snap, unix_ms_now());
    }

    pub fn record_snapshot_at(&self, snap: &ServerSnapshot, now_ms: i64) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };

        // 1. Metrics bucketing (1 point per minute, 24h retention)
        let bucket_ts = (now_ms / BUCKET_MS) * BUCKET_MS;
        let pts = inner
            .data
            .metrics
            .entry(snap.profile_id.clone())
            .or_default();
        let point = MetricsPoint {
            ts: bucket_ts,
            state: snap.state,
            cpu_percent: snap.metrics.as_ref().and_then(|m| m.cpu_percent),
            memory_mb: snap.metrics.as_ref().and_then(|m| m.memory_mb),
            latency_ms: snap.latency_ms,
            player_count: snap.player_count,
        };
        if let Some(last) = pts.last_mut() {
            if last.ts == bucket_ts {
                *last = point;
            } else {
                pts.push(point);
            }
        } else {
            pts.push(point);
        }
        let cutoff = now_ms - RETENTION_MS;
        pts.retain(|p| p.ts >= cutoff);

        // 2. Player playtime tracking with 90s eviction grace period
        let sample_incomplete = snap.probe_error.is_some()
            || snap.player_count_known == Some(false)
            || snap.player_count > snap.players.len();
        let now_iso = iso_now();
        let hour_idx = Local::now().hour() as usize % 24;

        if snap.state == ServerLifecycleState::Online {
            let mut seen_lower = HashSet::new();
            let mut seen_display = HashSet::new();
            for p in &snap.players {
                let name = p.name.trim();
                if name.is_empty() {
                    continue;
                }
                let key = name.to_ascii_lowercase();
                if !seen_lower.insert(key.clone()) {
                    continue;
                }
                seen_display.insert(name.to_string());

                let active_map = inner
                    .active_players
                    .entry(snap.profile_id.clone())
                    .or_default();
                let is_new_session = !active_map.contains_key(&key);
                let delta_sec = if let Some(entry) = active_map.get_mut(&key) {
                    let dt = ((now_ms - entry.last_tick_ms) as f64 / 1000.0).clamp(0.0, MAX_DELTA_SEC);
                    entry.last_tick_ms = now_ms;
                    entry.missing_since_ms = None;
                    dt
                } else {
                    active_map.insert(
                        key.clone(),
                        ActivePlayerEntry {
                            last_tick_ms: now_ms,
                            missing_since_ms: None,
                        },
                    );
                    0.0
                };

                let pmap = inner
                    .data
                    .players
                    .entry(snap.profile_id.clone())
                    .or_default();
                let rec = pmap.entry(key).or_insert_with(|| PlayerPlaytimeRecord {
                    name: name.to_string(),
                    total_play_seconds: 0.0,
                    sessions: 0,
                    first_seen: now_iso.clone(),
                    last_seen: now_iso.clone(),
                    hourly_activity: vec![0.0; 24],
                });
                rec.name = name.to_string();
                rec.last_seen = now_iso.clone();
                if is_new_session {
                    rec.sessions += 1;
                }
                if rec.hourly_activity.len() < 24 {
                    rec.hourly_activity.resize(24, 0.0);
                }
                if delta_sec > 0.0 {
                    rec.total_play_seconds += delta_sec;
                    rec.hourly_activity[hour_idx] += delta_sec;
                }
            }

            if !sample_incomplete {
                let mut evicted = Vec::new();
                if let Some(active_map) = inner.active_players.get_mut(&snap.profile_id) {
                    for (k, entry) in active_map.iter_mut() {
                        if !seen_lower.contains(k) {
                            let since = *entry.missing_since_ms.get_or_insert(now_ms);
                            if now_ms - since >= EVICT_GRACE_MS {
                                evicted.push(k.clone());
                            }
                        }
                    }
                    for k in evicted {
                        active_map.remove(&k);
                    }
                }
            }
            inner.live_names.insert(snap.profile_id.clone(), seen_display);
        } else if snap.state == ServerLifecycleState::Offline {
            inner.active_players.remove(&snap.profile_id);
            inner.live_names.remove(&snap.profile_id);
        }

        inner.dirty = true;
        if inner.last_flush_at.elapsed().as_secs() >= 15 {
            self.flush_locked(&mut inner);
        }
    }

    pub fn get_metrics_history(&self, profile_id: &str, range_hours: u32) -> Vec<MetricsPoint> {
        let Ok(inner) = self.inner.lock() else {
            return Vec::new();
        };
        let cutoff = unix_ms_now() - (range_hours as i64) * 3600 * 1000;
        inner
            .data
            .metrics
            .get(profile_id)
            .map(|pts| pts.iter().filter(|p| p.ts >= cutoff).cloned().collect())
            .unwrap_or_default()
    }

    pub fn get_player_stats(&self, profile_id: &str, limit: usize) -> Vec<PlayerPlaytimeStats> {
        let Ok(inner) = self.inner.lock() else {
            return Vec::new();
        };
        let Some(pmap) = inner.data.players.get(profile_id) else {
            return Vec::new();
        };
        let live = inner.live_names.get(profile_id);
        let mut list: Vec<PlayerPlaytimeStats> = pmap
            .values()
            .map(|rec| {
                let mut peak_hour = 0usize;
                let mut peak_val = -1.0f64;
                for (h, v) in rec.hourly_activity.iter().enumerate() {
                    if *v > peak_val {
                        peak_val = *v;
                        peak_hour = h;
                    }
                }
                let is_online = live
                    .map(|set| set.iter().any(|n| n.eq_ignore_ascii_case(&rec.name)))
                    .unwrap_or(false);
                PlayerPlaytimeStats {
                    name: rec.name.clone(),
                    total_play_seconds: rec.total_play_seconds.round() as u64,
                    sessions: rec.sessions,
                    first_seen: rec.first_seen.clone(),
                    last_seen: rec.last_seen.clone(),
                    hourly_activity: rec.hourly_activity.clone(),
                    peak_hour,
                    is_online,
                }
            })
            .collect();
        list.sort_by(|a, b| b.total_play_seconds.cmp(&a.total_play_seconds));
        list.truncate(limit.max(1));
        list
    }

    pub fn flush(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            self.flush_locked(&mut inner);
        }
    }

    fn flush_locked(&self, inner: &mut Inner) {
        if !inner.dirty {
            return;
        }
        let Some(ref path) = self.file_path else {
            inner.dirty = false;
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string(&inner.data) {
            let tmp = path.with_extension("json.tmp");
            if fs::write(&tmp, json).is_ok() {
                let _ = fs::rename(&tmp, path);
            }
        }
        inner.dirty = false;
        inner.last_flush_at = std::time::Instant::now();
    }
}
