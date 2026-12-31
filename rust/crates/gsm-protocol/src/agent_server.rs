use crate::remote_node_manager::{
    compact_pairing_key, normalize_pairing_key, sign_agent_request, RemoteNodeManager,
};
use crate::self_signed_tls::{
    compute_pem_fingerprint256, ensure_rustls_ring_provider, ensure_self_signed_tls_cert,
};
use crate::types::{
    parse_remote_server_id, AgentHostInfo, AgentRuntimeInfo, NodeRole, REMOTE_ID_PREFIX,
};
use axum::body::Body;
use axum::extract::{ConnectInfo, Path as AxumPath, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use axum_server::tls_rustls::RustlsConfig;
use futures_util::StreamExt;
use gsm_adapters::{get_local_hostname, read_minecraft_player_lists};
use gsm_core::{
    assert_safe_mod_file_name, clear_app_runtime_logs, delete_log_file, delete_mod,
    detect_steamcmd, is_valid_profile_id, list_app_runtime_logs, list_log_files, list_mods,
    parse_valid_port, read_log_file, read_raw_log_file_bytes, read_server_properties,
    resolve_allowed_mod_extensions, resolve_mods_dir, toggle_mod, write_server_properties,
    GsmEvent, ServerManager, ServerProfile, StopOptions, DEFAULT_APP_LOG_KEEP,
    MAX_MOD_UPLOAD_BYTES,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use sysinfo::{Disks, System};
use tokio::io::AsyncWriteExt;
use tokio::sync::broadcast;

const MAX_AUTH_FAILURES: u32 = 5;
const AUTH_LOCK_DURATION: Duration = Duration::from_secs(60);
const MAX_SSE_CLIENTS: usize = 16;
const HMAC_MAX_SKEW_MS: i64 = 120_000;
const NONCE_TTL: Duration = Duration::from_secs(260);
const PING_RATE_WINDOW: Duration = Duration::from_secs(10);
const PING_RATE_MAX: u32 = 30;
const UPLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

const MOBILE_HTML: &str = include_str!("web/index.html");
const MOBILE_CSS: &str = include_str!("web/mobile.css");
const MOBILE_JS: &str = include_str!("web/mobile.js");
const MOBILE_MANIFEST: &str = include_str!("web/manifest.json");
const MOBILE_ICON_SVG: &str = include_str!("web/icon.svg");
const MOBILE_ICON_PNG: &[u8] = include_bytes!("web/icon-192.png");

#[derive(Clone)]
pub struct AgentServerOptions {
    pub host: String,
    pub port: u16,
    pub pairing_key: String,
    pub role: NodeRole,
    pub app_version: String,
    pub root_dir: PathBuf,
    pub crash_logs_dir: Option<PathBuf>,
    pub app_logs_dir: Option<PathBuf>,
    pub active_app_log_path: Option<PathBuf>,
    pub fingerprint: Option<String>,
    pub security_lock: bool,
    pub allow_legacy_bearer: bool,
    pub tls_enabled: bool,
    pub tls_cert_pem: Option<String>,
    pub tls_key_pem: Option<String>,
    pub remote_node_manager: Option<Arc<RemoteNodeManager>>,
    pub on_clients_change: Option<Arc<dyn Fn(usize) + Send + Sync>>,
    pub on_profiles_changed: Option<Arc<dyn Fn() + Send + Sync>>,
}

struct AuthFailRecord {
    count: u32,
    locked_until: Option<Instant>,
}

struct PingRateRecord {
    count: u32,
    reset_at: Instant,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SseScope {
    All,
    NonHubOnly,
    HubOnly,
}

#[derive(Clone)]
struct SseBroadcast {
    event: String,
    data: String,
    scope: SseScope,
}

struct SharedState {
    manager: Arc<ServerManager>,
    role: NodeRole,
    app_version: String,
    root_dir: PathBuf,
    crash_logs_dir: Option<PathBuf>,
    app_logs_dir: PathBuf,
    active_app_log_path: Option<PathBuf>,
    fingerprint: Option<String>,
    security_lock: AtomicBool,
    allow_legacy_bearer: bool,
    tls_enabled: bool,
    tls_fingerprint: RwLock<Option<String>>,
    pairing_key: RwLock<String>,
    remote_node_manager: Option<Arc<RemoteNodeManager>>,
    sse_clients: AtomicUsize,
    sse_epoch: AtomicUsize,
    sse_tx: broadcast::Sender<SseBroadcast>,
    auth_failures: Mutex<HashMap<String, AuthFailRecord>>,
    seen_nonces: Mutex<HashMap<String, Instant>>,
    ping_rates: Mutex<HashMap<String, PingRateRecord>>,
    on_clients_change: Option<Arc<dyn Fn(usize) + Send + Sync>>,
    on_profiles_changed: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl SharedState {
    fn collect_host_info(&self) -> AgentHostInfo {
        let mut sys = System::new();
        sys.refresh_memory();
        let total_mem_mb = sys.total_memory() / (1024 * 1024);
        let used_mem_mb = sys.used_memory() / (1024 * 1024);
        let mem_pct = if total_mem_mb > 0 {
            ((used_mem_mb as f64 / total_mem_mb as f64) * 1000.0).round() / 10.0
        } else {
            0.0
        };
        let disks = Disks::new_with_refreshed_list();
        let root_norm = gsm_core::normalize_path_for_compare(&self.root_dir);
        let root_path = std::path::Path::new(&root_norm);
        let mut disk_free_gb = None;
        let mut disk_total_gb = None;
        let mut best_len = 0;
        for d in &disks {
            let m_norm = gsm_core::normalize_path_for_compare(d.mount_point());
            if gsm_core::is_same_or_parent(d.mount_point(), root_path) && m_norm.len() >= best_len {
                best_len = m_norm.len();
                disk_free_gb = Some(((d.available_space() as f64 / 1073741824.0) * 10.0).round() / 10.0);
                disk_total_gb = Some(((d.total_space() as f64 / 1073741824.0) * 10.0).round() / 10.0);
            }
        }
        AgentHostInfo {
            hostname: get_local_hostname(),
            platform: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            role: self.role,
            app_version: self.app_version.clone(),
            uptime_sec: System::uptime(),
            cpu_count: std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1),
            memory_total_mb: total_mem_mb,
            memory_used_mb: used_mem_mb,
            memory_percent: mem_pct,
            disk_free_gb,
            disk_total_gb,
            fingerprint: self.fingerprint.clone(),
            security_lock: self.security_lock.load(Ordering::SeqCst),
            tls_enabled: self.tls_enabled,
            tls_fingerprint: self.tls_fingerprint.read().ok().and_then(|g| g.clone()),
        }
    }

    fn get_aggregated_state(&self, hub_scope: bool) -> serde_json::Value {
        let mut profiles: Vec<serde_json::Value> = self
            .manager
            .get_profiles()
            .into_iter()
            .filter_map(|p| {
                let mut v = serde_json::to_value(p).ok()?;
                if let Some(m) = v.as_object_mut() {
                    m.insert("isRemote".to_string(), serde_json::json!(false));
                }
                Some(v)
            })
            .collect();
        let mut snapshots = self.manager.get_snapshots(false);

        if hub_scope {
            if let Some(ref rnm) = self.remote_node_manager {
                for entry in rnm.get_remote_servers() {
                    if let Some((_, pid)) = parse_remote_server_id(&entry.remote_id) {
                        if pid.starts_with(REMOTE_ID_PREFIX) {
                            continue;
                        }
                        if let Ok(mut v) = serde_json::to_value(&entry.profile) {
                            if let Some(m) = v.as_object_mut() {
                                m.insert("id".to_string(), serde_json::json!(entry.remote_id));
                                m.insert("isRemote".to_string(), serde_json::json!(true));
                                m.insert("nodeId".to_string(), serde_json::json!(entry.node_id));
                                m.insert("nodeName".to_string(), serde_json::json!(entry.node_name));
                                m.insert("nodeHost".to_string(), serde_json::json!(entry.node_host));
                            }
                            profiles.push(v);
                        }
                        let mut rs = entry.snapshot;
                        rs.profile_id = entry.remote_id;
                        snapshots.push(rs);
                    }
                }
                return serde_json::json!({
                    "profiles": profiles,
                    "snapshots": snapshots,
                    "remoteNodes": rnm.get_node_statuses(),
                });
            }
        }
        serde_json::json!({
            "profiles": profiles,
            "snapshots": snapshots,
        })
    }

    fn emit_sse(&self, event: &str, data: &serde_json::Value, scope: SseScope) {
        if let Ok(s) = serde_json::to_string(data) {
            let _ = self.sse_tx.send(SseBroadcast {
                event: event.to_string(),
                data: s,
                scope,
            });
        }
    }

    fn emit_profiles_sse(&self) {
        if self.remote_node_manager.is_some() {
            self.emit_sse(
                "profiles",
                &self.get_aggregated_state(false),
                SseScope::NonHubOnly,
            );
            self.emit_sse(
                "profiles",
                &self.get_aggregated_state(true),
                SseScope::HubOnly,
            );
        } else {
            self.emit_sse("profiles", &self.get_aggregated_state(false), SseScope::All);
        }
    }

    fn check_origin(headers: &HeaderMap) -> bool {
        let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
            // No Origin header (native clients, curl, server-to-server) -> allowed
            return true;
        };
        let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
            return false;
        };
        let origin_host = origin
            .trim()
            .strip_prefix("https://")
            .or_else(|| origin.trim().strip_prefix("http://"))
            .unwrap_or("")
            .split('/')
            .next()
            .unwrap_or("");
        origin_host.eq_ignore_ascii_case(host.trim())
    }

    fn check_ping_rate(&self, ip: &str) -> bool {
        let Ok(mut map) = self.ping_rates.lock() else {
            return true;
        };
        let now = Instant::now();
        if map.len() > 256 {
            map.retain(|_, v| v.reset_at > now);
        }
        let rec = map.entry(ip.to_string()).or_insert(PingRateRecord {
            count: 0,
            reset_at: now + PING_RATE_WINDOW,
        });
        if rec.reset_at <= now {
            rec.count = 1;
            rec.reset_at = now + PING_RATE_WINDOW;
            return true;
        }
        if rec.count >= PING_RATE_MAX {
            return false;
        }
        rec.count += 1;
        true
    }

    fn record_auth_failure(&self, ip: &str) {
        let Ok(mut map) = self.auth_failures.lock() else {
            return;
        };
        let now = Instant::now();
        let entry = map.entry(ip.to_string()).or_insert(AuthFailRecord {
            count: 0,
            locked_until: None,
        });
        if entry.locked_until.map(|t| t <= now).unwrap_or(false) {
            entry.count = 0;
            entry.locked_until = None;
        }
        entry.count += 1;
        if entry.count >= MAX_AUTH_FAILURES {
            entry.locked_until = Some(now + AUTH_LOCK_DURATION);
        }
    }

    fn check_auth(
        &self,
        headers: &HeaderMap,
        method: &str,
        path_with_query: &str,
        ip: &str,
    ) -> Result<(), Response> {
        let pairing_key = self
            .pairing_key
            .read()
            .ok()
            .map(|g| g.clone())
            .unwrap_or_default();
        if pairing_key.is_empty() {
            return Err(json_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "節點尚未設定配對金鑰，已拒絕未授權連線",
            ));
        }

        let now = Instant::now();
        if let Ok(map) = self.auth_failures.lock() {
            if let Some(rec) = map.get(ip) {
                if rec.locked_until.map(|t| t > now).unwrap_or(false) {
                    return Err(json_err(
                        StatusCode::TOO_MANY_REQUESTS,
                        "配對金鑰錯誤次數過多，請稍後再試",
                    ));
                }
            }
        }

        let get_hdr = |k: &str| {
            headers
                .get(k)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .unwrap_or("")
        };
        let h_ts = get_hdr("x-gsm-auth-ts");
        let h_nonce = get_hdr("x-gsm-auth-nonce");
        let h_sig = get_hdr("x-gsm-auth-sig").to_ascii_lowercase();

        if !h_ts.is_empty() || !h_nonce.is_empty() || !h_sig.is_empty() {
            let ts_ms = h_ts.parse::<i64>().unwrap_or(0);
            let now_ms = chrono::Utc::now().timestamp_millis();
            if h_ts.is_empty()
                || h_nonce.is_empty()
                || h_nonce.len() > 128
                || h_sig.is_empty()
                || (now_ms - ts_ms).abs() > HMAC_MAX_SKEW_MS
            {
                self.record_auth_failure(ip);
                return Err(json_err(
                    StatusCode::UNAUTHORIZED,
                    "配對簽章格式無效或時間戳已過期",
                ));
            }
            let nonce_key = format!("{ip}:{h_nonce}");
            if let Ok(mut nonces) = self.seen_nonces.lock() {
                if nonces.len() > 256 {
                    nonces.retain(|_, exp| *exp > now);
                }
                if nonces.get(&nonce_key).map(|e| *e > now).unwrap_or(false) {
                    self.record_auth_failure(ip);
                    return Err(json_err(
                        StatusCode::UNAUTHORIZED,
                        "偵測到重放請求 (nonce 已使用)",
                    ));
                }
                let expected = sign_agent_request(&pairing_key, method, path_with_query, h_ts, h_nonce);
                let mut matched = h_sig.as_bytes().len() == expected.as_bytes().len()
                    && h_sig.as_bytes().ct_eq(expected.as_bytes()).unwrap_u8() == 1;
                if !matched {
                    let compact_pk = compact_pairing_key(&pairing_key);
                    if !compact_pk.is_empty() && compact_pk != pairing_key {
                        let expected_compact =
                            sign_agent_request(&compact_pk, method, path_with_query, h_ts, h_nonce);
                        matched = h_sig.as_bytes().len() == expected_compact.as_bytes().len()
                            && h_sig.as_bytes().ct_eq(expected_compact.as_bytes()).unwrap_u8()
                                == 1;
                    }
                }
                if !matched {
                    drop(nonces);
                    self.record_auth_failure(ip);
                    return Err(json_err(StatusCode::UNAUTHORIZED, "配對金鑰簽章驗證失敗"));
                }
                if nonces.len() >= 1024 {
                    if let Some(first_k) = nonces.keys().next().cloned() {
                        nonces.remove(&first_k);
                    }
                }
                nonces.insert(nonce_key, now + NONCE_TTL);
            }
            if let Ok(mut fails) = self.auth_failures.lock() {
                fails.remove(ip);
            }
            return Ok(());
        }

        if self.allow_legacy_bearer {
            let auth = get_hdr("authorization");
            if let Some(token) = auth
                .strip_prefix("Bearer ")
                .or_else(|| auth.strip_prefix("bearer "))
            {
                let norm_tok = normalize_pairing_key(token);
                let compact_tok = compact_pairing_key(token);
                let compact_pk = compact_pairing_key(&pairing_key);
                let norm_ok = norm_tok.len() == pairing_key.len()
                    && norm_tok.as_bytes().ct_eq(pairing_key.as_bytes()).unwrap_u8() == 1;
                let compact_ok = !compact_pk.is_empty()
                    && compact_tok.len() == compact_pk.len()
                    && compact_tok.as_bytes().ct_eq(compact_pk.as_bytes()).unwrap_u8() == 1;
                if norm_ok || compact_ok {
                    if let Ok(mut fails) = self.auth_failures.lock() {
                        fails.remove(ip);
                    }
                    return Ok(());
                }
            }
        }

        self.record_auth_failure(ip);
        Err(json_err(StatusCode::UNAUTHORIZED, "配對金鑰驗證失敗"))
    }
}

fn json_ok(val: serde_json::Value) -> Response {
    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, "no-store")],
        Json(val),
    )
        .into_response()
}

fn json_err(status: StatusCode, msg: &str) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({ "ok": false, "error": msg })),
    )
        .into_response()
}

fn peer_ip(conn: Option<ConnectInfo<SocketAddr>>) -> String {
    conn.map(|ConnectInfo(addr)| addr.ip().to_string())
        .unwrap_or_else(|| "127.0.0.1".to_string())
}

fn req_path_with_query(req: &Request) -> String {
    match req.uri().query() {
        Some(q) if !q.is_empty() => format!("{}?{q}", req.uri().path()),
        _ => req.uri().path().to_string(),
    }
}

pub struct AgentServer {
    state: Arc<SharedState>,
    host: String,
    configured_port: u16,
    bound_port: RwLock<u16>,
    handle: Mutex<Option<axum_server::Handle>>,
    server_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl AgentServer {
    pub fn new(manager: Arc<ServerManager>, opts: AgentServerOptions) -> Arc<Self> {
        let app_logs_dir = opts
            .app_logs_dir
            .unwrap_or_else(|| opts.root_dir.join("logs").join("app"));
        let (sse_tx, _) = broadcast::channel(512);
        let state = Arc::new(SharedState {
            manager,
            role: opts.role,
            app_version: opts.app_version,
            root_dir: opts.root_dir,
            crash_logs_dir: opts.crash_logs_dir,
            app_logs_dir,
            active_app_log_path: opts.active_app_log_path,
            fingerprint: opts.fingerprint,
            security_lock: AtomicBool::new(opts.security_lock),
            allow_legacy_bearer: opts.allow_legacy_bearer,
            tls_enabled: opts.tls_enabled,
            tls_fingerprint: RwLock::new(None),
            pairing_key: RwLock::new(normalize_pairing_key(&opts.pairing_key)),
            remote_node_manager: opts.remote_node_manager,
            sse_clients: AtomicUsize::new(0),
            sse_epoch: AtomicUsize::new(0),
            sse_tx,
            auth_failures: Mutex::new(HashMap::new()),
            seen_nonces: Mutex::new(HashMap::new()),
            ping_rates: Mutex::new(HashMap::new()),
            on_clients_change: opts.on_clients_change,
            on_profiles_changed: opts.on_profiles_changed,
        });
        Arc::new(Self {
            state,
            host: opts.host,
            configured_port: opts.port,
            bound_port: RwLock::new(opts.port),
            handle: Mutex::new(None),
            server_task: Mutex::new(None),
            tasks: Mutex::new(Vec::new()),
        })
    }

    pub fn set_security_lock(&self, locked: bool) {
        self.state.security_lock.store(locked, Ordering::SeqCst);
    }

    pub fn set_pairing_key(&self, next_key: &str) {
        if let Ok(mut g) = self.state.pairing_key.write() {
            *g = normalize_pairing_key(next_key);
        }
        let had_clients = self.state.sse_clients.swap(0, Ordering::SeqCst) > 0;
        self.state.sse_epoch.fetch_add(1, Ordering::SeqCst);
        if had_clients {
            if let Some(ref cb) = self.state.on_clients_change {
                cb(0);
            }
        }
    }

    pub fn get_status(&self) -> AgentRuntimeInfo {
        let running = self.handle.lock().map(|g| g.is_some()).unwrap_or(false);
        let port = self
            .bound_port
            .read()
            .map(|g| *g)
            .unwrap_or(self.configured_port);
        let pairing_required = self
            .state
            .pairing_key
            .read()
            .map(|g| !g.is_empty())
            .unwrap_or(true);
        AgentRuntimeInfo {
            running,
            host: self.host.clone(),
            port,
            pairing_required,
            connected_clients: self.state.sse_clients.load(Ordering::SeqCst),
            fingerprint: self.state.fingerprint.clone(),
            security_lock: self.state.security_lock.load(Ordering::SeqCst),
            tls_enabled: self.state.tls_enabled,
            tls_fingerprint: self.state.tls_fingerprint.read().ok().and_then(|g| g.clone()),
            error: None,
        }
    }

    pub fn notify_profiles_changed(&self) {
        if let Some(ref cb) = self.state.on_profiles_changed {
            cb();
        }
        self.state.emit_profiles_sse();
    }

    pub fn publish_remote_nodes_changed(&self) {
        self.state
            .emit_sse("profiles", &self.state.get_aggregated_state(true), SseScope::HubOnly);
    }

    pub fn publish_remote_snapshot(&self, snap: &gsm_core::ServerSnapshot) {
        if let Ok(v) = serde_json::to_value(snap) {
            self.state.emit_sse("snapshot", &v, SseScope::HubOnly);
        }
    }

    pub fn publish_remote_console_log(&self, evt: &gsm_core::ConsoleLogEvent) {
        if let Ok(v) = serde_json::to_value(evt) {
            self.state.emit_sse("console", &v, SseScope::HubOnly);
        }
    }

    pub fn publish_remote_crash(&self, evt: serde_json::Value) {
        self.state.emit_sse("crash", &evt, SseScope::HubOnly);
    }

    fn build_router(&self) -> Router {
        Router::new()
            // Embedded Mobile HTML Web UI (PWA)
            .route("/", get(serve_mobile_html))
            .route("/mobile", get(serve_mobile_html))
            .route("/mobile/", get(serve_mobile_html))
            .route("/mobile.css", get(serve_mobile_css))
            .route("/mobile.js", get(serve_mobile_js))
            .route("/manifest.json", get(serve_mobile_manifest))
            .route("/icon.svg", get(serve_mobile_icon))
            .route("/icon-192.png", get(serve_mobile_icon_png))
            // Public discovery
            .route("/api/v1/agent/ping", get(handle_ping))
            // Authenticated Agent/Hub API
            .route("/api/v1/agent/info", get(handle_info))
            .route("/api/v1/agent/steamcmd", get(handle_steamcmd_detect))
            .route("/api/v1/agent/shutdown-all", post(handle_shutdown_all))
            .route("/api/v1/agent/app-logs", get(handle_list_app_logs).delete(handle_clear_app_logs))
            .route("/api/v1/agent/app-logs/download", post(handle_download_app_log))
            .route("/api/v1/events", get(handle_sse))
            .route("/api/v1/profiles", post(handle_upsert_profile))
            .route("/api/v1/servers/:id", delete(handle_delete_profile))
            .route("/api/v1/servers/:id/start", post(handle_start_server))
            .route("/api/v1/servers/:id/stop", post(handle_stop_server))
            .route("/api/v1/servers/:id/restart", post(handle_restart_server))
            .route("/api/v1/servers/:id/save", post(handle_save_world))
            .route("/api/v1/servers/:id/command", post(handle_send_command))
            .route("/api/v1/servers/:id/broadcast", post(handle_broadcast))
            .route("/api/v1/servers/:id/console", get(handle_get_console))
            .route("/api/v1/servers/:id/backups", get(handle_list_backups).post(handle_create_backup))
            .route("/api/v1/servers/:id/backups/:file", delete(handle_delete_backup))
            .route("/api/v1/servers/:id/players", get(handle_get_players))
            .route("/api/v1/servers/:id/players/action", post(handle_player_action))
            .route("/api/v1/servers/:id/properties", get(handle_get_props).put(handle_put_props))
            .route("/api/v1/servers/:id/mods", get(handle_list_mods))
            .route("/api/v1/servers/:id/mods/toggle", post(handle_toggle_mod))
            .route("/api/v1/servers/:id/mods/upload", post(handle_upload_mod))
            .route("/api/v1/servers/:id/mods/:file", delete(handle_delete_mod))
            .route("/api/v1/servers/:id/logs", get(handle_list_logs))
            .route("/api/v1/servers/:id/logs/read", post(handle_read_log))
            .route("/api/v1/servers/:id/logs/download", post(handle_download_log))
            .route("/api/v1/servers/:id/logs/delete", post(handle_delete_log))
            .route("/api/v1/servers/:id/telemetry", get(handle_telemetry))
            .route("/api/v1/servers/:id/steam-update", post(handle_steam_update))
            .with_state(self.state.clone())
    }

    pub async fn start(self: &Arc<Self>) -> anyhow::Result<()> {
        ensure_rustls_ring_provider();
        if self.handle.lock().map(|g| g.is_some()).unwrap_or(false) {
            return Ok(());
        }

        let addr: SocketAddr = format!("{}:{}", self.host, self.configured_port)
            .parse()
            .unwrap_or_else(|_| SocketAddr::from(([0, 0, 0, 0], self.configured_port)));
        let std_listener = std::net::TcpListener::bind(addr)?;
        std_listener.set_nonblocking(true)?;
        let actual_port = std_listener.local_addr()?.port();
        if let Ok(mut bp) = self.bound_port.write() {
            *bp = actual_port;
        }

        let router = self.build_router();
        let handle = axum_server::Handle::new();
        let server_handle = handle.clone();

        let srv_task = if self.state.tls_enabled {
            let material = ensure_self_signed_tls_cert(&self.state.root_dir.join("data"))?;
            let fp = compute_pem_fingerprint256(&material.cert_pem)?;
            if let Ok(mut tfp) = self.state.tls_fingerprint.write() {
                *tfp = Some(fp);
            }
            let tls_cfg = RustlsConfig::from_pem(
                material.cert_pem.into_bytes(),
                material.key_pem.into_bytes(),
            )
            .await?;
            tokio::spawn(async move {
                let _ = axum_server::from_tcp_rustls(std_listener, tls_cfg)
                    .handle(server_handle)
                    .serve(router.into_make_service_with_connect_info::<SocketAddr>())
                    .await;
            })
        } else {
            if let Ok(mut tfp) = self.state.tls_fingerprint.write() {
                *tfp = None;
            }
            tokio::spawn(async move {
                let _ = axum_server::from_tcp(std_listener)
                    .handle(server_handle)
                    .serve(router.into_make_service_with_connect_info::<SocketAddr>())
                    .await;
            })
        };

        if let Ok(mut st) = self.server_task.lock() {
            *st = Some(srv_task);
        }
        if let Ok(mut h) = self.handle.lock() {
            *h = Some(handle);
        }

        // Subscribe to ServerManager events and forward to SSE
        let st_ev = self.state.clone();
        let mut rx = self.state.manager.events.subscribe();
        let t_ev = tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(GsmEvent::SnapshotUpdated(snap)) => {
                        if let Ok(v) = serde_json::to_value(snap) {
                            st_ev.emit_sse("snapshot", &v, SseScope::All);
                        }
                    }
                    Ok(GsmEvent::StateChanged(evt)) => {
                        if let Ok(v) = serde_json::to_value(evt) {
                            st_ev.emit_sse("state", &v, SseScope::All);
                        }
                    }
                    Ok(GsmEvent::ConsoleLog(evt)) => {
                        if let Ok(v) = serde_json::to_value(evt) {
                            st_ev.emit_sse("console", &v, SseScope::All);
                        }
                    }
                    Ok(GsmEvent::BackupCompleted(rec)) => {
                        if let Ok(v) = serde_json::to_value(rec) {
                            st_ev.emit_sse("backup", &v, SseScope::All);
                        }
                    }
                    Ok(GsmEvent::ServerCrashed(evt)) => {
                        if let Ok(v) = serde_json::to_value(evt) {
                            st_ev.emit_sse("crash", &v, SseScope::All);
                        }
                    }
                    Ok(GsmEvent::ServerAlert(alert)) => {
                        if let Ok(v) = serde_json::to_value(alert) {
                            st_ev.emit_sse("alert", &v, SseScope::All);
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });

        // Heartbeat task (10s)
        let st_hb = self.state.clone();
        let t_hb = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(10));
            loop {
                ticker.tick().await;
                st_hb.emit_sse(
                    "heartbeat",
                    &serde_json::json!({
                        "ts": chrono::Utc::now().timestamp_millis(),
                        "hostInfo": st_hb.collect_host_info(),
                    }),
                    SseScope::All,
                );
            }
        });

        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.push(t_ev);
            tasks.push(t_hb);
        }
        Ok(())
    }

    pub async fn stop(&self) {
        if let Ok(mut tasks) = self.tasks.lock() {
            for t in tasks.drain(..) {
                t.abort();
            }
        }
        let had_clients = self.state.sse_clients.swap(0, Ordering::SeqCst) > 0;
        self.state.sse_epoch.fetch_add(1, Ordering::SeqCst);
        if had_clients {
            if let Some(ref cb) = self.state.on_clients_change {
                cb(0);
            }
        }
        let handle_opt = self.handle.lock().ok().and_then(|mut h| h.take());
        let srv_task_opt = self.server_task.lock().ok().and_then(|mut s| s.take());
        if let Some(ref handle) = handle_opt {
            handle.graceful_shutdown(Some(Duration::from_millis(800)));
        }
        if let Some(mut srv_task) = srv_task_opt {
            if tokio::time::timeout(Duration::from_millis(1200), &mut srv_task)
                .await
                .is_err()
            {
                if let Some(ref handle) = handle_opt {
                    handle.shutdown();
                }
                if tokio::time::timeout(Duration::from_millis(500), &mut srv_task)
                    .await
                    .is_err()
                {
                    srv_task.abort();
                }
            }
        }
    }
}

// ---- Embedded Mobile Web UI handlers ----
async fn serve_mobile_html() -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        MOBILE_HTML,
    )
        .into_response()
}
async fn serve_mobile_css() -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        MOBILE_CSS,
    )
        .into_response()
}
async fn serve_mobile_js() -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
        MOBILE_JS,
    )
        .into_response()
}
async fn serve_mobile_manifest() -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/manifest+json; charset=utf-8")],
        MOBILE_MANIFEST,
    )
        .into_response()
}
async fn serve_mobile_icon() -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "image/svg+xml")],
        MOBILE_ICON_SVG,
    )
        .into_response()
}
async fn serve_mobile_icon_png() -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "image/png")],
        MOBILE_ICON_PNG,
    )
        .into_response()
}

// ---- Auth guard helper ----
fn guard_request(
    state: &SharedState,
    req: &Request,
    conn: Option<ConnectInfo<SocketAddr>>,
) -> Result<(), Response> {
    if !SharedState::check_origin(req.headers()) {
        return Err(json_err(StatusCode::FORBIDDEN, "拒絕跨來源瀏覽器請求"));
    }
    let ip = peer_ip(conn);
    let pwq = req_path_with_query(req);
    state.check_auth(req.headers(), req.method().as_str(), &pwq, &ip)
}

async fn read_json_body(req: Request) -> Result<serde_json::Value, Response> {
    let bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024)
        .await
        .map_err(|_| json_err(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"))?;
    if bytes.is_empty() {
        return Ok(serde_json::json!({}));
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| json_err(StatusCode::BAD_REQUEST, "Invalid JSON body"))
}

// ---- Route Handlers ----
async fn handle_ping(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
) -> Response {
    if !SharedState::check_origin(&headers) {
        return json_err(StatusCode::FORBIDDEN, "拒絕跨來源瀏覽器請求");
    }
    let ip = peer_ip(conn);
    if !state.check_ping_rate(&ip) {
        return json_err(StatusCode::TOO_MANY_REQUESTS, "請求過於頻繁，請稍後再試");
    }
    let snaps = state.manager.get_snapshots(false);
    let pairing_req = state
        .pairing_key
        .read()
        .map(|g| !g.is_empty())
        .unwrap_or(true);
    let online = snaps
        .iter()
        .filter(|s| s.state == gsm_core::ServerLifecycleState::Online)
        .count();
    json_ok(serde_json::json!({
        "ok": true,
        "protocol": "gsm-agent-v1",
        "hostname": get_local_hostname(),
        "role": state.role.as_str(),
        "appVersion": state.app_version,
        "pairingRequired": pairing_req,
        "fingerprint": state.fingerprint,
        "securityLock": state.security_lock.load(Ordering::SeqCst),
        "tlsEnabled": state.tls_enabled,
        "tlsFingerprint": state.tls_fingerprint.read().ok().and_then(|g| g.clone()),
        "serverCount": snaps.len(),
        "onlineServerCount": online,
    }))
}

async fn handle_info(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    Query(q): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let hub = q.get("scope").map(String::as_str) == Some("hub");
    let mut agg = state.get_aggregated_state(hub);
    if let Some(m) = agg.as_object_mut() {
        m.insert("ok".to_string(), serde_json::json!(true));
        m.insert("hostInfo".to_string(), serde_json::to_value(state.collect_host_info()).unwrap());
    }
    json_ok(agg)
}

async fn handle_steamcmd_detect(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    Query(q): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let custom = q.get("customPath").map(String::as_str);
    let mut v = serde_json::to_value(detect_steamcmd(&state.root_dir, custom)).unwrap();
    if let Some(m) = v.as_object_mut() {
        m.insert("ok".to_string(), serde_json::json!(true));
    }
    json_ok(v)
}

async fn handle_shutdown_all(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let countdown = body
        .get("countdownSec")
        .and_then(|v| v.as_u64())
        .unwrap_or(10)
        .min(300);
    state.manager.stop_all_managed(countdown).await;
    json_ok(serde_json::json!({ "ok": true }))
}

async fn handle_list_app_logs(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let files = list_app_runtime_logs(&state.app_logs_dir, state.crash_logs_dir.as_deref());
    json_ok(serde_json::json!({
        "ok": true,
        "maxKeep": DEFAULT_APP_LOG_KEEP,
        "files": files,
    }))
}

async fn handle_download_app_log(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let fp = body.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
    let mut allowed = vec![state.app_logs_dir.clone()];
    if let Some(ref cd) = state.crash_logs_dir {
        allowed.push(cd.clone());
    }
    match read_raw_log_file_bytes(fp, &allowed) {
        Ok((name, bytes)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/octet-stream".to_string()),
                (header::CACHE_CONTROL, "no-store".to_string()),
                (
                    header::HeaderName::from_static("x-gsm-filename"),
                    urlencoding::encode(&name).into_owned(),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_clear_app_logs(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let res = clear_app_runtime_logs(
        &state.app_logs_dir,
        state.active_app_log_path.as_deref(),
        state.crash_logs_dir.as_deref(),
    );
    let mut v = serde_json::to_value(res).unwrap();
    if let Some(m) = v.as_object_mut() {
        m.insert("ok".to_string(), serde_json::json!(true));
    }
    json_ok(v)
}

async fn handle_sse(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    Query(q): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let prev = state.sse_clients.load(Ordering::SeqCst);
    if prev >= MAX_SSE_CLIENTS {
        return json_err(StatusCode::SERVICE_UNAVAILABLE, "節點即時事件連線數已達上限");
    }
    let hub_scope = q.get("scope").map(String::as_str) == Some("hub");
    let my_epoch = state.sse_epoch.load(Ordering::SeqCst);
    let new_count = state.sse_clients.fetch_add(1, Ordering::SeqCst) + 1;
    if let Some(ref cb) = state.on_clients_change {
        cb(new_count);
    }

    let mut init_val = state.get_aggregated_state(hub_scope);
    if let Some(m) = init_val.as_object_mut() {
        m.insert("hostInfo".to_string(), serde_json::to_value(state.collect_host_info()).unwrap());
    }

    struct ClientDropGuard {
        state: Arc<SharedState>,
        epoch: usize,
    }
    impl Drop for ClientDropGuard {
        fn drop(&mut self) {
            if self.state.sse_epoch.load(Ordering::SeqCst) == self.epoch {
                let prev = self.state.sse_clients.fetch_sub(1, Ordering::SeqCst);
                let next = prev.saturating_sub(1);
                if let Some(ref cb) = self.state.on_clients_change {
                    cb(next);
                }
            }
        }
    }
    let guard = Arc::new(ClientDropGuard {
        state: state.clone(),
        epoch: my_epoch,
    });

    let body_stream = futures_util::stream::unfold(
        (true, init_val, state.sse_tx.subscribe(), state.clone(), my_epoch, guard),
        move |(is_first, init_v, mut rx, st, epoch, g)| async move {
            if is_first {
                let s = format!(
                    ": connected\n\nevent: init\ndata: {}\n\n",
                    serde_json::to_string(&init_v).unwrap_or_default()
                );
                return Some((
                    Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(s)),
                    (false, init_v, rx, st, epoch, g),
                ));
            }
            loop {
                if st.sse_epoch.load(Ordering::SeqCst) != epoch {
                    return None;
                }
                match tokio::time::timeout(Duration::from_secs(2), rx.recv()).await {
                    Ok(Ok(msg)) => {
                        match msg.scope {
                            SseScope::All => {}
                            SseScope::HubOnly if !hub_scope => continue,
                            SseScope::NonHubOnly if hub_scope => continue,
                            _ => {}
                        }
                        let s = format!("event: {}\ndata: {}\n\n", msg.event, msg.data);
                        return Some((
                            Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(s)),
                            (false, init_v, rx, st, epoch, g),
                        ));
                    }
                    Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                    Ok(Err(broadcast::error::RecvError::Closed)) => return None,
                    Err(_) => continue,
                }
            }
        },
    );

    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/event-stream; charset=utf-8"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    headers.insert(header::CONNECTION, HeaderValue::from_static("keep-alive"));
    (StatusCode::OK, headers, Body::from_stream(body_stream)).into_response()
}

async fn handle_upsert_profile(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let incoming: ServerProfile = match gsm_core::validate_profile(&body, "profile") {
        Ok(p) => p,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    };
    if state.security_lock.load(Ordering::SeqCst) {
        let Some(existing) = state.manager.get_profile(&incoming.id) else {
            return json_err(
                StatusCode::FORBIDDEN,
                "此節點已開啟安全鎖定，禁止遠端新增設定檔或修改執行檔／工作目錄／備份與更新設定",
            );
        };
        let steam_same = match (&incoming.steam_update, &existing.steam_update) {
            (None, None) => true,
            (Some(a), Some(b)) => {
                a.enabled == b.enabled
                    && a.app_id.trim() == b.app_id.trim()
                    && a.branch.as_deref().unwrap_or("").trim() == b.branch.as_deref().unwrap_or("").trim()
                    && a.install_dir.as_deref().unwrap_or("").trim() == b.install_dir.as_deref().unwrap_or("").trim()
                    && a.steam_cmd_path.as_deref().unwrap_or("").trim() == b.steam_cmd_path.as_deref().unwrap_or("").trim()
            }
            (Some(a), None) => !a.enabled && a.app_id.trim().is_empty(),
            (None, Some(b)) => !b.enabled && b.app_id.trim().is_empty(),
        };
        let blocked = incoming.adapter != existing.adapter
            || incoming.launch.working_dir.trim() != existing.launch.working_dir.trim()
            || incoming.launch.executable.trim() != existing.launch.executable.trim()
            || incoming.launch.args != existing.launch.args
            || incoming.backup.source_dirs != existing.backup.source_dirs
            || incoming.backup.output_dir.trim() != existing.backup.output_dir.trim()
            || !steam_same;
        if blocked {
            return json_err(
                StatusCode::FORBIDDEN,
                "此節點已開啟安全鎖定，禁止遠端新增設定檔或修改執行檔／工作目錄／備份與更新設定",
            );
        }
    }
    match state.manager.upsert_profile(incoming) {
        Ok(saved) => {
            if let Some(ref cb) = state.on_profiles_changed {
                cb();
            }
            state.emit_profiles_sse();
            json_ok(serde_json::json!({ "ok": true, "profile": saved }))
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

async fn handle_delete_profile(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    if !is_valid_profile_id(&id) {
        return json_err(StatusCode::BAD_REQUEST, "無效的伺服器設定檔 ID");
    }
    let delete_files = matches!(q.get("deleteFiles").map(String::as_str), Some("1") | Some("true"));
    if delete_files && state.security_lock.load(Ordering::SeqCst) {
        return json_err(
            StatusCode::FORBIDDEN,
            "此節點已開啟安全鎖定，禁止遠端刪除伺服器檔案",
        );
    }
    match state.manager.remove_profile(&id, delete_files) {
        Ok(ok) => {
            if let Some(ref cb) = state.on_profiles_changed {
                cb();
            }
            state.emit_profiles_sse();
            json_ok(serde_json::json!({ "ok": ok, "deletedFiles": delete_files }))
        }
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_start_server(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    if let Some((nid, rpid)) = parse_remote_server_id(&id) {
        let Some(ref rnm) = state.remote_node_manager else {
            return json_err(StatusCode::NOT_FOUND, "此節點未啟用遠端中繼代理");
        };
        return match rnm.start_server(&nid, &rpid).await {
            Ok(snap) => json_ok(serde_json::json!({ "ok": true, "snapshot": snap })),
            Err(e) => json_err(StatusCode::BAD_GATEWAY, &e.to_string()),
        };
    }
    match state.manager.start_server(&id).await {
        Ok(snap) => json_ok(serde_json::json!({ "ok": true, "snapshot": snap })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_stop_server(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let opts: StopOptions = serde_json::from_value(body).unwrap_or_default();
    if let Some((nid, rpid)) = parse_remote_server_id(&id) {
        let Some(ref rnm) = state.remote_node_manager else {
            return json_err(StatusCode::NOT_FOUND, "此節點未啟用遠端中繼代理");
        };
        return match rnm.stop_server(&nid, &rpid, opts).await {
            Ok(snap) => json_ok(serde_json::json!({ "ok": true, "snapshot": snap })),
            Err(e) => json_err(StatusCode::BAD_GATEWAY, &e.to_string()),
        };
    }
    match state.manager.stop_server(&id, opts).await {
        Ok(snap) => json_ok(serde_json::json!({ "ok": true, "snapshot": snap })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_restart_server(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let opts: StopOptions = serde_json::from_value(body).unwrap_or_default();
    if let Some((nid, rpid)) = parse_remote_server_id(&id) {
        let Some(ref rnm) = state.remote_node_manager else {
            return json_err(StatusCode::NOT_FOUND, "此節點未啟用遠端中繼代理");
        };
        return match rnm.restart_server(&nid, &rpid, opts).await {
            Ok(snap) => json_ok(serde_json::json!({ "ok": true, "snapshot": snap })),
            Err(e) => json_err(StatusCode::BAD_GATEWAY, &e.to_string()),
        };
    }
    match state.manager.restart_server(&id, opts).await {
        Ok(snap) => json_ok(serde_json::json!({ "ok": true, "snapshot": snap })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_save_world(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    if let Some((nid, rpid)) = parse_remote_server_id(&id) {
        let Some(ref rnm) = state.remote_node_manager else {
            return json_err(StatusCode::NOT_FOUND, "此節點未啟用遠端中繼代理");
        };
        return match rnm.save_world(&nid, &rpid).await {
            Ok(()) => json_ok(serde_json::json!({ "ok": true })),
            Err(e) => json_err(StatusCode::BAD_GATEWAY, &e.to_string()),
        };
    }
    match state.manager.save_world(&id).await {
        Ok(()) => json_ok(serde_json::json!({ "ok": true })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_send_command(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let lines_opt: Option<Vec<String>> = body.get("lines").and_then(|v| v.as_array()).map(|arr| {
        arr.iter()
            .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
            .collect()
    });
    if let Some((nid, rpid)) = parse_remote_server_id(&id) {
        let Some(ref rnm) = state.remote_node_manager else {
            return json_err(StatusCode::NOT_FOUND, "此節點未啟用遠端中繼代理");
        };
        if let Some(lines) = lines_opt {
            return match rnm.run_quick_command(&nid, &rpid, lines).await {
                Ok(count) => json_ok(serde_json::json!({ "ok": true, "count": count })),
                Err(e) => json_err(StatusCode::BAD_GATEWAY, &e.to_string()),
            };
        }
        let cmd = body.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
        if cmd.is_empty() {
            return json_err(StatusCode::BAD_REQUEST, "Missing command");
        }
        return match rnm.send_command(&nid, &rpid, cmd).await {
            Ok(()) => json_ok(serde_json::json!({ "ok": true })),
            Err(e) => json_err(StatusCode::BAD_GATEWAY, &e.to_string()),
        };
    }
    if let Some(lines) = lines_opt {
        for (i, line) in lines.iter().enumerate() {
            if let Err(e) = state.manager.send_command(&id, line).await {
                return json_err(StatusCode::BAD_REQUEST, &e.to_string());
            }
            if i + 1 < lines.len() {
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        }
        return json_ok(serde_json::json!({ "ok": true, "count": lines.len() }));
    }
    let cmd = body.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
    if cmd.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "Missing command");
    }
    match state.manager.send_command(&id, cmd).await {
        Ok(()) => json_ok(serde_json::json!({ "ok": true })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_broadcast(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let msg = body.get("message").and_then(|v| v.as_str()).unwrap_or("");
    if let Some((nid, rpid)) = parse_remote_server_id(&id) {
        let Some(ref rnm) = state.remote_node_manager else {
            return json_err(StatusCode::NOT_FOUND, "此節點未啟用遠端中繼代理");
        };
        return match rnm.broadcast(&nid, &rpid, msg).await {
            Ok(()) => json_ok(serde_json::json!({ "ok": true })),
            Err(e) => json_err(StatusCode::BAD_GATEWAY, &e.to_string()),
        };
    }
    match state.manager.broadcast(&id, msg).await {
        Ok(()) => json_ok(serde_json::json!({ "ok": true })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_get_console(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .map(|n| n.clamp(1, 1000));
    if let Some((nid, rpid)) = parse_remote_server_id(&id) {
        let Some(ref rnm) = state.remote_node_manager else {
            return json_err(StatusCode::NOT_FOUND, "此節點未啟用遠端中繼代理");
        };
        return match rnm.get_console_history(&nid, &rpid).await {
            Ok(mut entries) => {
                if let Some(lim) = limit {
                    if entries.len() > lim {
                        entries = entries.split_off(entries.len() - lim);
                    }
                }
                json_ok(serde_json::json!({ "ok": true, "entries": entries }))
            }
            Err(e) => json_err(StatusCode::BAD_GATEWAY, &e.to_string()),
        };
    }
    let mut entries = state.manager.get_console_history(&id);
    if let Some(lim) = limit {
        if entries.len() > lim {
            entries = entries.split_off(entries.len() - lim);
        }
    }
    json_ok(serde_json::json!({ "ok": true, "entries": entries }))
}

async fn handle_list_backups(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    match state.manager.list_backups(&id) {
        Ok(backups) => json_ok(serde_json::json!({ "ok": true, "backups": backups })),
        Err(e) => json_err(StatusCode::NOT_FOUND, &e.to_string()),
    }
}

async fn handle_create_backup(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    match state.manager.create_backup(&id, gsm_core::BackupTrigger::Manual).await {
        Ok(rec) => json_ok(serde_json::json!({ "ok": true, "record": rec })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_delete_backup(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath((id, file)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    if state.security_lock.load(Ordering::SeqCst) {
        return json_err(
            StatusCode::FORBIDDEN,
            "此節點已開啟安全鎖定，禁止遠端刪除世界備份",
        );
    }
    match state.manager.delete_backup(&id, &file) {
        Ok(ok) => json_ok(serde_json::json!({ "ok": ok })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_get_players(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let snap = state.manager.get_snapshot(&id);
    let lists = if profile.adapter == gsm_core::AdapterKind::Minecraft {
        read_minecraft_player_lists(&profile.launch.working_dir)
    } else {
        Default::default()
    };
    json_ok(serde_json::json!({
        "ok": true,
        "adapter": profile.adapter.as_str(),
        "onlinePlayers": snap.map(|s| s.players).unwrap_or_default(),
        "whitelist": lists.whitelist,
        "ops": lists.ops,
        "banned": lists.banned,
    }))
}

async fn handle_player_action(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let player = body
        .get("playerName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .replace(['\r', '\n'], "")
        .trim()
        .to_string();
    if player.is_empty() || player.contains(char::is_whitespace) {
        return json_err(StatusCode::BAD_REQUEST, "玩家名稱格式不正確（不可為空或包含空白）");
    }
    let reason = body
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .replace(['\r', '\n'], "")
        .trim()
        .to_string();
    let cmd = match action {
        "kick" => if reason.is_empty() { format!("kick {player}") } else { format!("kick {player} {reason}") },
        "whitelist_add" => format!("whitelist add {player}"),
        "whitelist_remove" => format!("whitelist remove {player}"),
        "op" => format!("op {player}"),
        "deop" => format!("deop {player}"),
        "ban" => if reason.is_empty() { format!("ban {player}") } else { format!("ban {player} {reason}") },
        "pardon" => format!("pardon {player}"),
        _ => return json_err(StatusCode::BAD_REQUEST, &format!("不支援的玩家操作: {action}")),
    };
    if let Err(e) = state.manager.send_command(&id, &cmd).await {
        return json_err(StatusCode::BAD_REQUEST, &e.to_string());
    }
    tokio::time::sleep(Duration::from_millis(350)).await;
    let profile = state.manager.get_profile(&id);
    let snap = state.manager.get_snapshot(&id);
    let lists = profile
        .as_ref()
        .filter(|p| p.adapter == gsm_core::AdapterKind::Minecraft)
        .map(|p| read_minecraft_player_lists(&p.launch.working_dir))
        .unwrap_or_default();
    json_ok(serde_json::json!({
        "ok": true,
        "adapter": profile.map(|p| p.adapter.as_str()).unwrap_or("generic"),
        "onlinePlayers": snap.map(|s| s.players).unwrap_or_default(),
        "whitelist": lists.whitelist,
        "ops": lists.ops,
        "banned": lists.banned,
    }))
}

async fn handle_get_props(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let mut v = serde_json::to_value(read_server_properties(&profile.launch.working_dir)).unwrap();
    if let Some(m) = v.as_object_mut() {
        m.insert("ok".to_string(), serde_json::json!(true));
    }
    json_ok(v)
}

async fn handle_put_props(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let Some(mut profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let src_obj = body
        .get("updates")
        .and_then(|v| v.as_object())
        .or_else(|| body.as_object());
    let mut updates = HashMap::new();
    if let Some(m) = src_obj {
        for (k, v) in m {
            updates.insert(k.clone(), v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()));
        }
    }
    match write_server_properties(&profile.launch.working_dir, &updates) {
        Ok(res) => {
            let mut synced_port = None;
            if profile.adapter == gsm_core::AdapterKind::Minecraft
                && res.changed_keys.iter().any(|k| k == "server-port")
            {
                if let Some(next_p) = updates.get("server-port").and_then(|s| parse_valid_port(s, None)) {
                    if next_p != profile.network.port {
                        profile.network.port = next_p;
                        if state.manager.upsert_profile(profile).is_ok() {
                            synced_port = Some(next_p);
                            if let Some(ref cb) = state.on_profiles_changed {
                                cb();
                            }
                            state.emit_profiles_sse();
                        }
                    }
                }
            }
            let mut v = serde_json::to_value(res).unwrap();
            if let Some(m) = v.as_object_mut() {
                if let Some(sp) = synced_port {
                    m.insert("syncedNetworkPort".to_string(), serde_json::json!(sp));
                }
            }
            json_ok(v)
        }
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_list_mods(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let mut v = serde_json::to_value(list_mods(&profile.launch.working_dir, profile.adapter)).unwrap();
    if let Some(m) = v.as_object_mut() {
        m.insert("ok".to_string(), serde_json::json!(true));
    }
    json_ok(v)
}

async fn handle_toggle_mod(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    if state.security_lock.load(Ordering::SeqCst) {
        return json_err(
            StatusCode::FORBIDDEN,
            "此節點已開啟安全鎖定，禁止遠端啟用或停用模組檔案",
        );
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let fname = body.get("fileName").and_then(|v| v.as_str()).unwrap_or("");
    let enable = body.get("enable").and_then(|v| v.as_bool()).unwrap_or(false);
    match toggle_mod(&profile.launch.working_dir, fname, enable, profile.adapter) {
        Ok(res) => json_ok(serde_json::json!({ "ok": true, "fileName": res.file_name, "enabled": res.enabled })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_upload_mod(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    if state.security_lock.load(Ordering::SeqCst) {
        return json_err(
            StatusCode::FORBIDDEN,
            "此節點已開啟安全鎖定，禁止遠端上傳模組檔案",
        );
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let raw_name = req
        .headers()
        .get("x-gsm-filename")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| urlencoding::decode(s).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if raw_name.is_empty() || raw_name.to_ascii_lowercase().ends_with(".disabled") {
        return json_err(StatusCode::BAD_REQUEST, "無效的上傳模組檔名");
    }
    let expected_sha = req
        .headers()
        .get("x-gsm-sha256")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();

    let mods_dir = resolve_mods_dir(&profile.launch.working_dir, profile.adapter);
    let allowed = resolve_allowed_mod_extensions(profile.adapter);
    let dst_path = match assert_safe_mod_file_name(&mods_dir, &raw_name, &allowed) {
        Ok(p) => p,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    };
    if let Err(e) = tokio::fs::create_dir_all(&mods_dir).await {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
    }
    let mut rnd = [0u8; 6];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut rnd);
    let tmp_path = mods_dir.join(format!(".gsm-upload-{}-{}.tmp", std::process::id(), hex::encode(rnd)));
    let mut file = match tokio::fs::File::create(&tmp_path).await {
        Ok(f) => f,
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };

    let mut body_stream = req.into_body().into_data_stream();
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;

    loop {
        let next = tokio::time::timeout(UPLOAD_IDLE_TIMEOUT, body_stream.next()).await;
        match next {
            Err(_) => {
                drop(file);
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return (
                    StatusCode::REQUEST_TIMEOUT,
                    [(header::CONNECTION, "close")],
                    Json(serde_json::json!({ "ok": false, "error": "模組上傳逾時（超過 30 秒無資料）" })),
                )
                    .into_response();
            }
            Ok(None) => break,
            Ok(Some(Err(e))) => {
                drop(file);
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
            }
            Ok(Some(Ok(chunk))) => {
                total = total.saturating_add(chunk.len() as u64);
                if total > MAX_MOD_UPLOAD_BYTES {
                    drop(file);
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return (
                        StatusCode::PAYLOAD_TOO_LARGE,
                        [(header::CONNECTION, "close")],
                        Json(serde_json::json!({ "ok": false, "error": "模組檔案超過 256 MB 上限" })),
                    )
                        .into_response();
                }
                hasher.update(&chunk);
                if let Err(e) = file.write_all(&chunk).await {
                    drop(file);
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
                }
            }
        }
    }
    let _ = file.flush().await;
    drop(file);

    let actual_sha = hex::encode(hasher.finalize());
    if !expected_sha.is_empty() && expected_sha != actual_sha {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return json_err(StatusCode::BAD_REQUEST, "模組 SHA-256 校驗失敗");
    }
    if let Err(e) = tokio::fs::rename(&tmp_path, &dst_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
    }
    json_ok(serde_json::json!({
        "ok": true,
        "fileName": raw_name,
        "sizeBytes": total,
        "sha256": actual_sha,
    }))
}

async fn handle_delete_mod(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath((id, file)): AxumPath<(String, String)>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    if state.security_lock.load(Ordering::SeqCst) {
        return json_err(
            StatusCode::FORBIDDEN,
            "此節點已開啟安全鎖定，禁止遠端刪除模組檔案",
        );
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    match delete_mod(&profile.launch.working_dir, &file, profile.adapter) {
        Ok(ok) => json_ok(serde_json::json!({ "ok": ok })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_list_logs(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let files = list_log_files(&profile.launch.working_dir, state.crash_logs_dir.as_deref());
    json_ok(serde_json::json!({ "ok": true, "files": files }))
}

fn server_allowed_log_dirs(state: &SharedState, working_dir: &str) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from(working_dir).join("logs"),
        PathBuf::from(working_dir).join("crash-reports"),
    ];
    if let Some(ref cd) = state.crash_logs_dir {
        dirs.push(cd.clone());
    }
    dirs
}

async fn handle_read_log(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let fp = body.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
    let errors_only = body.get("errorsOnly").and_then(|v| v.as_bool()).unwrap_or(false);
    let search = body.get("search").and_then(|v| v.as_str());
    let max_lines = body.get("maxLines").and_then(|v| v.as_u64()).map(|n| n as usize);
    let allowed = server_allowed_log_dirs(&state, &profile.launch.working_dir);
    match read_log_file(fp, &allowed, errors_only, search, max_lines) {
        Ok(res) => {
            let mut v = serde_json::to_value(res).unwrap();
            if let Some(m) = v.as_object_mut() {
                m.insert("ok".to_string(), serde_json::json!(true));
            }
            json_ok(v)
        }
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_download_log(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let fp = body.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
    let allowed = server_allowed_log_dirs(&state, &profile.launch.working_dir);
    match read_raw_log_file_bytes(fp, &allowed) {
        Ok((name, bytes)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/octet-stream".to_string()),
                (header::CACHE_CONTROL, "no-store".to_string()),
                (
                    header::HeaderName::from_static("x-gsm-filename"),
                    urlencoding::encode(&name).into_owned(),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_delete_log(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let Some(profile) = state.manager.get_profile(&id) else {
        return json_err(StatusCode::NOT_FOUND, "找不到伺服器設定檔");
    };
    let body = match read_json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let fp = body.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
    let allowed = server_allowed_log_dirs(&state, &profile.launch.working_dir);
    match delete_log_file(fp, &allowed) {
        Ok(res) => json_ok(serde_json::json!({ "ok": true, "deleted": res.deleted, "truncated": res.truncated })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

async fn handle_telemetry(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    let range_h = if q.get("rangeHours").and_then(|s| s.parse::<u32>().ok()) == Some(24) {
        24
    } else {
        1
    };
    json_ok(serde_json::json!({
        "ok": true,
        "metrics": state.manager.telemetry.get_metrics_history(&id, range_h),
        "playerStats": state.manager.telemetry.get_player_stats(&id, 100),
    }))
}

async fn handle_steam_update(
    State(state): State<Arc<SharedState>>,
    conn: Option<ConnectInfo<SocketAddr>>,
    AxumPath(id): AxumPath<String>,
    req: Request,
) -> Response {
    if let Err(r) = guard_request(&state, &req, conn) {
        return r;
    }
    match state.manager.run_steam_update(&id).await {
        Ok(res) => json_ok(serde_json::to_value(res).unwrap()),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gsm_core::{DiscordEmbedTheme, GlobalRuntimeConfig, LocaleSetting};
    use std::path::Path;

    fn make_test_server(root_dir: &Path, port: u16, tls_enabled: bool) -> Arc<AgentServer> {
        let cfg = GlobalRuntimeConfig {
            root_dir: root_dir.to_path_buf(),
            profiles_dir: root_dir.join("profiles"),
            crash_logs_dir: root_dir.join("logs").join("crashes"),
            enable_discord_bot: false,
            discord_token: String::new(),
            discord_locale: LocaleSetting::Auto,
            discord_admin_role_ids: Vec::new(),
            discord_admin_user_ids: Vec::new(),
            discord_embed_theme: DiscordEmbedTheme::default(),
            enable_agent_server: true,
            agent_host: "127.0.0.1".to_string(),
            agent_port: port,
            agent_pairing_key: "TEST-KEY1-KEY2-KEY3".to_string(),
            agent_security_lock: false,
            agent_tls_enabled: tls_enabled,
            agent_discord_standby: false,
            poll_interval_ms: 60_000,
            app_locale: LocaleSetting::Auto,
            auto_check_updates: false,
            update_repo: String::new(),
            github_update_token: String::new(),
        };
        let manager = ServerManager::new(cfg);
        AgentServer::new(
            manager,
            AgentServerOptions {
                host: "127.0.0.1".to_string(),
                port,
                pairing_key: "TEST-KEY1-KEY2-KEY3".to_string(),
                role: NodeRole::Agent,
                app_version: "0.0.0-test".to_string(),
                root_dir: root_dir.to_path_buf(),
                crash_logs_dir: None,
                app_logs_dir: None,
                active_app_log_path: None,
                fingerprint: None,
                security_lock: false,
                allow_legacy_bearer: false,
                tls_enabled,
                tls_cert_pem: None,
                tls_key_pem: None,
                remote_node_manager: None,
                on_clients_change: None,
                on_profiles_changed: None,
            },
        )
    }

    #[tokio::test]
    async fn agent_server_stop_releases_port_immediately_for_restart() {
        let dir = std::env::temp_dir().join(format!(
            "gsm-agent-stop-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::create_dir_all(&dir);

        let srv1 = make_test_server(&dir, 0, false);
        srv1.start().await.expect("srv1 start");
        let port = srv1.get_status().port;
        assert!(port > 0);
        srv1.stop().await;

        let srv2 = make_test_server(&dir, port, false);
        srv2.start()
            .await
            .expect("srv2 should bind same HTTP port immediately after stop");
        srv2.stop().await;

        let srv3 = make_test_server(&dir, port, true);
        srv3.start()
            .await
            .expect("srv3 should bind same HTTPS port immediately after stop");
        srv3.stop().await;

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn agent_server_accepts_dashless_pairing_keys() {
        let dir = std::env::temp_dir().join(format!(
            "gsm-agent-dashless-key-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::create_dir_all(&dir);

        // 1. Standard 16-char key signed without dashes & lowercase
        let srv = make_test_server(&dir, 0, false);
        srv.start().await.expect("srv start");
        let port = srv.get_status().port;
        let client = reqwest::Client::new();
        let path = "/api/v1/agent/info";
        let ts = chrono::Utc::now().timestamp_millis().to_string();
        let nonce = "nonce-dashless-1";
        let sig = sign_agent_request("testkey1key2key3", "GET", path, &ts, nonce);
        let resp = client
            .get(format!("http://127.0.0.1:{port}{path}"))
            .header("X-GSM-Auth-Ts", &ts)
            .header("X-GSM-Auth-Nonce", nonce)
            .header("X-GSM-Auth-Sig", sig)
            .send()
            .await
            .expect("request 1");
        assert_eq!(resp.status(), StatusCode::OK);

        // 2. Custom non-16-char key with dashes signed without dashes
        srv.set_pairing_key("MY-CUSTOM-KEY");
        let nonce2 = "nonce-dashless-2";
        let ts2 = chrono::Utc::now().timestamp_millis().to_string();
        let sig2 = sign_agent_request("mycustomkey", "GET", path, &ts2, nonce2);
        let resp2 = client
            .get(format!("http://127.0.0.1:{port}{path}"))
            .header("X-GSM-Auth-Ts", &ts2)
            .header("X-GSM-Auth-Nonce", nonce2)
            .header("X-GSM-Auth-Sig", sig2)
            .send()
            .await
            .expect("request 2");
        assert_eq!(resp2.status(), StatusCode::OK);

        srv.stop().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
