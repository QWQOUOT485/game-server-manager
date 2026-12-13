(() => {
  const G = window.GSM_APP;

  let cachedProps = [];
  let cachedMods = [];
  let cachedLogs = [];
  let currentErrorSummary = '';
  let logSearchTimer = null;
  let logReadSeq = 0;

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

  async function refreshProperties() {
    const id = G.state.activeProfileId;
    const grid = document.getElementById('props-grid');
    const status = document.getElementById('props-file-status');
    if (!grid || !status) return;
    if (!id) {
      cachedProps = [];
      status.textContent = '請先選擇伺服器';
      grid.innerHTML = '<div class="muted">請先選擇伺服器。</div>';
      return;
    }

    try {
      const res = await window.gsm.readServerProperties(id);
      if (!res.exists) {
        cachedProps = [];
        status.textContent = res.filePath ? `找不到檔案：${res.filePath}` : '此設定檔尚未設定 workingDir';
        grid.innerHTML = '<div class="muted">目前工作目錄內沒有 server.properties（非 Minecraft 伺服器或尚未首次啟動）。</div>';
        return;
      }

      cachedProps = res.entries || [];
      status.textContent = `檔案：${res.filePath}（共 ${cachedProps.length} 項）`;
      grid.innerHTML = '';

      for (const entry of cachedProps) {
        const card = document.createElement('label');
        card.className = 'prop-item';

        const head = document.createElement('div');
        head.className = 'prop-item-head';
        const title = document.createElement('span');
        title.className = 'prop-label';
        title.textContent = entry.known ? `${entry.label}` : entry.key;
        head.appendChild(title);

        if (entry.requiresRestart) {
          const badge = document.createElement('span');
          badge.className = 'prop-restart-badge';
          badge.textContent = '需重啟生效';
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
            opt.textContent = boolVal === 'true' ? '開啟 (true)' : '關閉 (false)';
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
      status.textContent = `讀取失敗：${err.message}`;
    }
  }

  async function saveProperties() {
    const id = G.state.activeProfileId;
    if (!id) return;
    const updates = {};
    document.querySelectorAll('#props-grid [data-prop-key]').forEach((el) => {
      updates[el.dataset.propKey] = el.value;
    });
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
        G.showToast('server.properties 沒有變更', 'info');
        return;
      }
      const syncNote =
        res.syncedNetworkPort != null ? `，並已自動同步探測連接埠為 ${res.syncedNetworkPort}` : '';
      if (res.requiresRestartKeys.length > 0) {
        G.showToast(
          `已更新 ${res.changedKeys.length} 項設定（其中 ${res.requiresRestartKeys.length} 項需重啟伺服器生效）${syncNote}`,
          'success'
        );
      } else {
        G.showToast(`已更新 ${res.changedKeys.length} 項設定${syncNote}`, 'success');
      }
    } catch (err) {
      G.showToast(`儲存失敗：${err.message}`, 'error');
    }
  }

  function renderModsList() {
    const listEl = document.getElementById('mods-list');
    const countEl = document.getElementById('mods-count');
    const search = document.getElementById('mods-search')?.value.trim().toLowerCase() || '';
    if (!listEl || !countEl) return;

    const filtered = search
      ? cachedMods.filter((m) => m.displayName.toLowerCase().includes(search))
      : cachedMods;
    const enabledCount = cachedMods.filter((m) => m.enabled).length;
    countEl.textContent = `共 ${cachedMods.length} 個模組（已啟用 ${enabledCount} / 已停用 ${cachedMods.length - enabledCount}）`;

    listEl.innerHTML = '';
    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="muted" style="padding: 12px;">找不到符合條件的 .jar 模組。</div>';
      return;
    }

    for (const mod of filtered) {
      const row = document.createElement('div');
      row.className = `mod-item ${mod.enabled ? '' : 'mod-disabled'}`;

      const info = document.createElement('div');
      info.className = 'mod-info';
      const name = document.createElement('div');
      name.className = 'mod-name';
      name.textContent = mod.displayName;
      const meta = document.createElement('div');
      meta.className = 'mod-meta';
      meta.textContent = `${mod.enabled ? '已啟用 (.jar)' : '已停用 (.jar.disabled)'} · ${formatBytes(mod.sizeBytes)}`;
      info.append(name, meta);

      const actions = document.createElement('div');
      actions.className = 'btn-group';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = mod.enabled ? 'btn btn-secondary' : 'btn btn-info';
      toggleBtn.textContent = mod.enabled ? '停用' : '啟用';
      toggleBtn.addEventListener('click', async () => {
        try {
          await window.gsm.toggleMod(G.state.activeProfileId, mod.fileName, !mod.enabled);
          G.showToast(`模組「${mod.displayName}」已${mod.enabled ? '停用' : '啟用'}`, 'success');
          await refreshMods();
        } catch (err) {
          G.showToast(`切換失敗：${err.message}`, 'error');
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger';
      delBtn.textContent = '刪除';
      delBtn.addEventListener('click', async () => {
        if (!confirm(`確定永久刪除模組「${mod.fileName}」嗎？`)) return;
        try {
          await window.gsm.deleteMod(G.state.activeProfileId, mod.fileName);
          G.showToast(`已刪除模組：${mod.fileName}`, 'success');
          await refreshMods();
        } catch (err) {
          G.showToast(`刪除失敗：${err.message}`, 'error');
        }
      });

      actions.append(toggleBtn, delBtn);
      row.append(info, actions);
      listEl.appendChild(row);
    }
  }

  async function refreshMods() {
    const id = G.state.activeProfileId;
    const isRemote = G.isRemoteServerId(id);
    const pickBtn = document.getElementById('btn-mods-pick');
    const openBtn = document.getElementById('btn-mods-open');
    const dropzone = document.getElementById('mods-dropzone');
    if (pickBtn) {
      pickBtn.disabled = !id || isRemote;
      pickBtn.title = isRemote ? '遠端機台暫不支援直接上傳本機 .jar，但仍可切換啟用/停用與刪除' : '';
    }
    if (openBtn) {
      openBtn.disabled = !id || isRemote;
      openBtn.title = isRemote ? '遠端機台檔案位於對方電腦' : '';
    }
    if (dropzone) {
      dropzone.classList.toggle('disabled', isRemote);
    }
    if (!id) {
      cachedMods = [];
      renderModsList();
      return;
    }
    try {
      const res = await window.gsm.listMods(id);
      cachedMods = res.mods || [];
      renderModsList();
    } catch (err) {
      G.showToast(`讀取模組失敗：${err.message}`, 'error');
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
      meta.textContent = '目前沒有可檢視的日誌或崩潰紀錄。';
      return;
    }

    try {
      const seq = ++logReadSeq;
      const errorsOnly = document.getElementById('logs-errors-only')?.checked === true;
      const search = document.getElementById('logs-search')?.value || '';
      const res = await window.gsm.readLogFile(id, filePath, { errorsOnly, search, maxLines: 1000 });
      if (seq !== logReadSeq) return;
      currentErrorSummary = res.errorSummary || '';
      viewer.textContent = res.content || '（沒有符合篩選條件的日誌內容）';
      const errCount = currentErrorSummary ? currentErrorSummary.split('\n').length : 0;
      meta.textContent = `總行數 ${res.totalLines} · 符合顯示 ${res.matchedLines} 行 · 偵測關鍵錯誤行 ${errCount} 行`;
    } catch (err) {
      meta.textContent = `讀取日誌失敗：${err.message}`;
      viewer.textContent = '';
    }
  }

  async function refreshLogsList() {
    const id = G.state.activeProfileId;
    const select = document.getElementById('logs-file-select');
    if (!select) return;
    if (!id) {
      cachedLogs = [];
      select.innerHTML = '';
      const viewer = document.getElementById('logs-viewer');
      const meta = document.getElementById('logs-meta');
      if (viewer) viewer.textContent = '';
      if (meta) meta.textContent = '請先選擇伺服器';
      return;
    }
    try {
      cachedLogs = await window.gsm.listLogFiles(id);
      const prev = select.value;
      select.innerHTML = '';
      const sourceLabels = {
        logs: '[日誌]',
        'crash-reports': '[伺服器崩潰]',
        'app-crash': '[App異常]',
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
      G.showToast(`讀取日誌列表失敗：${err.message}`, 'error');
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
      if (!id) return;
      if (G.isRemoteServerId(id)) {
        G.showToast('遠端機台暫不支援直接安裝本機 .jar 模組', 'info');
        return;
      }
      try {
        const res = await window.gsm.pickModFiles(id);
        if (res?.canceled) return;
        G.showToast(`已安裝 ${res.imported.length} 個模組（略過 ${res.skipped.length} 個）`, 'success');
        await refreshMods();
      } catch (err) {
        G.showToast(`安裝模組失敗：${err.message}`, 'error');
      }
    });
    document.getElementById('btn-mods-open')?.addEventListener('click', () => {
      const p = G.getActiveProfile();
      if (!p || G.isRemoteServerId(p.id)) {
        G.showToast('遠端機台無法直接開啟本機資料夾', 'info');
        return;
      }
      if (p?.launch?.workingDir) {
        void window.gsm.openFolder({ kind: 'mods', profileId: p.id });
      }
    });

    const dropzone = document.getElementById('mods-dropzone');
    if (dropzone) {
      dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (G.isRemoteServerId(G.state.activeProfileId)) return;
        dropzone.classList.add('dragover');
      });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
      dropzone.addEventListener('drop', async (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        const id = G.state.activeProfileId;
        if (!id || !e.dataTransfer?.files?.length) return;
        if (G.isRemoteServerId(id)) {
          G.showToast('遠端機台暫不支援拖曳安裝本機 .jar 模組', 'info');
          return;
        }
        const paths = Array.from(e.dataTransfer.files)
          .map((f) => window.gsm.getPathForFile(f))
          .filter(Boolean);
        if (paths.length === 0) {
          G.showToast('無法取得拖曳檔案的本機路徑', 'error');
          return;
        }
        try {
          const res = await window.gsm.importMods(id, paths);
          G.showToast(`已拖曳安裝 ${res.imported.length} 個模組`, 'success');
          await refreshMods();
        } catch (err) {
          G.showToast(`拖曳安裝失敗：${err.message}`, 'error');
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
        G.showToast('這份日誌沒有偵測到 ERROR / Exception 摘要行', 'info');
        return;
      }
      try {
        await navigator.clipboard.writeText(currentErrorSummary);
        G.showToast('已複製錯誤摘要到剪貼簿', 'success');
      } catch (err) {
        G.showToast(`複製失敗：${err.message}`, 'error');
      }
    });
  }

  Object.assign(G, { refreshFilesTab, wireFilesEvents });
})();
