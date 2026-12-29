use gsm_core::{ServerProfile, ServerSnapshot};
use serde::{Deserialize, Serialize};

pub const REMOTE_ID_PREFIX: &str = "node::";

pub fn build_remote_server_id(node_id: &str, profile_id: &str) -> String {
    format!("{REMOTE_ID_PREFIX}{node_id}::{profile_id}")
}

pub fn parse_remote_server_id(id: &str) -> Option<(String, String)> {
    let rest = id.strip_prefix(REMOTE_ID_PREFIX)?;
    let (node_id, profile_id) = rest.split_once("::")?;
    if node_id.is_empty() || profile_id.is_empty() {
        return None;
    }
    Some((node_id.to_string(), profile_id.to_string()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeRole {
    Master,
    Agent,
}

impl NodeRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Master => "master",
            Self::Agent => "agent",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentRuntimeInfo {
    pub running: bool,
    pub host: String,
    pub port: u16,
    #[serde(rename = "pairingRequired")]
    pub pairing_required: bool,
    #[serde(rename = "connectedClients")]
    pub connected_clients: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(rename = "securityLock")]
    pub security_lock: bool,
    #[serde(rename = "tlsEnabled")]
    pub tls_enabled: bool,
    #[serde(rename = "tlsFingerprint", skip_serializing_if = "Option::is_none")]
    pub tls_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentHostInfo {
    pub hostname: String,
    pub platform: String,
    pub arch: String,
    pub role: NodeRole,
    #[serde(rename = "appVersion")]
    pub app_version: String,
    #[serde(rename = "uptimeSec")]
    pub uptime_sec: u64,
    #[serde(rename = "cpuCount")]
    pub cpu_count: usize,
    #[serde(rename = "memoryTotalMB")]
    pub memory_total_mb: u64,
    #[serde(rename = "memoryUsedMB")]
    pub memory_used_mb: u64,
    #[serde(rename = "memoryPercent")]
    pub memory_percent: f64,
    #[serde(rename = "diskFreeGB", skip_serializing_if = "Option::is_none")]
    pub disk_free_gb: Option<f64>,
    #[serde(rename = "diskTotalGB", skip_serializing_if = "Option::is_none")]
    pub disk_total_gb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(rename = "securityLock")]
    pub security_lock: bool,
    #[serde(rename = "tlsEnabled")]
    pub tls_enabled: bool,
    #[serde(rename = "tlsFingerprint", skip_serializing_if = "Option::is_none")]
    pub tls_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairedNodeConfig {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    #[serde(rename = "pairingKey")]
    pub pairing_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(rename = "tlsEnabled", skip_serializing_if = "Option::is_none")]
    pub tls_enabled: Option<bool>,
    #[serde(rename = "tlsFingerprint", skip_serializing_if = "Option::is_none")]
    pub tls_fingerprint: Option<String>,
    #[serde(rename = "addedAt")]
    pub added_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteNodeConnectionState {
    Connecting,
    Online,
    Offline,
    AuthFailed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteNodeStatus {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub state: RemoteNodeConnectionState,
    #[serde(rename = "lastError", skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(rename = "latencyMs", skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(rename = "hostInfo", skip_serializing_if = "Option::is_none")]
    pub host_info: Option<AgentHostInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(rename = "tlsEnabled", skip_serializing_if = "Option::is_none")]
    pub tls_enabled: Option<bool>,
    #[serde(rename = "tlsFingerprint", skip_serializing_if = "Option::is_none")]
    pub tls_fingerprint: Option<String>,
    #[serde(rename = "serverCount")]
    pub server_count: usize,
    #[serde(rename = "onlineServerCount")]
    pub online_server_count: usize,
    #[serde(rename = "lastConnectedAt", skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<String>,
    #[serde(rename = "lastSeenAt", skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteServerEntry {
    #[serde(rename = "remoteId")]
    pub remote_id: String,
    #[serde(rename = "nodeId")]
    pub node_id: String,
    #[serde(rename = "nodeName")]
    pub node_name: String,
    #[serde(rename = "nodeHost")]
    pub node_host: String,
    #[serde(rename = "nodePort")]
    pub node_port: u16,
    pub profile: ServerProfile,
    pub snapshot: ServerSnapshot,
}
