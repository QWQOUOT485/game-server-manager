(() => {
  const G = window.GSM_APP;

  function setProfileDirty(dirty) {
    const hint = document.getElementById('pf-dirty-hint');
    if (!hint) return;
    if (dirty) {
      hint.textContent = '尚有未儲存的變更';
      hint.classList.add('dirty-active');
    } else {
      hint.textContent = '設定已同步至磁碟';
      hint.classList.remove('dirty-active');
    }
  }

  function populateProfileForm(profile) {
    const isNew = !profile;
    const p = profile || {
      id: `server-${Date.now().toString().slice(-4)}`,
      name: '新遊戲伺服器',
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
        defaultShutdownMessage: '伺服器即將關閉，請注意保存進度',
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
          online: '🟢開-server',
          starting: '🟠啟動中-server',
          closing: '🟡關閉中-server',
          offline: '🔴關-server',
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
    document.getElementById('pf-args').value = (p.launch?.args || []).join(' ');

    document.getElementById('pf-host').value = p.network?.host || '127.0.0.1';
    document.getElementById('pf-port').value = p.network?.port || 25565;
    document.getElementById('pf-protocol').value = p.network?.protocol || 'tcp';

    document.getElementById('pf-countdown').value = p.adapterOptions?.defaultShutdownCountdownSec ?? 30;
    document.getElementById('pf-shutdown-msg').value =
      p.adapterOptions?.defaultShutdownMessage || '伺服器即將關閉，請注意保存進度';

    document.getElementById('pf-backup-sources').value = (p.backup?.sourceDirs || []).join(', ');
    document.getElementById('pf-backup-dir').value = p.backup?.outputDir || '';
    document.getElementById('pf-backup-keep').value = p.backup?.maxKeep ?? 10;
    document.getElementById('pf-backup-enabled').checked = p.backup?.enabled === true;
    document.getElementById('pf-backup-prestop').checked = p.backup?.backupBeforeShutdown === true;

    document.getElementById('pf-dc-status-ch').value = p.discord?.statusChannelId || '';
    document.getElementById('pf-dc-announce-ch').value = p.discord?.announceChannelId || '';
    document.getElementById('pf-dc-name-online').value = p.discord?.channelNames?.online || `🟢開-${p.id}`;
    document.getElementById('pf-dc-name-starting').value =
      p.discord?.channelNames?.starting || `🟠啟動中-${p.id}`;
    document.getElementById('pf-dc-name-closing').value =
      p.discord?.channelNames?.closing || `🟡關閉中-${p.id}`;
    document.getElementById('pf-dc-name-offline').value =
      p.discord?.channelNames?.offline || `🔴關-${p.id}`;

    document.getElementById('btn-delete-profile').disabled = isNew;
    setProfileDirty(false);
  }

  async function saveProfileFromForm() {
    const id = document.getElementById('pf-id').value.trim();
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      G.showToast('設定檔 ID 只能包含英數字、底線 (_) 與連字號 (-)', 'error');
      return null;
    }
    const name = document.getElementById('pf-name').value.trim();
    if (!name) {
      G.showToast('請輸入伺服器顯示名稱', 'error');
      return null;
    }
    const workingDir = document.getElementById('pf-workdir').value.trim();
    const executable = document.getElementById('pf-exe').value.trim();
    if (!workingDir || !executable) {
      G.showToast('請填寫伺服器工作目錄與執行檔路徑', 'error');
      return null;
    }

    const existing = G.state.profiles.find((p) => p.id === id);
    const argsText = document.getElementById('pf-args').value.trim();
    const args = argsText
      ? argsText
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
          online: document.getElementById('pf-dc-name-online').value.trim() || `🟢開-${id}`,
          starting: document.getElementById('pf-dc-name-starting').value.trim() || `🟠啟動中-${id}`,
          closing: document.getElementById('pf-dc-name-closing').value.trim() || `🟡關閉中-${id}`,
          offline: document.getElementById('pf-dc-name-offline').value.trim() || `🔴關-${id}`,
        },
        notifyOnStart: existing?.discord?.notifyOnStart ?? true,
        notifyOnShutdown: existing?.discord?.notifyOnShutdown ?? true,
        notifyOnCrash: existing?.discord?.notifyOnCrash ?? true,
      },
      schedules: existing?.schedules,
      quickCommands: existing?.quickCommands,
    };

    try {
      const saved = await window.gsm.upsertProfile(payload);
      const idx = G.state.profiles.findIndex((p) => p.id === saved.id);
      if (idx >= 0) G.state.profiles[idx] = saved;
      else G.state.profiles.push(saved);

      G.showToast(`設定檔「${saved.name}」已儲存`, 'success');
      await G.selectProfile(saved.id);
      return saved;
    } catch (err) {
      G.showToast(`儲存失敗：${err.message}`, 'error');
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
    document.getElementById('gl-web-enabled').checked = !!settings.enableStatusWeb;
    document.getElementById('gl-web-port').value = settings.statusWebPort || 3000;
    document.getElementById('gl-dc-enabled').checked = !!settings.enableDiscordBot;
    document.getElementById('gl-dc-token').value = settings.discordToken || '';
    document.getElementById('gl-dc-admins').value = settings.discordAdminUserIds || '';
    document.getElementById('gl-dc-roles').value = settings.discordAdminRoleIds || '';
    document.getElementById('gl-secret-rcon').value =
      settings.secretMcRcon || settings.secretCobblemonRcon || '';
    document.getElementById('gl-secret-pal').value = settings.secretPalworldRest || '';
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
      const res = await window.gsm.testDiscordChannelSync(saved.id);
      if (res?.ok) {
        G.showToast(`Discord 頻道名稱已同步為：${res.channelName}`, 'success');
      } else {
        G.showToast(`Discord 同步失敗：${res?.error || '未知錯誤'}`, 'error');
      }
    });

    document.getElementById('btn-delete-profile').addEventListener('click', async () => {
      const p = G.getActiveProfile();
      if (!p) return;
      if (!confirm(`確定要刪除伺服器設定檔「${p.name}」嗎？（不會刪除伺服器本體檔案）`)) return;
      try {
        await window.gsm.deleteProfile(p.id);
        G.state.profiles = G.state.profiles.filter((x) => x.id !== p.id);
        G.state.snapshots.delete(p.id);
        G.state.activeProfileId = G.state.profiles[0]?.id || null;
        G.showToast(`已刪除設定檔「${p.name}」`, 'success');
        G.renderSidebar();
        G.renderHeaderAndMetrics();
        if (G.state.activeProfileId) await G.selectProfile(G.state.activeProfileId);
      } catch (err) {
        G.showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-open-root-dir').addEventListener('click', () => {
      if (G.state.rootDir) {
        void window.gsm.openFolder(G.state.rootDir);
      }
    });

    document.getElementById('global-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const autoStart = document.getElementById('gl-autostart').checked;
        await window.gsm.setLoginItemSetting(autoStart);

        const svc = await window.gsm.updateGlobalSettings({
          enableStatusWeb: document.getElementById('gl-web-enabled').checked,
          statusWebHost: '0.0.0.0',
          statusWebPort: Number(document.getElementById('gl-web-port').value || 3000),
          enableDiscordBot: document.getElementById('gl-dc-enabled').checked,
          discordToken: document.getElementById('gl-dc-token').value.trim(),
          discordAdminUserIds: document.getElementById('gl-dc-admins').value.trim(),
          discordAdminRoleIds: document.getElementById('gl-dc-roles').value.trim(),
          secretMcRcon: document.getElementById('gl-secret-rcon').value,
          secretPalworldRest: document.getElementById('gl-secret-pal').value,
        });
        G.state.services = svc;
        G.renderSidebar();
        G.showToast('全域整合設定已儲存並即時套用', 'success');
      } catch (err) {
        G.showToast(`套用失敗：${err.message}`, 'error');
      }
    });
  }

  Object.assign(G, {
    setProfileDirty,
    populateProfileForm,
    saveProfileFromForm,
    loadGlobalForm,
    wireSettingsEvents,
  });
})();
