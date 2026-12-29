use gsm_adapters::create_default_adapters;
use gsm_core::*;
use gsm_protocol::*;
use sha2::{Digest, Sha256};
use std::fs;
use tempfile::TempDir;

#[tokio::test]
async fn agent_server_serves_mobile_html_and_enforces_same_origin_and_hmac() {
    ensure_rustls_ring_provider();
    let tmp = TempDir::new().unwrap();
    let cfg = load_global_config(tmp.path());
    let mgr = ServerManager::new(cfg);
    for a in create_default_adapters() {
        mgr.register_adapter(a);
    }

    let key = "ABCD-1234-EFGH-5678";
    let server = AgentServer::new(
        mgr.clone(),
        AgentServerOptions {
            host: "127.0.0.1".into(),
            port: 0,
            pairing_key: key.into(),
            role: NodeRole::Agent,
            app_version: "0.8.0".into(),
            root_dir: tmp.path().to_path_buf(),
            crash_logs_dir: None,
            app_logs_dir: None,
            active_app_log_path: None,
            fingerprint: Some("AAAA-BBBB-CCCC".into()),
            security_lock: true,
            allow_legacy_bearer: false,
            tls_enabled: true,
            tls_cert_pem: None,
            tls_key_pem: None,
            remote_node_manager: None,
            on_clients_change: None,
            on_profiles_changed: None,
        },
    );
    server.start().await.unwrap();
    let st = server.get_status();
    assert!(st.running);
    assert!(st.tls_enabled);
    assert!(st.tls_fingerprint.is_some());

    // 1. Mobile HTML UI served at /
    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .build()
        .unwrap();
    let html = client
        .get(format!("https://127.0.0.1:{}/", st.port))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(html.contains("GSM Mobile Web"));

    // 2. Cross-origin request must be rejected with 403
    let cors_status = client
        .get(format!("https://127.0.0.1:{}/api/v1/agent/ping", st.port))
        .header("Origin", "https://evil.example.com")
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(cors_status.as_u16(), 403);

    // 3. Same-origin ping is allowed
    let same_origin_status = client
        .get(format!("https://127.0.0.1:{}/api/v1/agent/ping", st.port))
        .header("Origin", format!("https://127.0.0.1:{}", st.port))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(same_origin_status.as_u16(), 200);

    // 4. Legacy bearer is rejected when allow_legacy_bearer = false
    let bearer_status = client
        .get(format!("https://127.0.0.1:{}/api/v1/agent/info", st.port))
        .header("Authorization", format!("Bearer {key}"))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(bearer_status.as_u16(), 401);

    // 5. RemoteNodeManager auto-discovers TLS and pins fingerprint
    let rnm = RemoteNodeManager::new(tmp.path().join("nodes.json"));
    let added = rnm
        .add_node(Some("TLS Node".into()), "127.0.0.1", Some(st.port), &key.to_lowercase())
        .await
        .unwrap();
    assert_eq!(added.tls_enabled, Some(true));
    assert_eq!(added.tls_fingerprint, st.tls_fingerprint);
    rnm.stop();

    server.stop().await;
}

#[tokio::test]
async fn agent_server_security_lock_and_mod_upload_work() {
    ensure_rustls_ring_provider();
    let tmp = TempDir::new().unwrap();
    let srv_dir = tmp.path().join("mc");
    fs::create_dir_all(&srv_dir).unwrap();
    let cfg = load_global_config(tmp.path());
    let mgr = ServerManager::new(cfg);
    for a in create_default_adapters() {
        mgr.register_adapter(a);
    }
    let existing = validate_profile(
        &serde_json::json!({
            "id": "mc-1",
            "name": "MC 1",
            "adapter": "minecraft",
            "launch": { "workingDir": srv_dir.to_string_lossy(), "executable": "java", "args": ["-jar", "server.jar"] },
            "backup": { "enabled": true, "sourceDirs": ["world"], "outputDir": tmp.path().join("bak").to_string_lossy(), "maxKeep": 5 }
        }),
        "mc-1.json",
    )
    .unwrap();
    mgr.upsert_profile(existing.clone()).unwrap();

    let key = "TEST-KEY-9999";
    let server = AgentServer::new(
        mgr.clone(),
        AgentServerOptions {
            host: "127.0.0.1".into(),
            port: 0,
            pairing_key: key.into(),
            role: NodeRole::Agent,
            app_version: "0.8.0".into(),
            root_dir: tmp.path().to_path_buf(),
            crash_logs_dir: None,
            app_logs_dir: None,
            active_app_log_path: None,
            fingerprint: None,
            security_lock: true,
            allow_legacy_bearer: false,
            tls_enabled: false,
            tls_cert_pem: None,
            tls_key_pem: None,
            remote_node_manager: None,
            on_clients_change: None,
            on_profiles_changed: None,
        },
    );
    server.start().await.unwrap();
    let port = server.get_status().port;
    let client = reqwest::Client::new();

    // securityLock blocks clearing backup.outputDir, changing adapter, toggling/deleting mods
    let mut bad_prof = existing.clone();
    bad_prof.backup.output_dir = String::new();
    let mut req = client
        .post(format!("http://127.0.0.1:{port}/api/v1/profiles"))
        .json(&bad_prof);
    for (k, v) in build_hmac_headers(key, "POST", "/api/v1/profiles") {
        req = req.header(k, v);
    }
    assert_eq!(req.send().await.unwrap().status().as_u16(), 403);

    let mut req2 = client
        .post(format!("http://127.0.0.1:{port}/api/v1/servers/mc-1/mods/toggle"))
        .json(&serde_json::json!({ "fileName": "a.jar", "enable": false }));
    for (k, v) in build_hmac_headers(key, "POST", "/api/v1/servers/mc-1/mods/toggle") {
        req2 = req2.header(k, v);
    }
    assert_eq!(req2.send().await.unwrap().status().as_u16(), 403);

    // Unlock and test streaming mod upload with SHA-256 verification
    server.set_security_lock(false);
    let payload = b"fake-minecraft-mod-bytes".to_vec();
    let sha = hex::encode(Sha256::digest(&payload));
    let mut up = client
        .post(format!("http://127.0.0.1:{port}/api/v1/servers/mc-1/mods/upload"))
        .header("X-GSM-Filename", "demo.jar")
        .header("X-GSM-SHA256", &sha)
        .body(payload.clone());
    for (k, v) in build_hmac_headers(key, "POST", "/api/v1/servers/mc-1/mods/upload") {
        up = up.header(k, v);
    }
    let up_res = up.send().await.unwrap();
    assert_eq!(up_res.status().as_u16(), 200);
    assert!(srv_dir.join("mods").join("demo.jar").is_file());

    server.stop().await;
}

#[tokio::test]
async fn remote_node_manager_auto_connects_reloaded_node_and_reconnect_from_non_tokio_thread_does_not_panic() {
    ensure_rustls_ring_provider();
    let tmp = TempDir::new().unwrap();
    let cfg = load_global_config(tmp.path());
    let mgr = ServerManager::new(cfg);
    for a in create_default_adapters() {
        mgr.register_adapter(a);
    }

    let key = "RECON-TEST-1234";
    let server = AgentServer::new(
        mgr,
        AgentServerOptions {
            host: "127.0.0.1".into(),
            port: 0,
            pairing_key: key.into(),
            role: NodeRole::Agent,
            app_version: "0.8.5".into(),
            root_dir: tmp.path().to_path_buf(),
            crash_logs_dir: None,
            app_logs_dir: None,
            active_app_log_path: None,
            fingerprint: Some("1111-2222-3333".into()),
            security_lock: false,
            allow_legacy_bearer: false,
            tls_enabled: false,
            tls_cert_pem: None,
            tls_key_pem: None,
            remote_node_manager: None,
            on_clients_change: None,
            on_profiles_changed: None,
        },
    );
    server.start().await.unwrap();
    let port = server.get_status().port;
    let nodes_path = tmp.path().join("nodes.json");

    // Pair node and persist to disk
    let rnm1 = RemoteNodeManager::new(nodes_path.clone());
    let added = rnm1
        .add_node(Some("Local Agent".into()), "127.0.0.1", Some(port), key)
        .await
        .unwrap();
    rnm1.stop();

    // Reload into a fresh manager and ensure start() auto-connects without manual reconnect
    let rnm2 = RemoteNodeManager::new(nodes_path);
    rnm2.start();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    let mut went_online = false;
    while tokio::time::Instant::now() < deadline {
        if rnm2
            .get_node_statuses()
            .iter()
            .any(|s| s.id == added.id && s.state == RemoteNodeConnectionState::Online)
        {
            went_online = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(went_online, "reloaded node should auto-connect on start()");

    // Calling reconnect_node() from a plain non-Tokio OS thread must NOT panic
    let rnm_thread = rnm2.clone();
    let nid = added.id.clone();
    let join_res = std::thread::spawn(move || {
        rnm_thread.reconnect_node(&nid);
    })
    .join();
    assert!(join_res.is_ok(), "reconnect_node panicked on non-Tokio thread");

    rnm2.stop();
    server.stop().await;
}
