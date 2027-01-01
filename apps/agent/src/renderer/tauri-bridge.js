// Tauri v2 bridge for GSM Agent renderer.
// No-op when running under Electron (window.gsmAgent already provided by preload.cjs).
(() => {
  if (window.gsmAgent) return;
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

  window.gsmAgent = {
    getState: () => invoke('agent_get_state'),
    copyKey: () => invoke('agent_copy_key'),
    regenerateKey: () => invoke('agent_regenerate_key'),
    setOpenAtLogin: (enabled) => invoke('agent_set_open_at_login', { enabled: Boolean(enabled) }),
    setSecurityLock: (enabled) => invoke('agent_set_security_lock', { enabled: Boolean(enabled) }),
    setTlsEnabled: (enabled) => invoke('agent_set_tls_enabled', { enabled: Boolean(enabled) }),
    copyTlsFingerprint: () => invoke('agent_copy_tls_fingerprint'),
    setLocale: (locale) => invoke('agent_set_locale', { locale: String(locale || 'auto') }),
    startServer: (id) => invoke('agent_start_server', { id: String(id || '') }),
    stopServer: (id) => invoke('agent_stop_server', { id: String(id || '') }),
    restartServer: (id) => invoke('agent_restart_server', { id: String(id || '') }),
    saveWorld: (id) => invoke('agent_save_world', { id: String(id || '') }),
    pickFolder: () => invoke('agent_pick_folder'),
    pickFile: () => invoke('agent_pick_file'),
    upsertProfile: (profile) => invoke('agent_upsert_profile', { profile }),
    deleteProfile: (id) => invoke('agent_delete_profile', { id: String(id || '') }),
    updateDiscordSettings: (payload) => invoke('agent_update_discord_settings', { payload }),
    getUpdateState: () => invoke('agent_get_update_state'),
    checkUpdate: () => invoke('agent_check_update'),
    skipUpdate: (version) => invoke('agent_skip_update', { version: String(version || '') }),
    installUpdate: () => invoke('agent_install_update'),
    openExternalUrl: (url) => invoke('agent_open_external_url', { url: String(url || '') }),
    openUpdateLog: () => invoke('agent_open_update_log'),
    openAppLogsFolder: () => invoke('agent_open_app_logs_folder'),
    clearAppLogs: () => invoke('agent_clear_app_logs'),
    windowReady: () => invoke('agent_window_ready'),
    windowMinimize: () => invoke('agent_window_minimize'),
    windowToggleMaximize: () => invoke('agent_window_toggle_maximize'),
    windowIsMaximized: () => invoke('agent_window_is_maximized'),
    windowClose: () => invoke('agent_window_close'),
    windowStartDrag: () => invoke('agent_window_start_drag'),
    windowStartResize: (direction) => invoke('agent_window_start_resize', { direction }),
    windowSetZoom: (scale) => invoke('agent_window_set_zoom', { scale: Number(scale) }),
    onStateUpdated: (cb) => subscribe('agent:stateUpdated', cb),
    onUpdateAvailable: (cb) => subscribe('agent:updateAvailable', cb),
    onUpdateProgress: (cb) => subscribe('agent:updateProgress', cb),
    onWindowState: (cb) => subscribe('agent:windowState', cb),
  };
})();
