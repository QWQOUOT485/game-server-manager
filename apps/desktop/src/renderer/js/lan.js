(() => {
  const G = window.GSM_APP;

  const SOURCE_LABEL = {
    'gsm-peer': 'GSM 節點',
    'mc-lan': 'MC 區網',
    'subnet-scan': '網段掃描',
  };

  const escapeHtml = G.escapeHtml || ((str) =>
    String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;'));

  function formatLatencyHtml(ms) {
    const num = Number(ms);
    if (ms == null || !Number.isFinite(num)) return '<span class="muted">—</span>';
    const cls = num < 50 ? 'lan-latency-good' : num < 150 ? 'lan-latency-mid' : 'lan-latency-bad';
    return `<span class="${cls}">${Math.round(num)} ms</span>`;
  }

  function parsePortsInput() {
    const raw = document.getElementById('lan-scan-ports')?.value || '25565';
    const ports = raw
      .split(/[,，\s]+/)
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535);
    return ports.length > 0 ? Array.from(new Set(ports)).slice(0, 5) : [25565];
  }

  function openPairPrompt(host, port = 3456, defaultName = '') {
    const hostInput = document.getElementById('pair-node-host');
    const portInput = document.getElementById('pair-node-port');
    const keyInput = document.getElementById('pair-node-key');
    if (hostInput) hostInput.value = host;
    if (portInput) portInput.value = String(port);
    if (keyInput) {
      keyInput.dataset.suggestedName = defaultName;
      keyInput.focus();
      keyInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    G.showToast(`已帶入 ${host}:${port}，請輸入對方節點顯示的配對金鑰後點「配對連線」`, 'info');
  }

  function renderPairedNodes() {
    const grid = document.getElementById('paired-nodes-grid');
    if (!grid) return;
    const nodes = G.state.nodes || [];
    const remoteServers = G.state.remoteServers || [];

    if (nodes.length === 0) {
      grid.innerHTML =
        '<div class="muted">尚未配對任何遠端電腦機台。請在上方輸入對方 IP 與配對金鑰，或於下方「自動發現」卡片點「配對連線」。</div>';
      return;
    }

    grid.innerHTML = '';
    for (const node of nodes) {
      const card = document.createElement('div');
      card.className = 'lan-peer-card node-station-card';
      const stClass = node.state === 'online' ? 'online' : node.state === 'connecting' ? 'starting' : 'offline';
      const stText =
        node.state === 'online'
          ? '已連線'
          : node.state === 'connecting'
            ? '連線中'
            : node.state === 'auth_failed'
              ? '金鑰錯誤'
              : '離線';

      const hi = node.hostInfo;
      const hostStats = hi
        ? `RAM ${hi.memoryUsedMB}/${hi.memoryTotalMB} MB (${hi.memoryPercent}%)${hi.diskFreeGB != null ? ` · 磁碟剩餘 ${hi.diskFreeGB} GB` : ''}`
        : node.lastError || '等待主機回報資訊...';

          const fpText = node.fingerprint ? ` · 指紋 ${escapeHtml(node.fingerprint)}` : '';
          const head = document.createElement('div');
          head.className = 'lan-peer-head';
          head.innerHTML = `
            <div>
              <div class="lan-peer-title"><span class="dot ${stClass}" style="margin-right:6px;"></span>${escapeHtml(node.name)}</div>
              <div class="lan-peer-sub">${escapeHtml(node.host)}:${Number(node.port) || 0} · ${escapeHtml(stText)}${node.latencyMs != null ? ` · 延遲 ${Number(node.latencyMs)} ms` : ''}${fpText}</div>
              <div class="lan-peer-sub" style="margin-top:4px;">${escapeHtml(hostStats)}</div>
            </div>
          `;

      const actionWrap = document.createElement('div');
      actionWrap.className = 'btn-group';

      const btnReconnect = document.createElement('button');
      btnReconnect.type = 'button';
      btnReconnect.className = 'btn-ghost-sm';
      btnReconnect.textContent = '重連';
      btnReconnect.addEventListener('click', () => {
        void window.gsm.reconnectNode(node.id);
        G.showToast(`正在重新連線至 ${node.name}...`, 'info');
      });

      const btnShutdown = document.createElement('button');
      btnShutdown.type = 'button';
      btnShutdown.className = 'btn-ghost-sm';
      btnShutdown.textContent = '全關';
      btnShutdown.disabled = node.state !== 'online';
      btnShutdown.addEventListener('click', async () => {
        if (!confirm(`確定要安全存檔並關閉「${node.name}」上的全部伺服器嗎？`)) return;
        try {
          await window.gsm.shutdownAllOnNode(node.id, 10);
          G.showToast(`已送出安全關服指令至 ${node.name}`, 'success');
        } catch (err) {
          G.showToast(`失敗：${err.message}`, 'error');
        }
      });

      const btnRemove = document.createElement('button');
      btnRemove.type = 'button';
      btnRemove.className = 'btn-ghost-sm';
      btnRemove.textContent = '解除配對';
      btnRemove.addEventListener('click', async () => {
        if (!confirm(`確定要解除配對「${node.name}」嗎？`)) return;
        await window.gsm.removeNode(node.id);
        G.showToast(`已解除配對 ${node.name}`, 'info');
      });

      actionWrap.append(btnReconnect, btnShutdown, btnRemove);
      head.appendChild(actionWrap);
      card.appendChild(head);

      const nodeServers = remoteServers.filter((r) => r.nodeId === node.id);
      const serversWrap = document.createElement('div');
      serversWrap.className = 'lan-peer-servers';
      if (nodeServers.length === 0) {
        serversWrap.innerHTML = '<div class="muted" style="font-size:12px;">此機台目前沒有已設定的伺服器。</div>';
      } else {
        for (const rs of nodeServers) {
          const s = rs.snapshot;
          const st = s.state || 'offline';
          const icon = st === 'online' ? '🟢' : st === 'starting' ? '🟠' : st === 'closing' ? '🟡' : '🔴';
          const row = document.createElement('div');
          row.className = 'lan-peer-server-row';
          row.innerHTML = `
            <div>
              <div style="font-weight:600;font-size:12.5px;">${icon} ${escapeHtml(s.name)}</div>
              <div class="lan-peer-server-meta">${escapeHtml(s.version || '尚未取得版本')} · ${s.latencyMs != null ? `延遲 ${Number(s.latencyMs)} ms` : escapeHtml(G.STATE_LABEL[st] || st)} · ${Number(s.playerCount) || 0} 人</div>
            </div>
          `;
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'btn-ghost-sm';
          openBtn.textContent = '進入主控台';
          openBtn.addEventListener('click', async () => {
            await G.selectProfile(rs.remoteId);
            G.switchTab('overview');
          });
          row.appendChild(openBtn);
          serversWrap.appendChild(row);
        }
      }
      card.appendChild(serversWrap);
      grid.appendChild(card);
    }
  }

  async function importRemoteTarget(target) {
    try {
      const saved = await window.gsm.importLanServer(target);
      const idx = G.state.profiles.findIndex((p) => p.id === saved.id);
      if (idx >= 0) G.state.profiles[idx] = saved;
      else G.state.profiles.push(saved);

      G.showToast(`已加入遠端監控「${saved.name}」(${saved.network.host}:${saved.network.port})`, 'success');
      await G.selectProfile(saved.id);
      G.switchTab('overview');
    } catch (err) {
      G.showToast(`加入監控失敗：${err.message}`, 'error');
    }
  }

  function renderLanSnapshot(snap) {
    if (!snap) return;

    const localInfo = document.getElementById('lan-local-info');
    if (localInfo) {
      const ipsText =
        Array.isArray(snap.localIps) && snap.localIps.length > 0
          ? snap.localIps.join(' / ')
          : '未偵測到外部 IPv4';
      localInfo.textContent = `本機：${snap.localHostname || '—'} · 區網 IP：${ipsText}`;
    }

    const beaconBadge = document.getElementById('lan-beacon-badge');
    if (beaconBadge) {
      beaconBadge.textContent = snap.broadcastActive ? '節點廣播：運行中' : '節點廣播：未啟用';
    }
    const mcLanBadge = document.getElementById('lan-mclan-badge');
    if (mcLanBadge) {
      mcLanBadge.textContent = snap.mcLanListening ? 'MC 區網監聽：運行中' : 'MC 區網監聽：未啟用';
    }

    const scanBtn = document.getElementById('btn-lan-scan');
    if (scanBtn) {
      scanBtn.disabled = Boolean(snap.scanning);
      scanBtn.textContent = snap.scanning ? '掃描中...' : '掃描同網段伺服器';
    }

    const lastScanEl = document.getElementById('lan-last-scan');
    if (lastScanEl) {
      if (snap.scanning) {
        lastScanEl.textContent = '正在併發掃描同網段 IP，請稍候約 1～3 秒...';
      } else if (snap.lastScanAt) {
        lastScanEl.textContent = `最後掃描時間：${new Date(snap.lastScanAt).toLocaleTimeString('zh-TW', { hour12: false })}`;
      } else {
        lastScanEl.textContent = '尚未執行網段主動掃描';
      }
    }

    const peersGrid = document.getElementById('lan-peers-grid');
    if (peersGrid) {
      const peers = Array.isArray(snap.peers) ? snap.peers : [];
      if (peers.length === 0) {
        peersGrid.innerHTML =
          '<div class="muted">目前區網內未發現其他運行 GSM 的電腦。請確認對方已啟動「GSM 接收器節點」並連上同一網路，或直接使用上方手動輸入 IP + 配對金鑰。</div>';
      } else {
        peersGrid.innerHTML = '';
        for (const peer of peers) {
          const card = document.createElement('div');
          card.className = 'lan-peer-card';

          const head = document.createElement('div');
          head.className = 'lan-peer-head';
          const roleLabel = peer.role === 'agent' ? '接收器節點' : '主控電腦';
          const info = document.createElement('div');
          const peerFp = peer.fingerprint ? ` · 指紋 ${escapeHtml(peer.fingerprint)}` : '';
          info.innerHTML = `
            <div class="lan-peer-title">💻 ${escapeHtml(peer.hostname)} <span class="muted" style="font-weight:400;font-size:11.5px;">(${escapeHtml(roleLabel)} · 未驗證廣播)</span></div>
            <div class="lan-peer-sub">${escapeHtml(peer.ip)}:${Number(peer.agentPort) || 3456} · v${escapeHtml(peer.appVersion || '—')} · ${peer.peerLatencyMs != null ? `延遲 ${Number(peer.peerLatencyMs)} ms` : '等待量測延遲'}${peerFp}</div>
          `;
          head.appendChild(info);

          const alreadyPaired = (G.state.nodes || []).some(
            (n) => n.host === peer.ip && n.port === (peer.agentPort || 3456)
          );
          const pairBtn = document.createElement('button');
          pairBtn.type = 'button';
          pairBtn.className = alreadyPaired ? 'btn-ghost-sm' : 'btn btn-primary';
          pairBtn.textContent = alreadyPaired ? '已配對' : '配對連線';
          pairBtn.disabled = !peer.agentRunning;
          pairBtn.addEventListener('click', () => {
            openPairPrompt(peer.ip, peer.agentPort || 3456, peer.hostname);
          });
          head.appendChild(pairBtn);
          card.appendChild(head);

          const serversWrap = document.createElement('div');
          serversWrap.className = 'lan-peer-servers';
          const servers = Array.isArray(peer.servers) ? peer.servers : [];
          if (servers.length === 0) {
            serversWrap.innerHTML = '<div class="muted" style="font-size:12px;">對方目前沒有公開伺服器。</div>';
          } else {
            for (const srv of servers) {
              const row = document.createElement('div');
              row.className = 'lan-peer-server-row';
              const resParts = [];
              if (srv.version) resParts.push(srv.version);
              resParts.push(
                srv.maxPlayers != null ? `${srv.playerCount}/${srv.maxPlayers} 人` : `${srv.playerCount || 0} 人`
              );
              if (srv.memoryMB != null) resParts.push(`${srv.memoryMB} MB`);
              const stateIcon =
                srv.state === 'online' ? '🟢' : srv.state === 'starting' ? '🟠' : srv.state === 'closing' ? '🟡' : '🔴';
              row.innerHTML = `
                <div>
                  <div style="font-weight:600;font-size:12.5px;">${stateIcon} ${escapeHtml(srv.name)} <span class="muted">:${Number(srv.port) || 0}</span></div>
                  <div class="lan-peer-server-meta">${escapeHtml(resParts.join(' · '))}</div>
                </div>
              `;
              serversWrap.appendChild(row);
            }
          }
          card.appendChild(serversWrap);
          peersGrid.appendChild(card);
        }
      }
    }

    const tbody = document.getElementById('lan-servers-tbody');
    if (tbody) {
      const list = Array.isArray(snap.discoveredServers) ? snap.discoveredServers : [];
      tbody.innerHTML = '';
      if (list.length === 0) {
        tbody.innerHTML =
          '<tr><td colspan="7" class="muted" style="text-align:center;">尚未偵測到任何區網遊戲伺服器，可點選「掃描同網段伺服器」。</td></tr>';
        return;
      }

      for (const srv of list) {
        const tr = document.createElement('tr');
        const srcText = SOURCE_LABEL[srv.source] || srv.source;
        const playersText =
          srv.playerCount != null
            ? srv.maxPlayers != null
              ? `${srv.playerCount} / ${srv.maxPlayers}`
              : `${srv.playerCount}`
            : '—';
        const stateIcon =
          srv.state === 'online' ? '🟢 ' : srv.state === 'starting' ? '🟠 ' : srv.state === 'closing' ? '🟡 ' : '🔴 ';

        tr.innerHTML = `
          <td><span class="lan-source-badge src-${escapeHtml(srv.source)}">${escapeHtml(srcText)}</span></td>
          <td><strong>${stateIcon}${escapeHtml(srv.name)}</strong>${srv.hostLabel ? `<div class="muted" style="font-size:11px;">${escapeHtml(srv.hostLabel)}</div>` : ''}</td>
          <td><code>${escapeHtml(srv.host)}:${Number(srv.port) || 0}</code></td>
          <td>${escapeHtml(srv.version || '尚未取得版本')}</td>
          <td>${escapeHtml(playersText)}</td>
          <td>${formatLatencyHtml(srv.latencyMs)}</td>
          <td></td>
        `;

        const actionCell = tr.lastElementChild;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-ghost-sm';
        btn.textContent = '僅監控狀態';
        btn.addEventListener('click', () => {
          void importRemoteTarget({
            host: srv.host,
            port: srv.port,
            name: srv.name,
            adapter: srv.adapter || 'minecraft',
          });
        });
        actionCell?.appendChild(btn);
        tbody.appendChild(tr);
      }
    }
  }

  async function refreshLanTab() {
    renderPairedNodes();
    if (!window.gsm.getLanDiscovery) return;
    const snap = await window.gsm.getLanDiscovery();
    renderLanSnapshot(snap);
  }

  function wireLanEvents() {
    document.getElementById('btn-pair-node')?.addEventListener('click', async () => {
      const host = document.getElementById('pair-node-host')?.value.trim() || '';
      const port = Number.parseInt(document.getElementById('pair-node-port')?.value || '3456', 10) || 3456;
      const keyEl = document.getElementById('pair-node-key');
      const pairingKey = keyEl?.value.trim() || '';
      const name = keyEl?.dataset.suggestedName || '';
      if (!host || !pairingKey) {
        G.showToast('請輸入對方 IP 與配對金鑰', 'error');
        return;
      }
      const btn = document.getElementById('btn-pair-node');
      if (btn) btn.disabled = true;
      try {
        const node = await window.gsm.addNode({ name: name || undefined, host, port, pairingKey });
        if (keyEl) {
          keyEl.value = '';
          delete keyEl.dataset.suggestedName;
        }
        G.showToast(`已成功配對機台「${node.name}」(${node.host}:${node.port})`, 'success');
      } catch (err) {
        G.showToast(`配對失敗：${err.message}`, 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById('btn-nodes-shutdown-all')?.addEventListener('click', async () => {
      if (!confirm('確定要安全存檔並關閉「全部已配對遠端機台」上的所有伺服器嗎？')) return;
      try {
        await window.gsm.shutdownAllNodes(10);
        G.showToast('已對全部已連線機台送出安全關服指令', 'success');
      } catch (err) {
        G.showToast(`執行失敗：${err.message}`, 'error');
      }
    });

    document.getElementById('btn-lan-scan')?.addEventListener('click', async () => {
      const ports = parsePortsInput();
      const btn = document.getElementById('btn-lan-scan');
      if (btn) {
        btn.disabled = true;
        btn.textContent = '掃描中...';
      }
      try {
        const snap = await window.gsm.scanLanSubnet(ports);
        renderLanSnapshot(snap);
        const count = snap?.discoveredServers?.length ?? 0;
        G.showToast(`區網掃描完成，共偵測到 ${count} 個伺服器`, count > 0 ? 'success' : 'info');
      } catch (err) {
        G.showToast(`掃描失敗：${err.message}`, 'error');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = '掃描同網段伺服器';
        }
      }
    });
  }

  Object.assign(G, { refreshLanTab, renderLanSnapshot, renderPairedNodes, wireLanEvents });
})();
