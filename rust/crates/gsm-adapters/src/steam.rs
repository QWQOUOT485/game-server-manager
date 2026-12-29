use crate::network_probe::{is_local_host, probe_tcp_port, probe_udp_port_local, sleep_abortable};
use async_trait::async_trait;
use gsm_core::{
    AdapterKind, CommandChannel, ConsoleSignal, GameAdapter, LaunchSpec, NetworkProtocol,
    ProbeResult, ServerProfile, ShutdownRequest,
};
use regex::Regex;
use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

pub struct SteamAdapterSpec {
    pub kind: AdapterKind,
    pub default_protocol: NetworkProtocol,
    pub ready_patterns: Vec<Regex>,
    pub join_patterns: Vec<Regex>,
    pub leave_patterns: Vec<Regex>,
    pub save_command: &'static str,
    pub stop_command: &'static str,
    pub broadcast_prefix: &'static str,
}

pub struct ConfigurableSteamAdapter {
    spec: SteamAdapterSpec,
}

impl ConfigurableSteamAdapter {
    pub fn new(spec: SteamAdapterSpec) -> Self {
        Self { spec }
    }

    fn parse_base(&self, line: &str) -> ConsoleSignal {
        for re in &self.spec.ready_patterns {
            if re.is_match(line) {
                return ConsoleSignal::Ready;
            }
        }
        for re in &self.spec.join_patterns {
            if let Some(c) = re.captures(line) {
                let name = c[1].trim();
                if !name.is_empty() {
                    return ConsoleSignal::PlayerJoin {
                        player_name: name.to_string(),
                    };
                }
            }
        }
        for re in &self.spec.leave_patterns {
            if let Some(c) = re.captures(line) {
                let name = c[1].trim();
                if !name.is_empty() {
                    return ConsoleSignal::PlayerLeave {
                        player_name: name.to_string(),
                    };
                }
            }
        }
        ConsoleSignal::None
    }
}

#[async_trait]
impl GameAdapter for ConfigurableSteamAdapter {
    fn kind(&self) -> AdapterKind {
        self.spec.kind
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
        self.parse_base(line)
    }

    async fn probe_status(
        &self,
        profile: &ServerProfile,
        _channel: &dyn CommandChannel,
    ) -> ProbeResult {
        if profile.network.protocol == NetworkProtocol::Udp {
            if !is_local_host(&profile.network.host) {
                return ProbeResult {
                    reachable: false,
                    error: Some("remote_udp_probe_unsupported".to_string()),
                    ..Default::default()
                };
            }
            return probe_udp_port_local(profile.network.port).await;
        }
        probe_tcp_port(&profile.network.host, profile.network.port, 2500).await
    }

    async fn send_command(
        &self,
        _profile: &ServerProfile,
        channel: &dyn CommandChannel,
        command: &str,
    ) -> anyhow::Result<()> {
        let clean = command.replace(['\r', '\n'], " ").trim().to_string();
        if clean.is_empty() {
            return Ok(());
        }
        if !channel.write_stdin(&clean) {
            anyhow::bail!("伺服器未由本程式託管，無法送出標準輸入指令");
        }
        Ok(())
    }

    async fn broadcast(
        &self,
        _profile: &ServerProfile,
        channel: &dyn CommandChannel,
        message: &str,
    ) -> anyhow::Result<()> {
        let mut clean = message.replace(['\r', '\n'], " ").trim().to_string();
        if clean.is_empty() {
            return Ok(());
        }
        // Prevent Factorio slash-command injection when broadcast_prefix is empty
        if self.spec.broadcast_prefix.is_empty() && clean.starts_with('/') {
            clean = format!("[公告] {clean}");
        }
        if !channel.write_stdin(&format!("{}{clean}", self.spec.broadcast_prefix)) {
            anyhow::bail!("伺服器未由本程式託管，無法送出廣播訊息");
        }
        Ok(())
    }

    async fn save_world(
        &self,
        _profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> anyhow::Result<()> {
        if !channel.write_stdin(self.spec.save_command) {
            anyhow::bail!("無法送出存檔指令：伺服器未由本程式託管");
        }
        Ok(())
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
        if request.countdown_sec > 0 {
            let notice = format!(
                "{} ({}s)",
                request.message.replace(['\r', '\n'], " ").trim(),
                request.countdown_sec
            );
            if let Err(e) = self.broadcast(profile, channel, &notice).await {
                if request.cancel_token.is_cancelled() {
                    return Ok(());
                }
                return Err(e);
            }
            if !sleep_abortable(
                Duration::from_secs(request.countdown_sec),
                &request.cancel_token,
            )
            .await
            {
                return Ok(());
            }
        }
        if request.cancel_token.is_cancelled() {
            return Ok(());
        }
        let _ = channel.write_stdin(self.spec.save_command);
        if !sleep_abortable(Duration::from_millis(1500), &request.cancel_token).await {
            return Ok(());
        }
        if request.cancel_token.is_cancelled() {
            return Ok(());
        }
        if !channel.write_stdin(self.spec.stop_command) && !request.cancel_token.is_cancelled() {
            anyhow::bail!("無法送出關服指令：伺服器未由本程式託管");
        }
        Ok(())
    }
}

pub struct TerrariaAdapter {
    inner: ConfigurableSteamAdapter,
}
impl Default for TerrariaAdapter {
    fn default() -> Self {
        Self::new()
    }
}
impl TerrariaAdapter {
    pub fn new() -> Self {
        Self {
            inner: ConfigurableSteamAdapter::new(SteamAdapterSpec {
                kind: AdapterKind::Terraria,
                default_protocol: NetworkProtocol::Tcp,
                ready_patterns: vec![
                    Regex::new(r"(?i)Listening on port \d+").unwrap(),
                    Regex::new(r"(?i)Type 'help' for a list of commands").unwrap(),
                ],
                join_patterns: vec![Regex::new(r"(?i)^(.+?) has joined\.$").unwrap()],
                leave_patterns: vec![Regex::new(r"(?i)^(.+?) has left\.$").unwrap()],
                save_command: "save",
                stop_command: "exit",
                broadcast_prefix: "say ",
            }),
        }
    }
}

#[async_trait]
impl GameAdapter for TerrariaAdapter {
    fn kind(&self) -> AdapterKind { self.inner.kind() }
    fn build_launch_spec(&self, p: &ServerProfile) -> LaunchSpec { self.inner.build_launch_spec(p) }
    fn parse_console_line(&self, p: &ServerProfile, l: &str) -> ConsoleSignal { self.inner.parse_console_line(p, l) }
    async fn probe_status(&self, p: &ServerProfile, c: &dyn CommandChannel) -> ProbeResult { self.inner.probe_status(p, c).await }
    async fn send_command(&self, p: &ServerProfile, c: &dyn CommandChannel, cmd: &str) -> anyhow::Result<()> { self.inner.send_command(p, c, cmd).await }
    async fn broadcast(&self, p: &ServerProfile, c: &dyn CommandChannel, msg: &str) -> anyhow::Result<()> { self.inner.broadcast(p, c, msg).await }
    async fn save_world(&self, p: &ServerProfile, c: &dyn CommandChannel) -> anyhow::Result<()> { self.inner.save_world(p, c).await }
    async fn graceful_shutdown(&self, p: &ServerProfile, c: &dyn CommandChannel, r: ShutdownRequest) -> anyhow::Result<()> { self.inner.graceful_shutdown(p, c, r).await }
}

static VH_CONN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)Got connection SteamID (\d+)").unwrap());
static VH_CLOSE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)Closing socket (\d+)").unwrap());
static VH_ZERO_ZDOID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)Got character ZDOID from .+? :\s*0:0\b").unwrap());

pub struct ValheimAdapter {
    inner: ConfigurableSteamAdapter,
    pending_steam_ids: Mutex<HashMap<String, VecDeque<String>>>,
    peer_to_char: Mutex<HashMap<String, HashMap<String, String>>>,
}
impl Default for ValheimAdapter {
    fn default() -> Self {
        Self::new()
    }
}
impl ValheimAdapter {
    pub fn new() -> Self {
        Self {
            inner: ConfigurableSteamAdapter::new(SteamAdapterSpec {
                kind: AdapterKind::Valheim,
                default_protocol: NetworkProtocol::Udp,
                ready_patterns: vec![
                    Regex::new(r"(?i)Game server connected").unwrap(),
                    Regex::new(r"(?i)DungeonDB Start").unwrap(),
                ],
                join_patterns: vec![Regex::new(r"(?i)Got character ZDOID from (.+?) :").unwrap()],
                leave_patterns: vec![Regex::new(r"(?i)Disconnected (.+?) :").unwrap()],
                save_command: "save",
                stop_command: "exit",
                broadcast_prefix: "say ",
            }),
            pending_steam_ids: Mutex::new(HashMap::new()),
            peer_to_char: Mutex::new(HashMap::new()),
        }
    }
}

#[async_trait]
impl GameAdapter for ValheimAdapter {
    fn kind(&self) -> AdapterKind { self.inner.kind() }
    fn build_launch_spec(&self, p: &ServerProfile) -> LaunchSpec { self.inner.build_launch_spec(p) }
    fn parse_console_line(&self, profile: &ServerProfile, line: &str) -> ConsoleSignal {
        if let Some(c) = VH_CONN_RE.captures(line) {
            if let Ok(mut m) = self.pending_steam_ids.lock() {
                let q = m.entry(profile.id.clone()).or_default();
                q.push_back(c[1].to_string());
                if q.len() > 50 {
                    q.pop_front();
                }
            }
            return ConsoleSignal::None;
        }
        if let Some(c) = VH_CLOSE_RE.captures(line) {
            let sid = &c[1];
            let left_name = self
                .peer_to_char
                .lock()
                .ok()
                .and_then(|mut m| m.get_mut(&profile.id).and_then(|pm| pm.remove(sid)));
            if let Ok(mut m) = self.pending_steam_ids.lock() {
                if let Some(q) = m.get_mut(&profile.id) {
                    q.retain(|x| x != sid);
                }
            }
            return match left_name {
                Some(player_name) => ConsoleSignal::PlayerLeave { player_name },
                None => ConsoleSignal::None,
            };
        }
        if VH_ZERO_ZDOID_RE.is_match(line) {
            return ConsoleSignal::None;
        }
        let sig = self.inner.parse_base(line);
        match &sig {
            ConsoleSignal::Ready => {
                if let Ok(mut m) = self.pending_steam_ids.lock() {
                    m.remove(&profile.id);
                }
                if let Ok(mut m) = self.peer_to_char.lock() {
                    m.remove(&profile.id);
                }
            }
            ConsoleSignal::PlayerJoin { player_name } => {
                let already_mapped = self
                    .peer_to_char
                    .lock()
                    .ok()
                    .and_then(|m| {
                        m.get(&profile.id)
                            .map(|pm| pm.values().any(|v| v == player_name))
                    })
                    .unwrap_or(false);
                if !already_mapped {
                    let sid = self
                        .pending_steam_ids
                        .lock()
                        .ok()
                        .and_then(|mut m| m.get_mut(&profile.id).and_then(|q| q.pop_front()));
                    if let Some(s) = sid {
                        if let Ok(mut m) = self.peer_to_char.lock() {
                            m.entry(profile.id.clone())
                                .or_default()
                                .insert(s, player_name.clone());
                        }
                    }
                }
            }
            _ => {}
        }
        sig
    }
    async fn probe_status(&self, p: &ServerProfile, c: &dyn CommandChannel) -> ProbeResult { self.inner.probe_status(p, c).await }
    async fn send_command(&self, p: &ServerProfile, c: &dyn CommandChannel, cmd: &str) -> anyhow::Result<()> { self.inner.send_command(p, c, cmd).await }
    async fn broadcast(&self, p: &ServerProfile, c: &dyn CommandChannel, msg: &str) -> anyhow::Result<()> { self.inner.broadcast(p, c, msg).await }
    async fn save_world(&self, p: &ServerProfile, c: &dyn CommandChannel) -> anyhow::Result<()> { self.inner.save_world(p, c).await }
    async fn graceful_shutdown(&self, p: &ServerProfile, c: &dyn CommandChannel, r: ShutdownRequest) -> anyhow::Result<()> { self.inner.graceful_shutdown(p, c, r).await }
}

macro_rules! wrap_steam_adapter {
    ($name:ident, $spec:expr) => {
        pub struct $name {
            inner: ConfigurableSteamAdapter,
        }
        impl Default for $name {
            fn default() -> Self { Self::new() }
        }
        impl $name {
            pub fn new() -> Self {
                Self { inner: ConfigurableSteamAdapter::new($spec) }
            }
        }
        #[async_trait]
        impl GameAdapter for $name {
            fn kind(&self) -> AdapterKind { self.inner.kind() }
            fn build_launch_spec(&self, p: &ServerProfile) -> LaunchSpec { self.inner.build_launch_spec(p) }
            fn parse_console_line(&self, p: &ServerProfile, l: &str) -> ConsoleSignal { self.inner.parse_console_line(p, l) }
            async fn probe_status(&self, p: &ServerProfile, c: &dyn CommandChannel) -> ProbeResult { self.inner.probe_status(p, c).await }
            async fn send_command(&self, p: &ServerProfile, c: &dyn CommandChannel, cmd: &str) -> anyhow::Result<()> { self.inner.send_command(p, c, cmd).await }
            async fn broadcast(&self, p: &ServerProfile, c: &dyn CommandChannel, msg: &str) -> anyhow::Result<()> { self.inner.broadcast(p, c, msg).await }
            async fn save_world(&self, p: &ServerProfile, c: &dyn CommandChannel) -> anyhow::Result<()> { self.inner.save_world(p, c).await }
            async fn graceful_shutdown(&self, p: &ServerProfile, c: &dyn CommandChannel, r: ShutdownRequest) -> anyhow::Result<()> { self.inner.graceful_shutdown(p, c, r).await }
        }
    };
}

wrap_steam_adapter!(
    SatisfactoryAdapter,
    SteamAdapterSpec {
        kind: AdapterKind::Satisfactory,
        default_protocol: NetworkProtocol::Udp,
        ready_patterns: vec![
            Regex::new(r"(?i)Server initialized").unwrap(),
            Regex::new(r"(?i)Game world loaded").unwrap(),
            Regex::new(r"(?i)Listening on port \d+").unwrap(),
        ],
        join_patterns: vec![Regex::new(r"(?i)Join succeeded: (.+)$").unwrap()],
        leave_patterns: vec![Regex::new(r"(?i)UNetConnection::Close:.*Name:\s*(.+?)(?:,|$)").unwrap()],
        save_command: "server.SaveGame autosave",
        stop_command: "quit",
        broadcast_prefix: "say ",
    }
);

wrap_steam_adapter!(
    SevenDaysAdapter,
    SteamAdapterSpec {
        kind: AdapterKind::SevenDays,
        default_protocol: NetworkProtocol::Udp,
        ready_patterns: vec![
            Regex::new(r"(?i)GameServer\.Init successful").unwrap(),
            Regex::new(r"(?i)StartGame done").unwrap(),
        ],
        join_patterns: vec![Regex::new(r"(?i)Player connected, entityid=\d+, name=([^,]+)").unwrap()],
        leave_patterns: vec![Regex::new(r"(?i)Player disconnected: .*?name=([^,]+)").unwrap()],
        save_command: "saveworld",
        stop_command: "shutdown",
        broadcast_prefix: "say ",
    }
);

wrap_steam_adapter!(
    FactorioAdapter,
    SteamAdapterSpec {
        kind: AdapterKind::Factorio,
        default_protocol: NetworkProtocol::Udp,
        ready_patterns: vec![
            Regex::new(r"(?i)Hosting game at").unwrap(),
            Regex::new(r"(?i)Changing state from\(CreatingGame\) to\(InGame\)").unwrap(),
        ],
        join_patterns: vec![Regex::new(r"(?i)\[JOIN\]\s+(.+?) joined the game").unwrap()],
        leave_patterns: vec![Regex::new(r"(?i)\[LEAVE\]\s+(.+?) left the game").unwrap()],
        save_command: "/server-save",
        stop_command: "/quit",
        broadcast_prefix: "",
    }
);
