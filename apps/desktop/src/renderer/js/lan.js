(() => {
  const G = window.GSM_APP;

  const SOURCE_LABEL = {
    'gsm-peer': 'GSM 節點',
    'mc-lan': 'MC 區網',
    'subnet-scan': '網段掃描',
  };

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatLatencyHtml(ms) {
    if (ms == null) return '<span class="muted">—</span>';
    const cls = ms < 50 ? 'lan-latency-good' : ms < 150 ? 'lan-latency-mid' : 'lan-latency-bad';
    return `<span class="${cls}">${ms} ms</span>`;
  }

  function parsePortsInput() {
    const raw = document.getElementById('lan-scan-ports')?.value || '25565';
    const ports = raw
      .split(/[,，\s]+/)
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535);
    return ports.length > 0 ? Array.from(new Set(ports)).slice(0, 5) : [25565];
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
      const ipsText = Array.isArray(snap.localIps) && snap.localIps.length > 0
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
          '<div class="muted">目前尚未偵測到其他執行 Game Server Manager 的區網電腦。請確認兩台電腦皆連上同一個 Wi-Fi／區網並已更新至最新版本，或使用上方「手動探測」。</div>';
      } else {
        peersGrid.innerHTML = '';
        for (const peer of peers) {
          const card = document.createElement('div');
          card.className = 'lan-peer-card';

          const head = document.createElement('div');
          head.className = 'lan-peer-head';
          const info = document.createElement('div');
          info.innerHTML = `
            <div class="lan-peer-title">💻 ${escapeHtml(peer.hostname)}</div>
            <div class="lan-peer-sub">${escapeHtml(peer.ip)} · v${escapeHtml(peer.appVersion || '—')} · ${peer.peerLatencyMs != null ? `延遲 ${peer.peerLatencyMs} ms` : '等待量測延遲'}</div>
          `;
          head.appendChild(info);

          if (peer.statusWebRunning) {
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'btn-ghost-sm';
            openBtn.textContent = '開啟遠端管理頁';
            openBtn.addEventListener('click', () => {
              void window.gsm.openExternalUrl(`http://${peer.ip}:${peer.statusWebPort || 3000}`);
            });
            head.appendChild(openBtn);
          }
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
              if (srv.cpuPercent != null) resParts.push(`${srv.cpuPercent}% CPU`);

              const stateIcon = srv.state === 'online' ? '🟢' : srv.state === 'starting' ? '🟠' : srv.state === 'closing' ? '🟡' : '🔴';
              const left = document.createElement('div');
              left.innerHTML = `
                <div style="font-weight:600;font-size:12.5px;">${stateIcon} ${escapeHtml(srv.name)} <span class="muted">:${srv.port}</span></div>
                <div class="lan-peer-server-meta">${escapeHtml(resParts.join(' · '))}</div>
              `;

              const addBtn = document.createElement('button');
              addBtn.type = 'button';
              addBtn.className = 'btn-ghost-sm';
              addBtn.textContent = '加入監控';
              addBtn.addEventListener('click', () => {
                void importRemoteTarget({
                  host: peer.ip,
                  port: srv.port || 25565,
                  name: `${srv.name} (${peer.hostname})`,
                  adapter: srv.adapter || 'minecraft',
                });
              });

              row.append(left, addBtn);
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
          '<tr><td colspan="7" class="muted" style="text-align:center;">尚未偵測到任何區網遊戲伺服器，可點選「掃描同網段伺服器」或手動輸入 IP 探測。</td></tr>';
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
        const stateIcon = srv.state === 'online' ? '🟢 ' : srv.state === 'starting' ? '🟠 ' : srv.state === 'closing' ? '🟡 ' : '🔴 ';

        tr.innerHTML = `
          <td><span class="lan-source-badge src-${escapeHtml(srv.source)}">${escapeHtml(srcText)}</span></td>
          <td><strong>${stateIcon}${escapeHtml(srv.name)}</strong>${srv.hostLabel ? `<div class="muted" style="font-size:11px;">${escapeHtml(srv.hostLabel)}</div>` : ''}</td>
          <td><code>${escapeHtml(srv.host)}:${srv.port}</code></td>
          <td>${escapeHtml(srv.version || srv.adapter.toUpperCase())}</td>
          <td>${escapeHtml(playersText)}</td>
          <td>${formatLatencyHtml(srv.latencyMs)}</td>
          <td></td>
        `;

        const actionCell = tr.lastElementChild;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-ghost-sm';
        btn.textContent = '加入監控';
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
    if (!window.gsm.getLanDiscovery) return;
    const snap = await window.gsm.getLanDiscovery();
    renderLanSnapshot(snap);
  }

  function wireLanEvents() {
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

    document.getElementById('btn-lan-probe')?.addEventListener('click', async () => {
      const host = document.getElementById('lan-probe-host')?.value.trim() || '';
      const port = Number.parseInt(document.getElementById('lan-probe-port')?.value || '25565', 10) || 25565;
      if (!host) {
        G.showToast('請輸入要探測的遠端 IP 或主機名', 'error');
        return;
      }
      const btn = document.getElementById('btn-lan-probe');
      if (btn) {
        btn.disabled = true;
        btn.textContent = '探測中...';
      }
      try {
        const res = await window.gsm.probeLanHost(host, port);
        await refreshLanTab();
        if (res.mcReachable || res.statusWebReachable) {
          G.showToast(
            `探測成功：MC ${res.mcReachable ? '可連線' : '未回應'} / StatusWeb ${res.statusWebReachable ? '可連線' : '未回應'}`,
            'success'
          );
        } else {
          G.showToast(`無法連線至 ${host}:${port}（${res.error || '無回應'}）`, 'error');
        }
      } catch (err) {
        G.showToast(`探測失敗：${err.message}`, 'error');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = '手動探測';
        }
      }
    });
  }

  Object.assign(G, { refreshLanTab, renderLanSnapshot, wireLanEvents });
})();
