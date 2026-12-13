const STATE_LABEL = {
  online: '運行中',
  starting: '啟動載入中',
  closing: '關閉倒數中',
  offline: '離線',
};

const TRIGGER_LABEL = {
  manual: '手動備份',
  scheduled: '排程備份',
  'pre-shutdown': '關服前自動',
};

const state = {
  profiles: [],
  snapshots: new Map(),
  logs: new Map(),
  services: { statusWeb: { running: false, port: 3000 }, discordBot: { running: false } },
  activeProfileId: null,
  isNewDraft: false,
  cmdHistory: [],
  cmdHistoryIndex: -1,
  modalAction: 'stop',
};

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4000);
}

function getActiveProfile() {
  return state.profiles.find((p) => p.id === state.activeProfileId) || null;
}

function getActiveSnapshot() {
  if (!state.activeProfileId) return null;
  return state.snapshots.get(state.activeProfileId) || null;
}

function formatDuration(sec) {
  if (sec == null) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function renderSidebar() {
  const list = document.getElementById('profile-list');
  list.innerHTML = '';

  if (state.profiles.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.style.padding = '12px 4px';
    empty.textContent = '尚未設定任何伺服器，請點上方「＋ 新增」。';
    list.appendChild(empty);
  } else {
    for (const p of state.profiles) {
      const snap = state.snapshots.get(p.id);
      const st = snap?.state || 'offline';
      const btn = document.createElement('button');
      btn.className = `profile-item ${p.id === state.activeProfileId && !state.isNewDraft ? 'active' : ''}`;
      btn.onclick = () => selectProfile(p.id);

      const playerInfo =
        st === 'online' || st === 'closing'
          ? `${snap?.playerCount ?? 0} 人線上`
          : STATE_LABEL[st];

      btn.innerHTML = `
        <span class="dot ${st}"></span>
        <div class="profile-item-meta">
          <div class="profile-item-name"></div>
          <div class="profile-item-sub"></div>
        </div>
      `;
      btn.querySelector('.profile-item-name').textContent = p.name;
      btn.querySelector('.profile-item-sub').textContent = `${p.adapter.toUpperCase()} · ${playerInfo}`;
      list.appendChild(btn);
    }
  }

  // Service status pills
  const web = state.services.statusWeb || {};
  const webDot = document.getElementById('web-dot');
  const webDetail = document.getElementById('web-detail');
  webDot.className = `dot ${web.running ? 'online' : 'offline'}`;
  webDetail.textContent = web.running
    ? `http://localhost:${web.port}`
    : web.error || '未啟動';

  const dc = state.services.discordBot || {};
  const dcDot = document.getElementById('discord-dot');
  const dcDetail = document.getElementById('discord-detail');
  dcDot.className = `dot ${dc.running ? 'online' : 'offline'}`;
  dcDetail.textContent = dc.running ? dc.tag || '已上線' : dc.error || '未啟用';
}

function renderHeaderAndMetrics() {
  const profile = getActiveProfile();
  const snap = getActiveSnapshot();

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
    nameEl.textContent = state.isNewDraft ? '新增伺服器設定檔' : '尚未選擇伺服器';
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

  let stateDisplay = STATE_LABEL[st];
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

  subtitleEl.textContent = `${profile.adapter.toUpperCase()} · ${profile.network.host}:${profile.network.port} (${profile.network.protocol.toUpperCase()}) · ${profile.launch.workingDir || '未設定路徑'}`;

  btnStart.disabled = st !== 'offline';
  btnSave.disabled = st === 'offline';
  btnBackup.disabled = !profile.backup?.enabled;
  btnRestart.disabled = st === 'offline' || st === 'closing';
  btnStop.disabled = st === 'offline' || st === 'closing';

  // Metrics cards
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
  const playersNames =
    snap?.players?.length > 0
      ? snap.players.map((p) => (p.level != null ? `${p.name}(Lv.${p.level})` : p.name)).join('、')
      : '目前無人上線';
  document.getElementById('metric-players-list').textContent = playersNames;

  const mem = snap?.metrics?.memoryMB != null ? `${snap.metrics.memoryMB} MB` : '—';
  const cpu = snap?.metrics?.cpuPercent != null ? `${snap.metrics.cpuPercent}% CPU` : '';
  document.getElementById('metric-resources').textContent = cpu ? `${mem} · ${cpu}` : mem;
  document.getElementById('metric-uptime').textContent =
    snap?.metrics?.uptimeSec != null ? `運行時間：${formatDuration(snap.metrics.uptimeSec)}` : '尚未取得進程資訊';

  document.getElementById('metric-version').textContent = snap?.version || profile.adapter.toUpperCase();
  document.getElementById('metric-latency').textContent =
    snap?.latencyMs != null
      ? `延遲 ${snap.latencyMs} ms · Port ${profile.network.port}`
      : `Port ${profile.network.port}`;
}

function renderConsole() {
  const container = document.getElementById('console-output');
  const filter = document.getElementById('console-filter').value.trim().toLowerCase();
  const autoScroll = document.getElementById('console-autoscroll').checked;
  const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 40;

  const entries = state.logs.get(state.activeProfileId) || [];
  container.innerHTML = '';

  for (const evt of entries) {
    if (filter && !evt.line.toLowerCase().includes(filter)) continue;
    container.appendChild(createLogRow(evt));
  }

  if (autoScroll && wasAtBottom) {
    container.scrollTop = container.scrollHeight;
  }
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

function appendConsoleLine(evt) {
  let arr = state.logs.get(evt.profileId);
  if (!arr) {
    arr = [];
    state.logs.set(evt.profileId, arr);
  }
  arr.push(evt);
  if (arr.length > 600) {
    arr.splice(0, arr.length - 600);
  }

  if (evt.profileId !== state.activeProfileId) return;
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

async function refreshBackups() {
  const profile = getActiveProfile();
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
        <td>${TRIGGER_LABEL[r.trigger] || r.trigger}</td>
        <td>${mb} MB</td>
        <td>${timeStr}</td>
        <td><button class="btn-ghost-sm">刪除</button></td>
      `;
      tr.children[0].textContent = r.fileName;
      tr.querySelector('button').onclick = async () => {
        try {
          await window.gsm.deleteBackup(profile.id, r.fileName);
          showToast(`已刪除備份 ${r.fileName}`, 'success');
          await refreshBackups();
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
      tbody.appendChild(tr);
    }
  } catch (err) {
    showToast(`讀取備份清單失敗：${err.message}`, 'error');
  }
}

function populateProfileForm(profile) {
  const isNew = !profile;
  const p = profile || {
    id: `server-${Date.now().toString().slice(-4)}`,
    name: '新遊戲伺服器',
    adapter: 'minecraft',
    enabled: true,
    publicVisible: true,
    launch: {
      workingDir: '',
      executable: '',
      args: ['-Xms4G', '-Xmx8G', '-jar', 'server.jar', 'nogui'],
      startupTimeoutSec: 180,
      shutdownTimeoutSec: 120,
    },
    network: { host: '127.0.0.1', port: 25565, protocol: 'tcp' },
    adapterOptions: {
      defaultShutdownCountdownSec: 30,
      defaultShutdownMessage: '伺服器即將關閉，請注意保存進度',
    },
    backup: {
      enabled: true,
      sourceDirs: ['world'],
      outputDir: '',
      maxKeep: 10,
      backupBeforeShutdown: false,
    },
    discord: {
      statusChannelId: '',
      announceChannelId: '',
      channelNames: {
        online: '🟢開-server',
        starting: '🟠啟動中-server',
        closing: '🟡關閉中-server',
        offline: '🔴關-server',
      },
      notifyOnStart: true,
      notifyOnShutdown: true,
      notifyOnCrash: true,
    },
  };

  const idInput = document.getElementById('pf-id');
  idInput.value = p.id;
  idInput.readOnly = !isNew;
  document.getElementById('pf-name').value = p.name;
  document.getElementById('pf-adapter').value = p.adapter;
  document.getElementById('pf-enabled').checked = p.enabled !== false;
  document.getElementById('pf-public').checked = p.publicVisible !== false;

  document.getElementById('pf-workdir').value = p.launch?.workingDir || '';
  document.getElementById('pf-exe').value = p.launch?.executable || '';
  document.getElementById('pf-args').value = (p.launch?.args || []).join(' ');

  document.getElementById('pf-host').value = p.network?.host || '127.0.0.1';
  document.getElementById('pf-port').value = p.network?.port || 25565;
  document.getElementById('pf-protocol').value = p.network?.protocol || 'tcp';

  document.getElementById('pf-countdown').value = p.adapterOptions?.defaultShutdownCountdownSec ?? 30;
  document.getElementById('pf-shutdown-msg').value =
    p.adapterOptions?.defaultShutdownMessage || '伺服器即將關閉，請注意保存進度';

  document.getElementById('pf-backup-sources').value = (p.backup?.sourceDirs || []).join(', ');
  document.getElementById('pf-backup-dir').value = p.backup?.outputDir || '';
  document.getElementById('pf-backup-keep').value = p.backup?.maxKeep ?? 10;
  document.getElementById('pf-backup-enabled').checked = p.backup?.enabled === true;
  document.getElementById('pf-backup-prestop').checked = p.backup?.backupBeforeShutdown === true;

  document.getElementById('pf-dc-status-ch').value = p.discord?.statusChannelId || '';
  document.getElementById('pf-dc-announce-ch').value = p.discord?.announceChannelId || '';
  document.getElementById('pf-dc-name-online').value = p.discord?.channelNames?.online || `🟢開-${p.id}`;
  document.getElementById('pf-dc-name-starting').value = p.discord?.channelNames?.starting || `🟠啟動中-${p.id}`;
  document.getElementById('pf-dc-name-closing').value = p.discord?.channelNames?.closing || `🟡關閉中-${p.id}`;
  document.getElementById('pf-dc-name-offline').value = p.discord?.channelNames?.offline || `🔴關-${p.id}`;

  document.getElementById('btn-delete-profile').disabled = isNew;
  setProfileDirty(false);
}

function setProfileDirty(dirty) {
  const hint = document.getElementById('pf-dirty-hint');
  if (!hint) return;
  if (dirty) {
    hint.textContent = '尚有未儲存的變更';
    hint.classList.add('dirty-active');
  } else {
    hint.textContent = '設定已同步至磁碟';
    hint.classList.remove('dirty-active');
  }
}

function populateScheduleForm(profile) {
  const p = profile;
  const sched = p?.schedules || {};
  document.getElementById('sc-autosave-min').value = sched.autoSaveIntervalMin ?? 0;
  document.getElementById('sc-backup-cron').value = p?.backup?.cronSchedule || '';
  document.getElementById('sc-backup-online-only').checked = sched.backupOnlyWhenOnline !== false;
  document.getElementById('sc-restart-cron').value = sched.restartCron || '';
  document.getElementById('sc-restart-sec').value = sched.restartCountdownSec ?? 60;
  document.getElementById('sc-restart-msg').value =
    sched.restartMessage || '排程自動重啟，請盡快下線保存進度';

  renderBroadcastRows(sched.broadcasts || []);
}

function renderBroadcastRows(items) {
  const container = document.getElementById('sc-broadcast-list');
  container.innerHTML = '';
  for (const item of items) {
    addBroadcastRow(item.cron, item.message);
  }
}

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

async function refreshPlayersTab() {
  const profile = getActiveProfile();
  const onlineContainer = document.getElementById('players-online-list');
  const mcListsContainer = document.getElementById('mc-player-lists');
  const hint = document.getElementById('players-status-hint');

  if (!profile) {
    onlineContainer.innerHTML = '<div class="muted">請先選擇伺服器</div>';
    mcListsContainer.classList.add('hidden');
    return;
  }

  const snap = getActiveSnapshot();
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
        info.querySelector('strong').textContent = pl.level != null ? `${pl.name} (Lv.${pl.level})` : pl.name;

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
    showToast(`讀取玩家名單失敗：${err.message}`, 'error');
  }
}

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
    btn.onclick = () => void executePlayerAction(removeAction, item.name);
    row.append(nameSpan, btn);
    container.appendChild(row);
  }
}

async function executePlayerAction(action, playerName) {
  if (!state.activeProfileId) return;
  try {
    await window.gsm.runPlayerAction(state.activeProfileId, action, playerName);
    showToast(`已對 ${playerName} 執行操作 (${action})`, 'success');
    await refreshPlayersTab();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function selectProfile(profileId) {
  state.activeProfileId = profileId;
  state.isNewDraft = false;

  const history = await window.gsm.getConsoleHistory(profileId);
  state.logs.set(profileId, history || []);

  const active = getActiveProfile();
  renderSidebar();
  renderHeaderAndMetrics();
  renderConsole();
  populateProfileForm(active);
  populateScheduleForm(active);
  await Promise.all([refreshBackups(), refreshPlayersTab()]);
}

function switchTab(tabName) {
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  if (tabName === 'backups') {
    void refreshBackups();
  } else if (tabName === 'players') {
    void refreshPlayersTab();
  }
}

async function loadGlobalForm() {
  const [settings, loginEnabled] = await Promise.all([
    window.gsm.getGlobalSettings(),
    window.gsm.getLoginItemSetting(),
  ]);
  document.getElementById('gl-autostart').checked = !!loginEnabled;
  document.getElementById('gl-web-enabled').checked = !!settings.enableStatusWeb;
  document.getElementById('gl-web-port').value = settings.statusWebPort || 3000;
  document.getElementById('gl-dc-enabled').checked = !!settings.enableDiscordBot;
  document.getElementById('gl-dc-token').value = settings.discordToken || '';
  document.getElementById('gl-dc-admins').value = settings.discordAdminUserIds || '';
  document.getElementById('gl-dc-roles').value = settings.discordAdminRoleIds || '';
  document.getElementById('gl-secret-rcon').value = settings.secretCobblemonRcon || '';
  document.getElementById('gl-secret-pal').value = settings.secretPalworldRest || '';
}

function openShutdownModal(mode) {
  const profile = getActiveProfile();
  if (!profile) return;
  state.modalAction = mode;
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

function wireEvents() {
  // Tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('btn-open-integrations').addEventListener('click', () => {
    switchTab('integrations');
  });

  document.getElementById('pill-web').addEventListener('click', () => {
    const web = state.services.statusWeb;
    if (web?.running) {
      void window.gsm.openExternalUrl(`http://127.0.0.1:${web.port}`);
    } else {
      switchTab('integrations');
    }
  });

  document.getElementById('btn-new-profile').addEventListener('click', () => {
    state.isNewDraft = true;
    renderSidebar();
    renderHeaderAndMetrics();
    populateProfileForm(null);
    switchTab('settings');
  });

  // Topbar actions
  document.getElementById('btn-start').addEventListener('click', async () => {
    const id = state.activeProfileId;
    if (!id) return;
    try {
      await window.gsm.startServer(id);
      showToast('已送出啟動指令，正在載入伺服器...', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-save').addEventListener('click', async () => {
    const id = state.activeProfileId;
    if (!id) return;
    try {
      await window.gsm.saveWorld(id);
      showToast('已送出世界存檔指令', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-backup').addEventListener('click', async () => {
    const id = state.activeProfileId;
    if (!id) return;
    try {
      showToast('開始建立世界備份，請稍候...');
      const rec = await window.gsm.createBackup(id);
      showToast(`備份完成：${rec.fileName}`, 'success');
      await refreshBackups();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-stop').addEventListener('click', () => openShutdownModal('stop'));
  document.getElementById('btn-restart').addEventListener('click', () => openShutdownModal('restart'));

  document.getElementById('sd-cancel').addEventListener('click', () => {
    document.getElementById('modal-shutdown').classList.add('hidden');
  });
  document.getElementById('sd-confirm').addEventListener('click', async () => {
    const id = state.activeProfileId;
    if (!id) return;
    const countdownSec = Math.max(0, Number(document.getElementById('sd-seconds').value || 30));
    const message = document.getElementById('sd-message').value.trim();
    document.getElementById('modal-shutdown').classList.add('hidden');

    try {
      if (state.modalAction === 'restart') {
        showToast(`已啟動重啟倒數（${countdownSec} 秒）`);
        await window.gsm.restartServer(id, { countdownSec, message });
      } else {
        showToast(`已啟動安全關服倒數（${countdownSec} 秒）`);
        await window.gsm.stopServer(id, { countdownSec, message });
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Console
  document.getElementById('console-filter').addEventListener('input', renderConsole);
  document.getElementById('btn-console-clear').addEventListener('click', () => {
    if (state.activeProfileId) {
      state.logs.set(state.activeProfileId, []);
      renderConsole();
    }
  });

  document.querySelectorAll('.chip[data-cmd]').forEach((chip) => {
    chip.addEventListener('click', async () => {
      const cmd = chip.dataset.cmd;
      const input = document.getElementById('console-input');
      if (cmd.endsWith(' ')) {
        input.value = cmd;
        input.focus();
      } else if (state.activeProfileId) {
        try {
          await window.gsm.sendCommand(state.activeProfileId, cmd);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    });
  });

  const consoleInput = document.getElementById('console-input');
  consoleInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && state.cmdHistory.length > 0) {
      e.preventDefault();
      state.cmdHistoryIndex = Math.min(state.cmdHistory.length - 1, state.cmdHistoryIndex + 1);
      consoleInput.value = state.cmdHistory[state.cmdHistory.length - 1 - state.cmdHistoryIndex] || '';
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.cmdHistoryIndex = Math.max(-1, state.cmdHistoryIndex - 1);
      consoleInput.value =
        state.cmdHistoryIndex === -1
          ? ''
          : state.cmdHistory[state.cmdHistory.length - 1 - state.cmdHistoryIndex] || '';
    }
  });

  document.getElementById('console-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = state.activeProfileId;
    const cmd = consoleInput.value.trim();
    if (!id || !cmd) return;
    state.cmdHistory.push(cmd);
    state.cmdHistoryIndex = -1;
    consoleInput.value = '';
    try {
      await window.gsm.sendCommand(id, cmd);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Backups tab buttons
  document.getElementById('btn-backup-now').addEventListener('click', () => {
    document.getElementById('btn-backup').click();
  });
  document.getElementById('btn-backup-open-dir').addEventListener('click', async () => {
    const p = getActiveProfile();
    if (!p?.backup?.outputDir) {
      showToast('尚未設定備份輸出資料夾', 'error');
      return;
    }
    await window.gsm.openFolder(p.backup.outputDir);
  });

  async function saveProfileFromForm() {
    const id = document.getElementById('pf-id').value.trim();
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      showToast('設定檔 ID 只能包含英數字、底線 (_) 與連字號 (-)', 'error');
      return null;
    }
    const name = document.getElementById('pf-name').value.trim();
    if (!name) {
      showToast('請輸入伺服器顯示名稱', 'error');
      return null;
    }
    const workingDir = document.getElementById('pf-workdir').value.trim();
    const executable = document.getElementById('pf-exe').value.trim();
    if (!workingDir || !executable) {
      showToast('請填寫伺服器工作目錄與執行檔路徑', 'error');
      return null;
    }

    const existing = state.profiles.find((p) => p.id === id);
    const argsText = document.getElementById('pf-args').value.trim();
    const args = argsText
      ? argsText
          .split(/\r?\n|\s+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const payload = {
      id,
      name,
      adapter: document.getElementById('pf-adapter').value,
      enabled: document.getElementById('pf-enabled').checked,
      publicVisible: document.getElementById('pf-public').checked,
      launch: {
        workingDir,
        executable,
        args,
        startupTimeoutSec: existing?.launch?.startupTimeoutSec ?? 300,
        shutdownTimeoutSec: existing?.launch?.shutdownTimeoutSec ?? 180,
      },
      network: {
        host: document.getElementById('pf-host').value.trim() || '127.0.0.1',
        port: Number(document.getElementById('pf-port').value || 25565),
        protocol: document.getElementById('pf-protocol').value,
      },
      adapterOptions: {
        ...(existing?.adapterOptions || {}),
        defaultShutdownCountdownSec: Number(document.getElementById('pf-countdown').value || 30),
        defaultShutdownMessage: document.getElementById('pf-shutdown-msg').value.trim(),
      },
      backup: {
        enabled: document.getElementById('pf-backup-enabled').checked,
        sourceDirs: document
          .getElementById('pf-backup-sources')
          .value.split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        outputDir: document.getElementById('pf-backup-dir').value.trim(),
        maxKeep: Math.max(1, Number(document.getElementById('pf-backup-keep').value || 10)),
        backupBeforeShutdown: document.getElementById('pf-backup-prestop').checked,
        cronSchedule: existing?.backup?.cronSchedule || '',
      },
      discord: {
        statusChannelId: document.getElementById('pf-dc-status-ch').value.trim(),
        announceChannelId: document.getElementById('pf-dc-announce-ch').value.trim(),
        channelNames: {
          online: document.getElementById('pf-dc-name-online').value.trim() || `🟢開-${id}`,
          starting: document.getElementById('pf-dc-name-starting').value.trim() || `🟠啟動中-${id}`,
          closing: document.getElementById('pf-dc-name-closing').value.trim() || `🟡關閉中-${id}`,
          offline: document.getElementById('pf-dc-name-offline').value.trim() || `🔴關-${id}`,
        },
        notifyOnStart: existing?.discord?.notifyOnStart ?? true,
        notifyOnShutdown: existing?.discord?.notifyOnShutdown ?? true,
        notifyOnCrash: existing?.discord?.notifyOnCrash ?? true,
      },
      schedules: existing?.schedules,
    };

    try {
      const saved = await window.gsm.upsertProfile(payload);
      const idx = state.profiles.findIndex((p) => p.id === saved.id);
      if (idx >= 0) state.profiles[idx] = saved;
      else state.profiles.push(saved);

      showToast(`設定檔「${saved.name}」已儲存`, 'success');
      await selectProfile(saved.id);
      return saved;
    } catch (err) {
      showToast(`儲存失敗：${err.message}`, 'error');
      return null;
    }
  }

  // Profile form save, dirty state & Discord sync test
  const profileForm = document.getElementById('profile-form');
  profileForm.addEventListener('input', () => setProfileDirty(true));
  profileForm.addEventListener('change', () => setProfileDirty(true));
  profileForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    await saveProfileFromForm();
  });

  document.getElementById('btn-test-dc-sync').addEventListener('click', async () => {
    const saved = await saveProfileFromForm();
    if (!saved) return;
    const res = await window.gsm.testDiscordChannelSync(saved.id);
    if (res?.ok) {
      showToast(`Discord 頻道名稱已同步為：${res.channelName}`, 'success');
    } else {
      showToast(`Discord 同步失敗：${res?.error || '未知錯誤'}`, 'error');
    }
  });

  // Players tab actions
  document.getElementById('btn-players-refresh').addEventListener('click', () => {
    void refreshPlayersTab();
  });
  document.querySelectorAll('.inline-action-form').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = form.querySelector('input');
      const name = input.value.trim();
      if (!name) return;
      await executePlayerAction(form.dataset.action, name);
      input.value = '';
    });
  });

  // Schedules tab actions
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
    const p = getActiveProfile();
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
        autoSaveIntervalMin: Math.max(0, Number(document.getElementById('sc-autosave-min').value || 0)),
        restartCron: document.getElementById('sc-restart-cron').value.trim(),
        restartCountdownSec: Math.max(5, Number(document.getElementById('sc-restart-sec').value || 60)),
        restartMessage: document.getElementById('sc-restart-msg').value.trim(),
        backupOnlyWhenOnline: document.getElementById('sc-backup-online-only').checked,
        broadcasts,
      },
    };

    try {
      const saved = await window.gsm.upsertProfile(updated);
      const idx = state.profiles.findIndex((x) => x.id === saved.id);
      if (idx >= 0) state.profiles[idx] = saved;
      populateScheduleForm(saved);
      showToast('排程設定已儲存並立即生效', 'success');
    } catch (err) {
      showToast(`儲存排程失敗：${err.message}`, 'error');
    }
  });

  document.getElementById('btn-delete-profile').addEventListener('click', async () => {
    const p = getActiveProfile();
    if (!p) return;
    if (!confirm(`確定要刪除伺服器設定檔「${p.name}」嗎？（不會刪除伺服器本體檔案）`)) return;
    try {
      await window.gsm.deleteProfile(p.id);
      state.profiles = state.profiles.filter((x) => x.id !== p.id);
      state.snapshots.delete(p.id);
      state.activeProfileId = state.profiles[0]?.id || null;
      showToast(`已刪除設定檔「${p.name}」`, 'success');
      renderSidebar();
      renderHeaderAndMetrics();
      if (state.activeProfileId) await selectProfile(state.activeProfileId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Global integrations form
  document.getElementById('global-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const autoStart = document.getElementById('gl-autostart').checked;
      await window.gsm.setLoginItemSetting(autoStart);

      const svc = await window.gsm.updateGlobalSettings({
        enableStatusWeb: document.getElementById('gl-web-enabled').checked,
        statusWebHost: '0.0.0.0',
        statusWebPort: Number(document.getElementById('gl-web-port').value || 3000),
        enableDiscordBot: document.getElementById('gl-dc-enabled').checked,
        discordToken: document.getElementById('gl-dc-token').value.trim(),
        discordAdminUserIds: document.getElementById('gl-dc-admins').value.trim(),
        discordAdminRoleIds: document.getElementById('gl-dc-roles').value.trim(),
        secretCobblemonRcon: document.getElementById('gl-secret-rcon').value,
        secretPalworldRest: document.getElementById('gl-secret-pal').value,
      });
      state.services = svc;
      renderSidebar();
      showToast('全域整合設定已儲存並即時套用', 'success');
    } catch (err) {
      showToast(`套用失敗：${err.message}`, 'error');
    }
  });
}

async function init() {
  wireEvents();

  window.gsm.onSnapshotUpdated((snap) => {
    state.snapshots.set(snap.profileId, snap);
    renderSidebar();
    if (snap.profileId === state.activeProfileId) {
      renderHeaderAndMetrics();
    }
  });

  window.gsm.onConsoleLog((evt) => {
    appendConsoleLine(evt);
  });

  window.gsm.onBackupCompleted((rec) => {
    if (rec.profileId === state.activeProfileId) {
      void refreshBackups();
    }
  });

  window.gsm.onServerCrashed((evt) => {
    showToast(`警告：伺服器 ${evt.profileId} 異常終止！`, 'error');
  });

  window.gsm.onServiceStatus((svc) => {
    state.services = svc;
    renderSidebar();
  });

  const initial = await window.gsm.getInitialState();
  state.profiles = initial.profiles || [];
  state.services = initial.services || state.services;
  for (const snap of initial.snapshots || []) {
    state.snapshots.set(snap.profileId, snap);
  }

  await loadGlobalForm();

  if (state.profiles.length > 0) {
    await selectProfile(state.profiles[0].id);
  } else {
    renderSidebar();
    renderHeaderAndMetrics();
    populateProfileForm(null);
  }

  // 若目前處於倒數關服狀態，每秒更新剩餘秒數
  setInterval(() => {
    const snap = getActiveSnapshot();
    if (snap?.state === 'closing') {
      renderHeaderAndMetrics();
    }
  }, 1000);
}

void init();
