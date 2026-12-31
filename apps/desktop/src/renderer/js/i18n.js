(() => {
  const G = window.GSM_APP;

  function detectInitialLocale() {
    const saved = localStorage.getItem('gsm_locale');
    if (saved === 'en' || saved === 'zh-TW') return saved;
    const nav = String(navigator.language || '').toLowerCase();
    return nav.startsWith('zh') ? 'zh-TW' : 'en';
  }

  let currentLocale = detectInitialLocale();

  const EN_BACKEND_MAP = [
    [/^找不到伺服器設定檔\s*[:(]?\s*([^)]+)?\)?$/, 'Server profile not found ($1)'],
    [/^無效的伺服器設定檔 ID$/, 'Invalid server profile ID'],
    [/^配對金鑰驗證失敗(?:，請重新配對)?$/, 'Pairing key authentication failed. Please re-pair.'],
    [/^配對金鑰簽章驗證失敗$/, 'Pairing HMAC signature verification failed'],
    [/^配對金鑰錯誤次數過多，請稍後再試$/, 'Too many failed attempts. Please try again later.'],
    [/^節點尚未設定配對金鑰，已拒絕未授權連線$/, 'Pairing key is not configured on this node.'],
    [/^此節點已開啟安全鎖定，禁止遠端刪除伺服器檔案$/, 'Security Lock enabled: remote file deletion is blocked.'],
    [/^此節點已開啟安全鎖定，禁止遠端刪除世界備份$/, 'Security Lock enabled: remote backup deletion is blocked.'],
    [/^此節點已開啟安全鎖定，禁止遠端新增設定檔或修改執行檔／工作目錄$/, 'Security Lock enabled: remote profile path edits are blocked.'],
    [/^主機指紋變更（疑似 IP 異動或區網偽造），請核對後重新配對$/, 'Host fingerprint changed. Please verify and re-pair.'],
    [/^目前已是最新版本(?:，無需更新)?$/, 'You are already on the latest version.'],
    [/^Release 缺少 SHA256SUMS\.txt 完整性校驗檔，已基於安全考量取消更新$/, 'Release missing SHA256SUMS.txt checksum. Update cancelled.'],
    [/^找不到遠端機台[:\s]*(.*)$/, 'Remote node not found: $1'],
    [/^不允許開啟未授權的資料夾路徑$/, 'Opening unauthorized folder path is not allowed.'],
    [/^尚未設定 Discord Bot Token$/, 'Discord Bot Token is not configured'],
    [/^尚未填寫狀態同步頻道 ID \(statusChannelId\)$/, 'Status channel ID (statusChannelId) is empty'],
    [/^Discord 機器人尚未連線就緒.*$/, 'Discord bot is not ready yet.'],
    [/^Discord 機器人未啟動.*$/, 'Discord bot is not running. Enable it in Global Settings first.'],
    [/^僅支援 PNG、JPG、WEBP 或 GIF 圖片$/, 'Only PNG, JPG, WEBP, or GIF images are supported.'],
    [/^圖片大小超過 Discord 限制（上限 8 MB）$/, 'Image exceeds Discord size limit (max 8 MB).'],
    [/^請輸入有效的玩家名稱.*$/, 'Please enter a valid player name (no spaces).'],
    [/^拒絕存取：日誌檔案不在允許的伺服器目錄中$/, 'Access denied: log file is outside allowed directories.'],
    [/^找不到日誌檔案[:：]\s*(.*)$/, 'Log file not found: $1'],
    [/^偵測到伺服器「(.+)」正在外部運行中.*$/, 'Server "$1" is running externally. Stop it first before SteamCMD update.'],
    [/^伺服器正在啟動中，請等待開服完成或離線後再執行備份$/, 'Server is starting up. Please wait until online or offline before backing up.'],
    [/^伺服器正在關閉倒數中，無法同時手動備份$/, 'Server is shutting down. Manual backup is disabled during countdown.'],
    [/^備份壓縮長時間無回應.*$/, 'Backup compression stalled (locked files suspected) and was aborted.'],
    [/^日誌檔案過大（超過 (?:20|25) MB 傳輸上限）$/, 'Log file exceeds the transfer size limit.'],
    [/^目前尚無可拉回的日誌檔案或主控台紀錄$/, 'No log files or console history available to pull yet.'],
    [/^此日誌檔案正由伺服器佔用中.*$/, 'Log file is locked by the running server; stop the server or select an older log.'],
    [/^遠端 Agent 目前沒有可拉回的除錯日誌$/, 'No debug logs available on the remote Agent yet.'],
    [/^不允許清理未授權的日誌資料夾$/, 'Clearing unauthorized log directory is not allowed.'],
  ];

  function t(key, params) {
    const dicts = window.GSM_LOCALES || {};
    const dict = dicts[currentLocale] || dicts['zh-TW'] || {};
    const fallback = dicts['zh-TW'] || {};
    let str = dict[key] !== undefined ? dict[key] : fallback[key] !== undefined ? fallback[key] : key;
    if (params && typeof params === 'object') {
      str = String(str).replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, k) =>
        params[k] !== undefined ? String(params[k]) : `{${k}}`
      );
    }
    return str;
  }

  function translateError(err) {
    let msg = err && err.message ? String(err.message) : String(err ?? '');
    msg = msg.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim();
    if (currentLocale === 'zh-TW' || !msg) return msg;
    for (const [re, rep] of EN_BACKEND_MAP) {
      if (re.test(msg)) return msg.replace(re, rep).replace(/\(\s*\)/g, '').trim();
    }
    return msg;
  }

  function syncLabels() {
    G.STATE_LABEL.online = t('state.online');
    G.STATE_LABEL.starting = t('state.starting');
    G.STATE_LABEL.closing = t('state.closing');
    G.STATE_LABEL.offline = t('state.offline');
    G.TRIGGER_LABEL.manual = t('trigger.manual');
    G.TRIGGER_LABEL.scheduled = t('trigger.scheduled');
    G.TRIGGER_LABEL['pre-shutdown'] = t('trigger.pre-shutdown');
  }

  function applyI18n(root = document) {
    syncLabels();
    document.documentElement.lang = currentLocale === 'en' ? 'en' : 'zh-Hant';
    document.title = t('app.title');

    root.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });
    root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key) el.setAttribute('placeholder', t(key));
    });
    root.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const key = el.getAttribute('data-i18n-title');
      if (key) el.setAttribute('title', t(key));
    });
    root.querySelectorAll('[data-i18n-aria]').forEach((el) => {
      const key = el.getAttribute('data-i18n-aria');
      if (key) el.setAttribute('aria-label', t(key));
    });

    const langBtn = document.getElementById('btn-toggle-lang');
    if (langBtn) {
      langBtn.textContent = t('sidebar.langBtn');
      langBtn.title = t('sidebar.langTitle');
    }
  }

  function getLocale() {
    return currentLocale;
  }

  function setLocale(nextLocale, syncMain = true) {
    currentLocale = nextLocale === 'en' ? 'en' : 'zh-TW';
    localStorage.setItem('gsm_locale', currentLocale);
    applyI18n(document);
    if (syncMain && window.gsm?.setLocale) {
      void window.gsm.setLocale(currentLocale).catch(() => undefined);
    }
    G.syncPerfLabels?.();
    G.renderSidebar?.();
    G.renderHeaderAndMetrics?.();
    G.renderQuickCommands?.();
    G.refreshDirtyHint?.();
    G.refreshUpdaterI18n?.();
    G.refreshDiscordAppearanceI18n?.();
    G.refreshScheduleLabels?.();
    if (document.getElementById('tab-players')?.classList.contains('active')) {
      void G.refreshPlayersTab?.();
    } else if (document.getElementById('tab-backups')?.classList.contains('active')) {
      void G.refreshBackups?.();
    } else if (document.getElementById('tab-files')?.classList.contains('active')) {
      void G.refreshFilesTab?.();
    } else if (document.getElementById('tab-telemetry')?.classList.contains('active')) {
      void G.refreshTelemetryTab?.();
    } else if (document.getElementById('tab-lan')?.classList.contains('active')) {
      void G.refreshLanTab?.();
    }
  }

  syncLabels();
  Object.assign(G, { t, getLocale, setLocale, applyI18n, translateError });
})();
