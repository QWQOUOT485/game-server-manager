(() => {
  const G = window.GSM_APP;

  async function refreshBackups() {
    const profile = G.getActiveProfile();
    const summaryEl = document.getElementById('backup-summary');
    const tbody = document.getElementById('backup-tbody');

    if (!profile) {
      summaryEl.textContent = '請先選擇伺服器';
      tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">無資料</td></tr>';
      return;
    }

    summaryEl.textContent = profile.backup?.enabled
      ? `來源：${(profile.backup.sourceDirs || []).join(', ')} → 輸出：${profile.backup.outputDir || '未設定'}（最多保留 ${profile.backup.maxKeep || 10} 份）`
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
        const mb = (r.sizeBytes / (1024 * 1024)).toFixed(2);
        const timeStr = new Date(r.createdAt).toLocaleString('zh-TW');
        tr.innerHTML = `
          <td></td>
          <td>${G.TRIGGER_LABEL[r.trigger] || r.trigger}</td>
          <td>${mb} MB</td>
          <td>${timeStr}</td>
          <td><button class="btn-ghost-sm">刪除</button></td>
        `;
        tr.children[0].textContent = r.fileName;
        tr.querySelector('button').onclick = async () => {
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
      if (!p?.backup?.outputDir) {
        G.showToast('尚未設定備份輸出資料夾', 'error');
        return;
      }
      await window.gsm.openFolder(p.backup.outputDir);
    });
  }

  Object.assign(G, { refreshBackups, wireBackupsEvents });
})();
