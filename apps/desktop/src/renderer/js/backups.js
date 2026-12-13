(() => {
  const G = window.GSM_APP;

  async function refreshBackups() {
    const profile = G.getActiveProfile();
    const summaryEl = document.getElementById('backup-summary');
    const tbody = document.getElementById('backup-tbody');
    const openDirBtn = document.getElementById('btn-backup-open-dir');

    if (!profile) {
      summaryEl.textContent = '請先選擇伺服器';
      tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">無資料</td></tr>';
      if (openDirBtn) openDirBtn.disabled = true;
      return;
    }

    const isRemote = G.isRemoteServerId(profile.id);
    if (openDirBtn) {
      openDirBtn.disabled = isRemote;
      openDirBtn.title = isRemote ? '遠端機台備份儲存於對方電腦，無法直接在本機開啟資料夾' : '開啟本機備份資料夾';
    }

    const outputLabel = profile.backup?.outputDir || '（自動建立於 gsm-data/backups/' + (isRemote ? profile.id.split('::')[2] || 'server' : profile.id) + '）';
    summaryEl.textContent = profile.backup?.enabled
      ? `${isRemote ? '[遠端機台] ' : ''}來源：${(profile.backup.sourceDirs || []).join(', ')} → 輸出：${outputLabel}（最多保留 ${profile.backup.maxKeep || 10} 份）`
      : '此伺服器目前未啟用備份（可到「伺服器設定」開啟）';

    try {
      const records = await window.gsm.listBackups(profile.id);
      if (!records || records.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">尚無備份紀錄</td></tr>';
        return;
      }

      tbody.innerHTML = '';
      for (const r of records) {
        const tr = document.createElement('tr');
        const mb = (Number(r.sizeBytes || 0) / (1024 * 1024)).toFixed(2);
        const timeStr = new Date(r.createdAt).toLocaleString('zh-TW');
        tr.innerHTML = `
          <td></td>
          <td>${G.escapeHtml(G.TRIGGER_LABEL[r.trigger] || r.trigger)}</td>
          <td>${mb} MB</td>
          <td>${G.escapeHtml(timeStr)}</td>
          <td><button class="btn-ghost-sm">刪除</button></td>
        `;
        tr.children[0].textContent = r.fileName;
        tr.querySelector('button').onclick = async () => {
          if (!confirm(`確定要永久刪除備份檔案「${r.fileName}」嗎？`)) return;
          try {
            await window.gsm.deleteBackup(profile.id, r.fileName);
            G.showToast(`已刪除備份 ${r.fileName}`, 'success');
            await refreshBackups();
          } catch (err) {
            G.showToast(err.message, 'error');
          }
        };
        tbody.appendChild(tr);
      }
    } catch (err) {
      G.showToast(`讀取備份清單失敗：${err.message}`, 'error');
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
        G.showToast('遠端機台的備份檔案位於對方電腦，無法從本機直接開啟資料夾', 'info');
        return;
      }
      const targetDir = p.backup?.outputDir || (G.state.rootDir ? `${G.state.rootDir}\\backups\\${p.id}` : '');
      if (!targetDir) {
        G.showToast('尚未設定備份輸出資料夾', 'error');
        return;
      }
      await window.gsm.openFolder({ kind: 'backups', profileId: p.id });
    });
  }

  Object.assign(G, { refreshBackups, wireBackupsEvents });
})();
