use crate::network_probe::{is_local_host, probe_tcp_port, probe_udp_port_local, sleep_abortable};
use async_trait::async_trait;
use gsm_core::{
    AdapterKind, CommandChannel, ConsoleSignal, GameAdapter, LaunchSpec, NetworkProtocol,
    ProbeResult, ServerProfile, ShutdownRequest,
};
use regex::Regex;
use std::collections::HashMap;
use std::time::Duration;

pub struct GenericAdapter;

#[async_trait]
impl GameAdapter for GenericAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Generic
    }

    fn build_launch_spec(&self, profile: &ServerProfile) -> LaunchSpec {
        LaunchSpec {
            command: profile.launch.executable.clone(),
            args: profile.launch.args.clone(),
            cwd: profile.launch.working_dir.clone(),
            env: HashMap::new(),
        }
    }

    fn parse_console_line(&self, profile: &ServerProfile, line: &str) -> ConsoleSignal {
        if let Some(pat) = profile
            .adapter_options
            .get("readyPattern")
            .and_then(|v| v.as_str())
        {
            if let Ok(re) = Regex::new(&format!("(?i){pat}")) {
                if re.is_match(line) {
                    return ConsoleSignal::Ready;
                }
            }
        }
        ConsoleSignal::None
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
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
        message: &str,
    ) -> anyhow::Result<()> {
        let prefix = profile
            .adapter_options
            .get("broadcastCommandPrefix")
            .and_then(|v| v.as_str())
            .unwrap_or("say ");
        let clean = message.replace(['\r', '\n'], " ").trim().to_string();
        if clean.is_empty() {
            return Ok(());
        }
        if !channel.write_stdin(&format!("{prefix}{clean}")) {
            anyhow::bail!("伺服器未由本程式託管，無法送出廣播訊息");
        }
        Ok(())
    }

    async fn save_world(
        &self,
        profile: &ServerProfile,
        channel: &dyn CommandChannel,
    ) -> anyhow::Result<()> {
        let cmd = profile
            .adapter_options
            .get("saveCommand")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("save");
        if !channel.write_stdin(cmd) {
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
        let prefix = profile
            .adapter_options
            .get("broadcastCommandPrefix")
            .and_then(|v| v.as_str())
            .unwrap_or("say ");
        if request.countdown_sec > 0 {
            let line = format!(
                "{prefix}{} ({}s)",
                request.message.replace(['\r', '\n'], " ").trim(),
                request.countdown_sec
            );
            if !channel.write_stdin(&line) {
                if request.cancel_token.is_cancelled() {
                    return Ok(());
                }
                anyhow::bail!("無法送出關服倒數指令：伺服器未由本程式託管");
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
        if let Some(save_cmd) = profile
            .adapter_options
            .get("saveCommand")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            let _ = channel.write_stdin(save_cmd);
            if !sleep_abortable(Duration::from_millis(1500), &request.cancel_token).await {
                return Ok(());
            }
        }
        if request.cancel_token.is_cancelled() {
            return Ok(());
        }
        let stop_cmd = profile
            .adapter_options
            .get("stopCommand")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("stop");
        if !channel.write_stdin(stop_cmd) && !request.cancel_token.is_cancelled() {
            anyhow::bail!("無法送出關服指令：伺服器未由本程式託管");
        }
        Ok(())
    }
}
