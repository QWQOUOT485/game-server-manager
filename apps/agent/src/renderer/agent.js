(() => {
  let state = null;
  let toastTimer = null;

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function formatLatency(snap) {
    const st = snap?.state || 'offline';
    if (st === 'online' && snap?.latencyMs != null) return `延遲 ${snap.latencyMs} ms`;
    if (st === 'offline') return '離線';
    if (st === 'starting') return '啟動中';
    if (st === 'closing') return '關服中';
    return snap?.probeError ? `無法量測 (${snap.probeError})` : '量測中';
  }

  function openEditor(profile = null) {
    const card = document.getElementById('editor-card');
    const isEdit = Boolean(profile);
    document.getElementById('editor-title').textContent = isEdit
      ? `編輯：${profile.name}`
      : '指定伺服器路徑';
    const idEl = document.getElementById('f-id');
    idEl.value = profile?.id || `server-${Date.now().toString().slice(-4)}`;
    idEl.readOnly = isEdit;
    document.getElementById('f-name').value = profile?.name || 'Minecraft 伺服器';
    document.getElementById('f-adapter').value = profile?.adapter || 'minecraft';
    document.getElementById('f-port').value = profile?.network?.port || 25565;
    document.getElementById('f-workdir').value = profile?.launch?.workingDir || '';
    document.getElementById('f-exe').value = profile?.launch?.executable || '';
    document.getElementById('f-args').value = (profile?.launch?.args || ['-Xms4G', '-Xmx8G', '-jar', 'server.jar', 'nogui']).join(' ');
    document.getElementById('btn-delete-srv').classList.toggle('hidden', !isEdit);
    card.classList.remove('hidden');
  }

  function render(s) {
    state = s;
    document.getElementById('agent-version').textContent = `v${s.appVersion}`;
    document.getElementById('conn-pill').textContent = s.agentRunning
      ? `● 接收器運行中 (Port ${s.agentPort})`
      : '● 接收器已停止';
    document.getElementById('host-info').textContent = `${s.hostname} · 區網 IP：${(s.localIps || []).join(' / ') || '無'}`;
    document.getElementById('pairing-key').textContent = s.pairingKey || '未設定';
    document.getElementById('client-count').textContent = String(s.connectedClients || 0);
    document.getElementById('chk-autostart').checked = Boolean(s.openAtLogin);

    const listEl = document.getElementById('server-list');
    listEl.innerHTML = '';
    const profiles = s.profiles || [];
    const snapMap = new Map((s.snapshots || []).map((x) => [x.profileId, x]));

    if (profiles.length === 0) {
      listEl.innerHTML = '<div class="muted">尚未指定任何伺服器路徑，點擊右上角「＋ 指定伺服器路徑」新增。</div>';
      return;
    }

    for (const p of profiles) {
      const snap = snapMap.get(p.id);
      const st = snap?.state || 'offline';
      const icon = st === 'online' ? '🟢' : st === 'starting' ? '🟠' : st === 'closing' ? '🟡' : '🔴';
      const ver = snap?.version || p.adapter.toUpperCase();
      const row = document.createElement('div');
      row.className = 'server-row';
      row.innerHTML = `
        <div>
          <div class="srv-title">${icon} ${escapeHtml(p.name)}</div>
          <div class="srv-meta">${escapeHtml(ver)} · ${escapeHtml(formatLatency(snap))} · Port ${p.network?.port || 25565}</div>
        </div>
        <div class="btn-group"></div>
      `;
      const group = row.querySelector('.btn-group');
      const mkBtn = (label, cls, disabled, onClick) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `btn ${cls}`;
        b.textContent = label;
        b.disabled = disabled;
        b.addEventListener('click', onClick);
        return b;
      };
      group.append(
        mkBtn('路徑', 'btn-secondary', false, () => openEditor(p)),
        mkBtn('開啟', 'btn-success', st !== 'offline', () => void act(() => window.gsmAgent.startServer(p.id), '已送出開服指令')),
        mkBtn('存檔', 'btn-secondary', st === 'offline', () => void act(() => window.gsmAgent.saveWorld(p.id), '已送出存檔指令')),
        mkBtn('重啟', 'btn-warning', st === 'offline' || st === 'closing', () => void act(() => window.gsmAgent.restartServer(p.id), '已啟動重啟倒數')),
        mkBtn('關服', 'btn-danger', st === 'offline' || st === 'closing', () => void act(() => window.gsmAgent.stopServer(p.id), '已啟動安全關服倒數'))
      );
      listEl.appendChild(row);
    }
  }

  async function act(fn, okMsg) {
    try {
      await fn();
      showToast(okMsg);
    } catch (err) {
      showToast(`失敗：${err.message}`);
    }
  }

  function wire() {
    document.getElementById('btn-copy-key').addEventListener('click', async () => {
      await window.gsmAgent.copyKey();
      showToast('已複製配對金鑰');
    });
    document.getElementById('btn-regen-key').addEventListener('click', async () => {
      if (!confirm('重設配對金鑰後，已連線的主控電腦需要重新輸入新金鑰配對，確定重設嗎？')) return;
      render(await window.gsmAgent.regenerateKey());
      showToast('已產生新的配對金鑰');
    });
    document.getElementById('chk-autostart').addEventListener('change', async (e) => {
      const val = await window.gsmAgent.setOpenAtLogin(e.target.checked);
      showToast(val ? '已開啟開機自動啟動' : '已關閉開機自動啟動');
    });
    document.getElementById('btn-add-server').addEventListener('click', () => openEditor(null));
    document.getElementById('btn-close-editor').addEventListener('click', () => {
      document.getElementById('editor-card').classList.add('hidden');
    });
    document.getElementById('btn-pick-dir').addEventListener('click', async () => {
      const dir = await window.gsmAgent.pickFolder();
      if (dir) document.getElementById('f-workdir').value = dir;
    });
    document.getElementById('btn-pick-exe').addEventListener('click', async () => {
      const file = await window.gsmAgent.pickFile();
      if (file) document.getElementById('f-exe').value = file;
    });
    document.getElementById('btn-delete-srv').addEventListener('click', async () => {
      const id = document.getElementById('f-id').value.trim();
      if (!id || !confirm('確定要刪除此伺服器設定？（不會刪除伺服器本體檔案）')) return;
      await act(() => window.gsmAgent.deleteProfile(id), '已刪除設定');
      document.getElementById('editor-card').classList.add('hidden');
    });
    document.getElementById('server-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const args = document.getElementById('f-args').value.trim().split(/\s+/).filter(Boolean);
      await act(
        () =>
          window.gsmAgent.upsertProfile({
            id: document.getElementById('f-id').value.trim(),
            name: document.getElementById('f-name').value.trim(),
            adapter: document.getElementById('f-adapter').value,
            network: { host: '127.0.0.1', port: Number(document.getElementById('f-port').value || 25565), protocol: 'tcp' },
            launch: {
              workingDir: document.getElementById('f-workdir').value.trim(),
              executable: document.getElementById('f-exe').value.trim(),
              args,
            },
          }),
        '已儲存伺服器路徑'
      );
      document.getElementById('editor-card').classList.add('hidden');
    });
    document.getElementById('btn-check-update').addEventListener('click', async () => {
      const res = await window.gsmAgent.checkUpdate();
      if (!res?.ok) {
        showToast(`檢查更新失敗：${res?.error || '未知錯誤'}`);
        return;
      }
      if (!res.result.hasUpdate) {
        showToast(`目前 v${res.result.currentVersion} 已是最新版本`);
        return;
      }
      if (!confirm(`發現新版本 v${res.result.latestVersion}，要立即下載更新並自動重啟嗎？`)) return;
      showToast('正在下載更新...');
      const inst = await window.gsmAgent.installUpdate();
      if (!inst?.ok) showToast(`更新失敗：${inst?.error || '未知錯誤'}`);
      else showToast(inst.devMode ? '開發模式下載測試完成' : '下載完成，即將自動重啟！');
    });
  }

  window.gsmAgent.onStateUpdated(render);
  wire();
  void window.gsmAgent.getState().then(render);
})();
