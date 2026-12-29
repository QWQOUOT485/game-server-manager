use crate::bot_service::DiscordBotRuntimeInfo;
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentDiscordMode {
    Disabled,
    Standby,
    Countdown,
    Starting,
    Online,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentDiscordStandbyState {
    pub mode: AgentDiscordMode,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub standby: bool,
    #[serde(rename = "takeoverAtMs", skip_serializing_if = "Option::is_none")]
    pub takeover_at_ms: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct AgentDiscordSyncInput {
    pub enabled: bool,
    pub has_token: bool,
    pub standby_enabled: bool,
    pub connected_clients: usize,
    pub immediate: bool,
    pub force_restart: bool,
}

pub type StartBotFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = anyhow::Result<DiscordBotRuntimeInfo>> + Send>> + Send + Sync>;
pub type StopBotFn = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;
pub type GetBotStatusFn = Arc<dyn Fn() -> Option<DiscordBotRuntimeInfo> + Send + Sync>;
pub type OnStandbyStateFn = Arc<dyn Fn(AgentDiscordStandbyState) + Send + Sync>;

struct Inner {
    active: bool,
    last_input: Option<AgentDiscordSyncInput>,
    timer_gen: u64,
    timer_active: bool,
    takeover_at_ms: Option<i64>,
    last_error: Option<String>,
}

pub struct AgentDiscordStandbyController {
    delay: Duration,
    start_bot: StartBotFn,
    stop_bot: StopBotFn,
    get_bot_status: GetBotStatusFn,
    on_state_change: Option<OnStandbyStateFn>,
    inner: Mutex<Inner>,
    op_lock: AsyncMutex<()>,
}

impl AgentDiscordStandbyController {
    pub fn new(
        delay: Duration,
        start_bot: StartBotFn,
        stop_bot: StopBotFn,
        get_bot_status: GetBotStatusFn,
        on_state_change: Option<OnStandbyStateFn>,
    ) -> Arc<Self> {
        Arc::new(Self {
            delay,
            start_bot,
            stop_bot,
            get_bot_status,
            on_state_change,
            inner: Mutex::new(Inner {
                active: false,
                last_input: None,
                timer_gen: 0,
                timer_active: false,
                takeover_at_ms: None,
                last_error: None,
            }),
            op_lock: AsyncMutex::new(()),
        })
    }

    pub fn get_state(&self) -> AgentDiscordStandbyState {
        let bot_status = (self.get_bot_status)();
        if let Some(ref bs) = bot_status {
            if bs.running {
                return AgentDiscordStandbyState {
                    mode: AgentDiscordMode::Online,
                    running: true,
                    tag: bs.tag.clone(),
                    error: None,
                    standby: false,
                    takeover_at_ms: None,
                };
            }
        }
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let err = inner
            .last_error
            .clone()
            .or_else(|| bot_status.as_ref().and_then(|b| b.error.clone()));
        if err.is_some() {
            return AgentDiscordStandbyState {
                mode: AgentDiscordMode::Error,
                running: false,
                tag: bot_status.and_then(|b| b.tag),
                error: err,
                standby: false,
                takeover_at_ms: None,
            };
        }
        if inner.active {
            return AgentDiscordStandbyState {
                mode: AgentDiscordMode::Starting,
                running: false,
                tag: bot_status.and_then(|b| b.tag),
                error: None,
                standby: false,
                takeover_at_ms: None,
            };
        }
        if inner.timer_active && inner.takeover_at_ms.is_some() {
            return AgentDiscordStandbyState {
                mode: AgentDiscordMode::Countdown,
                running: false,
                tag: None,
                error: None,
                standby: true,
                takeover_at_ms: inner.takeover_at_ms,
            };
        }
        if let Some(ref inp) = inner.last_input {
            if inp.enabled && inp.has_token && inp.standby_enabled && inp.connected_clients > 0 {
                return AgentDiscordStandbyState {
                    mode: AgentDiscordMode::Standby,
                    running: false,
                    tag: None,
                    error: None,
                    standby: true,
                    takeover_at_ms: None,
                };
            }
        }
        AgentDiscordStandbyState {
            mode: AgentDiscordMode::Disabled,
            running: false,
            tag: None,
            error: None,
            standby: false,
            takeover_at_ms: None,
        }
    }

    fn emit_state(&self) -> AgentDiscordStandbyState {
        let st = self.get_state();
        if let Some(ref cb) = self.on_state_change {
            cb(st.clone());
        }
        st
    }

    pub fn notify_bot_status_change(&self) {
        let bs = (self.get_bot_status)();
        if let Ok(mut inner) = self.inner.lock() {
            if bs.as_ref().map(|b| b.running).unwrap_or(false) {
                inner.last_error = None;
            } else if let Some(err) = bs.and_then(|b| b.error) {
                inner.active = false;
                inner.last_error = Some(err);
            }
        }
        self.emit_state();
    }

    pub async fn sync(self: &Arc<Self>, input: AgentDiscordSyncInput) -> AgentDiscordStandbyState {
        let _guard = self.op_lock.lock().await;
        tracing::info!(
            "[AgentDiscord] sync enabled={} has_token={} standby={} clients={} immediate={} force_restart={}",
            input.enabled,
            input.has_token,
            input.standby_enabled,
            input.connected_clients,
            input.immediate,
            input.force_restart
        );
        let (should_stop_for_restart, active_now) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.last_input = Some(input.clone());
            (input.force_restart, inner.active)
        };

        if should_stop_for_restart && (active_now || (self.get_bot_status)().is_some()) {
            self.clear_timer();
            (self.stop_bot)().await;
            if let Ok(mut inner) = self.inner.lock() {
                inner.active = false;
            }
        }

        if !input.enabled || !input.has_token {
            tracing::info!(
                "[AgentDiscord] disabled (enabled={}, has_token={})",
                input.enabled,
                input.has_token
            );
            self.clear_timer();
            if let Ok(mut inner) = self.inner.lock() {
                inner.last_error = None;
            }
            let need_stop = self.inner.lock().map(|i| i.active).unwrap_or(false)
                || (self.get_bot_status)().is_some();
            if need_stop {
                (self.stop_bot)().await;
                if let Ok(mut inner) = self.inner.lock() {
                    inner.active = false;
                }
            }
            return self.emit_state();
        }

        if input.standby_enabled && input.connected_clients > 0 {
            tracing::info!(
                "[AgentDiscord] entering standby (connected_clients={})",
                input.connected_clients
            );
            self.clear_timer();
            if let Ok(mut inner) = self.inner.lock() {
                inner.last_error = None;
            }
            let need_stop = self.inner.lock().map(|i| i.active).unwrap_or(false)
                || (self.get_bot_status)().is_some();
            if need_stop {
                (self.stop_bot)().await;
                if let Ok(mut inner) = self.inner.lock() {
                    inner.active = false;
                }
            }
            return self.emit_state();
        }

        let is_active = self.inner.lock().map(|i| i.active).unwrap_or(false);
        if input.standby_enabled && input.connected_clients == 0 && !is_active && !input.immediate {
            tracing::info!(
                "[AgentDiscord] starting takeover countdown ({}s)",
                self.delay.as_secs()
            );
            let spawn_gen = {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if !inner.timer_active {
                    inner.last_error = None;
                    inner.timer_gen += 1;
                    inner.timer_active = true;
                    inner.takeover_at_ms =
                        Some(chrono::Utc::now().timestamp_millis() + self.delay.as_millis() as i64);
                    Some(inner.timer_gen)
                } else {
                    None
                }
            };
            if let Some(tgen) = spawn_gen {
                let ctrl = self.clone();
                let delay = self.delay;
                tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    let _g = ctrl.op_lock.lock().await;
                    let should_start = {
                        let mut inner = ctrl.inner.lock().unwrap_or_else(|e| e.into_inner());
                        if inner.timer_gen != tgen || !inner.timer_active {
                            false
                        } else {
                            inner.timer_active = false;
                            inner.takeover_at_ms = None;
                            if let Some(ref cur) = inner.last_input {
                                cur.enabled
                                    && cur.has_token
                                    && (!cur.standby_enabled || cur.connected_clients == 0)
                                    && !inner.active
                            } else {
                                false
                            }
                        }
                    };
                    if should_start {
                        ctrl.start_now_locked().await;
                    }
                });
            }
            return self.emit_state();
        }

        self.clear_timer();
        if !self.inner.lock().map(|i| i.active).unwrap_or(false) {
            return self.start_now_locked().await;
        }
        self.emit_state()
    }

    pub async fn stop_all(&self) -> AgentDiscordStandbyState {
        let _guard = self.op_lock.lock().await;
        self.clear_timer();
        let need_stop = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.last_input = None;
            inner.last_error = None;
            inner.active || (self.get_bot_status)().is_some()
        };
        if need_stop {
            (self.stop_bot)().await;
            if let Ok(mut inner) = self.inner.lock() {
                inner.active = false;
            }
        }
        self.emit_state()
    }

    fn clear_timer(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.timer_gen += 1;
            inner.timer_active = false;
            inner.takeover_at_ms = None;
        }
    }

    async fn start_now_locked(&self) -> AgentDiscordStandbyState {
        if let Ok(mut inner) = self.inner.lock() {
            inner.active = true;
            inner.last_error = None;
        }
        self.emit_state();

        let res = (self.start_bot)().await;
        match res {
            Ok(info) => {
                if !info.running {
                    if let Some(err) = info.error {
                        if let Ok(mut inner) = self.inner.lock() {
                            inner.active = false;
                            inner.last_error = Some(err);
                        }
                        (self.stop_bot)().await;
                    }
                } else if let Ok(mut inner) = self.inner.lock() {
                    inner.last_error = None;
                }
            }
            Err(err) => {
                if let Ok(mut inner) = self.inner.lock() {
                    inner.active = false;
                    inner.last_error = Some(err.to_string());
                }
                (self.stop_bot)().await;
            }
        }
        self.emit_state()
    }
}
