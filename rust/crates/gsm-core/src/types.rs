use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServerLifecycleState {
    Offline,
    Starting,
    Online,
    Closing,
}

impl ServerLifecycleState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Offline => "offline",
            Self::Starting => "starting",
            Self::Online => "online",
            Self::Closing => "closing",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AdapterKind {
    #[serde(rename = "minecraft")]
    Minecraft,
    #[serde(rename = "palworld")]
    Palworld,
    #[serde(rename = "terraria")]
    Terraria,
    #[serde(rename = "valheim")]
    Valheim,
    #[serde(rename = "satisfactory")]
    Satisfactory,
    #[serde(rename = "7dtd")]
    SevenDays,
    #[serde(rename = "factorio")]
    Factorio,
    #[serde(rename = "generic")]
    Generic,
}

impl AdapterKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Minecraft => "minecraft",
            Self::Palworld => "palworld",
            Self::Terraria => "terraria",
            Self::Valheim => "valheim",
            Self::Satisfactory => "satisfactory",
            Self::SevenDays => "7dtd",
            Self::Factorio => "factorio",
            Self::Generic => "generic",
        }
    }

    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "minecraft" => Some(Self::Minecraft),
            "palworld" => Some(Self::Palworld),
            "terraria" => Some(Self::Terraria),
            "valheim" => Some(Self::Valheim),
            "satisfactory" => Some(Self::Satisfactory),
            "7dtd" => Some(Self::SevenDays),
            "factorio" => Some(Self::Factorio),
            "generic" => Some(Self::Generic),
            _ => None,
        }
    }

    pub fn default_port(self) -> u16 {
        match self {
            Self::Minecraft => 25565,
            Self::Palworld => 8211,
            Self::Terraria => 7777,
            Self::Valheim => 2456,
            Self::Satisfactory => 7777,
            Self::SevenDays => 26900,
            Self::Factorio => 34197,
            Self::Generic => 8211,
        }
    }

    pub fn default_protocol(self) -> NetworkProtocol {
        match self {
            Self::Minecraft | Self::Terraria | Self::Generic => NetworkProtocol::Tcp,
            Self::Palworld
            | Self::Valheim
            | Self::Satisfactory
            | Self::SevenDays
            | Self::Factorio => NetworkProtocol::Udp,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NetworkProtocol {
    Tcp,
    Udp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Locale {
    #[serde(rename = "zh-TW")]
    ZhTw,
    #[serde(rename = "en")]
    En,
}

impl Locale {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ZhTw => "zh-TW",
            Self::En => "en",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LocaleSetting {
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "zh-TW")]
    ZhTw,
    #[serde(rename = "en")]
    En,
}

pub fn detect_system_locale() -> String {
    #[cfg(windows)]
    {
        let mut buf = [0u16; 128];
        let len = unsafe {
            windows_sys::Win32::Globalization::GetUserDefaultLocaleName(
                buf.as_mut_ptr(),
                buf.len() as i32,
            )
        };
        if len > 1 {
            return String::from_utf16_lossy(&buf[..(len as usize - 1)]);
        }
        return "en".to_string();
    }
    #[cfg(not(windows))]
    {
        for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(val) = std::env::var(key) {
                let clean = val.trim();
                if !clean.is_empty() {
                    return clean.to_string();
                }
            }
        }
        "en".to_string()
    }
}

impl LocaleSetting {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::ZhTw => "zh-TW",
            Self::En => "en",
        }
    }

    pub fn normalize(raw: Option<&str>) -> Self {
        let clean = raw.unwrap_or("").trim().to_ascii_lowercase();
        if clean == "en" || clean.starts_with("en-") {
            Self::En
        } else if clean == "zh-tw" || clean == "zh_tw" || clean == "zh" || clean == "zh-hant" {
            Self::ZhTw
        } else {
            Self::Auto
        }
    }

    pub fn resolve(self, system_locale: Option<&str>) -> Locale {
        match self {
            Self::ZhTw => Locale::ZhTw,
            Self::En => Locale::En,
            Self::Auto => {
                let sys = system_locale
                    .map(str::to_string)
                    .unwrap_or_else(detect_system_locale);
                let sys = sys.trim().to_ascii_lowercase();
                if sys.starts_with("zh") {
                    Locale::ZhTw
                } else {
                    Locale::En
                }
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlayerInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ServerMetrics {
    #[serde(rename = "cpuPercent", skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<f64>,
    #[serde(rename = "memoryMB", skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u64>,
    #[serde(rename = "uptimeSec", skip_serializing_if = "Option::is_none")]
    pub uptime_sec: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClosingInfo {
    pub until: String,
    pub message: String,
    #[serde(rename = "isRestart")]
    pub is_restart: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerSnapshot {
    #[serde(rename = "profileId")]
    pub profile_id: String,
    pub name: String,
    pub adapter: AdapterKind,
    pub state: ServerLifecycleState,
    #[serde(rename = "managedByApp")]
    pub managed_by_app: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motd: Option<String>,
    pub players: Vec<PlayerInfo>,
    #[serde(rename = "playerCount")]
    pub player_count: usize,
    #[serde(rename = "playerCountKnown", skip_serializing_if = "Option::is_none")]
    pub player_count_known: Option<bool>,
    #[serde(rename = "maxPlayers", skip_serializing_if = "Option::is_none")]
    pub max_players: Option<usize>,
    #[serde(rename = "latencyMs", skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(rename = "probeError", skip_serializing_if = "Option::is_none")]
    pub probe_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metrics: Option<ServerMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closing: Option<ClosingInfo>,
    #[serde(rename = "backingUp", skip_serializing_if = "Option::is_none")]
    pub backing_up: Option<bool>,
    #[serde(rename = "checkedAt")]
    pub checked_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BackupTrigger {
    Manual,
    Scheduled,
    PreShutdown,
}

impl BackupTrigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Scheduled => "scheduled",
            Self::PreShutdown => "pre-shutdown",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupRecord {
    pub id: String,
    #[serde(rename = "profileId")]
    pub profile_id: String,
    #[serde(rename = "fileName")]
    pub file_name: String,
    #[serde(rename = "filePath")]
    pub file_path: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    pub trigger: BackupTrigger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaunchConfig {
    #[serde(rename = "workingDir", default)]
    pub working_dir: String,
    #[serde(default)]
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(rename = "startupTimeoutSec", default = "default_startup_timeout")]
    pub startup_timeout_sec: u64,
    #[serde(rename = "shutdownTimeoutSec", default = "default_shutdown_timeout")]
    pub shutdown_timeout_sec: u64,
}

fn default_startup_timeout() -> u64 {
    180
}
fn default_shutdown_timeout() -> u64 {
    120
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkConfig {
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default = "default_mc_port")]
    pub port: u16,
    #[serde(default = "default_tcp")]
    pub protocol: NetworkProtocol,
}

fn default_host() -> String {
    "127.0.0.1".to_string()
}
fn default_mc_port() -> u16 {
    25565
}
fn default_tcp() -> NetworkProtocol {
    NetworkProtocol::Tcp
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(rename = "sourceDirs", default)]
    pub source_dirs: Vec<String>,
    #[serde(rename = "outputDir", default)]
    pub output_dir: String,
    #[serde(rename = "maxKeep", default = "default_max_keep")]
    pub max_keep: usize,
    #[serde(rename = "backupBeforeShutdown", default)]
    pub backup_before_shutdown: bool,
    #[serde(rename = "cronSchedule", skip_serializing_if = "Option::is_none")]
    pub cron_schedule: Option<String>,
}

fn default_max_keep() -> usize {
    10
}

impl Default for BackupConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            source_dirs: Vec::new(),
            output_dir: String::new(),
            max_keep: 10,
            backup_before_shutdown: false,
            cron_schedule: Some(String::new()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscordChannelNames {
    pub online: String,
    pub starting: String,
    pub closing: String,
    pub offline: String,
}

impl DiscordChannelNames {
    pub fn defaults_for(id: &str) -> Self {
        Self {
            online: format!("🟢開-{id}"),
            starting: format!("🟠啟動中-{id}"),
            closing: format!("🟡關閉中-{id}"),
            offline: format!("🔴關-{id}"),
        }
    }

    pub fn for_state(&self, state: ServerLifecycleState) -> &str {
        match state {
            ServerLifecycleState::Online => &self.online,
            ServerLifecycleState::Starting => &self.starting,
            ServerLifecycleState::Closing => &self.closing,
            ServerLifecycleState::Offline => &self.offline,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscordProfileConfig {
    #[serde(rename = "statusChannelId", skip_serializing_if = "Option::is_none")]
    pub status_channel_id: Option<String>,
    #[serde(rename = "announceChannelId", skip_serializing_if = "Option::is_none")]
    pub announce_channel_id: Option<String>,
    #[serde(rename = "channelNames")]
    pub channel_names: DiscordChannelNames,
    #[serde(rename = "notifyOnStart", default = "default_true")]
    pub notify_on_start: bool,
    #[serde(rename = "notifyOnShutdown", default = "default_true")]
    pub notify_on_shutdown: bool,
    #[serde(rename = "notifyOnCrash", default = "default_true")]
    pub notify_on_crash: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScheduledBroadcast {
    pub cron: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScheduleConfig {
    #[serde(rename = "autoSaveIntervalMin", default)]
    pub auto_save_interval_min: u64,
    #[serde(rename = "restartCron", default)]
    pub restart_cron: String,
    #[serde(rename = "restartCountdownSec", default = "default_restart_countdown")]
    pub restart_countdown_sec: u64,
    #[serde(rename = "restartMessage", default = "default_restart_message")]
    pub restart_message: String,
    #[serde(rename = "backupOnlyWhenOnline", default = "default_true")]
    pub backup_only_when_online: bool,
    #[serde(default)]
    pub broadcasts: Vec<ScheduledBroadcast>,
}

fn default_restart_countdown() -> u64 {
    60
}
fn default_restart_message() -> String {
    "排程自動重啟，請盡快下線保存進度".to_string()
}

impl Default for ScheduleConfig {
    fn default() -> Self {
        Self {
            auto_save_interval_min: 0,
            restart_cron: String::new(),
            restart_countdown_sec: 60,
            restart_message: default_restart_message(),
            backup_only_when_online: true,
            broadcasts: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuickCommandItem {
    pub id: String,
    pub label: String,
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirm: Option<bool>,
    #[serde(rename = "fillOnly", skip_serializing_if = "Option::is_none")]
    pub fill_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SteamUpdateConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(rename = "appId", default)]
    pub app_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(rename = "installDir", skip_serializing_if = "Option::is_none")]
    pub install_dir: Option<String>,
    #[serde(rename = "backupBeforeUpdate", default = "default_true")]
    pub backup_before_update: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub validate: Option<bool>,
    #[serde(rename = "steamCmdPath", skip_serializing_if = "Option::is_none")]
    pub steam_cmd_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartOpsConfig {
    #[serde(rename = "autoRestartOnCrash", default)]
    pub auto_restart_on_crash: bool,
    #[serde(rename = "maxCrashRestarts", default = "default_max_crash")]
    pub max_crash_restarts: usize,
    #[serde(rename = "crashWindowMin", default = "default_crash_window")]
    pub crash_window_min: u64,
    #[serde(rename = "idleShutdownMin", default)]
    pub idle_shutdown_min: u64,
    #[serde(rename = "allowDiscordWakeStart", default)]
    pub allow_discord_wake_start: bool,
    #[serde(rename = "alertMemoryThresholdMB", default)]
    pub alert_memory_threshold_mb: u64,
    #[serde(rename = "alertLatencyThresholdMs", default)]
    pub alert_latency_threshold_ms: u64,
    #[serde(rename = "alertDiskMinFreeGB", default)]
    pub alert_disk_min_free_gb: f64,
}

fn default_max_crash() -> usize {
    3
}
fn default_crash_window() -> u64 {
    10
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicInfoConfig {
    #[serde(rename = "connectAddress", skip_serializing_if = "Option::is_none")]
    pub connect_address: Option<String>,
    #[serde(rename = "modpackUrl", skip_serializing_if = "Option::is_none")]
    pub modpack_url: Option<String>,
    #[serde(rename = "modpackLabel", skip_serializing_if = "Option::is_none")]
    pub modpack_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    pub adapter: AdapterKind,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(rename = "publicVisible", default = "default_true")]
    pub public_visible: bool,
    pub launch: LaunchConfig,
    pub network: NetworkConfig,
    #[serde(rename = "adapterOptions", default)]
    pub adapter_options: HashMap<String, serde_json::Value>,
    #[serde(default)]
    pub backup: BackupConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discord: Option<DiscordProfileConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schedules: Option<ScheduleConfig>,
    #[serde(rename = "quickCommands", skip_serializing_if = "Option::is_none")]
    pub quick_commands: Option<Vec<QuickCommandItem>>,
    #[serde(rename = "steamUpdate", skip_serializing_if = "Option::is_none")]
    pub steam_update: Option<SteamUpdateConfig>,
    #[serde(rename = "smartOps", skip_serializing_if = "Option::is_none")]
    pub smart_ops: Option<SmartOpsConfig>,
    #[serde(rename = "publicInfo", skip_serializing_if = "Option::is_none")]
    pub public_info: Option<PublicInfoConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscordEmbedTheme {
    pub online: String,
    pub starting: String,
    pub closing: String,
    pub offline: String,
    pub players: String,
    pub crashed: String,
    pub empty: String,
}

impl Default for DiscordEmbedTheme {
    fn default() -> Self {
        Self {
            online: "#00f5a0".to_string(),
            starting: "#ff7b00".to_string(),
            closing: "#ffd60a".to_string(),
            offline: "#ff2e63".to_string(),
            players: "#00d9ff".to_string(),
            crashed: "#d90429".to_string(),
            empty: "#8b5cf6".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GlobalRuntimeConfig {
    #[serde(rename = "rootDir")]
    pub root_dir: PathBuf,
    #[serde(rename = "profilesDir")]
    pub profiles_dir: PathBuf,
    #[serde(rename = "crashLogsDir")]
    pub crash_logs_dir: PathBuf,
    #[serde(rename = "enableDiscordBot")]
    pub enable_discord_bot: bool,
    #[serde(rename = "discordToken")]
    pub discord_token: String,
    #[serde(rename = "discordLocale")]
    pub discord_locale: LocaleSetting,
    #[serde(rename = "discordAdminRoleIds")]
    pub discord_admin_role_ids: Vec<String>,
    #[serde(rename = "discordAdminUserIds")]
    pub discord_admin_user_ids: Vec<String>,
    #[serde(rename = "discordEmbedTheme")]
    pub discord_embed_theme: DiscordEmbedTheme,
    #[serde(rename = "enableAgentServer")]
    pub enable_agent_server: bool,
    #[serde(rename = "agentHost")]
    pub agent_host: String,
    #[serde(rename = "agentPort")]
    pub agent_port: u16,
    #[serde(rename = "agentPairingKey")]
    pub agent_pairing_key: String,
    #[serde(rename = "agentSecurityLock")]
    pub agent_security_lock: bool,
    #[serde(rename = "agentTlsEnabled")]
    pub agent_tls_enabled: bool,
    #[serde(rename = "agentDiscordStandby")]
    pub agent_discord_standby: bool,
    #[serde(rename = "pollIntervalMs")]
    pub poll_interval_ms: u64,
    #[serde(rename = "appLocale")]
    pub app_locale: LocaleSetting,
    #[serde(rename = "autoCheckUpdates")]
    pub auto_check_updates: bool,
    #[serde(rename = "updateRepo")]
    pub update_repo: String,
    #[serde(rename = "githubUpdateToken")]
    pub github_update_token: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StopOptions {
    #[serde(rename = "countdownSec", skip_serializing_if = "Option::is_none")]
    pub countdown_sec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(rename = "isRestart", skip_serializing_if = "Option::is_none")]
    pub is_restart: Option<bool>,
    #[serde(rename = "skipPreShutdownBackup", skip_serializing_if = "Option::is_none")]
    pub skip_pre_shutdown_backup: Option<bool>,
}

#[cfg(test)]
mod tests {
    use super::{detect_system_locale, Locale, LocaleSetting};

    #[test]
    fn locale_auto_resolves_explicit_and_os_locale() {
        assert_eq!(LocaleSetting::Auto.resolve(Some("zh-TW")), Locale::ZhTw);
        assert_eq!(LocaleSetting::Auto.resolve(Some("en-US")), Locale::En);
        assert!(!detect_system_locale().trim().is_empty());
    }
}
