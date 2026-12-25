(() => {
  const G = window.GSM_APP;

  let backupsLoadSeq = 0;

  async function refreshBackups() {
    const seq = ++backupsLoadSeq;
    const profile = G.getActiveProfile();
    const summaryEl = document.getElementById('backup-summary');
    const tbody = document.getElementById('backup-tbody');
    const openDirBtn = document.getElementById('btn-backup-open-dir');
    const createNowBtn = document.getElementById('btn-backup-now');

    if (!profile) {
      summaryEl.textContent = G.t('common.selectServer');
      tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${G.escapeHtml(G.t('common.none'))}</td></tr>`;
      if (openDirBtn) openDirBtn.disabled = true;
      if (createNowBtn) createNowBtn.disabled = true;
      return;
    }

    const activeId = profile.id;
    const snap = G.getActiveSnapshot();
    const st = snap?.state || 'offline';
    if (createNowBtn) {
      createNowBtn.disabled =
        !profile.backup?.enabled || Boolean(snap?.backingUp) || st === 'starting' || st === 'closing';
      createNowBtn.textContent = snap?.backingUp ? G.t('btn.backupBusy') : G.t('backups.createNow');
    }

    const isRemote = G.isRemoteServerId(activeId);
    if (openDirBtn) {
      openDirBtn.disabled = isRemote;
      openDirBtn.title = G.t(isRemote ? 'backups.remoteTip' : 'backups.openDirLocalTitle');
    }

    const outputLabel =
      profile.backup?.outputDir ||
      G.t('backups.autoDir', { id: isRemote ? activeId.split('::')[2] || 'server' : activeId });
    summaryEl.textContent = profile.backup?.enabled
      ? G.t('backups.summaryEnabled', {
          tag: isRemote ? G.t('backups.remoteTag') : '',
          sources: (profile.backup.sourceDirs || []).join(', '),
          out: outputLabel,
          keep: profile.backup.maxKeep || 10,
        })
      : G.t('backups.summaryDisabled');

    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">...</td></tr>`;
    try {
      const records = await window.gsm.listBackups(activeId);
      if (seq !== backupsLoadSeq || activeId !== G.state.activeProfileId) return;
      if (!records || records.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${G.escapeHtml(G.t('backups.empty'))}</td></tr>`;
        return;
      }

      tbody.innerHTML = '';
      const dateLocale = G.getLocale?.() === 'en' ? 'en-US' : 'zh-TW';
      for (const r of records) {
        const tr = document.createElement('tr');
        const mb = (Number(r.sizeBytes || 0) / (1024 * 1024)).toFixed(2);
        const timeStr = new Date(r.createdAt).toLocaleString(dateLocale);
        tr.innerHTML = `
          <td></td>
          <td>${G.escapeHtml(G.TRIGGER_LABEL[r.trigger] || r.trigger)}</td>
          <td>${mb} MB</td>
          <td>${G.escapeHtml(timeStr)}</td>
          <td><button class="btn-ghost-sm">${G.escapeHtml(G.t('backups.delete'))}</button></td>
        `;
        tr.children[0].textContent = r.fileName;
        tr.querySelector('button').onclick = async () => {
          if (activeId !== G.state.activeProfileId) return;
          if (!confirm(G.t('backups.confirmDelete', { name: r.fileName }))) return;
          try {
            await window.gsm.deleteBackup(activeId, r.fileName);
            G.showToast(G.t('backups.deleted', { name: r.fileName }), 'success');
            if (activeId === G.state.activeProfileId) {
              await refreshBackups();
            }
          } catch (err) {
            G.showToast(G.translateError(err), 'error');
          }
        };
        tbody.appendChild(tr);
      }
    } catch (err) {
      if (seq !== backupsLoadSeq || activeId !== G.state.activeProfileId) return;
      const errMsg = G.t('backups.loadFail', { err: G.translateError(err) });
      tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${G.escapeHtml(errMsg)}</td></tr>`;
      G.showToast(errMsg, 'error');
    }
  }

  function wireBackupsEvents() {
    document.getElementById('btn-backup-now').addEventListener('click', () => {
      document.getElementById('btn-backup').click();
    });
    document.getElementById('btn-backup-open-dir').addEventListener('click', async () => {
      const p = G.getActiveProfile();
      if (!p) return;
      if (G.isRemoteServerId(p.id)) {
        G.showToast(G.t('backups.remoteTip'), 'info');
        return;
      }
      const targetDir = p.backup?.outputDir || (G.state.rootDir ? `${G.state.rootDir}\\backups\\${p.id}` : '');
      if (!targetDir) {
        G.showToast(G.t('backups.noOutputDir'), 'error');
        return;
      }
      try {
        await window.gsm.openFolder({ kind: 'backups', profileId: p.id });
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });
  }

  Object.assign(G, { refreshBackups, wireBackupsEvents });
})();
