(() => {
  const G = window.GSM_APP;

  let currentCheck = null;
  let isDownloading = false;

  const MODE_LABEL = {
    unpacked: '綠色免安裝版',
    dev: '開發模式 (Dev)',
  };

  function showUpdateModal(check, hasRunningServers = false) {
    if (!check) return;
    currentCheck = check;

    const modal = document.getElementById('modal-update');
    if (!modal) return;

    document.getElementById('upd-modal-title').textContent = check.releaseName || `發現新版本 v${check.latestVersion}`;
    document.getElementById('upd-modal-sub').textContent = check.asset
      ? `安裝檔：${check.asset.name}`
      : '請確認 GitHub Release 資產清單';
    document.getElementById('upd-mode-tag').textContent = MODE_LABEL[check.installMode] || check.installMode;
    document.getElementById('upd-current-ver').textContent = `v${check.currentVersion}`;
    document.getElementById('upd-latest-ver').textContent = `v${check.latestVersion}`;
    document.getElementById('upd-notes').textContent = (check.releaseNotes || '').trim() || '（此版本未提供額外更新說明）';

    const warnEl = document.getElementById('upd-running-warn');
    if (warnEl) warnEl.classList.toggle('hidden', !hasRunningServers);

    const progressBox = document.getElementById('upd-progress-box');
    if (progressBox && !isDownloading) progressBox.classList.add('hidden');

    const installBtn = document.getElementById('btn-upd-install');
    if (installBtn) {
      installBtn.disabled = !check.asset || isDownloading;
      installBtn.textContent = check.installMode === 'dev' ? '下載新版檔案 (Dev測試)' : '立即下載並更新';
    }

    modal.classList.remove('hidden');
  }

  function hideUpdateModal() {
    if (isDownloading) return;
    document.getElementById('modal-update')?.classList.add('hidden');
  }

  function updateSidebarBadge(check) {
    const pill = document.getElementById('pill-update-available');
    const verEl = document.getElementById('pill-update-version');
    if (!pill || !verEl) return;
    if (check?.hasUpdate) {
      currentCheck = check;
      verEl.textContent = `v${check.latestVersion}（點擊更新）`;
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }
  }

  async function triggerManualUpdateCheck() {
    const btnSidebar = document.getElementById('btn-check-update');
    const btnGlobal = document.getElementById('btn-gl-check-update');
    if (btnSidebar) btnSidebar.disabled = true;
    if (btnGlobal) btnGlobal.disabled = true;

    try {
      const res = await window.gsm.checkForUpdates();
      if (!res?.ok || !res.result) {
        G.showToast(`檢查更新失敗：${res?.error || '未知錯誤'}`, 'error');
        return;
      }

      const check = res.result;
      updateSidebarBadge(check);

      if (check.hasUpdate) {
        showUpdateModal(check, res.hasRunningServers);
      } else {
        G.showToast(`目前 v${check.currentVersion} 已是最新版本`, 'success');
      }
    } finally {
      if (btnSidebar) btnSidebar.disabled = false;
      if (btnGlobal) btnGlobal.disabled = false;
    }
  }

  async function initUpdaterUi() {
    try {
      const state = await window.gsm.getAppUpdateState();
      const label = document.getElementById('app-version-label');
      if (label && state?.currentVersion) {
        label.textContent = `v${state.currentVersion}`;
      }
      if (state?.lastCheck?.hasUpdate) {
        updateSidebarBadge(state.lastCheck);
      }
    } catch {
      // ignore
    }
  }

  function wireUpdaterEvents() {
    window.gsm.onUpdateAvailable((check) => {
      updateSidebarBadge(check);
      void window.gsm.getAppUpdateState().then((s) => {
        showUpdateModal(check, Boolean(s?.hasRunningServers));
      });
    });

    window.gsm.onUpdateProgress((evt) => {
      const box = document.getElementById('upd-progress-box');
      const msgEl = document.getElementById('upd-progress-msg');
      const pctEl = document.getElementById('upd-progress-pct');
      const fillEl = document.getElementById('upd-progress-fill');
      if (box) box.classList.remove('hidden');
      if (msgEl && evt.message) msgEl.textContent = evt.message;
      const pct = Math.max(0, Math.min(100, Number(evt.percent || 0)));
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (fillEl) fillEl.style.width = `${pct}%`;

      if (evt.stage === 'error') {
        isDownloading = false;
        const btn = document.getElementById('btn-upd-install');
        const skipBtn = document.getElementById('btn-upd-skip');
        const laterBtn = document.getElementById('btn-upd-later');
        if (btn) {
          btn.disabled = false;
          btn.textContent = '重試更新';
        }
        if (skipBtn) skipBtn.disabled = false;
        if (laterBtn) laterBtn.disabled = false;
      }
    });

    document.getElementById('btn-check-update')?.addEventListener('click', () => {
      void triggerManualUpdateCheck();
    });

    document.getElementById('btn-gl-check-update')?.addEventListener('click', () => {
      void triggerManualUpdateCheck();
    });

    document.getElementById('pill-update-available')?.addEventListener('click', async () => {
      if (currentCheck) {
        const s = await window.gsm.getAppUpdateState();
        showUpdateModal(currentCheck, Boolean(s?.hasRunningServers));
      } else {
        await triggerManualUpdateCheck();
      }
    });

    document.getElementById('btn-upd-later')?.addEventListener('click', hideUpdateModal);
    document.querySelector('#modal-update .modal-backdrop')?.addEventListener('click', hideUpdateModal);

    document.getElementById('btn-upd-open-gh')?.addEventListener('click', () => {
      if (currentCheck?.releaseUrl) {
        void window.gsm.openExternalUrl(currentCheck.releaseUrl);
      }
    });

    document.getElementById('btn-upd-skip')?.addEventListener('click', async () => {
      if (!currentCheck?.latestVersion || isDownloading) return;
      try {
        await window.gsm.skipUpdateVersion(currentCheck.latestVersion);
        updateSidebarBadge(null);
        hideUpdateModal();
        G.showToast(`已跳過 v${currentCheck.latestVersion} 提醒`, 'info');
      } catch (err) {
        G.showToast(`跳過失敗：${err.message}`, 'error');
      }
    });

    document.getElementById('btn-upd-install')?.addEventListener('click', async () => {
      if (isDownloading) return;
      isDownloading = true;
      const btn = document.getElementById('btn-upd-install');
      const skipBtn = document.getElementById('btn-upd-skip');
      const laterBtn = document.getElementById('btn-upd-later');
      if (btn) btn.disabled = true;
      if (skipBtn) skipBtn.disabled = true;
      if (laterBtn) laterBtn.disabled = true;

      const box = document.getElementById('upd-progress-box');
      if (box) box.classList.remove('hidden');

      let stayLocked = false;
      try {
        const res = await window.gsm.downloadAndInstallUpdate();
        if (!res?.ok) {
          G.showToast(`更新失敗：${res?.error || '未知錯誤'}`, 'error');
          return;
        }
        if (res.devMode) {
          G.showToast(`開發模式下載測試完成：${res.filePath}`, 'success');
          isDownloading = false;
          hideUpdateModal();
        } else {
          stayLocked = Boolean(res.installing);
          if (stayLocked && btn) {
            btn.textContent = '正在關閉並重啟...';
          }
          G.showToast('更新檔準備完成，正在關閉並自動重啟 App！', 'success');
        }
      } catch (err) {
        G.showToast(`更新失敗：${err.message}`, 'error');
      } finally {
        if (!stayLocked) {
          isDownloading = false;
          if (btn) btn.disabled = false;
          if (skipBtn) skipBtn.disabled = false;
          if (laterBtn) laterBtn.disabled = false;
        }
      }
    });
  }

  Object.assign(G, { initUpdaterUi, wireUpdaterEvents, triggerManualUpdateCheck });
})();
