(() => {
  const G = window.GSM_APP;

  let currentCheck = null;
  let isDownloading = false;

  function getModeLabel(mode) {
    if (mode === 'portable' || mode === 'unpacked') return G.t('upd.mode.unpacked');
    if (mode === 'dev') return G.t('upd.mode.dev');
    return mode;
  }

  function showUpdateModal(check, hasRunningServers = false) {
    if (!check) return;
    currentCheck = check;

    const modal = document.getElementById('modal-update');
    if (!modal) return;

    document.getElementById('upd-modal-title').textContent =
      check.releaseName || G.t('upd.modalTitleVer', { ver: check.latestVersion });
    document.getElementById('upd-modal-sub').textContent = check.asset
      ? G.t('upd.modalSubAsset', { name: check.asset.name })
      : G.t('upd.modalSubMissing');
    document.getElementById('upd-mode-tag').textContent = getModeLabel(check.installMode);
    document.getElementById('upd-current-ver').textContent = `v${check.currentVersion}`;
    document.getElementById('upd-latest-ver').textContent = `v${check.latestVersion}`;
    document.getElementById('upd-notes').textContent =
      (check.releaseNotes || '').trim() || G.t('upd.notesEmpty');

    const warnEl = document.getElementById('upd-running-warn');
    if (warnEl) warnEl.classList.toggle('hidden', !hasRunningServers);

    const progressBox = document.getElementById('upd-progress-box');
    if (progressBox && !isDownloading) progressBox.classList.add('hidden');

    const installBtn = document.getElementById('btn-upd-install');
    if (installBtn) {
      installBtn.disabled = !check.asset || isDownloading;
      installBtn.textContent = check.installMode === 'dev' ? G.t('upd.devInstall') : G.t('upd.install');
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
      verEl.textContent = G.t('sidebar.update.click', { version: check.latestVersion });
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
        G.showToast(
          G.t('upd.checkFailed', { err: res?.error ? G.translateError(res.error) : G.t('common.unknown') }),
          'error'
        );
        return;
      }

      const check = res.result;
      updateSidebarBadge(check);

      if (check.hasUpdate) {
        showUpdateModal(check, res.hasRunningServers);
      } else {
        G.showToast(G.t('upd.alreadyLatest', { version: check.currentVersion }), 'success');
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
          btn.textContent = G.t('upd.retry');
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

    document.getElementById('btn-upd-open-gh')?.addEventListener('click', async () => {
      if (currentCheck?.releaseUrl) {
        try {
          await window.gsm.openExternalUrl(currentCheck.releaseUrl);
        } catch (err) {
          G.showToast(G.translateError(err), 'error');
        }
      }
    });

    document.getElementById('btn-upd-skip')?.addEventListener('click', async () => {
      if (!currentCheck?.latestVersion || isDownloading) return;
      try {
        await window.gsm.skipUpdateVersion(currentCheck.latestVersion);
        updateSidebarBadge(null);
        hideUpdateModal();
        G.showToast(G.t('upd.skipped', { ver: currentCheck.latestVersion }), 'info');
      } catch (err) {
        G.showToast(G.t('upd.skipFailed', { err: G.translateError(err) }), 'error');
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
          G.showToast(
            G.t('upd.failed', { err: res?.error ? G.translateError(res.error) : G.t('common.unknown') }),
            'error'
          );
          return;
        }
        if (res.devMode) {
          G.showToast(G.t('upd.devDone', { path: res.filePath }), 'success');
          isDownloading = false;
          hideUpdateModal();
        } else {
          stayLocked = Boolean(res.installing);
          if (stayLocked && btn) {
            btn.textContent = G.t('upd.restarting');
          }
          G.showToast(G.t('upd.started'), 'success');
        }
      } catch (err) {
        G.showToast(G.t('upd.failed', { err: G.translateError(err) }), 'error');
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

  function refreshUpdaterI18n() {
    updateSidebarBadge(currentCheck);
    const modal = document.getElementById('modal-update');
    if (modal && !modal.classList.contains('hidden') && currentCheck) {
      showUpdateModal(currentCheck, !document.getElementById('upd-running-warn')?.classList.contains('hidden'));
    }
  }

  Object.assign(G, { initUpdaterUi, wireUpdaterEvents, triggerManualUpdateCheck, refreshUpdaterI18n });
})();
