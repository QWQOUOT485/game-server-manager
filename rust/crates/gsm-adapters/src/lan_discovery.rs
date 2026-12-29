use crate::minecraft::mc_ping::ping_minecraft_server;
use crate::network_probe::probe_tcp_port;
use gsm_core::{format_host_for_url, iso_now, AdapterKind, ServerLifecycleState};
use rand::RngCore;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket as StdUdpSocket};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::task::JoinHandle;

const BEACON_PORT: u16 = 3457;
const MC_MULTICAST_ADDR: Ipv4Addr = Ipv4Addr::new(224, 0, 2, 60);
const MC_MULTICAST_PORT: u16 = 4445;
const PEER_TTL: Duration = Duration::from_secs(15);
const MC_LAN_TTL: Duration = Duration::from_secs(12);
const MAX_PEERS: usize = 64;

static MC_MOTD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[MOTD\](.*?)\[/MOTD\]").expect("regex"));
static MC_AD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[AD\](\d{1,5})\[/AD\]").expect("regex"));

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanPeerServerSummary {
    #[serde(rename = "profileId")]
    pub profile_id: String,
    pub name: String,
    pub adapter: AdapterKind,
    pub state: ServerLifecycleState,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motd: Option<String>,
    #[serde(rename = "playerCount")]
    pub player_count: usize,
    #[serde(rename = "maxPlayers", skip_serializing_if = "Option::is_none")]
    pub max_players: Option<usize>,
    #[serde(rename = "latencyMs", skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(rename = "cpuPercent", skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<f64>,
    #[serde(rename = "memoryMB", skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanPeerNode {
    #[serde(rename = "nodeId")]
    pub node_id: String,
    pub hostname: String,
    pub ip: String,
    pub role: String,
    #[serde(rename = "appVersion")]
    pub app_version: String,
    #[serde(rename = "agentRunning")]
    pub agent_running: bool,
    #[serde(rename = "agentPort")]
    pub agent_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(rename = "peerLatencyMs", skip_serializing_if = "Option::is_none")]
    pub peer_latency_ms: Option<u64>,
    pub servers: Vec<LanPeerServerSummary>,
    #[serde(rename = "lastSeenAt")]
    pub last_seen_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanDiscoveredServer {
    pub key: String,
    pub source: String,
    pub host: String,
    pub port: u16,
    pub name: String,
    pub adapter: AdapterKind,
    pub state: ServerLifecycleState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motd: Option<String>,
    #[serde(rename = "playerCount", skip_serializing_if = "Option::is_none")]
    pub player_count: Option<usize>,
    #[serde(rename = "maxPlayers", skip_serializing_if = "Option::is_none")]
    pub max_players: Option<usize>,
    #[serde(rename = "latencyMs", skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(rename = "hostLabel", skip_serializing_if = "Option::is_none")]
    pub host_label: Option<String>,
    #[serde(rename = "lastSeenAt")]
    pub last_seen_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanDiscoverySnapshot {
    #[serde(rename = "localHostname")]
    pub local_hostname: String,
    #[serde(rename = "localIps")]
    pub local_ips: Vec<String>,
    #[serde(rename = "broadcastActive")]
    pub broadcast_active: bool,
    #[serde(rename = "mcLanListening")]
    pub mc_lan_listening: bool,
    pub scanning: bool,
    #[serde(rename = "lastScanAt", skip_serializing_if = "Option::is_none")]
    pub last_scan_at: Option<String>,
    pub peers: Vec<LanPeerNode>,
    #[serde(rename = "discoveredServers")]
    pub discovered_servers: Vec<LanDiscoveredServer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalIpv4Iface {
    pub name: String,
    pub address: String,
}

fn is_rfc1918(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

#[cfg(windows)]
fn get_windows_ipv4_addresses() -> Vec<String> {
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    // IfOperStatusUp == 1
    const IF_OPER_STATUS_UP: i32 = 1;

    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size: u32 = 15 * 1024;
    let mut buf: Vec<u64> = vec![0u64; (size as usize).div_ceil(8)];
    let mut ret = unsafe {
        GetAdaptersAddresses(
            AF_INET as u32,
            flags,
            std::ptr::null_mut(),
            buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
            &mut size,
        )
    };
    if ret == ERROR_BUFFER_OVERFLOW {
        buf.resize((size as usize).div_ceil(8), 0);
        ret = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                flags,
                std::ptr::null_mut(),
                buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut size,
            )
        };
    }
    if ret != NO_ERROR {
        return Vec::new();
    }

    let mut found: Vec<Ipv4Addr> = Vec::new();
    let mut adapter = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    unsafe {
        while !adapter.is_null() {
            let a = &*adapter;
            if a.OperStatus == IF_OPER_STATUS_UP {
                let mut uni = a.FirstUnicastAddress;
                while !uni.is_null() {
                    let u = &*uni;
                    let sa = u.Address.lpSockaddr;
                    if !sa.is_null() && (*sa).sa_family == AF_INET {
                        let sin = &*(sa as *const SOCKADDR_IN);
                        let raw = sin.sin_addr.S_un.S_addr;
                        let ip = Ipv4Addr::from(u32::from_ne_bytes(raw.to_be_bytes()));
                        let o = ip.octets();
                        if !ip.is_loopback()
                            && !ip.is_unspecified()
                            && !(o[0] == 169 && o[1] == 254)
                            && !found.contains(&ip)
                        {
                            found.push(ip);
                        }
                    }
                    uni = u.Next;
                }
            }
            adapter = a.Next;
        }
    }
    found.sort_by_key(|ip| (!is_rfc1918(*ip), ip.octets()));
    found.into_iter().map(|ip| ip.to_string()).collect()
}

pub fn get_local_ipv4_addresses() -> Vec<String> {
    #[cfg(windows)]
    {
        let addrs = get_windows_ipv4_addresses();
        if !addrs.is_empty() {
            return addrs;
        }
    }
    // Fallback UDP connect trick to determine primary outbound LAN IP without external traffic
    let mut ips = Vec::new();
    if let Ok(sock) = StdUdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if let std::net::IpAddr::V4(v4) = addr.ip() {
                    if !v4.is_loopback() && !v4.is_unspecified() {
                        ips.push(v4.to_string());
                    }
                }
            }
        }
    }
    ips
}

pub fn get_local_ipv4_interfaces() -> Vec<LocalIpv4Iface> {
    get_local_ipv4_addresses()
        .into_iter()
        .enumerate()
        .map(|(i, addr)| LocalIpv4Iface {
            name: format!("lan{i}"),
            address: addr,
        })
        .collect()
}

pub fn get_local_hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "GSM-Host".to_string())
}

pub fn parse_minecraft_lan_packet(text: &str) -> Option<(String, u16)> {
    let port_cap = MC_AD_RE.captures(text)?;
    let port = port_cap[1].parse::<u16>().ok()?;
    if port == 0 {
        return None;
    }
    let motd = MC_MOTD_RE
        .captures(text)
        .map(|c| c[1].trim().to_string())
        .unwrap_or_default();
    Some((motd, port))
}

#[derive(Clone)]
pub struct LanDiscoveryConfig {
    pub role: String,
    pub app_version: Arc<dyn Fn() -> String + Send + Sync>,
    pub get_agent_info: Arc<dyn Fn() -> (bool, u16) + Send + Sync>,
    pub get_fingerprint: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    pub get_local_servers: Arc<dyn Fn() -> Vec<LanPeerServerSummary> + Send + Sync>,
    pub on_update: Option<Arc<dyn Fn(LanDiscoverySnapshot) + Send + Sync>>,
}

struct DiscoveryState {
    broadcast_active: bool,
    mc_lan_listening: bool,
    scanning: bool,
    last_scan_at: Option<String>,
    peers: HashMap<String, (LanPeerNode, Instant)>,
    mc_lan_servers: HashMap<String, (LanDiscoveredServer, Instant)>,
    subnet_servers: HashMap<String, (LanDiscoveredServer, Instant)>,
}

pub struct LanDiscoveryService {
    node_id: String,
    cfg: LanDiscoveryConfig,
    state: Arc<Mutex<DiscoveryState>>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl LanDiscoveryService {
    pub fn new(cfg: LanDiscoveryConfig) -> Arc<Self> {
        let mut raw = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut raw);
        let node_id = raw.iter().map(|b| format!("{b:02x}")).collect();
        Arc::new(Self {
            node_id,
            cfg,
            state: Arc::new(Mutex::new(DiscoveryState {
                broadcast_active: false,
                mc_lan_listening: false,
                scanning: false,
                last_scan_at: None,
                peers: HashMap::new(),
                mc_lan_servers: HashMap::new(),
                subnet_servers: HashMap::new(),
            })),
            tasks: Mutex::new(Vec::new()),
        })
    }

    pub fn get_snapshot(&self) -> LanDiscoverySnapshot {
        let local_ips = get_local_ipv4_addresses();
        let Ok(mut st) = self.state.lock() else {
            return LanDiscoverySnapshot {
                local_hostname: get_local_hostname(),
                local_ips,
                broadcast_active: false,
                mc_lan_listening: false,
                scanning: false,
                last_scan_at: None,
                peers: Vec::new(),
                discovered_servers: Vec::new(),
            };
        };
        let now = Instant::now();
        st.peers.retain(|_, (_, t)| now.duration_since(*t) <= PEER_TTL);
        st.mc_lan_servers
            .retain(|_, (_, t)| now.duration_since(*t) <= MC_LAN_TTL);
        let peers: Vec<LanPeerNode> = st.peers.values().map(|(n, _)| n.clone()).collect();
        let mut discovered: Vec<LanDiscoveredServer> = st
            .mc_lan_servers
            .values()
            .chain(st.subnet_servers.values())
            .map(|(s, _)| s.clone())
            .collect();
        for peer in &peers {
            for s in &peer.servers {
                discovered.push(LanDiscoveredServer {
                    key: format!("peer:{}:{}", peer.node_id, s.profile_id),
                    source: "gsm-peer".to_string(),
                    host: peer.ip.clone(),
                    port: s.port,
                    name: s.name.clone(),
                    adapter: s.adapter,
                    state: s.state,
                    version: s.version.clone(),
                    motd: s.motd.clone(),
                    player_count: Some(s.player_count),
                    max_players: s.max_players,
                    latency_ms: s.latency_ms,
                    host_label: Some(peer.hostname.clone()),
                    last_seen_at: peer.last_seen_at.clone(),
                });
            }
        }
        LanDiscoverySnapshot {
            local_hostname: get_local_hostname(),
            local_ips,
            broadcast_active: st.broadcast_active,
            mc_lan_listening: st.mc_lan_listening,
            scanning: st.scanning,
            last_scan_at: st.last_scan_at.clone(),
            peers,
            discovered_servers: discovered,
        }
    }

    fn emit_update(&self) {
        if let Some(ref cb) = self.cfg.on_update {
            cb(self.get_snapshot());
        }
    }

    pub fn start(self: &Arc<Self>) {
        let Ok(mut tasks) = self.tasks.lock() else {
            return;
        };
        if !tasks.is_empty() {
            return;
        }
        // Task 1: GSM LAN UDP beacon broadcaster & listener
        let svc1 = self.clone();
        tasks.push(tokio::spawn(async move {
            let Ok(sock) = UdpSocket::bind(SocketAddr::from(([0, 0, 0, 0], BEACON_PORT))).await
            else {
                return;
            };
            let _ = sock.set_broadcast(true);
            if let Ok(mut st) = svc1.state.lock() {
                st.broadcast_active = true;
            }
            svc1.emit_update();

            let mut ticker = tokio::time::interval(Duration::from_secs(3));
            let mut buf = [0u8; 4096];
            loop {
                tokio::select! {
                    _ = ticker.tick() => {
                        let (agent_running, agent_port) = (svc1.cfg.get_agent_info)();
                        let packet = serde_json::json!({
                            "magic": "GSM_LAN_V1",
                            "nodeId": svc1.node_id,
                            "hostname": get_local_hostname(),
                            "role": svc1.cfg.role,
                            "appVersion": (svc1.cfg.app_version)(),
                            "agentRunning": agent_running,
                            "agentPort": agent_port,
                            "fingerprint": (svc1.cfg.get_fingerprint)(),
                            "servers": (svc1.cfg.get_local_servers)().into_iter().take(6).collect::<Vec<_>>(),
                        });
                        if let Ok(bytes) = serde_json::to_vec(&packet) {
                            let _ = sock.send_to(&bytes, SocketAddr::from(([255, 255, 255, 255], BEACON_PORT))).await;
                        }
                    }
                    res = sock.recv_from(&mut buf) => {
                        if let Ok((len, src)) = res {
                            svc1.handle_beacon(&buf[..len], &src.ip().to_string());
                        }
                    }
                }
            }
        }));

        // Task 2: Minecraft LAN multicast listener
        let svc2 = self.clone();
        tasks.push(tokio::spawn(async move {
            let Ok(std_sock) = StdUdpSocket::bind(SocketAddr::from(([0, 0, 0, 0], MC_MULTICAST_PORT))) else {
                return;
            };
            let _ = std_sock.set_nonblocking(true);
            let _ = std_sock.join_multicast_v4(&MC_MULTICAST_ADDR, &Ipv4Addr::UNSPECIFIED);
            let Ok(sock) = UdpSocket::from_std(std_sock) else {
                return;
            };
            if let Ok(mut st) = svc2.state.lock() {
                st.mc_lan_listening = true;
            }
            svc2.emit_update();

            let mut buf = [0u8; 2048];
            while let Ok((len, src)) = sock.recv_from(&mut buf).await {
                let text = String::from_utf8_lossy(&buf[..len]);
                let Some((motd, port)) = parse_minecraft_lan_packet(&text) else {
                    continue;
                };
                let ip = src.ip().to_string();
                let key = format!("{ip}:{port}");
                let should_ping = if let Ok(mut st) = svc2.state.lock() {
                    if !st.mc_lan_servers.contains_key(&key) && st.mc_lan_servers.len() >= MAX_PEERS {
                        false
                    } else {
                        let name = if motd.is_empty() {
                            format!("Minecraft LAN ({ip})")
                        } else {
                            motd.clone()
                        };
                        let entry = LanDiscoveredServer {
                            key: key.clone(),
                            source: "mc-lan".to_string(),
                            host: ip.clone(),
                            port,
                            name,
                            adapter: AdapterKind::Minecraft,
                            state: ServerLifecycleState::Online,
                            version: None,
                            motd: Some(motd),
                            player_count: None,
                            max_players: None,
                            latency_ms: None,
                            host_label: None,
                            last_seen_at: iso_now(),
                        };
                        let prev_old = st
                            .mc_lan_servers
                            .get(&key)
                            .map(|(_, t)| t.elapsed() > Duration::from_secs(4))
                            .unwrap_or(true);
                        st.mc_lan_servers.insert(key.clone(), (entry, Instant::now()));
                        prev_old
                    }
                } else {
                    false
                };
                if should_ping {
                    let s_clone = svc2.clone();
                    tokio::spawn(async move {
                        let res = ping_minecraft_server(&ip, port, 2500, true).await;
                        if res.reachable {
                            if let Ok(mut st) = s_clone.state.lock() {
                                if let Some((cur, _)) = st.mc_lan_servers.get_mut(&key) {
                                    cur.version = res.version.or(cur.version.take());
                                    cur.motd = res.motd.or(cur.motd.take());
                                    cur.player_count = res.player_count;
                                    cur.max_players = res.max_players;
                                    cur.latency_ms = res.latency_ms;
                                }
                            }
                            s_clone.emit_update();
                        }
                    });
                }
            }
        }));
    }

    pub fn stop(&self) {
        if let Ok(mut tasks) = self.tasks.lock() {
            for h in tasks.drain(..) {
                h.abort();
            }
        }
        if let Ok(mut st) = self.state.lock() {
            st.broadcast_active = false;
            st.mc_lan_listening = false;
        }
    }

    fn handle_beacon(&self, data: &[u8], sender_ip: &str) {
        let Ok(val) = serde_json::from_slice::<serde_json::Value>(data) else {
            return;
        };
        if val.get("magic").and_then(|v| v.as_str()) != Some("GSM_LAN_V1") {
            return;
        }
        let Some(nid) = val.get("nodeId").and_then(|v| v.as_str()) else {
            return;
        };
        if nid.is_empty() || nid == self.node_id {
            return;
        }
        let agent_port = val
            .get("agentPort")
            .and_then(|v| v.as_u64())
            .and_then(|p| if (1..=65535).contains(&p) { Some(p as u16) } else { None })
            .unwrap_or(3456);
        let servers: Vec<LanPeerServerSummary> = val
            .get("servers")
            .and_then(|v| serde_json::from_value::<Vec<LanPeerServerSummary>>(v.clone()).ok())
            .unwrap_or_default()
            .into_iter()
            .take(6)
            .collect();

        let peer = LanPeerNode {
            node_id: nid.to_string(),
            hostname: val
                .get("hostname")
                .and_then(|v| v.as_str())
                .unwrap_or(sender_ip)
                .to_string(),
            ip: sender_ip.to_string(),
            role: if val.get("role").and_then(|v| v.as_str()) == Some("master") {
                "master".to_string()
            } else {
                "agent".to_string()
            },
            app_version: val
                .get("appVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            agent_running: val
                .get("agentRunning")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            agent_port,
            fingerprint: val
                .get("fingerprint")
                .and_then(|v| v.as_str())
                .map(|s| s.chars().take(32).collect()),
            peer_latency_ms: None,
            servers,
            last_seen_at: iso_now(),
        };

        if let Ok(mut st) = self.state.lock() {
            if !st.peers.contains_key(nid) && st.peers.len() >= MAX_PEERS {
                return;
            }
            let prev_lat = st.peers.get(nid).and_then(|(p, _)| p.peer_latency_ms);
            let mut p = peer;
            p.peer_latency_ms = prev_lat;
            st.peers.insert(nid.to_string(), (p, Instant::now()));
        }
        self.emit_update();
    }

    pub async fn probe_host(&self, host: &str, port: u16) -> serde_json::Value {
        let ping = fetch_remote_agent_ping(host, port).await;
        if ping.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            return ping;
        }
        let mc = ping_minecraft_server(host, port, 1500, false).await;
        if mc.reachable {
            return serde_json::json!({
                "ok": true,
                "kind": "minecraft",
                "host": host,
                "port": port,
                "version": mc.version,
                "motd": mc.motd,
                "playerCount": mc.player_count,
                "maxPlayers": mc.max_players,
                "latencyMs": mc.latency_ms,
            });
        }
        let tcp = probe_tcp_port(host, port, 1200).await;
        serde_json::json!({
            "ok": tcp.reachable,
            "kind": if tcp.reachable { "tcp" } else { "offline" },
            "host": host,
            "port": port,
            "latencyMs": tcp.latency_ms,
        })
    }

    pub async fn scan_subnet(&self, ports: Option<Vec<u16>>) -> LanDiscoverySnapshot {
        if let Ok(mut st) = self.state.lock() {
            st.scanning = true;
        }
        self.emit_update();

        let target_ports = ports.unwrap_or_else(|| vec![25565, 3456]);
        let ips = get_local_ipv4_addresses();
        let Some(primary_ip) = ips.first() else {
            if let Ok(mut st) = self.state.lock() {
                st.scanning = false;
                st.last_scan_at = Some(iso_now());
            }
            self.emit_update();
            return self.get_snapshot();
        };
        let octets: Vec<&str> = primary_ip.split('.').collect();
        if octets.len() != 4 {
            if let Ok(mut st) = self.state.lock() {
                st.scanning = false;
                st.last_scan_at = Some(iso_now());
            }
            self.emit_update();
            return self.get_snapshot();
        }
        let prefix = format!("{}.{}.{}.", octets[0], octets[1], octets[2]);
        let sem = Arc::new(tokio::sync::Semaphore::new(48));
        let mut handles = Vec::new();
        for host_last in 1u8..=254u8 {
            let ip = format!("{prefix}{host_last}");
            if ip == *primary_ip {
                continue;
            }
            for &port in &target_ports {
                let permit_sem = sem.clone();
                let ip_c = ip.clone();
                handles.push(tokio::spawn(async move {
                    let Ok(_p) = permit_sem.acquire().await else {
                        return None;
                    };
                    let tcp = probe_tcp_port(&ip_c, port, 350).await;
                    if !tcp.reachable {
                        return None;
                    }
                    let ping = fetch_remote_agent_ping(&ip_c, port).await;
                    if ping.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                        return Some(LanDiscoveredServer {
                            key: format!("scan-agent:{ip_c}:{port}"),
                            source: "gsm-peer".to_string(),
                            host: ip_c.clone(),
                            port,
                            name: ping
                                .get("hostname")
                                .and_then(|v| v.as_str())
                                .unwrap_or(&ip_c)
                                .to_string(),
                            adapter: AdapterKind::Generic,
                            state: ServerLifecycleState::Online,
                            version: ping
                                .get("appVersion")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                            motd: Some("GSM Agent".to_string()),
                            player_count: None,
                            max_players: None,
                            latency_ms: ping.get("latencyMs").and_then(|v| v.as_u64()),
                            host_label: ping
                                .get("hostname")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                            last_seen_at: iso_now(),
                        });
                    }
                    let mc = ping_minecraft_server(&ip_c, port, 1000, false).await;
                    if mc.reachable {
                        return Some(LanDiscoveredServer {
                            key: format!("scan-mc:{ip_c}:{port}"),
                            source: "subnet-scan".to_string(),
                            host: ip_c.clone(),
                            port,
                            name: mc.motd.clone().unwrap_or_else(|| format!("MC ({ip_c})")),
                            adapter: AdapterKind::Minecraft,
                            state: ServerLifecycleState::Online,
                            version: mc.version,
                            motd: mc.motd,
                            player_count: mc.player_count,
                            max_players: mc.max_players,
                            latency_ms: mc.latency_ms,
                            host_label: None,
                            last_seen_at: iso_now(),
                        });
                    }
                    None
                }));
            }
        }
        let mut found = Vec::new();
        for h in handles {
            if let Ok(Some(item)) = h.await {
                found.push(item);
            }
        }
        if let Ok(mut st) = self.state.lock() {
            st.subnet_servers.clear();
            for item in found {
                st.subnet_servers
                    .insert(item.key.clone(), (item, Instant::now()));
            }
            st.scanning = false;
            st.last_scan_at = Some(iso_now());
        }
        self.emit_update();
        self.get_snapshot()
    }
}

/// Read-only LAN discovery ping trying HTTP first and falling back to self-signed HTTPS.
pub async fn fetch_remote_agent_ping(host: &str, port: u16) -> serde_json::Value {
    let url_host = format_host_for_url(host);
    let start = Instant::now();

    let parse_ping = |v: serde_json::Value, elapsed: u64| -> Option<serde_json::Value> {
        if v.get("ok").and_then(|x| x.as_bool()) == Some(true)
            && v.get("protocol").and_then(|x| x.as_str()) == Some("gsm-agent-v1")
        {
            Some(serde_json::json!({
                "ok": true,
                "latencyMs": elapsed.max(1),
                "hostname": v.get("hostname").and_then(|x| x.as_str()),
                "role": v.get("role").and_then(|x| x.as_str()).unwrap_or("agent"),
                "appVersion": v.get("appVersion").and_then(|x| x.as_str()),
                "fingerprint": v.get("fingerprint").and_then(|x| x.as_str()),
                "tlsEnabled": v.get("tlsEnabled").and_then(|x| x.as_bool()).unwrap_or(false),
                "tlsFingerprint": v.get("tlsFingerprint").and_then(|x| x.as_str()),
            }))
        } else {
            None
        }
    };

    if let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_millis(1500))
        .build()
    {
        if let Ok(resp) = client
            .get(format!("http://{url_host}:{port}/api/v1/agent/ping"))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<serde_json::Value>().await {
                    if let Some(parsed) = parse_ping(v, start.elapsed().as_millis() as u64) {
                        return parsed;
                    }
                }
            }
        }
    }

    if let Ok(tls_client) = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(Duration::from_millis(1500))
        .build()
    {
        if let Ok(resp) = tls_client
            .get(format!("https://{url_host}:{port}/api/v1/agent/ping"))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<serde_json::Value>().await {
                    if let Some(parsed) = parse_ping(v, start.elapsed().as_millis() as u64) {
                        return parsed;
                    }
                }
            }
        }
    }

    serde_json::json!({ "ok": false })
}
