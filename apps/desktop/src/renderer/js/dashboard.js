(() => {
  const G = window.GSM_APP;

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
      const btn = document.createElement('button');
      btn.className = `profile-item ${p.id === G.state.activeProfileId && !G.state.isNewDraft ? 'active' : ''}`;
      btn.onclick = () => void G.selectProfile(p.id);

      const playerInfo =
        st === 'online' || st === 'closing'
          ? `${snap?.playerCount ?? 0} 人線上`
          : G.STATE_LABEL[st];

      btn.innerHTML = `
        <span class="dot ${st}"></span>
        <div class="profile-item-meta">
          <div class="profile-item-name"></div>
          <div class="profile-item-sub"></div>
        </div>
      `;
      btn.querySelector('.profile-item-name').textContent = p.name;
      btn.querySelector('.profile-item-sub').textContent =
        isRemote
          ? `${item.nodeName} · ${playerInfo}`
          : `${snap?.version || p.adapter.toUpperCase()} · ${playerInfo}`;
      container.appendChild(btn);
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
      empty.textContent = '尚未設定任何伺服器，請點上方「＋ 新增」或至「機台看板」配對遠端電腦。';
      list.appendChild(empty);
    } else {
      if (G.state.profiles.length > 0) {
        renderSidebarGroup(list, '本機伺服器', G.state.profiles, false);
      }
      if (remoteServers.length > 0) {
        renderSidebarGroup(list, '遠端電腦機台', remoteServers, true);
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
    document.getElementById('discord-detail').textContent = dc.running
      ? dc.tag || '已上線'
      : dc.error || '未啟用';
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

    if (!profile) {
      nameEl.textContent = G.state.isNewDraft ? '新增伺服器設定檔' : '尚未選擇伺服器';
      pillEl.className = 'state-pill offline';
      stateTextEl.textContent = '—';
      managedTag.classList.add('hidden');
      subtitleEl.textContent = '請在右側建立或於左側選擇一個伺服器設定檔';
      [btnStart, btnSave, btnBackup, btnRestart, btnStop].forEach((b) => (b.disabled = true));
      return;
    }

    const st = snap?.state || 'offline';
    nameEl.textContent = profile.name;
    pillEl.className = `state-pill ${st}`;
    pillEl.querySelector('.dot').className = `dot ${st}`;

    let stateDisplay = G.STATE_LABEL[st];
    if (st === 'closing' && snap?.closing) {
      const secs = Math.max(0, Math.ceil((new Date(snap.closing.until).getTime() - Date.now()) / 1000));
      stateDisplay = `關閉倒數 ${secs}s`;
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

    btnStart.disabled = st !== 'offline';
    btnSave.disabled = st === 'offline';
    btnBackup.disabled = !profile.backup?.enabled;
    btnRestart.disabled = st === 'offline' || st === 'closing';
    btnStop.disabled = st === 'offline' || st === 'closing';

    document.getElementById('metric-state').textContent = stateDisplay;
    document.getElementById('metric-state-sub').textContent =
      st === 'closing' && snap?.closing?.message
        ? snap.closing.message
        : snap?.managedByApp
          ? `PID ${snap.pid || '—'} · App 託管中`
          : st === 'online'
            ? '外部啟動偵測中'
            : '準備就緒';

    const countText =
      snap?.maxPlayers != null
        ? `${snap.playerCount} / ${snap.maxPlayers}`
        : `${snap?.playerCount ?? 0}`;
    document.getElementById('metric-players').textContent = countText;
    document.getElementById('metric-players-list').textContent =
      snap?.players?.length > 0
        ? snap.players.map((p) => (p.level != null ? `${p.name}(Lv.${p.level})` : p.name)).join('、')
        : '目前無人上線';

    const mem = snap?.metrics?.memoryMB != null ? `${snap.metrics.memoryMB} MB` : '—';
    const cpu = snap?.metrics?.cpuPercent != null ? `${snap.metrics.cpuPercent}% CPU` : '';
    document.getElementById('metric-resources').textContent = cpu ? `${mem} · ${cpu}` : mem;
    document.getElementById('metric-uptime').textContent =
      snap?.metrics?.uptimeSec != null
        ? `運行時間：${G.formatDuration(snap.metrics.uptimeSec)}`
        : '尚未取得進程資訊';

    const versionText = snap?.version
      ? snap.version
      : profile.adapter === 'minecraft'
        ? '尚未取得核心版本'
        : '尚未取得版本';
    document.getElementById('metric-version').textContent = versionText;

    let latencyText = '離線（無延遲）';
    if (st === 'online' || st === 'closing') {
      if (snap?.latencyMs != null) {
        latencyText = `延遲 ${snap.latencyMs} ms`;
      } else if (snap?.probeError) {
        latencyText = `無法量測（${snap.probeError}）`;
      } else {
        latencyText = '延遲量測中...';
      }
    } else if (st === 'starting') {
      latencyText = '啟動中（等待量測）';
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
      try {
        G.showToast('開始建立世界備份，請稍候...');
        const rec = await window.gsm.createBackup(id);
        G.showToast(`備份完成：${rec.fileName}`, 'success');
        await G.refreshBackups();
      } catch (err) {
        G.showToast(err.message, 'error');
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
  }

  Object.assign(G, {
    renderSidebar,
    renderHeaderAndMetrics,
    renderConsole,
    appendConsoleLine,
    openShutdownModal,
    wireDashboardEvents,
  });
})();
