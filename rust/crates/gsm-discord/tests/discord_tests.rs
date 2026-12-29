use gsm_core::{AdapterKind, Locale, PlayerInfo, ServerLifecycleState, ServerSnapshot};
use gsm_discord::{
    build_capacity_bar, build_players_embed, format_latency_badge, format_uptime,
    AgentDiscordMode, AgentDiscordStandbyController, AgentDiscordSyncInput, ChannelRenameQueue,
    ChannelRenameQueueOptions, DiscordBotRuntimeInfo,
};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[tokio::test]
async fn rename_queue_debounces_and_respects_window() {
    let calls = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let c2 = calls.clone();
    let q = ChannelRenameQueue::new(
        Arc::new(move |id, name| {
            let c2 = c2.clone();
            Box::pin(async move {
                c2.lock().unwrap().push((id, name));
                Ok(true)
            })
        }),
        ChannelRenameQueueOptions {
            window: Duration::from_secs(60),
            max_per_window: 2,
            debounce: Duration::from_millis(25),
        },
    );

    q.enqueue("ch1", "starting");
    q.enqueue("ch1", "online");
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(calls.lock().unwrap().len(), 1);
    assert_eq!(calls.lock().unwrap()[0].1, "online");

    q.enqueue("ch1", "closing");
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(calls.lock().unwrap().len(), 2);

    // 3rd rename within window should be deferred
    q.enqueue("ch1", "offline");
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(calls.lock().unwrap().len(), 2);
    q.dispose();
}

#[tokio::test]
async fn standby_controller_cleans_up_on_start_failure() {
    let stopped = Arc::new(Mutex::new(0usize));
    let s2 = stopped.clone();
    let ctrl = AgentDiscordStandbyController::new(
        Duration::from_millis(50),
        Arc::new(|| {
            Box::pin(async move {
                Ok(DiscordBotRuntimeInfo {
                    running: false,
                    tag: None,
                    error: Some("invalid token".to_string()),
                })
            })
        }),
        Arc::new(move || {
            let s2 = s2.clone();
            Box::pin(async move {
                *s2.lock().unwrap() += 1;
            })
        }),
        Arc::new(|| None),
        None,
    );

    let state = ctrl
        .sync(AgentDiscordSyncInput {
            enabled: true,
            has_token: true,
            standby_enabled: true,
            connected_clients: 0,
            immediate: true,
            force_restart: false,
        })
        .await;
    assert_eq!(state.mode, AgentDiscordMode::Error);
    assert_eq!(*stopped.lock().unwrap(), 1);
}

#[test]
fn embed_helpers_and_budget_work() {
    assert_eq!(format_latency_badge(Some(25), true), "🟢 25 ms");
    assert_eq!(format_uptime(Some(3660)), "1h 1m");
    assert!(build_capacity_bar(5, 10, 10).contains("50%"));

    let many_players: Vec<PlayerInfo> = (0..120)
        .map(|i| PlayerInfo {
            name: format!("VeryLongPlayerName_{i:03}"),
            id: None,
            level: Some(10),
        })
        .collect();
    let snaps: Vec<ServerSnapshot> = (0..10)
        .map(|i| ServerSnapshot {
            profile_id: format!("srv-{i}"),
            name: format!("Server {i}"),
            adapter: AdapterKind::Minecraft,
            state: ServerLifecycleState::Online,
            managed_by_app: true,
            pid: Some(1000 + i),
            version: Some("1.21.1".to_string()),
            motd: None,
            players: many_players.clone(),
            player_count: many_players.len(),
            player_count_known: Some(true),
            max_players: Some(200),
            latency_ms: Some(12),
            probe_error: None,
            port: Some(25565),
            metrics: None,
            closing: None,
            backing_up: None,
            checked_at: "2026-01-01T00:00:00Z".to_string(),
        })
        .collect();
    let _embed = build_players_embed(&snaps, None, Locale::En);
}
