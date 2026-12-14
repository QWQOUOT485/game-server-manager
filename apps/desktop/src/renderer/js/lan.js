(() => {
  const G = window.GSM_APP;

  function getSourceLabel(src) {
    if (src === 'gsm-peer') return G.t('lan.src.gsm-peer');
    if (src === 'mc-lan') return G.t('lan.src.mc-lan');
    if (src === 'subnet-scan') return G.t('lan.src.subnet-scan');
    return src;
  }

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
      .split(/[,\uff0c\s]+/)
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
    G.showToast(G.t('lan.pairPrompt', { host, port }), 'info');
  }

  function renderPairedNodes() {
    const grid = document.getElementById('paired-nodes-grid');
    if (!grid) return;
    const nodes = G.state.nodes || [];
    const remoteServers = G.state.remoteServers || [];

    if (nodes.length === 0) {
      grid.innerHTML = `<div class="muted">${escapeHtml(G.t('lan.noPaired'))}</div>`;
      return;
    }

    grid.innerHTML = '';
    for (const node of nodes) {
      const card = document.createElement('div');
      card.className = 'lan-peer-card node-station-card';
      const stClass = node.state === 'online' ? 'online' : node.state === 'connecting' ? 'starting' : 'offline';
      const stText =
        node.state === 'online'
          ? G.t('lan.stOnline')
          : node.state === 'connecting'
            ? G.t('lan.stConnecting')
            : node.state === 'auth_failed'
              ? G.t('lan.stAuthFail')
              : G.t('lan.stOffline');

      const hi = node.hostInfo;
      const hostStats = hi
        ? `RAM ${hi.memoryUsedMB}/${hi.memoryTotalMB} MB (${hi.memoryPercent}%)${hi.diskFreeGB != null ? G.t('lan.diskFree', { gb: hi.diskFreeGB }) : ''}`
        : (node.lastError ? G.translateError(node.lastError) : '') || G.t('lan.waitingHost');

      const fpText = node.fingerprint ? G.t('lan.fp', { fp: escapeHtml(node.fingerprint) }) : '';
      const head = document.createElement('div');
      head.className = 'lan-peer-head';
      head.innerHTML = `
        <div>
          <div class="lan-peer-title"><span class="dot ${stClass}" style="margin-right:6px;"></span>${escapeHtml(node.name)}</div>
          <div class="lan-peer-sub">${escapeHtml(node.host)}:${Number(node.port) || 0} · ${escapeHtml(stText)}${node.latencyMs != null ? ` · ${escapeHtml(G.t('metric.latValue', { ms: Number(node.latencyMs) }))}` : ''}${fpText}</div>
          <div class="lan-peer-sub" style="margin-top:4px;">${escapeHtml(hostStats)}</div>
        </div>
      `;

      const actionWrap = document.createElement('div');
      actionWrap.className = 'btn-group';

      const btnReconnect = document.createElement('button');
      btnReconnect.type = 'button';
      btnReconnect.className = 'btn-ghost-sm';
      btnReconnect.textContent = G.t('lan.reconnect');
      btnReconnect.addEventListener('click', () => {
        void window.gsm.reconnectNode(node.id);
        G.showToast(G.t('lan.reconnecting', { name: node.name }), 'info');
      });

      const btnShutdown = document.createElement('button');
      btnShutdown.type = 'button';
      btnShutdown.className = 'btn-ghost-sm';
      btnShutdown.textContent = G.t('lan.shutdownNode');
      btnShutdown.disabled = node.state !== 'online';
      btnShutdown.addEventListener('click', async () => {
        if (!confirm(G.t('lan.confirmNodeStop', { name: node.name }))) return;
        try {
          await window.gsm.shutdownAllOnNode(node.id, 10);
          G.showToast(G.t('lan.nodeStopSent', { name: node.name }), 'success');
        } catch (err) {
          G.showToast(G.t('common.failed', { err: G.translateError(err) }), 'error');
        }
      });

      const btnRemove = document.createElement('button');
      btnRemove.type = 'button';
      btnRemove.className = 'btn-ghost-sm';
      btnRemove.textContent = G.t('lan.unpair');
      btnRemove.addEventListener('click', async () => {
        if (!confirm(G.t('lan.confirmUnpair', { name: node.name }))) return;
        await window.gsm.removeNode(node.id);
        G.showToast(G.t('lan.unpaired', { name: node.name }), 'info');
      });

      const btnPullLogs = document.createElement('button');
      btnPullLogs.type = 'button';
      btnPullLogs.className = 'btn-ghost-sm';
      btnPullLogs.textContent = G.t('lan.pullAgentLogs');
      btnPullLogs.disabled = node.state !== 'online';
      btnPullLogs.addEventListener('click', async () => {
        btnPullLogs.disabled = true;
        try {
          const res = await window.gsm.pullAgentAppLogs(node.id, 5);
          G.showToast(G.t('lan.agentLogsPulled', { count: res.count, dir: res.dirPath }), 'success');
        } catch (err) {
          G.showToast(G.t('common.failed', { err: G.translateError(err) }), 'error');
        } finally {
          btnPullLogs.disabled = node.state !== 'online';
        }
      });

      const btnClearLogs = document.createElement('button');
      btnClearLogs.type = 'button';
      btnClearLogs.className = 'btn-ghost-sm';
      btnClearLogs.textContent = G.t('lan.clearAgentLogs');
      btnClearLogs.disabled = node.state !== 'online';
      btnClearLogs.addEventListener('click', async () => {
        if (!confirm(G.t('lan.confirmClearAgentLogs', { name: node.name }))) return;
        btnClearLogs.disabled = true;
        try {
          const res = await window.gsm.clearAgentAppLogs(node.id);
          G.showToast(G.t('lan.agentLogsCleared', { count: res?.deletedCount || 0 }), 'success');
        } catch (err) {
          G.showToast(G.t('common.failed', { err: G.translateError(err) }), 'error');
        } finally {
          btnClearLogs.disabled = node.state !== 'online';
        }
      });

      actionWrap.append(btnReconnect, btnPullLogs, btnClearLogs, btnShutdown, btnRemove);
      head.appendChild(actionWrap);
      card.appendChild(head);

      const nodeServers = remoteServers.filter((r) => r.nodeId === node.id);
      const serversWrap = document.createElement('div');
      serversWrap.className = 'lan-peer-servers';
      if (nodeServers.length === 0) {
        serversWrap.innerHTML = `<div class="muted" style="font-size:12px;">${escapeHtml(G.t('lan.nodeNoServers'))}</div>`;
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
              <div class="lan-peer-server-meta">${escapeHtml(s.version || G.t('metric.noVersion'))} · ${s.latencyMs != null ? escapeHtml(G.t('metric.latValue', { ms: Number(s.latencyMs) })) : escapeHtml(G.STATE_LABEL[st] || st)} · ${Number(s.playerCount) || 0} ${escapeHtml(G.t('common.unitPeople'))}</div>
            </div>
          `;
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'btn-ghost-sm';
          openBtn.textContent = G.t('lan.openConsole');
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

      G.showToast(
        G.t('lan.imported', { name: saved.name, host: saved.network.host, port: saved.network.port }),
        'success'
      );
      await G.selectProfile(saved.id);
      G.switchTab('overview');
    } catch (err) {
      G.showToast(G.t('lan.importFail', { err: G.translateError(err) }), 'error');
    }
  }

  function renderLanSnapshot(snap) {
    if (!snap) return;

    const localInfo = document.getElementById('lan-local-info');
    if (localInfo) {
      const ipsText =
        Array.isArray(snap.localIps) && snap.localIps.length > 0
          ? snap.localIps.join(' / ')
          : G.t('lan.noIpv4');
      localInfo.textContent = G.t('lan.localInfo', { host: snap.localHostname || '—', ips: ipsText });
    }

    const beaconBadge = document.getElementById('lan-beacon-badge');
    if (beaconBadge) {
      beaconBadge.textContent = G.t(snap.broadcastActive ? 'lan.beaconOn' : 'lan.beaconOff');
    }
    const mcLanBadge = document.getElementById('lan-mclan-badge');
    if (mcLanBadge) {
      mcLanBadge.textContent = G.t(snap.mcLanListening ? 'lan.mclanOn' : 'lan.mclanOff');
    }

    const scanBtn = document.getElementById('btn-lan-scan');
    if (scanBtn) {
      scanBtn.disabled = Boolean(snap.scanning);
      scanBtn.textContent = G.t(snap.scanning ? 'lan.scanning' : 'lan.scanBtn');
    }

    const timeLocale = G.getLocale?.() === 'en' ? 'en-US' : 'zh-TW';
    const lastScanEl = document.getElementById('lan-last-scan');
    if (lastScanEl) {
      if (snap.scanning) {
        lastScanEl.textContent = G.t('lan.lastScanActive');
      } else if (snap.lastScanAt) {
        lastScanEl.textContent = G.t('lan.lastScanTime', {
          time: new Date(snap.lastScanAt).toLocaleTimeString(timeLocale, { hour12: false }),
        });
      } else {
        lastScanEl.textContent = G.t('lan.lastScanNone');
      }
    }

    const peersGrid = document.getElementById('lan-peers-grid');
    if (peersGrid) {
      const peers = Array.isArray(snap.peers) ? snap.peers : [];
      if (peers.length === 0) {
        peersGrid.innerHTML = `<div class="muted">${escapeHtml(G.t('lan.noPeers'))}</div>`;
      } else {
        peersGrid.innerHTML = '';
        for (const peer of peers) {
          const card = document.createElement('div');
          card.className = 'lan-peer-card';

          const head = document.createElement('div');
          head.className = 'lan-peer-head';
          const roleLabel = G.t(peer.role === 'agent' ? 'lan.roleAgent' : 'lan.roleMaster');
          const info = document.createElement('div');
          const peerFp = peer.fingerprint ? G.t('lan.fp', { fp: escapeHtml(peer.fingerprint) }) : '';
          info.innerHTML = `
            <div class="lan-peer-title">💻 ${escapeHtml(peer.hostname)} <span class="muted" style="font-weight:400;font-size:11.5px;">(${escapeHtml(roleLabel)} · ${escapeHtml(G.t('lan.unverified'))})</span></div>
            <div class="lan-peer-sub">${escapeHtml(peer.ip)}:${Number(peer.agentPort) || 3456} · v${escapeHtml(peer.appVersion || '—')} · ${peer.peerLatencyMs != null ? escapeHtml(G.t('metric.latValue', { ms: Number(peer.peerLatencyMs) })) : escapeHtml(G.t('lan.waitLatency'))}${peerFp}</div>
          `;
          head.appendChild(info);

          const alreadyPaired = (G.state.nodes || []).some(
            (n) => n.host === peer.ip && n.port === (peer.agentPort || 3456)
          );
          const pairBtn = document.createElement('button');
          pairBtn.type = 'button';
          pairBtn.className = alreadyPaired ? 'btn-ghost-sm' : 'btn btn-primary';
          pairBtn.textContent = G.t(alreadyPaired ? 'lan.paired' : 'lan.pairBtn');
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
            serversWrap.innerHTML = `<div class="muted" style="font-size:12px;">${escapeHtml(G.t('lan.peerNoServers'))}</div>`;
          } else {
            for (const srv of servers) {
              const row = document.createElement('div');
              row.className = 'lan-peer-server-row';
              const resParts = [];
              if (srv.version) resParts.push(srv.version);
              resParts.push(
                srv.maxPlayers != null
                  ? `${srv.playerCount}/${srv.maxPlayers} ${G.t('common.unitPeople')}`
                  : `${srv.playerCount || 0} ${G.t('common.unitPeople')}`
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
        tbody.innerHTML = `<tr><td colspan="7" class="muted" style="text-align:center;">${escapeHtml(G.t('lan.noServers'))}</td></tr>`;
        return;
      }

      for (const srv of list) {
        const tr = document.createElement('tr');
        const srcText = getSourceLabel(srv.source);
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
          <td>${escapeHtml(srv.version || G.t('metric.noVersion'))}</td>
          <td>${escapeHtml(playersText)}</td>
          <td>${formatLatencyHtml(srv.latencyMs)}</td>
          <td></td>
        `;

        const actionCell = tr.lastElementChild;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-ghost-sm';
        btn.textContent = G.t('lan.monitorOnly');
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
    document.getElementById('pair-node-host')?.addEventListener('input', () => {
      const keyEl = document.getElementById('pair-node-key');
      if (keyEl) delete keyEl.dataset.suggestedName;
    });

    document.getElementById('btn-pair-node')?.addEventListener('click', async () => {
      const host = document.getElementById('pair-node-host')?.value.trim() || '';
      const port = Number.parseInt(document.getElementById('pair-node-port')?.value || '3456', 10) || 3456;
      const keyEl = document.getElementById('pair-node-key');
      const pairingKey = keyEl?.value.trim() || '';
      const name = keyEl?.dataset.suggestedName || '';
      if (!host || !pairingKey) {
        G.showToast(G.t('lan.pairNeedInput'), 'error');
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
        G.showToast(
          G.t('lan.pairOk', { name: node.name, host: node.host, port: node.port }),
          'success'
        );
      } catch (err) {
        G.showToast(G.t('lan.pairFail', { err: G.translateError(err) }), 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById('btn-nodes-shutdown-all')?.addEventListener('click', async () => {
      if (!confirm(G.t('lan.confirmStopAll'))) return;
      try {
        await window.gsm.shutdownAllNodes(10);
        G.showToast(G.t('lan.stopAllSent'), 'success');
      } catch (err) {
        G.showToast(G.t('lan.execFail', { err: G.translateError(err) }), 'error');
      }
    });

    document.getElementById('btn-lan-scan')?.addEventListener('click', async () => {
      const ports = parsePortsInput();
      const btn = document.getElementById('btn-lan-scan');
      if (btn) {
        btn.disabled = true;
        btn.textContent = G.t('lan.scanning');
      }
      try {
        const snap = await window.gsm.scanLanSubnet(ports);
        renderLanSnapshot(snap);
        const count = snap?.discoveredServers?.length ?? 0;
        G.showToast(G.t('lan.scanDone', { count }), count > 0 ? 'success' : 'info');
      } catch (err) {
        G.showToast(G.t('lan.scanFail', { err: G.translateError(err) }), 'error');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = G.t('lan.scanBtn');
        }
      }
    });
  }

  Object.assign(G, { refreshLanTab, renderLanSnapshot, renderPairedNodes, wireLanEvents });
})();
