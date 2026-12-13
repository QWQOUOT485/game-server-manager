(() => {
  const G = window.GSM_APP;

  function renderPlayerListStack(elementId, entries, removeAction, removeLabel) {
    const container = document.getElementById(elementId);
    container.innerHTML = '';
    if (!entries || entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = G.t('common.empty');
      container.appendChild(empty);
      return;
    }
    for (const item of entries) {
      const row = document.createElement('div');
      row.className = 'list-entry';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = item.name || item.uuid || G.t('common.unknownName');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-ghost-sm';
      btn.textContent = removeLabel;
      btn.disabled = !item.name;
      btn.onclick = () => {
        if (!item.name) return;
        void executePlayerAction(removeAction, item.name);
      };
      row.append(nameSpan, btn);
      container.appendChild(row);
    }
  }

  async function executePlayerAction(action, playerName) {
    if (!G.state.activeProfileId || !playerName) return false;
    try {
      const res = await window.gsm.runPlayerAction(G.state.activeProfileId, action, playerName);
      if (res && res.ok === false) {
        G.showToast(res.error || G.t('players.actionFail', { action }), 'error');
        return false;
      }
      G.showToast(G.t('players.actionOk', { name: playerName, action }), 'success');
      await refreshPlayersTab();
      return true;
    } catch (err) {
      G.showToast(G.translateError(err), 'error');
      return false;
    }
  }

  async function refreshPlayersTab() {
    const profile = G.getActiveProfile();
    const onlineContainer = document.getElementById('players-online-list');
    const mcListsContainer = document.getElementById('mc-player-lists');
    const hint = document.getElementById('players-status-hint');

    if (!profile) {
      onlineContainer.innerHTML = `<div class="muted">${G.escapeHtml(G.t('common.selectServer'))}</div>`;
      mcListsContainer.classList.add('hidden');
      return;
    }

    const snap = G.getActiveSnapshot();
    const isOnline = snap?.state === 'online' || snap?.state === 'closing';
    hint.textContent = G.t(isOnline ? 'players.hintOnline' : 'players.hintOffline');

    try {
      const data = await window.gsm.getPlayerLists(profile.id);
      const online = data.onlinePlayers || [];

      if (online.length === 0) {
        onlineContainer.innerHTML = `<div class="muted">${G.escapeHtml(G.t('players.empty'))}</div>`;
      } else {
        onlineContainer.innerHTML = '';
        for (const pl of online) {
          const row = document.createElement('div');
          row.className = 'player-row';
          const info = document.createElement('div');
          info.innerHTML = '<strong></strong>';
          info.querySelector('strong').textContent =
            pl.level != null ? `${pl.name} (Lv.${pl.level})` : pl.name;

          const actions = document.createElement('div');
          actions.className = 'btn-group';
          if (profile.adapter === 'minecraft') {
            const btns = [
              { label: G.t('players.addWhitelist'), action: 'whitelist_add', cls: 'btn-ghost-sm' },
              { label: G.t('players.setOp'), action: 'op', cls: 'btn-ghost-sm' },
              { label: G.t('players.kick'), action: 'kick', cls: 'btn-danger-outline btn-ghost-sm' },
            ];
            for (const b of btns) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = b.cls;
              btn.textContent = b.label;
              btn.onclick = () => void executePlayerAction(b.action, pl.name);
              actions.appendChild(btn);
            }
          }
          row.append(info, actions);
          onlineContainer.appendChild(row);
        }
      }

      if (profile.adapter === 'minecraft') {
        mcListsContainer.classList.remove('hidden');
        renderPlayerListStack('list-whitelist', data.whitelist || [], 'whitelist_remove', G.t('players.remove'));
        renderPlayerListStack('list-ops', data.ops || [], 'deop', G.t('players.deop'));
        renderPlayerListStack('list-banned', data.banned || [], 'pardon', G.t('players.pardon'));
      } else {
        mcListsContainer.classList.add('hidden');
      }
    } catch (err) {
      G.showToast(G.t('players.loadFail', { err: G.translateError(err) }), 'error');
    }
  }

  function wirePlayersEvents() {
    document.getElementById('btn-players-refresh').addEventListener('click', () => {
      void refreshPlayersTab();
    });
    document.querySelectorAll('.inline-action-form').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = form.querySelector('input');
        const name = input.value.trim();
        if (!name) return;
        const ok = await executePlayerAction(form.dataset.action, name);
        if (ok) input.value = '';
      });
    });
  }

  Object.assign(G, { refreshPlayersTab, executePlayerAction, wirePlayersEvents });
})();
