(() => {
  const DICTS = {
    'zh-TW': {
      'title': 'GSM 接收器節點',
      'running': '● 接收器運行中 (Port {port})',
      'stopped': '● 接收器已停止',
      'autostart': '開機自啟',
      'securityLock': '安全鎖定',
      'securityLockTitle': '開啟後，遠端主控端不可新增設定檔、修改執行檔／工作目錄或遠端刪除伺服器檔案',
      'checkUpdate': '檢查更新',
      'checking': '檢查中...',
      'langBtn': 'EN',
      'pairingLabel': '主控端配對金鑰（請在主電腦「機台看板」輸入此金鑰）',
      'copyKey': '複製金鑰',
      'regenKey': '重設金鑰',
      'clientCountLabel': '已連線主控端',
      'localServers': '本機託管伺服器',
      'addServer': '＋ 指定伺服器路徑',
      'emptyServers': '尚未指定任何伺服器路徑，點擊右上角「＋ 指定伺服器路徑」新增。',
      'editorAdd': '指定伺服器路徑',
      'editorEdit': '編輯：{name}',
      'close': '關閉',
      'fieldId': 'ID（英文／數字）',
      'fieldName': '顯示名稱',
      'fieldAdapter': '遊戲核心',
      'fieldPort': '伺服器連接埠 (Port)',
      'fieldWorkdir': '伺服器資料夾 (Working Dir)',
      'pickDir': '選擇資料夾',
      'fieldExe': '啟動執行檔 (Executable)',
      'pickFile': '選擇檔案',
      'fieldArgs': '啟動參數 (Args)',
      'delete': '刪除',
      'saveServer': '儲存伺服器',
      'btnEdit': '路徑',
      'btnStart': '開啟',
      'btnSave': '存檔',
      'btnRestart': '重啟',
      'btnStop': '關服',
      'hostInfo': '{host} · 區網 IP：{ips}{fp}',
      'hostInfoLoading': '本機資訊讀取中...',
      'fpPart': ' · 節點指紋：{fp}',
      'noIp': '無',
      'keyUnset': '未設定',
      'connIdle': '● 接收器待機中',
      'phId': '例如 mc-survival',
      'phName': '例如 Minecraft 生存服',
      'phWorkdir': '例如 D:\\sever',
      'phExe': '例如 D:\\sever\\jre\\bin\\java.exe',
      'phArgs': '-Xms4G -Xmx8G -jar server.jar nogui',
      'defaultServerName': 'Minecraft 伺服器',
      'latMs': '延遲 {ms} ms',
      'stOffline': '離線',
      'stStarting': '啟動中',
      'stClosing': '關服中',
      'stMeasuring': '量測中',
      'stErr': '無法量測 ({err})',
      'updBannerTitleDefault': '發現新版本可更新',
      'updBannerSubDefault': '點擊查看更新內容並自動升級',
      'updBannerCta': '立即檢視 →',
      'updBannerTitle': '✨ 發現新版本 v{ver} 可更新',
      'updBannerSub': '點擊查看更新內容並升級',
      'updBannerSubAsset': '{name}{size} · 點擊查看更新內容',
      'updModalTitleDefault': '發現新版本可更新',
      'updModalTitleVer': '發現新版本 v{ver}',
      'updModalSubDefault': 'GitHub Releases 自動更新',
      'updModalSubAsset': '安裝檔：{name}{size}',
      'updModalSubMissing': '請確認 GitHub Release 資產清單',
      'updModeUnpacked': '綠色免安裝版',
      'updModeDev': '開發模式 (Dev)',
      'updCurrent': '目前版本',
      'updLatest': '最新版本',
      'updNotesLabel': '更新內容說明',
      'updNotesEmpty': '（此版本未提供額外更新說明）',
      'updRunningWarn': '⚠️ 偵測到本機仍有託管伺服器運行中！點選「立即下載並更新」會在套用前自動進行安全存檔與倒數關服。',
      'updPreparing': '準備下載...',
      'updDownloading': '正在下載更新...',
      'updSkip': '跳過此版本',
      'updOpenGh': '前往 GitHub',
      'updLater': '稍後提醒',
      'updInstall': '立即下載並更新',
      'updDevInstall': '下載新版檔案 (Dev測試)',
      'updRetry': '重試更新',
      'updRestarting': '正在關閉並重啟...',
      'updStartedToast': '更新程序已啟動，即將自動重啟 GSM Agent！',
      'updDevDoneToast': '開發模式下載測試完成：{path}',
      'updSkippedToast': '已跳過 v{ver} 提醒',
      'updFailed': '更新失敗：{err}',
      'updCheckFailed': '檢查更新失敗：{err}',
      'updOpenLog': '查看更新日誌',
      'updLatestToast': '目前 v{ver} 已是最新版本',
      'unknownErr': '未知錯誤',
      'toastCopied': '已複製配對金鑰',
      'toastRegen': '已產生新的配對金鑰',
      'toastAutostartOn': '已開啟開機自動啟動',
      'toastAutostartOff': '已關閉開機自動啟動',
      'toastLockOn': '已開啟安全鎖定（禁止遠端改路徑／刪檔）',
      'toastLockOff': '已關閉安全鎖定',
      'toastStarted': '已送出開服指令',
      'toastSaved': '已送出存檔指令',
      'toastRestart': '已啟動重啟倒數',
      'toastStop': '已啟動安全關服倒數',
      'toastDeleted': '已刪除設定',
      'toastPathSaved': '已儲存伺服器路徑',
      'confirmRegen': '重設配對金鑰後，已連線的主控電腦需要重新輸入新金鑰配對，確定重設嗎？',
      'confirmDelete': '確定要刪除此伺服器設定？（不會刪除伺服器本體檔案）',
      'appLogsTitle': '系統除錯日誌 (Debug Logs)',
      'appLogsLoading': '正在讀取除錯日誌統計...',
      'appLogsSummary': '自動保留最近 {max} 次啟動日誌 · 目前共 {count} 份（{size}）',
      'openAppLogs': '開啟日誌資料夾',
      'clearAppLogs': '清除除錯日誌',
      'confirmClearAppLogs': '確定要移除所有 GSM Agent 除錯與崩潰日誌嗎？（目前運行中的日誌將清空內容）',
      'toastAppLogsCleared': '已清除 {count} 份舊除錯日誌並重設目前紀錄',
      'failed': '失敗：{err}',
    },
    en: {
      'title': 'GSM Agent Node',
      'running': '● Agent Running (Port {port})',
      'stopped': '● Agent Stopped',
      'autostart': 'Start at Login',
      'securityLock': 'Security Lock',
      'securityLockTitle': 'When enabled, remote masters cannot create profiles, change paths/executables, or delete server files.',
      'checkUpdate': 'Check Updates',
      'checking': 'Checking...',
      'langBtn': '繁中',
      'pairingLabel': 'Pairing Key (enter this in Master "Nodes Board")',
      'copyKey': 'Copy Key',
      'regenKey': 'Reset Key',
      'clientCountLabel': 'Connected Masters',
      'localServers': 'Managed Local Servers',
      'addServer': '+ Add Server Path',
      'emptyServers': 'No servers configured yet. Click "+ Add Server Path" to add one.',
      'editorAdd': 'Add Server Path',
      'editorEdit': 'Edit: {name}',
      'close': 'Close',
      'fieldId': 'ID (letters / digits)',
      'fieldName': 'Display Name',
      'fieldAdapter': 'Game Adapter',
      'fieldPort': 'Server Port',
      'fieldWorkdir': 'Working Directory',
      'pickDir': 'Browse',
      'fieldExe': 'Executable Path',
      'pickFile': 'Browse',
      'fieldArgs': 'Launch Args',
      'delete': 'Delete',
      'saveServer': 'Save Server',
      'btnEdit': 'Path',
      'btnStart': 'Start',
      'btnSave': 'Save',
      'btnRestart': 'Restart',
      'btnStop': 'Stop',
      'hostInfo': '{host} · LAN IP: {ips}{fp}',
      'hostInfoLoading': 'Reading local host info...',
      'fpPart': ' · Fingerprint: {fp}',
      'noIp': 'None',
      'keyUnset': 'Not set',
      'connIdle': '● Agent Standby',
      'phId': 'e.g. mc-survival',
      'phName': 'e.g. Minecraft SMP',
      'phWorkdir': 'e.g. D:\\sever',
      'phExe': 'e.g. D:\\sever\\jre\\bin\\java.exe',
      'phArgs': '-Xms4G -Xmx8G -jar server.jar nogui',
      'defaultServerName': 'Minecraft Server',
      'latMs': 'Ping {ms} ms',
      'stOffline': 'Offline',
      'stStarting': 'Starting',
      'stClosing': 'Closing',
      'stMeasuring': 'Probing',
      'stErr': 'Probe failed ({err})',
      'updBannerTitleDefault': 'Update Available',
      'updBannerSubDefault': 'Click to view release notes and auto-upgrade',
      'updBannerCta': 'View →',
      'updBannerTitle': '✨ Update v{ver} Available',
      'updBannerSub': 'Click to view release notes and upgrade',
      'updBannerSubAsset': '{name}{size} · Click to view release notes',
      'updModalTitleDefault': 'Update Available',
      'updModalTitleVer': 'Update v{ver} Available',
      'updModalSubDefault': 'GitHub Releases Auto-Updater',
      'updModalSubAsset': 'Asset: {name}{size}',
      'updModalSubMissing': 'Please check GitHub Release assets',
      'updModeUnpacked': 'Portable Folder',
      'updModeDev': 'Dev Mode',
      'updCurrent': 'Current',
      'updLatest': 'Latest',
      'updNotesLabel': 'Release Notes',
      'updNotesEmpty': '(No additional release notes provided)',
      'updRunningWarn': '⚠️ Managed servers are currently running. Updating will save worlds and safely stop them first.',
      'updPreparing': 'Preparing download...',
      'updDownloading': 'Downloading update...',
      'updSkip': 'Skip Version',
      'updOpenGh': 'Open GitHub',
      'updLater': 'Later',
      'updInstall': 'Download & Update',
      'updDevInstall': 'Download Asset (Dev)',
      'updRetry': 'Retry Update',
      'updRestarting': 'Closing & restarting...',
      'updStartedToast': 'Updater launched — restarting GSM Agent shortly!',
      'updDevDoneToast': 'Dev download test finished: {path}',
      'updSkippedToast': 'Skipped reminder for v{ver}',
      'updFailed': 'Update failed: {err}',
      'updCheckFailed': 'Update check failed: {err}',
      'updOpenLog': 'Open Log',
      'updLatestToast': 'Already on latest version v{ver}',
      'unknownErr': 'Unknown error',
      'toastCopied': 'Pairing key copied',
      'toastRegen': 'Generated a new pairing key',
      'toastAutostartOn': 'Start at login enabled',
      'toastAutostartOff': 'Start at login disabled',
      'toastLockOn': 'Security Lock enabled (blocks remote path edits / file deletes)',
      'toastLockOff': 'Security Lock disabled',
      'toastStarted': 'Start command sent',
      'toastSaved': 'Save command sent',
      'toastRestart': 'Restart countdown started',
      'toastStop': 'Safe shutdown countdown started',
      'toastDeleted': 'Profile deleted',
      'toastPathSaved': 'Server path saved',
      'confirmRegen': 'Resetting the pairing key will require all connected Masters to re-pair. Continue?',
      'confirmDelete': 'Delete this server profile? (Server files will NOT be deleted)',
      'appLogsTitle': 'Agent Debug Logs',
      'appLogsLoading': 'Loading debug log stats...',
      'appLogsSummary': 'Auto-keeps last {max} sessions · {count} file(s) ({size})',
      'openAppLogs': 'Open Logs Folder',
      'clearAppLogs': 'Remove Logs',
      'confirmClearAppLogs': 'Remove all GSM Agent debug & crash logs? (Active session log will be cleared)',
      'toastAppLogsCleared': 'Removed {count} old debug log(s) and cleared active log',
      'failed': 'Failed: {err}',
    },
  };

  let locale = (() => {
    const saved = localStorage.getItem('gsm_agent_locale');
    if (saved === 'en' || saved === 'zh-TW') return saved;
    return String(navigator.language || '').toLowerCase().startsWith('zh') ? 'zh-TW' : 'en';
  })();

  function t(key, params) {
    const dict = DICTS[locale] || DICTS['zh-TW'];
    let text = dict[key] !== undefined ? dict[key] : DICTS['zh-TW'][key] !== undefined ? DICTS['zh-TW'][key] : key;
    if (params) {
      text = String(text).replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, k) =>
        params[k] !== undefined ? String(params[k]) : `{${k}}`
      );
    }
    return text;
  }

  function applyI18n() {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-Hant';
    document.title = t('title');
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const key = el.getAttribute('data-i18n-title');
      if (key) el.setAttribute('title', t(key));
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key) el.setAttribute('placeholder', t(key));
    });
    const btn = document.getElementById('btn-toggle-lang');
    if (btn) btn.textContent = t('langBtn');
  }

  function setLocale(next, syncMain = true) {
    locale = next === 'en' ? 'en' : 'zh-TW';
    if (syncMain) {
      localStorage.setItem('gsm_agent_locale', locale);
      if (window.gsmAgent?.setLocale) {
        void window.gsmAgent.setLocale(locale).catch(() => undefined);
      }
    }
    applyI18n();
  }

  window.GSM_AGENT_I18N = {
    t,
    applyI18n,
    getLocale: () => locale,
    setLocale,
    DICTS,
  };
})();
