(() => {
  const G = window.GSM_APP;

  function renderPlayerListStack(elementId, entries, removeAction, removeLabel) {
    const container = document.getElementById(elementId);
    container.innerHTML = '';
    if (!entries || entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = '目前為空';
      container.appendChild(empty);
      return;
    }
    for (const item of entries) {
      const row = document.createElement('div');
      row.className = 'list-entry';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = item.name || item.uuid || '(未知)';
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
        G.showToast(res.error || `操作失敗 (${action})`, 'error');
        return false;
      }
      G.showToast(`已對 ${playerName} 執行操作 (${action})`, 'success');
      await refreshPlayersTab();
      return true;
    } catch (err) {
      G.showToast(err.message, 'error');
      return false;
    }
  }

  async function refreshPlayersTab() {
    const profile = G.getActiveProfile();
    const onlineContainer = document.getElementById('players-online-list');
    const mcListsContainer = document.getElementById('mc-player-lists');
    const hint = document.getElementById('players-status-hint');

    if (!profile) {
      onlineContainer.innerHTML = '<div class="muted">請先選擇伺服器</div>';
      mcListsContainer.classList.add('hidden');
      return;
    }

    const snap = G.getActiveSnapshot();
    const isOnline = snap?.state === 'online' || snap?.state === 'closing';
    hint.textContent = isOnline
      ? '可對目前在線玩家執行踢出、白名單與管理員授權'
      : '伺服器目前未運行；白名單/OP/封禁名單操作需在開服後才可透過主控台指令生效';

    try {
      const data = await window.gsm.getPlayerLists(profile.id);
      const online = data.onlinePlayers || [];

      if (online.length === 0) {
        onlineContainer.innerHTML = '<div class="muted">目前沒有玩家在線上</div>';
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
              { label: '加白名單', action: 'whitelist_add', cls: 'btn-ghost-sm' },
              { label: '設為 OP', action: 'op', cls: 'btn-ghost-sm' },
              { label: '踢出', action: 'kick', cls: 'btn-danger-outline btn-ghost-sm' },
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
        renderPlayerListStack('list-whitelist', data.whitelist || [], 'whitelist_remove', '移除');
        renderPlayerListStack('list-ops', data.ops || [], 'deop', '取消 OP');
        renderPlayerListStack('list-banned', data.banned || [], 'pardon', '解封');
      } else {
        mcListsContainer.classList.add('hidden');
      }
    } catch (err) {
      G.showToast(`讀取玩家名單失敗：${err.message}`, 'error');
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
