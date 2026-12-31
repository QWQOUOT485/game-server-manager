(() => {
  'use strict';

  // ---- Pure-JS SHA-256 & HMAC-SHA256 (works on both HTTP LAN and HTTPS WAN!) ----
  const K = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
  ]);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const utf8 = (s) => new TextEncoder().encode(s);

  function sha256Bytes(bytes) {
    const len = bytes.length;
    const bitLen = len * 8;
    const paddedLen = Math.ceil((len + 9) / 64) * 64;
    const buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let i = 0; i < paddedLen; i += 64) {
      for (let j = 0; j < 16; j += 1) w[j] = dv.getUint32(i + j * 4, false);
      for (let j = 16; j < 64; j += 1) {
        const s0 = rotr(w[j - 15], 7) ^ rotr(w[j - 15], 18) ^ (w[j - 15] >>> 3);
        const s1 = rotr(w[j - 2], 17) ^ rotr(w[j - 2], 19) ^ (w[j - 2] >>> 10);
        w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let j = 0; j < 64; j += 1) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[j] + w[j]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    const out = new Uint8Array(32);
    const outDv = new DataView(out.buffer);
    [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, idx) => outDv.setUint32(idx * 4, v, false));
    return out;
  }

  function hmacSha256Hex(keyStr, msgStr) {
    let key = utf8(keyStr);
    if (key.length > 64) key = sha256Bytes(key);
    const block = new Uint8Array(64);
    block.set(key);
    const oPad = new Uint8Array(64);
    const iPad = new Uint8Array(64);
    for (let i = 0; i < 64; i += 1) {
      oPad[i] = block[i] ^ 0x5c;
      iPad[i] = block[i] ^ 0x36;
    }
    const msg = utf8(msgStr);
    const inner = new Uint8Array(64 + msg.length);
    inner.set(iPad);
    inner.set(msg, 64);
    const innerHash = sha256Bytes(inner);
    const outer = new Uint8Array(96);
    outer.set(oPad);
    outer.set(innerHash, 64);
    return Array.from(sha256Bytes(outer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function randomNonce() {
    const arr = new Uint8Array(12);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < arr.length; i += 1) arr[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function normalizePairingKey(raw) {
    const trimmed = String(raw || '').trim().toUpperCase();
    const compact = trimmed.replace(/[\s\-\u2010-\u2015\uFF0D]+/g, '');
    if (/^[A-Z0-9]{16}$/.test(compact)) {
      return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
    }
    return trimmed;
  }

  function buildAuthHeaders(pairingKey, method, pathWithQuery) {
    const ts = String(Date.now());
    const nonce = randomNonce();
    const canonical = `${method.toUpperCase()}\n${pathWithQuery}\n${ts}\n${nonce}`;
    const sig = hmacSha256Hex(normalizePairingKey(pairingKey), canonical);
    return {
      'X-GSM-Auth-Ts': ts,
      'X-GSM-Auth-Nonce': nonce,
      'X-GSM-Auth-Sig': sig,
    };
  }

  // ---- i18n ----
  const I18N = {
    'zh-TW': {
      loginSub: '輸入配對金鑰即可透過瀏覽器遠端控制主機與所有節點伺服器。',
      keyLabel: '配對金鑰 (Pairing Key)',
      keyPlaceholder: '直接輸入 16 碼即可（不需打 -）',
      remember: '記住此裝置上的配對金鑰',
      connect: '連線至主控台',
      online: '已連線',
      offline: '未連線',
      connecting: '連線中...',
      emptyServers: '目前沒有可用的伺服器設定檔',
      start: '啟動',
      save: '存檔',
      restart: '重啟',
      stop: '關服',
      console: '控制台',
      players: '玩家',
      cancel: '取消',
      confirm: '確認',
      send: '送出',
      filterHint: '過濾日誌...',
      cmdHint: '輸入伺服器指令...',
      confirmStopTitle: '確認安全關服',
      confirmStopMsg: '確定要倒數 10 秒並安全關閉「{name}」嗎？',
      confirmRestartTitle: '確認重啟伺服器',
      confirmRestartMsg: '確定要安全存檔並重啟「{name}」嗎？',
      confirmCmdTitle: '確認執行快捷指令',
      confirmCmdMsg: '即將執行：{cmd}',
      toastSent: '指令已送出',
      toastStarted: '已送出啟動指令',
      toastSaved: '已送出存檔指令',
      toastRestarted: '已啟動重啟流程',
      toastStopped: '已啟動關服流程',
      crash: '伺服器崩潰：{name}',
      authFail: '配對金鑰錯誤或被鎖定',
      local: '本機',
      list: '名單',
      noLogs: '尚無日誌輸出',
    },
    en: {
      loginSub: 'Enter your Pairing Key to control this host and all paired nodes from your browser.',
      keyLabel: 'Pairing Key',
      keyPlaceholder: 'Enter 16-char key (dashes optional)',
      remember: 'Remember pairing key on this device',
      connect: 'Connect',
      online: 'Connected',
      offline: 'Offline',
      connecting: 'Connecting...',
      emptyServers: 'No servers available yet',
      start: 'Start',
      save: 'Save',
      restart: 'Restart',
      stop: 'Stop',
      console: 'Console',
      players: 'Players',
      cancel: 'Cancel',
      confirm: 'Confirm',
      send: 'Send',
      filterHint: 'Filter logs...',
      cmdHint: 'Enter server command...',
      confirmStopTitle: 'Safe Stop',
      confirmStopMsg: 'Stop "{name}" safely with a 10s countdown?',
      confirmRestartTitle: 'Restart Server',
      confirmRestartMsg: 'Save and restart "{name}"?',
      confirmCmdTitle: 'Confirm Command',
      confirmCmdMsg: 'Execute: {cmd}',
      toastSent: 'Command sent',
      toastStarted: 'Start requested',
      toastSaved: 'Save requested',
      toastRestarted: 'Restart initiated',
      toastStopped: 'Stop initiated',
      crash: 'Crash: {name}',
      authFail: 'Invalid pairing key or locked out',
      local: 'Local',
      list: 'List',
      noLogs: 'No console output yet',
    },
  };

  let locale = localStorage.getItem('gsm_mobile_locale') || ((navigator.language || '').startsWith('zh') ? 'zh-TW' : 'en');
  if (!I18N[locale]) locale = 'zh-TW';
  const t = (k, vars = {}) => {
    let s = (I18N[locale] && I18N[locale][k]) || I18N.en[k] || k;
    for (const [vk, vv] of Object.entries(vars)) s = s.replace(`{${vk}}`, String(vv));
    return s;
  };

  const state = {
    pairingKey: localStorage.getItem('gsm_mobile_key') || '',
    hostInfo: null,
    profiles: [],
    snapshots: new Map(),
    consoleLogs: new Map(),
    activeProfileId: null,
    autoScroll: true,
    filterText: '',
    sseAbort: null,
    reconnectTimer: null,
    connected: false,
  };

  const $ = (id) => document.getElementById(id);
  let toastTimer = null;

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
  }

  function switchView(name) {
    ['login', 'servers', 'console'].forEach((v) => {
      $(`view-${v}`).classList.toggle('active', v === name);
    });
  }

  function applyTexts() {
    $('txt-login-sub').textContent = t('loginSub');
    $('txt-key-label').textContent = t('keyLabel');
    $('input-pairing-key').placeholder = t('keyPlaceholder');
    $('txt-remember').textContent = t('remember');
    $('btn-login').textContent = t('connect');
    $('empty-servers').textContent = t('emptyServers');
    $('btn-send-cmd').textContent = t('send');
    $('console-filter').placeholder = t('filterHint');
    $('input-cmd').placeholder = t('cmdHint');
    $('modal-cancel').textContent = t('cancel');
    $('modal-ok').textContent = t('confirm');
  }

  let modalConfirmCb = null;
  function showConfirm(title, message, onConfirm) {
    $('modal-title').textContent = title;
    $('modal-message').textContent = message;
    modalConfirmCb = onConfirm;
    $('modal-confirm').classList.remove('hidden');
  }
  function hideConfirm() {
    modalConfirmCb = null;
    $('modal-confirm').classList.add('hidden');
  }

  async function apiRequest(method, pathWithQuery, body) {
    const headers = { ...buildAuthHeaders(state.pairingKey, method, pathWithQuery) };
    const opts = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(pathWithQuery, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 429) {
      const err = new Error(data.error || t('authFail'));
      err.status = res.status;
      throw err;
    }
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function setConnStatus(mode, text) {
    const dot = $('conn-dot');
    dot.className = `dot dot-${mode}`;
    $('conn-text').textContent = text;
  }

  function renderHostBar() {
    const hi = state.hostInfo;
    if (!hi) {
      $('host-stats-bar').classList.add('hidden');
      return;
    }
    $('topbar-host').textContent = hi.hostname || 'GSM Control';
    const bar = $('host-stats-bar');
    bar.classList.remove('hidden');
    const diskPart = hi.diskFreeGB != null ? `<span class="stat-chip">Disk ${hi.diskFreeGB} GB</span>` : '';
    bar.innerHTML = `
      <span class="stat-chip">v${hi.appVersion || '?'}</span>
      <span class="stat-chip">RAM ${hi.memoryPercent ?? 0}%</span>
      ${diskPart}
      <span class="stat-chip">${hi.role === 'master' ? 'MASTER HUB' : 'AGENT'}</span>
    `;
  }

  function renderServers() {
    const list = $('server-list');
    list.innerHTML = '';
    if (!state.profiles.length) {
      $('empty-servers').classList.remove('hidden');
      return;
    }
    $('empty-servers').classList.add('hidden');

    for (const p of state.profiles) {
      const snap = state.snapshots.get(p.id) || { state: 'offline', playerCount: 0 };
      const st = snap.state || 'offline';
      const card = document.createElement('div');
      card.className = 'server-card';

      const nodeBadge = p.isRemote
        ? `<span class="card-node">${escapeHtml(p.nodeName || p.nodeHost || 'Remote')}</span>`
        : `<span class="card-node">${escapeHtml(t('local'))}</span>`;
      const maxP = snap.maxPlayers ? `/${snap.maxPlayers}` : '';
      const lat = st === 'online' && snap.latencyMs != null ? `<span>${snap.latencyMs} ms</span>` : '';
      const mem = snap.metrics?.memoryMB != null ? `<span>${snap.metrics.memoryMB} MB</span>` : '';
      const ver = snap.version ? `<span>${escapeHtml(snap.version)}</span>` : `<span>${escapeHtml(p.adapter.toUpperCase())}</span>`;

      card.innerHTML = `
        <div class="card-head">
          <div>
            <div class="card-name">
              <span class="dot dot-${st}"></span>
              <span>${escapeHtml(p.name)}</span>
            </div>
            ${nodeBadge}
          </div>
          <span class="state-pill pill-${st}">${st}</span>
        </div>
        <div class="card-meta">
          ${ver}
          <span>${t('players')}: ${snap.playerCount ?? 0}${maxP}</span>
          ${lat}
          ${mem}
        </div>
        <div class="card-actions"></div>
      `;
      const actions = card.querySelector('.card-actions');
      const mkBtn = (label, cls, disabled, fn) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `btn ${cls}`;
        b.textContent = label;
        b.disabled = disabled;
        b.onclick = fn;
        return b;
      };
      actions.append(
        mkBtn(t('start'), 'btn-success', st !== 'offline', () => serverAction(p.id, 'start', undefined, t('toastStarted'))),
        mkBtn(t('save'), 'btn-secondary', st === 'offline', () => serverAction(p.id, 'save', undefined, t('toastSaved'))),
        mkBtn(t('restart'), 'btn-warning', st === 'offline' || st === 'closing', () => {
          showConfirm(t('confirmRestartTitle'), t('confirmRestartMsg', { name: p.name }), () => {
            serverAction(p.id, 'restart', { countdownSec: 10 }, t('toastRestarted'));
          });
        }),
        mkBtn(t('stop'), 'btn-danger', st === 'offline' || st === 'closing', () => {
          showConfirm(t('confirmStopTitle'), t('confirmStopMsg', { name: p.name }), () => {
            serverAction(p.id, 'stop', { countdownSec: 10 }, t('toastStopped'));
          });
        })
      );

      const row2 = document.createElement('div');
      row2.className = 'card-actions-row2';
      const consoleBtn = document.createElement('button');
      consoleBtn.type = 'button';
      consoleBtn.className = 'btn btn-primary btn-block';
      consoleBtn.textContent = `> ${t('console')}`;
      consoleBtn.onclick = () => openConsole(p.id);
      row2.appendChild(consoleBtn);
      card.appendChild(row2);
      list.appendChild(card);
    }
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  async function serverAction(profileId, action, body, okMsg) {
    try {
      const path = `/api/v1/servers/${encodeURIComponent(profileId)}/${action}`;
      const res = await apiRequest('POST', path, body);
      if (res.snapshot) state.snapshots.set(res.snapshot.profileId, res.snapshot);
      renderServers();
      if (state.activeProfileId === profileId) updateConsoleHeader();
      showToast(okMsg);
    } catch (err) {
      showToast(err.message);
    }
  }

  function updateConsoleHeader() {
    const p = state.profiles.find((x) => x.id === state.activeProfileId);
    const snap = state.snapshots.get(state.activeProfileId);
    $('console-title').textContent = p ? p.name : t('console');
    $('console-state').textContent = (snap?.state || 'offline').toUpperCase();
  }

  function renderConsoleLogs() {
    const container = $('console-log');
    const logs = state.consoleLogs.get(state.activeProfileId) || [];
    const q = state.filterText.trim().toLowerCase();
    const filtered = q ? logs.filter((e) => String(e.line || '').toLowerCase().includes(q)) : logs;
    if (!filtered.length) {
      container.innerHTML = `<div class="muted" style="text-align:center;margin-top:24px;">${escapeHtml(t('noLogs'))}</div>`;
      return;
    }
    const frag = document.createDocumentFragment();
    for (const e of filtered) {
      const div = document.createElement('div');
      const lvl = ['info', 'warn', 'error', 'system'].includes(String(e.level)) ? e.level : 'info';
      div.className = `log-line log-${lvl}`;
      div.textContent = e.line || '';
      frag.appendChild(div);
    }
    container.innerHTML = '';
    container.appendChild(frag);
    if (state.autoScroll) container.scrollTop = container.scrollHeight;
  }

  function getDefaultQuickCommands(adapter) {
    switch (String(adapter || '').toLowerCase()) {
      case 'minecraft':
        return [
          { label: t('list'), command: 'list' },
          { label: t('save'), command: 'save-all flush' },
        ];
      case 'palworld':
        return [
          { label: t('save'), command: 'save' },
        ];
      case 'terraria':
        return [
          { label: t('players'), command: 'playing' },
          { label: t('save'), command: 'save' },
        ];
      case 'valheim':
        return [
          { label: t('save'), command: 'save' },
          { label: 'Info', command: 'info' },
        ];
      case 'satisfactory':
        return [
          { label: t('save'), command: 'server.SaveGame {name}', fillOnly: true },
        ];
      case '7dtd':
        return [
          { label: t('players'), command: 'listplayers' },
          { label: t('save'), command: 'saveworld' },
        ];
      case 'factorio':
        return [
          { label: t('players'), command: '/players online' },
          { label: t('save'), command: '/server-save' },
        ];
      default:
        return [
          { label: t('save'), command: 'save' },
        ];
    }
  }

  function renderQuickChips() {
    const wrap = $('quick-chips');
    wrap.innerHTML = '';
    const p = state.profiles.find((x) => x.id === state.activeProfileId);
    const items = (p && Array.isArray(p.quickCommands) && p.quickCommands.length > 0)
      ? p.quickCommands
      : getDefaultQuickCommands(p?.adapter);
    for (const qc of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip-btn';
      btn.textContent = qc.label || qc.command;
      btn.onclick = () => {
        const hasPlaceholder = /\{([^{}:\r\n]+)\}/.test(qc.command || '');
        if (qc.fillOnly || hasPlaceholder) {
          $('input-cmd').value = qc.command;
          $('input-cmd').focus();
        } else if (qc.confirm) {
          showConfirm(t('confirmCmdTitle'), t('confirmCmdMsg', { cmd: qc.command }), () => sendCmd(qc.command));
        } else {
          sendCmd(qc.command);
        }
      };
      wrap.appendChild(btn);
    }
  }

  async function openConsole(profileId) {
    state.activeProfileId = profileId;
    switchView('console');
    updateConsoleHeader();
    renderQuickChips();
    renderConsoleLogs();
    try {
      const res = await apiRequest('GET', `/api/v1/servers/${encodeURIComponent(profileId)}/console?limit=200`);
      state.consoleLogs.set(profileId, (res.entries || []).slice(-1000));
      if (state.activeProfileId === profileId) renderConsoleLogs();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function sendCmd(raw) {
    const profileId = state.activeProfileId;
    if (!profileId) return;
    const lines = String(raw || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return;
    try {
      const body = lines.length > 1 ? { lines } : { command: lines[0] };
      await apiRequest('POST', `/api/v1/servers/${encodeURIComponent(profileId)}/command`, body);
      showToast(t('toastSent'));
    } catch (err) {
      showToast(err.message);
    }
  }

  function stopSse() {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    if (state.sseAbort) {
      state.sseAbort.abort();
      state.sseAbort = null;
    }
  }

  function handleSseEvent(eventName, dataStr) {
    let payload;
    try { payload = JSON.parse(dataStr); } catch { return; }
    if (eventName === 'init' || eventName === 'profiles') {
      if (payload.hostInfo) state.hostInfo = payload.hostInfo;
      if (Array.isArray(payload.profiles)) state.profiles = payload.profiles;
      if (Array.isArray(payload.snapshots)) {
        state.snapshots.clear();
        for (const s of payload.snapshots) state.snapshots.set(s.profileId, s);
      }
      renderHostBar();
      renderServers();
      if (state.activeProfileId) {
        updateConsoleHeader();
        renderQuickChips();
      }
    } else if (eventName === 'heartbeat') {
      if (payload.hostInfo) {
        state.hostInfo = payload.hostInfo;
        renderHostBar();
      }
    } else if (eventName === 'snapshot') {
      if (payload.profileId) {
        state.snapshots.set(payload.profileId, payload);
        renderServers();
        if (state.activeProfileId === payload.profileId) updateConsoleHeader();
      }
    } else if (eventName === 'state') {
      if (payload.snapshot?.profileId) {
        state.snapshots.set(payload.snapshot.profileId, payload.snapshot);
        renderServers();
        if (state.activeProfileId === payload.snapshot.profileId) updateConsoleHeader();
      }
    } else if (eventName === 'console') {
      const pid = payload.profileId;
      if (!pid) return;
      const list = state.consoleLogs.get(pid) || [];
      list.push(payload);
      if (list.length > 1000) list.splice(0, list.length - 1000);
      state.consoleLogs.set(pid, list);
      if (state.activeProfileId === pid) renderConsoleLogs();
    } else if (eventName === 'crash') {
      const p = state.profiles.find((x) => x.id === payload.profileId);
      showToast(t('crash', { name: p ? p.name : (payload.profileId || 'server') }));
    }
  }

  async function startSse() {
    stopSse();
    if (!state.pairingKey) return;
    const ac = new AbortController();
    state.sseAbort = ac;
    setConnStatus('starting', t('connecting'));
    try {
      const path = '/api/v1/events?scope=hub';
      const res = await fetch(path, {
        headers: {
          ...buildAuthHeaders(state.pairingKey, 'GET', path),
          Accept: 'text/event-stream',
        },
        signal: ac.signal,
      });
      if (res.status === 401 || res.status === 429) {
        setConnStatus('offline', t('authFail'));
        showToast(t('authFail'));
        return;
      }
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      state.connected = true;
      setConnStatus('online', t('online'));

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evt = 'message';
          let data = '';
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) evt = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data) handleSseEvent(evt, data);
          idx = buf.indexOf('\n\n');
        }
      }
      throw new Error('disconnected');
    } catch (err) {
      if (ac.signal.aborted) return;
      state.connected = false;
      setConnStatus('offline', t('offline'));
      state.reconnectTimer = setTimeout(() => void startSse(), 3000);
    }
  }

  async function connectWithKey(rawKey, remember) {
    const key = normalizePairingKey(rawKey);
    if (!key) return;
    $('login-error').classList.add('hidden');
    $('btn-login').disabled = true;
    try {
      state.pairingKey = key;
      const info = await apiRequest('GET', '/api/v1/agent/info?scope=hub');
      state.hostInfo = info.hostInfo || null;
      state.profiles = info.profiles || [];
      state.snapshots.clear();
      for (const s of info.snapshots || []) state.snapshots.set(s.profileId, s);
      if (remember) localStorage.setItem('gsm_mobile_key', key);
      else localStorage.removeItem('gsm_mobile_key');
      renderHostBar();
      renderServers();
      switchView('servers');
      void startSse();
    } catch (err) {
      $('login-error').textContent = err.message;
      $('login-error').classList.remove('hidden');
    } finally {
      $('btn-login').disabled = false;
    }
  }

  async function loadPublicPing() {
    try {
      const res = await fetch('/api/v1/agent/ping');
      const data = await res.json();
      if (data?.ok) {
        $('login-host-info').textContent = `${data.hostname || 'GSM'} · ${(data.role || 'agent').toUpperCase()} · v${data.appVersion || '?'} · ${data.onlineServerCount ?? 0}/${data.serverCount ?? 0} online`;
      }
    } catch {
      // ignore
    }
  }

  function toggleLocale() {
    locale = locale === 'zh-TW' ? 'en' : 'zh-TW';
    localStorage.setItem('gsm_mobile_locale', locale);
    applyTexts();
    renderServers();
    if (state.activeProfileId) renderQuickChips();
  }

  // ---- Wire events ----
  $('form-login').addEventListener('submit', (e) => {
    e.preventDefault();
    void connectWithKey($('input-pairing-key').value, $('chk-remember-key').checked);
  });
  $('btn-login-lang').onclick = toggleLocale;
  $('btn-lang').onclick = toggleLocale;
  $('btn-refresh').onclick = () => void startSse();
  $('btn-logout').onclick = () => {
    stopSse();
    state.pairingKey = '';
    localStorage.removeItem('gsm_mobile_key');
    $('input-pairing-key').value = '';
    switchView('login');
  };
  $('btn-back').onclick = () => {
    state.activeProfileId = null;
    switchView('servers');
  };
  $('btn-console-scroll').onclick = () => {
    state.autoScroll = !state.autoScroll;
    $('btn-console-scroll').classList.toggle('active', state.autoScroll);
  };
  $('btn-console-search').onclick = () => {
    $('console-filter-wrap').classList.toggle('hidden');
  };
  $('console-filter').addEventListener('input', (e) => {
    state.filterText = e.target.value;
    renderConsoleLogs();
  });
  $('btn-console-clear').onclick = () => {
    if (state.activeProfileId) {
      state.consoleLogs.set(state.activeProfileId, []);
      renderConsoleLogs();
    }
  };
  $('form-cmd').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = $('input-cmd').value;
    if (!val.trim()) return;
    $('input-cmd').value = '';
    void sendCmd(val);
  });
  $('modal-cancel').onclick = hideConfirm;
  document.querySelector('#modal-confirm .modal-backdrop').onclick = hideConfirm;
  $('modal-ok').onclick = () => {
    const cb = modalConfirmCb;
    hideConfirm();
    if (cb) cb();
  };

  applyTexts();
  void loadPublicPing();
  if (state.pairingKey) {
    $('input-pairing-key').value = state.pairingKey;
    void connectWithKey(state.pairingKey, true);
  }
})();
