use gsm_core::*;
use std::collections::HashMap;
use std::fs;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use tempfile::TempDir;

#[test]
fn env_round_trip_and_dpapi_cipher() {
    let tmp = TempDir::new().unwrap();
    let cipher = Arc::new(WindowsDpapiCipher);
    set_global_secret_cipher(Some(cipher.clone()));

    let mut updates = HashMap::new();
    updates.insert("DISCORD_TOKEN".to_string(), "tok_super_secret".to_string());
    updates.insert("SECRET_CUSTOM_KEY".to_string(), "val\"with'quotes".to_string());
    updates.insert("PLAIN_VAL".to_string(), "hello # world".to_string());
    update_env_values(tmp.path(), &updates).unwrap();

    let raw_env = fs::read_to_string(tmp.path().join(".env")).unwrap();
    assert!(!raw_env.contains("tok_super_secret"));
    assert!(raw_env.contains("enc:win-dpapi:") || !cfg!(windows));

    let loaded = load_env_file(tmp.path());
    assert_eq!(loaded.get("DISCORD_TOKEN").map(String::as_str), Some("tok_super_secret"));
    assert_eq!(loaded.get("SECRET_CUSTOM_KEY").map(String::as_str), Some("val\"with'quotes"));
    assert_eq!(loaded.get("PLAIN_VAL").map(String::as_str), Some("hello # world"));

    // Legacy Electron enc:dpapi: must be cleared cleanly
    fs::write(tmp.path().join(".env"), "DISCORD_TOKEN=enc:dpapi:LEGACYBLOB==\n").unwrap();
    let loaded_legacy = load_env_file(tmp.path());
    assert_eq!(loaded_legacy.get("DISCORD_TOKEN").map(String::as_str), Some(""));

    set_global_secret_cipher(None);
}

#[test]
fn profile_validation_uses_adapter_default_protocol_and_port() {
    let pal = serde_json::json!({
        "id": "pal-1",
        "name": "Palworld",
        "adapter": "palworld",
    });
    let p = validate_profile(&pal, "pal-1.json").unwrap();
    assert_eq!(p.network.protocol, NetworkProtocol::Udp);
    assert_eq!(p.network.port, 8211);

    let mc = serde_json::json!({
        "id": "mc-1",
        "name": "Minecraft",
        "adapter": "minecraft",
    });
    let m = validate_profile(&mc, "mc-1.json").unwrap();
    assert_eq!(m.network.protocol, NetworkProtocol::Tcp);
    assert_eq!(m.network.port, 25565);
    assert!(m.quick_commands.unwrap().len() >= 5);
}

#[test]
fn quick_command_placeholders_ignore_json_braces() {
    let tpl = r#"tellraw @a {"text":"Hello {player}!"} && say {msg}"#;
    let ph = extract_command_placeholders(tpl);
    assert_eq!(ph, vec!["player".to_string(), "msg".to_string()]);
    let mut vals = HashMap::new();
    vals.insert("player".to_string(), "Red".to_string());
    vals.insert("msg".to_string(), "Welcome".to_string());
    let rendered = render_command_lines(tpl, &vals);
    assert_eq!(rendered.len(), 1);
    assert!(rendered[0].contains(r#"{"text":"Hello Red!"}"#));
}

#[test]
fn app_logger_redacts_secrets_and_resets_after_clear() {
    let tmp = TempDir::new().unwrap();
    let logger = AppRuntimeLogger::init(tmp.path(), "gsm-master", "0.8.0", 5);
    logger.write(
        "INFO",
        r#"Authorization: Bearer tok123 Basic dXNlcjpwYXNz {"password":"pw!"} DISCORD_TOKEN=dt enc:dpapi:OLD== enc:win-dpapi:NEW=="#,
    );
    let content = fs::read_to_string(&logger.current_log_path).unwrap();
    for secret in ["tok123", "dXNlcjpwYXNz", "pw!", "=dt", "OLD==", "NEW=="] {
        assert!(!content.contains(secret), "leaked secret: {secret}\n{content}");
    }
    assert!(content.contains("[REDACTED]"));
    assert!(content.contains("[REDACTED_DPAPI]"));

    let res = clear_app_runtime_logs(tmp.path(), Some(&logger.current_log_path), None);
    assert!(res.truncated_current);
    logger.write("INFO", "after-clear-line");
    let after = fs::read_to_string(&logger.current_log_path).unwrap();
    assert!(after.contains("after-clear-line"));
}

#[tokio::test]
async fn backup_manager_creates_rotates_and_guards_nested_output() {
    let tmp = TempDir::new().unwrap();
    let work = tmp.path().join("srv");
    let world = work.join("world");
    fs::create_dir_all(&world).unwrap();
    fs::write(world.join("level.dat"), b"world-data").unwrap();
    fs::write(world.join("session.lock"), b"locked").unwrap();

    let bm = BackupManager::new(Some(tmp.path().join("backups")));
    let mut profile = validate_profile(
        &serde_json::json!({
            "id": "bak-test",
            "name": "Bak Test",
            "adapter": "minecraft",
            "launch": { "workingDir": work.to_string_lossy() },
            "backup": { "enabled": true, "sourceDirs": ["world"], "outputDir": "", "maxKeep": 2 }
        }),
        "bak.json",
    )
    .unwrap();

    let r1 = bm
        .create_backup::<std::future::Ready<anyhow::Result<()>>, std::future::Ready<anyhow::Result<()>>>(
            &profile,
            BackupTrigger::Manual,
            None,
            None,
        )
        .await
        .unwrap();
    assert!(r1.size_bytes > 0);
    tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    bm.create_backup::<std::future::Ready<anyhow::Result<()>>, std::future::Ready<anyhow::Result<()>>>(
        &profile,
        BackupTrigger::Manual,
        None,
        None,
    )
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    bm.create_backup::<std::future::Ready<anyhow::Result<()>>, std::future::Ready<anyhow::Result<()>>>(
        &profile,
        BackupTrigger::Manual,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(bm.list_backups(&profile).len(), 2);

    // Output inside source dir must be rejected
    profile.backup.output_dir = world.join("nested").to_string_lossy().to_string();
    assert!(bm
        .create_backup::<std::future::Ready<anyhow::Result<()>>, std::future::Ready<anyhow::Result<()>>>(
            &profile,
            BackupTrigger::Manual,
            None,
            None,
        )
        .await
        .is_err());
}

#[test]
fn telemetry_grace_period_and_unknown_count_guard() {
    let store = TelemetryStore::new(None);
    let make_snap = |players: Vec<PlayerInfo>, pc: usize, known: Option<bool>, err: Option<&str>| ServerSnapshot {
        profile_id: "mc".into(),
        name: "MC".into(),
        adapter: AdapterKind::Minecraft,
        state: ServerLifecycleState::Online,
        managed_by_app: true,
        pid: None,
        version: None,
        motd: None,
        players,
        player_count: pc,
        player_count_known: known,
        max_players: Some(20),
        latency_ms: Some(15),
        probe_error: err.map(str::to_string),
        port: Some(25565),
        metrics: None,
        closing: None,
        backing_up: None,
        checked_at: iso_now(),
    };

    let t0 = 1_000_000;
    store.record_snapshot_at(&make_snap(vec![PlayerInfo { name: "Red".into(), id: None, level: None }], 1, Some(true), None), t0);
    // Transient empty with playerCountKnown = false should NOT evict Red
    store.record_snapshot_at(&make_snap(vec![], 0, Some(false), None), t0 + 120_000);
    assert!(store.get_player_stats("mc", 10)[0].sessions == 1);
    // Healthy re-appearance should remain same session
    store.record_snapshot_at(&make_snap(vec![PlayerInfo { name: "Red".into(), id: None, level: None }], 1, Some(true), None), t0 + 150_000);
    assert_eq!(store.get_player_stats("mc", 10)[0].sessions, 1);
    // Healthy empty for >= 90s evicts Red, so next join starts session 2
    store.record_snapshot_at(&make_snap(vec![], 0, Some(true), None), t0 + 160_000);
    store.record_snapshot_at(&make_snap(vec![], 0, Some(true), None), t0 + 260_000);
    store.record_snapshot_at(&make_snap(vec![PlayerInfo { name: "Red".into(), id: None, level: None }], 1, Some(true), None), t0 + 270_000);
    assert_eq!(store.get_player_stats("mc", 10)[0].sessions, 2);
}

#[tokio::test]
async fn smart_ops_pauses_idle_on_probe_error_and_triggers_after_healthy_minutes() {
    let tmp = TempDir::new().unwrap();
    let cfg = load_global_config(tmp.path());
    let mgr = ServerManager::new(cfg);
    mgr.upsert_profile(
        validate_profile(
            &serde_json::json!({
                "id": "idle-mc",
                "name": "Idle MC",
                "adapter": "minecraft",
                "smartOps": {
                    "autoRestartOnCrash": false,
                    "maxCrashRestarts": 3,
                    "crashWindowMin": 10,
                    "idleShutdownMin": 5,
                    "allowDiscordWakeStart": false,
                    "alertMemoryThresholdMB": 0,
                    "alertLatencyThresholdMs": 0,
                    "alertDiskMinFreeGB": 0
                }
            }),
            "idle.json",
        )
        .unwrap(),
    )
    .unwrap();

    let fake_now = Arc::new(AtomicI64::new(1_000_000));
    let now_clone = fake_now.clone();
    let guard = SmartOpsGuard::with_hooks(
        mgr.clone(),
        Arc::new(move || now_clone.load(Ordering::SeqCst)),
        None,
        600_000,
        vec![100],
    );
    guard.start();
    let mut rx = mgr.events.subscribe();

    let emit = |known: Option<bool>, err: Option<&str>| {
        mgr.events.emit(GsmEvent::SnapshotUpdated(ServerSnapshot {
            profile_id: "idle-mc".into(),
            name: "Idle MC".into(),
            adapter: AdapterKind::Minecraft,
            state: ServerLifecycleState::Online,
            managed_by_app: true,
            pid: None,
            version: None,
            motd: None,
            players: vec![],
            player_count: 0,
            player_count_known: known,
            max_players: Some(20),
            latency_ms: Some(10),
            probe_error: err.map(str::to_string),
            port: Some(25565),
            metrics: None,
            closing: None,
            backing_up: None,
            checked_at: iso_now(),
        }));
    };

    emit(Some(true), None);
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    fake_now.fetch_add(3 * 60_000, Ordering::SeqCst);
    emit(Some(true), None);
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;

    // Outage pauses accumulation
    fake_now.fetch_add(5 * 60_000, Ordering::SeqCst);
    emit(Some(false), Some("timeout"));
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    // Resume (still only 3m accumulated)
    fake_now.fetch_add(60_000, Ordering::SeqCst);
    emit(Some(true), None);
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;

    // Add 2 more healthy minutes -> triggers IdleShutdown
    fake_now.fetch_add(2 * 60_000, Ordering::SeqCst);
    emit(Some(true), None);

    let mut saw_idle = false;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(std::time::Duration::from_millis(100), rx.recv()).await {
            Ok(Ok(GsmEvent::ServerAlert(a))) if a.kind == AlertKind::IdleShutdown => {
                saw_idle = true;
                break;
            }
            Ok(Ok(_)) => continue,
            _ => continue,
        }
    }
    guard.stop();
    assert!(saw_idle, "expected IdleShutdown alert after 5 healthy idle minutes");
}

#[test]
fn server_properties_and_mods_and_cron_work() {
    let tmp = TempDir::new().unwrap();
    let prop_path = tmp.path().join("server.properties");
    fs::write(&prop_path, "# Header comment\nmotd=Old\nserver-port=25565\n").unwrap();
    let read = read_server_properties(&tmp.path().to_string_lossy());
    assert!(read.exists);
    assert_eq!(read.raw_map.get("motd").map(String::as_str), Some("Old"));

    let mut updates = HashMap::new();
    updates.insert("motd".to_string(), "New MOTD".to_string());
    let wr = write_server_properties(&tmp.path().to_string_lossy(), &updates).unwrap();
    assert_eq!(wr.changed_keys, vec!["motd".to_string()]);
    assert!(fs::read_to_string(&prop_path).unwrap().contains("# Header comment"));

    // Mod toggle & path traversal guard
    let mods_dir = tmp.path().join("mods");
    fs::create_dir_all(&mods_dir).unwrap();
    fs::write(mods_dir.join("test.jar"), b"fake").unwrap();
    assert!(assert_safe_mod_file_name(&mods_dir, "../evil.jar", &[".jar".into()]).is_err());
    let t = toggle_mod(&tmp.path().to_string_lossy(), "test.jar", false, AdapterKind::Minecraft).unwrap();
    assert_eq!(t.file_name, "test.jar.disabled");
    assert!(!t.enabled);

    assert!(validate_cron_expression("0 */4 * * *"));
    assert!(!validate_cron_expression("99 * * * *"));
}

#[test]
fn resolve_data_root_dir_prefers_gsm_data_over_example_profiles() {
    let tmp = TempDir::new().unwrap();
    let exe_dir = tmp.path();

    // 1. Only example profiles in exe_dir/profiles -> defaults to exe_dir/gsm-data
    fs::create_dir_all(exe_dir.join("profiles")).unwrap();
    fs::write(exe_dir.join("profiles").join("minecraft.example.json"), "{}").unwrap();
    assert!(!has_real_user_data(exe_dir));
    assert_eq!(
        resolve_data_root_dir_for_exe(Some(exe_dir), None, "gsm-agent"),
        exe_dir.join("gsm-data")
    );

    // 2. Both gsm-data/ and example profiles exist -> gsm-data/ wins
    let gsm_data = exe_dir.join("gsm-data");
    fs::create_dir_all(&gsm_data).unwrap();
    fs::write(gsm_data.join(".env"), "AGENT_PORT=4000\n").unwrap();
    assert_eq!(
        resolve_data_root_dir_for_exe(Some(exe_dir), None, "gsm-agent"),
        gsm_data
    );

    // 3. Real .env beside exe and NO gsm-data/ -> legacy flat dir wins
    let flat_tmp = TempDir::new().unwrap();
    fs::write(flat_tmp.path().join(".env"), "AGENT_PORT=3456\n").unwrap();
    assert!(has_real_user_data(flat_tmp.path()));
    assert_eq!(
        resolve_data_root_dir_for_exe(Some(flat_tmp.path()), None, "gsm-agent"),
        flat_tmp.path()
    );

    // 4. ensure_data_templates copies templates/ into root_dir
    let tpl_exe = TempDir::new().unwrap();
    fs::create_dir_all(tpl_exe.path().join("templates").join("profiles")).unwrap();
    fs::write(
        tpl_exe
            .path()
            .join("templates")
            .join("profiles")
            .join("mc.example.json"),
        "{}",
    )
    .unwrap();
    fs::write(tpl_exe.path().join("templates").join(".env.example"), "FOO=1\n").unwrap();
    let fresh_root = tpl_exe.path().join("gsm-data");
    ensure_data_templates(Some(tpl_exe.path()), &fresh_root);
    assert!(fresh_root.join("profiles").join("mc.example.json").is_file());
    assert!(fresh_root.join(".env.example").is_file());
}

#[test]
fn load_global_config_defaults_discord_bot_to_false() {
    let tmp = TempDir::new().unwrap();
    // Ensure process env doesn't pollute test
    let prev = std::env::var("ENABLE_DISCORD_BOT").ok();
    std::env::remove_var("ENABLE_DISCORD_BOT");
    let cfg_default = load_global_config(tmp.path());
    assert!(!cfg_default.enable_discord_bot);

    fs::write(tmp.path().join(".env"), "ENABLE_DISCORD_BOT=true\n").unwrap();
    let cfg_enabled = load_global_config(tmp.path());
    assert!(cfg_enabled.enable_discord_bot);

    match prev {
        Some(v) => std::env::set_var("ENABLE_DISCORD_BOT", v),
        None => std::env::remove_var("ENABLE_DISCORD_BOT"),
    }
}

#[test]
fn cleanup_stale_update_work_dirs_handles_all_prefixes() {
    let tmp = TempDir::new().unwrap();
    let d1 = tmp.path().join("upd-1");
    let d2 = tmp.path().join("gsm-upd-2");
    let d3 = tmp.path().join("gsm-master-upd-3");
    let keep = tmp.path().join("unrelated-dir");
    for d in [&d1, &d2, &d3, &keep] {
        fs::create_dir_all(d).unwrap();
    }
    let removed = cleanup_stale_update_work_dirs(tmp.path(), 0);
    assert_eq!(removed, 3);
    assert!(!d1.exists() && !d2.exists() && !d3.exists());
    assert!(keep.exists());
}

#[test]
fn server_manager_returns_sorted_profiles_and_snapshots() {
    let tmp = TempDir::new().unwrap();
    let cfg = load_global_config(tmp.path());
    let mgr = ServerManager::new(cfg);
    for id in ["z-srv", "a-srv", "m-srv"] {
        let p = validate_profile(
            &serde_json::json!({ "id": id, "name": id, "adapter": "generic" }),
            &format!("{id}.json"),
        )
        .unwrap();
        mgr.upsert_profile(p).unwrap();
    }
    let pids: Vec<String> = mgr.get_profiles().into_iter().map(|p| p.id).collect();
    let sids: Vec<String> = mgr.get_snapshots(false).into_iter().map(|s| s.profile_id).collect();
    assert_eq!(pids, vec!["a-srv", "m-srv", "z-srv"]);
    assert_eq!(sids, vec!["a-srv", "m-srv", "z-srv"]);
}

#[test]
fn app_logger_write_raw_line_redacts_secrets() {
    let tmp = TempDir::new().unwrap();
    let logger = AppRuntimeLogger::init(tmp.path(), "gsm-agent", "0.8.3", 5);
    logger.write_raw_line("INFO DISCORD_TOKEN=my_secret_tok_999 hello");
    let content = fs::read_to_string(&logger.current_log_path).unwrap();
    assert!(!content.contains("my_secret_tok_999"));
    assert!(content.contains("[REDACTED]"));
    assert!(content.contains("hello"));
}

#[cfg(windows)]
#[test]
fn self_update_zip_replaces_exe_preserves_user_data_and_avoids_nested_templates() {
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    let tmp = TempDir::new().unwrap();
    let target_dir = tmp.path().join("target");
    fs::create_dir_all(target_dir.join("gsm-data")).unwrap();
    fs::create_dir_all(target_dir.join("templates").join("profiles")).unwrap();

    let whoami = fs::read(r"C:\Windows\System32\whoami.exe").unwrap();
    let hostname = fs::read(r"C:\Windows\System32\hostname.exe").unwrap();
    assert_ne!(whoami, hostname);

    let target_exe = target_dir.join("DummyApp.exe");
    fs::write(&target_exe, &whoami).unwrap();
    fs::write(target_dir.join("gsm-data").join(".env"), "KEEP_ME=1\n").unwrap();
    fs::write(
        target_dir.join("templates").join("profiles").join("old.example.json"),
        r#"{"old":true}"#,
    )
    .unwrap();

    let upd_dir = tmp.path().join("gsm-upd-99999");
    fs::create_dir_all(&upd_dir).unwrap();
    let zip_path = upd_dir.join("DummyApp-0.8.4.zip");
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        zw.start_file("DummyApp.exe", opts).unwrap();
        zw.write_all(&hostname).unwrap();
        zw.start_file("templates/profiles/new.example.json", opts).unwrap();
        zw.write_all(br#"{"new":true}"#).unwrap();
        zw.start_file("gsm-data/.env", opts).unwrap();
        zw.write_all(b"OVERWRITE_ATTEMPT=1\n").unwrap();
        zw.finish().unwrap();
    }

    let mut short_child = std::process::Command::new("cmd.exe")
        .args(["/c", "exit", "0"])
        .spawn()
        .unwrap();
    let exited_pid = short_child.id();
    let _ = short_child.wait();

    let log_name = "gsm-e2e-self-update-test.log";
    let log_path = std::env::temp_dir().join(log_name);
    let _ = fs::remove_file(&log_path);

    spawn_zip_or_exe_self_update(&zip_path, &target_exe, exited_pid, log_name).unwrap();

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    let mut updated = false;
    while std::time::Instant::now() < deadline {
        if fs::read(&target_exe).ok().as_deref() == Some(hostname.as_slice()) {
            updated = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    std::thread::sleep(std::time::Duration::from_millis(600));

    let log_content = fs::read_to_string(&log_path).unwrap_or_default();
    let _ = fs::remove_file(&log_path);

    assert!(updated, "DummyApp.exe was not replaced. Log:\n{log_content}");
    assert_eq!(
        fs::read_to_string(target_dir.join("gsm-data").join(".env")).unwrap(),
        "KEEP_ME=1\n"
    );
    assert!(target_dir
        .join("templates")
        .join("profiles")
        .join("new.example.json")
        .is_file());
    assert!(!target_dir.join("templates").join("templates").exists());
    assert!(
        log_content.contains("Updater helper started"),
        "Missing helper start log:\n{log_content}"
    );
    assert!(
        log_content.contains("Files updated, relaunching target"),
        "Missing completion log:\n{log_content}"
    );
}

#[tokio::test]
async fn stop_all_managed_does_not_lock_future_starts_and_reset_shutting_down_recovers() {
    let dir = TempDir::new().unwrap();
    let cfg = load_global_config(dir.path());
    let mgr = ServerManager::new(cfg);

    // stop_all_managed must not set the permanent app-exit shutting_down flag.
    mgr.stop_all_managed(1).await;
    let err = mgr.start_server("missing-id").await.unwrap_err().to_string();
    assert!(
        !err.contains("管理程式正在關閉中"),
        "stop_all_managed locked future starts: {err}"
    );

    // shutdown_all_managed sets the flag, and reset_shutting_down clears it on rollback.
    mgr.shutdown_all_managed(1).await;
    let err_locked = mgr.start_server("missing-id").await.unwrap_err().to_string();
    assert!(
        err_locked.contains("管理程式正在關閉中"),
        "expected shutting_down guard, got: {err_locked}"
    );
    mgr.reset_shutting_down();
    let err_recovered = mgr.start_server("missing-id").await.unwrap_err().to_string();
    assert!(
        !err_recovered.contains("管理程式正在關閉中"),
        "reset_shutting_down failed to recover: {err_recovered}"
    );
}

#[tokio::test]
async fn backup_manager_wait_for_backup_completes_without_lost_wakeup() {
    let dir = TempDir::new().unwrap();
    let work = dir.path().join("srv");
    let world = work.join("world");
    let out = dir.path().join("backups");
    fs::create_dir_all(&world).unwrap();
    fs::write(world.join("level.dat"), b"world-data-12345").unwrap();

    let bm = BackupManager::new(Some(out.clone()));
    let prof = ServerProfile {
        id: "watch-test".into(),
        name: "Watch Test".into(),
        adapter: AdapterKind::Minecraft,
        enabled: true,
        public_visible: true,
        launch: LaunchConfig {
            working_dir: work.to_string_lossy().into(),
            executable: "java".into(),
            args: vec![],
            startup_timeout_sec: 60,
            shutdown_timeout_sec: 60,
        },
        network: NetworkConfig {
            host: "127.0.0.1".into(),
            port: 25565,
            protocol: NetworkProtocol::Tcp,
        },
        adapter_options: HashMap::new(),
        backup: BackupConfig {
            enabled: true,
            source_dirs: vec!["world".into()],
            output_dir: out.to_string_lossy().into(),
            max_keep: 5,
            backup_before_shutdown: false,
            cron_schedule: None,
        },
        discord: None,
        schedules: None,
        quick_commands: None,
        steam_update: None,
        smart_ops: None,
        public_info: None,
    };

    // Calling wait_for_backup when idle returns immediately.
    tokio::time::timeout(std::time::Duration::from_secs(1), bm.wait_for_backup("watch-test"))
        .await
        .expect("idle wait_for_backup should return immediately");

    // Calling wait_for_backup while create_backup is active resolves cleanly when backup completes.
    let bm_wait = bm.clone();
    let bm_run = bm.clone();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
    let run_handle = tokio::spawn(async move {
        bm_run
            .create_backup(
                &prof,
                BackupTrigger::Manual,
                Some(async move {
                    let _ = started_tx.send(());
                    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
                    Ok(())
                }),
                Option::<std::future::Ready<anyhow::Result<()>>>::None,
            )
            .await
    });
    started_rx.await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), bm_wait.wait_for_backup("watch-test"))
        .await
        .expect("wait_for_backup should wake when active backup finishes");
    run_handle.await.unwrap().expect("backup succeeds");
}

#[test]
fn select_release_asset_skips_agent_and_headless_for_master() {
    let assets = vec![
        GitHubReleaseAsset {
            name: "GSM-Agent-0.8.7-win-x64.zip".into(),
            size: 100,
            download_url: "https://example.invalid/agent".into(),
            api_url: "https://api.example.invalid/agent".into(),
            content_type: None,
        },
        GitHubReleaseAsset {
            name: "GSM-Headless-0.8.7-win-x64.zip".into(),
            size: 100,
            download_url: "https://example.invalid/headless".into(),
            api_url: "https://api.example.invalid/headless".into(),
            content_type: None,
        },
    ];
    assert!(select_release_asset(&assets, "GameServerManager", InstallMode::Portable).is_none());

    let mut assets_with_master = assets;
    assets_with_master.push(GitHubReleaseAsset {
        name: "CustomMaster-0.8.7-win-x64.zip".into(),
        size: 100,
        download_url: "https://example.invalid/master".into(),
        api_url: "https://api.example.invalid/master".into(),
        content_type: None,
    });
    let picked = select_release_asset(&assets_with_master, "GameServerManager", InstallMode::Portable)
        .expect("should pick master zip");
    assert_eq!(picked.name, "CustomMaster-0.8.7-win-x64.zip");
}
