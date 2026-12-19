(() => {
  const G = window.GSM_APP;

  let cachedProps = [];
  let cachedMods = [];
  let cachedLogs = [];
  let cachedModSyncInfo = null;
  let currentErrorSummary = '';
  let logSearchTimer = null;
  let logReadSeq = 0;
  let propsLoadSeq = 0;
  let modsLoadSeq = 0;
  let logsListSeq = 0;
  let loadedModsProfileId = null;
  let modsUploading = false;

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function switchFilesSubtab(subName) {
    document.querySelectorAll('#files-subtabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.subtab === subName);
    });
    document.querySelectorAll('#tab-files .subtab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `files-sub-${subName}`);
    });
    if (subName === 'props') void refreshProperties();
    else if (subName === 'mods') void refreshMods();
    else if (subName === 'logs') void refreshLogsList();
  }

  function humanizePropKey(key) {
    return String(key || '')
      .replace(/[._-]+/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  async function refreshProperties() {
    const seq = ++propsLoadSeq;
    const id = G.state.activeProfileId;
    const grid = document.getElementById('props-grid');
    const status = document.getElementById('props-file-status');
    const saveBtn = document.getElementById('btn-props-save');
    if (!grid || !status) return;
    if (!id) {
      cachedProps = [];
      if (saveBtn) saveBtn.disabled = true;
      status.textContent = G.t('common.selectServer');
      grid.innerHTML = `<div class="muted">${G.escapeHtml(G.t('common.selectServer'))}</div>`;
      return;
    }

    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await window.gsm.readServerProperties(id);
      if (seq !== propsLoadSeq || id !== G.state.activeProfileId) return;
      if (!res.exists) {
        cachedProps = [];
        if (saveBtn) saveBtn.disabled = true;
        status.textContent = res.filePath
          ? G.t('files.propsNotFound', { path: res.filePath })
          : G.t('files.noWorkdir');
        grid.innerHTML = `<div class="muted">${G.escapeHtml(G.t('files.propsMissingHint'))}</div>`;
        return;
      }

      cachedProps = res.entries || [];
      if (saveBtn) saveBtn.disabled = cachedProps.length === 0;
      status.textContent = G.t('files.propsStatus', { path: res.filePath, count: cachedProps.length });
      grid.innerHTML = '';

      const isEn = G.getLocale?.() === 'en';
      for (const entry of cachedProps) {
        const card = document.createElement('label');
        card.className = 'prop-item';

        const head = document.createElement('div');
        head.className = 'prop-item-head';
        const title = document.createElement('span');
        title.className = 'prop-label';
        title.textContent = isEn
          ? humanizePropKey(entry.key)
          : entry.known
            ? `${entry.label}`
            : entry.key;
        head.appendChild(title);

        if (entry.requiresRestart) {
          const badge = document.createElement('span');
          badge.className = 'prop-restart-badge';
          badge.textContent = G.t('files.restartBadge');
          head.appendChild(badge);
        }

        const keySub = document.createElement('div');
        keySub.className = 'prop-key-sub';
        keySub.textContent = entry.key;

        let control;
        if (entry.type === 'select' && Array.isArray(entry.options)) {
          control = document.createElement('select');
          for (const optVal of entry.options) {
            const opt = document.createElement('option');
            opt.value = optVal;
            opt.textContent = optVal;
            if (entry.value === optVal) opt.selected = true;
            control.appendChild(opt);
          }
        } else if (entry.type === 'boolean') {
          control = document.createElement('select');
          for (const boolVal of ['true', 'false']) {
            const opt = document.createElement('option');
            opt.value = boolVal;
            opt.textContent = G.t(boolVal === 'true' ? 'common.onTrue' : 'common.offFalse');
            if (String(entry.value).toLowerCase() === boolVal) opt.selected = true;
            control.appendChild(opt);
          }
        } else {
          control = document.createElement('input');
          control.type = entry.type === 'number' ? 'number' : 'text';
          control.value = entry.value;
        }
        control.dataset.propKey = entry.key;

        card.append(head, keySub, control);
        grid.appendChild(card);
      }
    } catch (err) {
      if (seq !== propsLoadSeq || id !== G.state.activeProfileId) return;
      if (saveBtn) saveBtn.disabled = true;
      status.textContent = G.t('common.readFailed', { err: G.translateError(err) });
    }
  }

  async function saveProperties() {
    const id = G.state.activeProfileId;
    if (!id || cachedProps.length === 0) return;
    const updates = {};
    document.querySelectorAll('#props-grid [data-prop-key]').forEach((el) => {
      updates[el.dataset.propKey] = el.value;
    });
    if (Object.keys(updates).length === 0) return;
    try {
      const res = await window.gsm.writeServerProperties(id, updates);
      if (res.syncedNetworkPort != null) {
        const target = G.state.profiles.find((p) => p.id === id);
        if (target?.network) {
          target.network.port = res.syncedNetworkPort;
        }
        const pfIdInput = document.getElementById('pf-id');
        const pfPortInput = document.getElementById('pf-port');
        if (pfPortInput && (!pfIdInput || pfIdInput.value.trim() === id)) {
          pfPortInput.value = res.syncedNetworkPort;
        }
        G.renderHeaderAndMetrics?.();
      }
      if (res.changedKeys.length === 0) {
        G.showToast(G.t('files.propsNoChange'), 'info');
        return;
      }
      const syncNote =
        res.syncedNetworkPort != null
          ? G.t('files.propsSyncPort', { port: res.syncedNetworkPort })
          : '';
      if (res.requiresRestartKeys.length > 0) {
        G.showToast(
          G.t('files.propsSavedRestart', {
            changed: res.changedKeys.length,
            restart: res.requiresRestartKeys.length,
            sync: syncNote,
          }),
          'success'
        );
      } else {
        G.showToast(
          G.t('files.propsSaved', { changed: res.changedKeys.length, sync: syncNote }),
          'success'
        );
      }
    } catch (err) {
      G.showToast(G.t('common.saveFailed', { err: G.translateError(err) }), 'error');
    }
  }

  function renderModsList() {
    const listEl = document.getElementById('mods-list');
    const countEl = document.getElementById('mods-count');
    const search = document.getElementById('mods-search')?.value.trim().toLowerCase() || '';
    if (!listEl || !countEl) return;

    const filtered = search
      ? cachedMods.filter(
          (m) =>
            m.displayName.toLowerCase().includes(search) ||
            String(m.modName || '').toLowerCase().includes(search) ||
            String(m.modId || '').toLowerCase().includes(search)
        )
      : cachedMods;
    const enabledCount = cachedMods.filter((m) => m.enabled).length;
    countEl.textContent = G.t('files.modsCount', {
      total: cachedMods.length,
      enabled: enabledCount,
      disabled: cachedMods.length - enabledCount,
    });

    listEl.innerHTML = '';
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="muted" style="padding: 12px;">${G.escapeHtml(G.t('files.modsEmpty'))}</div>`;
      return;
    }

    for (const mod of filtered) {
      const row = document.createElement('div');
      row.className = `mod-item ${mod.enabled ? '' : 'mod-disabled'}`;

      const info = document.createElement('div');
      info.className = 'mod-info';
      const name = document.createElement('div');
      name.className = 'mod-name';
      const titleText = mod.modName && mod.modVersion
        ? `${mod.modName} v${mod.modVersion}`
        : mod.modName || mod.displayName;
      name.textContent = titleText;
      if (mod.suggestedTag === 'server-only' && (mod.distributionTag || 'required') !== 'server-only') {
        const hintBadge = document.createElement('span');
        hintBadge.className = 'muted';
        hintBadge.style.marginLeft = '8px';
        hintBadge.style.fontSize = '11px';
        hintBadge.textContent = G.t('files.syncServerOnlyHint');
        name.appendChild(hintBadge);
      }
      const meta = document.createElement('div');
      meta.className = 'mod-meta';
      const filePart = titleText !== mod.displayName ? `${mod.displayName} · ` : '';
      meta.textContent = `${filePart}${G.t(mod.enabled ? 'files.modEnabled' : 'files.modDisabled')} · ${formatBytes(mod.sizeBytes)}`;
      info.append(name, meta);

      const actions = document.createElement('div');
      actions.className = 'btn-group';

      const targetModProfileId = loadedModsProfileId || G.state.activeProfileId;

      const tagSelect = document.createElement('select');
      tagSelect.className = 'input-sm';
      tagSelect.style.width = 'auto';
      tagSelect.style.minWidth = '118px';
      tagSelect.title = G.t('files.syncTagTitle');
      const tagOpts = [
        { val: 'required', label: G.t('files.tagRequired') },
        { val: 'server-only', label: G.t('files.tagServerOnly') },
        { val: 'optional', label: G.t('files.tagOptional') },
      ];
      for (const o of tagOpts) {
        const opt = document.createElement('option');
        opt.value = o.val;
        opt.textContent = o.label;
        tagSelect.appendChild(opt);
      }
      tagSelect.value = mod.distributionTag || 'required';
      tagSelect.addEventListener('change', async () => {
        if (!targetModProfileId) return;
        const nextTag = tagSelect.value;
        try {
          await window.gsm.setModDistributionTag(targetModProfileId, mod.displayName, nextTag);
          mod.distributionTag = nextTag;
          G.showToast(G.t('files.tagSaved', { name: mod.displayName }), 'success');
          if (targetModProfileId === G.state.activeProfileId) {
            renderModsList();
            void refreshModSyncInfo();
          }
        } catch (err) {
          G.showToast(G.t('common.saveFailed', { err: G.translateError(err) }), 'error');
          tagSelect.value = mod.distributionTag || 'required';
        }
      });

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = mod.enabled ? 'btn btn-secondary' : 'btn btn-info';
      toggleBtn.textContent = G.t(mod.enabled ? 'common.disable' : 'common.enable');
      toggleBtn.addEventListener('click', async () => {
        if (!targetModProfileId) return;
        try {
          await window.gsm.toggleMod(targetModProfileId, mod.fileName, !mod.enabled);
          G.showToast(
            G.t('files.modToggled', {
              name: mod.displayName,
              state: G.t(mod.enabled ? 'common.disable' : 'common.enable'),
            }),
            'success'
          );
          if (targetModProfileId === G.state.activeProfileId) {
            await refreshMods();
          }
        } catch (err) {
          G.showToast(G.t('files.modToggleFail', { err: G.translateError(err) }), 'error');
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger';
      delBtn.textContent = G.t('common.delete');
      delBtn.addEventListener('click', async () => {
        if (!targetModProfileId) return;
        if (!confirm(G.t('files.modConfirmDelete', { name: mod.fileName }))) return;
        try {
          await window.gsm.deleteMod(targetModProfileId, mod.fileName);
          G.showToast(G.t('files.modDeleted', { name: mod.fileName }), 'success');
          if (targetModProfileId === G.state.activeProfileId) {
            await refreshMods();
          }
        } catch (err) {
          G.showToast(G.t('common.deleteFailed', { err: G.translateError(err) }), 'error');
        }
      });

      actions.append(tagSelect, toggleBtn, delBtn);
      row.append(info, actions);
      listEl.appendChild(row);
    }
  }

  function applyModSyncInfoUi(info) {
    cachedModSyncInfo = info;
    const statusEl = document.getElementById('mod-sync-status');
    const copyBtn = document.getElementById('btn-sync-copy-invite');
    const chkEn = document.getElementById('ms-enabled');
    const chkMr = document.getElementById('ms-modrinth');
    const urlInp = document.getElementById('ms-public-url');
    const dirInp = document.getElementById('ms-rel-dir');
    const extInp = document.getElementById('ms-exts');

    const ms = info?.modSync || {};
    if (statusEl) {
      statusEl.textContent = ms.enabled
        ? G.t('files.syncEnabled', { dir: ms.relativeDir || info?.defaultDir || 'mods' })
        : G.t('files.syncDisabled');
    }
    if (copyBtn) copyBtn.disabled = !info?.inviteCode;
    if (chkEn) chkEn.checked = Boolean(ms.enabled);
    if (chkMr) chkMr.checked = ms.enableModrinthLookup !== false;
    if (urlInp) {
      urlInp.value = ms.publicBaseUrl || '';
      urlInp.placeholder = info?.suggestedBaseUrl || 'https://your.ddns.net:3456';
    }
    if (dirInp) {
      dirInp.value = ms.relativeDir || '';
      dirInp.placeholder = info?.defaultDir || 'mods';
    }
    if (extInp) {
      extInp.value = Array.isArray(ms.allowedExtensions) ? ms.allowedExtensions.join(', ') : '';
      extInp.placeholder = Array.isArray(info?.defaultExtensions) ? info.defaultExtensions.join(', ') : '.jar';
    }
  }

  async function refreshModSyncInfo() {
    const id = G.state.activeProfileId;
    if (!id) {
      applyModSyncInfoUi(null);
      return;
    }
    try {
      const info = await window.gsm.getModSyncInfo(id);
      if (id !== G.state.activeProfileId) return;
      applyModSyncInfoUi(info);
    } catch {
      // ignore if offline
    }
  }

  async function refreshMods() {
    const seq = ++modsLoadSeq;
    const id = G.state.activeProfileId;
    const isRemote = G.isRemoteServerId(id);
    const pickBtn = document.getElementById('btn-mods-pick');
    const openBtn = document.getElementById('btn-mods-open');
    const dropzone = document.getElementById('mods-dropzone');
    if (pickBtn) {
      pickBtn.disabled = !id || modsUploading;
      pickBtn.title = isRemote ? G.t('files.modRemoteUploadTip') : '';
    }
    if (openBtn) {
      openBtn.disabled = !id || isRemote;
      openBtn.title = isRemote ? G.t('files.modRemoteOpenTip') : '';
    }
    if (dropzone) {
      dropzone.classList.toggle('disabled', !id || modsUploading);
    }
    if (!id) {
      loadedModsProfileId = null;
      cachedMods = [];
      renderModsList();
      applyModSyncInfoUi(null);
      return;
    }
    try {
      const res = await window.gsm.listMods(id);
      if (seq !== modsLoadSeq || id !== G.state.activeProfileId) return;
      loadedModsProfileId = id;
      cachedMods = res.mods || [];
      renderModsList();
      void refreshModSyncInfo();
    } catch (err) {
      if (seq !== modsLoadSeq || id !== G.state.activeProfileId) return;
      G.showToast(G.t('files.modsLoadFail', { err: G.translateError(err) }), 'error');
    }
  }

  async function readSelectedLog() {
    const id = G.state.activeProfileId;
    const select = document.getElementById('logs-file-select');
    const viewer = document.getElementById('logs-viewer');
    const meta = document.getElementById('logs-meta');
    if (!id || !select || !viewer || !meta) return;

    const filePath = select.value;
    if (!filePath) {
      viewer.textContent = '';
      currentErrorSummary = '';
      meta.textContent = G.t('files.logsEmpty');
      return;
    }

    try {
      const seq = ++logReadSeq;
      const errorsOnly = document.getElementById('logs-errors-only')?.checked === true;
      const search = document.getElementById('logs-search')?.value || '';
      const res = await window.gsm.readLogFile(id, filePath, { errorsOnly, search, maxLines: 1000 });
      if (seq !== logReadSeq || id !== G.state.activeProfileId) return;
      currentErrorSummary = res.errorSummary || '';
      viewer.textContent = res.content || G.t('files.logsNoMatch');
      const errCount = currentErrorSummary ? currentErrorSummary.split('\n').length : 0;
      meta.textContent = G.t('files.logsMeta', {
        total: res.totalLines,
        matched: res.matchedLines,
        errors: errCount,
      });
    } catch (err) {
      if (id !== G.state.activeProfileId) return;
      meta.textContent = G.t('files.logsReadFail', { err: G.translateError(err) });
      viewer.textContent = '';
    }
  }

  async function refreshLogsList() {
    const seq = ++logsListSeq;
    const id = G.state.activeProfileId;
    const select = document.getElementById('logs-file-select');
    if (!select) return;
    if (!id) {
      cachedLogs = [];
      select.innerHTML = '';
      const viewer = document.getElementById('logs-viewer');
      const meta = document.getElementById('logs-meta');
      if (viewer) viewer.textContent = '';
      if (meta) meta.textContent = G.t('common.selectServer');
      return;
    }
    try {
      const files = await window.gsm.listLogFiles(id);
      if (seq !== logsListSeq || id !== G.state.activeProfileId) return;
      cachedLogs = files;
      const prev = select.value;
      select.innerHTML = '';
      const sourceLabels = {
        logs: G.t('files.logSrc.logs'),
        'crash-reports': G.t('files.logSrc.crash'),
        'app-crash': G.t('files.logSrc.appCrash'),
      };
      for (const f of cachedLogs) {
        const opt = document.createElement('option');
        opt.value = f.filePath;
        opt.textContent = `${sourceLabels[f.source] || ''} ${f.name} (${formatBytes(f.sizeBytes)})`;
        select.appendChild(opt);
      }
      if (prev && cachedLogs.some((f) => f.filePath === prev)) {
        select.value = prev;
      }
      await readSelectedLog();
    } catch (err) {
      if (seq !== logsListSeq || id !== G.state.activeProfileId) return;
      G.showToast(G.t('files.logsListFail', { err: G.translateError(err) }), 'error');
    }
  }

  async function refreshFilesTab() {
    const activeSub = document.querySelector('#files-subtabs .subtab.active')?.dataset.subtab || 'props';
    if (activeSub === 'props') await refreshProperties();
    else if (activeSub === 'mods') await refreshMods();
    else if (activeSub === 'logs') await refreshLogsList();
  }

  function wireFilesEvents() {
    document.querySelectorAll('#files-subtabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => switchFilesSubtab(btn.dataset.subtab));
    });

    document.getElementById('btn-props-reload')?.addEventListener('click', () => void refreshProperties());
    document.getElementById('btn-props-save')?.addEventListener('click', () => void saveProperties());

    document.getElementById('mods-search')?.addEventListener('input', renderModsList);
    document.getElementById('btn-mods-refresh')?.addEventListener('click', () => void refreshMods());
    document.getElementById('btn-mods-pick')?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id || modsUploading) return;
      const isRemote = G.isRemoteServerId(id);
      const pickBtn = document.getElementById('btn-mods-pick');
      modsUploading = true;
      if (pickBtn) pickBtn.disabled = true;
      try {
        if (isRemote) G.showToast(G.t('files.modUploadingRemote'), 'info');
        const res = await window.gsm.pickModFiles(id);
        if (res?.canceled) return;
        G.showToast(
          G.t(res.remote ? 'files.modUploadedRemote' : 'files.modImported', {
            count: res.imported.length,
            skipped: res.skipped.length,
          }),
          'success'
        );
        await refreshMods();
      } catch (err) {
        G.showToast(G.t('files.modInstallFail', { err: G.translateError(err) }), 'error');
      } finally {
        modsUploading = false;
        if (pickBtn) pickBtn.disabled = !G.state.activeProfileId;
      }
    });
    document.getElementById('btn-mods-open')?.addEventListener('click', async () => {
      const p = G.getActiveProfile();
      if (!p || G.isRemoteServerId(p.id)) {
        G.showToast(G.t('files.modRemoteNoOpen'), 'info');
        return;
      }
      if (p?.launch?.workingDir) {
        try {
          await window.gsm.openFolder({ kind: 'mods', profileId: p.id });
        } catch (err) {
          G.showToast(G.translateError(err), 'error');
        }
      }
    });

    document.getElementById('btn-sync-toggle-panel')?.addEventListener('click', () => {
      document.getElementById('mod-sync-panel')?.classList.toggle('hidden');
    });
    document.getElementById('btn-sync-save')?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      try {
        const rawExts = (document.getElementById('ms-exts')?.value || '').trim();
        const allowedExtensions = rawExts
          ? rawExts.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)
          : [];
        const info = await window.gsm.updateModSyncConfig(id, {
          enabled: Boolean(document.getElementById('ms-enabled')?.checked),
          enableModrinthLookup: Boolean(document.getElementById('ms-modrinth')?.checked),
          publicBaseUrl: (document.getElementById('ms-public-url')?.value || '').trim(),
          relativeDir: (document.getElementById('ms-rel-dir')?.value || '').trim(),
          allowedExtensions,
        });
        applyModSyncInfoUi(info);
        G.showToast(G.t('files.syncSaved'), 'success');
      } catch (err) {
        G.showToast(G.t('common.saveFailed', { err: G.translateError(err) }), 'error');
      }
    });
    document.getElementById('btn-sync-regen-token')?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id || !confirm(G.t('files.syncConfirmRegen'))) return;
      try {
        const info = await window.gsm.updateModSyncConfig(id, { regenerateToken: true });
        applyModSyncInfoUi(info);
        G.showToast(G.t('files.syncTokenRegened'), 'success');
      } catch (err) {
        G.showToast(G.t('common.saveFailed', { err: G.translateError(err) }), 'error');
      }
    });
    document.getElementById('btn-sync-copy-invite')?.addEventListener('click', async () => {
      if (!cachedModSyncInfo?.inviteCode) return;
      try {
        await navigator.clipboard.writeText(cachedModSyncInfo.inviteCode);
        G.showToast(G.t('files.syncInviteCopied'), 'success');
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });
    document.getElementById('btn-sync-announce')?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      try {
        const note = (document.getElementById('ms-announce-note')?.value || '').trim();
        const res = await window.gsm.announceModUpdate(id, note);
        if (!res?.ok) {
          G.showToast(res?.error || G.t('files.syncAnnounceFail'), 'error');
          return;
        }
        G.showToast(G.t('files.syncAnnounced'), 'success');
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    const dropzone = document.getElementById('mods-dropzone');
    if (dropzone) {
      dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (!G.state.activeProfileId || modsUploading) return;
        dropzone.classList.add('dragover');
      });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
      dropzone.addEventListener('drop', async (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        const id = G.state.activeProfileId;
        if (!id || !e.dataTransfer?.files?.length || modsUploading) return;
        const paths = Array.from(e.dataTransfer.files)
          .map((f) => window.gsm.getPathForFile(f))
          .filter(Boolean);
        if (paths.length === 0) {
          G.showToast(G.t('files.modDropNoPath'), 'error');
          return;
        }
        modsUploading = true;
        dropzone.classList.add('disabled');
        try {
          if (G.isRemoteServerId(id)) G.showToast(G.t('files.modUploadingRemote'), 'info');
          const res = await window.gsm.importMods(id, paths);
          G.showToast(
            G.t(res.remote ? 'files.modUploadedRemote' : 'files.modDropped', {
              count: res.imported.length,
              skipped: res.skipped.length,
            }),
            'success'
          );
          await refreshMods();
        } catch (err) {
          G.showToast(G.t('files.modDropFail', { err: G.translateError(err) }), 'error');
        } finally {
          modsUploading = false;
          dropzone.classList.remove('disabled');
        }
      });
    }

    document.getElementById('logs-file-select')?.addEventListener('change', () => void readSelectedLog());
    document.getElementById('logs-errors-only')?.addEventListener('change', () => void readSelectedLog());
    document.getElementById('logs-search')?.addEventListener('input', () => {
      if (logSearchTimer) clearTimeout(logSearchTimer);
      logSearchTimer = setTimeout(() => void readSelectedLog(), 250);
    });
    document.getElementById('btn-logs-refresh')?.addEventListener('click', () => void refreshLogsList());
    document.getElementById('btn-logs-copy-errors')?.addEventListener('click', async () => {
      if (!currentErrorSummary) {
        G.showToast(G.t('files.logsNoErrors'), 'info');
        return;
      }
      try {
        await navigator.clipboard.writeText(currentErrorSummary);
        G.showToast(G.t('files.logsCopied'), 'success');
      } catch (err) {
        G.showToast(G.t('files.logsCopyFail', { err: G.translateError(err) }), 'error');
      }
    });

    const handleLogDownload = async (mode, triggerBtn) => {
      const id = G.state.activeProfileId;
      const select = document.getElementById('logs-file-select');
      const filePath = select?.value || '';
      if (!id || !filePath) {
        G.showToast(G.t('files.logSelectFirst'), 'info');
        return;
      }
      if (triggerBtn) triggerBtn.disabled = true;
      try {
        if (mode === 'auto') G.showToast(G.t('files.logPulling'));
        const res = await window.gsm.downloadLogFile(id, filePath, mode);
        if (res?.canceled) return;
        G.showToast(
          mode === 'saveAs'
            ? G.t('files.logSavedAs', { path: res.savedPath })
            : G.t('files.logPulled', { name: res.fileName, dir: res.dirPath }),
          'success'
        );
      } catch (err) {
        G.showToast(G.t('files.logPullFail', { err: G.translateError(err) }), 'error');
      } finally {
        if (triggerBtn) triggerBtn.disabled = false;
      }
    };

    const logsPullBtn = document.getElementById('btn-logs-pull');
    logsPullBtn?.addEventListener('click', () => void handleLogDownload('auto', logsPullBtn));
    const logsSaveAsBtn = document.getElementById('btn-logs-save-as');
    logsSaveAsBtn?.addEventListener('click', () => void handleLogDownload('saveAs', logsSaveAsBtn));
    document.getElementById('btn-logs-open-pulled')?.addEventListener('click', async () => {
      try {
        await window.gsm.openFolder({ kind: 'remoteLogs', profileId: G.state.activeProfileId || undefined });
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    const delLogBtn = document.getElementById('btn-logs-delete');
    delLogBtn?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      const select = document.getElementById('logs-file-select');
      const filePath = select?.value || '';
      if (!id || !filePath) {
        G.showToast(G.t('files.logSelectFirst'), 'info');
        return;
      }
      const name = select.options[select.selectedIndex]?.textContent || filePath;
      if (!confirm(G.t('files.confirmDeleteLog', { name }))) return;
      delLogBtn.disabled = true;
      try {
        const res = await window.gsm.deleteLogFile(id, filePath);
        G.showToast(G.t(res?.truncated ? 'files.logTruncated' : 'files.logDeleted'), 'success');
        await refreshLogsList();
      } catch (err) {
        G.showToast(G.t('files.logDeleteFail', { err: G.translateError(err) }), 'error');
      } finally {
        delLogBtn.disabled = false;
      }
    });

    const clearPulledBtn = document.getElementById('btn-logs-clear-pulled');
    clearPulledBtn?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!confirm(G.t('files.confirmClearPulled'))) return;
      clearPulledBtn.disabled = true;
      try {
        const res = await window.gsm.clearPulledLogs(id || undefined);
        G.showToast(G.t('files.pulledCleared', { count: res?.deletedCount || 0 }), 'success');
      } catch (err) {
        G.showToast(G.t('common.failed', { err: G.translateError(err) }), 'error');
      } finally {
        clearPulledBtn.disabled = false;
      }
    });
  }

  Object.assign(G, { refreshFilesTab, wireFilesEvents });
})();
