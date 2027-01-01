(() => {
  const I18N = window.GSM_AGENT_I18N;
  const t = (k, p) => (I18N ? I18N.t(k, p) : k);

  let state = null;
  let toastTimer = null;
  let currentUpdateCheck = null;
  let lastUpdateHasRunningServers = false;
  let isUpdating = false;
  let editingProfile = null;
  let discordFormHydrated = false;
  let discordFormDirty = false;
  let discordCountdownTimer = null;

  function getModeLabel(mode) {
    if (mode === 'portable' || mode === 'unpacked') return t('updModeUnpacked');
    if (mode === 'dev') return t('updModeDev');
    return mode;
  }

  function formatSizeMB(bytes) {
    if (!bytes || bytes <= 0) return '';
    return ` (${(bytes / (1024 * 1024)).toFixed(1)} MB)`;
  }

  function updateBanner(check) {
    const banner = document.getElementById('update-banner');
    if (!banner) return;
    if (check?.hasUpdate) {
      currentUpdateCheck = check;
      document.getElementById('update-banner-title').textContent = t('updBannerTitle', {
        ver: check.latestVersion,
      });
      document.getElementById('update-banner-sub').textContent = check.asset
        ? t('updBannerSubAsset', { name: check.asset.name, size: formatSizeMB(check.asset.size) })
        : t('updBannerSub');
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  function setUpdateError(msg) {
    const box = document.getElementById('upd-error-box');
    const text = document.getElementById('upd-error-text');
    if (!box || !text) return;
    if (!msg) {
      text.textContent = '';
      box.classList.add('hidden');
    } else {
      text.textContent = msg;
      box.classList.remove('hidden');
    }
  }

  function showUpdateModal(check, hasRunningServers = false) {
    if (!check) return;
    currentUpdateCheck = check;
    lastUpdateHasRunningServers = Boolean(hasRunningServers);
    const modal = document.getElementById('modal-update');
    if (!modal) return;

    document.getElementById('upd-modal-title').textContent =
      check.releaseName || t('updModalTitleVer', { ver: check.latestVersion });
    document.getElementById('upd-modal-sub').textContent = check.asset
      ? t('updModalSubAsset', { name: check.asset.name, size: formatSizeMB(check.asset.size) })
      : t('updModalSubMissing');
    document.getElementById('upd-mode-tag').textContent = getModeLabel(check.installMode);
    document.getElementById('upd-current-ver').textContent = `v${check.currentVersion}`;
    document.getElementById('upd-latest-ver').textContent = `v${check.latestVersion}`;
    document.getElementById('upd-notes').textContent =
      (check.releaseNotes || '').trim() || t('updNotesEmpty');

    document.getElementById('upd-running-warn')?.classList.toggle('hidden', !hasRunningServers);
    if (!isUpdating) {
      document.getElementById('upd-progress-box')?.classList.add('hidden');
      setUpdateError('');
    }

    const installBtn = document.getElementById('btn-upd-install');
    if (installBtn) {
      installBtn.disabled = !check.asset || isUpdating;
      installBtn.textContent = check.installMode === 'dev' ? t('updDevInstall') : t('updInstall');
    }
    if (modal.classList.contains('hidden')) {
      modal.classList.remove('hidden');
      window.GSM_APP.showPanel('update');
    }
  }

  function hideUpdateModal() {
    if (isUpdating) return;
    window.GSM_APP.stopTabVfx?.();
    document.getElementById('modal-update')?.classList.add('hidden');
  }

  async function triggerCheckUpdate() {
    const btn = document.getElementById('btn-check-update');
    if (btn) {
      btn.disabled = true;
      btn.textContent = t('checking');
    }
    try {
      const res = await window.gsmAgent.checkUpdate();
      if (!res?.ok || !res.result) {
        showToast(t('updCheckFailed', { err: res?.error || t('unknownErr') }));
        return;
      }
      updateBanner(res.result);
      if (res.result.hasUpdate) {
        showUpdateModal(res.result, Boolean(res.hasRunningServers));
      } else {
        showToast(t('updLatestToast', { ver: res.result.currentVersion }));
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = t('checkUpdate');
      }
    }
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function formatBytes(bytes) {
    const b = Number(bytes || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatLatency(snap) {
    const st = snap?.state || 'offline';
    if (st === 'online' && snap?.latencyMs != null) return t('latMs', { ms: snap.latencyMs });
    if (st === 'offline') return t('stOffline');
    if (st === 'starting') return t('stStarting');
    if (st === 'closing') return t('stClosing');
    return snap?.probeError ? t('stErr', { err: snap.probeError }) : t('stMeasuring');
  }

  function formatLaunchArgs(args) {
    if (!Array.isArray(args)) return '';
    return args
      .map((raw) => {
        const s = String(raw ?? '');
        if (!s || /[\s"'\\]/.test(s)) {
          return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
        }
        return s;
      })
      .join(' ');
  }

  function parseLaunchArgs(text) {
    const out = [];
    let cur = '';
    let inToken = false;
    let quote = '';
    const src = String(text ?? '');
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\' && quote === '"' && (src[i + 1] === '"' || src[i + 1] === '\\')) {
          cur += src[i + 1];
          i += 1;
        } else if (ch === quote) {
          quote = '';
        } else {
          cur += ch;
        }
        inToken = true;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        inToken = true;
      } else if (/\s/.test(ch)) {
        if (inToken) {
          out.push(cur);
          cur = '';
          inToken = false;
        }
      } else {
        cur += ch;
        inToken = true;
      }
    }
    if (inToken) out.push(cur);
    return out;
  }

  function defaultProtocolForAdapter(adapter) {
    return ['palworld', 'valheim', 'satisfactory', '7dtd', 'factorio'].includes(adapter) ? 'udp' : 'tcp';
  }

  function defaultArgsForAdapter(adapter) {
    return adapter === 'minecraft' ? ['-Xms4G', '-Xmx8G', '-jar', 'server.jar', 'nogui'] : [];
  }

  function openEditor(profile = null) {
    editingProfile = profile;
    const card = document.getElementById('editor-card');
    const isEdit = Boolean(profile);
    document.getElementById('editor-title').textContent = isEdit
      ? t('editorEdit', { name: profile.name })
      : t('editorAdd');
    const idEl = document.getElementById('f-id');
    idEl.value = profile?.id || `server-${Date.now().toString().slice(-4)}`;
    idEl.readOnly = isEdit;
    const adapter = profile?.adapter || 'minecraft';
    document.getElementById('f-name').value = profile?.name || t('defaultServerName');
    document.getElementById('f-adapter').value = adapter;
    document.getElementById('f-port').value = profile?.network?.port || (adapter === 'palworld' ? 8211 : 25565);
    document.getElementById('f-workdir').value = profile?.launch?.workingDir || '';
    document.getElementById('f-exe').value = profile?.launch?.executable || '';
    document.getElementById('f-args').value = formatLaunchArgs(profile?.launch?.args || defaultArgsForAdapter(adapter));
    document.getElementById('f-discord-status-ch').value = profile?.discord?.statusChannelId || '';
    document.getElementById('f-discord-announce-ch').value = profile?.discord?.announceChannelId || '';
    document.getElementById('btn-delete-srv').classList.toggle('hidden', !isEdit);
    card.classList.remove('hidden');
    window.GSM_APP.showPanel('editor');
  }

  function hideEditor() {
    window.GSM_APP.stopTabVfx?.();
    document.getElementById('editor-card').classList.add('hidden');
  }

  function render(s) {
    state = s;
    document.getElementById('agent-version').textContent = `v${s.appVersion}`;
    const connPill = document.getElementById('conn-pill');
    if (s.agentRunning) {
      connPill.textContent = t('running', { port: s.agentPort });
      connPill.title = '';
    } else if (s.agentError) {
      connPill.textContent = `${t('stopped')} (${s.agentError})`;
      connPill.title = s.agentError;
    } else {
      connPill.textContent = t('stopped');
      connPill.title = '';
    }
    const fpPart = s.fingerprint ? t('fpPart', { fp: s.fingerprint }) : '';
    document.getElementById('host-info').textContent = t('hostInfo', {
      host: s.hostname,
      ips: (s.localIps || []).join(' / ') || t('noIp'),
      fp: fpPart,
    });
    document.getElementById('pairing-key').textContent = s.pairingKey || t('keyUnset');
    document.getElementById('client-count').textContent = String(s.connectedClients || 0);
    document.getElementById('chk-autostart').checked = Boolean(s.openAtLogin);
    const lockEl = document.getElementById('chk-security-lock');
    if (lockEl) lockEl.checked = Boolean(s.securityLock);
    const tlsEl = document.getElementById('chk-tls-enabled');
    if (tlsEl) tlsEl.checked = Boolean(s.tlsEnabled);
    const tlsRow = document.getElementById('tls-fp-row');
    const tlsVal = document.getElementById('tls-fp-value');
    if (tlsRow && tlsVal) {
      const showTls = Boolean(s.tlsEnabled && s.tlsFingerprint);
      tlsRow.classList.toggle('hidden', !showTls);
      tlsVal.textContent = s.tlsFingerprint || '';
    }

    const appLogSummary = document.getElementById('app-logs-summary');
    if (appLogSummary) {
      appLogSummary.textContent = t('appLogsSummary', {
        max: s.appLogs?.maxKeep || 5,
        count: s.appLogs?.count || 0,
        size: formatBytes(s.appLogs?.totalBytes || 0),
      });
    }

    renderDiscordSection(s);

    const listEl = document.getElementById('server-list');
    listEl.innerHTML = '';
    const profiles = s.profiles || [];
    const snapMap = new Map((s.snapshots || []).map((x) => [x.profileId, x]));

    if (profiles.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = t('emptyServers');
      listEl.appendChild(empty);
      return;
    }

    for (const p of profiles) {
      const snap = snapMap.get(p.id);
      const st = snap?.state || 'offline';
      const icon = st === 'online' ? '🟢' : st === 'starting' ? '🟠' : st === 'closing' ? '🟡' : '🔴';
      const ver = snap?.version || p.adapter.toUpperCase();
      const row = document.createElement('div');
      row.className = 'server-row';
      row.innerHTML = `
        <div>
          <div class="srv-title">${icon} ${escapeHtml(p.name)}</div>
          <div class="srv-meta">${escapeHtml(ver)} · ${escapeHtml(formatLatency(snap))} · Port ${p.network?.port || 25565}</div>
        </div>
        <div class="btn-group"></div>
      `;
      const group = row.querySelector('.btn-group');
      const mkBtn = (label, cls, disabled, onClick) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `btn ${cls}`;
        b.textContent = label;
        b.disabled = disabled;
        b.addEventListener('click', onClick);
        return b;
      };
      group.append(
        mkBtn(t('btnEdit'), 'btn-secondary', false, () => openEditor(p)),
        mkBtn(t('btnStart'), 'btn-success', st !== 'offline', () => void act(() => window.gsmAgent.startServer(p.id), t('toastStarted'))),
        mkBtn(t('btnSave'), 'btn-secondary', st === 'offline', () => void act(() => window.gsmAgent.saveWorld(p.id), t('toastSaved'))),
        mkBtn(t('btnRestart'), 'btn-warning', st === 'offline' || st === 'closing', () => void act(() => window.gsmAgent.restartServer(p.id), t('toastRestart'))),
        mkBtn(t('btnStop'), 'btn-danger', st === 'offline' || st === 'closing', () => void act(() => window.gsmAgent.stopServer(p.id), t('toastStop')))
      );
      listEl.appendChild(row);
    }
  }

  function renderDiscordSection(s) {
    const pill = document.getElementById('discord-status-pill');
    const detail = document.getElementById('discord-status-detail');
    const d = s?.discord || { mode: 'disabled', running: false, standby: false };
    const ds = s?.discordSettings || {};

    if (discordCountdownTimer) {
      clearInterval(discordCountdownTimer);
      discordCountdownTimer = null;
    }

    if (pill && detail) {
      pill.className = 'pill';
      if (d.mode === 'online') {
        pill.textContent = t('discordStatusOnline');
        detail.textContent = t('discordDetailOnline', { tag: d.tag || 'Discord Bot' });
      } else if (d.mode === 'starting') {
        pill.classList.add('pill-warn');
        pill.textContent = t('discordStatusStarting');
        detail.textContent = t('discordDetailStarting');
      } else if (d.mode === 'standby') {
        pill.classList.add('pill-warn');
        pill.textContent = t('discordStatusStandby');
        detail.textContent = t('discordDetailStandby');
      } else if (d.mode === 'countdown') {
        pill.classList.add('pill-warn');
        const updateCountdownText = () => {
          const sec = Math.max(0, Math.ceil(((d.takeoverAtMs || Date.now()) - Date.now()) / 1000));
          pill.textContent = t('discordStatusCountdown', { sec });
          detail.textContent = t('discordDetailCountdown', { sec });
        };
        updateCountdownText();
        discordCountdownTimer = setInterval(updateCountdownText, 1000);
      } else if (d.mode === 'error') {
        pill.classList.add('pill-danger');
        pill.textContent = t('discordStatusError');
        detail.textContent = t('discordDetailError', { err: d.error || t('unknownErr') });
      } else {
        pill.classList.add('pill-muted');
        pill.textContent = t('discordStatusDisabled');
        detail.textContent = ds.token ? t('discordDetailDisabled') : t('discordDetailEmpty');
      }
    }

    const toggleBtn = document.getElementById('btn-toggle-discord-config');
    const panel = document.getElementById('discord-config-panel');
    if (toggleBtn && panel) {
      toggleBtn.textContent = panel.classList.contains('hidden') ? t('discordConfigure') : t('discordCloseConfig');
    }

    if (!discordFormHydrated || !discordFormDirty) {
      const chkEn = document.getElementById('chk-discord-enabled');
      const chkSb = document.getElementById('chk-discord-standby');
      const inpToken = document.getElementById('d-token');
      const selLoc = document.getElementById('d-locale');
      const inpUsers = document.getElementById('d-admin-users');
      const inpRoles = document.getElementById('d-admin-roles');
      if (chkEn) chkEn.checked = Boolean(ds.enabled);
      if (chkSb) chkSb.checked = ds.standby !== false;
      if (inpToken) inpToken.value = ds.token || '';
      if (selLoc) selLoc.value = ds.locale || 'auto';
      if (inpUsers) inpUsers.value = ds.adminUserIds || '';
      if (inpRoles) inpRoles.value = ds.adminRoleIds || '';
      discordFormHydrated = true;
    }
  }

  function errText(err) {
    return err instanceof Error ? err.message : String(err ?? '');
  }

  async function act(fn, okMsg) {
    try {
      await fn();
      showToast(okMsg);
      return true;
    } catch (err) {
      showToast(t('failed', { err: errText(err) }));
      return false;
    }
  }

  function wire() {
    document.getElementById('btn-toggle-lang')?.addEventListener('click', () => {
      if (!I18N) return;
      const next = I18N.getLocale() === 'en' ? 'zh-TW' : 'en';
      I18N.setLocale(next, true);
      if (state) render(state);
      if (currentUpdateCheck) updateBanner(currentUpdateCheck);
      const editorCard = document.getElementById('editor-card');
      if (editorCard && !editorCard.classList.contains('hidden')) {
        document.getElementById('editor-title').textContent = editingProfile
          ? t('editorEdit', { name: editingProfile.name })
          : t('editorAdd');
      }
      const updateModal = document.getElementById('modal-update');
      if (updateModal && !updateModal.classList.contains('hidden') && currentUpdateCheck) {
        showUpdateModal(currentUpdateCheck, lastUpdateHasRunningServers);
      }
    });
    document.getElementById('btn-copy-key').addEventListener('click', async () => {
      await window.gsmAgent.copyKey();
      showToast(t('toastCopied'));
    });
    document.getElementById('btn-regen-key').addEventListener('click', async () => {
      if (!confirm(t('confirmRegen'))) return;
      render(await window.gsmAgent.regenerateKey());
      showToast(t('toastRegen'));
    });
    document.getElementById('chk-autostart').addEventListener('change', async (e) => {
      const val = await window.gsmAgent.setOpenAtLogin(e.target.checked);
      showToast(val ? t('toastAutostartOn') : t('toastAutostartOff'));
    });
    document.getElementById('chk-security-lock')?.addEventListener('change', async (e) => {
      const nextVal = Boolean(e.target.checked);
      try {
        const val = await window.gsmAgent.setSecurityLock(nextVal);
        showToast(val ? t('toastLockOn') : t('toastLockOff'));
      } catch (err) {
        e.target.checked = !nextVal;
        showToast(t('failed', { err: err instanceof Error ? err.message : String(err) }));
      }
    });
    document.getElementById('chk-tls-enabled')?.addEventListener('change', async (e) => {
      const el = e.currentTarget;
      const nextVal = Boolean(el.checked);
      el.disabled = true;
      try {
        const nextState = await window.gsmAgent.setTlsEnabled(nextVal);
        render(nextState);
        showToast(nextVal ? t('toastTlsOn') : t('toastTlsOff'));
      } catch (err) {
        el.checked = !nextVal;
        showToast(t('failed', { err: err instanceof Error ? err.message : String(err) }));
      } finally {
        el.disabled = false;
      }
    });
    document.getElementById('btn-copy-tls-fp')?.addEventListener('click', async () => {
      const ok = await window.gsmAgent.copyTlsFingerprint?.();
      if (ok) showToast(t('toastTlsFpCopied'));
    });
    document.getElementById('btn-open-app-logs')?.addEventListener('click', () => {
      void window.gsmAgent.openAppLogsFolder?.();
    });
    document.getElementById('btn-clear-app-logs')?.addEventListener('click', async () => {
      if (!confirm(t('confirmClearAppLogs'))) return;
      try {
        const res = await window.gsmAgent.clearAppLogs?.();
        showToast(t('toastAppLogsCleared', { count: res?.deletedCount || 0 }));
      } catch (err) {
        showToast(t('failed', { err: err instanceof Error ? err.message : String(err) }));
      }
    });
    document.getElementById('btn-toggle-discord-config')?.addEventListener('click', (e) => {
      const panel = document.getElementById('discord-config-panel');
      if (!panel) return;
      const willShow = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !willShow);
      if (willShow) window.GSM_APP.showPanel('discord');
      else window.GSM_APP.stopTabVfx?.();
      e.currentTarget.textContent = willShow ? t('discordCloseConfig') : t('discordConfigure');
    });
    ['chk-discord-enabled', 'chk-discord-standby', 'd-token', 'd-locale', 'd-admin-users', 'd-admin-roles'].forEach(
      (id) => {
        document.getElementById(id)?.addEventListener('input', () => {
          discordFormDirty = true;
        });
        document.getElementById(id)?.addEventListener('change', () => {
          discordFormDirty = true;
        });
      }
    );
    document.getElementById('discord-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const nextState = await window.gsmAgent.updateDiscordSettings({
          enabled: Boolean(document.getElementById('chk-discord-enabled')?.checked),
          standby: Boolean(document.getElementById('chk-discord-standby')?.checked),
          token: document.getElementById('d-token')?.value || '',
          locale: document.getElementById('d-locale')?.value || 'auto',
          adminUserIds: document.getElementById('d-admin-users')?.value || '',
          adminRoleIds: document.getElementById('d-admin-roles')?.value || '',
        });
        discordFormDirty = false;
        render(nextState);
        showToast(t('toastDiscordSaved'));
      } catch (err) {
        showToast(t('failed', { err: err instanceof Error ? err.message : String(err) }));
      }
    });
    document.getElementById('btn-add-server').addEventListener('click', () => openEditor(null));
    document.getElementById('btn-close-editor').addEventListener('click', hideEditor);
    document.getElementById('btn-pick-dir').addEventListener('click', async () => {
      const dir = await window.gsmAgent.pickFolder();
      if (dir) document.getElementById('f-workdir').value = dir;
    });
    document.getElementById('btn-pick-exe').addEventListener('click', async () => {
      const file = await window.gsmAgent.pickFile();
      if (file) document.getElementById('f-exe').value = file;
    });
    document.getElementById('btn-delete-srv').addEventListener('click', async () => {
      const id = document.getElementById('f-id').value.trim();
      if (!id || !confirm(t('confirmDelete'))) return;
      const ok = await act(() => window.gsmAgent.deleteProfile(id), t('toastDeleted'));
      if (ok) hideEditor();
    });
    document.getElementById('server-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.getElementById('f-id').value.trim();
      const adapter = document.getElementById('f-adapter').value;
      const existing = (state?.profiles || []).find((p) => p.id === id);
      const args = parseLaunchArgs(document.getElementById('f-args').value);
      const protocol =
        existing?.adapter === adapter && existing?.network?.protocol
          ? existing.network.protocol
          : defaultProtocolForAdapter(adapter);
      const statusChannelId = (document.getElementById('f-discord-status-ch')?.value || '').trim();
      const announceChannelId = (document.getElementById('f-discord-announce-ch')?.value || '').trim();
      const ok = await act(
        () =>
          window.gsmAgent.upsertProfile({
            id,
            name: document.getElementById('f-name').value.trim(),
            adapter,
            network: {
              host: existing?.network?.host || '127.0.0.1',
              port: Number(document.getElementById('f-port').value || 25565),
              protocol,
            },
            launch: {
              workingDir: document.getElementById('f-workdir').value.trim(),
              executable: document.getElementById('f-exe').value.trim(),
              args,
            },
            ...(statusChannelId || announceChannelId || existing?.discord
              ? {
                  discord: {
                    statusChannelId,
                    announceChannelId,
                  },
                }
              : {}),
          }),
        t('toastPathSaved')
      );
      if (ok) hideEditor();
    });
    document.getElementById('btn-check-update').addEventListener('click', () => {
      void triggerCheckUpdate();
    });

    const openBannerModal = async () => {
      if (currentUpdateCheck) {
        const s = await window.gsmAgent.getUpdateState();
        showUpdateModal(currentUpdateCheck, Boolean(s?.hasRunningServers));
      } else {
        await triggerCheckUpdate();
      }
    };
    document.getElementById('update-banner')?.addEventListener('click', () => void openBannerModal());
    document.getElementById('update-banner')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void openBannerModal();
      }
    });

    document.getElementById('btn-upd-later')?.addEventListener('click', hideUpdateModal);
    document.querySelector('#modal-update .modal-backdrop')?.addEventListener('click', hideUpdateModal);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideUpdateModal();
    });

    document.getElementById('btn-upd-open-gh')?.addEventListener('click', () => {
      if (currentUpdateCheck?.releaseUrl) {
        void window.gsmAgent.openExternalUrl(currentUpdateCheck.releaseUrl);
      }
    });
    document.getElementById('btn-upd-open-log')?.addEventListener('click', () => {
      void window.gsmAgent.openUpdateLog();
    });
    document.getElementById('btn-upd-skip')?.addEventListener('click', async () => {
      if (!currentUpdateCheck?.latestVersion || isUpdating) return;
      await window.gsmAgent.skipUpdate(currentUpdateCheck.latestVersion);
      updateBanner(null);
      hideUpdateModal();
      showToast(t('updSkippedToast', { ver: currentUpdateCheck.latestVersion }));
    });

    document.getElementById('btn-upd-install')?.addEventListener('click', async () => {
      if (isUpdating) return;
      isUpdating = true;
      setUpdateError('');

      const installBtn = document.getElementById('btn-upd-install');
      const skipBtn = document.getElementById('btn-upd-skip');
      const laterBtn = document.getElementById('btn-upd-later');
      if (installBtn) {
        installBtn.disabled = true;
        installBtn.textContent = t('updDownloading');
      }
      if (skipBtn) skipBtn.disabled = true;
      if (laterBtn) laterBtn.disabled = true;

      const box = document.getElementById('upd-progress-box');
      if (box) box.classList.remove('hidden');

      let stayLocked = false;
      try {
        const res = await window.gsmAgent.installUpdate();
        if (!res?.ok) {
          setUpdateError(t('updFailed', { err: res?.error || t('unknownErr') }));
          if (installBtn) installBtn.textContent = t('updRetry');
          return;
        }
        if (res.devMode) {
          isUpdating = false;
          hideUpdateModal();
          showToast(t('updDevDoneToast', { path: res.filePath }));
        } else {
          stayLocked = Boolean(res.installing);
          if (stayLocked && installBtn) {
            installBtn.textContent = t('updRestarting');
          }
          showToast(t('updStartedToast'));
        }
      } catch (err) {
        setUpdateError(t('updFailed', { err: errText(err) }));
        if (installBtn) installBtn.textContent = t('updRetry');
      } finally {
        if (!stayLocked) {
          isUpdating = false;
          if (installBtn) installBtn.disabled = false;
          if (skipBtn) skipBtn.disabled = false;
          if (laterBtn) laterBtn.disabled = false;
        }
      }
    });
  }

  window.gsmAgent.onStateUpdated(render);
  window.gsmAgent.onUpdateAvailable?.((payload) => {
    const check = payload?.result || payload;
    updateBanner(check);
    showUpdateModal(check, Boolean(payload?.hasRunningServers));
  });
  window.gsmAgent.onUpdateProgress?.((evt) => {
    const box = document.getElementById('upd-progress-box');
    const msgEl = document.getElementById('upd-progress-msg');
    const pctEl = document.getElementById('upd-progress-pct');
    const fillEl = document.getElementById('upd-progress-fill');
    if (evt?.stage === 'error') {
      isUpdating = false;
      setUpdateError(evt.message || t('unknownErr'));
      const installBtn = document.getElementById('btn-upd-install');
      const skipBtn = document.getElementById('btn-upd-skip');
      const laterBtn = document.getElementById('btn-upd-later');
      if (installBtn) {
        installBtn.disabled = false;
        installBtn.textContent = t('updRetry');
      }
      if (skipBtn) skipBtn.disabled = false;
      if (laterBtn) laterBtn.disabled = false;
      return;
    }
    if (box) box.classList.remove('hidden');
    if (msgEl && evt.message) msgEl.textContent = evt.message;
    const pct = Math.max(0, Math.min(100, Number(evt.percent || 0)));
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;
  });

  wire();
  I18N?.applyI18n();
  void window.gsmAgent.getState().then((s) => {
    const savedLocale = localStorage.getItem('gsm_agent_locale');
    if ((savedLocale === 'en' || savedLocale === 'zh-TW') && s?.locale && savedLocale !== s.locale) {
      I18N?.setLocale(savedLocale, true);
    } else if (!savedLocale && (s?.locale === 'en' || s?.locale === 'zh-TW')) {
      I18N?.setLocale(s.locale, false);
    }
    render(s);
    if (s?.updateCheck?.hasUpdate) updateBanner(s.updateCheck);
  });
  void window.gsmAgent.getUpdateState?.().then((us) => {
    if (us?.lastCheck?.hasUpdate) updateBanner(us.lastCheck);
  });
})();
