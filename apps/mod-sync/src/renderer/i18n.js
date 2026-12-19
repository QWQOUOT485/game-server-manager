(() => {
  const DICTS = {
    'zh-TW': {
      'title': 'GSM 玩家模組同步器',
      'badge': '唯讀安全同步',
      'subtitle': '貼上服主給的邀請碼，一鍵比對並安全同步模組（不誤刪自裝模組）',
      'langBtn': 'EN',
      'profileSection': '伺服器連線設定',
      'newProfile': '新增',
      'deleteProfile': '刪除',
      'selectNew': '（新伺服器設定）',
      'inviteLabel': '同步邀請碼（GSM-SYNC:...）',
      'invitePh': '貼上 GSM-SYNC:... 邀請碼',
      'dirLabel': '本機遊戲／模組資料夾',
      'dirPh': '例如 C:\\Games\\Minecraft\\mods',
      'browse': '瀏覽',
      'openDir': '開啟',
      'saveProfile': '記憶此設定',
      'checkBtn': '檢查更新',
      'checking': '檢查中...',
      'syncBtn': '開始同步',
      'syncing': '同步中...',
      'diffTitle': '差異預覽',
      'diffTitleServer': '{name} · 差異預覽',
      'diffSummary': '新增 {add} · 更新 {upd} · 移除 {rem} · 未變更 {ok} · 保留自裝 {keep}',
      'diffEmpty': '所有模組皆已與伺服器完全一致！',
      'badgeAdd': '新增',
      'badgeUpd': '更新',
      'badgeRem': '移除',
      'badgeOpt': '可選',
      'badgeKeep': '自裝保留',
      'badgeOk': '已一致',
      'srcCdn': 'CDN',
      'srcHost': '主機',
      'keepHint': '玩家自行安裝，同步時不會刪除',
      'remServer': '服主已從伺服器移除或停用',
      'remOpt': '取消勾選，將移除之前同步的選裝模組',
      'progWorking': '正在處理 {file} ({done}/{total})...',
      'progFallback': 'CDN 下載失敗，已自動切換為服主主機下載：{file}',
      'progDone': '同步完成！下載 {dl} 個（CDN {cdn} / 主機備援 {fb}），移除 {rem} 個。',
      'lockedWarn': '偵測到以下檔案被鎖定，請先關閉遊戲後再重試同步：{files}',
      'errList': '部分項目發生錯誤：{errs}',
      'toastSaved': '已記住此伺服器設定',
      'toastDeleted': '已刪除設定',
      'toastNeedInputs': '請先填入邀請碼與本機目標資料夾',
      'toastCheckFail': '檢查失敗：{err}',
      'toastSyncOk': '模組同步完成！',
      'toastSyncWarn': '同步結束，但部分檔案需要重試',
      'confirmDelete': '確定要移除這組已記憶的伺服器設定嗎？（不會刪除任何模組檔案）',
    },
    en: {
      'title': 'GSM ModSync',
      'badge': 'Read-Only Safe Sync',
      'subtitle': 'Paste your server invite code to preview and sync mods safely without touching local mods.',
      'langBtn': '繁中',
      'profileSection': 'Server Connection',
      'newProfile': 'New',
      'deleteProfile': 'Delete',
      'selectNew': '(New Server Profile)',
      'inviteLabel': 'Sync Invite Code (GSM-SYNC:...)',
      'invitePh': 'Paste GSM-SYNC:... invite code',
      'dirLabel': 'Local Game / Mod Folder',
      'dirPh': 'e.g. C:\\Games\\Minecraft\\mods',
      'browse': 'Browse',
      'openDir': 'Open',
      'saveProfile': 'Save Profile',
      'checkBtn': 'Check Updates',
      'checking': 'Checking...',
      'syncBtn': 'Sync Now',
      'syncing': 'Syncing...',
      'diffTitle': 'Diff Preview',
      'diffTitleServer': '{name} · Diff Preview',
      'diffSummary': 'Add {add} · Update {upd} · Remove {rem} · Up-to-date {ok} · Keep local {keep}',
      'diffEmpty': 'All mods are already up to date with the server!',
      'badgeAdd': 'Add',
      'badgeUpd': 'Update',
      'badgeRem': 'Remove',
      'badgeOpt': 'Optional',
      'badgeKeep': 'Local Keep',
      'badgeOk': 'Up-to-date',
      'srcCdn': 'CDN',
      'srcHost': 'Host',
      'keepHint': 'Installed locally — will never be removed by sync',
      'remServer': 'Removed or disabled on server',
      'remOpt': 'Unchecked — previously synced optional mod will be removed',
      'progWorking': 'Processing {file} ({done}/{total})...',
      'progFallback': 'CDN failed — falling back to host stream: {file}',
      'progDone': 'Done! Downloaded {dl} (CDN {cdn} / Host fallback {fb}), removed {rem}.',
      'lockedWarn': 'Files are locked — close the game and retry: {files}',
      'errList': 'Some items failed: {errs}',
      'toastSaved': 'Server profile saved',
      'toastDeleted': 'Profile deleted',
      'toastNeedInputs': 'Please enter an invite code and select a target folder',
      'toastCheckFail': 'Check failed: {err}',
      'toastSyncOk': 'Mod sync completed!',
      'toastSyncWarn': 'Sync finished with warnings — please check details',
      'confirmDelete': 'Remove this saved server profile? (No mod files will be deleted)',
    },
  };

  let locale = (() => {
    const saved = localStorage.getItem('gsm_sync_locale');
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
      localStorage.setItem('gsm_sync_locale', locale);
      void window.gsmSync?.setLocale?.(locale).catch(() => undefined);
    }
    applyI18n();
  }

  window.GSM_SYNC_I18N = { t, applyI18n, getLocale: () => locale, setLocale, DICTS };
})();
