(() => {
  const G = window.GSM_APP;

  function switchTab(tabName) {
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
  }

  async function selectProfile(profileId) {
    G.state.activeProfileId = profileId;
    G.state.isNewDraft = false;

    const history = await window.gsm.getConsoleHistory(profileId);
    G.state.logs.set(profileId, history || []);

    const active = G.getActiveProfile();
    G.renderSidebar();
    G.renderHeaderAndMetrics();
    G.renderConsole();
    G.renderQuickCommands();
    G.populateProfileForm(active);
    G.populateScheduleForm(active);
    await Promise.all([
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

    document.getElementById('btn-new-profile').addEventListener('click', () => {
      G.state.isNewDraft = true;
      G.renderSidebar();
      G.renderHeaderAndMetrics();
      G.populateProfileForm(null);
      switchTab('settings');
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
    const applyEco = (enabled) => {
      document.body.classList.toggle('perf-eco', enabled);
      if (ecoBtn) ecoBtn.textContent = enabled ? '流光: 省電' : '流光: 開';
    };

    let ecoEnabled = localStorage.getItem('gsm_perf_eco') === '1';
    applyEco(ecoEnabled);

    ecoBtn?.addEventListener('click', () => {
      ecoEnabled = !ecoEnabled;
      localStorage.setItem('gsm_perf_eco', ecoEnabled ? '1' : '0');
      applyEco(ecoEnabled);
    });

    const GLASS_THEMES = [
      { id: 'aurora', label: '極光' },
      { id: 'sakura', label: '櫻花' },
      { id: 'sunset', label: '夕陽' },
      { id: 'cyber', label: '賽博' },
    ];
    const themeBtn = document.getElementById('btn-toggle-theme');
    const applyTheme = (themeId) => {
      const idx = Math.max(0, GLASS_THEMES.findIndex((t) => t.id === themeId));
      const picked = GLASS_THEMES[idx];
      document.body.setAttribute('data-theme', picked.id);
      if (themeBtn) themeBtn.textContent = picked.label;
      return idx;
    };
    let themeIdx = applyTheme(localStorage.getItem('gsm_glass_theme') || 'aurora');
    themeBtn?.addEventListener('click', () => {
      themeIdx = (themeIdx + 1) % GLASS_THEMES.length;
      const next = GLASS_THEMES[themeIdx];
      localStorage.setItem('gsm_glass_theme', next.id);
      applyTheme(next.id);
    });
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

  async function init() {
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
      G.showToast(`警告：伺服器 ${evt.profileId} 異常終止！`, 'error');
    });

    window.gsm.onServerAlert?.((alert) => {
      const type = alert.severity === 'error' ? 'error' : 'info';
      G.showToast(`[${alert.profileName}] ${alert.message}`, type);
    });

    window.gsm.onServiceStatus((svc) => {
      G.state.services = svc;
      G.renderSidebar();
    });

    window.gsm.onLanUpdated?.((snap) => {
      G.renderLanSnapshot?.(snap);
    });

    window.gsm.onNodesUpdated?.((payload) => {
      G.state.nodes = payload?.nodes || [];
      G.state.remoteServers = payload?.remoteServers || [];
      for (const rs of G.state.remoteServers) {
        if (rs?.snapshot?.profileId) {
          G.state.snapshots.set(rs.snapshot.profileId, rs.snapshot);
        }
      }
      if (
        G.isRemoteServerId(G.state.activeProfileId) &&
        !G.state.remoteServers.some((r) => r.remoteId === G.state.activeProfileId)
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
        }
        G.renderPairedNodes?.();
        return;
      }
      G.renderSidebar();
      G.renderHeaderAndMetrics();
      G.renderPairedNodes?.();
    });

    const initial = await window.gsm.getInitialState();
    G.state.rootDir = initial.rootDir || '';
    G.state.profiles = initial.profiles || [];
    G.state.nodes = initial.nodes || [];
    G.state.remoteServers = initial.remoteServers || [];
    G.state.services = initial.services || G.state.services;
    for (const snap of initial.snapshots || []) {
      G.state.snapshots.set(snap.profileId, snap);
    }
    for (const rs of G.state.remoteServers) {
      if (rs?.snapshot?.profileId) {
        G.state.snapshots.set(rs.snapshot.profileId, rs.snapshot);
      }
    }

    await G.loadGlobalForm();

    if (G.state.profiles.length > 0) {
      await selectProfile(G.state.profiles[0].id);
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
  }

  Object.assign(G, { switchTab, selectProfile });
  void init();
})();
