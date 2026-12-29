use crate::minecraft::mc_ping::ping_minecraft_server;
use crate::minecraft::rcon_client::send_rcon_command;
use crate::network_probe::sleep_abortable;
use async_trait::async_trait;
use gsm_core::{
    normalize_host_input, strip_host_port, AdapterKind, CommandChannel, ConsoleSignal, GameAdapter,
    LaunchSpec, ProbeResult, ServerProfile, ShutdownRequest,
};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

static DEFAULT_READY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)Done \([^)]+\)! For help, type "help""#).expect("regex"));
static LISTENING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)Starting Minecraft server on \S*:(\d{1,5})\b").expect("regex"));
static JOIN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r":\s+([A-Za-z0-9_]{2,20})\s+joined the game\b").expect("regex"));
static LEAVE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r":\s+([A-Za-z0-9_]{2,20})\s+left the game\b").expect("regex"));
static SAVED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bSaved the (game|world)\b").expect("regex"));
static FATAL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(Encountered an unexpected exception|OutOfMemoryError|Crash report saved to)\b")
        .expect("regex")
});

fn read_mc_network_from_props(working_dir: &str) -> (Option<u16>, Option<String>) {
    if working_dir.trim().is_empty() {
        return (None, None);
    }
    let fp = Path::new(working_dir).join("server.properties");
    let Ok(content) = fs::read_to_string(fp) else {
        return (None, None);
    };
    let mut port = None;
    let mut ip = None;
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with('!') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        if key == "server-port" {
            if let Ok(p) = val.parse::<u16>() {
                if p >= 1 {
                    port = Some(p);
                }
            }
        } else if key == "server-ip" && !val.is_empty() && !matches!(val, "0.0.0.0" | "*" | "::") {
            ip = Some(val.to_string());
        }
    }
    (port, ip)
}

pub fn detect_minecraft_version_from_disk(working_dir: &str) -> Option<String> {
    if working_dir.trim().is_empty() || !Path::new(working_dir).exists() {
        return None;
    }
    let latest_log = Path::new(working_dir).join("logs").join("latest.log");
    if let Ok(mut f) = File::open(&latest_log) {
        let mut buf = vec![0u8; 16 * 1024];
        if let Ok(n) = f.read(&mut buf) {
            let head = String::from_utf8_lossy(&buf[..n]);
            let checks = [
                (r"(?i)Loading Minecraft\s+([\d.]+(?:-[\w.]+)?)\s+with Fabric Loader", "Fabric"),
                (r"(?i)Loading Minecraft\s+([\d.]+(?:-[\w.]+)?)\s+with Quilt Loader", "Quilt"),
                (r"(?i)NeoForge[^\r\n]*?(?:for Minecraft|mcVersion=?)\s*([\d.]+)", "NeoForge"),
                (r"(?i)Forge(?: Mod Loader)?[^\r\n]*?(?:Minecraft|mcVersion=?)\s*([\d.]+)", "Forge"),
            ];
            for (pat, label) in checks {
                if let Ok(re) = Regex::new(pat) {
                    if let Some(c) = re.captures(&head) {
                        return Some(format!("{label} {}", &c[1]));
                    }
                }
            }
            if let Ok(re) = Regex::new(r"(?i)Starting minecraft server version\s+([\d.]+)") {
                if let Some(c) = re.captures(&head) {
                    let ver = &c[1];
                    let lower = head.to_ascii_lowercase();
                    let flavor = if lower.contains("purpur") {
                        "Purpur"
                    } else if lower.contains("paper") {
                        "Paper"
                    } else if lower.contains("spigot") {
                        "Spigot"
                    } else if lower.contains("neoforge") {
                        "NeoForge"
                    } else if lower.contains("forge") {
                        "Forge"
                    } else if lower.contains("fabric") {
                        "Fabric"
                    } else {
                        "Java"
                    };
                    return Some(format!("{flavor} {ver}"));
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(working_dir) {
        let mut has_server_jar = false;
        for e in entries.filter_map(|e| e.ok()) {
            let name = e.file_name().to_string_lossy().to_ascii_lowercase();
            if !name.ends_with(".jar") {
                continue;
            }
            if name.contains("fabric") {
                return Some("Fabric".into());
            } else if name.contains("neoforge") {
                return Some("NeoForge".into());
            } else if name.contains("forge") {
                return Some("Forge".into());
            } else if name.contains("paper") {
                return Some("Paper".into());
            } else if name.contains("purpur") {
                return Some("Purpur".into());
            } else if name.contains("spigot") {
                return Some("Spigot".into());
            } else if name.contains("quilt") {
                return Some("Quilt".into());
            } else if name == "server.jar" {
                has_server_jar = true;
            }
        }
        if has_server_jar {
            return Some("Minecraft Java".into());
        }
    }
    None
}

pub struct MinecraftAdapter;

#[async_trait]
impl GameAdapter for MinecraftAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Minecraft
    }

    fn detect_installed_version(&self, profile: &ServerProfile) -> Option<String> {
        detect_minecraft_version_from_disk(&profile.launch.working_dir)
    }

    fn build_launch_spec(&self, profile: &ServerProfile) -> LaunchSpec {
        let command = if profile.launch.executable.trim().is_empty() {
            "java".to_string()
        } else {
            profile.launch.executable.clone()
        };
        let cmd_base = command
            .rsplit(['\\', '/'])
            .next()
            .unwrap_or(&command)
            .to_ascii_lowercase();
        let is_java = profile.launch.executable.trim().is_empty()
            || matches!(cmd_base.as_str(), "java" | "javaw" | "java.exe" | "javaw.exe");

        let mut args = if !profile.launch.args.is_empty() {
            profile.launch.args.clone()
        } else if is_java {
            vec!["-jar".into(), "server.jar".into(), "nogui".into()]
        } else {
            Vec::new()
        };

        if is_java {
            if let Some(jar_idx) = args.iter().position(|a| a == "-jar") {
                let flags = [
                    "-Dfile.encoding=UTF-8",
                    "-Dstdout.encoding=UTF-8",
                    "-Dstderr.encoding=UTF-8",
                ];
                let mut inject = Vec::new();
                for flag in flags {
                    let prefix = flag.split('=').next().unwrap();
                    if !args.iter().any(|a| a.starts_with(prefix)) {
                        inject.push(flag.to_string());
                    }
                }
                for (offset, f) in inject.into_iter().enumerate() {
                    args.insert(jar_idx + offset, f);
                }
            }
        }

        LaunchSpec {
            command,
            args,
            cwd: profile.launch.working_dir.clone(),
            env: HashMap::new(),
        }
    }

    fn parse_console_line(&self, profile: &ServerProfile, line: &str) -> ConsoleSignal {
        let custom_ready = profile
            .adapter_options
            .get("readyPattern")
            .and_then(|v| v.as_str())
            .and_then(|p| Regex::new(&format!("(?i){p}")).ok());
        if custom_ready
            .as_ref()
            .unwrap_or(&DEFAULT_READY_RE)
            .is_match(line)
        {
            return ConsoleSignal::Ready;
        }
        if let Some(c) = LISTENING_RE.captures(line) {
            if let Ok(port) = c[1].parse::<u16>() {
                if port >= 1 {
                    return ConsoleSignal::Listening { port };
                }
            }
        }
        if SAVED_RE.is_match(line) {
            return ConsoleSignal::Saved;
        }
        if let Some(c) = JOIN_RE.captures(line) {
            return ConsoleSignal::PlayerJoin {
                player_name: c[1].to_string(),
            };
        }
        if let Some(c) = LEAVE_RE.captures(line) {
            return ConsoleSignal::PlayerLeave {
                player_name: c[1].to_string(),
            };
        }
        if FATAL_RE.is_match(line) {
            return ConsoleSignal::Fatal {
                detail: line.to_string(),
            };
        }
        ConsoleSignal::None
    }

    async fn probe_status(
        &self,
        profile: &ServerProfile,
        _channel: &dyn CommandChannel,
    ) -> ProbeResult {
        let cfg_host = if profile.network.host.trim().is_empty() {
            "127.0.0.1"
        } else {
            profile.network.host.trim()
        };
        let cfg_port = if profile.network.port > 0 {
            profile.network.port
        } else {
            25565
        };

        let mut candidates: Vec<(String, u16)> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut add = |h: &str, p: u16| {
            let clean = if h.trim().is_empty() {
                "127.0.0.1"
            } else {
                h.trim()
            };
            if p == 0 {
                return;
            }
            let key = format!("{}:{p}", clean.to_ascii_lowercase());
            if seen.insert(key) {
                candidates.push((clean.to_string(), p));
            }
        };

        add(cfg_host, cfg_port);
        let (props_port, props_ip) = read_mc_network_from_props(&profile.launch.working_dir);
        if let Some(ref ip) = props_ip {
            add(ip, props_port.unwrap_or(cfg_port));
        }
        if let Some(pp) = props_port {
            if pp != cfg_port || props_ip.is_some() {
                add(props_ip.as_deref().unwrap_or(cfg_host), pp);
                add("127.0.0.1", pp);
            }
        }
        if !profile.launch.working_dir.trim().is_empty()
            && Path::new(&profile.launch.working_dir).exists()
        {
            add("127.0.0.1", cfg_port);
            if let Some(pp) = props_port {
                add("127.0.0.1", pp);
            }
        }

        let mut last_error = None;
        for (idx, (h, p)) in candidates.iter().enumerate() {
            let timeout = if idx == 0 { 3500 } else { 1200 };
            let res = ping_minecraft_server(h, *p, timeout, true).await;
            if res.reachable {
                return ProbeResult {
                    resolved_port: res.resolved_port.or(Some(*p)),
                    ..res
                };
            }
            if res.error.is_some() {
                last_error = res.error;
            }
        }

        ProbeResult {
            reachable: false,
            error: last_error,
            ..Default::default()
        }
    }

    async fn send_command(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        command: &str,
    ) -> anyhow::Result<()> {
        let clean = command
            .replace(['\r', '\n'], " ")
            .trim_start_matches('/')
            .trim()
            .to_string();
        if clean.is_empty() {
            return Ok(());
        }
        if channel.write_stdin(&clean) {
            return Ok(());
        }
        if let Some(rcon) = profile.adapter_options.get("rcon").and_then(|v| v.as_object()) {
            if rcon.get("enabled").and_then(|v| v.as_bool()) == Some(true) {
                let secret_ref = rcon
                    .get("passwordSecretRef")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let password = if secret_ref.is_empty() {
                    None
                } else {
                    channel.get_secret(secret_ref)
                };
                let Some(pw) = password else {
                    anyhow::bail!(
                        "已啟用 RCON 但未在 .env 找到密碼 ({})",
                        if secret_ref.is_empty() { "未設定" } else { secret_ref }
                    );
                };
                let raw_host = normalize_host_input(&profile.network.host, true)
                    .unwrap_or_else(|_| "127.0.0.1".to_string());
                let host = strip_host_port(&raw_host);
                let port = rcon
                    .get("port")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u16)
                    .unwrap_or(25575);
                send_rcon_command(
                    if host.is_empty() { "127.0.0.1" } else { &host },
                    port,
                    &pw,
                    &clean,
                    5000,
                )
                .await?;
                return Ok(());
            }
        }
        anyhow::bail!("伺服器未由本程式託管啟動，且未啟用 RCON，無法送出控制台指令")
    }

    async fn broadcast(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        message: &str,
    ) -> anyhow::Result<()> {
        self.send_command(profile, channel, &format!("say {message}"))
            .await
    }

    async fn save_world(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> anyhow::Result<()> {
        self.send_command(profile, channel, "save-all flush").await
    }

    async fn graceful_shutdown(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        request: ShutdownRequest,
    ) -> anyhow::Result<()> {
        if request.cancel_token.is_cancelled() {
            return Ok(());
        }
        let action_label = if request.is_restart { "重啟" } else { "關閉" };
        if request.countdown_sec > 0 {
            if let Err(e) = self
                .broadcast(
                    profile,
                    channel,
                    &format!(
                        "[系統通知] {}（{} 秒後{action_label}）",
                        request.message, request.countdown_sec
                    ),
                )
                .await
            {
                if request.cancel_token.is_cancelled() {
                    return Ok(());
                }
                return Err(e);
            }
            let checkpoints: Vec<u64> = [60u64, 30, 10, 5]
                .into_iter()
                .filter(|s| *s < request.countdown_sec)
                .collect();
            let mut remaining = request.countdown_sec;
            for mark in checkpoints {
                if !sleep_abortable(Duration::from_secs(remaining - mark), &request.cancel_token)
                    .await
                {
                    return Ok(());
                }
                remaining = mark;
                if let Err(e) = self
                    .broadcast(
                        profile,
                        channel,
                        &format!("[系統通知] 距離伺服器{action_label}還剩 {remaining} 秒！"),
                    )
                    .await
                {
                    if request.cancel_token.is_cancelled() {
                        return Ok(());
                    }
                    return Err(e);
                }
            }
            if remaining > 0
                && !sleep_abortable(Duration::from_secs(remaining), &request.cancel_token).await
            {
                return Ok(());
            }
        }
        if request.cancel_token.is_cancelled() {
            return Ok(());
        }
        if let Err(e) = self
            .broadcast(
                profile,
                channel,
                &format!("[系統通知] 正在保存世界並安全{action_label}..."),
            )
            .await
        {
            if request.cancel_token.is_cancelled() {
                return Ok(());
            }
            return Err(e);
        }
        if let Err(e) = self.save_world(profile, channel).await {
            if request.cancel_token.is_cancelled() {
                return Ok(());
            }
            return Err(e);
        }
        if !sleep_abortable(Duration::from_millis(2500), &request.cancel_token).await {
            return Ok(());
        }
        if let Err(e) = self.send_command(profile, channel, "stop").await {
            if request.cancel_token.is_cancelled() {
                return Ok(());
            }
            return Err(e);
        }
        Ok(())
    }

    async fn before_backup(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> anyhow::Result<()> {
        self.broadcast(profile, channel, "[系統備份] 正在備份世界資料，可能會有短暫卡頓...")
            .await?;
        self.send_command(profile, channel, "save-off").await?;
        self.send_command(profile, channel, "save-all flush").await?;
        tokio::time::sleep(Duration::from_millis(2500)).await;
        Ok(())
    }

    async fn after_backup(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> anyhow::Result<()> {
        self.send_command(profile, channel, "save-on").await?;
        self.broadcast(profile, channel, "[系統備份] 世界備份已完成！")
            .await?;
        Ok(())
    }
}
