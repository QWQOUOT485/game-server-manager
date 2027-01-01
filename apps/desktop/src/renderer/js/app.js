(() => {
  const G = window.GSM_APP;

  function switchTab(tabName) {
    const nextPanel = document.getElementById(`tab-${tabName}`);
    const changed = Boolean(nextPanel && !nextPanel.classList.contains('active'));
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tabName}`);
    });
    if (tabName === 'backups') {
      void G.refreshBackups();
    } else if (tabName === 'players') {
      void G.refreshPlayersTab();
    } else if (tabName === 'files') {
      void G.refreshFilesTab?.();
    } else if (tabName === 'telemetry') {
      void G.refreshTelemetryTab?.();
    } else if (tabName === 'lan') {
      void G.refreshLanTab?.();
    } else if (tabName === 'integrations') {
      void G.loadDiscordBotAppearance?.(true);
    }
    if (changed) {
      G.playTabVfx?.(tabName);
    }
  }

  let selectSeq = 0;

  async function selectProfile(profileId) {
    const seq = ++selectSeq;
    G.state.activeProfileId = profileId;
    G.state.isNewDraft = false;

    const active = G.getActiveProfile();
    G.renderSidebar();
    G.renderHeaderAndMetrics();
    G.renderConsole();
    G.renderQuickCommands();
    G.populateProfileForm(active);
    G.populateScheduleForm(active);

    const historyPromise = window.gsm
      .getConsoleHistory(profileId)
      .then((history) => {
        if (seq !== selectSeq) return;
        G.state.logs.set(profileId, history || []);
        G.renderConsole();
      })
      .catch((err) => {
        if (seq !== selectSeq) return;
        G.state.logs.set(profileId, []);
        G.renderConsole();
        G.showToast(G.t('toast.consoleLoadFailed', { err: G.translateError(err) }), 'error');
      });

    await Promise.all([
      historyPromise,
      G.refreshBackups(),
      G.refreshPlayersTab(),
      G.refreshFilesTab?.(),
      G.refreshTelemetryTab?.(),
    ]);
  }

  function wireNavigation() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.getElementById('btn-open-integrations').addEventListener('click', () => {
      switchTab('integrations');
    });

    document.getElementById('pill-agent')?.addEventListener('click', () => {
      switchTab('lan');
    });

    document.getElementById('pill-discord')?.addEventListener('click', () => {
      switchTab('integrations');
    });

    document.getElementById('btn-new-profile').addEventListener('click', () => {
      selectSeq += 1;
      G.state.isNewDraft = true;
      G.renderSidebar();
      G.renderHeaderAndMetrics();
      G.populateProfileForm(null);
      switchTab('settings');
    });

    document.getElementById('btn-toggle-lang')?.addEventListener('click', () => {
      const next = G.getLocale?.() === 'en' ? 'zh-TW' : 'en';
      G.setLocale?.(next, true);
    });
  }

  function wirePerfMode() {
    const syncPausedState = () => {
      const shouldPause = document.hidden || !document.hasFocus();
      document.body.classList.toggle('perf-paused', shouldPause);
      if (shouldPause) {
        document.getElementById('cursor-glow')?.classList.remove('active');
      }
    };
    document.addEventListener('visibilitychange', syncPausedState);
    window.addEventListener('blur', syncPausedState);
    window.addEventListener('focus', syncPausedState);
    syncPausedState();

    const ecoBtn = document.getElementById('btn-toggle-eco');
    const GLASS_THEMES = ['aurora', 'sakura', 'sunset', 'cyber'];
    const themeBtn = document.getElementById('btn-toggle-theme');

    let ecoEnabled = localStorage.getItem('gsm_perf_eco') === '1';
    let themeIdx = Math.max(0, GLASS_THEMES.indexOf(localStorage.getItem('gsm_glass_theme') || 'aurora'));

    const applyEco = (enabled) => {
      document.body.classList.toggle('perf-eco', enabled);
      if (ecoBtn) ecoBtn.textContent = G.t(enabled ? 'eco.saver' : 'eco.on');
    };

    const applyTheme = (idx) => {
      const picked = GLASS_THEMES[idx] || 'aurora';
      document.body.setAttribute('data-theme', picked);
      if (themeBtn) themeBtn.textContent = G.t(`theme.${picked}`);
      return idx;
    };

    const syncPerfLabels = () => {
      applyEco(ecoEnabled);
      applyTheme(themeIdx);
    };

    syncPerfLabels();

    ecoBtn?.addEventListener('click', () => {
      ecoEnabled = !ecoEnabled;
      localStorage.setItem('gsm_perf_eco', ecoEnabled ? '1' : '0');
      applyEco(ecoEnabled);
    });

    themeBtn?.addEventListener('click', () => {
      themeIdx = (themeIdx + 1) % GLASS_THEMES.length;
      const next = GLASS_THEMES[themeIdx];
      localStorage.setItem('gsm_glass_theme', next);
      applyTheme(themeIdx);
    });

    Object.assign(G, { syncPerfLabels });
  }

  function wireLiquidBackdrop() {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const glow = document.getElementById('cursor-glow');
    if (!glow) return;

    let targetX = -999;
    let targetY = -999;
    let currentX = -999;
    let currentY = -999;
    let rafId = 0;

    const tick = () => {
      rafId = 0;
      if (
        document.body.classList.contains('perf-paused') ||
        document.body.classList.contains('perf-eco')
      ) {
        return;
      }
      currentX += (targetX - currentX) * 0.12;
      currentY += (targetY - currentY) * 0.12;
      glow.style.transform = `translate3d(${currentX.toFixed(1)}px, ${currentY.toFixed(1)}px, 0)`;

      if (Math.abs(targetX - currentX) > 0.8 || Math.abs(targetY - currentY) > 0.8) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    window.addEventListener('pointermove', (e) => {
      if (
        document.body.classList.contains('perf-paused') ||
        document.body.classList.contains('perf-eco')
      ) {
        return;
      }
      targetX = e.clientX - 220;
      targetY = e.clientY - 220;
      if (currentX < -500) {
        currentX = targetX;
        currentY = targetY;
      }
      glow.classList.add('active');
      if (!rafId) {
        rafId = window.requestAnimationFrame(tick);
      }
    }, { passive: true });

    const hideGlow = () => glow.classList.remove('active');
    document.addEventListener('pointerleave', hideGlow);
    window.addEventListener('blur', hideGlow);
  }

  function wireTabVfxToggle() {
    const TAB_VFX_KEY = 'gsm_tab_vfx';
    const chk = document.getElementById('gl-tab-vfx');
    if (!chk) return;
    chk.checked = localStorage.getItem(TAB_VFX_KEY) !== '0';
    chk.addEventListener('change', (e) => {
      const enabled = Boolean(e.target.checked);
      localStorage.setItem(TAB_VFX_KEY, enabled ? '1' : '0');
      if (!enabled) {
        G.stopTabVfx?.();
      }
    });
  }

  async function init() {
    G.wireWindowChrome();
    G.wireDisplayControls();
    wireTabVfxToggle();
    wirePerfMode();
    wireLiquidBackdrop();
    wireNavigation();
    G.wireDashboardEvents();
    G.wireQuickCommandsEvents();
    G.wirePlayersEvents();
    G.wireBackupsEvents();
    G.wireSchedulesEvents();
    G.wireFilesEvents?.();
    G.wireTelemetryEvents?.();
    G.wireLanEvents?.();
    G.wireUpdaterEvents?.();
    G.wireSettingsEvents();
    void G.initUpdaterUi?.();

    let lastTelemetryRefreshMs = 0;
    window.gsm.onSnapshotUpdated((snap) => {
      G.state.snapshots.set(snap.profileId, snap);
      G.renderSidebar();
      if (snap.profileId === G.state.activeProfileId) {
        G.renderHeaderAndMetrics();
        const telemetryPanel = document.getElementById('tab-telemetry');
        const now = Date.now();
        if (telemetryPanel?.classList.contains('active') && now - lastTelemetryRefreshMs >= 2500) {
          lastTelemetryRefreshMs = now;
          void G.refreshTelemetryTab?.();
        }
      }
    });

    window.gsm.onConsoleLog((evt) => {
      G.appendConsoleLine(evt);
    });

    window.gsm.onBackupCompleted((rec) => {
      if (rec.profileId === G.state.activeProfileId) {
        void G.refreshBackups();
      }
    });

    window.gsm.onServerCrashed((evt) => {
      G.showToast(G.t('toast.crashed', { id: evt.profileId }), 'error');
    });

    window.gsm.onServerAlert?.((alert) => {
      const type = alert.severity === 'error' ? 'error' : 'info';
      G.showToast(`[${alert.profileName}] ${alert.message}`, type);
    });

    window.gsm.onServiceStatus((svc) => {
      G.state.services = svc;
      G.updateTlsFingerprintDisplay?.();
      G.renderSidebar();
    });

    window.gsm.onLanUpdated?.((snap) => {
      G.renderLanSnapshot?.(snap);
    });

    window.gsm.onNodesUpdated?.((payload) => {
      G.state.nodes = payload?.nodes || [];
      G.state.remoteServers = payload?.remoteServers || [];
      const activeRemoteIds = new Set(G.state.remoteServers.map((r) => r.remoteId));
      for (const key of Array.from(G.state.snapshots.keys())) {
        if (G.isRemoteServerId(key) && !activeRemoteIds.has(key)) {
          G.state.snapshots.delete(key);
        }
      }
      for (const key of Array.from(G.state.logs.keys())) {
        if (G.isRemoteServerId(key) && !activeRemoteIds.has(key)) {
          G.state.logs.delete(key);
        }
      }
      for (const rs of G.state.remoteServers) {
        if (rs?.snapshot?.profileId) {
          G.state.snapshots.set(rs.snapshot.profileId, rs.snapshot);
        }
      }
      if (
        !G.state.activeProfileId &&
        !G.state.isNewDraft &&
        G.state.remoteServers.length > 0
      ) {
        void selectProfile(G.state.remoteServers[0].remoteId);
        G.renderPairedNodes?.();
        if (document.getElementById('tab-lan')?.classList.contains('active')) {
          void G.refreshLanTab?.();
        }
        return;
      }
      if (
        G.isRemoteServerId(G.state.activeProfileId) &&
        !activeRemoteIds.has(G.state.activeProfileId)
      ) {
        const nextId = G.state.profiles[0]?.id || G.state.remoteServers[0]?.remoteId || null;
        G.state.activeProfileId = nextId;
        if (nextId) {
          void selectProfile(nextId);
        } else {
          G.renderSidebar();
          G.renderHeaderAndMetrics();
          G.populateProfileForm(null);
          G.populateScheduleForm(null);
          G.renderConsole();
          G.renderQuickCommands();
          void Promise.all([
            G.refreshBackups?.(),
            G.refreshPlayersTab?.(),
            G.refreshFilesTab?.(),
            G.refreshTelemetryTab?.(),
          ]);
        }
        G.renderPairedNodes?.();
        void G.refreshLanTab?.();
        return;
      }
      G.renderSidebar();
      G.renderHeaderAndMetrics();
      if (
        G.isRemoteServerId(G.state.activeProfileId) &&
        activeRemoteIds.has(G.state.activeProfileId) &&
        !G.state.isNewDraft &&
        !G.isProfileDirty?.()
      ) {
        const active = G.getActiveProfile();
        if (active) {
          G.populateProfileForm(active);
          G.populateScheduleForm(active);
          G.renderQuickCommands?.();
        }
      }
      G.renderPairedNodes?.();
      if (document.getElementById('tab-lan')?.classList.contains('active')) {
        void G.refreshLanTab?.();
      }
    });

    window.gsm.onProfilesUpdated?.((payload) => {
      G.state.profiles = payload?.profiles || [];
      for (const snap of payload?.snapshots || []) {
        if (snap?.profileId) G.state.snapshots.set(snap.profileId, snap);
      }
      const validLocalIds = new Set(G.state.profiles.map((p) => p.id));
      for (const key of Array.from(G.state.snapshots.keys())) {
        if (!G.isRemoteServerId(key) && !validLocalIds.has(key)) {
          G.state.snapshots.delete(key);
        }
      }
      if (!G.state.activeProfileId && !G.state.isNewDraft && G.state.profiles.length > 0) {
        void selectProfile(G.state.profiles[0].id);
        return;
      }
      if (
        G.state.activeProfileId &&
        !G.isRemoteServerId(G.state.activeProfileId) &&
        !validLocalIds.has(G.state.activeProfileId)
      ) {
        const nextId = G.state.profiles[0]?.id || G.state.remoteServers[0]?.remoteId || null;
        if (nextId) {
          void selectProfile(nextId);
          return;
        }
        G.state.activeProfileId = null;
        G.renderSidebar();
        G.renderHeaderAndMetrics();
        G.populateProfileForm(null);
        G.populateScheduleForm(null);
        G.renderConsole();
        G.renderQuickCommands();
        void Promise.all([
          G.refreshBackups?.(),
          G.refreshPlayersTab?.(),
          G.refreshFilesTab?.(),
          G.refreshTelemetryTab?.(),
        ]);
        return;
      }
      G.renderSidebar();
      G.renderHeaderAndMetrics();
      if (!G.state.isNewDraft && G.state.activeProfileId && !G.isRemoteServerId(G.state.activeProfileId)) {
        const active = G.getActiveProfile();
        G.populateProfileForm(active);
        G.populateScheduleForm(active);
      }
    });

    const initial = await window.gsm.getInitialState();
    if (initial?.appVersion) {
      const tbVer = document.getElementById('titlebar-ver-label');
      if (tbVer) tbVer.textContent = `v${initial.appVersion}`;
    }
    G.state.rootDir = initial.rootDir || '';
    G.state.profiles = initial.profiles || [];
    G.state.nodes = initial.nodes || [];
    G.state.remoteServers = initial.remoteServers || [];
    G.state.services = initial.services || G.state.services;
    const savedLocale = localStorage.getItem('gsm_locale');
    if (!savedLocale && (initial.locale === 'en' || initial.locale === 'zh-TW')) {
      G.setLocale?.(initial.locale, false);
    } else {
      G.applyI18n?.(document);
      if (savedLocale && (savedLocale === 'en' || savedLocale === 'zh-TW') && savedLocale !== initial.locale) {
        void window.gsm.setLocale?.(savedLocale).catch(() => undefined);
      }
    }
    for (const snap of initial.snapshots || []) {
      G.state.snapshots.set(snap.profileId, snap);
    }
    for (const rs of G.state.remoteServers) {
      if (rs?.snapshot?.profileId) {
        G.state.snapshots.set(rs.snapshot.profileId, rs.snapshot);
      }
    }

    await G.loadGlobalForm();

    const firstId = G.state.profiles[0]?.id || G.state.remoteServers[0]?.remoteId || null;
    if (firstId) {
      await selectProfile(firstId);
    } else {
      G.renderSidebar();
      G.renderHeaderAndMetrics();
      G.populateProfileForm(null);
    }

    setInterval(() => {
      const snap = G.getActiveSnapshot();
      if (snap?.state === 'closing') {
        G.renderHeaderAndMetrics();
      }
    }, 1000);

    G.previewTabVfx?.();
  }

  Object.assign(G, { switchTab, selectProfile });
  void init();
})();
