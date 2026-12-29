use crate::network_probe::{is_local_host, probe_udp_port_local, sleep_abortable};
use async_trait::async_trait;
use base64::Engine;
use gsm_core::{
    format_host_for_url, normalize_host_input, strip_host_port, AdapterKind, CommandChannel,
    ConsoleSignal, GameAdapter, LaunchSpec, PlayerInfo, ProbeResult, ServerProfile,
    ShutdownRequest,
};
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

static FATAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)Fatal error|Unhandled Exception").expect("regex"));

struct RestConfig {
    base_url: String,
    auth_header: String,
}

pub struct PalworldAdapter;

impl PalworldAdapter {
    fn get_rest_config(profile: &ServerProfile, channel: &dyn CommandChannel) -> Option<RestConfig> {
        let opts = profile
            .adapter_options
            .get("restApi")
            .and_then(|v| v.as_object())?;
        let secret_ref = opts
            .get("passwordSecretRef")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if secret_ref.is_empty() {
            return None;
        }
        let password = channel.get_secret(secret_ref)?;
        if password.is_empty() {
            return None;
        }
        let raw_host = opts
            .get("host")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&profile.network.host);
        let norm = normalize_host_input(raw_host, true).unwrap_or_else(|_| "127.0.0.1".to_string());
        let host = strip_host_port(&norm);
        let host = if host.is_empty() { "127.0.0.1" } else { &host };
        let port = opts
            .get("port")
            .and_then(|v| v.as_u64())
            .map(|n| n as u16)
            .unwrap_or(8212);
        let user = opts
            .get("user")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("admin");
        let token = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
        Some(RestConfig {
            base_url: format!("http://{}:{port}/v1/api", format_host_for_url(host)),
            auth_header: format!("Basic {token}"),
        })
    }

    fn require_rest_config(
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> anyhow::Result<RestConfig> {
        Self::get_rest_config(profile, channel).ok_or_else(|| {
            anyhow::anyhow!("尚未設定 Palworld REST API 或 .env 密碼，無法執行管理指令")
        })
    }

    async fn pal_fetch(
        rest: &RestConfig,
        endpoint: &str,
        method: reqwest::Method,
        body: Option<serde_json::Value>,
    ) -> anyhow::Result<serde_json::Value> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()?;
        let mut req = client
            .request(method, format!("{}{endpoint}", rest.base_url))
            .header("Authorization", &rest.auth_header)
            .header("Content-Type", "application/json");
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await?;
        let status = resp.status();
        if !status.is_success() {
            anyhow::bail!("Palworld REST API 回傳 HTTP {status}");
        }
        let text = resp.text().await.unwrap_or_default();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Ok(serde_json::json!({}));
        }
        Ok(serde_json::from_str(trimmed).unwrap_or_else(|_| serde_json::json!({ "raw": trimmed })))
    }
}

#[async_trait]
impl GameAdapter for PalworldAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Palworld
    }

    fn build_launch_spec(&self, profile: &ServerProfile) -> LaunchSpec {
        LaunchSpec {
            command: profile.launch.executable.clone(),
            args: profile.launch.args.clone(),
            cwd: profile.launch.working_dir.clone(),
            env: HashMap::new(),
        }
    }

    fn parse_console_line(&self, _profile: &ServerProfile, line: &str) -> ConsoleSignal {
        if FATAL_RE.is_match(line) {
            ConsoleSignal::Fatal {
                detail: line.to_string(),
            }
        } else {
            ConsoleSignal::None
        }
    }

    async fn probe_status(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> ProbeResult {
        let start = Instant::now();
        let rest = Self::get_rest_config(profile, channel);
        let local = is_local_host(&profile.network.host);
        let mut udp_ok = false;

        if local {
            let port = if profile.network.port > 0 {
                profile.network.port
            } else {
                8211
            };
            udp_ok = probe_udp_port_local(port).await.reachable;
            if !udp_ok && rest.is_none() {
                return ProbeResult {
                    reachable: false,
                    ..Default::default()
                };
            }
            if rest.is_none() {
                return ProbeResult {
                    reachable: true,
                    latency_ms: Some(start.elapsed().as_millis().max(1) as u64),
                    player_count_known: Some(false),
                    ..Default::default()
                };
            }
        } else if rest.is_none() {
            return ProbeResult {
                reachable: false,
                error: Some("remote_udp_requires_rest_api".to_string()),
                ..Default::default()
            };
        }

        let rest = rest.unwrap();
        let res = tokio::try_join!(
            Self::pal_fetch(&rest, "/info", reqwest::Method::GET, None),
            Self::pal_fetch(&rest, "/players", reqwest::Method::GET, None),
        );
        match res {
            Ok((info, players_data)) => {
                let players: Vec<PlayerInfo> = players_data
                    .get("players")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|p| {
                                let name = p.get("name")?.as_str()?;
                                if name.is_empty() {
                                    return None;
                                }
                                Some(PlayerInfo {
                                    name: name.to_string(),
                                    id: None,
                                    level: p.get("level").and_then(|v| v.as_u64()).map(|n| n as u32),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let count = players.len();
                ProbeResult {
                    reachable: true,
                    motd: info
                        .get("servername")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    version: info
                        .get("version")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    players: Some(players),
                    player_count: Some(count),
                    player_count_known: Some(true),
                    latency_ms: Some(start.elapsed().as_millis().max(1) as u64),
                    ..Default::default()
                }
            }
            Err(err) => {
                if local && udp_ok {
                    ProbeResult {
                        reachable: true,
                        latency_ms: Some(start.elapsed().as_millis().max(1) as u64),
                        player_count_known: Some(false),
                        ..Default::default()
                    }
                } else {
                    ProbeResult {
                        reachable: false,
                        error: Some(err.to_string()),
                        ..Default::default()
                    }
                }
            }
        }
    }

    async fn send_command(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        command: &str,
    ) -> anyhow::Result<()> {
        let rest = Self::require_rest_config(profile, channel)?;
        let clean = command.replace(['\r', '\n'], " ").trim().to_string();
        if let Some(msg) = clean
            .strip_prefix("announce ")
            .or_else(|| clean.strip_prefix("say "))
        {
            return self.broadcast(profile, channel, msg).await;
        }
        if clean == "save" {
            return self.save_world(profile, channel).await;
        }
        if let Some(arg) = clean.strip_prefix("kick ") {
            let mut parts = arg.trim().split_whitespace();
            let userid = parts.next().unwrap_or("");
            let msg = parts.collect::<Vec<_>>().join(" ");
            Self::pal_fetch(
                &rest,
                "/kick",
                reqwest::Method::POST,
                Some(serde_json::json!({
                    "userid": userid,
                    "message": if msg.is_empty() { "Kicked by admin".to_string() } else { msg },
                })),
            )
            .await?;
            return Ok(());
        }
        if let Some(arg) = clean.strip_prefix("ban ") {
            let mut parts = arg.trim().split_whitespace();
            let userid = parts.next().unwrap_or("");
            let msg = parts.collect::<Vec<_>>().join(" ");
            Self::pal_fetch(
                &rest,
                "/ban",
                reqwest::Method::POST,
                Some(serde_json::json!({
                    "userid": userid,
                    "message": if msg.is_empty() { "Banned by admin".to_string() } else { msg },
                })),
            )
            .await?;
            return Ok(());
        }
        if let Some(arg) = clean
            .strip_prefix("unban ")
            .or_else(|| clean.strip_prefix("pardon "))
        {
            Self::pal_fetch(
                &rest,
                "/unban",
                reqwest::Method::POST,
                Some(serde_json::json!({ "userid": arg.trim() })),
            )
            .await?;
            return Ok(());
        }
        anyhow::bail!("Palworld REST API 不支援此指令：{clean}（支援：announce/say、save、kick、ban、unban）")
    }

    async fn broadcast(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        message: &str,
    ) -> anyhow::Result<()> {
        let rest = Self::require_rest_config(profile, channel)?;
        Self::pal_fetch(
            &rest,
            "/announce",
            reqwest::Method::POST,
            Some(serde_json::json!({ "message": message })),
        )
        .await?;
        Ok(())
    }

    async fn save_world(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> anyhow::Result<()> {
        let rest = Self::require_rest_config(profile, channel)?;
        Self::pal_fetch(&rest, "/save", reqwest::Method::POST, Some(serde_json::json!({}))).await?;
        Ok(())
    }

    async fn graceful_shutdown(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        request: ShutdownRequest,
    ) -> anyhow::Result<()> {
        let rest = Self::require_rest_config(profile, channel)?;
        let wait_sec = request.countdown_sec.max(1);
        Self::pal_fetch(
            &rest,
            "/shutdown",
            reqwest::Method::POST,
            Some(serde_json::json!({
                "waittime": wait_sec,
                "message": request.message,
            })),
        )
        .await?;
        if request.countdown_sec > 0 {
            let _ = sleep_abortable(Duration::from_secs(wait_sec), &request.cancel_token).await;
        }
        Ok(())
    }
}
