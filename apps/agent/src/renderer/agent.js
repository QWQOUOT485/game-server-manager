(() => {
  const I18N = window.GSM_AGENT_I18N;
  const t = (k, p) => (I18N ? I18N.t(k, p) : k);

  let state = null;
  let toastTimer = null;
  let currentUpdateCheck = null;
  let isUpdating = false;

  const MODE_LABEL = {
    unpacked: '綠色免安裝版',
    dev: '開發模式 (Dev)',
  };

  function formatSizeMB(bytes) {
    if (!bytes || bytes <= 0) return '';
    return `（${(bytes / (1024 * 1024)).toFixed(1)} MB）`;
  }

  function updateBanner(check) {
    const banner = document.getElementById('update-banner');
    if (!banner) return;
    if (check?.hasUpdate) {
      currentUpdateCheck = check;
      document.getElementById('update-banner-title').textContent =
        `✨ 發現新版本 v${check.latestVersion} 可更新`;
      document.getElementById('update-banner-sub').textContent =
        check.asset ? `${check.asset.name}${formatSizeMB(check.asset.size)} · 點擊查看更新內容` : '點擊查看更新內容並升級';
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
    const modal = document.getElementById('modal-update');
    if (!modal) return;

    document.getElementById('upd-modal-title').textContent =
      check.releaseName || `發現新版本 v${check.latestVersion}`;
    document.getElementById('upd-modal-sub').textContent = check.asset
      ? `安裝檔：${check.asset.name}${formatSizeMB(check.asset.size)}`
      : '請確認 GitHub Release 資產清單';
    document.getElementById('upd-mode-tag').textContent =
      MODE_LABEL[check.installMode] || check.installMode;
    document.getElementById('upd-current-ver').textContent = `v${check.currentVersion}`;
    document.getElementById('upd-latest-ver').textContent = `v${check.latestVersion}`;
    document.getElementById('upd-notes').textContent =
      (check.releaseNotes || '').trim() || '（此版本未提供額外更新說明）';

    document.getElementById('upd-running-warn')?.classList.toggle('hidden', !hasRunningServers);
    if (!isUpdating) {
      document.getElementById('upd-progress-box')?.classList.add('hidden');
      setUpdateError('');
    }

    const installBtn = document.getElementById('btn-upd-install');
    if (installBtn) {
      installBtn.disabled = !check.asset || isUpdating;
      installBtn.textContent = check.installMode === 'dev' ? '下載新版檔案 (Dev測試)' : '立即下載並更新';
    }
    modal.classList.remove('hidden');
  }

  function hideUpdateModal() {
    if (isUpdating) return;
    document.getElementById('modal-update')?.classList.add('hidden');
  }

  async function triggerCheckUpdate() {
    const btn = document.getElementById('btn-check-update');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '檢查中...';
    }
    try {
      const res = await window.gsmAgent.checkUpdate();
      if (!res?.ok || !res.result) {
        showToast(`檢查更新失敗：${res?.error || '未知錯誤'}`);
        return;
      }
      updateBanner(res.result);
      if (res.result.hasUpdate) {
        showUpdateModal(res.result, Boolean(res.hasRunningServers));
      } else {
        showToast(`目前 v${res.result.currentVersion} 已是最新版本`);
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '檢查更新';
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

  function formatLatency(snap) {
    const st = snap?.state || 'offline';
    if (st === 'online' && snap?.latencyMs != null) return `延遲 ${snap.latencyMs} ms`;
    if (st === 'offline') return '離線';
    if (st === 'starting') return '啟動中';
    if (st === 'closing') return '關服中';
    return snap?.probeError ? `無法量測 (${snap.probeError})` : '量測中';
  }

  function defaultProtocolForAdapter(adapter) {
    return ['palworld', 'valheim', 'satisfactory'].includes(adapter) ? 'udp' : 'tcp';
  }

  function defaultArgsForAdapter(adapter) {
    return adapter === 'minecraft' ? ['-Xms4G', '-Xmx8G', '-jar', 'server.jar', 'nogui'] : [];
  }

  function openEditor(profile = null) {
    const card = document.getElementById('editor-card');
    const isEdit = Boolean(profile);
    document.getElementById('editor-title').textContent = isEdit
      ? `編輯：${profile.name}`
      : '指定伺服器路徑';
    const idEl = document.getElementById('f-id');
    idEl.value = profile?.id || `server-${Date.now().toString().slice(-4)}`;
    idEl.readOnly = isEdit;
    const adapter = profile?.adapter || 'minecraft';
    document.getElementById('f-name').value = profile?.name || 'Minecraft 伺服器';
    document.getElementById('f-adapter').value = adapter;
    document.getElementById('f-port').value = profile?.network?.port || (adapter === 'palworld' ? 8211 : 25565);
    document.getElementById('f-workdir').value = profile?.launch?.workingDir || '';
    document.getElementById('f-exe').value = profile?.launch?.executable || '';
    document.getElementById('f-args').value = (profile?.launch?.args || defaultArgsForAdapter(adapter)).join(' ');
    document.getElementById('btn-delete-srv').classList.toggle('hidden', !isEdit);
    card.classList.remove('hidden');
  }

  function render(s) {
    state = s;
    document.getElementById('agent-version').textContent = `v${s.appVersion}`;
    document.getElementById('conn-pill').textContent = s.agentRunning
      ? t('running', { port: s.agentPort })
      : t('stopped');
    const fpPart = s.fingerprint ? t('fpPart', { fp: s.fingerprint }) : '';
    document.getElementById('host-info').textContent = t('hostInfo', {
      host: s.hostname,
      ips: (s.localIps || []).join(' / ') || t('noIp'),
      fp: fpPart,
    });
    document.getElementById('pairing-key').textContent = s.pairingKey || '未設定';
    document.getElementById('client-count').textContent = String(s.connectedClients || 0);
    document.getElementById('chk-autostart').checked = Boolean(s.openAtLogin);
    const lockEl = document.getElementById('chk-security-lock');
    if (lockEl) lockEl.checked = Boolean(s.securityLock);

    const listEl = document.getElementById('server-list');
    listEl.innerHTML = '';
    const profiles = s.profiles || [];
    const snapMap = new Map((s.snapshots || []).map((x) => [x.profileId, x]));

    if (profiles.length === 0) {
      listEl.innerHTML = '<div class="muted">尚未指定任何伺服器路徑，點擊右上角「＋ 指定伺服器路徑」新增。</div>';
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

  async function act(fn, okMsg) {
    try {
      await fn();
      showToast(okMsg);
      return true;
    } catch (err) {
      showToast(`失敗：${err.message}`);
      return false;
    }
  }

  function wire() {
    document.getElementById('btn-toggle-lang')?.addEventListener('click', () => {
      if (!I18N) return;
      const next = I18N.getLocale() === 'en' ? 'zh-TW' : 'en';
      I18N.setLocale(next, true);
      if (state) render(state);
    });
    document.getElementById('btn-copy-key').addEventListener('click', async () => {
      await window.gsmAgent.copyKey();
      showToast('已複製配對金鑰');
    });
    document.getElementById('btn-regen-key').addEventListener('click', async () => {
      if (!confirm('重設配對金鑰後，已連線的主控電腦需要重新輸入新金鑰配對，確定重設嗎？')) return;
      render(await window.gsmAgent.regenerateKey());
      showToast('已產生新的配對金鑰');
    });
    document.getElementById('chk-autostart').addEventListener('change', async (e) => {
      const val = await window.gsmAgent.setOpenAtLogin(e.target.checked);
      showToast(val ? '已開啟開機自動啟動' : '已關閉開機自動啟動');
    });
    document.getElementById('chk-security-lock')?.addEventListener('change', async (e) => {
      const val = await window.gsmAgent.setSecurityLock(e.target.checked);
      showToast(val ? '已開啟安全鎖定（禁止遠端改路徑／刪檔）' : '已關閉安全鎖定');
    });
    document.getElementById('btn-add-server').addEventListener('click', () => openEditor(null));
    document.getElementById('btn-close-editor').addEventListener('click', () => {
      document.getElementById('editor-card').classList.add('hidden');
    });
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
      if (!id || !confirm('確定要刪除此伺服器設定？（不會刪除伺服器本體檔案）')) return;
      const ok = await act(() => window.gsmAgent.deleteProfile(id), '已刪除設定');
      if (ok) document.getElementById('editor-card').classList.add('hidden');
    });
    document.getElementById('server-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.getElementById('f-id').value.trim();
      const adapter = document.getElementById('f-adapter').value;
      const existing = (state?.profiles || []).find((p) => p.id === id);
      const args = document.getElementById('f-args').value.trim().split(/\s+/).filter(Boolean);
      const protocol =
        existing?.adapter === adapter && existing?.network?.protocol
          ? existing.network.protocol
          : defaultProtocolForAdapter(adapter);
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
          }),
        '已儲存伺服器路徑'
      );
      if (ok) document.getElementById('editor-card').classList.add('hidden');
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
      showToast(`已跳過 v${currentUpdateCheck.latestVersion} 提醒`);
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
        installBtn.textContent = '正在下載更新...';
      }
      if (skipBtn) skipBtn.disabled = true;
      if (laterBtn) laterBtn.disabled = true;

      const box = document.getElementById('upd-progress-box');
      if (box) box.classList.remove('hidden');

      let stayLocked = false;
      try {
        const res = await window.gsmAgent.installUpdate();
        if (!res?.ok) {
          setUpdateError(`更新失敗：${res?.error || '未知錯誤'}`);
          if (installBtn) installBtn.textContent = '重試更新';
          return;
        }
        if (res.devMode) {
          isUpdating = false;
          hideUpdateModal();
          showToast(`開發模式下載測試完成：${res.filePath}`);
        } else {
          stayLocked = Boolean(res.installing);
          if (stayLocked && installBtn) {
            installBtn.textContent = '正在關閉並重啟...';
          }
          showToast('更新程序已啟動，即將自動重啟 GSM Agent！');
        }
      } catch (err) {
        setUpdateError(`更新失敗：${err.message}`);
        if (installBtn) installBtn.textContent = '重試更新';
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
    if (box) box.classList.remove('hidden');
    if (msgEl && evt.message) msgEl.textContent = evt.message;
    const pct = Math.max(0, Math.min(100, Number(evt.percent || 0)));
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;
  });

  wire();
  I18N?.applyI18n();
  void window.gsmAgent.getState().then((s) => {
    if (!localStorage.getItem('gsm_agent_locale') && (s?.locale === 'en' || s?.locale === 'zh-TW')) {
      I18N?.setLocale(s.locale, false);
    }
    render(s);
    if (s?.updateCheck?.hasUpdate) updateBanner(s.updateCheck);
  });
  void window.gsmAgent.getUpdateState?.().then((us) => {
    if (us?.lastCheck?.hasUpdate) updateBanner(us.lastCheck);
  });
})();
