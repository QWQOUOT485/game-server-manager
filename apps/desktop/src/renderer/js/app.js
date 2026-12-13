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
    await Promise.all([G.refreshBackups(), G.refreshPlayersTab()]);
  }

  function wireNavigation() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.getElementById('btn-open-integrations').addEventListener('click', () => {
      switchTab('integrations');
    });

    document.getElementById('pill-web').addEventListener('click', () => {
      const web = G.state.services.statusWeb;
      if (web?.running) {
        void window.gsm.openExternalUrl(`http://127.0.0.1:${web.port}`);
      } else {
        switchTab('integrations');
      }
    });

    document.getElementById('btn-new-profile').addEventListener('click', () => {
      G.state.isNewDraft = true;
      G.renderSidebar();
      G.renderHeaderAndMetrics();
      G.populateProfileForm(null);
      switchTab('settings');
    });
  }

  async function init() {
    wireNavigation();
    G.wireDashboardEvents();
    G.wireQuickCommandsEvents();
    G.wirePlayersEvents();
    G.wireBackupsEvents();
    G.wireSchedulesEvents();
    G.wireSettingsEvents();

    window.gsm.onSnapshotUpdated((snap) => {
      G.state.snapshots.set(snap.profileId, snap);
      G.renderSidebar();
      if (snap.profileId === G.state.activeProfileId) {
        G.renderHeaderAndMetrics();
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

    window.gsm.onServiceStatus((svc) => {
      G.state.services = svc;
      G.renderSidebar();
    });

    const initial = await window.gsm.getInitialState();
    G.state.rootDir = initial.rootDir || '';
    G.state.profiles = initial.profiles || [];
    G.state.services = initial.services || G.state.services;
    for (const snap of initial.snapshots || []) {
      G.state.snapshots.set(snap.profileId, snap);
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
