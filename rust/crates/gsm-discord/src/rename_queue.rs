use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub type RenameFuture = Pin<Box<dyn Future<Output = anyhow::Result<bool>> + Send>>;
pub type RenameExecutor = Arc<dyn Fn(String, String) -> RenameFuture + Send + Sync>;

#[derive(Debug, Clone)]
pub struct ChannelRenameQueueOptions {
    pub window: Duration,
    pub max_per_window: usize,
    pub debounce: Duration,
}

impl Default for ChannelRenameQueueOptions {
    fn default() -> Self {
        Self {
            window: Duration::from_secs(10 * 60),
            max_per_window: 2,
            debounce: Duration::from_millis(3000),
        }
    }
}

const MAX_RENAME_RETRIES: u32 = 4;

fn is_permanent_discord_rename_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    [
        "missing permissions",
        "unknown channel",
        "missing access",
        "invalid form body",
        "400 bad request",
        "403 forbidden",
        "404 not found",
    ]
    .iter()
    .any(|p| lower.contains(p))
}

struct ChannelBucket {
    desired_name: Option<String>,
    last_applied_name: Option<String>,
    history_timestamps: Vec<Instant>,
    timer_gen: u64,
    timer_active: bool,
    in_flight: bool,
    failures: u32,
    generation: u64,
    halted: bool,
}

struct Inner {
    buckets: HashMap<String, ChannelBucket>,
    disposed: bool,
}

pub struct ChannelRenameQueue {
    executor: RenameExecutor,
    window: Duration,
    max_per_window: usize,
    debounce: Duration,
    rt_handle: Option<tokio::runtime::Handle>,
    inner: Mutex<Inner>,
}

impl ChannelRenameQueue {
    pub fn new(executor: RenameExecutor, opts: ChannelRenameQueueOptions) -> Arc<Self> {
        Arc::new(Self {
            executor,
            window: opts.window,
            max_per_window: opts.max_per_window,
            debounce: opts.debounce,
            rt_handle: tokio::runtime::Handle::try_current().ok(),
            inner: Mutex::new(Inner {
                buckets: HashMap::new(),
                disposed: false,
            }),
        })
    }

    pub fn enqueue(self: &Arc<Self>, channel_id: &str, new_name: &str) {
        if channel_id.is_empty() || new_name.is_empty() {
            return;
        }
        let schedule_delay = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.disposed {
                return;
            }
            let bucket = inner
                .buckets
                .entry(channel_id.to_string())
                .or_insert_with(|| ChannelBucket {
                    desired_name: None,
                    last_applied_name: None,
                    history_timestamps: Vec::new(),
                    timer_gen: 0,
                    timer_active: false,
                    in_flight: false,
                    failures: 0,
                    generation: 0,
                    halted: false,
                });
            let name_changed = bucket.desired_name.as_deref() != Some(new_name);
            if name_changed {
                bucket.halted = false;
                bucket.failures = 0;
                bucket.desired_name = Some(new_name.to_string());
                bucket.timer_gen += 1;
                bucket.timer_active = false;
            }
            if bucket.halted || bucket.desired_name == bucket.last_applied_name {
                return;
            }
            if !name_changed && (bucket.timer_active || bucket.in_flight) {
                return;
            }
            bucket.timer_gen += 1;
            bucket.timer_active = true;
            (bucket.timer_gen, self.debounce)
        };
        self.spawn_flush(channel_id.to_string(), schedule_delay.0, schedule_delay.1);
    }

    pub fn record_manual_rename(&self, channel_id: &str, applied_name: &str) {
        if channel_id.is_empty() || applied_name.is_empty() {
            return;
        }
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if inner.disposed {
            return;
        }
        let now = Instant::now();
        let window = self.window;
        let bucket = inner
            .buckets
            .entry(channel_id.to_string())
            .or_insert_with(|| ChannelBucket {
                desired_name: Some(applied_name.to_string()),
                last_applied_name: Some(applied_name.to_string()),
                history_timestamps: Vec::new(),
                timer_gen: 0,
                timer_active: false,
                in_flight: false,
                failures: 0,
                generation: 1,
                halted: false,
            });
        bucket.timer_gen += 1;
        bucket.timer_active = false;
        bucket.desired_name = Some(applied_name.to_string());
        bucket.last_applied_name = Some(applied_name.to_string());
        bucket.failures = 0;
        bucket.halted = false;
        bucket.generation += 1;
        bucket
            .history_timestamps
            .retain(|ts| now.saturating_duration_since(*ts) < window);
        bucket.history_timestamps.push(now);
    }

    pub fn dispose(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.disposed = true;
            inner.buckets.clear();
        }
    }

    fn spawn_flush(self: &Arc<Self>, channel_id: String, expected_timer_gen: u64, delay: Duration) {
        let Some(handle) = tokio::runtime::Handle::try_current()
            .ok()
            .or_else(|| self.rt_handle.clone())
        else {
            tracing::warn!(
                "[ChannelRenameQueue] no tokio runtime available; skipping rename flush for {channel_id}"
            );
            return;
        };
        let q = self.clone();
        handle.spawn(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            q.try_flush(channel_id, expected_timer_gen).await;
        });
    }

    async fn try_flush(self: &Arc<Self>, channel_id: String, expected_timer_gen: u64) {
        let (target_name, run_gen) = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.disposed {
                return;
            }
            let Some(bucket) = inner.buckets.get_mut(&channel_id) else {
                return;
            };
            if bucket.timer_gen != expected_timer_gen {
                return;
            }
            bucket.timer_active = false;
            if bucket.in_flight {
                return;
            }
            let Some(target) = bucket.desired_name.clone() else {
                return;
            };
            if bucket.last_applied_name.as_deref() == Some(target.as_str()) {
                return;
            }
            let now = Instant::now();
            bucket
                .history_timestamps
                .retain(|ts| now.saturating_duration_since(*ts) < self.window);
            if bucket.history_timestamps.len() >= self.max_per_window {
                let oldest = bucket.history_timestamps[0];
                let elapsed = now.saturating_duration_since(oldest);
                let wait = self
                    .window
                    .saturating_sub(elapsed)
                    .max(Duration::from_millis(100))
                    + Duration::from_millis(50);
                bucket.timer_gen += 1;
                bucket.timer_active = true;
                let tgen = bucket.timer_gen;
                drop(inner);
                self.spawn_flush(channel_id, tgen, wait);
                return;
            }
            bucket.in_flight = true;
            (target, bucket.generation)
        };

        let result = (self.executor)(channel_id.clone(), target_name.clone()).await;

        let reschedule = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.disposed {
                return;
            }
            let Some(bucket) = inner.buckets.get_mut(&channel_id) else {
                return;
            };
            bucket.in_flight = false;
            let mut retry_delay = self.debounce;
            match result {
                Ok(changed) => {
                    if bucket.generation == run_gen {
                        bucket.last_applied_name = Some(target_name);
                        bucket.failures = 0;
                        bucket.halted = false;
                        if changed {
                            bucket.history_timestamps.push(Instant::now());
                        }
                    }
                }
                Err(err) => {
                    let msg = err.to_string();
                    tracing::error!("[ChannelRenameQueue] rename {channel_id} failed: {msg}");
                    if bucket.generation == run_gen {
                        if is_permanent_discord_rename_error(&msg) {
                            bucket.halted = true;
                        } else {
                            bucket.failures += 1;
                            if bucket.failures >= MAX_RENAME_RETRIES {
                                bucket.halted = true;
                            } else {
                                let factor = 2u32.saturating_pow(bucket.failures);
                                retry_delay = self
                                    .debounce
                                    .saturating_mul(factor)
                                    .min(Duration::from_secs(120));
                            }
                        }
                    }
                }
            }
            if !bucket.halted
                && bucket.desired_name.is_some()
                && bucket.desired_name != bucket.last_applied_name
            {
                bucket.timer_gen += 1;
                bucket.timer_active = true;
                Some((bucket.timer_gen, retry_delay))
            } else {
                None
            }
        };

        if let Some((tgen, delay)) = reschedule {
            self.spawn_flush(channel_id, tgen, delay);
        }
    }
}
