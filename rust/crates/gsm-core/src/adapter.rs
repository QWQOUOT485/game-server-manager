use crate::types::{AdapterKind, PlayerInfo, ServerProfile};
use async_trait::async_trait;
use std::collections::HashMap;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub struct LaunchSpec {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Default)]
pub struct ProbeResult {
    pub reachable: bool,
    pub version: Option<String>,
    pub motd: Option<String>,
    pub players: Option<Vec<PlayerInfo>>,
    pub player_count: Option<usize>,
    pub max_players: Option<usize>,
    pub latency_ms: Option<u64>,
    pub resolved_port: Option<u16>,
    pub player_count_known: Option<bool>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConsoleSignal {
    Ready,
    Listening { port: u16 },
    Saved,
    PlayerJoin { player_name: String },
    PlayerLeave { player_name: String },
    Fatal { detail: String },
    None,
}

pub trait CommandChannel: Send + Sync {
    fn write_stdin(&self, command: &str) -> bool;
    fn get_secret(&self, secret_ref: &str) -> Option<String>;
}

#[derive(Debug, Clone)]
pub struct ShutdownRequest {
    pub countdown_sec: u64,
    pub message: String,
    pub is_restart: bool,
    pub cancel_token: CancellationToken,
}

#[async_trait]
pub trait GameAdapter: Send + Sync {
    fn kind(&self) -> AdapterKind;

    fn build_launch_spec(&self, profile: &ServerProfile) -> LaunchSpec;

    fn parse_console_line(&self, profile: &ServerProfile, line: &str) -> ConsoleSignal;

    async fn probe_status(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> ProbeResult;

    async fn send_command(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        command: &str,
    ) -> anyhow::Result<()>;

    async fn broadcast(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        message: &str,
    ) -> anyhow::Result<()>;

    async fn save_world(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> anyhow::Result<()>;

    async fn graceful_shutdown(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        request: ShutdownRequest,
    ) -> anyhow::Result<()>;

    fn detect_installed_version(&self, _profile: &ServerProfile) -> Option<String> {
        None
    }

    async fn before_backup(
        &self,
        _profile: &ServerProfile,
        _channel: &dyn CommandChannel,
    ) -> anyhow::Result<()> {
        Ok(())
    }

    async fn after_backup(
        &self,
        _profile: &ServerProfile,
        _channel: &dyn CommandChannel,
    ) -> anyhow::Result<()> {
        Ok(())
    }
}
