use gsm_adapters::{create_default_adapters, LanDiscoveryConfig, LanDiscoveryService, LanPeerServerSummary};
use gsm_core::{
    ensure_agent_pairing_key, ensure_node_identity, load_global_config, set_global_secret_cipher,
    AppRuntimeLogger, Scheduler, ServerLifecycleState, ServerManager, SmartOpsGuard,
    WindowsDpapiCipher, DEFAULT_APP_LOG_KEEP,
};
use gsm_discord::DiscordBotService;
use gsm_protocol::{ensure_rustls_ring_provider, AgentServer, AgentServerOptions, NodeRole};
use std::path::PathBuf;
use std::sync::Arc;

fn resolve_root_dir() -> PathBuf {
    if let Ok(env_root) = std::env::var("GSM_ROOT_DIR") {
        let p = PathBuf::from(env_root.trim());
        if !env_root.trim().is_empty() {
            return p;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("profiles").exists() || dir.join(".env").exists() {
                return dir.to_path_buf();
            }
            let data_dir = dir.join("gsm-data");
            if std::fs::create_dir_all(&data_dir).is_ok() {
                return data_dir;
            }
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    ensure_rustls_ring_provider();
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env().add_directive("info".parse()?))
        .try_init();

    set_global_secret_cipher(Some(Arc::new(WindowsDpapiCipher)));

    let app_version = env!("CARGO_PKG_VERSION").to_string();
    let root_dir = resolve_root_dir();
    let _ = std::fs::create_dir_all(&root_dir);
    let node_identity = ensure_node_identity(&root_dir);
    let mut config = load_global_config(&root_dir);
    if config.agent_pairing_key.is_empty() {
        config.agent_pairing_key = ensure_agent_pairing_key(&root_dir, false);
    }

    let app_logs_dir = root_dir.join("logs").join("app");
    let app_logger = AppRuntimeLogger::init(
        &app_logs_dir,
        "gsm-headless",
        &app_version,
        DEFAULT_APP_LOG_KEEP,
    );

    let manager = ServerManager::new(config.clone());
    for adapter in create_default_adapters() {
        manager.register_adapter(adapter);
    }
    let profiles = manager.load_all_profiles();
    println!(
        "[Headless] Loaded {} server profile(s) from {}",
        profiles.len(),
        config.profiles_dir.display()
    );

    manager.start_monitoring();
    let scheduler = Arc::new(Scheduler::new(manager.clone()));
    scheduler.start();
    let smart_ops = Arc::new(SmartOpsGuard::new(manager.clone()));
    smart_ops.start();

    let mut agent_server: Option<Arc<AgentServer>> = None;
    if config.enable_agent_server {
        let sched_cb = scheduler.clone();
        let srv = AgentServer::new(
            manager.clone(),
            AgentServerOptions {
                host: config.agent_host.clone(),
                port: config.agent_port,
                pairing_key: config.agent_pairing_key.clone(),
                role: NodeRole::Agent,
                app_version: app_version.clone(),
                root_dir: root_dir.clone(),
                crash_logs_dir: Some(config.crash_logs_dir.clone()),
                app_logs_dir: Some(app_logs_dir.clone()),
                active_app_log_path: Some(app_logger.current_log_path.clone()),
                fingerprint: Some(node_identity.fingerprint.clone()),
                security_lock: config.agent_security_lock,
                allow_legacy_bearer: false,
                tls_enabled: config.agent_tls_enabled,
                tls_cert_pem: None,
                tls_key_pem: None,
                remote_node_manager: None,
                on_clients_change: None,
                on_profiles_changed: Some(Arc::new(move || {
                    sched_cb.reload_profiles();
                })),
            },
        );
        if let Err(err) = srv.start().await {
            smart_ops.stop();
            scheduler.stop();
            manager.stop_monitoring();
            return Err(anyhow::anyhow!("Failed to start AgentServer: {err}"));
        }
        let st = srv.get_status();
        let scheme = if st.tls_enabled { "https" } else { "http" };
        let masked: String = config.agent_pairing_key.chars().take(2).collect();
        println!(
            "[Headless] Agent & Mobile HTML Web UI ready at {scheme}://{}:{} (pairing key: {masked}**-****)",
            config.agent_host, st.port
        );
        agent_server = Some(srv);
    }

    let mgr_lan = manager.clone();
    let srv_lan = agent_server.clone();
    let ver_lan = app_version.clone();
    let fp_lan = node_identity.fingerprint.clone();
    let default_port = config.agent_port;
    let lan_discovery = LanDiscoveryService::new(LanDiscoveryConfig {
        role: "agent".to_string(),
        app_version: Arc::new(move || ver_lan.clone()),
        get_agent_info: Arc::new(move || match srv_lan {
            Some(ref s) => {
                let st = s.get_status();
                (st.running, st.port)
            }
            None => (false, default_port),
        }),
        get_fingerprint: Arc::new(move || Some(fp_lan.clone())),
        get_local_servers: Arc::new(move || {
            mgr_lan
                .get_profiles()
                .into_iter()
                .filter(|p| p.public_visible)
                .map(|p| {
                    let snap = mgr_lan.get_snapshot(&p.id);
                    LanPeerServerSummary {
                        profile_id: p.id,
                        name: p.name,
                        adapter: p.adapter,
                        state: snap.as_ref().map(|s| s.state).unwrap_or(ServerLifecycleState::Offline),
                        port: snap.as_ref().and_then(|s| s.port).unwrap_or(p.network.port),
                        version: snap.as_ref().and_then(|s| s.version.clone()),
                        motd: snap.as_ref().and_then(|s| s.motd.clone()),
                        player_count: snap.as_ref().map(|s| s.player_count).unwrap_or(0),
                        max_players: snap.as_ref().and_then(|s| s.max_players),
                        latency_ms: snap.as_ref().and_then(|s| s.latency_ms),
                        cpu_percent: snap.as_ref().and_then(|s| s.metrics.as_ref()?.cpu_percent),
                        memory_mb: snap.as_ref().and_then(|s| s.metrics.as_ref()?.memory_mb),
                    }
                })
                .collect()
        }),
        on_update: None,
    });
    lan_discovery.start();

    let mut discord_bot: Option<Arc<DiscordBotService>> = None;
    if config.enable_discord_bot && !config.discord_token.trim().is_empty() {
        let bot = DiscordBotService::new(manager.clone(), config.clone(), None, None);
        bot.start().await;
        discord_bot = Some(bot);
    }

    println!("[Headless] Running. Press Ctrl+C to shut down safely.");
    tokio::signal::ctrl_c().await?;
    println!("\n[Headless] Shutting down safely...");

    smart_ops.stop();
    scheduler.stop();
    lan_discovery.stop();
    manager.stop_monitoring();
    if manager.has_running_managed_servers() {
        println!("[Headless] Managed servers detected; saving and shutting down (10s countdown)...");
        manager.shutdown_all_managed(10).await;
    }
    if let Some(bot) = discord_bot {
        bot.stop().await;
    }
    if let Some(srv) = agent_server {
        srv.stop().await;
    }
    println!("[Headless] Stopped.");
    Ok(())
}
