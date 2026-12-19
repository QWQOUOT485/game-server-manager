(() => {
  const I18N = window.GSM_SYNC_I18N;
  const t = (k, p) => (I18N ? I18N.t(k, p) : k);

  let profiles = [];
  let activeProfileId = '';
  let lastCheck = null;
  let selectedOptionalFiles = new Set();
  let busy = false;
  let toastTimer = null;

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function formatBytes(bytes) {
    const b = Number(bytes || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  function renderProfileSelect() {
    const sel = document.getElementById('profile-select');
    const delBtn = document.getElementById('btn-del-profile');
    if (!sel) return;
    sel.innerHTML = '';
    const newOpt = document.createElement('option');
    newOpt.value = '';
    newOpt.textContent = t('selectNew');
    sel.appendChild(newOpt);
    for (const p of profiles) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      sel.appendChild(opt);
    }
    sel.value = activeProfileId;
    if (delBtn) delBtn.classList.toggle('hidden', !activeProfileId);
  }

  function loadProfileIntoForm(id) {
    activeProfileId = id || '';
    const found = profiles.find((p) => p.id === activeProfileId);
    const inv = document.getElementById('inp-invite');
    const dir = document.getElementById('inp-dir');
    if (inv) inv.value = found?.inviteCode || '';
    if (dir) dir.value = found?.targetDir || '';
    const delBtn = document.getElementById('btn-del-profile');
    if (delBtn) delBtn.classList.toggle('hidden', !activeProfileId);
  }

  function setAlert(msg) {
    const box = document.getElementById('alert-box');
    if (!box) return;
    if (!msg) {
      box.textContent = '';
      box.classList.add('hidden');
    } else {
      box.textContent = msg;
      box.classList.remove('hidden');
    }
  }

  function renderDiff() {
    const card = document.getElementById('diff-card');
    const list = document.getElementById('diff-list');
    const title = document.getElementById('diff-title');
    const summary = document.getElementById('diff-summary');
    const rev = document.getElementById('diff-rev');
    const syncBtn = document.getElementById('btn-sync');
    if (!card || !list || !lastCheck) return;

    const { plan, manifest, inviteName } = lastCheck;
    card.classList.remove('hidden');
    if (title) title.textContent = t('diffTitleServer', { name: manifest.serverName || inviteName });
    if (rev) rev.textContent = `#${manifest.revision}`;
    if (summary) {
      summary.textContent = t('diffSummary', {
        add: plan.add.length,
        upd: plan.update.length,
        rem: plan.remove.length,
        ok: plan.unchanged.length,
        keep: plan.localKeep.length,
      });
    }

    const totalChanges = plan.add.length + plan.update.length + plan.remove.length;
    if (syncBtn) syncBtn.disabled = busy || totalChanges === 0;

    list.innerHTML = '';
    const appendRow = (badgeCls, badgeText, titleText, subText, rightEl) => {
      const row = document.createElement('div');
      row.className = 'diff-row';
      const left = document.createElement('div');
      left.className = 'diff-left';
      const badge = document.createElement('span');
      badge.className = `diff-badge ${badgeCls}`;
      badge.textContent = badgeText;
      const info = document.createElement('div');
      const nameEl = document.createElement('div');
      nameEl.className = 'diff-title';
      nameEl.textContent = titleText;
      const subEl = document.createElement('div');
      subEl.className = 'diff-sub';
      subEl.textContent = subText;
      info.append(nameEl, subEl);
      left.append(badge, info);
      row.appendChild(left);
      if (rightEl) row.appendChild(rightEl);
      list.appendChild(row);
    };

    const mkSourceTag = (file) => {
      const s = document.createElement('span');
      s.className = 'src-tag';
      s.textContent = file.cdnUrl ? t('srcCdn') : t('srcHost');
      return s;
    };

    for (const item of plan.add) {
      const f = item.file;
      const name = f.modName && f.modVersion ? `${f.modName} v${f.modVersion}` : f.modName || f.fileName;
      appendRow('b-add', t('badgeAdd'), name, `${f.fileName} · ${formatBytes(f.sizeBytes)}`, mkSourceTag(f));
    }

    for (const item of plan.update) {
      const f = item.file;
      const ver = item.oldVersion && item.newVersion ? ` (${item.oldVersion} -> ${item.newVersion})` : '';
      const name = `${f.modName || f.fileName}${ver}`;
      appendRow('b-upd', t('badgeUpd'), name, `${item.oldFileName} -> ${f.fileName} · ${formatBytes(f.sizeBytes)}`, mkSourceTag(f));
    }

    for (const item of plan.remove) {
      appendRow(
        'b-rem',
        t('badgeRem'),
        item.fileName,
        t(item.reason === 'optional-unselected' ? 'remOpt' : 'remServer'),
        null
      );
    }

    for (const item of plan.optional) {
      const f = item.file;
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = selectedOptionalFiles.has(f.fileName);
      chk.addEventListener('change', () => {
        if (chk.checked) selectedOptionalFiles.add(f.fileName);
        else selectedOptionalFiles.delete(f.fileName);
        void runCheck(true);
      });
      const name = f.modName && f.modVersion ? `${f.modName} v${f.modVersion}` : f.modName || f.fileName;
      appendRow('b-opt', t('badgeOpt'), name, `${f.fileName} · ${formatBytes(f.sizeBytes)}`, chk);
    }

    for (const f of plan.localKeep) {
      appendRow('b-keep', t('badgeKeep'), f.modName || f.fileName, t('keepHint'), null);
    }

    for (const f of plan.unchanged) {
      const name = f.modName && f.modVersion ? `${f.modName} v${f.modVersion}` : f.modName || f.fileName;
      appendRow('b-ok', t('badgeOk'), name, `${f.fileName} · ${formatBytes(f.sizeBytes)}`, null);
    }

    if (list.children.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = t('diffEmpty');
      list.appendChild(empty);
    }
  }

  async function runCheck(keepOptionalSelection = false) {
    const inviteCode = (document.getElementById('inp-invite')?.value || '').trim();
    const targetDir = (document.getElementById('inp-dir')?.value || '').trim();
    if (!inviteCode || !targetDir) {
      showToast(t('toastNeedInputs'));
      return;
    }
    const btn = document.getElementById('btn-check');
    if (btn) {
      btn.disabled = true;
      btn.textContent = t('checking');
    }
    setAlert('');
    try {
      const res = await window.gsmSync.checkDiff({
        inviteCode,
        targetDir,
        ...(keepOptionalSelection ? { selectedOptionalFiles: Array.from(selectedOptionalFiles) } : {}),
      });
      lastCheck = res;
      if (!keepOptionalSelection) {
        selectedOptionalFiles = new Set(
          (res.plan.optional || []).filter((o) => o.selected).map((o) => o.file.fileName)
        );
      }
      renderDiff();
    } catch (err) {
      showToast(t('toastCheckFail', { err: err instanceof Error ? err.message : String(err) }));
      setAlert(err instanceof Error ? err.message : String(err));
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = t('checkBtn');
      }
    }
  }

  async function runSync() {
    if (busy) return;
    const inviteCode = (document.getElementById('inp-invite')?.value || '').trim();
    const targetDir = (document.getElementById('inp-dir')?.value || '').trim();
    if (!inviteCode || !targetDir) {
      showToast(t('toastNeedInputs'));
      return;
    }
    busy = true;
    const syncBtn = document.getElementById('btn-sync');
    const checkBtn = document.getElementById('btn-check');
    const progCard = document.getElementById('progress-card');
    if (syncBtn) {
      syncBtn.disabled = true;
      syncBtn.textContent = t('syncing');
    }
    if (checkBtn) checkBtn.disabled = true;
    if (progCard) progCard.classList.remove('hidden');
    setAlert('');
    try {
      const result = await window.gsmSync.runSync({
        profileId: activeProfileId || undefined,
        inviteCode,
        targetDir,
        selectedOptionalFiles: Array.from(selectedOptionalFiles),
      });
      const detailEl = document.getElementById('progress-detail');
      const fillEl = document.getElementById('progress-fill');
      const pctEl = document.getElementById('progress-pct');
      if (fillEl) fillEl.style.width = '100%';
      if (pctEl) pctEl.textContent = '100%';
      if (detailEl) {
        detailEl.textContent = t('progDone', {
          dl: result.downloaded,
          cdn: result.cdnHits,
          fb: result.hostFallbacks,
          rem: result.removed,
        });
      }
      if (result.lockedFiles?.length > 0) {
        setAlert(t('lockedWarn', { files: result.lockedFiles.join(', ') }));
        showToast(t('toastSyncWarn'));
      } else if (result.errors?.length > 0) {
        setAlert(t('errList', { errs: result.errors.join(' | ') }));
        showToast(t('toastSyncWarn'));
      } else {
        showToast(t('toastSyncOk'));
      }
      await runCheck(true);
    } catch (err) {
      setAlert(err instanceof Error ? err.message : String(err));
      showToast(t('toastSyncWarn'));
    } finally {
      busy = false;
      if (syncBtn) syncBtn.textContent = t('syncBtn');
      if (checkBtn) checkBtn.disabled = false;
      renderDiff();
    }
  }

  function wire() {
    document.getElementById('btn-toggle-lang')?.addEventListener('click', () => {
      const next = I18N.getLocale() === 'en' ? 'zh-TW' : 'en';
      I18N.setLocale(next, true);
      renderProfileSelect();
      if (lastCheck) renderDiff();
    });
    document.getElementById('profile-select')?.addEventListener('change', (e) => {
      loadProfileIntoForm(e.target.value);
    });
    document.getElementById('btn-new-profile')?.addEventListener('click', () => {
      loadProfileIntoForm('');
      renderProfileSelect();
    });
    document.getElementById('btn-del-profile')?.addEventListener('click', async () => {
      if (!activeProfileId || !confirm(t('confirmDelete'))) return;
      profiles = await window.gsmSync.deleteProfile(activeProfileId);
      loadProfileIntoForm(profiles[0]?.id || '');
      renderProfileSelect();
      showToast(t('toastDeleted'));
    });
    document.getElementById('btn-pick-dir')?.addEventListener('click', async () => {
      const dir = await window.gsmSync.pickDir();
      if (dir) document.getElementById('inp-dir').value = dir;
    });
    document.getElementById('btn-open-dir')?.addEventListener('click', () => {
      const dir = (document.getElementById('inp-dir')?.value || '').trim();
      if (dir) void window.gsmSync.openDir(dir);
    });
    document.getElementById('btn-save-profile')?.addEventListener('click', async () => {
      const inviteCode = (document.getElementById('inp-invite')?.value || '').trim();
      const targetDir = (document.getElementById('inp-dir')?.value || '').trim();
      if (!inviteCode || !targetDir) {
        showToast(t('toastNeedInputs'));
        return;
      }
      try {
        const res = await window.gsmSync.saveProfile({
          id: activeProfileId || undefined,
          inviteCode,
          targetDir,
        });
        profiles = res.profiles;
        activeProfileId = res.profile.id;
        renderProfileSelect();
        showToast(t('toastSaved'));
      } catch (err) {
        showToast(t('toastCheckFail', { err: err instanceof Error ? err.message : String(err) }));
      }
    });
    document.getElementById('btn-check')?.addEventListener('click', () => void runCheck(false));
    document.getElementById('btn-sync')?.addEventListener('click', () => void runSync());

    window.gsmSync.onProgress?.((evt) => {
      const label = document.getElementById('progress-label');
      const pct = document.getElementById('progress-pct');
      const fill = document.getElementById('progress-fill');
      const detail = document.getElementById('progress-detail');
      if (label) label.textContent = t('progWorking', { file: evt.fileName, done: evt.completed, total: evt.total });
      if (pct) pct.textContent = `${evt.percent}%`;
      if (fill) fill.style.width = `${evt.percent}%`;
      if (detail && evt.phase === 'fallback') {
        detail.textContent = t('progFallback', { file: evt.fileName });
      }
    });
  }

  wire();
  I18N?.applyI18n();
  void window.gsmSync.getState().then((s) => {
    const verEl = document.getElementById('app-version');
    if (verEl) verEl.textContent = `v${s.appVersion}`;
    const savedLocale = localStorage.getItem('gsm_sync_locale');
    if (!savedLocale && (s?.locale === 'en' || s?.locale === 'zh-TW')) {
      I18N?.setLocale(s.locale, false);
    }
    profiles = s.profiles || [];
    loadProfileIntoForm(profiles[0]?.id || '');
    renderProfileSelect();
  });
})();
