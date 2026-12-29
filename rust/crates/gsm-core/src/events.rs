use crate::types::{BackupRecord, ServerLifecycleState, ServerSnapshot};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Warn,
    Error,
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsoleLogEvent {
    #[serde(rename = "profileId")]
    pub profile_id: String,
    pub timestamp: String,
    pub level: LogLevel,
    pub line: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StateChangedEvent {
    #[serde(rename = "profileId")]
    pub profile_id: String,
    #[serde(rename = "previousState")]
    pub previous_state: ServerLifecycleState,
    #[serde(rename = "currentState")]
    pub current_state: ServerLifecycleState,
    pub snapshot: ServerSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerCrashedEvent {
    #[serde(rename = "profileId")]
    pub profile_id: String,
    #[serde(rename = "exitCode")]
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    #[serde(rename = "crashLogPath", skip_serializing_if = "Option::is_none")]
    pub crash_log_path: Option<String>,
    #[serde(rename = "occurredAt")]
    pub occurred_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AlertKind {
    Memory,
    Latency,
    Disk,
    CrashRestart,
    CrashLimit,
    IdleShutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AlertSeverity {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerAlertEvent {
    #[serde(rename = "profileId")]
    pub profile_id: String,
    #[serde(rename = "profileName")]
    pub profile_name: String,
    pub kind: AlertKind,
    pub severity: AlertSeverity,
    pub message: String,
    #[serde(rename = "occurredAt")]
    pub occurred_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupFailedEvent {
    #[serde(rename = "profileId")]
    pub profile_id: String,
    pub error: String,
    #[serde(rename = "occurredAt")]
    pub occurred_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SchedulerTaskEvent {
    #[serde(rename = "profileId")]
    pub profile_id: String,
    pub task: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(rename = "occurredAt")]
    pub occurred_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub enum GsmEvent {
    StateChanged(StateChangedEvent),
    SnapshotUpdated(ServerSnapshot),
    ConsoleLog(ConsoleLogEvent),
    ServerCrashed(ServerCrashedEvent),
    ServerAlert(ServerAlertEvent),
    BackupCompleted(BackupRecord),
    BackupFailed(BackupFailedEvent),
    SchedulerTaskExecuted(SchedulerTaskEvent),
    SchedulerTaskFailed(SchedulerTaskEvent),
}

#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<GsmEvent>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new(512)
    }
}

impl EventBus {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(capacity.max(64));
        Self { tx }
    }

    pub fn emit(&self, event: GsmEvent) {
        let _ = self.tx.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<GsmEvent> {
        self.tx.subscribe()
    }
}
