use gsm_adapters::*;
use gsm_core::*;
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;

struct MockChannel {
    lines: Arc<Mutex<Vec<String>>>,
}

impl CommandChannel for MockChannel {
    fn write_stdin(&self, command: &str) -> bool {
        self.lines.lock().unwrap().push(command.to_string());
        true
    }
    fn get_secret(&self, _ref: &str) -> Option<String> {
        None
    }
}

#[test]
fn minecraft_build_launch_spec_injects_utf8_only_for_java() {
    let mc = MinecraftAdapter;
    let java_profile = validate_profile(
        &serde_json::json!({
            "id": "mc-java",
            "name": "MC Java",
            "adapter": "minecraft",
            "launch": { "executable": "java.exe", "args": ["-Xmx4G", "-jar", "server.jar", "nogui"] }
        }),
        "j.json",
    )
    .unwrap();
    let spec = mc.build_launch_spec(&java_profile);
    assert!(spec.args.contains(&"-Dfile.encoding=UTF-8".to_string()));

    let bat_profile = validate_profile(
        &serde_json::json!({
            "id": "mc-bat",
            "name": "MC Bat",
            "adapter": "minecraft",
            "launch": { "executable": "start.bat", "args": ["--fast"] }
        }),
        "b.json",
    )
    .unwrap();
    let bat_spec = mc.build_launch_spec(&bat_profile);
    assert_eq!(bat_spec.args, vec!["--fast".to_string()]);
}

#[test]
fn valheim_ignores_zero_zdoid_and_avoids_duplicate_dequeue() {
    let vh = ValheimAdapter::new();
    let profile = validate_profile(
        &serde_json::json!({ "id": "vh", "name": "VH", "adapter": "valheim" }),
        "vh.json",
    )
    .unwrap();

    assert_eq!(vh.parse_console_line(&profile, "Got connection SteamID 76561198000000001"), ConsoleSignal::None);
    assert_eq!(
        vh.parse_console_line(&profile, "Got character ZDOID from Ragnar : 0:0"),
        ConsoleSignal::None
    );
    assert_eq!(
        vh.parse_console_line(&profile, "Got character ZDOID from Ragnar : 123:4"),
        ConsoleSignal::PlayerJoin { player_name: "Ragnar".into() }
    );
    // Second ZDOID for Ragnar should not dequeue a second SteamID
    assert_eq!(vh.parse_console_line(&profile, "Got connection SteamID 76561198000000002"), ConsoleSignal::None);
    assert_eq!(
        vh.parse_console_line(&profile, "Got character ZDOID from Ragnar : 123:5"),
        ConsoleSignal::PlayerJoin { player_name: "Ragnar".into() }
    );
    assert_eq!(
        vh.parse_console_line(&profile, "Closing socket 76561198000000001"),
        ConsoleSignal::PlayerLeave { player_name: "Ragnar".into() }
    );
}

#[tokio::test]
async fn factorio_guards_slash_command_in_graceful_shutdown() {
    let fac = FactorioAdapter::new();
    let profile = validate_profile(
        &serde_json::json!({ "id": "fac", "name": "Fac", "adapter": "factorio" }),
        "fac.json",
    )
    .unwrap();
    let lines = Arc::new(Mutex::new(Vec::new()));
    let ch = MockChannel { lines: lines.clone() };

    let cancel = CancellationToken::new();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        c2.cancel();
    });
    fac.graceful_shutdown(
        &profile,
        &ch,
        ShutdownRequest {
            countdown_sec: 10,
            message: "/quit".into(),
            is_restart: false,
            cancel_token: cancel,
        },
    )
    .await
    .unwrap();

    let sent = lines.lock().unwrap().clone();
    assert!(!sent.is_empty());
    assert!(sent[0].starts_with("[公告] /quit"));
}

#[tokio::test]
async fn mc_ping_falls_back_with_player_count_known_false() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((sock, _)) = listener.accept().await {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            drop(sock);
        }
    });
    let res = ping_minecraft_server("127.0.0.1", port, 500, true).await;
    assert!(res.reachable);
    assert_eq!(res.player_count_known, Some(false));
}

#[test]
fn parse_mc_lan_packet_extracts_motd_and_port() {
    let parsed = parse_minecraft_lan_packet("[MOTD]Test LAN World[/MOTD][AD]54321[/AD]");
    assert_eq!(parsed, Some(("Test LAN World".to_string(), 54321)));
}

#[test]
fn normalize_tcp_host_handles_ipv6_and_port() {
    assert_eq!(normalize_tcp_host("0.0.0.0:25565"), "127.0.0.1");
    assert_eq!(normalize_tcp_host("[::1]:25565"), "::1");
    assert_eq!(normalize_tcp_host("192.168.1.5:25565"), "192.168.1.5");
}

#[test]
fn lan_discovery_snapshot_serializes_scanning_and_last_scan_at() {
    let snap = LanDiscoverySnapshot {
        local_hostname: "HOST".into(),
        local_ips: vec!["192.168.1.10".into()],
        broadcast_active: true,
        mc_lan_listening: true,
        scanning: true,
        last_scan_at: Some("2026-12-29T12:00:00.000Z".into()),
        peers: vec![],
        discovered_servers: vec![],
    };
    let v = serde_json::to_value(&snap).unwrap();
    assert_eq!(v["scanning"], true);
    assert_eq!(v["lastScanAt"], "2026-12-29T12:00:00.000Z");
}

#[test]
fn local_ipv4_addresses_are_valid_non_loopback() {
    for s in get_local_ipv4_addresses() {
        let ip: std::net::Ipv4Addr = s.parse().expect("valid IPv4");
        assert!(!ip.is_loopback());
        assert!(!ip.is_unspecified());
    }
}
