use crate::self_signed_tls::{compute_der_fingerprint256, ensure_rustls_ring_provider};
use crate::types::{
    build_remote_server_id, AgentHostInfo, PairedNodeConfig, RemoteNodeConnectionState,
    RemoteNodeStatus, RemoteServerEntry, REMOTE_ID_PREFIX,
};
use futures_util::StreamExt;
use gsm_core::{
    format_host_for_url, get_global_secret_cipher, is_encrypted_secret_value,
    is_legacy_encrypted_secret_value, iso_now, normalize_host_input, parse_valid_port,
    strip_host_port, AppRuntimeLogFile, BackupRecord, ClearAppLogsResult, ConsoleLogEvent,
    MetricsPoint, PlayerPlaytimeStats, ServerAlertEvent, ServerLifecycleState, ServerProfile,
    ServerSnapshot, StopOptions, MAX_MOD_UPLOAD_BYTES,
};
use hmac::{Hmac, Mac};
use rand::RngCore;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error as TlsError, SignatureScheme};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

type HmacSha256 = Hmac<Sha256>;

const RECONNECT_BACKOFF_MS: [u64; 4] = [1500, 3000, 5000, 10_000];
const RATE_LIMIT_BACKOFF_MS: u64 = 60_000;

fn extract_next_sse_block(buffer: &mut Vec<u8>) -> Option<String> {
    let pos_lf = buffer.windows(2).position(|w| w == b"\n\n");
    let pos_crlf = buffer.windows(4).position(|w| w == b"\r\n\r\n");
    let (sep_idx, sep_len) = match (pos_lf, pos_crlf) {
        (Some(a), Some(b)) => {
            if a < b {
                (a, 2)
            } else {
                (b, 4)
            }
        }
        (Some(a), None) => (a, 2),
        (None, Some(b)) => (b, 4),
        (None, None) => return None,
    };
    let block_bytes: Vec<u8> = buffer.drain(..sep_idx + sep_len).collect();
    Some(String::from_utf8_lossy(&block_bytes[..sep_idx]).into_owned())
}

pub fn compact_pairing_key(raw: &str) -> String {
    raw.chars()
        .filter(|c| !(c.is_whitespace() || matches!(c, '-' | '\u{2010}'..='\u{2015}' | '\u{FF0D}')))
        .collect::<String>()
        .to_ascii_uppercase()
}

pub fn normalize_pairing_key(raw: &str) -> String {
    let compact = compact_pairing_key(raw);
    if compact.len() == 16 && compact.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return format!(
            "{}-{}-{}-{}",
            &compact[0..4],
            &compact[4..8],
            &compact[8..12],
            &compact[12..16]
        );
    }
    raw.trim().to_ascii_uppercase()
}

pub fn sign_agent_request(
    pairing_key: &str,
    method: &str,
    path_with_query: &str,
    timestamp: &str,
    nonce: &str,
) -> String {
    let key = normalize_pairing_key(pairing_key);
    let canonical = format!(
        "{}\n{}\n{}\n{}",
        method.to_ascii_uppercase(),
        path_with_query,
        timestamp,
        nonce
    );
    let mut mac = HmacSha256::new_from_slice(key.as_bytes()).expect("hmac key");
    mac.update(canonical.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn build_hmac_headers(
    pairing_key: &str,
    method: &str,
    path_with_query: &str,
) -> Vec<(String, String)> {
    let ts = chrono::Utc::now().timestamp_millis().to_string();
    let mut nonce_bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = hex::encode(nonce_bytes);
    let sig = sign_agent_request(pairing_key, method, path_with_query, &ts, &nonce);
    vec![
        ("X-GSM-Auth-Ts".to_string(), ts),
        ("X-GSM-Auth-Nonce".to_string(), nonce),
        ("X-GSM-Auth-Sig".to_string(), sig),
    ]
}

#[derive(Debug)]
struct TofuPinVerifier {
    expected_fp: Option<String>,
    observed_fp: Arc<Mutex<Option<String>>>,
}

impl ServerCertVerifier for TofuPinVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let fp = compute_der_fingerprint256(end_entity.as_ref());
        if let Ok(mut g) = self.observed_fp.lock() {
            *g = Some(fp.clone());
        }
        if let Some(ref expected) = self.expected_fp {
            if !expected.eq_ignore_ascii_case(&fp) {
                return Err(TlsError::General(format!(
                    "TLS_PIN_MISMATCH: expected {expected}, got {fp}"
                )));
            }
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn build_http_client(
    use_tls: bool,
    expected_fp: Option<&str>,
    timeout: Option<Duration>,
) -> anyhow::Result<(reqwest::Client, Arc<Mutex<Option<String>>>)> {
    ensure_rustls_ring_provider();
    let observed = Arc::new(Mutex::new(None));
    let mut builder = reqwest::Client::builder();
    if let Some(t) = timeout {
        builder = builder.timeout(t);
    }
    if use_tls {
        let verifier = Arc::new(TofuPinVerifier {
            expected_fp: expected_fp
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_uppercase()),
            observed_fp: observed.clone(),
        });
        let tls_cfg = ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();
        builder = builder.use_preconfigured_tls(tls_cfg);
    }
    Ok((builder.build()?, observed))
}

#[derive(Debug, Clone)]
pub enum RemoteNodeEvent {
    NodesChanged(Vec<RemoteNodeStatus>),
    Snapshot(ServerSnapshot),
    ConsoleLog(ConsoleLogEvent),
    BackupCompleted(BackupRecord),
    Alert(ServerAlertEvent),
    Crash {
        profile_id: String,
        exit_code: Option<i32>,
        signal: Option<String>,
        crash_log_path: Option<String>,
        occurred_at: String,
    },
}

struct NodeRuntime {
    config: PairedNodeConfig,
    state: RemoteNodeConnectionState,
    last_error: Option<String>,
    latency_ms: Option<u64>,
    host_info: Option<AgentHostInfo>,
    profiles: HashMap<String, ServerProfile>,
    snapshots: HashMap<String, ServerSnapshot>,
    last_connected_at: Option<String>,
    last_seen_at: Option<String>,
    cancel: Option<CancellationToken>,
    reconnect_attempts: usize,
    stopped: bool,
}

pub struct RemoteNodeManager {
    storage_path: PathBuf,
    nodes: Mutex<HashMap<String, NodeRuntime>>,
    started: RwLock<bool>,
    rt_handle: RwLock<Option<tokio::runtime::Handle>>,
    events_tx: broadcast::Sender<RemoteNodeEvent>,
}

impl RemoteNodeManager {
    pub fn new(storage_path: PathBuf) -> Arc<Self> {
        let (tx, _) = broadcast::channel(512);
        let mgr = Arc::new(Self {
            storage_path,
            nodes: Mutex::new(HashMap::new()),
            started: RwLock::new(false),
            rt_handle: RwLock::new(None),
            events_tx: tx,
        });
        mgr.load_from_disk();
        mgr
    }

    fn spawn_task<F>(&self, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let handle = tokio::runtime::Handle::try_current()
            .ok()
            .or_else(|| self.rt_handle.read().ok().and_then(|g| g.clone()));
        if let Some(h) = handle {
            h.spawn(fut);
        } else {
            tracing::error!("[RemoteNodeManager] Cannot spawn task: no Tokio runtime handle available");
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<RemoteNodeEvent> {
        self.events_tx.subscribe()
    }

    pub fn start(self: &Arc<Self>) {
        if let Ok(h) = tokio::runtime::Handle::try_current() {
            if let Ok(mut g) = self.rt_handle.write() {
                *g = Some(h);
            }
        }
        {
            let Ok(mut started) = self.started.write() else {
                return;
            };
            if *started {
                return;
            }
            *started = true;
        }
        let ids: Vec<String> = self
            .nodes
            .lock()
            .map(|mut m| {
                for rt in m.values_mut() {
                    rt.stopped = false;
                }
                m.keys().cloned().collect()
            })
            .unwrap_or_default();
        for id in ids {
            self.spawn_connect_loop(&id);
        }
    }

    pub fn stop(&self) {
        if let Ok(mut started) = self.started.write() {
            *started = false;
        }
        if let Ok(mut nodes) = self.nodes.lock() {
            for rt in nodes.values_mut() {
                rt.stopped = true;
                if let Some(c) = rt.cancel.take() {
                    c.cancel();
                }
            }
        }
    }

    pub fn get_node_statuses(&self) -> Vec<RemoteNodeStatus> {
        let mut list: Vec<RemoteNodeStatus> = self
            .nodes
            .lock()
            .map(|m| {
                m.values()
                    .map(|rt| RemoteNodeStatus {
                        id: rt.config.id.clone(),
                        name: rt.config.name.clone(),
                        host: rt.config.host.clone(),
                        port: rt.config.port,
                        state: rt.state,
                        last_error: rt.last_error.clone(),
                        latency_ms: rt.latency_ms,
                        host_info: rt.host_info.clone(),
                        fingerprint: rt
                            .config
                            .fingerprint
                            .clone()
                            .or_else(|| rt.host_info.as_ref().and_then(|h| h.fingerprint.clone())),
                        tls_enabled: Some(
                            rt.config.tls_enabled.unwrap_or(false)
                                || rt
                                    .host_info
                                    .as_ref()
                                    .map(|h| h.tls_enabled)
                                    .unwrap_or(false),
                        ),
                        tls_fingerprint: rt.config.tls_fingerprint.clone().or_else(|| {
                            rt.host_info
                                .as_ref()
                                .and_then(|h| h.tls_fingerprint.clone())
                        }),
                        server_count: rt.snapshots.len(),
                        online_server_count: if rt.state == RemoteNodeConnectionState::Online {
                            rt.snapshots
                                .values()
                                .filter(|s| s.state == ServerLifecycleState::Online)
                                .count()
                        } else {
                            0
                        },
                        last_connected_at: rt.last_connected_at.clone(),
                        last_seen_at: rt.last_seen_at.clone(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        list.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
        list
    }

    pub fn get_remote_servers(&self) -> Vec<RemoteServerEntry> {
        let mut out = Vec::new();
        let Ok(nodes) = self.nodes.lock() else {
            return out;
        };
        for rt in nodes.values() {
            let live = rt.state == RemoteNodeConnectionState::Online;
            for (orig_id, profile) in &rt.profiles {
                let remote_id = build_remote_server_id(&rt.config.id, orig_id);
                let Some(snap) = rt.snapshots.get(orig_id) else {
                    continue;
                };
                let mut eff_snap = snap.clone();
                eff_snap.profile_id = remote_id.clone();
                if !live {
                    eff_snap.state = ServerLifecycleState::Offline;
                    eff_snap.managed_by_app = false;
                    eff_snap.pid = None;
                    eff_snap.players.clear();
                    eff_snap.player_count = 0;
                    eff_snap.latency_ms = None;
                    eff_snap.probe_error = None;
                    eff_snap.metrics = None;
                    eff_snap.closing = None;
                }
                let mut eff_prof = profile.clone();
                eff_prof.id = remote_id.clone();
                out.push(RemoteServerEntry {
                    remote_id,
                    node_id: rt.config.id.clone(),
                    node_name: rt.config.name.clone(),
                    node_host: rt.config.host.clone(),
                    node_port: rt.config.port,
                    profile: eff_prof,
                    snapshot: eff_snap,
                });
            }
        }
        out.sort_by(|a, b| {
            a.node_name
                .cmp(&b.node_name)
                .then_with(|| a.profile.id.cmp(&b.profile.id))
        });
        out
    }

    pub fn get_remote_profile(&self, node_id: &str, profile_id: &str) -> Option<ServerProfile> {
        self.nodes
            .lock()
            .ok()
            .and_then(|m| m.get(node_id)?.profiles.get(profile_id).cloned())
    }

    fn emit_nodes_changed(&self) {
        let _ = self
            .events_tx
            .send(RemoteNodeEvent::NodesChanged(self.get_node_statuses()));
    }

    async fn fetch_with_tls_discovery(
        host: &str,
        port: u16,
        method: reqwest::Method,
        url_path: &str,
        pairing_key: &str,
        body: Option<serde_json::Value>,
        tls_enabled: Option<bool>,
        tls_fp: Option<&str>,
        timeout: Duration,
    ) -> anyhow::Result<(reqwest::Response, bool, Option<String>)> {
        let url_host = format_host_for_url(host);
        let try_once = |use_tls: bool| {
            let url_host = url_host.clone();
            let method = method.clone();
            let body = body.clone();
            async move {
                let (client, observed) = build_http_client(use_tls, tls_fp, Some(timeout))?;
                let scheme = if use_tls { "https" } else { "http" };
                let full_url = format!("{scheme}://{url_host}:{port}{url_path}");
                let mut req = client.request(method.clone(), &full_url);
                for (k, v) in build_hmac_headers(pairing_key, method.as_str(), url_path) {
                    req = req.header(k, v);
                }
                if let Some(b) = body {
                    req = req.json(&b);
                }
                let resp = req.send().await?;
                let fp = observed.lock().ok().and_then(|g| g.clone());
                Ok::<_, anyhow::Error>((resp, use_tls, fp))
            }
        };

        match tls_enabled {
            Some(true) => try_once(true).await,
            Some(false) => try_once(false).await,
            None => match try_once(false).await {
                Ok(res) => Ok(res),
                Err(http_err) => match try_once(true).await {
                    Ok(res) => Ok(res),
                    Err(https_err) => {
                        if https_err.to_string().contains("TLS_PIN_MISMATCH") {
                            Err(https_err)
                        } else {
                            Err(http_err)
                        }
                    }
                },
            },
        }
    }

    pub async fn add_node(
        self: &Arc<Self>,
        name: Option<String>,
        raw_host: &str,
        raw_port: Option<u16>,
        pairing_key: &str,
    ) -> anyhow::Result<RemoteNodeStatus> {
        let cleaned = normalize_host_input(raw_host, false)?;
        let mut host = cleaned.clone();
        let mut port = raw_port.unwrap_or(3456);
        if cleaned.matches(':').count() == 1 {
            if let Some((h, p)) = cleaned.split_once(':') {
                if let Some(parsed) = parse_valid_port(p, None) {
                    host = h.trim().to_string();
                    port = parsed;
                }
            }
        }
        let host = strip_host_port(&host);
        if host.is_empty() {
            anyhow::bail!("請輸入機台 IP 或主機名稱");
        }
        let pairing_key = normalize_pairing_key(pairing_key);
        if pairing_key.is_empty() {
            anyhow::bail!("請輸入配對金鑰");
        }

        let (existing_id, existing_added) = self
            .nodes
            .lock()
            .ok()
            .and_then(|m| {
                m.values()
                    .find(|n| n.config.host == host && n.config.port == port)
                    .map(|n| (Some(n.config.id.clone()), Some(n.config.added_at.clone())))
            })
            .unwrap_or((None, None));

        let start = Instant::now();
        let (resp, used_tls, observed_fp) = Self::fetch_with_tls_discovery(
            &host,
            port,
            reqwest::Method::GET,
            "/api/v1/agent/info",
            &pairing_key,
            None,
            None,
            None,
            Duration::from_secs(4),
        )
        .await?;
        let status = resp.status();
        if status.as_u16() == 401 || status.as_u16() == 429 {
            anyhow::bail!("配對金鑰錯誤或被暫時鎖定，請確認對方節點顯示的配對金鑰");
        }
        if !status.is_success() {
            anyhow::bail!("無法連線至節點 ({host}:{port}, HTTP {status})");
        }
        let latency_ms = start.elapsed().as_millis().max(1) as u64;
        let data: serde_json::Value = resp.json().await.unwrap_or_default();
        let host_info: Option<AgentHostInfo> = data
            .get("hostInfo")
            .and_then(|v| serde_json::from_value(v.clone()).ok());

        let node_id = existing_id.unwrap_or_else(|| {
            let mut b = [0u8; 4];
            rand::thread_rng().fill_bytes(&mut b);
            hex::encode(b)
        });
        let disp_name = name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| host_info.as_ref().map(|h| h.hostname.clone()))
            .unwrap_or_else(|| host.clone());
        let tls_enabled = used_tls || host_info.as_ref().map(|h| h.tls_enabled).unwrap_or(false);
        let tls_fp = observed_fp.or_else(|| {
            host_info
                .as_ref()
                .and_then(|h| h.tls_fingerprint.clone())
        });

        let cfg = PairedNodeConfig {
            id: node_id.clone(),
            name: disp_name,
            host,
            port,
            pairing_key,
            fingerprint: host_info.as_ref().and_then(|h| h.fingerprint.clone()),
            tls_enabled: if tls_enabled { Some(true) } else { None },
            tls_fingerprint: tls_fp,
            added_at: existing_added.unwrap_or_else(iso_now),
        };

        if let Ok(mut nodes) = self.nodes.lock() {
            if let Some(old) = nodes.get_mut(&node_id) {
                old.stopped = true;
                if let Some(c) = old.cancel.take() {
                    c.cancel();
                }
            }
            nodes.insert(
                node_id.clone(),
                NodeRuntime {
                    config: cfg,
                    state: RemoteNodeConnectionState::Connecting,
                    last_error: None,
                    latency_ms: Some(latency_ms),
                    host_info,
                    profiles: HashMap::new(),
                    snapshots: HashMap::new(),
                    last_connected_at: None,
                    last_seen_at: Some(iso_now()),
                    cancel: None,
                    reconnect_attempts: 0,
                    stopped: false,
                },
            );
        }
        self.save_to_disk();
        self.emit_nodes_changed();

        if *self.started.read().unwrap_or_else(|e| e.into_inner()) {
            self.spawn_connect_loop(&node_id);
        }
        self.get_node_statuses()
            .into_iter()
            .find(|s| s.id == node_id)
            .ok_or_else(|| anyhow::anyhow!("Node lost"))
    }

    pub fn disconnect_node(&self, node_id: &str) -> bool {
        let ok = if let Ok(mut nodes) = self.nodes.lock() {
            if let Some(rt) = nodes.get_mut(node_id) {
                rt.stopped = true;
                if let Some(c) = rt.cancel.take() {
                    c.cancel();
                }
                rt.state = RemoteNodeConnectionState::Offline;
                rt.last_error = Some("已手動斷開連線".to_string());
                rt.latency_ms = None;
                rt.profiles.clear();
                rt.snapshots.clear();
                true
            } else {
                false
            }
        } else {
            false
        };
        if ok {
            self.emit_nodes_changed();
        }
        ok
    }

    pub fn remove_node(&self, node_id: &str) -> bool {
        let removed = if let Ok(mut nodes) = self.nodes.lock() {
            if let Some(mut rt) = nodes.remove(node_id) {
                rt.stopped = true;
                if let Some(c) = rt.cancel.take() {
                    c.cancel();
                }
                true
            } else {
                false
            }
        } else {
            false
        };
        if removed {
            self.save_to_disk();
            self.emit_nodes_changed();
        }
        removed
    }

    pub fn reconnect_node(self: &Arc<Self>, node_id: &str) {
        if let Ok(mut nodes) = self.nodes.lock() {
            if let Some(rt) = nodes.get_mut(node_id) {
                rt.stopped = false;
                rt.reconnect_attempts = 0;
                if let Some(c) = rt.cancel.take() {
                    c.cancel();
                }
            } else {
                return;
            }
        }
        self.spawn_connect_loop(node_id);
    }

    fn spawn_connect_loop(self: &Arc<Self>, node_id: &str) {
        let cancel = CancellationToken::new();
        let cfg = {
            let Ok(mut nodes) = self.nodes.lock() else {
                return;
            };
            let Some(rt) = nodes.get_mut(node_id) else {
                return;
            };
            if rt.stopped {
                return;
            }
            if let Some(old) = rt.cancel.take() {
                old.cancel();
            }
            rt.cancel = Some(cancel.clone());
            rt.state = RemoteNodeConnectionState::Connecting;
            rt.config.clone()
        };
        self.emit_nodes_changed();

        let mgr = self.clone();
        let nid = node_id.to_string();
        self.spawn_task(async move {
            let start = Instant::now();
            let info_res = tokio::select! {
                _ = cancel.cancelled() => return,
                res = Self::fetch_with_tls_discovery(
                    &cfg.host,
                    cfg.port,
                    reqwest::Method::GET,
                    "/api/v1/agent/info",
                    &cfg.pairing_key,
                    None,
                    cfg.tls_enabled,
                    cfg.tls_fingerprint.as_deref(),
                    Duration::from_secs(10),
                ) => res,
            };

            let (resp, used_tls, observed_fp) = match info_res {
                Ok(v) => v,
                Err(err) => {
                    if cancel.is_cancelled() {
                        return;
                    }
                    let msg = err.to_string();
                    if msg.contains("TLS_PIN_MISMATCH") {
                        mgr.set_auth_failed(&nid, "節點 TLS 憑證指紋不符，已拒絕連線以防中間人攻擊");
                        return;
                    }
                    mgr.schedule_reconnect(&nid, msg, None);
                    return;
                }
            };

            let status = resp.status();
            if status.as_u16() == 429 {
                mgr.schedule_reconnect(
                    &nid,
                    "請求過於頻繁 (HTTP 429)，將於 60 秒後自動重試".to_string(),
                    Some(RATE_LIMIT_BACKOFF_MS),
                );
                return;
            }
            if status.as_u16() == 401 {
                mgr.set_auth_failed(&nid, "配對金鑰驗證失敗，請重新配對");
                return;
            }
            if !status.is_success() {
                mgr.schedule_reconnect(&nid, format!("HTTP {status}"), None);
                return;
            }

            let info_json: serde_json::Value = resp.json().await.unwrap_or_default();
            let host_info: Option<AgentHostInfo> = info_json
                .get("hostInfo")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let remote_fp = host_info.as_ref().and_then(|h| h.fingerprint.clone());

            let mut need_save = false;
            if let Ok(mut nodes) = mgr.nodes.lock() {
                if let Some(rt) = nodes.get_mut(&nid) {
                    if let Some(ref hi) = host_info {
                        rt.host_info = Some(hi.clone());
                    }
                    if let Some(ref expected) = rt.config.fingerprint {
                        if remote_fp.as_deref() != Some(expected.as_str()) {
                            rt.state = RemoteNodeConnectionState::AuthFailed;
                            rt.last_error = Some("主機指紋變更（疑似 IP 異動或區網偽造），請核對後重新配對".to_string());
                            drop(nodes);
                            mgr.emit_nodes_changed();
                            return;
                        }
                    } else if let Some(ref rfp) = remote_fp {
                        rt.config.fingerprint = Some(rfp.clone());
                        need_save = true;
                    }
                    if used_tls && rt.config.tls_enabled != Some(true) {
                        rt.config.tls_enabled = Some(true);
                        need_save = true;
                    }
                    if let Some(ref tfp) = observed_fp {
                        if rt.config.tls_fingerprint.is_none() {
                            rt.config.tls_fingerprint = Some(tfp.clone());
                            need_save = true;
                        }
                    }
                }
            }
            if need_save {
                mgr.save_to_disk();
            }

            let effective_fp = observed_fp.or(cfg.tls_fingerprint.clone());
            let Ok((sse_client, _)) =
                build_http_client(used_tls, effective_fp.as_deref(), None)
            else {
                mgr.schedule_reconnect(&nid, "TLS client error".to_string(), None);
                return;
            };
            let scheme = if used_tls { "https" } else { "http" };
            let url = format!("{scheme}://{}:{}/api/v1/events", format_host_for_url(&cfg.host), cfg.port);
            let mut req = sse_client.get(&url).header("Accept", "text/event-stream");
            for (k, v) in build_hmac_headers(&cfg.pairing_key, "GET", "/api/v1/events") {
                req = req.header(k, v);
            }
            let sse_resp = tokio::select! {
                _ = cancel.cancelled() => return,
                r = req.send() => match r {
                    Ok(resp) => resp,
                    Err(e) => {
                        mgr.schedule_reconnect(&nid, e.to_string(), None);
                        return;
                    }
                }
            };
            if sse_resp.status().as_u16() == 429 {
                mgr.schedule_reconnect(
                    &nid,
                    "請求過於頻繁 (HTTP 429)，將於 60 秒後自動重試".to_string(),
                    Some(RATE_LIMIT_BACKOFF_MS),
                );
                return;
            }
            if sse_resp.status().as_u16() == 401 {
                mgr.set_auth_failed(&nid, "配對金鑰驗證失敗，請重新配對");
                return;
            }
            if !sse_resp.status().is_success() {
                mgr.schedule_reconnect(&nid, format!("HTTP {}", sse_resp.status()), None);
                return;
            }

            let now_iso = iso_now();
            if let Ok(mut nodes) = mgr.nodes.lock() {
                if let Some(rt) = nodes.get_mut(&nid) {
                    rt.latency_ms = Some(start.elapsed().as_millis().max(1) as u64);
                    rt.state = RemoteNodeConnectionState::Online;
                    rt.last_error = None;
                    rt.reconnect_attempts = 0;
                    rt.last_connected_at = Some(now_iso.clone());
                    rt.last_seen_at = Some(now_iso);
                }
            }
            mgr.emit_nodes_changed();

            let mut stream = sse_resp.bytes_stream();
            let mut buffer: Vec<u8> = Vec::new();
            loop {
                let next_chunk = tokio::select! {
                    _ = cancel.cancelled() => return,
                    c = tokio::time::timeout(Duration::from_secs(35), stream.next()) => match c {
                        Ok(Some(Ok(bytes))) => bytes,
                        _ => break,
                    }
                };
                buffer.extend_from_slice(&next_chunk);
                if buffer.len() > 2 * 1024 * 1024 {
                    break;
                }
                while let Some(block) = extract_next_sse_block(&mut buffer) {
                    mgr.handle_sse_block(&nid, &block);
                }
            }
            if !cancel.is_cancelled() {
                mgr.schedule_reconnect(&nid, "連線已中斷".to_string(), None);
            }
        });
    }

    fn set_auth_failed(&self, node_id: &str, msg: &str) {
        if let Ok(mut nodes) = self.nodes.lock() {
            if let Some(rt) = nodes.get_mut(node_id) {
                rt.state = RemoteNodeConnectionState::AuthFailed;
                rt.last_error = Some(msg.to_string());
            }
        }
        self.emit_nodes_changed();
    }

    fn schedule_reconnect(self: &Arc<Self>, node_id: &str, reason: String, override_ms: Option<u64>) {
        let cancel = CancellationToken::new();
        let delay_ms = {
            let Ok(mut nodes) = self.nodes.lock() else {
                return;
            };
            let Some(rt) = nodes.get_mut(node_id) else {
                return;
            };
            if rt.stopped {
                return;
            }
            if let Some(old) = rt.cancel.take() {
                old.cancel();
            }
            rt.cancel = Some(cancel.clone());
            rt.state = RemoteNodeConnectionState::Offline;
            rt.last_error = Some(reason);
            let d = override_ms.unwrap_or_else(|| {
                let idx = rt.reconnect_attempts.min(RECONNECT_BACKOFF_MS.len() - 1);
                rt.reconnect_attempts += 1;
                RECONNECT_BACKOFF_MS[idx]
            });
            d
        };
        self.emit_nodes_changed();

        let mgr = self.clone();
        let nid = node_id.to_string();
        self.spawn_task(async move {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
            }
            if cancel.is_cancelled() {
                return;
            }
            mgr.spawn_connect_loop(&nid);
        });
    }

    fn handle_sse_block(&self, node_id: &str, block: &str) {
        let mut event_name = "message";
        let mut data = String::new();
        for line in block.lines() {
            if line.starts_with(':') {
                continue;
            }
            if let Some(rest) = line.strip_prefix("event:") {
                event_name = rest.trim();
            } else if let Some(rest) = line.strip_prefix("data:") {
                data.push_str(rest.trim());
            }
        }
        if data.is_empty() {
            return;
        }
        let Ok(payload) = serde_json::from_str::<serde_json::Value>(&data) else {
            return;
        };

        let mut events_to_send = Vec::new();
        let mut changed_nodes = false;
        if let Ok(mut nodes) = self.nodes.lock() {
            let Some(rt) = nodes.get_mut(node_id) else {
                return;
            };
            rt.last_seen_at = Some(iso_now());
            match event_name {
                "init" | "profiles" => {
                    if let Some(hi) = payload
                        .get("hostInfo")
                        .and_then(|v| serde_json::from_value::<AgentHostInfo>(v.clone()).ok())
                    {
                        rt.host_info = Some(hi);
                    }
                    rt.profiles.clear();
                    rt.snapshots.clear();
                    if let Some(arr) = payload.get("profiles").and_then(|v| v.as_array()) {
                        for p in arr {
                            if let Ok(prof) = serde_json::from_value::<ServerProfile>(p.clone()) {
                                if !prof.id.starts_with(REMOTE_ID_PREFIX) {
                                    rt.profiles.insert(prof.id.clone(), prof);
                                }
                            }
                        }
                    }
                    if let Some(arr) = payload.get("snapshots").and_then(|v| v.as_array()) {
                        for s in arr {
                            if let Ok(mut snap) = serde_json::from_value::<ServerSnapshot>(s.clone()) {
                                if !snap.profile_id.starts_with(REMOTE_ID_PREFIX) {
                                    rt.snapshots.insert(snap.profile_id.clone(), snap.clone());
                                    snap.profile_id = build_remote_server_id(node_id, &snap.profile_id);
                                    events_to_send.push(RemoteNodeEvent::Snapshot(snap));
                                }
                            }
                        }
                    }
                    changed_nodes = true;
                }
                "heartbeat" => {
                    if let Some(hi) = payload
                        .get("hostInfo")
                        .and_then(|v| serde_json::from_value::<AgentHostInfo>(v.clone()).ok())
                    {
                        rt.host_info = Some(hi);
                        changed_nodes = true;
                    }
                }
                "snapshot" => {
                    if let Ok(mut snap) = serde_json::from_value::<ServerSnapshot>(payload) {
                        if !snap.profile_id.starts_with(REMOTE_ID_PREFIX) {
                            rt.snapshots.insert(snap.profile_id.clone(), snap.clone());
                            snap.profile_id = build_remote_server_id(node_id, &snap.profile_id);
                            events_to_send.push(RemoteNodeEvent::Snapshot(snap));
                            changed_nodes = true;
                        }
                    }
                }
                "console" => {
                    if let Ok(mut evt) = serde_json::from_value::<ConsoleLogEvent>(payload) {
                        if !evt.profile_id.starts_with(REMOTE_ID_PREFIX) {
                            evt.profile_id = build_remote_server_id(node_id, &evt.profile_id);
                            events_to_send.push(RemoteNodeEvent::ConsoleLog(evt));
                        }
                    }
                }
                "backup" => {
                    if let Ok(mut rec) = serde_json::from_value::<BackupRecord>(payload) {
                        if !rec.profile_id.starts_with(REMOTE_ID_PREFIX) {
                            rec.profile_id = build_remote_server_id(node_id, &rec.profile_id);
                            events_to_send.push(RemoteNodeEvent::BackupCompleted(rec));
                        }
                    }
                }
                "alert" => {
                    if let Ok(mut alert) = serde_json::from_value::<ServerAlertEvent>(payload) {
                        if !alert.profile_id.starts_with(REMOTE_ID_PREFIX) {
                            alert.profile_id = build_remote_server_id(node_id, &alert.profile_id);
                            alert.profile_name = format!("[{}] {}", rt.config.name, alert.profile_name);
                            events_to_send.push(RemoteNodeEvent::Alert(alert));
                        }
                    }
                }
                "crash" => {
                    if let Some(pid) = payload.get("profileId").and_then(|v| v.as_str()) {
                        if !pid.starts_with(REMOTE_ID_PREFIX) {
                            events_to_send.push(RemoteNodeEvent::Crash {
                                profile_id: build_remote_server_id(node_id, pid),
                                exit_code: payload.get("exitCode").and_then(|v| v.as_i64()).map(|x| x as i32),
                                signal: payload.get("signal").and_then(|v| v.as_str()).map(str::to_string),
                                crash_log_path: payload.get("crashLogPath").and_then(|v| v.as_str()).map(str::to_string),
                                occurred_at: payload
                                    .get("occurredAt")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string)
                                    .unwrap_or_else(iso_now),
                            });
                        }
                    }
                }
                _ => {}
            }
        }
        for e in events_to_send {
            let _ = self.events_tx.send(e);
        }
        if changed_nodes {
            self.emit_nodes_changed();
        }
    }

    pub async fn request_json(
        &self,
        node_id: &str,
        method: reqwest::Method,
        url_path: &str,
        body: Option<serde_json::Value>,
        timeout_secs: u64,
    ) -> anyhow::Result<serde_json::Value> {
        let cfg = {
            let nodes = self.nodes.lock().map_err(|_| anyhow::anyhow!("lock"))?;
            let rt = nodes
                .get(node_id)
                .ok_or_else(|| anyhow::anyhow!("找不到遠端機台: {node_id}"))?;
            if rt.state == RemoteNodeConnectionState::AuthFailed {
                anyhow::bail!(
                    "{}",
                    rt.last_error
                        .as_deref()
                        .unwrap_or("配對金鑰驗證失敗，請重新配對")
                );
            }
            rt.config.clone()
        };
        let start = Instant::now();
        let (resp, _, _) = Self::fetch_with_tls_discovery(
            &cfg.host,
            cfg.port,
            method,
            url_path,
            &cfg.pairing_key,
            body,
            cfg.tls_enabled,
            cfg.tls_fingerprint.as_deref(),
            Duration::from_secs(timeout_secs),
        )
        .await?;
        let status = resp.status();
        let data: serde_json::Value = resp.json().await.unwrap_or_default();
        if let Ok(mut nodes) = self.nodes.lock() {
            if let Some(rt) = nodes.get_mut(node_id) {
                rt.latency_ms = Some(start.elapsed().as_millis().max(1) as u64);
            }
        }
        if !status.is_success() {
            let err_msg = data
                .get("error")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("遠端機台回應錯誤 (HTTP {status})"));
            anyhow::bail!("{err_msg}");
        }
        Ok(data)
    }

    pub async fn fetch_binary(
        &self,
        node_id: &str,
        url_path: &str,
        body: serde_json::Value,
        fallback_name: &str,
    ) -> anyhow::Result<(String, Vec<u8>)> {
        let cfg = {
            let nodes = self.nodes.lock().map_err(|_| anyhow::anyhow!("lock"))?;
            let rt = nodes
                .get(node_id)
                .ok_or_else(|| anyhow::anyhow!("找不到遠端機台: {node_id}"))?;
            rt.config.clone()
        };
        let (resp, _, _) = Self::fetch_with_tls_discovery(
            &cfg.host,
            cfg.port,
            reqwest::Method::POST,
            url_path,
            &cfg.pairing_key,
            Some(body),
            cfg.tls_enabled,
            cfg.tls_fingerprint.as_deref(),
            Duration::from_secs(60),
        )
        .await?;
        if !resp.status().is_success() {
            anyhow::bail!("遠端機台回應錯誤 (HTTP {})", resp.status());
        }
        let fname = resp
            .headers()
            .get("x-gsm-filename")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| urlencoding::decode(s).ok())
            .map(|c| {
                Path::new(c.as_ref())
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default()
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| fallback_name.to_string());
        let bytes = resp.bytes().await?.to_vec();
        if bytes.len() > 25 * 1024 * 1024 {
            anyhow::bail!("日誌檔案過大（超過 25 MB 傳輸上限）");
        }
        Ok((fname, bytes))
    }

    pub async fn upload_mod(
        &self,
        node_id: &str,
        profile_id: &str,
        local_file_path: &Path,
    ) -> anyhow::Result<serde_json::Value> {
        let meta = tokio::fs::metadata(local_file_path)
            .await
            .map_err(|_| anyhow::anyhow!("找不到本機模組檔案: {}", local_file_path.display()))?;
        if !meta.is_file() {
            anyhow::bail!("指定的路徑不是一般檔案");
        }
        if meta.len() == 0 {
            anyhow::bail!("模組檔案為空 (0 bytes)，無法上傳");
        }
        if meta.len() > MAX_MOD_UPLOAD_BYTES {
            anyhow::bail!("模組檔案超過 256 MB 上限");
        }
        let cfg = {
            let nodes = self.nodes.lock().map_err(|_| anyhow::anyhow!("lock"))?;
            let rt = nodes
                .get(node_id)
                .ok_or_else(|| anyhow::anyhow!("找不到遠端機台: {node_id}"))?;
            rt.config.clone()
        };

        // Pass 1: streaming SHA-256 hash without buffering whole file in RAM
        let path_clone = local_file_path.to_path_buf();
        let sha256 = tokio::task::spawn_blocking(move || -> anyhow::Result<String> {
            use std::io::Read;
            let mut f = std::fs::File::open(&path_clone)?;
            let mut h = Sha256::new();
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = f.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                h.update(&buf[..n]);
            }
            Ok(hex::encode(h.finalize()))
        })
        .await??;

        let file_name = local_file_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "mod.jar".to_string());
        let url_path = format!(
            "/api/v1/servers/{}/mods/upload",
            urlencoding::encode(profile_id)
        );
        let use_tls = cfg.tls_enabled == Some(true);
        let scheme = if use_tls { "https" } else { "http" };
        let url = format!("{scheme}://{}:{}{url_path}", format_host_for_url(&cfg.host), cfg.port);
        let (client, _) = build_http_client(
            use_tls,
            cfg.tls_fingerprint.as_deref(),
            Some(Duration::from_secs(120)),
        )?;
        let file = tokio::fs::File::open(local_file_path).await?;
        let body = reqwest::Body::wrap_stream(futures_util::stream::unfold(
            file,
            |mut f| async move {
                use tokio::io::AsyncReadExt;
                let mut buf = vec![0u8; 64 * 1024];
                match f.read(&mut buf).await {
                    Ok(0) => None,
                    Ok(n) => {
                        buf.truncate(n);
                        Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(buf)), f))
                    }
                    Err(e) => Some((Err(e), f)),
                }
            },
        ));
        let mut req = client
            .post(&url)
            .header("Content-Type", "application/octet-stream")
            .header("Content-Length", meta.len().to_string())
            .header("X-GSM-Filename", urlencoding::encode(&file_name).into_owned())
            .header("X-GSM-SHA256", &sha256)
            .body(body);
        for (k, v) in build_hmac_headers(&cfg.pairing_key, "POST", &url_path) {
            req = req.header(k, v);
        }
        let resp = req.send().await?;
        let status = resp.status();
        let json: serde_json::Value = resp.json().await.unwrap_or_default();
        if !status.is_success() || json.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            let err = json
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("遠端上傳失敗");
            anyhow::bail!("{err} (HTTP {status})");
        }
        Ok(json)
    }

    // ---- Typed convenience proxies ----
    pub async fn start_server(&self, node_id: &str, profile_id: &str) -> anyhow::Result<ServerSnapshot> {
        let res = self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/start", urlencoding::encode(profile_id)), None, 15).await?;
        let mut snap: ServerSnapshot = serde_json::from_value(res["snapshot"].clone())?;
        snap.profile_id = build_remote_server_id(node_id, profile_id);
        Ok(snap)
    }

    pub async fn stop_server(&self, node_id: &str, profile_id: &str, opts: StopOptions) -> anyhow::Result<ServerSnapshot> {
        let wait = opts.countdown_sec.unwrap_or(30) + 180;
        let res = self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/stop", urlencoding::encode(profile_id)), Some(serde_json::to_value(opts)?), wait).await?;
        let mut snap: ServerSnapshot = serde_json::from_value(res["snapshot"].clone())?;
        snap.profile_id = build_remote_server_id(node_id, profile_id);
        Ok(snap)
    }

    pub async fn restart_server(&self, node_id: &str, profile_id: &str, opts: StopOptions) -> anyhow::Result<ServerSnapshot> {
        let wait = opts.countdown_sec.unwrap_or(30) + 240;
        let res = self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/restart", urlencoding::encode(profile_id)), Some(serde_json::to_value(opts)?), wait).await?;
        let mut snap: ServerSnapshot = serde_json::from_value(res["snapshot"].clone())?;
        snap.profile_id = build_remote_server_id(node_id, profile_id);
        Ok(snap)
    }

    pub async fn save_world(&self, node_id: &str, profile_id: &str) -> anyhow::Result<()> {
        self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/save", urlencoding::encode(profile_id)), None, 15).await?;
        Ok(())
    }

    pub async fn send_command(&self, node_id: &str, profile_id: &str, command: &str) -> anyhow::Result<()> {
        self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/command", urlencoding::encode(profile_id)), Some(serde_json::json!({ "command": command })), 15).await?;
        Ok(())
    }

    pub async fn run_quick_command(&self, node_id: &str, profile_id: &str, lines: Vec<String>) -> anyhow::Result<usize> {
        let count = lines.len();
        let res = self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/command", urlencoding::encode(profile_id)), Some(serde_json::json!({ "lines": lines })), 15).await?;
        Ok(res.get("count").and_then(|v| v.as_u64()).map(|n| n as usize).unwrap_or(count))
    }

    pub async fn broadcast(&self, node_id: &str, profile_id: &str, message: &str) -> anyhow::Result<()> {
        self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/broadcast", urlencoding::encode(profile_id)), Some(serde_json::json!({ "message": message })), 15).await?;
        Ok(())
    }

    pub async fn get_console_history(&self, node_id: &str, profile_id: &str) -> anyhow::Result<Vec<ConsoleLogEvent>> {
        let res = self.request_json(node_id, reqwest::Method::GET, &format!("/api/v1/servers/{}/console", urlencoding::encode(profile_id)), None, 15).await?;
        let remote_id = build_remote_server_id(node_id, profile_id);
        let mut entries: Vec<ConsoleLogEvent> = serde_json::from_value(res.get("entries").cloned().unwrap_or(serde_json::json!([])))?;
        for e in &mut entries {
            e.profile_id = remote_id.clone();
        }
        Ok(entries)
    }

    pub async fn get_telemetry(&self, node_id: &str, profile_id: &str, range_hours: u32) -> anyhow::Result<(Vec<MetricsPoint>, Vec<PlayerPlaytimeStats>)> {
        let res = self.request_json(node_id, reqwest::Method::GET, &format!("/api/v1/servers/{}/telemetry?rangeHours={range_hours}", urlencoding::encode(profile_id)), None, 15).await?;
        let metrics = serde_json::from_value(res.get("metrics").cloned().unwrap_or(serde_json::json!([]))).unwrap_or_default();
        let stats = serde_json::from_value(res.get("playerStats").cloned().unwrap_or(serde_json::json!([]))).unwrap_or_default();
        Ok((metrics, stats))
    }

    pub async fn list_agent_app_logs(&self, node_id: &str) -> anyhow::Result<(usize, Vec<AppRuntimeLogFile>)> {
        let res = self.request_json(node_id, reqwest::Method::GET, "/api/v1/agent/app-logs", None, 15).await?;
        let max_keep = res.get("maxKeep").and_then(|v| v.as_u64()).unwrap_or(5) as usize;
        let files = serde_json::from_value(res.get("files").cloned().unwrap_or(serde_json::json!([]))).unwrap_or_default();
        Ok((max_keep, files))
    }

    pub async fn clear_agent_app_logs(&self, node_id: &str) -> anyhow::Result<ClearAppLogsResult> {
        let res = self.request_json(node_id, reqwest::Method::DELETE, "/api/v1/agent/app-logs", None, 15).await?;
        Ok(ClearAppLogsResult {
            deleted_count: res.get("deletedCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
            truncated_current: res.get("truncatedCurrent").and_then(|v| v.as_bool()).unwrap_or(false),
            failed_count: res.get("failedCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
        })
    }

    pub async fn shutdown_all_on_node(&self, node_id: &str, countdown_sec: u64) -> anyhow::Result<()> {
        self.request_json(node_id, reqwest::Method::POST, "/api/v1/agent/shutdown-all", Some(serde_json::json!({ "countdownSec": countdown_sec })), countdown_sec + 180).await?;
        Ok(())
    }

    pub async fn shutdown_all_nodes(&self, countdown_sec: u64) {
        let online_ids: Vec<String> = self
            .nodes
            .lock()
            .map(|m| {
                m.values()
                    .filter(|rt| rt.state == RemoteNodeConnectionState::Online)
                    .map(|rt| rt.config.id.clone())
                    .collect()
            })
            .unwrap_or_default();
        for id in online_ids {
            let _ = self.shutdown_all_on_node(&id, countdown_sec).await;
        }
    }

    pub async fn list_backups(&self, node_id: &str, profile_id: &str) -> anyhow::Result<Vec<BackupRecord>> {
        let res = self.request_json(node_id, reqwest::Method::GET, &format!("/api/v1/servers/{}/backups", urlencoding::encode(profile_id)), None, 20).await?;
        let remote_id = build_remote_server_id(node_id, profile_id);
        let mut list: Vec<BackupRecord> = serde_json::from_value(res.get("backups").cloned().unwrap_or(serde_json::json!([]))).unwrap_or_default();
        for b in &mut list {
            b.profile_id = remote_id.clone();
        }
        Ok(list)
    }

    pub async fn create_backup(&self, node_id: &str, profile_id: &str) -> anyhow::Result<BackupRecord> {
        let res = self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/backups", urlencoding::encode(profile_id)), None, 300).await?;
        let mut rec: BackupRecord = serde_json::from_value(res["record"].clone())?;
        rec.profile_id = build_remote_server_id(node_id, profile_id);
        Ok(rec)
    }

    pub async fn delete_backup(&self, node_id: &str, profile_id: &str, file_name: &str) -> anyhow::Result<bool> {
        let res = self.request_json(node_id, reqwest::Method::DELETE, &format!("/api/v1/servers/{}/backups/{}", urlencoding::encode(profile_id), urlencoding::encode(file_name)), None, 20).await?;
        Ok(res.get("ok").and_then(|v| v.as_bool()).unwrap_or(false))
    }

    pub async fn get_player_lists(&self, node_id: &str, profile_id: &str) -> anyhow::Result<serde_json::Value> {
        self.request_json(node_id, reqwest::Method::GET, &format!("/api/v1/servers/{}/players", urlencoding::encode(profile_id)), None, 15).await
    }

    pub async fn run_player_action(&self, node_id: &str, profile_id: &str, action: &str, player_name: &str, reason: Option<&str>) -> anyhow::Result<serde_json::Value> {
        let mut body = serde_json::json!({ "action": action, "playerName": player_name });
        if let Some(r) = reason {
            if !r.is_empty() {
                body["reason"] = serde_json::json!(r);
            }
        }
        self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/players/action", urlencoding::encode(profile_id)), Some(body), 20).await
    }

    pub async fn upsert_profile(&self, node_id: &str, profile: &ServerProfile) -> anyhow::Result<ServerProfile> {
        let res = self.request_json(node_id, reqwest::Method::POST, "/api/v1/profiles", Some(serde_json::to_value(profile)?), 20).await?;
        let mut saved: ServerProfile = serde_json::from_value(res["profile"].clone())?;
        let orig_id = saved.id.clone();
        saved.id = build_remote_server_id(node_id, &orig_id);
        if let Ok(mut nodes) = self.nodes.lock() {
            if let Some(rt) = nodes.get_mut(node_id) {
                let mut stored = saved.clone();
                stored.id = orig_id.clone();
                rt.profiles.insert(orig_id, stored);
            }
        }
        self.emit_nodes_changed();
        Ok(saved)
    }

    pub async fn delete_profile(&self, node_id: &str, profile_id: &str, delete_files: bool) -> anyhow::Result<bool> {
        let qs = if delete_files { "?deleteFiles=1" } else { "" };
        let res = self.request_json(node_id, reqwest::Method::DELETE, &format!("/api/v1/servers/{}{qs}", urlencoding::encode(profile_id)), None, 30).await?;
        let ok = res.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        if ok {
            if let Ok(mut nodes) = self.nodes.lock() {
                if let Some(rt) = nodes.get_mut(node_id) {
                    rt.profiles.remove(profile_id);
                    rt.snapshots.remove(profile_id);
                }
            }
            self.emit_nodes_changed();
        }
        Ok(ok)
    }

    pub async fn read_server_properties(&self, node_id: &str, profile_id: &str) -> anyhow::Result<serde_json::Value> {
        self.request_json(node_id, reqwest::Method::GET, &format!("/api/v1/servers/{}/properties", urlencoding::encode(profile_id)), None, 15).await
    }

    pub async fn write_server_properties(&self, node_id: &str, profile_id: &str, updates: serde_json::Value) -> anyhow::Result<serde_json::Value> {
        self.request_json(node_id, reqwest::Method::PUT, &format!("/api/v1/servers/{}/properties", urlencoding::encode(profile_id)), Some(serde_json::json!({ "updates": updates })), 20).await
    }

    pub async fn list_mods(&self, node_id: &str, profile_id: &str) -> anyhow::Result<serde_json::Value> {
        self.request_json(node_id, reqwest::Method::GET, &format!("/api/v1/servers/{}/mods", urlencoding::encode(profile_id)), None, 15).await
    }

    pub async fn toggle_mod(&self, node_id: &str, profile_id: &str, file_name: &str, enable: bool) -> anyhow::Result<serde_json::Value> {
        self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/mods/toggle", urlencoding::encode(profile_id)), Some(serde_json::json!({ "fileName": file_name, "enable": enable })), 20).await
    }

    pub async fn delete_mod(&self, node_id: &str, profile_id: &str, file_name: &str) -> anyhow::Result<serde_json::Value> {
        self.request_json(node_id, reqwest::Method::DELETE, &format!("/api/v1/servers/{}/mods/{}", urlencoding::encode(profile_id), urlencoding::encode(file_name)), None, 20).await
    }

    pub async fn list_log_files(&self, node_id: &str, profile_id: &str) -> anyhow::Result<serde_json::Value> {
        let res = self.request_json(node_id, reqwest::Method::GET, &format!("/api/v1/servers/{}/logs", urlencoding::encode(profile_id)), None, 20).await?;
        Ok(res.get("files").cloned().unwrap_or_else(|| serde_json::json!([])))
    }

    pub async fn read_log_file(&self, node_id: &str, profile_id: &str, file_path: &str, opts: serde_json::Value) -> anyhow::Result<serde_json::Value> {
        let mut body = opts;
        if !body.is_object() {
            body = serde_json::json!({});
        }
        body["filePath"] = serde_json::json!(file_path);
        self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/logs/read", urlencoding::encode(profile_id)), Some(body), 30).await
    }

    pub async fn download_log_file(&self, node_id: &str, profile_id: &str, file_path: &str) -> anyhow::Result<(String, Vec<u8>)> {
        self.fetch_binary(node_id, &format!("/api/v1/servers/{}/logs/download", urlencoding::encode(profile_id)), serde_json::json!({ "filePath": file_path }), "server.log").await
    }

    pub async fn delete_server_log_file(&self, node_id: &str, profile_id: &str, file_path: &str) -> anyhow::Result<serde_json::Value> {
        self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/logs/delete", urlencoding::encode(profile_id)), Some(serde_json::json!({ "filePath": file_path })), 20).await
    }

    pub async fn download_agent_app_log(&self, node_id: &str, file_path: &str) -> anyhow::Result<(String, Vec<u8>)> {
        self.fetch_binary(node_id, "/api/v1/agent/app-logs/download", serde_json::json!({ "filePath": file_path }), "agent.log").await
    }

    pub async fn detect_steamcmd(&self, node_id: &str, custom_path: Option<&str>) -> anyhow::Result<serde_json::Value> {
        let qs = match custom_path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(cp) => format!("?customPath={}", urlencoding::encode(cp)),
            None => String::new(),
        };
        self.request_json(node_id, reqwest::Method::GET, &format!("/api/v1/agent/steamcmd{qs}"), None, 15).await
    }

    pub async fn run_steam_update(&self, node_id: &str, profile_id: &str) -> anyhow::Result<serde_json::Value> {
        self.request_json(node_id, reqwest::Method::POST, &format!("/api/v1/servers/{}/steam-update", urlencoding::encode(profile_id)), None, 600).await
    }

    fn load_from_disk(&self) {
        let Ok(raw) = std::fs::read_to_string(&self.storage_path) else {
            return;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return;
        };
        let Some(arr) = val.get("nodes").and_then(|v| v.as_array()) else {
            return;
        };
        let cipher = get_global_secret_cipher();
        let Ok(mut nodes) = self.nodes.lock() else {
            return;
        };
        for item in arr {
            let Ok(mut cfg) = serde_json::from_value::<PairedNodeConfig>(item.clone()) else {
                continue;
            };
            if cfg.id.is_empty() || cfg.host.is_empty() || cfg.pairing_key.is_empty() {
                continue;
            }
            if is_legacy_encrypted_secret_value(&cfg.pairing_key) {
                continue;
            }
            if is_encrypted_secret_value(&cfg.pairing_key) {
                if let Some(ref c) = cipher {
                    if let Ok(plain) = c.decrypt(&cfg.pairing_key) {
                        cfg.pairing_key = plain;
                    } else {
                        continue;
                    }
                } else {
                    continue;
                }
            }
            let id = cfg.id.clone();
            nodes.insert(
                id,
                NodeRuntime {
                    config: cfg,
                    state: RemoteNodeConnectionState::Offline,
                    last_error: None,
                    latency_ms: None,
                    host_info: None,
                    profiles: HashMap::new(),
                    snapshots: HashMap::new(),
                    last_connected_at: None,
                    last_seen_at: None,
                    cancel: None,
                    reconnect_attempts: 0,
                    stopped: false,
                },
            );
        }
    }

    fn save_to_disk(&self) {
        let cipher = get_global_secret_cipher();
        let nodes_vec: Vec<PairedNodeConfig> = self
            .nodes
            .lock()
            .map(|m| {
                m.values()
                    .map(|rt| {
                        let mut c = rt.config.clone();
                        if !c.pairing_key.is_empty() && !is_encrypted_secret_value(&c.pairing_key) {
                            if let Some(ref sc) = cipher {
                                if let Ok(enc) = sc.encrypt(&c.pairing_key) {
                                    c.pairing_key = enc;
                                }
                            }
                        }
                        c
                    })
                    .collect()
            })
            .unwrap_or_default();
        if let Some(parent) = self.storage_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let doc = serde_json::json!({ "version": 1, "nodes": nodes_vec });
        if let Ok(s) = serde_json::to_string_pretty(&doc) {
            let _ = std::fs::write(&self.storage_path, s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::extract_next_sse_block;

    #[test]
    fn sse_block_extractor_preserves_split_multibyte_utf8() {
        let raw = "event: console\ndata: {\"line\":\"哈基米伺服器啟動完成\"}\n\n".as_bytes();
        // Split right in the middle of a 3-byte UTF-8 Chinese character
        let split_at = raw.iter().position(|&b| b == 0xE5).unwrap() + 1;
        let mut buf = Vec::new();
        buf.extend_from_slice(&raw[..split_at]);
        assert!(extract_next_sse_block(&mut buf).is_none());
        buf.extend_from_slice(&raw[split_at..]);
        let block = extract_next_sse_block(&mut buf).expect("complete SSE block");
        assert!(block.contains("哈基米伺服器啟動完成"));
        assert!(!block.contains('\u{FFFD}'));
        assert!(buf.is_empty());

        // Also verify CRLF delimiter handling
        let mut crlf = b"event: ping\r\ndata: ok\r\n\r\n".to_vec();
        let block2 = extract_next_sse_block(&mut crlf).expect("CRLF SSE block");
        assert_eq!(block2, "event: ping\r\ndata: ok");
        assert!(crlf.is_empty());
    }

    #[test]
    fn normalize_pairing_key_accepts_dashless_spaced_and_custom_keys() {
        use super::{compact_pairing_key, normalize_pairing_key};
        assert_eq!(
            normalize_pairing_key("abcd1234efgh5678"),
            "ABCD-1234-EFGH-5678"
        );
        assert_eq!(
            normalize_pairing_key("  abcd 1234\u{2013}efgh\u{ff0d}5678  "),
            "ABCD-1234-EFGH-5678"
        );
        assert_eq!(
            normalize_pairing_key("abcd-1234-efgh-5678"),
            "ABCD-1234-EFGH-5678"
        );
        assert_eq!(normalize_pairing_key("  my-custom-key "), "MY-CUSTOM-KEY");
        assert_eq!(compact_pairing_key("  my-custom-key "), "MYCUSTOMKEY");
    }
}
