// Tauri v2 bridge for GSM Desktop renderer.
// No-op when running under Electron (window.gsm already provided by preload.cjs).
(() => {
  if (window.gsm) return;
  const tauri = window.__TAURI__;
  if (!tauri || !tauri.core || typeof tauri.core.invoke !== 'function') return;

  const invoke = (cmd, args) => tauri.core.invoke(cmd, args);

  function subscribe(eventName, cb) {
    if (typeof cb !== 'function' || !tauri.event || typeof tauri.event.listen !== 'function') {
      return () => {};
    }
    let unlisten = null;
    let disposed = false;
    tauri.event
      .listen(eventName, (ev) => {
        if (!disposed) cb(ev.payload);
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (typeof unlisten === 'function') {
        unlisten();
        unlisten = null;
      }
    };
  }

  window.gsm = {
    // Queries
    getInitialState: () => invoke('gsm_get_initial_state'),
    getConsoleHistory: (profileId) => invoke('gsm_get_console_history', { profileId }),
    listBackups: (profileId) => invoke('gsm_list_backups', { profileId }),
    getPlayerLists: (profileId) => invoke('gsm_get_player_lists', { profileId }),
    getDefaultQuickCommands: (adapter) => invoke('gsm_get_default_quick_commands', { adapter }),
    getGlobalSettings: () => invoke('gsm_get_global_settings'),
    getLoginItemSetting: () => invoke('gsm_get_login_item_setting'),
    getLocale: () => invoke('gsm_get_locale'),
    setLocale: (locale) => invoke('gsm_set_locale', { locale }),

    // Server actions
    startServer: (profileId) => invoke('gsm_start_server', { profileId }),
    stopServer: (profileId, options) => invoke('gsm_stop_server', { profileId, options: options || {} }),
    restartServer: (profileId, options) => invoke('gsm_restart_server', { profileId, options: options || {} }),
    saveWorld: (profileId) => invoke('gsm_save_world', { profileId }),
    sendCommand: (profileId, command) => invoke('gsm_send_command', { profileId, command }),
    runQuickCommand: (profileId, lines) => invoke('gsm_run_quick_command', { profileId, lines }),
    broadcast: (profileId, message) => invoke('gsm_broadcast', { profileId, message }),
    runPlayerAction: (profileId, action, playerName, reason) =>
      invoke('gsm_run_player_action', { profileId, action, playerName, reason: reason || null }),
    createBackup: (profileId) => invoke('gsm_create_backup', { profileId }),
    deleteBackup: (profileId, fileName) => invoke('gsm_delete_backup', { profileId, fileName }),
    openFolder: (target) => invoke('gsm_open_folder', { target }),
    openExternalUrl: (url) => invoke('gsm_open_external_url', { url }),

    // Config & Discord actions
    upsertProfile: (profile) => invoke('gsm_upsert_profile', { profile }),
    deleteProfile: (profileId, options) => invoke('gsm_delete_profile', { profileId, options: options || {} }),
    testDiscordChannelSync: (profileId) => invoke('gsm_test_discord_channel_sync', { profileId }),
    updateGlobalSettings: (settings) => invoke('gsm_update_global_settings', { settings }),
    setLoginItemSetting: (enabled) => invoke('gsm_set_login_item_setting', { enabled: Boolean(enabled) }),
    getDiscordBotProfile: (tokenOverride) =>
      invoke('gsm_get_discord_bot_profile', { tokenOverride: tokenOverride || null }),
    updateDiscordBotProfile: (update, tokenOverride) =>
      invoke('gsm_update_discord_bot_profile', { update, tokenOverride: tokenOverride || null }),
    pickImageDataUri: () => invoke('gsm_pick_image_data_uri'),
    getPathForFile: (file) => (file && typeof file.path === 'string' ? file.path : ''),

    // Server files, mods & logs
    readServerProperties: (profileId) => invoke('gsm_read_server_properties', { profileId }),
    writeServerProperties: (profileId, updates) =>
      invoke('gsm_write_server_properties', { profileId, updates }),
    listMods: (profileId) => invoke('gsm_list_mods', { profileId }),
    toggleMod: (profileId, fileName, enable) =>
      invoke('gsm_toggle_mod', { profileId, fileName, enable: Boolean(enable) }),
    importMods: (profileId, sourcePaths) => invoke('gsm_import_mods', { profileId, sourcePaths }),
    pickModFiles: (profileId) => invoke('gsm_pick_mod_files', { profileId }),
    deleteMod: (profileId, fileName) => invoke('gsm_delete_mod', { profileId, fileName }),
    listLogFiles: (profileId) => invoke('gsm_list_log_files', { profileId }),
    readLogFile: (profileId, filePath, opts) =>
      invoke('gsm_read_log_file', { profileId, filePath, opts: opts || {} }),
    downloadLogFile: (profileId, filePath, mode) =>
      invoke('gsm_download_log_file', { profileId, filePath, mode: mode || 'auto' }),
    pullLatestLog: (profileId, count) =>
      invoke('gsm_pull_latest_log', { profileId, count: count == null ? 3 : Number(count) }),
    deleteLogFile: (profileId, filePath) => invoke('gsm_delete_log_file', { profileId, filePath }),
    clearPulledLogs: (profileId) => invoke('gsm_clear_pulled_logs', { profileId: profileId || null }),
    getAppLogsInfo: () => invoke('gsm_get_app_logs_info'),
    clearAppLogs: () => invoke('gsm_clear_app_logs'),
    pullAgentAppLogs: (nodeId, count) =>
      invoke('gsm_pull_agent_app_logs', { nodeId, count: count == null ? 5 : Number(count) }),
    clearAgentAppLogs: (nodeId) => invoke('gsm_clear_agent_app_logs', { nodeId }),

    // Telemetry & SteamCMD
    getMetricsHistory: (profileId, rangeHours) =>
      invoke('gsm_get_metrics_history', { profileId, rangeHours: rangeHours == null ? 1 : Number(rangeHours) }),
    getPlayerStats: (profileId) => invoke('gsm_get_player_stats', { profileId }),
    detectSteamCmd: (customPath, profileId) =>
      invoke('gsm_detect_steam_cmd', { customPath: customPath || null, profileId: profileId || null }),
    runSteamUpdate: (profileId) => invoke('gsm_run_steam_update', { profileId }),

    // App Auto-Updater
    getAppUpdateState: () => invoke('gsm_get_app_update_state'),
    checkForUpdates: () => invoke('gsm_check_for_updates'),
    downloadAndInstallUpdate: () => invoke('gsm_download_and_install_update'),
    skipUpdateVersion: (version) => invoke('gsm_skip_update_version', { version }),

    // LAN Cross-PC Discovery & Cybercafe Node Management
    getLanDiscovery: () => invoke('gsm_get_lan_discovery'),
    scanLanSubnet: (ports) => invoke('gsm_scan_lan_subnet', { ports: Array.isArray(ports) ? ports : null }),
    probeLanHost: (host, port) => invoke('gsm_probe_lan_host', { host, port: port == null ? null : Number(port) }),
    importLanServer: (target) => invoke('gsm_import_lan_server', { target }),
    getNodes: () => invoke('gsm_get_nodes'),
    addNode: (payload) => invoke('gsm_add_node', { payload }),
    disconnectNode: (nodeId) => invoke('gsm_disconnect_node', { nodeId }),
    removeNode: (nodeId) => invoke('gsm_remove_node', { nodeId }),
    reconnectNode: (nodeId) => invoke('gsm_reconnect_node', { nodeId }),
    shutdownAllOnNode: (nodeId, countdownSec) =>
      invoke('gsm_shutdown_all_on_node', { nodeId, countdownSec: countdownSec == null ? null : Number(countdownSec) }),
    shutdownAllNodes: (countdownSec) =>
      invoke('gsm_shutdown_all_nodes', { countdownSec: countdownSec == null ? null : Number(countdownSec) }),
    regenerateAgentKey: () => invoke('gsm_regenerate_agent_key'),

    // Frameless window controls
    windowReady: () => invoke('gsm_window_ready'),
    windowMinimize: () => invoke('gsm_window_minimize'),
    windowToggleMaximize: () => invoke('gsm_window_toggle_maximize'),
    windowIsMaximized: () => invoke('gsm_window_is_maximized'),
    windowClose: () => invoke('gsm_window_close'),
    windowStartDrag: () => invoke('gsm_window_start_drag'),
    windowStartResize: (direction) => invoke('gsm_window_start_resize', { direction }),
    windowSetZoom: (scale) => invoke('gsm_window_set_zoom', { scale: Number(scale) }),

    // Live event subscriptions
    onSnapshotUpdated: (cb) => subscribe('gsm:snapshotUpdated', cb),
    onConsoleLog: (cb) => subscribe('gsm:consoleLog', cb),
    onStateChanged: (cb) => subscribe('gsm:stateChanged', cb),
    onBackupCompleted: (cb) => subscribe('gsm:backupCompleted', cb),
    onServerCrashed: (cb) => subscribe('gsm:serverCrashed', cb),
    onServerAlert: (cb) => subscribe('gsm:serverAlert', cb),
    onServiceStatus: (cb) => subscribe('gsm:serviceStatus', cb),
    onUpdateAvailable: (cb) => subscribe('gsm:updateAvailable', cb),
    onUpdateProgress: (cb) => subscribe('gsm:updateProgress', cb),
    onLanUpdated: (cb) => subscribe('gsm:lanUpdated', cb),
    onNodesUpdated: (cb) => subscribe('gsm:nodesUpdated', cb),
    onProfilesUpdated: (cb) => subscribe('gsm:profilesUpdated', cb),
    onWindowState: (cb) => subscribe('gsm:windowState', cb),
  };

  // Wire Tauri v2 native drag-and-drop paths into the mods dropzone.
  if (tauri.event && typeof tauri.event.listen === 'function') {
    const isModsVisible = () => {
      const panel = document.getElementById('files-sub-mods');
      const tab = document.getElementById('tab-files');
      return Boolean(panel && panel.classList.contains('active') && tab && tab.classList.contains('active'));
    };
    tauri.event.listen('tauri://drag-enter', () => {
      if (!isModsVisible()) return;
      document.getElementById('mods-dropzone')?.classList.add('dragover');
    }).catch(() => {});
    tauri.event.listen('tauri://drag-leave', () => {
      document.getElementById('mods-dropzone')?.classList.remove('dragover');
    }).catch(() => {});
    tauri.event.listen('tauri://drag-drop', async (ev) => {
      const dz = document.getElementById('mods-dropzone');
      dz?.classList.remove('dragover');
      if (!isModsVisible()) return;
      const G = window.GSM_APP;
      const id = G?.state?.activeProfileId;
      const paths = Array.isArray(ev?.payload?.paths) ? ev.payload.paths.filter(Boolean) : [];
      if (!id || paths.length === 0) return;
      dz?.classList.add('disabled');
      try {
        if (G.isRemoteServerId(id)) {
          G.showToast(G.t('files.modUploadingRemote'), 'info');
        }
        const res = await window.gsm.importMods(id, paths);
        G.showToast(
          G.t(res.remote ? 'files.modUploadedRemote' : 'files.modDropped', {
            count: (res.imported || []).length,
            skipped: (res.skipped || []).length,
          }),
          'success'
        );
        await G.refreshFilesTab?.();
      } catch (err) {
        G.showToast(G.t('files.modDropFail', { err: G.translateError(err) }), 'error');
      } finally {
        dz?.classList.remove('disabled');
      }
    }).catch(() => {});
  }
})();
