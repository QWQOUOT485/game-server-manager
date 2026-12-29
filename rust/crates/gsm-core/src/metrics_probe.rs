use crate::types::ServerMetrics;
use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

struct ProbeCache {
    system: System,
    last_cpu_refresh: HashMap<u32, std::time::Instant>,
}

static PROBE_CACHE: LazyLock<Mutex<ProbeCache>> = LazyLock::new(|| {
    Mutex::new(ProbeCache {
        system: System::new(),
        last_cpu_refresh: HashMap::new(),
    })
});

pub fn clear_process_metric_sample(pid: u32) {
    if let Ok(mut cache) = PROBE_CACHE.lock() {
        cache.last_cpu_refresh.remove(&pid);
    }
}

/// Pure-Rust zero-subprocess process-tree resource probe via `sysinfo`.
/// If the root process is `cmd.exe`, aggregates memory and CPU across its descendants.
pub fn probe_process_metrics(pid: u32, uptime_sec: Option<u64>) -> ServerMetrics {
    if pid == 0 {
        return ServerMetrics {
            cpu_percent: None,
            memory_mb: None,
            uptime_sec,
        };
    }

    let Ok(mut cache) = PROBE_CACHE.lock() else {
        return ServerMetrics {
            cpu_percent: None,
            memory_mb: None,
            uptime_sec,
        };
    };

    let now = std::time::Instant::now();
    cache
        .last_cpu_refresh
        .retain(|_, t| now.duration_since(*t).as_secs() < 120);

    let root_pid = Pid::from_u32(pid);
    let kind = ProcessRefreshKind::nothing().with_memory().with_cpu();
    cache
        .system
        .refresh_processes_specifics(ProcessesToUpdate::All, true, kind);

    let Some(root_proc) = cache.system.process(root_pid) else {
        return ServerMetrics {
            cpu_percent: None,
            memory_mb: None,
            uptime_sec,
        };
    };

    let root_name = root_proc.name().to_string_lossy().to_ascii_lowercase();
    let is_cmd_shell = root_name == "cmd.exe" || root_name == "cmd";

    let mut target_pids = vec![root_pid];
    if is_cmd_shell {
        let mut children_map: HashMap<Pid, Vec<Pid>> = HashMap::new();
        for (p, proc_info) in cache.system.processes() {
            if let Some(parent) = proc_info.parent() {
                children_map.entry(parent).or_default().push(*p);
            }
        }
        let mut queue = VecDeque::from([root_pid]);
        while let Some(cur) = queue.pop_front() {
            if let Some(kids) = children_map.get(&cur) {
                for kid in kids {
                    if !target_pids.contains(kid) {
                        target_pids.push(*kid);
                        queue.push_back(*kid);
                    }
                }
            }
        }
    }

    let mut total_bytes: u64 = 0;
    let mut total_cpu_raw: f32 = 0.0;
    for tp in &target_pids {
        if let Some(p) = cache.system.process(*tp) {
            total_bytes = total_bytes.saturating_add(p.memory());
            total_cpu_raw += p.cpu_usage();
        }
    }

    let cores = std::thread::available_parallelism()
        .map(|n| n.get() as f64)
        .unwrap_or(1.0)
        .max(1.0);
    let had_prev = cache.last_cpu_refresh.insert(pid, now).is_some();
    let cpu_percent = if had_prev {
        let normalized = ((total_cpu_raw as f64) / cores).clamp(0.0, 100.0);
        Some((normalized * 10.0).round() / 10.0)
    } else {
        None
    };

    let memory_mb = Some((total_bytes as f64 / (1024.0 * 1024.0)).round() as u64);
    ServerMetrics {
        cpu_percent,
        memory_mb,
        uptime_sec,
    }
}
