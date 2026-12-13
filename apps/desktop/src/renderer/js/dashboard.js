(() => {
  const G = window.GSM_APP;

  let openMenuTargetId = null;
  let pendingServerAction = null;

  function closeProfileMenu() {
    const menu = document.getElementById('profile-context-menu');
    if (menu) {
      menu.classList.add('hidden');
      menu.innerHTML = '';
    }
    if (openMenuTargetId) {
      openMenuTargetId = null;
      document.querySelectorAll('.profile-menu-btn.menu-open').forEach((el) => {
        el.classList.remove('menu-open');
      });
    }
  }

  function closeServerActionModal() {
    pendingServerAction = null;
    document.getElementById('modal-server-action')?.classList.add('hidden');
  }

  function openServerActionModal(cfg) {
    const modal = document.getElementById('modal-server-action');
    if (!modal) return;
    pendingServerAction = cfg.onConfirm;
    document.getElementById('sa-title').textContent = cfg.title;
    document.getElementById('sa-desc').textContent = cfg.desc;

    const pathBox = document.getElementById('sa-path-box');
    if (cfg.pathText) {
      pathBox.textContent = cfg.pathText;
      pathBox.classList.remove('hidden');
    } else {
      pathBox.textContent = '';
      pathBox.classList.add('hidden');
    }

    const checkWrap = document.getElementById('sa-danger-check-wrap');
    const checkInput = document.getElementById('sa-danger-check');
    const confirmBtn = document.getElementById('sa-confirm');

    checkInput.checked = false;
    if (cfg.requireCheck) {
      checkWrap.classList.remove('hidden');
      confirmBtn.disabled = true;
    } else {
      checkWrap.classList.add('hidden');
      confirmBtn.disabled = false;
    }

    confirmBtn.textContent = cfg.confirmLabel || '確認執行';
    confirmBtn.className = `btn ${cfg.confirmClass || 'btn-danger'}`;
    modal.classList.remove('hidden');
  }

  async function afterProfileRemoved(removedId) {
    G.state.profiles = G.state.profiles.filter((x) => x.id !== removedId);
    G.state.remoteServers = (G.state.remoteServers || []).filter((r) => r.remoteId !== removedId);
    G.state.snapshots.delete(removedId);
    G.state.logs.delete(removedId);

    if (G.state.activeProfileId === removedId) {
      G.state.activeProfileId =
        G.state.profiles[0]?.id || G.state.remoteServers[0]?.remoteId || null;
    }

    G.renderSidebar();
    G.renderHeaderAndMetrics();
    if (G.state.activeProfileId) {
      await G.selectProfile(G.state.activeProfileId);
    } else {
      G.populateProfileForm(null);
      G.populateScheduleForm(null);
      G.renderConsole();
      G.renderQuickCommands();
    }
  }

  function buildMenuItems(item, isRemote) {
    const p = isRemote ? item.profile : item;
    const snap = G.state.snapshots.get(p.id) || (isRemote ? item.snapshot : undefined);
    const st = snap?.state || 'offline';
    const workingDir = (p.launch?.workingDir || '').trim();
    const items = [];

    if (isRemote) {
      items.push({
        label: '🔌 斷開機台連線',
        sub: `暫停連線「${item.nodeName}」，保留配對可隨時重連`,
        onClick: async () => {
          try {
            await window.gsm.disconnectNode(item.nodeId);
            G.showToast(`已斷開機台「${item.nodeName}」連線`, 'info');
          } catch (err) {
            G.showToast(`斷開失敗：${err.message}`, 'error');
          }
        },
      });
      items.push({
        label: '🔗 解除配對機台',
        sub: `斷開並從機台看板移除「${item.nodeName}」`,
        onClick: () => {
          openServerActionModal({
            title: `解除配對機台「${item.nodeName}」？`,
            desc: '將斷開連線並從機台看板移除此電腦，不會影響對方電腦上的任何伺服器與檔案。',
            confirmLabel: '確認解除配對',
            confirmClass: 'btn-warning',
            onConfirm: async () => {
              await window.gsm.removeNode(item.nodeId);
              G.showToast(`已解除配對「${item.nodeName}」`, 'info');
            },
          });
        },
      });
      items.push({ divider: true });
      items.push({
        label: '📋 刪除託管',
        sub: '移除遠端設定檔，保留伺服器本體檔案',
        onClick: () => {
          openServerActionModal({
            title: `刪除遠端託管「${p.name}」？`,
            desc: `將移除遠端機台「${item.nodeName}」上的此伺服器設定檔，但不會刪除伺服器資料夾與世界存檔。`,
            confirmLabel: '確認刪除託管',
            confirmClass: 'btn-warning',
            onConfirm: async () => {
              await window.gsm.deleteProfile(item.remoteId, { deleteFiles: false });
              G.showToast(`已刪除遠端託管「${p.name}」`, 'success');
              await afterProfileRemoved(item.remoteId);
            },
          });
        },
      });
      items.push({
        label: '🗑️ 刪除伺服器檔案',
        sub: workingDir ? '永久刪除遠端伺服器資料夾與設定' : '未設定遠端工作目錄，無法刪除檔案',
        danger: true,
        disabled: !workingDir,
        onClick: () => {
          openServerActionModal({
            title: `永久刪除遠端伺服器檔案「${p.name}」？`,
            desc: `此操作將永久刪除遠端電腦「${item.nodeName}」上的整個伺服器資料夾與設定檔，且無法復原！`,
            pathText: `目標機台：${item.nodeName} (${item.nodeHost}:${item.nodePort})\n刪除路徑：${workingDir}`,
            requireCheck: true,
            confirmLabel: '永久刪除檔案',
            confirmClass: 'btn-danger',
            onConfirm: async () => {
              await window.gsm.deleteProfile(item.remoteId, { deleteFiles: true });
              G.showToast(`已刪除遠端伺服器檔案「${p.name}」`, 'success');
              await afterProfileRemoved(item.remoteId);
            },
          });
        },
      });
      return items;
    }

    if (workingDir) {
      const isEnabled = p.enabled !== false;
      items.push(
        isEnabled
          ? {
              label: '🔌 斷開連線',
              sub: '暫停監控與自動連線，保留設定與檔案',
              onClick: async () => {
                if (snap?.managedByApp && st !== 'offline') {
                  G.showToast('伺服器正在由 App 託管運行中，請先安全關服再斷開連線', 'error');
                  return;
                }
                try {
                  const saved = await window.gsm.upsertProfile({ ...p, enabled: false });
                  G.syncUpsertedProfile(saved);
                  if (G.state.activeProfileId === saved.id) {
                    const cb = document.getElementById('pf-enabled');
                    if (cb) cb.checked = false;
                  }
                  G.renderSidebar();
                  G.renderHeaderAndMetrics();
                  G.showToast(`已斷開「${p.name}」連線`, 'info');
                } catch (err) {
                  G.showToast(`斷開失敗：${err.message}`, 'error');
                }
              },
            }
          : {
              label: '🔌 重新連線',
              sub: '恢復監控與狀態探測',
              onClick: async () => {
                try {
                  const saved = await window.gsm.upsertProfile({ ...p, enabled: true });
                  G.syncUpsertedProfile(saved);
                  if (G.state.activeProfileId === saved.id) {
                    const cb = document.getElementById('pf-enabled');
                    if (cb) cb.checked = true;
                  }
                  G.renderSidebar();
                  G.renderHeaderAndMetrics();
                  G.showToast(`已重新連線「${p.name}」`, 'success');
                } catch (err) {
                  G.showToast(`重新連線失敗：${err.message}`, 'error');
                }
              },
            }
      );
      items.push({
        label: '📋 刪除託管',
        sub: '僅移除清單設定檔，保留本機檔案',
        onClick: () => {
          openServerActionModal({
            title: `刪除託管「${p.name}」？`,
            desc: '將從左側清單移除此伺服器設定檔，但不會刪除本機上的伺服器資料夾與世界存檔。',
            confirmLabel: '確認刪除託管',
            confirmClass: 'btn-warning',
            onConfirm: async () => {
              await window.gsm.deleteProfile(p.id, { deleteFiles: false });
              G.showToast(`已刪除託管「${p.name}」`, 'success');
              await afterProfileRemoved(p.id);
            },
          });
        },
      });
      items.push({ divider: true });
      items.push({
        label: '🗑️ 刪除伺服器檔案',
        sub: '永久刪除本機伺服器資料夾與設定檔',
        danger: true,
        onClick: () => {
          openServerActionModal({
            title: `永久刪除伺服器檔案「${p.name}」？`,
            desc: '此操作將永久刪除整個伺服器資料夾（包含世界存檔、模組與設定檔），且無法復原！',
            pathText: `目標主機：本機電腦\n刪除路徑：${workingDir}`,
            requireCheck: true,
            confirmLabel: '永久刪除檔案',
            confirmClass: 'btn-danger',
            onConfirm: async () => {
              await window.gsm.deleteProfile(p.id, { deleteFiles: true });
              G.showToast(`已刪除伺服器檔案與託管「${p.name}」`, 'success');
              await afterProfileRemoved(p.id);
            },
          });
        },
      });
      return items;
    }

    // 本機純遠端監控檔（例如 LAN 掃描匯入，無 workingDir）
    items.push({
      label: '🔌 斷開連線',
      sub: '移除此遠端監控項目，不影響對方主機',
      onClick: () => {
        openServerActionModal({
          title: `斷開並移除遠端監控「${p.name}」？`,
          desc: '將移除此本機遠端監控設定檔，不會影響對方電腦上的伺服器或檔案。',
          confirmLabel: '確認斷開',
          confirmClass: 'btn-warning',
          onConfirm: async () => {
            await window.gsm.deleteProfile(p.id, { deleteFiles: false });
            G.showToast(`已斷開遠端監控「${p.name}」`, 'info');
            await afterProfileRemoved(p.id);
          },
        });
      },
    });
    items.push({
      label: '🗑️ 刪除伺服器檔案',
      sub: '純遠端監控，無本機伺服器資料夾',
      danger: true,
      disabled: true,
    });
    return items;
  }

  function openProfileMenu(anchorRect, item, isRemote, triggerBtn) {
    const p = isRemote ? item.profile : item;
    if (openMenuTargetId === p.id) {
      closeProfileMenu();
      return;
    }
    closeProfileMenu();

    const menu = document.getElementById('profile-context-menu');
    if (!menu) return;

    const actions = buildMenuItems(item, isRemote);
    menu.innerHTML = '';
    for (const act of actions) {
      if (act.divider) {
        const div = document.createElement('div');
        div.className = 'context-menu-divider';
        menu.appendChild(div);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `context-menu-item ${act.danger ? 'danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      btn.disabled = Boolean(act.disabled);

      const title = document.createElement('span');
      title.className = 'context-menu-item-title';
      title.textContent = act.label;
      btn.appendChild(title);

      if (act.sub) {
        const sub = document.createElement('span');
        sub.className = 'context-menu-item-sub';
        sub.textContent = act.sub;
        btn.appendChild(sub);
      }

      if (!act.disabled && act.onClick) {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          closeProfileMenu();
          void act.onClick();
        });
      }
      menu.appendChild(btn);
    }

    menu.classList.remove('hidden');
    openMenuTargetId = p.id;
    triggerBtn?.classList.add('menu-open');

    const pad = 8;
    const menuRect = menu.getBoundingClientRect();
    let left = anchorRect.left;
    let top = anchorRect.bottom + 4;
    if (left + menuRect.width + pad > window.innerWidth) {
      left = Math.max(pad, window.innerWidth - menuRect.width - pad);
    }
    if (top + menuRect.height + pad > window.innerHeight) {
      top = Math.max(pad, anchorRect.top - menuRect.height - 4);
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function renderSidebarGroup(container, title, items, isRemote) {
    if (items.length === 0) return;
    const header = document.createElement('div');
    header.className = 'sidebar-group-title';
    header.textContent = title;
    container.appendChild(header);

    for (const item of items) {
      const p = isRemote ? item.profile : item;
      const snap = G.state.snapshots.get(p.id) || (isRemote ? item.snapshot : undefined);
      const st = snap?.state || 'offline';
      const isDisabled = !isRemote && p.enabled === false;

      const row = document.createElement('div');
      row.className = `profile-item ${p.id === G.state.activeProfileId && !G.state.isNewDraft ? 'active' : ''} ${isDisabled ? 'is-disabled' : ''}`;
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');

      const menuBtn = document.createElement('button');
      menuBtn.type = 'button';
      menuBtn.className = `profile-menu-btn ${openMenuTargetId === p.id ? 'menu-open' : ''}`;
      menuBtn.title = '更多操作';
      menuBtn.setAttribute('aria-label', '更多操作');
      menuBtn.textContent = '⋮';
      menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openProfileMenu(menuBtn.getBoundingClientRect(), item, isRemote, menuBtn);
      });

      const dot = document.createElement('span');
      dot.className = `dot ${isDisabled ? 'offline' : st}`;

      const meta = document.createElement('div');
      meta.className = 'profile-item-meta';

      const nameEl = document.createElement('div');
      nameEl.className = 'profile-item-name';
      nameEl.textContent = p.name;

      const subEl = document.createElement('div');
      subEl.className = 'profile-item-sub';
      const playerInfo = isDisabled
        ? (G.t ? G.t('sidebar.disconnected') : '已斷開連線')
        : st === 'online' || st === 'closing'
          ? (G.t ? G.t('sidebar.onlinePlayers', { count: snap?.playerCount ?? 0 }) : `${snap?.playerCount ?? 0} 人線上`)
          : G.STATE_LABEL[st];
      subEl.textContent = isRemote
        ? `${item.nodeName} · ${playerInfo}`
        : `${snap?.version || p.adapter.toUpperCase()} · ${playerInfo}`;

      meta.append(nameEl, subEl);
      row.append(menuBtn, dot, meta);

      row.addEventListener('click', () => {
        closeProfileMenu();
        void G.selectProfile(p.id);
      });
      row.addEventListener('keydown', (e) => {
        if (e.target !== row) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void G.selectProfile(p.id);
        }
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openProfileMenu(
          { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY },
          item,
          isRemote,
          menuBtn
        );
      });

      container.appendChild(row);
    }
  }

  function renderSidebar() {
    const list = document.getElementById('profile-list');
    list.innerHTML = '';

    const remoteServers = G.state.remoteServers || [];
    if (G.state.profiles.length === 0 && remoteServers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.style.padding = '12px 4px';
      empty.textContent = G.t ? G.t('sidebar.empty') : '尚未設定任何伺服器，請點上方「＋ 新增」或至「機台看板」配對遠端電腦。';
      list.appendChild(empty);
    } else {
      if (G.state.profiles.length > 0) {
        renderSidebarGroup(list, G.t ? G.t('sidebar.group.local') : '本機伺服器', G.state.profiles, false);
      }
      if (remoteServers.length > 0) {
        renderSidebarGroup(list, G.t ? G.t('sidebar.group.remote') : '遠端電腦機台', remoteServers, true);
      }
    }

    const agent = G.state.services.agentServer || {};
    const nodeCount = (G.state.nodes || []).length;
    const onlineNodes = (G.state.nodes || []).filter((n) => n.state === 'online').length;
    const agentDot = document.getElementById('agent-dot');
    const agentDetail = document.getElementById('agent-detail');
    if (agentDot) agentDot.className = `dot ${agent.running || onlineNodes > 0 ? 'online' : 'offline'}`;
    if (agentDetail) {
      agentDetail.textContent =
        nodeCount > 0
          ? `已配對 ${onlineNodes}/${nodeCount} 台 · 本機埠 ${agent.port || 3456}`
          : agent.running
            ? `Port ${agent.port || 3456}（待連線）`
            : '未啟動';
    }

    const dc = G.state.services.discordBot || {};
    document.getElementById('discord-dot').className = `dot ${dc.running ? 'online' : 'offline'}`;
    const isEn = G.getLocale?.() === 'en';
    document.getElementById('discord-detail').textContent = dc.running
      ? dc.tag || (isEn ? 'Online' : '已上線')
      : dc.error || (G.t ? G.t('sidebar.discord.disabled') : '未啟用');
  }

  function renderHeaderAndMetrics() {
    const profile = G.getActiveProfile();
    const snap = G.getActiveSnapshot();

    const nameEl = document.getElementById('active-name');
    const pillEl = document.getElementById('active-state-pill');
    const stateTextEl = document.getElementById('active-state-text');
    const managedTag = document.getElementById('active-managed-tag');
    const subtitleEl = document.getElementById('active-subtitle');

    const btnStart = document.getElementById('btn-start');
    const btnSave = document.getElementById('btn-save');
    const btnBackup = document.getElementById('btn-backup');
    const btnRestart = document.getElementById('btn-restart');
    const btnStop = document.getElementById('btn-stop');

    if (!profile || G.state.isNewDraft) {
      nameEl.textContent = G.state.isNewDraft ? '新增伺服器設定檔' : '尚未選擇伺服器';
      pillEl.className = 'state-pill offline';
      pillEl.querySelector('.dot').className = 'dot offline';
      stateTextEl.textContent = '—';
      managedTag.classList.add('hidden');
      subtitleEl.textContent = G.state.isNewDraft
        ? '請在下方填寫新伺服器設定後按下儲存'
        : '請在右側建立或於左側選擇一個伺服器設定檔';
      [btnStart, btnSave, btnBackup, btnRestart, btnStop].forEach((b) => (b.disabled = true));
      document.getElementById('metric-state').textContent = '—';
      document.getElementById('metric-state-sub').textContent = '等待選擇';
      document.getElementById('metric-players').textContent = '—';
      document.getElementById('metric-players-list').textContent = '—';
      document.getElementById('metric-resources').textContent = '—';
      document.getElementById('metric-uptime').textContent = '—';
      document.getElementById('metric-version').textContent = '—';
      document.getElementById('metric-latency').textContent = '—';
      return;
    }

    const st = snap?.state || 'offline';
    nameEl.textContent = profile.name;
    pillEl.className = `state-pill ${st}`;
    pillEl.querySelector('.dot').className = `dot ${st}`;

    let stateDisplay = G.STATE_LABEL[st];
    if (st === 'closing' && snap?.closing) {
      const secs = Math.max(0, Math.ceil((new Date(snap.closing.until).getTime() - Date.now()) / 1000));
      stateDisplay = G.t ? G.t('state.closingCountdown', { sec: secs }) : `關閉倒數 ${secs}s`;
    }
    stateTextEl.textContent = stateDisplay;

    if (st !== 'offline' && snap && !snap.managedByApp) {
      managedTag.classList.remove('hidden');
    } else {
      managedTag.classList.add('hidden');
    }

    const activePort = snap?.port || profile.network.port;
    const remoteMeta = profile._remoteNode;
    subtitleEl.textContent = remoteMeta
      ? `遠端機台 ${remoteMeta.nodeName} (${remoteMeta.nodeHost}:${remoteMeta.nodePort}) · Port ${activePort}`
      : `${profile.adapter.toUpperCase()} · ${profile.network.host}:${activePort} (${profile.network.protocol.toUpperCase()}) · ${profile.launch.workingDir || '未設定路徑'}`;

    const isMonitorOnly = !profile._remoteNode && !(profile.launch?.workingDir || '').trim() && !(profile.launch?.executable || '').trim();
    btnStart.disabled = st !== 'offline' || isMonitorOnly;
    btnSave.disabled = st === 'offline';
    btnBackup.disabled = !profile.backup?.enabled || Boolean(snap?.backingUp);
    btnRestart.disabled = st === 'offline' || st === 'closing';
    btnStop.disabled = st === 'offline' || st === 'closing';

    document.getElementById('metric-state').textContent = stateDisplay;
    document.getElementById('metric-state-sub').textContent =
      st === 'closing' && snap?.closing?.message
        ? snap.closing.message
        : snap?.managedByApp
          ? (G.t ? G.t('metric.managed', { pid: snap.pid || '—' }) : `PID ${snap.pid || '—'} · App 託管中`)
          : st === 'online'
            ? (G.t ? G.t('metric.external') : '外部啟動偵測中')
            : (G.t ? G.t('metric.ready') : '準備就緒');

    const countText =
      snap?.maxPlayers != null
        ? `${snap.playerCount} / ${snap.maxPlayers}`
        : `${snap?.playerCount ?? 0}`;
    document.getElementById('metric-players').textContent = countText;
    document.getElementById('metric-players-list').textContent =
      snap?.players?.length > 0
        ? snap.players.map((p) => (p.level != null ? `${p.name}(Lv.${p.level})` : p.name)).join(', ')
        : (G.t ? G.t('metric.noPlayers') : '目前無人上線');

    const mem = snap?.metrics?.memoryMB != null ? `${snap.metrics.memoryMB} MB` : '—';
    const cpu = snap?.metrics?.cpuPercent != null ? `${snap.metrics.cpuPercent}% CPU` : '';
    document.getElementById('metric-resources').textContent = cpu ? `${mem} · ${cpu}` : mem;
    document.getElementById('metric-uptime').textContent =
      snap?.metrics?.uptimeSec != null
        ? (G.t ? G.t('metric.uptime', { dur: G.formatDuration(snap.metrics.uptimeSec) }) : `運行時間：${G.formatDuration(snap.metrics.uptimeSec)}`)
        : (G.t ? G.t('metric.noProc') : '尚未取得進程資訊');

    const versionText = snap?.version
      ? snap.version
      : profile.adapter === 'minecraft'
        ? (G.t ? G.t('metric.noCoreVersion') : '尚未取得核心版本')
        : (G.t ? G.t('metric.noVersion') : '尚未取得版本');
    document.getElementById('metric-version').textContent = versionText;

    let latencyText = G.t ? G.t('metric.latOffline') : '離線（無延遲）';
    if (st === 'online' || st === 'closing') {
      if (snap?.latencyMs != null) {
        latencyText = G.t ? G.t('metric.latValue', { ms: snap.latencyMs }) : `延遲 ${snap.latencyMs} ms`;
      } else if (snap?.probeError) {
        latencyText = G.t ? G.t('metric.latErr', { err: snap.probeError }) : `無法量測（${snap.probeError}）`;
      } else {
        latencyText = G.t ? G.t('metric.latMeasuring') : '延遲量測中...';
      }
    } else if (st === 'starting') {
      latencyText = G.t ? G.t('metric.latStarting') : '啟動中（等待量測）';
    }
    document.getElementById('metric-latency').textContent = latencyText;
  }

  function createLogRow(evt) {
    const row = document.createElement('div');
    row.className = `log-line log-${evt.level || 'info'}`;
    const time = new Date(evt.timestamp).toLocaleTimeString('zh-TW', { hour12: false });
    const timeSpan = document.createElement('span');
    timeSpan.className = 'log-time';
    timeSpan.textContent = `[${time}]`;
    row.appendChild(timeSpan);
    row.appendChild(document.createTextNode(evt.line));
    return row;
  }

  function renderConsole() {
    const container = document.getElementById('console-output');
    const filter = document.getElementById('console-filter').value.trim().toLowerCase();
    const autoScroll = document.getElementById('console-autoscroll').checked;
    const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 40;

    const entries = G.state.logs.get(G.state.activeProfileId) || [];
    container.innerHTML = '';

    for (const evt of entries) {
      if (filter && !evt.line.toLowerCase().includes(filter)) continue;
      container.appendChild(createLogRow(evt));
    }

    if (autoScroll && wasAtBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function appendConsoleLine(evt) {
    let arr = G.state.logs.get(evt.profileId);
    if (!arr) {
      arr = [];
      G.state.logs.set(evt.profileId, arr);
    }
    arr.push(evt);
    if (arr.length > 600) {
      arr.splice(0, arr.length - 600);
    }

    if (evt.profileId !== G.state.activeProfileId) return;
    const filter = document.getElementById('console-filter').value.trim().toLowerCase();
    if (filter && !evt.line.toLowerCase().includes(filter)) return;

    const container = document.getElementById('console-output');
    const autoScroll = document.getElementById('console-autoscroll').checked;
    const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 40;
    container.appendChild(createLogRow(evt));
    while (container.children.length > 600) {
      container.firstElementChild?.remove();
    }
    if (autoScroll && wasAtBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function openShutdownModal(mode) {
    const profile = G.getActiveProfile();
    if (!profile) return;
    G.state.modalAction = mode;
    const title = document.getElementById('modal-shutdown-title');
    const secInput = document.getElementById('sd-seconds');
    const msgInput = document.getElementById('sd-message');
    const confirmBtn = document.getElementById('sd-confirm');

    title.textContent = mode === 'restart' ? '安全倒數重啟伺服器' : '安全倒數關閉伺服器';
    secInput.value = profile.adapterOptions?.defaultShutdownCountdownSec ?? 30;
    msgInput.value =
      mode === 'restart'
        ? '伺服器即將重啟，請盡快下線保存進度'
        : profile.adapterOptions?.defaultShutdownMessage || '伺服器即將關閉，請盡快下線保存進度';
    confirmBtn.textContent = mode === 'restart' ? '確認重啟' : '確認關服';
    confirmBtn.className = mode === 'restart' ? 'btn btn-warning' : 'btn btn-danger';
    document.getElementById('modal-shutdown').classList.remove('hidden');
  }

  function wireDashboardEvents() {
    document.getElementById('btn-start').addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      try {
        await window.gsm.startServer(id);
        G.showToast('已送出啟動指令，正在載入伺服器...', 'success');
      } catch (err) {
        G.showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-save').addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      try {
        await window.gsm.saveWorld(id);
        G.showToast('已送出世界存檔指令', 'success');
      } catch (err) {
        G.showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-backup').addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      const btn = document.getElementById('btn-backup');
      if (btn) btn.disabled = true;
      try {
        G.showToast('開始建立世界備份，請稍候...');
        const rec = await window.gsm.createBackup(id);
        G.showToast(`備份完成：${rec.fileName}`, 'success');
        await G.refreshBackups();
      } catch (err) {
        G.showToast(err.message, 'error');
      } finally {
        if (btn) {
          const p = G.getActiveProfile();
          btn.disabled = !p?.backup?.enabled;
        }
      }
    });

    document.getElementById('btn-stop').addEventListener('click', () => openShutdownModal('stop'));
    document.getElementById('btn-restart').addEventListener('click', () => openShutdownModal('restart'));

    document.getElementById('sd-cancel').addEventListener('click', () => {
      document.getElementById('modal-shutdown').classList.add('hidden');
    });

    document.getElementById('sd-confirm').addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      const countdownSec = Math.max(0, Number(document.getElementById('sd-seconds').value || 30));
      const message = document.getElementById('sd-message').value.trim();
      document.getElementById('modal-shutdown').classList.add('hidden');

      try {
        if (G.state.modalAction === 'restart') {
          G.showToast(`已啟動重啟倒數（${countdownSec} 秒）`);
          await window.gsm.restartServer(id, { countdownSec, message });
        } else {
          G.showToast(`已啟動安全關服倒數（${countdownSec} 秒）`);
          await window.gsm.stopServer(id, { countdownSec, message });
        }
      } catch (err) {
        G.showToast(err.message, 'error');
      }
    });

    document.getElementById('console-filter').addEventListener('input', renderConsole);
    document.getElementById('btn-console-clear').addEventListener('click', () => {
      if (G.state.activeProfileId) {
        G.state.logs.set(G.state.activeProfileId, []);
        renderConsole();
      }
    });

    const consoleInput = document.getElementById('console-input');
    consoleInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowUp' && G.state.cmdHistory.length > 0) {
        e.preventDefault();
        G.state.cmdHistoryIndex = Math.min(
          G.state.cmdHistory.length - 1,
          G.state.cmdHistoryIndex + 1
        );
        consoleInput.value =
          G.state.cmdHistory[G.state.cmdHistory.length - 1 - G.state.cmdHistoryIndex] || '';
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        G.state.cmdHistoryIndex = Math.max(-1, G.state.cmdHistoryIndex - 1);
        consoleInput.value =
          G.state.cmdHistoryIndex === -1
            ? ''
            : G.state.cmdHistory[G.state.cmdHistory.length - 1 - G.state.cmdHistoryIndex] || '';
      }
    });

    document.getElementById('console-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = G.state.activeProfileId;
      const cmd = consoleInput.value.trim();
      if (!id || !cmd) return;
      G.state.cmdHistory.push(cmd);
      G.state.cmdHistoryIndex = -1;
      consoleInput.value = '';
      try {
        await window.gsm.sendCommand(id, cmd);
      } catch (err) {
        G.showToast(err.message, 'error');
      }
    });

    // Sidebar context menu close listeners
    document.addEventListener('click', (e) => {
      const menu = document.getElementById('profile-context-menu');
      if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)) {
        closeProfileMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeProfileMenu();
        closeServerActionModal();
        document.getElementById('modal-shutdown')?.classList.add('hidden');
        document.getElementById('modal-quickcmd-params')?.classList.add('hidden');
        document.getElementById('modal-quickcmd-mgr')?.classList.add('hidden');
      }
    });
    document.getElementById('modal-shutdown')?.querySelector('.modal-backdrop')?.addEventListener('click', () => {
      document.getElementById('modal-shutdown')?.classList.add('hidden');
    });
    document.getElementById('modal-quickcmd-params')?.querySelector('.modal-backdrop')?.addEventListener('click', () => {
      document.getElementById('modal-quickcmd-params')?.classList.add('hidden');
    });
    document.getElementById('modal-quickcmd-mgr')?.querySelector('.modal-backdrop')?.addEventListener('click', () => {
      document.getElementById('modal-quickcmd-mgr')?.classList.add('hidden');
    });
    document.getElementById('profile-list')?.addEventListener('scroll', closeProfileMenu);
    window.addEventListener('resize', closeProfileMenu);

    // Server action confirm modal listeners
    document.getElementById('sa-danger-check')?.addEventListener('change', (e) => {
      const confirmBtn = document.getElementById('sa-confirm');
      if (confirmBtn) confirmBtn.disabled = !e.target.checked;
    });
    document.getElementById('sa-cancel')?.addEventListener('click', closeServerActionModal);
    document.getElementById('modal-server-action')?.querySelector('.modal-backdrop')?.addEventListener('click', closeServerActionModal);
    document.getElementById('sa-confirm')?.addEventListener('click', async () => {
      const fn = pendingServerAction;
      if (!fn) return;
      const btn = document.getElementById('sa-confirm');
      if (btn) btn.disabled = true;
      try {
        await fn();
        closeServerActionModal();
      } catch (err) {
        G.showToast(err.message, 'error');
        if (btn) {
          const checkWrap = document.getElementById('sa-danger-check-wrap');
          const checkInput = document.getElementById('sa-danger-check');
          const needCheck = checkWrap && !checkWrap.classList.contains('hidden');
          btn.disabled = needCheck ? !checkInput?.checked : false;
        }
      }
    });
  }

  Object.assign(G, {
    renderSidebar,
    renderHeaderAndMetrics,
    renderConsole,
    appendConsoleLine,
    openShutdownModal,
    afterProfileRemoved,
    wireDashboardEvents,
  });
})();
