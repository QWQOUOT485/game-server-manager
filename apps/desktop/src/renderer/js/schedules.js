(() => {
  const G = window.GSM_APP;

  function addBroadcastRow(cron = '0 */2 * * *', message = '') {
    const container = document.getElementById('sc-broadcast-list');
    const row = document.createElement('div');
    row.className = 'broadcast-row';

    const cronInput = document.createElement('input');
    cronInput.type = 'text';
    cronInput.className = 'bc-cron';
    cronInput.placeholder = G.t('sched.bcCronPh');
    cronInput.value = cron;

    const msgInput = document.createElement('input');
    msgInput.type = 'text';
    msgInput.className = 'bc-msg';
    msgInput.placeholder = G.t('sched.bcMsgPh');
    msgInput.value = message;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-ghost-sm';
    delBtn.textContent = G.t('common.delete');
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
      sched.restartMessage || G.t('sched.defaultRestartMsg');

    const container = document.getElementById('sc-broadcast-list');
    container.innerHTML = '';
    for (const item of sched.broadcasts || []) {
      addBroadcastRow(item.cron, item.message);
    }
  }

  function refreshScheduleLabels() {
    document.querySelectorAll('#sc-broadcast-list .broadcast-row').forEach((row) => {
      const cronEl = row.querySelector('.bc-cron');
      const msgEl = row.querySelector('.bc-msg');
      const delBtn = row.querySelector('button');
      if (cronEl) cronEl.placeholder = G.t('sched.bcCronPh');
      if (msgEl) msgEl.placeholder = G.t('sched.bcMsgPh');
      if (delBtn) delBtn.textContent = G.t('common.delete');
    });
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

      const base = { ...p };
      delete base._remoteNode;
      const updated = {
        ...base,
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
        G.syncUpsertedProfile(saved);
        populateScheduleForm(saved);
        G.showToast(G.t('sched.saved'), 'success');
      } catch (err) {
        G.showToast(G.t('sched.saveFail', { err: G.translateError(err) }), 'error');
      }
    });
  }

  Object.assign(G, { populateScheduleForm, addBroadcastRow, refreshScheduleLabels, wireSchedulesEvents });
})();
