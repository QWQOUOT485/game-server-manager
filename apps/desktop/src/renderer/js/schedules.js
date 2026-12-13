(() => {
  const G = window.GSM_APP;

  function addBroadcastRow(cron = '0 */2 * * *', message = '') {
    const container = document.getElementById('sc-broadcast-list');
    const row = document.createElement('div');
    row.className = 'broadcast-row';

    const cronInput = document.createElement('input');
    cronInput.type = 'text';
    cronInput.className = 'bc-cron';
    cronInput.placeholder = 'Cron (如 */30 * * * *)';
    cronInput.value = cron;

    const msgInput = document.createElement('input');
    msgInput.type = 'text';
    msgInput.className = 'bc-msg';
    msgInput.placeholder = '廣播公告內容...';
    msgInput.value = message;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-ghost-sm';
    delBtn.textContent = '刪除';
    delBtn.onclick = () => row.remove();

    row.append(cronInput, msgInput, delBtn);
    container.appendChild(row);
  }

  function populateScheduleForm(profile) {
    const sched = profile?.schedules || {};
    document.getElementById('sc-autosave-min').value = sched.autoSaveIntervalMin ?? 0;
    document.getElementById('sc-backup-cron').value = profile?.backup?.cronSchedule || '';
    document.getElementById('sc-backup-online-only').checked = sched.backupOnlyWhenOnline !== false;
    document.getElementById('sc-restart-cron').value = sched.restartCron || '';
    document.getElementById('sc-restart-sec').value = sched.restartCountdownSec ?? 60;
    document.getElementById('sc-restart-msg').value =
      sched.restartMessage || '排程自動重啟，請盡快下線保存進度';

    const container = document.getElementById('sc-broadcast-list');
    container.innerHTML = '';
    for (const item of sched.broadcasts || []) {
      addBroadcastRow(item.cron, item.message);
    }
  }

  function wireSchedulesEvents() {
    document.querySelectorAll('[data-autosave]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById('sc-autosave-min').value = btn.dataset.autosave;
      });
    });

    document.querySelectorAll('[data-cron-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById(btn.dataset.cronTarget).value = btn.dataset.cron;
      });
    });

    document.getElementById('btn-add-broadcast').addEventListener('click', () => {
      addBroadcastRow('0 */2 * * *', '');
    });

    document.getElementById('schedule-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const p = G.getActiveProfile();
      if (!p) return;

      const broadcasts = [];
      document.querySelectorAll('#sc-broadcast-list .broadcast-row').forEach((row) => {
        const cron = row.querySelector('.bc-cron').value.trim();
        const message = row.querySelector('.bc-msg').value.trim();
        if (cron && message) broadcasts.push({ cron, message });
      });

      const updated = {
        ...p,
        backup: {
          ...p.backup,
          cronSchedule: document.getElementById('sc-backup-cron').value.trim(),
        },
        schedules: {
          autoSaveIntervalMin: Math.max(
            0,
            Number(document.getElementById('sc-autosave-min').value || 0)
          ),
          restartCron: document.getElementById('sc-restart-cron').value.trim(),
          restartCountdownSec: Math.max(
            5,
            Number(document.getElementById('sc-restart-sec').value || 60)
          ),
          restartMessage: document.getElementById('sc-restart-msg').value.trim(),
          backupOnlyWhenOnline: document.getElementById('sc-backup-online-only').checked,
          broadcasts,
        },
      };

      try {
        const saved = await window.gsm.upsertProfile(updated);
        const idx = G.state.profiles.findIndex((x) => x.id === saved.id);
        if (idx >= 0) G.state.profiles[idx] = saved;
        populateScheduleForm(saved);
        G.showToast('排程設定已儲存並立即生效', 'success');
      } catch (err) {
        G.showToast(`儲存排程失敗：${err.message}`, 'error');
      }
    });
  }

  Object.assign(G, { populateScheduleForm, addBroadcastRow, wireSchedulesEvents });
})();
