(() => {
  const G = window.GSM_APP;

  let isProfileDirty = false;

  function setProfileDirty(dirty) {
    isProfileDirty = Boolean(dirty);
    const hint = document.getElementById('pf-dirty-hint');
    if (!hint) return;
    if (isProfileDirty) {
      hint.textContent = G.t('pf.dirtyUnsaved');
      hint.classList.add('dirty-active');
    } else {
      hint.textContent = G.t('pf.dirtySaved');
      hint.classList.remove('dirty-active');
    }
  }

  function refreshDirtyHint() {
    setProfileDirty(isProfileDirty);
  }

  function populateProfileForm(profile) {
    const isNew = !profile;
    const p = profile || {
      id: `server-${Date.now().toString().slice(-4)}`,
      name: G.t('pf.newServerName'),
      adapter: 'minecraft',
      enabled: true,
      publicVisible: true,
      launch: {
        workingDir: '',
        executable: '',
        args: ['-Xms4G', '-Xmx8G', '-jar', 'server.jar', 'nogui'],
        startupTimeoutSec: 180,
        shutdownTimeoutSec: 120,
      },
      network: { host: '127.0.0.1', port: 25565, protocol: 'tcp' },
      adapterOptions: {
        defaultShutdownCountdownSec: 30,
        defaultShutdownMessage: G.t('pf.defaultShutdownMsg'),
      },
      backup: {
        enabled: true,
        sourceDirs: ['world'],
        outputDir: '',
        maxKeep: 10,
        backupBeforeShutdown: false,
      },
      discord: {
        statusChannelId: '',
        announceChannelId: '',
        channelNames: {
          online: '🟢online-server',
          starting: '🟠starting-server',
          closing: '🟡closing-server',
          offline: '🔴offline-server',
        },
        notifyOnStart: true,
        notifyOnShutdown: true,
        notifyOnCrash: true,
      },
    };

    const idInput = document.getElementById('pf-id');
    idInput.value = p.id;
    idInput.readOnly = !isNew;
    document.getElementById('pf-name').value = p.name;
    document.getElementById('pf-adapter').value = p.adapter;
    document.getElementById('pf-enabled').checked = p.enabled !== false;
    document.getElementById('pf-public').checked = p.publicVisible !== false;

    document.getElementById('pf-workdir').value = p.launch?.workingDir || '';
    document.getElementById('pf-exe').value = p.launch?.executable || '';
    document.getElementById('pf-args').value = G.formatLaunchArgs
      ? G.formatLaunchArgs(p.launch?.args || [])
      : (p.launch?.args || []).join(' ');

    document.getElementById('pf-host').value = p.network?.host || '127.0.0.1';
    document.getElementById('pf-port').value = p.network?.port || 25565;
    document.getElementById('pf-protocol').value = p.network?.protocol || 'tcp';

    document.getElementById('pf-countdown').value = p.adapterOptions?.defaultShutdownCountdownSec ?? 30;
    document.getElementById('pf-shutdown-msg').value =
      p.adapterOptions?.defaultShutdownMessage || G.t('pf.defaultShutdownMsg');

    document.getElementById('pf-backup-sources').value = (p.backup?.sourceDirs || []).join(', ');
    document.getElementById('pf-backup-dir').value = p.backup?.outputDir || '';
    document.getElementById('pf-backup-keep').value = p.backup?.maxKeep ?? 10;
    document.getElementById('pf-backup-enabled').checked = p.backup?.enabled === true;
    document.getElementById('pf-backup-prestop').checked = p.backup?.backupBeforeShutdown === true;

    const shortId = G.isRemoteServerId(p.id) ? p.id.split('::')[2] || p.id : p.id;
    document.getElementById('pf-dc-status-ch').value = p.discord?.statusChannelId || '';
    document.getElementById('pf-dc-announce-ch').value = p.discord?.announceChannelId || '';
    document.getElementById('pf-dc-name-online').value = p.discord?.channelNames?.online || `🟢online-${shortId}`;
    document.getElementById('pf-dc-name-starting').value =
      p.discord?.channelNames?.starting || `🟠starting-${shortId}`;
    document.getElementById('pf-dc-name-closing').value =
      p.discord?.channelNames?.closing || `🟡closing-${shortId}`;
    document.getElementById('pf-dc-name-offline').value =
      p.discord?.channelNames?.offline || `🔴offline-${shortId}`;

    const setVal = (elId, val) => {
      const el = document.getElementById(elId);
      if (el) el.value = val;
    };
    const setChecked = (elId, checked) => {
      const el = document.getElementById(elId);
      if (el) el.checked = checked;
    };
    setChecked('pf-steam-enabled', p.steamUpdate?.enabled === true);
    setChecked('pf-steam-prebackup', p.steamUpdate?.backupBeforeUpdate !== false);
    setVal('pf-steam-appid', p.steamUpdate?.appId || '');
    setVal('pf-steam-branch', p.steamUpdate?.branch || '');
    setVal('pf-steam-cmdpath', p.steamUpdate?.steamCmdPath || '');

    setChecked('pf-ops-autorestart', p.smartOps?.autoRestartOnCrash === true);
    setChecked('pf-ops-dcwake', p.smartOps?.allowDiscordWakeStart === true);
    setVal('pf-ops-maxrestarts', p.smartOps?.maxCrashRestarts ?? 3);
    setVal('pf-ops-windowmin', p.smartOps?.crashWindowMin ?? 10);
    setVal('pf-ops-idlemin', p.smartOps?.idleShutdownMin ?? 0);
    setVal('pf-ops-memmb', p.smartOps?.alertMemoryThresholdMB ?? 0);
    setVal('pf-ops-latms', p.smartOps?.alertLatencyThresholdMs ?? 0);
    setVal('pf-ops-diskgb', p.smartOps?.alertDiskMinFreeGB ?? 0);

    document.getElementById('btn-delete-profile').disabled = isNew;
    setProfileDirty(false);
  }

  async function saveProfileFromForm() {
    const id = document.getElementById('pf-id').value.trim();
    const isValidLocalId = /^[a-zA-Z0-9_-]+$/.test(id);
    const isValidRemoteId = /^node::[a-zA-Z0-9_-]+::[a-zA-Z0-9_-]+$/.test(id);
    if (!id || (!isValidLocalId && !isValidRemoteId)) {
      G.showToast(G.t('pf.errInvalidId'), 'error');
      return null;
    }
    const shortId = G.isRemoteServerId(id) ? id.split('::')[2] || id : id;
    const name = document.getElementById('pf-name').value.trim();
    if (!name) {
      G.showToast(G.t('pf.errNeedName'), 'error');
      return null;
    }
    const hostValue = document.getElementById('pf-host').value.trim() || '127.0.0.1';
    const isRemoteHost = !['127.0.0.1', 'localhost', '0.0.0.0', '::1'].includes(hostValue.toLowerCase());
    const workingDir = document.getElementById('pf-workdir').value.trim();
    const executable = document.getElementById('pf-exe').value.trim();
    if (!isRemoteHost && (!workingDir || !executable)) {
      G.showToast(G.t('pf.errNeedPaths'), 'error');
      return null;
    }

    const existing = G.getAllProfiles().find((p) => p.id === id);
    const argsText = document.getElementById('pf-args').value.trim();
    const args = argsText
      ? G.parseLaunchArgs
        ? G.parseLaunchArgs(argsText)
        : argsText
            .split(/\r?\n|\s+/)
            .map((s) => s.trim())
            .filter(Boolean)
      : [];

    const payload = {
      id,
      name,
      adapter: document.getElementById('pf-adapter').value,
      enabled: document.getElementById('pf-enabled').checked,
      publicVisible: document.getElementById('pf-public').checked,
      ...(existing?.publicInfo ? { publicInfo: existing.publicInfo } : {}),
      launch: {
        workingDir,
        executable,
        args,
        startupTimeoutSec: existing?.launch?.startupTimeoutSec ?? 300,
        shutdownTimeoutSec: existing?.launch?.shutdownTimeoutSec ?? 180,
      },
      network: {
        host: document.getElementById('pf-host').value.trim() || '127.0.0.1',
        port: Number(document.getElementById('pf-port').value || 25565),
        protocol: document.getElementById('pf-protocol').value,
      },
      adapterOptions: {
        ...(existing?.adapterOptions || {}),
        defaultShutdownCountdownSec: Number(document.getElementById('pf-countdown').value || 30),
        defaultShutdownMessage: document.getElementById('pf-shutdown-msg').value.trim(),
      },
      backup: {
        enabled: document.getElementById('pf-backup-enabled').checked,
        sourceDirs: document
          .getElementById('pf-backup-sources')
          .value.split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        outputDir: document.getElementById('pf-backup-dir').value.trim(),
        maxKeep: Math.max(1, Number(document.getElementById('pf-backup-keep').value || 10)),
        backupBeforeShutdown: document.getElementById('pf-backup-prestop').checked,
        cronSchedule: existing?.backup?.cronSchedule || '',
      },
      discord: {
        statusChannelId: document.getElementById('pf-dc-status-ch').value.trim(),
        announceChannelId: document.getElementById('pf-dc-announce-ch').value.trim(),
        channelNames: {
          online: document.getElementById('pf-dc-name-online').value.trim() || `🟢online-${shortId}`,
          starting: document.getElementById('pf-dc-name-starting').value.trim() || `🟠starting-${shortId}`,
          closing: document.getElementById('pf-dc-name-closing').value.trim() || `🟡closing-${shortId}`,
          offline: document.getElementById('pf-dc-name-offline').value.trim() || `🔴offline-${shortId}`,
        },
        notifyOnStart: existing?.discord?.notifyOnStart ?? true,
        notifyOnShutdown: existing?.discord?.notifyOnShutdown ?? true,
        notifyOnCrash: existing?.discord?.notifyOnCrash ?? true,
      },
      schedules: existing?.schedules,
      quickCommands: existing?.quickCommands,
      steamUpdate: {
        enabled: document.getElementById('pf-steam-enabled')?.checked === true,
        appId: document.getElementById('pf-steam-appid')?.value.trim() || '',
        branch: document.getElementById('pf-steam-branch')?.value.trim() || '',
        steamCmdPath: document.getElementById('pf-steam-cmdpath')?.value.trim() || '',
        ...(existing?.steamUpdate?.installDir ? { installDir: existing.steamUpdate.installDir } : {}),
        backupBeforeUpdate: document.getElementById('pf-steam-prebackup')?.checked !== false,
        validate: existing?.steamUpdate?.validate === true,
      },
      smartOps: {
        autoRestartOnCrash: document.getElementById('pf-ops-autorestart')?.checked === true,
        allowDiscordWakeStart: document.getElementById('pf-ops-dcwake')?.checked === true,
        maxCrashRestarts: Math.max(1, Number(document.getElementById('pf-ops-maxrestarts')?.value || 3)),
        crashWindowMin: Math.max(1, Number(document.getElementById('pf-ops-windowmin')?.value || 10)),
        idleShutdownMin: Math.max(0, Number(document.getElementById('pf-ops-idlemin')?.value || 0)),
        alertMemoryThresholdMB: Math.max(0, Number(document.getElementById('pf-ops-memmb')?.value || 0)),
        alertLatencyThresholdMs: Math.max(0, Number(document.getElementById('pf-ops-latms')?.value || 0)),
        alertDiskMinFreeGB: Math.max(0, Number(document.getElementById('pf-ops-diskgb')?.value || 0)),
      },
    };

    try {
      const saved = await window.gsm.upsertProfile(payload);
      G.syncUpsertedProfile(saved);

      G.showToast(G.t('pf.saved', { name: saved.name }), 'success');
      await G.selectProfile(saved.id);
      return saved;
    } catch (err) {
      G.showToast(G.t('common.saveFailed', { err: G.translateError(err) }), 'error');
      return null;
    }
  }

  async function loadGlobalForm() {
    const [settings, loginEnabled] = await Promise.all([
      window.gsm.getGlobalSettings(),
      window.gsm.getLoginItemSetting(),
    ]);
    document.getElementById('gl-autostart').checked = !!loginEnabled;
    document.getElementById('gl-root-dir').value = G.state.rootDir || '';
    if (document.getElementById('gl-agent-enabled')) {
      document.getElementById('gl-agent-enabled').checked = settings.enableAgentServer !== false;
    }
    if (document.getElementById('gl-agent-port')) {
      document.getElementById('gl-agent-port').value = settings.agentPort || 3456;
    }
    G.state.agentHost = settings.agentHost || '0.0.0.0';
    if (document.getElementById('gl-agent-key')) {
      document.getElementById('gl-agent-key').value = settings.agentPairingKey || '';
    }
    const tlsChk = document.getElementById('gl-agent-tls');
    if (tlsChk) {
      tlsChk.checked = Boolean(settings.agentTlsEnabled);
    }
    updateTlsFingerprintDisplay();
    document.getElementById('gl-dc-enabled').checked = !!settings.enableDiscordBot;
    const dcLocaleEl = document.getElementById('gl-dc-locale');
    if (dcLocaleEl) dcLocaleEl.value = settings.discordLocale || 'auto';
    document.getElementById('gl-dc-token').value = settings.discordToken || '';
    document.getElementById('gl-dc-admins').value = settings.discordAdminUserIds || '';
    document.getElementById('gl-dc-roles').value = settings.discordAdminRoleIds || '';
    document.getElementById('gl-secret-rcon').value = settings.secretMcRcon || '';
    document.getElementById('gl-secret-pal').value = settings.secretPalworldRest || '';
    if (document.getElementById('gl-update-auto')) {
      document.getElementById('gl-update-auto').checked = settings.autoCheckUpdates !== false;
    }
    if (document.getElementById('gl-update-repo')) {
      document.getElementById('gl-update-repo').value =
        settings.updateRepo || 'QWQOUOT485/game-server-manager';
    }
    if (document.getElementById('gl-update-token')) {
      document.getElementById('gl-update-token').value = settings.githubUpdateToken || '';
    }

    applyThemeToInputs(settings.discordEmbedTheme);
    void loadDiscordBotAppearance(true);
    void refreshAppLogsCard();
  }

  function formatAppLogBytes(bytes) {
    const b = Number(bytes || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function refreshAppLogsCard() {
    const summaryEl = document.getElementById('applog-summary');
    if (!summaryEl) return;
    try {
      const info = await window.gsm.getAppLogsInfo();
      summaryEl.textContent = G.t('gl.appLogsSummary', {
        max: info?.maxKeep || 5,
        count: info?.count || 0,
        size: formatAppLogBytes(info?.totalBytes || 0),
      });
    } catch {
      // ignore if preload unavailable
    }
  }

  const THEME_KEYS = ['online', 'starting', 'closing', 'offline', 'players', 'crashed', 'empty'];
  const THEME_PRESETS = {
    neon: {
      online: '#00f5a0',
      starting: '#ff7b00',
      closing: '#ffd60a',
      offline: '#ff2e63',
      players: '#00d9ff',
      crashed: '#d90429',
      empty: '#8b5cf6',
    },
    glass: {
      online: '#34d399',
      starting: '#fb923c',
      closing: '#facc15',
      offline: '#f87171',
      players: '#60a5fa',
      crashed: '#ef4444',
      empty: '#94a3b8',
    },
    cyber: {
      online: '#22d3ee',
      starting: '#f472b6',
      closing: '#fde047',
      offline: '#fb7185',
      players: '#a78bfa',
      crashed: '#f43f5e',
      empty: '#6366f1',
    },
  };

  const botAppearanceDraft = {
    avatarDataUri: undefined,
    bannerDataUri: undefined,
    currentAvatarUrl: null,
    currentBannerUrl: null,
    loadedProfileId: null,
    loadedError: null,
    avatarStatusKey: 'dc.avatarKeep',
    bannerStatusKey: 'dc.bannerKeep',
    pendingAvatarName: null,
    pendingBannerName: null,
  };

  function refreshDiscordAppearanceI18n() {
    const statusEl = document.getElementById('dc-preview-status');
    const avatarLabel = document.getElementById('dc-avatar-file-label');
    const bannerLabel = document.getElementById('dc-banner-file-label');
    if (statusEl) {
      if (botAppearanceDraft.loadedProfileId) {
        statusEl.textContent = `App ID: ${botAppearanceDraft.loadedProfileId}`;
      } else if (botAppearanceDraft.loadedError) {
        statusEl.textContent = G.translateError(botAppearanceDraft.loadedError);
      }
    }
    if (avatarLabel) {
      avatarLabel.textContent = botAppearanceDraft.pendingAvatarName
        ? G.t('dc.pendingFile', { name: botAppearanceDraft.pendingAvatarName })
        : G.t(botAppearanceDraft.avatarStatusKey || 'dc.avatarKeep');
    }
    if (bannerLabel) {
      if (botAppearanceDraft.bannerDataUri === null) {
        bannerLabel.textContent = G.t('dc.bannerClearPending');
      } else if (botAppearanceDraft.pendingBannerName) {
        bannerLabel.textContent = G.t('dc.pendingFile', { name: botAppearanceDraft.pendingBannerName });
      } else {
        bannerLabel.textContent = G.t(botAppearanceDraft.bannerStatusKey || 'dc.bannerKeep');
      }
    }
    renderBotAppearancePreview();
  }

  function collectEmbedThemeFromInputs() {
    const theme = {};
    for (const key of THEME_KEYS) {
      const el = document.getElementById(`dc-col-${key}`);
      if (el?.value) theme[key] = el.value;
    }
    return theme;
  }

  function refreshEmbedColorPreview() {
    for (const key of THEME_KEYS) {
      const input = document.getElementById(`dc-col-${key}`);
      const hexLabel = document.getElementById(`dc-hex-${key}`);
      const chip = document.querySelector(`.dc-strip-chip[data-key="${key}"]`);
      const val = input?.value || THEME_PRESETS.neon[key];
      if (hexLabel) hexLabel.textContent = val.toLowerCase();
      if (chip) chip.style.borderLeftColor = val;
    }
  }

  function applyThemeToInputs(theme) {
    const merged = { ...THEME_PRESETS.neon, ...(theme || {}) };
    for (const key of THEME_KEYS) {
      const input = document.getElementById(`dc-col-${key}`);
      if (input) input.value = merged[key];
    }
    refreshEmbedColorPreview();
  }

  function renderBotAppearancePreview() {
    const avatarEl = document.getElementById('dc-preview-avatar');
    const fallbackEl = document.getElementById('dc-preview-avatar-fallback');
    const bannerEl = document.getElementById('dc-preview-banner');
    const nameEl = document.getElementById('dc-preview-name');
    const bioEl = document.getElementById('dc-preview-bio');
    const countEl = document.getElementById('dc-app-bio-count');

    const usernameInput = document.getElementById('dc-app-username');
    const bioInput = document.getElementById('dc-app-bio');

    if (nameEl) nameEl.textContent = usernameInput?.value.trim() || G.t('sidebar.discord');
    const bioText = bioInput?.value || '';
    if (bioEl) bioEl.textContent = bioText || G.t('dc.bioEmpty');
    if (countEl) countEl.textContent = `${bioText.length} / 400`;

    const avatarSrc =
      botAppearanceDraft.avatarDataUri !== undefined
        ? botAppearanceDraft.avatarDataUri
        : botAppearanceDraft.currentAvatarUrl;
    if (avatarEl && fallbackEl) {
      if (avatarSrc) {
        avatarEl.src = avatarSrc;
        avatarEl.classList.remove('hidden');
        fallbackEl.classList.add('hidden');
      } else {
        avatarEl.removeAttribute('src');
        avatarEl.classList.add('hidden');
        fallbackEl.classList.remove('hidden');
      }
    }

    if (bannerEl) {
      const bannerSrc =
        botAppearanceDraft.bannerDataUri !== undefined
          ? botAppearanceDraft.bannerDataUri
          : botAppearanceDraft.currentBannerUrl;
      const safeBannerUrl =
        typeof bannerSrc === 'string' &&
        (/^(https:\/\/cdn\.discordapp\.com\/[^\s"'()\\]+)$/i.test(bannerSrc) ||
          /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(bannerSrc))
          ? bannerSrc
          : '';
      bannerEl.style.backgroundImage = safeBannerUrl ? `url("${safeBannerUrl}")` : '';
    }
  }

  async function loadDiscordBotAppearance(silent = false) {
    const statusEl = document.getElementById('dc-preview-status');
    const token = document.getElementById('gl-dc-token')?.value.trim() || '';
    const res = await window.gsm.getDiscordBotProfile(token || undefined);
    if (!res?.ok || !res.profile) {
      botAppearanceDraft.loadedProfileId = null;
      botAppearanceDraft.loadedError = res?.error || null;
      if (statusEl) {
        statusEl.textContent = res?.error ? G.translateError(res.error) : G.t('dc.notLoaded');
      }
      if (!silent) {
        G.showToast(
          G.t('dc.loadFail', { err: res?.error ? G.translateError(res.error) : G.t('common.unknown') }),
          'error'
        );
      }
      return;
    }

    const p = res.profile;
    botAppearanceDraft.avatarDataUri = undefined;
    botAppearanceDraft.bannerDataUri = undefined;
    botAppearanceDraft.currentAvatarUrl = p.avatarUrl || null;
    botAppearanceDraft.currentBannerUrl = p.bannerUrl || null;
    botAppearanceDraft.loadedProfileId = p.id || '—';
    botAppearanceDraft.loadedError = null;
    botAppearanceDraft.pendingAvatarName = null;
    botAppearanceDraft.pendingBannerName = null;
    botAppearanceDraft.avatarStatusKey = p.avatarHash ? 'dc.avatarOnline' : 'dc.avatarUnset';
    botAppearanceDraft.bannerStatusKey = p.bannerHash ? 'dc.bannerOnline' : 'dc.bannerUnset';

    const usernameInput = document.getElementById('dc-app-username');
    const bioInput = document.getElementById('dc-app-bio');
    if (usernameInput) usernameInput.value = p.username || '';
    if (bioInput) bioInput.value = p.description || '';

    refreshDiscordAppearanceI18n();
    if (!silent) {
      G.showToast(G.t('dc.loaded', { name: p.username }), 'success');
    }
  }

  function updateTlsFingerprintDisplay() {
    const row = document.getElementById('gl-agent-tls-fp-row');
    const input = document.getElementById('gl-agent-tls-fp');
    const fp = G.state.services?.agentServer?.tlsFingerprint || '';
    const tlsOn = Boolean(G.state.services?.agentServer?.tlsEnabled);
    if (row && input) {
      row.classList.toggle('hidden', !tlsOn || !fp);
      input.value = fp;
    }
  }

  async function saveGlobalSettingsWithTheme() {
    const autoStart = document.getElementById('gl-autostart').checked;
    await window.gsm.setLoginItemSetting(autoStart);

    const svc = await window.gsm.updateGlobalSettings({
      enableAgentServer: document.getElementById('gl-agent-enabled')?.checked !== false,
      agentHost: G.state.agentHost || '0.0.0.0',
      agentPort: Number(document.getElementById('gl-agent-port')?.value || 3456),
      agentPairingKey: document.getElementById('gl-agent-key')?.value.trim() || undefined,
      agentTlsEnabled: Boolean(document.getElementById('gl-agent-tls')?.checked),
      enableDiscordBot: document.getElementById('gl-dc-enabled').checked,
      discordLocale: document.getElementById('gl-dc-locale')?.value || 'auto',
      discordToken: document.getElementById('gl-dc-token').value.trim(),
      discordAdminUserIds: document.getElementById('gl-dc-admins').value.trim(),
      discordAdminRoleIds: document.getElementById('gl-dc-roles').value.trim(),
      discordEmbedTheme: collectEmbedThemeFromInputs(),
      secretMcRcon: document.getElementById('gl-secret-rcon').value,
      secretPalworldRest: document.getElementById('gl-secret-pal').value,
      autoCheckUpdates: document.getElementById('gl-update-auto')?.checked !== false,
      updateRepo: document.getElementById('gl-update-repo')?.value.trim() || 'QWQOUOT485/game-server-manager',
      githubUpdateToken: document.getElementById('gl-update-token')?.value.trim() || '',
    });
    G.state.services = svc;
    updateTlsFingerprintDisplay();
    G.renderSidebar();
  }

  function wireSettingsEvents() {
    const profileForm = document.getElementById('profile-form');
    profileForm.addEventListener('input', () => setProfileDirty(true));
    profileForm.addEventListener('change', () => setProfileDirty(true));
    profileForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      await saveProfileFromForm();
    });

    document.getElementById('btn-test-dc-sync').addEventListener('click', async () => {
      const saved = await saveProfileFromForm();
      if (!saved) return;
      try {
        const res = await window.gsm.testDiscordChannelSync(saved.id);
        if (res?.ok) {
          G.showToast(G.t('pf.dcSynced', { name: res.channelName }), 'success');
        } else {
          G.showToast(G.t('pf.dcSyncFail', { err: G.translateError(res?.error || G.t('common.unknown')) }), 'error');
        }
      } catch (err) {
        G.showToast(G.t('pf.dcSyncFail', { err: G.translateError(err) }), 'error');
      }
    });

    document.getElementById('btn-delete-profile').addEventListener('click', async () => {
      const p = G.getActiveProfile();
      if (!p) return;
      if (!confirm(G.t('pf.confirmDelete', { name: p.name }))) return;
      try {
        await window.gsm.deleteProfile(p.id, { deleteFiles: false });
        G.showToast(G.t('pf.deleted', { name: p.name }), 'success');
        await G.afterProfileRemoved(p.id);
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    document.getElementById('btn-open-root-dir').addEventListener('click', async () => {
      if (G.state.rootDir) {
        try {
          await window.gsm.openFolder({ kind: 'root' });
        } catch (err) {
          G.showToast(G.translateError(err), 'error');
        }
      }
    });

    document.getElementById('btn-regen-agent-key')?.addEventListener('click', async () => {
      if (!confirm(G.t('gl.confirmRegenKey'))) return;
      try {
        const next = await window.gsm.regenerateAgentKey();
        const input = document.getElementById('gl-agent-key');
        if (input) input.value = next;
        G.showToast(G.t('gl.regenKeyOk', { key: next }), 'success');
      } catch (err) {
        G.showToast(G.t('gl.regenKeyFail', { err: G.translateError(err) }), 'error');
      }
    });

    document.getElementById('global-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await saveGlobalSettingsWithTheme();
        G.showToast(G.t('gl.saved'), 'success');
        void loadDiscordBotAppearance(true);
      } catch (err) {
        G.showToast(G.t('common.applyFailed', { err: G.translateError(err) }), 'error');
      }
    });

    document.getElementById('dc-app-username')?.addEventListener('input', renderBotAppearancePreview);
    document.getElementById('dc-app-bio')?.addEventListener('input', renderBotAppearancePreview);

    document.getElementById('btn-copy-tls-fp')?.addEventListener('click', async () => {
      const fp = document.getElementById('gl-agent-tls-fp')?.value || '';
      if (!fp) return;
      try {
        await navigator.clipboard.writeText(fp);
        G.showToast(G.t('gl.copyTlsFpOk'), 'success');
      } catch {
        G.showToast(G.t('gl.copyTlsFpOk'), 'info');
      }
    });

    document.getElementById('btn-applog-open')?.addEventListener('click', async () => {
      try {
        await window.gsm.openFolder({ kind: 'appLogs' });
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    const clearAppLogsBtn = document.getElementById('btn-applog-clear');
    clearAppLogsBtn?.addEventListener('click', async () => {
      if (!confirm(G.t('gl.confirmClearAppLogs'))) return;
      clearAppLogsBtn.disabled = true;
      try {
        const res = await window.gsm.clearAppLogs();
        G.showToast(G.t('gl.appLogsCleared', { count: res?.deletedCount || 0 }), 'success');
        await refreshAppLogsCard();
      } catch (err) {
        G.showToast(G.t('common.failed', { err: G.translateError(err) }), 'error');
      } finally {
        clearAppLogsBtn.disabled = false;
      }
    });

    document.getElementById('btn-dc-load-profile')?.addEventListener('click', () => {
      void loadDiscordBotAppearance(false);
    });

    document.getElementById('btn-dc-pick-avatar')?.addEventListener('click', async () => {
      const picked = await window.gsm.pickImageDataUri();
      if (!picked?.ok) {
        if (picked?.error) G.showToast(G.translateError(picked.error), 'error');
        return;
      }
      botAppearanceDraft.avatarDataUri = picked.dataUri;
      botAppearanceDraft.pendingAvatarName = picked.fileName;
      refreshDiscordAppearanceI18n();
    });

    document.getElementById('btn-dc-pick-banner')?.addEventListener('click', async () => {
      const picked = await window.gsm.pickImageDataUri();
      if (!picked?.ok) {
        if (picked?.error) G.showToast(G.translateError(picked.error), 'error');
        return;
      }
      botAppearanceDraft.bannerDataUri = picked.dataUri;
      botAppearanceDraft.pendingBannerName = picked.fileName;
      refreshDiscordAppearanceI18n();
    });

    document.getElementById('btn-dc-clear-banner')?.addEventListener('click', () => {
      botAppearanceDraft.bannerDataUri = null;
      botAppearanceDraft.pendingBannerName = null;
      refreshDiscordAppearanceI18n();
    });

    document.getElementById('btn-dc-apply-profile')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-dc-apply-profile');
      const token = document.getElementById('gl-dc-token')?.value.trim() || '';
      const payload = {
        username: document.getElementById('dc-app-username')?.value.trim(),
        description: document.getElementById('dc-app-bio')?.value ?? '',
        syncAppIcon: document.getElementById('dc-app-sync-icon')?.checked !== false,
      };
      if (botAppearanceDraft.avatarDataUri !== undefined) {
        payload.avatarDataUri = botAppearanceDraft.avatarDataUri;
      }
      if (botAppearanceDraft.bannerDataUri !== undefined) {
        payload.bannerDataUri = botAppearanceDraft.bannerDataUri;
      }

      if (btn) btn.disabled = true;
      try {
        const res = await window.gsm.updateDiscordBotProfile(payload, token || undefined);
        if (!res?.ok || !res.profile) {
          G.showToast(
            G.t('dc.applyFail', { err: res?.error ? G.translateError(res.error) : G.t('common.unknown') }),
            'error'
          );
          return;
        }
        botAppearanceDraft.avatarDataUri = undefined;
        botAppearanceDraft.bannerDataUri = undefined;
        botAppearanceDraft.currentAvatarUrl = res.profile.avatarUrl || null;
        botAppearanceDraft.currentBannerUrl = res.profile.bannerUrl || null;
        botAppearanceDraft.loadedProfileId = res.profile.id || botAppearanceDraft.loadedProfileId;
        botAppearanceDraft.loadedError = null;
        botAppearanceDraft.pendingAvatarName = null;
        botAppearanceDraft.pendingBannerName = null;
        botAppearanceDraft.avatarStatusKey = res.profile.avatarHash ? 'dc.avatarUpdated' : 'dc.avatarUnset';
        botAppearanceDraft.bannerStatusKey = res.profile.bannerHash ? 'dc.bannerUpdated' : 'dc.bannerUnset';

        refreshDiscordAppearanceI18n();
        G.showToast(G.t('dc.applied'), 'success');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    for (const key of THEME_KEYS) {
      document.getElementById(`dc-col-${key}`)?.addEventListener('input', refreshEmbedColorPreview);
    }

    document.querySelectorAll('.dc-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = THEME_PRESETS[btn.dataset.preset];
        if (preset) applyThemeToInputs(preset);
      });
    });

    document.getElementById('btn-dc-save-colors')?.addEventListener('click', async () => {
      try {
        await saveGlobalSettingsWithTheme();
        G.showToast(G.t('dc.colorsSaved'), 'success');
      } catch (err) {
        G.showToast(G.t('dc.colorsFail', { err: G.translateError(err) }), 'error');
      }
    });

    document.getElementById('btn-steam-detect')?.addEventListener('click', async () => {
      const customPath = document.getElementById('pf-steam-cmdpath')?.value.trim() || '';
      try {
        const targetId = G.state.isNewDraft ? undefined : G.state.activeProfileId || undefined;
        const res = await window.gsm.detectSteamCmd(customPath || undefined, targetId);
        const hintEl = document.getElementById('steam-status-hint');
        if (res.found) {
          if (hintEl) hintEl.textContent = G.t('pf.steamFound', { path: res.executablePath });
          if (!customPath) {
            const input = document.getElementById('pf-steam-cmdpath');
            if (input) input.value = res.executablePath;
          }
          G.showToast(G.t('pf.steamFound', { path: res.executablePath }), 'success');
        } else {
          if (hintEl) hintEl.textContent = G.t('pf.steamNotFound');
          G.showToast(G.t('pf.steamNotFoundToast'), 'error');
        }
      } catch (err) {
        G.showToast(G.t('pf.steamDetectFail', { err: G.translateError(err) }), 'error');
      }
    });

    document.getElementById('btn-steam-update')?.addEventListener('click', async () => {
      const saved = await saveProfileFromForm();
      if (!saved) return;
      if (!saved.steamUpdate?.appId) {
        G.showToast(G.t('pf.steamNeedAppId'), 'error');
        return;
      }
      const btn = document.getElementById('btn-steam-update');
      const hintEl = document.getElementById('steam-status-hint');
      if (btn) btn.disabled = true;
      if (hintEl) hintEl.textContent = G.t('pf.steamRunning', { appId: saved.steamUpdate.appId });
      try {
        const res = await window.gsm.runSteamUpdate(saved.id);
        if (res.ok) {
          if (hintEl) hintEl.textContent = G.t('pf.steamDone', { appId: res.appId });
          G.showToast(G.t('pf.steamDone', { appId: res.appId }), 'success');
        } else {
          if (hintEl) hintEl.textContent = G.t('pf.steamExit', { code: res.exitCode });
          G.showToast(G.t('pf.steamErrToast', { code: res.exitCode }), 'error');
        }
      } catch (err) {
        if (hintEl) hintEl.textContent = G.t('pf.steamFail', { err: G.translateError(err) });
        G.showToast(G.t('pf.steamFail', { err: G.translateError(err) }), 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  Object.assign(G, {
    setProfileDirty,
    isProfileDirty: () => isProfileDirty,
    refreshDirtyHint,
    populateProfileForm,
    saveProfileFromForm,
    loadGlobalForm,
    loadDiscordBotAppearance,
    refreshDiscordAppearanceI18n,
    updateTlsFingerprintDisplay,
    wireSettingsEvents,
  });
})();
